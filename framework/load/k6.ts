/**
 * The k6 driver of `vgate load` (docs/load.md): the pinned image, the scenario configuration vgate writes itself, and
 * the container that runs it.
 *
 * k6 is AGPL-3.0. vgate runs the unmodified official image as a separate program (`docker run`), links none of its
 * code and ships none of it.
 *
 * vgate does not trust the script. It writes an entry script of its own that imports the service's script and runs its
 * default function under a scenario vgate configured (constant arrival rate, a rate, a duration), so the script's own
 * `options` (scenarios, thresholds, stages) never apply. The script shares k6's JavaScript runtime and could patch or
 * forge anything k6 reports, so k6 measures nothing that is judged: every latency, count and error comes from the
 * measuring proxy (framework/load/proxy/). What k6 reports on standard output (from the entry script's
 * `handleSummary`) is a health signal only: it can make a result worse, never better.
 */
import { spawn } from 'node:child_process';
import { withoutJudgeSecrets } from '../../packages/verification/secrets.ts';
import { WARMUP_S } from './config.ts';

/**
 * The official image, pinned to a release at least two weeks old when chosen (2026-11-12, checked 2026-12-08) and by
 * the digest of its multi-architecture index (`docker buildx imagetools inspect grafana/k6:2.4.0`, 2026-12-08), so a
 * moved tag cannot change what is measured with. Changing it is a change to the judge (framework/ is machinery).
 */
export const K6_VERSION = '2.4.0';
export const K6_DIGEST = 'sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276';
export const K6_IMAGE = `grafana/k6:${K6_VERSION}@${K6_DIGEST}`;

/** The summary's start and end markers on standard output. */
export const SUMMARY_START = '<<vgate-k6-summary>>';
export const SUMMARY_END = '<<end-vgate-k6-summary>>';

/** The scenario the measured window runs under, and the warm-up before it. Metrics are told apart by this tag. */
export const MEASURED = 'measured';
export const WARMUP = 'warmup';
/** The one-iteration scenario that tells the proxy the measured window has begun. */
export const MARKER = 'vgate_mark';
/** The proxy's own path for that call (framework/load/proxy/server.ts). */
export const MARKER_PATH = '/__vgate/start';

/** The metrics the entry script reports, as k6 names them with vgate's scenario tag: the generator's health. */
export const SUBMETRICS = {
  duration: `http_req_duration{scenario:${MEASURED}}`,
  failed: `http_req_failed{scenario:${MEASURED}}`,
  requests: `http_reqs{scenario:${MEASURED}}`,
  iterations: `iterations{scenario:${MEASURED}}`,
  dropped: `dropped_iterations{scenario:${MEASURED}}`,
} as const;

/** Virtual users: enough to carry the rate when a call takes a second, never more than a small machine can hold. */
export function virtualUsers(rate: number): { preAllocated: number; max: number } {
  const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
  return { preAllocated: clamp(Math.ceil(rate / 2), 10, 250), max: clamp(Math.ceil(rate * 1.5), 20, 500) };
}

export interface EntryOptions {
  /** Where the service's script is inside the container. */
  scriptPath: string;
  rate: number;
  durationS: number;
}

/**
 * The entry script vgate runs: its own scenarios and its own always-true thresholds (they exist only so k6 reports the
 * measured window's sub-metrics), the service script's default function (and setup and teardown, when it has them)
 * under them, and a `handleSummary` that writes the numbers vgate judges to standard output.
 */
export function entryScript(options: EntryOptions): string {
  const { preAllocated, max } = virtualUsers(options.rate);
  const scenario = (startTime: number, duration: number) => ({
    executor: 'constant-arrival-rate',
    rate: options.rate,
    timeUnit: '1s',
    duration: `${duration}s`,
    startTime: `${startTime}s`,
    preAllocatedVUs: preAllocated,
    maxVUs: max,
    gracefulStop: '10s',
    exec: 'vgateIteration',
  });
  const config = {
    scenarios: {
      [WARMUP]: scenario(0, WARMUP_S),
      [MARKER]: {
        executor: 'shared-iterations',
        vus: 1,
        iterations: 1,
        maxDuration: '10s',
        startTime: `${WARMUP_S}s`,
        exec: 'vgateMark',
      },
      [MEASURED]: scenario(WARMUP_S, options.durationS),
    },
    thresholds: {
      [SUBMETRICS.duration]: ['max>=0'],
      [SUBMETRICS.failed]: ['rate>=0'],
      [SUBMETRICS.requests]: ['count>=0'],
      [SUBMETRICS.iterations]: ['count>=0'],
      [SUBMETRICS.dropped]: ['count>=0'],
    },
    summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(95)', 'p(99)'],
    discardResponseBodies: false,
  };
  return `// Written by vgate for one run. The service's script is imported; its own options are ignored.
import http from 'k6/http';
import * as service from ${JSON.stringify(options.scriptPath)};

export const options = ${JSON.stringify(config, null, 2)};

export function setup() {
  return typeof service.setup === 'function' ? service.setup() : undefined;
}

// Tells the measuring proxy the measured window begins now, at the instant the measured scenario starts.
export function vgateMark() {
  http.get(__ENV.BASE_URL + ${JSON.stringify(MARKER_PATH)}, { tags: { name: 'vgate-marker' } });
}

export function vgateIteration(data) {
  return service.default(data);
}

export function teardown(data) {
  if (typeof service.teardown === 'function') service.teardown(data);
}

const SUBMETRICS = ${JSON.stringify(SUBMETRICS)};

export function handleSummary(data) {
  const values = {};
  for (const [key, name] of Object.entries(SUBMETRICS)) {
    const metric = data.metrics[name];
    values[key] = metric && metric.values ? metric.values : null;
  }
  return { stdout: ${JSON.stringify(SUMMARY_START)} + JSON.stringify({ schema: 'vgate.k6-summary/1', metrics: values }) + ${JSON.stringify(SUMMARY_END)} + '\\n' };
}
`;
}

