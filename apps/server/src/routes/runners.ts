/** Runners: enrolment with a one-time token, the key self-check, listing and revocation. */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { appendAudit } from '../audit.ts';
import { projectFor, requireUser } from '../auth.ts';
import { sha256Hex } from '../crypto.ts';
import { isUniqueViolation, transaction, type Queryable } from '../db.ts';
import { badRequest, conflict, notFound, unauthorized } from '../errors.ts';
import { body, iso, slugParam, uuidParam, type AppEnv, type Deps } from '../http.ts';

/** The PEM SubjectPublicKeyInfo of an Ed25519 key, normalised; anything else is refused. */
export function parseEd25519PublicKey(pem: string): { pem: string; key: KeyObject; keyId: string } {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: pem, format: 'pem' });
  } catch {
    throw badRequest('publicKey is not a PEM-encoded public key.');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw badRequest('publicKey must be an Ed25519 key.');
  const der = key.export({ type: 'spki', format: 'der' });
  const normalised = key.export({ type: 'spki', format: 'pem' }).toString();
  return { pem: normalised, key, keyId: `ed25519:${sha256Hex(der).slice(0, 32)}` };
}

/**
 * An Ed25519 key sent as base64 DER SubjectPublicKeyInfo (token exchange, docs/stages.md); a PEM is accepted too. Gives
 * the same normalised result as parseEd25519PublicKey, so one key can never be registered twice in two spellings.
 */
export function parseEd25519SpkiBase64(text: string): { pem: string; key: KeyObject; keyId: string } {
  const value = text.trim();
  if (value.startsWith('-----BEGIN')) return parseEd25519PublicKey(value);
  let der: Buffer;
  try {
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) throw new Error('not base64');
    der = Buffer.from(value, 'base64');
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    return parseEd25519PublicKey(key.export({ type: 'spki', format: 'pem' }).toString());
  } catch (error) {
    if (error instanceof Error && 'status' in error) throw error;
    throw badRequest('publicKey is not a base64 DER public key (SubjectPublicKeyInfo).');
  }
}

export function runnerJson(row: any) {
  return {
    id: row.id,
    name: row.name,
    keyId: row.key_id,
    project: row.project_slug,
    // The public key (PEM, Ed25519): what anyone checks this runner's signatures with (docs/trust.md).
    publicKey: row.public_key,
    enrolledAt: iso(row.enrolled_at),
    enrolledBy: row.enrolled_by_name ?? null,
    lastSeenAt: iso(row.last_seen_at),
    revoked: row.revoked_at !== null,
    revokedAt: iso(row.revoked_at),
  };
}

const RUNNER_SELECT = `SELECT r.*, p.slug AS project_slug, u.name AS enrolled_by_name,
       (r.expires_at IS NOT NULL AND r.expires_at <= now()) AS expired
  FROM runners r JOIN projects p ON p.id = r.project_id LEFT JOIN users u ON u.id = r.enrolled_by`;

/**
 * A runner by its key id, for authenticating a signed request. An ephemeral CI runner (docs/stages.md) past its
 * `expires_at` comes back with `revoked_at` set to that moment, so every place that refuses a revoked runner refuses an
 * expired one, with no second check to forget.
 */
export async function runnerByKeyId(db: Queryable, keyId: string) {
  const { rows } = await db.query(`${RUNNER_SELECT} WHERE r.key_id = $1`, [keyId]);
  const row = rows[0];
  if (!row) return null;
  if (row.expired && !row.revoked_at) row.revoked_at = row.expires_at;
  return row;
}

export const SELF_CHECK_WINDOW_MS = 5 * 60 * 1000;

