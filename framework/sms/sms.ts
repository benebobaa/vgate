/**
 * The `sms` helper (docs/otp.md): a test reads the one-time code its service sent by SMS, the same way in a sealed
 * environment (the `sms-sink` dependency) and at a stage gate (a real SIM that a `vgate sim-agent` watches).
 *
 *   const otp = await sms.expect({ to: '+6281234567890', match: /kode (\d{6})/i, timeoutMs: 20_000 });
 *   otp.code;   // the first capture group; the whole match when the pattern has none
 *   otp.text;   // the message, for assertions on its wording
 *   await sms.expectNone({ to: '+6281234567890', match: /kode/i, waitMs: 3_000 });
 *
 * Rules the helper keeps (the product's: docs/otp.md, "What the helper never does"):
 *  - It only looks at messages that arrived after it started or after `mark()`, by the source's own sequence number,
 *    never by a clock: Docker's clock and the host's differ.
 *  - `expect` returns a message at most once, so a test that asks for a second code never gets the first again.
 *  - A source it could not read is never "no message": `expect` and `expectNone` throw. `expectNone` throws when any
 *    read fails, because it could not look.
 *  - Nothing the helper writes into an error, an attachment or `inspect`/`toJSON` carries a code: every run of four
 *    or more digits is replaced (`kode ******`). The `code` and `text` it hands the test are the test's own.
 */
import { inspect } from 'node:util';
import type { EnvironmentConfig } from '../config.ts';
import { soleEntryOf, type CatalogDependency } from '../deps/catalog-config.ts';
import { guardDependency } from '../http/write-guard.ts';
import { recordCode } from '../logs/known.ts';
import { isE164 } from './e164.ts';
import { maskDigits, maskedText, maskNumber } from './mask.ts';
import { SimFarmSource, type SimFarmOptions } from './sim-farm.ts';
import { SinkSource } from './sink-source.ts';
import { SmsSourceError, type SmsRecord, type SmsSource } from './source.ts';

export interface ExpectOptions {
  /** The number the service sent to (E.164). Optional only with a leased SIM, whose number is the default. */
  to?: string;
  /** A pattern the text must match, or a string it must contain. Default: any message. */
  match?: RegExp | string;
  /** How long to wait for it. Default 10 000 ms. */
  timeoutMs?: number;
}

export interface ExpectNoneOptions {
  to?: string;
  match?: RegExp | string;
  /** How long to watch. Default 3 000 ms. */
  waitMs?: number;
}

/** A message the test asked for. `code` and `text` are the test's own; what is printed or serialized is masked. */
export class ReceivedSms {
  readonly id: string;
  readonly to: string;
  readonly from: string | null;
  readonly receivedAt: string;
  /** The first capture group of the pattern, or the whole match when it has none (the whole text without a pattern). */
  readonly code: string;
  readonly text: string;

  constructor(record: SmsRecord, code: string) {
    this.id = record.id;
    this.to = record.to;
    this.from = record.from;
    this.receivedAt = record.receivedAt;
    this.code = code;
    this.text = record.text;
  }

  /** What JSON.stringify, a Playwright attachment or a report sees. */
  toJSON(): Record<string, unknown> {
    return {
      id: this.id,
      to: maskNumber(this.to),
      from: this.from === null ? null : maskDigits(this.from),
      receivedAt: this.receivedAt,
      code: maskDigits(this.code),
      text: maskedText(this.text, 400),
    };
  }

  [inspect.custom](): string {
    return `ReceivedSms ${inspect(this.toJSON())}`;
  }
}

const DEFAULT_POLL_MS = 250;
const MAX_WAIT_MS = 600_000;

export interface SmsOptions {
  /** The time between two looks at the source. Replaced by the tests. */
  pollMs?: number;
}

