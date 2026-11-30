/**
 * Agent runners (docs/agents.md): the job queue, the agent policy (budgets, daily cap, stop switch), spend accounting,
 * the automatic triggers and the hourly audit. The routes are in routes/agents.ts.
 *
 * What the server trusts: a runner's signed requests (it is the trusted process that ran the deterministic checks) and
 * the evidence bundles it pushed. What it never trusts: prose. A finished job must point at completed bundles that this
 * runner pushed for this job; the audit re-checks that every hour, and requeues or fails jobs whose lease ran out.
 */
import { appendAudit, type Actor } from './audit.ts';
import { LOCKS, transaction, type Db, type Queryable, type Tx } from './db.ts';
import { iso } from './http.ts';
import { log } from './log.ts';

export const JOB_KINDS = ['verify-pr', 'reproduce-bug'] as const;
export type JobKind = (typeof JOB_KINDS)[number];
export const JOB_STATES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export type JobState = (typeof JOB_STATES)[number];

/** How long a claim lasts without a heartbeat, by default (VGATE_AGENT_LEASE_SECONDS). */
export const LEASE_SECONDS = 120;
/** Where a runner's agent and re-check run (docs/agents.md): only `docker` keeps the runner's key from them. */
export const AGENT_SANDBOXES = ['docker', 'unsafe-worktree'] as const;

/** Claims a job may have; a lease that expires on the last one fails the job. */
export const MAX_ATTEMPTS = 3;
/** The longest report text handed to an agent (it is untrusted data, wrapped by the runner). */
export const REPORT_LIMIT = 20_000;
/** Hard per-job spend ceiling recorded in the ledger (overruns are never clamped to the job's budget). */
export const MAX_JOB_SPEND_USD = 1000;
/** Agent families that cannot prove independence from a known change author (Rule 8). */
export const OPAQUE_FAMILIES = ['multi', 'cursor', 'unknown'] as const;

/**
 * Built-in harness vendor families and model-name family rules, copied from `packages/adapters/harnesses.ts`
 * (`inferModelFamily`) because `apps/server/Dockerfile` and `tsconfig.json` do not bundle `packages/adapters`.
 */
const BUILTIN_HARNESS_FAMILY: Record<string, string> = {
  agy: 'google',
  claude: 'anthropic',
  cursor: 'cursor',
  codex: 'openai',
  dsh: 'deepseek',
  opencode: 'multi',
  pi: 'multi',
  omp: 'multi',
  grokbot: 'xai',
};

const MODEL_FAMILY_RULES: ReadonlyArray<{ family: string; match: (tokens: readonly string[]) => boolean }> = [
  {
    family: 'anthropic',
    match: (tokens) =>
      tokens.some(
        (t) => t === 'anthropic' || t.startsWith('claude') || t === 'opus' || t === 'sonnet' || t === 'haiku',
      ),
  },
  {
    family: 'google',
    match: (tokens) =>
      tokens.some(
        (t) => t === 'google' || t.startsWith('gemini') || t.startsWith('gemma') || t === 'palm' || t === 'vertex',
      ),
  },
  {
    family: 'openai',
    match: (tokens) =>
      tokens.some(
        (t) =>
          t === 'openai' ||
          t.startsWith('gpt') ||
          t.startsWith('chatgpt') ||
          t === 'codex' ||
          t === 'o1' ||
          t === 'o3' ||
          t === 'o4',
      ),
  },
  {
    family: 'xai',
    match: (tokens) => tokens.some((t) => t === 'xai' || t.startsWith('grok')),
  },
  {
    family: 'deepseek',
    match: (tokens) => tokens.some((t) => t.startsWith('deepseek')),
  },
  {
    family: 'meta',
    match: (tokens) => tokens.some((t) => t === 'meta' || t.startsWith('llama')),
  },
  {
    family: 'mistral',
    match: (tokens) =>
      tokens.some((t) => t.startsWith('mistral') || t.startsWith('mixtral') || t.startsWith('codestral')),
  },
  {
    family: 'qwen',
    match: (tokens) => tokens.some((t) => t.startsWith('qwen')),
  },
];

