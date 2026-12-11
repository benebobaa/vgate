/**
 * CI identities, the OIDC token exchange and read tokens (docs/stages.md). The exchange has no session: the job's own
 * token is the proof, verified completely (src/ci-oidc.ts) before any of its claims is looked at.
 */
import type { Hono } from 'hono';
import { z } from 'zod';
import { appendAudit } from '../audit.ts';
import { projectFor, requireUser } from '../auth.ts';
import {
  CiTokenError,
  CLOCK_SKEW_SECONDS,
  identityMatches,
  mapClaims,
  MAX_TOKEN_AGE_SECONDS,
  repositoryIdOf,
} from '../ci-oidc.ts';
import { newToken, sha256Hex } from '../crypto.ts';
import { isUniqueViolation, transaction } from '../db.ts';
import { badRequest, forbidden, HttpError, notFound, unauthorized } from '../errors.ts';
import { body, iso, slugParam, SLUG_RE, uuidParam, type AppEnv, type Deps } from '../http.ts';
import { EXCHANGE_RATE, reserveExchange } from '../ratelimit.ts';
import { loadLadder, StageName } from '../stages.ts';
import { parseEd25519SpkiBase64 } from './runners.ts';

/** An ephemeral runner lives until its token's exp plus this, but never more than an hour from now. */
const RUNNER_GRACE_MS = 50 * 60 * 1000;
const RUNNER_MAX_MS = 60 * 60 * 1000;

const stageList = z
  .array(StageName)
  .max(10)
  .refine((l) => new Set(l).size === l.length, 'stages must be unique');

const CiIdentityInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    issuer: z.string().min(1).max(300),
    claims: z
      .object({
        repository: z.string().min(1).max(200),
        ref: z.string().min(1).max(255).optional(),
        workflowRef: z.string().min(1).max(400).optional(),
        environment: z.string().min(1).max(100).optional(),
      })
      .strict(),
    pushStages: stageList.default([]),
    canCreateReleases: z.boolean().default(false),
    canPromote: stageList.default([]),
  })
  .strict();

const TokenExchangeInput = z
  .object({
    project: z.string().regex(SLUG_RE),
    idToken: z.string().min(1).max(16384),
    publicKey: z.string().min(1).max(200),
  })
  .strict();

const ReadTokenInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    expiresInDays: z.number().int().min(1).max(365),
    // Who the token acts as: a stakeholder (the default) or an auditor (docs/trust.md), read-only either way.
    role: z.enum(['stakeholder', 'auditor']).default('stakeholder'),
  })
  .strict();

const IDENTITY_SELECT = `SELECT i.*, u.name AS created_by_name FROM ci_identities i LEFT JOIN users u ON u.id = i.created_by`;

function identityJson(row: any) {
  return {
    id: row.id,
    name: row.name,
    issuer: row.issuer,
    claims: row.claims,
    pushStages: row.push_stages,
    canCreateReleases: row.can_create_releases,
    canPromote: row.can_promote,
    createdAt: iso(row.created_at),
    createdBy: row.created_by_name ?? 'unknown',
    lastExchangedAt: iso(row.last_exchanged_at),
    repositoryId: row.repository_id ?? null,
  };
}

function readTokenJson(row: any) {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    createdBy: row.created_by_name ?? 'unknown',
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    lastUsedAt: iso(row.last_used_at),
    revokedAt: iso(row.revoked_at),
  };
}

