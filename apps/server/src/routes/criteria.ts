/** Acceptance criteria views (docs/criteria.md): project branch view and per-stage release view. */
import type { Hono } from 'hono';
import { projectFor } from '../auth.ts';
import { loadProjectCriteria, loadReleaseCriteria } from '../criteria.ts';
import { badRequest, notFound } from '../errors.ts';
import { slugParam, type AppEnv, type Deps } from '../http.ts';
import {
  loadLadder,
  noLadder,
  reachedIndex,
  RELEASE_SELECT,
  SERVICE_RE,
  STAGE_NAME_RE,
  VERSION_RE,
} from '../stages.ts';

export function criteriaRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db, storage } = deps;

  api.get('/projects/:slug/criteria', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'runs.view');
    const branchParam = c.req.query('branch');
    let branch = 'main';
    if (branchParam !== undefined) {
      if (branchParam.length < 1 || branchParam.length > 255) throw badRequest('branch must be 1 to 255 characters.');
      branch = branchParam;
    }
    const serviceParam = c.req.query('service');
    if (serviceParam !== undefined && !SERVICE_RE.test(serviceParam)) throw badRequest('service is not valid.');
    return c.json(await loadProjectCriteria(db, storage, project.id, branch, serviceParam));
  });

  api.get('/projects/:slug/releases/:version/criteria', async (c) => {
    const project = await projectFor(c, db, slugParam(c), 'releases.view');
    const version = c.req.param('version') ?? '';
    if (!VERSION_RE.test(version)) throw notFound('No such release.');
    const stageParam = c.req.query('stage');
    if (stageParam !== undefined && !STAGE_NAME_RE.test(stageParam)) throw badRequest('stage is not valid.');
    const ladder = (await loadLadder(db, project.id)).stages;
    if (ladder.length === 0) throw noLadder();
    const release = (
      await db.query(`${RELEASE_SELECT} WHERE r.project_id = $1 AND r.version = $2`, [project.id, version])
    ).rows[0];
    if (!release) throw notFound('No such release.');

    let stages = ladder;
    if (stageParam !== undefined) {
      const stage = ladder.find((s) => s.name === stageParam);
      if (!stage) throw badRequest(`${stageParam} is not a stage of this project's ladder.`);
      stages = [stage];
    } else {
      const promoted = new Set(
        (await db.query('SELECT stage FROM release_promotions WHERE release_id = $1', [release.id])).rows.map(
          (r) => r.stage as string,
        ),
      );
      const highest = reachedIndex(ladder, (name) => promoted.has(name));
      stages = ladder.slice(0, highest + 1);
    }
    return c.json(await loadReleaseCriteria(db, storage, project.id, release, stages));
  });
}
