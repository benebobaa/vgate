/**
 * What `vgate audit`, `vgate evidence` and `vgate receipt` share: the server address, a bearer token that only reads,
 * and GET requests that never leak the token into a message (docs/trust.md). These commands never sign anything and
 * never need a runner key: whoever checks the evidence has no reason to hold one.
 */
import { scrub } from './ci-oidc.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import {
  API_PREFIX,
  DEFAULT_RETRY,
  errorText,
  httpRequest,
  NetworkError,
  normalizeServer,
  parseJson,
  withRetry,
  type HttpResponse,
  type RetryPolicy,
} from './runner.ts';

export const AUDIT_TOKEN_PATTERN = /^vga_[A-Za-z0-9_-]{43}$/;
export const READ_TOKEN_PATTERN = /^vgr_[A-Za-z0-9_-]{43}$/;

export interface ServerOptions {
  server?: string;
  allowInsecureHttp?: boolean;
  env?: NodeJS.ProcessEnv;
  retry?: RetryPolicy;
  signal?: AbortSignal;
}

/** The command cannot go on and nothing was judged: exit 3 with this summary. */
export class NotReady extends Error {
  constructor(
    message: string,
    readonly next: string[] = [],
  ) {
    super(message);
  }
}

export function notReadyResult(command: string, error: NotReady, data?: unknown): Result {
  return { command, ok: false, exitCode: EXIT.notReady, summary: error.message, data, next: error.next };
}

/** The server as the command was told (`--server`, else `VGATE_SERVER`). */
export function serverOf(options: ServerOptions): string {
  const env = options.env ?? process.env;
  if (options.server === '') throw new UsageError('--server needs a value');
  const raw = options.server ?? (env.VGATE_SERVER || undefined);
  if (raw === undefined) throw new UsageError('Pass --server <url> or set VGATE_SERVER');
  return normalizeServer(raw, options.allowInsecureHttp === true);
}

/** A client of one server that reads with one token. */
export interface Reader {
  server: string;
  /** For `scrub`: everything that must never reach a message. */
  secrets: string[];
  /** GET an API path (`/audit/head`); the answer, whatever its status. A server that cannot be reached is NotReady. */
  get(path: string, binary?: boolean): Promise<HttpResponse>;
}

export function reader(options: ServerOptions, token: string, tokenName: string, pattern: RegExp): Reader {
  const server = serverOf(options);
  if (!pattern.test(token))
    throw new NotReady(`Nothing was checked: ${tokenName} is not a vgate token of the right kind`);
  const retry = options.retry ?? DEFAULT_RETRY;
  return {
    server,
    secrets: [token],
    async get(path, binary = false) {
      try {
        return await withRetry(
          () =>
            httpRequest(`${server}${API_PREFIX}${path}`, {
              method: 'GET',
              headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
              signal: options.signal,
              binary,
            }),
          retry,
          undefined,
          options.signal,
        );
      } catch (error) {
        if (error instanceof NetworkError)
          throw new NotReady(`The server at ${server} cannot be reached: ${scrub(error.message, [token])}`);
        throw error;
      }
    },
  };
}

/** The server's answer as JSON, or a NotReady/refusal that says what the server said. */
export function jsonOf<T>(response: HttpResponse, what: string, secrets: string[]): T {
  if (response.status !== 200) {
    const why = scrub(errorText(response), secrets);
    const hint =
      response.status === 401 || response.status === 403
        ? ' (the token is expired, revoked, or not allowed to read this)'
        : '';
    throw new NotReady(`${what} could not be read (HTTP ${response.status}): ${why}${hint}`);
  }
  const parsed = parseJson<T>(response);
  if (parsed === undefined)
    throw new NotReady(`The answer for ${what} is not JSON: is ${response.status} from a vgate server?`);
  return parsed;
}

export const point = (command: string) => `${CLI} ${command}`;
