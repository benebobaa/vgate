/** Runs: lists, detail, files (served safely) and sign-off. */
import type { Hono } from 'hono';
import { z } from 'zod';
import { BUNDLE_KINDS, OUTCOMES, servedAs } from '../../../../packages/schema/bundle.ts';
import { appendAudit } from '../audit.ts';
import { projectAccess, projectFor, requireUser, type Permission, type ProjectAccess } from '../auth.ts';
import { transaction, type Queryable } from '../db.ts';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../errors.ts';
import {
  body,
  decodeCursor,
  encodeCursor,
  iso,
  limitParam,
  SHA_RE,
  slugParam,
  uuidParam,
  type AppEnv,
  type Ctx,
  type Deps,
} from '../http.ts';
import { runPayload } from '../bundles.ts';
import { enqueueGithubStatus } from '../github.ts';
import { blobKey, MissingObjectError } from '../storage.ts';
import { log } from '../log.ts';

/** The sandbox CSP every file response carries: even a mislabelled file can run nothing and reach nothing. */
export const FILE_CSP = "sandbox; default-src 'none'";

export const RUN_SELECT = `SELECT r.*, p.slug AS project_slug, rn.name AS runner_name, rn.revoked_at AS runner_revoked_at,
       rn.ci_identity_id, rn.ci_claims, cid.name AS ci_identity_name, u.name AS uploader_name
  FROM runs r JOIN projects p ON p.id = r.project_id
  LEFT JOIN runners rn ON rn.id = r.runner_id
  LEFT JOIN ci_identities cid ON cid.id = rn.ci_identity_id
  LEFT JOIN users u ON u.id = r.uploader_id`;

export function costJson(r: any) {
  if (r.cost_usd === null && r.cost_input_tokens === null && r.cost_output_tokens === null) return null;
  return {
    ...(r.cost_usd !== null ? { usd: Number(r.cost_usd) } : {}),
    ...(r.cost_input_tokens !== null ? { inputTokens: Number(r.cost_input_tokens) } : {}),
    ...(r.cost_output_tokens !== null ? { outputTokens: Number(r.cost_output_tokens) } : {}),
    ...(r.cost_agent ? { agent: r.cost_agent } : {}),
  };
}

export function runSummaryJson(r: any) {
  return {
    id: r.id,
    project: r.project_slug,
    service: r.service ?? null,
    stage: r.stage,
    kind: r.kind,
    title: r.title,
    outcome: r.outcome,
    verdict: r.verdict,
    summary: r.summary,
    commit: { sha: r.commit_sha ?? null, ...(r.branch ? { branch: r.branch } : {}), dirty: r.commit_dirty },
    pullRequest:
      r.pr_number !== null
        ? {
            number: r.pr_number,
            ...(r.pr_url ? { url: r.pr_url } : {}),
            ...(r.pr_head_sha ? { headSha: r.pr_head_sha } : {}),
          }
        : null,
    ci: r.ci ?? null,
    startedAt: iso(r.started_at),
    receivedAt: iso(r.received_at),
    origin: r.runner_id
      ? r.ci_identity_id
        ? // Pushed with a CI credential (docs/stages.md): the identity and the claims of the job's own token.
          {
            type: 'ci',
            runner: r.runner_name,
            runnerRevoked: r.runner_revoked_at !== null,
            ci: { identity: { id: r.ci_identity_id, name: r.ci_identity_name }, claims: r.ci_claims },
          }
        : { type: 'runner', runner: r.runner_name, runnerRevoked: r.runner_revoked_at !== null }
      : { type: 'manual', user: r.uploader_name, userId: r.uploader_id },
    approval: r.approval,
    screenshots: r.screenshots,
    change: r.change_id ? { id: r.change_id, ...(r.change_revert ? { revert: true } : {}) } : null,
    cost: costJson(r),
    // The agent job this run answers (docs/agents.md), from the manifest's job.id the server checked at upload.
    job: r.job_id ? { id: r.job_id } : null,
  };
}

export function approvalJson(a: any) {
  return {
    id: a.id,
    decision: a.decision,
    comment: a.comment ?? null,
    user: { id: a.user_id, name: a.user_name, email: a.user_email },
    role: a.role,
    at: iso(a.at),
    acknowledgesMissing: a.acknowledges_missing === true,
  };
}

