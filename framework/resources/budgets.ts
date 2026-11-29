/**
 * Budgets: the `budgets:` block of a service.yaml (docs/resources.md). Every key is optional; DEFAULT_BUDGETS fills the
 * relative ones and absolute ceilings exist only where a project writes them.
 *
 * A run judges by the STRICTER of the merge base's budgets and the change's (resolveBudgets), so a pull request can
 * tighten a budget at once while a looser one takes effect only after it merges. The guard asks a person about a
 * loosening first (budgetsLoosened -> config-loosened).
 */
import { DEFAULT_BUDGETS, type Budgets } from './types.ts';

/** What a `budgets:` block states, validated: only the keys it wrote. */
export interface StatedBudgets {
  workload?: { grep?: string; rounds?: number };
  latency?: {
    regressPct?: number;
    minDeltaMs?: number;
    p95Ms?: number;
    operations?: Record<string, { p95Ms: number }>;
  };
  memory?: { peakMb?: number; regressPct?: number; leakMbPerRound?: number };
  cpu?: { regressPct?: number };
  handles?: { tolerance?: number };
}

/** The fewest measured rounds per side that can tell a trend from noise. */
export const MIN_ROUNDS = 3;

const SECTIONS = {
  workload: ['grep', 'rounds'],
  latency: ['regressPct', 'minDeltaMs', 'p95Ms', 'operations'],
  memory: ['peakMb', 'regressPct', 'leakMbPerRound'],
  cpu: ['regressPct'],
  handles: ['tolerance'],
} as const;

type Section = keyof typeof SECTIONS;

function mapping(value: unknown, file: string, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${file}: ${where} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function onlyKeys(raw: Record<string, unknown>, allowed: readonly string[], file: string, where: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new Error(`${file}: ${where}.${key} is not a budget (expected one of: ${allowed.join(', ')})`);
    }
  }
}

/** A non-negative number, or undefined when the key is absent or empty (`key:` in YAML is null). */
function amount(value: unknown, file: string, where: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${file}: ${where} must be a number of 0 or more, got ${JSON.stringify(value)}`);
  }
  return value;
}

function rounds(value: unknown, file: string, where: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_ROUNDS) {
    throw new Error(`${file}: ${where} must be a whole number of ${MIN_ROUNDS} or more, got ${JSON.stringify(value)}`);
  }
  return value;
}

function grep(value: unknown, file: string, where: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${file}: ${where} must be a non-empty Playwright --grep pattern, e.g. '@perf'`);
  }
  return value;
}

function operations(value: unknown, file: string, where: string): Record<string, { p95Ms: number }> | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = mapping(value, file, where);
  const out: Record<string, { p95Ms: number }> = {};
  for (const [op, entry] of Object.entries(raw)) {
    const at = `${where}['${op}']`;
    const fields = mapping(entry, file, at);
    onlyKeys(fields, ['p95Ms'], file, at);
    const p95Ms = amount(fields.p95Ms, file, `${at}.p95Ms`);
    if (p95Ms === undefined) throw new Error(`${file}: ${at}.p95Ms is required (the operation's ceiling in ms)`);
    out[op] = { p95Ms };
  }
  return out;
}

/** Drops the keys whose value is undefined, so a resolved budget holds only what applies. */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Validates a raw `budgets:` value from `file`. Undefined or null (no block, or an empty one) is undefined. Throws on
 * a wrong type, a negative number, fewer than 3 rounds or a key that is not a budget.
 */
