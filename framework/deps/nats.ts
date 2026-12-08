/**
 * NATS and JetStream helper (`@nats-io/transport-node` + `@nats-io/jetstream`, Apache-2.0, pure JS).
 *
 * - Core NATS: `spy(subject)` subscribes (without a queue group, and flushes the SUB to the server) BEFORE the test
 *   acts, so the service's own subscribers receive every message and the test receives a copy.
 * - JetStream: `stream(name)` records the stream's `last_seq` BEFORE the test acts; `expect` and `expectNone` read
 *   strictly from `last_seq + 1` BY SEQUENCE (`STREAM.MSG.GET`): no consumer is created, so nothing is acked or
 *   disturbed, a WorkQueue or Interest stream is read without taking a consumer slot, and `expectNone` is
 *   deterministic (it has looked at every stored message up to `last_seq` when it passes). A message the service has
 *   already consumed and the server removed (WorkQueue, Interest, a limit) before the test looks cannot be seen
 *   afterwards: for those streams also use `spy(subject)`, started before the test acts.
 * - Spies live until `spy.stop()` or until the client closes (the fixture closes it at the end of the worker): call
 *   `stop()` when a long test no longer needs one, so it does not keep every later message in memory.
 * - A spy whose subscription ends (closed connection, permission violation, invalid subject) makes `expect` and
 *   `expectNone` throw instead of passing.
 * - Writes (`publish`, `publishJetStream`, and creating missing streams during `connect`) go through `guardDependency`.
 * - A match object compares exact JSON fields. A number that is not a safe integer is written `jsonNumber('10.5')`.
 */
import { inspect } from 'node:util';
import {
  jetstream,
  jetstreamManager,
  type JetStreamClient,
  type JetStreamManager,
  type MsgRequest,
  type StoredMsg,
} from '@nats-io/jetstream';
import {
  connect,
  errors,
  headers as natsHeaders,
  type Msg,
  type MsgHdrs,
  type NatsConnection,
  type Subscription,
} from '@nats-io/transport-node';
import type { NatsStreamSpec } from '../env/catalog/nats.ts';
import type { DependencyGuard } from '../http/write-guard.ts';
import { assertMatchValue, JsonNumber, jsonOrText, matchValueEquals } from './exact-json.ts';

export { jsonNumber, JsonNumber } from './exact-json.ts';

export interface NatsMessage {
  subject: string;
  /** Raw payload bytes. */
  data: Buffer;
  /** UTF-8 decoded payload text. */
  text: string;
  /** Parsed JSON, or the UTF-8 text when not JSON. Big integers and decimals are `JsonNumber` (`text` is exact). */
  value: unknown;
  headers: Record<string, string[]>;
  /** JetStream sequence number (present on JetStream messages). */
  seq?: number;
}

/** Predicate over a message or shallow exact match on JSON object fields (must have at least one key). */
export type NatsMatch = Record<string, unknown> | ((message: NatsMessage) => boolean);

export interface NatsConnectOptions {
  streams?: NatsStreamSpec[];
  guard?: DependencyGuard;
}

export interface NatsPublishOptions {
  headers?: Record<string, string>;
}

export interface NatsStreamOptions {
  filterSubject?: string;
}

function decodeHeaders(hdrs: MsgHdrs | undefined): Record<string, string[]> {
  if (!hdrs) return {};
  const out: Record<string, string[]> = {};
  for (const key of hdrs.keys()) out[key] = hdrs.values(key);
  return out;
}

function toNatsMessage(msg: Msg | StoredMsg, seq?: number): NatsMessage {
  const data = Buffer.from(msg.data);
  const text = data.toString('utf8');
  return {
    subject: msg.subject,
    data,
    text,
    value: jsonOrText(text),
    headers: decodeHeaders('header' in msg ? msg.header : msg.headers),
    ...(seq !== undefined ? { seq } : {}),
  };
}

/** A subject the server accepts to subscribe to: dot-separated, no empty token, no whitespace. */
function checkSubject(subject: unknown, { wildcards }: { wildcards: boolean }): void {
  if (typeof subject !== 'string' || subject === '' || /\s/.test(subject))
    throw new Error(`NATS subject must be a non-empty string without whitespace (got ${JSON.stringify(subject)})`);
  if (subject.split('.').includes(''))
    throw new Error(`NATS subject ${JSON.stringify(subject)} has an empty token (a leading, trailing or doubled dot)`);
  if (!wildcards && /[*>]/.test(subject))
    throw new Error(`NATS subject ${JSON.stringify(subject)} to publish to must not contain a wildcard (* or >)`);
}

