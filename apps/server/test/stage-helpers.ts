/** Shared by the M2c tests: a ladder, releases, decision runs on a digest, and a fake CI issuer that signs tokens. */
import { createHmac, createPublicKey, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import type { JsonFetcher } from '../src/ci-oidc.ts';
import { assertStatus, Client, keyPair, push, runnerRequest, sha256, type Runner, type World } from './helpers.ts';

export const GITHUB = 'https://token.actions.githubusercontent.com';
export const GITLAB = 'https://gitlab.com';
export const AUDIENCE = 'http://vgate.test';

export const digest = (seed: string) => `sha256:${sha256(seed)}`;
export const COMMIT = 'c0ffee0000000000000000000000000000000000';

export const LADDER = [
  { name: 'sit', signOff: { required: 1, roles: ['qa_lead', 'admin'] } },
  { name: 'uat', signOff: { required: 1, roles: ['stakeholder'] } },
  { name: 'production', signOff: { required: 2, roles: ['qa_lead', 'admin'] } },
];

export async function setLadder(w: World, stages: unknown = LADDER, slug = w.slug): Promise<void> {
  assertStatus(await w.admin.put(`/projects/${slug}/stages`, { stages }), 200);
}

/** POST /projects/{slug}/releases as a (signed) runner request. */
export function createRelease(w: World, runner: Pick<Runner, 'keyId' | 'privateKey'>, body: unknown, slug = w.slug) {
  return runnerRequest(w, runner, `/projects/${slug}/releases`, body);
}

export function releaseBody(version: string, builds: Record<string, string>, over: Record<string, unknown> = {}) {
  return {
    version,
    commitSha: COMMIT,
    builds: Object.entries(builds).map(([service, d]) => ({ service, digest: d })),
    ...over,
  };
}

const VERDICT = { passed: 'merge', failed: 'blocked', attention: 'needs-approval' } as const;

/** A decision run of a service at a stage, on a build digest (none: a run that says nothing about its build). */
export async function decisionRun(
  w: World,
  runner: Runner,
  options: {
    service: string;
    stage: string;
    digest?: string;
    outcome?: 'passed' | 'failed' | 'attention';
  },
): Promise<string> {
  const outcome = options.outcome ?? 'passed';
  const { runId } = await push(w, runner, [], {
    kind: 'decision',
    service: options.service,
    stage: options.stage,
    outcome,
    verdict: VERDICT[outcome],
    title: `decision ${options.service}@${options.stage}`,
    ...(options.digest ? { build: { digest: options.digest } } : {}),
  });
  return runId;
}

/** The ladder entry of a release for a stage. */
export const stageOf = (release: any, name: string) => release.ladder.find((s: any) => s.stage === name);

export async function getRelease(client: Client, version: string, slug = 'shop') {
  const reply = await client.get(`/projects/${slug}/releases/${version}`);
  assertStatus(reply, 200);
  return reply.body;
}

/** SPKI DER of a fresh Ed25519 key, base64, as the token exchange takes it, with the private half for signing. */
export function ephemeralKey(): { publicKey: string; privateKey: string; keyId: string; pem: string } {
  const keys = keyPair();
  const der = createPublicKey(keys.publicKey).export({ type: 'spki', format: 'der' });
  return {
    publicKey: Buffer.from(der).toString('base64'),
    privateKey: keys.privateKey,
    pem: keys.publicKey,
    keyId: `ed25519:${sha256(der).slice(0, 32)}`,
  };
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A fake OIDC issuer: an RSA and an EC key, served as a discovery document and a JWKS, and a token minter. */
export class FakeIssuer {
  readonly rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  readonly ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  /** The keys the JWKS lists, by kid (a test may add one later to simulate a rotation). */
  readonly published = new Map<string, { jwk: Record<string, unknown>; priv: KeyObject; alg: 'RS256' | 'ES256' }>();
  fetched: string[] = [];
  /** A document to serve instead of the JWKS (a hostile or broken answer). */
  override: unknown = undefined;

  constructor(readonly issuer: string) {
    this.add('rsa1', 'RS256', this.rsa.publicKey, this.rsa.privateKey);
    this.add('ec1', 'ES256', this.ec.publicKey, this.ec.privateKey);
  }

  add(kid: string, alg: 'RS256' | 'ES256', pub: KeyObject, priv: KeyObject): void {
    this.published.set(kid, { jwk: { ...pub.export({ format: 'jwk' }), kid, alg, use: 'sig' }, priv, alg });
  }

  get jwksUrl() {
    return `${this.issuer}/.well-known/jwks`;
  }

  fetch: JsonFetcher = async (url) => {
    this.fetched.push(url);
    if (url === `${this.issuer}/.well-known/openid-configuration`)
      return { issuer: this.issuer, jwks_uri: this.jwksUrl };
    if (url === this.jwksUrl) return this.override ?? { keys: [...this.published.values()].map((k) => k.jwk) };
    throw new Error(`unexpected request for ${url}`);
  };

  get jwksFetches() {
    return this.fetched.filter((u) => u === this.jwksUrl).length;
  }

  /** The claims of a GitHub Actions job token for `repository`, valid now. */
  claims(over: Record<string, unknown> = {}): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: this.issuer,
      aud: AUDIENCE,
      sub: 'repo:acme/orders:ref:refs/heads/main',
      iat: now,
      nbf: now - 5,
      exp: now + 300,
      jti: randomUUID(),
      repository: 'acme/orders',
      repository_id: '1001',
      project_id: 2002,
      ref: 'refs/heads/main',
      sha: COMMIT,
      workflow: 'deploy',
      job_workflow_ref: 'acme/orders/.github/workflows/deploy.yml@refs/heads/main',
      run_id: '4711',
      actor: 'ayu',
      ...over,
    };
  }

  /** Signs a token. `kid`/`alg` pick the key (default the RSA one); header and key can be overridden for attacks. */
  mint(
    claims: Record<string, unknown> = this.claims(),
    options: { kid?: string; alg?: string; header?: Record<string, unknown>; key?: KeyObject; signature?: string } = {},
  ): string {
    const kid = options.kid ?? 'rsa1';
    const published = this.published.get(kid);
    const alg = options.alg ?? published?.alg ?? 'RS256';
    const head = b64({ alg, typ: 'JWT', kid, ...options.header });
    const body = b64(claims);
    const data = `${head}.${body}`;
    const key = options.key ?? published?.priv ?? this.rsa.privateKey;
    let signature: string;
    if (options.signature !== undefined) signature = options.signature;
    else if (alg === 'ES256')
      signature = sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    else if (alg === 'RS256') signature = sign('sha256', Buffer.from(data), key).toString('base64url');
    else if (alg === 'HS256')
      signature = createHmac('sha256', this.rsa.publicKey.export({ type: 'spki', format: 'pem' }))
        .update(data)
        .digest('base64url');
    else signature = '';
    return `${data}.${signature}`;
  }
}

/** One fetcher over several issuers (GitHub and GitLab by default), so one server can verify either. */
export function fetcherFor(...issuers: FakeIssuer[]): JsonFetcher {
  return async (url) => {
    const issuer = issuers.find((i) => url.startsWith(`${i.issuer}/`));
    if (!issuer) throw new Error(`no issuer serves ${url}`);
    return issuer.fetch(url);
  };
}

/** POST /ci/token-exchange from nowhere in particular (no session). */
export function exchange(w: World, body: Record<string, unknown>) {
  return new Client(w.server.url).post('/ci/token-exchange', body);
}

/** Turns a successful exchange into something that can sign requests like a runner. */
export function ciRunner(
  reply: { body: { runnerId: string; keyId: string } },
  key: ReturnType<typeof ephemeralKey>,
): Runner {
  // Signs with the keyId the SERVER returned (what the CLI uses), and checks it is the key's own id.
  if (reply.body.keyId !== key.keyId)
    throw new Error(`the exchange answered keyId ${reply.body.keyId}, not the key's ${key.keyId}`);
  return { keyId: reply.body.keyId, runnerId: reply.body.runnerId, privateKey: key.privateKey, publicKey: key.pem };
}
