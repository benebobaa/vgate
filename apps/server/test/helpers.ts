/**
 * Test harness: a real server on a random port, against a fresh database in the test Postgres (test/preload.ts),
 * with blobs in a temp directory. Invented example data only.
 */
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';
import { canonicalJson, signEvidence } from '../../../packages/verification/signing.ts';
import type { BundleManifest } from '../../../packages/schema/bundle.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { createPool, type Db } from '../src/db.ts';
import type { JsonFetcher } from '../src/ci-oidc.ts';
import { startServer, type RunningServer } from '../src/server.ts';

export const PASSWORD = 'correct horse battery staple';
export const TEMPORARY_PASSWORD = 'temporary password from an admin';

function adminUrl(): string {
  const url = process.env.VGATE_TEST_DATABASE_URL;
  if (!url) throw new Error('VGATE_TEST_DATABASE_URL is not set: run the tests with `bun test` (test/preload.ts)');
  return url;
}

export interface TestServer extends RunningServer {
  sql: Db;
  dbUrl: string;
  storageDir: string;
  config: Config;
  stop(): Promise<void>;
}

/** A server with its own database. `env` overrides configuration (e.g. VGATE_ALLOW_PRIVATE_WEBHOOKS). */
export async function startTestServer(
  env: Record<string, string> = {},
  options: { ciJsonFetcher?: JsonFetcher } = {},
): Promise<TestServer> {
  const name = `vgate_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await adminQuery(`CREATE DATABASE ${name}`);
  const dbUrl = new URL(adminUrl());
  dbUrl.pathname = `/${name}`;
  const storageDir = await mkdtemp(join(tmpdir(), 'vgate-server-test-'));
  const config = loadConfig({
    VGATE_DATABASE_URL: dbUrl.toString(),
    PORT: '0',
    VGATE_PUBLIC_URL: 'http://vgate.test',
    VGATE_STORAGE: 'fs',
    VGATE_STORAGE_DIR: storageDir,
    ...env,
  });
  const server = await startServer(config, {
    workers: false,
    hostname: '127.0.0.1',
    ciJsonFetcher: options.ciJsonFetcher,
  });
  const sql = createPool(dbUrl.toString(), 4);
  return {
    ...server,
    sql,
    dbUrl: dbUrl.toString(),
    storageDir,
    config,
    async stop() {
      await server.close();
      await sql.end();
      await rm(storageDir, { recursive: true, force: true });
      await adminQuery(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    },
  };
}

/** Runs one statement on the test cluster's admin database. */
export async function adminQuery(text: string): Promise<void> {
  const sql = new SQL({ url: adminUrl(), max: 1 });
  try {
    await sql.unsafe(text);
  } finally {
    await sql.close();
  }
}

export interface Reply<T = any> {
  status: number;
  headers: Headers;
  body: T;
  text: string;
}

/** A browser-like client: keeps the session cookie and sends the CSRF token on mutations. */
export class Client {
  cookie = '';
  csrf = '';
  constructor(readonly base: string) {}

  async request<T = any>(
    method: string,
    path: string,
    options: { json?: unknown; body?: BodyInit | Buffer; headers?: Record<string, string>; csrf?: boolean } = {},
  ): Promise<Reply<T>> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (this.cookie) headers.cookie = this.cookie;
    if (options.csrf !== false && this.csrf && !['GET', 'HEAD'].includes(method)) headers['x-vgate-csrf'] = this.csrf;
    let body = options.body;
    if (options.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.json);
    }
    const res = await fetch(`${this.base}/api/v1${path}`, {
      method,
      headers,
      body: body as BodyInit,
      redirect: 'manual',
    });
    for (const set of res.headers.getSetCookie()) {
      const [pair] = set.split(';');
      const [name, value] = pair.split('=');
      if (name === 'vgate_session' || name === '__Host-vgate_session') this.cookie = value ? `${name}=${value}` : '';
    }
    const text = await res.text();
    let parsed: unknown = text;
    if ((res.headers.get('content-type') ?? '').includes('application/json') && text) parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && 'csrfToken' in parsed)
      this.csrf = (parsed as { csrfToken: string }).csrfToken;
    return { status: res.status, headers: res.headers, body: parsed as T, text };
  }
  get = <T = any>(path: string, headers?: Record<string, string>) => this.request<T>('GET', path, { headers });
  post = <T = any>(path: string, json?: unknown) => this.request<T>('POST', path, { json });
  put = <T = any>(path: string, json?: unknown) => this.request<T>('PUT', path, { json });
  patch = <T = any>(path: string, json?: unknown) => this.request<T>('PATCH', path, { json });
  del = <T = any>(path: string) => this.request<T>('DELETE', path);

  async login(email: string, password = PASSWORD): Promise<Reply> {
    return this.post('/auth/login', { email, password });
  }

  /** POST /bundles as a runner sends it: the body's hash and the date signed in headers (bundleHeaders). */
  async pushBundle(
    envelope: unknown,
    signer: Pick<Runner, 'keyId' | 'privateKey'>,
    options: { date?: string; tamperBody?: (body: string) => string; headers?: Record<string, string> } = {},
  ): Promise<Reply> {
    const body = JSON.stringify(envelope);
    const headers = { ...bundleHeaders(signer, body, options.date), ...(options.headers ?? {}) };
    return this.request('POST', '/bundles', {
      body: options.tamperBody ? options.tamperBody(body) : body,
      headers: { 'content-type': 'application/json', ...headers },
    });
  }
}

export function assertStatus(reply: Reply, status: number): void {
  if (reply.status !== status)
    throw new Error(
      `expected ${status}, got ${reply.status}: ${typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)}`,
    );
}

/** An instance with an admin signed in, a project `shop`, and helpers to add people to it. */
export interface World {
  server: TestServer;
  admin: Client;
  adminId: string;
  slug: string;
  /** Creates a user with a password and, with a role, makes them a member of `shop`. Returns a signed-in client. */
  person(
    role: 'admin' | 'qa_lead' | 'engineer' | 'stakeholder' | 'auditor' | null,
    options?: { instanceAdmin?: boolean },
  ): Promise<{ client: Client; id: string; email: string }>;
}

let counter = 0;

export async function world(
  env: Record<string, string> = {},
  options: { ciJsonFetcher?: JsonFetcher } = {},
): Promise<World> {
  const server = await startTestServer(env, options);
  const admin = new Client(server.url);
  const setup = await admin.post('/auth/setup', { email: 'ayu@example.test', name: 'Ayu Admin', password: PASSWORD });
  assertStatus(setup, 201);
  const slug = 'shop';
  assertStatus(await admin.post('/projects', { slug, name: 'Example Shop' }), 201);
  return {
    server,
    admin,
    adminId: setup.body.user.id,
    slug,
    async person(role, options = {}) {
      const email = `person${++counter}-${randomUUID().slice(0, 6)}@example.test`;
      const created = await admin.post('/users', {
        email,
        name: `Person ${counter}`,
        password: TEMPORARY_PASSWORD,
        role: options.instanceAdmin ? 'admin' : 'member',
      });
      assertStatus(created, 201);
      if (role) assertStatus(await admin.put(`/projects/${slug}/members/${created.body.id}`, { role }), 200);
      const client = new Client(server.url);
      assertStatus(await client.login(email, TEMPORARY_PASSWORD), 200);
      // An admin-set password is temporary: choose one's own first.
      assertStatus(
        await client.post('/auth/password', { currentPassword: TEMPORARY_PASSWORD, newPassword: PASSWORD }),
        204,
      );
      return { client, id: created.body.id, email };
    },
  };
}

export interface Runner {
  keyId: string;
  runnerId: string;
  privateKey: string;
  publicKey: string;
}

export function keyPair(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

export async function enrollRunner(w: World, slug = w.slug, name = 'ci-runner'): Promise<Runner> {
  const token = await w.admin.post(`/projects/${slug}/enrollment-tokens`, {});
  assertStatus(token, 201);
  const keys = keyPair();
  const anon = new Client(w.server.url);
  const enrolled = await anon.post('/runners/enroll', { token: token.body.token, name, publicKey: keys.publicKey });
  assertStatus(enrolled, 201);
  return { keyId: enrolled.body.keyId, runnerId: enrolled.body.runnerId, ...keys };
}

export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

export interface FileSpec {
  path: string;
  bytes: Buffer;
  mediaType: string;
  role: 'document' | 'artifact';
  schema?: string;
  kind?: string;
}

export function doc(path: string, value: unknown, schema = 'vgate.verdict/1'): FileSpec {
  return { path, bytes: Buffer.from(JSON.stringify(value)), mediaType: 'application/json', role: 'document', schema };
}

export function artifact(path: string, bytes: Buffer | string, mediaType: string, kind = 'screenshot'): FileSpec {
  return { path, bytes: Buffer.from(bytes), mediaType, role: 'artifact', kind };
}

/** A 1x1 PNG. */
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

export function manifest(slug: string, files: FileSpec[], overrides: Partial<BundleManifest> = {}): BundleManifest {
  return {
    schema: 'vgate.bundle/1',
    id: randomUUID(),
    project: slug,
    service: 'example-orders',
    stage: 'pr',
    kind: 'gate',
    title: 'gate example-orders/local',
    outcome: 'passed',
    verdict: 'pass',
    summary: 'PASS example-orders: 12 tests',
    commit: { sha: 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0', branch: 'feature/orders', dirty: false },
    pullRequest: { number: 42, url: 'https://git.example.test/shop/pull/42' },
    ci: { provider: 'github', runUrl: 'https://ci.example.test/runs/1' },
    startedAt: '2026-11-28T10:00:00.000Z',
    finishedAt: '2026-11-28T10:05:00.000Z',
    vgateVersion: '0.1.1',
    documents: files
      .filter((f) => f.role === 'document')
      .map((f) => ({
        path: f.path,
        sha256: sha256(f.bytes),
        size: f.bytes.length,
        mediaType: f.mediaType,
        schema: f.schema!,
      })),
    artifacts: files
      .filter((f) => f.role === 'artifact')
      .map((f) => ({
        path: f.path,
        sha256: sha256(f.bytes),
        size: f.bytes.length,
        mediaType: f.mediaType,
        kind: (f.kind ?? 'other') as never,
      })),
    ...overrides,
  };
}

export function signManifest<T>(m: T, runner: Pick<Runner, 'privateKey' | 'keyId'>) {
  return signEvidence(m, { algorithm: 'ed25519', key: runner.privateKey, keyId: runner.keyId });
}

/** Uploads every blob and completes; returns the run id. */
export async function uploadAndComplete(client: Client, m: BundleManifest, files: FileSpec[]): Promise<string> {
  for (const f of files) {
    const res = await client.request('PUT', `/bundles/${m.id}/blobs/${sha256(f.bytes)}`, {
      body: f.bytes,
      headers: { 'content-type': 'application/octet-stream' },
    });
    assertStatus(res, 204);
  }
  const done = await client.post(`/bundles/${m.id}/complete`);
  assertStatus(done, 200);
  return done.body.runId;
}

/** The whole runner protocol: sign, POST, PUT blobs, complete. */
export async function push(w: World, runner: Runner, files: FileSpec[], overrides: Partial<BundleManifest> = {}) {
  const m = manifest(w.slug, files, overrides);
  const anon = new Client(w.server.url);
  const created = await anon.pushBundle(signManifest(m, runner), runner);
  assertStatus(created, 201);
  const runId = await uploadAndComplete(anon, m, files);
  return { manifest: m, runId };
}

/** Signs `GET /api/v1/runners/self <date>` for the runner self-check. */
export function selfCheckHeaders(runner: Runner, date = new Date().toUTCString()): Record<string, string> {
  return {
    'x-vgate-runner': runner.keyId,
    'x-vgate-date': date,
    'x-vgate-runner-signature': sign(null, Buffer.from(`GET /api/v1/runners/self ${date}`), runner.privateKey).toString(
      'base64',
    ),
  };
}

export { canonicalJson };

/** The headers that authenticate POST /bundles: key id, date, body hash, and the signature over all three. */
export function bundleHeaders(
  signer: Pick<Runner, 'keyId' | 'privateKey'>,
  body: string,
  date = new Date().toUTCString(),
): Record<string, string> {
  const bodySha = sha256(body);
  return {
    'x-vgate-runner': signer.keyId,
    'x-vgate-date': date,
    'x-vgate-content-sha256': bodySha,
    'x-vgate-runner-signature': sign(
      null,
      Buffer.from(`POST /api/v1/bundles ${date} ${bodySha}`),
      signer.privateKey,
    ).toString('base64'),
  };
}

/** A runner's signed request to the agents API: like POST /bundles, `<METHOD> /api/v1<path> <date> <body sha256>`. */
export async function runnerRequest(
  w: World,
  signer: Pick<Runner, 'keyId' | 'privateKey'>,
  path: string,
  json: unknown,
  options: { date?: string; tamperBody?: (body: string) => string; method?: string } = {},
): Promise<Reply> {
  const method = options.method ?? 'POST';
  const body = JSON.stringify(json);
  const date = options.date ?? new Date().toUTCString();
  const bodySha = sha256(body);
  const headers = {
    'content-type': 'application/json',
    'x-vgate-runner': signer.keyId,
    'x-vgate-date': date,
    'x-vgate-content-sha256': bodySha,
    'x-vgate-runner-signature': sign(
      null,
      Buffer.from(`${method} /api/v1${path} ${date} ${bodySha}`),
      signer.privateKey,
    ).toString('base64'),
  };
  return new Client(w.server.url).request(method, path, {
    body: options.tamperBody ? options.tamperBody(body) : body,
    headers,
  });
}

export const AGENT_POLICY = {
  enabled: true,
  dailyUsdCap: 100,
  defaults: { 'verify-pr': { maxUsd: 5, maxMinutes: 30 }, 'reproduce-bug': { maxUsd: 5, maxMinutes: 30 } },
  autoVerifyPullRequests: false,
  autoReproduceIncidents: false,
};

/** Turns agent work on for `shop` (as its admin). */
export async function enableAgents(w: World, over: Record<string, unknown> = {}): Promise<void> {
  assertStatus(await w.admin.put(`/projects/${w.slug}/agent-policy`, { ...AGENT_POLICY, ...over }), 200);
}

/** Queues a verify-pr job for a pull request head and has `runner` claim it; returns the claimed job. */
export async function claimedVerifyJob(
  w: World,
  runner: Runner,
  pr: { number: number; headSha: string },
  family = 'openai',
): Promise<any> {
  assertStatus(
    await w.admin.post(`/projects/${w.slug}/jobs`, {
      kind: 'verify-pr',
      input: { pullRequest: pr.number, headSha: pr.headSha },
    }),
    201,
  );
  const agent =
    family === 'anthropic'
      ? { harness: 'claude', model: 'claude-example', family, sandbox: 'docker' }
      : family === 'google'
        ? { harness: 'agy', model: 'gemini-example', family, sandbox: 'docker' }
        : { harness: 'codex', model: 'gpt-example', family, sandbox: 'docker' };
  const claim = await runnerRequest(w, runner, '/runners/jobs/claim', {
    kinds: ['verify-pr'],
    agent,
  });
  assertStatus(claim, 200);
  return claim.body;
}

/** A vgate.verification/1 document (docs/agents.md). A FAIL is evidence-backed by a test failing on head, passing on base. */
export function verificationDoc(
  jobId: string,
  verdict: 'PASS' | 'PASS+NOTES' | 'FAIL',
  over: Record<string, unknown> = {},
): FileSpec {
  const backed = verdict === 'FAIL';
  return doc(
    'verification.json',
    {
      schema: 'vgate.verification/1',
      job: { id: jobId },
      verdict,
      evidenceBacked: backed,
      headSha: 'f'.repeat(40),
      baseSha: 'e'.repeat(40),
      tests: backed ? [{ file: 'tests/orders.spec.ts', title: 'refund twice', head: 'fail', base: 'pass' }] : [],
      notes: verdict === 'PASS+NOTES' ? ['the refund path has no test'] : [],
      agent: { harness: 'codex', model: 'gpt-example', family: 'openai', sandbox: 'docker' },
      ...over,
    },
    'vgate.verification/1',
  );
}

/** The manifest fields of a verification bundle answering `jobId` for a pull request head. */
export function verificationManifest(
  jobId: string,
  pr: { number: number; headSha: string },
  outcome: 'passed' | 'failed' | 'attention',
): Partial<BundleManifest> {
  return {
    kind: 'verification',
    stage: 'pr',
    title: 'agent verification by codex',
    outcome,
    verdict: { passed: 'PASS', failed: 'FAIL', attention: 'PASS+NOTES' }[outcome],
    summary: `VERIFICATION ${outcome}`,
    job: { id: jobId },
    pullRequest: { number: pr.number, headSha: pr.headSha },
    change: { id: `pr-${pr.number}` },
  };
}
