/**
 * The audit chain from outside (docs/trust.md): its head, its verification, its entries (so anyone can recompute it),
 * the anchors somebody reported back, and the audit tokens that make this possible for people who are not the server's
 * admins. The project's own log is in routes/stats.ts.
 */
import type { Hono } from 'hono';
import { z } from 'zod';
import {
  anchorJson,
  appendAudit,
  auditEntriesAfter,
  auditEntryRawJson,
  auditHead,
  verifyChain,
  type Actor,
  type AuditRow,
} from '../audit.ts';
import { requireAuditReader, requireInstanceAdmin, type AuditReader } from '../auth.ts';
import { newToken, sha256Hex } from '../crypto.ts';
import { transaction } from '../db.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { body, iso, limitParam, uuidParam, type AppEnv, type Deps } from '../http.ts';

const MAX_ENTRIES_PER_PAGE = 1000;

const AnchorInput = z
  .object({
    seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    at: z.iso.datetime({ offset: true }),
    // Where the operator keeps it, as a label ("git: acme/vgate-anchors"): never a credential or a secret URL.
    location: z.string().trim().min(1).max(200).optional(),
    // The timestamp authority an RFC 3161 token came from, when `--tsa` was used.
    tsa: z.string().trim().min(1).max(300).optional(),
  })
  .strict();

const AuditTokenInput = z
  .object({ name: z.string().trim().min(1).max(100), expiresInDays: z.number().int().min(1).max(365) })
  .strict();

function auditTokenJson(row: any) {
  return {
    id: row.id,
    name: row.name,
    createdBy: row.created_by_name ?? 'unknown',
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    lastUsedAt: iso(row.last_used_at),
    revokedAt: iso(row.revoked_at),
  };
}

/** The audit entry's actor for something an audit token did: the token, as a system actor. */
const tokenActor = (reader: Extract<AuditReader, { kind: 'token' }>): Actor => ({
  type: 'system',
  id: reader.id,
  name: `audit token ${reader.name}`,
});

