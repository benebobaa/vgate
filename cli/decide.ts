/**
 * `vgate decide`: the one verdict of a pull request. It works out which services the change affects and how risky it
 * is, reads the evidence the CI jobs left (every `verdict.json` and `guard.json` under `--evidence`), applies the
 * project's policy and answers:
 *
 *   blocked         an affected service has no complete, passing, current gate verdict (missing evidence never passes)
 *   needs-approval  the guard found weakened expectations (or did not run), a service was deleted, the change edits
 *                   the judge's own files (JUDGE_RISK, whatever the policy), or it is riskier than `policy.autoMerge`
 *                   allows
 *   merge           none of the above: a green gate may merge without a human
 *
 * With a `deploy:` block in vgate.yaml it also asks whether the change is safe to put next to what runs in each
 * environment (docs/deploy-safety.md): a contract that breaks the clients of the deployed version needs a human (or
 * blocks, per `deploy.policy.breaking`); a required configuration key an environment lacks blocks, since deploying
 * would fail; a deployed contract or config source that cannot be read needs a human, never passes.
 *
 * When a change adds to a service's migrations it needs that service's `vgate migrations` evidence: a migration that
 * does not apply or undo, or that breaks the deployed code on the migrated schema, blocks; a risky one needs a human;
 * no current evidence blocks (docs/deploy-safety.md).
 *
 * With `policy.mutationScore` in vgate.yaml, a change to a service's source code needs that service's `vgate mutate`
 * evidence: tests that catch fewer planted bugs than the policy asks, a score that could not be measured, or no current
 * evidence need a human (docs/mutation.md). Never a block: mutation measures the tests, not the code's correctness.
 *
 * With `policy.resources: required` in vgate.yaml, a change to a service's source needs that service's `vgate resources`
 * evidence (docs/resources.md): the same workload against the merge base's code and the change's, for leaks, latency,
 * memory and CPU. A breach (a leak, an absolute ceiling) blocks; a regression against the base, or a run that could not
 * tell, needs a human; missing, stale or other-base evidence blocks, since producing it is the author's job. Without the
 * policy, current evidence that is present still counts (a measured leak blocks), but none is required.
 *
 * With `policy.load: required` and `policy.dast: required`, a change to a service's source likewise needs current
 * `vgate load` and `vgate dast` evidence (docs/load.md, docs/dast.md), judged in one shape (packages/schema/checks.ts):
 * only a report from a sealed environment (a shared one says nothing about this change's code) on this very tree
 * counts, the worst current one decides. A breach blocks, a report that needs review or could not tell needs a human,
 * missing evidence blocks only when the policy (as on the merge base) requires it. `vgate invariants` evidence is for
 * production monitoring: decide lists it as informational and never passes anything on it.
 *
 * With `hooks.requireClaim` in vgate.yaml it also asks who wrote the change: the author's own hook invocation writes a
 * signed `vgate.claim/1` claim into the evidence directory (packages/verification/claim.ts), bound to the commit and the
 * working-tree fingerprint. A claim that does not verify, that names another tree, or that is not there leaves the author
 * family `unknown`; with `hooks.requireClaim` an unattested change needs a person, never a block. A verified claim also
 * lets decide check separation of powers against the families the verifier lanes recorded.
 *
 * It writes reports/decision.json (`vgate.decision/1`) and reports/decision.md, the pull-request comment: a person
 * who never reads code can see what was verified and why the change can or cannot merge.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { touchedMigrations } from '../framework/env/migrate.ts';
import type { Policy, ProjectConfig } from '../framework/project.ts';
import {
  RESOURCES_FILE,
  RESOURCES_SCHEMA,
  type ResourceFinding,
  type ResourcesReport,
} from '../framework/resources/types.ts';
import { GUARDRAILS_FILE, type LintReport } from '../packages/guardrails/index.ts';
import {
  CHECK_VERDICT_RANK,
  checkKindOf,
  checkVerdict,
  CHECKS,
  type CheckFinding,
  type CheckReport,
  type CheckVerdict,
} from '../packages/schema/checks.ts';
import { buildReviewBundle, type ReviewBundle } from '../packages/verification/artifacts.ts';
import {
  CLAIM_SCHEMA,
  claimAuthorFamily,
  claimPath,
  readClaim,
  verifyClaim,
  type AuthorClaim,
} from '../packages/verification/claim.ts';
import type { FlakeEvaluation } from '../packages/verification/flake.ts';
import { canCarryVerdict, computeSemanticPatchId } from '../packages/verification/patch-id.ts';
import { verifyEvidenceSignature, type SignedEnvelope } from '../packages/verification/signing.ts';
import { judgeVerifierReport, selectVerifierMode, type VerifierReport } from '../packages/verifier/swarm.ts';
import { changeSet, computeAffected, serviceMigrationDirs } from './affected.ts';
import { staleTree, treeState, type TreeState } from './commit.ts';
import { compatFor, serviceSources, type CompatResult } from './compat.ts';
import { configFor, describeMissing, type ConfigResult } from './config-check.ts';
import { hardwareNotSelected, hardwareSelectedIn } from '../framework/mobile/facts.ts';
import { logsSummary, STEPS, type Verdict } from './gate.ts';
import { git, type Finding, type GuardReport } from './guard.ts';
import type { KnownFailureHit, TestFailure } from './junit.ts';
import type { MigrationsReport } from './migrations.ts';
import { mutationSources, servicePathsOf, type MutationReport } from './mutate.ts';
import { resourceSources } from './resource-sources.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import { assessRisk, tierAbove, type RiskReport } from './risk.ts';

export const DECISION_FILE = 'reports/decision.json';
export const DECISION_MARKER = '<!-- vgate:decision -->';
const SHOWN = 10;

export type DecisionKind = 'merge' | 'needs-approval' | 'blocked';

export interface ServiceDecision {
  name: string;
  /** `deleted`: present at the base, gone now; it cannot be gated, only guarded. */
  change: 'affected' | 'deleted';
  gate: 'pass' | 'fail' | 'missing';
  /** Why the gate is not `pass`, in words. */
  gateDetail?: string;
  guard: 'auto' | 'needs-human' | 'missing';
  guardDetail?: string;
  tests?: { total: number; failed: number; knownFailures: number };
  coverage?: { covered: number; demanded: number };
  failures: TestFailure[];
  guardFindings: Finding[];
  knownFailures: KnownFailureHit[];
  /**
   * What the gate saw in the app's logs (docs/logs.md). A sensitive or contract finding already fails the gate; a
   * capture that could not be judged (`unmeasured`) needs a person when the service declares `logs:`, and is a note
   * otherwise.
   */
  logs?: { declared: boolean; findings: number; unmeasured?: string };
}

/**
 * Deploy safety per (affected service, environment). Computed by decide itself from the repository (git tags and
 * refs, the config files) or the live contract URL, not read from evidence: nothing a CI job could leave behind
 * stands in for it, and it needs no running stack.
 */
export interface DeploySafety {
  configured: boolean;
  breakingPolicy?: 'needs-approval' | 'block';
  checks: Array<{
    service: string;
    compat: CompatResult;
    config: ConfigResult;
    /** Config sources of the environment that the change itself edits (top-relative). */
    configEdited?: string[];
  }>;
}

/** A service whose migrations the change touches, judged from its `vgate migrations` evidence. */
export interface MigrationCheck {
  service: string;
  state: 'safe' | 'needs-approval' | 'blocked' | 'missing';
  /** The migration files the change touches (top-relative). */
  touched: string[];
  reasons: string[];
}

/** How well the tests catch bugs in a service's changed code, from its `vgate mutate` evidence. */
export interface MutationCheck {
  service: string;
  /**
   * pass: at or above policy.mutationScore (or no policy: shown for information); below: under it; unmeasured: no
   * mutant could be judged; missing: no current evidence. Only below, unmeasured and missing with a policy need a human.
   */
  state: 'pass' | 'below' | 'unmeasured' | 'missing';
  score: number | null;
  threshold?: number;
  killed: number;
  survived: number;
  reasons: string[];
  survivors: Array<{
    file: string;
    line: number;
    original: string;
    replacement: string;
    before: string;
    after: string;
    hint?: string;
  }>;
}

/**
 * Whether a service's changed code stays as fast and lean as the merge base's, from its `vgate resources` evidence
 * (docs/resources.md).
 */
export interface ResourcesCheck {
  service: string;
  /**
   * The evidence's verdict, or `missing` when there is no current evidence (none, stale, or from another merge base).
   * breach blocks, always; regressed and inconclusive need a person; missing blocks only with policy.resources required.
   */
  state: 'pass' | 'regressed' | 'breach' | 'inconclusive' | 'missing' | 'not-applicable';
  /** Every finding of current evidence, notes included (they are shown, never decide). Empty when missing. */
  findings: ResourceFinding[];
  /**
   * Why, in words. They decide only when `blocking` (blocked) or when the state is regressed or inconclusive
   * (needs-approval); for unrequired missing evidence they only say why it did not count.
   */
  reasons: string[];
  /** The reasons block the merge: a breach, or required evidence that is missing. */
  blocking: boolean;
}

/**
 * Whether a service's changed code holds up under load, or under a security scan, from its `vgate load` or `vgate dast`
 * evidence (docs/load.md, docs/dast.md): one shape for both (packages/schema/checks.ts).
 */
export interface CheckJudgement {
  service: string;
  kind: 'load' | 'dast';
  /**
   * The evidence's verdict, fail-closed (checkVerdict), or `missing` when no report counts: none, one from a shared
   * environment, or one for another tree. breach blocks, always; needs-review and inconclusive need a person; missing
   * blocks only with the policy; pass and not-applicable decide nothing.
   */
  state: CheckVerdict | 'missing';
  /** Every finding of the report that decided, notes included (they are shown, never decide). Empty when missing. */
  findings: CheckFinding[];
  /** Why, in words. They decide only when `blocking` (blocked) or when a person must look (needs-approval). */
  reasons: string[];
  /** The reasons block the merge: a breach, or required evidence that is missing. */
  blocking: boolean;
  /** Reports that were left out and why (a shared environment, another tree): shown, never counted. */
  ignored?: string[];
}

/** Who wrote the change, when a verified `vgate.claim/1` claim travelled with the evidence. */
export interface AuthorAttestation {
  harness: string;
  family: string;
  model?: string;
  sessionId?: string;
  /** The environment variables the detection rested on, exactly as the claim recorded them. */
  evidence: Record<string, string>;
  /** What the caller declared on the command line, when it did: kept to expose disagreements with the detection. */
  declared?: { harness?: string; model?: string };
  at: string;
}

export interface VerifierCheck {
  state: 'pass' | 'pass-notes' | 'fail' | 'missing' | 'not-required';
  reasons: string[];
  mode?: VerifierReport['mode'];
  lanes?: number;
}

export interface Decision {
  schema: 'vgate.decision/1';
  /** When the decision was made (what `vgate push` dates the evidence by). */
  startedAt?: string;
  durationMs?: number;
  decision: DecisionKind;
  reasons: string[];
  base: string;
  mergeBase: string;
  head: string;
  patchId?: string | null;
  policy: Policy;
  risk: RiskReport;
  services: ServiceDecision[];
  deploy: DeploySafety;
  migrations: MigrationCheck[];
  /** Absent in decisions written before `vgate mutate` existed. */
  mutation?: MutationCheck[];
  /** Absent in decisions written before `vgate resources` existed. */
  resources?: ResourcesCheck[];
  /** Absent in decisions written before `vgate load` existed. */
  load?: CheckJudgement[];
  /** Absent in decisions written before `vgate dast` existed. */
  dast?: CheckJudgement[];
  /** Independent live-app verifier result stacked fail-closed over deterministic gates. */
  verifier?: VerifierCheck;
  /** The attested author, when a verified claim for this tree travelled with the evidence. Absent otherwise. */
  author?: AuthorAttestation;
  /** Flake policy evaluation when live-app flake telemetry is present. */
  flake?: FlakeEvaluation;
  /** Codebase guardrails lint report when present in evidence. */
  lint?: { ok: boolean; violations: number; baselined: number };
  /** Artifact-first review gallery metadata. */
  reviewBundle?: { file: string; artifacts: number };
  knownFailures: Array<KnownFailureHit & { service: string }>;
  changedFiles: number;
  detailsUrl?: string;
  /** Evidence files that were read, and ones that were not usable. */
  evidence: { read: string[]; ignored: string[] };
}

