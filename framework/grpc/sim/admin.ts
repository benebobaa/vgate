/**
 * The gRPC simulator: the stub core (../server.ts) on a gRPC port plus a JSON admin API, shaped like the ISO 8583
 * simulator's (docs/grpc.md). Runs inside the `grpc-sim` container, and in-process in unit tests.
 *
 *   GET    /__admin/health               200 once the contract is loaded and the gRPC port is listening
 *   GET    /__admin/info                 { seq, contract, methods: [{ name, streaming }] }
 *   POST   /__admin/expectations         register { owner, method, request?, metadata?, reply | error, trailingStatus?,
 *                                          responseMetadata?, trailingMetadata?, delayMs?, streamIntervalMs? }
 *                                        -> 201 { id, method, status }; 422 { error, violations } when refused
 *   DELETE /__admin/expectations/<id>?owner=<owner>       remove one (400 without owner; 404 when unknown or not that owner's)
 *   DELETE /__admin/expectations?owner=<owner>            remove every expectation of one owner (400 without owner)
 *   GET    /__admin/journal              { seq, calls: [...], violations: [...] }, metadata masked before storing
 *
 * Bodies and answers are JSON with the tagged forms of ../wire-json.ts (bytes, 64-bit integers, regular expressions).
 * Erasable TypeScript with node: builtins and the stub core only.
 */
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { ExpectationRefused, GrpcStubServer, type GrpcExpectationInput } from '../server.ts';
import { ProtoContract } from '../proto.ts';
import { fromWireJson, toWireJson } from '../wire-json.ts';

export interface GrpcSimulatorOptions {
  /** The root `.proto`; it and every file it imports must be inside `rootDir`. */
  contract: string;
  rootDir: string;
  /** Restricts the simulator to one proto service (`acme.ledger.v1.Ledger`). */
  service?: string;
  host?: string;
  grpcPort?: number;
  adminPort?: number;
}

export interface RunningGrpcSimulator {
  readonly host: string;
  readonly grpcPort: number;
  readonly adminPort: number;
  readonly adminUrl: string;
  readonly server: GrpcStubServer;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024;

const EXPECTATION_KEYS = new Set([
  'owner',
  'method',
  'request',
  'metadata',
  'reply',
  'error',
  'trailingStatus',
  'responseMetadata',
  'trailingMetadata',
  'delayMs',
  'streamIntervalMs',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

async function readBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_BODY_BYTES) return { ok: false, status: 413, error: 'request body too large' };
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return { ok: false, status: 400, error: 'empty JSON body' };
  try {
    return { ok: true, value: fromWireJson(text) };
  } catch (error) {
    return { ok: false, status: 400, error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = toWireJson(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body, 'utf8') });
  res.end(body);
}

function listen(server: HttpServer, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/** Loads the contract, starts the gRPC server, then the admin API (so a healthy admin means a listening gRPC port). */
export async function startGrpcSimulator(options: GrpcSimulatorOptions): Promise<RunningGrpcSimulator> {
  const host = options.host ?? '127.0.0.1';
  const contract = ProtoContract.load(options.contract, { rootDir: options.rootDir, service: options.service });
  const server = await GrpcStubServer.start(contract, { host, port: options.grpcPort ?? 0 });

  const admin = createHttpServer((req, res) => {
    void (async () => {
      try {
        const method = req.method ?? 'GET';
        const url = new URL(req.url ?? '/', 'http://localhost');
        const pathname = url.pathname;

        if (method === 'GET' && pathname === '/__admin/health') {
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'GET' && pathname === '/__admin/info') {
          sendJson(res, 200, {
            seq: server.seq,
            contract: contract.filePath,
            methods: [...contract.methods.values()].map((m) => ({ name: m.fullName, streaming: m.streamingKind })),
          });
          return;
        }

        if (method === 'POST' && pathname === '/__admin/expectations') {
          const parsed = await readBody(req);
          if (!parsed.ok) {
            sendJson(res, parsed.status, { error: parsed.error });
            return;
          }
          if (!isRecord(parsed.value)) {
            sendJson(res, 422, { error: 'an expectation must be a JSON object', violations: ['not an object'] });
            return;
          }
          const unknown = Object.keys(parsed.value).filter((key) => !EXPECTATION_KEYS.has(key));
          if (unknown.length > 0) {
            const violation = `unknown field(s) ${unknown.join(', ')} (allowed: ${[...EXPECTATION_KEYS].join(', ')})`;
            sendJson(res, 422, { error: violation, violations: [violation] });
            return;
          }
          try {
            sendJson(res, 201, server.addExpectation(parsed.value as unknown as GrpcExpectationInput));
          } catch (error) {
            if (error instanceof ExpectationRefused) {
              sendJson(res, 422, { error: error.message, violations: error.violations });
              return;
            }
            throw error;
          }
          return;
        }

        const one = /^\/__admin\/expectations\/([^/]+)$/.exec(pathname);
        if (method === 'DELETE' && one) {
          const id = decodeURIComponent(one[1]);
          const owner = url.searchParams.get('owner');
          if (!owner) {
            sendJson(res, 400, {
              error: 'DELETE /__admin/expectations/<id> needs ?owner=<owner> (whose expectation it is)',
            });
            return;
          }
          if (!server.removeExpectation(id, owner)) {
            sendJson(res, 404, { error: `expectation "${id}" not found for owner "${owner}"` });
            return;
          }
          sendJson(res, 200, { deleted: true });
          return;
        }

        if (method === 'DELETE' && pathname === '/__admin/expectations') {
          const owner = url.searchParams.get('owner');
          if (!owner) {
            sendJson(res, 400, { error: 'DELETE /__admin/expectations needs ?owner=<owner>' });
            return;
          }
          sendJson(res, 200, { deleted: server.removeOwnerExpectations(owner) });
          return;
        }

        if (method === 'GET' && pathname === '/__admin/journal') {
          sendJson(res, 200, server.journal());
          return;
        }

        sendJson(res, 404, { error: `unknown endpoint ${method} ${pathname}` });
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    })();
  });

  let adminPort: number;
  try {
    adminPort = await listen(admin, options.adminPort ?? 0, host);
  } catch (error) {
    await server.close();
    throw error;
  }

  return {
    host,
    grpcPort: server.port,
    adminPort,
    adminUrl: `http://${host}:${adminPort}`,
    server,
    async close(): Promise<void> {
      admin.closeAllConnections();
      await Promise.all([new Promise<void>((resolve) => admin.close(() => resolve())), server.close()]);
    },
  };
}
