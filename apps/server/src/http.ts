/** Shared HTTP plumbing: the app's context type, JSON body parsing and validation, small helpers. */
import type { Context } from 'hono';
import { z } from 'zod';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { sha256Hex } from './crypto.ts';
import { badRequest, HttpError } from './errors.ts';
import type { Storage } from './storage.ts';
import type { Notifier } from './notify.ts';
import type { OidcService } from './oidc.ts';
import type { CiOidc } from './ci-oidc.ts';

export interface Deps {
  config: Config;
  db: Db;
  storage: Storage;
  notifier: Notifier;
  oidc: OidcService | null;
  /** Verifies CI job tokens (docs/stages.md); its key fetcher is injectable so tests serve keys from memory. */
  ciOidc: CiOidc;
  migrationsDir: string;
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  disabled: boolean;
  hasPassword: boolean;
  mustChangePassword: boolean;
  oidcLinked: boolean;
  locale: 'id' | 'en' | null;
  createdAt: Date;
  sessionId: string;
  csrfToken: string;
  /** The first 12 hex digits of the session token's SHA-256: names the session in the audit log. */
  sessionLabel: string;
  /**
   * Set when the request was made with a read token (`Authorization: Bearer vgr_...`) instead of a session: the
   * principal is then a read-only stakeholder (or, for an auditor token, auditor) of exactly this project, on GET
   * requests only (src/auth.ts).
   */
  readToken?: { id: string; projectId: string; slug: string; role: 'stakeholder' | 'auditor' };
}

export type AppEnv = {
  Variables: {
    requestId: string;
    user: SessionUser | null;
    clientIp: string;
    /** The base read deadline for request bodies (VGATE_BODY_TIMEOUT_MS). */
    bodyTimeoutMs: number;
    /**
     * Set when the request was made with an audit token (`Authorization: Bearer vga_...`, docs/trust.md): the audit
     * chain's endpoints and nothing else. `user` is then null.
     */
    auditToken?: { id: string; name: string } | null;
  };
};

export type Ctx = Context<AppEnv>;

/** Default JSON body limit; the bundle endpoints raise it for a manifest of up to 2000 files. */
export const JSON_LIMIT = 1024 * 1024;
export const MANIFEST_LIMIT = 4 * 1024 * 1024;

export { AsyncSemaphore, KeyedSemaphore, Semaphore } from './limits.ts';
import { KeyedSemaphore, Semaphore } from './limits.ts';

/**
 * JSON bodies being read at once. Requests without a session or runner signature (sign-in, setup, enrolment) have
 * their own pool, so slow anonymous senders cannot starve signed-in users; one sender (an address when anonymous, an
 * identity otherwise) may hold only a few slots; manifests (up to 4 MB each) have their own pool. Every read also has
 * an absolute deadline (408).
 */
export const PUBLIC_BODY_SLOTS = new Semaphore(64);
export const AUTHENTICATED_BODY_SLOTS = new Semaphore(128);
export const BODY_SLOTS_PER_SENDER = new KeyedSemaphore(16);
export const LARGE_BODY_SLOTS = new Semaphore(4);
/** The largest JSON body an anonymous request may send (sign-in, setup, enrolment are tiny). */
export const PUBLIC_JSON_LIMIT = 64 * 1024;

const busy = () =>
  new HttpError('rate_limited', 'The server is reading too many uploads at once; retry in a few seconds.');

export interface ReadJsonOptions {
  limit?: number;
  optional?: boolean;
  /** The body's SHA-256 a signature already covers; a body that does not hash to it is refused (400). */
  expectSha256?: string;
  /**
   * Who sent it, when it was authenticated before its body (a runner's key id): it then reads from the authenticated
   * pool, capped per sender rather than per address.
   */
  authenticatedAs?: string;
}

/** The read deadline for a body: the base for up to 1 MB, growing with the limit (30 s at most for 4 MB). */
export function bodyDeadlineMs(base: number, limit: number): number {
  return Math.min(base * Math.max(1, Math.ceil(limit / JSON_LIMIT)), base * 3);
}

/**
 * Reads a JSON body. Requires `Content-Type: application/json`: a cross-site HTML form cannot send it without a CORS
 * preflight, which closes the login-CSRF and form-POST routes regardless of cookies. Bounded in size, in time (408),
 * and in how many are read at once (429 past that).
 */
