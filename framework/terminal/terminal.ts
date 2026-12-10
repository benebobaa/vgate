/**
 * A payment terminal (EDC) or ATM played by vgate against a service that is itself an ISO 8583 host (acquirer
 * switch, ATM switch, card processor): docs/terminals.md. It speaks the service's own specification (the M6 format,
 * framework/iso8583), validates every request before it is sent and every answer after, and behaves as a real
 * terminal does when the host is slow or silent: it reverses.
 *
 * Never a false pass: a request that cannot be built, an answer that breaks the specification, a reversal nobody
 * answered and a connection that dropped are errors, each naming the field or the reason. Card numbers, track 2,
 * expiry and PIN blocks reach no error, transcript or report in clear; the PIN and the key never appear anywhere.
 */
import { createHash } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import { inspect } from 'node:util';
import { decode, encode, readFrames } from '../iso8583/codec.ts';
import { answerViolations, mask, requestViolations } from '../iso8583/rules.ts';
import type { Iso8583Message, Iso8583Spec, Sensitivity } from '../iso8583/spec.ts';
import { loadSpec } from '../iso8583/spec-yaml.ts';
import { recordKnown } from '../logs/known.ts';
import { luhnValid, maskPan, TestCard } from './cards.ts';
import { splitTarget, type TerminalConfig } from './config.ts';
import { encryptPinBlock0, PinKey } from './pin-block.ts';
import { buildTlvHex, type TlvInput } from './tlv.ts';

export class TerminalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalError';
  }
}

/** A request the specification does not allow (nothing was sent) or an answer that breaks it. */
export class TerminalViolation extends TerminalError {
  constructor(
    message: string,
    readonly direction: 'request' | 'answer',
    readonly violations: string[],
  ) {
    super(message);
    this.name = 'TerminalViolation';
  }
}

/** The terminal sent a reversal (and its retries) and the host never answered it. `result` holds everything that happened. */
export class ReversalUnansweredError extends TerminalError {
  constructor(
    message: string,
    public result: TransactionResult,
  ) {
    super(message);
    this.name = 'ReversalUnansweredError';
  }
}

/** Fields whose value is card data whatever a specification says: masked when the specification leaves them plain. */
const FORCED_SENSITIVITY: Readonly<Record<number, Sensitivity>> = {
  2: 'pan',
  14: 'secret',
  35: 'secret',
  45: 'secret',
  52: 'secret',
};

/** The specification with card data fields marked sensitive, so every `mask()` (ours and the M6 rules') hides them. */
export function withTerminalMasking(spec: Iso8583Spec): Iso8583Spec {
  const fields = { ...spec.fields };
  for (const [num, sensitive] of Object.entries(FORCED_SENSITIVITY)) {
    const field = fields[Number(num)];
    if (field && !field.sensitive) fields[Number(num)] = { ...field, sensitive };
  }
  return { ...spec, fields };
}

/**
 * An ISO 8583 message whose values print masked: `fields` reads the real values (for assertions), while JSON, inspect
 * and a test runner's diff show `masked()`.
 */
export class TerminalMessage {
  readonly mti: string;
  readonly #fields: Readonly<Record<number, string>>;
  readonly #spec: Iso8583Spec;

  constructor(spec: Iso8583Spec, message: Iso8583Message) {
    this.mti = message.mti;
    this.#fields = Object.freeze({ ...message.fields });
    this.#spec = spec;
  }

  get fields(): Readonly<Record<number, string>> {
    return this.#fields;
  }

  field(number: number): string | undefined {
    return this.#fields[number];
  }

