/**
 * Budgets: the `budgets:` block of a service.yaml (docs/resources.md). Every key is optional; DEFAULT_BUDGETS fills the
 * relative ones and absolute ceilings exist only where a project writes them.
 *
 * A run judges by the STRICTER of the merge base's budgets and the change's (resolveBudgets), so a pull request can
 * tighten a budget at once while a looser one takes effect only after it merges. The guard asks a person about a
 * loosening first (budgetsLoosened -> config-loosened).
 */
import { isAbsolute } from 'node:path';
import {
  DEFAULT_BUDGETS,
  PROFILE_RUNTIMES,
  type Budgets,
  type ProfileRuntime,
  type ProfileSettings,
  type SizingSettings,
} from './types.ts';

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
  queries?: { regressPct?: number; minDelta?: number; operations?: Record<string, { perCall: number }> };
  calls?: { regressPct?: number; minDelta?: number };
  bytes?: { regressPct?: number; minDelta?: number; operations?: Record<string, { p95Bytes: number }> };
  sizing?: SizingSettings;
  profile?: ProfileSettings;
}

/** The fewest measured rounds per side that can tell a trend from noise. */
export const MIN_ROUNDS = 3;

const SECTIONS = {
  workload: ['grep', 'rounds'],
  latency: ['regressPct', 'minDeltaMs', 'p95Ms', 'operations'],
  memory: ['peakMb', 'regressPct', 'leakMbPerRound'],
  cpu: ['regressPct'],
  handles: ['tolerance'],
  queries: ['regressPct', 'minDelta', 'operations'],
  calls: ['regressPct', 'minDelta'],
  bytes: ['regressPct', 'minDelta', 'operations'],
  sizing: ['container', 'manifests', 'values'],
  profile: ['runtime', 'cpu', 'alloc', 'go', 'python'],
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

/** A `METHOD /path/{template}` ceiling table: every entry names its one ceiling `field`, in `unit`. */
function ceilings<K extends string>(
  value: unknown,
  file: string,
  where: string,
  field: K,
  unit: string,
): Record<string, Record<K, number>> | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = mapping(value, file, where);
  const out: Record<string, Record<K, number>> = {};
  for (const [op, entry] of Object.entries(raw)) {
    const at = `${where}['${op}']`;
    const fields = mapping(entry, file, at);
    onlyKeys(fields, [field], file, at);
    const limit = amount(fields[field], file, `${at}.${field}`);
    if (limit === undefined)
      throw new Error(`${file}: ${at}.${field} is required (the operation's ceiling in ${unit})`);
    out[op] = { [field]: limit } as Record<K, number>;
  }
  return out;
}

const operations = (value: unknown, file: string, where: string) => ceilings(value, file, where, 'p95Ms', 'ms');

/** A path inside the repository: relative, no `..`, no placeholders. */
function repoPath(value: unknown, file: string, where: string): string {
  if (typeof value !== 'string' || value.trim() === '')
    throw new Error(`${file}: ${where} must be a path relative to the project root`);
  if (isAbsolute(value) || value.split(/[\\/]/).includes('..') || /[{}$]/.test(value))
    throw new Error(
      `${file}: ${where} must be a path inside the repository (relative, without '..'), got ${JSON.stringify(value)}`,
    );
  return value;
}

const SIZING_VALUES = ['file', 'cpuRequest', 'cpuLimit', 'memoryRequest', 'memoryLimit'] as const;

/** `budgets.sizing`: manifests or a values file, never both, never neither. */
function sizing(raw: Record<string, unknown>, file: string): SizingSettings {
  const out: SizingSettings = {};
  if (raw.container !== undefined && raw.container !== null) {
    if (typeof raw.container !== 'string' || raw.container.trim() === '')
      throw new Error(`${file}: budgets.sizing.container must be a container name`);
    out.container = raw.container;
  }
  const hasManifests = raw.manifests !== undefined && raw.manifests !== null;
  const hasValues = raw.values !== undefined && raw.values !== null;
  if (hasManifests === hasValues)
    throw new Error(
      `${file}: budgets.sizing needs exactly one of manifests (Kubernetes files) or values (a Helm values file)`,
    );
  if (hasManifests) {
    if (!Array.isArray(raw.manifests) || raw.manifests.length === 0)
      throw new Error(`${file}: budgets.sizing.manifests must be a non-empty list of paths`);
    out.manifests = raw.manifests.map((m, i) => repoPath(m, file, `budgets.sizing.manifests[${i}]`));
  } else {
    const values = mapping(raw.values, file, 'budgets.sizing.values');
    onlyKeys(values, SIZING_VALUES, file, 'budgets.sizing.values');
    const paths: Record<string, string> = {};
    for (const key of SIZING_VALUES.slice(1)) {
      const dotted = values[key];
      if (dotted === undefined || dotted === null) continue;
      if (typeof dotted !== 'string' || !/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(dotted))
        throw new Error(`${file}: budgets.sizing.values.${key} must be a dotted path such as resources.requests.cpu`);
      paths[key] = dotted;
    }
    if (Object.keys(paths).length === 0)
      throw new Error(
        `${file}: budgets.sizing.values names no quantity (cpuRequest, cpuLimit, memoryRequest, memoryLimit)`,
      );
    out.values = { file: repoPath(values.file, file, 'budgets.sizing.values.file'), ...paths };
  }
  return out;
}

