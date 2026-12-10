/**
 * The judgement over two measured sides (docs/resources.md): pure and deterministic, so the same samples always give
 * the same verdict. Handle counts are close to deterministic and block when they grow steadily; memory blocks only
 * when it grows steadily; latency and CPU are noisy on a shared runner, so a relative regression asks a person and
 * only an absolute ceiling blocks. A signal that could not be measured is never counted as zero: it asks a person.
 */
import { MIN_ROUNDS } from './budgets.ts';
import type {
  Analyze,
  Budgets,
  ResourceFinding,
  ResourcesVerdict,
  RoundResult,
  SideRun,
  Signal,
  WorkCounts,
  WorkUnit,
} from './types.ts';

/** A handle count leaks steadily when it never falls and rises in at least this share of the rounds. */
export const STEADY_HANDLE_SHARE = 0.6;
/** Idle memory leaks steadily when it rises in at least this share of the rounds. */
export const STEADY_MEMORY_SHARE = 0.8;
/** The memory growth allowed per round is at least this share of the base's warmed-up idle RSS. */
export const LEAK_SHARE_OF_BASE = 0.01;
/** A peak-memory difference smaller than this (MiB) never counts. */
export const MIN_PEAK_DELTA_MIB = 5;
/** An operation needs at least this many calls on a side before its p95 is judged. */
export const MIN_CALLS = 3;
/** A latency change counts only when it shows in at least this share of the rounds both sides served. */
export const CONSISTENT_ROUND_SHARE = 0.6;
/** A CPU difference smaller than this (seconds per round) never counts. */
export const MIN_CPU_DELTA_S = 0.05;

const MIB = 1024 * 1024;

const HANDLES = [
  ['fds', 'open file descriptors'],
  ['tcp', 'TCP connections'],
  ['threads', 'threads'],
] as const;

type Handle = (typeof HANDLES)[number][0];

/** The 95th percentile by nearest rank; null for no values. */
export function p95(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1];
}

/** The middle value (the mean of the two middle ones for an even count); null for no values. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The least-squares slope of a series against its position (x = 0, 1, 2, ...): growth per round. A null value is
 * skipped but keeps its position; fewer than two values give 0.
 */
export function slope(series: ReadonlyArray<number | null>): number {
  const points = series.flatMap((y, x) => (y === null ? [] : [[x, y] as const]));
  if (points.length < 2) return 0;
  const meanX = points.reduce((sum, [x]) => sum + x, 0) / points.length;
  const meanY = points.reduce((sum, [, y]) => sum + y, 0) / points.length;
  const sxy = points.reduce((sum, [x, y]) => sum + (x - meanX) * (y - meanY), 0);
  const sxx = points.reduce((sum, [x]) => sum + (x - meanX) ** 2, 0);
  return sxx === 0 ? 0 : sxy / sxx;
}

function num(value: number, digits: number): string {
  return String(Number(value.toFixed(digits)));
}

const mib = (value: number) => `${num(value, Math.abs(value) >= 100 ? 0 : 1)} MiB`;
const ms = (value: number) => `${num(value, Math.abs(value) >= 100 ? 0 : 1)} ms`;
const secs = (value: number) => `${num(value, 2)} s`;
const pct = (value: number) => `${num(value, 0)}%`;
const exact = (value: number) => Number(value.toFixed(3));
const toMib = (bytes: number | null) => (bytes === null ? null : bytes / MIB);
const nonNull = <T>(values: ReadonlyArray<T | null>): T[] => values.filter((v): v is T => v !== null);

/** The tests a round actually executed: selected minus skipped. */
const executed = (round: RoundResult) => round.tests.total - (round.tests.skipped ?? 0);
const skipped = (round: RoundResult) => round.tests.skipped ?? 0;
const tests = (n: number) => `${n} ${n === 1 ? 'test' : 'tests'}`;

function measured(side: SideRun): RoundResult[] {
  return side.rounds.filter((r) => r.round >= 1).sort((a, b) => a.round - b.round);
}

/** How many consecutive steps of a series strictly rise. */
function rises(series: readonly number[]): number {
  return series.slice(1).filter((value, i) => value > series[i]).length;
}

// ---------------------------------------------------------------------------------------------------------------
// The workload itself: did both sides do the same, complete work?
// ---------------------------------------------------------------------------------------------------------------

const SIDE_WORDS = { base: 'the base', head: 'the change' } as const;

function inconclusive(detail: string, numbers: Partial<ResourceFinding> = {}): ResourceFinding {
  return { signal: 'workload', kind: 'inconclusive', severity: 'approve', detail, ...numbers };
}

/** " (and in 2 more)" after the first of several rounds. */
function andMore(rounds: RoundResult[]): string {
  return rounds.length > 1 ? ` (and in ${rounds.length - 1} more)` : '';
}

/**
 * Fewer measured rounds than the budget asks for: an interrupted or timed-out run is never judged as complete. Below
 * MIN_ROUNDS on the base the change is judged on its own; below it on the change only its ceilings are checked.
 */
function shortRun(base: RoundResult[], head: RoundResult[], budgets: Budgets): ResourceFinding[] {
  const wanted = Math.max(budgets.workload.rounds, MIN_ROUNDS);
  if (base.length >= wanted && head.length >= wanted) return [];
  const consequence =
    head.length < MIN_ROUNDS
      ? `with fewer than ${MIN_ROUNDS} on the change only its absolute ceilings were checked`
      : base.length < MIN_ROUNDS
        ? `with fewer than ${MIN_ROUNDS} on the base the change was judged on its own (ceilings and its own growth)`
        : 'a run that stopped early is never judged as complete';
  return [
    inconclusive(
      `only ${head.length} measured rounds ran on the change and ${base.length} on the base, fewer than the ` +
        `${wanted} asked for; ${consequence}`,
      { base: base.length, head: head.length, limit: wanted },
    ),
  ];
}

/**
 * Both sides run the same tests, which are deterministic, so every operation either side called in a round the other
 * must call exactly as often in that round, however rarely (a single cleanup call that one side skips changes what
 * the app holds afterwards). Otherwise the two did not do the same work (a code path the change skips, repeats or
 * newly answers without an error), and a person looks before the comparison of different work is trusted. MIN_CALLS
 * applies only to comparing latency.
 */
