/** /users: instance-level accounts (instance admin), and an exact email lookup for project admins. */
import type { Hono } from 'hono';
import { z } from 'zod';
import { appendAudit } from '../audit.ts';
import { requireInstanceAdmin, requireUser, userJson } from '../auth.ts';
import { hashPassword } from '../crypto.ts';
import { transaction } from '../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { body, uuidParam, type AppEnv, type Deps } from '../http.ts';

export function userRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db } = deps;

  api.get('/users', async (c) => {
    const user = requireUser(c);
    const email = c.req.query('email');
    if (email !== undefined) {
      if (email.length > 320) throw badRequest('email is too long.');
      if (user.role !== 'admin') {
        const { rows } = await db.query(`SELECT 1 FROM project_members WHERE user_id = $1 AND role = 'admin' LIMIT 1`, [
          user.id,
        ]);
        if (rows.length === 0) throw forbidden('Only an instance admin or a project admin can look up users.');
      }
      const { rows } = await db.query('SELECT * FROM users WHERE email = $1', [email.trim().toLowerCase()]);
      return c.json({ items: rows.map(userJson) });
    }
    if (user.role !== 'admin') throw forbidden('Only an instance admin can list users.');
    const { rows } = await db.query('SELECT * FROM users ORDER BY created_at, email');
    return c.json({ items: rows.map(userJson) });
  });

  api.post('/users', async (c) => {
    const admin = requireInstanceAdmin(c);
    const input = await body(
      c,
      z.object({
        email: z.email().max(320),
        name: z.string().trim().min(1).max(200),
        role: z.enum(['admin', 'member']).optional(),
        password: z.string().min(12).max(256).optional(),
        locale: z.enum(['id', 'en']).optional(),
      }),
    );
    const hash = input.password ? await hashPassword(input.password) : null;
    const row = await transaction(db, async (tx) => {
      const created = await tx.query(
        // A password an admin chose is temporary: the user must replace it before doing anything else.
        `INSERT INTO users (email, name, password_hash, role, locale, must_change_password)
         VALUES ($1, $2, $3, $4, $5, $3::text IS NOT NULL)
         ON CONFLICT (email) DO NOTHING RETURNING *`,
        [input.email.toLowerCase(), input.name, hash, input.role ?? 'member', input.locale ?? null],
      );
      if (!created.rows[0]) throw conflict('A user with this email address already exists.');
      const u = created.rows[0];
      await appendAudit(tx, {
        projectId: null,
        actor: { type: 'user', id: admin.id, name: admin.name },
        action: 'user.created',
        target: `user:${u.id}`,
        details: { email: u.email, role: u.role, password: hash !== null },
      });
      return u;
    });
    return c.json(userJson(row), 201);
  });

  api.patch('/users/:userId', async (c) => {
    const admin = requireInstanceAdmin(c);
    const userId = uuidParam(c, 'userId');
    const input = await body(
      c,
      z.object({
        name: z.string().trim().min(1).max(200).optional(),
        role: z.enum(['admin', 'member']).optional(),
        disabled: z.boolean().optional(),
      }),
    );
    if (userId === admin.id && (input.disabled === true || input.role === 'member'))
      throw badRequest('You cannot disable or demote yourself; ask another instance admin.');
    const row = await transaction(db, async (tx) => {
      const before = (await tx.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId])).rows[0];
      if (!before) throw notFound('No such user.');
      const after = (
        await tx.query(
          `UPDATE users SET name = coalesce($2, name), role = coalesce($3, role), disabled = coalesce($4, disabled)
            WHERE id = $1 RETURNING *`,
          [userId, input.name ?? null, input.role ?? null, input.disabled ?? null],
        )
      ).rows[0];
      // A disabled user's sessions end now, not when they expire.
      if (after.disabled) await tx.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
      const changes: Record<string, unknown> = {};
      for (const key of ['name', 'role', 'disabled'] as const)
        if (before[key] !== after[key]) changes[key] = { from: before[key], to: after[key] };
      if (Object.keys(changes).length > 0)
        await appendAudit(tx, {
          projectId: null,
          actor: { type: 'user', id: admin.id, name: admin.name },
          action: 'user.updated',
          target: `user:${userId}`,
          details: changes,
        });
      return after;
    });
    return c.json(userJson(row));
  });

  api.post('/users/:userId/password', async (c) => {
    const admin = requireInstanceAdmin(c);
    const userId = uuidParam(c, 'userId');
    if (userId === admin.id) throw badRequest('Change your own password with POST /auth/password.');
    const input = await body(c, z.object({ password: z.string().min(12).max(256) }));
    const hash = await hashPassword(input.password);
    const row = await transaction(db, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE users SET password_hash = $2, must_change_password = true WHERE id = $1 RETURNING *`,
        [userId, hash],
      );
      if (!rows[0]) throw notFound('No such user.');
      // Whoever held the old password (or a session made with it) is out.
      await tx.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
      await appendAudit(tx, {
        projectId: null,
        actor: { type: 'user', id: admin.id, name: admin.name },
        action: 'user.updated',
        target: `user:${userId}`,
        details: { password: 'reset', temporary: true, session: admin.sessionLabel },
      });
      return rows[0];
    });
    return c.json(userJson(row));
  });
}