type VerdictEntry = Verdict & { file: string; patchId?: string | null };

interface Evidence {
  verdicts: Map<string, VerdictEntry>;
  /** The worst migrations / mutation / resources report per service, current or not (for a quick look). */
  migrations: Map<string, MigrationsReport & { file: string }>;
  mutation: Map<string, MutationReport & { file: string }>;
  resources: Map<string, ResourcesReport & { file: string }>;
  /**
   * Every such report per service, in file order. The decision judges these: only the ones about this change (its
   * merge base, its tree) count, and the worst of those wins (currentWorst). Picking the worst before checking that it
   * is current would let a stale file hide a current one.
   */
  all: {
    verdicts: Map<string, VerdictEntry[]>;
    migrations: Map<string, Array<MigrationsReport & { file: string }>>;
    mutation: Map<string, Array<MutationReport & { file: string }>>;
    resources: Map<string, Array<ResourcesReport & { file: string }>>;
    /** `vgate load` and `vgate dast` reports per service, in file order (judged by judgeCheck). */
    load: Map<string, Array<CheckReport & { file: string }>>;
    dast: Map<string, Array<CheckReport & { file: string }>>;
  };
  guards: Map<string, Array<GuardReport & { file: string }>>;
  verifier?: VerifierReport & { file: string };
  flake?: FlakeEvaluation & { file: string };
  lint?: LintReport & { file: string };
  signatureErrors: string[];
  read: string[];
  ignored: string[];
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === '.git' ? [] : walk(path);
    return [
      'verdict.json',
      'guard.json',
      'migrations.json',
      'mutation.json',
      RESOURCES_FILE,
      ...CHECK_FILES,
      'verifier.json',
      'flake.json',
      'lint.json',
    ].includes(entry.name)
      ? [path]
      : [];
  });
}

/** The checks decide judges. `invariants.json` is for production monitoring: decide never reads it. */
const CHECK_FILES = [CHECKS.load.file, CHECKS.dast.file];

const FLAKE_RANK: Record<FlakeEvaluation['outcome'], number> = {
  pass: 0,
  quarantined: 1,
  'flaky-passed': 2,
  inconclusive: 3,
  fail: 4,
};

function unwrapSignedEvidence(
  raw: Record<string, unknown>,
  verifyKey: string | undefined,
  shown: string,
): { data?: Record<string, unknown>; sigError?: string } {
  const isEnvelope =
    raw.payload !== undefined &&
    typeof raw.payload === 'object' &&
    raw.payload !== null &&
    raw.signature !== undefined &&
    typeof raw.signature === 'object';
  if (isEnvelope) {
    if (!verifyKey) {
      return { sigError: `${shown}: signed evidence present but no VGATE_SIGNING key configured to verify it` };
    }
    const check = verifyEvidenceSignature(raw as unknown as SignedEnvelope<unknown>, {
      key: verifyKey,
      expectedIssuer: process.env.VGATE_EXPECTED_OIDC_ISSUER,
      expectedRepository: process.env.VGATE_EXPECTED_OIDC_REPO,
    });
    if (!check.ok) return { sigError: `${shown}: ${check.reason ?? 'signature verification failed'}` };
    return { data: raw.payload as Record<string, unknown> };
  }
  if (verifyKey) {
    return { sigError: `${shown}: unsigned evidence rejected (VGATE_SIGNING key is configured)` };
  }
  return { data: raw };
}

/**
 * Every verdict.json and guard.json under `dir`, keyed by service. Of two verdicts of one service the worse wins (a
 * failing or partial run over a complete pass), then the newer: an extra file that claims a pass, whatever date it
 * gives itself, cannot hide a failure.
 */
export function readEvidence(dir: string, cwd: string): Evidence {
  const verifyKey = process.env.VGATE_SIGNING_PUBLIC_KEY ?? process.env.VGATE_SIGNING_KEY;
  const evidence: Evidence = {
    verdicts: new Map(),
    guards: new Map(),
    migrations: new Map(),
    mutation: new Map(),
    resources: new Map(),
    all: {
      verdicts: new Map(),
      migrations: new Map(),
      mutation: new Map(),
      resources: new Map(),
      load: new Map(),
      dast: new Map(),
    },
    signatureErrors: [],
    read: [],
    ignored: [],
  };
  for (const file of walk(dir).sort()) {
    const shown = relative(cwd, file) || file;
    let raw: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      // `null`, a number, a string or an array is not a document: ignored, never a crash further down.
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        evidence.ignored.push(`${shown} (not a JSON object)`);
        continue;
      }
      raw = parsed as Record<string, unknown>;
    } catch {
      evidence.ignored.push(`${shown} (not JSON)`);
      continue;
    }
    const unwrapped = unwrapSignedEvidence(raw, verifyKey, shown);
    if (unwrapped.sigError) {
      evidence.signatureErrors.push(unwrapped.sigError);
      evidence.ignored.push(unwrapped.sigError);
      continue;
    }
    const data = unwrapped.data!;
    if (data.schema === 'vgate.verifier/1') {
      const report = { ...(data as unknown as VerifierReport), file };
      // Fail-closed: FAIL wins over PASS+NOTES which wins over PASS.
      const rank = (v: VerifierReport['verdict']) => (v === 'FAIL' ? 2 : v === 'PASS+NOTES' ? 1 : 0);
      if (!evidence.verifier || rank(report.verdict) >= rank(evidence.verifier.verdict)) evidence.verifier = report;
      evidence.read.push(shown);
      continue;
    }
    if (data.schema === 'vgate.flake/1') {
      const report = { ...(data as unknown as FlakeEvaluation), file };
      // Fail-closed: worst outcome wins (fail > inconclusive > flaky-passed > quarantined > pass).
      if (!evidence.flake || (FLAKE_RANK[report.outcome] ?? 4) >= (FLAKE_RANK[evidence.flake.outcome] ?? 0)) {
        evidence.flake = report;
      }
      evidence.read.push(shown);
      continue;
    }
    if (data.schema === 'vgate.lint/1') {
      const report = { ...(data as unknown as LintReport), file };
      if (!evidence.lint || !report.ok) evidence.lint = report;
      evidence.read.push(shown);
      continue;
    }
    if (typeof data.service !== 'string' || data.service === '') {
      evidence.ignored.push(`${shown} (no service)`);
      continue;
    }
    if (data.schema === 'vgate.verdict/1') {
      const verdict = { ...(data as unknown as Verdict & { patchId?: string | null }), file };
      const previous = evidence.verdicts.get(verdict.service);
      const passed = (v: Verdict) => v.complete === true && v.verdict === 'pass';
      if (
        !previous ||
        (passed(previous) && !passed(verdict)) ||
        (passed(previous) === passed(verdict) && String(verdict.startedAt) > String(previous.startedAt))
      )
        evidence.verdicts.set(verdict.service, verdict);
      collect(evidence.all.verdicts, verdict);
      evidence.read.push(shown);
    } else if (data.schema === 'vgate.guard/1') {
      const report = { ...(data as unknown as GuardReport), file };
      evidence.guards.set(report.service, [...(evidence.guards.get(report.service) ?? []), report]);
      evidence.read.push(shown);
    } else if (data.schema === 'vgate.migrations/1') {
      const report = { ...(data as unknown as MigrationsReport), file };
      const previous = evidence.migrations.get(report.service);
      // The worse verdict wins: an extra file that claims `safe` cannot hide a blocked or risky migration.
      if (!previous || migrationRank(report) > migrationRank(previous)) evidence.migrations.set(report.service, report);
      collect(evidence.all.migrations, report);
      evidence.read.push(shown);
    } else if (data.schema === 'vgate.mutation/1') {
      const report = { ...(data as unknown as MutationReport), file };
      const previous = evidence.mutation.get(report.service);
      // The weaker result wins: an extra file that claims a high score cannot hide a low one.
      if (!previous || mutationRank(report) < mutationRank(previous)) evidence.mutation.set(report.service, report);
      collect(evidence.all.mutation, report);
      evidence.read.push(shown);
    } else if (data.schema === RESOURCES_SCHEMA) {
      const report = { ...(data as unknown as ResourcesReport), file };
      const previous = evidence.resources.get(report.service);
      // The worse result wins: an extra file that claims a pass, or that the change touched nothing, cannot hide a
      // measured leak or regression.
      if (!previous || resourcesRank(report) > resourcesRank(previous)) evidence.resources.set(report.service, report);
      collect(evidence.all.resources, report);
      evidence.read.push(shown);
    } else if (checkKindOf(data.schema) === 'load' || checkKindOf(data.schema) === 'dast') {
      const kind = checkKindOf(data.schema) as 'load' | 'dast';
      collect(evidence.all[kind], { ...(data as unknown as CheckReport), file });
      evidence.read.push(shown);
    } else evidence.ignored.push(`${shown} (unknown schema ${String(data.schema)})`);
  }
  return evidence;
}

function collect<T extends { service: string }>(into: Map<string, T[]>, report: T): void {
  into.set(report.service, [...(into.get(report.service) ?? []), report]);
}

/**
 * Of a service's reports (one, several or none), the worst by `rank` among those about this change: measured against
 * this merge base, on this tree. Only when none is current does the evidence count as missing, and `why` says what
 * was there instead. A stale file can then neither hide a current failure nor stand in for a current pass.
 */
export function currentWorst<T extends { mergeBase?: unknown; commit?: TreeState }>(
  given: T | T[] | undefined,
  mergeBase: string,
  now: TreeState,
  rank: (report: T) => number,
): { report: T } | { why: 'none' } | { why: 'other-base' } | { why: 'stale'; detail: string } {
  const reports = given === undefined ? [] : Array.isArray(given) ? given : [given];
  if (reports.length === 0) return { why: 'none' };
  const sameBase = reports.filter((r) => r.mergeBase === mergeBase);
  if (sameBase.length === 0) return { why: 'other-base' };
  const current = sameBase.filter((r) => staleTree(r.commit, now) === undefined);
  if (current.length === 0) return { why: 'stale', detail: staleTree(sameBase[0].commit, now) ?? 'another tree' };
  // Strictly worse replaces: of equals, the first in file order stays. A rank that is not a number (a malformed score)
  // counts as the worst, so it can neither hide a worse report nor be hidden.
  const ranked = (r: T) => {
    const value = rank(r);
    return Number.isNaN(value) ? Infinity : value;
  };
  return { report: current.reduce((worst, r) => (ranked(r) > ranked(worst) ? r : worst)) };
}

const MIGRATION_WEIGHT: Record<string, number> = { 'not-configured': 0, safe: 1, 'needs-approval': 2, blocked: 3 };
/** A verdict this version does not know is judged missing, which blocks: it ranks above everything. */
const migrationRank = (report: Pick<MigrationsReport, 'verdict'>) => MIGRATION_WEIGHT[report.verdict] ?? 4;

/**
 * Lower is weaker: unmeasured below any score; a score of null counts as -1. "Nothing to mutate" is the strongest
 * claim: a file making it never hides a measured score.
 */
function mutationRank(report: Pick<MutationReport, 'verdict' | 'counts'>): number {
  if (report.verdict === 'not-applicable') return Infinity;
  if (report.verdict === 'unmeasured') return -2;
  return report.counts?.score ?? -1;
}

const RESOURCES_RANK: Record<ResourcesReport['verdict'], number> = {
  'not-applicable': 0,
  pass: 1,
  regressed: 2,
  inconclusive: 3,
  breach: 4,
};

