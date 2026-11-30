/**
 * Changes and KPIs (docs/architecture-platform.md): every run whose manifest names the same `change.id` is one change
 * (a pull request, a merge request, a branch). Nothing here is stored; it is derived from runs and sign-offs:
 *
 * - state: the shared decision rule (decisions.ts), the one the GitHub status follows, over the change's decisions on
 *   its head (its newest commit): `failure` is `rejected`, `pending` (including a group that decided on an earlier
 *   commit but not yet on this one) is `open`, `success` is `accepted`. No decision on its head: `open`.
 * - acceptedAt: the start of the last stretch the rule, replayed over the change's arrivals and sign-offs, has said
 *   `accepted` for the current head (decisions.ts acceptedAtCtes).
 * - reworked: within one group of gate or decision runs (same kind, service and stage), a run failed or needed a
 *   person and a later run of that group is on a different commit: the code changed in response. A re-run on the same
 *   commit (a flake), or a problem in one service and a pass in another, is not rework.
 * - title, branch, pull request and revert come from runner runs only: a person's manual upload can attach evidence to
 *   a change but never renames it, points it elsewhere or marks it a revert. A change with only manual runs is listed
 *   but not counted in the KPIs. Runs of a runner revoked later still count: they were valid when they were made.
 * - humanReviewHours: summed time from each run that needed a person (attention, or a neutral decision) to its first
 *   sign-off; 0 when nobody was needed; null while the change is open.
 * - costUsd: summed `cost.usd` of its runs, where a run that answers an agent job (runs.job_id) counts that job's
 *   recorded spend instead (once per job, whatever the run's manifest claimed: the server's ledger, the one the daily
 *   cap reads, docs/agents.md); null when nothing was measured (not measured is never zero). A job whose runs belong
 *   to no change (or that produced none) counts toward the daily cap only.
 *
 * Reads are bounded: a page first picks its change ids by their latest run (index runs_project_change); only those
 * changes' runs are then aggregated. The KPIs read only what they count, in one pass over the window's changes.
 */
import type { Queryable } from './db.ts';
import { acceptedAtCtes, CHANGE_STATE_SQL, changeDecisionCtes } from './decisions.ts';

export type ChangeState = 'open' | 'accepted' | 'rejected';

export interface ChangeFact {
  id: string;
  title: string;
  pullRequest: { number: number; url?: string; headSha?: string } | null;
  branch: string | null;
  state: ChangeState;
  firstRunAt: Date;
  lastRunAt: Date;
  lastSeq: number;
  acceptedAt: Date | null;
  runs: number;
  /** Runs pushed by a runner (not manual uploads): a change with none is not counted in the KPIs. */
  runnerRuns: number;
  reworked: boolean;
  revert: boolean;
  humanReviewHours: number | null;
  costUsd: number | null;
}

/** What the KPIs count of a change. */
export type KpiFact = Pick<ChangeFact, 'state' | 'firstRunAt' | 'reworked' | 'revert' | 'humanReviewHours' | 'costUsd'>;

/** `jc` (change_id, job_usd): the recorded spend of the agent jobs a change's runs answer, each job once. */
const JOB_COST_CTE = (source: string) => `jc AS (
  SELECT x.change_id, sum(j.spent_usd)::float8 AS job_usd
    FROM (SELECT DISTINCT change_id, job_id FROM ${source} WHERE job_id IS NOT NULL) x JOIN jobs j ON j.id = x.job_id
   GROUP BY x.change_id
)`;
/** A change's cost: its own measured runs plus its jobs' spend; null when neither was measured. */
const COST_SQL = (a: string) =>
  `CASE WHEN ${a}.own_cost IS NULL AND jc.job_usd IS NULL THEN NULL
        ELSE coalesce(${a}.own_cost, 0) + coalesce(jc.job_usd, 0) END`;

/**
 * The facts of the given changes of a project ($2: their ids). State and acceptance time by the shared decision rule
 * (decisions.ts); rework, revert, cost and review hours as in KPI_SQL.
 */
