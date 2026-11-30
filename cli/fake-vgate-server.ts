/**
 * An in-process stand-in for the vgate server's runner API (apps/server/openapi.yaml: /runners/enroll,
 * /runners/self, /bundles, blobs, complete), for the tests of `vgate runner` and `vgate push`. It verifies what the
 * real server must verify, with the real code: the manifest's signature (verifyEvidenceSignature, Ed25519 only),
 * validateManifest, the runner's project, every blob's SHA-256, and each document's own verdict against the
 * manifest's outcome. Test-only; not part of the CLI.
 */
import { createHash, randomUUID, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { canonicalJson, verifyEvidenceSignature, type SignedEnvelope } from '../packages/verification/signing.ts';
import { outcomeOf, validateManifest, type BundleManifest } from '../packages/schema/bundle.ts';

export interface FakeRunner {
  id: string;
  name: string;
  keyId: string;
  project: string;
  publicKey: string;
  revoked: boolean;
}

export interface FakeBundle {
  manifest: BundleManifest;
  envelope: SignedEnvelope<BundleManifest>;
  state: 'pending' | 'complete';
  runId: string | null;
}

/** An agent job (apps/server/openapi.yaml, tag agents) as the fake queue holds it. */
export interface FakeJob {
  id: string;
  project: string;
  kind: 'verify-pr' | 'reproduce-bug';
  input: Record<string, unknown>;
  budget: { maxUsd: number; maxMinutes: number };
  repo: string | null;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  /** The runner key that claimed it. */
  claimedBy?: string;
  /** What the runner said when it claimed it. */
  agent?: Record<string, unknown>;
  heartbeats: Array<Record<string, unknown>>;
  finish?: Record<string, unknown>;
  /** The answer to the next heartbeats (default: continue). */
  stop?: string;
}

/** A canned answer for the next request(s) that match; `drop` closes the socket without an answer. */
export interface Fault {
  method: string;
  /** A substring of the path. */
  path: string;
  status?: number;
  body?: unknown;
  drop?: boolean;
  /** How many matching requests it answers (default 1). */
  times?: number;
}

export interface FakeServer {
  url: string;
  tokens: Map<string, string>;
  runners: Map<string, FakeRunner>;
  bundles: Map<string, FakeBundle>;
  blobs: Map<string, Buffer>;
  /** Every request, in order. */
  log: Array<{ method: string; path: string; status: number }>;
  /** How many times each blob was PUT. */
  puts: Map<string, number>;
  faults: Fault[];
  /** Why the last refused request was refused (for assertions). */
  refusals: string[];
  /** The agent job queue, oldest first. */
  jobs: FakeJob[];
  /** Every claim's body, in order. */
  claims: Array<Record<string, unknown>>;
  /** Queues a job; returns it. */
  queueJob: (job: Partial<FakeJob> & Pick<FakeJob, 'kind' | 'input' | 'project'>) => FakeJob;
  close: () => Promise<void>;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function startFakeServer(): Promise<FakeServer> {
  const state = {
    tokens: new Map<string, string>(),
    runners: new Map<string, FakeRunner>(),
    bundles: new Map<string, FakeBundle>(),
    blobs: new Map<string, Buffer>(),
    log: [] as FakeServer['log'],
    puts: new Map<string, number>(),
    faults: [] as Fault[],
    refusals: [] as string[],
    jobs: [] as FakeJob[],
    claims: [] as Array<Record<string, unknown>>,
  };

  /**
   * A runner's signed request (claim, heartbeat, finish): as POST /bundles, the signature covers
   * `POST <path> <date> <body sha256>`, and the body must hash to X-Vgate-Content-SHA256. The runner, or undefined.
   */
  const signedRunner = (req: IncomingMessage, path: string, raw: Buffer): FakeRunner | string => {
    const keyId = String(req.headers['x-vgate-runner'] ?? '');
    const date = String(req.headers['x-vgate-date'] ?? '');
    const bodySha = String(req.headers['x-vgate-content-sha256'] ?? '').toLowerCase();
    const signature = String(req.headers['x-vgate-runner-signature'] ?? '');
    const runner = state.runners.get(keyId);
    if (!runner || runner.revoked) return 'unknown or revoked runner key';
    const at = Date.parse(date);
    if (Number.isNaN(at) || Math.abs(Date.now() - at) > 5 * 60_000) return 'X-Vgate-Date is missing or off';
    if (createHash('sha256').update(raw).digest('hex') !== bodySha)
      return 'the body does not hash to X-Vgate-Content-SHA256';
    let ok: boolean;
    try {
      ok = verify(
        null,
        Buffer.from(`POST ${path} ${date} ${bodySha}`, 'utf8'),
        runner.publicKey,
        Buffer.from(signature, 'base64'),
      );
    } catch {
      ok = false;
    }
    return ok ? runner : 'X-Vgate-Runner-Signature does not verify';
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET';
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const send = (status: number, body?: unknown) => {
      state.log.push({ method, path, status });
      if (body === undefined) {
        res.writeHead(status);
        res.end();
        return;
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const refuse = (status: number, error: string, message: string, details?: string[]) => {
      state.refusals.push(message);
      send(status, { error, message, ...(details ? { details } : {}) });
    };

    const fault = state.faults.find((f) => f.method === method && path.includes(f.path));
    if (fault) {
      fault.times = (fault.times ?? 1) - 1;
      if (fault.times <= 0) state.faults.splice(state.faults.indexOf(fault), 1);
      await readBody(req);
      if (fault.drop) {
        state.log.push({ method, path, status: 0 });
        req.socket.destroy();
        return;
      }
      return send(fault.status ?? 500, fault.body ?? { error: 'internal', message: 'injected fault' });
    }

    if (method === 'POST' && path === '/api/v1/runners/enroll') {
      const body = JSON.parse((await readBody(req)).toString('utf8')) as Record<string, string>;
      const project = state.tokens.get(body.token);
      if (!project) return refuse(401, 'unauthorized', 'the enrolment token is unknown, used or expired');
      state.tokens.delete(body.token);
      if (!body.publicKey?.includes('BEGIN PUBLIC KEY')) return refuse(400, 'bad_request', 'publicKey must be PEM');
      const runner: FakeRunner = {
        id: randomUUID(),
        name: body.name,
        keyId: `runner-${randomUUID().slice(0, 8)}`,
        project,
        publicKey: body.publicKey,
        revoked: false,
      };
      state.runners.set(runner.keyId, runner);
      return send(201, { runnerId: runner.id, keyId: runner.keyId, project });
    }

    if (method === 'POST' && path === '/api/v1/runners/jobs/claim') {
      const raw = await readBody(req);
      const runner = signedRunner(req, path, raw);
      if (typeof runner === 'string') return refuse(401, 'unauthorized', runner);
      const body = JSON.parse(raw.toString('utf8')) as { kinds?: string[]; agent?: Record<string, unknown> };
      state.claims.push(body);
      if (!Array.isArray(body.kinds) || body.kinds.length === 0 || typeof body.agent?.harness !== 'string')
        return refuse(400, 'bad_request', 'kinds and agent are required');
      if (body.agent.sandbox !== 'docker' && body.agent.sandbox !== 'unsafe-worktree')
        return refuse(400, 'bad_request', 'agent.sandbox must be docker or unsafe-worktree');
      const job = state.jobs.find(
        (j) => j.state === 'queued' && j.project === runner.project && body.kinds!.includes(j.kind),
      );
      if (!job) return send(204);
      job.state = 'running';
      job.claimedBy = runner.keyId;
      job.agent = body.agent;
      return send(200, {
        id: job.id,
        project: job.project,
        kind: job.kind,
        state: job.state,
        input: job.input,
        budget: job.budget,
        attempts: 1,
        createdBy: { type: 'user', name: 'Ada' },
        createdAt: new Date().toISOString(),
        leaseSeconds: 120,
        repo: job.repo,
      });
    }

    const jobCall = /^\/api\/v1\/runners\/jobs\/([^/]+)\/(heartbeat|finish)$/.exec(path);
    if (method === 'POST' && jobCall) {
      const raw = await readBody(req);
      const runner = signedRunner(req, path, raw);
      if (typeof runner === 'string') return refuse(401, 'unauthorized', runner);
      const job = state.jobs.find((j) => j.id === jobCall[1]);
      if (!job || job.claimedBy !== runner.keyId) return refuse(404, 'not_found', 'no such job for this runner');
      const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (jobCall[2] === 'heartbeat') {
        if (job.state !== 'running') return refuse(409, 'conflict', `the job is ${job.state}`);
        job.heartbeats.push(body);
        return send(
          200,
          job.stop ? { continue: false, reason: job.stop, leaseSeconds: 0 } : { continue: true, leaseSeconds: 120 },
        );
      }
      if (job.state !== 'running') return refuse(409, 'conflict', `the job is ${job.state}`);
      // Rule 7: a finished job points at evidence that exists, is complete, came from this runner and names this job.
      for (const id of (body.bundleIds as string[] | undefined) ?? []) {
        const bundle = state.bundles.get(id);
        if (!bundle || bundle.state !== 'complete')
          return refuse(422, 'unprocessable', `bundle ${id} is not a complete bundle`);
        if (bundle.envelope.signature.keyId !== runner.keyId)
          return refuse(422, 'unprocessable', `bundle ${id} was not pushed by this runner`);
        if (bundle.manifest.job?.id !== job.id) return refuse(422, 'unprocessable', `bundle ${id} answers another job`);
      }
      job.finish = body;
      job.state = body.state === 'succeeded' ? 'succeeded' : 'failed';
      return send(200, { id: job.id, state: job.state });
    }

    if (method === 'GET' && path === '/api/v1/runners/self') {
      const keyId = String(req.headers['x-vgate-runner'] ?? '');
      const date = String(req.headers['x-vgate-date'] ?? '');
      const signature = String(req.headers['x-vgate-runner-signature'] ?? '');
      const runner = state.runners.get(keyId);
      if (!runner) return refuse(401, 'unauthorized', 'unknown runner key');
      if (Number.isNaN(Date.parse(date)) || Math.abs(Date.now() - Date.parse(date)) > 5 * 60_000)
        return refuse(401, 'unauthorized', 'X-Vgate-Date is missing or more than 5 minutes off');
      const ok = verify(
        null,
        Buffer.from(`GET /api/v1/runners/self ${date}`, 'utf8'),
        runner.publicKey,
        Buffer.from(signature, 'base64'),
      );
      if (!ok) return refuse(401, 'unauthorized', 'the request signature does not verify');
      return send(200, {
        id: runner.id,
        name: runner.name,
        keyId: runner.keyId,
        project: runner.project,
        enrolledAt: new Date().toISOString(),
        enrolledBy: 'Ada',
        lastSeenAt: null,
        revoked: runner.revoked,
        revokedAt: runner.revoked ? new Date().toISOString() : null,
      });
    }

    if (method === 'POST' && path === '/api/v1/bundles') {
      // As apps/server/src/routes/bundles.ts: the key, date and body hash are checked from the headers before the body
      // is read; then the body must hash to what was signed, and its envelope must name the same key.
      const keyId = String(req.headers['x-vgate-runner'] ?? '');
      const date = String(req.headers['x-vgate-date'] ?? '');
      const bodySha = String(req.headers['x-vgate-content-sha256'] ?? '').toLowerCase();
      const requestSignature = String(req.headers['x-vgate-runner-signature'] ?? '');
      const bundleRefused = (why: string) => refuse(401, 'unauthorized', `The bundle was refused: ${why}`);
      if (!keyId || !date || !bodySha || !requestSignature) {
        await readBody(req);
        return bundleRefused(
          'send X-Vgate-Runner, X-Vgate-Date, X-Vgate-Content-SHA256 and X-Vgate-Runner-Signature (see openapi.yaml).',
        );
      }
      const headerRunner = state.runners.get(keyId);
      const at = Date.parse(date);
      let headerOk: boolean;
      try {
        headerOk =
          headerRunner !== undefined &&
          /^[0-9a-f]{64}$/.test(bodySha) &&
          verify(
            null,
            Buffer.from(`POST /api/v1/bundles ${date} ${bodySha}`, 'utf8'),
            headerRunner.publicKey,
            Buffer.from(requestSignature, 'base64'),
          );
      } catch {
        headerOk = false;
      }
      if (
        !headerRunner ||
        headerRunner.revoked ||
        Number.isNaN(at) ||
        Math.abs(Date.now() - at) > 5 * 60_000 ||
        !headerOk
      ) {
        await readBody(req);
        return bundleRefused('X-Vgate-Runner-Signature does not verify.');
      }
      const raw = await readBody(req);
      if (createHash('sha256').update(raw).digest('hex') !== bodySha)
        return refuse(400, 'bad_request', 'The body does not hash to X-Vgate-Content-SHA256.');
      let envelope: SignedEnvelope<BundleManifest>;
      try {
        envelope = JSON.parse(raw.toString('utf8')) as SignedEnvelope<BundleManifest>;
      } catch {
        return refuse(400, 'bad_request', 'the body is not JSON');
      }
      if (envelope?.signature?.keyId !== keyId)
        return bundleRefused('the envelope names a different key than X-Vgate-Runner.');
      const runner = headerRunner;
      const check = verifyEvidenceSignature(envelope, { key: runner.publicKey, expectedAlgorithm: 'ed25519' });
      if (!check.ok) return refuse(401, 'unauthorized', check.reason ?? 'bad signature');
      const manifest = envelope.payload;
      const problems = validateManifest(manifest);
      if (problems.length > 0) return refuse(422, 'unprocessable', 'the manifest is not valid', problems);
      if (manifest.project !== runner.project)
        return refuse(403, 'forbidden', `this runner belongs to project ${runner.project}, not ${manifest.project}`);
      const known = state.bundles.get(manifest.id);
      if (known && canonicalJson(known.manifest) !== canonicalJson(manifest))
        return refuse(409, 'conflict', 'a different manifest already has this id');
      if (!known) state.bundles.set(manifest.id, { manifest, envelope, state: 'pending', runId: null });
      const bundle = state.bundles.get(manifest.id)!;
      const missing = [
        ...new Set(
          [...manifest.documents, ...manifest.artifacts].map((f) => f.sha256).filter((s) => !state.blobs.has(s)),
        ),
      ];
      return send(known ? 200 : 201, { bundleId: manifest.id, state: bundle.state, missing, runId: bundle.runId });
    }

    const blob = /^\/api\/v1\/bundles\/([^/]+)\/blobs\/([0-9a-f]{64})$/.exec(path);
    if (method === 'PUT' && blob) {
      const bundle = state.bundles.get(blob[1]);
      const body = await readBody(req);
      if (!bundle) return refuse(404, 'not_found', 'no such bundle');
      const files = [...bundle.manifest.documents, ...bundle.manifest.artifacts].filter((f) => f.sha256 === blob[2]);
      if (files.length === 0) return refuse(409, 'conflict', 'the manifest does not list this blob');
      if (Number(req.headers['content-length']) !== body.length)
        return refuse(400, 'bad_request', 'Content-Length does not match the body');
      if (createHash('sha256').update(body).digest('hex') !== blob[2])
        return refuse(400, 'bad_request', 'the bytes do not hash to the named sha256');
      if (files[0].size !== body.length) return refuse(400, 'bad_request', 'the size differs from the manifest');
      state.blobs.set(blob[2], body);
      state.puts.set(blob[2], (state.puts.get(blob[2]) ?? 0) + 1);
      return send(204);
    }

    const complete = /^\/api\/v1\/bundles\/([^/]+)\/complete$/.exec(path);
    if (method === 'POST' && complete) {
      await readBody(req);
      const bundle = state.bundles.get(complete[1]);
      if (!bundle) return refuse(404, 'not_found', 'no such bundle');
      const files = [...bundle.manifest.documents, ...bundle.manifest.artifacts];
      const missing = [...new Set(files.map((f) => f.sha256).filter((s) => !state.blobs.has(s)))];
      if (missing.length > 0) return refuse(422, 'unprocessable', `${missing.length} blobs are still missing`);
      // The cross-check: each document, unwrapped from its own signature envelope, must say what the manifest says.
      for (const doc of bundle.manifest.documents) {
        const raw = JSON.parse(state.blobs.get(doc.sha256)!.toString('utf8')) as Record<string, unknown>;
        const payload = (raw.signature && raw.payload ? raw.payload : raw) as Record<string, unknown>;
        if (payload.schema !== doc.schema) return refuse(422, 'unprocessable', `${doc.path}: schema differs`);
        const word = String(payload.verdict ?? payload.decision);
        // An agent runner's documents: the outcome follows the document's fields, not its word (docs/agents.md).
        if (bundle.manifest.kind === 'verification' || bundle.manifest.kind === 'reproduction') {
          if (word !== bundle.manifest.verdict)
            return refuse(422, 'unprocessable', `${doc.path} says ${word}, the manifest ${bundle.manifest.verdict}`);
          continue;
        }
        if (word !== bundle.manifest.verdict || outcomeOf(word) !== bundle.manifest.outcome)
          return refuse(422, 'unprocessable', `${doc.path} says ${word}, the manifest ${bundle.manifest.verdict}`);
      }
      bundle.state = 'complete';
      bundle.runId ??= randomUUID();
      return send(200, { bundleId: complete[1], state: 'complete', missing: [], runId: bundle.runId });
    }

    return refuse(404, 'not_found', `no route ${method} ${path}`);
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal', message: String(error) }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  const queueJob: FakeServer['queueJob'] = (job) => {
    const full: FakeJob = {
      id: randomUUID(),
      budget: { maxUsd: 5, maxMinutes: 10 },
      repo: null,
      state: 'queued',
      heartbeats: [],
      ...job,
    };
    state.jobs.push(full);
    return full;
  };
  return {
    url: `http://127.0.0.1:${port}`,
    ...state,
    queueJob,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