/** The text between the markers on standard output, parsed; undefined when there is none or it is not JSON. */
export function extractSummary(stdout: string): unknown {
  const end = stdout.lastIndexOf(SUMMARY_END);
  const start = end < 0 ? -1 : stdout.lastIndexOf(SUMMARY_START, end);
  if (start < 0 || end < 0) return undefined;
  try {
    return JSON.parse(stdout.slice(start + SUMMARY_START.length, end)) as unknown;
  } catch {
    return undefined;
  }
}

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)$/i;
export const HOST_ALIAS = 'host.docker.internal';

/**
 * How a container reaches a base URL written for the host: a loopback address is the container's own, so it becomes
 * the host alias (Docker Desktop, OrbStack and Colima know it; Linux gets it from `--add-host`).
 */
export function containerUrl(baseUrl: string): { url: string; viaHost: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { url: baseUrl, viaHost: false };
  }
  if (!LOOPBACK.test(parsed.hostname)) return { url: baseUrl.replace(/\/+$/, ''), viaHost: false };
  parsed.hostname = HOST_ALIAS;
  return { url: parsed.toString().replace(/\/+$/, ''), viaHost: true };
}

/** The port the proxy listens on inside the generator network, and the name it answers to there. */
export const PROXY_ALIAS = 'app';
export const PROXY_PORT = 8080;
export const PROXY_URL = `http://${PROXY_ALIAS}:${PROXY_PORT}`;

/** What `docker run` needs to start one k6 run. */
export interface K6Container {
  name: string;
  /** On the host: the service's script directory (or the script itself, when it sits in the service root). */
  scriptHost: string;
  /** Where that is mounted, read-only: SCRIPTS_DIR, or SCRIPTS_DIR/<file> for a single file. */
  scriptTarget: string;
  /** The entry script's directory on the host, mounted read-only. */
  entryDir: string;
  /** The generator network to join: internal, with the measuring proxy on it and nothing else. */
  network: string;
  /** Variable names the script sees; their values travel in the environment of the docker client, never in argv. */
  secretEnv: string[];
  plainEnv: Record<string, string>;
  /** Labels for a sweep to find it by. */
  labels?: Record<string, string>;
}

/** The mount points inside the container. */
export const SCRIPTS_DIR = '/scripts';
export const ENTRY_DIR = '/vgate';
export const ENTRY_FILE = 'entry.js';

/** The `docker run` argument list: unprivileged, read-only, no capabilities, memory bounded, nothing published. */
export function runArgs(container: K6Container): string[] {
  return [
    'run',
    '--name',
    container.name,
    '--read-only',
    '--tmpfs',
    '/tmp',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    '1536m',
    '--memory-swap',
    '1536m',
    '--pids-limit',
    '1024',
    ...Object.entries(container.labels ?? {}).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
    '--network',
    container.network,
    '-v',
    `${container.scriptHost}:${container.scriptTarget}:ro`,
    '-v',
    `${container.entryDir}:${ENTRY_DIR}:ro`,
    '-e',
    'K6_NO_USAGE_REPORT=true',
    '-e',
    'K6_NO_COLOR=true',
    ...Object.entries(container.plainEnv).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    // A bare `-e NAME` takes the value from the docker client's own environment: nothing secret is in argv.
    ...container.secretEnv.flatMap((key) => ['-e', key]),
    K6_IMAGE,
    'run',
    '--quiet',
    '--no-color',
    '--no-usage-report',
    `${ENTRY_DIR}/${ENTRY_FILE}`,
  ];
}

export interface DockerRun {
  /** The exit code; null when docker could not be started or the run was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/**
 * Runs `docker <args>` to the end, keeping both streams apart. `secrets` are the values for the container's bare
 * `-e NAME` variables. A run that outlasts `timeoutMs` is killed (the caller removes the container).
 */
export function runDocker(
  args: string[],
  options: { secrets?: Record<string, string>; timeoutMs: number; stdio?: 'inherit' },
): Promise<DockerRun> {
  const started = Date.now();
  return new Promise((done) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    const child = spawn('docker', args, {
      env: { ...withoutJudgeSecrets(process.env), ...(options.secrets ?? {}) },
      stdio: options.stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    const finish = (code: number | null, note = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8') + note,
        timedOut,
        durationMs: Date.now() - started,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => finish(null, `\ndocker: ${error.message}\n`));
    child.on('close', (code) => finish(code));
  });
}