export function parseBudgets(raw: unknown, file: string): StatedBudgets | undefined {
  if (raw === undefined || raw === null) return undefined;
  const block = mapping(raw, file, 'budgets');
  onlyKeys(block, Object.keys(SECTIONS), file, 'budgets');
  const section = (name: Section): Record<string, unknown> | undefined => {
    const value = block[name];
    if (value === undefined || value === null) return undefined;
    const fields = mapping(value, file, `budgets.${name}`);
    onlyKeys(fields, SECTIONS[name], file, `budgets.${name}`);
    return fields;
  };
  const stated: StatedBudgets = {};
  const workload = section('workload');
  if (workload) {
    stated.workload = defined({
      grep: grep(workload.grep, file, 'budgets.workload.grep'),
      rounds: rounds(workload.rounds, file, 'budgets.workload.rounds'),
    });
  }
  const latency = section('latency');
  if (latency) {
    stated.latency = defined({
      regressPct: amount(latency.regressPct, file, 'budgets.latency.regressPct'),
      minDeltaMs: amount(latency.minDeltaMs, file, 'budgets.latency.minDeltaMs'),
      p95Ms: amount(latency.p95Ms, file, 'budgets.latency.p95Ms'),
      operations: operations(latency.operations, file, 'budgets.latency.operations'),
    });
  }
  const memory = section('memory');
  if (memory) {
    stated.memory = defined({
      peakMb: amount(memory.peakMb, file, 'budgets.memory.peakMb'),
      regressPct: amount(memory.regressPct, file, 'budgets.memory.regressPct'),
      leakMbPerRound: amount(memory.leakMbPerRound, file, 'budgets.memory.leakMbPerRound'),
    });
  }
  const cpu = section('cpu');
  if (cpu) stated.cpu = defined({ regressPct: amount(cpu.regressPct, file, 'budgets.cpu.regressPct') });
  const handles = section('handles');
  if (handles) stated.handles = defined({ tolerance: amount(handles.tolerance, file, 'budgets.handles.tolerance') });
  return stated;
}

/** A stated block with DEFAULT_BUDGETS filled in; no block at all means the defaults. */
export function effectiveBudgets(stated: StatedBudgets | undefined): Budgets {
  const d = DEFAULT_BUDGETS;
  return {
    workload: defined({
      grep: stated?.workload?.grep,
      rounds: stated?.workload?.rounds ?? d.workload.rounds,
    }),
    latency: defined({
      regressPct: stated?.latency?.regressPct ?? d.latency.regressPct,
      minDeltaMs: stated?.latency?.minDeltaMs ?? d.latency.minDeltaMs,
      p95Ms: stated?.latency?.p95Ms,
      operations: stated?.latency?.operations,
    }),
    memory: defined({
      peakMb: stated?.memory?.peakMb,
      regressPct: stated?.memory?.regressPct ?? d.memory.regressPct,
      leakMbPerRound: stated?.memory?.leakMbPerRound ?? d.memory.leakMbPerRound,
    }),
    cpu: { regressPct: stated?.cpu?.regressPct ?? d.cpu.regressPct },
    handles: { tolerance: stated?.handles?.tolerance ?? d.handles.tolerance },
  };
}