export function ciRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db, config } = deps;

  api.get('/projects/:slug/ci-identities', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'ci.manage');
    const { rows } = await db.query(
      `${IDENTITY_SELECT} WHERE i.project_id = $1 AND i.deleted_at IS NULL ORDER BY i.created_at, i.id`,
      [project.id],
    );
    return c.json(rows.map(identityJson));
  });

  api.post('/projects/:slug/ci-identities', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'ci.manage');
    const input = await body(c, CiIdentityInput);
    const issuer = input.issuer.replace(/\/+$/, '');
    if (!config.ciOidcIssuers.includes(issuer))
      throw badRequest(`issuer must be one of this server's CI issuers: ${config.ciOidcIssuers.join(', ')}.`);
    // pushStages may name any stage (CI's main job is pushing pull-request evidence, stage `pr`, rarely on the ladder);
    // canPromote names stages a release is promoted to, so they must be on the ladder.
    const ladder = (await loadLadder(db, project.id)).stages.map((s) => s.name);
    const unknown = input.canPromote.filter((s) => !ladder.includes(s));
    if (unknown.length > 0)
      throw badRequest(
        ladder.length === 0
          ? 'This project has no stage ladder yet; define it before naming stages to promote to.'
          : `canPromote must name stages of the ladder (${ladder.join(', ')}): ${[...new Set(unknown)].join(', ')}.`,
      );
    const claims = input.claims;
    const row = await transaction(db, async (tx) => {
      const same = await tx.query(
        `SELECT 1 FROM ci_identities WHERE project_id = $1 AND issuer = $2 AND claims = $3::text::jsonb
            AND deleted_at IS NULL`,
        [project.id, issuer, JSON.stringify(claims)],
      );
      if (same.rows.length > 0) throw badRequest('A CI identity with the same issuer and claims already exists.');
      const created = (
        await tx
          .query(
            `INSERT INTO ci_identities (project_id, name, issuer, claims, push_stages, can_create_releases, can_promote, created_by)
           VALUES ($1, $2, $3, $4::text::jsonb, $5::text[], $6, $7::text[], $8) RETURNING id`,
            [
              project.id,
              input.name,
              issuer,
              JSON.stringify(claims),
              input.pushStages,
              input.canCreateReleases,
              input.canPromote,
              user.id,
            ],
          )
          .catch((error: unknown) => {
            // Two admins registering the same identity at once: the unique index keeps one (the check above is a fast path).
            if (isUniqueViolation(error))
              throw badRequest('A CI identity with the same issuer and claims already exists.');
            throw error;
          })
      ).rows[0];
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'ci_identity.created',
        target: `ci_identity:${created.id}`,
        details: {
          name: input.name,
          issuer,
          claims,
          pushStages: input.pushStages,
          canCreateReleases: input.canCreateReleases,
          canPromote: input.canPromote,
          session: user.sessionLabel,
        },
      });
      return (await tx.query(`${IDENTITY_SELECT} WHERE i.id = $1`, [created.id])).rows[0];
    });
    return c.json(identityJson(row), 201);
  });

  api.delete('/projects/:slug/ci-identities/:identityId', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'ci.manage');
    const identityId = uuidParam(c, 'identityId');
    await transaction(db, async (tx) => {
      const row = (
        await tx.query('SELECT * FROM ci_identities WHERE id = $1 AND project_id = $2 FOR UPDATE', [
          identityId,
          project.id,
        ])
      ).rows[0];
      if (!row) throw notFound('No such CI identity.');
      if (row.deleted_at) return;
      await tx.query('UPDATE ci_identities SET deleted_at = now() WHERE id = $1', [identityId]);
      // Its ephemeral runners stop working at once, not when they would have expired.
      const revoked = await tx.query(
        'UPDATE runners SET revoked_at = now() WHERE ci_identity_id = $1 AND revoked_at IS NULL RETURNING id',
        [identityId],
      );
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'ci_identity.deleted',
        target: `ci_identity:${identityId}`,
        details: { name: row.name, issuer: row.issuer, claims: row.claims, runnersDisabled: revoked.rows.length },
      });
    });
    return c.body(null, 204);
  });

  api.post('/ci/token-exchange', async (c) => {
    const attempts = await reserveExchange(db, c.get('clientIp'));
    if (attempts > EXCHANGE_RATE.perAddress)
      throw new HttpError('rate_limited', 'Too many token exchanges from here; wait a few minutes and try again.');
    const input = await body(c, TokenExchangeInput);
    const key = parseEd25519SpkiBase64(input.publicKey);
    let token;
    try {
      token = await deps.ciOidc.verify(input.idToken);
    } catch (error) {
      if (error instanceof CiTokenError) throw unauthorized(error.message);
      throw error;
    }
    // A replayed token or a reused key is refused before any project or identity is looked at, so the answer never
    // depends on whether some project has an identity for this repository (no cross-project oracle). The checks are
    // repeated under the identity's lock below, where they are authoritative.
    const replayed = await db.query('SELECT 1 FROM oidc_jti WHERE issuer = $1 AND jti = $2', [token.issuer, token.jti]);
    if (replayed.rows.length > 0)
      throw unauthorized('This token was already exchanged; ask the CI system for a fresh one.');
    const reused = await db.query('SELECT 1 FROM runners WHERE key_id = $1', [key.keyId]);
    if (reused.rows.length > 0)
      throw badRequest('This public key is already registered; make a fresh key pair for each job.');
    const mapped = mapClaims(token.payload);
    // The same answer for an unknown project, no identity and no match: nothing tells which one it was.
    const noMatch = () => forbidden('No CI identity of this project matches this token.');
    const project = (await db.query('SELECT id, slug FROM projects WHERE slug = $1', [input.project])).rows[0];
    if (!project) throw noMatch();
    const candidates = (
      await db.query('SELECT * FROM ci_identities WHERE project_id = $1 AND issuer = $2 AND deleted_at IS NULL', [
        project.id,
        token.issuer,
      ])
    ).rows.filter((identity) => identityMatches(identity.claims, mapped.match));
    if (candidates.length !== 1) throw noMatch();
    const identity = candidates[0];
    const repositoryId = repositoryIdOf(token.payload);
    if (repositoryId === undefined) throw noMatch();

    const now = Date.now();
    const expiresAt = new Date(Math.min(token.exp * 1000 + RUNNER_GRACE_MS, now + RUNNER_MAX_MS));
    // A jti is kept until the token can no longer be presented at all: it expired, or it is too old.
    const jtiUntil = new Date((Math.min(token.exp, token.iat + MAX_TOKEN_AGE_SECONDS) + CLOCK_SKEW_SECONDS) * 1000);
    const result = await transaction(db, async (tx) => {
      // The identity's row is locked first, exclusively (a shared lock would deadlock two exchanges that both go on to
      // update it): a removal waits for this exchange, or this exchange finds the identity removed and refuses.
      const alive = await tx.query(
        'SELECT repository_id FROM ci_identities WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [identity.id],
      );
      if (alive.rows.length === 0) throw noMatch();
      // The repository's id is pinned at the first exchange: the same name with another id is another repository.
      const pinned = alive.rows[0].repository_id as string | null;
      if (pinned !== null && pinned !== repositoryId) throw noMatch();
      const fresh = await tx.query(
        `INSERT INTO oidc_jti (issuer, jti, expires_at) VALUES ($1, $2, $3::timestamptz)
         ON CONFLICT (issuer, jti) DO NOTHING RETURNING jti`,
        [token.issuer, token.jti, jtiUntil.toISOString()],
      );
      if (fresh.rows.length === 0)
        throw unauthorized('This token was already exchanged; ask the CI system for a fresh one.');
      const name = `ci: ${identity.name}`;
      const runner = (
        await tx
          .query(
            `INSERT INTO runners (project_id, name, key_id, public_key, ci_identity_id, ci_claims, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7::timestamptz) RETURNING id`,
            [project.id, name, key.keyId, key.pem, identity.id, JSON.stringify(mapped.record), expiresAt.toISOString()],
          )
          .catch((error: unknown) => {
            if (isUniqueViolation(error))
              throw badRequest('This public key is already registered; make a fresh key pair for each job.');
            throw error;
          })
      ).rows[0];
      await tx.query(
        'UPDATE ci_identities SET last_exchanged_at = now(), repository_id = coalesce(repository_id, $2) WHERE id = $1',
        [identity.id, repositoryId],
      );
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'runner', id: runner.id, name },
        action: 'ci_token.exchanged',
        target: `runner:${runner.id}`,
        details: {
          identityId: identity.id,
          identity: identity.name,
          issuer: token.issuer,
          jti: token.jti,
          repositoryId,
          ...(pinned === null ? { pinnedRepositoryId: true } : {}),
          claims: mapped.record,
          keyId: key.keyId,
          expiresAt: expiresAt.toISOString(),
        },
      });
      return runner.id as string;
    });
    return c.json({
      runnerId: result,
      // What signed requests name in X-Vgate-Runner and the evidence envelope, exactly as for an enrolled runner.
      keyId: key.keyId,
      expiresAt: expiresAt.toISOString(),
      identity: { id: identity.id, name: identity.name },
      pushStages: identity.push_stages,
      canCreateReleases: identity.can_create_releases,
      canPromote: identity.can_promote,
    });
  });

  api.get('/projects/:slug/tokens', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'ci.manage');
    const { rows } = await db.query(
      `SELECT t.*, u.name AS created_by_name FROM read_tokens t LEFT JOIN users u ON u.id = t.created_by
        WHERE t.project_id = $1 ORDER BY t.created_at DESC, t.id LIMIT 500`,
      [project.id],
    );
    return c.json(rows.map(readTokenJson));
  });

  api.post('/projects/:slug/tokens', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'ci.manage');
    const input = await body(c, ReadTokenInput);
    // 32 random bytes, base64url: `vgr_` + 43 characters. Only the hash is stored; the token is in this answer only.
    const token = newToken('vgr_');
    const row = await transaction(db, async (tx) => {
      const created = (
        await tx.query(
          `INSERT INTO read_tokens (project_id, name, token_sha256, created_by, expires_at, role)
           VALUES ($1, $2, $3, $4, now() + make_interval(days => $5), $6) RETURNING *`,
          [project.id, input.name, sha256Hex(token), user.id, input.expiresInDays, input.role],
        )
      ).rows[0];
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'read_token.created',
        target: `read_token:${created.id}`,
        details: { name: input.name, role: input.role, expiresAt: iso(created.expires_at), session: user.sessionLabel },
      });
      return created;
    });
    return c.json({ ...readTokenJson({ ...row, created_by_name: user.name }), token }, 201);
  });

  api.delete('/projects/:slug/tokens/:tokenId', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'ci.manage');
    const tokenId = uuidParam(c, 'tokenId');
    await transaction(db, async (tx) => {
      const row = (
        await tx.query('SELECT * FROM read_tokens WHERE id = $1 AND project_id = $2 FOR UPDATE', [tokenId, project.id])
      ).rows[0];
      if (!row) throw notFound('No such read token.');
      if (row.revoked_at) return;
      await tx.query('UPDATE read_tokens SET revoked_at = now() WHERE id = $1', [tokenId]);
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'read_token.revoked',
        target: `read_token:${tokenId}`,
        details: { name: row.name, session: user.sessionLabel },
      });
    });
    return c.body(null, 204);
  });
}
