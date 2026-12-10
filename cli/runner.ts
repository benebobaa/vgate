/**
 * `vgate runner enroll` and `vgate runner status`: a runner (a CI job, a self-hosted worker) holds its own Ed25519 key
 * and signs what it pushes to a vgate server (docs/architecture-platform.md, docs/push.md). The private key is made
 * here, stays here, and is never printed except on request (`--print-env`, for CI secrets).
 *
 * Also the small HTTP client `vgate push` shares: node:http(s) (it streams a request body with a known length, and
 * runs the same in Node and in the compiled Bun binary), with retries on network errors, 5xx and 429 only.
 */
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { request as httpRequestRaw, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequestRaw } from 'node:https';
import { homedir, hostname } from 'node:os';
import { basename, join } from 'node:path';
import type { Readable } from 'node:stream';
import { CLI, EXIT, UsageError, type Result } from './output.ts';

/** What `vgate runner enroll` stores, and what push and status sign with. */
export interface RunnerCredentials {
  /** The server's base URL, without a trailing slash (`https://vgate.example.com`). */
  server: string;
  /** The project slug the runner was enrolled into; unknown when the credentials come from the environment alone. */
  project?: string;
  runnerId?: string;
  keyId: string;
  name?: string;
  privateKeyPem: string;
}

/** Where the credentials came from, for messages (never the key itself). */
export interface LoadedCredentials {
  credentials: RunnerCredentials;
  source: string;
}

export const API_PREFIX = '/api/v1';

// eslint-disable-next-line no-control-regex
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * Text from outside (a file name, a server's error message, a runner name) made safe to print: control characters,
 * newlines and bidirectional controls become `\uXXXX`, so nothing can rewrite the terminal, forge an extra output
 * line, or show a name as another.
 */
export function printable(text: string): string {
  return text.replace(UNPRINTABLE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** `~/.config/vgate/runners` (or `$XDG_CONFIG_HOME/vgate/runners`). */
export function defaultConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== '' ? env.XDG_CONFIG_HOME : join(homedir(), '.config');
  return join(base, 'vgate', 'runners');
}

/** localhost, 127.0.0.0/8 and ::1: the only hosts plain http may reach without --allow-insecure-http. */
export function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/**
 * The server URL as stored and used: https (or http to this machine, or anywhere with `allowInsecureHttp`), no
 * credentials, query or fragment, no trailing slash.
 */
export function normalizeServer(raw: string, allowInsecureHttp = false): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError(`--server needs a URL such as https://vgate.example.com, not ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new UsageError(`--server must be an http(s) URL, not ${url.protocol}`);
  if (url.username || url.password) throw new UsageError('--server must not carry a user name or password');
  if (url.protocol === 'http:' && !isLoopback(url.hostname) && !allowInsecureHttp)
    throw new UsageError(
      `${url.origin} is plain http: evidence, enrolment tokens and signatures would cross the network unencrypted. ` +
        'Use https, or pass --allow-insecure-http (http is allowed without it only to localhost)',
    );
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** The credentials file of a server: `<host[:port]>.json`. */
export function credentialsFile(server: string, configDir: string): string {
  const host = new URL(server).host.replace(/[^A-Za-z0-9.:[\]-]/g, '_');
  return join(configDir, `${host}.json`);
}

/** A runner's default name: the CI repository it runs for, else this machine's host name. */
export function defaultRunnerName(env: NodeJS.ProcessEnv = process.env): string {
  const name =
    env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY
      ? `github:${env.GITHUB_REPOSITORY}`
      : env.GITLAB_CI === 'true' && env.CI_PROJECT_PATH
        ? `gitlab:${env.CI_PROJECT_PATH}`
        : hostname() || 'runner';
  return name.slice(0, 100);
}

/** A PEM private key, given as PEM or as base64 of the PEM (how a CI secret holds it). Throws without echoing it. */
export function decodePrivateKey(value: string): string {
  const trimmed = value.trim();
  const pem = trimmed.includes('-----BEGIN') ? trimmed : Buffer.from(trimmed, 'base64').toString('utf8').trim();
  let type: string | undefined;
  try {
    type = createPrivateKey(pem).asymmetricKeyType;
  } catch {
    throw new Error('VGATE_RUNNER_KEY is not a PEM private key (or base64 of one)');
  }
  if (type !== 'ed25519') throw new Error(`VGATE_RUNNER_KEY is a ${type ?? 'unknown'} key; a runner key is Ed25519`);
  return `${pem}\n`;
}

function readStored(file: string, allowInsecureHttp: boolean): RunnerCredentials {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${file} is not readable JSON; enrol again with ${CLI} runner enroll`);
  }
  const c = raw as Partial<RunnerCredentials>;
  if (typeof c.server !== 'string' || typeof c.keyId !== 'string' || typeof c.privateKeyPem !== 'string')
    throw new Error(`${file} lacks server, keyId or privateKeyPem; enrol again with ${CLI} runner enroll`);
  return {
    server: normalizeServer(c.server, allowInsecureHttp),
    keyId: c.keyId,
    privateKeyPem: decodePrivateKey(c.privateKeyPem),
    ...(typeof c.project === 'string' ? { project: c.project } : {}),
    ...(typeof c.runnerId === 'string' ? { runnerId: c.runnerId } : {}),
    ...(typeof c.name === 'string' ? { name: c.name } : {}),
  };
}

