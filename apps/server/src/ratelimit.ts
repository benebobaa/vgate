/**
 * The sign-in rate limit. Attempts are reserved atomically (one INSERT ... ON CONFLICT ... RETURNING per key) before
 * any password is checked, so parallel requests cannot all slip under the limit. Fixed 15-minute windows.
 *
 * - per account + address pair: a hard cap, so one address cannot keep guessing one account;
 * - per address (an IPv6 address counts by its /64): a higher hard cap across accounts;
 * - per account: only a growing delay, never a lock, so nobody can lock someone else out by failing on purpose.
 */
import { isIP } from 'node:net';
import type { Queryable } from './db.ts';

export const RATE = { pair: 10, address: 30, accountSoft: 10, windowMinutes: 15, maxDelayMs: 5000 } as const;

/** The address a limit counts by: an IPv4 address as is, an IPv6 address by its /64. */
export function addressBucket(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (isIP(ip) !== 6) return ip;
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

export interface Reservation {
  keys: string[];
  /** The window the attempt was counted in: a refund gives it back there, even after the clock moved on. */
  windowStart: Date;
  pair: number;
  address: number;
  account: number;
}

export function signInKeys(email: string, ip: string): { pair: string; address: string; account: string } {
  const e = email.trim().toLowerCase();
  const a = addressBucket(ip);
  return { pair: `pair:${e}|${a}`, address: `addr:${a}`, account: `acct:${e}` };
}

/** Counts this attempt against every key and returns the counts including it. */
export async function reserve(db: Queryable, email: string, ip: string): Promise<Reservation> {
  const k = signInKeys(email, ip);
  const keys = [k.pair, k.address, k.account];
  const { rows } = await db.query(
    `INSERT INTO rate_counters (key, window_start, n)
     SELECT unnest($1::text[]), date_bin(make_interval(mins => $2), now(), timestamptz '2000-01-01'), 1
     ON CONFLICT (key, window_start) DO UPDATE SET n = rate_counters.n + 1
     RETURNING key, n, window_start`,
    [keys, RATE.windowMinutes],
  );
  const n = (key: string) => Number(rows.find((r) => r.key === key)?.n ?? 0);
  return { keys, windowStart: rows[0].window_start, pair: n(k.pair), address: n(k.address), account: n(k.account) };
}

/** Whether a hard cap is exceeded. */
export const blocked = (r: Reservation): boolean => r.pair > RATE.pair || r.address > RATE.address;

/** The delay before checking the password: grows past the account's soft limit, capped. */
export const delayMs = (r: Reservation): number =>
  r.account > RATE.accountSoft ? Math.min((r.account - RATE.accountSoft) * 500, RATE.maxDelayMs) : 0;

/**
 * A successful sign-in does not count against any limit. The refund goes to the window the attempt was reserved in:
 * refunding the window current at the end would hand a sign-in that straddled a window boundary's slot to someone
 * guessing in the next window (formal/LoginRateLimit.tla found it).
 */
export async function refund(db: Queryable, reservation: Reservation): Promise<void> {
  await db.query(
    `UPDATE rate_counters SET n = n - 1
      WHERE key = ANY($1::text[]) AND n > 0 AND window_start = $2::timestamptz`,
    [reservation.keys, reservation.windowStart],
  );
}

/** CI token exchanges (an anonymous endpoint): every attempt from an address counts, whatever its outcome. */
export const EXCHANGE_RATE = { perAddress: 120, windowMinutes: 15 } as const;

/** Counts one token-exchange attempt from `ip` and returns the number of attempts this window, including it. */
export async function reserveExchange(db: Queryable, ip: string): Promise<number> {
  const { rows } = await db.query(
    `INSERT INTO rate_counters (key, window_start, n)
     VALUES ($1, date_bin(make_interval(mins => $2), now(), timestamptz '2000-01-01'), 1)
     ON CONFLICT (key, window_start) DO UPDATE SET n = rate_counters.n + 1
     RETURNING n`,
    [`ci-exchange:${addressBucket(ip)}`, EXCHANGE_RATE.windowMinutes],
  );
  return Number(rows[0].n);
}
