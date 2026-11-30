/**
 * Sign-off as a GitHub check: the commit status `vgate/sign-off` on a decision run's commit, kept in step with the
 * decisions for that commit and their sign-offs. Statuses go only to the project's configured repository, through the
 * instance-level API base (VGATE_GITHUB_API_URL), with the project's token, decrypted only for the request and never
 * logged, returned or audited.
 *
 * Statuses go to the pull request's head commit (`pullRequest.headSha`, full length), never `commit.sha` (CI may have
 * checked out a merge ref). Deliveries run through the notification outbox (retries with backoff for about a day, an
 * absolute deadline per attempt). The state is computed when the status is sent (decisions.ts), under a per-commit
 * advisory lock held until the delivery is recorded, so neither a retried delivery nor a second server instance can
 * land an older state after a newer one.
 */
import type { Config } from './config.ts';
import type { Queryable, Tx } from './db.ts';
import { decisionStateCtes, JUDGED_KINDS } from './decisions.ts';
import { createSecretBox, type SecretBox } from './secrets.ts';

export const GITHUB_CONTEXT = 'vgate/sign-off';
export const GITHUB_API_VERSION = '2022-11-28';

export function secretBoxOf(config: Config): SecretBox | null {
  return config.secretKey ? createSecretBox(config.secretKey.current, config.secretKey.previous) : null;
}

/**
 * Queues the status for a decision run's pull-request head commit when the project has an integration. Any decision or
 * sign-off for the commit can move it (another service's decision, a rejection that holds), and the state is read when
 * it is sent, so one pending row per commit is enough: a new event folds into it with a fresh set of attempts. Call
 * inside the event's transaction.
 */
export async function enqueueGithubStatus(tx: Tx, projectId: string, runId: string): Promise<number> {
  const run = (
    await tx.query(
      `SELECT pr_head_sha, change_id, pr_number FROM runs
        WHERE id = $1 AND project_id = $2 AND kind IN ${JUDGED_KINDS} AND pr_head_sha IS NOT NULL`,
      [runId, projectId],
    )
  ).rows[0];
  if (!run) return 0;
  const headSha = run.pr_head_sha as string;
  const integration = await tx.query('SELECT 1 FROM github_integrations WHERE project_id = $1', [projectId]);
  if (integration.rows.length === 0) return 0;
  // A decision on an older commit can add a group the pull request's newest commit must now hear from: that one's
  // status is re-sent too.
  const newest = (
    await tx.query(
      `SELECT pr_head_sha FROM runs
        WHERE project_id = $1 AND pr_head_sha IS NOT NULL AND runner_id IS NOT NULL
          AND (change_id = $2 OR pr_number = $3)
        GROUP BY pr_head_sha ORDER BY min(seq) DESC LIMIT 1`,
      [projectId, run.change_id, run.pr_number],
    )
  ).rows[0]?.pr_head_sha as string | undefined;
  let queued = await queueGithubStatus(tx, projectId, headSha);
  if (newest && newest !== headSha) queued += await queueGithubStatus(tx, projectId, newest);
  return queued;
}

/** One pending status for a commit: folds into a queued row (not one being delivered) or adds one. */
export async function queueGithubStatus(tx: Queryable, projectId: string, headSha: string): Promise<number> {
  const folded = await tx.query(
    `UPDATE notification_outbox SET next_attempt_at = now(), attempts = 0
      WHERE github_project_id = $1 AND payload ->> 'headSha' = $2 AND status = 'pending'
        AND (in_flight_until IS NULL OR in_flight_until < now())
      RETURNING id`,
    [projectId, headSha],
  );
  if (folded.rowCount > 0) return 0;
  const { rowCount } = await tx.query(
    `INSERT INTO notification_outbox (github_project_id, event, payload) VALUES ($1, 'github.status', $2::text::jsonb)`,
    [projectId, JSON.stringify({ headSha })],
  );
  return rowCount;
}

/** One (service, stage) group of a commit's decisions, as the shared rule (decisions.ts) judged it. */
export interface DecisionGroup {
  /** The group's latest decision; null when the group is missing (it decided on another commit of the change). */
  lastId: string | null;
  /** decision, or verification (an agent's evidence-backed verification, docs/agents.md). */
  kind: 'decision' | 'verification';
  service: string;
  stage: string;
  state: CommitStatus['state'];
  /** An earlier rejection holds the group (its latest decision would otherwise pass). */
  held: boolean;
  /** An earlier evidence-backed failed verification on this commit holds the group blocked. */
  verifyHeld?: boolean;
  /** Expected (it decided on another commit of the same change or pull request) but not on this commit yet. */
  missing: boolean;
  outcome: string | null;
  approval: 'none' | 'approved' | 'rejected' | null;
  summary: string;
  /** Who signed the latest decision last. */
  signer: string | null;
  /** Who rejected the decision that holds the group. */
  rejectedBy: string | null;
  /** The whole commit's state (decisions.ts subject_state). */
  commitState: CommitStatus['state'];
}

