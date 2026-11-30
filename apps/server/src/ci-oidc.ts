/**
 * CI job tokens (docs/stages.md, "CI identities"): verifies the OIDC ID token GitHub Actions or GitLab CI issues to a
 * job, with Web Crypto only (no JWT library). Nothing in a token is trusted before its signature verifies, and the
 * issuer is checked against the operator's allowlist before any network request is made for it.
 *
 * - Algorithms: RS256 (RSASSA-PKCS1-v1_5, keys of at least 2048 bits) and ES256 (ECDSA P-256). The header's `alg` only
 *   selects between those two, and the key's own type must agree: `none`, HS256 (the public key used as a secret) and
 *   every other value are refused.
 * - Keys: the issuer's JWKS, located by `<issuer>/.well-known/openid-configuration`, over https only, with no
 *   redirects, a 5 s timeout and a 256 KB cap; cached for 10 minutes and refetched once on an unknown `kid`.
 * - Claims: `iss` in VGATE_CI_OIDC_ISSUERS, `aud` is VGATE_CI_OIDC_AUDIENCE, `exp`/`nbf`/`iat` with 60 s of skew, and a
 *   token older than 10 minutes (`iat`) is refused. Single use (`jti`) is the exchange's job: it needs the database.
 */
import type { Config } from './config.ts';
import { log } from './log.ts';

export const CLOCK_SKEW_SECONDS = 60;
export const MAX_TOKEN_AGE_SECONDS = 10 * 60;
export const JWKS_TTL_MS = 10 * 60 * 1000;
/** An unknown `kid` refetches an issuer's keys at most this often (forged tokens must not drive outbound fetches). */
export const JWKS_REFETCH_COOLDOWN_MS = 60 * 1000;
export const FETCH_TIMEOUT_MS = 5000;
export const FETCH_MAX_BYTES = 256 * 1024;
export const MAX_TOKEN_BYTES = 16 * 1024;

/** A token that cannot be trusted (401). The message never says which claim of an identity failed to match. */
export class CiTokenError extends Error {}

/** Fetches a JSON document over https. Injectable so tests serve keys from memory; production uses httpsJson. */
export type JsonFetcher = (url: string) => Promise<unknown>;

/** The production fetcher: no redirects, 5 s in total, at most 256 KB. */
export const httpsJson: JsonFetcher = async (url) => {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const length = Number(response.headers.get('content-length') ?? '0');
  if (length > FETCH_MAX_BYTES) throw new Error(`${url} is larger than ${FETCH_MAX_BYTES} bytes`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`${url} has no body`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > FETCH_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`${url} is larger than ${FETCH_MAX_BYTES} bytes`);
    }
    chunks.push(next.value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
};

interface Jwk {
  kty?: unknown;
  kid?: unknown;
  use?: unknown;
  alg?: unknown;
  n?: unknown;
  e?: unknown;
  crv?: unknown;
  x?: unknown;
  y?: unknown;
}

export interface VerifiedCiToken {
  issuer: string;
  jti: string;
  exp: number;
  iat: number;
  /** Every claim of the (verified) token. */
  payload: Record<string, unknown>;
}

export interface CiOidc {
  /** Verifies a JWT completely; throws CiTokenError (never anything that carries a claim of an unverified token). */
  verify(idToken: string): Promise<VerifiedCiToken>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function part(text: string, what: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    if (isObject(value)) return value;
  } catch {
    // falls through
  }
  throw new CiTokenError(`The token's ${what} is not a JSON object.`);
}

function b64urlLength(value: unknown): number {
  return typeof value === 'string' ? Buffer.from(value, 'base64url').length : 0;
}

/** Whether a JWK may verify tokens of `alg`: its type, curve, size and declared use/alg all agree. */
function usable(jwk: Jwk, alg: 'RS256' | 'ES256'): boolean {
  if (jwk.use !== undefined && jwk.use !== 'sig') return false;
  if (jwk.alg !== undefined && jwk.alg !== alg) return false;
  if (alg === 'RS256')
    return jwk.kty === 'RSA' && typeof jwk.e === 'string' && b64urlLength(jwk.n) >= 256; /* 2048 bits */
  return jwk.kty === 'EC' && jwk.crv === 'P-256' && b64urlLength(jwk.x) === 32 && b64urlLength(jwk.y) === 32;
}

async function verifySignature(jwk: Jwk, alg: 'RS256' | 'ES256', signed: string, sig: Buffer): Promise<boolean> {
  const signature = new Uint8Array(sig);
  const data = new TextEncoder().encode(signed);
  try {
    if (alg === 'RS256') {
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: 'RSA', n: jwk.n as string, e: jwk.e as string },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, data);
    }
    // A JWT's ES256 signature is the raw r || s (IEEE P1363), which is what Web Crypto verifies.
    if (signature.length !== 64) return false;
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: jwk.x as string, y: jwk.y as string },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, data);
  } catch {
    return false;
  }
}

