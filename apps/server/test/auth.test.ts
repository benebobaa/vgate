import assert from 'node:assert/strict';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { addressBucket, RATE, refund, reserve } from '../src/ratelimit.ts';
import { assertStatus, Client, PASSWORD, startTestServer, world, type TestServer, type World } from './helpers.ts';

describe('setup', () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer();
  });
  after(() => server.stop());

  test('health and readiness', async () => {
    const health = await fetch(`${server.url}/api/v1/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');
    const ready = await fetch(`${server.url}/api/v1/readyz`);
    assert.equal(ready.status, 200);
    const body = await ready.json();
    assert.deepEqual(body.checks, { database: 'ok', migrations: 'ok', storage: 'ok' });
    assert.equal(ready.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ready.headers.get('referrer-policy'), 'no-referrer');
    assert.match(ready.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  });

  test('validates the first admin, then creates it once only', async () => {
    const client = new Client(server.url);
    const needed = await client.get('/auth/setup');
    assertStatus(needed, 200);
    assert.deepEqual(needed.body, { needed: true });
    assertStatus(await client.post('/auth/setup', { email: 'not-an-email', name: 'A', password: PASSWORD }), 400);
    assertStatus(await client.post('/auth/setup', { email: 'a@example.test', name: 'A', password: 'short' }), 400);
    const first = await client.post('/auth/setup', { email: 'Ayu@Example.test', name: 'Ayu', password: PASSWORD });
    assertStatus(first, 201);
    assert.equal(first.body.user.email, 'ayu@example.test');
    assert.equal(first.body.user.role, 'admin');
    assert.equal(first.body.user.hasPassword, true);
    assert.ok(first.body.csrfToken);
    const cookie = first.headers.getSetCookie()[0];
    assert.match(cookie, /^vgate_session=/);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.match(cookie, /Path=\//);
    assert.doesNotMatch(cookie, /Secure/i, 'not Secure on an http public URL');
    const again = await new Client(server.url).post('/auth/setup', {
      email: 'mallory@example.test',
      name: 'Mallory',
      password: PASSWORD,
    });
    assertStatus(again, 409);
    assert.equal(again.body.error, 'conflict');
    assert.deepEqual((await new Client(server.url).get('/auth/setup')).body, { needed: false });
    const me = await client.get('/auth/me');
    assertStatus(me, 200);
    assert.equal(me.body.user.email, 'ayu@example.test');
  });

  test('the session token is stored hashed', async () => {
    const { rows } = await server.sql.query('SELECT token_hash FROM sessions');
    assert.ok(rows.length >= 1);
    for (const r of rows) assert.match(r.token_hash, /^[0-9a-f]{64}$/);
  });

  test('a body that is not application/json is refused (no form-post CSRF)', async () => {
    const res = await fetch(`${server.url}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ email: 'ayu@example.test', password: PASSWORD }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'bad_request');
  });
});

