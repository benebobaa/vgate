/** Passwords (argon2id via Bun.password), opaque tokens and hashes. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AsyncSemaphore } from './limits.ts';

/** OWASP's argon2id baseline (19 MiB, t=2, p=1). */
export const ARGON = { algorithm: 'argon2id', memoryCost: 19456, timeCost: 2 } as const;

/** Hashes computed at once: each holds 19 MiB and a core, so a burst of sign-ins queues instead of exhausting memory. */
export const PASSWORD_SLOTS = new AsyncSemaphore(4);

export function hashPassword(password: string): Promise<string> {
  return PASSWORD_SLOTS.run(() => Bun.password.hash(password.normalize('NFC'), ARGON));
}

/** Whether a stored hash was made with other parameters than today's (rehash it after the next good sign-in). */
export function needsRehash(stored: string): boolean {
  return !stored.startsWith(`$argon2id$v=19$m=${ARGON.memoryCost},t=${ARGON.timeCost},p=1$`);
}

let dummy: Promise<string> | null = null;

/**
 * Checks a password against an argon2id hash. An unknown account (null) is checked against a dummy hash of the same
 * cost, so a response's timing does not tell which addresses exist.
 */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  dummy ??= hashPassword(randomBytes(16).toString('hex'));
  const hash = stored ?? (await dummy);
  let ok = false;
  try {
    ok = await PASSWORD_SLOTS.run(() => Bun.password.verify(password.normalize('NFC'), hash));
  } catch {
    ok = false;
  }
  return stored !== null && ok;
}

/** An opaque random token: 32 bytes, base64url, with a short prefix saying what it is. */
export function newToken(prefix = ''): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

export function sha256Hex(data: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Constant-time string comparison (for CSRF tokens and the like). */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A short, non-reversible label for a session in the audit log: the first 12 hex digits of its token's hash. */
export const sessionLabel = (tokenHash: string): string => tokenHash.slice(0, 12);
