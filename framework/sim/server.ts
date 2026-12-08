/**
 * ISO 8583 simulator server: a framed TCP listener and a WireMock-shaped HTTP admin API (docs/legacy.md, "ISO 8583").
 * Erasable TypeScript with node: builtins and non-YAML framework/iso8583 modules only, so `node framework/sim/main.ts`
 * runs directly on Node 24 without a build step or node_modules.
 */
import { randomUUID } from 'node:crypto';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server as TcpServer, type Socket } from 'node:net';
import { decode, encode, readFrames } from '../iso8583/codec.ts';
import {
  buildStubAnswer,
  iso8583StubViolations,
  mask,
  requestViolations,
  type Iso8583StubRequest,
} from '../iso8583/rules.ts';
import type { Iso8583Message, Iso8583Spec } from '../iso8583/spec.ts';

export interface StoredStub {
  id: string;
  mti: string;
  match: Record<number, string>;
  answer?: { fields: Record<number, string> };
  delayMs?: number;
  noAnswer: boolean;
}

export type JournalError =
  | { kind: 'decode'; reason: string }
  | { kind: 'request-violation'; reasons: string[] }
  | { kind: 'answer-not-built'; reasons: string[] }
  | { kind: 'answer-not-sent'; reason: string };

export interface JournalEntry {
  id: string;
  connection: string;
  receivedAt: string;
  message: Iso8583Message | null;
  stubId: string | null;
  answer: Iso8583Message | null;
  error: JournalError | null;
}

export interface SimulatorOptions {
  spec: Iso8583Spec;
  host?: string;
  tcpPort?: number;
  adminPort?: number;
}

export interface RunningSimulator {
  readonly host: string;
  readonly tcpPort: number;
  readonly adminPort: number;
  readonly adminUrl: string;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 1024 * 1024;

function normalizeFields(raw: Record<number, string>): Record<number, string> {
  const out: Record<number, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[Number(k)] = v;
  }
  return out;
}

