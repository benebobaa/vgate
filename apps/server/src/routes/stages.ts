/** The stage ladder, releases, sign-offs and promotions (docs/stages.md); the logic is in src/stages.ts. */
import type { Hono } from 'hono';
import { z } from 'zod';
import { appendAudit } from '../audit.ts';
import { projectFor, requireUser } from '../auth.ts';
import { LOCKS, transaction, type Row } from '../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import {
  body,
  decodeCursor,
  encodeCursor,
  limitParam,
  parseWith,
  slugParam,
  type AppEnv,
  type Ctx,
  type Deps,
} from '../http.ts';
import {
  ciIdentityOfRunner,
  CHANGE_RE,
  COMMIT_RE,
  DIGEST_RE,
  evaluateReleases,
  ladderJson,
  loadLadder,
  noLadder,
  promoteRelease,
  recheckRunner,
  recordSignOff,
  RELEASE_SELECT,
  releaseJson,
  SERVICE_RE,
  sortedBuilds,
  StageLadderInput,
  StageName,
  VERSION_RE,
} from '../stages.ts';
import { signedRunnerRequest } from './agents.ts';

const ReleaseInput = z
  .object({
    version: z.string().regex(VERSION_RE, 'must be 1 to 64 of A-Z a-z 0-9 . _ + - and start with a letter or digit'),
    commitSha: z.string().regex(COMMIT_RE, 'must be a full commit sha (40 or 64 lower-case hex digits)'),
    changeId: z.string().regex(CHANGE_RE, 'must be pr-<n>, mr-<n> or branch-<name>-<8 hex>').optional(),
    builds: z
      .array(
        z
          .object({
            service: z.string().regex(SERVICE_RE, 'must be a service name (lower-case letters, digits, dashes)'),
            digest: z.string().regex(DIGEST_RE, 'must be sha256: followed by 64 lower-case hex digits'),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict()
  .refine((r) => new Set(r.builds.map((b) => b.service)).size === r.builds.length, {
    message: 'each service may appear once',
    path: ['builds'],
  });

const SignOffInput = z
  .object({ stage: StageName, decision: z.enum(['approve', 'reject']), comment: z.string().max(4000).optional() })
  .strict();

const PromotionInput = z.object({ to: StageName }).strict();

function versionParam(c: Ctx): string {
  const value = c.req.param('version') ?? '';
  if (!VERSION_RE.test(value)) throw notFound('No such release.');
  return value;
}

export function stageRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db } = deps;

  /** The project a runner credential is enrolled in must be the one the URL names (403 otherwise). */
  async function runnerProject(slug: string, runner: Row) {
    const project = (await db.query('SELECT id, slug FROM projects WHERE slug = $1', [slug])).rows[0];
    if (!project || project.id !== runner.project_id)
      throw forbidden(`This credential belongs to ${runner.project_slug}, not ${slug}.`);
    return project as { id: string; slug: string };
  }

  api.get('/projects/:slug/stages', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'stages.view');
    return c.json(ladderJson(await loadLadder(db, project.id)));
  });

  api.put('/projects/:slug/stages', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'stages.manage');
    const input = await body(c, StageLadderInput);
    await transaction(db, async (tx) => {
      // One ladder write at a time per project, so the audit entry's "old" is always what this write replaced.
      await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCKS.stageLadder, project.id]);
      const before = await loadLadder(tx, project.id);
      await tx.query(
        `INSERT INTO stage_ladders (project_id, stages, updated_at, updated_by) VALUES ($1, $2::text::jsonb, now(), $3)
         ON CONFLICT (project_id) DO UPDATE SET stages = excluded.stages, updated_at = now(), updated_by = excluded.updated_by`,
        [project.id, JSON.stringify(input.stages), user.id],
      );
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'user', id: user.id, name: user.name },
        action: 'stages.updated',
        target: `project:${slug}`,
        details: { old: before.stages, new: input.stages, session: user.sessionLabel },
      });
    });
    return c.json(ladderJson(await loadLadder(db, project.id)));
  });

  api.get('/projects/:slug/releases', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'releases.view');
    const ladder = (await loadLadder(db, project.id)).stages;
    if (ladder.length === 0) throw noLadder();
    const cursor = decodeCursor(c.req.query('cursor'));
    const limit = limitParam(c);
    const { rows } = await db.query(
      `${RELEASE_SELECT} WHERE r.project_id = $1 AND ($2::bigint IS NULL OR r.seq < $2) ORDER BY r.seq DESC LIMIT $3`,
      [project.id, cursor, limit + 1],
    );
    const page = rows.slice(0, limit);
    const evaluations = await evaluateReleases(db, project.id, ladder, page);
    return c.json({
      items: page.map((r) => releaseJson(r, evaluations.get(r.id)!)),
      nextCursor: rows.length > limit ? encodeCursor(Number(page[page.length - 1].seq)) : null,
    });
  });

  api.get('/projects/:slug/releases/:version', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'releases.view');
    const version = versionParam(c);
    const ladder = (await loadLadder(db, project.id)).stages;
    if (ladder.length === 0) throw noLadder();
    const release = (
      await db.query(`${RELEASE_SELECT} WHERE r.project_id = $1 AND r.version = $2`, [project.id, version])
    ).rows[0];
    if (!release) throw notFound('No such release.');
    const evaluation = (await evaluateReleases(db, project.id, ladder, [release])).get(release.id)!;
    return c.json(releaseJson(release, evaluation));
  });

  api.post('/projects/:slug/releases', async (c) => {
    const slug = slugParam(c);
    // People never create releases: a release is what CI built, so this is a signed runner request, nothing else.
    const { runner, raw } = await signedRunnerRequest(c, db, true);
    const project = await runnerProject(slug, runner);
    if (runner.ci_identity_id) {
      const identity = await ciIdentityOfRunner(db, runner);
      if (!identity.can_create_releases) throw forbidden('This CI identity may not create releases.');
    }
    const input = parseWith(ReleaseInput, raw);
    const ladder = (await loadLadder(db, project.id)).stages;
    if (ladder.length === 0) throw noLadder();
    const builds = sortedBuilds(input.builds);
    const created = await transaction(db, async (tx) => {
      await recheckRunner(tx, runner.id, { createReleases: Boolean(runner.ci_identity_id) });
      const type = runner.ci_identity_id ? 'ci' : 'runner';
      const inserted = (
        await tx.query(
          `INSERT INTO releases (project_id, version, commit_sha, change_id, builds, created_by_type, created_by_runner)
           VALUES ($1, $2, $3, $4, $5::text::jsonb, $6, $7)
           ON CONFLICT (project_id, version) DO NOTHING RETURNING id`,
          [project.id, input.version, input.commitSha, input.changeId ?? null, JSON.stringify(builds), type, runner.id],
        )
      ).rows[0];
      if (!inserted) {
        const existing = (
          await tx.query('SELECT * FROM releases WHERE project_id = $1 AND version = $2', [project.id, input.version])
        ).rows[0];
        const same =
          existing.commit_sha === input.commitSha &&
          (existing.change_id ?? null) === (input.changeId ?? null) &&
          JSON.stringify(sortedBuilds(existing.builds)) === JSON.stringify(builds);
        if (!same) throw conflict(`Release ${input.version} already exists with different content.`);
        return { id: existing.id as string, created: false };
      }
      // The first stage needs no promotion: the release is on it from creation, and that is recorded as one.
      await tx.query(
        `INSERT INTO release_promotions (release_id, stage, by_type, by_runner, evidence)
         VALUES ($1, $2, $3, $4, '{"runIds":[],"signOffIds":[]}'::jsonb)`,
        [inserted.id, ladder[0].name, type, runner.id],
      );
      await appendAudit(tx, {
        projectId: project.id,
        actor: { type: 'runner', id: runner.id, name: runner.name },
        action: 'release.created',
        target: `release:${inserted.id}`,
        details: {
          version: input.version,
          commitSha: input.commitSha,
          changeId: input.changeId ?? null,
          builds,
          via: type,
          ...(runner.ci_identity_id ? { identityId: runner.ci_identity_id } : {}),
        },
      });
      return { id: inserted.id as string, created: true };
    });
    const release = (await db.query(`${RELEASE_SELECT} WHERE r.id = $1`, [created.id])).rows[0];
    const evaluation = (await evaluateReleases(db, project.id, ladder, [release])).get(release.id)!;
    return c.json(releaseJson(release, evaluation), created.created ? 201 : 200);
  });

  api.post('/projects/:slug/releases/:version/signoffs', async (c) => {
    const slug = slugParam(c);
    const version = versionParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'releases.signoff');
    const input = await body(c, SignOffInput);
    const comment = input.comment?.trim() ? input.comment.trim() : null;
    if (input.decision === 'reject' && !comment)
      throw badRequest('Say why the release is rejected (the comment is required).');
    const signOff = await recordSignOff(db, {
      projectId: project.id,
      version,
      stage: input.stage,
      decision: input.decision,
      comment,
      user,
      role: project.role,
    });
    return c.json(signOff, 201);
  });

  api.post('/projects/:slug/releases/:version/promotions', async (c) => {
    const slug = slugParam(c);
    const version = versionParam(c);
    let result;
    if (c.req.header('x-vgate-runner') !== undefined) {
      // A CI credential: a signed runner request whose identity lists the target stage in canPromote.
      const { runner, raw } = await signedRunnerRequest(c, db, true);
      const project = await runnerProject(slug, runner);
      const input = parseWith(PromotionInput, raw);
      if (!runner.ci_identity_id) throw forbidden('Only a person or a CI credential may promote a release.');
      const identity = await ciIdentityOfRunner(db, runner);
      if (!(identity.can_promote as string[]).includes(input.to))
        throw forbidden(`This CI identity may not promote to ${input.to}.`);
      result = await promoteRelease(db, {
        projectId: project.id,
        version,
        to: input.to,
        actor: {
          type: 'ci',
          runner: { id: runner.id, name: runner.name },
          identity: { id: identity.id, name: identity.name },
        },
      });
    } else {
      const user = requireUser(c);
      const project = await projectFor(c, db, slug, 'releases.promote');
      const input = await body(c, PromotionInput);
      result = await promoteRelease(db, {
        projectId: project.id,
        version,
        to: input.to,
        actor: { type: 'user', user, role: project.role },
      });
    }
    return c.json(result.promotion, result.created ? 201 : 200);
  });
}