/** A pinned image: `name@sha256:<64 hex>`. */
const DIGEST_IMAGE = /^[^\s@]+@sha256:[0-9a-f]{64}$/;

function flag(value: unknown, file: string, where: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean')
    throw new Error(`${file}: ${where} must be true or false, got ${JSON.stringify(value)}`);
  return value;
}

/** `budgets.profile` (docs/resources.md, "Profiles"): what to capture, and per runtime what it needs. */
function profile(raw: Record<string, unknown>, file: string): ProfileSettings {
  const at = 'budgets.profile';
  const runtime = raw.runtime;
  if (runtime === 'php')
    throw new Error(
      `${file}: ${at}.runtime php is not profiled: a sampling profiler (excimer, SPX) needs an extension in the app's image, which vgate does not change (docs/resources.md, Profiles)`,
    );
  if (typeof runtime !== 'string' || !(PROFILE_RUNTIMES as readonly string[]).includes(runtime))
    throw new Error(`${file}: ${at}.runtime is required: one of ${PROFILE_RUNTIMES.join(', ')}`);
  const kind = runtime as ProfileRuntime;
  const cpu = flag(raw.cpu, file, `${at}.cpu`) ?? true;
  const alloc = flag(raw.alloc, file, `${at}.alloc`);
  if (kind === 'python' && alloc === true)
    throw new Error(
      `${file}: ${at}.alloc: python allocation is not profiled in this version (py-spy samples CPU only)`,
    );
  const out: ProfileSettings = { runtime: kind, cpu, alloc: kind === 'python' ? false : (alloc ?? true) };
  if (!out.cpu && !out.alloc) throw new Error(`${file}: ${at} captures nothing (cpu and alloc are both false)`);
  const only = (key: 'go' | 'python') => {
    if (raw[key] !== undefined && raw[key] !== null && kind !== key)
      throw new Error(`${file}: ${at}.${key} is for runtime ${key}, not ${kind}`);
  };
  only('go');
  only('python');
  if (kind === 'go') {
    const go = mapping(raw.go ?? {}, file, `${at}.go`);
    onlyKeys(go, ['pprofPort'], file, `${at}.go`);
    const port = go.pprofPort;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error(
        `${file}: ${at}.go.pprofPort is required: the port (1-65535) the app serves net/http/pprof on, inside its container`,
      );
    out.go = { pprofPort: port };
  }
  if (kind === 'python') {
    const python = mapping(raw.python ?? {}, file, `${at}.python`);
    onlyKeys(python, ['image'], file, `${at}.python`);
    const image = python.image;
    if (typeof image !== 'string' || !DIGEST_IMAGE.test(image))
      throw new Error(
        `${file}: ${at}.python.image is required: an image with py-spy installed, pinned by digest (name@sha256:<64 hex>); vgate cannot install it in the sealed app's network`,
      );
    out.python = { image };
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
  const queries = section('queries');
  if (queries) {
    stated.queries = defined({
      regressPct: amount(queries.regressPct, file, 'budgets.queries.regressPct'),
      minDelta: amount(queries.minDelta, file, 'budgets.queries.minDelta'),
      operations: ceilings(queries.operations, file, 'budgets.queries.operations', 'perCall', 'statements per call'),
    });
  }
  const calls = section('calls');
  if (calls) {
    stated.calls = defined({
      regressPct: amount(calls.regressPct, file, 'budgets.calls.regressPct'),
      minDelta: amount(calls.minDelta, file, 'budgets.calls.minDelta'),
    });
  }
  const bytes = section('bytes');
  if (bytes) {
    stated.bytes = defined({
      regressPct: amount(bytes.regressPct, file, 'budgets.bytes.regressPct'),
      minDelta: amount(bytes.minDelta, file, 'budgets.bytes.minDelta'),
      operations: ceilings(bytes.operations, file, 'budgets.bytes.operations', 'p95Bytes', 'bytes'),
    });
  }
  const sizingBlock = section('sizing');
  if (sizingBlock) stated.sizing = sizing(sizingBlock, file);
  const profileBlock = section('profile');
  if (profileBlock) stated.profile = profile(profileBlock, file);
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
    queries: defined({
      regressPct: stated?.queries?.regressPct ?? d.queries.regressPct,
      minDelta: stated?.queries?.minDelta ?? d.queries.minDelta,
      operations: stated?.queries?.operations,
    }),
    calls: {
      regressPct: stated?.calls?.regressPct ?? d.calls.regressPct,
      minDelta: stated?.calls?.minDelta ?? d.calls.minDelta,
    },
    bytes: defined({
      regressPct: stated?.bytes?.regressPct ?? d.bytes.regressPct,
      minDelta: stated?.bytes?.minDelta ?? d.bytes.minDelta,
      operations: stated?.bytes?.operations,
    }),
    ...(stated?.sizing ? { sizing: stated.sizing } : {}),
    ...(stated?.profile ? { profile: stated.profile } : {}),
  };
}