/** Infers the vendor family from model identifier first, else built-in harness vendor family, else `'unknown'`. */
export function inferModelFamily(harness: string, model?: string): string {
  if (model !== undefined && model.trim().length > 0) {
    const normalized = model.trim().toLowerCase();
    const tokens = normalized.split(/[^a-z0-9]+/).filter((token) => token.length > 0);
    for (const rule of MODEL_FAMILY_RULES) {
      if (rule.match(tokens)) return rule.family;
    }
  }
  const normalizedHarness = harness.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(BUILTIN_HARNESS_FAMILY, normalizedHarness)) {
    return BUILTIN_HARNESS_FAMILY[normalizedHarness];
  }
  return 'unknown';
}

export interface Budget {
  maxUsd: number;
  maxMinutes: number;
}

export interface Policy {
  enabled: boolean;
  dailyUsdCap: number;
  defaults: Record<JobKind, Budget>;
  autoVerifyPullRequests: boolean;
  autoReproduceIncidents: boolean;
  stopped: boolean;
  stoppedReason: string | null;
  stoppedBy: string | null;
}

/** A project without a policy row: agents are opt-in, so nothing runs and nothing may be spent. */
export const DEFAULT_POLICY: Policy = {
  enabled: false,
  dailyUsdCap: 0,
  defaults: { 'verify-pr': { maxUsd: 5, maxMinutes: 30 }, 'reproduce-bug': { maxUsd: 5, maxMinutes: 30 } },
  autoVerifyPullRequests: false,
  autoReproduceIncidents: false,
  stopped: false,
  stoppedReason: null,
  stoppedBy: null,
};

export async function loadPolicy(db: Queryable, projectId: string, lock = false): Promise<Policy> {
  const { rows } = await db.query(
    `SELECT p.*, u.name AS stopped_by_name FROM agent_policies p LEFT JOIN users u ON u.id = p.stopped_by
      WHERE p.project_id = $1${lock ? ' FOR UPDATE OF p' : ''}`,
    [projectId],
  );
  const r = rows[0];
  if (!r) return structuredClone(DEFAULT_POLICY);
  return {
    enabled: r.enabled,
    dailyUsdCap: Number(r.daily_usd_cap),
    defaults: { ...DEFAULT_POLICY.defaults, ...(r.defaults as Partial<Record<JobKind, Budget>>) },
    autoVerifyPullRequests: r.auto_verify_pull_requests,
    autoReproduceIncidents: r.auto_reproduce_incidents,
    stopped: r.stopped,
    stoppedReason: r.stopped_reason ?? null,
    stoppedBy: r.stopped_by_name ?? null,
  };
}

