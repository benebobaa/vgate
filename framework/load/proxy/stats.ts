/**
 * What the measuring proxy of `vgate load` keeps (docs/load.md, "Where the numbers come from"): one record per request
 * that reached it inside the measured window, and the figures made from them.
 *
 * This file runs inside the proxy container (a pinned Node image) next to server.ts and imports nothing, so it is the
 * whole of the proxy's judgement: the clock is passed in, which keeps it testable without a network.
 */

export const RESULT_SCHEMA = 'vgate.load-proxy/1';

/** The measured window starts this long before the marker request arrives: the marker races the first iteration. */
export const MARK_LEAD_MS = 100;

export interface ProxyErrors {
  /** Answered with a status the scenario does not accept (400 and up, or outside `expectStatus`). */
  status: number;
  /** The caller gave up before an answer came. */
  aborted: number;
  /** The app could not be reached or dropped the connection. */
  upstream: number;
  /** No answer yet when the window plus its grace ended. */
  unanswered: number;
}

export interface ProxyResult {
  schema: typeof RESULT_SCHEMA;
  /** True when the marker request arrived: without it no window exists. */
  marked: boolean;
  markedAt: number | null;
  /** The declared width of the window. */
  windowMs: number;
  /** True when the window passed in full (a result written by a signal before it ended is not complete). */
  complete: boolean;
  /** Requests that arrived inside the window (answered or not). */
  requests: number;
  /** Requests that arrived before the window (the warm-up) and after it. */
  before: number;
  after: number;
  errors: ProxyErrors;
  /** Responses by status over the window, `"200": 4021`. */
  statuses: Record<string, number>;
  /** Over every request of the window; an unanswered request counts with the time it had waited. */
  latencyMs: { p50: number; p95: number; p99: number; max: number } | null;
  /** The proxy's own event-loop delay over the run: the number to doubt its latencies by. */
  loopDelayP99Ms: number | null;
}

export interface RecorderOptions {
  windowMs: number;
  graceMs: number;
  /** Whether a response with this status is a success. */
  ok: (status: number) => boolean;
}

export type Outcome = { status: number } | { error: 'upstream' | 'aborted' };

/** The nearest-rank percentile of an ascending list: a real measured value, never an interpolation between two. */
export function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((q / 100) * sorted.length)));
  return sorted[rank - 1];
}

export class Recorder {
  private markedAt: number | null = null;
  private start = 0;
  private end = 0;
  private before = 0;
  private after = 0;
  private readonly pending = new Map<number, number>();
  private readonly latencies: number[] = [];
  private readonly errors: ProxyErrors = { status: 0, aborted: 0, upstream: 0, unanswered: 0 };
  private readonly statuses = new Map<number, number>();
  private requests = 0;
  private done: ProxyResult | undefined;

  private readonly options: RecorderOptions;

  // No parameter property: this file runs under Node's type stripping, which only erases types.
  constructor(options: RecorderOptions) {
    this.options = options;
  }

  /** When the window and its grace end, or undefined before the marker. */
  get deadline(): number | undefined {
    return this.markedAt === null ? undefined : this.end + this.options.graceMs;
  }

  /** Whether the declared window has elapsed at `now` (false before the marker): all it takes for a result to be whole. */
  windowElapsed(now: number): boolean {
    return this.markedAt !== null && now >= this.end;
  }

  get finalized(): boolean {
    return this.done !== undefined;
  }

  /** The marker request: the first one opens the window, later ones change nothing. Returns whether this one did. */
  mark(now: number): boolean {
    if (this.markedAt !== null || this.done) return false;
    this.markedAt = now;
    this.start = now - MARK_LEAD_MS;
    this.end = this.start + this.options.windowMs;
    return true;
  }

  /** A request arrived. */
  arrive(id: number, now: number): void {
    if (this.done) return;
    if (this.markedAt === null || now < this.start) this.before++;
    else if (now > this.end) this.after++;
    else {
      this.requests++;
      this.pending.set(id, now);
    }
  }

  /** The request ended: answered, or not. A request outside the window, or already ended, is ignored. */
  finish(id: number, now: number, outcome: Outcome): void {
    const arrived = this.pending.get(id);
    if (arrived === undefined || this.done) return;
    this.pending.delete(id);
    this.latencies.push(Math.max(0, now - arrived));
    if ('status' in outcome) {
      this.statuses.set(outcome.status, (this.statuses.get(outcome.status) ?? 0) + 1);
      if (!this.options.ok(outcome.status)) this.errors.status++;
    } else if (outcome.error === 'aborted') this.errors.aborted++;
    else this.errors.upstream++;
  }

  /** Closes the book: what is still pending is unanswered. Idempotent; the first call's figures stand. */
  finalize(now: number, complete: boolean, loopDelayP99Ms: number | null = null): ProxyResult {
    if (this.done) return this.done;
    for (const arrived of this.pending.values()) {
      this.latencies.push(Math.max(0, now - arrived));
      this.errors.unanswered++;
    }
    this.pending.clear();
    const sorted = [...this.latencies].sort((a, b) => a - b);
    this.done = {
      schema: RESULT_SCHEMA,
      marked: this.markedAt !== null,
      markedAt: this.markedAt,
      windowMs: this.options.windowMs,
      complete: complete && this.markedAt !== null,
      requests: this.requests,
      before: this.before,
      after: this.after,
      errors: { ...this.errors },
      statuses: Object.fromEntries([...this.statuses].sort((a, b) => a[0] - b[0]).map(([k, v]) => [String(k), v])),
      latencyMs:
        sorted.length === 0
          ? null
          : {
              p50: percentile(sorted, 50),
              p95: percentile(sorted, 95),
              p99: percentile(sorted, 99),
              max: sorted[sorted.length - 1],
            },
      loopDelayP99Ms,
    };
    return this.done;
  }
}
