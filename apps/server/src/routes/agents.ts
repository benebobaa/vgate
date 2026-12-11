/**
 * Agent runners (docs/agents.md): jobs and the agent policy for people (session), and claim, heartbeat and finish for
 * runners, signed exactly like POST /bundles: `X-Vgate-Runner-Signature` over `<METHOD> <path> <date> <body sha256>`,
 * verified from headers alone before a byte of the body is read.
 */
import { verify } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import {
  AGENT_SANDBOXES,
  authorFamilies,
  authorFamiliesSql,
  inferModelFamily,
  insertJob,
  JOB_KINDS,
  JOB_SELECT,
  JOB_STATES,
  jobJson,
  loadPolicy,
  OPAQUE_FAMILIES,
  policyJson,
  recordSpend,
  REPORT_LIMIT,
  reservedToday,
  spentToday,
  type Budget,
  type Policy,
} from '../agents.ts';
import { appendAudit } from '../audit.ts';
import { projectAccess, projectFor, requireUser, type Permission } from '../auth.ts';
import { worse } from '../bundles.ts';
import { transaction, type Queryable } from '../db.ts';
import { badRequest, conflict, forbidden, HttpError, notFound, unauthorized, unprocessable } from '../errors.ts';
import {
  decodeCursor,
  encodeCursor,
  limitParam,
  parseWith,
  readJson,
  SHA_RE,
  slugParam,
  uuidParam,
  type AppEnv,
  type Ctx,
  type Deps,
} from '../http.ts';
import { runnerByKeyId, SELF_CHECK_WINDOW_MS } from './runners.ts';
import type { Outcome } from '../../../../packages/schema/bundle.ts';

const COMMIT = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/, 'must be a full commit sha');
const BudgetSchema = z.object({
  maxUsd: z.number().min(0.01).max(1000),
  maxMinutes: z.number().int().min(1).max(720),
});
const VerifyPrInput = z
  .object({
    pullRequest: z.number().int().min(1).max(2_147_483_647),
    headSha: COMMIT,
    baseSha: COMMIT.optional(),
    focus: z.string().max(2000).optional(),
    /** `reports/resources/profile-diff.json` of a resources run that failed on this pull request (docs/agents.md). */
    profileDiff: z
      .string()
      .max(64 * 1024)
      .optional(),
  })
  .strict()
  .refine((v) => v.baseSha === undefined || v.baseSha !== v.headSha, {
    message: 'baseSha must differ from headSha',
    path: ['baseSha'],
  });
const ReproduceBugInput = z
  .object({
    title: z.string().trim().min(1).max(200),
    report: z.string().min(1).max(REPORT_LIMIT),
    service: z.string().min(1).max(100).optional(),
    incidentId: z.uuid().optional(),
    commitSha: COMMIT.optional(),
  })
  .strict();
const OUTCOMES = ['passed', 'failed', 'attention', 'neutral'] as const;

/**
 * A runner's signed request: who sent it (from headers alone) and its body, which must hash to what was signed. A CI
 * credential (an ephemeral runner, docs/stages.md) may push, create releases and promote, and nothing else: the agent
 * endpoints refuse it unless the caller says CI is fine (`allowCi`).
 */
