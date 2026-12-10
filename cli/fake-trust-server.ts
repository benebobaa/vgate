/**
 * An in-process stand-in for the parts of the vgate server that `vgate audit`, `vgate evidence` and `vgate receipt` read
 * (apps/server/openapi.yaml: /audit/head, /audit/entries, /audit/anchors, /runs/{id}/bundle, /runs/{id}/files/{sha256},
 * /projects/{slug}/runner-keys, /projects/{slug}/changes/{id}/receipt). It keeps a real hash chain built with the same
 * `entryHash` as the server and the CLI, so a test edits, removes or truncates entries and the checks see exactly what
 * they would see. Test-only; not part of the CLI.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { entryHash, GENESIS, type ChainActor, type ChainEntry } from '../packages/verification/audit-chain.ts';

export const AUDIT_TOKEN = `vga_${'A'.repeat(43)}`;
export const READ_TOKEN = `vgr_${'R'.repeat(43)}`;

export interface FakeRun {
  /** What GET /runs/{id}/bundle answers (without the run id, which the key supplies). */
  bundle: Record<string, unknown>;
  files: Map<string, Buffer>;
}

export interface FakeKey {
  keyId: string;
  algorithm: 'ed25519';
  publicKey: string;
  runner: string;
  ci: boolean;
  notBefore: string;
  notAfter: string | null;
  revokedAt: string | null;
}

export interface TrustServer {
  url: string;
  close(): Promise<void>;
  /** The chain the server serves; tests mutate it. */
  chain: ChainEntry[];
  /** What GET /audit/head answers, when it should differ from the chain's end. */
  headOverride?: { seq: number; hash: string };
  /** Anchors reported with POST /audit/anchors, and the status to answer with. */
  reported: Array<Record<string, unknown>>;
  reportStatus: number;
  runs: Map<string, FakeRun>;
  keys: Map<string, FakeKey[]>;
  receipts: Map<string, unknown>;
  /** Every request: `METHOD path?query`. */
  requests: string[];
  /** Appends an entry made the way the server makes them. */
  append(action: string, details?: Record<string, unknown>, actor?: ChainActor, target?: string): ChainEntry;
  /** Rebuilds links and hashes of the whole chain, as a server that rewrote its log would. */
  rehash(): void;
}

export async function startTrustServer(entries = 0): Promise<TrustServer> {
  const state: TrustServer = {
    url: '',
    close: () => Promise.resolve(),
    chain: [],
    reported: [],
    reportStatus: 201,
    runs: new Map(),
    keys: new Map(),
    receipts: new Map(),
    requests: [],
    append(action, details = {}, actor = { type: 'system' }, target = 'test:x') {
      const last = state.chain.at(-1);
      const fields = {
        seq: (last?.seq ?? 0) + 1,
        at: new Date(Date.UTC(2026, 11, 1, 0, 0, (last?.seq ?? 0) + 1)).toISOString(),
        projectId: null,
        actor,
        action,
        target,
        details,
      };
      const prevHash = last?.hash ?? GENESIS;
      const entry: ChainEntry = { ...fields, prevHash, hash: entryHash(prevHash, fields) };
      state.chain.push(entry);
      return entry;
    },
    rehash() {
      let prev = GENESIS;
      state.chain = state.chain.map((e) => {
        const next = { ...e, prevHash: prev, hash: entryHash(prev, e) };
        prev = next.hash;
        return next;
      });
    },
  };
  for (let i = 0; i < entries; i++) state.append('user.updated', { n: i });

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const refuse = (res: ServerResponse, status: number, message: string) =>
    json(res, status, { error: status === 401 ? 'unauthorized' : 'error', message });
  const bearer = (req: IncomingMessage) => /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    state.requests.push(`${req.method} ${url.pathname}${url.search}`);
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const token = bearer(req);
    const audit = path.startsWith('/audit/');
    if (audit ? token !== AUDIT_TOKEN : token !== READ_TOKEN) return refuse(res, 401, 'The token is not valid.');

    if (req.method === 'GET' && path === '/audit/head') {
      const last = state.chain.at(-1);
      return json(res, 200, state.headOverride ?? { seq: last?.seq ?? 0, hash: last?.hash ?? GENESIS });
    }
    if (req.method === 'GET' && path === '/audit/entries') {
      const after = Number(url.searchParams.get('after') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 1000);
      const rest = state.chain.filter((e) => e.seq > after);
      const items = rest.slice(0, limit);
      const last = state.chain.at(-1);
      return json(res, 200, {
        items,
        head: { seq: last?.seq ?? 0, hash: last?.hash ?? GENESIS },
        done: items.length === rest.length,
      });
    }
    if (req.method === 'POST' && path === '/audit/anchors') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        if (state.reportStatus >= 400) return refuse(res, state.reportStatus, `refused with ${AUDIT_TOKEN}`);
        state.reported.push(body);
        json(res, state.reportStatus, { id: 'anchor-1', ...body });
      });
      return;
    }
    const run = /^\/runs\/([0-9a-f-]{36})(?:\/(bundle)|\/files\/([0-9a-f]{64}))?$/.exec(path);
    if (req.method === 'GET' && run) {
      const found = state.runs.get(run[1]);
      if (!found) return refuse(res, 404, 'No such run.');
      if (run[2]) return json(res, 200, { runId: run[1], ...found.bundle });
      if (run[3]) {
        const bytes = found.files.get(run[3]);
        if (!bytes) return refuse(res, 404, 'No such file.');
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(bytes);
      }
    }
    const keys = /^\/projects\/([^/]+)\/runner-keys$/.exec(path);
    if (req.method === 'GET' && keys) {
      const wanted = url.searchParams.get('keyId');
      return json(res, 200, {
        items: (state.keys.get(keys[1]) ?? []).filter((k) => wanted === null || k.keyId === wanted),
      });
    }
    const receipt = /^\/projects\/([^/]+)\/changes\/([^/]+)\/receipt$/.exec(path);
    if (req.method === 'GET' && receipt) {
      const found = state.receipts.get(`${receipt[1]}/${receipt[2]}`);
      return found ? json(res, 200, found) : refuse(res, 404, 'No such change.');
    }
    return refuse(res, 404, 'No such route.');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () =>
    new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    });
  return state;
}
