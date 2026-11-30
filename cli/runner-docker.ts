/**
 * The agent runner's trusted sandbox (docs/agents.md "Sandbox"): the agent AND the deterministic re-check (the pull
 * request's own code: its tests, its app, its stack script) run in containers that see only the checkout they work on
 * and a fresh staging directory. No container gets the runner's key, a judge secret or a coordinator token: its
 * environment is an allowlist, passed by name (`-e NAME`, so no value is on a command line). The host runner, which
 * holds the key, reads back only regular files from the staging directory (realpath-confined, never through a link
 * the container may have planted), then signs and pushes.
 *
 * The executor is injectable: the default suite runs without Docker (cli/runner-serve.test.ts).
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JUDGE_SECRET, withoutJudgeSecrets } from '../packages/verification/secrets.ts';
import { isCoordinatorSecretKey } from '../packages/factory/sandbox.ts';
import {
  dirInside,
  PLAYWRIGHT_JUNIT_FILES,
  regularFiles,
  type Case,
  type Checks,
  type GateRun,
  type TestsRun,
} from './runner-checks.ts';
import { printable } from './runner.ts';

export interface Mount {
  host: string;
  container: string;
}

export interface ContainerSpec {
  name: string;
  image: string;
  network: string;
  mounts: Mount[];
  workdir: string;
  /** Passed by name: the values live only in the docker client's own environment. */
  env: Record<string, string>;
  command: string;
  args: string[];
  /** Fed to the container's standard input (`-i`). */
  stdin?: string;
  /** `--user uid:gid`: files it writes in the mounts belong to the runner's user. */
  user?: string;
}

export interface ContainerResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

export interface DockerExecutor {
  run(spec: ContainerSpec, opts: { signal: AbortSignal; timeoutMs: number }): Promise<ContainerResult>;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `docker run` for a spec: only its mounts, every capability dropped, no new privileges.
 * When `envFile` is provided (used by `dockerExecutor`), container env vars are passed via `--env-file` so they
 * never touch the host `docker` CLI's own environment (in particular `DOCKER_HOST`).
 */
export function containerArgs(spec: ContainerSpec, envFile?: string, extraEnvNames: readonly string[] = []): string[] {
  const envFlags =
    envFile !== undefined
      ? [
          '--env-file',
          envFile,
          ...extraEnvNames
            .filter((k) => NAME.test(k) && k !== 'HOME' && k !== 'PATH' && !/^DOCKER_/i.test(k))
            .sort()
            .flatMap((k) => ['-e', k]),
        ]
      : Object.keys(spec.env)
          .filter((k) => NAME.test(k) && k !== 'HOME' && k !== 'PATH')
          .sort()
          .flatMap((k) => ['-e', k]);
  return [
    'run',
    '--rm',
    '--init',
    ...(spec.stdin !== undefined ? ['-i'] : []),
    '--name',
    spec.name,
    '--network',
    spec.network,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--pids-limit',
    '1024',
    '--memory',
    '6g',
    ...(spec.user ? ['--user', spec.user] : []),
    ...spec.mounts.flatMap((m) => ['-v', `${m.host}:${m.container}`]),
    '-w',
    spec.workdir,
    '-e',
    'HOME=/tmp',
    ...envFlags,
    spec.image,
    spec.command,
    ...spec.args,
  ];
}

/**
 * What a container may get from the runner's environment: the harness's model keys and settings, proxies and locale
 * (plus `extra`, the operator's `--pass-env`), never a judge secret, a coordinator token, or `DOCKER_*` whatever the
 * allowlist says.
 */
const CONTAINER_ENV =
  /^(ANTHROPIC_[A-Z0-9_]+|CLAUDE_[A-Z0-9_]+|OPENAI_[A-Z0-9_]+|CODEX_[A-Z0-9_]+|GEMINI_API_KEY|GOOGLE_API_KEY|XAI_API_KEY|DEEPSEEK_API_KEY|MISTRAL_API_KEY|OPENROUTER_API_KEY|HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|LANG|LC_[A-Z]+|TZ)$/;

export function containerEnv(env: NodeJS.ProcessEnv, extra: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(withoutJudgeSecrets(env))) {
    if (value === undefined || /^DOCKER_/i.test(key) || JUDGE_SECRET.test(key) || isCoordinatorSecretKey(key)) continue;
    if (/^VGATE_/i.test(key) && !extra.includes(key)) continue;
    if (CONTAINER_ENV.test(key) || extra.includes(key)) out[key] = value;
  }
  return out;
}

