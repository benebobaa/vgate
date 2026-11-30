import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { parse } from 'yaml';
import { startFakeServer, type FakeCiIdentity, type FakeServer } from './fake-vgate-server.ts';
import { EXIT, UsageError, type Result } from './output.ts';
import { push } from './push.ts';
import { CONTRACT_PATTERNS, parseBuilds, promote, releaseCreate, repeatedFlag } from './release.ts';
import type { LoadedCredentials } from './runner.ts';

const ROOT = join(import.meta.dirname, '..');
const FAST = { attempts: 3, baseMs: 1, maxMs: 5 };
const dirs: string[] = [];
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

let server: FakeServer;
before(async () => {
  server = await startFakeServer();
});
after(() => server.close());

const COMMIT = '3e895a6f00c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5';
const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const READ = `vgr_${'R'.repeat(43)}`;
const IDENTITY: FakeCiIdentity = {
  id: randomUUID(),
  name: 'orders deploy pipeline',
  project: 'shop',
  pushStages: ['sit'],
  canCreateReleases: true,
  canPromote: ['uat'],
};

beforeEach(() => {
  server.faults.length = 0;
  server.log.length = 0;
  server.seen.length = 0;
  server.refusals.length = 0;
  server.bundles.clear();
  server.blobs.clear();
  server.puts.clear();
  server.stages = ['sit', 'uat', 'production'];
  server.project = 'shop';
  server.policy.clear();
  server.releases.clear();
  server.readTokens.clear();
  server.readTokens.add(READ);
  server.ciIdentity = undefined;
  server.expectedAudience = '';
  server.githubTokenRequests.length = 0;
  server.exchanges.length = 0;
});

const pem = () =>
  generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

/** An enrolled runner of project shop, as the fake server knows it. */
function enrolled(serverUrl = server.url): LoadedCredentials {
  const { publicKey, privateKey } = pem();
  const keyId = `runner-${randomUUID().slice(0, 8)}`;
  server.runners.set(keyId, { id: randomUUID(), name: 'ci', keyId, project: 'shop', publicKey, revoked: false });
  return { credentials: { server: serverUrl, project: 'shop', keyId, privateKeyPem: privateKey }, source: 'a test' };
}

const posts = (suffix: string) => server.log.filter((r) => r.method === 'POST' && r.path.endsWith(suffix));
const create = (extra: Partial<Parameters<typeof releaseCreate>[0]> = {}) =>
  releaseCreate({
    version: '1.4.0',
    builds: [`orders=${DIGEST_A}`, `payments=${DIGEST_B}`],
    commit: COMMIT,
    credentials: enrolled(),
    env: {},
    configDir: tmp('vgate-cfg-'),
    retry: FAST,
    ...extra,
  });
const text = (r: Result) => `${r.summary}\n${(r.text ?? []).join('\n')}`;

describe('release create: arguments are checked before anything is sent', () => {
  const refused = async (options: Partial<Parameters<typeof releaseCreate>[0]>, message: RegExp) => {
    await assert.rejects(create(options), (error: unknown) => {
      assert.ok(error instanceof UsageError, String(error));
      assert.match(error.message, message);
      return true;
    });
    assert.equal(server.seen.length, 0, 'nothing reached the server');
  };

  it('needs a valid version', async () => {
    await refused({ version: undefined }, /Pass --version/);
    await refused({ version: '' }, /--version needs a value/);
    await refused({ version: '-1.0' }, /--version must be/);
    await refused({ version: 'a/b' }, /--version must be/);
    await refused({ version: 'v'.repeat(65) }, /--version must be/);
  });

  it('needs builds that match the contract: service, sha256 digest, unique, at most 100', async () => {
    await refused({ builds: [] }, /at least one --build/);
    await refused({ builds: ['orders'] }, /needs a digest/);
    await refused({ builds: ['orders=sha256:abc'] }, /needs a digest/);
    await refused({ builds: [`orders=sha256:${'A'.repeat(64)}`] }, /needs a digest/);
    await refused({ builds: [`=${DIGEST_A}`] }, /--build must be/);
    await refused({ builds: [`Orders=${DIGEST_A}`] }, /--build must be/);
    await refused({ builds: [`orders=${DIGEST_A}`, `orders=${DIGEST_B}`] }, /twice/);
    await refused({ builds: Array.from({ length: 101 }, (_, i) => `svc-${i}=${DIGEST_A}`) }, /at most 100/);
  });

  it('needs a full commit id and a change id', async () => {
    await refused({ commit: '3e895a6' }, /full commit id/);
    await refused({ commit: COMMIT.toUpperCase() }, /full commit id/);
    await refused({ commit: '' }, /--commit needs a value/);
    await refused({ change: 'pr-0' }, /--change must be/);
    await refused({ change: 'PR-12' }, /--change must be/);
  });

  it('defaults the commit to HEAD of the checkout, at full length; fails without one', async () => {
    const repo = tmp('vgate-repo-');
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
        cwd: repo,
        encoding: 'utf8',
      });
    git('init', '-q');
    await refused({ commit: undefined, cwd: repo }, /no commit to default to/);
    writeFileSync(join(repo, 'a.txt'), 'a');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'one');
    const head = git('rev-parse', 'HEAD').stdout.trim();
    assert.match(head, /^[0-9a-f]{40}$/);
    const result = await create({ commit: undefined, cwd: repo });
    assert.equal(result.exitCode, EXIT.ok, text(result));
    assert.equal(server.releases.get('1.4.0')!.commitSha, head);
  });

  it('--oidc: github or gitlab; --audience is GitHub only; the server and the project are named', async () => {
    await refused({ oidc: 'bitbucket' }, /--oidc must be github or gitlab/);
    await refused({ oidc: true }, /--oidc must be github or gitlab/);
    await refused({ oidc: 'gitlab', audience: 'x', server: server.url, project: 'shop' }, /GitHub only/);
    await refused({ oidc: 'github', credentials: undefined, project: 'shop' }, /--oidc needs the server/);
    await refused({ oidc: 'github', credentials: undefined, server: server.url }, /--oidc needs the project/);
    await refused({ project: 'Not A Slug' }, /--project must be/);
  });

  it('parseBuilds and repeatedFlag read repeated flags in order, with = or a space', () => {
    assert.deepEqual(parseBuilds([`orders=${DIGEST_A}`]), [{ service: 'orders', digest: DIGEST_A }]);
    assert.deepEqual(
      repeatedFlag(['release', 'create', '--build', 'a=1', '--json', '--build=b=2', '--build', 'c=3'], 'build'),
      ['a=1', 'b=2', 'c=3'],
    );
    assert.deepEqual(repeatedFlag(['release', '--builds', 'x'], 'build'), []);
    assert.throws(() => repeatedFlag(['--build'], 'build'), /--build needs a value/);
    assert.throws(() => repeatedFlag(['--build', '--json'], 'build'), /--build needs a value/);
  });
});