export async function signedRunnerRequest(c: Ctx, db: Queryable, allowCi = false) {
  const keyId = c.req.header('x-vgate-runner') ?? '';
  const date = c.req.header('x-vgate-date') ?? '';
  const bodySha = (c.req.header('x-vgate-content-sha256') ?? '').toLowerCase();
  const signature = c.req.header('x-vgate-runner-signature') ?? '';
  const refused = (why: string) => unauthorized(`The runner request was refused: ${why}`);
  if (!keyId || !date || !bodySha || !signature)
    throw refused(
      'send X-Vgate-Runner, X-Vgate-Date, X-Vgate-Content-SHA256 and X-Vgate-Runner-Signature (see openapi.yaml).',
    );
  if (keyId.length > 200 || date.length > 100 || signature.length > 200 || !SHA_RE.test(bodySha))
    throw refused('malformed authentication headers.');
  const at = Date.parse(date);
  if (Number.isNaN(at) || Math.abs(Date.now() - at) > SELF_CHECK_WINDOW_MS)
    throw refused('X-Vgate-Date is not within 5 minutes of the server clock.');
  const runner = await runnerByKeyId(db, keyId);
  if (!runner) throw refused('unknown key.');
  if (runner.revoked_at) throw refused('the runner has been revoked or has expired.');
  let ok = false;
  try {
    ok = verify(
      null,
      Buffer.from(`${c.req.method} ${c.req.path} ${date} ${bodySha}`, 'utf8'),
      runner.public_key,
      Buffer.from(signature, 'base64'),
    );
  } catch {
    ok = false;
  }
  if (!ok) throw refused('X-Vgate-Runner-Signature does not verify.');
  if (runner.ci_identity_id && !allowCi) throw forbidden('A CI credential cannot work agent jobs.');
  const raw = await readJson(c, { expectSha256: bodySha, authenticatedAs: `runner:${runner.id}` });
  await db.query('UPDATE runners SET last_seen_at = now() WHERE id = $1', [runner.id]);
  return { runner, raw };
}

/** The request string a runner signs for one of these routes (exported for tests and the CLI's reference). */
export const runnerRequestString = (method: string, path: string, date: string, bodySha256: string): string =>
  `${method} ${path} ${date} ${bodySha256}`;

/** Why a running job should stop now, or null to go on. */
function stopReason(policy: Policy, job: Record<string, any>, spent: number, today: number): string | null {
  if (policy.stopped) return `Agent work in this project is stopped: ${policy.stoppedReason ?? 'no reason given'}`;
  if (!policy.enabled) return 'Agent work is disabled for this project.';
  if (spent >= Number(job.budget_usd)) return `The job's budget of $${Number(job.budget_usd)} is spent.`;
  const minutes = (Date.now() - new Date(job.started_at).getTime()) / 60_000;
  if (minutes >= Number(job.budget_minutes)) return `The job's time budget of ${job.budget_minutes} minutes is spent.`;
  if (today >= policy.dailyUsdCap) return `The project's daily agent budget of $${policy.dailyUsdCap} is spent.`;
  return null;
}

