/**
 * The deterministic re-check of an agent runner (docs/agents.md rules 1-3): what the runner itself runs, never the
 * agent, on a fresh checkout that holds the commit and the agent's test files and nothing else the agent wrote.
 *
 * The real checks run vgate's own gate (`vgate up`, `vgate gate`, `vgate down`, as subprocesses of this vgate) and the
 * agent's tests alone against the service started from the tree (the way `vgate mutate` does). Tests inject their
 * own (cli/runner-serve.test.ts): the real ones need the service's stack.
 */
import { spawn } from 'node:child_process';
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, sep } from 'node:path';
import { readProject } from '../framework/project.ts';
import { invocation } from './hook.ts';
import { parseTestcases } from './junit.ts';
import { prepare, toolEnv, type Runtime } from './runtime.ts';
import { children, killGroup, runTests, startStack, type Stack } from './scratch.ts';

/** Only the JUnit filenames Playwright is configured to write (playwright.config.ts / cli/gate.ts). */
export const PLAYWRIGHT_JUNIT_FILES = /^playwright-(api|faults)\.xml$/;

/** One test case as the runner saw it run: its file (relative to the service's tests directory) and full title. */
export interface Case {
  file: string;
  title: string;
  result: 'pass' | 'fail' | 'skipped';
}

export interface GateRun {
  /** The gate's own verdict; `error` when it did not run to a verdict (the stack did not start, say). */
  verdict: 'pass' | 'fail' | 'error';
  cases: Case[];
  /** The end of what it printed, for the log artifact. */
  log: string;
  /** Why the gate could not run or collect evidence. */
  error?: string;
  /** True when the re-check container or evidence collection itself failed (job must fail, never PASS+NOTES). */
  executionError?: boolean;
}

export interface TestsRun {
  cases: Case[];
  log: string;
  /** Why the tests could not run at all. */
  error?: string;
  /** True when the re-check container or evidence collection itself failed (job must fail, never PASS+NOTES). */
  executionError?: boolean;
}

/** A checkout to check: its top (what a container mounts) and the project inside it (vgate.yaml's directory). */
export interface Where {
  top: string;
  root: string;
}

export interface Checks {
  /**
   * `vgate gate` for `service` in the project at `root`, the agent's tests included. Evidence files it wants pushed
   * (JUnit, logs) go under `out`.
   */
  gate(where: Where, service: string, out: string, signal: AbortSignal): Promise<GateRun>;
  /** Only `files` (relative to the service's tests directory) of `service`, against the app built from `root`. */
  tests(where: Where, service: string, files: string[], out: string, signal: AbortSignal): Promise<TestsRun>;
}

/** The test cases of JUnit reports, with their results (parsed safely without CDATA/system-out/system-err spoofing). */
export function casesOf(xml: string): Case[] {
  return parseTestcases(xml);
}

/**
 * A directory inside `root` as it really is: undefined when it, or the way to it, leaves `root` (a symlink the code under
 * test planted), or is not a directory.
 */
