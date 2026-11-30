/** Wires the server together: database, migrations, storage, workers, HTTP (Bun.serve). Used by main.ts and tests. */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgentAudit } from './agents.ts';
import { createApp } from './app.ts';
import { createCiOidc, type JsonFetcher } from './ci-oidc.ts';
import { collectGarbage, purgeExpired } from './bundles.ts';
import type { Config } from './config.ts';
import { createPool, migrate } from './db.ts';
import type { Deps } from './http.ts';
import { log } from './log.ts';
import { createNotifier } from './notify.ts';
import { createOidcService } from './oidc.ts';
import { createStorage } from './storage.ts';

/** Migrations sit next to src/ in development and next to dist/ in the bundle; VGATE_MIGRATIONS_DIR overrides. */

/** How long a shutdown waits for in-flight requests before closing the connections that remain. */
const SHUTDOWN_GRACE_MS = 10_000;
export function defaultMigrationsDir(): string {
  if (process.env.VGATE_MIGRATIONS_DIR) return resolve(process.env.VGATE_MIGRATIONS_DIR);
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [resolve(here, 'migrations'), resolve(here, '../migrations')])
    if (existsSync(candidate)) return candidate;
  return resolve(here, '../migrations');
}

export interface RunningServer {
  url: string;
  port: number;
  deps: Deps;
  close(): Promise<void>;
}

export async function startServer(
  config: Config,
  options: { migrationsDir?: string; workers?: boolean; hostname?: string; ciJsonFetcher?: JsonFetcher } = {},
): Promise<RunningServer> {
  const migrationsDir = options.migrationsDir ?? defaultMigrationsDir();
  await migrate(config.migrationsDatabaseUrl, migrationsDir);
  const db = createPool(config.databaseUrl);
  const storage = createStorage(config);
  await storage.health();
  const notifier = createNotifier(db, config);
  const deps: Deps = {
    config,
    db,
    storage,
    notifier,
    oidc: config.oidc ? createOidcService(config.oidc) : null,
    // The fetcher is injectable for tests (they serve the CI issuers' keys from memory); production uses https.
    ciOidc: createCiOidc(config, options.ciJsonFetcher),
    migrationsDir,
  };
  const app = createApp(deps);

  const server = Bun.serve({
    port: config.port,
    hostname: options.hostname ?? '0.0.0.0',
    fetch: app.fetch,
    // Blob uploads stream up to the blob limit; JSON bodies are bounded much lower by the handlers.
    maxRequestBodySize: config.maxBlobBytes + 1024 * 1024,
    idleTimeout: config.idleTimeoutSeconds,
  });
  const port = server.port ?? config.port;

  let gcTimer: ReturnType<typeof setTimeout> | null = null;
  let gcRunning: Promise<unknown> | null = null;
  let auditTimer: ReturnType<typeof setTimeout> | null = null;
  let auditRunning: Promise<unknown> | null = null;
  let stopped = false;
  if (options.workers !== false) {
    notifier.start();
    const gc = () => {
      gcRunning = collectGarbage(storage, config.databaseUrl)
        .then(() => purgeExpired(db))
        .catch((error) => log('error', 'garbage collection failed', { error: (error as Error).message }))
        .finally(() => {
          gcRunning = null;
          if (!stopped) gcTimer = setTimeout(gc, config.gcIntervalMs);
        });
    };
    gcTimer = setTimeout(gc, Math.min(config.gcIntervalMs, 60_000));
    // The agent audit (docs/agents.md rule 7): at startup, then every VGATE_AGENT_AUDIT_INTERVAL_MS.
    const agentAudit = () => {
      auditRunning = runAgentAudit(db)
        .catch((error) => log('error', 'agent audit failed', { error: (error as Error).message }))
        .finally(() => {
          auditRunning = null;
          if (!stopped) auditTimer = setTimeout(agentAudit, config.agentAuditIntervalMs);
        });
    };
    agentAudit();
  }

  let closing: Promise<void> | null = null;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    deps,
    close() {
      closing ??= (async () => {
        stopped = true;
        if (gcTimer) clearTimeout(gcTimer);
        gcTimer = null;
        if (auditTimer) clearTimeout(auditTimer);
        auditTimer = null;
        await auditRunning;
        // A collection pass in flight finishes first: it never stops between deleting rows and their objects.
        await gcRunning;
        // Stops accepting connections and gives in-flight requests SHUTDOWN_GRACE_MS to finish; then closes whatever is
        // left (idle keep-alive connections, a response nobody reads), which would otherwise hold the process until the
        // idle timeout and outlast `docker stop`.
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const grace = new Promise<void>((done) => (graceTimer = setTimeout(done, SHUTDOWN_GRACE_MS)));
        await Promise.race([server.stop(), grace]);
        clearTimeout(graceTimer);
        await server.stop(true);
        await notifier.stop();
        await db.end();
      })();
      return closing;
    },
  };
}
