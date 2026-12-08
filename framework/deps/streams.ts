/**
 * Redis / Valkey Streams helper: observes entries non-destructively and feeds entries via XADD.
 *
 * `spy(stream)` records the stream's last ID BEFORE the test acts (`XREVRANGE stream + - COUNT 1`, or `0-0` when
 * empty/missing) and starts a plain `XREAD BLOCK` from it on a connection of its own, so an entry the service adds and
 * then acks and deletes (or trims) is still seen. `spy.expect` and `spy.expectNone` also catch up with
 * `XRANGE stream (<lastId> +` — never `XREADGROUP`, never `XACK`, never `XDEL`, so the service's own consumer groups
 * still receive every entry. A spy holds a connection until `spy.stop()` or until `close()` (the fixture closes the
 * client at the end of the worker): stop spies a long test no longer needs. A spy whose read failed makes `expect` and
 * `expectNone` throw instead of passing.
 *
 * Parallel workers: each spy sees only entries appended after its own start, and multiple workers sharing a stream
 * must match on a value that identifies the test's own entry (such as a run-unique order or customer ID).
 */
import { inspect } from 'node:util';
import { createClient } from 'redis';
import type { DependencyGuard } from '../http/write-guard.ts';
import { normalizeRedisUrl } from './redis.ts';

export interface StreamEntry {
  id: string;
  fields: Record<string, string>;
}

/** Exact field equality map (must have at least one key) or a predicate over each entry. */
export type StreamMatch = Record<string, string> | ((entry: StreamEntry) => boolean);

export interface StreamExpectOptions {
  timeoutMs?: number;
  pollMs?: number;
}

export interface StreamExpectNoneOptions {
  waitMs?: number;
  pollMs?: number;
}

const PAGE_SIZE = 500;

function compileMatch(match: StreamMatch): { predicate: (entry: StreamEntry) => boolean; label: string } {
  if (typeof match === 'function') return { predicate: match, label: match.name || 'predicate' };
  const pairs = Object.entries(match);
  if (pairs.length === 0) {
    throw new Error(
      'streams match object must specify at least one field: an empty match {} would match every entry on the stream',
    );
  }
  for (const [key, value] of pairs) {
    if (typeof value !== 'string')
      throw new Error(`streams match.${key} must be a string (Redis Stream fields are strings, got ${typeof value})`);
  }
  return {
    predicate: (entry) => pairs.every(([key, value]) => entry.fields[key] === value),
    label: JSON.stringify(match),
  };
}

function assertStreamName(stream: string): void {
  if (typeof stream !== 'string' || stream === '') throw new Error('stream name must be a non-empty string');
}

type RawEntry = { id: string; message: Record<string, string> };

/** What the spy needs from a second, dedicated connection: a blocking `XREAD` (plain, no group, nothing consumed). */
export interface StreamReader {
  /** Entries with an ID greater than `id`, waiting up to `BLOCK` ms for the first; `[]` when the wait ran out. */
  xRead(key: string, id: string, options: { BLOCK: number; COUNT: number }): Promise<RawEntry[]>;
  /** Drops the connection at once (a blocked `XREAD` would delay a polite `QUIT`). */
  close(): void;
}

export interface StreamClient {
  xRevRange(key: string, start: string, end: string, options?: { COUNT?: number }): Promise<RawEntry[]>;
  xRange(key: string, start: string, end: string, options?: { COUNT?: number }): Promise<RawEntry[]>;
  xAdd(key: string, id: string, message: Record<string, string>): Promise<string>;
  quit(): Promise<unknown>;
}

const BLOCK_MS = 1_000;

/** Compares two stream IDs (`<ms>-<seq>`). */
function compareIds(a: string, b: string): number {
  const [am = 0, as = 0] = a.split('-').map(Number);
  const [bm = 0, bs = 0] = b.split('-').map(Number);
  return am !== bm ? am - bm : as - bs;
}

