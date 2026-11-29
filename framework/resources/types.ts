/**
 * Resource budgets: does this change make the service slower, hungrier or leaky? (docs/resources.md)
 *
 * `vgate resources --service <s> --base <ref>` runs the same workload against two copies of the app built side by
 * side in sealed environments: the merge base's code and the change's code. The workload that compares them is the
 * MERGE BASE's own tests (already merged, so the change cannot steer what is measured); the environment is the
 * change's (its code may need it). Everything but the app's code is identical. It alternates rounds between the two
 * (base, head, head, base, ...) so drift on a noisy runner hits both, samples each app's processes after every round
 * once it is idle, and compares. Tests the change adds then drive a second phase on the change alone (`sides.extra`),
 * judged on its own growth and ceilings, so new code paths are measured too:
 *
 *   handles   open file descriptors, TCP connections, threads: must return to idle after work; growth per round
 *             is a leak (near-deterministic, blocks)
 *   memory    RSS: growth per round is a leak (blocks when steady, needs a person when noisy); peak vs base
 *   latency   p95 per operation, from the observed calls; vs base and against absolute ceilings
 *   cpu       CPU seconds per round vs base
 *
 * This file holds only the shared shapes. Parsing: budgets.ts. Pure analysis: analyze.ts. Sampling: probe.ts.
 * The command: cli/resources.ts. The decision: cli/decide.ts (judgeResources).
 */
import type { TreeState } from '../../cli/commit.ts';

export const RESOURCES_SCHEMA = 'vgate.resources/1';
export const RESOURCES_FILE = 'resources.json';

// ---------------------------------------------------------------------------------------------------------------
// Budgets: `budgets:` in a service's service.yaml. Every key is optional; DEFAULT_BUDGETS fills the relative ones.
// Absolute ceilings have no default (a project states them). The run judges by the STRICTER of the merge base's and
// the change's budgets, so a pull request can tighten a budget at once but loosening one takes effect only after it
// merges (and the guard asks a person about it: config-loosened).
// ---------------------------------------------------------------------------------------------------------------

export interface LatencyBudget {
  /** Per-operation p95 slower than the base by more than this percentage needs a person. Default 20. */
  regressPct: number;
  /** Differences smaller than this many milliseconds never count (timer resolution, noise). Default 5. */
  minDeltaMs: number;
  /** Absolute ceiling for any operation's p95, in ms: above it blocks. Optional. */
  p95Ms?: number;
  /** Per-operation ceilings, keyed `METHOD /path/{template}`: p95 in ms above it blocks. Optional. */
  operations?: Record<string, { p95Ms: number }>;
}

export interface MemoryBudget {
  /** Peak RSS above this many MiB blocks. Optional. */
  peakMb?: number;
  /** Peak RSS above the base's by more than this percentage needs a person. Default 25. */
  regressPct: number;
  /**
   * Idle RSS growth per round (MiB) beyond the base's that counts as a leak. Default 2; the run uses
   * max(leakMbPerRound, 1% of the base's idle RSS) so a large heap's noise is not a leak.
   */
  leakMbPerRound: number;
}

export interface CpuBudget {
  /** CPU seconds per round above the base's by more than this percentage needs a person. Default 30. */
  regressPct: number;
}

export interface HandlesBudget {
  /**
   * Extra file descriptors / TCP connections / threads allowed after a round beyond where the warmed-up app idled,
   * on top of whatever the base itself gained. Default 2.
   */
  tolerance: number;
}

export interface WorkloadSettings {
  /** Playwright --grep for the tests that drive the run (e.g. '@perf'). Default: the service's whole API suite. */
  grep?: string;
  /** Measured rounds per side, after one warm-up round each. Default 5, minimum 3. */
  rounds: number;
}

export interface Budgets {
  workload: WorkloadSettings;
  latency: LatencyBudget;
  memory: MemoryBudget;
  cpu: CpuBudget;
  handles: HandlesBudget;
}

export const DEFAULT_BUDGETS: Budgets = {
  workload: { rounds: 5 },
  latency: { regressPct: 20, minDeltaMs: 5 },
  memory: { regressPct: 25, leakMbPerRound: 2 },
  cpu: { regressPct: 30 },
  handles: { tolerance: 2 },
};

// ---------------------------------------------------------------------------------------------------------------
// Samples: what probe.ts reads from an app's processes (all processes of the app container, or the host app's
// process tree). A field is null when this platform or image cannot tell it: unmeasured, never zero.
// ---------------------------------------------------------------------------------------------------------------

export interface ProcessSample {
  /** ms since epoch. */
  at: number;
  /** Resident set size of all the app's processes, bytes. */
  rssBytes: number | null;
  /** Open file descriptors of all the app's processes. */
  fds: number | null;
  /** ESTABLISHED TCP connections in the app's network namespace (or of its processes on the host). */
  tcp: number | null;
  /** Threads of all the app's processes. */
  threads: number | null;
  /** Cumulative CPU time (user + system) of the app's processes, seconds. */
  cpuSeconds: number | null;
}

