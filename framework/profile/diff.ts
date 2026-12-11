/**
 * The diff of two profiles of one kind (docs/resources.md, "Profiles"): which functions the change made more
 * expensive, under the same workload.
 *
 * Both sides are first made per workload unit, a test call (CPU samples per call, bytes allocated per call), so a side
 * that happened to run a few more calls is not punished. Then each profile is aggregated by function:
 *
 *   self    the value of the samples whose leaf is the function (what the function itself spent)
 *   total   the value of every sample that has the function anywhere in its stack, counted once per sample (what it and
 *           everything it called spent; a recursive function is not counted twice)
 *
 * and compared. An entry says how much more (or less) the function spent per call, and `sharePct`: that change as a
 * percentage of the BASE's cost of one call. `+28% CPU share` therefore means "this function alone adds 28 % to what a
 * call used to cost". Shares of different functions add up (to the total growth), unlike percent changes of each.
 *
 * Profiles explain, never decide: nothing here has a verdict.
 */
import { functionKey, totalOf, type Frame, type Profile, type ProfileKind } from './model.ts';

/** At most this many entries per ranking in the facts (docs/resources.md); the file holds them all. */
export const FACT_ENTRIES = 20;
/** A change smaller than this share of one base call is noise, never an explanation. */
export const MIN_SHARE_PCT = 1;
/** And at least this many raw CPU samples on the head (a handful of samples is chance). */
export const MIN_HEAD_SAMPLES = 3;

export interface Measure {
  base: number;
  head: number;
  /** head - base, per call. */
  change: number;
  /** change as a percentage of the base's cost of one call (null when the base's cost is 0). */
  sharePct: number | null;
}

export interface DiffEntry {
  /** The function as the runtime names it. */
  fn: string;
  file?: string;
  /** Where in it (the line most of its self cost sits on, else the first seen). */
  line?: number;
  /** Not in the base's profile at all. */
  new: boolean;
  self: Measure;
  total: Measure;
  /** The raw (not per call) head value of `self`: samples, or bytes. */
  headRaw: number;
  /** Large enough to explain a finding: a share of at least MIN_SHARE_PCT and, for CPU, MIN_HEAD_SAMPLES samples. */
  significant: boolean;
}

export interface KindDiff {
  kind: ProfileKind;
  unit: Profile['unit'];
  /** Raw totals of the two profiles. */
  baseTotal: number;
  headTotal: number;
  /** Test calls each side's profiling round made (the divisor); the values are raw when a side made none. */
  calls: { base: number; head: number };
  normalised: boolean;
  /** Per call, what the whole side cost. */
  perCall: { base: number; head: number };
  /** Every function whose self or total changed, the largest self increase first. */
  entries: DiffEntry[];
}

interface Totals {
  fn: string;
  file?: string;
  self: number;
  total: number;
  /** line -> self value, to pick the line most of the function's own cost sits on. */
  lines: Map<number, number>;
  firstLine?: number;
}

function aggregate(profile: Profile): Map<string, Totals> {
  const out = new Map<string, Totals>();
  const get = (frame: Frame): Totals => {
    const key = functionKey(frame);
    let t = out.get(key);
    if (!t) {
      t = {
        fn: frame.fn,
        ...(frame.file !== undefined ? { file: frame.file } : {}),
        self: 0,
        total: 0,
        lines: new Map(),
      };
      out.set(key, t);
    }
    if (t.firstLine === undefined && frame.line !== undefined) t.firstLine = frame.line;
    return t;
  };
  for (const sample of profile.samples) {
    if (sample.stack.length === 0 || sample.value <= 0) continue;
    const leaf = get(sample.stack[0]);
    leaf.self += sample.value;
    if (sample.stack[0].line !== undefined)
      leaf.lines.set(sample.stack[0].line, (leaf.lines.get(sample.stack[0].line) ?? 0) + sample.value);
    const seen = new Set<string>();
    for (const frame of sample.stack) {
      const key = functionKey(frame);
      if (seen.has(key)) continue;
      seen.add(key);
      get(frame).total += sample.value;
    }
  }
  return out;
}

function lineOf(t: Totals | undefined): number | undefined {
  if (!t) return undefined;
  let best: number | undefined;
  let value = -1;
  for (const [line, v] of t.lines)
    if (v > value || (v === value && best !== undefined && line < best)) [best, value] = [line, v];
  return best ?? t.firstLine;
}

const measure = (base: number, head: number, baseCost: number): Measure => ({
  base,
  head,
  change: head - base,
  sharePct: baseCost > 0 ? ((head - base) / baseCost) * 100 : null,
});

/** Larger self increase first; then larger total increase; then by name, so equal entries always come in one order. */
export function byIncrease(a: DiffEntry, b: DiffEntry): number {
  return (
    b.self.change - a.self.change ||
    b.total.change - a.total.change ||
    a.fn.localeCompare(b.fn) ||
    (a.file ?? '').localeCompare(b.file ?? '')
  );
}

