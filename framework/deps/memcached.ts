/**
 * Memcached helper over the ASCII text protocol using `node:net` (no npm package).
 *
 * Binary-safe framing accumulates raw `Buffer` chunks so arbitrary bytes (including `\r\n` and NUL) survive untouched.
 * Commands are serialised on the connection so concurrent callers within a worker cannot interleave frames.
 * Reads (`get`, `expectKey`, `expectNone`) are unguarded; writes (`set`, `delete`) go through `guardDependency`.
 */
import { createConnection, type Socket } from 'node:net';
import { inspect } from 'node:util';
import type { DependencyGuard } from '../http/write-guard.ts';
import { jsonOrText } from './exact-json.ts';

export { jsonNumber, JsonNumber } from './exact-json.ts';

export interface MemcachedEntry {
  key: string;
  /** Raw bytes stored in memcached. */
  buffer: Buffer;
  /** UTF-8 decoded text. */
  text: string;
  /** Parsed JSON, or the UTF-8 text when the payload is not JSON. Big integers and decimals are `JsonNumber` (`text` is exact; match with `jsonNumber('10.5')`). */
  value: unknown;
  /** 32-bit unsigned flags stored with the item. */
  flags: number;
}

export interface MemcachedSetOptions {
  /** Expiration in seconds (`0` = no expiry). Default `0`. */
  ttlSeconds?: number;
  /** 32-bit unsigned flags. Default `0`. */
  flags?: number;
}

export interface MemcachedExpectOptions {
  timeoutMs?: number;
  pollMs?: number;
}

export interface MemcachedExpectNoneOptions {
  waitMs?: number;
  pollMs?: number;
}

/** Memcached reads an expiry above 30 days as an absolute Unix timestamp. */
const MAX_RELATIVE_TTL_SECONDS = 2_592_000;
const CRLF = Buffer.from('\r\n');
const COMMAND_TIMEOUT_MS = 5_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Validates a memcached text-protocol key (1..250 printable ASCII bytes without whitespace or control chars). */
export function assertMemcachedKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0) throw new Error('Memcached key must be a non-empty string');
  const bytes = Buffer.from(key, 'utf8');
  if (bytes.length > 250) throw new Error(`Memcached key is ${bytes.length} bytes (maximum 250)`);
  for (const byte of bytes) {
    if (byte <= 0x20 || byte >= 0x7f) {
      throw new Error(
        `Memcached key ${JSON.stringify(key)} contains whitespace, control, or non-ASCII characters (disallowed in text protocol)`,
      );
    }
  }
}

/** Parses `memcached://host:port` or `host:port`. */
export function parseMemcachedTarget(address: string): { host: string; port: number } {
  const input = address.includes('://') ? address : `memcached://${address}`;
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid memcached address: ${JSON.stringify(address)}`);
  }
  if (parsed.protocol !== 'memcached:')
    throw new Error(`Memcached URL must start with memcached:// (got ${parsed.protocol})`);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error(`Memcached address has no host: ${JSON.stringify(address)}`);
  const port = parsed.port ? Number(parsed.port) : 11211;
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(`Memcached address has invalid port: ${JSON.stringify(address)}`);
  return { host, port };
}

class FramedSocket {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private waiter?: { resolve: () => void; reject: (error: Error) => void };
  private failure?: Error;
  private ended = false;

  constructor(private readonly socket: Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.wake();
    });
    socket.on('error', (error: Error) => {
      this.failure = error;
      this.wakeError(error);
    });
    socket.on('close', () => {
      this.ended = true;
      this.wakeError(this.failure ?? new Error('Memcached connection closed unexpectedly'));
    });
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.resolve();
  }

  private wakeError(error: Error): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.reject(error);
  }

  private waitForData(deadline: number): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.ended) return Promise.reject(new Error('Memcached connection closed'));
    const left = deadline - Date.now();
    if (left <= 0) return Promise.reject(new Error(`Memcached command timed out after ${COMMAND_TIMEOUT_MS} ms`));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = undefined;
          reject(new Error(`Memcached command timed out after ${COMMAND_TIMEOUT_MS} ms`));
        }
      }, left);
      this.waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
  }

  async write(data: Buffer): Promise<void> {
    if (this.failure) throw this.failure;
    if (this.ended) throw new Error('Memcached connection is closed');
    await new Promise<void>((resolve, reject) => {
      this.socket.write(data, (error) => (error ? reject(error) : resolve()));
    });
  }

  async readLine(deadline: number): Promise<string> {
    for (;;) {
      const idx = this.buffer.indexOf(CRLF);
      if (idx !== -1) {
        const line = this.buffer.subarray(0, idx).toString('utf8');
        this.buffer = this.buffer.subarray(idx + 2);
        return line;
      }
      await this.waitForData(deadline);
    }
  }

  async readBytes(length: number, deadline: number): Promise<Buffer> {
    while (this.buffer.length < length) await this.waitForData(deadline);
    const slice = Buffer.from(this.buffer.subarray(0, length));
    this.buffer = this.buffer.subarray(length);
    return slice;
  }

  get isOpen(): boolean {
    return !this.ended && !this.failure && !this.socket.destroyed;
  }

  close(): void {
    this.ended = true;
    this.socket.destroy();
  }
}

