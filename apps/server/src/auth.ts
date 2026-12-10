/**
 * Sessions, CSRF, the sign-in rate limit and the authorisation matrix.
 *
 * A session is an opaque 32-byte token in the `vgate_session` cookie; only its SHA-256 is stored. Every state-changing
 * request made with a session must carry the session's CSRF token in `X-Vgate-CSRF`.
 */
import type { MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { getConnInfo } from 'hono/bun';
import { newToken, safeEqual, sessionLabel, sha256Hex } from './crypto.ts';
import type { Queryable } from './db.ts';
import { forbidden, HttpError, notFound, unauthorized } from './errors.ts';
import { iso, type AppEnv, type Ctx, type Deps, type SessionUser } from './http.ts';

/** The session cookie: `__Host-` prefixed (Secure, Path=/, no Domain, so no subdomain can set it) behind https. */
export const sessionCookieName = (secure: boolean): string => (secure ? '__Host-vgate_session' : 'vgate_session');

export type ProjectRole = 'admin' | 'qa_lead' | 'engineer' | 'stakeholder' | 'auditor';
export const PROJECT_ROLES: ProjectRole[] = ['admin', 'qa_lead', 'engineer', 'stakeholder', 'auditor'];

/**
 * What each project role may do. A member without the permission gets 403; a non-member gets 404 for every project
 * resource, so a project's existence does not leak. An instance admin who is not a member may see the project and
 * manage its membership (`project.view`, `members.view`, `members.manage`, `project.update`) and nothing else: evidence
 * is reached only through a membership, which is on the audit record.
 *
 * The `auditor` (docs/trust.md) reads a project's audit log, runs and their evidence, changes (with their trust
 * receipts), runners' public keys and releases, and can do nothing else: no sign-off, no upload, no stats, no members,
 * no settings. It is the role for someone outside the team who has to check the team's evidence.
 */
export const PERMISSIONS = {
  'project.view': ['admin', 'qa_lead', 'engineer', 'stakeholder', 'auditor'],
  'project.update': ['admin'],
  'members.view': ['admin', 'qa_lead', 'engineer', 'stakeholder'],
  'members.manage': ['admin'],
  'runners.view': ['admin', 'qa_lead', 'engineer', 'stakeholder', 'auditor'],
  'runners.enroll': ['admin', 'qa_lead'],
  'runners.revoke': ['admin', 'qa_lead'],
  'runs.view': ['admin', 'qa_lead', 'engineer', 'stakeholder', 'auditor'],
  'runs.upload_manual': ['admin', 'qa_lead', 'engineer'],
  'runs.approve': ['admin', 'qa_lead', 'stakeholder'],
  'notifications.view': ['admin', 'qa_lead'],
  'notifications.manage': ['admin'],
  'audit.view': ['admin', 'qa_lead', 'auditor'],
  'stats.view': ['admin', 'qa_lead', 'engineer', 'stakeholder'],
  'changes.view': ['admin', 'qa_lead', 'engineer', 'stakeholder', 'auditor'],
  'incidents.view': ['admin', 'qa_lead', 'engineer', 'stakeholder'],
  'incidents.manage': ['admin', 'qa_lead', 'engineer'],
  'integrations.view': ['admin', 'qa_lead'],
  'integrations.manage': ['admin'],
  'agents.view': ['admin', 'qa_lead', 'engineer', 'stakeholder'],
  /** Queue and cancel agent jobs. */
  'agents.run': ['admin', 'qa_lead', 'engineer'],
  /** Set the agent policy (budgets, daily cap, automatic triggers). */
  'agents.manage': ['admin'],
  /** The stop switch (and lifting it), with a reason. */
  'agents.stop': ['admin', 'qa_lead'],
  /** The stage ladder and releases (docs/stages.md). */
  'stages.view': ['admin', 'qa_lead', 'engineer', 'stakeholder'],
  'stages.manage': ['admin'],
  'releases.view': ['admin', 'qa_lead', 'engineer', 'stakeholder', 'auditor'],
  /** Who may sign a release off at all; each stage's own `signOff.roles` narrows it further. */
  'releases.signoff': ['admin', 'qa_lead', 'stakeholder'],
  'releases.promote': ['admin', 'qa_lead'],
  /** CI identities and read tokens. */
  'ci.manage': ['admin'],
} as const satisfies Record<string, readonly ProjectRole[]>;

export type Permission = keyof typeof PERMISSIONS;

/** What an instance admin who is not a member of the project may do there. */
export const INSTANCE_ADMIN_PERMISSIONS: readonly Permission[] = [
  'project.view',
  'project.update',
  'members.view',
  'members.manage',
];

export function allowed(role: ProjectRole | null, instanceAdmin: boolean, permission: Permission): boolean {
  if (role && (PERMISSIONS[permission] as readonly ProjectRole[]).includes(role)) return true;
  return instanceAdmin && INSTANCE_ADMIN_PERMISSIONS.includes(permission);
}

export interface ProjectAccess {
  id: string;
  slug: string;
  name: string;
  repoUrl: string | null;
  createdAt: Date;
  role: ProjectRole | null;
}

/**
 * Loads a project as the signed-in user sees it, enforcing `permission`. 404 when the project does not exist or the
 * user may not even know it exists; 403 when they may see it but not do this.
 */
export async function projectFor(c: Ctx, db: Queryable, slug: string, permission: Permission): Promise<ProjectAccess> {
  const user = requireUser(c);
  return projectAccess(db, user, slug, permission);
}

export async function projectAccess(
  db: Queryable,
  user: SessionUser,
  slug: string,
  permission: Permission,
): Promise<ProjectAccess> {
  if (user.readToken) return readTokenAccess(db, user.readToken, slug, permission);
  const { rows } = await db.query(
    `SELECT p.id, p.slug, p.name, p.repo_url, p.created_at, m.role
       FROM projects p LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = $2
      WHERE p.slug = $1`,
    [slug, user.id],
  );
  const row = rows[0];
  const instanceAdmin = user.role === 'admin';
  if (!row || (!row.role && !instanceAdmin)) throw notFound('No such project.');
  const role = (row.role as ProjectRole | null) ?? null;
  const canSee = allowed(role, instanceAdmin, 'project.view');
  if (!canSee) throw notFound('No such project.');
  if (!allowed(role, instanceAdmin, permission)) throw forbidden();
  return { id: row.id, slug: row.slug, name: row.name, repoUrl: row.repo_url, createdAt: row.created_at, role };
}

/** A project as a read token sees it: its own project only, with a stakeholder's permissions. */
async function readTokenAccess(
  db: Queryable,
  token: NonNullable<SessionUser['readToken']>,
  slug: string,
  permission: Permission,
): Promise<ProjectAccess> {
  const { rows } = await db.query('SELECT id, slug, name, repo_url, created_at FROM projects WHERE slug = $1', [slug]);
  const row = rows[0];
  if (!row) throw notFound('No such project.');
  if (row.id !== token.projectId) throw forbidden('This read token belongs to another project.');
  if (!allowed(token.role, false, permission)) throw forbidden();
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    repoUrl: row.repo_url,
    createdAt: row.created_at,
    role: token.role,
  };
}

