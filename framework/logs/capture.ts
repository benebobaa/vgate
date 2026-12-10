/**
 * The log capture of a run (docs/logs.md): everything the app writes to stdout and stderr, from the moment it starts to
 * the moment the environment goes down, in `<reports>/logs/<service>/app.log`. Raw and local: it may hold what the check
 * is looking for, so it is never pushed and never printed. A sealed environment's app container is followed with
 * `docker compose logs --follow --timestamps`; a host app (`environment.app.command`) writes into the file itself.
 *
 * Files of a service, in `<reports>/logs/<service>/`:
 *   capture.json   how the capture runs (this module)
 *   app.log        the captured lines
 *   secrets.json   the values the environment handed out (known.ts)
 *   known/*.jsonl  values the tests' helpers received or used (known.ts)
 *   tests/*.jsonl  each test's trace id and time window (trace.ts)
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { withoutJudgeSecrets } from '../../packages/verification/secrets.ts';

export interface CaptureInfo {
  schema: 'vgate.logs-capture/1';
  service: string;
  kind: 'docker' | 'host';
  /** The process that feeds the capture: the follower of a container, or the host app itself. */
  pid?: number;
  /** Each line starts with Docker's timestamp (a host app's output has none). */
  stamped: boolean;
  startedAt: string;
  /** When the app answered its health check, and how many lines the capture held then (a host app: no timestamps). */
  readyAt?: string;
  readyLine?: number;
  /** Docker's clock minus this machine's clock when the capture started, in milliseconds. */
  clockSkewMs: number;
  /** A container capture: the compose project and file, to count what Docker holds against what was captured. */
  project?: string;
  composeFile?: string;
}

export const logsDirOf = (reportsDir: string, service: string): string => join(reportsDir, 'logs', service);
export const captureFileOf = (reportsDir: string, service: string): string =>
  join(logsDirOf(reportsDir, service), 'app.log');
const infoFile = (reportsDir: string, service: string): string => join(logsDirOf(reportsDir, service), 'capture.json');

/** A fresh run starts with an empty directory: nothing of an earlier environment stands in for this one. */
export function resetLogs(reportsDir: string, service: string): void {
  rmSync(logsDirOf(reportsDir, service), { recursive: true, force: true });
  mkdirSync(logsDirOf(reportsDir, service), { recursive: true });
}

export function readCapture(reportsDir: string, service: string): CaptureInfo | undefined {
  try {
    const info = JSON.parse(readFileSync(infoFile(reportsDir, service), 'utf8')) as CaptureInfo;
    return info.schema === 'vgate.logs-capture/1' ? info : undefined;
  } catch {
    return undefined;
  }
}

function write(reportsDir: string, info: CaptureInfo): void {
  mkdirSync(logsDirOf(reportsDir, info.service), { recursive: true });
  writeFileSync(infoFile(reportsDir, info.service), JSON.stringify(info, null, 2));
}

/** Docker's clock minus this machine's, so that a line's time can be compared with a test's. 0 when unknown. */
export function dockerClockSkewMs(): number {
  const before = Date.now();
  const ran = spawnSync('docker', ['info', '--format', '{{.SystemTime}}'], {
    encoding: 'utf8',
    env: withoutJudgeSecrets(process.env),
    timeout: 10_000,
  });
  const after = Date.now();
  if (ran.status !== 0) return 0;
  const daemon = Date.parse(ran.stdout.trim());
  return Number.isNaN(daemon) ? 0 : Math.round(daemon - (before + after) / 2);
}

/** Follows the app container from its first line, in a process of its own that outlives this command. */
export function startDockerCapture(
  reportsDir: string,
  service: string,
  target: { project: string; composeFile: string },
): CaptureInfo {
  mkdirSync(logsDirOf(reportsDir, service), { recursive: true });
  const file = captureFileOf(reportsDir, service);
  const out = openSync(file, 'a');
  const info: CaptureInfo = {
    schema: 'vgate.logs-capture/1',
    service,
    kind: 'docker',
    stamped: true,
    startedAt: new Date().toISOString(),
    clockSkewMs: dockerClockSkewMs(),
    project: target.project,
    composeFile: target.composeFile,
  };
  try {
    const child = spawn(
      'docker',
      [
        'compose',
        '-p',
        target.project,
        '-f',
        target.composeFile,
        'logs',
        '--follow',
        '--timestamps',
        '--no-color',
        '--no-log-prefix',
        'app',
      ],
      { detached: true, stdio: ['ignore', out, out], env: withoutJudgeSecrets(process.env) },
    );
    child.on('error', () => undefined);
    child.unref();
    info.pid = child.pid;
  } finally {
    closeSync(out);
  }
  write(reportsDir, info);
  return info;
}

/** A host app writes its own output into the capture file: the capture is the app's pid and the file. */
export function hostCaptureFile(reportsDir: string, service: string): string {
  mkdirSync(logsDirOf(reportsDir, service), { recursive: true });
  return captureFileOf(reportsDir, service);
}