function encodePayload(payload: string | Buffer | object): Uint8Array {
  if (Buffer.isBuffer(payload)) return payload;
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

function encodeHeaders(raw?: Record<string, string>): MsgHdrs | undefined {
  if (!raw || Object.keys(raw).length === 0) return undefined;
  const hdrs = natsHeaders();
  for (const [key, value] of Object.entries(raw)) hdrs.set(key, value);
  return hdrs;
}

function compileMatch(match: NatsMatch): { predicate: (message: NatsMessage) => boolean; label: string } {
  if (typeof match === 'function') return { predicate: match, label: match.name || 'predicate' };
  const entries = Object.entries(match);
  if (entries.length === 0) {
    throw new Error('nats match object must specify at least one field: an empty match {} would match every message');
  }
  // An object, an array or an unsafe number would never compare equal: refuse it instead of waiting out the timeout.
  for (const [key, expected] of entries) assertMatchValue('nats', key, expected);
  return {
    predicate: (message) => {
      if (!message.value || typeof message.value !== 'object' || Array.isArray(message.value)) return false;
      const record = message.value as Record<string, unknown>;
      return entries.every(([key, expected]) => matchValueEquals(record[key], expected));
    },
    label: JSON.stringify(match, (_key, value: unknown) => (value instanceof JsonNumber ? value.text : value)),
  };
}

function sameSet(a: string[], b: string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((item) => right.has(item));
}

function isStreamNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { api_error?: { err_code?: number; code?: number }; code?: string; message?: string };
  return (
    err.api_error?.err_code === 10059 ||
    err.api_error?.code === 404 ||
    err.code === '404' ||
    /stream not found/i.test(err.message ?? '')
  );
}

/** Core NATS subject spy started before the test acts. */
export class NatsSpy {
  private readonly received: NatsMessage[] = [];
  private readonly waiters = new Set<() => void>();
  private stopped = false;
  /** Why the subscription is no longer delivering, once it is not: a spy that cannot see proves nothing. */
  private ended?: string;

  constructor(
    private readonly sub: Subscription,
    readonly subject: string,
  ) {
    void this.pump();
  }

  private async pump(): Promise<void> {
    let reason = 'the subscription was closed';
    try {
      for await (const msg of this.sub) {
        this.received.push(toNatsMessage(msg));
        this.wake();
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    this.ended = this.stopped ? 'the spy was stopped' : reason;
    this.wake();
  }

  private wake(): void {
    for (const wake of this.waiters) wake();
  }

  /** Marks the spy as no longer seeing every message (a lost connection drops what is published meanwhile). */
  fail(reason: string, sub?: Subscription): void {
    if (this.ended !== undefined || (sub !== undefined && sub !== this.sub)) return;
    this.ended = reason;
    this.wake();
  }

  /** The subject this spy listens on, as given to `spy()`. */
  get listensOn(): string {
    return this.subject;
  }

  private assertListening(): void {
    if (this.ended !== undefined)
      throw new Error(
        `NATS spy on ${this.subject} is not listening: ${this.ended}, so it cannot show that nothing arrived`,
      );
  }

  private async waitForActivity(ms: number): Promise<void> {
    await new Promise<void>((done) => {
      const wake = () => {
        this.waiters.delete(wake);
        clearTimeout(timer);
        done();
      };
      const timer = setTimeout(wake, ms);
      this.waiters.add(wake);
    });
  }

  /** Waits for the first message matching `match` received since this spy started. */
  async expect(match: NatsMatch, { timeoutMs = 10_000 } = {}): Promise<NatsMessage> {
    const { predicate, label } = compileMatch(match);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.received.find(predicate);
      if (hit) return hit;
      this.assertListening();
      const left = deadline - Date.now();
      if (left <= 0) {
        const preview =
          this.received
            .slice(0, 3)
            .map((m) => `${m.subject} ${m.text.slice(0, 80)}`)
            .join(' | ') || 'none';
        throw new Error(
          `No NATS message on ${this.subject} matching ${label} after ${timeoutMs} ms (${this.received.length} other(s): ${preview})`,
        );
      }
      await this.waitForActivity(left);
    }
  }

  /**
   * Asserts that no message matching `match` (or any message, when omitted) arrives within `waitMs`. Throws, instead
   * of passing, when the subscription ended before the deadline.
   */
  async expectNone(match?: NatsMatch, { waitMs = 1_500 } = {}): Promise<void> {
    const compiled = match === undefined ? undefined : compileMatch(match);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const hit = compiled ? this.received.find(compiled.predicate) : this.received[0];
      if (hit) {
        const what = compiled ? ` matching ${compiled.label}` : '';
        throw new Error(
          `Expected no NATS message on ${this.subject}${what}, got ${hit.subject} ${hit.text.slice(0, 120)}`,
        );
      }
      this.assertListening();
      const left = deadline - Date.now();
      if (left <= 0) return;
      await this.waitForActivity(left);
    }
  }

