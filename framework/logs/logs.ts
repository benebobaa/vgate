/**
 * The `logs` helper (docs/logs.md): a test reads what the service logged for it, from the capture of the run.
 *
 *   await logs.expect({ event: 'transfer.completed', fields: { amount: 150000, actor: user.id }, timeoutMs: 5_000 });
 *   await logs.expectNone({ level: 'error', waitMs: 2_000 });
 *   const lines = await logs.lines({ match: /settlement/ });   // this test's lines, masked
 *   logs.track(card.pan, 'sender card');                       // this value must never reach a log
 *
 * Rules the helper keeps:
 *  - It looks only at lines the app wrote after the test started, and by default only at this test's: the lines that
 *    carry its trace id (the HTTP client sends one on every call). `scope: 'run'` widens it to every line of the run,
 *    and a failure then says it may have seen other tests' lines.
 *  - A capture that is not running is never "no line": `expect` and `expectNone` throw, because they could not look.
 *  - Nothing it writes into an error or hands back carries a sensitive value: every line is masked by the same
 *    detectors that fail the gate. What a test asks for with `fields` is its own, and is printed masked too.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { inspect, isDeepStrictEqual } from 'node:util';
import type { LogsConfig } from './config.ts';
import { captureFileOf, captureState, logsDirOf, readCapture } from './capture.ts';
import { createScanner, MIN_KNOWN_LENGTH, type KnownValue, type Scanner } from './detect.ts';
import { jsonObject, parseLine, traceIdsOf, valueAt, type LogLine } from './lines.ts';
import { readEnvironmentSecrets, recordedKnown, recordKnown } from './known.ts';

export interface LogQuery {
  /** The event name: the value of the service's `eventField` of a JSON line; a text line must contain it. */
  event?: string;
  /** The level: the value of `levelField` of a JSON line; a text line must contain it as a word. */
  level?: string;
  /** Fields of a JSON line that must equal these (strictly: `150000` is not `'150000'`); dotted paths allowed. */
  fields?: Record<string, unknown>;
  /** A pattern the line must match, or a string it must contain. */
  match?: RegExp | string;
  /** `test` (default): lines that carry this test's trace id. `run`: every line the app wrote since the test started. */
  scope?: 'test' | 'run';
}

export interface ExpectOptions extends LogQuery {
  /** How long to wait for it. Default 5 000 ms. */
  timeoutMs?: number;
}

export interface ExpectNoneOptions extends LogQuery {
  /** How long to watch. Default 2 000 ms. */
  waitMs?: number;
}

/** A line the test asked for, masked. */
export interface LogEntry {
  /** Line number in the capture. */
  n: number;
  at?: string;
  /** The line as the app wrote it, with every sensitive value masked. */
  line: string;
  /** The JSON of the masked line, when it is one object. */
  json?: Record<string, unknown>;
}

const MAX_WAIT_MS = 600_000;
const POLL_MS = 100;
const QUERY_KEYS = ['event', 'level', 'fields', 'match', 'scope'] as const;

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

const queryOf = (bag: LogQuery): LogQuery =>
  Object.fromEntries(Object.entries(bag).filter(([key]) => (QUERY_KEYS as readonly string[]).includes(key)));

export interface LogsOptions {
  reportsDir: string;
  service: string;
  config: LogsConfig;
  traceId: string;
  /** The seeded users' secrets, for masking. */
  extraKnown?: () => KnownValue[];
  pollMs?: number;
}

export class Logs {
  private offset: number;
  private carry = '';
  private n = 0;
  private readonly seen: LogLine[] = [];

  constructor(private readonly options: LogsOptions) {
    const file = captureFileOf(options.reportsDir, options.service);
    this.offset = existsSync(file) ? statSync(file).size : 0;
    // Line numbers are the capture's own: the lines before this test started are counted once.
    if (this.offset > 0) {
      try {
        this.n = readFileSync(file).subarray(0, this.offset).toString('utf8').split('\n').length - 1;
      } catch {
        this.n = 0;
      }
    }
  }

  /** This test's trace id: the one the client sends in `traceparent`. */
  get traceId(): string {
    return this.options.traceId;
  }

  private get dir(): string {
    return logsDirOf(this.options.reportsDir, this.options.service);
  }

  private scanner(): Scanner {
    const environment = readEnvironmentSecrets(this.dir).known;
    return createScanner(this.options.config.sensitive, [
      ...environment,
      ...(this.options.extraKnown?.() ?? []),
      ...recordedKnown(this.dir),
    ]);
  }

