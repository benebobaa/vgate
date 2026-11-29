/** The server's entry point: configuration from the environment, graceful shutdown on SIGTERM/SIGINT. */
import { ConfigError, loadConfig } from './config.ts';
import { log } from './log.ts';
import { startServer } from './server.ts';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      log('error', 'invalid configuration', { error: error.message });
      process.exit(2);
    }
    throw error;
  }
  const server = await startServer(config);
  log('info', 'vgate server listening', {
    port: server.port,
    publicUrl: config.publicUrl,
    storage: config.storage.kind,
    oidc: Boolean(config.oidc),
    dashboard: config.dashboardDir ?? null,
    version: config.version,
  });
  const shutdown = (signal: string) => {
    log('info', 'shutting down', { signal });
    const force = setTimeout(() => process.exit(1), 25_000);
    force.unref();
    server.close().then(
      () => process.exit(0),
      (error) => {
        log('error', 'shutdown failed', { error: (error as Error).message });
        process.exit(1);
      },
    );
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error) => {
  log('error', 'startup failed', { error: (error as Error).message });
  process.exit(1);
});