  get messages(): readonly NatsMessage[] {
    return this.received;
  }

  /** Stops listening and frees the subscription. Safe to call twice; the client's `close()` stops every spy too. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.sub.unsubscribe();
    this.wake();
  }
}

/**
 * Non-destructive JetStream stream spy. Reads by sequence from `startSeq` (recorded at `nats.stream(name)` time) with
 * `STREAM.MSG.GET`: no consumer is created, so a durable consumer of the service, a WorkQueue's delivery and its acks
 * are all untouched.
 */
export class NatsStreamSpy {
  constructor(
    private readonly jsm: JetStreamManager,
    readonly name: string,
    readonly startSeq: number,
    private readonly filterSubject?: string,
  ) {}

  /**
   * Every stored message from `from` up to the stream's `last_seq` at the time of the call, in order, and the sequence
   * to continue from. A request that cannot be answered throws: it is never read as "nothing there".
   */
  private async scan(from: number, visit: (message: NatsMessage) => boolean): Promise<number> {
    const { state } = await this.jsm.streams.info(this.name);
    let cursor = from;
    while (cursor <= state.last_seq) {
      const stored = await this.jsm.streams.getMessage(this.name, {
        seq: cursor,
        next_by_subj: this.filterSubject ?? '>',
      } as unknown as MsgRequest);
      if (!stored) return state.last_seq + 1; // everything from here on was removed
      cursor = stored.seq + 1;
      if (stored.seq > state.last_seq) break;
      if (visit(toNatsMessage(stored, stored.seq))) return cursor;
    }
    return Math.max(cursor, state.last_seq + 1);
  }

  /** Waits for the first JetStream message at or after `startSeq` satisfying `match`. */
  async expect(match: NatsMatch, { timeoutMs = 10_000, pollMs = 100 } = {}): Promise<NatsMessage> {
    const { predicate, label } = compileMatch(match);
    const deadline = Date.now() + timeoutMs;
    const seen: NatsMessage[] = [];
    let cursor = this.startSeq;
    for (;;) {
      let found: NatsMessage | undefined;
      cursor = await this.scan(cursor, (message) => {
        seen.push(message);
        if (!predicate(message)) return false;
        found = message;
        return true;
      });
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0) {
        const preview =
          seen
            .slice(0, 3)
            .map((m) => `#${m.seq} ${m.subject} ${m.text.slice(0, 80)}`)
            .join(' | ') || 'none';
        throw new Error(
          `No JetStream message on ${this.name} from seq ${this.startSeq} matching ${label} after ${timeoutMs} ms ` +
            `(${seen.length} other(s): ${preview})`,
        );
      }
      await new Promise((done) => setTimeout(done, Math.min(pollMs, left)));
    }
  }

  /**
   * Asserts that no JetStream message at or after `startSeq` matches `match` within `waitMs`. The last look happens
   * at or after the deadline and covers every message stored up to then, so a pass means they were all read.
   */
  async expectNone(match?: NatsMatch, { waitMs = 1_500, pollMs = 100 } = {}): Promise<void> {
    const compiled = match === undefined ? undefined : compileMatch(match);
    const deadline = Date.now() + waitMs;
    let cursor = this.startSeq;
    for (;;) {
      cursor = await this.scan(cursor, (message) => {
        if (compiled && !compiled.predicate(message)) return false;
        const what = compiled ? ` matching ${compiled.label}` : '';
        throw new Error(
          `Expected no JetStream message on ${this.name} from seq ${this.startSeq}${what}, ` +
            `got #${message.seq} ${message.subject} ${message.text.slice(0, 120)}`,
        );
      });
      const left = deadline - Date.now();
      if (left <= 0) return;
      await new Promise((done) => setTimeout(done, Math.min(pollMs, left)));
    }
  }
}

export class Nats {
  private readonly spies = new Set<NatsSpy>();
  private jsm?: JetStreamManager;
  private js?: JetStreamClient;

  private constructor(
    private readonly nc: NatsConnection,
    private readonly guard: DependencyGuard,
  ) {}

  static async connect(url: string, options: NatsConnectOptions = {}): Promise<Nats> {
    const guard = options.guard ?? (() => undefined);
    const nc = await connect({ servers: url });
    const client = new Nats(nc, guard);
    void client.watchStatus();
    if (options.streams && options.streams.length > 0) {
      try {
        await client.ensureStreams(options.streams);
      } catch (error) {
        await client.close();
        throw error;
      }
    }
    return client;
  }