/** What a user with a temporary password may still do: read who they are, change it, sign out. */
const TEMPORARY_PASSWORD_ALLOWED = new Set([
  'GET /api/v1/auth/me',
  'POST /api/v1/auth/password',
  'POST /api/v1/auth/logout',
]);

/**
 * The signed-in user, or 401. On a state-changing request, also checks the CSRF header (403). A user whose password
 * an admin set must choose their own before anything else (403).
 */
export function requireUser(c: Ctx): SessionUser {
  const user = c.get('user');
  if (!user) throw unauthorized();
  const method = c.req.method;
  if (user.readToken) {
    // No cookie, so no CSRF to check; and nothing but reading, whatever a route would otherwise let a stakeholder do.
    if (method !== 'GET' && method !== 'HEAD') throw forbidden('A read token can only make GET requests.');
    return user;
  }
  if (method !== 'GET' && method !== 'HEAD') {
    const header = c.req.header('x-vgate-csrf') ?? '';
    if (!safeEqual(header, user.csrfToken))
      throw new HttpError('forbidden', 'The X-Vgate-CSRF header is missing or wrong.');
  }
  if (user.mustChangePassword && !TEMPORARY_PASSWORD_ALLOWED.has(`${method} ${c.req.path}`))
    throw new HttpError('forbidden', 'Choose your own password first (POST /auth/password).');
  return user;
}

export function requireInstanceAdmin(c: Ctx): SessionUser {
  const user = requireUser(c);
  if (user.role !== 'admin') throw forbidden('Only an instance admin can do that.');
  return user;
}

