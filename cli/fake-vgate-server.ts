/**
 * An in-process stand-in for the vgate server's runner API (apps/server/openapi.yaml: /runners/enroll,
 * /runners/self, /bundles, blobs, complete; and the stage ladder's /ci/token-exchange, releases, promotions and
 * read-token GETs, docs/stages.md), for the tests of `vgate runner`, `vgate push`, `vgate release` and `vgate promote`,
 * with a fake GitHub token endpoint (`/_github/token`) beside it. It verifies what the
 * real server must verify, with the real code: the manifest's signature (verifyEvidenceSignature, Ed25519 only),
 * validateManifest, the runner's project, every blob's SHA-256, and each document's own verdict against the
 * manifest's outcome. Test-only; not part of the CLI.
 */
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { canonicalJson, verifyEvidenceSignature, type SignedEnvelope } from '../packages/verification/signing.ts';
import { outcomeOf, validateManifest, type BundleManifest } from '../packages/schema/bundle.ts';
import {
  CRITERIA_SCHEMA,
  sameSummary,
  validateCriteriaDocument,
  type CriteriaDocument,
  type CriteriaSummary,
} from '../packages/schema/criteria.ts';
import {
  isPartial,
  journeyMismatch,
  validateJourneyBlock,
  type JourneyVerdictBlock,
} from '../packages/schema/journey.ts';

export interface FakeRunner {
  id: string;
  name: string;
  keyId: string;
  project: string;
  publicKey: string;
  revoked: boolean;
  /** An ephemeral CI runner (POST /ci/token-exchange): the identity it acts as and when it stops working. */
  ci?: { identity: FakeCiIdentity; expiresAt: number };
}

/** The CI identity every valid ID token of the fake server maps to (docs/stages.md "CI identities"). */
export interface FakeCiIdentity {
  id: string;
  name: string;
  project: string;
  pushStages: string[];
  canCreateReleases: boolean;
  canPromote: string[];
}

export interface FakeRelease {
  version: string;
  commitSha: string;
  changeId: string | null;
  builds: Array<{ service: string; digest: string }>;
  createdBy: { type: 'runner' | 'ci'; name: string };
  /** Stage name to promotion id, in the order they were recorded. */
  promoted: Map<string, string>;
}

