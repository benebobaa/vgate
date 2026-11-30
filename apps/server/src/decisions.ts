/**
 * The one rule for what decision runs (and agents' verification runs) stand for, as SQL: the GitHub status of a commit (github.ts), a change's state,
 * its acceptance time and the KPIs (changes.ts) all read it, so they can never disagree. docs/platform.md states it.
 *
 * A subject (a commit; a change on its head) is judged from three relations the caller defines:
 * - `dec`: its judged runs on that commit (JUDGED_KINDS): subject, seq, id, kind, service, stage, outcome, approval
 *   (the run's latest sign-off, as at the moment judged).
 * - `expected`: the (service, stage) groups it must hear from: every group that has decided on any commit of the
 *   same change or pull request (subject, service with null as '', stage).
 * - `acked`: subjects whose missing groups a qa_lead or admin acknowledged (an approval with acknowledges_missing on
 *   one of its decision runs, comment required): a service that was removed for good no longer holds them.
 *
 * Rule. Runs are grouped by (kind, service, stage); "latest" is completion order (seq), never when CI started. A group
 * stands for its latest decision and that run's latest sign-off: failed, or rejected, is `failure`; passed, or approved
 * after it needed a person (attention, or neutral: nothing was judged), is `success`; anything else waits for a person,
 * `pending`. A rejection holds the group at `failure` until a newer decision of the group is approved (a passing
 * re-run on the same commit does not lift it; approving a failed run never does) or the rejected run itself is
 * approved again. An expected group with no decision on the commit is `pending` ("waiting for it on this commit")
 * unless acknowledged. The subject combines its groups: any `failure` fails it; else any `pending` keeps it pending;
 * else `success`.
 *
 * Agents (docs/agents.md). A verification run (an agent's work, re-run and signed by a runner) is a group of its own,
 * kind `verification`, by the same rule with one extra hold (Rule 3): an evidence-backed `failed` verification on a head
 * holds the group blocked — a later verification `PASS` on the same head never clears it. The hold is lifted only by
 * a new head commit, or by a `qa_lead`/`admin` sign-off that approves the failed verification run (with a required
 * comment; enforced by routes/runs.ts and audited with `overrulesAgent: true`). Deterministic `decision` runs that
 * failed can still never be lifted by approval. Notes (`attention`) wait for a person; a pass is merely clear. It is
 * never expected (an agent that did not run holds nothing), and it never stands in for a decision: a subject with no
 * decision group, present or missing, is `pending`. Reproduction runs are not judged.
 */

/** The run kinds the rule judges. */
export const JUDGED_KINDS = `('decision', 'verification')`;

/**
 * The rule over `${p}dec`, `${p}expected` and `${p}acked`; defines `${p}grp_state` (one row per group present),
 * `${p}missing` (expected groups not present) and `${p}subject_state` (subject, state).
 */
export function decisionStateCtes(p = ''): string {
  // Aggregates only (no joins back, no correlated anti-joins): the plan stays linear whatever the row estimates.
  return `
${p}grp AS (
  SELECT subject, kind, coalesce(service, '') AS service, stage,
         max(seq) AS last_seq,
         max(seq) FILTER (WHERE approval = 'rejected') AS rejected_seq,
         max(seq) FILTER (WHERE approval = 'approved' AND (outcome <> 'failed' OR kind = 'verification')) AS lift_seq,
         max(seq) FILTER (WHERE kind = 'verification' AND outcome = 'failed' AND approval <> 'approved') AS failed_verify_seq,
         (array_agg(id ORDER BY seq DESC))[1] AS last_id,
         (array_agg(outcome ORDER BY seq DESC))[1] AS outcome,
         (array_agg(approval ORDER BY seq DESC))[1] AS approval
    FROM ${p}dec GROUP BY subject, kind, coalesce(service, ''), stage
),
${p}grp_state AS (
  SELECT subject, kind, service, stage, last_seq, rejected_seq, failed_verify_seq, last_id, outcome, approval,
         (outcome <> 'failed' AND rejected_seq < last_seq AND rejected_seq > coalesce(lift_seq, 0)) AS held,
         (kind = 'verification' AND failed_verify_seq IS NOT NULL AND failed_verify_seq < last_seq) AS verify_held,
         CASE WHEN (kind = 'decision' AND outcome = 'failed')
                OR failed_verify_seq IS NOT NULL
                OR rejected_seq > coalesce(lift_seq, 0) THEN 'failure'
              WHEN outcome = 'passed' OR approval = 'approved' THEN 'success'
              ELSE 'pending' END AS state
    FROM ${p}grp
),
${p}missing AS (
  SELECT x.subject, x.service, x.stage
    FROM (SELECT subject, service, stage, false AS present FROM ${p}expected
          UNION ALL SELECT subject, service, stage, true FROM ${p}grp WHERE kind = 'decision') x
   WHERE x.subject NOT IN (SELECT subject FROM ${p}acked)
   GROUP BY x.subject, x.service, x.stage
  HAVING NOT bool_or(x.present)
),
${p}subject_state AS (
  SELECT subject,
         CASE WHEN bool_or(state = 'failure') THEN 'failure'
              WHEN bool_or(state = 'pending') THEN 'pending'
              ELSE 'success' END AS state
    FROM (SELECT subject, state FROM ${p}grp_state
          UNION ALL SELECT subject, 'pending' FROM ${p}missing
          UNION ALL SELECT subject, 'pending' FROM ${p}grp GROUP BY subject HAVING NOT bool_or(kind = 'decision')) x
   GROUP BY subject
)`;
}