/**
 * The diff of the base's and the head's profile of one kind. `calls` are the test calls each side's profiling round
 * made. A side with no calls cannot be made per call: the diff then compares raw values and says so (`normalised`).
 */
export function diffProfiles(base: Profile, head: Profile, calls: { base: number; head: number }): KindDiff {
  const normalised = calls.base > 0 && calls.head > 0;
  const divBase = normalised ? calls.base : 1;
  const divHead = normalised ? calls.head : 1;
  const baseAgg = aggregate(base);
  const headAgg = aggregate(head);
  const baseCost = totalOf(base) / divBase;
  const headCost = totalOf(head) / divHead;
  const entries: DiffEntry[] = [];
  for (const key of new Set([...baseAgg.keys(), ...headAgg.keys()])) {
    const b = baseAgg.get(key);
    const h = headAgg.get(key);
    const self = measure((b?.self ?? 0) / divBase, (h?.self ?? 0) / divHead, baseCost);
    const total = measure((b?.total ?? 0) / divBase, (h?.total ?? 0) / divHead, baseCost);
    if (self.change === 0 && total.change === 0) continue;
    const line = lineOf(h) ?? lineOf(b);
    const file = h?.file ?? b?.file;
    const headRaw = h?.self ?? 0;
    entries.push({
      fn: (h ?? b)!.fn,
      ...(file !== undefined ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
      new: b === undefined,
      self,
      total,
      headRaw,
      significant:
        self.change > 0 &&
        (self.sharePct ?? 100) >= MIN_SHARE_PCT &&
        (base.kind === 'alloc' || headRaw >= MIN_HEAD_SAMPLES),
    });
  }
  entries.sort(byIncrease);
  return {
    kind: base.kind,
    unit: base.unit,
    baseTotal: totalOf(base),
    headTotal: totalOf(head),
    calls,
    normalised,
    perCall: { base: baseCost, head: headCost },
    entries,
  };
}

/** The entries that got more expensive, by self change (a ranking of what the functions themselves spent). */
export const topIncreases = (diff: KindDiff, limit = FACT_ENTRIES): DiffEntry[] =>
  diff.entries.filter((e) => e.self.change > 0).slice(0, limit);

/** The entries whose total (with their callees) grew most: the call paths the cost sits under. */
export const topTotals = (diff: KindDiff, limit = FACT_ENTRIES): DiffEntry[] =>
  diff.entries
    .filter((e) => e.total.change > 0)
    .sort((a, b) => b.total.change - a.total.change || byIncrease(a, b))
    .slice(0, limit);

/** The entries that got cheaper, the largest decrease first. */
export const topDecreases = (diff: KindDiff, limit = FACT_ENTRIES): DiffEntry[] =>
  diff.entries
    .filter((e) => e.self.change < 0)
    .sort((a, b) => a.self.change - b.self.change || a.fn.localeCompare(b.fn))
    .slice(0, limit);

/**
 * A function's name for people: a JVM name without its package (`shop.OrderMapper.toDto` -> `OrderMapper.toDto`);
 * every other runtime's name as it is.
 */
export function displayName(fn: string, runtime: string): string {
  if (runtime !== 'jvm') return fn;
  const parts = fn.split('.');
  while (parts.length > 2 && /^[a-z]/.test(parts[0])) parts.shift();
  return parts.join('.');
}

const base = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** `(OrderMapper.java:41)`: the file's name and the line; empty when the runtime gave neither. */
export function locationOf(entry: Pick<DiffEntry, 'file' | 'line'>): string {
  if (!entry.file) return '';
  return ` (${base(entry.file)}${entry.line !== undefined ? `:${entry.line}` : ''})`;
}

function percent(value: number): string {
  const abs = Math.abs(value);
  return `${value < 0 ? '-' : '+'}${abs >= 10 ? Math.round(abs) : Math.round(abs * 10) / 10}%`;
}

/** One line for a diff entry: `+28% CPU share: OrderMapper.toDto (OrderMapper.java:41)`. */
export function describeEntry(entry: DiffEntry, kind: ProfileKind, runtime: string): string {
  const share = entry.self.sharePct === null ? 'more' : percent(entry.self.sharePct);
  return `${share} ${kind === 'cpu' ? 'CPU' : 'allocation'} share: ${displayName(entry.fn, runtime)}${locationOf(entry)}${entry.new ? ' (new)' : ''}`;
}

/** The top `limit` significant entries of a diff as `describeEntry` lines: what explains a finding. */
export function explanation(diff: KindDiff, runtime: string, limit = 3): string[] {
  return diff.entries
    .filter((e) => e.significant)
    .slice(0, limit)
    .map((e) => describeEntry(e, diff.kind, runtime));
}