/**
 * The verdict a resources report stands for, fail-closed: its findings can only make it worse (a `block` finding is a
 * breach, an `approve` finding at least a regression, whatever the verdict field says), and a verdict this version does
 * not know is inconclusive.
 */
const resourcesRank = (report: Pick<ResourcesReport, 'verdict' | 'findings'>) =>
  RESOURCES_RANK[resourcesVerdict(report)];

function resourcesVerdict(report: Pick<ResourcesReport, 'verdict' | 'findings'>): ResourcesReport['verdict'] {
  const findings = Array.isArray(report.findings) ? report.findings : [];
  const known = Object.hasOwn(RESOURCES_RANK, report.verdict) ? report.verdict : 'inconclusive';
  const worst = findings.some((f) => f?.severity === 'block')
    ? 'breach'
    : findings.some((f) => f?.severity === 'approve')
      ? 'regressed'
      : known;
  return RESOURCES_RANK[worst] > RESOURCES_RANK[known] ? worst : known;
}

/**
 * Resource budgets of a service whose source code the change touches, from its `vgate resources` evidence: the worst
 * of its current reports. Evidence from another merge base or another tree says nothing about this change: it counts
 * as missing, which blocks only when the project requires the measurement (policy.resources: required). A breach
 * blocks whether or not it was required.
 */
export function judgeResources(
  service: string,
  reports: (ResourcesReport & { file?: string }) | Array<ResourcesReport & { file?: string }> | undefined,
  mergeBase: string,
  now: TreeState,
  required: boolean,
): ResourcesCheck {
  const missing = (why: string): ResourcesCheck => ({
    service,
    state: 'missing',
    findings: [],
    reasons: [
      `${service}: resource budgets not measured: ${why} (run ${CLI} resources --service ${service} --base <base>)`,
    ],
    blocking: required,
  });
  const picked = currentWorst(reports, mergeBase, now, resourcesRank);
  if (!('report' in picked))
    return missing(
      picked.why === 'none'
        ? `no ${RESOURCES_FILE} for this service in the evidence`
        : picked.why === 'other-base'
          ? 'the evidence was measured against another base'
          : `the evidence is stale: ${picked.detail}`,
    );
  const { report } = picked;
  const findings = (Array.isArray(report.findings) ? report.findings : []).filter(
    (f): f is ResourceFinding => typeof f === 'object' && f !== null,
  );
  const headline = Array.isArray(report.reasons) && typeof report.reasons[0] === 'string' ? report.reasons[0] : '';
  const details = (severity: ResourceFinding['severity']) =>
    capReasons(
      service,
      RESOURCES_FILE,
      findings.filter((f) => f.severity === severity).map((f) => `${service}: ${findingText(f)}`),
    );
  const state = resourcesVerdict({ verdict: report.verdict, findings });
  if (state === 'breach') {
    const blocks = details('block');
    return {
      service,
      state,
      findings,
      reasons: blocks.length > 0 ? blocks : [`${service}: resource budgets breached (${headline || 'see the report'})`],
      blocking: true,
    };
  }
  if (state === 'regressed' || state === 'inconclusive') {
    const asks = details('approve');
    const fallback =
      state === 'regressed'
        ? `${service}: uses more resources than the base (${headline || 'see the report'}): a person accepts or rejects it`
        : `${service}: the resource measurement could not tell (${headline || 'see the report'}): a person decides`;
    return { service, state, findings, reasons: asks.length > 0 ? asks : [fallback], blocking: false };
  }
  return { service, state, findings, reasons: [], blocking: false };
}

/** The most finding-derived reasons one service shows per check; the rest is counted, not listed. */
const MAX_REASONS = 10;
const MAX_REASON_CHARS = 300;
const clip = (text: string) => (text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS)}…` : text);

/** At most MAX_REASONS reasons, then one line that counts the rest and names the file that lists them all. */
function capReasons(service: string, file: string, reasons: string[]): string[] {
  if (reasons.length <= MAX_REASONS) return reasons.map(clip);
  return [
    ...reasons.slice(0, MAX_REASONS).map(clip),
    `${service}: and ${reasons.length - MAX_REASONS} more (see ${file})`,
  ];
}

/** staleTree, but a report whose `commit` is not even an object (a hand-written or damaged file) is stale, not a crash. */
function staleCheckTree(commit: unknown, now: TreeState): string | undefined {
  try {
    return staleTree(commit as TreeState | undefined, now);
  } catch {
    return 'it does not say which commit it measured';
  }
}

const CHECK_WORDS: Record<'load' | 'dast', { what: string; command: string }> = {
  load: { what: 'load test', command: 'load' },
  dast: { what: 'security scan', command: 'dast' },
};

/**
 * The load test or security scan of a service whose source code the change touches, from its `vgate load` or
 * `vgate dast` evidence: the worst of the reports that count. A report counts only when it ran in a sealed environment
 * (`sealed: true`: a load or a scan against a shared environment says nothing about this change's code) on this very
 * tree (the reports name no merge base, so only the tree is compared). Anything else counts as missing, which blocks
 * only when the project requires the check (policy.load / policy.dast: required). A breach blocks whether or not it was
 * required; a report that needs review or could not tell needs a person; a verdict this version does not know is
 * inconclusive and a `block` finding is a breach whatever the verdict says (checkVerdict).
 */
export function judgeCheck(
  kind: 'load' | 'dast',
  service: string,
  reports: Array<Partial<CheckReport> & { file?: string }> | undefined,
  now: TreeState,
  required: boolean,
): CheckJudgement {
  const { what, command } = CHECK_WORDS[kind];
  const given = Array.isArray(reports) ? reports : [];
  const shared = given.filter((r) => r.sealed !== true);
  const ignored = shared.map(
    (r) =>
      `${r.file ?? CHECKS[kind].file}: ${typeof r.environment === 'string' ? `ran in ${r.environment}` : 'not marked as run in a sealed environment'}, which says nothing about this change's code: not counted`,
  );
  const missing = (why: string): CheckJudgement => ({
    service,
    kind,
    state: 'missing',
    findings: [],
    reasons: [`${service}: ${what} not run: ${why} (run ${CLI} ${command} --service ${service})`],
    blocking: required,
    ...(ignored.length > 0 ? { ignored } : {}),
  });
  if (given.length === 0) return missing(`no ${CHECKS[kind].file} for this service in the evidence`);
  const sealed = given.filter((r) => r.sealed === true);
  if (sealed.length === 0) return missing('the evidence ran against a shared environment, not a sealed one');
  const stale = sealed.map((r) => staleCheckTree(r.commit, now));
  const current = sealed.filter((_, i) => stale[i] === undefined);
  if (current.length === 0) return missing(`the evidence is stale: ${stale[0]}`);
  // A report of another kind than its schema says (a damaged or hand-edited file) can only make things worse.
  const verdictOf = (r: Partial<CheckReport>): CheckVerdict => {
    const verdict = checkVerdict(r);
    return r.kind !== undefined && r.kind !== kind && CHECK_VERDICT_RANK[verdict] < CHECK_VERDICT_RANK.inconclusive
      ? 'inconclusive'
      : verdict;
  };
  const rank = (r: Partial<CheckReport>) => CHECK_VERDICT_RANK[verdictOf(r)];
  const report = current.reduce((worst, r) => (rank(r) > rank(worst) ? r : worst));
  const state = verdictOf(report);
  const findings = (Array.isArray(report.findings) ? report.findings : []).filter(
    (f): f is CheckFinding => typeof f === 'object' && f !== null,
  );
  const headline = Array.isArray(report.reasons) && typeof report.reasons[0] === 'string' ? report.reasons[0] : '';
  const details = (severity: CheckFinding['severity']) =>
    capReasons(
      service,
      CHECKS[kind].file,
      findings.filter((f) => f.severity === severity).map((f) => `${service}: ${what}: ${String(f.detail)}`),
    );
  const extra = ignored.length > 0 ? { ignored } : {};
  if (state === 'breach') {
    const blocks = details('block');
    return {
      service,
      kind,
      state,
      findings,
      reasons: blocks.length > 0 ? blocks : [`${service}: ${what} breached (${headline || 'see the report'})`],
      blocking: true,
      ...extra,
    };
  }
  if (state === 'needs-review' || state === 'inconclusive') {
    const asks = details('approve');
    const fallback =
      state === 'needs-review'
        ? `${service}: the ${what} needs a person to look (${headline || 'see the report'})`
        : `${service}: the ${what} could not tell (${headline || 'see the report'}): a person decides`;
    // An inconclusive report keeps its headline (why it could not tell) before the findings that ask for a look.
    const reasons = state === 'inconclusive' ? [fallback, ...asks] : asks.length > 0 ? asks : [fallback];
    return { service, kind, state, findings, reasons, blocking: false, ...extra };
  }
  // Nothing to check is only right when the project does not require the check: a service that declares no scenarios
  // while the policy requires them may have lost them in this very change, so a person confirms.
  if (state === 'not-applicable' && required)
    return {
      service,
      kind,
      state,
      findings,
      reasons: [
        `${service}: no ${kind} scenarios declared while policy.${kind} is required: a person confirms the service needs none`,
      ],
      blocking: false,
      ...extra,
    };
  return { service, kind, state, findings, reasons: [], blocking: false, ...extra };
}

/**
 * The test strength of a service whose source code the change touches, from its `vgate mutate` evidence. Evidence from
 * another merge base or another tree says nothing about this change: it counts as missing.
 */
export function judgeMutation(
  service: string,
  reports: (MutationReport & { file?: string }) | Array<MutationReport & { file?: string }> | undefined,
  mergeBase: string,
  now: TreeState,
  threshold: number | undefined,
): MutationCheck {
  const base = { service, score: null, threshold, killed: 0, survived: 0, survivors: [] };
  const missing = (why: string): MutationCheck => ({
    ...base,
    state: 'missing',
    reasons: [`${service}: test strength not measured: ${why}`],
  });
  // The weakest current report: a lower mutationRank is weaker.
  const picked = currentWorst(reports, mergeBase, now, (r) => -mutationRank(r));
  if (!('report' in picked))
    return missing(
      picked.why === 'none'
        ? `no mutation evidence (run ${CLI} mutate --service ${service} --base <base>)`
        : picked.why === 'other-base'
          ? 'the evidence was measured against another base'
          : `the evidence is stale: ${picked.detail}`,
    );
  const { report } = picked;
  const counts = report.counts ?? { killed: 0, survived: 0, score: null };
  const survivors = (report.mutants ?? [])
    .filter((m) => m.status === 'survived')
    .map((m) => ({
      file: m.file,
      line: m.line,
      original: m.original,
      replacement: m.replacement,
      before: m.before,
      after: m.after,
      hint: m.hint,
    }));
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const judged = { ...base, score: counts.score, killed: counts.killed, survived: counts.survived, survivors };
  if (report.verdict === 'not-applicable') return { ...judged, state: 'pass', reasons: [] };
  // A score that is not a finite number (null, or a malformed file's) measured nothing.
  if (typeof counts.score !== 'number' || !Number.isFinite(counts.score))
    return {
      ...judged,
      state: 'unmeasured',
      reasons: [`${service}: no planted bug could be judged (${report.reasons?.[0] ?? 'see the report'})`],
    };
  if (threshold !== undefined && counts.score < threshold)
    return {
      ...judged,
      state: 'below',
      reasons: [
        `${service}: the tests caught ${counts.killed} of ${counts.killed + counts.survived} bugs planted in the changed code (${pct(counts.score)}), below policy.mutationScore ${pct(threshold)}`,
      ],
    };
  return { ...judged, state: 'pass', reasons: [] };
}

/**
 * The migrations a change touches in an affected service, judged from that service's `vgate migrations` evidence.
 * Evidence from another merge base or another tree (commit) says nothing about this change: it counts as missing.
 */