export interface LoadOptions {
  server?: string;
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  allowInsecureHttp?: boolean;
}

/**
 * The runner's credentials: VGATE_RUNNER_KEY / VGATE_RUNNER_KEY_ID / VGATE_SERVER first (a CI job), else the file
 * `runner enroll` wrote for --server (or VGATE_SERVER), else the only file there is. Undefined when there is none.
 * Several files and no server named is a usage error that lists them: vgate never guesses which server to sign for.
 * Throws when what is there is broken (a key that is not Ed25519, a key without its id).
 */
export function loadCredentials(options: LoadOptions = {}): LoadedCredentials | undefined {
  const env = options.env ?? process.env;
  const insecure = options.allowInsecureHttp === true;
  const configDir = options.configDir ?? defaultConfigDir(env);
  const flagServer = options.server === undefined ? undefined : normalizeServer(options.server, insecure);
  const server = flagServer ?? (env.VGATE_SERVER ? normalizeServer(env.VGATE_SERVER, insecure) : undefined);
  if (env.VGATE_RUNNER_KEY) {
    if (!env.VGATE_RUNNER_KEY_ID) throw new Error('VGATE_RUNNER_KEY is set but VGATE_RUNNER_KEY_ID is not');
    if (!server) throw new Error('VGATE_RUNNER_KEY is set but neither VGATE_SERVER nor --server names the server');
    return {
      credentials: {
        server,
        keyId: env.VGATE_RUNNER_KEY_ID,
        project: env.VGATE_PROJECT_SLUG || undefined,
        privateKeyPem: decodePrivateKey(env.VGATE_RUNNER_KEY),
      },
      source: 'the environment (VGATE_RUNNER_KEY)',
    };
  }
  if (server) {
    const file = credentialsFile(server, configDir);
    if (!existsSync(file)) return undefined;
    return { credentials: readStored(file, insecure), source: file };
  }
  if (!existsSync(configDir)) return undefined;
  const files = readdirSync(configDir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  if (files.length === 0) return undefined;
  if (files.length > 1)
    throw new UsageError(
      `This machine is enrolled with ${files.length} servers (${files.map((f) => basename(f, '.json')).join(', ')} in ` +
        `${configDir}): pass --server <url> or set VGATE_SERVER`,
    );
  const file = join(configDir, files[0]);
  return { credentials: readStored(file, insecure), source: file };
}

/** Writes `content` to `file` with mode 0600, atomically (a temporary file in the same directory, then a rename). */
export function writePrivateFile(file: string, content: string): void {
  const dir = join(file, '..');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP

export interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  /** The raw bytes, only when the request asked for them (`binary`): `body` decodes as UTF-8 and would damage a file. */
  bytes?: Buffer;
}

/** The request never got an answer: refused, reset, timed out, unknown host. */
export class NetworkError extends Error {
  constructor(
    message: string,
    /** Whether the whole request had been sent: the server may have acted on it. */
    readonly sent = false,
  ) {
    super(message);
  }
}

/** The request body could not be read as promised (a file that changed, shrank or vanished): never retried. */
export class BodyError extends Error {}

/** The request was aborted through an AbortSignal: never retried. */
export class AbortedError extends Error {}

function abortErrorOf(signal: AbortSignal): AbortedError {
  const reason: unknown = signal.reason;
  const msg = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : 'aborted';
  return new AbortedError(msg);
}

export interface HttpInit {
  method: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** A body streamed from disk; `headers` must carry its Content-Length. Called once per attempt. */
  stream?: () => Readable;
  /** Idle timeout of the socket. */
  timeoutMs?: number;
  /** Keep the answer's raw bytes in `bytes` (a file, a time stamp) besides the UTF-8 `body`. */
  binary?: boolean;
  /** Cancels the request immediately when aborted. */
  signal?: AbortSignal;
}

export function httpRequest(url: string, init: HttpInit): Promise<HttpResponse> {
  if (init.signal?.aborted) return Promise.reject(abortErrorOf(init.signal));
  // Opened before the request exists: a body that cannot be read must not leave a request half-sent.
  let body: Readable | undefined;
  try {
    body = init.stream?.();
  } catch (error) {
    return Promise.reject(new BodyError((error as Error).message));
  }
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const send = target.protocol === 'https:' ? httpsRequestRaw : httpRequestRaw;
    const headers: Record<string, string> = { 'user-agent': 'vgate-runner', ...init.headers };
    if (init.body !== undefined) headers['content-length'] = String(Buffer.byteLength(init.body));
    let settled = false;
    let sent = false;
    let bodyError: BodyError | undefined;
    let abortedError: AbortedError | undefined;
    const cleanup = () => {
      init.signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (abortedError) reject(abortedError);
      else if (bodyError) reject(bodyError);
      else if (error instanceof AbortedError) reject(error);
      else reject(error instanceof NetworkError ? error : new NetworkError(error.message, sent));
    };
    const req = send(target, { method: init.method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', fail);
      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        const bytes = Buffer.concat(chunks);
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: bytes.toString('utf8'),
          ...(init.binary ? { bytes } : {}),
        });
      });
    });
    const onAbort = () => {
      abortedError = abortErrorOf(init.signal!);
      body?.destroy(abortedError);
      req.destroy(abortedError);
    };
    init.signal?.addEventListener('abort', onAbort, { once: true });
    req.on('finish', () => (sent = true));
    req.setTimeout(init.timeoutMs ?? 60_000, () =>
      req.destroy(new NetworkError(`no answer from ${target.host}`, sent)),
    );
    req.on('error', fail);
    if (body) {
      body.on('error', (error) => {
        if (abortedError) return;
        bodyError = error instanceof BodyError ? error : new BodyError(error.message);
        req.destroy(bodyError);
      });
      body.pipe(req);
    } else req.end(init.body);
  });
}

