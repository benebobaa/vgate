/** Changes and KPIs, incidents (escaped defects), and the GitHub sign-off integration. */
import type { Hono } from 'hono';
import { z } from 'zod';
import { CHANGE_ID } from '../../../../packages/schema/bundle.ts';
import { autoReproduce } from '../agents.ts';
import { appendAudit } from '../audit.ts';
import { allowed, projectFor, requireUser } from '../auth.ts';
import {
  changeFacts,
  changeHead,
  changePage,
  changeSummaryJson,
  computeKpis,
  kpiFacts,
  windowStart,
  type ChangeState,
} from '../changes.ts';
import { isUniqueViolation, transaction } from '../db.ts';
import { buildReceipt } from '../receipt.ts';
import { badRequest, conflict, HttpError, notFound } from '../errors.ts';
import { GITHUB_CONTEXT, queueGithubStatus, secretBoxOf } from '../github.ts';
import {
  body,
  decodeCursor,
  encodeCursor,
  iso,
  limitParam,
  slugParam,
  SLUG_RE,
  uuidParam,
  type AppEnv,
  type Ctx,
  type Deps,
} from '../http.ts';
import { RUN_SELECT, runSummaryJson } from './runs.ts';

const HttpUrl = z
  .string()
  .max(1000)
  .refine((v) => {
    try {
      return ['http:', 'https:'].includes(new URL(v).protocol);
    } catch {
      return false;
    }
  }, 'must be an http(s) URL');

const ChangeIdField = z.string().regex(CHANGE_ID, 'must be pr-<n>, mr-<n> or branch-<slug>-<8 hex>');

function changeIdParam(c: Ctx): string {
  const value = c.req.param('changeId') ?? '';
  if (!CHANGE_ID.test(value)) throw notFound('No such change.');
  return value;
}

export function incidentJson(r: Record<string, any>) {
  return {
    id: r.id,
    title: r.title,
    severity: r.severity,
    detectedAt: iso(r.detected_at),
    ...(r.description !== null ? { description: r.description } : {}),
    ...(r.link !== null ? { link: r.link } : {}),
    ...(r.change_id !== null ? { changeId: r.change_id } : {}),
    ...(r.service !== null ? { service: r.service } : {}),
    status: r.status,
    regressionTest: r.regression_test ?? null,
    reportedBy: { id: r.reported_by, name: r.reported_by_name },
    createdAt: iso(r.created_at),
    resolvedAt: iso(r.resolved_at),
  };
}

const INCIDENT_SELECT = `SELECT i.*, u.name AS reported_by_name FROM incidents i JOIN users u ON u.id = i.reported_by`;

