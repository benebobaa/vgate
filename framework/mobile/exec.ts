/**
 * Every external command of the mobile driver (adb, emulator, avdmanager, sdkmanager, xcrun, maestro, a service's
 * build command) goes through an `Executor`, so the tests replace it and no device is ever needed. The default one
 * starts the program with the environment minus the judge's secrets (packages/verification/secrets.ts): a service's
 * build command and a Maestro flow's scripts are the pull request's code and must never read a signing key.
 */
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { withoutJudgeSecrets } from '../../packages/verification/secrets.ts';

export interface ExecOptions {
  cwd?: string;
  /** Added to the environment (which is the process's, without the judge's secrets). */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Written to the program's stdin, then closed. */
  input?: string;
}

export interface ExecResult {
  /** Exit code; null when the program could not be started, was killed or timed out. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** The program does not exist (ENOENT). */
  missing: boolean;
  timedOut: boolean;
}

export interface StartOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Where the program's output goes. */
  logFile?: string;
}

export interface Executor {
  /** Runs a program to the end. Never rejects: a failure to start is `code: null`. */
  run(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  /** Starts a program that outlives this process (an emulator); returns its pid. */
  start(command: string, args: string[], options?: StartOptions): { pid?: number };
}

const DEFAULT_TIMEOUT_MS = 120_000;
/** Grace period between SIGTERM and SIGKILL when stopping a timed-out process group. */
const KILL_GRACE_MS = 5_000;
/** A program that prints more than this is cut: the driver reads lines, never whole logs. */
const MAX_OUTPUT = 16 * 1024 * 1024;
const POSIX = process.platform !== 'win32';

/** The environment a mobile command runs with. Exported so the tests can pin it. */
export function commandEnv(extra?: NodeJS.ProcessEnv, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return withoutJudgeSecrets({ ...base, ...extra });
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export const defaultExecutor: Executor = {
  run(command, args, options = {}) {
    return new Promise((done) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let missing = false;
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const destroyStdio = () => {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      const killGroup = (signal: NodeJS.Signals) => {
        if (child.pid === undefined) return;
        if (POSIX) {
          try {
            process.kill(-child.pid, signal);
            return;
          } catch {
            // ESRCH: group already gone; fall through to direct child kill just in case.
          }
        }
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      };
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!timedOut && killTimer) clearTimeout(killTimer);
        done({ code, stdout, stderr, missing, timedOut });
      };
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: commandEnv(options.env),
        detached: POSIX,
        stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
        destroyStdio();
        killTimer = setTimeout(() => {
          killGroup('SIGKILL');
          finish(null);
        }, KILL_GRACE_MS);
        killTimer.unref();
      }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT) stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_OUTPUT) stderr += chunk.toString('utf8');
      });
      child.on('error', (error) => {
        missing = 'code' in error && error.code === 'ENOENT';
        stderr += `${command}: ${error.message}\n`;
        if (killTimer) clearTimeout(killTimer);
        finish(null);
      });
      child.on('exit', () => {
        if (!timedOut) return;
        destroyStdio();
        if (killTimer && (child.pid === undefined || !POSIX || !groupAlive(child.pid))) clearTimeout(killTimer);
        finish(null);
      });
      child.on('close', (code) => {
        if (timedOut && killTimer && (child.pid === undefined || !POSIX || !groupAlive(child.pid)))
          clearTimeout(killTimer);
        finish(timedOut ? null : code);
      });
      if (options.input !== undefined && child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(options.input);
      }
    });
  },
  start(command, args, options = {}) {
    const fd = options.logFile ? openSync(options.logFile, 'a') : undefined;
    try {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: commandEnv(options.env),
        detached: true,
        stdio: ['ignore', fd ?? 'ignore', fd ?? 'ignore'],
      });
      child.on('error', () => {});
      child.unref();
      return { pid: child.pid };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  },
};

/** Stdout and stderr together, trimmed: what a person would have seen. */
export const outputOf = (result: ExecResult): string => `${result.stdout}${result.stderr}`.trim();

/** The first non-empty line of some output, at most `max` characters: for an error message, never a whole log. */
export function firstLine(text: string, max = 300): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '');
  return (line ?? '').slice(0, max);
}