export function auditRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db } = deps;

  api.get('/audit/head', async (c) => {
    requireAuditReader(c);
    return c.json(await auditHead(db));
  });

  api.get('/audit/verify', async (c) => {
    requireAuditReader(c);
    const seq = c.req.query('seq');
    const hash = c.req.query('hash');
    if ((seq === undefined) !== (hash === undefined)) throw badRequest('Pass both seq and hash of an exported head.');
    let anchor: { seq: number; hash: string } | undefined;
    if (seq !== undefined && hash !== undefined) {
      if (!/^\d{1,18}$/.test(seq) || !/^[0-9a-f]{64}$/.test(hash)) throw badRequest('seq and hash are not valid.');
      anchor = { seq: Number(seq), hash };
    }
    return c.json(await verifyChain(db, anchor));
  });

  /**
   * The chain itself, oldest first, `limit` entries after `after`: every field the hash covers and the link to the
   * previous entry. `vgate audit verify` pages through it and recomputes every hash itself.
   */
  api.get('/audit/entries', async (c) => {
    requireAuditReader(c);
    const afterRaw = c.req.query('after');
    if (afterRaw !== undefined && !/^\d{1,18}$/.test(afterRaw)) throw badRequest('after must be an entry number.');
    const limitRaw = c.req.query('limit');
    let limit = MAX_ENTRIES_PER_PAGE;
    if (limitRaw !== undefined) {
      limit = Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ENTRIES_PER_PAGE)
        throw badRequest(`limit must be an integer from 1 to ${MAX_ENTRIES_PER_PAGE}.`);
    }
    const rows: AuditRow[] = await auditEntriesAfter(db, afterRaw === undefined ? 0 : Number(afterRaw), limit);
    const head = await auditHead(db);
    return c.json({
      items: rows.map(auditEntryRawJson),
      // The head when the page was read: a page that reaches it is the end of the chain.
      head,
      done: rows.length === 0 || Number(rows[rows.length - 1].seq) >= head.seq,
    });
  });

  api.get('/audit/anchors', async (c) => {
    requireAuditReader(c);
    const { rows } = await db.query(`SELECT * FROM audit_anchors ORDER BY seq DESC, reported_at DESC LIMIT $1`, [
      limitParam(c),
    ]);
    return c.json({ items: rows.map(anchorJson) });
  });

  /**
   * Somebody outside wrote the head down and says so. Accepted only when this server's chain has exactly that hash at
   * that seq (409 otherwise: the anchor and the chain disagree, which is what `vgate audit verify` reports). It is
   * audited, and it is information (the trust receipt shows it): the proof is the anchor kept outside, not this row.
   */
  api.post('/audit/anchors', async (c) => {
    const reader = requireAuditReader(c);
    const input = await body(c, AnchorInput);
    const actor: Actor =
      reader.kind === 'token' ? tokenActor(reader) : { type: 'user', id: reader.user.id, name: reader.user.name };
    const row = await transaction(db, async (tx) => {
      const entry = (await tx.query('SELECT hash FROM audit_log WHERE seq = $1', [input.seq])).rows[0];
      if (!entry)
        throw conflict(`This server has no audit entry ${input.seq}: the anchor is ahead of, or not from, this chain.`);
      if (entry.hash !== input.hash)
        throw conflict(
          `This server's audit entry ${input.seq} has the hash ${entry.hash}, not the anchor's ${input.hash}.`,
        );
      const inserted = await tx.query(
        `INSERT INTO audit_anchors (seq, hash, anchored_at, location, tsa, reported_by_type, reported_by_id, reported_by_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (seq, hash) DO NOTHING RETURNING *`,
        [
          input.seq,
          input.hash,
          input.at,
          input.location ?? null,
          input.tsa ?? null,
          reader.kind === 'token' ? 'audit_token' : 'user',
          reader.kind === 'token' ? reader.id : reader.user.id,
          reader.kind === 'token' ? reader.name : reader.user.name,
        ],
      );
      if (inserted.rows[0]) {
        await appendAudit(tx, {
          projectId: null,
          actor,
          action: 'audit.anchor_reported',
          target: `audit:${input.seq}`,
          details: { seq: input.seq, hash: input.hash, anchoredAt: input.at, location: input.location ?? null },
        });
        return { created: true, row: inserted.rows[0] };
      }
      return {
        created: false,
        row: (await tx.query('SELECT * FROM audit_anchors WHERE seq = $1 AND hash = $2', [input.seq, input.hash]))
          .rows[0],
      };
    });
    return c.json(anchorJson(row.row), row.created ? 201 : 200);
  });

  api.get('/audit/tokens', async (c) => {
    requireInstanceAdmin(c);
    const { rows } = await db.query(
      `SELECT t.*, u.name AS created_by_name FROM audit_tokens t LEFT JOIN users u ON u.id = t.created_by
        ORDER BY t.created_at DESC, t.id LIMIT 500`,
    );
    return c.json(rows.map(auditTokenJson));
  });

  api.post('/audit/tokens', async (c) => {
    const user = requireInstanceAdmin(c);
    const input = await body(c, AuditTokenInput);
    // 32 random bytes, base64url: `vga_` + 43 characters. Only the hash is stored; the token is in this answer only.
    const token = newToken('vga_');
    const row = await transaction(db, async (tx) => {
      const created = (
        await tx.query(
          `INSERT INTO audit_tokens (name, token_sha256, created_by, expires_at)
           VALUES ($1, $2, $3, now() + make_interval(days => $4)) RETURNING *`,
          [input.name, sha256Hex(token), user.id, input.expiresInDays],
        )
      ).rows[0];
      await appendAudit(tx, {
        projectId: null,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'audit_token.created',
        target: `audit_token:${created.id}`,
        details: { name: input.name, expiresAt: iso(created.expires_at), session: user.sessionLabel },
      });
      return created;
    });
    return c.json({ ...auditTokenJson({ ...row, created_by_name: user.name }), token }, 201);
  });

  api.delete('/audit/tokens/:tokenId', async (c) => {
    const user = requireInstanceAdmin(c);
    const tokenId = uuidParam(c, 'tokenId');
    await transaction(db, async (tx) => {
      const row = (await tx.query('SELECT * FROM audit_tokens WHERE id = $1 FOR UPDATE', [tokenId])).rows[0];
      if (!row) throw notFound('No such audit token.');
      if (row.revoked_at) return;
      await tx.query('UPDATE audit_tokens SET revoked_at = now() WHERE id = $1', [tokenId]);
      await appendAudit(tx, {
        projectId: null,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'audit_token.revoked',
        target: `audit_token:${tokenId}`,
        details: { name: row.name, session: user.sessionLabel },
      });
    });
    return c.body(null, 204);
  });
}