export function createCiOidc(
  config: Pick<Config, 'ciOidcIssuers' | 'ciOidcAudience'>,
  fetchJson: JsonFetcher = httpsJson,
  now: () => number = Date.now,
): CiOidc {
  const cache = new Map<string, { keys: Jwk[]; at: number }>();
  const inflight = new Map<string, Promise<Jwk[]>>();

  /** Only https URLs are ever requested, whatever the fetcher is. */
  async function getJson(url: string): Promise<unknown> {
    if (!url.startsWith('https://')) throw new Error(`${url} is not an https URL`);
    return fetchJson(url);
  }

  function load(issuer: string): Promise<Jwk[]> {
    const running = inflight.get(issuer);
    if (running) return running;
    const task = (async () => {
      const discovery = await getJson(`${issuer}/.well-known/openid-configuration`);
      if (!isObject(discovery) || discovery.issuer !== issuer || typeof discovery.jwks_uri !== 'string')
        throw new Error("the discovery document is not the issuer's");
      const set = await getJson(discovery.jwks_uri);
      if (!isObject(set) || !Array.isArray(set.keys) || set.keys.length > 100) throw new Error('the JWKS is not valid');
      const keys = set.keys.filter(isObject) as Jwk[];
      cache.set(issuer, { keys, at: now() });
      return keys;
    })().finally(() => inflight.delete(issuer));
    inflight.set(issuer, task);
    return task;
  }

  async function keyFor(issuer: string, kid: string, alg: 'RS256' | 'ES256'): Promise<Jwk> {
    const find = (keys: Jwk[]) => keys.find((k) => k.kid === kid && usable(k, alg));
    let keys: Jwk[];
    let fresh = false;
    const cached = cache.get(issuer);
    try {
      if (cached && now() - cached.at < JWKS_TTL_MS) keys = cached.keys;
      else {
        keys = await load(issuer);
        fresh = true;
      }
      let jwk = find(keys);
      // An unknown kid may be a key the issuer rotated in since: one refetch, unless this very request just fetched or
      // the keys are younger than the cooldown (a stream of forged kids must not turn into a stream of fetches).
      const age = now() - (cache.get(issuer)?.at ?? 0);
      if (!jwk && !fresh && age >= JWKS_REFETCH_COOLDOWN_MS) jwk = find(await load(issuer));
      if (jwk) return jwk;
    } catch (error) {
      // The details (URLs, upstream status) stay in the server log, not in an answer to an unauthenticated caller.
      log('warn', 'CI issuer keys could not be fetched', { issuer, error: (error as Error).message });
      throw new CiTokenError("The issuer's signing keys could not be fetched; try again later.");
    }
    throw new CiTokenError('The token is signed with a key the issuer does not publish.');
  }

  return {
    async verify(idToken) {
      if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > MAX_TOKEN_BYTES)
        throw new CiTokenError('The token is not a JWT.');
      const parts = idToken.split('.');
      if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p)))
        throw new CiTokenError('The token is not a JWT.');
      const header = part(parts[0], 'header');
      const payload = part(parts[1], 'payload');
      const alg = header.alg;
      if (alg !== 'RS256' && alg !== 'ES256') throw new CiTokenError('The token uses an unsupported algorithm.');
      if (header.crit !== undefined) throw new CiTokenError('The token has critical header extensions.');
      const kid = header.kid;
      if (typeof kid !== 'string' || kid.length === 0 || kid.length > 200)
        throw new CiTokenError('The token names no signing key.');
      const issuer = payload.iss;
      if (typeof issuer !== 'string' || !config.ciOidcIssuers.includes(issuer) || !issuer.startsWith('https://'))
        throw new CiTokenError('The token was issued by an issuer this server does not accept.');

      const jwk = await keyFor(issuer, kid, alg);
      const ok = await verifySignature(jwk, alg, `${parts[0]}.${parts[1]}`, Buffer.from(parts[2], 'base64url'));
      if (!ok) throw new CiTokenError('The token signature does not verify.');

      // Only now are the claims believed.
      const seconds = now() / 1000;
      const { exp, iat, nbf, jti, aud } = payload;
      if (typeof exp !== 'number' || !Number.isFinite(exp) || typeof iat !== 'number' || !Number.isFinite(iat))
        throw new CiTokenError('The token has no valid exp and iat.');
      if (nbf !== undefined && (typeof nbf !== 'number' || !Number.isFinite(nbf)))
        throw new CiTokenError('The token has an invalid nbf.');
      if (seconds > exp + CLOCK_SKEW_SECONDS) throw new CiTokenError('The token has expired.');
      if (typeof nbf === 'number' && nbf > seconds + CLOCK_SKEW_SECONDS)
        throw new CiTokenError('The token is not valid yet.');
      if (iat > seconds + CLOCK_SKEW_SECONDS) throw new CiTokenError('The token was issued in the future.');
      if (seconds - iat > MAX_TOKEN_AGE_SECONDS)
        throw new CiTokenError('The token is older than 10 minutes; ask the CI system for a fresh one.');
      const audiences = Array.isArray(aud) ? aud : [aud];
      if (!audiences.includes(config.ciOidcAudience))
        throw new CiTokenError(`The token's audience is not ${config.ciOidcAudience}.`);
      if (typeof jti !== 'string' || jti.length === 0 || jti.length > 256)
        throw new CiTokenError('The token has no jti.');
      return { issuer, jti, exp, iat, payload };
    },
  };
}