export function judgeMigrations(
  service: string,
  touched: string[],
  reports: (MigrationsReport & { file?: string }) | Array<MigrationsReport & { file?: string }> | undefined,
  mergeBase: string,
  now: TreeState,
): MigrationCheck {
  const missing = (why: string): MigrationCheck => ({
    service,
    state: 'missing',
    touched,
    reasons: [
      `${service}: the change touches ${touched.length} migration file${touched.length === 1 ? '' : 's'}, ${why}`,
    ],
  });
  const picked = currentWorst(reports, mergeBase, now, migrationRank);
  if (!('report' in picked))
    return missing(
      picked.why === 'none'
        ? `but they were not verified (run ${CLI} migrations --service ${service} --base <base>)`
        : picked.why === 'other-base'
          ? 'and their verification ran against another base'
          : `and their verification is stale: ${picked.detail}`,
    );
  const { report } = picked;
  if (report.verdict === 'blocked' || report.verdict === 'needs-approval')
    return {
      service,
      state: report.verdict,
      touched,
      reasons: report.reasons.map((r) => `${service} migrations: ${r}`),
    };
  if (report.verdict !== 'safe') return missing(`but their verification says "${String(report.verdict)}"`);
  return { service, state: 'safe', touched, reasons: [] };
}

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** A verdict computed against other expectations than the working tree's says nothing about this change. */
function staleExpectation(verdict: Verdict, root: string): string | undefined {
  for (const [path, hash] of Object.entries(verdict.expectations ?? {})) {
    const file = resolve(root, path);
    if (!existsSync(file)) return `${path} no longer exists`;
    if (sha256(file) !== hash) return `${path} changed after the gate ran`;
  }
  return undefined;
}

function verdictStaleReason(
  verdict: VerdictEntry,
  root: string,
  now: TreeState,
  currentPatchId?: string | null,
): string | undefined {
  const stale = staleExpectation(verdict, root);
  if (stale) return stale;
  // A verdict from another commit (an earlier push, another branch) or a tree edited since says nothing about this one,
  // unless BOTH trees are clean (no uncommitted edits) and the semantic Patch-ID matches across a clean rebase.
  const otherTree = staleTree(verdict.commit, now);
  if (otherTree) {
    const cleanRebase = !now.dirty && verdict.commit?.dirty !== true;
    const carry = cleanRebase
      ? canCarryVerdict(
          { patchId: verdict.patchId, hasBuildOutputs: verdict.build !== undefined },
          { patchId: currentPatchId },
        )
      : { carry: false, reason: 'uncommitted changes prevent patch-id carry' };
    if (!carry.carry) return otherTree;
  }
  return undefined;
}

function judgeGate(
  verdict: VerdictEntry | undefined,
  root: string,
  now: TreeState,
  currentPatchId?: string | null,
): Pick<ServiceDecision, 'gate' | 'gateDetail'> {
  if (!verdict) return { gate: 'missing', gateDetail: 'no gate verdict in the evidence' };
  const stale = verdictStaleReason(verdict, root, now, currentPatchId);
  if (stale) return { gate: 'missing', gateDetail: `the verdict is stale: ${stale}` };
  if (!verdict.complete)
    return { gate: 'missing', gateDetail: `partial run (${verdict.steps.map((s) => s.name).join(', ')} only)` };
  if (verdict.verdict !== 'pass') {
    const failed = verdict.steps.filter((s) => s.status === 'fail').map((s) => s.name);
    // A sensitive value or a broken line contract in the app's logs fails the gate like a failed test.
    const loggedBadly = (verdict.logs?.findings.total ?? 0) > 0;
    const named = [...failed, ...(loggedBadly ? ['logs'] : [])];
    return {
      gate: 'fail',
      gateDetail: `failed: ${named.join(', ') || 'see the verdict'}${loggedBadly ? ` (${logsSummary(verdict.logs!)})` : ''}`,
    };
  }
  if (!verdict.commit || verdict.commit.sha === null)
    return {
      gate: 'pass',
      gateDetail: 'not bound to a commit (the gate ran outside git): checked by the expectation hashes only',
    };
  return { gate: 'pass' };
}

/** The devices the service declares: emulators and simulators always, real devices only when `hardware` is asked for. */
function declaredMobileDevices(project: ProjectConfig, service: string, hardware = false): string[] {
  const file = join(project.servicesDir, service, 'service.yaml');
  if (!existsSync(file)) return [];
  try {
    const parsed = parseYaml(readFileSync(file, 'utf8')) as Record<string, unknown> | null;
    const mobile =
      parsed && typeof parsed === 'object' ? (parsed.mobile as Record<string, unknown> | undefined) : undefined;
    if (!mobile || typeof mobile !== 'object') return [];
    const keys: string[] = [];
    for (const platform of ['android', 'ios'] as const) {
      const p = mobile[platform] as Record<string, unknown> | undefined;
      if (!p || typeof p !== 'object' || !Array.isArray(p.devices)) continue;
      for (const d of p.devices) {
        if (d && typeof d === 'object') {
          const deviceName = (d as Record<string, unknown>).name;
          if (typeof deviceName === 'string') keys.push(`${platform} ${deviceName}`);
        }
      }
    }
    // Real devices are opt-in: they are demanded only when a verdict selected them (docs/mobile.md, "Real devices").
    const real = (mobile.android as Record<string, unknown> | undefined)?.hardware;
    if (hardware && Array.isArray(real))
      for (const h of real) {
        const name = h && typeof h === 'object' ? (h as Record<string, unknown>).name : undefined;
        if (typeof name === 'string') keys.push(`android ${name} (real device)`);
      }
    return keys;
  } catch {
    return [];
  }
}

interface MergedGateOutcome {
  gate: ServiceDecision['gate'];
  gateDetail?: string;
  tests?: ServiceDecision['tests'];
  coverage?: ServiceDecision['coverage'];
  failures: TestFailure[];
  knownFailures: KnownFailureHit[];
}

/**
 * For a mobile service, merges current per-platform verdicts (same commit/tree, e.g. VGATE_MOBILE_PLATFORMS=android
 * and =ios): complete when the union of devices that ran covers every declared device and every merged verdict passed
 * with all steps. Returns undefined when single-verdict judgeGate applies instead.
 */
function judgeMobileGate(
  all: VerdictEntry[] | undefined,
  project: ProjectConfig,
  service: string,
  now: TreeState,
  currentPatchId?: string | null,
): MergedGateOutcome | undefined {
  if (!all || all.length === 0) return undefined;
  const current = all.filter((v) => verdictStaleReason(v, project.root, now, currentPatchId) === undefined);
  if (current.length === 0 || !current.every((v) => v.mobile !== undefined)) return undefined;
  if (current.length === 1 && current[0].complete) return undefined;

  const combine = (verdicts: VerdictEntry[]) => {
    const withTests = verdicts.filter((v) => v.tests !== undefined);
    const withCoverage = verdicts.filter((v) => v.coverage !== undefined);
    return {
      tests:
        withTests.length > 0
          ? {
              total: withTests.reduce((sum, v) => sum + (v.tests?.total ?? 0), 0),
              failed: withTests.reduce((sum, v) => sum + (v.tests?.failed ?? 0), 0),
              knownFailures: withTests.reduce((sum, v) => sum + (v.tests?.knownFailures?.length ?? 0), 0),
            }
          : undefined,
      coverage:
        withCoverage.length > 0
          ? {
              covered: withCoverage.reduce((sum, v) => sum + (v.coverage?.covered ?? 0), 0),
              demanded: withCoverage.reduce((sum, v) => sum + (v.coverage?.demanded ?? 0), 0),
            }
          : undefined,
      failures: verdicts.flatMap((v) => v.tests?.failures ?? []),
      knownFailures: verdicts.flatMap((v) => v.tests?.knownFailures ?? []),
    };
  };

  const failing = current.filter((v) => v.verdict !== 'pass');
  if (failing.length > 0) {
    const failedSteps = [
      ...new Set(failing.flatMap((v) => v.steps.filter((s) => s.status === 'fail').map((s) => s.name))),
    ];
    return {
      gate: 'fail',
      gateDetail: `failed: ${failedSteps.join(', ') || 'see the verdict'}`,
      ...combine(failing),
    };
  }

  const failedDevices = current.flatMap((v) =>
    v.mobile!.devices.filter((d) => !d.ran && !d.skipped).map((d) => `${d.platform} ${d.name}`),
  );
  if (failedDevices.length > 0) {
    return {
      gate: 'fail',
      gateDetail: `failed devices: ${[...new Set(failedDevices)].join(', ')}`,
      ...combine(current),
    };
  }

  const allStepsRan = (v: Verdict) =>
    STEPS.every((step) => v.steps.some((s) => s.name === step && s.status === 'pass'));
  if (!current.every(allStepsRan)) {
    const missingSteps = [
      ...new Set(
        current.flatMap((v) => STEPS.filter((step) => !v.steps.some((s) => s.name === step && s.status === 'pass'))),
      ),
    ];
    return {
      gate: 'missing',
      gateDetail: `partial run (missing steps: ${missingSteps.join(', ')})`,
      failures: [],
      knownFailures: [],
    };
  }

  // Real devices count only from verdicts that selected them: a verdict without hardware says nothing about it, so a
  // merge of a PR-gate verdict and a hardware verdict demands the phones, and a merge of PR-gate verdicts never does.
  const hardwareSelected = current.some((v) => hardwareSelectedIn(v.mobile!));
  const declared = new Set<string>(declaredMobileDevices(project, service, hardwareSelected));
  const ran = new Set<string>();
  for (const v of current) {
    for (const d of v.mobile!.devices) {
      if (hardwareNotSelected(d)) continue;
      const key = `${d.platform} ${d.name}${d.hardware ? ' (real device)' : ''}`;
      declared.add(key);
      if (d.ran) ran.add(key);
    }
  }
  const missingDevices = [...declared].filter((key) => !ran.has(key)).sort();
  if (declared.size === 0 || missingDevices.length > 0) {
    return {
      gate: 'missing',
      gateDetail:
        missingDevices.length > 0
          ? `partial run (missing devices: ${missingDevices.join(', ')})`
          : 'partial run (no declared devices ran)',
      failures: [],
      knownFailures: [],
    };
  }

  const unbound = current.some((v) => !v.commit || v.commit.sha === null);
  return {
    gate: 'pass',
    ...(unbound
      ? { gateDetail: 'not bound to a commit (the gate ran outside git): checked by the expectation hashes only' }
      : {}),
    ...combine(current),
  };
}