/** What the docker client itself needs from the runner's environment to reach the daemon (never passed into it). */
function clientEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [
    'PATH',
    'HOME',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'DOCKER_CERT_PATH',
    'DOCKER_TLS_VERIFY',
  ])
    if (env[key] !== undefined) out[key] = env[key]!;
  return out;
}

/** Writes container env vars to a 0600 temp file so `spec.env` never overrides the host docker CLI's own env. */
function writeContainerEnvFile(env: Record<string, string>): {
  dir: string;
  file: string;
  multiline: Record<string, string>;
} {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-env-'));
  chmodSync(dir, 0o700);
  const file = join(dir, 'env');
  const lines: string[] = [];
  const multiline: Record<string, string> = {};
  for (const key of Object.keys(env).sort()) {
    if (!NAME.test(key) || key === 'HOME' || key === 'PATH') continue;
    const value = env[key];
    if (/[\r\n]/.test(value)) {
      if (!/^DOCKER_/i.test(key)) multiline[key] = value;
      continue;
    }
    lines.push(`${key}=${value}`);
  }
  const fd = openSync(file, 'wx', 0o600);
  try {
    writeSync(fd, lines.length > 0 ? `${lines.join('\n')}\n` : '');
  } finally {
    closeSync(fd);
  }
  chmodSync(file, 0o600);
  return { dir, file, multiline };
}

