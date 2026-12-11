/**
 * Capturing the profile of one side's profiling round, per runtime, without changing the team's code or image
 * (docs/resources.md, "Profiles").
 *
 *   jvm     JFR: `JAVA_TOOL_OPTIONS=-XX:StartFlightRecording=...` for this round only, with a settings file that enables
 *           the two sampled events and nothing else. The recording is written when the JVM exits (SIGTERM) and read by
 *           jfr.ts. The events are filtered to the workload's time window, by the app container's own clock.
 *   node    `NODE_OPTIONS=--cpu-prof ... --require <hook>`: V8's CPU profiler writes a `.cpuprofile` when the process
 *           exits; the hook (below) also runs V8's sampling HEAP profiler with the collected objects included (what
 *           `--heap-prof` does not: it reports only objects still alive at exit, which hides allocation churn), and makes
 *           SIGTERM an ordinary exit so the files are written.
 *   go      the app's own `net/http/pprof` (the declared port), fetched from a helper container in the app's network
 *           namespace: CPU in short chunks while the workload runs, `allocs` before and after (the difference is the round).
 *   python  py-spy, in a helper container that joins the app's PID namespace with SYS_PTRACE (the only capability any
 *           container of this feature gets, and only that helper); the image is the team's, pinned by digest.
 *
 * Every docker call goes through an injected `Docker` function, so the sequences are tested without Docker. The helper is
 * a busybox container (the probe's image) in the app container's namespaces, labelled so every sweep finds it. The app
 * container gets environment variables and two bind mounts (an output directory it writes, an input directory read-only),
 * never a capability. What the app wrote is read only through safe-read.ts.
 */
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppExtra } from '../env/generate.ts';
import { withoutJudgeSecrets } from '../../packages/verification/secrets.ts';
import type { ProfileSettings } from '../resources/types.ts';
import { parseJfr } from './jfr.ts';
import { mergeProfiles, subtractProfiles, type Profile } from './model.ts';
import { decodePprof } from './pprof.ts';
import { parseSpeedscope } from './pyspy.ts';
import { MAX_BYTES, MAX_FILES, printableName, readOutput } from './safe-read.ts';
import { parseCpuProfile, parseHeapProfile } from './v8.ts';

/** The helper container's image: a shell, wget and /proc are all it needs (the same pinned image the probe uses). */
export const HELPER_IMAGE = 'busybox:1.36.1';
/** Where the app container sees the output directory: the only place it may write (read with `readOutput` only). */
export const PROFILE_MOUNT = '/vgate-prof';
/** Where the app container sees the input directory: what vgate wrote for it (the hook, the JFR settings), read-only. */
export const PROFILE_INPUT_MOUNT = '/vgate-prof-in';

/** The two host directories of a profiling round under `hostDir`: what vgate gives the app, and what the app wrote. */
export const inputDir = (hostDir: string) => join(hostDir, 'in');
export const outputDir = (hostDir: string) => join(hostDir, 'out');
/** Every helper carries this label (framework/resources/probe.ts PROBE_LABEL), so removeProbes finds it. */
export const HELPER_LABEL = 'dev.vgate.probe';

export interface DockerResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}
export type Docker = (args: string[], options?: { timeoutMs?: number }) => Promise<DockerResult>;