export class Memcached {
  private framed?: FramedSocket;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** Set by `close()`: commands asked for after it are refused, those already queued still run first. */
  private closeRequested = false;

  private constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly guard: DependencyGuard,
    framed: FramedSocket,
  ) {
    this.framed = framed;
  }

  private static openSocket(host: string, port: number): Promise<FramedSocket> {
    return new Promise<FramedSocket>((resolve, reject) => {
      const socket = createConnection({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Memcached connect to ${host}:${port} timed out after ${COMMAND_TIMEOUT_MS} ms`));
      }, COMMAND_TIMEOUT_MS);
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(new Error(`Cannot connect to Memcached at ${host}:${port}: ${error.message}`, { cause: error }));
      });
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(new FramedSocket(socket));
      });
    });
  }

  /** Connects to `memcached://host:port` (or `host:port`) and verifies the server answers `version`. */
  static async connect(address: string, guard: DependencyGuard = () => undefined): Promise<Memcached> {
    const { host, port } = parseMemcachedTarget(address);
    const framed = await Memcached.openSocket(host, port);
    const client = new Memcached(host, port, guard, framed);
    try {
      await client.version();
    } catch (error) {
      await client.close();
      throw error;
    }
    return client;
  }

  [inspect.custom](): string {
    return `Memcached { host: ${JSON.stringify(this.host)}, port: ${this.port} }`;
  }

  toJSON(): { host: string; port: number } {
    return { host: this.host, port: this.port };
  }

  private async session(): Promise<FramedSocket> {
    if (this.closed) throw new Error('Memcached client is closed');
    if (this.framed?.isOpen) return this.framed;
    this.framed = await Memcached.openSocket(this.host, this.port);
    return this.framed;
  }

  private run<T>(fn: (framed: FramedSocket, deadline: number) => Promise<T>): Promise<T> {
    if (this.closeRequested) return Promise.reject(new Error('Memcached client is closed'));
    const next = this.queue.then(async () => {
      const framed = await this.session();
      const deadline = Date.now() + COMMAND_TIMEOUT_MS;
      try {
        return await fn(framed, deadline);
      } catch (error) {
        // Drop a potentially desynchronised socket so the next call opens a clean one.
        if (this.framed === framed) {
          framed.close();
          this.framed = undefined;
        }
        throw error;
      }
    });
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async version(): Promise<string> {
    return this.run(async (framed, deadline) => {
      await framed.write(Buffer.from('version\r\n', 'ascii'));
      const line = await framed.readLine(deadline);
      if (!line.startsWith('VERSION ')) throw new Error(`Memcached version failed: ${line}`);
      return line.slice('VERSION '.length);
    });
  }

  /** Reads `key`, returning both raw `buffer`, UTF-8 `text`, parsed JSON `value`, and `flags`, or `undefined`. */
  async get(key: string): Promise<MemcachedEntry | undefined> {
    assertMemcachedKey(key);
    return this.run(async (framed, deadline) => {
      await framed.write(Buffer.from(`get ${key}\r\n`, 'ascii'));
      let entry: MemcachedEntry | undefined;
      for (;;) {
        const line = await framed.readLine(deadline);
        if (line === 'END') return entry;
        if (line === 'ERROR' || line.startsWith('CLIENT_ERROR') || line.startsWith('SERVER_ERROR'))
          throw new Error(`Memcached get ${key} failed: ${line}`);
        if (!line.startsWith('VALUE '))
          throw new Error(`Memcached get ${key}: unexpected response ${JSON.stringify(line)}`);
        const parts = line.split(' ');
        if (parts.length < 4) throw new Error(`Memcached get ${key}: malformed header ${JSON.stringify(line)}`);
        const returnedKey = parts[1];
        const flags = Number(parts[2]);
        const byteLength = Number(parts[3]);
        if (!Number.isInteger(flags) || !Number.isInteger(byteLength) || byteLength < 0)
          throw new Error(`Memcached get ${key}: malformed header ${JSON.stringify(line)}`);
        const buffer = await framed.readBytes(byteLength, deadline);
        const trailer = await framed.readBytes(2, deadline);
        if (!trailer.equals(CRLF)) throw new Error(`Memcached get ${key}: missing CRLF after value bytes`);
        const text = buffer.toString('utf8');
        entry = { key: returnedKey, buffer, text, value: jsonOrText(text), flags };
      }
    });
  }

  /** Waits for `key` to appear (for asynchronous writes after the HTTP response). */
  async expectKey(
    key: string,
    { timeoutMs = 10_000, pollMs = 100 }: MemcachedExpectOptions = {},
  ): Promise<MemcachedEntry> {
    assertMemcachedKey(key);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = await this.get(key);
      if (hit) return hit;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Memcached key ${JSON.stringify(key)} did not appear within ${timeoutMs} ms`);
      await sleep(Math.min(pollMs, remaining));
    }
  }

  /** Asserts that `key` does not exist for the duration of `waitMs`. */
  async expectNone(key: string, { waitMs = 1_500, pollMs = 100 }: MemcachedExpectNoneOptions = {}): Promise<void> {
    assertMemcachedKey(key);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const hit = await this.get(key);
      if (hit)
        throw new Error(
          `Expected no Memcached key ${JSON.stringify(key)}, got ${hit.buffer.length} bytes (${hit.text.slice(0, 80)})`,
        );
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await sleep(Math.min(pollMs, remaining));
    }
  }

  /** Stores a string or `Buffer` at `key` (guarded write: `<dependency>:set`). */
  async set(
    key: string,
    value: string | Buffer,
    { ttlSeconds = 0, flags = 0 }: MemcachedSetOptions = {},
  ): Promise<void> {
    assertMemcachedKey(key);
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 0)
      throw new Error(`Memcached ttlSeconds must be a non-negative integer (got ${ttlSeconds})`);
    if (ttlSeconds > MAX_RELATIVE_TTL_SECONDS)
      throw new Error(
        `Memcached ttlSeconds ${ttlSeconds} is more than 30 days (${MAX_RELATIVE_TTL_SECONDS}): memcached reads such a ` +
          `value as an absolute Unix time, so the item would expire at once. Use at most ${MAX_RELATIVE_TTL_SECONDS}`,
      );
    if (!Number.isInteger(flags) || flags < 0 || flags > 0xffffffff)
      throw new Error(`Memcached flags must be a 32-bit unsigned integer (got ${flags})`);
    this.guard('set');
    const payload = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
    const header = Buffer.from(`set ${key} ${flags} ${ttlSeconds} ${payload.length}\r\n`, 'ascii');
    const frame = Buffer.concat([header, payload, CRLF]);
    await this.run(async (framed, deadline) => {
      await framed.write(frame);
      const line = await framed.readLine(deadline);
      if (line !== 'STORED') throw new Error(`Memcached set ${key} failed: ${line}`);
    });
  }

  /** Deletes `key` (guarded write: `<dependency>:delete`). Returns `true` if deleted, `false` if not found. */
  async delete(key: string): Promise<boolean> {
    assertMemcachedKey(key);
    this.guard('delete');
    return this.run(async (framed, deadline) => {
      await framed.write(Buffer.from(`delete ${key}\r\n`, 'ascii'));
      const line = await framed.readLine(deadline);
      if (line === 'DELETED') return true;
      if (line === 'NOT_FOUND') return false;
      throw new Error(`Memcached delete ${key} failed: ${line}`);
    });
  }

  /** Sends `quit` after every command already in flight or queued, then drops the socket. */
  async close(): Promise<void> {
    this.closeRequested = true;
    await this.queue.then(async () => {
      this.closed = true;
      const framed = this.framed;
      this.framed = undefined;
      if (!framed) return;
      if (framed.isOpen) await framed.write(Buffer.from('quit\r\n', 'ascii')).catch(() => undefined);
      framed.close();
    });
  }
}