export function clientIp(c: Ctx, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header('x-forwarded-for');
    const last = forwarded?.split(',').pop()?.trim();
    if (last) return last;
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Loads the session named by the cookie, if any, into `c.var.user`. Never rejects: routes decide. */
export function sessionMiddleware(deps: Deps): MiddlewareHandler<AppEnv> {
  const cookie = sessionCookieName(deps.config.secureCookies);
  return async (c, next) => {
    c.set('user', null);
    c.set('clientIp', clientIp(c, deps.config.trustProxy));
    c.set('bodyTimeoutMs', deps.config.bodyTimeoutMs);
    const token = getCookie(c, cookie);
    if (token && token.length <= 128) {
      const { rows } = await deps.db.query(
        `SELECT s.id AS session_id, s.csrf_token, s.token_hash, u.*
           FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = $1 AND s.expires_at > now() AND NOT u.disabled`,
        [sha256Hex(token)],
      );
      const row = rows[0];
      if (row)
        c.set('user', {
          ...userFromRow(row),
          sessionId: row.session_id,
          csrfToken: row.csrf_token,
          sessionLabel: sessionLabel(row.token_hash),
        });
    }
    await next();
  };
}

const READ_TOKEN_RE = /^vgr_[A-Za-z0-9_-]{43}$/;
const PROJECT_PATH = /^\/api\/v1\/projects\/([^/]+)(?:\/|$)/;
/** Runs and jobs are addressed by id; which project they belong to is checked by the route (projectAccess). */
const OBJECT_PATH = /^\/api\/v1\/(?:runs|jobs)\/[0-9a-fA-F-]{36}(?:\/files\/[0-9a-f]{64}|\/bundle)?$/;

/**
 * `Authorization: Bearer vgr_...` (docs/stages.md, "Read tokens"). The token acts as a read-only stakeholder (or, when
 * it was issued for an auditor, auditor: docs/trust.md) of its one project: a GET of that project's endpoints (or of a run or job, which its project is then checked for) and nothing
 * else (403); an unknown, expired or revoked token is a 401. It replaces any session cookie on the request, so it can
 * only ever narrow what the request may do. Other Authorization headers are not ours and are ignored.
 */
export function readTokenMiddleware(deps: Deps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const match = /^Bearer +(vgr_\S*)$/i.exec((c.req.header('authorization') ?? '').trim());
    if (!match) return next();
    const token = match[1];
    const refused = () => unauthorized('The read token is unknown, expired or revoked.');
    if (!READ_TOKEN_RE.test(token)) throw refused();
    const hash = sha256Hex(token);
    const row = (
      await deps.db.query(
        `SELECT t.id, t.project_id, t.token_sha256, t.name, t.created_at, t.role, p.slug,
                (t.revoked_at IS NOT NULL OR t.expires_at <= now()) AS dead
           FROM read_tokens t JOIN projects p ON p.id = t.project_id WHERE t.token_sha256 = $1`,
        [hash],
      )
    ).rows[0];
    if (!row || !safeEqual(row.token_sha256, hash) || row.dead) throw refused();
    const method = c.req.method;
    if (method !== 'GET' && method !== 'HEAD') throw forbidden('A read token can only make GET requests.');
    const project = PROJECT_PATH.exec(c.req.path);
    if (project ? project[1] !== row.slug : !OBJECT_PATH.test(c.req.path))
      throw forbidden('A read token reaches GET endpoints of its own project only.');
    // At most once a minute: the last use is for people to see, not an access log.
    await deps.db.query(
      `UPDATE read_tokens SET last_used_at = now()
        WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
      [row.id],
    );
    c.set('user', {
      id: '00000000-0000-0000-0000-000000000000',
      email: 'read-token@vgate.invalid',
      name: `read token ${row.name}`,
      role: 'member',
      disabled: false,
      hasPassword: false,
      mustChangePassword: false,
      oidcLinked: false,
      locale: null,
      createdAt: row.created_at,
      sessionId: '',
      csrfToken: '',
      sessionLabel: '',
      readToken: { id: row.id, projectId: row.project_id, slug: row.slug, role: row.role },
    });
    await next();
  };
}

const AUDIT_TOKEN_RE = /^vga_[A-Za-z0-9_-]{43}$/;
/** The only requests an audit token can make: the audit chain, read, and the report of an anchor. */
const AUDIT_TOKEN_ROUTES = new Set([
  'GET /api/v1/audit/head',
  'GET /api/v1/audit/verify',
  'GET /api/v1/audit/entries',
  'GET /api/v1/audit/anchors',
  'POST /api/v1/audit/anchors',
]);

/**
 * `Authorization: Bearer vga_...` (docs/trust.md, "Audit tokens"): an instance admin issues it to whoever anchors and
 * verifies the audit chain from outside the server's operators. It reads the chain (`GET /audit/head`, `/audit/verify`,
 * `/audit/entries`, `/audit/anchors`) and reports an anchor back (`POST /audit/anchors`); every other request is a
 * 403, and it never acts as a user (no session, no project, no evidence). An unknown, expired or revoked token is a
 * 401. It replaces any session cookie on the request, so it can only narrow what the request may do.
 */
export function auditTokenMiddleware(deps: Deps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const match = /^Bearer +(vga_\S*)$/i.exec((c.req.header('authorization') ?? '').trim());
    if (!match) return next();
    const token = match[1];
    const refused = () => unauthorized('The audit token is unknown, expired or revoked.');
    if (!AUDIT_TOKEN_RE.test(token)) throw refused();
    const hash = sha256Hex(token);
    const row = (
      await deps.db.query(
        `SELECT id, name, token_sha256, (revoked_at IS NOT NULL OR expires_at <= now()) AS dead
           FROM audit_tokens WHERE token_sha256 = $1`,
        [hash],
      )
    ).rows[0];
    if (!row || !safeEqual(row.token_sha256, hash) || row.dead) throw refused();
    if (!AUDIT_TOKEN_ROUTES.has(`${c.req.method} ${c.req.path}`))
      throw forbidden('An audit token reaches the audit chain only (GET /audit/head, /verify, /entries, /anchors).');
    await deps.db.query(
      `UPDATE audit_tokens SET last_used_at = now()
        WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
      [row.id],
    );
    c.set('user', null);
    c.set('auditToken', { id: row.id, name: row.name });
    await next();
  };
}