/** A run and its project, as the signed-in user may see it (404 for non-members, as for every project resource). */
async function runFor(c: Ctx, db: Queryable, permission: Permission) {
  const user = requireUser(c);
  const runId = uuidParam(c, 'runId');
  const { rows } = await db.query(`${RUN_SELECT} WHERE r.id = $1`, [runId]);
  const run = rows[0];
  if (!run) throw notFound('No such run.');
  let project: ProjectAccess;
  try {
    project = await projectAccess(db, user, run.project_slug, 'runs.view');
  } catch (error) {
    // Exactly the answer for a run that does not exist: neither the run nor its project leaks. An instance admin
    // outside the project may know the project exists, but not see its evidence.
    if (error instanceof HttpError && (error.status === 403 || error.status === 404)) throw notFound('No such run.');
    throw error;
  }
  if (permission !== 'runs.view') await projectAccess(db, user, run.project_slug, permission);
  return { run, project, user };
}

/** Parses a single `bytes=a-b` range against a size; null when absent, 'invalid' when unsatisfiable. */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid';
  let start: number;
  let end: number;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}

function contentDisposition(kind: 'inline' | 'attachment', path: string): string {
  const name = path.split('/').pop() || 'file';
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function runRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db, storage, notifier, config } = deps;

  api.get('/projects/:slug/runs', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'runs.view');
    const where = ['r.project_id = $1'];
    const params: unknown[] = [project.id];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      where.push(sql.replace('?', `$${params.length}`));
    };
    const q = (name: string) => c.req.query(name);
    if (q('service')) add('r.service = ?', q('service'));
    if (q('stage')) add('r.stage = ?', q('stage'));
    if (q('kind')) {
      if (!(BUNDLE_KINDS as readonly string[]).includes(q('kind')!)) throw badRequest('kind is not valid.');
      add('r.kind = ?', q('kind'));
    }
    if (q('outcome')) {
      if (!(OUTCOMES as readonly string[]).includes(q('outcome')!)) throw badRequest('outcome is not valid.');
      add('r.outcome = ?', q('outcome'));
    }
    if (q('branch')) add('r.branch = ?', q('branch'));
    if (q('commit')) {
      const prefix = q('commit')!.toLowerCase();
      if (!/^[0-9a-f]{7,64}$/.test(prefix)) throw badRequest('commit must be a hex prefix of 7 or more characters.');
      add(`r.commit_sha LIKE ? || '%'`, prefix);
    }
    const origin = q('origin');
    if (origin === 'runner') where.push('r.runner_id IS NOT NULL');
    else if (origin === 'manual') where.push('r.uploader_id IS NOT NULL');
    else if (origin !== undefined) throw badRequest('origin must be runner or manual.');
    const approval = q('approval');
    if (approval !== undefined) {
      if (!['none', 'approved', 'rejected'].includes(approval)) throw badRequest('approval is not valid.');
      add('r.approval = ?', approval);
    }
    const cursor = decodeCursor(q('cursor'));
    if (cursor !== null) add('r.seq < ?', cursor);
    const limit = limitParam(c);
    params.push(limit + 1);
    const { rows } = await db.query(
      `${RUN_SELECT} WHERE ${where.join(' AND ')} ORDER BY r.seq DESC LIMIT $${params.length}`,
      params,
    );
    const page = rows.slice(0, limit);
    return c.json({
      items: page.map(runSummaryJson),
      nextCursor: rows.length > limit ? encodeCursor(Number(page[page.length - 1].seq)) : null,
    });
  });

  api.get('/projects/:slug/facets', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'runs.view');
    const [services, stages, branches] = await Promise.all([
      db.query('SELECT DISTINCT service FROM runs WHERE project_id = $1 AND service IS NOT NULL ORDER BY service', [
        project.id,
      ]),
      db.query('SELECT DISTINCT stage FROM runs WHERE project_id = $1 ORDER BY stage', [project.id]),
      db.query(
        `SELECT branch FROM runs WHERE project_id = $1 AND branch IS NOT NULL
          GROUP BY branch ORDER BY max(seq) DESC LIMIT 50`,
        [project.id],
      ),
    ]);
    return c.json({
      services: services.rows.map((r) => r.service as string),
      stages: stages.rows.map((r) => r.stage as string),
      branches: branches.rows.map((r) => r.branch as string),
    });
  });

  api.get('/runs/:runId', async (c) => {
    const { run } = await runFor(c, db, 'runs.view');
    const [files, approvals, bundle] = await Promise.all([
      db.query('SELECT * FROM run_files WHERE run_id = $1 ORDER BY ord', [run.id]),
      db.query(
        `SELECT a.*, u.name AS user_name, u.email AS user_email FROM approvals a JOIN users u ON u.id = a.user_id
          WHERE a.run_id = $1 ORDER BY a.at, a.id`,
        [run.id],
      ),
      db.query('SELECT signature FROM bundles WHERE id = $1', [run.bundle_id]),
    ]);
    // Documents up to 256 KiB come parsed; larger ones are listed in documentsTruncated and read through the file URL.
    const documents: Record<string, unknown> = {};
    const documentsTruncated: string[] = [];
    for (const f of files.rows)
      if (f.role === 'document') {
        if (f.document_truncated) documentsTruncated.push(f.path);
        else documents[f.path] = f.parsed;
      }
    const signature = bundle.rows[0]?.signature;
    return c.json({
      ...runSummaryJson(run),
      finishedAt: iso(run.finished_at),
      vgateVersion: run.vgate_version,
      build: run.build_digest ? { digest: run.build_digest } : null,
      files: files.rows.map((f) => ({
        path: f.path,
        sha256: f.sha256,
        size: Number(f.size),
        mediaType: f.media_type,
        role: f.role,
        ...(f.kind ? { kind: f.kind } : {}),
        ...(f.schema ? { schema: f.schema } : {}),
        ...(f.test ? { test: f.test } : {}),
      })),
      documents,
      documentsTruncated,
      approvals: approvals.rows.map(approvalJson),
      signature: signature
        ? { verified: true, keyId: signature.keyId, signedAt: signature.signedAt }
        : { verified: false },
      consistency: run.consistency,
    });
  });

  /**
   * What a stranger needs to check a run without trusting this server's say-so (docs/trust.md, `vgate evidence
   * verify`): the signed manifest exactly as the runner signed it, its `vgate.signature/1`, the runner's signature over
   * the upload request, and the key id. The files are the run's own (`/runs/{id}/files/{sha256}`).
   */
  api.get('/runs/:runId/bundle', async (c) => {
    const { run } = await runFor(c, db, 'runs.view');
    const bundle = (
      await db.query('SELECT id, manifest, signature, upload_signature, created_at FROM bundles WHERE id = $1', [
        run.bundle_id,
      ])
    ).rows[0];
    return c.json({
      runId: run.id,
      project: run.project_slug,
      bundleId: bundle.id,
      origin: run.runner_id ? 'runner' : 'manual',
      receivedAt: iso(run.received_at),
      manifest: bundle.manifest,
      signature: bundle.signature ?? null,
      upload: bundle.upload_signature ?? null,
    });
  });

  api.get('/runs/:runId/files/:sha256', async (c) => {
    const { run } = await runFor(c, db, 'runs.view');
    const sha256 = c.req.param('sha256');
    if (!SHA_RE.test(sha256)) throw notFound('No such file in this run.');
    const { rows } = await db.query(
      'SELECT path, size, media_type FROM run_files WHERE run_id = $1 AND sha256 = $2 ORDER BY ord LIMIT 1',
      [run.id, sha256],
    );
    const file = rows[0];
    if (!file) throw notFound('No such file in this run.');
    const served = servedAs(file.media_type);
    const download = ['1', 'true', ''].includes(c.req.query('download') ?? 'no');
    const size = Number(file.size);
    const headers: Record<string, string> = {
      'Content-Type': served.contentType,
      'Content-Disposition': contentDisposition(served.inline && !download ? 'inline' : 'attachment', file.path),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': FILE_CSP,
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, no-store',
      'Accept-Ranges': 'bytes',
    };
    const range = parseRange(c.req.header('range'), size);
    if (range === 'invalid') {
      return c.body(JSON.stringify({ error: 'range_not_satisfiable', message: 'The range is not satisfiable.' }), 416, {
        ...headers,
        'Content-Type': 'application/json',
        'Content-Disposition': 'attachment',
        'Content-Range': `bytes */${size}`,
      });
    }
    const status = range ? 206 : 200;
    if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
    headers['Content-Length'] = String(range ? range.end - range.start + 1 : size);
    if (c.req.method === 'HEAD' || size === 0) return new Response(null, { status, headers });
    let source: Awaited<ReturnType<typeof storage.get>>;
    try {
      source = await storage.get(blobKey(sha256), range ?? undefined);
    } catch (error) {
      if (!(error instanceof MissingObjectError)) throw error;
      log('error', 'a stored file is missing from storage', { run: run.id, sha256 });
      throw notFound('The file is missing from storage.');
    }
    return new Response(source, { status, headers });
  });

  api.post('/runs/:runId/approvals', async (c) => {
    const { run, project, user } = await runFor(c, db, 'runs.approve');
    if (run.uploader_id && run.uploader_id === user.id)
      throw forbidden('You uploaded this manual result; someone else has to sign it off.');
    const input = await body(
      c,
      z.object({
        decision: z.enum(['approve', 'reject']),
        comment: z.string().max(4000).optional(),
        acknowledgeMissing: z.boolean().optional(),
      }),
    );
    const comment = input.comment?.trim() ? input.comment.trim() : null;
    const acknowledge = input.acknowledgeMissing === true;
    if (acknowledge) {
      // The escape hatch for a service or stage removed for good (src/decisions.ts): a lead's approval, with a reason.
      if (project.role !== 'admin' && project.role !== 'qa_lead')
        throw forbidden('Only a project admin or QA lead can acknowledge missing decisions.');
      if (input.decision !== 'approve' || run.kind !== 'decision')
        throw badRequest('Missing decisions are acknowledged with an approval of a decision run.');
      if (!comment) throw badRequest('Say why the missing decisions will not come (the comment is required).');
    }
    const overrulesAgent = input.decision === 'approve' && run.kind === 'verification' && run.outcome === 'failed';
    if (overrulesAgent) {
      // Explicit human overrule of an agent's evidence-backed finding (C2): qa_lead or admin only, comment required.
      if (project.role !== 'admin' && project.role !== 'qa_lead')
        throw forbidden('Only a project admin or QA lead can overrule a failed agent verification.');
      if (!comment) throw badRequest('Say why the failed agent verification is overruled (the comment is required).');
    }
    const approval = await transaction(db, async (tx) => {
      // Sign-offs of one run are serialized: each is stamped after the one before it committed, and the run's approval
      // is always its latest sign-off, never the last writer of two racing requests.
      await tx.query('SELECT 1 FROM runs WHERE id = $1 FOR UPDATE', [run.id]);
      if (acknowledge) {
        const newer = await tx.query(
          `SELECT 1 FROM runs WHERE project_id = $1 AND kind = 'decision' AND seq > $2
              AND coalesce(pr_head_sha, commit_sha, '') = coalesce($3, $4, '')
              AND change_id IS NOT DISTINCT FROM $5 LIMIT 1`,
          [project.id, run.seq, run.pr_head_sha, run.commit_sha, run.change_id],
        );
        if (newer.rows.length > 0)
          throw conflict('A newer decision exists for this commit; acknowledge the missing decisions on that one.');
      }
      const { rows } = await tx.query(
        `INSERT INTO approvals (run_id, decision, comment, user_id, role, at, acknowledges_missing)
         VALUES ($1, $2, $3, $4, $5, clock_timestamp(), $6) RETURNING *`,
        [run.id, input.decision, comment, user.id, project.role, acknowledge],
      );
      const a = rows[0];
      await tx.query(
        `UPDATE runs SET
           approval = (SELECT CASE decision WHEN 'approve' THEN 'approved' ELSE 'rejected' END FROM approvals
                        WHERE run_id = $1 ORDER BY at DESC, id DESC LIMIT 1),
           first_signoff_at = coalesce(first_signoff_at, $2)
         WHERE id = $1`,
        [run.id, a.at],
      );
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'approval.recorded',
        target: `run:${run.id}`,
        details: {
          approvalId: a.id,
          decision: a.decision,
          role: a.role,
          comment,
          session: user.sessionLabel,
          ...(acknowledge ? { acknowledgesMissing: true } : {}),
          ...(overrulesAgent ? { overrulesAgent: true } : {}),
        },
      });
      if (run.kind === 'decision' || run.kind === 'verification') await enqueueGithubStatus(tx, project.id, run.id);
      await notifier.enqueue(tx, project.id, {
        event: 'approval.recorded',
        project: { slug: project.slug, name: project.name },
        run: {
          ...runPayload(
            run.id,
            {
              title: run.title,
              verdict: run.verdict,
              kind: run.kind,
              stage: run.stage,
              service: run.service ?? undefined,
              commit: { sha: run.commit_sha, branch: run.branch ?? undefined, dirty: run.commit_dirty },
              summary: run.summary,
            } as never,
            run.outcome,
          ),
        },
        approval: { decision: a.decision, comment, user: user.name, role: a.role },
        url: `${config.publicUrl}/projects/${project.slug}/runs/${run.id}`,
        at: new Date().toISOString(),
      });
      return { ...a, user_name: user.name, user_email: user.email };
    });
    return c.json(approvalJson(approval), 201);
  });
}
