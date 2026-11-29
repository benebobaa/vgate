/** /auth: first-run setup, password sign-in with a rate limit, sessions, OIDC. */
import type { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { z } from 'zod';
import { appendAudit, appendAuditStandalone } from '../audit.ts';
import { clearSessionCookie, meJson, requireUser, startSession } from '../auth.ts';
import { blocked, delayMs, refund, reserve, type Reservation } from '../ratelimit.ts';
import { hashPassword, needsRehash, sha256Hex, verifyPassword } from '../crypto.ts';
import { isUniqueViolation, LOCKS, transaction } from '../db.ts';
import { badRequest, conflict, HttpError, notFound, unauthorized } from '../errors.ts';
import { body, type AppEnv, type Deps } from '../http.ts';
import { log } from '../log.ts';
import { OidcError, safeReturnTo } from '../oidc.ts';

const OIDC_COOKIE = 'vgate_oidc';
const OIDC_STATE_MINUTES = 10;

const Email = z.email().max(320);
const Password = z.string().min(12).max(256);

export function authRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db } = deps;

  api.get('/auth/setup', async (c) => {
    const { rows } = await db.query('SELECT NOT EXISTS (SELECT 1 FROM users) AS needed');
    return c.json({ needed: rows[0].needed === true });
  });

  api.post('/auth/setup', async (c) => {
    const input = await body(
      c,
      z.object({ email: Email, name: z.string().trim().min(1).max(200), password: Password }),
    );
    const hash = await hashPassword(input.password);
    const userId = await transaction(db, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [LOCKS.setup]);
      const { rows } = await tx.query('SELECT count(*)::int AS n FROM users');
      if (rows[0].n > 0) throw conflict('This server is already set up; sign in instead.');
      const created = await tx.query(
        `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'admin') RETURNING id`,
        [input.email.toLowerCase(), input.name, hash],
      );
      const id = created.rows[0].id as string;
      await appendAudit(tx, {
        projectId: null,
        actor: { type: 'user', id, name: input.name },
        action: 'user.created',
        target: `user:${id}`,
        details: { email: input.email.toLowerCase(), role: 'admin', setup: true },
      });
      return id;
    });
    const user = await startSession(c, deps, db, userId);
    return c.json(await meJson(db, user), 201);
  });

  /** Counts a sign-in attempt before any password work; refuses past a hard cap, slows down past the soft one. */
  async function admit(email: string, ip: string): Promise<Reservation> {
    const reservation = await reserve(db, email, ip);
    if (blocked(reservation))
      throw new HttpError('rate_limited', 'Too many failed sign-ins from here; wait a few minutes and try again.');
    const wait = delayMs(reservation);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    return reservation;
  }

  api.post('/auth/login', async (c) => {
    const input = await body(c, z.object({ email: Email, password: z.string().max(256) }));
    const email = input.email.trim().toLowerCase();
    const ip = c.get('clientIp');
    const reservation = await admit(email, ip);
    const { rows } = await db.query(
      'SELECT id, name, password_hash, disabled, oidc_subject FROM users WHERE email = $1',
      [email],
    );
    const row = rows[0];
    const ok = await verifyPassword(input.password, row?.password_hash ?? null);
    // With single sign-on on, an account linked to it signs in only there: a password an admin once set for it
    // must not become a way around the identity provider (checked after the password, so it leaks nothing).
    const ssoOnly = ok && row && deps.oidc !== null && row.oidc_subject !== null;
    if (!ok || !row || row.disabled || ssoOnly) {
      await appendAuditStandalone(db, {
        projectId: null,
        actor: { type: 'system' },
        action: 'auth.login_failed',
        // An address with no account is recorded only as a hash: the log never collects strangers' addresses.
        target: row ? `user:${row.id}` : `email-sha256:${sha256Hex(email).slice(0, 16)}`,
        details: { ip, reason: !row ? 'unknown' : !ok ? 'password' : row.disabled ? 'disabled' : 'sso_only' },
      });
      if (ssoOnly) throw unauthorized('This account signs in with single sign-on.');
      throw unauthorized('The email or password is wrong, or the account is disabled.');
    }
    await refund(db, reservation);
    if (needsRehash(row.password_hash))
      await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [row.id, await hashPassword(input.password)]);
    const user = await startSession(c, deps, db, row.id);
    await appendAuditStandalone(db, {
      projectId: null,
      actor: { type: 'user', id: row.id, name: row.name },
      action: 'auth.login',
      target: `user:${row.id}`,
      details: { method: 'password', ip, session: user.sessionLabel },
    });
    return c.json(await meJson(db, user));
  });

  api.post('/auth/logout', async (c) => {
    const user = c.get('user');
    if (user) {
      requireUser(c);
      await transaction(db, async (tx) => {
        await tx.query('DELETE FROM sessions WHERE id = $1', [user.sessionId]);
        await appendAudit(tx, {
          projectId: null,
          actor: { type: 'user', id: user.id, name: user.name },
          action: 'auth.logout',
          target: `user:${user.id}`,
          details: { session: user.sessionLabel },
        });
      });
    }
    clearSessionCookie(c, deps);
    return c.body(null, 204);
  });

  api.get('/auth/me', async (c) => c.json(await meJson(db, requireUser(c))));

  api.patch('/auth/profile', async (c) => {
    const user = requireUser(c);
    const input = await body(
      c,
      z.object({ name: z.string().trim().min(1).max(200).optional(), locale: z.enum(['id', 'en']).optional() }),
    );
    const updated = await transaction(db, async (tx) => {
      const before = (await tx.query('SELECT name, locale FROM users WHERE id = $1 FOR UPDATE', [user.id])).rows[0];
      const after = (
        await tx.query(
          'UPDATE users SET name = coalesce($2, name), locale = coalesce($3, locale) WHERE id = $1 RETURNING name, locale',
          [user.id, input.name ?? null, input.locale ?? null],
        )
      ).rows[0];
      const changes: Record<string, unknown> = {};
      for (const key of ['name', 'locale'] as const)
        if (before[key] !== after[key]) changes[key] = { from: before[key], to: after[key] };
      if (Object.keys(changes).length > 0)
        await appendAudit(tx, {
          projectId: null,
          actor: { type: 'user', id: user.id, name: after.name },
          action: 'user.updated',
          target: `user:${user.id}`,
          details: changes,
        });
      return after;
    });
    return c.json(await meJson(db, { ...user, name: updated.name, locale: updated.locale ?? null }));
  });

  api.post('/auth/password', async (c) => {
    const user = requireUser(c);
    const input = await body(c, z.object({ currentPassword: z.string().max(256), newPassword: Password }));
    const reservation = await admit(user.email, c.get('clientIp'));
    const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [user.id]);
    if (!rows[0]?.password_hash) throw badRequest('This account signs in through single sign-on and has no password.');
    if (!(await verifyPassword(input.currentPassword, rows[0].password_hash)))
      throw unauthorized('The current password is wrong.');
    if (input.newPassword === input.currentPassword)
      throw badRequest('Choose a password different from the current one.');
    await refund(db, reservation);
    const hash = await hashPassword(input.newPassword);
    await transaction(db, async (tx) => {
      await tx.query('UPDATE users SET password_hash = $2, must_change_password = false WHERE id = $1', [
        user.id,
        hash,
      ]);
      // Every other session ends: a changed password locks out whoever else had one.
      await tx.query('DELETE FROM sessions WHERE user_id = $1 AND id <> $2', [user.id, user.sessionId]);
      await appendAudit(tx, {
        projectId: null,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'user.updated',
        target: `user:${user.id}`,
        details: { password: 'changed', session: user.sessionLabel },
      });
    });
    return c.body(null, 204);
  });

  api.get('/auth/oidc', (c) => c.json(deps.oidc ? { enabled: true, label: deps.oidc.label } : { enabled: false }));

  const redirectUri = `${deps.config.publicUrl}/api/v1/auth/oidc/callback`;

  api.get('/auth/oidc/start', async (c) => {
    if (!deps.oidc) throw notFound('Single sign-on is not configured.');
    const returnTo = safeReturnTo(c.req.query('returnTo'));
    const started = await deps.oidc.start(redirectUri);
    await db.query(`DELETE FROM oidc_states WHERE created_at < now() - make_interval(mins => $1)`, [
      OIDC_STATE_MINUTES,
    ]);
    await db.query('INSERT INTO oidc_states (state, code_verifier, nonce, return_to) VALUES ($1, $2, $3, $4)', [
      sha256Hex(started.state),
      started.codeVerifier,
      started.nonce,
      returnTo,
    ]);
    // Binds the flow to this browser: a callback URL replayed in another browser has no matching cookie.
    setCookie(c, OIDC_COOKIE, started.state, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: deps.config.secureCookies,
      path: '/api/v1/auth/oidc',
      maxAge: OIDC_STATE_MINUTES * 60,
    });
    return c.redirect(started.url, 302);
  });

  api.get('/auth/oidc/callback', async (c) => {
    if (!deps.oidc) throw notFound('Single sign-on is not configured.');
    const state = c.req.query('state') ?? '';
    const cookieState = getCookie(c, OIDC_COOKIE) ?? '';
    deleteCookie(c, OIDC_COOKIE, { path: '/api/v1/auth/oidc', secure: deps.config.secureCookies });
    if (!state || state !== cookieState)
      throw badRequest('The sign-in request does not match this browser; try again.');
    const { rows } = await db.query(
      `DELETE FROM oidc_states WHERE state = $1 AND created_at > now() - make_interval(mins => $2)
       RETURNING code_verifier, nonce, return_to`,
      [sha256Hex(state), OIDC_STATE_MINUTES],
    );
    const pending = rows[0];
    if (!pending) throw badRequest('The sign-in request expired or was already used; try again.');
    // The URL the provider redirected to, as the provider saw it (behind a proxy the request's own URL differs).
    const current = new URL(redirectUri);
    current.search = new URL(c.req.url).search;
    let identity;
    try {
      identity = await deps.oidc.finish(current, {
        state,
        nonce: pending.nonce,
        codeVerifier: pending.code_verifier,
      });
    } catch (error) {
      if (error instanceof OidcError) {
        log('warn', 'oidc sign-in refused', { id: c.get('requestId'), reason: error.message });
        throw new HttpError(error.status === 403 ? 'forbidden' : 'bad_request', error.message);
      }
      throw error;
    }
    const found = await db.query(
      'SELECT id, name, disabled, oidc_subject FROM users WHERE oidc_subject = $1 OR email = $2 ORDER BY (oidc_subject = $1) DESC NULLS LAST LIMIT 1',
      [identity.subject, identity.email],
    );
    const user = found.rows[0];
    if (!user) throw new HttpError('forbidden', 'There is no account for this email address; ask an admin to add you.');
    if (user.disabled) throw new HttpError('forbidden', 'This account is disabled.');
    if (user.oidc_subject && user.oidc_subject !== identity.subject)
      throw new HttpError('forbidden', 'This account is linked to a different single sign-on identity.');
    const ip = c.get('clientIp');
    if (!user.oidc_subject)
      await transaction(db, async (tx) => {
        // The identity provider vouches for this person: a temporary password an admin set is moot from now on
        // (password sign-in is refused for linked accounts while SSO is configured).
        const linked = await tx
          .query(
            `UPDATE users SET oidc_subject = $2, must_change_password = false
              WHERE id = $1 AND oidc_subject IS NULL RETURNING id`,
            [user.id, identity.subject],
          )
          .catch((error: unknown) => {
            if (isUniqueViolation(error))
              throw new HttpError('forbidden', 'This single sign-on identity is linked to another account.');
            throw error;
          });
        if (linked.rowCount === 0) {
          // A parallel sign-in linked it first: fine if it was this same identity.
          const now = (await tx.query('SELECT oidc_subject FROM users WHERE id = $1', [user.id])).rows[0];
          if (now?.oidc_subject !== identity.subject)
            throw new HttpError('forbidden', 'This account is linked to a different single sign-on identity.');
          return;
        }
        await appendAudit(tx, {
          projectId: null,
          actor: { type: 'user', id: user.id, name: user.name },
          action: 'user.oidc_linked',
          target: `user:${user.id}`,
          details: { subject: identity.subject, ip },
        });
      });
    // A session that came through the identity provider is never held back by a temporary password.
    await db.query('UPDATE users SET must_change_password = false WHERE id = $1 AND must_change_password', [user.id]);
    const session = await startSession(c, deps, db, user.id);
    await appendAuditStandalone(db, {
      projectId: null,
      actor: { type: 'user', id: user.id, name: user.name },
      action: 'auth.login',
      target: `user:${user.id}`,
      details: { method: 'oidc', ip, session: session.sessionLabel },
    });
    return c.redirect(pending.return_to, 302);
  });
}