const FACTS_SQL = `
WITH r AS (
  SELECT id, seq, change_id, kind, service, stage, outcome, approval, received_at, first_signoff_at, change_revert,
         cost_usd, job_id, title, pr_number, pr_url, pr_head_sha, commit_sha, branch, runner_id IS NOT NULL AS by_runner,
         coalesce(pr_head_sha, commit_sha, '') AS code
    FROM runs JOIN (SELECT DISTINCT unnest($2::text[]) AS change_id) ids USING (change_id)
   WHERE project_id = $1
),
${changeDecisionCtes('r')},
${acceptedAtCtes('r')},
gd AS (
  SELECT change_id, outcome, code, min(code) OVER w AS min_later, max(code) OVER w AS max_later
    FROM r WHERE kind IN ('gate', 'decision')
  WINDOW w AS (PARTITION BY change_id, kind, coalesce(service, ''), stage ORDER BY seq
               ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)
),
rw AS (
  SELECT change_id,
         bool_or(outcome IN ('failed', 'attention') AND min_later IS NOT NULL
                 AND (min_later <> code OR max_later <> code)) AS reworked
    FROM gd GROUP BY change_id
),
agg AS (
  SELECT change_id,
         min(received_at) AS first_run_at,
         max(received_at) AS last_run_at,
         max(seq) AS last_seq,
         count(*)::int AS runs,
         count(*) FILTER (WHERE by_runner)::int AS runner_runs,
         coalesce(bool_or(change_revert) FILTER (WHERE by_runner), false) AS revert,
         sum(cost_usd) FILTER (WHERE job_id IS NULL)::float8 AS own_cost,
         coalesce(sum(extract(epoch FROM first_signoff_at - received_at) / 3600)
                    FILTER (WHERE (outcome = 'attention' OR (outcome = 'neutral' AND kind = 'decision'))
                                 AND first_signoff_at IS NOT NULL), 0)::float8 AS review_hours
    FROM r GROUP BY change_id
),
${JOB_COST_CTE('r')},
lr AS (SELECT DISTINCT ON (change_id) change_id, title, branch FROM r ORDER BY change_id, by_runner DESC, seq DESC),
lp AS (
  SELECT DISTINCT ON (change_id) change_id, pr_number, pr_url, pr_head_sha
    FROM r WHERE pr_number IS NOT NULL AND by_runner ORDER BY change_id, seq DESC
)
SELECT a.*, ${COST_SQL('a')} AS cost_usd, coalesce(rw.reworked, false) AS reworked, lr.title, lr.branch, lp.pr_number, lp.pr_url, lp.pr_head_sha,
       ${CHANGE_STATE_SQL} AS state, acc.accepted_at
  FROM agg a JOIN lr USING (change_id) LEFT JOIN rw USING (change_id) LEFT JOIN lp USING (change_id)
  LEFT JOIN jc USING (change_id)
  LEFT JOIN subject_state s ON s.subject = a.change_id LEFT JOIN accepted acc ON acc.change_id = a.change_id
 ORDER BY a.last_seq DESC`;

function factOf(row: Record<string, any>): ChangeFact {
  const state = row.state as ChangeState;
  return {
    id: row.change_id,
    title: row.title,
    pullRequest:
      row.pr_number !== null
        ? {
            number: row.pr_number,
            ...(row.pr_url ? { url: row.pr_url } : {}),
            ...(row.pr_head_sha ? { headSha: row.pr_head_sha } : {}),
          }
        : null,
    branch: row.branch ?? null,
    state,
    firstRunAt: row.first_run_at,
    lastRunAt: row.last_run_at,
    lastSeq: Number(row.last_seq),
    acceptedAt: row.accepted_at ?? null,
    runs: row.runs,
    runnerRuns: row.runner_runs,
    reworked: row.reworked === true,
    revert: row.revert === true,
    humanReviewHours: state === 'open' ? null : Math.round(Number(row.review_hours) * 1000) / 1000,
    costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
  };
}

/** The facts of some changes of a project, most recently active first. */
export async function changeFacts(db: Queryable, projectId: string, ids: string[]): Promise<ChangeFact[]> {
  if (ids.length === 0) return [];
  const { rows } = await db.query(FACTS_SQL, [projectId, ids]);
  return rows.map(factOf);
}

/**
 * One page of the activity feed: changes ordered by their latest run, newest first, keyset on that run's seq. With a
 * state, the state of every change is read first (a pass over the project's change runs: a known cost, about 0.3 s at
 * 200k runs), then only the page's changes are aggregated.
 */