function callParity(base: RoundResult[], head: RoundResult[]): ResourceFinding[] {
  const baseByRound = new Map(base.map((r) => [r.round, r]));
  const differ: Array<{ round: number; operation: string; base: number; head: number }> = [];
  for (const round of head) {
    const other = baseByRound.get(round.round);
    if (!other) continue;
    const ops = new Set([...Object.keys(other.latencies), ...Object.keys(round.latencies)]);
    for (const operation of [...ops].sort()) {
      const baseCalls = other.latencies[operation]?.length ?? 0;
      const headCalls = round.latencies[operation]?.length ?? 0;
      if (headCalls !== baseCalls) {
        differ.push({ round: round.round, operation, base: baseCalls, head: headCalls });
      }
    }
  }
  if (differ.length === 0) return [];
  const [first] = differ;
  const more = differ.length > 1 ? ` (and ${differ.length - 1} more)` : '';
  return [
    inconclusive(
      `${first.operation} was called ${first.base} ${first.base === 1 ? 'time' : 'times'} on the base but ${first.head} on the change in round ` +
        `${first.round}${more}: the two sides did not do the same work`,
      { operation: first.operation, base: first.base, head: first.head },
    ),
  ];
}

function workloadFindings(base: RoundResult[], head: RoundResult[], budgets: Budgets): ResourceFinding[] {
  const found = shortRun(base, head, budgets);
  for (const [side, rounds] of [
    ['head', head],
    ['base', base],
  ] as const) {
    const empty = rounds.filter((r) => executed(r) === 0);
    if (empty.length > 0) {
      found.push(
        inconclusive(
          `no test ran in round ${empty[0].round} on ${SIDE_WORDS[side]}${andMore(empty)}: the workload measured nothing`,
        ),
      );
    }
  }
  const baseByRound = new Map(base.map((r) => [r.round, r]));
  const pairs = head.flatMap((r) => {
    const other = baseByRound.get(r.round);
    return other ? [[other, r] as const] : [];
  });
  const differ = pairs.filter(([b, h]) => executed(b) !== executed(h));
  if (differ.length > 0) {
    const [[b, h]] = differ;
    found.push(
      inconclusive(
        `round ${h.round} executed ${tests(executed(h))} on the change but ${executed(b)} on the base` +
          `${differ.length > 1 ? ` (and in ${differ.length - 1} more)` : ''}, so the two sides did not do the same work`,
        { base: executed(b), head: executed(h) },
      ),
    );
  }
  const moreSkipped = pairs.filter(([b, h]) => skipped(h) > skipped(b));
  if (moreSkipped.length > 0) {
    const [[b, h]] = moreSkipped;
    const extra = skipped(h) - skipped(b);
    const where = `in round ${h.round}${moreSkipped.length > 1 ? ` (and in ${moreSkipped.length - 1} more)` : ''}`;
    found.push(
      inconclusive(
        skipped(b) === 0
          ? `${tests(extra)} ${extra === 1 ? 'was' : 'were'} skipped on the change but not on the base ${where}`
          : `${extra} more ${extra === 1 ? 'test was' : 'tests were'} skipped on the change than on the base ${where}`,
        { base: skipped(b), head: skipped(h) },
      ),
    );
  }
  found.push(...callParity(base, head));
  const failed = head.filter((r) => r.tests.failed > 0);
  if (failed.length > 0) {
    const [first] = failed;
    found.push(
      inconclusive(
        `the change's own workload failed in round ${first.round}: ${first.tests.failed} of ${first.tests.total} ` +
          `tests${andMore(failed)}, so its measurements cannot be trusted`,
      ),
    );
  }
  const baseFailed = Math.max(0, ...base.map((r) => r.tests.failed));
  if (baseFailed > 0) {
    found.push({
      signal: 'workload',
      kind: 'context',
      severity: 'note',
      detail:
        `${baseFailed} ${baseFailed === 1 ? 'test fails' : 'tests fail'} on the base code (behaviour the change ` +
        `adds); the two sides are compared where both served`,
    });
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// Handles: fds, TCP connections, threads. A null base means there is no base to compare with (too few rounds):
// the change is judged on its own, as if the base had not grown.
// ---------------------------------------------------------------------------------------------------------------

/** [start, idle after each round] with unmeasured rounds left out; null when the side could not be measured. */
function handleSeries(side: SideRun, rounds: RoundResult[], handle: Handle): number[] | null {
  const start = side.start[handle];
  const idle = nonNull(rounds.map((r) => r.idle[handle]));
  return start === null || idle.length === 0 ? null : [start, ...idle];
}

function steadyHandles(series: readonly number[]): boolean {
  const steps = series.length - 1;
  const neverFalls = series.slice(1).every((value, i) => value >= series[i]);
  return neverFalls && rises(series) >= Math.ceil(STEADY_HANDLE_SHARE * steps);
}

function handleFindings(
  handle: Handle,
  label: string,
  base: SideRun | null,
  head: SideRun,
  budgets: Budgets,
): ResourceFinding[] {
  const tolerance = budgets.handles.tolerance;
  const headSeries = handleSeries(head, measured(head), handle);
  if (!headSeries) {
    return [
      {
        signal: handle,
        kind: 'unmeasured',
        severity: 'approve',
        detail: `the change's ${label} could not be measured (probe: ${head.probe}), so a leak cannot be ruled out`,
        head: null,
      },
    ];
  }
  const found: ResourceFinding[] = [];
  const baseSeries = base ? handleSeries(base, measured(base), handle) : null;
  if (base && !baseSeries) {
    found.push({
      signal: handle,
      kind: 'unmeasured',
      severity: 'note',
      detail: `the base's ${label} could not be measured (probe: ${base.probe}), so the change's growth is judged on its own`,
      base: null,
    });
  }
  const rounds = headSeries.length - 1;
  const headGrowth = headSeries[rounds] - headSeries[0];
  const baseGrowth = baseSeries ? baseSeries[baseSeries.length - 1] - baseSeries[0] : 0;
  const numbers = { base: base ? baseGrowth : null, head: headGrowth, limit: tolerance };
  const grew = `${label} grew by ${headGrowth} over ${rounds} rounds`;
  const baseSays = base ? `; the base grew by ${baseGrowth}` : '';
  if (headGrowth > tolerance && headGrowth - Math.max(baseGrowth, 0) > tolerance) {
    found.push(
      steadyHandles(headSeries)
        ? {
            signal: handle,
            kind: 'leak',
            severity: 'block',
            detail: `${grew} (${num(headGrowth / rounds, 1)} per round) and did not return to idle${baseSays}`,
            ...numbers,
          }
        : {
            signal: handle,
            kind: 'leak',
            severity: 'approve',
            detail: `${grew} but not steadily (${headSeries.join(', ')})${baseSays}`,
            ...numbers,
          },
    );
  } else if (headGrowth > tolerance) {
    // A base that leaks as much does not excuse the change: the leak is still there, so a person confirms it.
    found.push({
      signal: handle,
      kind: 'pre-existing',
      severity: 'approve',
      detail:
        `${grew} on the change and by ${baseGrowth} on the base: both leak, the leak must still be fixed, and a ` +
        `person must confirm the base really had it`,
      ...numbers,
    });
  } else if (baseGrowth > tolerance) {
    found.push({
      signal: handle,
      kind: 'improvement',
      severity: 'note',
      detail: `${label} grew by ${baseGrowth} on the base but only by ${headGrowth} on the change`,
      ...numbers,
    });
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// Memory: idle growth per round, and the peak. A null base: the change is judged on its own.
// ---------------------------------------------------------------------------------------------------------------

/** Idle RSS in MiB: [start, after each round], null where unmeasured; null when the side could not be measured. */
function rssSeries(side: SideRun, rounds: RoundResult[]): Array<number | null> | null {
  const series = [toMib(side.start.rssBytes), ...rounds.map((r) => toMib(r.idle.rssBytes))];
  return series[0] === null || series.slice(1).every((v) => v === null) ? null : series;
}

function memoryLeakFindings(base: SideRun | null, head: SideRun, budgets: Budgets): ResourceFinding[] {
  const headSeries = rssSeries(head, measured(head));
  if (!headSeries) {
    return [
      {
        signal: 'memory',
        kind: 'unmeasured',
        severity: 'approve',
        detail: `the change's idle memory could not be measured (probe: ${head.probe}), so a leak cannot be ruled out`,
        head: null,
      },
    ];
  }
  const found: ResourceFinding[] = [];
  const baseSeries = base ? rssSeries(base, measured(base)) : null;
  if (base && !baseSeries) {
    found.push({
      signal: 'memory',
      kind: 'unmeasured',
      severity: 'note',
      detail: `the base's idle memory could not be measured (probe: ${base.probe}), so the change's growth is judged on its own`,
      base: null,
    });
  }
  const baseStart = baseSeries?.[0] ?? null;
  const allowed = Math.max(budgets.memory.leakMbPerRound, baseStart === null ? 0 : LEAK_SHARE_OF_BASE * baseStart);
  const headSlope = slope(headSeries);
  const baseSlope = baseSeries ? slope(baseSeries) : 0;
  const numbers = { base: base ? exact(baseSlope) : null, head: exact(headSlope), limit: exact(allowed) };
  const values = nonNull(headSeries);
  const rounds = headSeries.length - 1;
  const grew =
    `idle memory grew by ${mib(headSlope)} per round over ${rounds} rounds ` +
    `(${mib(values[0])} to ${mib(values[values.length - 1])})`;
  if (headSlope - Math.max(baseSlope, 0) > allowed) {
    const steady = rises(values) >= STEADY_MEMORY_SHARE * (values.length - 1);
    const against = `${base ? `the base grew by ${mib(baseSlope)} per round and ` : ''}${mib(allowed)} per round is allowed`;
    found.push(
      steady
        ? {
            signal: 'memory',
            kind: 'leak',
            severity: 'block',
            detail: `${grew} and did not return; ${against}`,
            ...numbers,
          }
        : {
            signal: 'memory',
            kind: 'leak',
            severity: 'approve',
            detail: `${grew} but not steadily; ${against}`,
            ...numbers,
          },
    );
  } else if (headSlope > allowed) {
    found.push({
      signal: 'memory',
      kind: 'pre-existing',
      severity: 'approve',
      detail:
        `${grew} on the change and by ${mib(baseSlope)} per round on the base: both leak (${mib(allowed)} per round ` +
        `is allowed), the leak must still be fixed, and a person must confirm the base really had it`,
      ...numbers,
    });
  } else if (baseSlope > allowed) {
    found.push({
      signal: 'memory',
      kind: 'improvement',
      severity: 'note',
      detail:
        `idle memory grew by ${mib(baseSlope)} per round on the base but only by ${mib(headSlope)} per round ` +
        `on the change`,
      ...numbers,
    });
  }
  return found;
}

function peakOf(rounds: RoundResult[]): number | null {
  const peak = median(nonNull(rounds.map((r) => r.peakRssBytes)));
  return peak === null ? null : peak / MIB;
}

function peakFindings(base: SideRun | null, head: SideRun, budgets: Budgets): ResourceFinding[] {
  const headPeak = peakOf(measured(head));
  if (headPeak === null) {
    return [
      {
        signal: 'memory',
        kind: 'unmeasured',
        severity: 'approve',
        detail: `the change's peak memory could not be measured (probe: ${head.probe}), so it cannot be judged`,
        head: null,
      },
    ];
  }
  const found: ResourceFinding[] = [];
  const basePeak = base ? peakOf(measured(base)) : null;
  const baseSays = !base ? '' : basePeak === null ? ' (the base was not measured)' : ` (the base: ${mib(basePeak)})`;
  const { peakMb, regressPct } = budgets.memory;
  if (peakMb !== undefined && headPeak > peakMb) {
    found.push({
      signal: 'memory',
      kind: 'ceiling',
      severity: 'block',
      detail: `peak memory reached ${mib(headPeak)}, above the ceiling of ${mib(peakMb)}${baseSays}`,
      base: basePeak === null ? null : exact(basePeak),
      head: exact(headPeak),
      limit: peakMb,
    });
  }
  if (basePeak === null) return found;
  const numbers = { base: exact(basePeak), head: exact(headPeak), limit: regressPct };
  const change = ((headPeak - basePeak) / basePeak) * 100;
  if (headPeak > basePeak * (1 + regressPct / 100) && headPeak - basePeak >= MIN_PEAK_DELTA_MIB) {
    found.push({
      signal: 'memory',
      kind: 'regression',
      severity: 'approve',
      detail:
        `peak memory rose from ${mib(basePeak)} to ${mib(headPeak)} (+${pct(change)}), ` +
        `more than the ${pct(regressPct)} allowed`,
      ...numbers,
    });
  } else if (headPeak < basePeak * (1 - regressPct / 100)) {
    found.push({
      signal: 'memory',
      kind: 'improvement',
      severity: 'note',
      detail: `peak memory fell from ${mib(basePeak)} to ${mib(headPeak)} (${pct(change)})`,
      ...numbers,
    });
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// Latency, per operation. A null base: ceilings only.
// ---------------------------------------------------------------------------------------------------------------

interface OperationLatency {
  /** p95 per round number, for the rounds that called the operation. */
  perRound: Map<number, number>;
  /** The median of the rounds' p95s; null when no round called it. */
  value: number | null;
  calls: number;
}

/** A round's per-operation samples: durations (latency) or response sizes (bytes). */
type Samples = (round: RoundResult) => Record<string, number[]> | undefined;
const durations: Samples = (round) => round.latencies;
const sizes: Samples = (round) => round.sizes;

function operationLatency(rounds: RoundResult[], op: string, pick: Samples = durations): OperationLatency {
  const perRound = new Map<number, number>();
  let calls = 0;
  for (const round of rounds) {
    const samples = pick(round)?.[op] ?? [];
    calls += samples.length;
    const value = p95(samples);
    if (value !== null) perRound.set(round.round, value);
  }
  return { perRound, value: median([...perRound.values()]), calls };
}

/** Rounds both sides served, and how many of them `worse` holds for. */
function paired(base: OperationLatency, head: OperationLatency, worse: (h: number, b: number) => boolean) {
  const pairs = [...head.perRound].filter(([round]) => base.perRound.has(round));
  const agree = pairs.filter(([round, h]) => worse(h, base.perRound.get(round) as number)).length;
  return {
    pairs: pairs.length,
    agree,
    consistent: pairs.length > 0 && agree >= Math.ceil(CONSISTENT_ROUND_SHARE * pairs.length),
  };
}

const callCount = (rounds: RoundResult[]) =>
  rounds.reduce((sum, r) => sum + Object.values(r.latencies).reduce((n, samples) => n + samples.length, 0), 0);

function latencyUnmeasured(detail: string, operation?: string): ResourceFinding {
  return { signal: 'latency', kind: 'unmeasured', severity: 'approve', ...(operation ? { operation } : {}), detail };
}

/**
 * Whether response times were measured at all: no call recorded on the change (or, when comparing, on the base) is a
 * blind spot.
 */
function latencyRecorded(base: SideRun | null, head: SideRun): ResourceFinding[] {
  if (callCount(measured(head)) === 0) {
    return [
      latencyUnmeasured(
        "no call was recorded through vgate's HTTP client on the change, so response times were not measured",
      ),
    ];
  }
  if (base && callCount(measured(base)) === 0) {
    return [
      latencyUnmeasured(
        "no call was recorded through vgate's HTTP client on the base, so the change's response times could not be compared",
      ),
    ];
  }
  return [];
}

/**
 * An operation the budgets hold to its own ceiling that no phase of the change called often enough to judge (the
 * comparison, or the change's own new tests: `runs`) is a ceiling never checked.
 */
function ceilingsChecked(runs: SideRun[], budgets: Budgets): ResourceFinding[] {
  const found: ResourceFinding[] = [];
  const named = Object.entries(budgets.latency.operations ?? {}).sort(([a], [b]) => a.localeCompare(b));
  for (const [operation, { p95Ms }] of named) {
    const calls = runs.map((run) => operationLatency(measured(run), operation).calls);
    if (calls.some((n) => n >= MIN_CALLS)) continue;
    const most = Math.max(0, ...calls);
    found.push(
      latencyUnmeasured(
        most === 0
          ? `the budgets hold ${operation} to ${ms(p95Ms)} but the change never called it through vgate's HTTP ` +
              `client, so its ceiling was not checked`
          : `the budgets hold ${operation} to ${ms(p95Ms)} but the change called it only ${most} ` +
              `${most === 1 ? 'time' : 'times'} in a run, fewer than the ${MIN_CALLS} needed to check its ceiling`,
        operation,
      ),
    );
  }
  return found;
}

function latencyFindings(base: SideRun | null, head: SideRun, budgets: Budgets): ResourceFinding[] {
  const baseRounds = base ? measured(base) : [];
  const headRounds = measured(head);
  const ops = [...new Set([...baseRounds, ...headRounds].flatMap((r) => Object.keys(r.latencies)))].sort();
  const { regressPct, minDeltaMs } = budgets.latency;
  const found: ResourceFinding[] = [];
  for (const operation of ops) {
    const b = operationLatency(baseRounds, operation);
    const h = operationLatency(headRounds, operation);
    if (h.value === null || h.calls < MIN_CALLS) continue;
    const limit = budgets.latency.operations?.[operation]?.p95Ms ?? budgets.latency.p95Ms;
    if (limit !== undefined && h.value > limit) {
      const baseSays = !base ? '' : b.value === null ? ' (the base does not serve it)' : ` (the base: ${ms(b.value)})`;
      found.push({
        signal: 'latency',
        kind: 'ceiling',
        severity: 'block',
        operation,
        detail: `${operation} answered in ${ms(h.value)} at p95, above its ceiling of ${ms(limit)}${baseSays}`,
        base: b.value === null ? null : exact(b.value),
        head: exact(h.value),
        limit,
      });
    }
    if (b.value === null || b.calls < MIN_CALLS) continue;
    const numbers = { base: exact(b.value), head: exact(h.value), limit: regressPct };
    const change = ((h.value - b.value) / b.value) * 100;
    const slower = paired(b, h, (hv, bv) => hv > bv);
    const faster = paired(b, h, (hv, bv) => hv < bv);
    if (h.value > b.value * (1 + regressPct / 100) && h.value - b.value >= minDeltaMs && slower.consistent) {
      found.push({
        signal: 'latency',
        kind: 'regression',
        severity: 'approve',
        operation,
        detail:
          `${operation} got slower at p95, from ${ms(b.value)} to ${ms(h.value)} (+${pct(change)}), ` +
          `in ${slower.agree} of ${slower.pairs} rounds; ${pct(regressPct)} is allowed`,
        ...numbers,
      });
    } else if (h.value < b.value * (1 - regressPct / 100) && b.value - h.value >= minDeltaMs && faster.consistent) {
      found.push({
        signal: 'latency',
        kind: 'improvement',
        severity: 'note',
        operation,
        detail:
          `${operation} got faster at p95, from ${ms(b.value)} to ${ms(h.value)} (${pct(change)}), ` +
          `in ${faster.agree} of ${faster.pairs} rounds`,
        ...numbers,
      });
    }
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// Response size, per operation: the same shape as latency, on bytes. A null base: ceilings only.
// ---------------------------------------------------------------------------------------------------------------

const KIB = 1024;
const size = (bytes: number) =>
  bytes >= KIB * KIB
    ? `${num(bytes / (KIB * KIB), 2)} MiB`
    : bytes >= KIB
      ? `${num(bytes / KIB, 1)} KiB`
      : `${num(bytes, 0)} B`;

function bytesFindings(base: SideRun | null, head: SideRun, budgets: Budgets): ResourceFinding[] {
  const baseRounds = base ? measured(base) : [];
  const headRounds = measured(head);
  const ops = [...new Set([...baseRounds, ...headRounds].flatMap((r) => Object.keys(r.sizes ?? {})))].sort();
  const { regressPct, minDelta } = budgets.bytes;
  const found: ResourceFinding[] = [];
  for (const operation of ops) {
    const b = operationLatency(baseRounds, operation, sizes);
    const h = operationLatency(headRounds, operation, sizes);
    if (h.value === null || h.calls < MIN_CALLS) continue;
    const limit = budgets.bytes.operations?.[operation]?.p95Bytes;
    if (limit !== undefined && h.value > limit) {
      const baseSays = !base
        ? ''
        : b.value === null
          ? ' (the base does not serve it)'
          : ` (the base: ${size(b.value)})`;
      found.push({
        signal: 'bytes',
        kind: 'ceiling',
        severity: 'block',
        operation,
        detail: `${operation} answered with ${size(h.value)} at p95, above its ceiling of ${size(limit)}${baseSays}`,
        base: b.value === null ? null : exact(b.value),
        head: exact(h.value),
        limit,
      });
    }
    if (b.value === null || b.calls < MIN_CALLS) continue;
    const numbers = { base: exact(b.value), head: exact(h.value), limit: regressPct };
    const change = b.value === 0 ? 0 : ((h.value - b.value) / b.value) * 100;
    const bigger = paired(b, h, (hv, bv) => hv > bv);
    const smaller = paired(b, h, (hv, bv) => hv < bv);
    if (h.value > b.value * (1 + regressPct / 100) && h.value - b.value >= minDelta && bigger.consistent) {
      found.push({
        signal: 'bytes',
        kind: 'regression',
        severity: 'approve',
        operation,
        detail:
          `${operation} answers with more data at p95, from ${size(b.value)} to ${size(h.value)} (+${pct(change)}), ` +
          `in ${bigger.agree} of ${bigger.pairs} rounds; ${pct(regressPct)} is allowed`,
        ...numbers,
      });
    } else if (h.value < b.value * (1 - regressPct / 100) && b.value - h.value >= minDelta && smaller.consistent) {
      found.push({
        signal: 'bytes',
        kind: 'improvement',
        severity: 'note',
        operation,
        detail:
          `${operation} answers with less data at p95, from ${size(b.value)} to ${size(h.value)} (${pct(change)}), ` +
          `in ${smaller.agree} of ${smaller.pairs} rounds`,
        ...numbers,
      });
    }
  }
  return found;
}

/** An operation held to a size ceiling that no phase of the change served often enough to judge is a ceiling never checked. */
function bytesChecked(runs: SideRun[], budgets: Budgets): ResourceFinding[] {
  const found: ResourceFinding[] = [];
  const named = Object.entries(budgets.bytes.operations ?? {}).sort(([a], [b]) => a.localeCompare(b));
  for (const [operation, { p95Bytes }] of named) {
    const calls = runs.map((run) => operationLatency(measured(run), operation, sizes).calls);
    if (calls.some((n) => n >= MIN_CALLS)) continue;
    const most = Math.max(0, ...calls);
    found.push({
      signal: 'bytes',
      kind: 'unmeasured',
      severity: 'approve',
      operation,
      detail:
        most === 0
          ? `the budgets hold ${operation} to ${size(p95Bytes)} but the change never called it through vgate's HTTP client, so its ceiling was not checked`
          : `the budgets hold ${operation} to ${size(p95Bytes)} but the change called it only ${most} ${most === 1 ? 'time' : 'times'} in a run, fewer than the ${MIN_CALLS} needed to check its ceiling`,
    });
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// Work counters: statements the databases ran, calls the stubbed dependencies took. Near-deterministic, so a rise
// every round shows blocks; a rise only some rounds show asks a person. Per round, and per operation or test where
// the tests were snapshotted one by one (attribution `test`).
// ---------------------------------------------------------------------------------------------------------------

type Counter = { signal: 'queries' } | { signal: 'calls'; dependency: string };

const counterValue = (counts: WorkCounts, counter: Counter): number | null | undefined =>
  counter.signal === 'queries' ? counts.queries : counts.calls[counter.dependency];

/** `120 statements`, `1 call`: the counter's noun. */
function noun(counter: Counter, n: number): string {
  if (counter.signal === 'queries') return `${num(n, 1)} ${n === 1 ? 'statement' : 'statements'}`;
  return `${num(n, 1)} ${n === 1 ? 'call' : 'calls'}`;
}

interface CountPair {
  round: number;
  base: number | null | undefined;
  head: number | null | undefined;
}

interface CountVerdict {
  kind: 'regression' | 'improvement' | 'new-dependency';
  block: boolean;
  base: number;
  head: number;
  /** Rounds that moved the same way, and rounds that could be compared. */
  agree: number;
  pairs: number;
  /** Rounds in which a counter could not be read on a side (the series is then never `every round`). */
  unreadable: number;
}

const bothRead = (p: CountPair): p is { round: number; base: number; head: number } =>
  typeof p.base === 'number' && typeof p.head === 'number';

/**
 * Judges one counter's series of paired rounds. A regression is `regressPct` above the base AND at least `minDelta`
 * more; it blocks when EVERY round shows it (counts are deterministic), else a person looks. A dependency the base
 * never called in a measured round is not a regression but a new dependency (context). A fall that most rounds show is
 * an improvement.
 */
function judgeCounts(pairs: CountPair[], regressPct: number, minDelta: number, allowNew: boolean): CountVerdict | null {
  const read = pairs.filter(bothRead);
  if (read.length === 0) return null;
  const up = read.filter((p) => p.head > p.base * (1 + regressPct / 100) && p.head - p.base >= minDelta);
  const down = read.filter((p) => p.head < p.base * (1 - regressPct / 100) && p.base - p.head >= minDelta);
  const base = median(read.map((p) => p.base)) as number;
  const head = median(read.map((p) => p.head)) as number;
  const unreadable = pairs.length - read.length;
  if (up.length > 0) {
    const never = allowNew && read.every((p) => p.base === 0);
    return {
      kind: never ? 'new-dependency' : 'regression',
      block: !never && up.length === pairs.length,
      base,
      head,
      agree: up.length,
      pairs: pairs.length,
      unreadable,
    };
  }
  if (down.length > 0 && down.length >= Math.ceil(CONSISTENT_ROUND_SHARE * read.length))
    return { kind: 'improvement', block: false, base, head, agree: down.length, pairs: pairs.length, unreadable };
  return null;
}

const rounds_ = (n: number) => `${n} ${n === 1 ? 'round' : 'rounds'}`;

function countFinding(
  verdict: CountVerdict,
  counter: Counter,
  what: { per: 'round' | 'operation' | 'test'; label?: string; perCall?: { base: number; head: number } },
  limits: { regressPct: number; minDelta: number },
): ResourceFinding {
  const { kind, block, base, head, agree, pairs } = verdict;
  const subject =
    counter.signal === 'queries'
      ? what.per === 'round'
        ? 'the database'
        : what.per === 'operation'
          ? (what.label as string)
          : `per test: ${JSON.stringify(what.label)}`
      : what.per === 'round'
        ? `calls to ${counter.dependency}`
        : what.per === 'operation'
          ? `${what.label} (calls to ${counter.dependency})`
          : `per test: ${JSON.stringify(what.label)} (calls to ${counter.dependency})`;
  const verb = counter.signal === 'queries' ? 'ran' : 'made';
  const change = base === 0 ? 0 : ((head - base) / base) * 100;
  const where = verdict.unreadable > 0 ? `, ${verdict.unreadable} not readable` : '';
  const spread = `in ${agree} of ${rounds_(pairs)}${where}`;
  const perCall = what.perCall ? `: ${num(what.perCall.head, 1)} per call against ${num(what.perCall.base, 1)}` : '';
  const numbers = {
    signal: counter.signal,
    per: what.per,
    ...(what.per === 'operation' && what.label ? { operation: what.label } : {}),
    ...(counter.signal === 'calls' ? { dependency: counter.dependency } : {}),
    base: exact(base),
    head: exact(head),
    limit: limits.regressPct,
  } as const;
  if (kind === 'new-dependency')
    return {
      ...numbers,
      kind: 'context',
      severity: 'note',
      detail: `the change calls ${counter.signal === 'calls' ? counter.dependency : 'a dependency'}, which the base never called: ${noun(counter, head)} per round${what.per === 'round' ? '' : ` (${subject})`}`,
    };
  if (kind === 'improvement')
    return {
      ...numbers,
      kind: 'improvement',
      severity: 'note',
      detail: `${subject} ${verb} ${noun(counter, head)} per round against the base's ${num(base, 1)} (${pct(change)})${perCall}, ${spread}`,
    };
  return {
    ...numbers,
    kind: 'regression',
    severity: block ? 'block' : 'approve',
    detail:
      `${subject} ${verb} ${noun(counter, head)} per round against the base's ${num(base, 1)} (+${pct(change)})${perCall}, ` +
      `${spread}; ${pct(limits.regressPct)} and at least ${noun(counter, limits.minDelta)} more is allowed` +
      (block ? ': a rise every round is not noise' : ''),
  };
}

/** The measured rounds both sides ran, in round order. */
function pairedRounds(
  base: RoundResult[],
  head: RoundResult[],
): Array<{ round: number; base: RoundResult; head: RoundResult }> {
  const byRound = new Map(base.map((r) => [r.round, r]));
  return head.flatMap((h) => {
    const b = byRound.get(h.round);
    return b ? [{ round: h.round, base: b, head: h }] : [];
  });
}

/** Counters present on a side: queries when any round has a statement counter, every dependency named. */
function counterList(rounds: RoundResult[]): Counter[] {
  const works = rounds.flatMap((r) => (r.work ? [r.work] : []));
  const list: Counter[] = [];
  if (works.some((w) => w.total.queries !== undefined)) list.push({ signal: 'queries' });
  for (const name of [...new Set(works.flatMap((w) => Object.keys(w.total.calls)))].sort())
    list.push({ signal: 'calls', dependency: name });
  return list;
}

const limitsOf = (counter: Counter, budgets: Budgets) =>
  counter.signal === 'queries' ? budgets.queries : budgets.calls;

/** A counter no round of a side could read, as one finding: unmeasured, never zero. */
function unreadFindings(
  side: SideRun,
  rounds: RoundResult[],
  counter: Counter,
  whose: 'change' | 'base',
): ResourceFinding[] {
  const values = rounds.flatMap((r) => (r.work ? [counterValue(r.work.total, counter)] : []));
  if (values.length > 0 && values.some((v) => typeof v === 'number')) return [];
  const problem = rounds.flatMap((r) => r.work?.problems ?? [])[0];
  const what = counter.signal === 'queries' ? 'the statements the database ran' : `the calls to ${counter.dependency}`;
  const detail = `${what} could not be counted on ${whose === 'change' ? 'the change' : 'the base'}${problem ? ` (${problem})` : ` (probe: ${side.probe})`}`;
  return whose === 'change'
    ? [
        {
          signal: counter.signal,
          kind: 'unmeasured',
          severity: 'approve',
          ...(counter.signal === 'calls' ? { dependency: counter.dependency } : {}),
          detail: `${detail}, so extra work cannot be ruled out`,
          head: null,
        },
      ]
    : [
        {
          signal: counter.signal,
          kind: 'unmeasured',
          severity: 'note',
          ...(counter.signal === 'calls' ? { dependency: counter.dependency } : {}),
          detail: `${detail}, so the change's work cannot be compared`,
          base: null,
        },
      ];
}

function workFindings(base: SideRun | null, head: SideRun, budgets: Budgets): ResourceFinding[] {
  const headRounds = measured(head);
  const baseRounds = base ? measured(base) : [];
  const found: ResourceFinding[] = [];
  const unsupported = [...new Set(headRounds.flatMap((r) => r.work?.unsupported ?? []))];
  if (unsupported.length > 0)
    found.push({
      signal: 'queries',
      kind: 'unmeasured',
      severity: 'note',
      detail: `the statements of ${unsupported.join(', ')} are not counted: no work counter is read for that engine`,
    });
  const wanted = counterList(headRounds);
  for (const counter of wanted) {
    const unread = unreadFindings(head, headRounds, counter, 'change');
    if (unread.length > 0) {
      found.push(...unread);
      continue;
    }
    if (!base) continue;
    const baseUnread = unreadFindings(base, baseRounds, counter, 'base');
    if (baseUnread.length > 0 || !counterList(baseRounds).some((c) => JSON.stringify(c) === JSON.stringify(counter))) {
      found.push(...baseUnread);
      continue;
    }
    const limits = limitsOf(counter, budgets);
    const rounds = pairedRounds(baseRounds, headRounds);
    const allowNew = counter.signal === 'calls';
    // Per operation or test, where both sides were snapshotted test by test.
    const attributed = rounds.filter((r) => r.base.work?.attribution === 'test' && r.head.work?.attribution === 'test');
    const unitFindings: ResourceFinding[] = [];
    if (attributed.length > 0) {
      const keys = [...new Set(attributed.flatMap((r) => Object.keys(r.head.work?.units ?? {})))].sort();
      for (const key of keys) {
        const pairs: CountPair[] = attributed.flatMap((r) => {
          const b = r.base.work?.units?.[key];
          const h = r.head.work?.units?.[key];
          return b && h
            ? [{ round: r.round, base: counterValue(b.counts, counter), head: counterValue(h.counts, counter) }]
            : [];
        });
        const verdict = judgeCounts(pairs, limits.regressPct, limits.minDelta, allowNew);
        if (!verdict) continue;
        const sample = attributed.map((r) => r.head.work?.units?.[key]).find((u): u is WorkUnit => u !== undefined);
        const baseSample = attributed.map((r) => r.base.work?.units?.[key]).find((u): u is WorkUnit => u !== undefined);
        const calls = sample && baseSample && sample.operation && sample.httpCalls > 0 && baseSample.httpCalls > 0;
        unitFindings.push(
          countFinding(
            verdict,
            counter,
            {
              per: sample?.operation ? 'operation' : 'test',
              label: sample?.operation ? key : key.replace(/^test: /, ''),
              ...(calls
                ? {
                    perCall: {
                      base: verdict.base / baseSample.httpCalls,
                      head: verdict.head / sample.httpCalls,
                    },
                  }
                : {}),
            },
            limits,
          ),
        );
      }
    }
    found.push(...unitFindings);
    // The whole round, unless a unit already told which operation or test it is (then it would be said twice).
    const total = judgeCounts(
      rounds.map((r) => ({
        round: r.round,
        base: r.base.work ? counterValue(r.base.work.total, counter) : null,
        head: r.head.work ? counterValue(r.head.work.total, counter) : null,
      })),
      limits.regressPct,
      limits.minDelta,
      allowNew,
    );
    if (total) {
      const wholeRound = countFinding(total, counter, { per: 'round' }, limits);
      if (!unitFindings.some((f) => f.kind === wholeRound.kind)) found.push(wholeRound);
    }
  }
  return found;
}

/** One operation's statements per call: the median over the rounds of its unit's statements / its HTTP calls. */
function perCallOf(rounds: RoundResult[], operation: string): number | null {
  const values = rounds.flatMap((r) => {
    const unit = r.work?.units?.[operation];
    return unit?.operation && unit.httpCalls > 0 && typeof unit.counts.queries === 'number'
      ? [unit.counts.queries / unit.httpCalls]
      : [];
  });
  return median(values);
}

/** `queries.operations.<op>.perCall`: statements per call of an operation above it blocks. Needs test attribution. */
function queryCeilings(side: SideRun, budgets: Budgets): ResourceFinding[] {
  const found: ResourceFinding[] = [];
  const rounds = measured(side);
  for (const [operation, { perCall }] of Object.entries(budgets.queries.operations ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const value = perCallOf(rounds, operation);
    if (value === null || value <= perCall) continue;
    found.push({
      signal: 'queries',
      kind: 'ceiling',
      severity: 'block',
      per: 'operation',
      operation,
      detail: `${operation} ran ${num(value, 1)} statements per call, above its ceiling of ${num(perCall, 1)}`,
      head: exact(value),
      limit: perCall,
    });
  }
  return found;
}

/** A per-call ceiling no phase could attribute to the operation is a ceiling never checked. */
function queriesChecked(runs: SideRun[], budgets: Budgets): ResourceFinding[] {
  const found: ResourceFinding[] = [];
  for (const [operation, { perCall }] of Object.entries(budgets.queries.operations ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (runs.some((run) => perCallOf(measured(run), operation) !== null)) continue;
    found.push({
      signal: 'queries',
      kind: 'unmeasured',
      severity: 'approve',
      per: 'operation',
      operation,
      detail:
        `the budgets hold ${operation} to ${num(perCall, 1)} statements per call but no test of the change exercised only ` +
        `that operation (or the statements could not be counted test by test), so its ceiling was not checked`,
    });
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------
// CPU: relative only, so a null base judges nothing but whether the change was measured.
// ---------------------------------------------------------------------------------------------------------------

function cpuFindings(base: SideRun | null, head: SideRun, budgets: Budgets): ResourceFinding[] {
  const headCpu = median(nonNull(measured(head).map((r) => r.cpuSeconds)));
  if (headCpu === null) {
    return [
      {
        signal: 'cpu',
        kind: 'unmeasured',
        severity: 'approve',
        detail: `the change's CPU time could not be measured (probe: ${head.probe}), so it cannot be compared`,
        head: null,
      },
    ];
  }
  if (!base) return [];
  const baseCpu = median(nonNull(measured(base).map((r) => r.cpuSeconds)));
  if (baseCpu === null) {
    return [
      {
        signal: 'cpu',
        kind: 'unmeasured',
        severity: 'note',
        detail: `the base's CPU time could not be measured (probe: ${base.probe}), so the change's cannot be compared`,
        base: null,
        head: exact(headCpu),
      },
    ];
  }
  const { regressPct } = budgets.cpu;
  const numbers = { base: exact(baseCpu), head: exact(headCpu), limit: regressPct };
  const change = baseCpu === 0 ? 0 : ((headCpu - baseCpu) / baseCpu) * 100;
  if (headCpu > baseCpu * (1 + regressPct / 100) && headCpu - baseCpu >= MIN_CPU_DELTA_S) {
    return [
      {
        signal: 'cpu',
        kind: 'regression',
        severity: 'approve',
        detail:
          `the app used ${secs(headCpu)} of CPU per round against the base's ${secs(baseCpu)} ` +
          `(+${pct(change)}), more than the ${pct(regressPct)} allowed`,
        ...numbers,
      },
    ];
  }
  if (headCpu < baseCpu * (1 - regressPct / 100) && baseCpu - headCpu >= MIN_CPU_DELTA_S) {
    return [
      {
        signal: 'cpu',
        kind: 'improvement',
        severity: 'note',
        detail: `the app used ${secs(headCpu)} of CPU per round against the base's ${secs(baseCpu)} (${pct(change)})`,
        ...numbers,
      },
    ];
  }
  return [];
}

// ---------------------------------------------------------------------------------------------------------------
// The verdict.
// ---------------------------------------------------------------------------------------------------------------

const KIND_WORDS: Record<ResourceFinding['kind'], [string, string]> = {
  leak: ['leak', 'leaks'],
  ceiling: ['ceiling exceeded', 'ceilings exceeded'],
  regression: ['regression', 'regressions'],
  'pre-existing': ['leak the base shares', 'leaks the base shares'],
  improvement: ['improvement', 'improvements'],
  unmeasured: ['unmeasured signal', 'unmeasured signals'],
  inconclusive: ['reason the run cannot tell', 'reasons the run cannot tell'],
  context: ['note', 'notes'],
};

/** "1 leak (fds), 2 regressions (latency, cpu)": findings counted by kind, in the order they were found. */
function tally(findings: ResourceFinding[]): string {
  const kinds = [...new Set(findings.map((f) => f.kind))];
  return kinds
    .map((kind) => {
      const of = findings.filter((f) => f.kind === kind);
      const signals = [...new Set(of.map((f) => f.signal))] as Signal[];
      const [one, many] = KIND_WORDS[kind];
      return `${of.length} ${of.length === 1 ? one : many} (${signals.join(', ')})`;
    })
    .join(', ');
}

function verdictOf(findings: ResourceFinding[]): Exclude<ResourcesVerdict, 'not-applicable'> {
  if (findings.some((f) => f.severity === 'block')) return 'breach';
  const approve = findings.filter((f) => f.severity === 'approve');
  if (approve.length === 0) return 'pass';
  return approve.some((f) => f.kind === 'inconclusive') ? 'inconclusive' : 'regressed';
}

function headline(verdict: ResourcesVerdict, block: ResourceFinding[], approve: ResourceFinding[]): string {
  if (verdict === 'pass') return 'pass: nothing leaks, exceeds a ceiling or regresses against the base';
  if (verdict === 'breach') {
    return `breach: ${tally(block)}${approve.length > 0 ? `; a person must also look at ${tally(approve)}` : ''}`;
  }
  return `${verdict}: ${tally(approve)}`;
}

function judge(findings: ResourceFinding[]): ReturnType<Analyze> {
  const verdict = verdictOf(findings);
  const block = findings.filter((f) => f.severity === 'block');
  const approve = findings.filter((f) => f.severity === 'approve');
  return {
    verdict,
    findings,
    reasons: [headline(verdict, block, approve), ...block.map((f) => f.detail), ...approve.map((f) => f.detail)],
  };
}

/**
 * Judges the change's side against the base's under `budgets`, both driven by the merge base's own tests. A run with
 * too few rounds is inconclusive but never a blind spot: with fewer than MIN_ROUNDS on the base the change is judged
 * on its own (its ceilings, and its own growth as if the base had not grown); with fewer on the change, its ceilings
 * on whatever rounds it has. `extra`, the change-only phase, counts toward whether an operation's own ceiling was
 * ever checked; analyzeExtra judges it. Notes (an improvement, a fact behind the numbers) are findings but never
 * reasons; the first reason is the headline.
 */
export const analyze: Analyze = (base, head, budgets, extra) => {
  const baseRounds = measured(base);
  const headRounds = measured(head);
  const workload = workloadFindings(baseRounds, headRounds, budgets);
  if (headRounds.length === 0) return judge(workload);
  const phases = extra ? [head, extra] : [head];
  const checked = [
    ...ceilingsChecked(phases, budgets),
    ...bytesChecked(phases, budgets),
    ...queriesChecked(phases, budgets),
  ];
  if (headRounds.length < MIN_ROUNDS) return judge([...workload, ...ceilingsOnly(head, budgets), ...checked]);
  const against = baseRounds.length >= MIN_ROUNDS ? base : null;
  return judge([
    ...workload,
    ...HANDLES.flatMap(([handle, label]) => handleFindings(handle, label, against, head, budgets)),
    ...memoryLeakFindings(against, head, budgets),
    ...peakFindings(against, head, budgets),
    ...latencyRecorded(against, head),
    ...latencyFindings(against, head, budgets),
    ...bytesFindings(against, head, budgets),
    ...workFindings(against, head, budgets),
    ...queryCeilings(head, budgets),
    ...checked,
    ...cpuFindings(against, head, budgets),
  ]);
};

/** The absolute ceilings on whatever rounds a side ran: too few to judge growth, never too few for a ceiling. */
function ceilingsOnly(side: SideRun, budgets: Budgets): ResourceFinding[] {
  return [
    ...peakFindings(null, side, budgets),
    ...latencyRecorded(null, side),
    ...latencyFindings(null, side, budgets),
    ...bytesFindings(null, side, budgets),
    ...queryCeilings(side, budgets),
  ];
}

/** Every sentence about the change-only phase says so, so a reader knows which run it speaks of. */
const EXTRA = "in the change's own new tests, ";

/** The change-only phase's own workload: complete rounds, no failed test, and as many rounds as the budget asks. */
function extraWorkload(rounds: RoundResult[], budgets: Budgets): ResourceFinding[] {
  const found: ResourceFinding[] = [];
  const wanted = Math.max(budgets.workload.rounds, MIN_ROUNDS);
  if (rounds.length < wanted) {
    const consequence =
      rounds.length === 0
        ? 'nothing was measured'
        : rounds.length < MIN_ROUNDS
          ? `with fewer than ${MIN_ROUNDS} only the absolute ceilings were checked`
          : 'a run that stopped early is never judged as complete';
    found.push(
      inconclusive(`only ${rounds.length} measured rounds ran, fewer than the ${wanted} asked for; ${consequence}`, {
        head: rounds.length,
        limit: wanted,
      }),
    );
  }
  const empty = rounds.filter((r) => executed(r) === 0);
  if (empty.length > 0) {
    found.push(inconclusive(`no test ran in round ${empty[0].round}${andMore(empty)}: the workload measured nothing`));
  }
  const failed = rounds.filter((r) => r.tests.failed > 0);
  if (failed.length > 0) {
    const [first] = failed;
    found.push(
      inconclusive(
        `${first.tests.failed} of ${first.tests.total} tests failed in round ${first.round}${andMore(failed)}, ` +
          `so the measurements cannot be trusted`,
      ),
    );
  }
  return found;
}

/**
 * Judges the change-only phase: the tests the change adds, run on the change alone after the comparison, so new code
 * paths are measured too. There is never a base here, so only what needs none is judged: handle and memory growth
 * beyond the budget, the absolute ceilings, signals that could not be measured, and the phase's own workload. CPU is
 * judged only against a base, so not here. Every detail says it is from the change's own new tests.
 */
export function analyzeExtra(extra: SideRun, budgets: Budgets): { findings: ResourceFinding[] } {
  const rounds = measured(extra);
  const findings = [...extraWorkload(rounds, budgets)];
  if (rounds.length >= MIN_ROUNDS) {
    findings.push(
      ...HANDLES.flatMap(([handle, label]) => handleFindings(handle, label, null, extra, budgets)),
      ...memoryLeakFindings(null, extra, budgets),
      ...workFindings(null, extra, budgets),
    );
  }
  if (rounds.length > 0) findings.push(...ceilingsOnly(extra, budgets));
  return { findings: findings.map((f) => ({ ...f, detail: EXTRA + f.detail })) };
}