function commitOf(top: string, ref: string): string | undefined {
  const run = git(top, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return run.code === 0 ? run.out.trim() : undefined;
}

function judgeGuard(
  reports: Array<GuardReport & { file: string }> | undefined,
  top: string,
  base: string,
  now: TreeState,
): Pick<ServiceDecision, 'guard' | 'guardDetail' | 'guardFindings'> {
  if (!reports || reports.length === 0)
    return { guard: 'missing', guardDetail: 'the guard did not run', guardFindings: [] };
  const want = commitOf(top, base);
  // A guard run against another base compared the expectations with something else than this change's base.
  const sameBase = reports.filter((r) => want !== undefined && commitOf(top, r.base) === want);
  if (sameBase.length === 0)
    return {
      guard: 'missing',
      guardDetail: `the guard ran against another base (${[...new Set(reports.map((r) => r.base))].join(', ')})`,
      guardFindings: [],
    };
  // And on this change's head: a report from an earlier push judged other expectations than the ones here.
  const current = sameBase.filter((r) => staleTree(r.head, now) === undefined);
  if (current.length === 0)
    return {
      guard: 'missing',
      guardDetail: `the guard report is stale: ${staleTree(sameBase[0].head, now) ?? 'another head'}`,
      guardFindings: [],
    };
  // The same report can reach the evidence twice (an artifact downloaded into two folders): count each finding once.
  const seen = new Set<string>();
  const findings = current
    .flatMap((r) => r.findings ?? [])
    .filter((f) => {
      const key = `${f.rule}\0${f.file}\0${f.detail}`;
      return seen.has(key) ? false : (seen.add(key), true);
    });
  if (current.some((r) => r.decision !== 'auto') || findings.length > 0)
    return { guard: 'needs-human', guardFindings: findings };
  return { guard: 'auto', guardFindings: [] };
}

/**
 * The author claim for the tree being judged, from the evidence directory, when it verifies. A claim that is missing,
 * that is not a readable `vgate.claim/1`, that is signed but cannot be verified (no key configured, or another key),
 * or that names another commit or another working tree is *absent*: never trusted. The reason is returned so the
 * decision can say why, in `evidence.ignored`.
 */
export function readAuthorClaim(
  evidenceDir: string,
  tree: TreeState,
  verifyKey: string | undefined,
): { claim?: AuthorClaim; reason?: string } {
  const file = claimPath(evidenceDir, tree.sha);
  const claim = readClaim(file);
  if (!claim) return { reason: existsSync(file) ? `not a readable ${CLAIM_SCHEMA} author claim` : undefined };
  if (!verifyKey) return { reason: 'the author claim is signed but no VGATE_SIGNING key is configured to verify it' };
  const checked = verifyClaim(claim, verifyKey);
  if (!checked.ok || !checked.claim) return { reason: checked.reason ?? 'the author claim did not verify' };
  if (checked.claim.tree.headSha !== tree.sha)
    return { reason: 'the author claim describes another commit than the one judged' };
  if (tree.fingerprint === null || checked.claim.tree.fingerprint !== tree.fingerprint)
    return { reason: 'the author claim describes another working tree than the one judged' };
  return { claim: checked.claim };
}

/**
 * Separation of powers where one side is now attested: the claim says which vendor family wrote the change, so a
 * verifier lane in that same family (or one whose family cannot be resolved) cannot show independence, and a verifier
 * report that names another author than the claim disagrees with it. Only meaningful with a verified claim.
 */
export function separationOfPowers(
  authorFamily: string,
  report: VerifierReport | undefined,
): { ok: boolean; reasons: string[] } {
  if (!report || authorFamily === 'unknown') return { ok: true, reasons: [] };
  const reasons: string[] = [];
  for (const lane of report.lanes) {
    const family = typeof lane.family === 'string' && lane.family.trim() !== '' ? lane.family.trim() : 'unknown';
    if (family === 'unknown')
      reasons.push(
        `separation of powers: verifier lane "${lane.lane}" (${lane.harness}) records no vendor family, so that its verification is independent of the ${authorFamily} author cannot be shown`,
      );
    else if (family === authorFamily)
      reasons.push(
        `separation of powers: the change was written by a ${authorFamily} agent (attested claim) and verified by "${lane.lane}" (${lane.harness}), which runs in that same vendor family: a person confirms the verification is independent`,
      );
  }
  const recorded = typeof report.authorFamily === 'string' ? report.authorFamily.trim() : '';
  if (recorded !== '' && recorded !== 'unknown' && recorded !== authorFamily)
    reasons.push(
      `the verifier's report names "${recorded}" as the author's vendor family, the attested claim says "${authorFamily}": a person confirms which agent wrote the change`,
    );
  return { ok: reasons.length === 0, reasons };
}

/** What `decision.json` records about an attested author. */
function authorAttestation(claim: AuthorClaim): AuthorAttestation {
  const { detected } = claim;
  return {
    harness: detected.harness,
    family: detected.family,
    ...(detected.model ? { model: detected.model } : {}),
    ...(detected.sessionId ? { sessionId: detected.sessionId } : {}),
    evidence: detected.evidence,
    ...(claim.declared ? { declared: claim.declared } : {}),
    at: claim.at,
  };
}

export interface DecideOptions {
  base: string | undefined;
  evidence: string | undefined;
  detailsUrl?: string;
}

/** The decision itself: pure over its inputs, so the rules can be tested without CI. */
export function decideFrom(input: {
  affected: string[];
  risk: RiskReport;
  policy: Policy;
  services: ServiceDecision[];
  deploy?: DeploySafety;
  migrations?: MigrationCheck[];
  mutation?: MutationCheck[];
  resources?: ResourcesCheck[];
  load?: CheckJudgement[];
  dast?: CheckJudgement[];
  verifier?: VerifierCheck;
  flake?: FlakeEvaluation;
  lint?: { ok: boolean; violations: number };
  signatureErrors?: string[];
  /** The verified author claim for this tree, when the evidence carried one: read and verified by the caller. */
  claim?: AuthorClaim;
  /** `hooks.requireClaim`: without a verified claim, authorship is unattested and a person approves. */
  requireClaim?: boolean;
  /** Separation-of-powers findings about the attested author and the verifier, judged by the caller. */
  separation?: { ok: boolean; reasons: string[] };
}): { decision: DecisionKind; reasons: string[] } {
  const reasons: string[] = [];
  const affected = input.services.filter((s) => s.change === 'affected');
  const notGreen = affected.filter((s) => s.gate !== 'pass');
  const checks = input.deploy?.checks ?? [];
  const block = input.deploy?.breakingPolicy === 'block';
  const blocked = [
    ...(input.signatureErrors ?? []),
    ...(input.lint && !input.lint.ok ? [`guardrails lint failed (${input.lint.violations} violation(s))`] : []),
    ...notGreen.map((s) => `${s.name}: gate ${s.gate === 'fail' ? 'failed' : 'evidence missing'} (${s.gateDetail})`),
    // Deploying would fail: the code needs a setting the environment does not have.
    ...checks.filter((c) => c.config.state === 'missing').map((c) => describeMissing(c.service, c.config)),
    ...(block ? checks.filter((c) => c.compat.state === 'breaking').map((c) => breakingReason(c)) : []),
    // A migration that does not apply, cannot be undone or breaks the running version; or one nobody verified.
    ...(input.migrations ?? []).filter((m) => m.state === 'blocked' || m.state === 'missing').flatMap((m) => m.reasons),
    // A measured leak or a ceiling broken (required or not); or a measurement the project requires that nobody made.
    ...(input.resources ?? []).filter((r) => r.blocking).flatMap((r) => r.reasons),
    // A broken budget or an unaccepted High or Medium alert (required or not); or a check the project requires that
    // nobody ran against this change.
    ...[...(input.load ?? []), ...(input.dast ?? [])].filter((c) => c.blocking).flatMap((c) => c.reasons),
    // Stacked fail-closed AI verifier: FAIL or missing required verifier blocks; PASS can never override red gates.
    ...(input.verifier && (input.verifier.state === 'fail' || input.verifier.state === 'missing')
      ? input.verifier.reasons
      : []),
    ...(input.flake && input.flake.outcome === 'fail' ? input.flake.reasons : []),
  ];
  if (blocked.length > 0) return { decision: 'blocked', reasons: blocked };
  if (input.verifier && input.verifier.state === 'pass-notes') reasons.push(...input.verifier.reasons);
  if (input.flake && input.flake.outcome === 'inconclusive')
    reasons.push(
      ...(input.flake.reasons.length > 0
        ? input.flake.reasons
        : ['live-app verification was inconclusive due to unquarantined flaky test(s)']),
    );
  for (const c of checks) {
    if (c.compat.state === 'breaking') reasons.push(breakingReason(c));
    if (c.compat.state === 'unknown')
      reasons.push(
        `${c.service} → ${c.compat.environment}: compatibility with the deployed version was not checked (${c.compat.note})`,
      );
    // The change wrote the declaration it is checked against: only a person can say the setting really exists there.
    if (c.configEdited && c.configEdited.length > 0)
      reasons.push(
        `${c.service} → ${c.config.environment}: the change edits ${c.configEdited.join(', ')}, which declares what ${c.config.environment} provides: a person confirms the settings exist there`,
      );
    if (c.config.state === 'unknown')
      reasons.push(
        `${c.service} → ${c.config.environment}: the environment's configuration was not checked (${c.config.notes[0] ?? 'unreadable'})`,
      );
  }
  for (const m of input.migrations ?? []) if (m.state === 'needs-approval') reasons.push(...m.reasons);
  // Slower or hungrier than the base, or a run that could not tell: a person accepts or rejects it.
  for (const r of input.resources ?? [])
    if (!r.blocking && (r.state === 'regressed' || r.state === 'inconclusive')) reasons.push(...r.reasons);
  // A load test or scan that needs a look or could not tell: a person decides, it never passes by default.
  // (and a service that declares nothing to check while the policy requires it: its reason says a person confirms).
  for (const c of [...(input.load ?? []), ...(input.dast ?? [])])
    if (!c.blocking && c.state !== 'missing' && c.reasons.length > 0) reasons.push(...c.reasons);
  // Weak or unmeasured tests need a person only where the project asks for a score (policy.mutationScore).
  if (input.policy.mutationScore !== undefined)
    for (const m of input.mutation ?? []) if (m.state !== 'pass') reasons.push(...m.reasons);
  for (const s of input.services) {
    if (s.change === 'deleted') reasons.push(`${s.name}: the service was deleted, with all its expectations`);
    if (s.guard === 'needs-human')
      reasons.push(
        `${s.name}: the guard found ${s.guardFindings.length} weakened expectation${s.guardFindings.length === 1 ? '' : 's'}`,
      );
    else if (s.guard === 'missing') reasons.push(`${s.name}: ${s.guardDetail}`);
    // A service that asked for its logs to be judged and could not be: a person confirms what the app logs. A service
    // that did not ask is only told (the decision comment); never a pass on nothing, never a block either.
    if (s.change === 'affected' && s.logs?.declared && s.logs.unmeasured)
      reasons.push(`${s.name}: the logs were not measured (${s.logs.unmeasured}): a person confirms what the app logs`);
  }
  const judge = input.risk.matches.filter((m) => m.judge).map((m) => m.file);
  if (judge.length > 0)
    reasons.push(
      `the change edits the files that decide how changes are judged (${judge.slice(0, 3).join(', ')}${judge.length > 3 ? ` +${judge.length - 3}` : ''}): a person approves this whatever policy.autoMerge says`,
    );
  // Taste vs. Mechanical boundary: user-facing UX/UI changes always require human taste & dogfooding approval.
  const uxFiles = input.risk.matches.filter((m) => m.ux).map((m) => m.file);
  if (uxFiles.length > 0)
    reasons.push(
      `the change touches user-facing UX/UI files (${uxFiles.slice(0, 3).join(', ')}${uxFiles.length > 3 ? ` +${uxFiles.length - 3}` : ''}): requires human taste and dogfooding approval`,
    );
  if (tierAbove(input.risk.tier, input.policy.autoMerge))
    reasons.push(
      input.policy.autoMerge === 'none'
        ? `policy: every change needs a human (policy.autoMerge: none in vgate.yaml)`
        : `risk ${input.risk.tier} is above what may merge alone (policy.autoMerge: ${input.policy.autoMerge})`,
    );
  // Authorship nobody attested, when the project asks for a claim: a person confirms who wrote this. Never a block.
  if (input.requireClaim === true && !input.claim)
    reasons.push(
      'authorship could not be attested: no verified author claim travels with the evidence for this change (hooks.requireClaim in vgate.yaml), so a person confirms which agent wrote it before it merges',
    );
  if (input.separation && !input.separation.ok) reasons.push(...input.separation.reasons);
  if (reasons.length > 0) return { decision: 'needs-approval', reasons };
  if (input.affected.length === 0) return { decision: 'merge', reasons: ['no service is affected by this change'] };
  return {
    decision: 'merge',
    reasons: [
      `${affected.length} affected service${affected.length === 1 ? '' : 's'} verified; no expectation weakened; risk ${input.risk.tier}`,
    ],
  };
}

function breakingReason(c: DeploySafety['checks'][number]): string {
  const n = c.compat.breaking.length;
  return `${c.service} → ${c.compat.environment}: breaks ${n} thing${n === 1 ? '' : 's'} that clients of the deployed version (${c.compat.source}) rely on: ${c.compat.breaking[0]}${n > 1 ? ' …' : ''}`;
}

const PLAIN: Record<string, string> = {
  'contract-breaking': 'The API contract loses or narrows something clients may rely on',
  'plan-weakened': 'The test plan drops or excludes a scenario',
  'config-loosened': 'A verification rule was relaxed',
  'known-failure-added': 'A failure is newly tolerated',
  'tests-weakened': 'Tests were removed or now check less',
  'machinery-changed': 'The verification setup itself changed',
};

/**
 * Text that reaches the comment from names and messages (service and file names, scenario titles, failure messages:
 * all of them under the pull request's control) is shown as text, never as markup: no raw HTML, no links or images,
 * no table or line breaks, no @mentions, and no second `<!-- vgate:decision -->` marker.
 */
export function mdText(value: unknown): string {
  return String(value)
    .replace(/[\r\n\t\v\f\u2028\u2029]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]#!|~]/g, (char) => `\\${char}`)
    .replace(/@/g, '@\u200b');
}

/** A code span that holds any text: a fence longer than the longest backtick run in it, on one line. */
export function mdCode(value: unknown): string {
  // Literal inside the span, but kept from spelling the comment marker, which finds the comment to update.
  const text = String(value)
    .replace(/[\r\n\t\v\f\u2028\u2029]+/g, ' ')
    .replace(/<!--/g, '<!-\u200b-');
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') || text === '' ? ' ' : '';
  // A pipe splits a table cell even inside a code span; these spans are only used outside tables, so it stays.
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** "Safe to deploy": per affected service and environment, in words; one line when it is not configured. */
function renderDeploy(deploy: DeploySafety | undefined): string[] {
  if (!deploy || !deploy.configured)
    return ['**Safe to deploy:** not checked (no `deploy:` in vgate.yaml, see docs/deploy-safety.md)', ''];
  if (deploy.checks.length === 0) return ['**Safe to deploy:** no affected service to check', ''];
  const lines = ['**Safe to deploy**', ''];
  for (const { service, compat, config } of deploy.checks) {
    const contract = {
      compatible: `✅ compatible with what runs there${compat.source ? ` (${mdText(compat.source)})` : ''}`,
      breaking: `❌ breaks clients of the deployed version (${mdText(compat.source ?? '?')})`,
      unknown: `⚪ contract not checked: ${mdText(compat.note ?? 'unknown')}`,
      'not-configured': '➖ contract: no source configured',
    }[compat.state];
    const settings = {
      complete: `✅ all ${config.required.length} required settings present`,
      missing: `❌ missing settings: ${config.missing.map((k) => mdCode(k)).join(', ')}`,
      unknown: `⚪ settings not checked: ${mdText(config.notes[0] ?? 'unknown')}`,
      'not-configured': '➖ settings: nothing declared',
    }[config.state];
    lines.push(`- ${mdText(service)} → ${mdText(compat.environment)}: ${contract}; ${settings}`);
    for (const b of compat.breaking.slice(0, 5)) lines.push(`  - breaks: ${mdText(b)}`);
    if (compat.breaking.length > 5) lines.push(`  - … and ${compat.breaking.length - 5} more`);
    if (compat.note && compat.state === 'compatible') lines.push(`  - ${mdText(compat.note)}`);
    for (const k of config.newlyRequired) lines.push(`  - ${mdCode(k)} is newly required by this change`);
  }
  lines.push('');
  return lines;
}

/** The migrations of the change: what was checked, in words. Nothing when the change touches none. */
function renderMigrations(checks: MigrationCheck[]): string[] {
  if (checks.length === 0) return [];
  const lines = ['**Database migrations**', ''];
  for (const m of checks) {
    const state = {
      safe: '✅ apply, undo, and the deployed version keeps working on the new schema',
      'needs-approval': '🟡 risky for the running version, or not fully verified: a person decides',
      blocked: '❌ not safe to deploy',
      missing: '⚪ not verified',
    }[m.state];
    lines.push(`- ${mdText(m.service)} (${m.touched.length} file${m.touched.length === 1 ? '' : 's'}): ${state}`);
    for (const r of m.reasons.slice(0, 5)) lines.push(`  - ${mdText(r)}`);
  }
  lines.push('');
  return lines;
}

/** How well the tests catch bugs in the changed code; nothing when it was neither required nor measured. */
function renderMutation(checks: MutationCheck[], threshold: number | undefined): string[] {
  if (checks.length === 0) return [];
  const pct = (n: number | null | undefined) => (n === null || n === undefined ? '-' : `${Math.round(n * 100)}%`);
  const lines = [
    `**Test strength** (bugs planted in the changed code that the tests caught${threshold !== undefined ? `; policy ${pct(threshold)}` : ''})`,
    '',
  ];
  for (const m of checks) {
    const state = {
      pass: `✅ ${pct(m.score)} (${m.killed} of ${m.killed + m.survived})`,
      below: `🟡 ${pct(m.score)} (${m.killed} of ${m.killed + m.survived}): below the policy`,
      unmeasured: '⚪ not measured: no planted bug could be judged',
      missing: '⚪ not measured',
    }[m.state];
    lines.push(`- ${mdText(m.service)}: ${state}`);
    if (m.state === 'missing' || m.state === 'unmeasured') for (const r of m.reasons) lines.push(`  - ${mdText(r)}`);
    // The change itself, not the whole line: `>=` → `>` at the place, and what scenario would have caught it.
    for (const s of m.survivors.slice(0, 5))
      lines.push(
        `  - survived ${mdCode(`${s.file}:${s.line}`)}: ${mdCode(s.original)} → ${mdCode(s.replacement === '' ? '(removed)' : s.replacement)}${s.hint ? ` (${mdText(s.hint.replace(/^.*?: /, ''))})` : ''}`,
      );
    if (m.survivors.length > 5) lines.push(`  - … and ${m.survivors.length - 5} more survivors (see the details)`);
  }
  lines.push('');
  return lines;
}

const SEVERITY_WORDS: Record<ResourceFinding['severity'], string> = {
  block: 'blocks',
  approve: 'needs a person',
  note: 'note',
};
const SEVERITY_ORDER: Record<ResourceFinding['severity'], number> = { block: 0, approve: 1, note: 2 };
/** A finding's severity is untrusted JSON: only the table's own entries answer (not `__proto__`, `constructor`...). */
const severityOrder = (severity: unknown): number =>
  typeof severity === 'string' && Object.hasOwn(SEVERITY_ORDER, severity)
    ? SEVERITY_ORDER[severity as ResourceFinding['severity']]
    : 3;
const severityWord = (severity: unknown): string =>
  typeof severity === 'string' && Object.hasOwn(SEVERITY_WORDS, severity)
    ? SEVERITY_WORDS[severity as ResourceFinding['severity']]
    : mdText(String(severity));
const SIGNAL_WORDS: Record<ResourceFinding['signal'], string> = {
  fds: 'open files',
  tcp: 'connections',
  threads: 'threads',
  memory: 'memory',
  latency: 'response time',
  cpu: 'CPU time',
  workload: 'the test run',
  queries: 'database statements',
  calls: 'calls to a dependency',
  bytes: 'response size',
  sizing: 'cluster sizing',
  profile: 'profiling',
};

/**
 * What a finding says, with the functions the profile diff blames after it (`explainedBy`, docs/resources.md): the
 * reviewer sees the cause next to the finding. The list is untrusted JSON: at most 3 strings, each cut short.
 */
export function findingText(f: Pick<ResourceFinding, 'detail' | 'explainedBy'>): string {
  const lines = (Array.isArray(f.explainedBy) ? f.explainedBy : [])
    .filter((l): l is string => typeof l === 'string' && l !== '')
    .slice(0, 3)
    .map((l) => (l.length > 160 ? `${l.slice(0, 160)}…` : l));
  return lines.length > 0 ? `${String(f.detail)} Where the profile points: ${lines.join('; ')}.` : String(f.detail);
}

/** A measured number for a table cell: '-' when unmeasured, at most two decimals. */
function measured(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value * 100) / 100) : '-';
}