/** A change's state from its subject_state row `s` (none: no decision on its head yet, `open`), as SQL. */
export const CHANGE_STATE_SQL = `CASE s.state WHEN 'failure' THEN 'rejected' WHEN 'success' THEN 'accepted' ELSE 'open' END`;

/** The commit a run judged: its pull request's head commit, else the commit CI checked out. */
const CODE = (x: string) => `coalesce(${x}.pr_head_sha, ${x}.commit_sha, '')`;

/**
 * The rule for changes. `source` is a relation of the changes' runs with the columns change_id, seq, id, kind, service,
 * stage, outcome, approval, received_at, by_runner, pr_head_sha, commit_sha; `approvals` has run_id, decision, at, id
 * and acknowledges_missing. Defines `heads` (change_id, code) and the rule's relations with subject = change_id.
 *
 * A change's head is its newest commit: of the commits its runner runs reported (pull-request head commits when it
 * has any, else checked-out commits), the one that first appeared last (seq). A late run for an older commit (a slow
 * job, a re-run) never moves the head back; only decisions on the head decide the change.
 */
export function changeDecisionCtes(source: string, approvals = 'approvals'): string {
  return `
codes AS (
  SELECT change_id, ${CODE('x')} AS code, x.pr_head_sha IS NOT NULL AS pr, min(seq) AS first_seq
    FROM ${source} x WHERE by_runner AND kind <> 'reproduction' GROUP BY change_id, ${CODE('x')}, x.pr_head_sha IS NOT NULL
),
heads AS (SELECT DISTINCT ON (change_id) change_id, code FROM codes ORDER BY change_id, pr DESC, first_seq DESC),
dec AS (
  SELECT x.change_id AS subject, x.seq, x.id, x.kind, x.service, x.stage, x.outcome, x.approval
    FROM ${source} x JOIN heads h ON h.change_id = x.change_id AND h.code = ${CODE('x')}
   WHERE x.kind IN ${JUDGED_KINDS}
),
expected AS (
  SELECT DISTINCT change_id AS subject, coalesce(service, '') AS service, stage FROM ${source} WHERE kind = 'decision'
),
acked AS (
  SELECT DISTINCT d.subject FROM dec d JOIN ${approvals} a ON a.run_id = d.id WHERE a.acknowledges_missing
),
${decisionStateCtes()}`;
}

/**
 * When each accepted change was accepted (needs changeDecisionCtes first): the start of the last stretch during which
 * the rule, replayed over the change's history, has said `success` for its current head. The history is every
 * decision arrival (received_at) and every sign-off on the head's decisions (approvals.at), in time order; the state
 * just before each moment is the rule over the runs and sign-offs before it. So a redundant later approval, or a later
 * passing re-run of a group that had already cleared, never moves it; a rejection that was taken back does. Defines
 * `accepted` (change_id, accepted_at).
 */