export interface RetryPolicy {
  /** Tries in all (1 = no retry). */
  attempts: number;
  /** The first back-off; doubles each time. */
  baseMs: number;
  maxMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { attempts: 5, baseMs: 500, maxMs: 8_000 };

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done) => {
    if (signal?.aborted) return done();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      done();
    }
    signal?.addEventListener('abort', finish, { once: true });
  });

/** The default: network errors, 5xx and 429. A 4xx is the server's answer. */
export const retryable = (outcome: HttpResponse | NetworkError): boolean =>
  outcome instanceof NetworkError || outcome.status >= 500 || outcome.status === 429;

/**
 * `call` until `shouldRetry` says the outcome is final, or the attempts run out, backing off exponentially (and by
 * Retry-After, capped at `maxMs`). Throws the last NetworkError when no attempt got an answer; returns the last answer
 * otherwise. Any other error (a BodyError or AbortedError) is thrown at once.
 */
export async function withRetry(
  call: () => Promise<HttpResponse>,
  policy: RetryPolicy,
  shouldRetry: (outcome: HttpResponse | NetworkError) => boolean = retryable,
  signal?: AbortSignal,
): Promise<HttpResponse> {
  let last: HttpResponse | NetworkError | undefined;
  for (let attempt = 1; attempt <= policy.attempts; attempt++) {
    if (signal?.aborted) throw abortErrorOf(signal);
    try {
      last = await call();
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error;
      last = error;
    }
    if (signal?.aborted) throw abortErrorOf(signal);
    if (!shouldRetry(last) || attempt === policy.attempts) break;
    let wait = Math.min(policy.baseMs * 2 ** (attempt - 1), policy.maxMs);
    const after = last instanceof NetworkError ? undefined : Number(last.headers['retry-after']);
    if (after !== undefined && Number.isFinite(after) && after > 0) wait = Math.min(after * 1000, policy.maxMs);
    await sleep(wait, signal);
  }
  if (signal?.aborted) throw abortErrorOf(signal);
  if (last instanceof NetworkError || last === undefined) throw last ?? new NetworkError('no attempt was made');
  return last;
}

