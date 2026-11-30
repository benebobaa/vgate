/** Stats (the quality numbers) and the audit log. */
import type { Hono } from 'hono';
import { auditEntryJson, auditHead, verifyChain, type AuditRow } from '../audit.ts';
import { projectFor, requireInstanceAdmin } from '../auth.ts';
import { badRequest } from '../errors.ts';
import { decodeCursor, encodeCursor, limitParam, slugParam, type AppEnv, type Deps } from '../http.ts';

export function statsAndAuditRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db } = deps;

  api.get('/projects/:slug/stats', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'stats.view');
    const raw = c.req.query('days');
    const days = raw === undefined ? 30 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw badRequest('days must be an integer from 1 to 365.');
    // Whole UTC days, today included.
    const window = `((now() AT TIME ZONE 'UTC')::date - ($2::int - 1))`;
    const [totals, daily] = await Promise.all([
      db.query(
        `SELECT count(*)::int AS runs,
                count(*) FILTER (WHERE outcome = 'passed')::int AS passed,
                count(*) FILTER (WHERE outcome = 'failed')::int AS failed,
                count(*) FILTER (WHERE outcome = 'attention')::int AS attention,
                count(*) FILTER (WHERE outcome = 'neutral')::int AS neutral,
                count(*) FILTER (WHERE kind = 'manual')::int AS manual,
                count(*) FILTER (WHERE approval = 'approved')::int AS approved,
                count(*) FILTER (WHERE approval = 'rejected')::int AS rejected,
                count(*) FILTER (WHERE outcome = 'attention' AND approval = 'none')::int AS pending,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM first_signoff_at - received_at) / 3600)
                  FILTER (WHERE first_signoff_at IS NOT NULL) AS median_hours
           FROM runs
          WHERE project_id = $1 AND received_at >= (${window}::timestamp AT TIME ZONE 'UTC')`,
        [project.id, days],
      ),
      db.query(
        `SELECT to_char(d, 'YYYY-MM-DD') AS date,
                count(r.id) FILTER (WHERE r.outcome = 'passed')::int AS passed,
                count(r.id) FILTER (WHERE r.outcome = 'failed')::int AS failed,
                count(r.id) FILTER (WHERE r.outcome = 'attention')::int AS attention,
                count(r.id) FILTER (WHERE r.outcome = 'neutral')::int AS neutral,
                count(r.id) FILTER (WHERE r.kind = 'manual')::int AS manual
           FROM generate_series(${window}, (now() AT TIME ZONE 'UTC')::date, interval '1 day') AS d
           LEFT JOIN runs r ON r.project_id = $1 AND (r.received_at AT TIME ZONE 'UTC')::date = d::date
          GROUP BY d ORDER BY d`,
        [project.id, days],
      ),
    ]);
    const t = totals.rows[0];
    const judged = t.passed + t.failed + t.attention;
    return c.json({
      days,
      runs: t.runs,
      byOutcome: { passed: t.passed, failed: t.failed, attention: t.attention, neutral: t.neutral },
      manualShare: t.runs === 0 ? 0 : t.manual / t.runs,
      passRate: judged === 0 ? null : t.passed / judged,
      signOff: {
        approved: t.approved,
        rejected: t.rejected,
        pending: t.pending,
        medianHours: t.median_hours === null ? null : Math.round(Number(t.median_hours) * 100) / 100,
      },
      daily: daily.rows,
    });
  });

  api.get('/projects/:slug/audit', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'audit.view');
    const cursor = decodeCursor(c.req.query('cursor'));
    const limit = limitParam(c);
    const { rows } = await db.query<AuditRow>(
      `SELECT * FROM audit_log WHERE project_id = $1 AND ($2::bigint IS NULL OR seq < $2) ORDER BY seq DESC LIMIT $3`,
      [project.id, cursor, limit + 1],
    );
    const page = rows.slice(0, limit);
    return c.json({
      items: page.map(auditEntryJson),
      nextCursor: rows.length > limit ? encodeCursor(Number(page[page.length - 1].seq)) : null,
    });
  });

  api.get('/audit/head', async (c) => {
    requireInstanceAdmin(c);
    return c.json(await auditHead(db));
  });

  api.get('/audit/verify', async (c) => {
    requireInstanceAdmin(c);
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
}
