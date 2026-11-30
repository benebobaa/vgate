/**
 * M2c: CI OIDC (docs/stages.md). First the token verifier on its own, attacks included, then the exchange, ephemeral
 * runners and what a CI credential may do, against a real server whose issuers' keys are served from memory.
 */
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { CiTokenError, createCiOidc, httpsJson, identityMatches, mapClaims } from '../src/ci-oidc.ts';
import { ConfigError, loadConfig } from '../src/config.ts';
import {
  assertStatus,
  Client,
  doc,
  enrollRunner,
  manifest,
  selfCheckHeaders,
  signManifest,
  startTestServer,
  uploadAndComplete,
  world,
  runnerRequest,
  type Runner,
  type World,
} from './helpers.ts';
import {
  AUDIENCE,
  ciRunner,
  createRelease,
  decisionRun,
  digest,
  ephemeralKey,
  exchange,
  fetcherFor,
  FakeIssuer,
  getRelease,
  GITHUB,
  GITLAB,
  releaseBody,
  setLadder,
  stageOf,
} from './stage-helpers.ts';

const now = () => Math.floor(Date.now() / 1000);

describe('CI token verification', () => {
  const github = new FakeIssuer(GITHUB);
  const verifier = (issuers = [GITHUB], clock?: () => number) =>
    createCiOidc({ ciOidcIssuers: issuers, ciOidcAudience: AUDIENCE }, fetcherFor(github), clock);
  const refused = async (token: string, pattern: RegExp, v = verifier()) => {
    await assert.rejects(v.verify(token), (error: unknown) => {
      assert.ok(error instanceof CiTokenError, `${error}`);
      assert.match((error as Error).message, pattern);
      return true;
    });
  };

  test('RS256 and ES256 tokens verify, and give back the claims', async () => {
    const v = verifier();
    const rs = await v.verify(github.mint(github.claims({ jti: 'a' })));
    assert.equal(rs.issuer, GITHUB);
    assert.equal(rs.jti, 'a');
    assert.equal(rs.payload.repository, 'acme/orders');
    const es = await v.verify(github.mint(github.claims({ jti: 'b' }), { kid: 'ec1' }));
    assert.equal(es.jti, 'b');
    // An audience list that holds ours is fine.
    await v.verify(github.mint(github.claims({ aud: ['https://other.example', AUDIENCE] })));
  });

  test('the JWKS is found through discovery over https, cached for 10 minutes, and fetched again after', async () => {
    github.fetched = [];
    let offset = 0;
    const v = verifier([GITHUB], () => Date.now() + offset);
    await v.verify(github.mint());
    await v.verify(github.mint());
    assert.deepEqual(github.fetched, [`${GITHUB}/.well-known/openid-configuration`, github.jwksUrl]);
    assert.ok(github.fetched.every((u) => u.startsWith('https://')));
    offset = 11 * 60 * 1000;
    const later = Math.floor((Date.now() + offset) / 1000);
    await v.verify(github.mint(github.claims({ iat: later, nbf: later - 5, exp: later + 300 })));
    assert.equal(github.jwksFetches, 2, 'fetched again after the cache expired');
  });

  test('a bad signature is refused: a changed payload, another key under the same kid, a DER-encoded ES256', async () => {
    const good = github.mint();
    const [head, , signature] = good.split('.');
    const forgedBody = Buffer.from(JSON.stringify(github.claims({ repository: 'evil/repo' }))).toString('base64url');
    await refused(`${head}.${forgedBody}.${signature}`, /signature does not verify/);
    const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
    await refused(github.mint(github.claims(), { key: stranger.privateKey }), /signature does not verify/);
    const data = github.mint(github.claims(), { kid: 'ec1' }).split('.').slice(0, 2).join('.');
    const der = sign('sha256', Buffer.from(data), github.ec.privateKey).toString('base64url');
    await refused(`${data}.${der}`, /signature does not verify/);
    await refused(`${data}.${Buffer.alloc(64).toString('base64url')}`, /signature does not verify/);
  });

  test('alg none, HS256 with the public key as the secret, and an alg that does not fit the key are refused', async () => {
    await refused(github.mint(github.claims(), { alg: 'none' }), /not a JWT|unsupported algorithm/);
    const bare = Buffer.from(JSON.stringify({ alg: 'none', kid: 'rsa1' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(github.claims())).toString('base64url');
    await refused(`${bare}.${body}.`, /not a JWT/);
    await refused(github.mint(github.claims(), { alg: 'HS256' }), /unsupported algorithm/);
    await refused(github.mint(github.claims(), { alg: 'PS256', signature: 'c2ln' }), /unsupported algorithm/);
    // The kid names the EC key but the header says RS256 (and the other way round): the key's type must agree.
    await refused(github.mint(github.claims(), { kid: 'ec1', alg: 'RS256' }), /key the issuer does not publish/);
    await refused(github.mint(github.claims(), { kid: 'rsa1', alg: 'ES256' }), /key the issuer does not publish/);
    // Header extensions the verifier does not understand.
    await refused(github.mint(github.claims(), { header: { crit: ['exp'] } }), /critical/);
    await refused(github.mint(github.claims(), { header: { kid: undefined }, kid: '' }), /signing key|key the issuer/);
  });

  test('a key of the wrong size is refused: an RSA key under 2048 bits is no key at all', async () => {
    const weak = generateKeyPairSync('rsa', { modulusLength: 1024 });
    const issuer = new FakeIssuer(GITHUB);
    issuer.published.clear();
    issuer.add('weak', 'RS256', weak.publicKey, weak.privateKey);
    const v = createCiOidc({ ciOidcIssuers: [GITHUB], ciOidcAudience: AUDIENCE }, fetcherFor(issuer));
    await assert.rejects(v.verify(issuer.mint(issuer.claims(), { kid: 'weak' })), /key the issuer does not publish/);
  });

  test('the issuer must be on the list: any other, and an http one, are refused before anything is fetched', async () => {
    github.fetched = [];
    await refused(github.mint(github.claims({ iss: 'https://evil.example' })), /issuer this server does not accept/);
    await refused(github.mint(github.claims({ iss: GITLAB })), /issuer this server does not accept/);
    await refused(github.mint(github.claims({ iss: undefined })), /issuer this server does not accept/);
    assert.deepEqual(github.fetched, [], 'no request is made for an issuer that is not allowed');
    // An http issuer is refused even when someone put it on the list, and nothing is requested.
    const requested: string[] = [];
    const insecure = createCiOidc(
      { ciOidcIssuers: ['http://insecure.example'], ciOidcAudience: AUDIENCE },
      async (url) => {
        requested.push(url);
        return {};
      },
    );
    await refused(
      github.mint(github.claims({ iss: 'http://insecure.example' })),
      /issuer this server does not accept/,
      insecure,
    );
    assert.deepEqual(requested, []);
    // An allowed issuer whose token is signed by another issuer's key.
    const impostor = new FakeIssuer(GITHUB);
    await refused(impostor.mint(impostor.claims()), /signature does not verify/);
  });

  test('a discovery document of another issuer, or a hostile JWKS, is refused', async () => {
    const liar = new FakeIssuer(GITHUB);
    const asLiar = (fetch: FakeIssuer['fetch']) =>
      createCiOidc({ ciOidcIssuers: [GITHUB], ciOidcAudience: AUDIENCE }, fetch);
    await refused(
      liar.mint(),
      /could not be fetched/,
      asLiar(async (url) =>
        url.endsWith('openid-configuration')
          ? { issuer: 'https://evil.example', jwks_uri: liar.jwksUrl }
          : { keys: [] },
      ),
    );
    await refused(
      liar.mint(),
      /could not be fetched/,
      asLiar(async (url) =>
        url.endsWith('openid-configuration') ? { issuer: GITHUB, jwks_uri: 'http://evil.example/keys' } : { keys: [] },
      ),
    );
    liar.override = { keys: Array.from({ length: 101 }, () => ({ kty: 'RSA' })) };
    await refused(liar.mint(), /could not be fetched/, asLiar(liar.fetch));
    liar.override = 'not a jwks';
    await refused(liar.mint(), /could not be fetched/, asLiar(liar.fetch));
  });

  test('audience, expiry, not-before and age: wrong aud, expired, nbf in the future, too old, issued in the future', async () => {
    const t = now();
    await refused(github.mint(github.claims({ aud: 'https://another.example' })), /audience/);
    await refused(github.mint(github.claims({ aud: undefined })), /audience/);
    await refused(github.mint(github.claims({ aud: [] })), /audience/);
    await refused(github.mint(github.claims({ exp: t - 120 })), /expired/);
    await refused(github.mint(github.claims({ nbf: t + 120 })), /not valid yet/);
    await refused(github.mint(github.claims({ iat: t - 11 * 60, exp: t + 300 })), /older than 10 minutes/);
    await refused(github.mint(github.claims({ iat: t + 120, nbf: t })), /issued in the future/);
    await refused(github.mint(github.claims({ exp: undefined })), /exp and iat/);
    await refused(github.mint(github.claims({ iat: undefined })), /exp and iat/);
    await refused(github.mint(github.claims({ exp: '9999999999' })), /exp and iat/);
    await refused(github.mint(github.claims({ jti: undefined })), /jti/);
    await refused(github.mint(github.claims({ jti: '' })), /jti/);
    // Within 60 s of skew is fine; 9 minutes old is fine.
    await verifier().verify(github.mint(github.claims({ exp: t - 30 })));
    await verifier().verify(github.mint(github.claims({ nbf: t + 30 })));
    await verifier().verify(github.mint(github.claims({ iat: t - 9 * 60, exp: t + 300 })));
  });

  test('an unknown kid refetches the keys at most once a minute, and a rotated key is then found', async () => {
    github.fetched = [];
    let clock = Date.now();
    const v = verifier([GITHUB], () => clock);
    const ghost = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forged = () => github.mint(github.claims(), { kid: 'ghost', alg: 'RS256', key: ghost.privateKey });
    // The first request fetches the keys anyway: an unknown kid is no reason to fetch twice in a row.
    await refused(forged(), /key the issuer does not publish/, v);
    assert.equal(github.jwksFetches, 1);
    // Forged tokens with unknown kids within the cooldown fetch nothing (they must not drive outbound requests).
    for (let i = 0; i < 10; i++) await refused(forged(), /key the issuer does not publish/, v);
    assert.equal(github.jwksFetches, 1, 'no refetch within a minute of the last fetch');
    // After the cooldown, an unknown kid is fetched for exactly once more.
    clock += 61_000;
    await refused(forged(), /key the issuer does not publish/, v);
    assert.equal(github.jwksFetches, 2);
    // The issuer rotates: after the cooldown the new kid is found by that one refetch.
    github.add('rsa2', 'RS256', ghost.publicKey, ghost.privateKey);
    clock += 61_000;
    await v.verify(github.mint(github.claims(), { kid: 'rsa2' }));
    assert.equal(github.jwksFetches, 3);
    await v.verify(github.mint(github.claims(), { kid: 'rsa2' }));
    assert.equal(github.jwksFetches, 3, 'and from then on it is cached');
    github.published.delete('rsa2');
  });

  test('a malformed token is refused: too big, not three parts, not JSON, not base64url', async () => {
    await refused('', /not a JWT/);
    await refused('a.b', /not a JWT/);
    await refused('a.b.c.d', /not a JWT/);
    await refused('x'.repeat(17_000), /not a JWT/);
    await refused('@@@.@@@.@@@', /not a JWT/);
    await refused(
      `${Buffer.from('[]').toString('base64url')}.${Buffer.from('{}').toString('base64url')}.c2ln`,
      /not a JSON object/,
    );
    await refused(`${Buffer.from('not json').toString('base64url')}.e30.c2ln`, /not a JSON object/);
  });

  test('claims are mapped by GitHub or GitLab names, and matched exactly', () => {
    const gh = mapClaims(github.claims({ environment: 'uat' }));
    assert.deepEqual(gh.match, {
      repository: 'acme/orders',
      ref: 'refs/heads/main',
      workflowRef: 'acme/orders/.github/workflows/deploy.yml@refs/heads/main',
      environment: 'uat',
    });
    assert.deepEqual(gh.record, {
      repository: 'acme/orders',
      ref: 'refs/heads/main',
      sha: gh.record.sha,
      workflow: 'acme/orders/.github/workflows/deploy.yml@refs/heads/main',
      runId: '4711',
      actor: 'ayu',
    });
    const gl = mapClaims({
      project_path: 'acme/payments',
      ref: 'main',
      ref_type: 'branch',
      sha: 'abc',
      ci_config_ref_uri: 'gitlab.com/acme/payments//.gitlab-ci.yml@refs/heads/main',
      pipeline_id: '99',
      user_login: 'budi',
      environment: 'prod',
      repository: 'ignored/because-gitlab',
    });
    assert.deepEqual(gl.match, {
      repository: 'acme/payments',
      ref: 'refs/heads/main',
      workflowRef: 'gitlab.com/acme/payments//.gitlab-ci.yml@refs/heads/main',
      environment: 'prod',
    });
    assert.deepEqual(gl.record, {
      repository: 'acme/payments',
      ref: 'refs/heads/main',
      sha: 'abc',
      workflow: 'gitlab.com/acme/payments//.gitlab-ci.yml@refs/heads/main',
      runId: '99',
      actor: 'budi',
    });
    // Exact, with no patterns; an omitted claim is not checked; a claim that is not a string matches nothing.
    assert.equal(identityMatches({ repository: 'acme/orders' }, gh.match), true);
    assert.equal(identityMatches({ repository: 'acme/orders', ref: 'refs/heads/main' }, gh.match), true);
    assert.equal(identityMatches({ repository: 'acme/*' }, gh.match), false);
    assert.equal(identityMatches({ repository: 'acme/orders', ref: 'refs/heads/*' }, gh.match), false);
    assert.equal(identityMatches({ repository: 'acme/order' }, gh.match), false);
    assert.equal(
      identityMatches({ repository: 'acme/orders', environment: 'uat' }, mapClaims(github.claims()).match),
      false,
    );
    assert.equal(
      identityMatches({ repository: 'acme/orders' }, mapClaims(github.claims({ repository: 7 })).match),
      false,
    );
    assert.equal(identityMatches({}, gh.match), false, 'an identity always names a repository');
  });
});

describe('fetching keys', () => {
  const servers: ReturnType<typeof Bun.serve>[] = [];
  after(() => {
    for (const s of servers) void s.stop(true);
  });
  const serve = (fetch: (request: Request) => Response | Promise<Response>) => {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch });
    servers.push(server);
    return `http://127.0.0.1:${server.port}`;
  };

  test('a JSON document within the cap is parsed, a redirect and an oversized body are refused', async () => {
    const base = serve((request) => {
      const path = new URL(request.url).pathname;
      if (path === '/ok') return Response.json({ keys: [] });
      if (path === '/redirect') return Response.redirect('http://127.0.0.1:1/elsewhere', 302);
      if (path === '/big') return new Response('{"keys":["' + 'x'.repeat(300 * 1024) + '"]}');
      if (path === '/big-chunked')
        return new Response(
          new ReadableStream({
            start(controller) {
              for (let i = 0; i < 20; i++) controller.enqueue(new TextEncoder().encode('x'.repeat(20 * 1024)));
              controller.close();
            },
          }),
        );
      return new Response('nope', { status: 404 });
    });
    assert.deepEqual(await httpsJson(`${base}/ok`), { keys: [] });
    await assert.rejects(httpsJson(`${base}/redirect`));
    await assert.rejects(httpsJson(`${base}/big`), /larger than/);
    await assert.rejects(httpsJson(`${base}/big-chunked`), /larger than/);
    await assert.rejects(httpsJson(`${base}/missing`), /404/);
  });

  test('a server that never answers is given up on after 5 seconds', async () => {
    const base = serve(() => new Promise<Response>(() => undefined));
    const started = Date.now();
    await assert.rejects(httpsJson(`${base}/slow`));
    const took = Date.now() - started;
    assert.ok(took >= 4500 && took < 9000, `gave up after ${took} ms`);
  }, 15_000);
});