/** The server's `Error` body in one printable sentence: `message (code): detail; detail`. */
export function errorText(response: HttpResponse): string {
  try {
    const body = JSON.parse(response.body) as { error?: unknown; message?: unknown; details?: unknown };
    if (typeof body.message === 'string') {
      const details = Array.isArray(body.details) ? body.details.filter((d) => typeof d === 'string') : [];
      const code = typeof body.error === 'string' ? ` (${body.error})` : '';
      return printable(
        `${body.message}${code}${details.length > 0 ? `: ${details.slice(0, 10).join('; ')}` : ''}`.slice(0, 2000),
      );
    }
  } catch {
    // not JSON: fall through to the raw text
  }
  const text = response.body.trim().replace(/\s+/g, ' ').slice(0, 200);
  return text === '' ? `HTTP ${response.status}` : printable(text);
}

export function parseJson<T>(response: HttpResponse): T | undefined {
  try {
    return JSON.parse(response.body) as T;
  } catch {
    return undefined;
  }
}

/**
 * The headers that authenticate a runner's request: key id, date, and an Ed25519 signature over
 * `<METHOD> <path> <date>` (`GET /runners/self`), or `<METHOD> <path> <date> <body sha256>` with the body's hash in
 * `X-Vgate-Content-SHA256` (`POST /bundles`: the server checks the key before it reads a byte of the body).
 */
export function signedRequestHeaders(
  method: string,
  path: string,
  credentials: Pick<RunnerCredentials, 'keyId' | 'privateKeyPem'>,
  now: Date = new Date(),
  bodySha256?: string,
): Record<string, string> {
  const date = now.toISOString();
  const signed = bodySha256 === undefined ? `${method} ${path} ${date}` : `${method} ${path} ${date} ${bodySha256}`;
  const signature = sign(null, Buffer.from(signed, 'utf8'), credentials.privateKeyPem);
  return {
    'x-vgate-runner': credentials.keyId,
    'x-vgate-date': date,
    ...(bodySha256 === undefined ? {} : { 'x-vgate-content-sha256': bodySha256 }),
    'x-vgate-runner-signature': signature.toString('base64'),
  };
}

export interface RunnerInfo {
  id: string;
  name: string;
  keyId: string;
  project: string;
  enrolledAt?: string;
  enrolledBy?: string | null;
  lastSeenAt?: string | null;
  revoked: boolean;
  revokedAt?: string | null;
}