export function changeRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db, config } = deps;

  api.get('/projects/:slug/changes', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'changes.view');
    const state = c.req.query('state');
    if (state !== undefined && !['open', 'accepted', 'rejected'].includes(state))
      throw badRequest('state must be open, accepted or rejected.');
    const cursor = decodeCursor(c.req.query('cursor'));
    const limit = limitParam(c);
    const facts = await changePage(db, project.id, {
      state: state as ChangeState | undefined,
      beforeSeq: cursor ?? undefined,
      limit: limit + 1,
    });
    const page = facts.slice(0, limit);
    return c.json({
      items: page.map(changeSummaryJson),
      nextCursor: facts.length > limit ? encodeCursor(page[page.length - 1].lastSeq) : null,
    });
  });

  api.get('/projects/:slug/changes/:changeId', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'changes.view');
    const changeId = changeIdParam(c);
    const [fact] = await changeFacts(db, project.id, [changeId]);
    if (!fact) throw notFound('No such change.');
    const [timeline, incidents, head] = await Promise.all([
      db.query(`${RUN_SELECT} WHERE r.project_id = $1 AND r.change_id = $2 ORDER BY r.seq`, [project.id, changeId]),
      db.query(`${INCIDENT_SELECT} WHERE i.project_id = $1 AND i.change_id = $2 ORDER BY i.detected_at`, [
        project.id,
        changeId,
      ]),
      changeHead(db, project.id, changeId),
    ]);
    return c.json({
      ...changeSummaryJson(fact),
      timeline: timeline.rows.map(runSummaryJson),
      incidents: incidents.rows.map(incidentJson),
      head,
    });
  });

  /**
   * The trust receipt of a change (docs/trust.md): who wrote it, which runners judged and signed what, who approved
   * what, and the audit entries that record it, with the newest anchor covering them. Only what the server holds.
   */
  api.get('/projects/:slug/changes/:changeId/receipt', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'changes.view');
    // The receipt embeds rows of the audit chain, so it shows them only to whoever may read the audit log directly
    // (`audit.view`): everyone else gets the rest of the receipt and `audit.visible: false`, and the log is not queried.
    const includeAudit = allowed(project.role, false, 'audit.view');
    return c.json(await buildReceipt(db, project, changeIdParam(c), { includeAudit }));
  });

  api.get('/projects/:slug/kpis', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'stats.view');
    const raw = c.req.query('days');
    const days = raw === undefined ? 30 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw badRequest('days must be an integer from 1 to 365.');
    const now = new Date();
    const since = windowStart(days, now);
    const [facts, incidents] = await Promise.all([
      kpiFacts(db, project.id, since),
      db.query(
        'SELECT detected_at FROM incidents WHERE project_id = $1 AND detected_at >= $2 AND detected_at <= now()',
        [project.id, since.toISOString()],
      ),
    ]);
    return c.json(
      computeKpis(
        days,
        facts,
        incidents.rows.map((r) => r.detected_at as Date),
        now,
      ),
    );
  });

  api.get('/projects/:slug/incidents', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'incidents.view');
    const cursor = decodeCursor(c.req.query('cursor'));
    const limit = limitParam(c);
    const { rows } = await db.query(
      `${INCIDENT_SELECT} WHERE i.project_id = $1 AND ($2::bigint IS NULL OR i.seq < $2) ORDER BY i.seq DESC LIMIT $3`,
      [project.id, cursor, limit + 1],
    );
    const page = rows.slice(0, limit);
    return c.json({
      items: page.map(incidentJson),
      nextCursor: rows.length > limit ? encodeCursor(Number(page[page.length - 1].seq)) : null,
    });
  });

  api.post('/projects/:slug/incidents', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'incidents.manage');
    const input = await body(
      c,
      z.object({
        title: z.string().trim().min(1).max(200),
        severity: z.enum(['critical', 'high', 'medium', 'low']),
        detectedAt: z.iso.datetime({ offset: true }),
        description: z.string().max(8000).optional(),
        link: HttpUrl.optional(),
        changeId: ChangeIdField.optional(),
        service: z.string().regex(SLUG_RE).optional(),
      }),
    );
    const row = await transaction(db, async (tx) => {
      const { rows } = await tx.query(
        `INSERT INTO incidents (project_id, title, severity, detected_at, description, link, change_id, service, reported_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [
          project.id,
          input.title,
          input.severity,
          input.detectedAt,
          input.description ?? null,
          input.link ?? null,
          input.changeId ?? null,
          input.service ?? null,
          user.id,
        ],
      );
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'incident.created',
        target: `incident:${rows[0].id}`,
        details: { title: input.title, severity: input.severity, changeId: input.changeId ?? null },
      });
      // autoReproduceIncidents: an agent tries to reproduce it (the report is untrusted data for the agent).
      await autoReproduce(tx, project.id, {
        id: rows[0].id,
        title: input.title,
        description: input.description ?? null,
        service: input.service ?? null,
      });
      return (await tx.query(`${INCIDENT_SELECT} WHERE i.id = $1`, [rows[0].id])).rows[0];
    });
    return c.json(incidentJson(row), 201);
  });

  api.patch('/projects/:slug/incidents/:incidentId', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'incidents.manage');
    const incidentId = uuidParam(c, 'incidentId');
    const input = await body(
      c,
      z.object({
        status: z.enum(['open', 'resolved']).optional(),
        regressionTest: z.string().trim().min(1).max(200).nullable().optional(),
        changeId: ChangeIdField.nullable().optional(),
      }),
    );
    const row = await transaction(db, async (tx) => {
      const before = (
        await tx.query('SELECT * FROM incidents WHERE id = $1 AND project_id = $2 FOR UPDATE', [incidentId, project.id])
      ).rows[0];
      if (!before) throw notFound('No such incident.');
      await tx.query(
        `UPDATE incidents SET
           status = coalesce($2, status),
           resolved_at = CASE WHEN $2 = 'resolved' AND status <> 'resolved' THEN now()
                              WHEN $2 = 'open' THEN NULL ELSE resolved_at END,
           regression_test = CASE WHEN $3 THEN $4 ELSE regression_test END,
           change_id = CASE WHEN $5 THEN $6 ELSE change_id END
         WHERE id = $1`,
        [
          incidentId,
          input.status ?? null,
          input.regressionTest !== undefined,
          input.regressionTest ?? null,
          input.changeId !== undefined,
          input.changeId ?? null,
        ],
      );
      const after = (await tx.query(`${INCIDENT_SELECT} WHERE i.id = $1`, [incidentId])).rows[0];
      const changes: Record<string, unknown> = {};
      for (const [key, column] of [
        ['status', 'status'],
        ['regressionTest', 'regression_test'],
        ['changeId', 'change_id'],
      ] as const)
        if (before[column] !== after[column]) changes[key] = { from: before[column], to: after[column] };
      if (Object.keys(changes).length > 0)
        await appendAudit(tx, {
          projectId: project.id,
          actor: { type: 'user', id: user.id, name: user.name },
          action: 'incident.updated',
          target: `incident:${incidentId}`,
          details: changes,
        });
      return after;
    });
    return c.json(incidentJson(row));
  });

  const integrationJson = (r: Record<string, any> | undefined) => ({
    configured: r !== undefined,
    repo: r?.repo ?? null,
    statusContext: GITHUB_CONTEXT,
    lastDeliveredAt: iso(r?.last_delivered_at),
    lastError: r?.last_error ?? null,
  });

  api.get('/projects/:slug/integrations/github', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'integrations.view');
    const { rows } = await db.query(
      'SELECT repo, last_delivered_at, last_error FROM github_integrations WHERE project_id = $1',
      [project.id],
    );
    return c.json(integrationJson(rows[0]));
  });

  api.put('/projects/:slug/integrations/github', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'integrations.manage');
    const box = secretBoxOf(config);
    if (!box)
      throw new HttpError(
        'unavailable',
        'The server has no VGATE_SECRET_KEY, so it cannot store a token safely; ask the operator to set one.',
      );
    const input = await body(
      c,
      z.object({
        repo: z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, 'must be owner/name'),
        token: z
          .string()
          .min(20)
          .max(400)
          .regex(/^[\x21-\x7e]+$/, 'must be a token (no spaces)'),
      }),
    );
    if (input.repo.split('/')[1] === '.' || input.repo.split('/')[1] === '..') throw badRequest('repo is not valid.');
    const ciphertext = box.encrypt(input.token, project.id);
    const taken = await db.query(
      'SELECT p.slug FROM github_integrations g JOIN projects p ON p.id = g.project_id WHERE lower(g.repo) = lower($1) AND g.project_id <> $2',
      [input.repo, project.id],
    );
    const repoTaken = () =>
      conflict(
        `${input.repo} is already connected to another vgate project; one repository can have only one, or their statuses would overwrite each other.`,
      );
    if (taken.rows.length > 0) throw repoTaken();
    const save = transaction(db, async (tx) => {
      const before = (
        await tx.query('SELECT repo FROM github_integrations WHERE project_id = $1 FOR UPDATE', [project.id])
      ).rows[0];
      // Statuses queued for the old repository never go to the new one.
      if (before && before.repo !== input.repo)
        await tx.query(`DELETE FROM notification_outbox WHERE github_project_id = $1 AND status = 'pending'`, [
          project.id,
        ]);
      const { rows } = await tx.query(
        `INSERT INTO github_integrations (project_id, repo, token_ciphertext, configured_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (project_id) DO UPDATE SET repo = EXCLUDED.repo, token_ciphertext = EXCLUDED.token_ciphertext,
           configured_by = EXCLUDED.configured_by, updated_at = now(), last_error = NULL
         RETURNING repo, last_delivered_at, last_error`,
        [project.id, input.repo, ciphertext, user.id],
      );
      // Catch up: every commit with a decision in the last 30 days, and every commit whose status was given up on (the
      // integration was missing, broken or pointing elsewhere when it was decided), gets its current status.
      const { rows: heads } = await tx.query(
        `SELECT DISTINCT pr_head_sha AS sha FROM runs
          WHERE project_id = $1 AND kind IN ('decision', 'verification') AND pr_head_sha IS NOT NULL
            AND received_at >= now() - interval '30 days'
         UNION
         SELECT DISTINCT payload ->> 'headSha' FROM notification_outbox
          WHERE github_project_id = $1 AND status = 'failed'`,
        [project.id],
      );
      for (const head of heads) await queueGithubStatus(tx, project.id, head.sha as string);
      await tx.query(`DELETE FROM notification_outbox WHERE github_project_id = $1 AND status = 'failed'`, [
        project.id,
      ]);
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'integration.github_configured',
        target: `project:${project.slug}`,
        details: { repo: input.repo },
      });
      return rows[0];
    });
    let row: Awaited<typeof save>;
    try {
      row = await save;
    } catch (error) {
      // Another project saved the same repository at the same moment.
      if (isUniqueViolation(error)) throw repoTaken();
      throw error;
    }
    return c.json(integrationJson(row));
  });

  api.delete('/projects/:slug/integrations/github', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'integrations.manage');
    await transaction(db, async (tx) => {
      const { rows } = await tx.query('DELETE FROM github_integrations WHERE project_id = $1 RETURNING repo', [
        project.id,
      ]);
      if (!rows[0]) throw notFound('There is no GitHub integration to remove.');
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'integration.github_removed',
        target: `project:${project.slug}`,
        details: { repo: rows[0].repo },
      });
    });
    return c.body(null, 204);
  });
}