export function agentRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db } = deps;
  /** How long a claim lasts without a heartbeat (VGATE_AGENT_LEASE_SECONDS). */
  const lease = deps.config.agentLeaseSeconds;

  /** A job as the signed-in user may see it: one that does not exist and one in a project they are not in look alike. */
  async function jobFor(c: Ctx, permission: Permission) {
    const user = requireUser(c);
    const jobId = uuidParam(c, 'jobId');
    const { rows } = await db.query(`${JOB_SELECT} WHERE j.id = $1`, [jobId]);
    const job = rows[0];
    if (!job) throw notFound('No such job.');
    let project;
    try {
      project = await projectAccess(db, user, job.project_slug, 'agents.view');
    } catch (error) {
      // An instance admin outside the project may know it exists, but not see its jobs: exactly as for a missing job.
      if (error instanceof HttpError && (error.status === 403 || error.status === 404)) throw notFound('No such job.');
      throw error;
    }
    if (permission !== 'agents.view') await projectAccess(db, user, job.project_slug, permission);
    return { job, project, user };
  }

  api.get('/projects/:slug/jobs', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'agents.view');
    const state = c.req.query('state');
    const kind = c.req.query('kind');
    if (state !== undefined && !(JOB_STATES as readonly string[]).includes(state))
      throw badRequest(`state must be one of ${JOB_STATES.join(', ')}.`);
    if (kind !== undefined && !(JOB_KINDS as readonly string[]).includes(kind))
      throw badRequest(`kind must be one of ${JOB_KINDS.join(', ')}.`);
    const cursor = decodeCursor(c.req.query('cursor'));
    const limit = limitParam(c);
    const { rows } = await db.query(
      `${JOB_SELECT} WHERE j.project_id = $1 AND ($2::text IS NULL OR j.state = $2) AND ($3::text IS NULL OR j.kind = $3)
          AND ($4::bigint IS NULL OR j.seq < $4)
        ORDER BY j.seq DESC LIMIT $5`,
      [project.id, state ?? null, kind ?? null, cursor, limit + 1],
    );
    const page = rows.slice(0, limit);
    return c.json({
      items: page.map(jobJson),
      nextCursor: rows.length > limit ? encodeCursor(Number(page[page.length - 1].seq)) : null,
    });
  });

  api.post('/projects/:slug/jobs', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'agents.run');
    const request = parseWith(
      z.object({ kind: z.enum(JOB_KINDS), input: z.unknown(), budget: BudgetSchema.optional() }),
      await readJson(c),
    );
    const input: Record<string, unknown> =
      request.kind === 'verify-pr'
        ? parseWith(VerifyPrInput, request.input)
        : parseWith(ReproduceBugInput, request.input);
    const id = await transaction(db, async (tx) => {
      const policy = await loadPolicy(tx, project.id);
      if (!policy.enabled)
        throw conflict('Agent work is not enabled for this project; a project admin turns it on in the agent policy.');
      const defaults = policy.defaults[request.kind];
      const budget: Budget = request.budget ?? defaults;
      const over: string[] = [];
      if (budget.maxUsd > defaults.maxUsd) over.push(`budget.maxUsd: at most ${defaults.maxUsd} (the policy default)`);
      if (budget.maxMinutes > defaults.maxMinutes)
        over.push(`budget.maxMinutes: at most ${defaults.maxMinutes} (the policy default)`);
      if (over.length > 0) throw badRequest('A job may only lower the policy budget.', over);
      let incidentId: string | null = null;
      if (request.kind === 'verify-pr') {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`verify:${project.id}:${input.headSha}`]);
        const active = await tx.query(
          `SELECT 1 FROM jobs WHERE project_id = $1 AND kind = 'verify-pr' AND input ->> 'headSha' = $2
              AND state IN ('queued', 'running') LIMIT 1`,
          [project.id, input.headSha],
        );
        if (active.rows.length > 0) throw conflict('A verify-pr job for this commit is already queued or running.');
      } else if (input.incidentId !== undefined) {
        const incident = await tx.query('SELECT 1 FROM incidents WHERE id = $1 AND project_id = $2', [
          input.incidentId,
          project.id,
        ]);
        if (incident.rows.length === 0) throw badRequest('input.incidentId is not an incident of this project.');
        incidentId = input.incidentId as string;
      }
      return insertJob(tx, {
        projectId: project.id,
        kind: request.kind,
        input,
        budget,
        createdBy: { id: user.id, name: user.name },
        incidentId,
      });
    });
    const { rows } = await db.query(`${JOB_SELECT} WHERE j.id = $1`, [id]);
    return c.json(jobJson(rows[0]), 201);
  });

  api.get('/jobs/:jobId', async (c) => {
    const { job } = await jobFor(c, 'agents.view');
    return c.json(jobJson(job));
  });

  api.post('/jobs/:jobId/cancel', async (c) => {
    const { job, user } = await jobFor(c, 'agents.run');
    await transaction(db, async (tx) => {
      const locked = (await tx.query('SELECT state, runner_id FROM jobs WHERE id = $1 FOR UPDATE', [job.id])).rows[0];
      if (!['queued', 'running'].includes(locked.state)) throw conflict(`The job is already ${locked.state}.`);
      await tx.query(
        `UPDATE jobs SET state = 'cancelled', finished_at = now(), lease_until = NULL, error = $2
          WHERE id = $1`,
        [job.id, `cancelled by ${user.name}`],
      );
      await appendAudit(tx, {
        projectId: job.project_id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'job.cancelled',
        target: `job:${job.id}`,
        details: { kind: job.kind, was: locked.state, runnerId: locked.runner_id ?? null },
      });
    });
    const { rows } = await db.query(`${JOB_SELECT} WHERE j.id = $1`, [job.id]);
    return c.json(jobJson(rows[0]));
  });

  api.get('/projects/:slug/agent-policy', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'agents.view');
    const [policy, spent] = await Promise.all([loadPolicy(db, project.id), spentToday(db, project.id)]);
    return c.json(policyJson(policy, spent));
  });

  api.put('/projects/:slug/agent-policy', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'agents.manage');
    const input = parseWith(
      z.object({
        enabled: z.boolean(),
        dailyUsdCap: z.number().min(0).max(100_000),
        defaults: z.object({ 'verify-pr': BudgetSchema, 'reproduce-bug': BudgetSchema }),
        autoVerifyPullRequests: z.boolean().optional(),
        autoReproduceIncidents: z.boolean().optional(),
      }),
      await readJson(c),
    );
    await transaction(db, async (tx) => {
      const before = await loadPolicy(tx, project.id, true);
      const after = {
        enabled: input.enabled,
        dailyUsdCap: input.dailyUsdCap,
        defaults: input.defaults,
        autoVerifyPullRequests: input.autoVerifyPullRequests ?? before.autoVerifyPullRequests,
        autoReproduceIncidents: input.autoReproduceIncidents ?? before.autoReproduceIncidents,
      };
      await tx.query(
        `INSERT INTO agent_policies (project_id, enabled, daily_usd_cap, defaults, auto_verify_pull_requests,
                                     auto_reproduce_incidents, updated_by, updated_at)
         VALUES ($1, $2, $3, $4::text::jsonb, $5, $6, $7, now())
         ON CONFLICT (project_id) DO UPDATE SET enabled = EXCLUDED.enabled, daily_usd_cap = EXCLUDED.daily_usd_cap,
           defaults = EXCLUDED.defaults, auto_verify_pull_requests = EXCLUDED.auto_verify_pull_requests,
           auto_reproduce_incidents = EXCLUDED.auto_reproduce_incidents, updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [
          project.id,
          after.enabled,
          after.dailyUsdCap,
          JSON.stringify(after.defaults),
          after.autoVerifyPullRequests,
          after.autoReproduceIncidents,
          user.id,
        ],
      );
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'agent_policy.updated',
        target: `project:${project.slug}`,
        details: {
          before: {
            enabled: before.enabled,
            dailyUsdCap: before.dailyUsdCap,
            defaults: before.defaults,
            autoVerifyPullRequests: before.autoVerifyPullRequests,
            autoReproduceIncidents: before.autoReproduceIncidents,
          },
          after,
          session: user.sessionLabel,
        },
      });
    });
    const [policy, spent] = await Promise.all([loadPolicy(db, project.id), spentToday(db, project.id)]);
    return c.json(policyJson(policy, spent));
  });

  api.post('/projects/:slug/agent-stop', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'agents.stop');
    const input = parseWith(
      z.object({ stopped: z.boolean(), reason: z.string().trim().min(1).max(500) }),
      await readJson(c),
    );
    await transaction(db, async (tx) => {
      const before = await loadPolicy(tx, project.id, true);
      const defaults = JSON.stringify(before.defaults);
      await tx.query(
        `INSERT INTO agent_policies (project_id, defaults, stopped, stopped_reason, stopped_by, stopped_at)
         VALUES ($1, $2::text::jsonb, $3, $4, $5, CASE WHEN $3 THEN now() END)
         ON CONFLICT (project_id) DO UPDATE SET stopped = EXCLUDED.stopped, stopped_reason = EXCLUDED.stopped_reason,
           stopped_by = EXCLUDED.stopped_by, stopped_at = EXCLUDED.stopped_at`,
        [project.id, defaults, input.stopped, input.stopped ? input.reason : null, input.stopped ? user.id : null],
      );
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: input.stopped ? 'agent.stopped' : 'agent.resumed',
        target: `project:${project.slug}`,
        details: { reason: input.reason, wasStopped: before.stopped, session: user.sessionLabel },
      });
    });
    const [policy, spent] = await Promise.all([loadPolicy(db, project.id), spentToday(db, project.id)]);
    return c.json(policyJson(policy, spent));
  });

  // ---- runner routes ----

  api.post('/runners/jobs/claim', async (c) => {
    const { runner, raw } = await signedRunnerRequest(c, db);
    const input = parseWith(
      z.object({
        kinds: z.array(z.enum(JOB_KINDS)).min(1),
        agent: z.object({
          harness: z.string().trim().min(1).max(50),
          model: z.string().trim().min(1).max(100).optional(),
          family: z.string().trim().min(1).max(50),
          // Where the agent and the re-check run (docs/agents.md): docker, or the runner's own user.
          sandbox: z.enum(AGENT_SANDBOXES),
        }),
      }),
      raw,
    );
    const family = input.agent.family.toLowerCase();
    const inferred = inferModelFamily(input.agent.harness, input.agent.model);
    if (inferred !== 'unknown' && family !== inferred)
      throw badRequest(
        `agent.family ${JSON.stringify(family)} does not match ${input.agent.harness}${input.agent.model ? `/${input.agent.model}` : ''} (inferred ${inferred}).`,
      );
    const opaque = (OPAQUE_FAMILIES as readonly string[]).includes(family);
    const claimed = await transaction(db, async (tx) => {
      // Lock the project's policy row so concurrent claims serialize around dailyUsdCap + in-flight budget reservations.
      const policy = await loadPolicy(tx, runner.project_id, true);
      if (!policy.enabled || policy.stopped) return null;
      const committed = (await spentToday(tx, runner.project_id)) + (await reservedToday(tx, runner.project_id));
      if (committed >= policy.dailyUsdCap) return null;
      // Separation of powers (Rule 8): a verify-pr job is never handed to a runner whose family matches the change's
      // known author — or whose family is opaque (multi/cursor/unknown) when the author is known. Budget reservation
      // (Rule 4): spentToday + reserved in-flight budgets + this job's budget must fit within dailyUsdCap.
      const { rows } = await tx.query(
        `SELECT j.* FROM jobs j
          WHERE j.project_id = $1 AND j.state = 'queued' AND j.kind = ANY($2::text[])
            AND ($4::float8 + j.budget_usd) <= $5::float8
            AND NOT (j.kind = 'verify-pr' AND EXISTS (
                  SELECT 1 FROM (${authorFamiliesSql('j.project_id', "j.input ->> 'headSha'")}) a
                   WHERE $6::boolean OR a.family = $3))
          ORDER BY j.seq FOR UPDATE OF j SKIP LOCKED LIMIT 1`,
        [runner.project_id, input.kinds, family, committed, policy.dailyUsdCap, opaque],
      );
      const job = rows[0];
      if (!job) return null;
      const authors =
        job.kind === 'verify-pr' ? await authorFamilies(tx, runner.project_id, job.input.headSha as string) : [];
      const author = authors.length > 0 ? authors.join(',') : 'unknown';
      await tx.query(
        `UPDATE jobs SET state = 'running', runner_id = $2, agent_harness = $3, agent_model = $4, agent_family = $5,
                author_family = $6, started_at = now(), heartbeat_at = now(),
                lease_until = now() + make_interval(secs => $7), attempts = attempts + 1, error = NULL,
                agent_sandbox = $8
          WHERE id = $1`,
        [job.id, runner.id, input.agent.harness, input.agent.model ?? null, family, author, lease, input.agent.sandbox],
      );
      await appendAudit(tx, {
        projectId: runner.project_id,
        actor: { type: 'runner', id: runner.id, name: runner.name },
        action: 'job.claimed',
        target: `job:${job.id}`,
        details: {
          kind: job.kind,
          attempt: Number(job.attempts) + 1,
          agent: {
            harness: input.agent.harness,
            model: input.agent.model ?? null,
            family,
            sandbox: input.agent.sandbox,
          },
          ...(job.kind === 'verify-pr' ? { authorFamily: author } : {}),
        },
      });
      return job.id as string;
    });
    if (!claimed) return c.body(null, 204);
    const { rows } = await db.query(`${JOB_SELECT} WHERE j.id = $1`, [claimed]);
    const repo = (await db.query('SELECT repo_url FROM projects WHERE id = $1', [runner.project_id])).rows[0];
    return c.json({ ...jobJson(rows[0]), leaseSeconds: lease, repo: repo?.repo_url ?? null });
  });

  /**
   * The job a runner names, locked and checked for every active-claim precondition (H3): belongs to the runner's
   * project (404 otherwise), claimed by this runner, `running`, lease not expired (`lease_until >= now()`), and the
   * project's agent policy enabled and not stopped (409 otherwise).
   */
  async function lockedRunnerJob(tx: Queryable, runner: Record<string, any>, jobId: string) {
    const job = (
      await tx.query(
        `SELECT *, (lease_until IS NOT NULL AND lease_until >= now()) AS lease_active
           FROM jobs WHERE id = $1 AND project_id = $2 FOR UPDATE`,
        [jobId, runner.project_id],
      )
    ).rows[0];
    if (!job) throw notFound('No such job.');
    if (job.runner_id !== runner.id)
      throw conflict(
        job.runner_id
          ? 'Another runner holds this job.'
          : 'This job is not claimed by this runner (its lease expired and it went back to the queue).',
      );
    return job;
  }

  /** Why a job this runner holds may not go on (H3), or null: not running, lease expired, agent work disabled or stopped. */
  async function inactiveReason(tx: Queryable, job: Record<string, any>): Promise<string | null> {
    if (job.state !== 'running')
      return job.state === 'cancelled' && job.error
        ? `The job was cancelled (${job.error}).`
        : `The job is already ${job.state}.`;
    if (!job.lease_active) return "This job's lease has expired.";
    const policy = await loadPolicy(tx, job.project_id);
    if (!policy.enabled) return 'Agent work is disabled for this project.';
    if (policy.stopped) return `Agent work in this project is stopped: ${policy.stoppedReason ?? 'no reason given'}`;
    return null;
  }

  async function runnerJob(tx: Queryable, runner: Record<string, any>, jobId: string) {
    const job = await lockedRunnerJob(tx, runner, jobId);
    const inactive = await inactiveReason(tx, job);
    if (inactive) throw conflict(inactive);
    return { job, policy: await loadPolicy(tx, job.project_id) };
  }

  api.post('/runners/jobs/:jobId/heartbeat', async (c) => {
    const { runner, raw } = await signedRunnerRequest(c, db);
    const jobId = uuidParam(c, 'jobId');
    const input = parseWith(
      z.object({ costUsd: z.number().min(0).max(100_000).optional(), note: z.string().max(500).optional() }),
      raw,
    );
    const answer = await transaction(db, async (tx) => {
      const job = await lockedRunnerJob(tx, runner, jobId);
      // Spend counts toward the day's cap whatever happened to the job meanwhile (cancelled, stopped, lease expired);
      // such a job is told to stop and its lease is not extended (H3).
      const spent = await recordSpend(tx, job, input.costUsd);
      const inactive = await inactiveReason(tx, job);
      if (inactive) return { continue: false, reason: inactive, leaseSeconds: 0 };
      const policy = await loadPolicy(tx, job.project_id);
      const reason = stopReason(policy, job, spent, await spentToday(tx, job.project_id));
      await tx.query(
        `UPDATE jobs SET heartbeat_at = now(), lease_until = now() + make_interval(secs => $2) WHERE id = $1`,
        [job.id, lease],
      );
      return reason ? { continue: false, reason, leaseSeconds: lease } : { continue: true, leaseSeconds: lease };
    });
    return c.json(answer);
  });

  api.post('/runners/jobs/:jobId/finish', async (c) => {
    const { runner, raw } = await signedRunnerRequest(c, db);
    const jobId = uuidParam(c, 'jobId');
    const input = parseWith(
      z.object({
        state: z.enum(['succeeded', 'failed']),
        outcome: z.enum(OUTCOMES),
        summary: z.string().max(4000),
        costUsd: z.number().min(0).max(1000).optional(),
        reproduced: z.boolean().optional(),
        evidenceBacked: z.boolean().optional(),
        bundleIds: z.array(z.uuid()).max(50),
      }),
      raw,
    );
    const bundleIds = [...new Set(input.bundleIds.map((id) => id.toLowerCase()))];
    await transaction(db, async (tx) => {
      const { job } = await runnerJob(tx, runner, jobId);
      if (input.state === 'succeeded' && bundleIds.length === 0)
        throw unprocessable('A succeeded job must point at the evidence bundles it pushed.');
      // The audit trusts side effects, not prose: each bundle must be complete, this project's, pushed by this runner
      // and answer this job.
      const { rows: bundles } = await tx.query(
        `SELECT b.id, b.project_id, b.runner_id, b.state, lower(b.manifest -> 'job' ->> 'id') AS job_id,
                r.id AS run_id, r.kind, r.outcome
           FROM bundles b LEFT JOIN runs r ON r.bundle_id = b.id WHERE b.id = ANY($1::uuid[])`,
        [bundleIds],
      );
      const byId = new Map(bundles.map((b) => [b.id as string, b]));
      const problems: string[] = [];
      for (const id of bundleIds) {
        const b = byId.get(id);
        if (!b || b.project_id !== job.project_id) problems.push(`${id}: no such bundle in this project`);
        else if (b.runner_id !== runner.id) problems.push(`${id}: pushed by another runner or uploaded by a person`);
        else if (b.job_id !== job.id) problems.push(`${id}: its manifest does not answer this job (job.id)`);
        else if (b.state !== 'complete' || !b.run_id) problems.push(`${id}: not complete`);
      }
      if (problems.length > 0) throw unprocessable('Some bundles are not evidence of this job.', problems);
      const spent = await recordSpend(tx, job, input.costUsd);
      // Never better than its evidence: the result is the worse of the runner's word and its runs' outcomes, and a
      // regression or a reproduction is claimed only when a run shows it.
      let outcome: Outcome = input.outcome;
      for (const b of bundles) outcome = worse(outcome, b.outcome as Outcome);
      const result = {
        outcome,
        summary: input.summary,
        costUsd: spent,
        reproduced:
          job.kind === 'reproduce-bug'
            ? input.reproduced === true && bundles.some((b) => b.kind === 'reproduction' && b.outcome === 'attention')
            : null,
        evidenceBacked:
          job.kind === 'verify-pr'
            ? input.evidenceBacked === true && bundles.some((b) => b.kind === 'verification' && b.outcome === 'failed')
            : null,
        runIds: bundleIds.map((id) => byId.get(id)!.run_id as string),
      };
      await tx.query(
        `UPDATE jobs SET state = $2, finished_at = now(), lease_until = NULL, result = $3::text::jsonb,
                error = CASE WHEN $2 = 'failed' THEN $4 END
          WHERE id = $1`,
        [job.id, input.state, JSON.stringify(result), input.summary.slice(0, 500) || 'the runner reported a failure'],
      );
      await appendAudit(tx, {
        projectId: job.project_id,
        actor: { type: 'runner', id: runner.id, name: runner.name },
        action: 'job.finished',
        target: `job:${job.id}`,
        details: {
          state: input.state,
          outcome,
          claimedOutcome: input.outcome,
          runIds: result.runIds,
          spentUsd: spent,
          ...(result.reproduced !== null ? { reproduced: result.reproduced } : {}),
          ...(result.evidenceBacked !== null ? { evidenceBacked: result.evidenceBacked } : {}),
        },
      });
    });
    const { rows } = await db.query(`${JOB_SELECT} WHERE j.id = $1`, [jobId]);
    return c.json(jobJson(rows[0]));
  });
}