/** Leaks, latency, memory and CPU of the changed code against the merge base's; nothing when none was judged. */
function renderResources(checks: ResourcesCheck[]): string[] {
  if (checks.length === 0) return [];
  const lines = ["**Resource budgets** (the change's code against the merge base's, under the same tests)", ''];
  for (const r of checks) {
    const state = {
      pass: '✅ within budget, no leak',
      'not-applicable': '➖ the change touches none of its code',
      regressed: '🟡 slower or hungrier than the base: a person accepts or rejects it',
      inconclusive: '🟡 the measurement could not tell: a person decides',
      breach: '❌ a leak or a broken limit: the change must fix it',
      missing: r.blocking ? '❌ not measured, and the project requires it' : '⚪ not measured for this change',
    }[r.state];
    lines.push(`- ${mdText(r.service)}: ${state}`);
    if (r.state === 'missing')
      for (const reason of r.reasons) lines.push(`  - ${mdText(reason.replace(`${r.service}: `, ''))}`);
  }
  lines.push('');
  for (const r of checks.filter((c) => c.findings.length > 0)) {
    const shown = [...r.findings].sort((a, b) => severityOrder(a.severity) - severityOrder(b.severity));
    lines.push(
      `**${mdText(r.service)}: what was measured**`,
      '',
      '| | Signal | What | Base | Head | Limit |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const f of shown.slice(0, 15)) {
      const words = Object.hasOwn(SIGNAL_WORDS, f.signal) ? SIGNAL_WORDS[f.signal] : mdText(f.signal);
      const signal = f.operation ? `${words} (${mdText(f.operation)})` : words;
      lines.push(
        `| ${severityWord(f.severity)} | ${signal} | ${mdText(clip(findingText(f)))} | ${measured(f.base)} | ${measured(f.head)} | ${measured(f.limit)} |`,
      );
    }
    if (shown.length > 15) lines.push('', `… and ${shown.length - 15} more (see resources.json)`);
    lines.push('');
  }
  return lines;
}

/** Budgets or alerts of one quality check (load or dast) per service; nothing when none was judged. */
function renderChecks(kind: 'load' | 'dast', checks: CheckJudgement[]): string[] {
  if (checks.length === 0) return [];
  const title = kind === 'load' ? 'Load test' : 'Security scan (DAST)';
  const lines = [`**${title}** (the change's own app, in a sealed environment)`, ''];
  for (const c of checks) {
    const state = {
      pass: kind === 'load' ? '✅ every budget held' : '✅ no unaccepted alert',
      'not-applicable':
        c.reasons.length > 0
          ? '🟡 no scenarios declared while the policy requires the check: a person confirms the service needs none'
          : '➖ nothing to check',
      'needs-review': '🟡 a person must look',
      inconclusive: '🟡 the check could not tell: a person decides',
      breach:
        kind === 'load'
          ? '❌ a budget is broken: the change must fix it'
          : '❌ an unaccepted alert: fix it or accept it',
      missing: c.blocking ? '❌ not run, and the project requires it' : '⚪ not run for this change',
    }[c.state];
    lines.push(`- ${mdText(c.service)}: ${state}`);
    if (c.state === 'missing')
      for (const reason of c.reasons) lines.push(`  - ${mdText(reason.replace(`${c.service}: `, ''))}`);
    for (const note of (c.ignored ?? []).slice(0, 3)) lines.push(`  - ${mdText(clip(note))}`);
    if ((c.ignored ?? []).length > 3) lines.push(`  - and ${(c.ignored ?? []).length - 3} more reports not counted`);
  }
  lines.push('');
  for (const c of checks.filter((x) => x.findings.length > 0)) {
    const shown = [...c.findings].sort((a, b) => severityOrder(a.severity) - severityOrder(b.severity));
    lines.push(`**${mdText(c.service)}: what was found**`, '', '| | What | Detail |', '| --- | --- | --- |');
    for (const f of shown.slice(0, 15))
      lines.push(`| ${severityWord(f.severity)} | ${mdText(clip(String(f.id)))} | ${mdText(clip(String(f.detail)))} |`);
    if (shown.length > 15) lines.push('', `… and ${shown.length - 15} more (see ${CHECKS[kind].file})`);
    lines.push('');
  }
  return lines;
}