export async function changePage(
  db: Queryable,
  projectId: string,
  q: { state?: ChangeState; beforeSeq?: number; limit: number },
): Promise<ChangeFact[]> {
  const { rows } = q.state
    ? await db.query(
        `WITH dr AS (
           SELECT change_id, seq, id, kind, service, stage, outcome, approval, received_at,
                  runner_id IS NOT NULL AS by_runner, pr_head_sha, commit_sha
             FROM runs WHERE project_id = $1 AND change_id IS NOT NULL),
         ${changeDecisionCtes('dr')},
         last AS (
           SELECT change_id, max(seq) AS last_seq FROM runs
            WHERE project_id = $1 AND change_id IS NOT NULL GROUP BY change_id)
         SELECT last.change_id FROM last LEFT JOIN subject_state s ON s.subject = last.change_id
          WHERE ${CHANGE_STATE_SQL} = $2 AND ($3::bigint IS NULL OR last.last_seq < $3)
          ORDER BY last.last_seq DESC LIMIT $4`,
        [projectId, q.state, q.beforeSeq ?? null, q.limit],
      )
    : await db.query(
        `SELECT change_id, max(seq) AS last_seq FROM runs
          WHERE project_id = $1 AND change_id IS NOT NULL GROUP BY change_id
         HAVING ($2::bigint IS NULL OR max(seq) < $2)
          ORDER BY last_seq DESC LIMIT $3`,
        [projectId, q.beforeSeq ?? null, q.limit],
      );
  return changeFacts(
    db,
    projectId,
    rows.map((r) => r.change_id as string),
  );
}

/**
 * The KPI facts of a project's changes whose first run is at or after $2 and that have a runner run. Candidates are the
 * changes active since then; their runs are read once in (change, seq) order: one sort serves the rework window and the
 * per-change aggregates; the state is the shared rule's. Same rules as FACTS_SQL.
 */
const KPI_SQL = `
WITH w AS (
  SELECT seq, change_id, kind, outcome, received_at, first_signoff_at, change_revert, cost_usd, job_id,
         runner_id IS NOT NULL AS by_runner, coalesce(pr_head_sha, commit_sha, '') AS code,
         min(coalesce(pr_head_sha, commit_sha, '')) OVER g AS min_later,
         max(coalesce(pr_head_sha, commit_sha, '')) OVER g AS max_later
    FROM runs
   WHERE project_id = $1 AND change_id IN (
           SELECT change_id FROM runs WHERE project_id = $1 AND change_id IS NOT NULL AND received_at >= $2)
  WINDOW g AS (PARTITION BY change_id, kind, coalesce(service, ''), stage ORDER BY seq
               ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)
),
c AS (
  SELECT change_id,
         min(received_at) AS first_run_at,
         bool_or(kind IN ('gate', 'decision') AND outcome IN ('failed', 'attention') AND min_later IS NOT NULL
                 AND (min_later <> code OR max_later <> code)) AS reworked,
         coalesce(bool_or(change_revert) FILTER (WHERE by_runner), false) AS revert,
         sum(cost_usd) FILTER (WHERE job_id IS NULL)::float8 AS own_cost,
         coalesce(sum(extract(epoch FROM first_signoff_at - received_at) / 3600)
                    FILTER (WHERE (outcome = 'attention' OR (outcome = 'neutral' AND kind = 'decision'))
                                 AND first_signoff_at IS NOT NULL), 0)::float8 AS review_hours
    FROM w GROUP BY change_id
  HAVING min(received_at) >= $2 AND bool_or(by_runner)
),
dr AS (
  SELECT change_id, seq, id, kind, service, stage, outcome, approval, received_at,
         runner_id IS NOT NULL AS by_runner, pr_head_sha, commit_sha
    FROM runs WHERE project_id = $1 AND change_id IN (SELECT change_id FROM c)
),
${JOB_COST_CTE('w')},
${changeDecisionCtes('dr')}
SELECT c.*, ${COST_SQL('c')} AS cost_usd, ${CHANGE_STATE_SQL} AS state
  FROM c LEFT JOIN subject_state s ON s.subject = c.change_id LEFT JOIN jc USING (change_id)`;