/** The project's agent spend since 00:00 UTC today. */
export async function spentToday(db: Queryable, projectId: string): Promise<number> {
  const { rows } = await db.query(
    `SELECT coalesce(sum(usd), 0)::float8 AS usd FROM agent_spend
      WHERE project_id = $1 AND at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [projectId],
  );
  return Number(rows[0].usd);
}

/** Remaining budgets reserved by currently running jobs in the project: sum(max(0, budget_usd - spent_usd)). */
export async function reservedToday(db: Queryable, projectId: string): Promise<number> {
  const { rows } = await db.query(
    `SELECT coalesce(sum(greatest(0::double precision, budget_usd - spent_usd)), 0)::float8 AS usd
       FROM jobs
      WHERE project_id = $1 AND state = 'running'`,
    [projectId],
  );
  return Number(rows[0].usd);
}

export function policyJson(p: Policy, spent: number) {
  return {
    enabled: p.enabled,
    dailyUsdCap: p.dailyUsdCap,
    defaults: p.defaults,
    autoVerifyPullRequests: p.autoVerifyPullRequests,
    autoReproduceIncidents: p.autoReproduceIncidents,
    stopped: p.stopped,
    stoppedReason: p.stoppedReason,
    stoppedBy: p.stoppedBy,
    spentTodayUsd: Math.round(spent * 1e6) / 1e6,
  };
}

export const JOB_SELECT = `SELECT j.*, p.slug AS project_slug, rn.name AS runner_name
  FROM jobs j JOIN projects p ON p.id = j.project_id LEFT JOIN runners rn ON rn.id = j.runner_id`;

export function jobJson(r: Record<string, any>) {
  return {
    id: r.id,
    project: r.project_slug,
    kind: r.kind,
    state: r.state,
    input: r.input,
    budget: { maxUsd: Number(r.budget_usd), maxMinutes: Number(r.budget_minutes) },
    attempts: Number(r.attempts),
    createdBy:
      r.created_by_type === 'user'
        ? { type: 'user', ...(r.created_by_name ? { name: r.created_by_name } : {}) }
        : { type: 'system' },
    runner: r.runner_id
      ? {
          id: r.runner_id,
          name: r.runner_name,
          ...(r.agent_harness
            ? { agent: r.agent_model ? `${r.agent_harness}/${r.agent_model}` : r.agent_harness }
            : {}),
          ...(r.agent_family ? { family: r.agent_family } : {}),
          ...(r.agent_sandbox ? { sandbox: r.agent_sandbox } : {}),
        }
      : null,
    createdAt: iso(r.created_at),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    leaseUntil: r.state === 'running' ? iso(r.lease_until) : null,
    spentUsd: Number(r.attempts) === 0 ? null : Number(r.spent_usd),
    result: r.result ?? null,
    error: r.error ?? null,
  };
}

/**
 * Records a runner's spend report: monotonic (a lower figure changes nothing), never clamped to the job's budget, up to
 * the hard per-job ceiling (`MAX_JOB_SPEND_USD`, $1000) so overruns count against the daily cap and show in KPIs. The
 * increase goes to the ledger the daily cap reads. Returns the job's spend now.
 */
export async function recordSpend(tx: Tx, job: Record<string, any>, reported: number | undefined): Promise<number> {
  const before = Number(job.spent_usd);
  if (reported === undefined || !Number.isFinite(reported)) return before;
  const now = Math.min(Math.max(before, reported), MAX_JOB_SPEND_USD);
  if (now <= before) return before;
  await tx.query('UPDATE jobs SET spent_usd = $2 WHERE id = $1', [job.id, now]);
  await tx.query('INSERT INTO agent_spend (project_id, job_id, usd) VALUES ($1, $2, $3)', [
    job.project_id,
    job.id,
    now - before,
  ]);
  return now;
}

export interface NewJob {
  projectId: string;
  kind: JobKind;
  input: Record<string, unknown>;
  budget: Budget;
  createdBy: { id: string; name: string } | null;
  incidentId?: string | null;
}

/** Inserts a queued job and its audit entry; returns the job's id. */
export async function insertJob(tx: Tx, job: NewJob): Promise<string> {
  const { rows } = await tx.query(
    `INSERT INTO jobs (project_id, kind, input, budget_usd, budget_minutes, created_by_type, created_by,
                       created_by_name, incident_id)
     VALUES ($1, $2, $3::text::jsonb, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      job.projectId,
      job.kind,
      JSON.stringify(job.input),
      job.budget.maxUsd,
      job.budget.maxMinutes,
      job.createdBy ? 'user' : 'system',
      job.createdBy?.id ?? null,
      job.createdBy?.name ?? null,
      job.incidentId ?? null,
    ],
  );
  const id = rows[0].id as string;
  const actor: Actor = job.createdBy
    ? { type: 'user', id: job.createdBy.id, name: job.createdBy.name }
    : { type: 'system', name: 'agent policy' };
  await appendAudit(tx, {
    projectId: job.projectId,
    actor,
    action: 'job.created',
    target: `job:${id}`,
    details: {
      kind: job.kind,
      budget: job.budget,
      ...(job.kind === 'verify-pr'
        ? { pullRequest: job.input.pullRequest, headSha: job.input.headSha }
        : { title: job.input.title, incidentId: job.incidentId ?? null }),
    },
  });
  return id;
}

/**
 * autoVerifyPullRequests: a decision run on a pull request's head commit queues one verify-pr job for that (project,
 * pull request, head) unless one that counts exists already: not cancelled, and not taken by an agent of the head's
 * author family (or an opaque family) before the author was known. Call inside the run's transaction.
 */