/**
 * Collects every entry appended after `afterId`. A dedicated connection runs a plain `XREAD BLOCK` (no group: nothing
 * is consumed, acked or deleted) from the moment `spy()` returns, so an entry the service adds, acks and deletes (or
 * trims away with MAXLEN) a moment later is still caught: the wait is on the server, not a poll every 100 ms. Every
 * look at the stream also catches up with `XRANGE` from the last entry seen, so nothing that is still stored is missed
 * while a read is in flight. An entry that is added AND removed within the round trip of one `XREAD` can still be lost.
 */
export class StreamSpy {
  private readonly seen: StreamEntry[] = [];
  private readonly waiters = new Set<() => void>();
  private last: string;
  private stopped = false;
  /** Why the blocking read stopped, once it has: a spy that cannot read proves nothing. */
  private ended?: string;

  constructor(
    private readonly client: StreamClient,
    readonly stream: string,
    /** The last entry ID present when `spy()` started, or `0-0` when the stream did not exist or was empty. */
    readonly afterId: string,
    private readonly reader?: StreamReader,
  ) {
    this.last = afterId;
    if (reader) void this.pump(reader);
  }

  private ingest(batch: RawEntry[]): void {
    let added = false;
    for (const item of batch) {
      if (compareIds(item.id, this.last) <= 0) continue;
      this.seen.push({ id: item.id, fields: { ...item.message } });
      this.last = item.id;
      added = true;
    }
    if (added) for (const wake of [...this.waiters]) wake();
  }

  private async pump(reader: StreamReader): Promise<void> {
    try {
      while (!this.stopped)
        this.ingest(await reader.xRead(this.stream, this.last, { BLOCK: BLOCK_MS, COUNT: PAGE_SIZE }));
    } catch (error) {
      if (!this.stopped) this.ended = error instanceof Error ? error.message : String(error);
    }
    for (const wake of [...this.waiters]) wake();
  }

  /** Reads what is stored after the last entry seen (read-only `XRANGE`). */
  private async catchUp(): Promise<void> {
    for (;;) {
      const batch = await this.client.xRange(this.stream, `(${this.last}`, '+', { COUNT: PAGE_SIZE });
      this.ingest(batch);
      if (batch.length < PAGE_SIZE) return;
    }
  }

  private assertReading(): void {
    if (this.ended !== undefined)
      throw new Error(
        `stream spy on ${this.stream} stopped reading: ${this.ended}, so it cannot show that nothing arrived`,
      );
  }

  private waitForActivity(ms: number): Promise<void> {
    return new Promise<void>((done) => {
      const wake = () => {
        this.waiters.delete(wake);
        clearTimeout(timer);
        done();
      };
      const timer = setTimeout(wake, ms);
      this.waiters.add(wake);
    });
  }

  /** Every entry appended after `afterId` that this spy has seen so far. */
  async entries(): Promise<StreamEntry[]> {
    await this.catchUp();
    return [...this.seen];
  }

