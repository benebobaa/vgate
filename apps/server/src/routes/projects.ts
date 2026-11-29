/** /projects: projects, members and enrolment tokens. */
import type { Hono } from 'hono';
import { z } from 'zod';
import { appendAudit } from '../audit.ts';
import { PROJECT_ROLES, projectFor, requireInstanceAdmin, requireUser, userJson, type ProjectRole } from '../auth.ts';
import { newToken, sha256Hex } from '../crypto.ts';
import { transaction, type Tx } from '../db.ts';
import { conflict, notFound } from '../errors.ts';
import { body, iso, readJson, parseWith, slugParam, SLUG_RE, uuidParam, type AppEnv, type Deps } from '../http.ts';

const RepoUrl = z
  .string()
  .max(500)
  .refine((v) => {
    try {
      return ['http:', 'https:', 'ssh:', 'git:'].includes(new URL(v).protocol);
    } catch {
      return false;
    }
  }, 'must be an http(s), ssh or git URL');

export function projectJson(row: any, myRole: ProjectRole | null) {
  return { slug: row.slug, name: row.name, repoUrl: row.repo_url ?? null, createdAt: iso(row.created_at), myRole };
}

export function projectRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db } = deps;

  api.get('/projects', async (c) => {
    const user = requireUser(c);
    const { rows } = await db.query(
      `SELECT p.*, m.role AS my_role FROM projects p
         LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = $1
        WHERE m.user_id IS NOT NULL OR $2
        ORDER BY p.name, p.slug`,
      [user.id, user.role === 'admin'],
    );
    return c.json({ items: rows.map((r) => projectJson(r, r.my_role ?? null)) });
  });

  api.post('/projects', async (c) => {
    const admin = requireInstanceAdmin(c);
    const input = await body(
      c,
      z.object({
        slug: z.string().regex(SLUG_RE, 'must be lower-case letters, digits and dashes'),
        name: z.string().trim().min(1).max(200),
        repoUrl: RepoUrl.optional(),
      }),
    );
    const row = await transaction(db, async (tx) => {
      const created = await tx.query(
        `INSERT INTO projects (slug, name, repo_url) VALUES ($1, $2, $3) ON CONFLICT (slug) DO NOTHING RETURNING *`,
        [input.slug, input.name, input.repoUrl ?? null],
      );
      const p = created.rows[0];
      if (!p) throw conflict(`A project with the slug ${input.slug} already exists.`);
      await tx.query(`INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'admin')`, [
        p.id,
        admin.id,
      ]);
      const actor = { type: 'user' as const, id: admin.id, name: admin.name };
      await appendAudit(tx, {
        projectId: p.id,
        actor,
        action: 'project.created',
        target: `project:${p.slug}`,
        details: { name: p.name, repoUrl: p.repo_url },
      });
      await appendAudit(tx, {
        projectId: p.id,
        actor,
        action: 'member.added',
        target: `user:${admin.id}`,
        details: { role: 'admin', email: admin.email },
      });
      return p;
    });
    return c.json(projectJson(row, 'admin'), 201);
  });

  api.get('/projects/:slug', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'project.view');
    return c.json(
      projectJson(
        { slug: project.slug, name: project.name, repo_url: project.repoUrl, created_at: project.createdAt },
        project.role,
      ),
    );
  });

  api.patch('/projects/:slug', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'project.update');
    const input = await body(
      c,
      z.object({ name: z.string().trim().min(1).max(200).optional(), repoUrl: RepoUrl.nullable().optional() }),
    );
    const row = await transaction(db, async (tx) => {
      const after = (
        await tx.query(
          `UPDATE projects SET name = coalesce($2, name), repo_url = CASE WHEN $3 THEN $4 ELSE repo_url END
            WHERE id = $1 RETURNING *`,
          [project.id, input.name ?? null, input.repoUrl !== undefined, input.repoUrl ?? null],
        )
      ).rows[0];
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'project.updated',
        target: `project:${slug}`,
        details: { name: after.name, repoUrl: after.repo_url },
      });
      return after;
    });
    return c.json(projectJson(row, project.role));
  });

  api.get('/projects/:slug/members', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'members.view');
    const { rows } = await db.query(
      `SELECT u.*, m.role AS member_role, m.added_at FROM project_members m JOIN users u ON u.id = m.user_id
        WHERE m.project_id = $1 ORDER BY u.name, u.email`,
      [project.id],
    );
    return c.json({ items: rows.map((r) => ({ user: userJson(r), role: r.member_role, addedAt: iso(r.added_at) })) });
  });

  api.put('/projects/:slug/members/:userId', async (c) => {
    const slug = slugParam(c);
    const actor = requireUser(c);
    const project = await projectFor(c, db, slug, 'members.manage');
    const userId = uuidParam(c, 'userId');
    const { role } = parseWith(
      z.object({ role: z.enum(PROJECT_ROLES as [ProjectRole, ...ProjectRole[]]) }),
      await readJson(c),
    );
    const result = await transaction(db, async (tx) => {
      const target = (await tx.query('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
      if (!target) throw notFound('No such user.');
      // Lock the project's memberships so two admins demoting each other cannot leave it without one.
      const members = (
        await tx.query('SELECT user_id, role FROM project_members WHERE project_id = $1 FOR UPDATE', [project.id])
      ).rows;
      const existing = members.find((m) => m.user_id === userId);
      const admins = members.filter((m) => m.role === 'admin').length;
      if (existing?.role === 'admin' && role !== 'admin' && admins <= 1)
        throw conflict('The last admin of a project cannot be demoted; make someone else admin first.');
      const saved = (
        await tx.query(
          `INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, $3)
           ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role RETURNING role, added_at`,
          [project.id, userId, role],
        )
      ).rows[0];
      if (existing && !ENROLLING_ROLES.includes(role))
        await revokeTokensOf(tx, project.id, userId, actor, 'role_changed');
      if (!existing || existing.role !== role)
        await appendAudit(tx, {
          projectId: project.id,
          actor: { type: 'user', id: actor.id, name: actor.name },
          action: existing ? 'member.role_changed' : 'member.added',
          target: `user:${userId}`,
          details: existing ? { email: target.email, from: existing.role, to: role } : { email: target.email, role },
        });
      return { user: userJson(target), role: saved.role, addedAt: iso(saved.added_at) };
    });
    return c.json(result);
  });

  api.delete('/projects/:slug/members/:userId', async (c) => {
    const slug = slugParam(c);
    const actor = requireUser(c);
    const project = await projectFor(c, db, slug, 'members.manage');
    const userId = uuidParam(c, 'userId');
    await transaction(db, async (tx) => {
      const members = (
        await tx.query('SELECT user_id, role FROM project_members WHERE project_id = $1 FOR UPDATE', [project.id])
      ).rows;
      const existing = members.find((m) => m.user_id === userId);
      if (!existing) throw notFound('That user is not a member of this project.');
      if (existing.role === 'admin' && members.filter((m) => m.role === 'admin').length <= 1)
        throw conflict('The last admin of a project cannot be removed.');
      await tx.query('DELETE FROM project_members WHERE project_id = $1 AND user_id = $2', [project.id, userId]);
      await revokeTokensOf(tx, project.id, userId, actor, 'member_removed');
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: actor.id, name: actor.name },
        action: 'member.removed',
        target: `user:${userId}`,
        details: { role: existing.role },
      });
    });
    return c.body(null, 204);
  });

  api.post('/projects/:slug/enrollment-tokens', async (c) => {
    const slug = slugParam(c);
    const actor = requireUser(c);
    const project = await projectFor(c, db, slug, 'runners.enroll');
    const input = parseWith(
      z.object({ expiresInMinutes: z.number().int().min(5).max(10080).optional() }),
      await readJson(c, undefined, true),
    );
    const minutes = input.expiresInMinutes ?? 60;
    const token = newToken('vget_');
    const expiresAt = await transaction(db, async (tx) => {
      const { rows } = await tx.query(
        `INSERT INTO enrollment_tokens (project_id, token_hash, issued_by, expires_at)
         VALUES ($1, $2, $3, now() + make_interval(mins => $4)) RETURNING id, expires_at`,
        [project.id, sha256Hex(token), actor.id, minutes],
      );
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: actor.id, name: actor.name },
        action: 'enrollment_token.issued',
        target: `enrollment_token:${rows[0].id}`,
        details: { expiresAt: iso(rows[0].expires_at) },
      });
      return rows[0].expires_at as Date;
    });
    return c.json({ token, expiresAt: iso(expiresAt) }, 201);
  });

  api.get('/projects/:slug/enrollment-tokens', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'runners.enroll');
    const { rows } = await db.query(
      `SELECT t.id, t.created_at, t.expires_at, t.used_at, t.revoked_at, u.name AS issued_by_name, u.id AS issued_by
         FROM enrollment_tokens t JOIN users u ON u.id = t.issued_by
        WHERE t.project_id = $1 ORDER BY t.created_at DESC LIMIT 200`,
      [project.id],
    );
    return c.json({
      items: rows.map((t) => ({
        id: t.id,
        issuedBy: { id: t.issued_by, name: t.issued_by_name },
        createdAt: iso(t.created_at),
        expiresAt: iso(t.expires_at),
        usedAt: iso(t.used_at),
        revokedAt: iso(t.revoked_at),
        state: t.used_at ? 'used' : t.revoked_at ? 'revoked' : t.expires_at < new Date() ? 'expired' : 'active',
      })),
    });
  });

  api.delete('/projects/:slug/enrollment-tokens/:tokenId', async (c) => {
    const slug = slugParam(c);
    const actor = requireUser(c);
    const project = await projectFor(c, db, slug, 'runners.enroll');
    const tokenId = uuidParam(c, 'tokenId');
    await transaction(db, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE enrollment_tokens SET revoked_at = coalesce(revoked_at, now())
          WHERE id = $1 AND project_id = $2 RETURNING used_at`,
        [tokenId, project.id],
      );
      if (!rows[0]) throw notFound('No such enrolment token.');
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: actor.id, name: actor.name },
        action: 'enrollment_token.revoked',
        target: `enrollment_token:${tokenId}`,
        details: { reason: 'revoked' },
      });
    });
    return c.body(null, 204);
  });
}

/** Roles that may issue enrolment tokens (a token is only as good as its issuer's current right to issue it). */
export const ENROLLING_ROLES: string[] = ['admin', 'qa_lead'];

/** Revokes a person's unused enrolment tokens in a project (they left it, or lost the right to issue them). */
async function revokeTokensOf(
  tx: Tx,
  projectId: string,
  userId: string,
  actor: { id: string; name: string },
  reason: string,
): Promise<void> {
  const { rows } = await tx.query(
    `UPDATE enrollment_tokens SET revoked_at = now()
      WHERE project_id = $1 AND issued_by = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
      RETURNING id`,
    [projectId, userId],
  );
  for (const row of rows)
    await appendAudit(tx, {
      projectId,
      actor: { type: 'user', id: actor.id, name: actor.name },
      action: 'enrollment_token.revoked',
      target: `enrollment_token:${row.id}`,
      details: { reason, issuedBy: userId },
    });
}