/** The real docker CLI, without the judge's secrets in its environment. Output is kept as bytes (a pprof is binary). */
export const realDocker: Docker = (args, options = {}) =>
  new Promise((done) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], env: withoutJudgeSecrets(process.env) });
    const out: Buffer[] = [];
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 120_000);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.on('error', (error) => {
      clearTimeout(timer);
      done({ code: null, stdout: Buffer.concat(out), stderr: `${err}${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, stdout: Buffer.concat(out), stderr: err });
    });
  });

// ---------------------------------------------------------------------------------------------------------------
// What the app container gets.
// ---------------------------------------------------------------------------------------------------------------

/** JFR settings: the two sampled events, nothing else (no thread, GC or I/O events: less in the file, less overhead). */
export const JFR_SETTINGS = `<?xml version="1.0" encoding="UTF-8"?>
<configuration version="2.0" label="vgate">
  <event name="jdk.ExecutionSample">
    <setting name="enabled">true</setting>
    <setting name="period">10 ms</setting>
  </event>
  <event name="jdk.ObjectAllocationSample">
    <setting name="enabled">true</setting>
    <setting name="throttle">150/s</setting>
    <setting name="stackTrace">true</setting>
  </event>
</configuration>
`;

/**
 * The Node hook, loaded with `--require`: SIGTERM and SIGINT become an ordinary exit (so V8's `--cpu-prof` file is
 * written, and a process that is PID 1 in its container does not ignore the signal), and, when asked, the sampling heap
 * profiler runs with the objects the garbage collector already freed included. Written to the profile directory by vgate
 * for the profiling round; it is never part of the team's image.
 */
export const NODE_HOOK = `'use strict';
const inspector = require('node:inspector');
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.VGATE_PROFILE_DIR || __dirname;
let done = false;
let session;
if (process.env.VGATE_PROFILE_ALLOC === '1') {
  try {
    session = new inspector.Session();
    session.connect();
    session.post('HeapProfiler.startSampling', {
      samplingInterval: 16384,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
  } catch {
    session = undefined;
  }
}
function finish() {
  if (done) return;
  done = true;
  const exit = () => process.exit(0);
  if (!session) return exit();
  try {
    session.post('HeapProfiler.stopSampling', (error, result) => {
      try {
        if (!error && result && result.profile)
          fs.writeFileSync(path.join(dir, 'alloc-' + process.pid + '.heapprofile'), JSON.stringify(result.profile));
      } catch {}
      exit();
    });
  } catch {
    exit();
  }
}
process.on('SIGTERM', finish);
process.on('SIGINT', finish);
`;

/** What the profiling round adds to the app's container, or undefined when the runtime needs nothing in the app. */
export function appExtraFor(settings: ProfileSettings, hostDir: string): AppExtra | undefined {
  // The output directory is the app's to write; the input directory is mounted read-only, so the pull request's code
  // cannot replace the hook or the recorder settings vgate hands its own runtime.
  const volumes = [`${outputDir(hostDir)}:${PROFILE_MOUNT}`, `${inputDir(hostDir)}:${PROFILE_INPUT_MOUNT}:ro`];
  if (settings.runtime === 'jvm') {
    const events = `filename=${PROFILE_MOUNT}/rec.jfr,dumponexit=true,settings=${PROFILE_INPUT_MOUNT}/vgate.jfc`;
    return {
      env: { JAVA_TOOL_OPTIONS: `-XX:FlightRecorderOptions=stackdepth=128 -XX:StartFlightRecording=${events}` },
      volumes,
    };
  }
  if (settings.runtime === 'node') {
    const flags = [
      ...(settings.cpu ? ['--cpu-prof', `--cpu-prof-dir=${PROFILE_MOUNT}`] : []),
      `--require=${PROFILE_INPUT_MOUNT}/vgate-hook.cjs`,
    ];
    return {
      env: {
        NODE_OPTIONS: flags.join(' '),
        VGATE_PROFILE_DIR: PROFILE_MOUNT,
        ...(settings.alloc ? { VGATE_PROFILE_ALLOC: '1' } : {}),
      },
      volumes,
    };
  }
  return undefined;
}

/**
 * Creates the two host directories of a round. The input directory (the hook, the recorder settings) is owned by vgate,
 * not writable by anyone else (0o755: its owner must still be able to remove it), its files are read-only (0o444), and the app sees it mounted `:ro`. The output directory
 * is where the app writes its profile: the app may run as any user its image names, so it cannot be limited to one
 * owner and is world-writable, with the sticky bit (0o1777) so that one process cannot remove or rename another's file.
 * Nothing in it is trusted: see `readOutput`.
 */
export function prepareProfileDir(settings: ProfileSettings, hostDir: string): void {
  rmSync(hostDir, { recursive: true, force: true });
  mkdirSync(hostDir, { recursive: true, mode: 0o755 });
  mkdirSync(inputDir(hostDir), { mode: 0o755 });
  mkdirSync(outputDir(hostDir), { mode: 0o755 });
  chmodSync(outputDir(hostDir), 0o1777);
  const give = (name: string, text: string) => {
    writeFileSync(join(inputDir(hostDir), name), text, { mode: 0o444 });
    chmodSync(join(inputDir(hostDir), name), 0o444);
  };
  if (settings.runtime === 'jvm') give('vgate.jfc', JFR_SETTINGS);
  if (settings.runtime === 'node') give('vgate-hook.cjs', NODE_HOOK);
}

// ---------------------------------------------------------------------------------------------------------------
// The helper container.
// ---------------------------------------------------------------------------------------------------------------

export interface CaptureTarget {
  /** The environment's compose project and file (framework/env/lifecycle.ts EnvState). */
  project: string;
  composeFile: string;
  /** runLabels() of the run, so the sweeps that remove a run's probes remove the helper too. */
  labels: Record<string, string>;
  /** A short name for the helper container. */
  name: string;
  /** The profile directory on the host (the app's volume). */
  hostDir: string;
  /** Random suffix source (tests pass a fixed one). */
  suffix?: string;
}

/**
 * The `docker run` arguments of the helper. It joins the app's network namespace always and its PID namespace when it
 * must signal or attach to processes (jvm, node, python). SYS_PTRACE only for python, and no other capability for any.
 */
export function helperRunArgs(
  settings: ProfileSettings,
  appContainer: string,
  name: string,
  target: CaptureTarget,
): string[] {
  const labels = Object.entries({ ...target.labels, [HELPER_LABEL]: '1' }).flatMap(([k, v]) => [
    '--label',
    `${k}=${v}`,
  ]);
  const python = settings.runtime === 'python';
  return [
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '--net',
    `container:${appContainer}`,
    ...(settings.runtime === 'go' ? [] : ['--pid', `container:${appContainer}`]),
    ...(python ? ['--cap-add', 'SYS_PTRACE', '-v', `${outputDir(target.hostDir)}:${PROFILE_MOUNT}`] : []),
    ...labels,
    python ? settings.python!.image : HELPER_IMAGE,
    'sh',
    '-c',
    'echo $$ > /tmp/self; exec sleep 2147483647',
  ];
}

/** A shell script (run in the helper) that signals every process whose program is `program` with `signal`. Pure. */
export function signalScript(program: string, signal = 'TERM'): string {
  return [
    'self=; read -r self < /tmp/self 2>/dev/null',
    'for f in /proc/[0-9]*/cmdline; do',
    '  p=${f#/proc/}; p=${p%%/*}',
    '  [ "$p" = "$$" ] && continue; [ "$p" = "$self" ] && continue',
    '  c=$(tr "\\000" " " < "$f" 2>/dev/null) || continue',
    '  case "${c%% *}" in',
    `    ${program}|*/${program}) kill -${signal} "$p" 2>/dev/null;;`,
    '  esac',
    'done',
  ].join('\n');
}

/** Prints the lowest pid of a python program (`python`, `python3.12`, gunicorn, uvicorn) in the namespace, or nothing. Pure. */
export function pythonPidScript(): string {
  return [
    'self=; read -r self < /tmp/self 2>/dev/null',
    'for f in /proc/[0-9]*/cmdline; do',
    '  p=${f#/proc/}; p=${p%%/*}',
    '  [ "$p" = "$$" ] && continue; [ "$p" = "$self" ] && continue',
    '  c=$(tr "\\000" " " < "$f" 2>/dev/null) || continue',
    '  case "${c%% *}" in',
    '    python|python[0-9]*|*/python|*/python[0-9]*|gunicorn|*/gunicorn|uvicorn|*/uvicorn) echo "$p"; break;;',
    '  esac',
    'done',
  ].join('\n');
}

/**
 * Why a profile could not be parsed, for a note. The parsers' own sentences about the format are kept; anything that
 * quotes the file (a JSON syntax error shows the text around the mistake) is not: the file is the app's, untrusted.
 */
const reason = (error: unknown): string => {
  const message = error instanceof Error ? error.message : '';
  return /["'`]|position \d+|Unexpected token/.test(message) ? 'it is not a valid profile' : message.slice(0, 200);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a capture hands back: the profiles it could read, and a sentence for everything it could not. */
export interface Captured<T> {
  /** Whatever the workload returned. */
  result: T;
  cpu?: Profile;
  alloc?: Profile;
  notes: string[];
}

export interface CaptureOptions {
  /** How long to wait for the app to exit and write its files (jvm, node). Default 45 s. */
  exitTimeoutMs?: number;
  /** Seconds of each Go CPU chunk. Default 3. */
  goChunkSeconds?: number;
  now?: () => number;
}

/** Waits until the container is no longer running; false when it still is after the limit. */
async function waitExit(docker: Docker, container: string, limitMs: number): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (Date.now() < until) {
    const state = await docker(['inspect', '--format', '{{.State.Running}}', container], { timeoutMs: 20_000 });
    if (state.code !== 0 || state.stdout.toString().trim() === 'false') return true;
    await sleep(400);
  }
  return false;
}

const files = (dir: string, pattern: RegExp): string[] => {
  try {
    return readdirSync(dir)
      .filter((f) => pattern.test(f))
      .sort();
  } catch {
    return [];
  }
};

/**
 * Runs `workload` against the app of `target` with profiling on, and returns what was captured. The app container must
 * have been started with `appExtraFor(settings, target.hostDir)`. A capture that fails is a note, never a throw; the
 * workload's own failure is rethrown after the helper is removed.
 */
export async function captureProfiles<T>(
  docker: Docker,
  settings: ProfileSettings,
  target: CaptureTarget,
  workload: () => Promise<T>,
  options: CaptureOptions = {},
): Promise<Captured<T>> {
  const notes: string[] = [];
  const suffix = target.suffix ?? Math.random().toString(16).slice(2, 8);
  const helper = `vgate-profiler-${target.name.toLowerCase().replace(/[^a-z0-9_.-]/g, '-')}-${suffix}`;
  const ps = await docker(['compose', '-p', target.project, '-f', target.composeFile, 'ps', '-q', 'app']);
  const app = ps.stdout.toString().split('\n')[0]?.trim();
  if (ps.code !== 0 || !app) {
    const result = await workload();
    return { result, notes: [`the app container was not found, so nothing was profiled: ${ps.stderr.trim()}`] };
  }
  const started = await docker(helperRunArgs(settings, app, helper, target), { timeoutMs: 180_000 });
  if (started.code !== 0) {
    const result = await workload();
    const why = started.stderr.trim().split('\n').pop() ?? '';
    return { result, notes: [`the profiler container did not start, so nothing was profiled: ${why}`] };
  }
  const exec = (command: string, timeoutMs?: number) => docker(['exec', helper, 'sh', '-c', command], { timeoutMs });
  const secondsNow = async (): Promise<number | undefined> => {
    const r = await exec('date +%s', 20_000);
    const n = Number(r.stdout.toString().trim());
    return r.code === 0 && Number.isInteger(n) && n > 1_000_000_000 ? n : undefined;
  };
  try {
    const captured =
      settings.runtime === 'go'
        ? await captureGo(docker, helper, settings, workload, notes, options)
        : settings.runtime === 'python'
          ? await capturePython(docker, helper, exec, target, settings, workload, notes)
          : await captureFiles(docker, app, exec, secondsNow, settings, target, workload, notes, options);
    return { ...captured, notes };
  } finally {
    await docker(['rm', '--force', helper], { timeoutMs: 60_000 });
  }
}

type Partial_<T> = Omit<Captured<T>, 'notes'>;

/** jvm and node: the workload runs, the runtime's processes are stopped, and the files they wrote are read. */
async function captureFiles<T>(
  docker: Docker,
  app: string,
  exec: (command: string, timeoutMs?: number) => Promise<DockerResult>,
  secondsNow: () => Promise<number | undefined>,
  settings: ProfileSettings,
  target: CaptureTarget,
  workload: () => Promise<T>,
  notes: string[],
  options: CaptureOptions,
): Promise<Partial_<T>> {
  const jvm = settings.runtime === 'jvm';
  const from = jvm ? await secondsNow() : undefined;
  const result = await workload();
  const to = jvm ? await secondsNow() : undefined;
  await exec(signalScript(jvm ? 'java' : 'node'), 30_000);
  if (!(await waitExit(docker, app, options.exitTimeoutMs ?? 45_000)))
    notes.push(
      `the app did not exit within ${Math.round((options.exitTimeoutMs ?? 45_000) / 1000)}s of SIGTERM, so its profile may be incomplete`,
    );
  const out: Partial_<T> = { result };
  if (jvm) {
    const recording = readOutput(outputDir(target.hostDir), 'rec.jfr', MAX_BYTES.jfr);
    if (recording.kind === 'refused') {
      notes.push(`the JVM's recording: ${recording.note}`);
      return out;
    }
    if (recording.kind === 'missing') {
      notes.push(
        'the JVM wrote no recording: it did not exit on SIGTERM (a start script that does not pass the signal on?), or its Java is older than 11',
      );
      return out;
    }
    const window =
      from !== undefined && to !== undefined ? { fromMs: (from - 1) * 1000, toMs: (to + 2) * 1000 } : undefined;
    if (!window)
      notes.push(
        "the app container's clock could not be read: the profile includes the JVM's start-up, not only the workload",
      );
    try {
      const jfr = parseJfr(recording.data, { window });
      if (jfr.truncated > 0)
        notes.push(
          `${jfr.truncated} sampled stack(s) were cut at the recorder's depth of 128 frames: their roots are missing`,
        );
      if (settings.cpu) out.cpu = jfr.cpu;
      if (settings.alloc) {
        out.alloc = jfr.alloc;
        if (jfr.counts.alloc === 0)
          notes.push(
            'no allocation was sampled (jdk.ObjectAllocationSample exists from JDK 16: an older JVM has none)',
          );
      }
      if (settings.cpu && jfr.counts.cpu === 0) notes.push('no CPU sample was recorded in the workload window');
    } catch (error) {
      notes.push(`the JFR recording could not be read: ${reason(error)}`);
    }
    return out;
  }
  const outDir = outputDir(target.hostDir);
  const cpuFiles = settings.cpu ? files(outDir, /\.cpuprofile$/) : [];
  const heapFiles = settings.alloc ? files(outDir, /\.heapprofile$/) : [];
  const read = <P>(names: string[], parse: (text: string) => P, what: string): P[] => {
    if (names.length > MAX_FILES)
      notes.push(`${what}: ${names.length} files were written; only the first ${MAX_FILES} were read`);
    return names.slice(0, MAX_FILES).flatMap((name) => {
      const file = readOutput(outDir, name, MAX_BYTES.json);
      if (file.kind !== 'ok') {
        if (file.kind === 'refused') notes.push(`${what}: ${file.note}`);
        return [];
      }
      try {
        return [parse(file.data.toString('utf8'))];
      } catch (error) {
        notes.push(`${what} ${printableName(name)} could not be read: ${reason(error)}`);
        return [];
      }
    });
  };
  if (settings.cpu) {
    const cpu = read(cpuFiles, parseCpuProfile, 'the CPU profile');
    if (cpu.length === 0 && cpuFiles.length === 0)
      notes.push(
        'node wrote no .cpuprofile: it did not exit on SIGTERM, or NODE_OPTIONS never reached it (a start script that clears the environment?)',
      );
    else out.cpu = mergeProfiles('cpu', cpu);
  }
  if (settings.alloc) {
    const heap = read(heapFiles, parseHeapProfile, 'the heap profile');
    if (heap.length === 0 && heapFiles.length === 0) notes.push('node wrote no allocation profile');
    else out.alloc = mergeProfiles('alloc', heap);
  }
  return out;
}

/** go: pprof over HTTP from inside the app's network namespace, while the workload runs. */
async function captureGo<T>(
  docker: Docker,
  helper: string,
  settings: ProfileSettings,
  workload: () => Promise<T>,
  notes: string[],
  options: CaptureOptions,
): Promise<Partial_<T>> {
  const port = settings.go!.pprofPort;
  const chunkSeconds = options.goChunkSeconds ?? 3;
  const fetchPprof = async (path: string, timeoutMs = 60_000): Promise<Buffer | undefined> => {
    const r = await docker(['exec', helper, 'wget', '-q', '-O', '-', `http://127.0.0.1:${port}/debug/pprof/${path}`], {
      timeoutMs,
    });
    return r.code === 0 && r.stdout.length > 0 ? r.stdout : undefined;
  };
  const out: Partial_<T> = { result: undefined as T };
  const before = settings.alloc ? await fetchPprof('allocs?gc=1') : undefined;
  if (settings.alloc && !before) {
    notes.push(
      `the app did not answer http://127.0.0.1:${port}/debug/pprof/allocs: does it serve net/http/pprof on that port? (budgets.profile.go.pprofPort)`,
    );
  }
  let running = true;
  const chunks: Profile[] = [];
  let cpuProblem: string | undefined;
  const cpuLoop = (async () => {
    while (running && settings.cpu) {
      const data = await fetchPprof(`profile?seconds=${chunkSeconds}`, (chunkSeconds + 30) * 1000);
      if (!data) {
        cpuProblem = `the app did not answer http://127.0.0.1:${port}/debug/pprof/profile: does it serve net/http/pprof on that port? (budgets.profile.go.pprofPort)`;
        return;
      }
      try {
        chunks.push(decodePprof(data, 'cpu').profile);
      } catch (error) {
        cpuProblem = `a CPU profile from the app could not be read: ${(error as Error).message}`;
        return;
      }
    }
  })();
  try {
    out.result = await workload();
  } finally {
    running = false;
    await cpuLoop;
  }
  if (settings.cpu) {
    if (cpuProblem) notes.push(cpuProblem);
    else out.cpu = mergeProfiles('cpu', chunks);
  }
  if (settings.alloc && before) {
    const data = await fetchPprof('allocs?gc=1');
    try {
      if (!data) notes.push('the app did not answer the allocs profile after the round');
      else out.alloc = subtractProfiles(decodePprof(data, 'alloc').profile, decodePprof(before, 'alloc').profile);
    } catch (error) {
      notes.push(`an allocs profile from the app could not be read: ${(error as Error).message}`);
    }
  }
  return out;
}

/** python: py-spy attached to the app's top python process, stopped (SIGINT: it then writes its file) after the workload. */
async function capturePython<T>(
  docker: Docker,
  helper: string,
  exec: (command: string, timeoutMs?: number) => Promise<DockerResult>,
  target: CaptureTarget,
  _settings: ProfileSettings,
  workload: () => Promise<T>,
  notes: string[],
): Promise<Partial_<T>> {
  const found = await exec(pythonPidScript(), 30_000);
  const pid = found.stdout.toString().trim().split('\n')[0];
  if (found.code !== 0 || !/^\d+$/.test(pid)) {
    notes.push('no python process was found in the app container, so nothing was profiled');
    return { result: await workload() };
  }
  const output = `${PROFILE_MOUNT}/pyspy.json`;
  const running = docker(
    [
      'exec',
      helper,
      'sh',
      '-c',
      `echo $$ > /tmp/pyspy.pid; exec py-spy record --pid ${pid} --subprocesses --rate 100 --format speedscope --output ${output}`,
    ],
    { timeoutMs: 6 * 3600_000 },
  );
  await sleep(1500);
  let result: T;
  try {
    result = await workload();
  } finally {
    await exec('kill -INT "$(cat /tmp/pyspy.pid)" 2>/dev/null', 30_000);
  }
  const ended = await running;
  const spy = readOutput(outputDir(target.hostDir), 'pyspy.json', MAX_BYTES.json);
  if (spy.kind !== 'ok') {
    notes.push(
      spy.kind === 'refused'
        ? `py-spy's profile: ${spy.note}`
        : `py-spy wrote no profile (exit ${String(ended.code)}): ${ended.stderr.trim().split('\n').pop() ?? 'no message'}; it needs SYS_PTRACE and permission to attach to the app's process`,
    );
    return { result };
  }
  try {
    return { result, cpu: parseSpeedscope(spy.data.toString('utf8')) };
  } catch (error) {
    notes.push(`the py-spy profile could not be read: ${reason(error)}`);
    return { result };
  }
}