/** One workload run against one side. */
export interface RoundResult {
  side: 'base' | 'head';
  /** 0 is the warm-up round (never measured); measured rounds are 1..n. */
  round: number;
  /** The app idle after the round settled. */
  idle: ProcessSample;
  /** The highest RSS seen while the round ran (bytes), null when unmeasured. */
  peakRssBytes: number | null;
  /** CPU seconds the app used during the round, null when unmeasured. */
  cpuSeconds: number | null;
  /** Per operation (`METHOD /path/{template}`): every call's duration in ms during this round. */
  latencies: Record<string, number[]>;
  /**
   * Tests of the workload in this round: how many were selected, failed and skipped (`skipped` absent means 0). What
   * was executed is total - skipped: the comparison holds both sides to the same executed tests.
   */
  tests: { total: number; failed: number; skipped?: number };
  durationMs: number;
}

/** Everything measured for one side. */
export interface SideRun {
  side: 'base' | 'head';
  /** The app idle once warmed up, before the first measured round: the reference for handles and memory. */
  start: ProcessSample;
  rounds: RoundResult[];
  /** How the app was probed: a sidecar in the container's namespaces, the host's /proc, or ps/lsof. */
  probe: 'container' | 'host-proc' | 'host-ps' | 'none';
}

// ---------------------------------------------------------------------------------------------------------------
// Findings and the verdict.
// ---------------------------------------------------------------------------------------------------------------

export type Signal = 'fds' | 'tcp' | 'threads' | 'memory' | 'latency' | 'cpu' | 'workload';

/**
 * block: a breach the change must fix (a leak, an absolute ceiling) - the decision is `blocked`.
 * approve: a person must accept it (a regression vs the base, a noisy leak, something unmeasured) - `needs-approval`.
 * note: shown, never decides (a leak the base already had, an improvement).
 */
export type Severity = 'block' | 'approve' | 'note';

export interface ResourceFinding {
  signal: Signal;
  /** `context`: a fact that explains the numbers (tests the base fails because the change adds them), never a judgement. */
  kind: 'leak' | 'ceiling' | 'regression' | 'pre-existing' | 'improvement' | 'unmeasured' | 'inconclusive' | 'context';
  severity: Severity;
  /** Operation for latency findings: `METHOD /path/{template}`. */
  operation?: string;
  /** One sentence a person who never reads code understands, with the numbers. */
  detail: string;
  base?: number | null;
  head?: number | null;
  limit?: number | null;
}

/**
 * pass: nothing blocks or needs a person. regressed: at least one `approve` finding, none `block`.
 * breach: at least one `block` finding. inconclusive: the run cannot say (head's workload failed, too few rounds,
 * an app would not start) - needs a person, never passes. not-applicable: the change touches no source of the service.
 */
export type ResourcesVerdict = 'pass' | 'regressed' | 'breach' | 'inconclusive' | 'not-applicable';

export interface ResourcesReport {
  schema: typeof RESOURCES_SCHEMA;
  service: string;
  verdict: ResourcesVerdict;
  /** The merge base the base side was built from (full sha). */
  mergeBase: string;
  /** The tree the head side was built from, like a gate verdict (cli/commit.ts). */
  commit: TreeState;
  startedAt: string;
  durationMs: number;
  /** The budgets the run judged by: the stricter of the base's and the head's. */
  budgets: Budgets;
  /** How each side ran: `declared` (sealed environment) or `script` (stack.sh / host command). */
  how: 'declared' | 'script';
  /**
   * base and head: the comparison, both driven by the merge base's tests. extra: the change's own tests that the base
   * does not have, run on the change alone after the comparison (null when it adds none, or none could run).
   */
  sides: { base: SideRun | null; head: SideRun | null; extra?: SideRun | null };
  findings: ResourceFinding[];
  /** Why the verdict is what it is, in sentences (the first is the headline). */
  reasons: string[];
}

/**
 * analyze.ts: the pure judgement over two measured sides. Its companion `analyzeExtra(extra: SideRun, budgets)`
 * judges the change-only phase: growth beyond tolerance and the ceilings, with no base to compare with (and no
 * finding for the missing base: that phase never has one).
 */
export type Analyze = (
  base: SideRun,
  head: SideRun,
  budgets: Budgets,
  /** The change-only phase, when it ran: an operation's own ceiling counts as checked if this phase called it enough. */
  extra?: SideRun | null,
) => {
  verdict: Exclude<ResourcesVerdict, 'not-applicable'>;
  findings: ResourceFinding[];
  reasons: string[];
};
