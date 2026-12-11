/**
 * What the commands that run a copy of the service share (`vgate mutate`, `vgate resources`): a scratch copy of the
 * working tree, the app started there the way the service runs, its API tests run against it, and the sweep that
 * removes what a run stopped hard (SIGKILL, a crash, a closed terminal) left behind.
 *
 * Nothing here touches the user's working tree, stack or reports: every scratch copy is a git worktree under the
 * temp dir with its own reports dir, and so its own environment (the labels of framework/env/lifecycle.ts).
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { loadService, type ServiceConfig } from '../framework/config.ts';
import type { AppExtra } from '../framework/env/generate.ts';
import { envDown, envUp, type EnvState } from '../framework/env/lifecycle.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { mainProjectArgs } from '../framework/ui/projects.ts';
import type { ChangeSet } from './affected.ts';
import { git } from './guard.ts';
import { parseJunit, testcases, type TestSummary } from './junit.ts';
import { prepare, stepEnv, toolEnv, type Runtime } from './runtime.ts';

export interface Ran {
  code: number | null;
  out: string;
  timedOut: boolean;
  durationMs: number;
}

/** The process groups this run started and that are still running: an interrupt stops them before cleaning up. */
export const children = new Set<number>();

/** Runs a program to the end (or kills its whole process group at `timeoutMs`), keeping its output. */
export function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; live?: boolean } = {},
): Promise<Ran> {
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    if (child.pid !== undefined) children.add(child.pid);
    let out = '';
    let timedOut = false;
    const take = (chunk: Buffer) => {
      out += chunk.toString();
      if (options.live) process.stderr.write(chunk);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            try {
              process.kill(-(child.pid ?? 0), 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          }, options.timeoutMs);
    const finish = (code: number | null) => {
      if (timer) clearTimeout(timer);
      if (child.pid !== undefined) children.delete(child.pid);
      done({ code, out, timedOut, durationMs: Date.now() - started });
    };
    child.on('error', (error) => ((out += error.message), finish(null)));
    child.on('close', (code) => finish(code));
  });
}

export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

export async function healthy(url: string, seconds: number): Promise<boolean> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(3000) })).ok) return true;
    } catch {
      /* not yet */
    }
    if (Date.now() > deadline) return false;
    await sleep(1000);
  }
}

export const tail = (text: string, lines = 6) =>
  text
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '')
    .slice(-lines)
    .join('\n');

/** A scratch copy of the working tree: a worktree at HEAD, the uncommitted changes, the untracked files. */
export function scratchCopy(
  project: ProjectConfig,
  change: ChangeSet,
  service: string,
  prefix = 'vgate-mutate-',
): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  rmSync(dir, { recursive: true, force: true });
  const added = git(change.top, ['worktree', 'add', '--detach', '--quiet', dir, 'HEAD']);
  if (added.code !== 0) throw new Error(`could not create a scratch worktree: ${added.err.trim()}`);
  const diff = spawnSync('git', ['diff', '--binary', '--no-ext-diff', 'HEAD'], {
    cwd: change.top,
    maxBuffer: 1 << 28,
  });
  if (diff.status !== 0) throw new Error(`could not read the uncommitted changes: ${diff.stderr.toString()}`);
  if (diff.stdout.length > 0) {
    const applied = spawnSync('git', ['apply', '--binary', '--whitespace=nowarn', '-'], {
      cwd: dir,
      input: diff.stdout,
    });
    if (applied.status !== 0)
      throw new Error(`could not copy the uncommitted changes: ${applied.stderr.toString().trim()}`);
  }
  const reports = relative(change.top, join(realpathSync(project.root), relative(project.root, project.reportsDir)));
  const services = `${change.prefix}${project.servicesDirName}/`;
  const others = git(change.top, ['ls-files', '-z', '--others', '--exclude-standard']).out.split('\0');
  for (const file of others) {
    if (file === '' || file === reports || file.startsWith(`${reports}/`)) continue;
    // vgate's own links beside the services (to the runtime): the scratch copy gets its own from prepare().
    if (
      file.startsWith(services) &&
      /^(node_modules|tsconfig\.json|package\.json)(\/|$)/.test(file.slice(services.length))
    )
      continue;
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    cpSync(join(change.top, file), join(dir, file));
  }
  // The contract types the tests are typed against are generated, never committed: bring the service's along.
  const generated = join(project.servicesDir, service, 'generated');
  if (existsSync(generated))
    cpSync(generated, join(dir, change.prefix, project.servicesDirName, service, 'generated'), { recursive: true });
  return dir;
}