/** The changes the KPIs count: first run at or after `since`, and at least one runner run. */
export async function kpiFacts(db: Queryable, projectId: string, since: Date): Promise<KpiFact[]> {
  const { rows } = await db.query(KPI_SQL, [projectId, since.toISOString()]);
  return rows.map((row) => {
    const state = row.state as ChangeState;
    return {
      state,
      firstRunAt: row.first_run_at,
      reworked: row.reworked === true,
      revert: row.revert === true,
      humanReviewHours: state === 'open' ? null : Math.round(Number(row.review_hours) * 1000) / 1000,
      costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
    };
  });
}

export type HeadGroupState = 'clear' | 'waiting' | 'blocked' | 'missing';

export interface ChangeHead {
  sha: string;
  groups: {
    kind: 'decision' | 'verification';
    service: string | null;
    stage: string;
    state: HeadGroupState;
    runId: string | null;
    reason: string;
  }[];
  acknowledgeable: boolean;
}

const short = (text: string) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= 120 ? flat : `${flat.slice(0, 119)}…`;
};

/** The plain sentence for one group as the rule judged it (the state is the rule's; this only words it). */
function headReason(g: Record<string, any>): string {
  if (g.missing) return 'decided on an earlier commit, not yet on this one';
  if (g.kind === 'verification' && g.outcome === 'failed' && g.approval === 'approved' && g.state === 'success')
    return `overruled by ${g.signer ?? 'a reviewer'}`;
  if (g.outcome === 'failed') return short(`failed: ${g.summary || 'the decision blocked it'}`);
  if (g.verify_held) return 'blocked by an earlier failed verification on this commit';
  if (g.held) return `rejected by ${g.rejected_by ?? 'a reviewer'}; sign off the new run`;
  if (g.approval === 'rejected') return `rejected by ${g.signer ?? 'a reviewer'}`;
  if (g.approval === 'approved') return `approved by ${g.signer ?? 'a reviewer'}`;
  if (g.outcome === 'passed') return 'passed';
  return 'needs a sign-off';
}

/**
 * A change's head and how each group stands on it, read from the shared rule (decisions.ts) for that one change:
 * clear, waiting (for a person), blocked (failed, rejected or held), or missing (decided on an earlier commit, not on
 * this one). Acknowledgeable when only missing groups block and something decided on the head. Null when nothing has
 * decided on the change.
 */
export async function changeHead(db: Queryable, projectId: string, changeId: string): Promise<ChangeHead | null> {
  const { rows } = await db.query(
    `WITH src AS (
       SELECT change_id, seq, id, kind, service, stage, outcome, approval, received_at,
              runner_id IS NOT NULL AS by_runner, pr_head_sha, commit_sha
         FROM runs WHERE project_id = $1 AND change_id = $2
     ),
     ${changeDecisionCtes('src')}
     SELECT h.code AS sha, g.kind, g.service, g.stage, g.state, g.held, g.verify_held, false AS missing, g.last_id,
            g.outcome, g.approval,
            g.last_seq, coalesce(r.summary, '') AS summary,
            (SELECT u.name FROM approvals a JOIN users u ON u.id = a.user_id
              WHERE a.run_id = g.last_id ORDER BY a.at DESC, a.id DESC LIMIT 1) AS signer,
            (SELECT u.name FROM runs rr JOIN approvals a ON a.run_id = rr.id JOIN users u ON u.id = a.user_id
              WHERE rr.seq = g.rejected_seq ORDER BY a.at DESC, a.id DESC LIMIT 1) AS rejected_by
       FROM heads h JOIN grp_state g ON g.subject = h.change_id JOIN runs r ON r.id = g.last_id
     UNION ALL
     SELECT h.code, 'decision', m.service, m.stage, 'pending', false, false, true, NULL, NULL, NULL, NULL, '', NULL, NULL
       FROM heads h JOIN missing m ON m.subject = h.change_id
      ORDER BY last_seq DESC NULLS LAST, service, stage`,
    [projectId, changeId],
  );
  if (rows.length === 0) return null;
  const STATES: Record<string, HeadGroupState> = { success: 'clear', pending: 'waiting', failure: 'blocked' };
  const groups = rows.map((g) => ({
    kind: g.kind as 'decision' | 'verification',
    service: g.service === '' ? null : (g.service as string),
    stage: g.stage as string,
    state: g.missing ? ('missing' as const) : STATES[g.state as string],
    runId: (g.last_id as string | null) ?? null,
    reason: headReason(g),
  }));
  const missing = groups.some((g) => g.state === 'missing');
  const othersClear = groups.every((g) => g.state === 'missing' || g.state === 'clear');
  return {
    sha: rows[0].sha,
    groups,
    acknowledgeable: missing && othersClear && groups.some((g) => g.kind === 'decision' && g.runId !== null),
  };
}