export async function autoVerify(
  tx: Tx,
  projectId: string,
  pr: { number: number; headSha: string; baseSha?: string },
): Promise<string | null> {
  const policy = await loadPolicy(tx, projectId);
  if (!policy.enabled || !policy.autoVerifyPullRequests) return null;
  // Two decisions for the same head completing at once must not queue two jobs.
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`verify:${projectId}:${pr.headSha}`]);
  // A job that counts: not cancelled, and not one an agent of the author's own family (or an opaque one) already took
  // before the author was known (Rule 8) — a queued job is still open to any eligible runner.
  const existing = await tx.query(
    `SELECT 1 FROM jobs j WHERE j.project_id = $1 AND j.kind = 'verify-pr' AND j.input ->> 'headSha' = $2
        AND j.state <> 'cancelled'
        AND NOT (j.state <> 'queued' AND j.agent_family IS NOT NULL AND EXISTS (
              SELECT 1 FROM (${authorFamiliesSql('j.project_id', "j.input ->> 'headSha'")}) a
               WHERE a.family = lower(j.agent_family) OR lower(j.agent_family) = ANY($3::text[])))
      LIMIT 1`,
    [projectId, pr.headSha, [...OPAQUE_FAMILIES]],
  );
  if (existing.rows.length > 0) return null;
  return insertJob(tx, {
    projectId,
    kind: 'verify-pr',
    input: { pullRequest: pr.number, headSha: pr.headSha },
    budget: policy.defaults['verify-pr'],
    createdBy: null,
  });
}

/**
 * autoReproduceIncidents: a new incident queues a reproduce-bug job. The report is the incident's title and description
 * as people wrote them: untrusted data for the agent (the runner wraps and flags it, docs/agents.md rule 6).
 */
export async function autoReproduce(
  tx: Tx,
  projectId: string,
  incident: { id: string; title: string; description: string | null; service: string | null },
): Promise<string | null> {
  const policy = await loadPolicy(tx, projectId);
  if (!policy.enabled || !policy.autoReproduceIncidents) return null;
  const report = [incident.title, incident.description ?? ''].filter((s) => s.trim() !== '').join('\n\n');
  return insertJob(tx, {
    projectId,
    kind: 'reproduce-bug',
    input: {
      title: incident.title.slice(0, 200),
      report: report.slice(0, REPORT_LIMIT),
      incidentId: incident.id,
      ...(incident.service ? { service: incident.service } : {}),
    },
    budget: policy.defaults['reproduce-bug'],
    createdBy: null,
    incidentId: incident.id,
  });
}

/**
 * The family of a pull request head's author, when a runner's evidence for that head recorded one: from `runs.author_family`
 * (persisted even for documents over 256 KiB before truncation), or the parsed `author` of a `vgate.decision/1` /
 * `detected` of a `vgate.claim/1`. Lower-cased; empty when unknown.
 */
export function authorFamiliesSql(project: string, head: string): string {
  const parsedFamily = `lower(trim(coalesce(f.parsed -> 'author' ->> 'family', f.parsed -> 'detected' ->> 'family')))`;
  return `SELECT family FROM (
    SELECT lower(trim(r.author_family)) AS family
      FROM runs r
     WHERE r.project_id = ${project} AND r.pr_head_sha = ${head} AND r.runner_id IS NOT NULL
       AND r.author_family IS NOT NULL AND trim(r.author_family) <> '' AND lower(trim(r.author_family)) <> 'unknown'
    UNION
    SELECT ${parsedFamily} AS family
      FROM runs r JOIN run_files f ON f.run_id = r.id
     WHERE r.project_id = ${project} AND r.pr_head_sha = ${head} AND r.runner_id IS NOT NULL
       AND f.schema IN ('vgate.decision/1', 'vgate.claim/1')
       AND ${parsedFamily} IS NOT NULL AND ${parsedFamily} <> '' AND ${parsedFamily} <> 'unknown'
  ) af`;
}

export async function authorFamilies(db: Queryable, projectId: string, headSha: string): Promise<string[]> {
  const { rows } = await db.query(authorFamiliesSql('$1', '$2'), [projectId, headSha]);
  return rows.map((r) => r.family as string).filter(Boolean);
}

export interface AgentAuditResult {
  requeued: number;
  failed: number;
  silentRunners: number;
  evidenceMissing: number;
}

const SYSTEM: Actor = { type: 'system', name: 'agent audit' };

/**
 * The hourly audit (docs/agents.md rule 7), one replica at a time: running jobs whose lease expired go back to the
 * queue (or fail on their last attempt) and the runners that held them are recorded as silent; finished jobs whose runs
 * no longer resolve to this job and runner are flagged. Every finding is an audit entry.
 */