  /** Reads what the capture gained since the last look; throws when the capture is not running. */
  private refresh(what: string): void {
    const { reportsDir, service } = this.options;
    const state = captureState(reportsDir, service);
    if (!state.running)
      throw new Error(`${what}: the log capture is not running (${state.reason ?? 'unknown'}), so it could not look`);
    const info = readCapture(reportsDir, service)!;
    const file = captureFileOf(reportsDir, service);
    const size = statSync(file).size;
    if (size < this.offset) throw new Error(`${what}: the log capture shrank (it was rewritten), so it could not look`);
    if (size === this.offset) return;
    const fd = openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(size - this.offset);
      let read = 0;
      while (read < buffer.length) {
        const got = readSync(fd, buffer, read, buffer.length - read, this.offset + read);
        if (got === 0) break;
        read += got;
      }
      this.offset += read;
      const text = this.carry + buffer.subarray(0, read).toString('utf8');
      const parts = text.split('\n');
      this.carry = parts.pop() ?? '';
      for (const raw of parts) {
        this.n += 1;
        this.seen.push(parseLine(raw, this.n, info.stamped));
      }
    } finally {
      closeSync(fd);
    }
  }

  private mine(line: LogLine, scope: 'test' | 'run'): boolean {
    return scope === 'run' || traceIdsOf(line, this.options.config.traceField).includes(this.options.traceId);
  }

  private test(query: LogQuery, what: string): (line: LogLine) => boolean {
    const bag = checked(query, QUERY_KEYS, what);
    const scope = bag.scope ?? 'test';
    if (scope !== 'test' && scope !== 'run') throw new TypeError(`${what}: scope must be 'test' or 'run'`);
    if (bag.event !== undefined && (typeof bag.event !== 'string' || bag.event === ''))
      throw new TypeError(`${what}: event must be a non-empty string`);
    if (bag.level !== undefined && (typeof bag.level !== 'string' || bag.level === ''))
      throw new TypeError(`${what}: level must be a non-empty string`);
    if (
      bag.fields !== undefined &&
      (typeof bag.fields !== 'object' || bag.fields === null || Array.isArray(bag.fields))
    )
      throw new TypeError(`${what}: fields must be an object of field -> value`);
    if (bag.fields !== undefined && this.options.config.format === 'text')
      throw new TypeError(`${what}: fields needs format: json in logs: (a text line has no fields)`);
    let pattern: RegExp | undefined;
    if (bag.match !== undefined) {
      if (typeof bag.match === 'string') {
        if (bag.match === '') throw new TypeError(`${what}: match must not be empty`);
        pattern = new RegExp(bag.match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      } else if (bag.match instanceof RegExp)
        pattern = new RegExp(bag.match.source, bag.match.flags.replace(/[gy]/g, ''));
      else throw new TypeError(`${what}: match must be a RegExp or a string`);
    }
    const { levelField, eventField } = this.options.config;
    return (line) => {
      if (!this.mine(line, scope)) return false;
      if (pattern && !pattern.test(line.text)) return false;
      if (bag.event !== undefined) {
        if (line.json ? valueAt(line.json, eventField) !== bag.event : !line.text.includes(bag.event)) return false;
      }
      if (bag.level !== undefined) {
        if (line.json) {
          if (valueAt(line.json, levelField) !== bag.level) return false;
        } else if (!new RegExp(`\\b${bag.level.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(line.text))
          return false;
      }
      if (bag.fields !== undefined) {
        if (!line.json) return false;
        for (const [path, want] of Object.entries(bag.fields))
          if (!isDeepStrictEqual(valueAt(line.json, path), want)) return false;
      }
      return true;
    };
  }

  private describe(query: LogQuery, scanner: Scanner): string {
    const parts: string[] = [];
    if (query.event !== undefined) parts.push(`event ${JSON.stringify(query.event)}`);
    if (query.level !== undefined) parts.push(`level ${JSON.stringify(query.level)}`);
    if (query.fields !== undefined) parts.push(`fields ${scanner.mask(JSON.stringify(query.fields))}`);
    if (query.match !== undefined) parts.push(`match ${scanner.mask(String(query.match))}`);
    return parts.length === 0 ? 'any line' : parts.join(', ');
  }

  private entry(line: LogLine, scanner: Scanner): LogEntry {
    const masked = scanner.mask(line.text);
    const json = jsonObject(masked) ?? undefined;
    return {
      n: line.n,
      ...(line.at === undefined ? {} : { at: new Date(line.at).toISOString() }),
      line: masked,
      ...(json ? { json } : {}),
    };
  }

  private scopeNote(scope: 'test' | 'run' | undefined): string {
    return scope === 'run' ? ' (scope: run: it may also have seen lines of other tests that ran at the same time)' : '';
  }

  /** The first line of this test's that matches, within `timeoutMs`. Throws when none does, or the capture is down. */
  async expect(options: ExpectOptions = {}): Promise<LogEntry> {
    const bag = checked(options, [...QUERY_KEYS, 'timeoutMs'], 'logs.expect');
    const matches = this.test(queryOf(bag), 'logs.expect');
    if (bag.event === undefined && bag.level === undefined && bag.fields === undefined && bag.match === undefined)
      throw new TypeError('logs.expect: say what to look for: event, level, fields or match');
    const timeoutMs = duration(bag.timeoutMs, 5_000, 'timeoutMs', 'logs.expect', 1);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      this.refresh('logs.expect');
      const hit = this.seen.find(matches);
      if (hit) return this.entry(hit, this.scanner());
      if (Date.now() >= deadline) break;
      await new Promise((done) =>
        setTimeout(done, Math.min(this.options.pollMs ?? POLL_MS, Math.max(1, deadline - Date.now()))),
      );
    }
    const scanner = this.scanner();
    const own = this.seen.filter((l) => this.mine(l, 'test'));
    const last = own
      .slice(-3)
      .map((l) => `"${scanner.mask(l.text).slice(0, 160)}"`)
      .join(', ');
    throw new Error(
      `logs.expect: no line matching ${this.describe(bag, scanner)} within ${timeoutMs} ms${this.scopeNote(bag.scope)}; ` +
        `the capture holds ${own.length} line(s) of this test (trace ${this.options.traceId.slice(0, 8)}...) and ` +
        `${this.seen.length} since it started${own.length > 0 ? `; the last: ${last}` : ''}`,
    );
  }

  /**
   * No line of this test matches within `waitMs`; a matching line already there counts. It passes only after it has read
   * the capture up to the end of the wait, and throws when the capture was not running at any look.
   */
  async expectNone(options: ExpectNoneOptions = {}): Promise<void> {
    const bag = checked(options, [...QUERY_KEYS, 'waitMs'], 'logs.expectNone');
    const matches = this.test(queryOf(bag), 'logs.expectNone');
    if (bag.event === undefined && bag.level === undefined && bag.fields === undefined && bag.match === undefined)
      throw new TypeError('logs.expectNone: say what must not appear: event, level, fields or match');
    const waitMs = duration(bag.waitMs, 2_000, 'waitMs', 'logs.expectNone', 0);
    const deadline = Date.now() + waitMs;
    for (;;) {
      this.refresh('logs.expectNone');
      const hit = this.seen.find(matches);
      if (hit) {
        const scanner = this.scanner();
        throw new Error(
          `logs.expectNone: ${this.describe(bag, scanner)} was logged${this.scopeNote(bag.scope)}: line ${hit.n}: ` +
            `"${scanner.mask(hit.text).slice(0, 300)}"`,
        );
      }
      if (Date.now() >= deadline) return;
      await new Promise((done) =>
        setTimeout(done, Math.min(this.options.pollMs ?? POLL_MS, Math.max(1, deadline - Date.now()))),
      );
    }
  }

  /** This test's lines so far (or the run's, with `scope: 'run'`), masked, optionally only those that match. */
  lines(options: Pick<LogQuery, 'match' | 'scope'> = {}): Promise<string[]> {
    // Inside the executor, a throw (a bad option, a capture that is down) is a rejection like the other methods'.
    return new Promise((resolve) => {
      const matches = this.test(checked(options, ['match', 'scope'], 'logs.lines'), 'logs.lines');
      this.refresh('logs.lines');
      const scanner = this.scanner();
      resolve(this.seen.filter(matches).map((line) => scanner.mask(line.text)));
    });
  }

  /**
   * Says that `value` must never reach a log: the gate searches the run's capture for it like for a one-time code.
   * Use it for a card number, a token or an identity number the test makes up.
   */
  track(value: string, label = 'tracked value'): void {
    if (typeof value !== 'string' || value.length < MIN_KNOWN_LENGTH)
      throw new TypeError(
        `logs.track: a value of at least ${MIN_KNOWN_LENGTH} characters is searched, shorter ones are not`,
      );
    recordKnown('custom', value, label, { service: this.options.service, reportsDir: this.options.reportsDir });
  }

  toJSON(): Record<string, unknown> {
    return { service: this.options.service, traceId: this.options.traceId };
  }

  [inspect.custom](): string {
    return `Logs ${inspect(this.toJSON())}`;
  }
}
