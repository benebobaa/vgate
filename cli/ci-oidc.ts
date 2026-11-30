/**
 * `--oidc github|gitlab`: a CI job proves who it is with the OIDC ID token its CI issued, and trades it for a short-lived
 * runner credential (docs/stages.md rule 6, `POST /api/v1/ci/token-exchange`). No long-lived secret is stored anywhere.
 *
 * The job makes a fresh Ed25519 key pair here, sends the server only the public key, and signs every later request
 * with the private one through the same signed-request code an enrolled runner uses (cli/runner.ts). The private key
 * and the ID token live in memory and nowhere else: never a file, never a log line, never a report, never an error
 * message (every message made here goes through `scrub`).
 */
import { createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { EXIT, UsageError } from './output.ts';
import {
  API_PREFIX,
  DEFAULT_RETRY,
  errorText,
  httpRequest,
  isLoopback,
  NetworkError,
  parseJson,
  printable,
  withRetry,
  type HttpResponse,
  type LoadedCredentials,
  type RetryPolicy,
} from './runner.ts';

export type OidcProvider = 'github' | 'gitlab';

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const JWT = /\beyJ[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]*/g;
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const BEARER = /\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

/** `--oidc` as given: github or gitlab, else a usage error. */
export function parseOidcProvider(value: string | true | undefined): OidcProvider | undefined {
  if (value === undefined) return undefined;
  if (value === 'github' || value === 'gitlab') return value;
  throw new UsageError(`--oidc must be github or gitlab, not ${value === true ? 'empty' : JSON.stringify(value)}`);
}

/**
 * `text` with every secret this flow handles made unreadable, then made printable: the exact secrets given, anything
 * shaped like a JWT, a private key block, or a bearer value. Server messages and network errors go through this before
 * they reach a message.
 */
export function scrub(text: string, secrets: Array<string | undefined> = []): string {
  let out = text;
  for (const secret of secrets) if (secret && secret.length >= 8) out = out.split(secret).join('[redacted]');
  out = out.replace(PRIVATE_KEY_BLOCK, '[redacted]').replace(JWT, '[redacted]').replace(BEARER, '$1 [redacted]');
  return printable(out);
}

/** The exchange could not give a credential: the exit code the command ends with, and a message safe to print. */
export class OidcError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly next: string[] = [],
  ) {
    super(message);
  }
}

/** What the server said about the identity the job exchanged its token for. */
export interface CiIdentityInfo {
  id: string;
  name: string;
  expiresAt: string;
  pushStages: string[];
  canCreateReleases: boolean;
  canPromote: string[];
}

export interface OidcExchange {
  /** The ephemeral credential: the key lives in this object only, in memory. */
  loaded: LoadedCredentials;
  identity: CiIdentityInfo;
}

export interface OidcOptions {
  provider: OidcProvider;
  /** The server's normalized URL (normalizeServer). */
  server: string;
  /** The project's slug on the server. */
  project: string;
  /** --audience (GitHub only). */
  audience?: string;
  env: NodeJS.ProcessEnv;
  retry?: RetryPolicy;
  /** Programmatic (tests): the key pair to use instead of a random one, so a test knows what must never be printed. */
  generateKey?: () => { publicKey: KeyObject | string; privateKey: string };
  signal?: AbortSignal;
}

const notReady = (message: string, next: string[] = []) => new OidcError(message, EXIT.notReady, next);

/** The audience the token must carry: --audience, `VGATE_OIDC_AUDIENCE`, else the server's URL. */
export function oidcAudience(
  server: string,
  audience: string | undefined,
  env: NodeJS.ProcessEnv,
): { audience: string; from: string } {
  if (audience !== undefined) return { audience, from: '--audience' };
  if (env.VGATE_OIDC_AUDIENCE) return { audience: env.VGATE_OIDC_AUDIENCE, from: 'VGATE_OIDC_AUDIENCE' };
  return { audience: server, from: 'the server URL' };
}

/** A fresh Ed25519 key pair: the private key as PKCS#8 PEM, the public key as base64 of its DER SPKI. */
function freshKey(): { publicKeyBase64: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyBase64: publicKey.toString('base64'), privateKeyPem: privateKey };
}

function spkiBase64(publicKey: KeyObject | string): string {
  const key = typeof publicKey === 'string' ? createPublicKey(publicKey) : publicKey;
  return key.export({ type: 'spki', format: 'der' }).toString('base64');
}

/** The job's ID token from GitHub Actions: the request URL and bearer GitHub gives a job with `id-token: write`. */
async function githubToken(options: OidcOptions): Promise<string> {
  const { env } = options;
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer)
    throw notReady(
      'GitHub did not give this job an OIDC token (ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN are not set): add `permissions: id-token: write` to the workflow or the job',
      ['see docs/push.md, "CI identities and OIDC"'],
    );
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw notReady('ACTIONS_ID_TOKEN_REQUEST_URL is not a URL');
  }
  // The bearer must not cross the network in the clear: https, or this machine (the tests' stand-in for GitHub).
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && isLoopback(target.hostname)))
    throw notReady('ACTIONS_ID_TOKEN_REQUEST_URL must be an https URL');
  const { audience } = oidcAudience(options.server, options.audience, env);
  target.searchParams.set('audience', audience);
  let response: HttpResponse;
  try {
    response = await withRetry(
      () =>
        httpRequest(target.toString(), {
          method: 'GET',
          headers: { authorization: `bearer ${bearer}`, accept: 'application/json; api-version=2.0' },
          signal: options.signal,
        }),
      options.retry ?? DEFAULT_RETRY,
      undefined,
      options.signal,
    );
  } catch (error) {
    if (error instanceof NetworkError)
      throw notReady(`GitHub's token service cannot be reached: ${scrub(error.message, [bearer])}`);
    throw error;
  }
  if (response.status !== 200)
    throw new OidcError(
      `GitHub refused to issue an OIDC token (HTTP ${response.status}): ${scrub(errorText(response), [bearer])}`,
      response.status >= 500 || response.status === 429 ? EXIT.notReady : EXIT.failed,
      ['check the workflow has `permissions: id-token: write`'],
    );
  const token = parseJson<{ value?: unknown }>(response)?.value;
  if (typeof token !== 'string' || token.split('.').length !== 3 || token.length > 16384)
    throw notReady("GitHub's token service did not answer with an ID token");
  return token;
}