/** `GET /api/v1/runners/self`, signed. Throws NetworkError when the server cannot be reached (after retries). */
export async function fetchSelf(credentials: RunnerCredentials, retry: RetryPolicy = DEFAULT_RETRY) {
  const path = `${API_PREFIX}/runners/self`;
  return withRetry(
    () =>
      httpRequest(`${credentials.server}${path}`, {
        method: 'GET',
        headers: signedRequestHeaders('GET', path, credentials),
      }),
    retry,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Commands

export interface EnrollOptions {
  server: string | undefined;
  /** `--token`: works, but is visible in `ps` and the shell's history. */
  token?: string;
  /** `--token-stdin`: read the token from standard input. */
  tokenStdin?: boolean;
  name?: string;
  printEnv: boolean;
  force?: boolean;
  allowInsecureHttp?: boolean;
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  retry?: RetryPolicy;
  /** Reads standard input to its end (tests replace it). */
  readStdin?: () => Promise<string>;
}

interface EnrollResponse {
  runnerId: string;
  keyId: string;
  project: string;
}

function readAllStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

/** The enrolment token: --token, --token-stdin, or VGATE_ENROLL_TOKEN (one of them), and the warnings it earns. */
async function enrolmentToken(options: EnrollOptions, env: NodeJS.ProcessEnv) {
  if (options.token !== undefined && options.tokenStdin)
    throw new UsageError('Pass the enrolment token once: --token or --token-stdin, not both');
  const warnings: string[] = [];
  let token: string | undefined;
  if (options.token !== undefined) {
    token = options.token;
    warnings.push(
      '--token is visible to other users of this machine (ps) and in your shell history; prefer --token-stdin or VGATE_ENROLL_TOKEN (a token is single-use: once this enrolment succeeds, the one shown is spent)',
    );
  } else if (options.tokenStdin) token = await (options.readStdin ?? readAllStdin)();
  else token = env.VGATE_ENROLL_TOKEN;
  token = token?.trim();
  if (!token)
    throw new UsageError(
      `Pass the enrolment token (a project admin or QA lead issues one in the dashboard): VGATE_ENROLL_TOKEN=<token> ${CLI} runner enroll --server <url>, or --token-stdin`,
    );
  if (/\s/.test(token) || token.length > 1000) throw new UsageError('The enrolment token is not a single word');
  return { token, warnings };
}

export async function enroll(options: EnrollOptions): Promise<Result> {
  const env = options.env ?? process.env;
  if (!options.server)
    throw new UsageError(
      `Pass --server <url>, e.g. VGATE_ENROLL_TOKEN=<token> ${CLI} runner enroll --server https://vgate.example.com`,
    );
  const server = normalizeServer(options.server, options.allowInsecureHttp === true);
  const name = (options.name ?? defaultRunnerName(env)).trim();
  if (name === '' || name.length > 100) throw new UsageError('--name must be 1 to 100 characters');
  const configDir = options.configDir ?? defaultConfigDir(env);
  const file = credentialsFile(server, configDir);
  // Checked before the token is read or spent: enrolling again replaces the stored key, so it must be asked for.
  if (!options.printEnv && existsSync(file) && options.force !== true)
    throw new UsageError(
      `A runner is already enrolled for ${new URL(server).host} (${file}); pass --force to enrol a new one and replace it`,
    );
  const { token, warnings } = await enrolmentToken(options, env);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const notReady = (summary: string, next: string[]): Result => ({
    command: 'runner enroll',
    ok: false,
    exitCode: EXIT.notReady,
    summary,
    data: { server, name, warnings },
    next,
    text: warnings.map((w) => `warning: ${w}`),
  });
  const checkDashboard = `check the project's runners in the dashboard for "${printable(name)}": if it is listed, the token was spent; revoke that runner and enrol again with a new token`;
  let response: HttpResponse;
  try {
    // A token is single-use: the request is retried only when it never left this machine (refused, unknown host).
    // Once it was sent, the server may have enrolled the runner and spent the token, and a retry would only fail.
    response = await withRetry(
      () =>
        httpRequest(`${server}${API_PREFIX}/runners/enroll`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token, name, publicKey }),
        }),
      options.retry ?? DEFAULT_RETRY,
      (outcome) => outcome instanceof NetworkError && !outcome.sent,
    );
  } catch (error) {
    if (error instanceof NetworkError && error.sent)
      return notReady(
        `The enrolment request reached ${server} but no answer came back (${printable(error.message)}); nothing was stored`,
        [checkDashboard],
      );
    return notReady(`The server at ${server} cannot be reached: ${printable((error as Error).message)}`, [
      `${CLI} runner enroll --server ${server} (the token is unspent)`,
    ]);
  }
  if (response.status >= 500 || response.status === 429)
    return notReady(
      `The server at ${server} failed the enrolment (HTTP ${response.status}): ${errorText(response)}; nothing was stored`,
      [checkDashboard],
    );
  const body = parseJson<EnrollResponse>(response);
  if (response.status !== 201 && response.status !== 200)
    return {
      command: 'runner enroll',
      ok: false,
      exitCode: EXIT.failed,
      summary: `The server refused the enrolment (HTTP ${response.status}): ${errorText(response)}`,
      data: { server, status: response.status, warnings },
      next: ['ask a project admin or QA lead for a new enrolment token (they are single-use and expire)'],
      text: warnings.map((w) => `warning: ${w}`),
    };
  if (!body || typeof body.keyId !== 'string' || typeof body.project !== 'string')
    return notReady(
      `The server at ${server} answered the enrolment without a keyId and project: is it a vgate server?`,
      [checkDashboard],
    );

  const project = printable(body.project);
  const enrolled = { server, project: body.project, runnerId: body.runnerId, keyId: body.keyId, name };
  if (options.printEnv) {
    const secrets = {
      VGATE_SERVER: server,
      VGATE_PROJECT_SLUG: body.project,
      VGATE_RUNNER_KEY_ID: body.keyId,
      VGATE_RUNNER_KEY: Buffer.from(privateKey, 'utf8').toString('base64'),
    };
    return {
      command: 'runner enroll',
      ok: true,
      exitCode: EXIT.ok,
      summary: `Runner "${printable(name)}" enrolled in project ${project}; nothing was stored on this machine: store the lines above as CI secrets, available only to the job that pushes (VGATE_RUNNER_KEY is the private key; anyone holding it can sign evidence as this runner)`,
      data: { ...enrolled, stored: null, env: secrets, warnings },
      next: [`${CLI} runner status`, `${CLI} push`],
      text: [
        ...Object.entries(secrets).map(([key, value]) => `${key}=${printable(value)}`),
        ...warnings.map((w) => `warning: ${w}`),
      ],
    };
  }
  writePrivateFile(
    file,
    `${JSON.stringify({ ...enrolled, enrolledAt: new Date().toISOString(), privateKeyPem: privateKey }, null, 2)}\n`,
  );
  return {
    command: 'runner enroll',
    ok: true,
    exitCode: EXIT.ok,
    summary: `Runner "${printable(name)}" enrolled in project ${project}; its key is in ${file} (mode 0600)`,
    data: { ...enrolled, stored: file, warnings },
    next: [`${CLI} runner status --server ${server}`, `${CLI} push`],
    text: warnings.map((w) => `warning: ${w}`),
  };
}

