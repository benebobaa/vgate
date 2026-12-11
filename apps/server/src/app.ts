/** The HTTP application: middleware, the API under /api/v1, health checks and the dashboard. */
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { auditTokenMiddleware, readTokenMiddleware, sessionMiddleware } from './auth.ts';
import { isUniqueViolation, migrationsCurrent } from './db.ts';
import { HttpError } from './errors.ts';
import type { AppEnv, Deps } from './http.ts';
import { log } from './log.ts';
import { agentRoutes } from './routes/agents.ts';
import { auditRoutes } from './routes/audit.ts';
import { authRoutes } from './routes/auth.ts';
import { bundleRoutes } from './routes/bundles.ts';
import { changeRoutes } from './routes/changes.ts';
import { ciRoutes } from './routes/ci.ts';
import { criteriaRoutes } from './routes/criteria.ts';
import { journeyRoutes } from './routes/journeys.ts';
import { notificationRoutes } from './routes/notifications.ts';
import { projectRoutes } from './routes/projects.ts';
import { runRoutes } from './routes/runs.ts';
import { runnerRoutes } from './routes/runners.ts';
import { stageRoutes } from './routes/stages.ts';
import { statsAndAuditRoutes } from './routes/stats.ts';
import { userRoutes } from './routes/users.ts';
import { dashboardHandler } from './static.ts';

export const API_CSP = "default-src 'none'; frame-ancestors 'none'";

export function createApp(deps: Deps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    const requestId = randomUUID();
    c.set('requestId', requestId);
    const started = performance.now();
    await next();
    c.header('X-Request-Id', requestId);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    c.header('Cross-Origin-Opener-Policy', 'same-origin');
    if (deps.config.secureCookies) c.header('Strict-Transport-Security', 'max-age=31536000');
    // File and dashboard responses set their own policy; everything else is data and may never be framed or run.
    if (!c.res.headers.has('Content-Security-Policy')) c.header('Content-Security-Policy', API_CSP);
    const path = c.req.path;
    if (path.startsWith('/api/') || path === '/healthz' || path === '/readyz') {
      const probe = path.endsWith('/healthz') || path.endsWith('/readyz');
      log(probe && c.res.status < 400 ? 'debug' : 'info', 'request', {
        id: requestId,
        method: c.req.method,
        path,
        status: c.res.status,
        ms: Math.round(performance.now() - started),
      });
    }
  });

  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json(error.body(), error.status as 400);
    // A race two requests lost against a unique constraint is a conflict, not a server error.
    if (isUniqueViolation(error))
      return c.json({ error: 'conflict', message: 'That already exists (another request created it first).' }, 409);
    log('error', 'unhandled error', { id: c.get('requestId'), method: c.req.method, path: c.req.path, error });
    return c.json({ error: 'internal', message: 'Something went wrong; the request id is in X-Request-Id.' }, 500);
  });

  const health = async (ready: boolean) => {
    const checks: Record<string, string> = {};
    if (ready) {
      try {
        await deps.db.query('SELECT 1');
        checks.database = 'ok';
        checks.migrations = (await migrationsCurrent(deps.db, deps.migrationsDir)) ? 'ok' : 'pending';
      } catch {
        checks.database = 'unavailable';
      }
      try {
        await deps.storage.health();
        checks.storage = 'ok';
      } catch {
        checks.storage = 'unavailable';
      }
    }
    const ok = Object.values(checks).every((v) => v === 'ok');
    return {
      body: { status: ok ? 'ok' : 'unavailable', version: deps.config.version, ...(ready ? { checks } : {}) },
      ok,
    };
  };
  for (const prefix of ['', '/api/v1']) {
    app.get(`${prefix}/healthz`, async (c) => c.json((await health(false)).body));
    app.get(`${prefix}/readyz`, async (c) => {
      const result = await health(true);
      return result.ok
        ? c.json(result.body)
        : c.json(
            {
              error: 'unavailable',
              message: 'Not ready.',
              details: Object.entries(result.body.checks ?? {}).map(([k, v]) => `${k}: ${v}`),
            },
            503,
          );
    });
  }

  const api = new Hono<AppEnv>();
  api.use('*', sessionMiddleware(deps));
  api.use('*', readTokenMiddleware(deps));
  api.use('*', auditTokenMiddleware(deps));
  authRoutes(api, deps);
  userRoutes(api, deps);
  projectRoutes(api, deps);
  runnerRoutes(api, deps);
  bundleRoutes(api, deps);
  runRoutes(api, deps);
  notificationRoutes(api, deps);
  statsAndAuditRoutes(api, deps);
  auditRoutes(api, deps);
  changeRoutes(api, deps);
  agentRoutes(api, deps);
  stageRoutes(api, deps);
  criteriaRoutes(api, deps);
  journeyRoutes(api, deps);
  ciRoutes(api, deps);
  api.all('*', (c) => c.json({ error: 'not_found', message: 'No such endpoint.' }, 404));
  app.route('/api/v1', api);
  app.all('/api/*', (c) => c.json({ error: 'not_found', message: 'No such endpoint.' }, 404));

  app.get('*', dashboardHandler(deps.config.dashboardDir));
  app.all('*', (c) => c.json({ error: 'not_found', message: 'Not found.' }, 404));
  return app;
}
