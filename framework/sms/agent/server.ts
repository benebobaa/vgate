/**
 * The SIM agent's HTTP API (docs/otp.md). JSON over plain HTTP, on 127.0.0.1:8737 unless told otherwise: the operator
 * who exposes it beyond the host puts their own TLS proxy in front.
 *
 *   GET    /health                            { ok, sims, ready, leased }
 *   GET    /sims                              { sims: [{ number, leased, ready }] }       (no message content)
 *   POST   /leases   { number?, ttlSeconds }  201 { id, number, expiresAt } | 409 none is free
 *   GET    /leases/{id}/messages?since=&afterSeq=&sync=1   { messages: [{ id, seq, to, from, text, receivedAt }], lastSeq }
 *          sync=1 reads the modem once more before answering
 *   DELETE /leases/{id}                       204
 *
 * Every request, whatever its path, needs `Authorization: Bearer <token>`; a missing or wrong token gets 401 and the
 * same empty answer either way. The token is compared in constant time (both sides hashed, then timingSafeEqual).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentError, type SimAgent } from './agent.ts';

export const MIN_TOKEN_LENGTH = 32;
const MAX_BODY_BYTES = 4 * 1024;

export interface AgentServerOptions {
  agent: SimAgent;
  token: string;
  host?: string;
  port?: number;
}

export interface RunningAgentServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

/** Constant-time token check: equal-length digests, so the comparison never depends on where the strings differ. */
export function tokenMatches(presented: string | undefined, token: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(presented ?? ''), digest(token)) && presented !== undefined;
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer (.+)$/.exec(header) : null;
  return match ? match[1] : undefined;
}

function send(res: ServerResponse, status: number, payload?: unknown): void {
  if (payload === undefined) {
    res.writeHead(status, { 'Content-Length': 0 });
    res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body, 'utf8') });
  res.end(body);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new AgentError(400, 'the body is too large');
    chunks.push(buf);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AgentError(400, 'the body is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new AgentError(400, 'the body must be a JSON object');
  return parsed as Record<string, unknown>;
}

export async function startAgentServer(options: AgentServerOptions): Promise<RunningAgentServer> {
  if (options.token.length < MIN_TOKEN_LENGTH)
    throw new Error(`the agent token must be at least ${MIN_TOKEN_LENGTH} characters`);
  const { agent, token } = options;
  const host = options.host ?? '127.0.0.1';

  const server: Server = createServer((req, res) => {
    void (async () => {
      // Before anything else, for every path: nothing about the agent is told to a caller without the token.
      if (!tokenMatches(bearer(req), token)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        send(res, 401, { error: 'unauthorized' });
        return;
      }
      try {
        const method = req.method ?? 'GET';
        const url = new URL(req.url ?? '/', 'http://agent.invalid');
        const path = url.pathname;
        if (method === 'GET' && path === '/health') {
          send(res, 200, { ok: true, ...agent.health() });
          return;
        }
        if (method === 'GET' && path === '/sims') {
          send(res, 200, { sims: agent.status() });
          return;
        }
        if (method === 'POST' && path === '/leases') {
          const body = await readJson(req);
          const extra = Object.keys(body).filter((key) => key !== 'number' && key !== 'ttlSeconds');
          if (extra.length > 0) throw new AgentError(400, `unknown field(s): ${extra.join(', ')}`);
          if (body.ttlSeconds === undefined) throw new AgentError(400, 'ttlSeconds is required');
          if (typeof body.ttlSeconds !== 'number') throw new AgentError(400, 'ttlSeconds must be a number');
          if (body.number !== undefined && typeof body.number !== 'string')
            throw new AgentError(400, 'number must be a string');
          send(res, 201, await agent.lease({ number: body.number, ttlSeconds: body.ttlSeconds }));
          return;
        }
        const messages = /^\/leases\/([0-9a-f]{32})\/messages$/.exec(path);
        if (method === 'GET' && messages) {
          const after = url.searchParams.get('afterSeq');
          if (after !== null && !/^\d{1,16}$/.test(after))
            throw new AgentError(400, 'afterSeq must be a non-negative integer');
          const query = {
            since: url.searchParams.get('since') ?? undefined,
            afterSeq: after === null ? undefined : Number(after),
          };
          const sync = url.searchParams.get('sync');
          if (sync !== null && sync !== '1') throw new AgentError(400, 'sync must be 1');
          send(
            res,
            200,
            sync === null ? agent.messages(messages[1], query) : await agent.messagesNow(messages[1], query),
          );
          return;
        }
        const lease = /^\/leases\/([0-9a-f]{32})$/.exec(path);
        if (method === 'DELETE' && lease) {
          agent.release(lease[1]);
          send(res, 204);
          return;
        }
        send(res, 404, { error: 'not found' });
      } catch (error) {
        if (error instanceof AgentError) send(res, error.status, { error: error.message });
        else send(res, 500, { error: 'internal error' });
      }
    })();
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 8737, host, () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  return {
    host,
    port,
    url: `http://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