export async function runAgentAudit(db: Db): Promise<AgentAuditResult> {
  const result: AgentAuditResult = { requeued: 0, failed: 0, silentRunners: 0, evidenceMissing: 0 };
  await transaction(db, async (tx) => {
    const { rows: lock } = await tx.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [LOCKS.agentAudit]);
    if (lock[0].ok !== true) return;

    const { rows: expired } = await tx.query(
      `SELECT j.*, rn.name AS runner_name, rn.last_seen_at AS runner_last_seen FROM jobs j
         LEFT JOIN runners rn ON rn.id = j.runner_id
        WHERE j.state = 'running' AND j.lease_until < now()
        ORDER BY j.seq FOR UPDATE OF j SKIP LOCKED LIMIT 1000`,
    );
    const silent = new Map<string, { projectId: string; name: string; lastSeen: Date | null; jobs: string[] }>();
    for (const job of expired) {
      const requeue = Number(job.attempts) < MAX_ATTEMPTS;
      if (requeue) {
        await tx.query(
          `UPDATE jobs SET state = 'queued', runner_id = NULL, agent_harness = NULL, agent_model = NULL,
                  agent_family = NULL, agent_sandbox = NULL, author_family = NULL, lease_until = NULL, heartbeat_at = NULL, started_at = NULL,
                  error = $2
            WHERE id = $1`,
          [job.id, `lease expired on attempt ${job.attempts}; handed back to the queue`],
        );
        result.requeued++;
      } else {
        await tx.query(
          `UPDATE jobs SET state = 'failed', finished_at = now(), lease_until = NULL, error = 'lease expired' WHERE id = $1`,
          [job.id],
        );
        result.failed++;
      }
      await appendAudit(tx, {
        projectId: job.project_id,
        actor: SYSTEM,
        action: 'job.lease_expired',
        target: `job:${job.id}`,
        details: {
          runnerId: job.runner_id,
          attempts: Number(job.attempts),
          leaseUntil: iso(job.lease_until),
          lastHeartbeatAt: iso(job.heartbeat_at),
          outcome: requeue ? 'requeued' : 'failed',
        },
      });
      if (job.runner_id) {
        const s = silent.get(job.runner_id) ?? {
          projectId: job.project_id,
          name: job.runner_name,
          lastSeen: job.runner_last_seen ?? null,
          jobs: [] as string[],
        };
        s.jobs.push(job.id);
        silent.set(job.runner_id, s);
      }
    }
    for (const [runnerId, s] of silent) {
      await appendAudit(tx, {
        projectId: s.projectId,
        actor: SYSTEM,
        action: 'runner.silent',
        target: `runner:${runnerId}`,
        details: { name: s.name, lastSeenAt: iso(s.lastSeen), jobs: s.jobs },
      });
      result.silentRunners++;
    }

    // A finished job's evidence: every run it names must still exist, answer this job, and come from its runner.
    const { rows: broken } = await tx.query(
      `SELECT j.id, j.project_id, j.runner_id, x.missing FROM jobs j
         CROSS JOIN LATERAL (
           SELECT array_agg(e.rid ORDER BY e.rid) AS missing FROM jsonb_array_elements_text(j.result -> 'runIds') AS e(rid)
            WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.id::text = e.rid AND r.job_id = j.id
                                                    AND r.runner_id IS NOT DISTINCT FROM j.runner_id)) x
        WHERE j.state IN ('succeeded', 'failed') AND j.result IS NOT NULL AND j.evidence_flagged_at IS NULL
          AND x.missing IS NOT NULL
        LIMIT 1000`,
    );
    for (const job of broken) {
      await tx.query('UPDATE jobs SET evidence_flagged_at = now() WHERE id = $1', [job.id]);
      await appendAudit(tx, {
        projectId: job.project_id,
        actor: SYSTEM,
        action: 'job.evidence_missing',
        target: `job:${job.id}`,
        details: { runnerId: job.runner_id, runIds: job.missing },
      });
      result.evidenceMissing++;
    }
  });
  if (result.requeued || result.failed || result.silentRunners || result.evidenceMissing)
    log('info', 'agent audit', { ...result });
  return result;
}