describe('CI configuration', () => {
  const base = { VGATE_DATABASE_URL: 'postgres://x@localhost/x' };
  test('issuers are https only and default to GitHub and GitLab; the audience defaults to the public URL', () => {
    const config = loadConfig({ ...base, VGATE_PUBLIC_URL: 'https://vgate.example.com/' });
    assert.deepEqual(config.ciOidcIssuers, [GITHUB, GITLAB]);
    assert.equal(config.ciOidcAudience, 'https://vgate.example.com');
    const custom = loadConfig({
      ...base,
      VGATE_CI_OIDC_ISSUERS: ' https://gitlab.example.com/ , https://token.actions.githubusercontent.com ',
      VGATE_CI_OIDC_AUDIENCE: 'vgate-ci',
    });
    assert.deepEqual(custom.ciOidcIssuers, ['https://gitlab.example.com', GITHUB]);
    assert.equal(custom.ciOidcAudience, 'vgate-ci');
    for (const bad of [
      'http://gitlab.example.com',
      'gitlab.example.com',
      'https://user:pw@gitlab.example.com',
      'https://x.example?a=1',
      'ftp://x',
    ])
      assert.throws(() => loadConfig({ ...base, VGATE_CI_OIDC_ISSUERS: bad }), ConfigError, bad);
  });
});

