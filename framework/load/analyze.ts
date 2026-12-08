/**
 * Judging one load run (docs/load.md). Pure: what the measuring proxy recorded and how k6 fared go in, a scenario's
 * numbers and state come out, and the findings and the verdict are made from the states.
 *
 * Where the numbers come from: only the proxy (framework/load/proxy/), a process the service's script cannot reach.
 * The k6 summary is a health signal and nothing else: it can make a result worse (the generator crashed, dropped
 * iterations, wrote no summary), never better, and not one latency, count or error rate of it is used.
 *
 * Fail-closed throughout. A run that could not produce the load (no marker, a window cut short, too few requests, k6
 * crashed or timed out, the proxy saturated) is `inconclusive`, never a pass; a budget with no number to compare is
 * `inconclusive` too. A broken budget stays a breach even then: with less load than declared the real figure is no
 * better. A hung app is a breach: its requests are unanswered at the end of the window, which is an error.
 */
import type { CheckFinding, CheckVerdict } from '../../packages/schema/checks.ts';
import { effectiveBudgets, type LoadBudgets, type LoadScenario } from './config.ts';
import { extractSummary } from './k6.ts';
import { RESULT_SCHEMA, type ProxyResult } from './proxy/stats.ts';
import { redact } from './redact.ts';

/** The share of the target rate a run must reach, and the share of target iterations k6 may drop. */
export const MIN_ACHIEVED = 0.95;
export const MAX_DROPPED = 0.01;
/** Above this p99 event-loop delay (ms) the proxy's own clock lag is in its latencies: the run cannot tell. */
export const MAX_PROXY_LAG_MS = 50;

export { DEFAULT_ERROR_RATE, effectiveBudgets } from './config.ts';

export type ScenarioState = 'pass' | 'breach' | 'inconclusive';

/** One row of `details.scenarios` in reports/load.json. A number is null when the proxy did not measure it. */
export interface ScenarioResult {
  name: string;
  rate: number;
  /** Requests per second that reached the app inside the window. */
  achievedRate: number | null;
  durationS: number;
  requests: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  errorRate: number | null;
  /** The budgets the run judged by: the declared ones, and the error rate ceiling when none was declared. */
  budgets: LoadBudgets;
  state: ScenarioState;
  why?: string;
}

export interface LoadDetails {
  scenarios: ScenarioResult[];
  /** The k6 image the load came from, and the image the measuring proxy ran in, both pinned by digest. */
  k6: string;
  proxy: string;
  /** True when the run did not cover every declared scenario (`--scenario`): never a pass. */
  partial?: boolean;
}

/** What one k6 run came back with. */
export interface K6Outcome {
  code: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/** What one scenario's run left: the proxy's result (undefined when it wrote none, with the reason) and k6's outcome. */
export interface Measurement {
  proxy: ProxyResult | undefined;
  proxyProblem?: string;
  k6: K6Outcome;
}

const round = (value: number, places = 2) => Math.round(value * 10 ** places) / 10 ** places;

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function values(summary: unknown, key: string): Record<string, unknown> | undefined {
  const metrics = (summary as { metrics?: unknown } | undefined)?.metrics;
  if (typeof metrics !== 'object' || metrics === null) return undefined;
  const found = (metrics as Record<string, unknown>)[key];
  return typeof found === 'object' && found !== null ? (found as Record<string, unknown>) : undefined;
}

/** The proxy's result file as a value, or undefined when the text is not one (wrong schema, a field of the wrong type). */
export function parseProxyResult(text: string): ProxyResult | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const e = r.errors as Record<string, unknown> | undefined;
  const l = r.latencyMs as Record<string, unknown> | null | undefined;
  const count = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
  if (
    r.schema !== RESULT_SCHEMA ||
    typeof r.marked !== 'boolean' ||
    typeof r.complete !== 'boolean' ||
    !count(r.requests) ||
    !count(r.before) ||
    !count(r.after) ||
    typeof e !== 'object' ||
    e === null ||
    !count(e.status) ||
    !count(e.aborted) ||
    !count(e.upstream) ||
    !count(e.unanswered)
  )
    return undefined;
  if (l !== null && l !== undefined) {
    if (![l.p50, l.p95, l.p99, l.max].every((v) => num(v) !== undefined)) return undefined;
  }
  return {
    schema: RESULT_SCHEMA,
    marked: r.marked,
    markedAt: num(r.markedAt) ?? null,
    windowMs: num(r.windowMs) ?? 0,
    complete: r.complete,
    requests: r.requests,
    before: r.before,
    after: r.after,
    errors: { status: e.status, aborted: e.aborted, upstream: e.upstream, unanswered: e.unanswered },
    statuses: (typeof r.statuses === 'object' && r.statuses !== null ? r.statuses : {}) as Record<string, number>,
    latencyMs: l ? { p50: l.p50 as number, p95: l.p95 as number, p99: l.p99 as number, max: l.max as number } : null,
    loopDelayP99Ms: num(r.loopDelayP99Ms) ?? null,
  };
}

