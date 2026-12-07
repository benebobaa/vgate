/**
 * CLI entry point for vgate's ISO 8583 simulator container:
 *   node main.ts <spec.json> [--tcp-port 8583] [--admin-port 8080] [--host 0.0.0.0]
 *
 * Pure erasable TypeScript using node: builtins and ../iso8583 non-YAML modules only.
 */
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { parseSpec } from '../iso8583/spec.ts';
import { startIso8583Simulator } from './server.ts';

function parsePort(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be an integer port (0-65535), got "${raw}"`);
  const port = Number(raw);
  if (port < 0 || port > 65535) throw new Error(`${flag} must be between 0 and 65535, got ${port}`);
  return port;
}

function parseCli(argv: string[]): { specPath: string; host: string; tcpPort: number; adminPort: number } {
  let specPath = '';
  let host = process.env.HOST ?? '0.0.0.0';
  let tcpPort = parsePort(process.env.TCP_PORT ?? '8583', 'TCP_PORT');
  let adminPort = parsePort(process.env.ADMIN_PORT ?? '8080', 'ADMIN_PORT');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tcp-port') {
      const next = argv[++i];
      if (next === undefined) throw new Error('--tcp-port requires a value');
      tcpPort = parsePort(next, '--tcp-port');
    } else if (arg === '--admin-port') {
      const next = argv[++i];
      if (next === undefined) throw new Error('--admin-port requires a value');
      adminPort = parsePort(next, '--admin-port');
    } else if (arg === '--host') {
      const next = argv[++i];
      if (next === undefined) throw new Error('--host requires a value');
      host = next;
    } else if (arg === '--spec') {
      const next = argv[++i];
      if (next === undefined) throw new Error('--spec requires a path');
      specPath = next;
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown flag "${arg}"`);
    } else if (specPath === '') {
      specPath = arg;
    } else {
      throw new Error(`unexpected argument "${arg}"`);
    }
  }

  if (specPath === '') {
    throw new Error('usage: node main.ts <spec.json> [--tcp-port 8583] [--admin-port 8080] [--host 0.0.0.0]');
  }
  return { specPath, host, tcpPort, adminPort };
}

async function main(): Promise<void> {
  const { specPath, host, tcpPort, adminPort } = parseCli(process.argv.slice(2));
  const raw: unknown = JSON.parse(readFileSync(specPath, 'utf8'));
  const spec = parseSpec(raw, specPath);
  const sim = await startIso8583Simulator({ spec, host, tcpPort, adminPort });

  process.stdout.write(
    `${JSON.stringify({ ready: true, host: sim.host, tcpPort: sim.tcpPort, adminPort: sim.adminPort })}\n`,
  );

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void sim.close().then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  process.stderr.write(`iso8583-sim: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