/** Who may read the audit chain: an instance admin (a session) or an audit token. */
export type AuditReader = { kind: 'user'; user: SessionUser } | { kind: 'token'; id: string; name: string };

export function requireAuditReader(c: Ctx): AuditReader {
  const token = c.get('auditToken');
  if (token) return { kind: 'token', id: token.id, name: token.name };
  return { kind: 'user', user: requireInstanceAdmin(c) };
}

export function userFromRow(row: any): Omit<SessionUser, 'sessionId' | 'csrfToken' | 'sessionLabel'> {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    disabled: row.disabled,
    hasPassword: row.password_hash !== null && row.password_hash !== undefined,
    mustChangePassword: row.must_change_password === true,
    oidcLinked: row.oidc_subject !== null && row.oidc_subject !== undefined,
    locale: row.locale ?? null,
    createdAt: row.created_at,
  };
}

export function userJson(row: any) {
  const u = 'hasPassword' in row ? row : userFromRow(row);
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    disabled: u.disabled,
    hasPassword: u.hasPassword,
    mustChangePassword: u.mustChangePassword,
    ...(u.locale ? { locale: u.locale } : {}),
    createdAt: iso(u.createdAt),
  };
}

/** Creates a session for a user and sets its cookie. */
export async function startSession(c: Ctx, deps: Deps, db: Queryable, userId: string): Promise<SessionUser> {
  const token = newToken();
  const csrf = newToken();
  const tokenHash = sha256Hex(token);
  const ttl = deps.config.sessionTtlHours;
  const { rows } = await db.query(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(hours => $4)) RETURNING id`,
    [tokenHash, userId, csrf, ttl],
  );
  setCookie(c, sessionCookieName(deps.config.secureCookies), token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: deps.config.secureCookies,
    path: '/',
    maxAge: ttl * 3600,
  });
  const user = (await db.query('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
  return { ...userFromRow(user), sessionId: rows[0].id, csrfToken: csrf, sessionLabel: sessionLabel(tokenHash) };
}

export function clearSessionCookie(c: Ctx, deps: Deps): void {
  deleteCookie(c, sessionCookieName(deps.config.secureCookies), {
    path: '/',
    secure: deps.config.secureCookies,
    httpOnly: true,
    sameSite: 'Lax',
  });
}

export async function meJson(db: Queryable, user: SessionUser) {
  const { rows } = await db.query(
    `SELECT p.slug, m.role FROM project_members m JOIN projects p ON p.id = m.project_id
      WHERE m.user_id = $1 ORDER BY p.slug`,
    [user.id],
  );
  return {
    user: userJson(user),
    memberships: rows.map((r) => ({ project: r.slug, role: r.role })),
    csrfToken: user.csrfToken,
  };
}