const percent = (fraction: number) => `${round(fraction * 100, 2)} %`;
const errorCount = (p: ProxyResult) => p.errors.status + p.errors.aborted + p.errors.upstream + p.errors.unanswered;

/**
 * `measured` and `limit` as text that tells them apart: a breach must never read "300 ms > 300 ms". The first number
 * of decimals (from `places`) at which the two differ, at most six.
 */
export function distinct(measured: number, limit: number, places: number, unit: string, scale = 1): [string, string] {
  const fmt = (value: number, decimals: number) => `${round(value * scale, decimals)}${unit}`;
  for (let decimals = places; decimals < 6; decimals++)
    if (fmt(measured, decimals) !== fmt(limit, decimals)) return [fmt(measured, decimals), fmt(limit, decimals)];
  return [fmt(measured, 6), fmt(limit, 6)];
}

/** Which line says why a k6 run failed: the last non-empty line of its standard error. */
function lastLine(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return lines.length === 0 ? '' : lines[lines.length - 1].slice(0, 200);
}

/** A budget the measurement broke: which one, and the line a person reads. */
export interface Breach {
  id: 'p95' | 'p99' | 'errorRate';
  detail: string;
}

/** A judged scenario: its report row, and the budgets it broke (the row's `why` says them too). */
export interface Judgement {
  row: ScenarioResult;
  breaches: Breach[];
}

/** What k6's own run says about the generator's health: reasons the load may not have been what was declared. */
function generatorProblems(scenario: LoadScenario, k6: K6Outcome): string[] {
  const unable: string[] = [];
  const summary = extractSummary(k6.stdout);
  if (k6.timedOut) unable.push('k6 did not finish in time and was stopped');
  else if (k6.code !== 0) {
    const why = lastLine(k6.stderr);
    unable.push(`k6 exited ${k6.code === null ? 'abnormally' : `with code ${k6.code}`}${why ? `: ${why}` : ''}`);
  }
  if (summary === undefined) {
    if (!k6.timedOut && k6.code === 0) unable.push('k6 wrote no summary');
    return unable;
  }
  const target = scenario.rate * scenario.durationS;
  const iterations = num(values(summary, 'iterations')?.count);
  // A counter k6 never incremented is absent from its summary: no drop was made.
  const dropped = values(summary, 'dropped') === undefined ? 0 : num(values(summary, 'dropped')?.count);
  if (iterations === undefined) unable.push('k6 reported no iteration count');
  else if (iterations < MIN_ACHIEVED * target)
    unable.push(
      `k6 ran ${iterations} of ${target} iterations (${round(iterations / scenario.durationS, 1)}/s of the ${scenario.rate}/s target): the machine or the script could not produce the load`,
    );
  if (dropped === undefined) unable.push('k6 reported no dropped-iteration count');
  else if (dropped > MAX_DROPPED * target)
    unable.push(
      `k6 dropped ${dropped} of ${target} iterations (${round((dropped / target) * 100, 2)} %): not enough virtual users or CPU`,
    );
  return unable;
}