function stubMatches(stub: StoredStub, message: Iso8583Message): boolean {
  if (stub.mti !== message.mti) return false;
  for (const [key, expected] of Object.entries(stub.match)) {
    if (message.fields[Number(key)] !== expected) return false;
  }
  return true;
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'request body too large' };
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') {
    return { ok: false, status: 400, error: 'empty JSON body' };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return {
      ok: false,
      status: 400,
      error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function listenServer(server: TcpServer | HttpServer, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeServer(server: TcpServer | HttpServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/** Starts the ISO 8583 TCP simulator and HTTP admin API. Use port 0 in tests for random ephemeral ports. */
export async function startIso8583Simulator(options: SimulatorOptions): Promise<RunningSimulator> {
  const { spec } = options;
  const host = options.host ?? '127.0.0.1';
  const requestedTcpPort = options.tcpPort ?? 0;
  const requestedAdminPort = options.adminPort ?? 0;

  const stubs: StoredStub[] = [];
  const journal: JournalEntry[] = [];
  const sockets = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const findMatchingStub = (message: Iso8583Message): StoredStub | undefined => {
    for (let i = stubs.length - 1; i >= 0; i--) {
      if (stubMatches(stubs[i], message)) return stubs[i];
    }
    return undefined;
  };

  const handleFrame = (frame: Buffer, socket: Socket, connection: string): void => {
    const id = randomUUID();
    const receivedAt = new Date().toISOString();

    let message: Iso8583Message;
    try {
      message = decode(spec, frame);
    } catch (error) {
      journal.push({
        id,
        connection,
        receivedAt,
        message: null,
        stubId: null,
        answer: null,
        error: { kind: 'decode', reason: error instanceof Error ? error.message : String(error) },
      });
      return;
    }

    // Hold every incoming request to the specification BEFORE stub matching: never answer a spec-breaking request.
    const reqErrors = requestViolations(spec, message);
    if (reqErrors.length > 0) {
      journal.push({
        id,
        connection,
        receivedAt,
        message: mask(spec, message),
        stubId: null,
        answer: null,
        error: { kind: 'request-violation', reasons: reqErrors },
      });
      return;
    }

    const matched = findMatchingStub(message);
    if (!matched) {
      journal.push({ id, connection, receivedAt, message, stubId: null, answer: null, error: null });
      return;
    }

    if (matched.noAnswer || !matched.answer) {
      journal.push({ id, connection, receivedAt, message, stubId: matched.id, answer: null, error: null });
      return;
    }

    const built = buildStubAnswer(spec, message, matched.answer.fields);
    if (!built.answer) {
      journal.push({
        id,
        connection,
        receivedAt,
        message,
        stubId: matched.id,
        answer: null,
        error: { kind: 'answer-not-built', reasons: built.violations },
      });
      return;
    }

    let wire: Buffer;
    try {
      wire = encode(spec, built.answer);
    } catch (error) {
      journal.push({
        id,
        connection,
        receivedAt,
        message,
        stubId: matched.id,
        answer: null,
        error: { kind: 'answer-not-built', reasons: [error instanceof Error ? error.message : String(error)] },
      });
      return;
    }

    // Record answer only after socket.write completes without error; failed/skipped writes record `answer-not-sent`.
    const entry: JournalEntry = {
      id,
      connection,
      receivedAt,
      message,
      stubId: matched.id,
      answer: null,
      error: null,
    };
    journal.push(entry);

    const builtAnswer = built.answer;
    const writeAnswer = () => {
      if (socket.destroyed || !socket.writable) {
        entry.error = { kind: 'answer-not-sent', reason: 'client socket closed before answer could be written' };
        return;
      }
      socket.write(wire, (err) => {
        if (err) {
          entry.error = { kind: 'answer-not-sent', reason: err.message };
        } else {
          entry.answer = builtAnswer;
        }
      });
    };

    if (matched.delayMs && matched.delayMs > 0) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        writeAnswer();
      }, matched.delayMs);
      timers.add(timer);
    } else {
      writeAnswer();
    }
  };

  const tcpServer = createNetServer((socket) => {
    const connection = randomUUID();
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {
      // Peer resets are expected under timeout/fault tests; keep the server running.
    });

    void (async () => {
      try {
        for await (const frame of readFrames(spec, socket)) {
          handleFrame(frame, socket, connection);
        }
      } catch (error) {
        journal.push({
          id: randomUUID(),
          connection,
          receivedAt: new Date().toISOString(),
          message: null,
          stubId: null,
          answer: null,
          error: { kind: 'decode', reason: error instanceof Error ? error.message : String(error) },
        });
        socket.destroy();
      }
    })();
  });

  const adminServer = createHttpServer((req, res) => {
    void (async () => {
      try {
        const method = req.method ?? 'GET';
        const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;

        if (method === 'GET' && pathname === '/__admin/health') {
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'POST' && pathname === '/__admin/stubs') {
          const parsed = await readJsonBody(req);
          if (!parsed.ok) {
            sendJson(res, parsed.status, { error: parsed.error });
            return;
          }
          const violations = iso8583StubViolations(spec, parsed.value);
          if (violations.length > 0) {
            sendJson(res, 422, { error: violations.join('; '), violations });
            return;
          }
          const body = parsed.value as Iso8583StubRequest;
          const id = randomUUID();
          const stored: StoredStub = {
            id,
            mti: body.mti,
            match: normalizeFields(body.match),
            ...(body.answer ? { answer: { fields: normalizeFields(body.answer.fields) } } : {}),
            ...(body.delayMs !== undefined ? { delayMs: body.delayMs } : {}),
            noAnswer: body.noAnswer === true,
          };
          stubs.push(stored);
          sendJson(res, 201, { id });
          return;
        }

        const deleteStubMatch = /^\/__admin\/stubs\/([^/]+)$/.exec(pathname);
        if (method === 'DELETE' && deleteStubMatch) {
          const id = decodeURIComponent(deleteStubMatch[1]);
          const idx = stubs.findIndex((s) => s.id === id);
          if (idx === -1) {
            sendJson(res, 404, { error: `stub "${id}" not found` });
            return;
          }
          stubs.splice(idx, 1);
          sendJson(res, 200, { deleted: true });
          return;
        }

        if (method === 'GET' && pathname === '/__admin/requests') {
          sendJson(res, 200, { requests: journal });
          return;
        }

        if (method === 'DELETE' && pathname === '/__admin/requests') {
          journal.length = 0;
          sendJson(res, 200, { cleared: true });
          return;
        }

        sendJson(res, 404, { error: `unknown endpoint ${method} ${pathname}` });
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    })();
  });

  const tcpPort = await listenServer(tcpServer, requestedTcpPort, host);
  let adminPort: number;
  try {
    adminPort = await listenServer(adminServer, requestedAdminPort, host);
  } catch (error) {
    await closeServer(tcpServer);
    throw error;
  }

  return {
    host,
    tcpPort,
    adminPort,
    adminUrl: `http://${host}:${adminPort}`,
    async close(): Promise<void> {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      adminServer.closeAllConnections();
      await Promise.all([closeServer(tcpServer), closeServer(adminServer)]);
    },
  };
}