/** The lower of two optional ceilings: a ceiling either side states applies. */
function lowerCeiling(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

function stricterOperations(
  a: Record<string, { p95Ms: number }> | undefined,
  b: Record<string, { p95Ms: number }> | undefined,
): Record<string, { p95Ms: number }> | undefined {
  if (!a && !b) return undefined;
  const keys = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort();
  return Object.fromEntries(keys.map((op) => [op, { p95Ms: lowerCeiling(a?.[op]?.p95Ms, b?.[op]?.p95Ms) as number }]));
}

/**
 * The budgets a run judges by: the stricter of the merge base's and the change's raw `budgets:` values (undefined
 * when a service.yaml has none). Ceilings and percentages take the lower, rounds the higher. The workload's grep is
 * always the base's (none there, or no block at all, means the whole suite), so a change cannot narrow the workload
 * away from the code it slowed down; a grep the change sets applies once it has merged. Throws when either block is
 * invalid.
 */
export function resolveBudgets(base: unknown, head: unknown, file = 'service.yaml'): Budgets {
  const b = effectiveBudgets(parseBudgets(base, `${file} (merge base)`));
  const h = effectiveBudgets(parseBudgets(head, file));
  return {
    workload: defined({
      grep: b.workload.grep,
      rounds: Math.max(b.workload.rounds, h.workload.rounds),
    }),
    latency: defined({
      regressPct: Math.min(b.latency.regressPct, h.latency.regressPct),
      minDeltaMs: Math.min(b.latency.minDeltaMs, h.latency.minDeltaMs),
      p95Ms: lowerCeiling(b.latency.p95Ms, h.latency.p95Ms),
      operations: stricterOperations(b.latency.operations, h.latency.operations),
    }),
    memory: defined({
      peakMb: lowerCeiling(b.memory.peakMb, h.memory.peakMb),
      regressPct: Math.min(b.memory.regressPct, h.memory.regressPct),
      leakMbPerRound: Math.min(b.memory.leakMbPerRound, h.memory.leakMbPerRound),
    }),
    cpu: { regressPct: Math.min(b.cpu.regressPct, h.cpu.regressPct) },
    handles: { tolerance: Math.min(b.handles.tolerance, h.handles.tolerance) },
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ceilingFindings(path: string, before: number | undefined, after: number | undefined): string[] {
  if (before === undefined) return [];
  if (after === undefined) return [`budgets.${path} removed (was ${before})`];
  return after > before ? [`budgets.${path} raised: ${before} -> ${after}`] : [];
}

/**
 * For the guard: how the change's raw `budgets:` (`after`) is looser than the merge base's (`before`), one plain
 * sentence per loosening; empty when it is not. A block the base did not have is additive, never a loosening. Never
 * throws: an invalid block on either side is itself a finding.
 */
export function budgetsLoosened(before: unknown, after: unknown): string[] {
  // No block at the base means the defaults applied there: a new block that sets looser relative values than the
  // defaults loosens them as surely as editing an existing block would.
  const absent = (v: unknown) => v === undefined || v === null;
  if (absent(before) && absent(after)) return [];
  if (absent(before)) before = {};
  let was: StatedBudgets | undefined;
  try {
    was = parseBudgets(before, 'the base');
  } catch (error) {
    return [`the base's budgets are invalid (${message(error)}), so whether the change loosens them cannot be told`];
  }
  if (after === undefined || after === null) {
    return ['budgets removed: the change deletes the budgets block, so only the defaults and no ceilings would apply'];
  }
  let now: StatedBudgets | undefined;
  try {
    now = parseBudgets(after, 'service.yaml');
  } catch (error) {
    return [`budgets invalid: ${message(error)}`];
  }
  const b = effectiveBudgets(was);
  const a = effectiveBudgets(now);
  const found: string[] = [
    ...ceilingFindings('latency.p95Ms', b.latency.p95Ms, a.latency.p95Ms),
    ...Object.keys(b.latency.operations ?? {})
      .sort()
      .flatMap((op) =>
        ceilingFindings(
          `latency.operations['${op}'].p95Ms`,
          b.latency.operations?.[op]?.p95Ms,
          a.latency.operations?.[op]?.p95Ms,
        ),
      ),
    ...ceilingFindings('memory.peakMb', b.memory.peakMb, a.memory.peakMb),
  ];
  const relative: Array<[string, number, number]> = [
    ['latency.regressPct', b.latency.regressPct, a.latency.regressPct],
    ['latency.minDeltaMs', b.latency.minDeltaMs, a.latency.minDeltaMs],
    ['memory.regressPct', b.memory.regressPct, a.memory.regressPct],
    ['memory.leakMbPerRound', b.memory.leakMbPerRound, a.memory.leakMbPerRound],
    ['cpu.regressPct', b.cpu.regressPct, a.cpu.regressPct],
    ['handles.tolerance', b.handles.tolerance, a.handles.tolerance],
  ];
  for (const [path, from, to] of relative) {
    if (to > from) found.push(`budgets.${path} raised: ${from} -> ${to}`);
  }
  if (a.workload.rounds < b.workload.rounds) {
    found.push(`budgets.workload.rounds lowered: ${b.workload.rounds} -> ${a.workload.rounds}`);
  }
  if (a.workload.grep !== undefined && a.workload.grep !== b.workload.grep) {
    found.push(
      b.workload.grep === undefined
        ? `budgets.workload.grep added: '${a.workload.grep}' (the run would drive only those tests, not the whole suite)`
        : `budgets.workload.grep changed: '${b.workload.grep}' -> '${a.workload.grep}'`,
    );
  }
  return found;
}