/**
 * The groups of a pull request's head commit in a project, most recently decided first, missing ones last. The groups
 * it must hear from are those that decided on any commit of the same change or pull request.
 */
async function decisionGroups(db: Queryable, projectId: string, headSha: string): Promise<DecisionGroup[]> {
  const { rows } = await db.query(
    `WITH dec AS (
       SELECT $2::text AS subject, seq, id, kind, service, stage, outcome, approval, change_id, pr_number
         FROM runs WHERE project_id = $1 AND pr_head_sha = $2 AND kind IN ${JUDGED_KINDS}
     ),
     expected AS (
       SELECT DISTINCT $2::text AS subject, coalesce(r.service, '') AS service, r.stage FROM runs r
        WHERE r.project_id = $1 AND r.kind = 'decision'
          AND (r.change_id IN (SELECT change_id FROM dec) OR r.pr_number IN (SELECT pr_number FROM dec)
               OR r.pr_head_sha = $2)
     ),
     acked AS (
       SELECT DISTINCT d.subject FROM dec d JOIN approvals a ON a.run_id = d.id WHERE a.acknowledges_missing
     ),
     ${decisionStateCtes()}
     SELECT g.last_id, g.kind, g.service, g.stage, g.state, g.held, g.verify_held, false AS missing, g.outcome,
            g.approval, g.last_seq,
            coalesce(l.summary, '') AS summary,
            (SELECT u.name FROM approvals a JOIN users u ON u.id = a.user_id
              WHERE a.run_id = g.last_id ORDER BY a.at DESC, a.id DESC LIMIT 1) AS signer,
            (SELECT u.name FROM runs rr JOIN approvals a ON a.run_id = rr.id JOIN users u ON u.id = a.user_id
              WHERE rr.seq = g.rejected_seq ORDER BY a.at DESC, a.id DESC LIMIT 1) AS rejected_by,
            s.state AS commit_state
       FROM grp_state g JOIN runs l ON l.id = g.last_id JOIN subject_state s ON s.subject = g.subject
     UNION ALL
     SELECT NULL, 'decision', m.service, m.stage, 'pending', false, false, true, NULL, NULL, NULL, '', NULL, NULL, s.state
       FROM missing m JOIN subject_state s ON s.subject = m.subject
      ORDER BY last_seq DESC NULLS LAST, service, stage`,
    [projectId, headSha],
  );
  return rows.map((r) => ({
    lastId: r.last_id ?? null,
    kind: r.kind,
    service: r.service,
    stage: r.stage,
    state: r.state,
    held: r.held === true,
    verifyHeld: r.verify_held === true,
    missing: r.missing === true,
    outcome: r.outcome ?? null,
    approval: r.approval ?? null,
    summary: r.summary,
    signer: r.signer ?? null,
    rejectedBy: r.rejected_by ?? null,
    commitState: r.commit_state,
  }));
}

export interface CommitStatus {
  state: 'success' | 'pending' | 'failure';
  description: string;
}

/** A plain, short description: no control characters, at most 140 characters (GitHub's limit). */
export function plainDescription(text: string): string {
  const flat = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Counted and cut in code points, never inside a surrogate pair.
  const points = Array.from(flat);
  return points.length <= 140 ? flat : `${points.slice(0, 139).join('')}…`;
}

/**
 * The words for one decision run and its latest sign-off (the state is the shared rule's, decisions.ts): blocked,
 * rejected, approved, passed, or waiting for sign-off.
 */
export function describeDecision(
  outcome: string,
  approval: 'none' | 'approved' | 'rejected',
  signer: string | null,
  summary: string,
  kind: 'decision' | 'verification' = 'decision',
): string {
  const by = signer ? ` by ${signer}` : '';
  if (kind === 'verification' && outcome === 'failed' && approval === 'approved')
    return plainDescription(`Overruled in vgate${by}`);
  if (outcome === 'failed') return plainDescription(`Blocked: ${summary}`);
  if (approval === 'rejected') return plainDescription(`Rejected in vgate${by}`);
  if (approval === 'approved') return plainDescription(`Approved in vgate${by}`);
  if (outcome === 'passed') return plainDescription(`Passed: ${summary}`);
  return plainDescription('Waiting for sign-off in vgate');
}

/**
 * A commit's status from its groups (most recent first, missing ones last), as decisions.ts judged them. With one
 * group, its words; with several, the blocking group (the most recent, with how many more) is named; the target is
 * the blocking group's latest run, else the latest run.
 */
