/**
 * The audit log: append-only and hash-chained. Each entry's hash is
 * sha256(previous hash + canonicalJson({seq, at, projectId, actor, action, target, details})); the first entry's
 * previous hash is 64 zeros. Entries are written in the same transaction as the action they record, under an
 * advisory lock held to the end of that transaction, so two concurrent writers can never fork the chain.
 *
 * canonicalJson sorts object keys by UTF-16 code unit, never by locale, so the hash is the same under any LANG.
 */
import { entryHash, GENESIS } from '../../../packages/verification/audit-chain.ts';
import { LOCKS, transaction, type Db, type Queryable, type Row, type Tx } from './db.ts';

// The chain's definition is shared with the CLI, which recomputes it from outside (packages/verification/audit-chain.ts).
export { entryHash, GENESIS };

export type AuditAction =
  | 'user.created'
  | 'user.updated'
  | 'project.created'
  | 'project.updated'
  | 'member.added'
  | 'member.role_changed'
  | 'member.removed'
  | 'enrollment_token.issued'
  | 'enrollment_token.revoked'
  | 'runner.enrolled'
  | 'runner.revoked'
  | 'run.created'
  | 'approval.recorded'
  | 'notification_rule.created'
  | 'notification_rule.deleted'
  | 'auth.login_failed'
  | 'auth.login'
  | 'auth.logout'
  | 'user.oidc_linked'
  | 'bundle.created'
  | 'incident.created'
  | 'incident.updated'
  | 'integration.github_configured'
  | 'integration.github_removed'
  | 'job.created'
  | 'job.cancelled'
  | 'job.claimed'
  | 'job.finished'
  | 'job.lease_expired'
  | 'job.evidence_missing'
  | 'runner.silent'
  | 'agent_policy.updated'
  | 'agent.stopped'
  | 'agent.resumed'
  | 'stages.updated'
  | 'release.created'
  | 'release.signed_off'
  | 'release.promoted'
  | 'ci_identity.created'
  | 'ci_identity.deleted'
  | 'ci_token.exchanged'
  | 'read_token.created'
  | 'read_token.revoked'
  | 'audit_token.created'
  | 'audit_token.revoked'
  | 'audit.anchor_reported';

export interface Actor {
  type: 'user' | 'runner' | 'system';
  id?: string;
  name?: string;
}

export interface AuditInput {
  projectId: string | null;
  actor: Actor;
  action: AuditAction;
  target: string;
  details?: Record<string, unknown>;
}

/** Appends one entry. Must run inside a transaction: the lock is released when it ends. */
export async function appendAudit(tx: Tx, input: AuditInput): Promise<number> {
  await tx.query('SELECT pg_advisory_xact_lock($1)', [LOCKS.audit]);
  const head = await tx.query('SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1');
  const prevHash: string = head.rows[0]?.hash ?? GENESIS;
  const seq = Number((await tx.query(`SELECT nextval(pg_get_serial_sequence('audit_log', 'seq')) AS seq`)).rows[0].seq);
  // Millisecond precision, so the timestamp read back from Postgres renders to the same string.
  const at = new Date().toISOString();
  // A JSON round trip drops undefined values exactly as jsonb storage will.
  const details = JSON.parse(JSON.stringify(input.details ?? {})) as Record<string, unknown>;
  const hash = entryHash(prevHash, {
    seq,
    at,
    projectId: input.projectId,
    actor: input.actor,
    action: input.action,
    target: input.target,
    details,
  });
  await tx.query(
    `INSERT INTO audit_log (seq, at, project_id, actor_type, actor_id, actor_name, action, target, details, prev_hash, hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text::jsonb, $10, $11)`,
    [
      seq,
      at,
      input.projectId,
      input.actor.type,
      input.actor.id ?? null,
      input.actor.name ?? null,
      input.action,
      input.target,
      JSON.stringify(details),
      prevHash,
      hash,
    ],
  );
  return seq;
}

export interface AuditRow extends Row {
  seq: string | number;
  at: Date;
  project_id: string | null;
  actor_type: Actor['type'];
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  target: string;
  details: Record<string, unknown>;
  prev_hash: string;
  hash: string;
}