/** The claims an identity can match, and the ones a run records, from a verified token (GitHub and GitLab names). */
export interface MappedClaims {
  match: { repository?: string; ref?: string; workflowRef?: string; environment?: string };
  record: { repository?: string; ref?: string; sha?: string; workflow?: string; runId?: string; actor?: string };
}

/** A claim to match on: a non-empty string exactly as issued (a number or object never matches an identity). */
const exact = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;
/** A claim to record on a run: a string, or a number as text, cut to 400 characters. */
const str = (value: unknown): string | undefined => {
  if (typeof value === 'string' && value.length > 0) return value.slice(0, 400);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
};

/**
 * GitLab's `ref` is bare (`main`) with the kind in `ref_type`; it is qualified like GitHub's (`refs/heads/main`,
 * `refs/tags/main`) so a tag named like a protected branch never matches a branch identity. Any other `ref_type`, or
 * none, yields no ref at all (fails closed for an identity that names one).
 */
function gitlabRef(payload: Record<string, unknown>): string | undefined {
  const ref = exact(payload.ref);
  if (ref === undefined) return undefined;
  if (payload.ref_type === 'branch') return `refs/heads/${ref}`;
  if (payload.ref_type === 'tag') return `refs/tags/${ref}`;
  return undefined;
}

/**
 * GitLab tokens carry `project_path`; GitHub's carry `repository`. A token with `project_path` is read by GitLab's names
 * and never by GitHub's, so a GitHub token cannot be steered into the other mapping (GitHub issues no such claim).
 */
export function mapClaims(payload: Record<string, unknown>): MappedClaims {
  const gitlab = typeof payload.project_path === 'string';
  const only = <T extends Record<string, string | undefined>>(o: T) =>
    Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  if (gitlab)
    return {
      match: only({
        repository: exact(payload.project_path),
        ref: gitlabRef(payload),
        workflowRef: exact(payload.ci_config_ref_uri),
        environment: exact(payload.environment),
      }),
      record: only({
        repository: str(payload.project_path),
        ref: gitlabRef(payload) ?? str(payload.ref),
        sha: str(payload.sha),
        workflow: str(payload.ci_config_ref_uri),
        runId: str(payload.pipeline_id),
        actor: str(payload.user_login),
      }),
    };
  return {
    match: only({
      repository: exact(payload.repository),
      ref: exact(payload.ref),
      workflowRef: exact(payload.job_workflow_ref),
      environment: exact(payload.environment),
    }),
    record: only({
      repository: str(payload.repository),
      ref: str(payload.ref),
      sha: str(payload.sha),
      workflow: str(payload.job_workflow_ref) ?? str(payload.workflow),
      runId: str(payload.run_id),
      actor: str(payload.actor),
    }),
  };
}

/**
 * The repository's stable numeric id from a verified token: GitLab's `project_id`, GitHub's `repository_id` (a string
 * or an integer). Undefined when the token carries none: such a token never matches an identity.
 */
export function repositoryIdOf(payload: Record<string, unknown>): string | undefined {
  const raw = typeof payload.project_path === 'string' ? payload.project_id : payload.repository_id;
  if (typeof raw === 'string' && /^[0-9]{1,20}$/.test(raw)) return raw;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return String(raw);
  return undefined;
}

/** Whether an identity's claims all equal the token's (an omitted claim is not checked; matching is exact). */
export function identityMatches(
  identity: { repository?: string; ref?: string; workflowRef?: string; environment?: string },
  token: MappedClaims['match'],
): boolean {
  if (identity.repository === undefined || token.repository !== identity.repository) return false;
  for (const key of ['ref', 'workflowRef', 'environment'] as const)
    if (identity[key] !== undefined && token[key] !== identity[key]) return false;
  return true;
}