export interface StatusOptions {
  server?: string;
  allowInsecureHttp?: boolean;
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  retry?: RetryPolicy;
}

export async function runnerStatus(options: StatusOptions): Promise<Result> {
  let loaded: LoadedCredentials | undefined;
  const fail = (exitCode: number, summary: string, data?: unknown, next: string[] = []): Result => ({
    command: 'runner status',
    ok: false,
    exitCode,
    summary,
    data,
    next,
  });
  try {
    loaded = loadCredentials(options);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    return fail(EXIT.notReady, (error as Error).message);
  }
  if (!loaded)
    return fail(
      EXIT.notReady,
      'No runner credentials: set VGATE_SERVER, VGATE_RUNNER_KEY_ID and VGATE_RUNNER_KEY, or enrol this machine',
      undefined,
      [`VGATE_ENROLL_TOKEN=<token> ${CLI} runner enroll --server <url>`],
    );
  const { credentials, source } = loaded;
  let response: HttpResponse;
  try {
    response = await fetchSelf(credentials, options.retry);
  } catch (error) {
    return fail(
      EXIT.notReady,
      `The server at ${credentials.server} cannot be reached: ${printable((error as Error).message)}`,
      {
        server: credentials.server,
        source,
      },
    );
  }
  if (response.status >= 500 || response.status === 429)
    return fail(
      EXIT.notReady,
      `The server at ${credentials.server} is not ready (HTTP ${response.status}): ${errorText(response)}`,
    );
  const runner = parseJson<RunnerInfo>(response);
  if (response.status !== 200 || !runner || typeof runner.name !== 'string')
    return fail(
      EXIT.failed,
      `The server refused runner key ${printable(credentials.keyId)} (HTTP ${response.status}): ${errorText(response)}`,
      { server: credentials.server, keyId: credentials.keyId, source, status: response.status },
      ['check the clock of this machine (requests are dated), or enrol again: the runner may have been removed'],
    );
  const data = { server: credentials.server, source, runner };
  const shown = {
    name: printable(runner.name),
    project: printable(String(runner.project)),
    keyId: printable(String(runner.keyId)),
  };
  if (runner.revoked)
    return fail(
      EXIT.failed,
      `Runner "${shown.name}" of project ${shown.project} is REVOKED${runner.revokedAt ? ` since ${printable(String(runner.revokedAt))}` : ''}: the server refuses its evidence`,
      data,
      [`VGATE_ENROLL_TOKEN=<new token> ${CLI} runner enroll --server ${credentials.server} --force`],
    );
  return {
    command: 'runner status',
    ok: true,
    exitCode: EXIT.ok,
    summary: `Runner "${shown.name}" of project ${shown.project} is active on ${credentials.server} (key ${shown.keyId})`,
    data,
    next: [`${CLI} push --dry-run`],
    text: [
      `server     ${credentials.server}`,
      `project    ${shown.project}`,
      `runner     ${shown.name} (${printable(String(runner.id))})`,
      `key        ${shown.keyId} from ${source}`,
      `last seen  ${printable(String(runner.lastSeenAt ?? 'never'))}`,
    ],
  };
}
