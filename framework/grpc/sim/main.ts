/**
 * CLI entry point for vgate's gRPC simulator container (esbuild bundles this file and everything it imports into one
 * JavaScript file, framework/env/catalog/grpc-sim.ts):
 *   node sim.mjs <root.proto> [--root <dir>] [--service <pkg.Service>] [--grpc-port 50051] [--admin-port 8080]
 *                [--host 0.0.0.0]
 * `--root` is the directory the .proto and its imports must stay inside (default: the .proto's own directory).
 */
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { startGrpcSimulator } from './admin.ts';

function parsePort(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be an integer port (0-65535), got "${raw}"`);
  const port = Number(raw);
  if (port > 65535) throw new Error(`${flag} must be between 0 and 65535, got ${port}`);
  return port;
}

interface Cli {
  contract: string;
  root: string;
  service?: string;
  host: string;
  grpcPort: number;
  adminPort: number;
}

function parseCli(argv: string[]): Cli {
  let contract = '';
  let root: string | undefined;
  let service: string | undefined;
  let host = process.env.HOST ?? '0.0.0.0';
  let grpcPort = parsePort(process.env.GRPC_PORT ?? '50051', 'GRPC_PORT');
  let adminPort = parsePort(process.env.ADMIN_PORT ?? '8080', 'ADMIN_PORT');

  const value = (i: number, flag: string): string => {
    const next = argv[i];
    if (next === undefined) throw new Error(`${flag} requires a value`);
    return next;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--grpc-port') grpcPort = parsePort(value(++i, arg), arg);
    else if (arg === '--admin-port') adminPort = parsePort(value(++i, arg), arg);
    else if (arg === '--host') host = value(++i, arg);
    else if (arg === '--root') root = resolve(value(++i, arg));
    else if (arg === '--service') service = value(++i, arg);
    else if (arg.startsWith('-')) throw new Error(`unknown flag "${arg}"`);
    else if (contract === '') contract = resolve(arg);
    else throw new Error(`unexpected argument "${arg}"`);
  }
  if (contract === '') {
    throw new Error(
      'usage: node sim.mjs <root.proto> [--root <dir>] [--service <name>] [--grpc-port 50051] [--admin-port 8080] [--host 0.0.0.0]',
    );
  }
  return { contract, root: root ?? dirname(contract), service, host, grpcPort, adminPort };
}

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2));
  const sim = await startGrpcSimulator({
    contract: cli.contract,
    rootDir: cli.root,
    service: cli.service,
    host: cli.host,
    grpcPort: cli.grpcPort,
    adminPort: cli.adminPort,
  });
  process.stdout.write(
    `${JSON.stringify({ ready: true, host: sim.host, grpcPort: sim.grpcPort, adminPort: sim.adminPort })}\n`,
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
  process.stderr.write(`grpc-sim: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
