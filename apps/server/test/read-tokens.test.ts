/** M2c: read tokens (docs/stages.md): a script's read-only view of one project, and nothing else. */
import assert from 'node:assert/strict';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { sha256Hex } from '../src/crypto.ts';
import {
  assertStatus,
  Client,
  enrollRunner,
  manifest,
  signManifest,
  uploadAndComplete,
  world,
  type World,
} from './helpers.ts';
import { decisionRun, digest, releaseBody, createRelease, setLadder } from './stage-helpers.ts';

describe('read tokens', () => {
  let w: World;
  let qa: Awaited<ReturnType<World['person']>>;
  let engineer: Awaited<ReturnType<World['person']>>;
  let outsider: Awaited<ReturnType<World['person']>>;
  let token: string;
  let tokenId: string;
  let otherToken: string;
  let runId: string;
  let otherRunId: string;

  /** A request with only the token: no session cookie, no CSRF. */
  const as = (secret: string) => ({
    get: (path: string) => new Client(w.server.url).get(path, { authorization: `Bearer ${secret}` }),
    send: (method: string, path: string, json?: unknown) =>
      new Client(w.server.url).request(method, path, { json, headers: { authorization: `Bearer ${secret}` } }),
  });
  const audit = async (action: string) =>
    (await w.admin.get('/projects/shop/audit?limit=200')).body.items.filter((e: any) => e.action === action);

  before(async () => {
    w = await world();
    qa = await w.person('qa_lead');
    engineer = await w.person('engineer');
    outsider = await w.person(null);
    await setLadder(w);
    const runner = await enrollRunner(w);
    runId = await decisionRun(w, runner, { service: 'orders', stage: 'sit', digest: digest('o') });
    assertStatus(await createRelease(w, runner, releaseBody('1.0.0', { orders: digest('o') })), 201);
    assertStatus(await w.admin.post('/projects', { slug: 'other', name: 'Other' }), 201);
    const foreign = await enrollRunner(w, 'other', 'foreign');
    const m = manifest('other', []);
    assertStatus(await new Client(w.server.url).pushBundle(signManifest(m, foreign), foreign), 201);
    otherRunId = await uploadAndComplete(new Client(w.server.url), m, []);
    const created = await w.admin.post('/projects/shop/tokens', { name: 'deploy pipeline', expiresInDays: 90 });
    assertStatus(created, 201);
    token = created.body.token;
    tokenId = created.body.id;
    const other = await w.admin.post('/projects/other/tokens', { name: 'other pipeline', expiresInDays: 30 });
    assertStatus(other, 201);
    otherToken = other.body.token;
  });
  after(() => w.server.stop());

  test('a token is vgr_ and 43 base64url characters, shown once, stored as a hash, never written to the audit log', async () => {
    assert.match(token, /^vgr_[A-Za-z0-9_-]{43}$/);
    const created = await w.admin.post('/projects/shop/tokens', { name: 'second', expiresInDays: 1 });
    assertStatus(created, 201);
    assert.notEqual(created.body.token, token);
    assert.equal(created.body.name, 'second');
    assert.equal(created.body.createdBy, 'Ayu Admin');
    assert.equal(created.body.lastUsedAt, null);
    assert.equal(created.body.revokedAt, null);
    const days = (Date.parse(created.body.expiresAt) - Date.now()) / 86_400_000;
    assert.ok(days > 0.99 && days <= 1.001, `expires in a day, was ${days}`);
    // The list never shows a secret.
    const list = await w.admin.get('/projects/shop/tokens');
    assertStatus(list, 200);
    assert.ok(Array.isArray(list.body));
    assert.deepEqual(list.body.map((t: any) => t.name).sort(), ['deploy pipeline', 'second']);
    for (const t of list.body) {
      assert.equal(t.token, undefined);
      assert.deepEqual(Object.keys(t).sort(), [
        'createdAt',
        'createdBy',
        'expiresAt',
        'id',
        'lastUsedAt',
        'name',
        'revokedAt',
        'role',
      ]);
    }
    assert.ok(!list.text.includes(token));
    // The database holds sha256(token) and nothing from which the token could be read.
    const rows = (await w.server.sql.query('SELECT token_sha256 FROM read_tokens WHERE id = $1', [tokenId])).rows;
    assert.equal(rows[0].token_sha256, sha256Hex(token));
    const everywhere = (
      await w.server.sql.query(
        `SELECT count(*)::int AS n FROM read_tokens WHERE read_tokens::text LIKE '%' || $1 || '%'`,
        [token],
      )
    ).rows[0];
    assert.equal(everywhere.n, 0);
    const log = (
      await w.server.sql.query(`SELECT count(*)::int AS n FROM audit_log WHERE details::text LIKE '%' || $1 || '%'`, [
        token,
      ])
    ).rows[0];
    assert.equal(log.n, 0);
    const [entry] = await audit('read_token.created');
    assert.equal(entry.details.name, 'second');
    assert.equal(entry.target, `read_token:${created.body.id}`);
    assert.equal((await w.admin.del(`/projects/shop/tokens/${created.body.id}`)).status, 204);
  });

  test('read tokens are made, listed and revoked by a project admin only, with a lifetime of 1 to 365 days', async () => {
    const bad: unknown[] = [
      { name: 'x', expiresInDays: 0 },
      { name: 'x', expiresInDays: 366 },
      { name: 'x', expiresInDays: 1.5 },
      { name: 'x', expiresInDays: '30' },
      { name: 'x' },
      { expiresInDays: 30 },
      { name: '  ', expiresInDays: 30 },
      { name: 'x', expiresInDays: 30, scope: 'write' },
    ];
    for (const input of bad)
      assert.equal((await w.admin.post('/projects/shop/tokens', input)).status, 400, JSON.stringify(input));
    assertStatus(await w.admin.post('/projects/shop/tokens', { name: 'long', expiresInDays: 365 }), 201);
    for (const who of [qa, engineer]) {
      assert.equal((await who.client.post('/projects/shop/tokens', { name: 'x', expiresInDays: 30 })).status, 403);
      assert.equal((await who.client.get('/projects/shop/tokens')).status, 403);
      assert.equal((await who.client.del(`/projects/shop/tokens/${tokenId}`)).status, 403);
    }
    assert.equal((await outsider.client.get('/projects/shop/tokens')).status, 404);
    assert.equal((await new Client(w.server.url).get('/projects/shop/tokens')).status, 401);
    const noCsrf = await w.admin.request('POST', '/projects/shop/tokens', {
      json: { name: 'x', expiresInDays: 30 },
      csrf: false,
    });
    assert.equal(noCsrf.status, 403);
    // A token of another project is not this project's to revoke.
    const foreign = (await w.admin.get('/projects/other/tokens')).body[0].id;
    assert.equal((await w.admin.del(`/projects/shop/tokens/${foreign}`)).status, 404);
    assert.equal((await w.admin.del('/projects/shop/tokens/not-a-uuid')).status, 404);
    assert.equal((await w.admin.del('/projects/shop/tokens/00000000-0000-4000-8000-000000000000')).status, 404);
  });

  test('a token reads its own project: GET endpoints, a run and its files, and HEAD', async () => {
    for (const path of [
      '/projects/shop',
      '/projects/shop/runs',
      '/projects/shop/facets',
      '/projects/shop/stages',
      '/projects/shop/releases',
      '/projects/shop/releases/1.0.0',
      '/projects/shop/changes',
      '/projects/shop/stats',
      '/projects/shop/members',
      '/projects/shop/jobs',
      `/runs/${runId}`,
    ]) {
      const reply = await as(token).get(path);
      assert.equal(reply.status, 200, `${path}: ${reply.text.slice(0, 200)}`);
    }
    const run = await as(token).get(`/runs/${runId}`);
    assert.equal(run.body.id, runId);
    assert.equal((await as(token).get('/projects/shop/releases/1.0.0')).body.version, '1.0.0');
    const head = await fetch(`${w.server.url}/api/v1/projects/shop/runs`, {
      method: 'HEAD',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(head.status, 200);
    // The Bearer scheme is case-insensitive; the token itself is not.
    const lower = await new Client(w.server.url).get('/projects/shop', { authorization: `bearer ${token}` });
    assert.equal(lower.status, 200);
    assert.equal((await as(token.toUpperCase().replace('VGR_', 'vgr_')).get('/projects/shop')).status, 401);
  });

  test('it acts as a stakeholder: what a stakeholder may not read, a token may not read', async () => {
    for (const path of [
      '/projects/shop/audit',
      '/projects/shop/enrollment-tokens',
      '/projects/shop/ci-identities',
      '/projects/shop/tokens',
      '/projects/shop/notifications',
      '/projects/shop/integrations/github',
    ]) {
      const reply = await as(token).get(path);
      assert.equal(reply.status, 403, path);
      // And the same for a real stakeholder, which is the point.
      const stakeholder = await w.person('stakeholder');
      assert.equal((await stakeholder.client.get(path)).status, 403, `${path} for a stakeholder`);
    }
  });

  test('only GET: every other method is 403, and nothing changes', async () => {
    const before = (
      await w.server.sql.query(
        'SELECT (SELECT count(*) FROM approvals)::int AS a, (SELECT count(*) FROM release_signoffs)::int AS s, (SELECT count(*) FROM read_tokens)::int AS t, (SELECT count(*) FROM audit_log)::int AS l',
      )
    ).rows[0];
    const attempts: [string, string, unknown?][] = [
      ['POST', `/runs/${runId}/approvals`, { decision: 'approve' }],
      ['POST', '/projects/shop/releases/1.0.0/signoffs', { stage: 'sit', decision: 'approve' }],
      ['POST', '/projects/shop/releases/1.0.0/promotions', { to: 'uat' }],
      ['POST', '/projects/shop/releases', releaseBody('9.9.9', { orders: digest('z') })],
      ['PUT', '/projects/shop/stages', { stages: [{ name: 'only' }] }],
      ['POST', '/projects/shop/tokens', { name: 'mine', expiresInDays: 365 }],
      ['DELETE', `/projects/shop/tokens/${tokenId}`],
      [
        'POST',
        '/projects/shop/ci-identities',
        { name: 'x', issuer: 'https://gitlab.com', claims: { repository: 'a/b' } },
      ],
      ['PATCH', '/projects/shop', { name: 'hijacked' }],
      ['PUT', `/projects/shop/members/${qa.id}`, { role: 'admin' }],
      ['POST', '/projects/shop/enrollment-tokens', {}],
      ['POST', '/projects/shop/jobs', { kind: 'verify-pr', input: {} }],
      ['POST', '/auth/logout'],
      ['POST', '/auth/login', { email: 'ayu@example.test', password: 'x' }],
    ];
    for (const [method, path, json] of attempts) {
      const reply = await as(token).send(method, path, json);
      assert.equal(reply.status, 403, `${method} ${path}: ${reply.text.slice(0, 160)}`);
      assert.match(reply.body.message, /read token/);
    }
    const after = (
      await w.server.sql.query(
        'SELECT (SELECT count(*) FROM approvals)::int AS a, (SELECT count(*) FROM release_signoffs)::int AS s, (SELECT count(*) FROM read_tokens)::int AS t, (SELECT count(*) FROM audit_log)::int AS l',
      )
    ).rows[0];
    assert.deepEqual(after, before);
    assert.equal((await as(token).get('/projects/shop')).body.name, 'Example Shop');
  });

  test("another project, instance routes and other people's runs are out of reach", async () => {
    for (const path of [
      '/projects/other',
      '/projects/other/runs',
      '/projects/other/releases',
      '/projects/other/stages',
      '/projects/other/tokens',
    ])
      assert.equal((await as(token).get(path)).status, 403, path);
    // A project that does not exist answers like one that does: no oracle.
    assert.equal((await as(token).get('/projects/nonexistent/runs')).status, 403);
    assert.equal((await as(token).get('/projects/shop-evil/runs')).status, 403);
    assert.equal((await as(token).get('/projects/shopx')).status, 403);
    // Instance-level routes.
    for (const path of [
      '/projects',
      '/auth/me',
      '/users',
      '/audit/head',
      '/audit/verify',
      '/runners/self',
      '/healthz-not-here',
    ])
      assert.equal((await as(token).get(path)).status, 403, path);
    // A run of another project is not found, whether or not it exists.
    assert.equal((await as(token).get(`/runs/${otherRunId}`)).status, 404);
    assert.equal((await as(token).get(`/runs/${otherRunId}/files/${'a'.repeat(64)}`)).status, 404);
    assert.equal((await as(token).get('/runs/00000000-0000-4000-8000-000000000000')).status, 404);
    // And the other project's token is the mirror image.
    assert.equal((await as(otherToken).get('/projects/other/runs')).status, 200);
    assert.equal((await as(otherToken).get('/projects/shop/runs')).status, 403);
    assert.equal((await as(otherToken).get(`/runs/${runId}`)).status, 404);
  });

  test('an unknown, malformed, revoked or expired token is 401, and so is one in the wrong place', async () => {
    const unknown = `vgr_${'A'.repeat(43)}`;
    for (const secret of [unknown, 'vgr_short', `vgr_${'A'.repeat(44)}`, `vgr_${'!'.repeat(43)}`, 'vgr_'])
      assert.equal((await as(secret).get('/projects/shop')).status, 401, secret);
    // Revoked: at once, and for good.
    const doomed = await w.admin.post('/projects/shop/tokens', { name: 'doomed', expiresInDays: 30 });
    assertStatus(doomed, 201);
    assert.equal((await as(doomed.body.token).get('/projects/shop')).status, 200);
    assert.equal((await w.admin.del(`/projects/shop/tokens/${doomed.body.id}`)).status, 204);
    assert.equal((await as(doomed.body.token).get('/projects/shop')).status, 401);
    assert.equal((await w.admin.del(`/projects/shop/tokens/${doomed.body.id}`)).status, 204, 'revoking twice is fine');
    assert.equal(
      (await audit('read_token.revoked')).filter((e: any) => e.target === `read_token:${doomed.body.id}`).length,
      1,
    );
    const listed = (await w.admin.get('/projects/shop/tokens')).body.find((t: any) => t.id === doomed.body.id);
    assert.ok(listed.revokedAt);
    // Expired.
    const brief = await w.admin.post('/projects/shop/tokens', { name: 'brief', expiresInDays: 1 });
    assertStatus(brief, 201);
    await w.server.sql.query(`UPDATE read_tokens SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      brief.body.id,
    ]);
    assert.equal((await as(brief.body.token).get('/projects/shop')).status, 401);
    // A bad token fails even where a good token would be refused (the order does not leak anything).
    assert.equal(
      (await as(unknown).send('POST', '/projects/shop/tokens', { name: 'x', expiresInDays: 1 })).status,
      401,
    );
    // Another kind of bearer is none of ours, and is ignored: a session still works with it.
    const reply = await w.admin.get('/auth/me', { authorization: 'Bearer some-other-token' });
    assert.equal(reply.status, 200);
    assert.equal(
      (await new Client(w.server.url).get('/projects/shop', { authorization: 'Basic dXNlcjpwYXNz' })).status,
      401,
    );
  });

  test('last use is recorded at most once a minute', async () => {
    const created = await w.admin.post('/projects/shop/tokens', { name: 'usage', expiresInDays: 30 });
    assertStatus(created, 201);
    const lastUsed = async () =>
      (await w.server.sql.query('SELECT last_used_at FROM read_tokens WHERE id = $1', [created.body.id])).rows[0]
        .last_used_at as Date | null;
    assert.equal(await lastUsed(), null);
    assert.equal((await as(created.body.token).get('/projects/shop')).status, 200);
    const first = await lastUsed();
    assert.ok(first);
    for (let i = 0; i < 3; i++) assert.equal((await as(created.body.token).get('/projects/shop')).status, 200);
    assert.equal((await lastUsed())!.getTime(), first.getTime(), 'not again within the minute');
    await w.server.sql.query(`UPDATE read_tokens SET last_used_at = now() - interval '2 minutes' WHERE id = $1`, [
      created.body.id,
    ]);
    assert.equal((await as(created.body.token).get('/projects/shop')).status, 200);
    assert.ok((await lastUsed())!.getTime() > first.getTime() - 1);
    assert.ok(Date.now() - (await lastUsed())!.getTime() < 60_000);
    const listed = (await w.admin.get('/projects/shop/tokens')).body.find((t: any) => t.id === created.body.id);
    assert.ok(listed.lastUsedAt);
  });

  test('sessions are unaffected: CSRF is still required, and a token never rides on a session or the other way round', async () => {
    // No CSRF header, no write: as before.
    const noCsrf = await w.admin.request('POST', '/projects/shop/tokens', {
      json: { name: 'x', expiresInDays: 1 },
      csrf: false,
    });
    assert.equal(noCsrf.status, 403);
    assert.match(noCsrf.body.message, /X-Vgate-CSRF/);
    assert.equal(
      (await qa.client.request('POST', `/runs/${runId}/approvals`, { json: { decision: 'approve' }, csrf: false }))
        .status,
      403,
    );
    // A session cookie together with a token: the token replaces the session, so the request can only be narrower.
    const both = await w.admin.get('/projects/shop/audit', { authorization: `Bearer ${token}` });
    assert.equal(both.status, 403, 'the admin cookie is ignored when a read token is presented');
    const write = await w.admin.request('POST', '/projects/shop/tokens', {
      json: { name: 'x', expiresInDays: 1 },
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(write.status, 403, 'a valid CSRF header does not turn a token into a writer');
    assert.match(write.body.message, /read token/);
    // The admin's own session is untouched.
    assert.equal((await w.admin.get('/projects/shop/audit')).status, 200);
    assert.equal((await w.admin.get('/auth/me')).status, 200);
    // A token in a cookie, or in the CSRF header, is nothing.
    const asCookie = await new Client(w.server.url).get('/projects/shop', { cookie: `vgate_session=${token}` });
    assert.equal(asCookie.status, 401);
    const asHeader = await new Client(w.server.url).get('/projects/shop', { 'x-vgate-csrf': token });
    assert.equal(asHeader.status, 401);
  });
});