/** What the fake says about entering a stage the release is next in line for (default: eligible). */
export interface FakePolicy {
  state: 'eligible' | 'blocked' | 'waiting';
  reasons: string[];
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
  /** Every request's headers, in order (to show what was and was not sent). */
  seen: Array<{ method: string; path: string; headers: IncomingHttpHeaders }>;
  /** The stage ladder, in order (null: the project has none: releases answer 409). */
  stages: string[] | null;
  /** The project the ladder and the releases belong to. */
  project: string;
  releases: Map<string, FakeRelease>;
  /** Per stage: what the evidence says about entering it. */
  policy: Map<string, FakePolicy>;
  /** Read tokens (`vgr_...`) that may GET the project's releases. */
  readTokens: Set<string>;
  /** The identity ID tokens map to; undefined: no identity matches (403). */
  ciIdentity: FakeCiIdentity | undefined;
  /** The audience an ID token must carry (default: this server's URL). */
  expectedAudience: string;
  /** The bearer the fake GitHub token endpoint expects (`ACTIONS_ID_TOKEN_REQUEST_TOKEN`). */
  githubRequestToken: string;
  /** Every request to the fake GitHub token endpoint. */
  githubTokenRequests: Array<{ audience: string | null; authorization: string | undefined; url: string }>;
  /** Every token exchange body that reached the server. */
  exchanges: Array<{ project: string; idToken: string; publicKey: string }>;
  /** Makes an ID token valid for one exchange, for `audience` (what a CI job gets from its CI). */
  issueIdToken: (audience: string) => string;
  /** The URL of the fake GitHub token endpoint, with a query as GitHub's has (ACTIONS_ID_TOKEN_REQUEST_URL). */
  githubTokenUrl: string;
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
    seen: [] as FakeServer['seen'],
    stages: ['sit', 'uat', 'production'] as string[] | null,
    project: 'shop',
    releases: new Map<string, FakeRelease>(),
    policy: new Map<string, FakePolicy>(),
    readTokens: new Set<string>(),
    ciIdentity: undefined as FakeCiIdentity | undefined,
    expectedAudience: '',
    githubRequestToken: `ghs-request-${randomUUID()}`,
    githubTokenRequests: [] as FakeServer['githubTokenRequests'],
    exchanges: [] as FakeServer['exchanges'],
  };
  /** ID tokens issued and not yet exchanged, by `jti`. */
  const idTokens = new Map<string, { audience: string; exp: number }>();
  const issueIdToken = (audience: string): string => {
    const jti = randomUUID();
    const exp = Math.floor(Date.now() / 1000) + 600;
    idTokens.set(jti, { audience, exp });
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${b64({ alg: 'RS256', typ: 'JWT', kid: 'fake' })}.${b64({ iss: 'https://token.actions.githubusercontent.com', aud: audience, jti, exp })}.${Buffer.from('fake-signature-bytes').toString('base64url')}`;
  };
  const jtiOf = (token: string): string | undefined => {
    try {
      return (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { jti?: string }).jti;
    } catch {
      return undefined;
    }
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
    if (runner.ci && runner.ci.expiresAt < Date.now()) return 'unknown or revoked runner key';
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
    state.seen.push({ method, path, headers: req.headers });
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

    // The stand-in for GitHub's token service: a job with `id-token: write` asks for a token for an audience.
    if (method === 'GET' && path === '/_github/token') {
      const url = new URL(req.url ?? '/', 'http://x');
      const authorization = req.headers.authorization;
      state.githubTokenRequests.push({
        audience: url.searchParams.get('audience'),
        authorization,
        url: req.url ?? '',
      });
      if (authorization !== `bearer ${state.githubRequestToken}`)
        return refuse(401, 'unauthorized', 'bad request token');
      return send(200, { count: 1, value: issueIdToken(url.searchParams.get('audience') ?? '') });
    }

    if (method === 'POST' && path === '/api/v1/ci/token-exchange') {
      const body = JSON.parse((await readBody(req)).toString('utf8')) as Record<string, unknown>;
      const { project, idToken, publicKey } = body as { project?: string; idToken?: string; publicKey?: string };
      if (typeof project !== 'string' || typeof idToken !== 'string' || typeof publicKey !== 'string')
        return refuse(400, 'bad_request', 'project, idToken and publicKey are required');
      state.exchanges.push({ project, idToken, publicKey });
      const jti = jtiOf(idToken);
      const issued = jti === undefined ? undefined : idTokens.get(jti);
      if (!issued) return refuse(401, 'unauthorized', `the ID token ${idToken} is not valid or was already exchanged`);
      idTokens.delete(jti!);
      if (issued.audience !== (state.expectedAudience || `http://127.0.0.1:${port}`))
        return refuse(401, 'unauthorized', `the ID token's audience is ${issued.audience}`);
      const identity = state.ciIdentity;
      if (!identity || identity.project !== project) return refuse(403, 'forbidden', 'no CI identity matches this job');
      let pem: string;
      try {
        pem = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
          .export({ type: 'spki', format: 'pem' })
          .toString();
      } catch {
        return refuse(400, 'bad_request', 'publicKey must be a base64 DER Ed25519 public key');
      }
      const runner: FakeRunner = {
        id: randomUUID(),
        name: identity.name,
        keyId: '',
        project,
        publicKey: pem,
        revoked: false,
      };
      // As the real server (apps/server/src/routes/runners.ts): ed25519: + the first 32 hex of sha256(SPKI DER).
      runner.keyId = `ed25519:${createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 32)}`;
      const expiresAt = Date.now() + 3_600_000;
      runner.ci = { identity, expiresAt };
      state.runners.set(runner.keyId, runner);
      return send(200, {
        runnerId: runner.id,
        keyId: runner.keyId,
        expiresAt: new Date(expiresAt).toISOString(),
        identity: { id: identity.id, name: identity.name },
        pushStages: identity.pushStages,
        canCreateReleases: identity.canCreateReleases,
        canPromote: identity.canPromote,
      });
    }

    const releaseRoute = /^\/api\/v1\/projects\/([^/]+)\/releases(?:\/([^/]+)(?:\/(promotions))?)?$/.exec(path);
    if (releaseRoute) {
      const [, slug, version, promotions] = releaseRoute;
      const ladderOf = (release: FakeRelease) => {
        const stages = state.stages ?? [];
        return stages.map((stage, i) => {
          const promoted = release.promoted.has(stage);
          const before = i > 0 ? stages[i - 1] : undefined;
          const policy = state.policy.get(stage) ?? { state: 'eligible' as const, reasons: [] };
          const reachedBefore = before !== undefined && release.promoted.has(before);
          const stageState = promoted ? 'promoted' : reachedBefore ? policy.state : 'not-reached';
          return {
            stage,
            state: stageState,
            services: [],
            signOffs: [],
            signOffRequired: 0,
            signOffMet: true,
            reasons: promoted
              ? []
              : reachedBefore
                ? policy.state === 'eligible'
                  ? []
                  : policy.reasons
                : [`${before} is not promoted`],
          };
        });
      };
      const show = (release: FakeRelease) => ({
        id: randomUUID(),
        version: release.version,
        commitSha: release.commitSha,
        changeId: release.changeId,
        builds: release.builds,
        createdAt: new Date().toISOString(),
        createdBy: release.createdBy,
        ladder: ladderOf(release),
      });
      if (slug !== state.project) {
        await readBody(req);
        return refuse(404, 'not_found', 'no such project');
      }
      if (method === 'GET') {
        // As the real server: a read token acts as a stakeholder of this project, on GET only. Nothing else reads.
        const header = req.headers.authorization ?? '';
        const token = /^Bearer (vgr_[A-Za-z0-9_-]{43})$/.exec(header)?.[1];
        if (!token || !state.readTokens.has(token))
          return refuse(
            401,
            'unauthorized',
            `a read token is needed (${header ? 'this one is unknown' : 'none sent'})`,
          );
        if (!state.stages) return refuse(409, 'conflict', 'this project has no stage ladder');
        if (version === undefined || promotions)
          return refuse(404, 'not_found', 'only GET /projects/{slug}/releases/{version} is in the fake');
        const release = state.releases.get(version);
        if (!release) return refuse(404, 'not_found', 'no such release');
        return send(200, show(release));
      }
      if (method === 'POST') {
        const raw = await readBody(req);
        const runner = signedRunner(req, path, raw);
        if (typeof runner === 'string') return refuse(401, 'unauthorized', runner);
        if (runner.project !== slug) return refuse(403, 'forbidden', 'this runner belongs to another project');
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        } catch {
          return refuse(400, 'bad_request', 'the body is not JSON');
        }
        const actor = { type: runner.ci ? ('ci' as const) : ('runner' as const), name: runner.name };
        if (version === undefined) {
          // POST /projects/{slug}/releases
          const problems: string[] = [];
          const keys = Object.keys(body);
          if (keys.some((k) => !['version', 'commitSha', 'changeId', 'builds'].includes(k)))
            problems.push('unknown property');
          if (typeof body.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(body.version))
            problems.push('version');
          if (typeof body.commitSha !== 'string' || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(body.commitSha))
            problems.push('commitSha');
          if (
            body.changeId !== undefined &&
            (typeof body.changeId !== 'string' ||
              !/^(pr-[1-9][0-9]{0,9}|mr-[1-9][0-9]{0,9}|branch-[a-z0-9][a-z0-9-]{0,80}-[0-9a-f]{8})$/.test(
                body.changeId,
              ))
          )
            problems.push('changeId');
          const builds = body.builds;
          if (!Array.isArray(builds) || builds.length < 1 || builds.length > 100) problems.push('builds');
          else {
            const services = new Set<string>();
            for (const b of builds as Array<Record<string, unknown>>) {
              if (
                typeof b?.service !== 'string' ||
                !/^[a-z0-9][a-z0-9-]{0,62}$/.test(b.service) ||
                typeof b.digest !== 'string' ||
                !/^sha256:[0-9a-f]{64}$/.test(b.digest) ||
                Object.keys(b).length !== 2 ||
                services.has(b.service)
              )
                problems.push(`builds ${JSON.stringify(b)}`);
              else services.add(b.service);
            }
          }
          if (problems.length > 0) return refuse(400, 'bad_request', 'the release is not valid', problems);
          if (runner.ci && !runner.ci.identity.canCreateReleases)
            return refuse(403, 'forbidden', 'this CI identity may not create releases');
          if (!state.stages) return refuse(409, 'conflict', 'this project has no stage ladder');
          const incoming = {
            version: body.version as string,
            commitSha: body.commitSha as string,
            changeId: (body.changeId as string | undefined) ?? null,
            builds: (body.builds as FakeRelease['builds']).map(({ service, digest }) => ({ service, digest })),
          };
          const known = state.releases.get(incoming.version);
          const sameContent = (a: typeof incoming, b: typeof incoming) => {
            const content = ({ version, commitSha, changeId, builds }: typeof incoming) =>
              canonicalJson({
                version,
                commitSha,
                changeId,
                builds: [...builds].sort((x, y) => x.service.localeCompare(y.service)),
              });
            return content(a) === content(b);
          };
          if (known) {
            if (!sameContent(incoming, known))
              return refuse(409, 'conflict', `release ${incoming.version} exists with other content`);
            return send(200, show(known));
          }
          const release: FakeRelease = { ...incoming, createdBy: actor, promoted: new Map() };
          release.promoted.set(state.stages[0], randomUUID());
          state.releases.set(release.version, release);
          return send(201, show(release));
        }
        if (promotions) {
          // POST /projects/{slug}/releases/{version}/promotions
          const release = state.releases.get(version);
          if (!release) return refuse(404, 'not_found', 'no such release');
          if (!state.stages) return refuse(409, 'conflict', 'this project has no stage ladder');
          const to = body.to;
          if (Object.keys(body).length !== 1 || typeof to !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(to))
            return refuse(400, 'bad_request', 'to must be a stage name');
          if (runner.ci && !runner.ci.identity.canPromote.includes(to))
            return refuse(403, 'forbidden', `this CI identity may not promote to ${to}`);
          const index = state.stages.indexOf(to);
          if (index < 0) return refuse(400, 'bad_request', `${to} is not a stage of the ladder`);
          const promotion = (id: string) => ({
            id,
            stage: to,
            at: new Date().toISOString(),
            by: actor,
            evidence: { runIds: [], signOffIds: [] },
          });
          if (release.promoted.has(to)) return send(200, promotion(release.promoted.get(to)!));
          const ladder = ladderOf(release)[index];
          if (ladder.state !== 'eligible') {
            state.refusals.push(`not eligible for ${to}`);
            return send(409, {
              error: 'conflict',
              message: `release ${version} is not eligible for ${to}`,
              reasons: ladder.reasons,
            });
          }
          const id = randomUUID();
          release.promoted.set(to, id);
          return send(201, promotion(id));
        }
        return refuse(404, 'not_found', `no route ${method} ${path}`);
      }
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
      const criteriaDocs = manifest.documents.filter((d) => d.schema === CRITERIA_SCHEMA);
      if (criteriaDocs.length > 0 && manifest.kind !== 'gate' && manifest.kind !== 'journey')
        return refuse(422, 'unprocessable', `${CRITERIA_SCHEMA} is only allowed in gate or journey bundles`);
      if (criteriaDocs.length > 1)
        return refuse(422, 'unprocessable', `a bundle may carry at most one ${CRITERIA_SCHEMA} document`);
      if (manifest.project !== runner.project)
        return refuse(403, 'forbidden', `this runner belongs to project ${runner.project}, not ${manifest.project}`);
      if (runner.ci && !runner.ci.identity.pushStages.includes(manifest.stage))
        return refuse(422, 'unprocessable', `this CI identity may not push to stage ${manifest.stage}`);
      if (runner.ci && runner.ci.expiresAt < Date.now()) return bundleRefused('the CI credential has expired.');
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
      const criteriaDocs = bundle.manifest.documents.filter((d) => d.schema === CRITERIA_SCHEMA);
      if (criteriaDocs.length > 0 && bundle.manifest.kind !== 'gate' && bundle.manifest.kind !== 'journey')
        return refuse(422, 'unprocessable', `${CRITERIA_SCHEMA} is only allowed in gate or journey bundles`);
      let verdictPayload: Record<string, unknown> | undefined;
      let criteriaEntry: { doc: BundleManifest['documents'][number]; payload: CriteriaDocument } | undefined;
      for (const doc of bundle.manifest.documents) {
        let raw: Record<string, unknown>;
        try {
          raw = JSON.parse(state.blobs.get(doc.sha256)!.toString('utf8')) as Record<string, unknown>;
        } catch {
          return refuse(422, 'unprocessable', `${doc.path}: not valid JSON`);
        }
        const payload = (raw.signature && raw.payload ? raw.payload : raw) as Record<string, unknown>;
        if (payload.schema !== doc.schema) return refuse(422, 'unprocessable', `${doc.path}: schema differs`);
        if (doc.schema === CRITERIA_SCHEMA) {
          const problems = validateCriteriaDocument(payload);
          if (problems.length > 0)
            return refuse(422, 'unprocessable', `${doc.path}: invalid criteria document`, problems);
          criteriaEntry = { doc, payload: payload as unknown as CriteriaDocument };
          continue;
        }
        if (doc.schema === 'vgate.verdict/1' && (bundle.manifest.kind === 'gate' || bundle.manifest.kind === 'journey'))
          verdictPayload = payload;
        const word = String(payload.verdict ?? payload.decision);
        // An agent runner's documents: the outcome follows the document's fields, not its word (docs/agents.md).
        if (bundle.manifest.kind === 'verification' || bundle.manifest.kind === 'reproduction') {
          if (word !== bundle.manifest.verdict)
            return refuse(422, 'unprocessable', `${doc.path} says ${word}, the manifest ${bundle.manifest.verdict}`);
          continue;
        }
        const expectedOutcome =
          (bundle.manifest.kind === 'gate' || bundle.manifest.kind === 'journey') &&
          outcomeOf(word) === 'passed' &&
          (payload.complete === false ||
            (bundle.manifest.kind === 'journey' &&
              validateJourneyBlock(payload.journey).length === 0 &&
              isPartial(payload.journey as JourneyVerdictBlock)))
            ? 'attention'
            : outcomeOf(word);
        if (word !== bundle.manifest.verdict || expectedOutcome !== bundle.manifest.outcome)
          return refuse(422, 'unprocessable', `${doc.path} says ${word}, the manifest ${bundle.manifest.verdict}`);
      }
      if (bundle.manifest.kind === 'journey') {
        if (!bundle.manifest.journey) return refuse(422, 'unprocessable', 'a journey bundle needs journey');
        if (!verdictPayload)
          return refuse(422, 'unprocessable', 'a journey bundle must carry a vgate.verdict/1 document');
        const jProblems = validateJourneyBlock(verdictPayload.journey);
        if (jProblems.length > 0)
          return refuse(422, 'unprocessable', 'verdict.json has an invalid journey block', jProblems);
        const mismatch = journeyMismatch(bundle.manifest.journey, verdictPayload.journey as JourneyVerdictBlock);
        if (mismatch) return refuse(422, 'unprocessable', mismatch);
      } else if (verdictPayload?.journey !== undefined && verdictPayload.journey !== null) {
        return refuse(422, 'unprocessable', 'A journey block in verdict.json is only allowed in a journey bundle.');
      }
      if (bundle.manifest.kind === 'gate' || bundle.manifest.kind === 'journey') {
        const binding = verdictPayload?.criteria as { sha256?: unknown; summary?: unknown } | undefined;
        if (binding !== undefined && !criteriaEntry)
          return refuse(422, 'unprocessable', 'verdict.json binds criteria.json, but the bundle does not carry it');
        if (criteriaEntry) {
          if (
            typeof binding !== 'object' ||
            binding === null ||
            typeof binding.sha256 !== 'string' ||
            typeof binding.summary !== 'object' ||
            binding.summary === null
          )
            return refuse(422, 'unprocessable', 'verdict.json does not bind criteria.json');
          if (criteriaEntry.doc.sha256 !== binding.sha256)
            return refuse(422, 'unprocessable', 'criteria.json sha256 does not match verdict.json');
          if (!sameSummary(criteriaEntry.payload.summary, binding.summary as CriteriaSummary))
            return refuse(422, 'unprocessable', 'criteria.json summary differs from verdict.json');
          if (criteriaEntry.payload.service !== bundle.manifest.service)
            return refuse(422, 'unprocessable', 'criteria.json service differs from manifest');
          if (criteriaEntry.payload.commit !== bundle.manifest.commit.sha)
            return refuse(422, 'unprocessable', 'criteria.json commit differs from manifest');
        }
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
  // The state itself, not a copy: a test sets `server.stages` or `server.ciIdentity` and the handlers see it.
  return Object.assign(state, {
    url: `http://127.0.0.1:${port}`,
    issueIdToken,
    githubTokenUrl: `http://127.0.0.1:${port}/_github/token?api-version=2.0`,
    queueJob,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  });
}