describe('sessions', () => {
  let w: World;
  before(async () => {
    w = await world();
  });
  after(() => w.server.stop());

  test('login, me, logout', async () => {
    const p = await w.person('engineer');
    const me = await p.client.get('/auth/me');
    assertStatus(me, 200);
    assert.deepEqual(me.body.memberships, [{ project: 'shop', role: 'engineer' }]);
    assertStatus(await p.client.post('/auth/logout'), 204);
    assertStatus(await p.client.get('/auth/me'), 401);
  });

  test('a wrong password is 401 and is audited; an unknown address only as a hash; success is audited too', async () => {
    const p = await w.person(null);
    await w.server.sql.query('DELETE FROM rate_counters');
    const c = new Client(w.server.url);
    const res = await c.login(p.email, 'wrong password here');
    assertStatus(res, 401);
    assert.equal(res.body.error, 'unauthorized');
    const failed = await w.server.sql.query(
      `SELECT * FROM audit_log WHERE action = 'auth.login_failed' AND target = $1`,
      [`user:${p.id}`],
    );
    assert.equal(failed.rows.length, 1);
    assert.equal(failed.rows[0].project_id, null);
    assertStatus(await c.login('stranger@example.test', 'whatever it is'), 401);
    const stranger = await w.server.sql.query(
      `SELECT target FROM audit_log WHERE action = 'auth.login_failed' ORDER BY seq DESC LIMIT 1`,
    );
    assert.match(stranger.rows[0].target, /^email-sha256:[0-9a-f]{16}$/);
    assert.ok(!JSON.stringify(stranger.rows).includes('stranger@'));
    assertStatus(await c.login('not an email', 'whatever it is'), 400);
    assertStatus(await c.login(p.email), 200);
    const login = await w.server.sql.query(
      `SELECT details FROM audit_log WHERE action = 'auth.login' AND target = $1 ORDER BY seq DESC LIMIT 1`,
      [`user:${p.id}`],
    );
    assert.equal(login.rows[0].details.method, 'password');
    assert.match(login.rows[0].details.session, /^[0-9a-f]{12}$/);
    assertStatus(await c.post('/auth/logout'), 204);
    const logout = await w.server.sql.query(
      `SELECT details FROM audit_log WHERE action = 'auth.logout' ORDER BY seq DESC LIMIT 1`,
    );
    assert.equal(logout.rows[0].details.session, login.rows[0].details.session);
  });

  test('rate limit: 10 failures per account and address, then 429 even with the right password', async () => {
    const p = await w.person(null);
    await w.server.sql.query('DELETE FROM rate_counters');
    const c = new Client(w.server.url);
    for (let i = 0; i < 10; i++) assertStatus(await c.login(p.email, `wrong-${i}-password`), 401);
    const blocked = await c.login(p.email);
    assertStatus(blocked, 429);
    assert.equal(blocked.body.error, 'rate_limited');
    // The next window starts afresh.
    await w.server.sql.query(`UPDATE rate_counters SET window_start = window_start - interval '1 hour'`);
    assertStatus(await c.login(p.email), 200);
  });

  test('reservations are atomic: 30 parallel guesses, exactly 10 checked', async () => {
    const p = await w.person(null);
    await w.server.sql.query('DELETE FROM rate_counters');
    const c = new Client(w.server.url);
    const replies = await Promise.all(Array.from({ length: 30 }, (_, i) => c.login(p.email, `parallel-${i}-guess`)));
    const counts = replies.reduce<Record<number, number>>(
      (acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }),
      {},
    );
    assert.deepEqual(counts, { 401: 10, 429: 20 });
    await w.server.sql.query('DELETE FROM rate_counters');
  });

  test('a refund goes back to the window the attempt was counted in, not the one it ends in', async () => {
    // formal/LoginRateLimit.tla: a sign-in reserved just before a window boundary and refunded after it must not hand
    // a slot to whoever is guessing in the next window.
    await w.server.sql.query('DELETE FROM rate_counters');
    const r = await reserve(w.server.sql, 'straddle@example.test', '203.0.113.77');
    const earlier = new Date(r.windowStart.getTime() - RATE.windowMinutes * 60_000);
    // As if reserved in the previous window, while the current one already holds three failed guesses.
    await w.server.sql.query('UPDATE rate_counters SET window_start = $2 WHERE key = ANY($1::text[])', [
      r.keys,
      earlier,
    ]);
    await w.server.sql.query(
      'INSERT INTO rate_counters (key, window_start, n) SELECT unnest($1::text[]), $2::timestamptz, 3',
      [r.keys, r.windowStart],
    );
    await refund(w.server.sql, { ...r, windowStart: earlier });
    const { rows } = await w.server.sql.query(
      'SELECT (window_start = $2::timestamptz) AS current, n FROM rate_counters WHERE key = ANY($1::text[])',
      [r.keys, r.windowStart],
    );
    assert.deepEqual(
      rows.filter((row) => row.current).map((row) => row.n),
      [3, 3, 3],
    );
    assert.deepEqual(
      rows.filter((row) => !row.current).map((row) => row.n),
      [0, 0, 0],
    );
    await w.server.sql.query('DELETE FROM rate_counters');
  });

  test('rate limit per address across accounts', async () => {
    const p = await w.person(null);
    await w.server.sql.query('DELETE FROM rate_counters');
    const c = new Client(w.server.url);
    for (let i = 0; i < RATE.address; i++)
      assertStatus(await c.login(`nobody${i}@example.test`, 'wrong password!'), 401);
    assertStatus(await new Client(w.server.url).login(p.email), 429);
    await w.server.sql.query('DELETE FROM rate_counters');
  });

  test('a disabled user cannot sign in and their sessions end', async () => {
    const p = await w.person('engineer');
    assertStatus(await p.client.get('/auth/me'), 200);
    assertStatus(await w.admin.patch(`/users/${p.id}`, { disabled: true }), 200);
    assertStatus(await p.client.get('/auth/me'), 401);
    const again = new Client(w.server.url);
    assertStatus(await again.login(p.email), 401);
    const { rows } = await w.server.sql.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1', [p.id]);
    assert.equal(rows[0].n, 0);
    assertStatus(await w.admin.patch(`/users/${p.id}`, { disabled: false }), 200);
    assertStatus(await again.login(p.email), 200);
  });

  test('an expired session is refused', async () => {
    const p = await w.person(null);
    await w.server.sql.query(`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [p.id]);
    assertStatus(await p.client.get('/auth/me'), 401);
  });

  test('CSRF: a mutation with a session but without the header is 403', async () => {
    const p = await w.person('admin');
    const noHeader = await p.client.request('PATCH', '/projects/shop', { json: { name: 'Renamed' }, csrf: false });
    assertStatus(noHeader, 403);
    assert.match(noHeader.body.message, /CSRF/);
    const wrong = await p.client.request('PATCH', '/projects/shop', {
      json: { name: 'Renamed' },
      headers: { 'x-vgate-csrf': 'x'.repeat(43) },
      csrf: false,
    });
    assertStatus(wrong, 403);
    // Another session's token is not this session's token.
    const other = await w.person('admin');
    const crossed = await p.client.request('PATCH', '/projects/shop', {
      json: { name: 'Renamed' },
      headers: { 'x-vgate-csrf': other.client.csrf },
      csrf: false,
    });
    assertStatus(crossed, 403);
    assertStatus(await p.client.patch('/projects/shop', { name: 'Example Shop' }), 200);
    assertStatus(await p.client.request('POST', '/auth/logout', { csrf: false }), 403);
  });

  test('change password: wrong current is 401; other sessions end', async () => {
    const p = await w.person(null);
    const second = new Client(w.server.url);
    assertStatus(await second.login(p.email), 200);
    assertStatus(
      await p.client.post('/auth/password', { currentPassword: 'nope nope nope', newPassword: 'a new long password' }),
      401,
    );
    assertStatus(await p.client.post('/auth/password', { currentPassword: PASSWORD, newPassword: 'short' }), 400);
    assertStatus(
      await p.client.post('/auth/password', { currentPassword: PASSWORD, newPassword: 'a new long password' }),
      204,
    );
    assertStatus(await p.client.get('/auth/me'), 200);
    assertStatus(await second.get('/auth/me'), 401);
    assertStatus(await new Client(w.server.url).login(p.email, 'a new long password'), 200);
  });

  test('passwords are argon2id hashes with a per-user salt', async () => {
    const { rows } = await w.server.sql.query('SELECT password_hash FROM users WHERE password_hash IS NOT NULL');
    const salts = new Set<string>();
    for (const r of rows) {
      assert.match(r.password_hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
      salts.add(r.password_hash.split('$')[4]);
    }
    assert.equal(salts.size, rows.length);
  });

  test('an admin cannot disable or demote themself', async () => {
    assertStatus(await w.admin.patch(`/users/${w.adminId}`, { disabled: true }), 400);
    assertStatus(await w.admin.patch(`/users/${w.adminId}`, { role: 'member' }), 400);
  });

  test('users: list is instance-admin only; email lookup for project admins', async () => {
    const engineer = await w.person('engineer');
    const projectAdmin = await w.person('admin');
    assertStatus(await engineer.client.get('/users'), 403);
    assertStatus(await engineer.client.get(`/users?email=${encodeURIComponent(projectAdmin.email)}`), 403);
    const found = await projectAdmin.client.get(`/users?email=${encodeURIComponent(engineer.email.toUpperCase())}`);
    assertStatus(found, 200);
    assert.equal(found.body.items.length, 1);
    assert.equal(found.body.items[0].id, engineer.id);
    assertStatus(await projectAdmin.client.get('/users'), 403);
    const all = await w.admin.get('/users');
    assertStatus(all, 200);
    assert.ok(all.body.items.length >= 3);
    assert.ok(all.body.items.every((u: Record<string, unknown>) => !('password_hash' in u) && !('passwordHash' in u)));
    assertStatus(await w.admin.post('/users', { email: engineer.email, name: 'Dup' }), 409);
    const oidcOnly = await w.admin.post('/users', { email: 'sso-only@example.test', name: 'SSO Only' });
    assertStatus(oidcOnly, 201);
    assert.equal(oidcOnly.body.hasPassword, false);
    assertStatus(await new Client(w.server.url).login('sso-only@example.test', ''), 401);
  });

  test('profile: name and language, with CSRF, audited', async () => {
    const p = await w.person(null);
    assertStatus(await p.client.request('PATCH', '/auth/profile', { json: { name: 'Sari' }, csrf: false }), 403);
    assertStatus(await new Client(w.server.url).patch('/auth/profile', { name: 'Nobody' }), 401);
    assertStatus(await p.client.patch('/auth/profile', { locale: 'fr' }), 400);
    assertStatus(await p.client.patch('/auth/profile', { name: '' }), 400);
    const updated = await p.client.patch('/auth/profile', { name: 'Sari Wulandari', locale: 'id' });
    assertStatus(updated, 200);
    assert.equal(updated.body.user.name, 'Sari Wulandari');
    assert.equal(updated.body.user.locale, 'id');
    assert.ok(updated.body.csrfToken);
    const me = await p.client.get('/auth/me');
    assert.equal(me.body.user.locale, 'id');
    const onlyLocale = await p.client.patch('/auth/profile', { locale: 'en' });
    assert.equal(onlyLocale.body.user.name, 'Sari Wulandari');
    const { rows } = await w.server.sql.query(
      `SELECT details FROM audit_log WHERE action = 'user.updated' AND target = $1 AND details ? 'locale' ORDER BY seq`,
      [`user:${p.id}`],
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].details.locale, { from: null, to: 'id' });
    // A role or disabled flag in the body is ignored, never applied.
    const sneaky = await p.client.patch('/auth/profile', { role: 'admin', disabled: false } as never);
    assertStatus(sneaky, 200);
    assert.equal(sneaky.body.user.role, 'member');
  });
});

describe('lockout resistance and temporary passwords', () => {
  let w: World;
  before(async () => {
    w = await world({ VGATE_TRUST_PROXY: '1' });
  });
  after(() => w.server.stop());

  const from = (ip: string) => {
    const c = new Client(w.server.url);
    const request = c.request.bind(c);
    c.request = (method, path, options = {}) =>
      request(method, path, { ...options, headers: { ...(options.headers ?? {}), 'x-forwarded-for': ip } });
    return c;
  };

  test('failing on purpose from one address does not lock the owner out from another', async () => {
    const victim = await w.person(null);
    await w.server.sql.query('DELETE FROM rate_counters');
    const attacker = from('203.0.113.5');
    for (let i = 0; i < 10; i++) assertStatus(await attacker.login(victim.email, `guess-${i}-password`), 401);
    assertStatus(await attacker.login(victim.email), 429);
    assertStatus(await from('198.51.100.7').login(victim.email), 200);
  });

  test('guesses spread over many addresses only slow the account down', async () => {
    const victim = await w.person(null);
    await w.server.sql.query('DELETE FROM rate_counters');
    for (let i = 0; i < RATE.accountSoft + 2; i++)
      assertStatus(await from(`192.0.2.${i + 1}`).login(victim.email, `spread-${i}-guess`), 401);
    const started = Date.now();
    assertStatus(await from('198.51.100.8').login(victim.email), 200);
    assert.ok(Date.now() - started >= 1000, 'past the soft limit, each attempt waits');
  });

  test('an IPv6 /64 counts as one address', async () => {
    await w.server.sql.query('DELETE FROM rate_counters');
    for (let i = 0; i < RATE.address; i++)
      assertStatus(
        await from(`2001:db8:1:2::${(i + 1).toString(16)}`).login(`v6-${i}@example.test`, 'wrong password!'),
        401,
      );
    assertStatus(await from('2001:db8:1:2:ffff::1').login('v6-x@example.test', 'wrong password!'), 429);
    assertStatus(await from('2001:db8:1:3::1').login('v6-x@example.test', 'wrong password!'), 401);
    assert.equal(addressBucket('2001:db8:1:2::abcd'), '2001:db8:1:2::/64');
    assert.equal(addressBucket('2001:0db8:0001:0002:0000:0000:0000:0001'), '2001:db8:1:2::/64');
    assert.equal(addressBucket('::ffff:192.0.2.1'), '192.0.2.1');
    assert.equal(addressBucket('192.0.2.1'), '192.0.2.1');
    await w.server.sql.query('DELETE FROM rate_counters');
  });

  test('a password an admin set is temporary: nothing but changing it until it is changed', async () => {
    const created = await w.admin.post('/users', {
      email: 'temp@example.test',
      name: 'Temp',
      password: 'admin chose this one',
    });
    assertStatus(created, 201);
    assert.equal(created.body.mustChangePassword, true);
    const c = new Client(w.server.url);
    const login = await c.login('temp@example.test', 'admin chose this one');
    assertStatus(login, 200);
    assert.equal(login.body.user.mustChangePassword, true);
    assertStatus(await c.get('/auth/me'), 200);
    const blocked = await c.get('/projects');
    assertStatus(blocked, 403);
    assert.match(blocked.body.message, /password/);
    assertStatus(await c.patch('/auth/profile', { name: 'Not yet' }), 403);
    assertStatus(
      await c.post('/auth/password', { currentPassword: 'admin chose this one', newPassword: 'admin chose this one' }),
      400,
    );
    assertStatus(
      await c.post('/auth/password', { currentPassword: 'admin chose this one', newPassword: 'my own long secret' }),
      204,
    );
    assertStatus(await c.get('/projects'), 200);
    assert.equal((await c.get('/auth/me')).body.user.mustChangePassword, false);
  });
});

describe('cookies behind https', () => {
  test('the session cookie is __Host- prefixed and Secure', async () => {
    const server = await startTestServer({ VGATE_PUBLIC_URL: 'https://vgate.example.test' });
    try {
      const c = new Client(server.url);
      const setup = await c.post('/auth/setup', { email: 'a@example.test', name: 'A', password: PASSWORD });
      assertStatus(setup, 201);
      const cookie = setup.headers.getSetCookie()[0];
      assert.match(cookie, /^__Host-vgate_session=/);
      assert.match(cookie, /; Secure/i);
      assert.match(cookie, /Path=\//);
      assert.doesNotMatch(cookie, /Domain=/i);
      assertStatus(await c.get('/auth/me'), 200);
      // The unprefixed name is not accepted behind https.
      const plain = new Client(server.url);
      plain.cookie = c.cookie.replace('__Host-vgate_session', 'vgate_session');
      assertStatus(await plain.get('/auth/me'), 401);
    } finally {
      await server.stop();
    }
  });
});