/** Measures and judges one scenario from what its run left. `secrets` never reach the text. */
export function judgeScenario(scenario: LoadScenario, measurement: Measurement, secrets: string[] = []): Judgement {
  const budgets = effectiveBudgets(scenario.budgets);
  const { proxy, k6 } = measurement;
  const unable: string[] = [];
  const breaches: Breach[] = [];
  const generator = generatorProblems(scenario, k6);

  let row: Pick<ScenarioResult, 'achievedRate' | 'requests' | 'p50Ms' | 'p95Ms' | 'p99Ms' | 'maxMs' | 'errorRate'> = {
    achievedRate: null,
    requests: null,
    p50Ms: null,
    p95Ms: null,
    p99Ms: null,
    maxMs: null,
    errorRate: null,
  };

  if (proxy === undefined) {
    unable.push(
      `the measuring proxy left no result${measurement.proxyProblem ? ` (${measurement.proxyProblem})` : ''}`,
    );
    unable.push(...generator);
  } else if (!proxy.marked) {
    unable.push(
      generator.length > 0
        ? `the load generator never reached the measured window: ${generator.join('; ')}`
        : 'the load generator never reached the measured window (no start marker arrived)',
    );
  } else {
    const expected = Math.floor(MIN_ACHIEVED * scenario.rate * scenario.durationS);
    const total = errorCount(proxy);
    const errorRate = proxy.requests === 0 ? undefined : total / proxy.requests;
    const latency = proxy.requests === 0 ? null : proxy.latencyMs;
    row = {
      achievedRate: round(proxy.requests / scenario.durationS, 2),
      requests: proxy.requests,
      p50Ms: latency ? round(latency.p50, 3) : null,
      p95Ms: latency ? round(latency.p95, 3) : null,
      p99Ms: latency ? round(latency.p99, 3) : null,
      maxMs: latency ? round(latency.max, 3) : null,
      errorRate: errorRate === undefined ? null : round(errorRate, 4),
    };
    if (proxy.requests === 0) unable.push('no request reached the app: nothing was measured');
    else if (proxy.requests < expected)
      unable.push(
        `the app received ${proxy.requests} requests in the window against at least ${expected} expected at ${scenario.rate}/s for ${scenario.durationS}s: the machine or the script could not produce the load`,
      );
    if (!proxy.complete) unable.push('the measured window was cut short: the run was stopped before it ended');
    if (proxy.loopDelayP99Ms !== null && proxy.loopDelayP99Ms > MAX_PROXY_LAG_MS)
      unable.push(
        `the measuring proxy was saturated (its event loop lagged ${round(proxy.loopDelayP99Ms, 1)} ms at p99): its latencies include its own delay`,
      );
    unable.push(...generator);

    if (proxy.requests > 0) {
      const limit = (
        id: Breach['id'],
        label: string,
        max: number | undefined,
        measured: number | undefined,
        places: number,
        unit: string,
        scale: number,
        extra = '',
      ) => {
        if (max === undefined) return;
        if (measured === undefined) {
          unable.push(`${label} was not measured`);
          return;
        }
        if (measured > max) {
          const [m, l] = distinct(measured, max, places, unit, scale);
          breaches.push({ id, detail: `${scenario.name} ${label} ${m} > ${l} at ${scenario.rate}/s${extra}` });
        }
      };
      limit('p95', 'p95', budgets.p95Ms, latency?.p95, 1, ' ms', 1);
      limit('p99', 'p99', budgets.p99Ms, latency?.p99, 1, ' ms', 1);
      const parts = [
        proxy.errors.status > 0 ? `${proxy.errors.status} refused statuses` : '',
        proxy.errors.upstream > 0 ? `${proxy.errors.upstream} connection errors` : '',
        proxy.errors.aborted > 0 ? `${proxy.errors.aborted} given up on` : '',
        proxy.errors.unanswered > 0 ? `${proxy.errors.unanswered} unanswered at the end of the window` : '',
      ].filter((part) => part !== '');
      limit(
        'errorRate',
        'error rate',
        budgets.errorRate,
        errorRate,
        2,
        ' %',
        100,
        parts.length > 0 ? ` (${parts.join(', ')} of ${proxy.requests})` : '',
      );
    }
  }

  const state: ScenarioState = breaches.length > 0 ? 'breach' : unable.length > 0 ? 'inconclusive' : 'pass';
  const why = [
    ...breaches.map((b) => b.detail),
    ...unable.map((reason) => (breaches.length > 0 ? `also: ${reason}` : reason)),
  ].join('; ');
  return {
    row: {
      name: scenario.name,
      rate: scenario.rate,
      ...row,
      durationS: scenario.durationS,
      budgets,
      state,
      ...(why === '' ? {} : { why: redact(why, secrets) }),
    },
    breaches: breaches.map((b) => ({ ...b, detail: redact(b.detail, secrets) })),
  };
}

/** A scenario declared but not run (`--scenario` left it out): inconclusive, so a partial run is never a pass. */
export function notRun(scenario: LoadScenario, reason: string): Judgement {
  const row: ScenarioResult = {
    name: scenario.name,
    rate: scenario.rate,
    achievedRate: null,
    durationS: scenario.durationS,
    requests: null,
    p50Ms: null,
    p95Ms: null,
    p99Ms: null,
    maxMs: null,
    errorRate: null,
    budgets: effectiveBudgets(scenario.budgets),
    state: 'inconclusive',
    why: reason,
  };
  return { row, breaches: [] };
}

export interface Judged {
  verdict: Exclude<CheckVerdict, 'needs-review' | 'not-applicable'>;
  reasons: string[];
  findings: CheckFinding[];
}

/** The findings and the verdict of a set of judged scenarios: each broken budget blocks, each inconclusive one asks. */
export function judgeScenarios(judgements: Judgement[]): Judged {
  const rows = judgements.map((j) => j.row);
  // The worst first: the headline of a report is its first reason.
  const blocks: CheckFinding[] = [];
  const asks: CheckFinding[] = [];
  for (const { row, breaches } of judgements) {
    if (row.state === 'breach')
      for (const breach of breaches)
        blocks.push({ severity: 'block', id: `${row.name}.${breach.id}`, detail: breach.detail });
    else if (row.state === 'inconclusive')
      asks.push({
        severity: 'approve',
        id: `${row.name}.inconclusive`,
        detail: `${row.name}: ${row.why ?? 'the run could not tell'}`,
      });
  }
  const findings = [...blocks, ...asks];
  const reasons = findings.map((f) => f.detail);
  const verdict = rows.some((r) => r.state === 'breach')
    ? 'breach'
    : rows.some((r) => r.state === 'inconclusive')
      ? 'inconclusive'
      : 'pass';
  if (verdict === 'pass')
    for (const row of rows)
      reasons.push(
        `${row.name} held its budgets at ${row.rate}/s for ${row.durationS}s` +
          (row.p95Ms === null ? '' : ` (p95 ${row.p95Ms} ms, error rate ${percent(row.errorRate ?? 0)})`),
      );
  return { verdict, reasons, findings };
}