describe('release create: the server answers', () => {
  it('creates a release with a signed request (201 -> exit 0), then the same content is a no-op (200 -> 0)', async () => {
    const credentials = enrolled();
    const first = await create({ credentials, change: 'pr-318' });
    assert.equal(first.exitCode, EXIT.ok, text(first));
    assert.match(
      first.summary,
      /Release 1\.4\.0 created in project shop \(commit 3e895a6f00c1, 2 builds\); it is on stage sit/,
    );
    const stored = server.releases.get('1.4.0')!;
    assert.equal(stored.commitSha, COMMIT);
    assert.equal(stored.changeId, 'pr-318');
    assert.deepEqual(stored.builds, [
      { service: 'orders', digest: DIGEST_A },
      { service: 'payments', digest: DIGEST_B },
    ]);
    // The fake verified the signature over "POST /api/v1/projects/shop/releases <date> <body sha256>".
    const request = server.seen.find((r) => r.method === 'POST')!;
    assert.equal(request.path, '/api/v1/projects/shop/releases');
    assert.equal(request.headers['x-vgate-runner'], credentials.credentials.keyId);
    assert.match(String(request.headers['x-vgate-content-sha256']), /^[0-9a-f]{64}$/);
    const again = await create({ credentials, change: 'pr-318' });
    assert.equal(again.exitCode, EXIT.ok, text(again));
    assert.match(again.summary, /already exists/);
    assert.equal((again.data as { created: boolean }).created, false);
  });

  it('other content under the same version is refused (409 -> exit 1) and the first release stands', async () => {
    const credentials = enrolled();
    assert.equal((await create({ credentials })).exitCode, EXIT.ok);
    const result = await create({ credentials, builds: [`orders=${DIGEST_B}`, `payments=${DIGEST_A}`] });
    assert.equal(result.exitCode, EXIT.failed, text(result));
    assert.match(result.summary, /HTTP 409.*other content/);
    assert.equal(server.releases.get('1.4.0')!.builds[0].digest, DIGEST_A);
    assert.equal(posts('/releases').length, 2, 'a 4xx is the answer: not retried');
  });

  it('a project with no ladder answers 409 (exit 1) with what to do', async () => {
    server.stages = null;
    const result = await create();
    assert.equal(result.exitCode, EXIT.failed, text(result));
    assert.match(result.summary, /no stage ladder/);
    assert.match(result.next.join(' '), /stage ladder/);
  });

  it('a version with + signs the path it sends', async () => {
    const result = await create({ version: '1.4.0+build.5' });
    assert.equal(result.exitCode, EXIT.ok, text(result));
    const promoted = await promote({
      release: '1.4.0+build.5',
      to: 'uat',
      credentials: enrolled(),
      env: {},
      retry: FAST,
    });
    assert.equal(promoted.exitCode, EXIT.ok, text(promoted));
  });

  it('retries a 5xx and a dropped connection (creating twice is safe), not a 4xx', async () => {
    server.faults.push({ method: 'POST', path: '/releases', status: 503, times: 1 });
    server.faults.push({ method: 'POST', path: '/releases', drop: true, times: 1 });
    const ok = await create();
    assert.equal(ok.exitCode, EXIT.ok, text(ok));
    assert.equal(posts('/releases').length, 3);
    server.log.length = 0;
    server.faults.push({ method: 'POST', path: '/releases', status: 400, times: 5 });
    const bad = await create({ version: '1.5.0' });
    assert.equal(bad.exitCode, EXIT.failed, text(bad));
    assert.equal(posts('/releases').length, 1, 'a 400 is the server deciding: sent once');
    server.faults.length = 0;
    server.log.length = 0;
    server.faults.push({ method: 'POST', path: '/releases', status: 502, times: 10 });
    const down = await create({ version: '1.6.0' });
    assert.equal(down.exitCode, EXIT.notReady, text(down));
    assert.equal(posts('/releases').length, FAST.attempts);
  });

  it('an unreachable server is exit 3; no credentials is exit 3 and sends nothing', async () => {
    const down = await create({
      credentials: enrolled('http://127.0.0.1:1'),
      retry: { attempts: 2, baseMs: 1, maxMs: 2 },
    });
    assert.equal(down.exitCode, EXIT.notReady, text(down));
    assert.match(down.summary, /cannot be reached/);
    const none = await create({ credentials: undefined });
    assert.equal(none.exitCode, EXIT.notReady, text(none));
    assert.match(none.summary, /no runner credentials/);
    assert.equal(server.seen.length, 0);
  });

  it('prints the server message with control characters escaped', async () => {
    server.faults.push({
      method: 'POST',
      path: '/releases',
      status: 409,
      body: { error: 'conflict', message: 'bad\nFAKE LINE‮' },
    });
    const result = await create();
    assert.doesNotMatch(result.summary, /[\n‮]/);
    assert.match(result.summary, /bad\\u000aFAKE LINE\\u202e/);
  });
});

