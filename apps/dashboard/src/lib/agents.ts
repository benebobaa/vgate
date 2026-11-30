/**
 * Agent jobs as the dashboard reads them (docs/agents.md). Pure: no React, no fetch. A job's `input` is whatever a
 * person or a webhook wrote (untrusted), so every field is checked before it is read, and nothing here ever treats
 * it as anything but text.
 */
import type { AgentPolicy, ChangeDetail, Job, JobBudget, JobKind, JobState } from '../api/types.ts';
import type { Tone } from './outcome.ts';

export const JOB_STATES: readonly JobState[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled'];
export const JOB_KINDS: readonly JobKind[] = ['verify-pr', 'reproduce-bug'];

export const JOB_STATE_TONE: Record<JobState, Tone> = {
  queued: 'neutral',
  running: 'info',
  succeeded: 'passed',
  failed: 'failed',
  cancelled: 'neutral',
};

/** The contract's bounds for one job's budget (JobBudget). */
export const BUDGET_LIMITS = { minUsd: 0.01, maxUsd: 1000, minMinutes: 1, maxMinutes: 720 } as const;
/** The contract's bound for the daily cap (AgentPolicyInput.dailyUsdCap). */
export const MAX_DAILY_CAP = 100_000;

export const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The agent job a run answers (`run.job`, recorded by the server from the manifest): a UUID, else none. */
export function runJobId(run: { job?: { id?: string } | null }): string | null {
  const id = run.job?.id;
  return typeof id === 'string' && UUID.test(id) ? id.toLowerCase() : null;
}

export function isJobState(value: string | null): value is JobState {
  return value !== null && (JOB_STATES as readonly string[]).includes(value);
}

export function isJobKind(value: string | null): value is JobKind {
  return value !== null && (JOB_KINDS as readonly string[]).includes(value);
}

/** Queued or running: the list and the detail page keep refreshing while any job is. */
export function isActive(job: Pick<Job, 'state'>): boolean {
  return job.state === 'queued' || job.state === 'running';
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const int = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;

export type JobTarget =
  | { type: 'pr'; number?: number; headSha?: string; baseSha?: string; focus?: string }
  | { type: 'bug'; title?: string; report?: string; service?: string; incidentId?: string; commitSha?: string };

/** What a job works on, read defensively from its input. */
export function jobTarget(job: Pick<Job, 'kind' | 'input'>): JobTarget {
  const input = (typeof job.input === 'object' && job.input !== null ? job.input : {}) as Record<string, unknown>;
  if (job.kind === 'verify-pr')
    return {
      type: 'pr',
      number: int(input.pullRequest),
      headSha: text(input.headSha),
      baseSha: text(input.baseSha),
      focus: text(input.focus),
    };
  const incidentId = text(input.incidentId);
  return {
    type: 'bug',
    title: text(input.title),
    report: text(input.report),
    service: text(input.service),
    incidentId: incidentId && UUID.test(incidentId) ? incidentId : undefined,
    commitSha: text(input.commitSha),
  };
}

/**
 * Spent as a share of a limit, for a bar: 0..1, or null when nothing was measured (null is "unknown", never 0).
 * A limit of 0 with any spend is full; with none, empty.
 */
export function spendRatio(spent: number | null | undefined, limit: number): number | null {
  if (spent === null || spent === undefined || !Number.isFinite(spent)) return null;
  if (limit <= 0) return spent > 0 ? 1 : 0;
  return Math.min(1, Math.max(0, spent / limit));
}

/** How full a budget bar reads: quiet under 75 %, a warning from 75 %, spent at 100 %. */
export function spendTone(ratio: number | null): 'ok' | 'warn' | 'over' {
  if (ratio === null || ratio < 0.75) return 'ok';
  return ratio >= 1 ? 'over' : 'warn';
}

export type BudgetProblem = 'required' | 'notNumber' | 'tooLow' | 'aboveDefault' | 'notWhole';

/**
 * A job's budget as typed into the form, checked against the project's default for its kind: a person may only
 * lower it (the server enforces the same rule; this only saves a round trip).
 */
export function budgetProblems(
  draft: { maxUsd: string; maxMinutes: string },
  ceiling: JobBudget,
): { maxUsd: BudgetProblem | null; maxMinutes: BudgetProblem | null } {
  const usd = parseAmount(draft.maxUsd);
  const minutes = parseAmount(draft.maxMinutes);
  return {
    maxUsd:
      draft.maxUsd.trim() === ''
        ? 'required'
        : usd === null
          ? 'notNumber'
          : usd < BUDGET_LIMITS.minUsd
            ? 'tooLow'
            : usd > ceiling.maxUsd + 1e-9
              ? 'aboveDefault'
              : null,
    maxMinutes:
      draft.maxMinutes.trim() === ''
        ? 'required'
        : minutes === null
          ? 'notNumber'
          : !Number.isInteger(minutes)
            ? 'notWhole'
            : minutes < BUDGET_LIMITS.minMinutes
              ? 'tooLow'
              : minutes > ceiling.maxMinutes
                ? 'aboveDefault'
                : null,
  };
}

/** The budget to send: absent when it equals the default (the server fills it in), else the lowered values. */
export function budgetToSend(draft: { maxUsd: string; maxMinutes: string }, ceiling: JobBudget): JobBudget | undefined {
  const maxUsd = parseAmount(draft.maxUsd) ?? ceiling.maxUsd;
  const maxMinutes = parseAmount(draft.maxMinutes) ?? ceiling.maxMinutes;
  if (maxUsd === ceiling.maxUsd && maxMinutes === ceiling.maxMinutes) return undefined;
  return { maxUsd: Math.round(maxUsd * 100) / 100, maxMinutes };
}

/** A number as people type it: "2.5", "2,5" (Indonesian decimal comma), " 3 ". Null when it is not one. */
export function parseAmount(value: string): number | null {
  const cleaned = value.trim().replace(/\s/g, '');
  if (!/^\d+([.,]\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

export type PolicyProblem = 'required' | 'notNumber' | 'outOfRange' | 'notWhole';

/** The policy form's numbers, within the contract's bounds (an admin sets the defaults, so they may go up too). */
export function policyProblems(draft: {
  dailyUsdCap: string;
  defaults: Record<JobKind, { maxUsd: string; maxMinutes: string }>;
}): { dailyUsdCap: PolicyProblem | null } & Record<
  JobKind,
  { maxUsd: PolicyProblem | null; maxMinutes: PolicyProblem | null }
> {
  const range = (raw: string, min: number, max: number, whole = false): PolicyProblem | null => {
    if (raw.trim() === '') return 'required';
    const n = parseAmount(raw);
    if (n === null) return 'notNumber';
    if (whole && !Number.isInteger(n)) return 'notWhole';
    return n < min || n > max ? 'outOfRange' : null;
  };
  const kind = (k: JobKind) => ({
    maxUsd: range(draft.defaults[k].maxUsd, BUDGET_LIMITS.minUsd, BUDGET_LIMITS.maxUsd),
    maxMinutes: range(draft.defaults[k].maxMinutes, BUDGET_LIMITS.minMinutes, BUDGET_LIMITS.maxMinutes, true),
  });
  return {
    dailyUsdCap: range(draft.dailyUsdCap, 0, MAX_DAILY_CAP),
    'verify-pr': kind('verify-pr'),
    'reproduce-bug': kind('reproduce-bug'),
  };
}

/** Whether today's spend reached the cap: the server then hands out no more work until 00:00 UTC. */
export function capReached(policy: Pick<AgentPolicy, 'spentTodayUsd' | 'dailyUsdCap'>): boolean {
  return policy.spentTodayUsd >= policy.dailyUsdCap;
}

/** Why no job will start now, in order of what a person must fix first; null when agents may work. */
export function blockedReason(
  policy: Pick<AgentPolicy, 'enabled' | 'stopped' | 'spentTodayUsd' | 'dailyUsdCap'>,
): 'stopped' | 'disabled' | 'cap' | null {
  if (policy.stopped) return 'stopped';
  if (!policy.enabled) return 'disabled';
  if (capReached(policy)) return 'cap';
  return null;
}

/** Elapsed minutes of a job, from start to finish (or to `now` while running); null before it started. */
export function elapsedMinutes(job: Pick<Job, 'startedAt' | 'finishedAt'>, now: number = Date.now()): number | null {
  if (!job.startedAt) return null;
  const start = new Date(job.startedAt).getTime();
  const end = job.finishedAt ? new Date(job.finishedAt).getTime() : now;
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return Math.max(0, (end - start) / 60_000);
}

/** The agent a runner reported ("claude-code / claude-opus"), with its family when the agent string omits it. */
export function agentLabel(runner: Job['runner']): string | null {
  if (!runner) return null;
  const agent = runner.agent?.trim();
  const family = runner.family?.trim();
  if (agent && family && !agent.toLowerCase().includes(family.toLowerCase())) return `${agent} (${family})`;
  return agent || family || null;
}

/** Minutes as people read them: "45 min", "2 h 5 min". */
export function formatMinutes(tag: string, minutes: number): string {
  const unit = (value: number, u: 'minute' | 'hour') =>
    new Intl.NumberFormat(tag, { style: 'unit', unit: u, unitDisplay: 'short', maximumFractionDigits: 0 }).format(
      value,
    );
  const whole = Math.round(minutes);
  if (whole < 60) return unit(Math.max(whole, minutes > 0 ? 1 : 0), 'minute');
  const h = Math.floor(whole / 60);
  const m = whole % 60;
  return m ? `${unit(h, 'hour')} ${unit(m, 'minute')}` : unit(h, 'hour');
}

/**
 * The pull request an agent can verify from a change: its number and full head commit (the pull request's reported
 * head, else the change's current head), when the change has both.
 */
export function verifiable(
  change: Pick<ChangeDetail, 'pullRequest' | 'head'>,
): { pullRequest: number; headSha: string } | null {
  const number = change.pullRequest?.number;
  const sha = (change.pullRequest?.headSha ?? change.head?.sha ?? '').toLowerCase();
  return number && SHA.test(sha) ? { pullRequest: number, headSha: sha } : null;
}

/**
 * Whether the job's runner ran the agent outside a container (`runner.sandbox: unsafe-worktree`): the agent and the
 * code under test ran as the runner's own user and could read its key. Absent (an older server): not flagged.
 */
export function unsandboxed(job: Pick<Job, 'runner'> | null | undefined): boolean {
  return job?.runner?.sandbox === 'unsafe-worktree';
}