/** The real executor: the docker client in its own process group; a stop or timeout also removes the container. */
export function dockerExecutor(hostEnv: NodeJS.ProcessEnv = process.env, maxOutput = 1024 * 1024): DockerExecutor {
  return {
    run(spec, { signal, timeoutMs }) {
      const started = Date.now();
      const envTmp = writeContainerEnvFile(spec.env);
      const cleanupEnv = () => {
        try {
          rmSync(envTmp.dir, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      };
      return new Promise((done) => {
        const hostClientEnv = clientEnv(hostEnv);
        // Never allow container env vars (especially DOCKER_HOST) to override the host docker CLI's own environment.
        const spawnEnv = { ...envTmp.multiline, ...hostClientEnv };
        const args = containerArgs(spec, envTmp.file, Object.keys(envTmp.multiline));
        let child;
        try {
          child = spawn('docker', args, {
            env: spawnEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: true,
          });
        } catch (error) {
          cleanupEnv();
          done({
            code: null,
            stdout: '',
            stderr: (error as Error).message,
            timedOut: false,
            aborted: false,
            durationMs: Date.now() - started,
          });
          return;
        }
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let aborted = false;
        let settled = false;
        const keep = (text: string, chunk: Buffer) => (text + chunk.toString()).slice(-maxOutput);
        child.stdout.on('data', (c: Buffer) => (stdout = keep(stdout, c)));
        child.stderr.on('data', (c: Buffer) => (stderr = keep(stderr, c)));
        child.stdin.on('error', () => undefined);
        child.stdin.end(spec.stdin ?? '');
        const kill = () => {
          spawnSync('docker', ['rm', '--force', spec.name], {
            stdio: 'ignore',
            timeout: 30_000,
            env: hostClientEnv,
          });
          try {
            if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
          } catch {
            /* gone */
          }
        };
        const timer = setTimeout(() => ((timedOut = true), kill()), timeoutMs);
        const onAbort = () => ((aborted = true), kill());
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        const finish = (code: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          cleanupEnv();
          done({ code, stdout, stderr, timedOut, aborted, durationMs: Date.now() - started });
        };
        child.on('error', (error) => ((stderr += error.message), finish(null)));
        child.on('close', finish);
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The re-check in a container

const MAX_CHECK_BYTES = 8 * 1024 * 1024;
export const CHECK_FILE = 'check.json';
export const STAGING = '/vgate-out';
export const WORKSPACE = '/workspace';

/** `check.json` as the container wrote it: untrusted, so read only as a regular file inside staging, and validated. */
export function readCheck(staging: string): {
  verdict?: GateRun['verdict'];
  cases: Case[];
  log: string;
  error?: string;
} {
  const dir = dirInside(staging, staging);
  const file = join(staging, CHECK_FILE);
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    return { cases: [], log: '', error: 'the re-check wrote no result' };
  }
  if (!dir || !stat.isFile())
    return { cases: [], log: '', error: `the re-check's ${CHECK_FILE} is not a regular file: refused` };
  if (stat.size > MAX_CHECK_BYTES) return { cases: [], log: '', error: `the re-check's ${CHECK_FILE} is too large` };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { cases: [], log: '', error: `the re-check's ${CHECK_FILE} is not JSON` };
  }
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const text = (v: unknown, cap: number) => (typeof v === 'string' ? printable(v).slice(0, cap) : '');
  const cases: Case[] = (Array.isArray(r.cases) ? r.cases : [])
    .slice(0, 5000)
    .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null)
    .map((c): Case => ({
      file: text(c.file, 500),
      title: text(c.title, 500),
      result: c.result === 'pass' || c.result === 'skipped' ? c.result : 'fail',
    }))
    .filter((c) => c.file !== '' && c.title !== '');
  const verdict = r.verdict === 'pass' || r.verdict === 'fail' ? r.verdict : 'error';
  return {
    verdict,
    cases,
    log: text(r.log, 20_000),
    ...(typeof r.error === 'string' ? { error: text(r.error, 2000) } : {}),
  };
}

export interface DockerChecksOptions {
  executor: DockerExecutor;
  image: string;
  /** Re-check container network: defaults to `none` unless `dockerHost` is given (then `bridge`). */
  network?: string;
  /** The service's environment in service.yaml. */
  testEnv?: string;
  user?: string;
  /**
   * `--docker-host`: a dedicated, disposable Docker daemon the re-check containers reach as DOCKER_HOST, so a service
   * whose stack is a declared Docker environment can be re-checked (checkDockerHost refuses the host's own).
   */
  dockerHost?: string;
  /** How long a gate and an agent-tests run may take. */
  gateTimeoutMs?: number;
  testsTimeoutMs?: number;
}

/**
 * The re-check run in containers: `vgate runner check gate|tests` against the checkout mounted at /workspace, writing
 * to a fresh staging directory mounted at /vgate-out. Back on the host only `check.json` (when the container exited 0,
 * was not timed out, and was not aborted), Playwright's JUnit files (`playwright-api.xml`, `playwright-faults.xml`)
 * and `gate/*.log` are read, as regular files inside the staging directory.
 */
export function dockerChecks(o: DockerChecksOptions): Checks {
  let n = 0;
  const checkNetwork = o.network ?? (o.dockerHost ? 'bridge' : 'none');
  const run = async (
    kind: 'gate' | 'tests',
    where: { top: string; root: string },
    service: string,
    out: string,
    signal: AbortSignal,
    files?: string[],
  ) => {
    const staging = mkdtempSync(join(tmpdir(), 'vgate-check-'));
    try {
      const rel = where.root === where.top ? '' : where.root.slice(where.top.length + 1);
      const spec: ContainerSpec = {
        name: `vgate-check-${process.pid}-${Date.now().toString(36)}-${n++}`,
        image: o.image,
        network: checkNetwork,
        mounts: [
          { host: where.top, container: WORKSPACE },
          { host: staging, container: STAGING },
        ],
        workdir: WORKSPACE,
        env: { CI: '1', ...(o.dockerHost ? { DOCKER_HOST: o.dockerHost } : {}) },
        command: 'vgate',
        args: [
          'runner',
          'check',
          kind,
          '--service',
          service,
          '--root',
          rel === '' ? WORKSPACE : `${WORKSPACE}/${rel}`,
          '--out',
          STAGING,
          '--env',
          o.testEnv ?? 'local',
          ...(files ? ['--files', JSON.stringify(files)] : []),
          '--json',
        ],
        ...(o.user ? { user: o.user } : {}),
      };
      const ran = await o.executor.run(spec, {
        signal,
        timeoutMs: kind === 'gate' ? (o.gateTimeoutMs ?? 60 * 60_000) : (o.testsTimeoutMs ?? 30 * 60_000),
      });
      const containerFooter = `--- container (exit ${ran.code ?? 'none'}${ran.timedOut ? ', timed out' : ''}${ran.aborted ? ', aborted' : ''}) ---\n${printable(ran.stderr.slice(-4000))}`;
      // Require clean exit 0, not timed out, not aborted; otherwise treat as an execution error and never read check.json.
      if (ran.code !== 0 || ran.timedOut || ran.aborted) {
        const reason = ran.aborted
          ? 'the re-check container was aborted'
          : ran.timedOut
            ? 'the re-check container timed out'
            : `the re-check container exited with ${ran.code ?? 'no exit code'}`;
        return {
          check: {
            verdict: 'error' as const,
            cases: [] as Case[],
            log: '',
            error: reason,
            executionError: true,
          },
          log: containerFooter,
          ran,
        };
      }
      const check = readCheck(staging);
      // Only Playwright's JUnit files and gate/*.log directly in staging: links are skipped, collection errors fail the re-check.
      try {
        regularFiles(staging, join(staging, 'junit'), PLAYWRIGHT_JUNIT_FILES, join(out, 'junit'));
        regularFiles(staging, join(staging, 'gate'), /\.log$/, join(out, 'gate'));
      } catch (error) {
        const msg = `the re-check evidence could not be collected: ${printable((error as Error).message)}`;
        return {
          check: {
            verdict: 'error' as const,
            cases: [] as Case[],
            log: check.log,
            error: msg,
            executionError: true,
          },
          log: `${check.log}\n${containerFooter}\ncollection error: ${msg}`,
          ran,
        };
      }
      const log = `${check.log}\n${containerFooter}`;
      return { check: { ...check, executionError: false }, log, ran };
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  };
  return {
    async gate(where, service, out, signal): Promise<GateRun> {
      const { check, log } = await run('gate', where, service, out, signal);
      return {
        verdict: check.error ? 'error' : (check.verdict ?? 'error'),
        cases: check.cases,
        log,
        ...(check.error ? { error: check.error } : {}),
        ...(check.executionError ? { executionError: true } : {}),
      };
    },
    async tests(where, service, files, out, signal): Promise<TestsRun> {
      const { check, log } = await run('tests', where, service, out, signal, files);
      return {
        cases: check.cases,
        log,
        ...(check.error ? { error: check.error } : {}),
        ...(check.executionError ? { executionError: true } : {}),
      };
    },
  };
}

/** The daemon(s) this machine's own docker client talks to: DOCKER_HOST, and the current context's endpoint. */
export function hostDockerEndpoints(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  if (env.DOCKER_HOST) out.push(env.DOCKER_HOST);
  const context = spawnSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
    encoding: 'utf8',
    timeout: 10_000,
    env: clientEnv(env),
  });
  if (context.status === 0 && context.stdout.trim() !== '') out.push(context.stdout.trim());
  return out;
}

const DEFAULT_DOCKER_PORTS: Record<string, string> = {
  'tcp:': '2375',
  'ssh:': '22',
  'http:': '80',
  'https:': '443',
};

function canonicalDockerHost(hostname: string): string {
  const bare = hostname.toLowerCase().replace(/\.+$/, '');
  const unbracketed = bare.startsWith('[') && bare.endsWith(']') ? bare.slice(1, -1) : bare;
  if (
    unbracketed === 'localhost' ||
    unbracketed === '::1' ||
    unbracketed === '0:0:0:0:0:0:0:1' ||
    unbracketed === '::ffff:127.0.0.1' ||
    unbracketed === '::ffff:7f00:1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(unbracketed)
  )
    return 'localhost';
  return bare;
}

/** Normalizes a Docker daemon endpoint for comparison: loopback aliases (`localhost`, `127.x`, `::1`) and default ports. */
export function normalizeDockerEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto === 'unix:') return `unix://${parsed.pathname.replace(/\/+$/, '')}`;
    if (proto in DEFAULT_DOCKER_PORTS && parsed.hostname !== '') {
      const host = canonicalDockerHost(parsed.hostname);
      const port = parsed.port || DEFAULT_DOCKER_PORTS[proto];
      return `${proto}//${host}:${port}`;
    }
  } catch {
    /* fall back to lowercased string */
  }
  return trimmed.toLowerCase();
}

