/**
 * Quality checks: `vgate load` (docs/load.md), `vgate dast` (docs/dast.md) and `vgate invariants`
 * (docs/invariants.md). They measure different things but report in one shape, so `vgate decide`, `vgate push`, the
 * server and the dashboard judge, carry and show them alike.
 *
 * Shared by the CLI, the server and the dashboard, and part of the CLI runtime: no dependencies, plain types and
 * plain functions.
 */

export const CHECK_KINDS = ['load', 'dast', 'invariants'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

/** Each kind's document schema and the file it is written to, directly under the reports directory. */
export const CHECKS: Record<CheckKind, { schema: string; file: string; summary: string }> = {
  load: { schema: 'vgate.load/1', file: 'load.json', summary: 'load.md' },
  dast: { schema: 'vgate.dast/1', file: 'dast.json', summary: 'dast.md' },
  invariants: { schema: 'vgate.invariants/1', file: 'invariants.json', summary: 'invariants.md' },
};

/**
 * - pass: every budget held / no unaccepted alert / every invariant held.
 * - needs-review: nothing breached, but a person must look (an accepted alert expired, a budget met only narrowly is
 *   NOT this: budgets are hard lines).
 * - breach: a budget broken, an unaccepted High or Medium alert, an invariant violated. Blocks, always.
 * - inconclusive: the check could not tell (the load generator did not reach its target rate, the scanner crashed, a
 *   query timed out). A person decides; never a pass.
 * - not-applicable: nothing to check (the service declares no scenarios / no invariants).
 */
export const CHECK_VERDICTS = ['not-applicable', 'pass', 'needs-review', 'inconclusive', 'breach'] as const;
export type CheckVerdict = (typeof CHECK_VERDICTS)[number];

/** Higher is worse. */
export const CHECK_VERDICT_RANK: Record<CheckVerdict, number> = {
  'not-applicable': 0,
  pass: 1,
  'needs-review': 2,
  inconclusive: 3,
  breach: 4,
};

export interface CheckFinding {
  /** block: a breach. approve: a person must look. note: shown, never decides. */
  severity: 'block' | 'approve' | 'note';
  /** Stable within its kind: a scenario and budget (`checkout.p95`), a ZAP alert (`10202:/login`), an invariant id. */
  id: string;
  /** One line a person reads. Never a secret, a token or a full card number. */
  detail: string;
}

/** What the check ran against, as cli/commit.ts's TreeState: evidence counts only for the tree it measured. */
export interface CheckCommit {
  sha: string | null;
  dirty: boolean;
  fingerprint: string | null;
}

export interface CheckReport<Details = unknown> {
  schema: string;
  kind: CheckKind;
  service: string;
  /** The environment it ran in: `local` for a sealed environment, the stage's name for a shared one. */
  environment: string;
  /** Whether that environment was a sealed, disposable one (a pull request's) or a shared one (production...). */
  sealed: boolean;
  startedAt: string;
  durationMs: number;
  commit: CheckCommit;
  verdict: CheckVerdict;
  /** The headline first, then more reasons. */
  reasons: string[];
  findings: CheckFinding[];
  /** The kind's own measurements (scenarios and percentiles, alerts, invariants and their counts). */
  details: Details;
  /** The vgate version that wrote it. */
  vgate?: string;
}

const isVerdict = (value: unknown): value is CheckVerdict =>
  typeof value === 'string' && Object.hasOwn(CHECK_VERDICT_RANK, value);

/**
 * The verdict a report stands for, fail-closed: a verdict this version does not know is inconclusive, and findings can
 * only make it worse (a `block` finding is a breach and an `approve` finding at least needs-review, whatever the
 * verdict field says). A pass with no findings array at all is inconclusive: a writer that dropped its findings proves
 * nothing.
 */
export function checkVerdict(report: { verdict?: unknown; findings?: unknown }): CheckVerdict {
  if (!Array.isArray(report.findings))
    return isVerdict(report.verdict) && report.verdict === 'breach' ? 'breach' : 'inconclusive';
  const known: CheckVerdict = isVerdict(report.verdict) ? report.verdict : 'inconclusive';
  const severities = report.findings.map((f) =>
    typeof f === 'object' && f !== null ? (f as { severity?: unknown }).severity : 'block',
  );
  const fromFindings: CheckVerdict = severities.some((s) => s !== 'approve' && s !== 'note')
    ? 'breach'
    : severities.includes('approve')
      ? 'needs-review'
      : 'not-applicable';
  return CHECK_VERDICT_RANK[fromFindings] > CHECK_VERDICT_RANK[known] ? fromFindings : known;
}

/** The dashboard's normalised outcome (packages/schema/bundle.ts OUTCOMES) for a check verdict. */
export function checkOutcome(verdict: CheckVerdict): 'passed' | 'failed' | 'attention' | 'neutral' {
  switch (verdict) {
    case 'pass':
      return 'passed';
    case 'breach':
      return 'failed';
    case 'needs-review':
    case 'inconclusive':
      return 'attention';
    default:
      return 'neutral';
  }
}

/** `LOAD BREACH payments: checkout p95 412 ms > 300 ms`: what vgate prints and push records as the summary. */
export function checkHeadline(
  report: Pick<CheckReport, 'kind' | 'service' | 'reasons'> & { verdict?: unknown; findings?: unknown },
): string {
  const verdict = checkVerdict(report);
  const first = Array.isArray(report.reasons) && typeof report.reasons[0] === 'string' ? `: ${report.reasons[0]}` : '';
  return `${String(report.kind).toUpperCase()} ${verdict.toUpperCase()} ${report.service}${first}`;
}

/** The kind a document is, from its schema; undefined for any other document. */
export function checkKindOf(schema: unknown): CheckKind | undefined {
  return CHECK_KINDS.find((kind) => CHECKS[kind].schema === schema);
}