export function runnerRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db } = deps;

  api.post('/runners/enroll', async (c) => {
    const input = await body(
      c,
      z.object({
        token: z.string().min(1).max(200),
        name: z.string().trim().min(1).max(100),
        publicKey: z.string().max(4000),
      }),
    );
    const parsed = parseEd25519PublicKey(input.publicKey);
    const result = await transaction(db, async (tx) => {
      // Single use: the token is consumed by the same statement that checks it.
      // Single use, and only while its issuer may still issue it (an active account, still admin or qa_lead).
      const { rows } = await tx.query(
        `UPDATE enrollment_tokens t SET used_at = now()
          WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > now()
            AND EXISTS (SELECT 1 FROM project_members m JOIN users u ON u.id = m.user_id
                         WHERE m.project_id = t.project_id AND m.user_id = t.issued_by
                           AND m.role IN ('admin', 'qa_lead') AND NOT u.disabled)
          RETURNING project_id, issued_by`,
        [sha256Hex(input.token)],
      );
      const token = rows[0];
      if (!token) throw unauthorized('The enrolment token is unknown, expired, revoked or already used.');
      const existing = await tx.query('SELECT 1 FROM runners WHERE key_id = $1 OR public_key = $2', [
        parsed.keyId,
        parsed.pem,
      ]);
      if (existing.rows.length > 0) throw conflict('This key is already enrolled; generate a new key pair.');
      // The check above can race another enrolment of the same key: the unique constraint decides (409).
      const runner = (
        await tx
          .query(
            `INSERT INTO runners (project_id, name, key_id, public_key, enrolled_by) VALUES ($1, $2, $3, $4, $5)
             RETURNING id`,
            [token.project_id, input.name, parsed.keyId, parsed.pem, token.issued_by],
          )
          .catch((error: unknown) => {
            if (isUniqueViolation(error)) throw conflict('This key is already enrolled; generate a new key pair.');
            throw error;
          })
      ).rows[0];
      const project = (await tx.query('SELECT slug FROM projects WHERE id = $1', [token.project_id])).rows[0];
      await appendAudit(tx, {
        projectId: token.project_id,
        actor: { type: 'runner', id: runner.id, name: input.name },
        action: 'runner.enrolled',
        target: `runner:${runner.id}`,
        details: { keyId: parsed.keyId, name: input.name, issuedBy: token.issued_by },
      });
      return { runnerId: runner.id as string, keyId: parsed.keyId, project: project.slug as string };
    });
    return c.json(result, 201);
  });

  api.get('/runners/self', async (c) => {
    const keyId = c.req.header('x-vgate-runner') ?? '';
    const date = c.req.header('x-vgate-date') ?? '';
    const signature = c.req.header('x-vgate-runner-signature') ?? '';
    const refused = () => unauthorized('The runner signature is missing, stale, or does not verify.');
    if (!keyId || !date || !signature || keyId.length > 200 || date.length > 100 || signature.length > 200)
      throw refused();
    const at = Date.parse(date);
    if (Number.isNaN(at) || Math.abs(Date.now() - at) > SELF_CHECK_WINDOW_MS) throw refused();
    const runner = await runnerByKeyId(db, keyId);
    if (!runner || runner.revoked_at) throw refused();
    let ok = false;
    try {
      ok = verify(
        null,
        Buffer.from(`GET /api/v1/runners/self ${date}`, 'utf8'),
        runner.public_key,
        Buffer.from(signature, 'base64'),
      );
    } catch {
      ok = false;
    }
    if (!ok) throw refused();
    const { rows } = await db.query('UPDATE runners SET last_seen_at = now() WHERE id = $1 RETURNING last_seen_at', [
      runner.id,
    ]);
    return c.json(runnerJson({ ...runner, last_seen_at: rows[0].last_seen_at }));
  });

  api.get('/projects/:slug/runners', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'runners.view');
    // Ephemeral CI runners (one per job, docs/stages.md) are not listed: the list is the team's enrolled runners.
    const { rows } = await db.query(
      `${RUNNER_SELECT} WHERE r.project_id = $1 AND r.ci_identity_id IS NULL ORDER BY r.enrolled_at DESC`,
      [project.id],
    );
    return c.json({ items: rows.map(runnerJson) });
  });

  /**
   * Every key that ever signed for the project, ephemeral CI keys and revoked ones included, with the dates that bound
   * when each was valid: what `vgate evidence verify --server` checks signatures against when the operator publishes no
   * key file of its own. `?keyId=` names one. The registry is this server's word; a key file the operator publishes
   * elsewhere is the independent check (docs/trust.md).
   */
  api.get('/projects/:slug/runner-keys', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'runners.view');
    const keyId = c.req.query('keyId');
    if (keyId !== undefined && (keyId.length < 1 || keyId.length > 200)) throw badRequest('keyId is not valid.');
    const { rows } = await db.query(
      `${RUNNER_SELECT} WHERE r.project_id = $1 AND ($2::text IS NULL OR r.key_id = $2)
        ORDER BY r.enrolled_at DESC LIMIT 200`,
      [project.id, keyId ?? null],
    );
    return c.json({
      items: rows.map((row: any) => {
        // An ephemeral key past its expiry is as good as revoked from that moment (runnerByKeyId).
        const revokedAt = row.revoked_at ?? (row.expired ? row.expires_at : null);
        return {
          keyId: row.key_id,
          algorithm: 'ed25519' as const,
          publicKey: row.public_key,
          runner: row.name,
          ci: row.ci_identity_id !== null,
          notBefore: iso(row.enrolled_at),
          notAfter: iso(row.expires_at),
          revokedAt: iso(revokedAt),
        };
      }),
    });
  });

  api.delete('/projects/:slug/runners/:runnerId', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'runners.revoke');
    const runnerId = uuidParam(c, 'runnerId');
    await transaction(db, async (tx) => {
      const { rows } = await tx.query('SELECT * FROM runners WHERE id = $1 AND project_id = $2 FOR UPDATE', [
        runnerId,
        project.id,
      ]);
      const runner = rows[0];
      if (!runner) throw notFound('No such runner.');
      if (runner.revoked_at) return;
      await tx.query('UPDATE runners SET revoked_at = now() WHERE id = $1', [runnerId]);
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'runner.revoked',
        target: `runner:${runnerId}`,
        details: { keyId: runner.key_id, name: runner.name },
      });
    });
    return c.body(null, 204);
  });
}