/**
 * `--docker-host` as given, or a UsageError-worthy reason: a tcp:// or ssh:// URL of a dedicated, disposable daemon.
 * Never a unix socket (a container reaches one only if it is mounted, and the host's is the host), never the daemon this
 * machine's own docker client uses (`hostEndpoints`): the code under test would then control the host's containers.
 */
export function checkDockerHost(value: string, hostEndpoints: string[]): string {
  const url = value.trim();
  if (/^unix:\/\//i.test(url) || url.startsWith('/') || /docker\.sock/i.test(url))
    throw new Error(
      `--docker-host ${url} is a Docker socket: a re-check would control this machine's containers. Give a dedicated, disposable daemon as tcp://host:port or ssh://user@host`,
    );
  if (!/^(tcp|ssh):\/\/[^\s]+$/i.test(url))
    throw new Error(
      `--docker-host must be a tcp:// or ssh:// URL of a dedicated, disposable daemon, not ${JSON.stringify(url)}`,
    );
  if (hostEndpoints.map(normalizeDockerEndpoint).includes(normalizeDockerEndpoint(url)))
    throw new Error(
      `--docker-host ${url} is the daemon this machine's own docker client uses (DOCKER_HOST or the current context): the code under test would control it. Give a dedicated, disposable daemon`,
    );
  return url;
}