  /** Waits for the first entry appended after `spy()` started that satisfies `match`. */
  async expect(
    match: StreamMatch,
    { timeoutMs = 10_000, pollMs = 100 }: StreamExpectOptions = {},
  ): Promise<StreamEntry> {
    const { predicate, label } = compileMatch(match);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await this.catchUp();
      const hit = this.seen.find(predicate);
      if (hit) return hit;
      this.assertReading();
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const preview =
          this.seen
            .slice(0, 3)
            .map((e) => `${e.id} ${JSON.stringify(e.fields).slice(0, 80)}`)
            .join(' | ') || 'none';
        throw new Error(
          `No stream entry on ${this.stream} after ${this.afterId} matching ${label} within ${timeoutMs} ms ` +
            `(${this.seen.length} other(s): ${preview})`,
        );
      }
      await this.waitForActivity(Math.min(pollMs, remaining));
    }
  }

  /**
   * Asserts that no entry matching `match` (or any entry, when omitted) arrives within `waitMs`. Throws, instead of
   * passing, when the blocking read failed before the deadline.
   */
  async expectNone(match?: StreamMatch, { waitMs = 1_500, pollMs = 100 }: StreamExpectNoneOptions = {}): Promise<void> {
    const compiled = match === undefined ? undefined : compileMatch(match);
    const deadline = Date.now() + waitMs;
    for (;;) {
      await this.catchUp();
      const hit = compiled ? this.seen.find(compiled.predicate) : this.seen[0];
      if (hit) {
        const what = compiled ? ` matching ${compiled.label}` : '';
        throw new Error(
          `Expected no stream entry on ${this.stream} after ${this.afterId}${what}, ` +
            `got ${hit.id} ${JSON.stringify(hit.fields).slice(0, 120)}`,
        );
      }
      this.assertReading();
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await this.waitForActivity(Math.min(pollMs, remaining));
    }
  }

  /** Stops the blocking read and closes its connection. `RedisStreams.close()` stops every spy it started. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.reader?.close();
    for (const wake of [...this.waiters]) wake();
  }
}

export class RedisStreams {
  private readonly spies = new Set<StreamSpy>();

  private constructor(
    private readonly client: StreamClient,
    private readonly guard: DependencyGuard,
    private readonly openReader: () => Promise<StreamReader>,
  ) {}

  static async connect(url: string, guard: DependencyGuard = () => undefined): Promise<RedisStreams> {
    const client = createClient({ url: normalizeRedisUrl(url) });
    // A connection error otherwise surfaces as an unhandled 'error' event that kills the worker.
    client.on('error', () => undefined);
    await client.connect();
    // Each spy blocks a connection of its own in `XREAD BLOCK`, so it never holds up the others or the XRANGE reads.
    const openReader = async (): Promise<StreamReader> => {
      const reader = client.duplicate();
      reader.on('error', () => undefined);
      await reader.connect();
      return {
        xRead: async (key, id, options) => {
          const reply = (await reader.xRead({ key, id }, options)) as unknown;
          if (!reply) return [];
          const streams = Array.isArray(reply) ? (reply as Array<{ messages: RawEntry[] }>) : [];
          return streams.flatMap((entry) => entry.messages);
        },
        close: () => reader.destroy(),
      };
    };
    return new RedisStreams(client as unknown as StreamClient, guard, openReader);
  }

  /** @internal For unit tests against an in-process stub client without a live server. */
  static fromClient(
    client: StreamClient,
    guard: DependencyGuard = () => undefined,
    openReader: () => Promise<StreamReader> = () => Promise.reject(new Error('this stub client has no reader')),
  ): RedisStreams {
    return new RedisStreams(client, guard, openReader);
  }

  [inspect.custom](): string {
    return 'RedisStreams {}';
  }

  toJSON(): Record<string, never> {
    return {};
  }

  /**
   * Records `stream`'s current last ID BEFORE the test acts. Subsequent `expect` / `expectNone` calls inspect only
   * entries appended strictly after that ID, using read-only `XRANGE`.
   */
  async spy(stream: string): Promise<StreamSpy> {
    assertStreamName(stream);
    const tail = await this.client.xRevRange(stream, '+', '-', { COUNT: 1 });
    const afterId = tail[0]?.id ?? '0-0';
    const reader = await this.openReader();
    const spy = new StreamSpy(this.client, stream, afterId, reader);
    this.spies.add(spy);
    return spy;
  }

  /** Appends an entry to `stream` to feed the service under test (guarded write: `<dependency>:add`). */
  async add(stream: string, fields: Record<string, string>): Promise<string> {
    assertStreamName(stream);
    const entries = Object.entries(fields);
    if (entries.length === 0) throw new Error(`streams.add(${stream}): fields must contain at least one key`);
    for (const [key, value] of entries) {
      if (key === '') throw new Error(`streams.add(${stream}): field names must be non-empty strings`);
      if (typeof value !== 'string')
        throw new Error(`streams.add(${stream}): field ${JSON.stringify(key)} must be a string (got ${typeof value})`);
    }
    this.guard('add');
    return await this.client.xAdd(stream, '*', fields);
  }

  async close(): Promise<void> {
    for (const spy of this.spies) spy.stop();
    this.spies.clear();
    await this.client.quit().catch(() => undefined);
  }
}
