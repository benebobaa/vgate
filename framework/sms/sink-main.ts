/**
 * CLI entry point of vgate's SMS sink container:
 *   node main.ts [--port 8080] [--admin-port 8081] [--host 0.0.0.0] [--no-twilio]
 *
 * Erasable TypeScript with node: builtins and ./sink-server.ts only.
 */
import process from 'node:process';
import { startSmsSink } from './sink-server.ts';

function port(raw: string | undefined, flag: string): number {
  if (raw === undefined) throw new Error(`${flag} requires a value`);
  if (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535)
    throw new Error(`${flag} must be a port from 0 to 65535, got "${raw}"`);
  return Number(raw);
}

function parseCli(argv: string[]): { host: string; port: number; adminPort: number; twilio: boolean } {
  let host = '0.0.0.0';
  let providerPort = 8080;
  let adminPort = 8081;
  let twilio = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port') providerPort = port(argv[++i], '--port');
    else if (arg === '--admin-port') adminPort = port(argv[++i], '--admin-port');
    else if (arg === '--host') {
      const next = argv[++i];
      if (next === undefined) throw new Error('--host requires a value');
      host = next;
    } else if (arg === '--no-twilio') twilio = false;
    else throw new Error(`unknown argument "${arg}"`);
  }
  return { host, port: providerPort, adminPort, twilio };
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2));
  const sink = await startSmsSink(options);
  process.stdout.write(
    `${JSON.stringify({ ready: true, host: sink.host, port: sink.port, adminPort: sink.adminPort })}\n`,
  );
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void sink.close().then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  process.stderr.write(`sms-sink: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