/** Removes a scratch worktree (and its directory, whatever git says). */
export function removeScratch(gitTop: string, dir: string): void {
  git(gitTop, ['worktree', 'remove', '--force', dir]);
  rmSync(dir, { recursive: true, force: true });
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** When a process started (ms), from `ps`; undefined when that cannot be told. */
function startTime(pid: number): number | undefined {
  const ps = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
  const at = ps.status === 0 ? Date.parse(ps.stdout.trim()) : NaN;
  return Number.isNaN(at) ? undefined : at;
}

/**
 * Is `pid` still the process a run marker recorded (written at `startedAt`)? A pid is reused once its process is gone
 * (a reboot, days later): the run's own process started before its marker was written, an app it started after. `ps`
 * shows whole seconds.
 */
export function sameProcess(pid: number, startedAt: string, role: 'run' | 'app'): boolean {
  if (!alive(pid)) return false;
  const started = startTime(pid);
  const written = Date.parse(startedAt);
  if (started === undefined || Number.isNaN(written)) return role === 'run'; // unknown: never kill, never sweep a run
  return role === 'run' ? started <= written + 1000 : started >= written - 1000;
}

export function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Removes what a run left of one scratch copy: its sealed environment (found by the labels of its reports dir), a
 * host app its stack.sh started, the images built in it (labelled, tagged or not), and the worktree. What was
 * removed, in words. The caller prunes the worktrees and removes its marker.
 */
export async function sweepScratch(
  copy: { scratch: string; scratchReports: string; gitTop: string; startedAt: string },
  service: string,
  imageWord = 'mutant',
): Promise<string[]> {
  const removed: string[] = [];
  if (await envDown(copy.scratchReports, service)) removed.push('its sealed environment');
  // A host app its stack.sh started (lib.sh keeps the pid of each app it starts).
  const pids = join(copy.scratchReports, 'stack');
  if (existsSync(pids))
    for (const file of readdirSync(pids).filter((f) => f.endsWith('.pid'))) {
      const pid = Number(readFileSync(join(pids, file), 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && sameProcess(pid, copy.startedAt, 'app')) {
        killGroup(pid, 'SIGTERM');
        removed.push(`a host app (pid ${pid})`);
      }
    }
  // Images built in the copy carry the run's labels, tagged, untagged or intermediate (`--all`): a child goes before
  // its parent, so what a first pass cannot remove goes on a second.
  const labelled = async () => {
    const listed = await run('docker', [
      'images',
      '--all',
      '--quiet',
      '--filter',
      `label=dev.vgate.reports=${resolve(copy.scratchReports)}`,
    ]);
    return listed.code === 0
      ? [
          ...new Set(
            listed.out
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean),
          ),
        ]
      : [];
  };
  const ids = await labelled();
  if (ids.length > 0) {
    await run('docker', ['image', 'rm', '--force', ...ids]);
    const left = await labelled();
    if (left.length > 0) await run('docker', ['image', 'rm', '--force', ...left]);
    removed.push(`${ids.length} ${imageWord} image(s)`);
  }
  if (existsSync(copy.scratch)) {
    removeScratch(copy.gitTop, copy.scratch);
    removed.push('its scratch worktree');
  }
  return removed;
}

/** How the app of a scratch copy runs. */
export type StackHow = 'declared-rebuild' | 'declared-restart' | 'script-restart';

/** The running app, however the service starts: restartable with or without a mutant in place. */
export interface Stack {
  how: StackHow;
  healthUrl: string;
  /** Rebuilds and restarts with the code now in the scratch tree. `undefined`: up and healthy. */
  restart(): Promise<{ problem?: 'build' | 'start'; detail?: string }>;
  stop(): Promise<void>;
}

export async function startStack(
  scratch: ProjectConfig,
  runtime: Runtime,
  service: string,
  env: string,
  live: boolean,
  /** A `vgate resources` run: dependencies that can count their work turn their counters on. */
  measure = false,
  /** A profiling round: what is added to the app's container only (framework/profile/capture.ts). */
  appExtra?: AppExtra,
  /** The directory name of the environment's files under <reports>/env (framework/env/lifecycle.ts EnvOptions.dirName). */
  dirName?: string,
): Promise<Stack> {
  const svc = loadService(service, env, scratch.root);
  const reload = () => loadService(service, env, scratch.root);
  const healthOf = (s: ServiceConfig) => `${s.env.baseUrl}${s.env.healthPath ?? '/'}`;
  if (svc.environment) {
    const decl = svc.environment;
    const up = () =>
      envUp({
        service,
        decl,
        reportsDir: scratch.reportsDir,
        live: false,
        projectRoot: scratch.root,
        measure,
        appExtra,
        dirName,
      });
    let state: EnvState = await up();
    const images = new Set<string>();
    const remember = async () => {
      if (!state.appImage) return;
      const id = await run('docker', ['image', 'inspect', '--format', '{{.Id}}', state.appImage]);
      if (id.code === 0) images.add(id.out.trim());
    };
    await remember();
    const compose = (args: string[]) =>
      run('docker', ['compose', '-p', state.project, '-f', state.composeFile, ...args], { live: false });
    const rebuild = state.appInside && decl.app.build !== undefined;
    return {
      how: rebuild ? 'declared-rebuild' : 'declared-restart',
      healthUrl: healthOf(reload()),
      async restart() {
        if (rebuild) {
          const built = await compose(['build', 'app']);
          if (built.code !== 0) return { problem: 'build', detail: tail(built.out) };
          await remember();
          const started = await compose(['up', '-d', '--no-deps', '--force-recreate', 'app']);
          if (started.code !== 0) return { problem: 'start', detail: tail(started.out) };
        } else {
          try {
            state = await up();
          } catch (error) {
            return { problem: 'start', detail: tail((error as Error).message) };
          }
        }
        return (await healthy(healthOf(reload()), 60))
          ? {}
          : { problem: 'start', detail: 'the app did not become healthy' };
      },
      async stop() {
        await envDown(scratch.reportsDir, service);
        if (images.size > 0) await run('docker', ['image', 'rm', '--force', ...images]);
      },
    };
  }

  // A service started by its stack.sh: restarted the same way, in the scratch tree.
  const script = join(scratch.servicesDir, service, 'stack.sh');
  if (!existsSync(script)) throw new Error(`${service} declares no environment and has no stack.sh`);
  const ready = prepare(scratch, runtime, live);
  if (!ready.ok) throw new Error(ready.error ?? 'the vgate runtime is not ready');
  const stack = (action: 'up' | 'down') =>
    run('bash', [script, action], {
      cwd: scratch.root,
      env: { ...toolEnv(), ...stepEnv(scratch, runtime), SERVICE: service, TEST_ENV: env },
      timeoutMs: 180_000,
    });
  const first = await stack('up');
  if (first.code !== 0) throw new Error(`${service} did not start in the scratch copy:\n${tail(first.out, 12)}`);
  return {
    how: 'script-restart',
    healthUrl: healthOf(svc),
    async restart() {
      await stack('down');
      const again = await stack('up');
      if (again.code !== 0) return { problem: 'start', detail: tail(again.out) };
      return (await healthy(healthOf(svc), 60)) ? {} : { problem: 'start', detail: 'the app did not become healthy' };
    },
    async stop() {
      await stack('down');
    },
  };
}

export interface TestRun {
  summary?: TestSummary;
  /** Every test case that ran (file and full title). */
  cases: Array<{ file: string; title: string }>;
  code: number | null;
  timedOut: boolean;
  durationMs: number;
  out: string;
  /** The RUN_ID the tests ran with: their observed-call feed is <reports>/observed/<runId>-w*.jsonl. */
  runId?: string;
  /**
   * Set when the run proved nothing: the projects could not be named, Playwright wrote no JUnit report, or no test
   * ran. A caller that gets one must fail closed, never read the empty result as a pass.
   */
  error?: string;
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Playwright filters for exactly these tests: their files (anchored) and their own titles (the last part of the
 * report's title). Exported for the tests.
 */
export function filtersFor(tests: Array<{ file: string; title: string }>): string[] {
  const files = [...new Set(tests.map((t) => t.file))].map((f) => `${escapeRegex(f)}$`);
  const titles = [...new Set(tests.map((t) => t.title.split(' › ').pop() ?? t.title))].map(escapeRegex);
  return [...files, '--grep', titles.join('|')];
}

/** The service's API tests (not the fault tests, which pause containers) against the running scratch app. */
export async function runTests(
  scratch: ProjectConfig,
  runtime: Runtime,
  service: string,
  env: string,
  options: {
    stopAtFirstFailure: boolean;
    timeoutMs?: number;
    only?: Array<{ file: string; title: string }>;
    /** Playwright --grep: only the tests whose title matches. */
    grep?: string;
    /** Only these spec files (relative to the service's tests directory), every test in them. */
    files?: string[];
    /** More environment variables for the test run (`vgate resources`: the work feed and one worker). */
    env?: Record<string, string>;
  },
): Promise<TestRun> {
  const junit = join(scratch.reportsDir, 'junit', 'playwright-api.xml');
  rmSync(junit, { force: true });
  const runId = randomBytes(3).toString('hex');
  // The service's own projects (`api`, or one per declared browser): never a literal name that may not exist.
  let projects: string[];
  try {
    projects = mainProjectArgs(join(scratch.servicesDir, service));
  } catch (error) {
    const message = `the service's test projects cannot be determined: ${(error as Error).message}`;
    return { cases: [], code: null, timedOut: false, durationMs: 0, out: message, runId, error: message };
  }
  const ran = await run(
    join(runtime.root, 'node_modules', '.bin', 'playwright'),
    [
      'test',
      '--config',
      join(runtime.root, 'playwright.config.ts'),
      ...projects,
      '--pass-with-no-tests',
      ...(options.stopAtFirstFailure ? ['--max-failures', '1'] : []),
      ...(options.only ? filtersFor(options.only) : []),
      ...(options.grep !== undefined ? ['--grep', options.grep] : []),
      ...(options.files ?? []).map((file) => `(^|/)${escapeRegex(file)}$`),
    ],
    {
      cwd: runtime.root,
      env: {
        ...toolEnv(),
        ...stepEnv(scratch, runtime),
        SERVICE: service,
        TEST_ENV: env,
        PW_SUITE: 'api',
        RUN_ID: runId,
        ...options.env,
      },
      timeoutMs: options.timeoutMs,
    },
  );
  const xml = existsSync(junit) ? readFileSync(junit, 'utf8') : undefined;
  const summary = xml === undefined ? undefined : parseJunit(xml);
  const cases = xml === undefined ? [] : testcases(xml);
  const error =
    xml === undefined
      ? `Playwright wrote no JUnit report (projects ${projects.filter((a) => a !== '--project').join(', ')}): ${ran.out.slice(-300)}`
      : cases.length === 0
        ? 'no test ran: an empty run proves nothing'
        : undefined;
  return {
    summary,
    cases,
    code: ran.code,
    timedOut: ran.timedOut,
    durationMs: ran.durationMs,
    out: ran.out,
    runId,
    ...(error ? { error } : {}),
  };
}