describe('promote', () => {
  const promoteTo = (to: string, extra: Partial<Parameters<typeof promote>[0]> = {}) =>
    promote({
      release: '1.4.0',
      to,
      credentials: enrolled(),
      env: {},
      configDir: tmp('vgate-cfg-'),
      retry: FAST,
      ...extra,
    });

  it('arguments are checked before anything is sent', async () => {
    const usage = (options: Partial<Parameters<typeof promote>[0]>, message: RegExp) =>
      assert.rejects(promote({ env: {}, retry: FAST, ...options }), (error: unknown) => {
        assert.ok(error instanceof UsageError, String(error));
        assert.match(error.message, message);
        return true;
      });
    await usage({ to: 'uat' }, /Pass --release/);
    await usage({ release: '1.4.0' }, /Pass --to/);
    await usage({ release: 'a b', to: 'uat' }, /--release must be/);
    await usage({ release: '1.4.0', to: 'UAT' }, /--to must be/);
    await usage({ release: '1.4.0', to: '' }, /--to needs a value/);
    await usage({ release: '1.4.0', to: 'uat', check: true }, /--check needs the server/);
    await usage({ release: '1.4.0', to: 'uat', check: true, server: server.url }, /--check needs the project/);
    await usage(
      { release: '1.4.0', to: 'uat', check: true, server: server.url, project: 'shop', oidc: 'github' },
      /signs nothing/,
    );
    await usage({ release: '1.4.0', to: 'uat', oidc: 'nope', server: server.url, project: 'shop' }, /--oidc must be/);
    assert.equal(server.seen.length, 0);
  });

  it('records the promotion when eligible (201 -> exit 0), and again is a no-op (200 -> 0)', async () => {
    const credentials = enrolled();
    await create({ credentials });
    const first = await promoteTo('uat', { credentials });
    assert.equal(first.exitCode, EXIT.ok, text(first));
    assert.match(first.summary, /promoted to uat/);
    assert.ok(server.releases.get('1.4.0')!.promoted.has('uat'));
    const again = await promoteTo('uat', { credentials });
    assert.equal(again.exitCode, EXIT.ok, text(again));
    assert.match(again.summary, /already promoted/);
  });

  it('refuses a release that is not eligible (409 -> exit 1) and prints the reasons', async () => {
    await create();
    server.policy.set('uat', { state: 'waiting', reasons: ['orders has no decision yet', 'sign-off: 0 of 1'] });
    const result = await promoteTo('uat');
    assert.equal(result.exitCode, EXIT.failed, text(result));
    assert.match(result.summary, /Not promoted: release 1\.4\.0 is not eligible for uat/);
    assert.deepEqual(result.text, ['  - orders has no decision yet', '  - sign-off: 0 of 1']);
    assert.deepEqual((result.data as { reasons: string[] }).reasons, [
      'orders has no decision yet',
      'sign-off: 0 of 1',
    ]);
    assert.ok(!server.releases.get('1.4.0')!.promoted.has('uat'));
    assert.equal(posts('/promotions').length, 1, 'a 409 is the answer: not retried');
    // Skipping a stage is refused too.
    const skip = await promoteTo('production');
    assert.equal(skip.exitCode, EXIT.failed, text(skip));
    assert.match(text(skip), /uat is not promoted/);
  });

  it('a 404, a 403 and a stage that is not on the ladder are exit 1; an unreachable server is 3', async () => {
    const missing = await promoteTo('uat');
    assert.equal(missing.exitCode, EXIT.failed, text(missing));
    assert.match(missing.summary, /HTTP 404/);
    await create();
    const unknown = await promoteTo('qa');
    assert.equal(unknown.exitCode, EXIT.failed, text(unknown));
    assert.match(unknown.summary, /not a stage of the ladder/);
    const down = await promoteTo('uat', {
      credentials: enrolled('http://127.0.0.1:1'),
      retry: { attempts: 2, baseMs: 1, maxMs: 2 },
    });
    assert.equal(down.exitCode, EXIT.notReady, text(down));
    const none = await promoteTo('uat', { credentials: undefined });
    assert.equal(none.exitCode, EXIT.notReady, text(none));
    assert.match(none.summary, /no runner credentials/);
  });

  describe('--check', () => {
    const checkTo = (
      to: string,
      env: NodeJS.ProcessEnv = { VGATE_READ_TOKEN: READ },
      extra: Partial<Parameters<typeof promote>[0]> = {},
    ) =>
      promote({
        release: '1.4.0',
        to,
        check: true,
        server: server.url,
        project: 'shop',
        env,
        configDir: tmp('vgate-cfg-'),
        retry: FAST,
        ...extra,
      });

    it('exits 0 when the stage is promoted or eligible, 1 with the reasons when not', async () => {
      await create();
      const promoted = await checkTo('sit');
      assert.equal(promoted.exitCode, EXIT.ok, text(promoted));
      assert.match(promoted.summary, /is promoted to sit/);
      const eligible = await checkTo('uat');
      assert.equal(eligible.exitCode, EXIT.ok, text(eligible));
      assert.match(eligible.summary, /is eligible for uat/);
      assert.equal((eligible.data as { state: string }).state, 'eligible');
      assert.deepEqual(eligible.next, ['vgate promote --release 1.4.0 --to uat']);

      server.policy.set('uat', { state: 'blocked', reasons: ['orders failed at sit: 2 tests failed'] });
      const blocked = await checkTo('uat');
      assert.equal(blocked.exitCode, EXIT.failed, text(blocked));
      assert.match(blocked.summary, /may not go to uat \(blocked\): orders failed at sit/);
      assert.deepEqual(blocked.text, ['  - orders failed at sit: 2 tests failed']);
      assert.deepEqual((blocked.data as { reasons: string[] }).reasons, ['orders failed at sit: 2 tests failed']);

      const notReached = await checkTo('production');
      assert.equal(notReached.exitCode, EXIT.failed, text(notReached));
      assert.match(text(notReached), /not-reached/);
      assert.match(text(notReached), /uat is not promoted/);

      const unknown = await checkTo('qa');
      assert.equal(unknown.exitCode, EXIT.failed, text(unknown));
      assert.match(unknown.summary, /not a stage of the ladder \(sit, uat, production\)/);
    });

    it('reads with the read token and never signs: no key is loaded, no signature header is sent', async () => {
      await create();
      server.seen.length = 0;
      const configDir = tmp('vgate-empty-cfg-');
      const result = await checkTo('uat', { VGATE_READ_TOKEN: READ }, { configDir });
      assert.equal(result.exitCode, EXIT.ok, text(result));
      assert.equal(server.seen.length, 1);
      const [request] = server.seen;
      assert.equal(request.method, 'GET');
      assert.equal(request.path, '/api/v1/projects/shop/releases/1.4.0');
      assert.equal(request.headers.authorization, `Bearer ${READ}`);
      for (const name of Object.keys(request.headers)) assert.doesNotMatch(name, /^x-vgate-/);
      assert.deepEqual(readdirSync(configDir), []);
    });

    it('server and project come from VGATE_SERVER and VGATE_PROJECT_SLUG too', async () => {
      await create();
      const result = await promote({
        release: '1.4.0',
        to: 'uat',
        check: true,
        env: { VGATE_READ_TOKEN: READ, VGATE_SERVER: server.url, VGATE_PROJECT_SLUG: 'shop' },
        retry: FAST,
      });
      assert.equal(result.exitCode, EXIT.ok, text(result));
    });

    it('without a (well-formed) read token nothing is sent: exit 3', async () => {
      const none = await checkTo('uat', {});
      assert.equal(none.exitCode, EXIT.notReady, text(none));
      assert.match(none.summary, /no read token/);
      const odd = await checkTo('uat', { VGATE_READ_TOKEN: 'hunter2-hunter2' });
      assert.equal(odd.exitCode, EXIT.notReady, text(odd));
      assert.doesNotMatch(text(odd), /hunter2/);
      assert.equal(server.seen.length, 0);
    });

    it('a refused token, a missing release and a project without a ladder are exit 1', async () => {
      await create();
      const other = await checkTo('uat', { VGATE_READ_TOKEN: `vgr_${'x'.repeat(43)}` });
      assert.equal(other.exitCode, EXIT.failed, text(other));
      assert.match(other.summary, /HTTP 401/);
      server.readTokens.add(READ);
      const gone = await checkTo('uat', undefined, { release: '9.9.9' });
      assert.equal(gone.exitCode, EXIT.failed, text(gone));
      assert.match(gone.summary, /HTTP 404/);
      server.stages = null;
      const none = await checkTo('uat');
      assert.equal(none.exitCode, EXIT.failed, text(none));
      assert.match(none.summary, /no stage ladder/);
    });

    it('an unreachable or failing server is exit 3, after retries only for 5xx and 429', async () => {
      await create();
      const down = await checkTo('uat', undefined, {
        server: 'http://127.0.0.1:1',
        retry: { attempts: 2, baseMs: 1, maxMs: 2 },
      });
      assert.equal(down.exitCode, EXIT.notReady, text(down));
      assert.match(down.summary, /cannot be reached/);
      server.log.length = 0;
      server.faults.push({ method: 'GET', path: '/releases/1.4.0', status: 503, times: 2 });
      const recovered = await checkTo('uat');
      assert.equal(recovered.exitCode, EXIT.ok, text(recovered));
      assert.equal(server.log.filter((r) => r.method === 'GET').length, 3);
      server.log.length = 0;
      server.faults.push({ method: 'GET', path: '/releases/1.4.0', status: 500, times: 10 });
      const failing = await checkTo('uat');
      assert.equal(failing.exitCode, EXIT.notReady, text(failing));
      assert.equal(server.log.filter((r) => r.method === 'GET').length, FAST.attempts);
      server.faults.length = 0;
      server.log.length = 0;
      server.faults.push({ method: 'GET', path: '/releases/1.4.0', status: 404, times: 10 });
      const answered = await checkTo('uat');
      assert.equal(answered.exitCode, EXIT.failed, text(answered));
      assert.equal(server.log.filter((r) => r.method === 'GET').length, 1, 'a 404 is the answer: asked once');
    });

    it('never prints the read token, even when the server echoes it', async () => {
      server.faults.push({
        method: 'GET',
        path: '/releases/1.4.0',
        status: 401,
        body: { error: 'unauthorized', message: `token ${READ} is not valid` },
      });
      const result = await checkTo('uat');
      assert.equal(result.exitCode, EXIT.failed, text(result));
      assert.ok(!JSON.stringify(result).includes(READ));
      assert.ok(!text(result).includes(READ));
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// --oidc

/** The key pair a test hands the exchange, so it knows exactly which bytes must never be printed. */
const KNOWN = pem();
const generateKey = () => ({ publicKey: KNOWN.publicKey, privateKey: KNOWN.privateKey });

const githubEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ACTIONS_ID_TOKEN_REQUEST_URL: server.githubTokenUrl,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: server.githubRequestToken,
  ...extra,
});

/** Everything a result can show, as text. */
const everything = (result: Result) => `${JSON.stringify(result)}\n${(result.text ?? []).join('\n')}`;

function assertNoSecrets(result: Result, extra: string[] = []) {
  const shown = everything(result);
  const secrets = [
    KNOWN.privateKey,
    KNOWN.privateKey.split('\n')[1],
    Buffer.from(KNOWN.privateKey).toString('base64'),
    server.githubRequestToken,
    ...server.exchanges.map((e) => e.idToken),
    ...extra,
  ];
  for (const secret of secrets) assert.ok(!shown.includes(secret), `a secret was printed: ${secret.slice(0, 24)}...`);
  assert.doesNotMatch(shown, /PRIVATE KEY/);
  assert.doesNotMatch(shown, /eyJ[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\./);
}

describe('--oidc github', () => {
  const viaGithub = (extra: Partial<Parameters<typeof releaseCreate>[0]> = {}) =>
    create({
      credentials: undefined,
      oidc: 'github',
      server: server.url,
      project: 'shop',
      env: githubEnv(),
      generateKey,
      ...extra,
    });

  it('asks GitHub for a token for the server URL, exchanges it with a fresh public key, and signs with the key', async () => {
    server.ciIdentity = IDENTITY;
    const result = await viaGithub();
    assert.equal(result.exitCode, EXIT.ok, text(result));
    assert.equal(server.githubTokenRequests.length, 1);
    const [request] = server.githubTokenRequests;
    assert.equal(request.audience, server.url, 'the audience is the server URL by default');
    assert.equal(request.authorization, `bearer ${server.githubRequestToken}`);
    assert.match(request.url, /^\/_github\/token\?api-version=2\.0&audience=/, "GitHub's own query is kept");
    assert.equal(server.exchanges.length, 1);
    assert.equal(server.exchanges[0].project, 'shop');
    // The public key is base64 DER SPKI of an Ed25519 key: the one the test supplied.
    const key = createPublicKey({
      key: Buffer.from(server.exchanges[0].publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    });
    assert.equal(key.asymmetricKeyType, 'ed25519');
    assert.equal(
      key.export({ type: 'spki', format: 'pem' }).toString(),
      createPublicKey(KNOWN.publicKey).export({ type: 'spki', format: 'pem' }).toString(),
    );
    // The release was signed by the ephemeral runner, created by the identity.
    assert.equal(server.releases.get('1.4.0')!.createdBy.type, 'ci');
    assert.equal((result.data as { ciIdentity: { name: string } }).ciIdentity.name, 'orders deploy pipeline');
    assertNoSecrets(result);
  });

  it('the audience: --audience, else VGATE_OIDC_AUDIENCE, else the server URL', async () => {
    server.ciIdentity = IDENTITY;
    server.expectedAudience = 'https://audience.example.com/vgate';
    const flag = await viaGithub({
      audience: 'https://audience.example.com/vgate',
      env: githubEnv({ VGATE_OIDC_AUDIENCE: 'https://other.example.com' }),
    });
    assert.equal(flag.exitCode, EXIT.ok, text(flag));
    assert.equal(server.githubTokenRequests.at(-1)!.audience, 'https://audience.example.com/vgate');
    const fromEnv = await viaGithub({
      version: '1.5.0',
      env: githubEnv({ VGATE_OIDC_AUDIENCE: 'https://audience.example.com/vgate' }),
    });
    assert.equal(fromEnv.exitCode, EXIT.ok, text(fromEnv));
    assert.equal(server.githubTokenRequests.at(-1)!.audience, 'https://audience.example.com/vgate');
    const byDefault = await viaGithub({ version: '1.6.0' });
    assert.equal(byDefault.exitCode, EXIT.failed, 'the server expects another audience: refused');
    assert.equal(server.githubTokenRequests.at(-1)!.audience, server.url);
    assert.match(byDefault.summary, /audience/);
  });

  it('without id-token: write there is no token to ask for: exit 3, nothing sent, and it says what to add', async () => {
    server.ciIdentity = IDENTITY;
    const result = await viaGithub({ env: {} });
    assert.equal(result.exitCode, EXIT.notReady, text(result));
    assert.match(result.summary, /id-token: write/);
    const noBearer = await viaGithub({ env: { ACTIONS_ID_TOKEN_REQUEST_URL: server.githubTokenUrl } });
    assert.equal(noBearer.exitCode, EXIT.notReady);
    assert.equal(server.seen.length, 0);
  });

  it('the request bearer never travels over plain http to another host', async () => {
    const result = await viaGithub({
      env: githubEnv({ ACTIONS_ID_TOKEN_REQUEST_URL: 'http://token.example.com/token?api-version=2.0' }),
    });
    assert.equal(result.exitCode, EXIT.notReady, text(result));
    assert.match(result.summary, /must be an https URL/);
    assert.equal(server.seen.length, 0);
  });

  it('the identity decides: no identity or no match is 403 (exit 1); a CI identity without canCreateReleases cannot create', async () => {
    const none = await viaGithub();
    assert.equal(none.exitCode, EXIT.failed, text(none));
    assert.match(none.summary, /HTTP 403/);
    assert.equal(server.releases.size, 0);
    server.ciIdentity = { ...IDENTITY, canCreateReleases: false };
    const denied = await viaGithub();
    assert.equal(denied.exitCode, EXIT.failed, text(denied));
    assert.match(denied.summary, /HTTP 403.*may not create releases/);
    assert.match(denied.next.join(' '), /canCreateReleases/);
    assertNoSecrets(denied);
  });

  it('promotes only to the stages the identity lists (403 otherwise), with the ephemeral credential', async () => {
    server.ciIdentity = IDENTITY;
    assert.equal((await viaGithub()).exitCode, EXIT.ok);
    const promoteVia = (to: string) =>
      promote({
        release: '1.4.0',
        to,
        oidc: 'github',
        server: server.url,
        project: 'shop',
        env: githubEnv(),
        retry: FAST,
        generateKey,
      });
    const ok = await promoteVia('uat');
    assert.equal(ok.exitCode, EXIT.ok, text(ok));
    assert.equal(server.releases.get('1.4.0')!.promoted.size, 2);
    const denied = await promoteVia('production');
    assert.equal(denied.exitCode, EXIT.failed, text(denied));
    assert.match(denied.summary, /HTTP 403/);
    assert.match(denied.next.join(' '), /canPromote/);
    assertNoSecrets(ok);
    assertNoSecrets(denied);
  });

  it('retries the token request and the exchange only where that is safe', async () => {
    server.ciIdentity = IDENTITY;
    // GitHub's token endpoint: a 503 is retried (asking again is harmless).
    server.faults.push({ method: 'GET', path: '/_github/token', status: 503, times: 1 });
    const recovered = await viaGithub();
    assert.equal(recovered.exitCode, EXIT.ok, text(recovered));
    assert.equal(server.log.filter((r) => r.path === '/_github/token').length, 2);
    // The exchange: a 503 (busy) is retried with the same token, which was not used.
    server.log.length = 0;
    server.faults.push({ method: 'POST', path: '/ci/token-exchange', status: 503, times: 1 });
    const busy = await viaGithub({ version: '1.5.0' });
    assert.equal(busy.exitCode, EXIT.ok, text(busy));
    assert.equal(posts('/ci/token-exchange').length, 2);
    // A 500 may have used the token (it is single-use): never sent twice. Exit 3.
    server.log.length = 0;
    server.faults.push({ method: 'POST', path: '/ci/token-exchange', status: 500, times: 5 });
    const failed = await viaGithub({ version: '1.6.0' });
    assert.equal(failed.exitCode, EXIT.notReady, text(failed));
    assert.equal(posts('/ci/token-exchange').length, 1);
    // A connection lost after the request was sent: the token may be spent, so no retry. Exit 3.
    server.log.length = 0;
    server.faults.length = 0;
    server.faults.push({ method: 'POST', path: '/ci/token-exchange', drop: true, times: 5 });
    const lost = await viaGithub({ version: '1.7.0' });
    assert.equal(lost.exitCode, EXIT.notReady, text(lost));
    assert.match(lost.summary, /token may be spent/);
    assert.equal(posts('/ci/token-exchange').length, 1);
    // A 4xx is the server's answer: sent once.
    server.log.length = 0;
    server.faults.length = 0;
    server.faults.push({ method: 'POST', path: '/ci/token-exchange', status: 403, times: 5 });
    const refused = await viaGithub({ version: '1.8.0' });
    assert.equal(refused.exitCode, EXIT.failed, text(refused));
    assert.equal(posts('/ci/token-exchange').length, 1);
    for (const r of [recovered, busy, failed, lost, refused]) assertNoSecrets(r);
  });

  it('an unreachable server is exit 3 with nothing signed', async () => {
    const result = await viaGithub({ server: 'http://127.0.0.1:1', retry: { attempts: 2, baseMs: 1, maxMs: 2 } });
    assert.equal(result.exitCode, EXIT.notReady, text(result));
  });

  it('never prints the key or the tokens, even when the server echoes the ID token (a replayed token)', async () => {
    server.ciIdentity = IDENTITY;
    // The fake's 401 for a token it already exchanged quotes the token. Replay one by exchanging it twice.
    const idToken = server.issueIdToken(server.url);
    const replay = await create({
      credentials: undefined,
      oidc: 'gitlab',
      server: server.url,
      project: 'shop',
      env: { VGATE_ID_TOKEN: idToken },
      generateKey,
    });
    assert.equal(replay.exitCode, EXIT.ok, text(replay));
    const again = await create({
      version: '1.5.0',
      credentials: undefined,
      oidc: 'gitlab',
      server: server.url,
      project: 'shop',
      env: { VGATE_ID_TOKEN: idToken },
      generateKey,
    });
    assert.equal(again.exitCode, EXIT.failed, text(again));
    assert.match(again.summary, /HTTP 401/);
    assert.ok(
      server.refusals.some((message) => message.includes(idToken)),
      'the server did echo the token',
    );
    assert.ok(!everything(again).includes(idToken), 'and the result does not');
    assertNoSecrets(again, [idToken]);
    // The server echoing the request bearer and a private-key-shaped value is scrubbed as well.
    server.faults.push({
      method: 'POST',
      path: '/ci/token-exchange',
      status: 403,
      body: { error: 'forbidden', message: `denied ${server.githubRequestToken} ${KNOWN.privateKey}` },
    });
    const echoed = await viaGithub({ version: '1.6.0' });
    assert.equal(echoed.exitCode, EXIT.failed, text(echoed));
    assertNoSecrets(echoed);
  });

  it('writes nothing to disk: no credentials file, nothing in the reports', async () => {
    server.ciIdentity = IDENTITY;
    const configDir = tmp('vgate-oidc-cfg-');
    const cwd = tmp('vgate-oidc-cwd-');
    const before = readdirSync(cwd);
    const result = await viaGithub({ configDir, cwd });
    assert.equal(result.exitCode, EXIT.ok, text(result));
    assert.deepEqual(readdirSync(configDir), []);
    assert.deepEqual(readdirSync(cwd), before);
  });
});

describe('--oidc gitlab', () => {
  const viaGitlab = (extra: Partial<Parameters<typeof releaseCreate>[0]> = {}) =>
    create({
      credentials: undefined,
      oidc: 'gitlab',
      server: server.url,
      project: 'shop',
      env: { VGATE_ID_TOKEN: server.issueIdToken(server.url) },
      generateKey,
      ...extra,
    });

  it('reads VGATE_ID_TOKEN (no request to any token service), exchanges it and signs with the ephemeral key', async () => {
    server.ciIdentity = IDENTITY;
    const result = await viaGitlab();
    assert.equal(result.exitCode, EXIT.ok, text(result));
    assert.equal(server.githubTokenRequests.length, 0);
    assert.equal(server.exchanges.length, 1);
    assert.equal(server.releases.get('1.4.0')!.createdBy.type, 'ci');
    assertNoSecrets(result);
  });

  it('without VGATE_ID_TOKEN: exit 3 and it says to declare id_tokens; a token that is not a JWT is refused', async () => {
    const none = await viaGitlab({ env: {} });
    assert.equal(none.exitCode, EXIT.notReady, text(none));
    assert.match(none.summary, /id_tokens:/);
    const odd = await viaGitlab({ env: { VGATE_ID_TOKEN: 'not-a-jwt-but-secret-looking-value' } });
    assert.equal(odd.exitCode, EXIT.notReady, text(odd));
    assert.doesNotMatch(text(odd), /secret-looking/);
    assert.equal(server.seen.length, 0);
  });

  it('a token for another audience, and a token the server does not know, are refused (exit 1)', async () => {
    server.ciIdentity = IDENTITY;
    const wrong = await viaGitlab({ env: { VGATE_ID_TOKEN: server.issueIdToken('https://elsewhere.example.com') } });
    assert.equal(wrong.exitCode, EXIT.failed, text(wrong));
    assert.match(wrong.summary, /audience/);
    const forged = await viaGitlab({ env: { VGATE_ID_TOKEN: 'aaa.bbb.ccc' } });
    assert.equal(forged.exitCode, EXIT.failed, text(forged));
    assert.equal(server.releases.size, 0);
  });
});

describe('push --oidc', () => {
  function reports() {
    const dir = tmp('vgate-reports-');
    writeFileSync(
      join(dir, 'guard.json'),
      JSON.stringify({
        schema: 'vgate.guard/1',
        service: 'orders',
        base: 'origin/main',
        head: { sha: COMMIT, dirty: false, fingerprint: 'e'.repeat(64) },
        decision: 'needs-human',
        findings: [{ rule: 'tests', file: 'x' }],
        info: [],
      }),
    );
    return dir;
  }
  const pushVia = (dir: string, extra: Partial<Parameters<typeof push>[1]> = {}) =>
    push(undefined, {
      dryRun: false,
      reports: dir,
      oidc: 'github',
      server: server.url,
      project: 'shop',
      stage: 'sit',
      env: githubEnv(),
      configDir: tmp('vgate-cfg-'),
      retry: FAST,
      ...extra,
    });

  it('exchanges the job token, then pushes the bundle signed by the ephemeral key, to the stages the identity lists', async () => {
    server.ciIdentity = IDENTITY;
    const dir = reports();
    const before = readdirSync(dir);
    const result = await pushVia(dir);
    assert.equal(result.exitCode, EXIT.ok, text(result));
    assert.equal(server.exchanges.length, 1);
    assert.equal(server.githubTokenRequests[0].audience, server.url);
    assert.equal(server.bundles.size, 1);
    assert.equal([...server.bundles.values()][0].manifest.stage, 'sit');
    assert.equal((result.data as { ciIdentity: string }).ciIdentity, 'orders deploy pipeline');
    assert.deepEqual(readdirSync(dir), before, 'nothing was written to the reports');
    assertNoSecrets(result);
  });

  it('a stage the identity may not push to is refused before any bundle is sent (exit 1)', async () => {
    server.ciIdentity = IDENTITY;
    const result = await pushVia(reports(), { stage: 'uat' });
    assert.equal(result.exitCode, EXIT.failed, text(result));
    assert.match(result.summary, /may push to sit, not uat/);
    assert.equal(server.bundles.size, 0);
  });

  it('needs the server and the project, names a provider, and a dry run contacts nothing', async () => {
    const dir = reports();
    await assert.rejects(pushVia(dir, { server: undefined, env: githubEnv() }), /--oidc needs the server/);
    await assert.rejects(pushVia(dir, { project: undefined }), /--oidc needs the project/);
    await assert.rejects(pushVia(dir, { oidc: 'jenkins' }), /--oidc must be github or gitlab/);
    await assert.rejects(pushVia(dir, { oidc: 'gitlab', audience: 'x' }), /GitHub only/);
    await assert.rejects(pushVia(dir, { oidc: undefined, audience: 'x' }), /goes with --oidc github/);
    const dry = await pushVia(dir, { dryRun: true, server: undefined, project: undefined });
    assert.equal(dry.exitCode, EXIT.ok, text(dry));
    assert.equal(server.seen.length, 0);
  });

  it('an exchange the server refuses is exit 1 and sends no bundle; no OIDC token is exit 3', async () => {
    const refused = await pushVia(reports());
    assert.equal(refused.exitCode, EXIT.failed, text(refused));
    assert.match(refused.summary, /Nothing was pushed: the server refused the CI token exchange \(HTTP 403\)/);
    const noToken = await pushVia(reports(), { env: {} });
    assert.equal(noToken.exitCode, EXIT.notReady, text(noToken));
    assert.match(noToken.summary, /id-token: write/);
    assert.equal(server.bundles.size, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The command line itself

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cli(args: string[], env: Record<string, string>, cwd: string): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(join(ROOT, 'node_modules', '.bin', 'tsx'), [join(ROOT, 'cli', 'main.ts'), ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? '', HOME: cwd, XDG_CONFIG_HOME: join(cwd, '.config'), ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('the vgate command', () => {
  let home: string;
  before(() => {
    home = tmp('vgate-cli-');
    mkdirSync(join(home, 'work'));
  });
  const work = () => join(home, 'work');

  it('help lists release and promote with their flags', async () => {
    const ran = await cli(['help', '--json'], {}, work());
    assert.equal(ran.code, 0, ran.stderr);
    const help = JSON.parse(ran.stdout) as { data: { commands: Array<{ name: string; usage: string }> } };
    const names = help.data.commands.map((c) => c.name);
    assert.ok(names.includes('release') && names.includes('promote'));
    assert.match(help.data.commands.find((c) => c.name === 'push')!.usage, /--oidc github\|gitlab/);
    assert.match(help.data.commands.find((c) => c.name === 'promote')!.usage, /--check/);
  });

  it('release create --version <v> takes a value (it is not the version flag); vgate --version still prints the build', async () => {
    const bad = await cli(['release', 'create', '--version'], {}, work());
    assert.equal(bad.code, EXIT.usage, bad.stdout);
    assert.match(bad.stdout, /--version needs a value/);
    const own = await cli(['--version', '--json'], {}, work());
    assert.equal(own.code, 0, own.stderr);
    assert.equal((JSON.parse(own.stdout) as { command: string }).command, 'version');
  });

  it('release create with a repeated --build, --oidc github and --json: the result is JSON and holds no secret', async () => {
    server.ciIdentity = IDENTITY;
    const ran = await cli(
      [
        'release',
        'create',
        '--version',
        '2.0.0',
        '--build',
        `orders=${DIGEST_A}`,
        '--build',
        `payments=${DIGEST_B}`,
        '--commit',
        COMMIT,
        '--change',
        'pr-7',
        '--oidc',
        'github',
        '--server',
        server.url,
        '--project',
        'shop',
        '--json',
      ],
      {
        ACTIONS_ID_TOKEN_REQUEST_URL: server.githubTokenUrl,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: server.githubRequestToken,
      },
      work(),
    );
    assert.equal(ran.code, EXIT.ok, `${ran.stdout}\n${ran.stderr}`);
    const result = JSON.parse(ran.stdout) as { command: string; ok: boolean; exitCode: number };
    assert.deepEqual([result.command, result.ok, result.exitCode], ['release create', true, 0]);
    assert.equal(server.releases.get('2.0.0')!.builds.length, 2);
    assert.equal(server.releases.get('2.0.0')!.changeId, 'pr-7');
    const out = `${ran.stdout}\n${ran.stderr}`;
    for (const secret of [server.githubRequestToken, server.exchanges[0].idToken])
      assert.ok(!out.includes(secret), 'a token was printed');
    assert.doesNotMatch(out, /PRIVATE KEY/);
    // Nothing was written: no credentials directory, no file in the working directory.
    assert.deepEqual(readdirSync(home).sort(), ['work']);
    assert.deepEqual(readdirSync(work()), []);
  });

  it('promote --check reads with VGATE_READ_TOKEN from the environment: exit 0, 1 and 3', async () => {
    const env = { VGATE_READ_TOKEN: READ, VGATE_SERVER: server.url, VGATE_PROJECT_SLUG: 'shop' };
    assert.equal((await create({ version: '3.0.0' })).exitCode, EXIT.ok);
    const eligible = await cli(['promote', '--release', '3.0.0', '--to', 'uat', '--check', '--json'], env, work());
    assert.equal(eligible.code, 0, eligible.stdout);
    server.policy.set('uat', { state: 'waiting', reasons: ['sign-off: 0 of 1'] });
    const waiting = await cli(['promote', '--release', '3.0.0', '--to', 'uat', '--check'], env, work());
    assert.equal(waiting.code, 1, waiting.stdout);
    assert.match(waiting.stdout, /- sign-off: 0 of 1/);
    const noToken = await cli(
      ['promote', '--release', '3.0.0', '--to', 'uat', '--check'],
      { ...env, VGATE_READ_TOKEN: '' },
      work(),
    );
    assert.equal(noToken.code, 3, noToken.stdout);
    assert.match(noToken.stdout, /no read token/);
    const usage = await cli(['promote', '--release', '3.0.0', '--check'], env, work());
    assert.equal(usage.code, EXIT.usage, usage.stdout);
    assert.ok(!`${eligible.stdout}${waiting.stdout}${noToken.stdout}${usage.stdout}`.includes(READ));
    // The checks signed nothing and carried no key.
    const gets = server.seen.filter((r) => r.method === 'GET');
    assert.ok(gets.length >= 2);
    for (const r of gets) assert.ok(!Object.keys(r.headers).some((h) => h.startsWith('x-vgate-')));
  });

  it('release create without an OIDC token or a key: exit 3 and a message that says what is missing', async () => {
    const ran = await cli(
      [
        'release',
        'create',
        '--version',
        '4.0.0',
        '--build',
        `orders=${DIGEST_A}`,
        '--commit',
        COMMIT,
        '--oidc',
        'gitlab',
        '--server',
        server.url,
        '--project',
        'shop',
      ],
      {},
      work(),
    );
    assert.equal(ran.code, EXIT.notReady, ran.stdout);
    assert.match(ran.stdout, /VGATE_ID_TOKEN is not set/);
    const noKey = await cli(
      [
        'release',
        'create',
        '--version',
        '4.0.0',
        '--build',
        `orders=${DIGEST_A}`,
        '--commit',
        COMMIT,
        '--server',
        server.url,
      ],
      {},
      work(),
    );
    assert.equal(noKey.code, EXIT.notReady, noKey.stdout);
    assert.match(noKey.stdout, /no runner credentials/);
  });
});

describe('the contract', () => {
  // A check of this repository's coherence: the unpacked runtime (`vgate gate` self-tests in a user's project) carries
  // the CLI but not the server's contract, so there it has nothing to compare and is skipped.
  const contract = join(ROOT, 'apps/server/openapi.yaml');
  it('the patterns this CLI checks are the ones in apps/server/openapi.yaml', { skip: !existsSync(contract) }, () => {
    interface Schema {
      pattern?: string;
      properties?: Record<string, Schema>;
      allOf?: Schema[];
    }
    const spec = parse(readFileSync(contract, 'utf8')) as {
      components: { schemas: Record<string, Schema> };
    };
    const schemas = spec.components.schemas;
    const property = (schema: string, name: string) => schemas[schema].properties?.[name].pattern;
    assert.equal(schemas.ReleaseVersionString.pattern, CONTRACT_PATTERNS.ReleaseVersionString.source);
    assert.equal(schemas.BuildDigest.pattern, CONTRACT_PATTERNS.BuildDigest.source);
    assert.equal(schemas.StageName.pattern, CONTRACT_PATTERNS.StageName.source);
    assert.equal(property('ReleaseInput', 'commitSha'), CONTRACT_PATTERNS.commitSha.source);
    assert.equal(property('ReleaseInput', 'changeId'), CONTRACT_PATTERNS.changeId.source);
    assert.equal(property('BuildRef', 'service'), CONTRACT_PATTERNS.service.source);
    assert.equal(schemas.ReadTokenCreated.allOf?.[1].properties?.token.pattern, CONTRACT_PATTERNS.readToken.source);
  });
});