/** GitLab: the pipeline declares the token under `id_tokens:` and GitLab puts it in the variable. */
function gitlabToken(env: NodeJS.ProcessEnv): string {
  const token = env.VGATE_ID_TOKEN;
  if (!token)
    throw notReady(
      'VGATE_ID_TOKEN is not set: declare it for this job under `id_tokens:` with `aud:` the audience the vgate server expects',
      ['see docs/push.md, "CI identities and OIDC"'],
    );
  if (token.split('.').length !== 3 || token.length > 16384)
    throw notReady('VGATE_ID_TOKEN is not an ID token (a JWT)');
  return token;
}

/**
 * Exchanges the job's ID token for an ephemeral runner credential. Throws OidcError (exit 1: the server refused the
 * token or the identity; exit 3: not ready: no token, or the server or the CI's token service unreachable).
 *
 * The exchange is retried only where the token cannot have been used: a connection that never carried the request, or
 * the server saying it is busy or restarting (429, 502, 503, 504). A token is single-use (the server keeps its `jti`),
 * so a request that may have been processed is never sent twice.
 */
export async function exchangeOidc(options: OidcOptions): Promise<OidcExchange> {
  if (!SLUG.test(options.project))
    throw new UsageError(`--project must be the project's slug on the server, not ${JSON.stringify(options.project)}`);
  const idToken = options.provider === 'github' ? await githubToken(options) : gitlabToken(options.env);
  const bearer = options.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  const supplied = options.generateKey?.();
  const generated = supplied ? undefined : freshKey();
  const privateKeyPem = supplied?.privateKey ?? generated!.privateKeyPem;
  const publicKey = supplied ? spkiBase64(supplied.publicKey) : generated!.publicKeyBase64;
  const secrets = [idToken, bearer, privateKeyPem, Buffer.from(privateKeyPem, 'utf8').toString('base64')];
  let response: HttpResponse;
  try {
    response = await withRetry(
      () =>
        httpRequest(`${options.server}${API_PREFIX}/ci/token-exchange`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ project: options.project, idToken, publicKey }),
          signal: options.signal,
        }),
      options.retry ?? DEFAULT_RETRY,
      (outcome) =>
        outcome instanceof NetworkError
          ? !outcome.sent
          : outcome.status === 429 || outcome.status === 502 || outcome.status === 503 || outcome.status === 504,
      options.signal,
    );
  } catch (error) {
    if (error instanceof NetworkError)
      throw notReady(
        error.sent
          ? `the CI token exchange reached ${options.server} but no answer came back (${scrub(error.message, secrets)}); the token may be spent, so run the job again`
          : `the server at ${options.server} cannot be reached: ${scrub(error.message, secrets)}`,
      );
    throw error;
  }
  if (response.status !== 200)
    throw new OidcError(
      `the server refused the CI token exchange (HTTP ${response.status}): ${scrub(errorText(response), secrets)}`,
      response.status >= 500 || response.status === 429 ? EXIT.notReady : EXIT.failed,
      response.status === 403 || response.status === 401
        ? [
            "check that a project admin registered a CI identity matching this job (docs/stages.md), and that the token's audience is the one the server expects (--audience or VGATE_OIDC_AUDIENCE; the server URL by default)",
          ]
        : [],
    );
  const body = parseJson<{
    runnerId?: unknown;
    keyId?: unknown;
    expiresAt?: unknown;
    identity?: { id?: unknown; name?: unknown };
    pushStages?: unknown;
    canCreateReleases?: unknown;
    canPromote?: unknown;
  }>(response);
  if (
    !body ||
    typeof body.runnerId !== 'string' ||
    body.runnerId === '' ||
    typeof body.keyId !== 'string' ||
    !/^ed25519:[0-9a-f]{32}$/.test(body.keyId) ||
    typeof body.expiresAt !== 'string' ||
    typeof body.identity?.name !== 'string'
  )
    throw notReady(
      `the server at ${options.server} answered the token exchange without a runnerId, keyId, expiresAt and identity: is it a vgate server?`,
    );
  const stages = (value: unknown) =>
    Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string') : [];
  return {
    loaded: {
      credentials: {
        server: options.server,
        project: options.project,
        runnerId: body.runnerId,
        // The server names an ephemeral runner by its keyId, as an enrolled one: X-Vgate-Runner and the envelope carry it.
        keyId: body.keyId,
        name: body.identity.name,
        privateKeyPem,
      },
      source: `CI identity "${printable(body.identity.name)}" (${options.provider} OIDC, expires ${printable(body.expiresAt)})`,
    },
    identity: {
      id: typeof body.identity.id === 'string' ? body.identity.id : '',
      name: body.identity.name,
      expiresAt: body.expiresAt,
      pushStages: stages(body.pushStages),
      canCreateReleases: body.canCreateReleases === true,
      canPromote: stages(body.canPromote),
    },
  };
}