function actorOf(row: AuditRow): Actor {
  return {
    type: row.actor_type,
    ...(row.actor_id ? { id: row.actor_id } : {}),
    ...(row.actor_name ? { name: row.actor_name } : {}),
  };
}

export interface VerifyResult {
  ok: boolean;
  entries: number;
  /** The first sequence number whose link or hash does not match. */
  brokenAt: number | null;
  /** With an anchor: whether the entry at the anchor's seq still has the anchor's hash (null without one). */
  anchorOk: boolean | null;
}

/**
 * Recomputes the whole chain in order. With an anchor (a head exported earlier from GET /audit/head), also checks
 * that the chain still reaches it unchanged: deleting the newest entries, or rewriting the whole chain, is caught.
 */
export async function verifyChain(db: Queryable, anchor?: { seq: number; hash: string }): Promise<VerifyResult> {
  let prev = GENESIS;
  let after = 0;
  let entries = 0;
  let anchorOk: boolean | null = anchor ? anchor.seq === 0 && anchor.hash === GENESIS : null;
  for (;;) {
    const { rows } = await db.query<AuditRow>('SELECT * FROM audit_log WHERE seq > $1 ORDER BY seq LIMIT 1000', [
      after,
    ]);
    if (rows.length === 0) break;
    for (const row of rows) {
      const seq = Number(row.seq);
      entries++;
      const expected = entryHash(prev, {
        seq,
        at: row.at.toISOString(),
        projectId: row.project_id,
        actor: actorOf(row),
        action: row.action,
        target: row.target,
        details: row.details,
      });
      if (row.prev_hash !== prev || row.hash !== expected) return { ok: false, entries, brokenAt: seq, anchorOk };
      if (anchor && seq === anchor.seq) anchorOk = row.hash === anchor.hash;
      prev = row.hash;
      after = seq;
    }
  }
  return { ok: anchorOk !== false, entries, brokenAt: null, anchorOk };
}

/** The chain's newest entry, to keep outside the database and pass back to verify later. */
export async function auditHead(db: Queryable): Promise<{ seq: number; hash: string }> {
  const { rows } = await db.query('SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1');
  return rows[0] ? { seq: Number(rows[0].seq), hash: rows[0].hash } : { seq: 0, hash: GENESIS };
}

export function auditEntryJson(row: AuditRow) {
  return {
    seq: Number(row.seq),
    at: row.at.toISOString(),
    actor: actorOf(row),
    action: row.action,
    target: row.target,
    details: row.details,
    hash: row.hash,
  };
}

/**
 * An entry with everything its hash covers, for `GET /audit/entries`: whoever holds the entries can recompute the chain
 * (`entryHash`) without trusting this server's own `verify`.
 */
export function auditEntryRawJson(row: AuditRow) {
  return {
    seq: Number(row.seq),
    at: row.at.toISOString(),
    projectId: row.project_id,
    actor: actorOf(row),
    action: row.action,
    target: row.target,
    details: row.details,
    prevHash: row.prev_hash,
    hash: row.hash,
  };
}

/** Up to `limit` entries after `after`, oldest first. */
export async function auditEntriesAfter(db: Queryable, after: number, limit: number): Promise<AuditRow[]> {
  const { rows } = await db.query<AuditRow>('SELECT * FROM audit_log WHERE seq > $1 ORDER BY seq LIMIT $2', [
    after,
    limit,
  ]);
  return rows;
}

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

/** An anchor row (`audit_anchors`) as the API shows it. */
export function anchorJson(row: any) {
  return {
    id: row.id,
    seq: Number(row.seq),
    hash: row.hash,
    anchoredAt: iso(row.anchored_at),
    reportedAt: iso(row.reported_at),
    location: row.location ?? null,
    tsa: row.tsa ?? null,
    reportedBy: { type: row.reported_by_type, name: row.reported_by_name ?? null },
  };
}

/** Appends an entry in its own transaction (for events with no other write, e.g. a failed sign-in). */
export async function appendAuditStandalone(db: Db, input: AuditInput): Promise<void> {
  await transaction(db, (tx) => appendAudit(tx, input));
}