export function changeSummaryJson(f: ChangeFact) {
  return {
    id: f.id,
    title: f.title,
    pullRequest: f.pullRequest,
    branch: f.branch,
    state: f.state,
    firstRunAt: f.firstRunAt.toISOString(),
    lastRunAt: f.lastRunAt.toISOString(),
    acceptedAt: f.acceptedAt ? f.acceptedAt.toISOString() : null,
    runs: f.runs,
    manualOnly: f.runnerRuns === 0,
    reworked: f.reworked,
    revert: f.revert,
    humanReviewHours: f.humanReviewHours,
    costUsd: f.costUsd,
  };
}

/** Midnight UTC of the Monday of a date's week. */
export function mondayUtc(date: Date): Date {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const back = (d.getUTCDay() + 6) % 7; // Monday 0 ... Sunday 6
  d.setUTCDate(d.getUTCDate() - back);
  return d;
}

/** The first instant of a `days`-day window that ends today (whole UTC days, today included). */
export function windowStart(days: number, now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
}

const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * The five KPIs over changes whose first run is in the window, and incidents detected in it. Pure: `changes` are the
 * window's change facts, `incidents` the detection times in the window.
 */
export function computeKpis(days: number, changes: KpiFact[], incidents: Date[], now = new Date()) {
  const accepted = changes.filter((c) => c.state === 'accepted');
  const reviewHours = accepted.map((c) => c.humanReviewHours ?? 0);
  const measured = changes.filter((c) => c.costUsd !== null);
  const acceptedMeasured = accepted.filter((c) => c.costUsd !== null);
  const reverts = changes.filter((c) => c.revert).length;
  // revertRate compares like with like: accepted reverts over accepted changes (never above 1).
  const acceptedReverts = accepted.filter((c) => c.revert).length;

  const weeks: {
    weekStart: string;
    changes: number;
    accepted: number;
    reworked: number;
    reverts: number;
    escapedDefects: number;
    costUsd: number;
  }[] = [];
  const index = new Map<string, number>();
  for (let w = mondayUtc(windowStart(days, now)); w <= now; w = new Date(w.getTime() + 7 * 86_400_000)) {
    index.set(day(w), weeks.length);
    weeks.push({ weekStart: day(w), changes: 0, accepted: 0, reworked: 0, reverts: 0, escapedDefects: 0, costUsd: 0 });
  }
  const bucket = (d: Date) => weeks[index.get(day(mondayUtc(d))) ?? -1];
  for (const c of changes) {
    const b = bucket(c.firstRunAt);
    if (!b) continue;
    b.changes++;
    if (c.state === 'accepted') b.accepted++;
    if (c.state === 'accepted' && c.reworked) b.reworked++;
    if (c.revert) b.reverts++;
    b.costUsd += c.costUsd ?? 0;
  }
  for (const at of incidents) {
    const b = bucket(at);
    if (b) b.escapedDefects++;
  }

  return {
    days,
    changes: changes.length,
    accepted: accepted.length,
    acceptanceRate: ratio(accepted.length, changes.length),
    humanReview: {
      medianHours: median(reviewHours),
      unattendedShare: ratio(reviewHours.filter((h) => h === 0).length, accepted.length),
    },
    reworkRate: ratio(accepted.filter((c) => c.reworked).length, accepted.length),
    reverts,
    revertRate: ratio(acceptedReverts, accepted.length),
    escapedDefects: incidents.length,
    cost: {
      totalUsd: measured.reduce((sum, c) => sum + (c.costUsd ?? 0), 0),
      perAcceptedChangeUsd: ratio(
        acceptedMeasured.reduce((sum, c) => sum + (c.costUsd ?? 0), 0),
        acceptedMeasured.length,
      ),
      measuredChanges: measured.length,
    },
    weekly: weeks,
  };
}