  /** The message as ISO 8583 sees it, real values: only for sending or comparing, never for a report. */
  message(): Iso8583Message {
    return { mti: this.mti, fields: { ...this.#fields } };
  }

  masked(): Iso8583Message {
    return mask(this.#spec, this.message());
  }

  toJSON(): Iso8583Message {
    return this.masked();
  }

  [inspect.custom](): string {
    return `TerminalMessage ${JSON.stringify(this.masked())}`;
  }
}

export interface Attempt {
  request: TerminalMessage;
  /** Absent when no answer came within the timeout (or the message has no documented answer). */
  answer?: TerminalMessage;
  timedOut: boolean;
}

export type TransactionKind = 'purchase' | 'withdrawal' | 'balance' | 'signOn' | 'reversal' | 'repeat' | 'raw';
export type DispenseOutcome = 'ok' | 'fault' | 'partial' | 'not-attempted';

export interface TransactionInit {
  kind: TransactionKind;
  attempts: Attempt[];
  dispense?: DispenseOutcome;
  dispensed?: number;
}

/** What one transaction did. Printing it, or putting it in JSON, shows masked messages. */
export class TransactionResult {
  readonly kind: TransactionKind;
  /** Every message sent for this transaction and what came back (retries of a reversal included). */
  readonly attempts: Attempt[];
  /** The reversal the terminal sent after a timeout or a dispense fault, and the host's answer to it. */
  reversal?: TransactionResult;
  /** An answer to the original request that arrived after the terminal had given up (while it was reversing). */
  lateAnswer?: TerminalMessage;
  /** ATM: what the cash dispenser did. `partial` carries the amount that came out. */
  readonly dispense?: DispenseOutcome;
  readonly dispensed?: number;

  constructor(init: TransactionInit) {
    this.kind = init.kind;
    this.attempts = init.attempts;
    this.dispense = init.dispense;
    this.dispensed = init.dispensed;
  }

  /** The first message sent. */
  get request(): TerminalMessage {
    return this.attempts[0].request;
  }

  /** The host's answer (for a reversal, the first answer received). */
  get answer(): TerminalMessage | undefined {
    return this.attempts.find((attempt) => attempt.answer !== undefined)?.answer;
  }

  get responseCode(): string | undefined {
    return this.answer?.fields[39];
  }

  /** No answer arrived within the timeout (of the original request). */
  get timedOut(): boolean {
    return this.attempts[0].timedOut;
  }

  /** The host answered with response code 00. A timeout is never approved. */
  get approved(): boolean {
    return this.responseCode === '00';
  }

  toJSON(): Record<string, unknown> {
    return {
      kind: this.kind,
      approved: this.approved,
      responseCode: this.responseCode,
      timedOut: this.timedOut,
      ...(this.dispense !== undefined ? { dispense: this.dispense } : {}),
      ...(this.dispensed !== undefined ? { dispensed: this.dispensed } : {}),
      attempts: this.attempts.map((attempt) => ({
        request: attempt.request.masked(),
        answer: attempt.answer?.masked(),
        timedOut: attempt.timedOut,
      })),
      ...(this.lateAnswer ? { lateAnswer: this.lateAnswer.masked() } : {}),
      ...(this.reversal ? { reversal: this.reversal.toJSON() } : {}),
    };
  }

  [inspect.custom](): string {
    return `TransactionResult ${JSON.stringify(this.toJSON())}`;
  }
}

export interface TranscriptEntry {
  seq: number;
  at: string;
  terminal: string;
  direction: 'sent' | 'received' | 'timeout' | 'late' | 'unsolicited' | 'note';
  mti?: string;
  /** Masked. */
  fields?: Record<number, string>;
  note?: string;
}

export interface TerminalOptions {
  name: string;
  config: TerminalConfig;
  /** Loaded once; `Terminal.forConfig` reads it from `config.spec`. */
  spec: Iso8583Spec;
  /** Throws when the environment refuses this operation (framework/http/write-guard.ts guardDependency). */
  guard?: (operation: string) => void;
  /** The time the terminal stamps messages with; a test fixes it. Default: the real time. */
  clock?: () => Date;
  /** The zone PIN key the PIN block is encrypted under. */
  pinKey?: PinKey;
}

interface Common {
  /** Extra or replacing fields of the request, by field number. Anything the specification does not allow fails the call. */
  fields?: Record<number, string>;
  timeoutMs?: number;
}

export interface PurchaseOptions extends Common {
  card: TestCard;
  /** Minor units, a positive integer (no floats). */
  amount: number;
  pin?: string;
  pinKey?: PinKey;
  /** EMV data by tag (hex) that replaces the terminal's and the card's. */
  emv?: Record<string, string>;
}

export interface WithdrawOptions extends PurchaseOptions {
  /** `savings` (10), `checking` (20) or the default account (00): the "from account" of the processing code. */
  account?: 'default' | 'savings' | 'checking';
  /** What the cash dispenser does after an approval. Default `ok`. */
  dispense?: 'ok' | 'fault' | 'partial';
  /** With `dispense: 'partial'`: the amount that came out, in minor units, below `amount`. */
  dispensed?: number;
}

export interface BalanceOptions extends Common {
  card: TestCard;
  pin?: string;
  pinKey?: PinKey;
  emv?: Record<string, string>;
}

const PURCHASE_KEYS = ['card', 'amount', 'pin', 'pinKey', 'emv', 'fields', 'timeoutMs'];
const WITHDRAW_KEYS = [...PURCHASE_KEYS, 'account', 'dispense', 'dispensed'];
const BALANCE_KEYS = ['card', 'pin', 'pinKey', 'emv', 'fields', 'timeoutMs'];
const MAX_AMOUNT = 999_999_999_999;

type Reason = 'timeout' | 'dispense-fault' | 'partial-dispense' | 'requested';
/** Field 39 of a reversal advice carries the reason (ISO 8583:1987 response codes: 68 late, 22 malfunction, 17 cancelled). */
const REASON_CODE: Record<Reason, string> = {
  timeout: '68',
  'dispense-fault': '22',
  'partial-dispense': '22',
  requested: '17',
};

const pad = (value: number | string, length: number): string => String(value).padStart(length, '0');

function unknownKeys(options: object, allowed: string[], where: string): void {
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
  if (unknown.length > 0)
    throw new TerminalError(`${where}: unknown option(s) ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
}

/** An amount in minor units: a safe positive integer that fits field 4 (12 digits). Floats and strings are refused. */
export function minorUnits(amount: unknown, what = 'amount'): number {
  if (typeof amount !== 'number' || !Number.isInteger(amount))
    throw new TerminalError(`${what} must be an integer number of minor units (no floats, no strings)`);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_AMOUNT)
    throw new TerminalError(`${what} must be from 1 to ${MAX_AMOUNT} minor units`);
  return amount;
}

interface Pending {
  resolve: (message: Iso8583Message | undefined) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class Terminal {
  readonly name: string;
  readonly config: TerminalConfig;
  readonly spec: Iso8583Spec;
  /** The zone PIN key for PIN blocks; a transaction may bring its own. */
  pinKey: PinKey | undefined;
  /** The time source; assign a function that returns a fixed date to make STAN-independent fields reproducible. */
  clock: () => Date;
  /** Answers that arrived for nothing the terminal was waiting for (after it gave up). */
  readonly lateAnswers: TerminalMessage[] = [];

  readonly #maskSpec: Iso8583Spec;
  readonly #guard: (operation: string) => void;
  readonly #transcript: TranscriptEntry[] = [];
  readonly #pans = new Set<string>();
  readonly #tracks = new Set<string>();
  readonly #blocks = new Set<string>();
  readonly #pending = new Map<string, Pending>();
  #stan: number;
  #socket: Socket | undefined;
  #connecting: Promise<Socket> | undefined;
  #closed = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: TerminalOptions) {
    this.name = options.name;
    this.config = options.config;
    this.spec = options.spec;
    this.#maskSpec = withTerminalMasking(options.spec);
    this.#guard = options.guard ?? (() => undefined);
    this.clock = options.clock ?? (() => new Date());
    this.pinKey = options.pinKey;
    this.#stan = options.config.startStan;
    if (!options.spec.fields[11])
      throw new TerminalError(
        `terminal ${this.name}: the specification must define field 11 (STAN): answers are matched by it`,
      );
  }

  /** Loads the terminal's specification from its config and builds the terminal (no connection yet). */
  static forConfig(
    name: string,
    config: TerminalConfig,
    extra: Omit<TerminalOptions, 'name' | 'config' | 'spec'> = {},
  ): Terminal {
    return new Terminal({ ...extra, name, config, spec: loadSpec(config.spec) });
  }

  /** Every exchange so far, masked, in order. */
  get transcript(): readonly TranscriptEntry[] {
    return this.#transcript;
  }

  /** The STAN the next message will use. */
  get nextStan(): number {
    return this.#stan;
  }

  /** Sets the next STAN (1..999999), for a test of the wrap or of a collision. */
  setNextStan(stan: number): void {
    if (!Number.isInteger(stan) || stan < 1 || stan > 999_999)
      throw new TerminalError('STAN must be an integer from 1 to 999999');
    this.#stan = stan;
  }

  // ---- public transactions -------------------------------------------------------------------------------------

  /** A POS sale: 0200, processing code 000000. */
  purchase(options: PurchaseOptions): Promise<TransactionResult> {
    return this.#serial(async () => {
      this.#guard('purchase');
      if (this.config.type !== 'pos')
        throw new TerminalError(
          `terminal ${this.name} is an ${this.config.type}: purchase is for a pos terminal (use withdraw)`,
        );
      unknownKeys(options, PURCHASE_KEYS, 'purchase');
      return this.#financial('purchase', '00', '00', options);
    });
  }

  /** An ATM cash withdrawal: 0200, processing code 01xxxx; `dispense` drives what happens after an approval. */
  withdraw(options: WithdrawOptions): Promise<TransactionResult> {
    return this.#serial(async () => {
      this.#guard('withdraw');
      if (this.config.type !== 'atm')
        throw new TerminalError(
          `terminal ${this.name} is a ${this.config.type}: withdraw is for an atm terminal (use purchase)`,
        );
      unknownKeys(options, WITHDRAW_KEYS, 'withdraw');
      const account = options.account ?? 'default';
      if (!['default', 'savings', 'checking'].includes(account))
        throw new TerminalError('withdraw: account must be default, savings or checking');
      const dispense = options.dispense ?? 'ok';
      if (!['ok', 'fault', 'partial'].includes(dispense))
        throw new TerminalError("withdraw: dispense must be 'ok', 'fault' or 'partial'");
      const amount = minorUnits(options.amount);
      if (dispense === 'partial') {
        const dispensed = minorUnits(options.dispensed, 'dispensed (the amount that came out)');
        if (dispensed >= amount)
          throw new TerminalError('withdraw: a partial dispense is less than the amount asked for');
      } else if (options.dispensed !== undefined) {
        throw new TerminalError("withdraw: dispensed is only for dispense: 'partial'");
      }
      return this.#financial(
        'withdrawal',
        '01',
        account === 'savings' ? '10' : account === 'checking' ? '20' : '00',
        options,
        {
          dispense,
          dispensed: options.dispensed,
        },
      );
    });
  }

  /** A balance inquiry: 0200, processing code 31xxxx. A silent host is reported (`timedOut`); nothing is reversed. */
  balance(options: BalanceOptions): Promise<TransactionResult> {
    return this.#serial(async () => {
      unknownKeys(options, BALANCE_KEYS, 'balance');
      const request = this.#build('0200', { type: '31', from: '00', card: options.card, amount: 0, options });
      const attempt = await this.#exchange(request, options.timeoutMs);
      return new TransactionResult({ kind: 'balance', attempts: [attempt] });
    });
  }

  /** Network management: 0800 with field 70 `001` (sign-on); the host's 0810 answers. */
  signOn(options: { fields?: Record<number, string>; timeoutMs?: number } = {}): Promise<TransactionResult> {
    return this.#serial(async () => {
      unknownKeys(options, ['fields', 'timeoutMs'], 'signOn');
      const now = this.clock();
      const stan = this.#takeStan();
      const request = this.#only(
        '0800',
        { 7: this.#f7(now), 11: pad(stan, 6), 41: this.config.terminalId, 70: '001' },
        options.fields,
      );
      const attempt = await this.#exchange(request, options.timeoutMs);
      if (attempt.timedOut)
        throw new TerminalError(
          `terminal ${this.name}: the host did not answer the sign-on (0800) within ${options.timeoutMs ?? this.config.timeoutMs}ms`,
        );
      return new TransactionResult({ kind: 'signOn', attempts: [attempt] });
    });
  }

  /**
   * Reverses a transaction: 0420 (retried as 0421 advices while unanswered), original data elements, field 90 when the
   * specification defines it. Throws ReversalUnansweredError when the host never answers.
   */
  reversal(
    previous: TransactionResult | TerminalMessage,
    options: { timeoutMs?: number; fields?: Record<number, string> } = {},
  ): Promise<TransactionResult> {
    return this.#serial(async () => {
      this.#guard('reversal');
      unknownKeys(options, ['timeoutMs', 'fields'], 'reversal');
      const original = previous instanceof TransactionResult ? previous.request : previous;
      return this.#reverse(original, 'requested', undefined, options);
    });
  }

  /**
   * Sends a request again with the same STAN, RRN and fields (the repeat MTI, such as 0201 for 0200, when the
   * specification defines it): the test of the host's idempotency. No reversal follows a silent host.
   */
  repeat(
    previous: TransactionResult | TerminalMessage,
    options: { timeoutMs?: number } = {},
  ): Promise<TransactionResult> {
    return this.#serial(async () => {
      this.#guard('repeat');
      unknownKeys(options, ['timeoutMs'], 'repeat');
      const original = previous instanceof TransactionResult ? previous.request : previous;
      const repeatMti = pad(Number(original.mti) + 1, 4);
      const mti = this.spec.messages[repeatMti] ? repeatMti : original.mti;
      const message = new TerminalMessage(this.#maskSpec, { mti, fields: { ...original.fields } });
      const attempt = await this.#exchange(message, options.timeoutMs);
      return new TransactionResult({ kind: 'repeat', attempts: [attempt] });
    });
  }

  /** Sends any message the specification allows, exactly as given (nothing is filled in). */
  send(message: Iso8583Message, options: { timeoutMs?: number } = {}): Promise<TransactionResult> {
    return this.#serial(async () => {
      this.#guard('send');
      unknownKeys(options, ['timeoutMs'], 'send');
      const attempt = await this.#exchange(new TerminalMessage(this.#maskSpec, message), options.timeoutMs);
      return new TransactionResult({ kind: 'raw', attempts: [attempt] });
    });
  }

  /** Closes the connection; waiting calls fail. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const [key, pending] of this.#pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(key);
      pending.reject(new TerminalError(`terminal ${this.name}: closed while waiting for an answer`));
    }
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket && !socket.destroyed) {
      await new Promise<void>((resolve) => {
        socket.once('close', () => resolve());
        socket.destroy();
      });
    }
  }

  // ---- building ------------------------------------------------------------------------------------------------

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #takeStan(): number {
    const stan = this.#stan;
    this.#stan = stan >= 999_999 ? 1 : stan + 1;
    return stan;
  }

  #local(now: Date): Date {
    return new Date(now.getTime() + this.config.utcOffsetMinutes * 60_000);
  }

  #f7(now: Date): string {
    return `${pad(now.getUTCMonth() + 1, 2)}${pad(now.getUTCDate(), 2)}${pad(now.getUTCHours(), 2)}${pad(now.getUTCMinutes(), 2)}${pad(now.getUTCSeconds(), 2)}`;
  }

  /** Retrieval reference: last digit of the year, day of year (3), hour (3 digits of hhh would be too long: 2), STAN (6). */
  #rrn(now: Date, stan: number): string {
    const local = this.#local(now);
    const dayOfYear = Math.floor(
      (Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) -
        Date.UTC(local.getUTCFullYear(), 0, 0)) /
        86_400_000,
    );
    return `${local.getUTCFullYear() % 10}${pad(dayOfYear, 3)}${pad(local.getUTCHours(), 2)}${pad(stan, 6)}`;
  }

  /** The fields of `mti` this terminal supplies that the specification allows, then the test's own `fields`. */
  #only(mti: string, candidates: Record<number, string>, extra: Record<number, string> | undefined): TerminalMessage {
    const def = this.spec.messages[mti];
    const allowed = new Set(def ? [...def.required, ...(def.optional ?? [])] : []);
    const fields: Record<number, string> = {};
    for (const [num, value] of Object.entries(candidates)) if (allowed.has(Number(num))) fields[Number(num)] = value;
    this.#checkExtra(extra);
    return new TerminalMessage(this.#maskSpec, { mti, fields: { ...fields, ...(extra ?? {}) } });
  }

  #checkExtra(extra: Record<number, string> | undefined): void {
    if (extra === undefined) return;
    if (typeof extra !== 'object' || extra === null || Array.isArray(extra))
      throw new TerminalError('fields must be a map of field number -> value');
    for (const [key, value] of Object.entries(extra))
      if (!/^\d+$/.test(key) || typeof value !== 'string')
        throw new TerminalError(`fields.${key} must be a field number with a text value`);
  }

  #pinBlock(card: TestCard, pin: string | undefined, keyOverride: PinKey | undefined): string | undefined {
    const digits = pin ?? card.pin;
    if (digits === undefined) return undefined;
    const key = keyOverride ?? this.pinKey;
    if (!key)
      throw new TerminalError(
        `terminal ${this.name}: a PIN needs a zone PIN key (terminal.pinKey = PinKey.fromHex(...) or pinKey: on the transaction)`,
      );
    try {
      const block = encryptPinBlock0(digits, card.pan, key);
      this.#blocks.add(block);
      recordKnown('pin-block', block, `terminal ${this.name} PIN block`);
      return block;
    } catch (error) {
      throw new TerminalError(`terminal ${this.name}: cannot build the PIN block: ${(error as Error).message}`);
    }
  }

  #emvData(
    card: TestCard,
    now: Date,
    stan: number,
    type: string,
    amount: number,
    overrides: Record<string, string> | undefined,
  ): string | undefined {
    const local = this.#local(now);
    const date = `${pad(local.getUTCFullYear() % 100, 2)}${pad(local.getUTCMonth() + 1, 2)}${pad(local.getUTCDate(), 2)}`;
    // Fixed, invented, reproducible: the first 4 bytes of a hash of the terminal and the STAN.
    const unpredictable = createHash('sha256')
      .update(`${this.config.terminalId}:${stan}`)
      .digest('hex')
      .slice(0, 8)
      .toUpperCase();
    const terminalTags: Record<string, string> = {
      '9F02': pad(amount, 12),
      '9F03': '000000000000',
      '9F1A': pad(this.config.currency, 4),
      '95': '0000000000',
      '5F2A': pad(this.config.currency, 4),
      '9A': date,
      '9C': type,
      '9F37': unpredictable,
    };
    const merged: Record<string, string> = { ...terminalTags, ...card.emv };
    for (const [tag, value] of Object.entries(overrides ?? {})) merged[tag.toUpperCase()] = value;
    const items: TlvInput[] = Object.entries(merged).map(([tag, value]) => ({ tag, value }));
    return buildTlvHex(items);
  }

  /** A 0200 from the card, the amount and the clock. */
  #build(
    mti: string,
    input: { type: string; from: string; card: TestCard; amount: number; options: BalanceOptions | PurchaseOptions },
  ): TerminalMessage {
    const { card, options } = input;
    if (!(card instanceof TestCard))
      throw new TerminalError('card must be a TestCard (defineCard({ pan, expiry, serviceCode }))');
    this.#pans.add(card.pan);
    this.#tracks.add(card.track2);
    // Values no log of the service may print (docs/logs.md): the log check searches the run's capture for them.
    const label = `terminal ${this.name}`;
    recordKnown('pan', card.pan, `${label} card number`);
    recordKnown('track', card.track2, `${label} track 2`);
    const pinDigits = options.pin ?? card.pin;
    if (pinDigits !== undefined) recordKnown('pin', pinDigits, `${label} PIN`);
    const now = this.clock();
    const stan = this.#takeStan();
    const local = this.#local(now);
    const pin = this.#pinBlock(card, options.pin, options.pinKey);
    const entry = `${card.chip ? '05' : '02'}${pin !== undefined ? '1' : '0'}`;
    const candidates: Record<number, string> = {
      2: card.pan,
      3: `${input.type}${input.from}00`,
      4: pad(input.amount, 12),
      7: this.#f7(now),
      11: pad(stan, 6),
      12: `${pad(local.getUTCHours(), 2)}${pad(local.getUTCMinutes(), 2)}${pad(local.getUTCSeconds(), 2)}`,
      13: `${pad(local.getUTCMonth() + 1, 2)}${pad(local.getUTCDate(), 2)}`,
      14: card.expiry,
      22: entry,
      25: '00',
      35: card.track2,
      37: this.#rrn(now, stan),
      41: this.config.terminalId,
      49: this.config.currency,
    };
    if (this.config.merchantId !== undefined) candidates[42] = this.config.merchantId;
    if (pin !== undefined) candidates[52] = pin;
    if (card.chip || options.emv)
      candidates[55] = this.#emvData(card, now, stan, input.type, input.amount, options.emv)!;
    return this.#only(mti, candidates, options.fields);
  }

  /** The 0420 for `original`: its data elements, a new STAN and field 90 (or the same STAN when there is no field 90). */
  #reversalMessage(
    original: TerminalMessage,
    reason: Reason,
    replacement?: number,
    extra?: Record<number, string>,
  ): TerminalMessage {
    if (original.mti !== '0200' && original.mti !== '0201')
      throw new TerminalError(`only a financial request (0200) can be reversed, not ${original.mti}`);
    const def = this.spec.messages['0420'];
    const allowed = new Set(def ? [...def.required, ...(def.optional ?? [])] : []);
    const now = this.clock();
    const fields: Record<number, string> = {};
    for (const [num, value] of Object.entries(original.fields)) {
      if ([35, 45, 52].includes(Number(num))) continue; // a reversal never carries track data or a PIN block
      if (allowed.has(Number(num))) fields[Number(num)] = value;
    }
    fields[7] = this.#f7(now);
    let stan = original.fields[11];
    if (allowed.has(90)) {
      stan = pad(this.#takeStan(), 6);
      const acquirer =
        original.fields[32] !== undefined && /^\d{1,11}$/.test(original.fields[32])
          ? pad(original.fields[32], 11)
          : pad(0, 11);
      const forwarding =
        original.fields[33] !== undefined && /^\d{1,11}$/.test(original.fields[33])
          ? pad(original.fields[33], 11)
          : pad(0, 11);
      fields[90] = `${original.mti === '0201' ? '0200' : original.mti}${original.fields[11] ?? pad(0, 6)}${original.fields[7] ?? pad(0, 10)}${acquirer}${forwarding}`;
    }
    if (stan !== undefined) fields[11] = stan;
    if (allowed.has(39)) fields[39] = REASON_CODE[reason];
    if (replacement !== undefined) {
      if (!allowed.has(95))
        throw new TerminalError(
          `terminal ${this.name}: the specification does not define field 95 (replacement amount) for 0420, so a partial dispense cannot be reported`,
        );
      // Field 95: actual amount (12), actual settlement amount (12), actual transaction fee (9), actual settlement fee (9).
      fields[95] = `${pad(replacement, 12)}${pad(0, 12)}${pad(0, 9)}${pad(0, 9)}`;
    }
    this.#checkExtra(extra);
    return new TerminalMessage(this.#maskSpec, { mti: '0420', fields: { ...fields, ...(extra ?? {}) } });
  }

  // ---- flows ---------------------------------------------------------------------------------------------------

  async #financial(
    kind: 'purchase' | 'withdrawal',
    type: string,
    from: string,
    options: PurchaseOptions | WithdrawOptions,
    atm?: { dispense: 'ok' | 'fault' | 'partial'; dispensed?: number },
  ): Promise<TransactionResult> {
    const amount = minorUnits(options.amount);
    const request = this.#build('0200', { type, from, card: options.card, amount, options });
    const attempt = await this.#exchange(request, options.timeoutMs);
    const approved = attempt.answer?.fields[39] === '00';
    const result = new TransactionResult({
      kind,
      attempts: [attempt],
      ...(atm
        ? {
            dispense: approved ? atm.dispense : 'not-attempted',
            dispensed: approved && atm.dispense === 'partial' ? atm.dispensed : undefined,
          }
        : {}),
    });
    let reason: Reason | undefined;
    let replacement: number | undefined;
    if (attempt.timedOut) reason = 'timeout';
    else if (atm && approved) {
      if (atm.dispense === 'fault') reason = 'dispense-fault';
      if (atm.dispense === 'partial') {
        reason = 'partial-dispense';
        replacement = atm.dispensed;
      }
    }
    if (reason === undefined) return result;
    try {
      result.reversal = await this.#reverse(request, reason, replacement, { timeoutMs: options.timeoutMs });
    } catch (error) {
      if (error instanceof ReversalUnansweredError) {
        result.reversal = error.result;
        // The late answer of the original may have arrived while the reversal was retried.
        error.result = result;
      }
      this.#takeLate(request, result);
      throw error;
    }
    this.#takeLate(request, result);
    return result;
  }

  #takeLate(request: TerminalMessage, result: TransactionResult): void {
    const answerMti = this.spec.messages[request.mti]?.answer;
    const stan = request.fields[11];
    const at = this.lateAnswers.findIndex((late) => late.mti === answerMti && late.fields[11] === stan);
    if (at >= 0) result.lateAnswer = this.lateAnswers[at];
  }

  async #reverse(
    original: TerminalMessage,
    reason: Reason,
    replacement: number | undefined,
    options: { timeoutMs?: number; fields?: Record<number, string> } = {},
  ): Promise<TransactionResult> {
    const first = this.#reversalMessage(original, reason, replacement, options.fields);
    const retryMti = this.spec.messages['0421'] ? '0421' : '0420';
    const attempts: Attempt[] = [];
    const sends = 1 + this.config.reversalRetries;
    for (let i = 0; i < sends; i++) {
      const message =
        i === 0 || retryMti === '0420'
          ? first
          : new TerminalMessage(this.#maskSpec, { mti: retryMti, fields: { ...first.fields } });
      const attempt = await this.#exchange(message, options.timeoutMs);
      attempts.push(attempt);
      if (!attempt.timedOut) return new TransactionResult({ kind: 'reversal', attempts });
    }
    const result = new TransactionResult({ kind: 'reversal', attempts });
    throw new ReversalUnansweredError(
      `terminal ${this.name}: the host did not answer the reversal of STAN ${original.fields[11] ?? '?'} after ${sends} attempt(s) ` +
        `(${attempts.map((a) => a.request.mti).join(', ')}, ${options.timeoutMs ?? this.config.timeoutMs}ms each): the transaction may be unreversed on the host`,
      result,
    );
  }

  // ---- the wire ------------------------------------------------------------------------------------------------

  async #exchange(message: TerminalMessage, timeoutMs: number | undefined): Promise<Attempt> {
    const wait = timeoutMs ?? this.config.timeoutMs;
    if (!Number.isInteger(wait) || wait < 1 || wait > 600_000)
      throw new TerminalError('timeoutMs must be an integer from 1 to 600000');
    const wire = message.message();
    const violations = requestViolations(this.#maskSpec, wire);
    if (violations.length > 0)
      throw new TerminalViolation(
        this.#scrub(
          `ISO 8583 request ${message.mti} from terminal ${this.name} breaks the specification (nothing was sent):\n  ${violations.join('\n  ')}\n  message: ${JSON.stringify(message.masked())}`,
        ),
        'request',
        violations,
      );
    const answerMti = this.spec.messages[message.mti]?.answer;
    const stan = wire.fields[11];
    if (answerMti !== undefined && stan === undefined)
      throw new TerminalError(
        `terminal ${this.name}: request ${message.mti} has no field 11 (STAN): the answer cannot be matched to it`,
      );
    let socket: Socket;
    try {
      socket = await this.#connect();
    } catch (error) {
      throw new TerminalError(
        this.#scrub(`terminal ${this.name}: cannot reach ${this.config.target}: ${(error as Error).message}`),
      );
    }
    let bytes: Buffer;
    try {
      bytes = encode(this.#maskSpec, wire);
    } catch (error) {
      throw new TerminalError(
        this.#scrub(`terminal ${this.name}: cannot encode ${message.mti}: ${(error as Error).message}`),
      );
    }
    const key = answerMti !== undefined ? `${answerMti}:${stan}` : undefined;
    const answered = key !== undefined ? this.#expect(key, wait) : undefined;
    // A failure that lands while the request is still being written is picked up below; it must not be unhandled.
    answered?.catch(() => undefined);
    this.#note('sent', message.mti, message.masked().fields);
    await new Promise<void>((resolve, reject) =>
      socket.write(bytes, (error) =>
        error
          ? reject(new TerminalError(this.#scrub(`terminal ${this.name}: write failed: ${error.message}`)))
          : resolve(),
      ),
    ).catch((error: Error) => {
      if (key !== undefined) this.#cancel(key);
      throw error;
    });
    if (answered === undefined) return { request: message, timedOut: false };
    const answer = await answered;
    if (answer === undefined) {
      this.#note('timeout', message.mti, undefined, `no answer to ${message.mti} (STAN ${stan}) within ${wait}ms`);
      return { request: message, timedOut: true };
    }
    const problems = answerViolations(this.#maskSpec, wire, answer);
    const received = new TerminalMessage(this.#maskSpec, answer);
    if (problems.length > 0)
      throw new TerminalViolation(
        this.#scrub(
          `ISO 8583 answer ${answer.mti} to ${message.mti} (terminal ${this.name}) breaks the specification:\n  ${problems.join('\n  ')}\n  answer: ${JSON.stringify(received.masked())}`,
        ),
        'answer',
        problems,
      );
    return { request: message, answer: received, timedOut: false };
  }

  #expect(key: string, timeoutMs: number): Promise<Iso8583Message | undefined> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(key);
        resolve(undefined);
      }, timeoutMs);
      this.#pending.set(key, { resolve, reject, timer });
    });
  }

  #cancel(key: string): void {
    const pending = this.#pending.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(key);
  }

  #connect(): Promise<Socket> {
    if (this.#closed) return Promise.reject(new TerminalError(`terminal ${this.name} is closed`));
    if (this.#socket && !this.#socket.destroyed) return Promise.resolve(this.#socket);
    if (this.#connecting) return this.#connecting;
    if (/\{[a-z][\w-]*\.[\w-]+\}/i.test(this.config.target))
      return Promise.reject(
        new TerminalError(
          `terminal ${this.name}: target ${this.config.target} is not resolved: the environment is not up (vgate up --service <name>)`,
        ),
      );
    const { host, port } = splitTarget(this.config.target);
    this.#connecting = new Promise<Socket>((resolve, reject) => {
      const socket = createConnection({ host, port });
      let connected = false;
      socket.once('connect', () => {
        connected = true;
        this.#socket = socket;
        this.#connecting = undefined;
        void this.#read(socket);
        resolve(socket);
      });
      socket.on('error', (error) => {
        if (!connected) {
          this.#connecting = undefined;
          reject(error);
        } else this.#failAll(`connection error: ${error.message}`, socket);
      });
    });
    return this.#connecting;
  }

  async #read(socket: Socket): Promise<void> {
    try {
      for await (const frame of readFrames(this.spec, socket)) {
        if (this.#socket !== socket) break;
        this.#onFrame(frame);
      }
    } catch (error) {
      this.#failAll(`framing error: ${(error as Error).message}`, socket);
      socket.destroy();
    } finally {
      if (this.#socket === socket) this.#socket = undefined;
      this.#failAll('the host closed the connection', socket);
    }
  }

  #onFrame(frame: Buffer): void {
    let message: Iso8583Message;
    try {
      message = decode(this.#maskSpec, frame);
    } catch (error) {
      this.#failAll(`the host sent an undecodable message: ${(error as Error).message}`);
      return;
    }
    const key = `${message.mti}:${message.fields[11]}`;
    const pending = this.#pending.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(key);
      this.#note('received', message.mti, mask(this.#maskSpec, message).fields);
      pending.resolve(message);
      return;
    }
    const isAnswer = Object.values(this.spec.messages).some((def) => def.answer === message.mti);
    const wrapped = new TerminalMessage(this.#maskSpec, message);
    if (isAnswer) {
      this.lateAnswers.push(wrapped);
      this.#note(
        'late',
        message.mti,
        wrapped.masked().fields,
        'an answer nobody was waiting for (the terminal had given up)',
      );
    } else
      this.#note('unsolicited', message.mti, wrapped.masked().fields, 'a message from the host that is not an answer');
  }

  #failAll(reason: string, socket?: Socket): void {
    if (socket && this.#socket && this.#socket !== socket) return;
    for (const [key, pending] of this.#pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(key);
      pending.reject(
        new TerminalError(this.#scrub(`terminal ${this.name}: ${reason} while waiting for ${key.split(':')[0]}`)),
      );
    }
  }

  #note(
    direction: TranscriptEntry['direction'],
    mti: string | undefined,
    fields: Record<number, string> | undefined,
    note?: string,
  ): void {
    this.#transcript.push({
      seq: this.#transcript.length + 1,
      at: this.clock().toISOString(),
      terminal: this.name,
      direction,
      ...(mti !== undefined ? { mti } : {}),
      ...(fields !== undefined ? { fields } : {}),
      ...(note !== undefined ? { note } : {}),
    });
  }

  /** Text with every card number, track 2 and PIN block this terminal has seen (and any Luhn-valid card-length number) masked. */
  #scrub(text: string): string {
    let out = text;
    for (const track of this.#tracks) out = out.split(track).join('<track 2>');
    for (const pan of this.#pans) out = out.split(pan).join(maskPan(pan));
    for (const block of this.#blocks) out = out.split(block).join('<PIN block>');
    return out.replace(/\b\d{13,19}\b/g, (digits) => (luhnValid(digits) ? maskPan(digits) : digits));
  }
}