/** Keys of an options bag are checked: a misspelt `timeout` would otherwise wait the default and pass or fail by luck. */
function checked<T extends object>(options: T | undefined, allowed: readonly string[], what: string): T {
  const bag = options ?? ({} as T);
  if (bag === null || typeof bag !== 'object') throw new TypeError(`${what}: options must be an object`);
  const unknown = Object.keys(bag).filter((key) => !allowed.includes(key));
  if (unknown.length > 0)
    throw new TypeError(`${what}: unknown option(s) ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
  return bag;
}

function duration(value: number | undefined, fallback: number, name: string, what: string, min: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > MAX_WAIT_MS)
    throw new TypeError(`${what}: ${name} must be a whole number of milliseconds from ${min} to ${MAX_WAIT_MS}`);
  return value;
}

/** A pattern without `g` or `y`, so that testing it twice gives the same answer. */
function matcher(
  match: RegExp | string | undefined,
  what: string,
): ((text: string) => RegExpExecArray | string | null) | undefined {
  if (match === undefined) return undefined;
  if (typeof match === 'string') {
    if (match === '') throw new TypeError(`${what}: match must not be empty`);
    return (text) => (text.includes(match) ? match : null);
  }
  if (!(match instanceof RegExp)) throw new TypeError(`${what}: match must be a RegExp or a string`);
  const plain = new RegExp(match.source, match.flags.replace(/[gy]/g, ''));
  return (text) => plain.exec(text);
}

const describeMatch = (match: RegExp | string | undefined): string =>
  match === undefined ? 'any text' : maskDigits(match instanceof RegExp ? String(match) : JSON.stringify(match));

export class Sms {
  private markedSeq: number;
  private readonly consumed = new Set<string>();
  private closed = false;

  private constructor(
    private readonly source: SmsSource,
    private readonly pollMs: number,
    startSeq: number,
  ) {
    this.markedSeq = startSeq;
  }

  /** Starts the helper on a source: everything the source held until now is not this test's. */
  static async start(source: SmsSource, options: SmsOptions = {}): Promise<Sms> {
    const { lastSeq } = await source.list({ afterSeq: Number.MAX_SAFE_INTEGER, limit: 0, fresh: true });
    return new Sms(source, options.pollMs ?? DEFAULT_POLL_MS, lastSeq);
  }

  /**
   * The helper of an environment: a stage environment with `sms.simFarm` leases a SIM; a sealed one reads its sole
   * `sms-sink` dependency. Both at once, or neither, is refused with what the environment has.
   */
  static async forEnvironment(
    env: Pick<EnvironmentConfig, 'name' | 'disposable' | 'allowWrites' | 'dependencies' | 'sms'>,
    options: SmsOptions & Pick<SimFarmOptions, 'env' | 'retryMs'> = {},
  ): Promise<Sms> {
    const sinks = Object.entries(env.dependencies ?? {}).filter(([, dep]) => dep.kind === 'sms-sink');
    if (env.sms !== undefined && sinks.length > 0)
      throw new Error(
        `Environment ${env.name} has both sms.simFarm and an sms-sink dependency (${sinks.map(([name]) => name).join(', ')}): ` +
          'the sms fixture would not know which one the service sends to. Keep one',
      );
    if (env.sms !== undefined) {
      const source = await SimFarmSource.lease(env.sms.simFarm, {
        env: options.env,
        retryMs: options.retryMs,
        guard: guardDependency(env, 'sms'),
      });
      try {
        return await Sms.start(source, options);
      } catch (error) {
        // Not started: the SIM goes back now, whatever went wrong.
        await source.close().catch(() => undefined);
        throw error;
      }
    }
    const [, sink] = soleEntryOf(
      (env.dependencies ?? {}) as Record<string, { kind: string } | CatalogDependency>,
      ['sms-sink'],
      'sms',
      env.name,
    );
    return Sms.start(new SinkSource(sink.adminUrl), options);
  }

  /** The leased SIM's number, to type into the app; undefined with a sink, where the test picks its own numbers. */
  get number(): string | undefined {
    return this.source.number;
  }

  /** Everything received so far is no longer of interest: `expect` and `expectNone` look at what arrives next. */
  async mark(): Promise<void> {
    this.markedSeq = (await this.read({ afterSeq: Number.MAX_SAFE_INTEGER, limit: 0, fresh: true })).lastSeq;
    this.consumed.clear();
  }

  private async read(query: Parameters<SmsSource['list']>[0]): ReturnType<SmsSource['list']> {
    if (this.closed) throw new SmsSourceError('the sms helper was already closed');
    return this.source.list(query);
  }

  private target(to: string | undefined, what: string): string | undefined {
    const own = this.source.number;
    if (to === undefined) {
      if (own === undefined) throw new TypeError(`${what}: to is required (a sink has no number of its own)`);
      return own;
    }
    if (!isE164(to)) throw new TypeError(`${what}: to must be an E.164 number: a "+" and 8 to 15 digits`);
    if (own !== undefined && to !== own)
      throw new TypeError(
        `${what}: to is ${maskNumber(to)}, but this test leased ${maskNumber(own)}: only that SIM can be read`,
      );
    return to;
  }

  /** The first unread message to `to` that arrived after the start (or `mark()`) and matches. Throws on timeout. */
  async expect(options: ExpectOptions = {}): Promise<ReceivedSms> {
    const bag = checked(options, ['to', 'match', 'timeoutMs'], 'sms.expect');
    const to = this.target(bag.to, 'sms.expect');
    const test = matcher(bag.match, 'sms.expect');
    const timeoutMs = duration(bag.timeoutMs, 10_000, 'timeoutMs', 'sms.expect', 1);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { messages } = await this.read({ to, afterSeq: this.markedSeq });
      for (const message of messages) {
        if (this.consumed.has(message.id)) continue;
        const hit = test === undefined ? message.text : test(message.text);
        if (hit === null) continue;
        this.consumed.add(message.id);
        const code = typeof hit === 'string' ? hit : (hit[1] ?? hit[0]);
        // The one-time code is a value no log may print: the log check searches the run's capture for it (docs/logs.md).
        recordCode(code, 'one-time code received by sms');
        return new ReceivedSms(message, code);
      }
      if (Date.now() >= deadline) break;
      await new Promise((done) => setTimeout(done, Math.min(this.pollMs, Math.max(1, deadline - Date.now()))));
    }
    throw new Error(await this.notFound(to, bag.match, timeoutMs));
  }

  /** What `expect` says when nothing came: how many other messages did, with their texts masked. */
  private async notFound(
    to: string | undefined,
    match: RegExp | string | undefined,
    timeoutMs: number,
  ): Promise<string> {
    const head = `No SMS to ${to === undefined ? 'any number' : maskNumber(to)} matching ${describeMatch(match)} within ${timeoutMs} ms`;
    try {
      const { messages } = await this.read({ afterSeq: this.markedSeq });
      const unread = messages.filter((m) => !this.consumed.has(m.id));
      const toThis = unread.filter((m) => m.to === to);
      const lines = [
        unread.length === 0
          ? 'no other message arrived'
          : `${unread.length} other message(s) arrived, ${toThis.length} to this number` +
            (toThis.length === 0
              ? ''
              : `: ${toThis
                  .slice(-3)
                  .map((m) => `"${maskedText(m.text)}"`)
                  .join(', ')}`),
        ...(await this.source.diagnostics()),
      ];
      return `${head}; ${lines.join('; ')}`;
    } catch (error) {
      return `${head}; and the ${this.source.kind} could not be read to say what else arrived (${maskDigits(error instanceof Error ? error.message : String(error))})`;
    }
  }

  /**
   * No message to `to` that matches arrives within `waitMs`; a matching one that is already there and unread counts.
   * Throws when it could not read the source at any point: it did not look, so it cannot say nothing came.
   */
  async expectNone(options: ExpectNoneOptions = {}): Promise<void> {
    const bag = checked(options, ['to', 'match', 'waitMs'], 'sms.expectNone');
    const to = this.target(bag.to, 'sms.expectNone');
    const test = matcher(bag.match, 'sms.expectNone');
    const waitMs = duration(bag.waitMs, 3_000, 'waitMs', 'sms.expectNone', 0);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const { messages } = await this.read({ to, afterSeq: this.markedSeq });
      const hit = messages.find((m) => !this.consumed.has(m.id) && (test === undefined || test(m.text) !== null));
      if (hit)
        throw new Error(
          `Expected no SMS to ${to === undefined ? 'any number' : maskNumber(to)} matching ${describeMatch(bag.match)}, ` +
            `but one arrived: "${maskedText(hit.text)}"`,
        );
      if (Date.now() >= deadline) return;
      await new Promise((done) => setTimeout(done, Math.min(this.pollMs, Math.max(1, deadline - Date.now()))));
    }
  }

  /** Gives back the SIM (a no-op with a sink). The fixture calls it when the test ends, passed or failed. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.source.close();
  }

  toJSON(): Record<string, unknown> {
    return {
      source: this.source.kind,
      number: this.source.number === undefined ? null : maskNumber(this.source.number),
    };
  }

  [inspect.custom](): string {
    return `Sms ${inspect(this.toJSON())}`;
  }
}