describe('CI identities, token exchange and what a CI credential may do', () => {
  const github = new FakeIssuer(GITHUB);
  const gitlab = new FakeIssuer(GITLAB);
  let w: World;
  let enrolled: Runner;
  let qa: Awaited<ReturnType<World['person']>>;
  let engineer: Awaited<ReturnType<World['person']>>;
  let identity: any;
  const NO_MATCH = 'No CI identity of this project matches this token.';

  before(async () => {
    w = await world({}, { ciJsonFetcher: fetcherFor(github, gitlab) });
    enrolled = await enrollRunner(w);
    qa = await w.person('qa_lead');
    engineer = await w.person('engineer');
    await setLadder(w);
    const created = await w.admin.post('/projects/shop/ci-identities', {
      name: 'orders deploy pipeline',
      issuer: GITHUB,
      claims: { repository: 'acme/orders', ref: 'refs/heads/main' },
      pushStages: ['sit', 'uat'],
      canCreateReleases: true,
      canPromote: ['uat'],
    });
    assertStatus(created, 201);
    identity = created.body;
  });
  after(() => w.server.stop());

  const audit = async (action: string) =>
    (await w.admin.get('/projects/shop/audit?limit=200')).body.items.filter((e: any) => e.action === action);

  /** Exchanges a fresh GitHub token for a runner; returns the reply and a Runner that signs as it. */
  async function ciLogin(claims: Record<string, unknown> = github.claims(), project = 'shop') {
    const key = ephemeralKey();
    const reply = await exchange(w, { project, idToken: github.mint(claims), publicKey: key.publicKey });
    return { reply, key, runner: reply.status === 200 ? ciRunner(reply, key) : (undefined as unknown as Runner) };
  }

  test('identities: registered and removed by a project admin only, with a known issuer and promotion stages of the ladder', async () => {
    assert.equal(identity.name, 'orders deploy pipeline');
    assert.deepEqual(identity.claims, { repository: 'acme/orders', ref: 'refs/heads/main' });
    assert.deepEqual(identity.pushStages, ['sit', 'uat']);
    assert.deepEqual(identity.canPromote, ['uat']);
    assert.equal(identity.canCreateReleases, true);
    assert.equal(identity.createdBy, 'Ayu Admin');
    assert.equal(identity.lastExchangedAt, null);
    const input = (over: Record<string, unknown>) => ({
      name: 'x',
      issuer: GITHUB,
      claims: { repository: 'acme/other' },
      ...over,
    });
    const bad: [string, Record<string, unknown>][] = [
      ['an issuer that is not on the list', { issuer: 'https://evil.example' }],
      ['an http issuer', { issuer: 'http://token.actions.githubusercontent.com' }],
      ['no repository', { claims: { ref: 'refs/heads/main' } }],
      ['an empty repository', { claims: { repository: '' } }],
      ['an unknown claim', { claims: { repository: 'a/b', actor: 'ayu' } }],
      ['a push stage that is not a stage name', { pushStages: ['Production!'] }],
      ['a promotion to a stage that is not on the ladder', { canPromote: ['nowhere'] }],
      ['a repeated stage', { pushStages: ['sit', 'sit'] }],
      ['an empty name', { name: ' ' }],
      ['an unknown field', { admin: true }],
      ['the same issuer and claims again', { claims: { repository: 'acme/orders', ref: 'refs/heads/main' } }],
    ];
    for (const [what, over] of bad)
      assert.equal((await w.admin.post('/projects/shop/ci-identities', input(over))).status, 400, what);
    // A trailing slash on a listed issuer is the same issuer.
    const slash = await w.admin.post('/projects/shop/ci-identities', input({ issuer: `${GITHUB}/`, name: 'slash' }));
    assertStatus(slash, 201);
    assert.equal(slash.body.issuer, GITHUB);
    assert.equal(slash.body.canCreateReleases, false);
    assert.deepEqual(slash.body.pushStages, []);
    // Listed (admin only), removed (admin only, 204, then gone).
    const list = await w.admin.get('/projects/shop/ci-identities');
    assertStatus(list, 200);
    assert.deepEqual(list.body.map((i: any) => i.name).sort(), ['orders deploy pipeline', 'slash']);
    for (const who of [qa, engineer]) {
      assert.equal((await who.client.get('/projects/shop/ci-identities')).status, 403);
      assert.equal((await who.client.post('/projects/shop/ci-identities', input({ name: 'y' }))).status, 403);
      assert.equal((await who.client.del(`/projects/shop/ci-identities/${slash.body.id}`)).status, 403);
    }
    assert.equal((await new Client(w.server.url).get('/projects/shop/ci-identities')).status, 401);
    assert.equal((await w.admin.del(`/projects/shop/ci-identities/${slash.body.id}`)).status, 204);
    assert.equal(
      (await w.admin.del(`/projects/shop/ci-identities/${slash.body.id}`)).status,
      204,
      'removing twice is fine',
    );
    assert.equal((await w.admin.del('/projects/shop/ci-identities/00000000-0000-4000-8000-000000000000')).status, 404);
    assert.equal((await w.admin.get('/projects/shop/ci-identities')).body.length, 1);
    assert.equal((await audit('ci_identity.created')).length, 2);
    assert.equal((await audit('ci_identity.deleted')).length, 1);
  });

  test('the exchange: a token and a fresh key become an ephemeral runner that lives min(exp + 50 min, now + 1 h)', async () => {
    const claims = github.claims({ exp: now() + 300 });
    const { reply, key } = await ciLogin(claims);
    assertStatus(reply, 200);
    assert.deepEqual(reply.body.identity, { id: identity.id, name: identity.name });
    assert.deepEqual(reply.body.pushStages, ['sit', 'uat']);
    assert.equal(reply.body.canCreateReleases, true);
    assert.deepEqual(reply.body.canPromote, ['uat']);
    const minutes = (Date.parse(reply.body.expiresAt) - Date.now()) / 60_000;
    assert.ok(minutes > 54 && minutes <= 55.1, `exp + 50 min, about 55 minutes, was ${minutes}`);
    // A token that outlives an hour never gives a credential that does.
    const long = await ciLogin(github.claims({ exp: now() + 3000 }));
    const longMinutes = (Date.parse(long.reply.body.expiresAt) - Date.now()) / 60_000;
    assert.ok(longMinutes > 59 && longMinutes <= 60.1, `capped at an hour, was ${longMinutes}`);
    // The runner is real: it signs like any runner, and the self-check knows it as ephemeral and not revoked.
    const self = await new Client(w.server.url).request('GET', '/runners/self', {
      headers: selfCheckHeaders(ciRunner(reply, key)),
    });
    assertStatus(self, 200);
    assert.equal(self.body.id, reply.body.runnerId);
    assert.equal(self.body.revoked, false);
    // Audited with the identity and the claims; the identity shows when it was last used; the team's runner list is
    // not filled with one runner per job.
    const [entry] = await audit('ci_token.exchanged');
    assert.equal(entry.details.identityId, identity.id);
    assert.equal(entry.details.claims.repository, 'acme/orders');
    assert.equal(entry.details.claims.runId, '4711');
    assert.ok((await w.admin.get('/projects/shop/ci-identities')).body[0].lastExchangedAt);
    const runners = (await w.admin.get('/projects/shop/runners')).body.items;
    assert.deepEqual(
      runners.map((r: any) => r.name),
      ['ci-runner'],
    );
  });

  test('a token is exchanged once: a replayed jti is refused, and so is a token no identity matches', async () => {
    const claims = github.claims();
    const token = github.mint(claims);
    const key = ephemeralKey();
    assertStatus(await exchange(w, { project: 'shop', idToken: token, publicKey: key.publicKey }), 200);
    const replay = await exchange(w, { project: 'shop', idToken: token, publicKey: ephemeralKey().publicKey });
    assert.equal(replay.status, 401);
    assert.match(replay.body.message, /already exchanged/);
    // The same jti from the other issuer is another token.
    const other = await exchange(w, {
      project: 'shop',
      idToken: gitlab.mint(gitlab.claims({ jti: claims.jti })),
      publicKey: ephemeralKey().publicKey,
    });
    assert.equal(other.status, 403);
    // Two exchanges of one fresh token at once: one runner.
    const racing = github.mint(github.claims());
    const replies = await Promise.all(
      [1, 2, 3].map(() => exchange(w, { project: 'shop', idToken: racing, publicKey: ephemeralKey().publicKey })),
    );
    assert.deepEqual(replies.map((r) => r.status).sort(), [200, 401, 401]);
    // A jti is only kept for tokens that were exchanged (a refused token fills nothing).
    const before = (await w.server.sql.query('SELECT count(*)::int AS n FROM oidc_jti')).rows[0].n;
    for (let i = 0; i < 3; i++)
      await exchange(w, {
        project: 'shop',
        idToken: github.mint(github.claims({ repository: 'acme/nope' })),
        publicKey: ephemeralKey().publicKey,
      });
    assert.equal((await w.server.sql.query('SELECT count(*)::int AS n FROM oidc_jti')).rows[0].n, before);
  });

  test('no identity, an identity that does not match and two that do all answer 403 with the same message', async () => {
    const messages: string[] = [];
    const attempt = async (claims: Record<string, unknown>, project = 'shop') => {
      const reply = (await ciLogin(claims, project)).reply;
      assert.equal(reply.status, 403, JSON.stringify(reply.body));
      messages.push(reply.body.message);
    };
    await attempt(github.claims({ repository: 'acme/payments' })); // no identity for it
    await attempt(github.claims({ ref: 'refs/heads/feature' })); // right repository, wrong ref
    await attempt(github.claims({ ref: undefined })); // a claim the identity needs is missing
    await attempt(github.claims({ repository: 'ACME/orders' })); // exact, not case-insensitive
    await attempt(github.claims(), 'no-such-project'); // the project does not exist
    await attempt(github.claims(), 'other-project'); // a project with no identities
    // Two identities that match: a token cannot choose, so it gets nothing.
    const twin = await w.admin.post('/projects/shop/ci-identities', {
      name: 'twin',
      issuer: GITHUB,
      claims: { repository: 'acme/orders' },
    });
    assertStatus(twin, 201);
    await attempt(github.claims());
    assert.equal((await w.admin.del(`/projects/shop/ci-identities/${twin.body.id}`)).status, 204);
    assertStatus((await ciLogin(github.claims())).reply, 200);
    assert.deepEqual([...new Set(messages)], [NO_MATCH], 'one message for every reason');
    // Another issuer's token (GitLab) never matches an identity of GitHub, even with the same repository.
    const gl = await exchange(w, {
      project: 'shop',
      idToken: gitlab.mint(gitlab.claims({ project_path: 'acme/orders', ref: 'refs/heads/main' })),
      publicKey: ephemeralKey().publicKey,
    });
    assert.equal(gl.status, 403);
  });

  test('the repository id is pinned at the first exchange: the same name with another id, or none, never matches', async () => {
    const pinned = await w.admin.post('/projects/shop/ci-identities', {
      name: 'pinned',
      issuer: GITHUB,
      claims: { repository: 'acme/pinned' },
      pushStages: ['pr'],
    });
    assertStatus(pinned, 201);
    assert.equal(pinned.body.repositoryId, null);
    // No repository id in the token: refused, and nothing is pinned.
    assert.equal(
      (await ciLogin(github.claims({ repository: 'acme/pinned', repository_id: undefined }))).reply.status,
      403,
    );
    // The first exchange pins the id it carries.
    assertStatus((await ciLogin(github.claims({ repository: 'acme/pinned', repository_id: '555' }))).reply, 200);
    const listed = (await w.admin.get('/projects/shop/ci-identities')).body.find((i: any) => i.id === pinned.body.id);
    assert.equal(listed.repositoryId, '555');
    // A repository re-created under the same name (another id): refused with the same message as any mismatch.
    const other = (await ciLogin(github.claims({ repository: 'acme/pinned', repository_id: '556' }))).reply;
    assert.equal(other.status, 403);
    assert.equal(other.body.message, NO_MATCH);
    // The same repository (a number or a string of the same id) keeps working.
    assertStatus((await ciLogin(github.claims({ repository: 'acme/pinned', repository_id: 555 }))).reply, 200);
    assert.equal((await w.admin.del(`/projects/shop/ci-identities/${pinned.body.id}`)).status, 204);
  });

  test('pushStages may name any stage; canPromote only stages of the ladder', async () => {
    const pr = await w.admin.post('/projects/shop/ci-identities', {
      name: 'pr pusher',
      issuer: GITHUB,
      claims: { repository: 'acme/pr-only' },
      pushStages: ['pr', 'nightly'],
    });
    assertStatus(pr, 201);
    const bad = await w.admin.post('/projects/shop/ci-identities', {
      name: 'off ladder',
      issuer: GITHUB,
      claims: { repository: 'acme/off-ladder' },
      canPromote: ['nightly'],
    });
    assert.equal(bad.status, 400);
    assert.match(bad.body.message, /canPromote must name stages of the ladder/);
    assert.equal((await w.admin.del(`/projects/shop/ci-identities/${pr.body.id}`)).status, 204);
  });

  test('an identity that names an environment, a workflow or a ref needs exactly that in the token', async () => {
    const strict = await w.admin.post('/projects/shop/ci-identities', {
      name: 'strict',
      issuer: GITHUB,
      claims: {
        repository: 'acme/strict',
        ref: 'refs/heads/main',
        workflowRef: 'acme/strict/.github/workflows/deploy.yml@refs/heads/main',
        environment: 'uat',
      },
      pushStages: ['uat'],
    });
    assertStatus(strict, 201);
    const claims = (over: Record<string, unknown> = {}) =>
      github.claims({
        repository: 'acme/strict',
        job_workflow_ref: 'acme/strict/.github/workflows/deploy.yml@refs/heads/main',
        environment: 'uat',
        ...over,
      });
    assertStatus((await ciLogin(claims())).reply, 200);
    for (const over of [
      { environment: 'production' },
      { environment: undefined },
      { job_workflow_ref: 'acme/strict/.github/workflows/other.yml@refs/heads/main' },
      { ref: 'refs/heads/dev' },
    ])
      assert.equal((await ciLogin(claims(over))).reply.status, 403, JSON.stringify(over));
    assert.equal((await w.admin.del(`/projects/shop/ci-identities/${strict.body.id}`)).status, 204);
  });

  test('a GitLab tag named like a protected branch never matches a branch identity (ref_type qualifies the ref)', async () => {
    // GitLab's ref is bare; without ref_type a tag `main` would pass for the protected branch `main`.
    assert.equal(mapClaims({ project_path: 'acme/p', ref: 'main', ref_type: 'tag' }).match.ref, 'refs/tags/main');
    assert.equal(mapClaims({ project_path: 'acme/p', ref: 'main' }).match.ref, undefined, 'no ref_type: no ref');
    assert.equal(mapClaims({ project_path: 'acme/p', ref: 'main', ref_type: 'other' }).match.ref, undefined);
    const branchOnly = await w.admin.post('/projects/shop/ci-identities', {
      name: 'protected main',
      issuer: GITLAB,
      claims: { repository: 'acme/guarded', ref: 'refs/heads/main' },
      pushStages: ['sit'],
      canCreateReleases: true,
    });
    assertStatus(branchOnly, 201);
    const base = {
      repository: undefined,
      job_workflow_ref: undefined,
      project_path: 'acme/guarded',
      ref: 'main',
    };
    const tag = await exchange(w, {
      project: 'shop',
      idToken: gitlab.mint(gitlab.claims({ ...base, ref_type: 'tag' })),
      publicKey: ephemeralKey().publicKey,
    });
    assert.equal(tag.status, 403, 'a tag named main is not the branch main');
    const noType = await exchange(w, {
      project: 'shop',
      idToken: gitlab.mint(gitlab.claims({ ...base })),
      publicKey: ephemeralKey().publicKey,
    });
    assert.equal(noType.status, 403, 'a token without ref_type names no ref');
    const branch = await exchange(w, {
      project: 'shop',
      idToken: gitlab.mint(gitlab.claims({ ...base, ref_type: 'branch' })),
      publicKey: ephemeralKey().publicKey,
    });
    assertStatus(branch, 200);
    assert.equal((await w.admin.del(`/projects/shop/ci-identities/${branchOnly.body.id}`)).status, 204);
  });

  test('GitLab tokens are read by GitLab names: project_path, ci_config_ref_uri, pipeline_id and user_login', async () => {
    const created = await w.admin.post('/projects/shop/ci-identities', {
      name: 'payments pipeline',
      issuer: GITLAB,
      claims: {
        repository: 'acme/payments',
        workflowRef: 'gitlab.com/acme/payments//.gitlab-ci.yml@refs/heads/main',
      },
      pushStages: ['sit'],
    });
    assertStatus(created, 201);
    const claims = gitlab.claims({
      repository: undefined,
      job_workflow_ref: undefined,
      project_path: 'acme/payments',
      ci_config_ref_uri: 'gitlab.com/acme/payments//.gitlab-ci.yml@refs/heads/main',
      pipeline_id: '99',
      user_login: 'budi',
    });
    const key = ephemeralKey();
    const reply = await exchange(w, { project: 'shop', idToken: gitlab.mint(claims), publicKey: key.publicKey });
    assertStatus(reply, 200);
    assert.equal(reply.body.identity.name, 'payments pipeline');
    const row = (await w.server.sql.query('SELECT ci_claims FROM runners WHERE id = $1', [reply.body.runnerId]))
      .rows[0];
    assert.equal(row.ci_claims.repository, 'acme/payments');
    assert.equal(row.ci_claims.runId, '99');
    assert.equal(row.ci_claims.actor, 'budi');
    assert.equal(row.ci_claims.workflow, 'gitlab.com/acme/payments//.gitlab-ci.yml@refs/heads/main');
    // Another project_path is another project.
    const wrong = await exchange(w, {
      project: 'shop',
      idToken: gitlab.mint({ ...claims, jti: randomUUID(), project_path: 'acme/payments-fork' }),
      publicKey: ephemeralKey().publicKey,
    });
    assert.equal(wrong.status, 403);
    // The GitLab credential may push to sit only, cannot create releases, cannot promote.
    const runner = ciRunner(reply, key);
    assert.equal((await createRelease(w, runner, releaseBody('gl-1', { orders: digest('gl') }))).status, 403);
    assert.equal(
      (await runnerRequest(w, runner, '/projects/shop/releases/0.9.0/promotions', { to: 'uat' })).status,
      403,
    );
  });

  test('a reused key or a replayed token gets the same answer whatever project is named (no cross-project oracle)', async () => {
    const first = await ciLogin(github.claims());
    assertStatus(first.reply, 200);
    // The registered key, sent with a fresh token, to a project with an identity and to ones without: one answer.
    const statuses = new Set<number>();
    for (const project of ['shop', 'other-project', 'no-such-project']) {
      const reply = await exchange(w, {
        project,
        idToken: github.mint(github.claims()),
        publicKey: first.key.publicKey,
      });
      statuses.add(reply.status);
      assert.match(reply.body.message, /already registered/, project);
    }
    assert.deepEqual([...statuses], [400]);
    // A token already exchanged, replayed against any project: one answer.
    const once = github.claims();
    assertStatus((await ciLogin(once)).reply, 200);
    for (const project of ['shop', 'other-project', 'no-such-project']) {
      const reply = await exchange(w, { project, idToken: github.mint(once), publicKey: ephemeralKey().publicKey });
      assert.equal(reply.status, 401, project);
    }
  });

  test('the key must be a fresh Ed25519 key: bad input is 400, and a key already registered is refused', async () => {
    const token = () => github.mint(github.claims());
    const key = ephemeralKey();
    const rsaDer = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({
      type: 'spki',
      format: 'der',
    });
    const cases: [string, Record<string, unknown>][] = [
      ['not base64', { publicKey: 'not a key!' }],
      ['not a key', { publicKey: Buffer.from('hello').toString('base64') }],
      ['an RSA key', { publicKey: Buffer.from(rsaDer).toString('base64') }],
      ['no key', { publicKey: undefined }],
      ['a key that is too long', { publicKey: 'A'.repeat(300) }],
      ['an unknown field', { publicKey: key.publicKey, extra: 1 }],
      ['no token', { idToken: undefined, publicKey: key.publicKey }],
      ['a bad project name', { project: 'No Such Project!', publicKey: key.publicKey }],
    ];
    for (const [what, over] of cases) {
      const reply = await exchange(w, { project: 'shop', idToken: token(), publicKey: key.publicKey, ...over });
      assert.equal(reply.status, 400, what);
    }
    // A PEM is accepted as well, and then the same key twice (in either spelling) is refused: one key, one job.
    const first = await exchange(w, { project: 'shop', idToken: token(), publicKey: key.pem });
    assertStatus(first, 200);
    for (const spelling of [key.pem, key.publicKey]) {
      const again = await exchange(w, { project: 'shop', idToken: token(), publicKey: spelling });
      assert.equal(again.status, 400);
      assert.match(again.body.message, /already registered/);
    }
    // A refused key does not burn the token's jti.
    const kept = token();
    assert.equal((await exchange(w, { project: 'shop', idToken: kept, publicKey: key.publicKey })).status, 400);
    assert.equal(
      (await exchange(w, { project: 'shop', idToken: kept, publicKey: ephemeralKey().publicKey })).status,
      200,
    );
    // An enrolled runner's key cannot be taken over by a CI job either.
    const enrolledDer = createPublicKey(enrolled.publicKey).export({ type: 'spki', format: 'der' });
    const taken = await exchange(w, {
      project: 'shop',
      idToken: token(),
      publicKey: Buffer.from(enrolledDer).toString('base64'),
    });
    assert.equal(taken.status, 400);
  });

  test('a token that does not verify is 401: tampered, expired, from another audience', async () => {
    const key = ephemeralKey();
    const tampered = github.mint(github.claims()).split('.');
    tampered[1] = Buffer.from(JSON.stringify(github.claims({ repository: 'acme/orders', actor: 'mallory' }))).toString(
      'base64url',
    );
    for (const idToken of [
      tampered.join('.'),
      github.mint(github.claims({ exp: now() - 600 })),
      github.mint(github.claims({ aud: 'https://elsewhere.example' })),
      github.mint(github.claims({ iss: 'https://evil.example' })),
      github.mint(github.claims(), { alg: 'HS256' }),
      'garbage',
    ])
      assert.equal((await exchange(w, { project: 'shop', idToken, publicKey: key.publicKey })).status, 401);
  });

  test("a CI credential pushes only to its identity's stages, and the run records the identity and the job's claims", async () => {
    const { runner } = await ciLogin();
    const pushed = await new Client(w.server.url);
    const m = manifest('shop', [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' })], { stage: 'sit' });
    const created = await pushed.pushBundle(signManifest(m, runner), runner);
    assertStatus(created, 201);
    const runId = await uploadAndComplete(pushed, m, [
      doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' }),
    ]);
    const run = await w.admin.get(`/runs/${runId}`);
    assertStatus(run, 200);
    assert.equal(run.body.origin.type, 'ci');
    assert.equal(run.body.origin.runner, 'ci: orders deploy pipeline');
    assert.deepEqual(run.body.origin.ci.identity, { id: identity.id, name: 'orders deploy pipeline' });
    assert.deepEqual(Object.keys(run.body.origin.ci.claims).sort(), [
      'actor',
      'ref',
      'repository',
      'runId',
      'sha',
      'workflow',
    ]);
    assert.equal(run.body.origin.ci.claims.repository, 'acme/orders');
    assert.equal(run.body.origin.ci.claims.ref, 'refs/heads/main');
    const listed = (await w.admin.get('/projects/shop/runs?limit=1')).body.items[0];
    assert.equal(listed.origin.type, 'ci');
    // Another stage: 422, with a reason, and nothing is stored.
    const other = manifest('shop', [], { stage: 'production' });
    const refused = await new Client(w.server.url).pushBundle(signManifest(other, runner), runner);
    assert.equal(refused.status, 422);
    assert.match(refused.body.message, /may not push to the stage production/);
    assert.match(refused.body.details.join(' '), /sit, uat/);
    assert.equal(
      (await w.server.sql.query('SELECT count(*)::int AS n FROM bundles WHERE id = $1', [other.id])).rows[0].n,
      0,
    );
    // An enrolled runner keeps pushing to any stage: nothing about ordinary runners changes.
    const free = manifest('shop', [], { stage: 'production' });
    assertStatus(await new Client(w.server.url).pushBundle(signManifest(free, enrolled), enrolled), 201);
  });

  test('releases: an enrolled runner always, a CI credential only with canCreateReleases', async () => {
    const { runner } = await ciLogin();
    const made = await createRelease(w, runner, releaseBody('ci-1.0.0', { orders: digest('ci-1') }));
    assertStatus(made, 201);
    assert.deepEqual(made.body.createdBy, { type: 'ci', name: 'orders deploy pipeline' });
    assert.deepEqual(stageOf(made.body, 'sit').promotedBy, { type: 'ci', name: 'orders deploy pipeline' });
    const enrolledMade = await createRelease(w, enrolled, releaseBody('rn-1.0.0', { orders: digest('rn-1') }));
    assertStatus(enrolledMade, 201);
    assert.deepEqual(enrolledMade.body.createdBy, { type: 'runner', name: 'ci-runner' });
    // An identity that may not create releases.
    const quiet = await w.admin.post('/projects/shop/ci-identities', {
      name: 'quiet',
      issuer: GITHUB,
      claims: { repository: 'acme/quiet' },
      pushStages: ['sit'],
    });
    assertStatus(quiet, 201);
    const q = await ciLogin(github.claims({ repository: 'acme/quiet' }));
    assertStatus(q.reply, 200);
    const denied = await createRelease(w, q.runner, releaseBody('ci-2.0.0', { orders: digest('ci-2') }));
    assert.equal(denied.status, 403);
    assert.match(denied.body.message, /may not create releases/);
    // The audit says who: a runner, via ci, with the identity.
    const entry = (await audit('release.created')).find((e: any) => e.details.version === 'ci-1.0.0');
    assert.equal(entry.details.via, 'ci');
    assert.equal(entry.details.identityId, identity.id);
    // The credential belongs to one project.
    assertStatus(await w.admin.post('/projects', { slug: 'other-project', name: 'Other' }), 201);
    assert.equal(
      (await createRelease(w, runner, releaseBody('ci-3.0.0', { orders: digest('ci-3') }), 'other-project')).status,
      403,
    );
    assert.equal((await w.admin.del(`/projects/shop/ci-identities/${quiet.body.id}`)).status, 204);
  });

  test('promotion by a CI credential: only to stages its identity lists, and only when the release is eligible', async () => {
    const { runner } = await ciLogin();
    const builds = { orders: digest('ci-promote-orders') };
    assertStatus(await createRelease(w, enrolled, releaseBody('p-1.0.0', builds)), 201);
    const url = '/projects/shop/releases/p-1.0.0/promotions';
    // Not eligible yet (no decision, no sign-off): 409 with reasons, to a stage the identity may promote to.
    const early = await runnerRequest(w, runner, url, { to: 'uat' });
    assert.equal(early.status, 409);
    assert.ok(early.body.reasons.length >= 2);
    await decisionRun(w, enrolled, { service: 'orders', stage: 'sit', digest: builds.orders });
    assertStatus(
      await qa.client.post('/projects/shop/releases/p-1.0.0/signoffs', { stage: 'sit', decision: 'approve' }),
      201,
    );
    // Production is not in canPromote: 403, whatever the evidence.
    assert.equal((await runnerRequest(w, runner, url, { to: 'production' })).status, 403);
    // An enrolled runner is not a CI credential: it never promotes.
    assert.equal((await runnerRequest(w, enrolled, url, { to: 'uat' })).status, 403);
    const promoted = await runnerRequest(w, runner, url, { to: 'uat' });
    assertStatus(promoted, 201);
    assert.deepEqual(promoted.body.by, { type: 'ci', name: 'orders deploy pipeline' });
    assert.equal(promoted.body.evidence.runIds.length, 1);
    assert.equal((await runnerRequest(w, runner, url, { to: 'uat' })).status, 200, 'idempotent');
    const [entry] = await audit('release.promoted');
    assert.equal(entry.actor.type, 'runner');
    assert.equal(entry.details.by.identityId, identity.id);
    assert.equal(stageOf(await getRelease(w.admin, 'p-1.0.0'), 'uat').promotedBy.type, 'ci');
    // A bad signature, an unknown key, a bad body.
    assert.equal((await runnerRequest(w, { ...runner, keyId: 'ed25519:nope' }, url, { to: 'uat' })).status, 401);
    assert.equal((await runnerRequest(w, runner, url, { to: 'uat', extra: 1 })).status, 400);
    assert.equal((await runnerRequest(w, runner, url, {})).status, 400);
    // A CI credential cannot sign off (a person's act) and cannot work agent jobs.
    assert.equal(
      (
        await runnerRequest(w, runner, '/projects/shop/releases/p-1.0.0/signoffs', {
          stage: 'uat',
          decision: 'approve',
        })
      ).status,
      401,
    );
    const claim = await runnerRequest(w, runner, '/runners/jobs/claim', {
      kinds: ['verify-pr'],
      agent: { harness: 'codex', model: 'gpt-example', family: 'openai', sandbox: 'docker' },
    });
    assert.equal(claim.status, 403);
    assert.match(claim.body.message, /CI credential cannot work agent jobs/);
  });

  test('an ephemeral runner past its expiry is refused everywhere a revoked runner is', async () => {
    const { runner, reply } = await ciLogin();
    const files = [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' })];
    // A bundle that was pushed in time but not yet completed.
    const pending = manifest('shop', files, { stage: 'sit' });
    const anon = new Client(w.server.url);
    assertStatus(await anon.pushBundle(signManifest(pending, runner), runner), 201);
    await w.server.sql.query(`UPDATE runners SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      reply.body.runnerId,
    ]);
    const push = await anon.pushBundle(signManifest(manifest('shop', files, { stage: 'sit' }), runner), runner);
    assert.equal(push.status, 401);
    assert.match(push.body.message, /revoked or has expired/);
    const self = await anon.request('GET', '/runners/self', { headers: selfCheckHeaders(runner) });
    assert.equal(self.status, 401);
    assert.equal((await createRelease(w, runner, releaseBody('exp-1', { orders: digest('e') }))).status, 401);
    assert.equal(
      (await runnerRequest(w, runner, '/projects/shop/releases/p-1.0.0/promotions', { to: 'uat' })).status,
      401,
    );
    assert.equal((await runnerRequest(w, runner, '/runners/jobs/claim', { kinds: ['verify-pr'] })).status, 401);
    const blob = files[0];
    const complete = await anon.request('PUT', `/bundles/${pending.id}/blobs/${pending.documents[0].sha256}`, {
      body: blob.bytes,
      headers: { 'content-type': 'application/octet-stream' },
    });
    assertStatus(complete, 204);
    const done = await anon.post(`/bundles/${pending.id}/complete`);
    assert.equal(done.status, 409);
    assert.match(done.body.message, /revoked or has expired/);
    // A runner that has not expired is unaffected (a window of an hour was set at the exchange).
    const live = await ciLogin();
    assertStatus(await anon.request('GET', '/runners/self', { headers: selfCheckHeaders(live.runner) }), 200);
  });

  test('removing an identity disables its ephemeral runners at once, and nothing new can be exchanged for it', async () => {
    const doomed = await w.admin.post('/projects/shop/ci-identities', {
      name: 'doomed',
      issuer: GITHUB,
      claims: { repository: 'acme/doomed' },
      pushStages: ['sit'],
      canCreateReleases: true,
    });
    assertStatus(doomed, 201);
    const a = await ciLogin(github.claims({ repository: 'acme/doomed' }));
    const b = await ciLogin(github.claims({ repository: 'acme/doomed' }));
    assertStatus(a.reply, 200);
    assertStatus(b.reply, 200);
    const anon = new Client(w.server.url);
    const live = manifest('shop', [], { stage: 'sit' });
    assertStatus(await anon.pushBundle(signManifest(live, a.runner), a.runner), 201);
    assert.equal((await w.admin.del(`/projects/shop/ci-identities/${doomed.body.id}`)).status, 204);
    for (const r of [a.runner, b.runner]) {
      assert.equal((await anon.pushBundle(signManifest(manifest('shop', [], { stage: 'sit' }), r), r)).status, 401);
      assert.equal((await createRelease(w, r, releaseBody('doomed-1', { orders: digest('d') }))).status, 401);
      assert.equal((await anon.request('GET', '/runners/self', { headers: selfCheckHeaders(r) })).status, 401);
    }
    assert.equal((await ciLogin(github.claims({ repository: 'acme/doomed' }))).reply.status, 403);
    const [entry] = await audit('ci_identity.deleted');
    assert.equal(entry.details.runnersDisabled, 2);
    // Even a bundle that was pending when the identity was removed cannot be completed: no run comes of it.
    const done = await anon.post(`/bundles/${live.id}/complete`);
    assert.equal(done.status, 409);
    const rows = await w.server.sql.query(`SELECT id FROM runs WHERE runner_id = $1`, [a.reply.body.runnerId]);
    assert.equal(rows.rows.length, 0);
  });

  test('exchange attempts are rate limited per address', async () => {
    const limited = await world({}, { ciJsonFetcher: fetcherFor(github, gitlab) });
    try {
      const anon = new Client(limited.server.url);
      const statuses: number[] = [];
      for (let i = 0; i < 121; i++) statuses.push((await anon.post('/ci/token-exchange', {})).status);
      assert.deepEqual([...new Set(statuses.slice(0, 120))], [400]);
      assert.equal(statuses[120], 429);
    } finally {
      await limited.server.stop();
    }
  }, 60_000);

  test('the server starts with its own issuers and audience', async () => {
    const custom = await startTestServer({
      VGATE_CI_OIDC_ISSUERS: 'https://gitlab.internal.example',
      VGATE_CI_OIDC_AUDIENCE: 'vgate-ci',
    });
    try {
      assert.deepEqual(custom.config.ciOidcIssuers, ['https://gitlab.internal.example']);
      assert.equal(custom.config.ciOidcAudience, 'vgate-ci');
    } finally {
      await custom.stop();
    }
  });
});