export function registerHostCapture(reportsDir: string, service: string, pid: number): CaptureInfo {
  const info: CaptureInfo = {
    schema: 'vgate.logs-capture/1',
    service,
    kind: 'host',
    stamped: false,
    startedAt: new Date().toISOString(),
    clockSkewMs: 0,
    ...(pid > 0 ? { pid } : {}),
  };
  write(reportsDir, info);
  return info;
}

/** Notes when the app answered, so that lines written before it are the start-up's. */
export function markReady(reportsDir: string, service: string): void {
  const info = readCapture(reportsDir, service);
  if (!info) return;
  info.readyAt = new Date().toISOString();
  try {
    info.readyLine = lineCountSync(captureFileOf(reportsDir, service));
  } catch {
    /* the file is read for what it holds later */
  }
  write(reportsDir, info);
}

export function pidAlive(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Stops the follower of a container capture; the file and what it holds stay for the check. */
export function stopCapture(reportsDir: string, service: string): void {
  const info = readCapture(reportsDir, service);
  if (!info || info.kind !== 'docker' || info.pid === undefined) return;
  try {
    process.kill(-info.pid, 'SIGTERM');
  } catch {
    try {
      process.kill(info.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
}

export interface CaptureState {
  running: boolean;
  /** Why it is not: said in the finding and in what the helper throws. */
  reason?: string;
}

/** Is the capture feeding its file now? A follower that exited, or a file that is gone, is not. */
export function captureState(reportsDir: string, service: string): CaptureState {
  const info = readCapture(reportsDir, service);
  if (!info) return { running: false, reason: 'no log capture was started for this run' };
  if (!existsSync(captureFileOf(reportsDir, service))) return { running: false, reason: 'the capture file is gone' };
  if (info.kind === 'docker' && !pidAlive(info.pid))
    return { running: false, reason: `the log follower (pid ${info.pid ?? '?'}) is no longer running` };
  return { running: true };
}

export function lineCountSync(file: string): number {
  if (!existsSync(file)) return 0;
  return countLines(readFileSync(file));
}

/** Lines in a buffer: every newline, plus a last line that has none. */
export function countLines(bytes: Buffer | string): number {
  const text = typeof bytes === 'string' ? bytes : bytes.toString('utf8');
  if (text === '') return 0;
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
  return text.endsWith('\n') ? n : n + 1;
}

export function lineCountOf(file: string): Promise<number> {
  return new Promise((done, fail) => {
    let n = 0;
    let last = 0x0a;
    let any = false;
    createReadStream(file)
      .on('data', (chunk) => {
        const buffer = chunk as Buffer;
        any = true;
        for (const byte of buffer) if (byte === 0x0a) n++;
        last = buffer[buffer.length - 1];
      })
      .on('error', fail)
      .on('end', () => done(any && last !== 0x0a ? n + 1 : n));
  });
}

/** How many lines Docker holds for the app container: what a complete capture has. undefined when it cannot be asked. */
export function dockerLineCount(info: CaptureInfo): Promise<number | undefined> {
  if (info.kind !== 'docker' || !info.project || !info.composeFile) return Promise.resolve(undefined);
  return new Promise((done) => {
    const child = spawn(
      'docker',
      ['compose', '-p', info.project!, '-f', info.composeFile!, 'logs', '--no-color', '--no-log-prefix', 'app'],
      { stdio: ['ignore', 'pipe', 'pipe'], env: withoutJudgeSecrets(process.env) },
    );
    let n = 0;
    let last = 0x0a;
    let any = false;
    child.stdout.on('data', (chunk: Buffer) => {
      any = true;
      for (const byte of chunk) if (byte === 0x0a) n++;
      last = chunk[chunk.length - 1];
    });
    child.stderr.on('data', (chunk: Buffer) => {
      any = true;
      for (const byte of chunk) if (byte === 0x0a) n++;
      last = chunk[chunk.length - 1];
    });
    child.on('error', () => done(undefined));
    child.on('close', (code) => done(code === 0 ? (any && last !== 0x0a ? n + 1 : n) : undefined));
  });
}

/**
 * Waits until the capture holds as many lines as Docker does, so that what the app wrote during the tests has arrived
 * before it is judged; a capture that cannot catch up lost lines. Pure over its two readers, so it is tested without
 * Docker.
 */
export async function settleCapture(options: {
  held: () => Promise<number>;
  expected: () => Promise<number | undefined>;
  timeoutMs?: number;
  stepMs?: number;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const deadline = Date.now() + (options.timeoutMs ?? 8_000);
  const expected = await options.expected();
  if (expected === undefined) return { ok: true };
  let held = await options.held();
  while (held < expected && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, options.stepMs ?? 200));
    held = await options.held();
  }
  return held >= expected
    ? { ok: true }
    : { ok: false, reason: `the capture holds ${held} of the ${expected} lines Docker has: lines were lost` };
}
