/** Notification rules: Slack, email and signed webhooks, with the SSRF guard applied at creation. */
import type { Hono } from 'hono';
import { z } from 'zod';
import { appendAudit } from '../audit.ts';
import { projectFor, requireUser } from '../auth.ts';
import { newToken } from '../crypto.ts';
import { transaction } from '../db.ts';
import { badRequest, notFound } from '../errors.ts';
import { body, iso, slugParam, uuidParam, type AppEnv, type Deps } from '../http.ts';
import { NOTIFICATION_EVENTS } from '../notify.ts';
import { assertSafeTarget, UnsafeTargetError } from '../ssrf.ts';

/**
 * A target as it may be shown again: a Slack incoming-webhook URL is itself a credential, and a webhook URL's query
 * often carries one, so only the address is shown after creation.
 */
export function maskTarget(channel: string, target: string): string {
  if (channel === 'email') return target;
  try {
    const url = new URL(target);
    if (channel === 'slack') return `${url.origin}/…${url.pathname.slice(-4)}`;
    return `${url.origin}${url.pathname}${url.search ? '?…' : ''}`;
  } catch {
    return '…';
  }
}

export function ruleJson(r: any, secret?: string) {
  return {
    id: r.id,
    channel: r.channel,
    target: maskTarget(r.channel, r.target),
    events: r.events,
    locale: r.locale,
    ...(r.filter ? { filter: r.filter } : {}),
    hasSecret: r.secret !== null,
    createdAt: iso(r.created_at),
    ...(secret ? { secret } : {}),
  };
}

const RuleInput = z.object({
  channel: z.enum(['slack', 'email', 'webhook']),
  target: z.string().trim().min(1).max(1000),
  events: z.array(z.enum(NOTIFICATION_EVENTS)).min(1).max(NOTIFICATION_EVENTS.length),
  locale: z.enum(['id', 'en']).optional(),
  filter: z
    .object({
      stage: z
        .string()
        .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
        .optional(),
      service: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
        .optional(),
    })
    .strict()
    .optional(),
});

export function notificationRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db, config } = deps;

  api.get('/projects/:slug/notifications', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'notifications.view');
    const { rows } = await db.query('SELECT * FROM notification_rules WHERE project_id = $1 ORDER BY created_at', [
      project.id,
    ]);
    return c.json({ items: rows.map((r) => ruleJson(r)) });
  });

  api.post('/projects/:slug/notifications', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'notifications.manage');
    const input = await body(c, RuleInput);
    if (input.channel === 'email') {
      if (!z.email().safeParse(input.target).success) throw badRequest('An email rule needs an email address.');
    } else {
      try {
        await assertSafeTarget(input.target, config.allowPrivateWebhooks);
      } catch (error) {
        if (error instanceof UnsafeTargetError) throw badRequest(error.message);
        throw error;
      }
    }
    const secret = input.channel === 'webhook' ? newToken('whsec_') : null;
    const filter = input.filter && Object.keys(input.filter).length > 0 ? input.filter : null;
    const events = [...new Set(input.events)];
    const row = await transaction(db, async (tx) => {
      const { rows } = await tx.query(
        `INSERT INTO notification_rules (project_id, channel, target, events, locale, filter, secret, created_by)
         VALUES ($1, $2, $3, $4::text[], $5, $6::text::jsonb, $7, $8) RETURNING *`,
        [
          project.id,
          input.channel,
          input.target,
          events,
          input.locale ?? 'en',
          filter ? JSON.stringify(filter) : null,
          secret,
          user.id,
        ],
      );
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'notification_rule.created',
        target: `notification_rule:${rows[0].id}`,
        details: { channel: input.channel, target: maskTarget(input.channel, input.target), events, filter },
      });
      return rows[0];
    });
    return c.json(ruleJson(row, secret ?? undefined), 201);
  });

  api.delete('/projects/:slug/notifications/:ruleId', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'notifications.manage');
    const ruleId = uuidParam(c, 'ruleId');
    await transaction(db, async (tx) => {
      const { rows } = await tx.query(
        'DELETE FROM notification_rules WHERE id = $1 AND project_id = $2 RETURNING channel, target',
        [ruleId, project.id],
      );
      if (!rows[0]) throw notFound('No such rule.');
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'notification_rule.deleted',
        target: `notification_rule:${ruleId}`,
        details: { channel: rows[0].channel, target: maskTarget(rows[0].channel, rows[0].target) },
      });
    });
    return c.body(null, 204);
  });
}