export function describeCommit(groups: DecisionGroup[]): (CommitStatus & { runId: string }) | null {
  const decided = groups.filter((g) => g.lastId !== null);
  if (decided.length === 0) return null;
  const name = (g: DecisionGroup) => {
    const base = g.service ? `${g.service} · ${g.stage}` : g.stage;
    return g.kind === 'verification' ? `agent verification · ${base}` : base;
  };
  const words = (g: DecisionGroup) =>
    g.missing
      ? `Waiting for ${name(g)} on this commit`
      : g.verifyHeld
        ? 'Blocked by an earlier failed verification on this commit'
        : g.held
          ? `Rejected in vgate${g.rejectedBy ? ` by ${g.rejectedBy}` : ''}; sign off the new run`
          : describeDecision(g.outcome ?? '', g.approval ?? 'none', g.signer, g.summary, g.kind);
  const state = groups[0].commitState;
  const latest = decided[0].lastId as string;
  // An agent's verification never stands in for a decision (docs/agents.md rule 3).
  if (state === 'pending' && !groups.some((g) => g.kind === 'decision'))
    return { state, description: 'Waiting for a vgate decision on this commit', runId: latest };
  if (groups.length === 1) return { state, description: plainDescription(words(groups[0])), runId: latest };
  if (state === 'success')
    return {
      state,
      description: plainDescription(`All ${groups.length} decisions passed or approved in vgate`),
      runId: latest,
    };
  const blocking = groups.filter((g) => g.state === state);
  const [first] = blocking;
  const more = blocking.length > 1 ? ` (+${blocking.length - 1} more)` : '';
  if (first.missing)
    return { state, description: plainDescription(`Waiting for ${name(first)}${more} on this commit`), runId: latest };
  return {
    state,
    description: plainDescription(`${name(first)}${more}: ${words(first)}`),
    runId: first.lastId as string,
  };
}

export class GithubDeliveryError extends Error {}
/** A failure no retry can fix (the repository moved): the delivery is given up at once. */
export class GithubPermanentError extends GithubDeliveryError {}

/**
 * Sends the current status of a pull request's head commit, computed now from its decision runs (decisions.ts).
 * Records success, or GitHub's own error message, on the integration. Run it under the commit's lock (notify.ts).
 */
export async function deliverGithubStatus(
  db: Queryable,
  config: Config,
  box: SecretBox | null,
  projectId: string,
  headSha: string,
): Promise<string | null> {
  const integration = (
    await db.query('SELECT repo, token_ciphertext FROM github_integrations WHERE project_id = $1', [projectId])
  ).rows[0];
  if (!integration) return 'skipped: the GitHub integration was removed';
  if (!box) throw await recordFailure(db, projectId, 'VGATE_SECRET_KEY is not set on the server');
  const status = describeCommit(await decisionGroups(db, projectId, headSha));
  if (!status) return 'skipped: no decision run for this commit';
  const slug = (await db.query('SELECT slug FROM projects WHERE id = $1', [projectId])).rows[0]?.slug as string;
  let token: string;
  try {
    token = box.decrypt(integration.token_ciphertext, projectId);
  } catch (error) {
    throw await recordFailure(db, projectId, (error as Error).message);
  }
  const url = `${config.githubApiUrl}/repos/${integration.repo}/statuses/${headSha}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      // Never followed: a token is only ever sent to the configured repository's URL.
      redirect: 'manual',
      signal: AbortSignal.timeout(config.deliveryTimeoutMs),
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': GITHUB_API_VERSION,
        'content-type': 'application/json',
        'user-agent': 'vgate-server',
      },
      body: JSON.stringify({
        state: status.state,
        context: GITHUB_CONTEXT,
        description: status.description,
        target_url: `${config.publicUrl}/projects/${slug}/runs/${status.runId}`,
      }),
    });
  } catch (error) {
    const reason =
      (error as Error).name === 'TimeoutError' ? `no answer within ${config.deliveryTimeoutMs} ms` : 'unreachable';
    throw await recordFailure(db, projectId, `GitHub ${reason}`, token);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    // GitHub answers 301/307 for a renamed or transferred repository: retrying cannot help, the setting must change.
    const location = plainDescription(response.headers.get('location') ?? 'no location given').slice(0, 200);
    throw await recordFailure(db, projectId, `repository moved or renamed: ${location}`, token, GithubPermanentError);
  }
  if (response.ok) {
    await response.body?.cancel().catch(() => undefined);
    await db.query(
      'UPDATE github_integrations SET last_delivered_at = now(), last_error = NULL WHERE project_id = $1',
      [projectId],
    );
    return null;
  }
  // GitHub's own message ("Bad credentials", "Not Found", ...), bounded and never echoing the token.
  let message = `GitHub answered ${response.status}`;
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body.message === 'string') message += `: ${body.message.slice(0, 200)}`;
  } catch {
    // not JSON
  }
  throw await recordFailure(db, projectId, message, token);
}

async function recordFailure(
  db: Queryable,
  projectId: string,
  message: string,
  token?: string,
  Kind: typeof GithubDeliveryError = GithubDeliveryError,
) {
  const safe = token ? message.split(token).join('[token]') : message;
  await db.query('UPDATE github_integrations SET last_error = $2 WHERE project_id = $1', [projectId, safe]);
  return new Kind(safe);
}