/** The lower of two optional ceilings: a ceiling either side states applies. */
function lowerCeiling(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

function stricterOperations<K extends string>(
  a: Record<string, Record<K, number>> | undefined,
  b: Record<string, Record<K, number>> | undefined,
  field: K,
): Record<string, Record<K, number>> | undefined {
  if (!a && !b) return undefined;
  const keys = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort();
  return Object.fromEntries(
    keys.map((op) => [
      op,
      { [field]: lowerCeiling(a?.[op]?.[field], b?.[op]?.[field]) as number } as Record<K, number>,
    ]),
  );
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
      operations: stricterOperations(b.latency.operations, h.latency.operations, 'p95Ms'),
    }),
    memory: defined({
      peakMb: lowerCeiling(b.memory.peakMb, h.memory.peakMb),
      regressPct: Math.min(b.memory.regressPct, h.memory.regressPct),
      leakMbPerRound: Math.min(b.memory.leakMbPerRound, h.memory.leakMbPerRound),
    }),
    cpu: { regressPct: Math.min(b.cpu.regressPct, h.cpu.regressPct) },
    handles: { tolerance: Math.min(b.handles.tolerance, h.handles.tolerance) },
    queries: defined({
      regressPct: Math.min(b.queries.regressPct, h.queries.regressPct),
      minDelta: Math.min(b.queries.minDelta, h.queries.minDelta),
      operations: stricterOperations(b.queries.operations, h.queries.operations, 'perCall'),
    }),
    calls: {
      regressPct: Math.min(b.calls.regressPct, h.calls.regressPct),
      minDelta: Math.min(b.calls.minDelta, h.calls.minDelta),
    },
    bytes: defined({
      regressPct: Math.min(b.bytes.regressPct, h.bytes.regressPct),
      minDelta: Math.min(b.bytes.minDelta, h.bytes.minDelta),
      operations: stricterOperations(b.bytes.operations, h.bytes.operations, 'p95Bytes'),
    }),
    // Advice, not a budget: the change's own pointer to its manifests wins (it may have moved them), else the base's.
    ...((h.sizing ?? b.sizing) ? { sizing: h.sizing ?? b.sizing } : {}),
    // Profiling explains and never judges: the change's own block when it has one, else the base's.
    ...((h.profile ?? b.profile) ? { profile: h.profile ?? b.profile } : {}),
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
    ...Object.keys(b.queries.operations ?? {})
      .sort()
      .flatMap((op) =>
        ceilingFindings(
          `queries.operations['${op}'].perCall`,
          b.queries.operations?.[op]?.perCall,
          a.queries.operations?.[op]?.perCall,
        ),
      ),
    ...Object.keys(b.bytes.operations ?? {})
      .sort()
      .flatMap((op) =>
        ceilingFindings(
          `bytes.operations['${op}'].p95Bytes`,
          b.bytes.operations?.[op]?.p95Bytes,
          a.bytes.operations?.[op]?.p95Bytes,
        ),
      ),
  ];
  const relative: Array<[string, number, number]> = [
    ['latency.regressPct', b.latency.regressPct, a.latency.regressPct],
    ['latency.minDeltaMs', b.latency.minDeltaMs, a.latency.minDeltaMs],
    ['memory.regressPct', b.memory.regressPct, a.memory.regressPct],
    ['memory.leakMbPerRound', b.memory.leakMbPerRound, a.memory.leakMbPerRound],
    ['cpu.regressPct', b.cpu.regressPct, a.cpu.regressPct],
    ['handles.tolerance', b.handles.tolerance, a.handles.tolerance],
    ['queries.regressPct', b.queries.regressPct, a.queries.regressPct],
    ['queries.minDelta', b.queries.minDelta, a.queries.minDelta],
    ['calls.regressPct', b.calls.regressPct, a.calls.regressPct],
    ['calls.minDelta', b.calls.minDelta, a.calls.minDelta],
    ['bytes.regressPct', b.bytes.regressPct, a.bytes.regressPct],
    ['bytes.minDelta', b.bytes.minDelta, a.bytes.minDelta],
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