export function acceptedAtCtes(source: string, approvals = 'approvals'): string {
  const key = `ev.change_id || '@' || ev.t::text`;
  return `
hd AS (
  SELECT h.change_id, h.code, min(x.received_at) AS since
    FROM heads h JOIN subject_state s ON s.subject = h.change_id AND s.state = 'success'
    JOIN ${source} x ON x.change_id = h.change_id AND x.kind = 'decision' AND ${CODE('x')} = h.code
   GROUP BY h.change_id, h.code
),
ev AS (
  SELECT change_id, since AS t FROM hd
  UNION
  SELECT x.change_id, x.received_at FROM hd JOIN ${source} x ON x.change_id = hd.change_id
                                                         AND x.kind IN ${JUDGED_KINDS}
   WHERE x.received_at > hd.since
  UNION
  SELECT x.change_id, a.at FROM hd
    JOIN ${source} x ON x.change_id = hd.change_id AND x.kind IN ${JUDGED_KINDS} AND ${CODE('x')} = hd.code
    JOIN ${approvals} a ON a.run_id = x.id
   WHERE a.at > hd.since
),
t_dec AS (
  SELECT ${key} AS subject, x.seq, x.id, x.kind, x.service, x.stage, x.outcome,
         coalesce((SELECT CASE a.decision WHEN 'approve' THEN 'approved' ELSE 'rejected' END FROM ${approvals} a
                    WHERE a.run_id = x.id AND a.at < ev.t ORDER BY a.at DESC, a.id DESC LIMIT 1), 'none') AS approval
    FROM ev JOIN hd USING (change_id)
    JOIN ${source} x ON x.change_id = ev.change_id AND x.kind IN ${JUDGED_KINDS} AND ${CODE('x')} = hd.code
                    AND x.received_at < ev.t
),
t_expected AS (
  SELECT DISTINCT ${key} AS subject, coalesce(x.service, '') AS service, x.stage
    FROM ev JOIN ${source} x ON x.change_id = ev.change_id AND x.kind = 'decision' AND x.received_at < ev.t
),
t_acked AS (
  SELECT DISTINCT ${key} AS subject
    FROM ev JOIN hd USING (change_id)
    JOIN ${source} x ON x.change_id = ev.change_id AND x.kind = 'decision' AND ${CODE('x')} = hd.code
    JOIN ${approvals} a ON a.run_id = x.id AND a.acknowledges_missing AND a.at < ev.t
),
${decisionStateCtes('t_')},
accepted AS (
  SELECT ev.change_id, max(ev.t) AS accepted_at
    FROM ev LEFT JOIN t_subject_state s ON s.subject = ${key}
   WHERE s.state IS DISTINCT FROM 'success'
   GROUP BY ev.change_id
)`;
}

/**
 * The rule for releases (docs/stages.md), over the same `decisionStateCtes`. A release is judged per (stage, service) on
 * the runs that tested exactly its build: `$1` is the project, `$2` the releases (uuid[]), `$3` the stages (text[]).
 * The subject is `<release id>|<service>|<stage>`; its `dec` is the project's judged runs of that service at that stage
 * whose `build_digest` is the release's digest for the service, so a run of another digest, or of none, is never in it.
 * `expected` and `acked` are empty: the services a release must hear from are its own builds, listed explicitly, so no
 * group is "missing" and nothing can be acknowledged away. A (stage, service) with no run at all has no subject here;
 * the caller reads it as pending. Defines `rel` (release_id, service, digest) and the relations of `decisionStateCtes`.
 */
export function releaseDecisionCtes(): string {
  return `
rel AS (
  SELECT r.id AS release_id, b.service, b.digest
    FROM releases r, jsonb_to_recordset(r.builds) AS b(service text, digest text)
   WHERE r.project_id = $1 AND r.id = ANY($2::uuid[])
),
dec AS (
  SELECT rel.release_id::text || '|' || rel.service || '|' || x.stage AS subject,
         x.seq, x.id, x.kind, x.service, x.stage, x.outcome, x.approval
    FROM rel JOIN runs x ON x.project_id = $1 AND x.service = rel.service AND x.build_digest = rel.digest
   WHERE x.stage = ANY($3::text[]) AND x.kind IN ${JUDGED_KINDS}
),
expected AS (SELECT NULL::text AS subject, NULL::text AS service, NULL::text AS stage WHERE false),
acked AS (SELECT NULL::text AS subject WHERE false),
${decisionStateCtes()}`;
}