export async function readJson(c: Ctx, limitOrOptions: number | ReadJsonOptions = JSON_LIMIT, optional = false) {
  const options = typeof limitOrOptions === 'number' ? { limit: limitOrOptions, optional } : limitOrOptions;
  const user = c.get('user');
  const authenticated = options.authenticatedAs !== undefined || user !== null;
  // Anonymous senders are capped per address; signed-in users and runners per identity, so anonymous slow senders
  // behind the same proxy address can never hold a signed-in user's reads.
  const sender = options.authenticatedAs ?? (user ? `user:${user.id}` : `addr:${c.get('clientIp')}`);
  const limit = authenticated
    ? (options.limit ?? JSON_LIMIT)
    : Math.min(options.limit ?? JSON_LIMIT, PUBLIC_JSON_LIMIT);
  const type = (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const length = Number(c.req.header('content-length') ?? '0');
  if (length > limit) throw new HttpError('too_large', `The request body is larger than ${limit} bytes.`);
  if (type !== 'application/json') {
    if (options.optional && (!c.req.raw.body || length === 0)) return {};
    throw badRequest('Send a JSON body with Content-Type: application/json.');
  }
  const releases: (() => void)[] = [];
  try {
    for (const take of [
      () => BODY_SLOTS_PER_SENDER.tryAcquire(sender),
      () => (authenticated ? AUTHENTICATED_BODY_SLOTS : PUBLIC_BODY_SLOTS).tryAcquire(),
      () => (limit > JSON_LIMIT ? LARGE_BODY_SLOTS.tryAcquire() : () => undefined),
    ]) {
      const release = take();
      if (!release) throw busy();
      releases.push(release);
    }
    const bytes = await readBytes(c.req.raw, limit, bodyDeadlineMs(c.get('bodyTimeoutMs'), limit));
    if (options.expectSha256 !== undefined && sha256Hex(bytes) !== options.expectSha256)
      throw badRequest('The body does not hash to X-Vgate-Content-SHA256.');
    const text = bytes.toString('utf8');
    if (options.optional && text.trim() === '') return {};
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw badRequest('The request body is not valid JSON.');
    }
  } finally {
    for (const release of releases) release();
  }
}

/**
 * Reads a whole body within `limit` bytes and `deadlineMs` (absolute: a sender trickling a byte at a time cannot
 * hold it open). A body the client abandons midway is a 400, never a server error.
 */
async function readBytes(request: Request, limit: number, deadlineMs: number): Promise<Buffer> {
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new HttpError('request_timeout', `The request body did not arrive within ${deadlineMs} ms.`)),
      deadlineMs,
    );
  });
  try {
    for (;;) {
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await Promise.race([reader.read(), deadline]);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw badRequest('The request body was interrupted.');
      }
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) throw new HttpError('too_large', `The request body is larger than ${limit} bytes.`);
      chunks.push(next.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks);
}

export function parseWith<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw badRequest(
      'The request is not valid.',
      result.error.issues.map((issue) => `${issue.path.join('.') || '(body)'}: ${issue.message}`),
    );
  }
  return result.data;
}

export async function body<T extends z.ZodType>(c: Ctx, schema: T, limit = JSON_LIMIT): Promise<z.infer<T>> {
  return parseWith(schema, await readJson(c, limit));
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SHA_RE = /^[0-9a-f]{64}$/;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A path parameter that must be a UUID; anything else is simply not found. */
export function uuidParam(c: Ctx, name: string): string {
  const value = c.req.param(name) ?? '';
  if (!UUID_RE.test(value)) throw new HttpError('not_found', 'Not found.');
  return value.toLowerCase();
}

export function slugParam(c: Ctx): string {
  const value = c.req.param('slug') ?? '';
  if (!SLUG_RE.test(value)) throw new HttpError('not_found', 'Not found.');
  return value;
}

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

/** Opaque cursors over a bigint sequence column. */
export function encodeCursor(seq: number): string {
  return Buffer.from(`s:${seq}`).toString('base64url');
}

export function decodeCursor(cursor: string | undefined): number | null {
  if (!cursor) return null;
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  const match = /^s:(\d{1,18})$/.exec(text);
  if (!match) throw badRequest('The cursor is not valid.');
  return Number(match[1]);
}

export function limitParam(c: Ctx, fallback = 50): number {
  const raw = c.req.query('limit');
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 200) throw badRequest('limit must be an integer from 1 to 200.');
  return value;
}