/** GitHub refuses a comment over 65536 characters; the marker at the top stays, the rest is cut at a line. */
export const COMMENT_LIMIT = 60_000;
export function capComment(text: string): string {
  if (text.length <= COMMENT_LIMIT) return text;
  const cut = text.lastIndexOf('\n', COMMENT_LIMIT - 200);
  return `${text.slice(0, cut > 0 ? cut : COMMENT_LIMIT - 200)}\n\n… the comment was cut to fit the pull request limit: see decision.json for everything\n`;
}

export function renderMarkdown(d: Decision): string {
  const banner =
    d.decision === 'merge'
      ? `### ✅ Verified: may merge`
      : d.decision === 'needs-approval'
        ? `### 🟡 Needs a human approval`
        : `### ❌ Blocked`;
  const lines = [DECISION_MARKER, banner, '', ...d.reasons.map((r) => `- ${mdText(r)}`), ''];
  if (d.services.length > 0) {
    lines.push('| Service | Gate | Tests | Coverage | Guard |', '| --- | --- | --- | --- | --- |');
    for (const s of d.services) {
      const gate = { pass: '✅ pass', fail: '❌ fail', missing: '⚪ missing' }[s.gate];
      const guard = { auto: '✅ nothing weakened', 'needs-human': '🟡 needs a human', missing: '⚪ did not run' }[
        s.guard
      ];
      const tests = s.tests
        ? `${s.tests.total - s.tests.failed - s.tests.knownFailures} passed, ${s.tests.failed} failed` +
          (s.tests.knownFailures > 0 ? `, ${s.tests.knownFailures} known` : '')
        : '-';
      const coverage = s.coverage ? `${s.coverage.covered}/${s.coverage.demanded}` : '-';
      lines.push(
        `| ${mdText(s.name)}${s.change === 'deleted' ? ' (deleted)' : ''} | ${gate} | ${tests} | ${coverage} | ${guard} |`,
      );
    }
    lines.push('');
  }
  lines.push(...renderDeploy(d.deploy));
  lines.push(...renderMigrations(d.migrations ?? []));
  lines.push(...renderMutation(d.mutation ?? [], d.policy.mutationScore));
  lines.push(...renderResources(d.resources ?? []));
  lines.push(...renderChecks('load', d.load ?? []));
  lines.push(...renderChecks('dast', d.dast ?? []));
  if (d.lint) {
    lines.push(
      `**Guardrails lint**: ${d.lint.ok ? '✅ pass' : `❌ fail (${d.lint.violations} violation(s))`} (${d.lint.baselined} baselined)`,
      '',
    );
  }
  if (d.author) {
    const who = `${mdText(d.author.harness)} / ${mdText(d.author.family)}`;
    lines.push(
      `**Author (attested)**: ${who}${d.author.model ? ` (${mdCode(d.author.model)})` : ''}${d.author.sessionId ? `, session ${mdCode(d.author.sessionId)}` : ''}`,
      '',
    );
  }
  if (d.verifier && d.verifier.state !== 'not-required') {
    const icon = d.verifier.state === 'pass' ? '✅' : d.verifier.state === 'pass-notes' ? '🟡' : '❌';
    lines.push(
      `**Independent verifier**: ${icon} ${mdText(d.verifier.state)}${d.verifier.mode ? ` (${mdText(d.verifier.mode)}, ${d.verifier.lanes ?? 0} lane(s))` : ''}`,
      '',
    );
  }
  if (d.flake && d.flake.outcome !== 'pass') {
    lines.push(`**Flake policy**: ${mdText(d.flake.outcome)}`, '');
  }
  for (const s of d.services.filter((x) => x.failures.length > 0 || (x.gate !== 'pass' && x.gateDetail))) {
    lines.push(`**${mdText(s.name)}: what failed**`, '');
    if (s.gateDetail) lines.push(`- ${mdText(s.gateDetail)}`);
    for (const f of s.failures.slice(0, SHOWN))
      lines.push(
        `- ${f.id ? `${mdCode(f.id)} ` : ''}${mdCode(`${f.file}${f.line ? `:${f.line}` : ''}`)}: ${mdText(f.message)}`,
      );
    if (s.failures.length > SHOWN) lines.push(`- … and ${s.failures.length - SHOWN} more (see the details)`);
    lines.push('');
  }
  // The logs of a service that did not ask for them to be judged: said, never decisive.
  for (const s of d.services.filter((x) => x.logs && !x.logs.declared && x.logs.unmeasured))
    lines.push(`**${mdText(s.name)}: logs not measured**: ${mdText(clip(s.logs!.unmeasured!))}`, '');
  const findings = d.services.flatMap((s) => s.guardFindings.map((f) => ({ ...f, service: s.name })));
  if (findings.length > 0) {
    lines.push('**What a human must look at**', '');
    for (const f of findings.slice(0, 25))
      lines.push(`- ${PLAIN[f.rule] ?? mdText(f.rule)} (${mdText(f.service)}, ${mdCode(f.file)}): ${mdText(f.detail)}`);
    if (findings.length > 25) lines.push(`- … and ${findings.length - 25} more`);
    lines.push('');
  }
  if (d.risk.matches.length > 0) {
    lines.push(
      `**Risk: ${d.risk.tier}** (${d.risk.rules === 'built-in' ? 'built-in rules' : 'rules in vgate.yaml'})`,
      '',
    );
    for (const m of d.risk.matches.slice(0, 15))
      lines.push(`- ${m.tier}: ${mdCode(m.file)}${m.reason ? ` (${mdText(m.reason)})` : ''}`);
    if (d.risk.matches.length > 15) lines.push(`- … and ${d.risk.matches.length - 15} more`);
    lines.push('');
  }
  if (d.knownFailures.length > 0) {
    lines.push('**Known failures tolerated** (each has a ticket and an expiry date)', '');
    for (const k of d.knownFailures.slice(0, SHOWN))
      lines.push(`- ${mdCode(k.id)} (${mdText(k.service)}): ${mdText(k.ticket)}`);
    lines.push('');
  }
  const footer = [`${d.changedFiles} changed files`, `base ${mdText(d.base)}`, `head ${mdText(d.head)}`];
  // The details link comes from the CI job (--details-url), not from the change; only an http(s) URL becomes a link.
  if (d.detailsUrl && /^https?:\/\/[^\s()<>]+$/.test(d.detailsUrl))
    footer.push(`[evidence and reports](${d.detailsUrl})`);
  lines.push(`<sub>vgate · ${footer.join(' · ')}</sub>`, '');
  return capComment(lines.join('\n'));
}

/** Compatibility and configuration of every affected service in every environment of `deploy:`. */
export async function deploySafety(
  project: ProjectConfig,
  services: string[],
  mergeBase: string,
  /** The change's files (top-relative) and top level, to tell which config sources it edits. */
  change?: { files: string[]; top: string },
): Promise<DeploySafety> {
  if (!project.deploy) return { configured: false, checks: [] };
  const checks: DeploySafety['checks'] = [];
  for (const service of services) {
    const sources = serviceSources(project, service);
    for (const env of project.deploy.environments) {
      const compat: CompatResult =
        'error' in sources
          ? { environment: env.name, state: 'unknown', breaking: [], additive: [], note: sources.error }
          : await compatFor(sources, env);
      const configEdited = change
        ? env.config
            .map((source) =>
              relative(change.top, join(realpathSync(project.root), source.file))
                .split('\\')
                .join('/'),
            )
            .filter((file) => change.files.includes(file))
        : [];
      checks.push({ service, compat, config: configFor(project, service, env, mergeBase), configEdited });
    }
  }
  return { configured: true, breakingPolicy: project.deploy.policy.breaking, checks };
}