  /**
   * The client reconnects by itself, and what is published while it is away is lost to a core subscription. So a
   * disconnect, a stale connection, a dropped message or a refused subscription ends every spy it touches: an
   * `expectNone` over such a gap proves nothing.
   */
  private async watchStatus(): Promise<void> {
    try {
      for await (const status of this.nc.status()) {
        if (status.type === 'disconnect' || status.type === 'staleConnection' || status.type === 'forceReconnect') {
          for (const spy of this.spies) spy.fail(`the connection to the server was lost (${status.type})`);
        } else if (status.type === 'slowConsumer') {
          for (const spy of this.spies) spy.fail('the spy fell behind and the client dropped messages', status.sub);
        } else if (
          status.type === 'error' &&
          status.error instanceof errors.PermissionViolationError &&
          status.error.operation === 'subscription'
        ) {
          const denied = status.error;
          for (const spy of this.spies)
            if (spy.listensOn === denied.subject) spy.fail(`the server refused the subscription: ${denied.message}`);
        }
      }
    } catch {
      // The connection closed: the spies see their subscriptions end on their own.
    }
  }

  [inspect.custom](): string {
    return 'Nats {}';
  }

  toJSON(): Record<string, never> {
    return {};
  }

  private async manager(): Promise<JetStreamManager> {
    this.jsm ??= await jetstreamManager(this.nc);
    return this.jsm;
  }

  private jetstreamClient(): JetStreamClient {
    this.js ??= jetstream(this.nc);
    return this.js;
  }

  /** Idempotently creates each declared stream when missing (guarded with `<dependency>:create-stream`). */
  async ensureStreams(streams: NatsStreamSpec[]): Promise<void> {
    const jsm = await this.manager();
    for (const spec of streams) {
      let existing: string[] | undefined;
      try {
        existing = (await jsm.streams.info(spec.name)).config.subjects ?? [];
      } catch (error) {
        if (!isStreamNotFound(error)) throw error;
      }
      if (existing === undefined) {
        this.guard('create-stream');
        await jsm.streams.add({ name: spec.name, subjects: spec.subjects });
      } else if (!sameSet(existing, spec.subjects)) {
        throw new Error(
          `JetStream stream ${spec.name} already exists with subjects [${existing.join(', ')}], not the declared ` +
            `[${spec.subjects.join(', ')}]: a test would publish to subjects the stream does not hold`,
        );
      }
    }
  }

  /**
   * Starts observing a core NATS subject (supports `*` and `>` wildcards). Flushes the subscription to the server
   * before resolving so messages published immediately after are never missed.
   */
  async spy(subject: string): Promise<NatsSpy> {
    checkSubject(subject, { wildcards: true });
    const sub = this.nc.subscribe(subject);
    try {
      await this.nc.flush();
    } catch (error) {
      sub.unsubscribe();
      throw error;
    }
    // A subscription the server refused (permissions, a bad subject that closed the connection) is dead by now.
    if (sub.isClosed() || this.nc.isClosed())
      throw new Error(`NATS subscription to ${subject} is closed: the server refused it or the connection is closed`);
    const spy = new NatsSpy(sub, subject);
    this.spies.add(spy);
    return spy;
  }

  /**
   * Records JetStream stream `name`'s current `last_seq` BEFORE the test acts and returns a non-destructive spy that
   * reads strictly from `last_seq + 1` via an ephemeral ordered consumer.
   */
  async stream(name: string, options: NatsStreamOptions = {}): Promise<NatsStreamSpy> {
    if (typeof name !== 'string' || name === '') throw new Error('JetStream stream name must be a non-empty string');
    const jsm = await this.manager();
    const info = await jsm.streams.info(name);
    const startSeq = info.state.last_seq + 1;
    return new NatsStreamSpy(jsm, name, startSeq, options.filterSubject);
  }

  /** Publishes a core NATS message (also ingested by any matching JetStream stream). Guarded: `<dependency>:publish`. */
  async publish(subject: string, payload: string | Buffer | object, options: NatsPublishOptions = {}): Promise<void> {
    checkSubject(subject, { wildcards: false });
    this.guard('publish');
    this.nc.publish(subject, encodePayload(payload), { headers: encodeHeaders(options.headers) });
    await this.nc.flush();
  }

  /** Publishes directly to JetStream and returns the server acknowledgement. Guarded: `<dependency>:publish`. */
  async publishJetStream(
    subject: string,
    payload: string | Buffer | object,
    options: NatsPublishOptions = {},
  ): Promise<{ stream: string; seq: number }> {
    checkSubject(subject, { wildcards: false });
    this.guard('publish');
    const ack = await this.jetstreamClient().publish(subject, encodePayload(payload), {
      headers: encodeHeaders(options.headers),
    });
    return { stream: ack.stream, seq: ack.seq };
  }

  async close(): Promise<void> {
    for (const spy of this.spies) spy.stop();
    this.spies.clear();
    await this.nc.close().catch(() => undefined);
  }
}