export function dirInside(root: string, dir: string): string | undefined {
  try {
    const realRoot = realpathSync(root);
    const real = realpathSync(dir);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) return undefined;
    return lstatSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The regular files directly in `dir` (inside `root`) matching `name`: never a symlink, never through one. Copied to
 * `copyTo` (the runner's own reports directory) when given.
 */
export function regularFiles(root: string, dir: string, name: RegExp, copyTo?: string): string[] {
  const real = dirInside(root, dir);
  if (!real) return [];
  const out: string[] = [];
  for (const entry of readdirSync(real).sort()) {
    const file = join(real, entry);
    if (!name.test(entry) || !lstatSync(file).isFile()) continue;
    out.push(file);
    if (copyTo) {
      mkdirSync(copyTo, { recursive: true });
      copyFileSync(file, join(copyTo, entry), constants.COPYFILE_EXCL);
    }
  }
  return out;
}

export function junitCases(root: string, dir: string, since: number, copyTo?: string): Case[] {
  const files = regularFiles(root, dir, PLAYWRIGHT_JUNIT_FILES).filter(
    (file) => lstatSync(file).mtimeMs >= since - 1000,
  );
  const cases: Case[] = [];
  for (const file of files) {
    cases.push(...casesOf(readFileSync(file, 'utf8')));
    if (copyTo) {
      mkdirSync(copyTo, { recursive: true });
      copyFileSync(file, join(copyTo, basename(file)), constants.COPYFILE_EXCL);
    }
  }
  return cases;
}

/** Runs this vgate with `args`, killing its process group when `signal` aborts. */
function vgate(
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ code: number | null; out: string }> {
  const [command, ...pre] = invocation();
  return new Promise((done) => {
    const child = spawn(command, [...pre, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    if (child.pid !== undefined) children.add(child.pid);
    let out = '';
    const take = (chunk: Buffer) => {
      out = (out + chunk.toString()).slice(-200_000);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const stop = () => child.pid !== undefined && killGroup(child.pid, 'SIGKILL');
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener('abort', stop, { once: true });
    const finish = (code: number | null) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (child.pid !== undefined) children.delete(child.pid);
      done({ code, out });
    };
    child.on('error', (error) => ((out += error.message), finish(null)));
    child.on('close', finish);
  });
}

/**
 * The checks as `vgate runner serve` runs them. `env` is the runner's environment: the judge's secrets are stripped
 * before any of it reaches the code under test (toolEnv).
 */
export function realChecks(runtime: Runtime, env: NodeJS.ProcessEnv, testEnv = 'local'): Checks {
  const childEnv = toolEnv(env);
  return {
    async gate({ root }, service, out, signal) {
      const started = Date.now();
      const common = ['--service', service, '--root', root, '--env', testEnv, '--json'];
      const up = await vgate(['up', ...common], childEnv, signal, 15 * 60_000);
      let log = `$ vgate up --service ${service}\n${up.out.slice(-4000)}\n`;
      try {
        if (up.code !== 0) return { verdict: 'error', cases: [], log };
        const ran = await vgate(['gate', ...common], childEnv, signal, 60 * 60_000);
        log += `$ vgate gate --service ${service}\n${ran.out.slice(-20_000)}\n`;
        let verdict: GateRun['verdict'] = 'error';
        try {
          const result = JSON.parse(ran.out) as { data?: { verdict?: unknown } };
          if (result.data?.verdict === 'pass' || result.data?.verdict === 'fail') verdict = result.data.verdict;
        } catch {
          /* not a result envelope: the gate did not get to a verdict */
        }
        // What the gate wrote, read only inside the checkout and never through a link (the code under test ran there).
        try {
          const reports = readProject(root).reportsDir;
          const cases = junitCases(root, join(reports, 'junit'), started, join(out, 'junit'));
          regularFiles(root, join(reports, 'gate'), /\.log$/, join(out, 'gate'));
          return { verdict, cases, log };
        } catch (error) {
          return {
            verdict: 'error',
            cases: [],
            log,
            error: `failed to collect gate evidence: ${(error as Error).message}`,
            executionError: true,
          };
        }
      } finally {
        // Always, even when stopped: the app the gate ran against must not outlive the job.
        await vgate(['down', ...common], childEnv, new AbortController().signal, 5 * 60_000);
      }
    },

    async tests({ root }, service, files, out, signal) {
      const scratch = readProject(root);
      const ready = prepare(scratch, runtime, false);
      if (!ready.ok) return { cases: [], log: '', error: ready.error ?? 'the vgate runtime is not ready' };
      const stopAll = () => {
        for (const pid of children) killGroup(pid, 'SIGKILL');
      };
      signal.addEventListener('abort', stopAll, { once: true });
      let stack: Stack | undefined;
      const started = Date.now();
      let ranOut = '';
      try {
        stack = await startStack(scratch, runtime, service, testEnv, false);
        const ran = await runTests(scratch, runtime, service, testEnv, {
          stopAtFirstFailure: false,
          timeoutMs: 30 * 60_000,
          files,
        });
        ranOut = ran.out.slice(-20_000);
        // No JUnit, or no test ran (a project that does not exist, a filter that matches nothing): nothing was
        // proven, and an empty list of cases must never read as a pass.
        if (ran.error) return { cases: [], log: ranOut, error: ran.error, executionError: true };
      } catch (error) {
        return { cases: [], log: ranOut, error: (error as Error).message };
      } finally {
        signal.removeEventListener('abort', stopAll);
        await stack?.stop().catch(() => undefined);
      }
      try {
        const cases = junitCases(root, join(scratch.reportsDir, 'junit'), started, join(out, 'junit'));
        return { cases, log: ranOut };
      } catch (error) {
        return {
          cases: [],
          log: ranOut,
          error: `failed to collect test evidence: ${(error as Error).message}`,
          executionError: true,
        };
      }
    },
  };
}

/** Parses `--files` strictly as a JSON array of non-empty test file paths (never comma-split). */
export function parseCheckFiles(raw: string | undefined): string[] {
  if (raw === undefined || raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('--files must be a JSON array of test paths');
  }
  if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === 'string' && item !== '')) {
    throw new Error('--files must be a JSON array of non-empty test paths');
  }
  return parsed;
}

/**
 * `vgate runner check gate|tests`: one re-check, run inside the runner's container (cli/runner-docker.ts) on the
 * checkout mounted there. Writes `<out>/check.json` (verdict, cases, log, error) and the JUnit and logs beside it; the
 * host runner reads them back as untrusted files.
 */
export async function runnerCheck(options: {
  kind: string | undefined;
  service: string | undefined;
  root: string | undefined;
  out: string | undefined;
  files?: string;
  testEnv: string;
  runtime: Runtime;
}): Promise<{ ok: boolean; summary: string; result: Record<string, unknown> }> {
  if ((options.kind !== 'gate' && options.kind !== 'tests') || !options.service || !options.root || !options.out)
    throw new Error('usage: vgate runner check gate|tests --service <s> --root <dir> --out <dir> [--files \'["a"]\']');
  const files = options.kind === 'tests' ? parseCheckFiles(options.files) : [];
  const checks = realChecks(options.runtime, process.env, options.testEnv);
  const where = { top: options.root, root: options.root };
  const signal = new AbortController().signal;
  mkdirSync(options.out, { recursive: true });
  let result: Record<string, unknown>;
  try {
    if (options.kind === 'gate') {
      const gate = await checks.gate(where, options.service, options.out, signal);
      result = {
        kind: 'gate',
        verdict: gate.verdict,
        cases: gate.cases,
        log: gate.log,
        ...(gate.error ? { error: gate.error } : {}),
        ...(gate.executionError ? { executionError: true } : {}),
      };
    } else {
      const tests = await checks.tests(where, options.service, files, options.out, signal);
      result = {
        kind: 'tests',
        cases: tests.cases,
        log: tests.log,
        ...(tests.error ? { error: tests.error } : {}),
        ...(tests.executionError ? { executionError: true } : {}),
      };
    }
  } catch (error) {
    result = { kind: options.kind, cases: [], log: '', error: (error as Error).message, executionError: true };
  }
  writeFileSync(join(options.out, 'check.json'), `${JSON.stringify(result)}\n`);
  return {
    ok: result.error === undefined && result.executionError !== true,
    summary: `runner check ${options.kind} ${options.service}: ${(result.cases as unknown[]).length} test case(s)${typeof result.error === 'string' ? `; ${result.error}` : ''}`,
    result,
  };
}