export async function decide(project: ProjectConfig, options: DecideOptions): Promise<Result> {
  if (!options.evidence)
    throw new UsageError(
      `Pass --evidence <dir>: where the gate and guard reports are, e.g. ${CLI} decide --base origin/main --evidence reports`,
    );
  const decideStarted = new Date();
  const evidenceDir = resolve(options.evidence);
  if (!existsSync(evidenceDir)) throw new UsageError(`No evidence directory at ${evidenceDir}`);
  const jsonFile = join(project.reportsDir, 'decision.json');
  const mdFile = join(project.reportsDir, 'decision.md');
  // An earlier decision (or one committed with the change) must not outlive a run that stops before deciding.
  for (const file of [jsonFile, mdFile]) rmSync(file, { force: true });
  const change = changeSet(project, options.base);
  if ('result' in change) return { ...change.result, command: 'decide' };
  // Security invariant: read trunk's vgate.yaml & guardrails.yaml presence from change.mergeBase when judging a PR so
  // PR edits to vgate.yaml or deleting guardrails.yaml cannot downgrade hard-blocked gates into needs-approval.
  const relProject = relative(change.top, realpathSync(project.root)).split('\\').join('/');
  const projectPrefix = relProject === '' ? '' : `${relProject}/`;
  const trunkVgateRun = git(change.top, ['show', `${change.mergeBase}:${projectPrefix}vgate.yaml`]);
  const trunkVgate =
    trunkVgateRun.code === 0
      ? (() => {
          try {
            const parsed: unknown = parseYaml(trunkVgateRun.out);
            return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : undefined;
          } catch {
            return undefined;
          }
        })()
      : undefined;
  const effectivePolicy: Policy = (() => {
    const tp = trunkVgate?.policy;
    if (tp && typeof tp === 'object' && !Array.isArray(tp)) {
      const r = tp as Record<string, unknown>;
      const am = r.autoMerge;
      const autoMerge: Policy['autoMerge'] =
        am === 'none' || am === 'low' || am === 'medium' || am === 'high' ? am : project.policy.autoMerge;
      const ms = typeof r.mutationScore === 'number' ? r.mutationScore : project.policy.mutationScore;
      // Required on the base stays required: a PR that turns policy.resources off cannot skip the measurement. A PR
      // may require it at once (stricter).
      const resources = r.resources === 'required' || project.policy.resources === 'required';
      // The same for load and dast: required on the base stays required, a pull request may require more.
      const load = r.load === 'required' || project.policy.load === 'required';
      const dast = r.dast === 'required' || project.policy.dast === 'required';
      return {
        autoMerge,
        ...(ms !== undefined ? { mutationScore: ms } : {}),
        ...(resources ? { resources: 'required' as const } : {}),
        ...(load ? { load: 'required' as const } : {}),
        ...(dast ? { dast: 'required' as const } : {}),
      };
    }
    return project.policy;
  })();
  const effectiveUxPaths =
    Array.isArray(trunkVgate?.uxPaths) && trunkVgate.uxPaths.every((p): p is string => typeof p === 'string')
      ? trunkVgate.uxPaths
      : project.uxPaths;
  const trunkVerifier =
    trunkVgate?.verifier && typeof trunkVgate.verifier === 'object' && !Array.isArray(trunkVgate.verifier)
      ? (trunkVgate.verifier as Record<string, unknown>)
      : undefined;
  const effectiveVerifierRequired =
    typeof trunkVerifier?.required === 'boolean' ? trunkVerifier.required : project.verifier?.required === true;
  const effectiveWordingGlobs =
    Array.isArray(trunkVerifier?.wordingOnlyGlobs) &&
    trunkVerifier.wordingOnlyGlobs.every((g): g is string => typeof g === 'string')
      ? trunkVerifier.wordingOnlyGlobs
      : project.verifier?.wordingOnlyGlobs;
  const trunkHooks =
    trunkVgate?.hooks && typeof trunkVgate.hooks === 'object' && !Array.isArray(trunkVgate.hooks)
      ? (trunkVgate.hooks as Record<string, unknown>)
      : undefined;
  // From the merge base like the policy: a PR that turns hooks.requireClaim off in vgate.yaml cannot dodge the check.
  const requireClaim =
    typeof trunkHooks?.requireClaim === 'boolean' ? trunkHooks.requireClaim : project.hooks?.requireClaim === true;
  const guardrailsOnTrunk =
    git(change.top, ['cat-file', '-e', `${change.mergeBase}:${projectPrefix}${GUARDRAILS_FILE}`]).code === 0;

  const affected = computeAffected(project, change);
  const risk = assessRisk(change.files, project.risk, effectiveUxPaths);
  const evidence = readEvidence(evidenceDir, process.cwd());
  // The tree this decision is about; the evidence directory is vgate's own input, not part of the change.
  const now = treeState(project, [evidenceDir]);
  // Claims travel with the evidence; only one that verifies and describes this very tree counts as attested.
  const claimed = readAuthorClaim(
    evidenceDir,
    now,
    process.env.VGATE_SIGNING_PUBLIC_KEY ?? process.env.VGATE_SIGNING_KEY,
  );
  const claim = claimed.claim;
  if (claimed.reason)
    evidence.ignored.push(
      `${relative(process.cwd(), claimPath(evidenceDir, now.sha)) || 'author claim'}: ${claimed.reason}`,
    );
  const semanticPatch = computeSemanticPatchId(change.top, change.mergeBase);

  const services: ServiceDecision[] = [
    ...affected.services.map(({ name }) => ({ name, change: 'affected' as const })),
    ...affected.deleted.map((name) => ({ name, change: 'deleted' as const })),
  ].map(({ name, change: kind }) => {
    const mergedMobile =
      kind === 'deleted'
        ? undefined
        : judgeMobileGate(evidence.all.verdicts.get(name), project, name, now, semanticPatch.patchId);
    if (mergedMobile) {
      return {
        name,
        change: kind,
        gate: mergedMobile.gate,
        ...(mergedMobile.gateDetail ? { gateDetail: mergedMobile.gateDetail } : {}),
        ...judgeGuard(evidence.guards.get(name), change.top, change.base, now),
        tests: mergedMobile.tests,
        coverage: mergedMobile.coverage,
        failures: mergedMobile.failures,
        knownFailures: mergedMobile.knownFailures,
      };
    }
    const verdict = evidence.verdicts.get(name);
    const gate =
      kind === 'deleted'
        ? { gate: 'missing' as const, gateDetail: 'deleted: nothing to run' }
        : judgeGate(verdict, project.root, now, semanticPatch.patchId);
    const usable = gate.gate !== 'missing' ? verdict : undefined;
    return {
      name,
      change: kind,
      ...gate,
      ...judgeGuard(evidence.guards.get(name), change.top, change.base, now),
      tests: usable?.tests
        ? {
            total: usable.tests.total,
            failed: usable.tests.failed,
            knownFailures: usable.tests.knownFailures?.length ?? 0,
          }
        : undefined,
      coverage: usable?.coverage ? { covered: usable.coverage.covered, demanded: usable.coverage.demanded } : undefined,
      failures: usable?.tests?.failures ?? [],
      knownFailures: usable?.tests?.knownFailures ?? [],
      ...(usable?.logs
        ? {
            logs: {
              declared: usable.logs.declared === true,
              findings: usable.logs.findings?.total ?? 0,
              ...(typeof usable.logs.unmeasured === 'string' ? { unmeasured: usable.logs.unmeasured } : {}),
            },
          }
        : {}),
    };
  });

  const repoGuardReports = evidence.guards.get('_repo');
  if (repoGuardReports && repoGuardReports.length > 0) {
    const repoJudged = judgeGuard(repoGuardReports, change.top, change.base, now);
    if (repoJudged.guard !== 'auto') {
      services.push({
        name: '_repo',
        change: 'affected',
        gate: 'pass',
        ...repoJudged,
        failures: [],
        knownFailures: [],
      });
    }
  }

  const deploy = await deploySafety(
    project,
    affected.services.map((s) => s.name),
    change.mergeBase,
    change,
  );
  const migrations: MigrationCheck[] = [];
  for (const { name } of affected.services) {
    // The directories of now and of the base: moving `migrate.dir` or dropping `migrate:` hides no migration.
    const touched = touchedMigrations(change.files, serviceMigrationDirs(project, change, name));
    if (touched.length > 0)
      migrations.push(judgeMigrations(name, touched, evidence.all.migrations.get(name), change.mergeBase, now));
  }
  // Test strength: required with policy.mutationScore, shown whenever a service's changed source was measured.
  const mutation: MutationCheck[] = [];
  for (const { name } of affected.services) {
    const reports = evidence.all.mutation.get(name);
    // The threshold as on the merge base (effectivePolicy): a pull request that removes it skips nothing.
    if (effectivePolicy.mutationScore === undefined && !reports) continue;
    let sources: string[];
    try {
      sources = mutationSources(project, change, { name, paths: servicePathsOf(project, name) });
    } catch {
      sources = change.files; // an unreadable service.yaml: assume its code changed rather than skip the check
    }
    if (sources.length > 0)
      mutation.push(judgeMutation(name, reports, change.mergeBase, now, effectivePolicy.mutationScore));
  }
  // Resource budgets: required with policy.resources (as on the merge base), counted whenever current evidence exists.
  const resourcesRequired = effectivePolicy.resources === 'required';
  const resources: ResourcesCheck[] = [];
  for (const { name } of affected.services) {
    const reports = evidence.all.resources.get(name);
    if (!resourcesRequired && !reports) continue;
    let sources: string[];
    try {
      // Anything that reaches the running app (a dependency bump, a Dockerfile, a migration), not only mutable code.
      sources = resourceSources(project, change, { name, paths: servicePathsOf(project, name) });
    } catch {
      sources = change.files; // an unreadable service.yaml: assume its code changed rather than skip the check
    }
    if (sources.length > 0) resources.push(judgeResources(name, reports, change.mergeBase, now, resourcesRequired));
  }
  // Load tests and security scans: the same sources as resources (anything that reaches the running app), required with
  // policy.load / policy.dast as on the merge base, counted whenever current evidence exists.
  const checkJudgements = (kind: 'load' | 'dast'): CheckJudgement[] => {
    const required = effectivePolicy[kind] === 'required';
    const judged: CheckJudgement[] = [];
    for (const { name } of affected.services) {
      const reports = evidence.all[kind].get(name);
      if (!required && !reports) continue;
      let sources: string[];
      try {
        sources = resourceSources(project, change, { name, paths: servicePathsOf(project, name) });
      } catch {
        sources = change.files; // an unreadable service.yaml: assume its code changed rather than skip the check
      }
      if (sources.length > 0) judged.push(judgeCheck(kind, name, reports, now, required));
    }
    return judged;
  };
  const load = checkJudgements('load');
  const dast = checkJudgements('dast');
  const verifierRequired = effectiveVerifierRequired;
  const allowSkip =
    selectVerifierMode({
      changedFiles: change.files,
      wordingOnlyGlobs: effectiveWordingGlobs,
    }).mode === 'skip';
  const verifierJudged =
    verifierRequired || evidence.verifier
      ? {
          ...judgeVerifierReport(evidence.verifier, now.sha, semanticPatch.patchId, verifierRequired, {
            allowSkip,
            expectedTreeFingerprint: now.fingerprint,
          }),
          mode: evidence.verifier?.mode,
          lanes: evidence.verifier?.lanes.length,
        }
      : undefined;
  const guardrailsConfigured = guardrailsOnTrunk || existsSync(join(project.root, GUARDRAILS_FILE));
  const lintSummary = evidence.lint
    ? {
        ok: evidence.lint.ok,
        violations: evidence.lint.violations.filter((v) => v.severity === 'error').length,
        baselined: evidence.lint.baselined,
      }
    : guardrailsConfigured
      ? { ok: false, violations: 1, baselined: 0 }
      : undefined;
  const extraBlockers =
    guardrailsConfigured && !evidence.lint
      ? [`${GUARDRAILS_FILE} is configured, but lint evidence (lint.json) is missing: run ${CLI} lint`]
      : [];

  const { decision, reasons } = decideFrom({
    affected: affected.services.map((s) => s.name),
    risk,
    policy: effectivePolicy,
    services,
    deploy,
    migrations,
    mutation,
    resources,
    load,
    dast,
    verifier: verifierJudged,
    flake: evidence.flake,
    lint: lintSummary,
    signatureErrors: [...evidence.signatureErrors, ...extraBlockers],
    ...(claim ? { claim } : {}),
    requireClaim,
    ...(claim ? { separation: separationOfPowers(claimAuthorFamily(claim), evidence.verifier) } : {}),
  });
  const headSha = git(change.top, ['rev-parse', '--short', 'HEAD']).out.trim() || 'unknown';
  const dirty = git(change.top, ['status', '--porcelain']).out.trim() !== '';

  // Artifact-first review bundle (screenshots, videos, traces, statecharts, benchmarks, verifier receipts).
  const bundle: ReviewBundle = buildReviewBundle(evidenceDir);
  const bundleFile = join(project.reportsDir, 'review-bundle.json');
  mkdirSync(project.reportsDir, { recursive: true });
  writeFileSync(bundleFile, `${JSON.stringify(bundle, null, 2)}\n`);

  const result: Decision = {
    schema: 'vgate.decision/1',
    startedAt: decideStarted.toISOString(),
    durationMs: Date.now() - decideStarted.getTime(),
    decision,
    reasons,
    base: change.base,
    mergeBase: change.mergeBase,
    head: dirty ? `${headSha}+uncommitted` : headSha,
    patchId: semanticPatch.patchId,
    // The policy the decision applied (the merge base's where it is stricter), not the one the change proposes.
    policy: effectivePolicy,
    risk,
    services,
    deploy,
    migrations,
    mutation,
    resources,
    load,
    dast,
    ...(verifierJudged ? { verifier: verifierJudged } : {}),
    ...(claim ? { author: authorAttestation(claim) } : {}),
    ...(evidence.flake ? { flake: evidence.flake } : {}),
    ...(lintSummary ? { lint: lintSummary } : {}),
    reviewBundle: { file: relative(project.root, bundleFile) || bundleFile, artifacts: bundle.artifacts.length },
    knownFailures: services.flatMap((s) => s.knownFailures.map((k) => ({ ...k, service: s.name }))),
    changedFiles: change.files.length,
    detailsUrl: options.detailsUrl,
    evidence: { read: evidence.read, ignored: evidence.ignored },
  };

  writeFileSync(jsonFile, `${JSON.stringify(result, null, 2)}\n`);
  const rendered = capComment(
    bundle.artifacts.length > 0 ? `${renderMarkdown(result)}\n${bundle.markdown}\n` : renderMarkdown(result),
  );
  writeFileSync(mdFile, rendered);

  const blockedOn = services.filter((s) => s.change === 'affected' && s.gate !== 'pass').map((s) => s.name);
  return {
    command: 'decide',
    ok: decision === 'merge',
    exitCode: decision === 'merge' ? EXIT.ok : EXIT.failed,
    summary: `DECISION ${decision}: ${reasons[0] ?? ''}${reasons.length > 1 ? ` (+${reasons.length - 1} more)` : ''}`,
    data: result,
    next:
      decision === 'blocked'
        ? [
            ...blockedOn.map((name) => `${CLI} gate --service ${name}`),
            ...resources
              .filter((r) => r.blocking && r.state === 'missing')
              .map((r) => `${CLI} resources --service ${r.service} --base ${change.base}`),
            ...[...load, ...dast]
              .filter((c) => c.blocking && c.state === 'missing')
              .map((c) => `${CLI} ${c.kind} --service ${c.service}`),
          ]
        : decision === 'needs-approval'
          ? [`a human reviews ${relative(process.cwd(), mdFile) || mdFile} and approves`]
          : [],
    text: [...reasons.map((r) => `- ${r}`), `Comment: ${relative(process.cwd(), mdFile) || mdFile}`],
  };
}
