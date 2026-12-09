/**
 * Where the `sms` helper reads messages from (docs/otp.md): a source is a list of the messages that reached one place.
 * Two exist: the sealed environment's `sms-sink` (sink-source.ts) and a SIM that a `vgate sim-agent` watches
 * (sim-farm.ts). The helper (sms.ts) does the waiting, matching and masking, so both behave the same to a test.
 */

/** One message as a source holds it. */
export interface SmsRecord {
  id: string;
  /** Increases by one per message of the source: the helper marks "everything up to here" by it, not by a clock. */
  seq: number;
  to: string;
  from: string | null;
  text: string;
  receivedAt: string;
}

export interface SmsListing {
  messages: SmsRecord[];
  /** The highest `seq` the source has handed out, whether or not a message matches the query. */
  lastSeq: number;
}

export interface SmsQuery {
  to?: string;
  afterSeq?: number;
  limit?: number;
  /** The source reads its hardware once more before it answers (a SIM agent polls; a sink never lags). */
  fresh?: boolean;
}

export interface SmsSource {
  /** `sink` or `sim farm`: what an error calls the source. */
  readonly kind: string;
  /** The MSISDN a test types into the app, when the source owns one (a leased SIM); a sink has none. */
  readonly number: string | undefined;
  /** Throws SmsSourceError when the source cannot be read: the helper never reads "nothing" from a source it could not reach. */
  list(query: SmsQuery): Promise<SmsListing>;
  /** Lines that help a test that found no message (requests the sink refused); masked, best effort, never throws. */
  diagnostics(): Promise<string[]>;
  /** Gives back what the source holds for this test (a leased SIM). */
  close(): Promise<void>;
}

/** The source could not be read or reached: an infrastructure failure, never a pass. */
export class SmsSourceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SmsSourceError';
  }
}

/** No SIM could be leased in time: an infrastructure failure the test reports as such. */
export class NoSimAvailableError extends SmsSourceError {
  constructor(message: string) {
    super(message);
    this.name = 'NoSimAvailableError';
  }
}

/** What went wrong with a request, as an error may say it: the code or name of the failure, nothing it carried. */
export function failureOf(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const cause = (error as { cause?: { code?: unknown } }).cause;
  const code = typeof cause?.code === 'string' ? cause.code : (error as { code?: unknown }).code;
  if (typeof code === 'string') return code;
  return error.name === 'TimeoutError' || error.name === 'AbortError' ? 'timed out' : error.name;
}

/** Narrows a parsed JSON answer to a listing; anything else is a source that does not answer as expected. */
export function toListing(value: unknown, what: string): SmsListing {
  const bad = () => new SmsSourceError(`${what} answered something that is not a message list`);
  if (value === null || typeof value !== 'object') throw bad();
  const { messages, lastSeq } = value as { messages?: unknown; lastSeq?: unknown };
  if (!Array.isArray(messages) || typeof lastSeq !== 'number') throw bad();
  const out: SmsRecord[] = [];
  for (const raw of messages) {
    const m = raw as Partial<SmsRecord> | null;
    if (
      !m ||
      typeof m.id !== 'string' ||
      typeof m.seq !== 'number' ||
      typeof m.to !== 'string' ||
      typeof m.text !== 'string' ||
      typeof m.receivedAt !== 'string'
    )
      throw bad();
    out.push({
      id: m.id,
      seq: m.seq,
      to: m.to,
      from: typeof m.from === 'string' ? m.from : null,
      text: m.text,
      receivedAt: m.receivedAt,
    });
  }
  return { messages: out, lastSeq };
}
