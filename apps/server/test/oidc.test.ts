/** OIDC sign-in against a tiny fake identity provider (ES256 ID tokens, PKCE enforced). */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { domainAllowed, safeReturnTo } from '../src/oidc.ts';
import { assertStatus, Client, startTestServer, world, type World } from './helpers.ts';

interface Identity {
  sub: string;
  email: string;
  email_verified: boolean;
  name?: string;
  nonce?: string;
}

class FakeIdp {
  server!: Server;
  issuer = '';
  private readonly key: KeyObject;
  private readonly jwk: Record<string, unknown>;
  private readonly codes = new Map<
    string,
    { challenge: string; redirectUri: string; nonce: string; identity: Identity }
  >();
  tokenRequests: URLSearchParams[] = [];

  constructor(readonly clientId: string) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.key = privateKey;
    this.jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'ES256', use: 'sig' };
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', this.issuer);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      };
      if (url.pathname === '/.well-known/openid-configuration')
        return json(200, {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['ES256'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        });
      if (url.pathname === '/jwks') return json(200, { keys: [this.jwk] });
      if (url.pathname === '/token' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const form = new URLSearchParams(body);
          this.tokenRequests.push(form);
          const grant = this.codes.get(form.get('code') ?? '');
          this.codes.delete(form.get('code') ?? '');
          const verifier = form.get('code_verifier') ?? '';
          const challenge = createHash('sha256').update(verifier).digest('base64url');
          if (!grant || grant.challenge !== challenge || grant.redirectUri !== form.get('redirect_uri'))
            return json(400, { error: 'invalid_grant' });
          const now = Math.floor(Date.now() / 1000);
          const idToken = this.jwt({
            iss: this.issuer,
            aud: this.clientId,
            iat: now,
            exp: now + 300,
            nonce: grant.identity.nonce ?? grant.nonce,
            sub: grant.identity.sub,
            email: grant.identity.email,
            email_verified: grant.identity.email_verified,
            name: grant.identity.name,
          });
          json(200, {
            access_token: randomBytes(16).toString('hex'),
            token_type: 'Bearer',
            expires_in: 300,
            id_token: idToken,
          });
        });
        return;
      }
      json(404, { error: 'not_found' });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  private jwt(claims: Record<string, unknown>): string {
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const data = `${enc({ alg: 'ES256', kid: 'k1', typ: 'JWT' })}.${enc(claims)}`;
    const sig = sign('sha256', Buffer.from(data), { key: this.key, dsaEncoding: 'ieee-p1363' });
    return `${data}.${sig.toString('base64url')}`;
  }

  /** What the provider does when the person signs in: a code bound to the request's PKCE challenge and nonce. */
  authorize(location: string, identity: Identity, challengeOverride?: string): { code: string; state: string } {
    const url = new URL(location);
    assert.equal(url.origin + url.pathname, `${this.issuer}/authorize`);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('client_id'), this.clientId);
    assert.match(url.searchParams.get('scope') ?? '', /openid/);
    const code = randomBytes(16).toString('hex');
    this.codes.set(code, {
      challenge: challengeOverride ?? url.searchParams.get('code_challenge')!,
      redirectUri: url.searchParams.get('redirect_uri')!,
      nonce: url.searchParams.get('nonce')!,
      identity,
    });
    return { code, state: url.searchParams.get('state')! };
  }

  stop() {
    this.server.close();
  }
}

test('returnTo stays on this origin', () => {
  assert.equal(safeReturnTo('/projects/shop'), '/projects/shop');
  assert.equal(safeReturnTo('/projects/shop?tab=runs'), '/projects/shop?tab=runs');
  for (const bad of [
    'https://evil.test/',
    '//evil.test/x',
    '/\\evil.test',
    'javascript:alert(1)',
    '',
    undefined,
    '/a\nb',
  ])
    assert.equal(safeReturnTo(bad as string | undefined), '/', String(bad));
});

test('allowed domains', () => {
  assert.equal(domainAllowed('a@example.test', []), true);
  assert.equal(domainAllowed('a@example.test', ['example.test']), true);
  assert.equal(domainAllowed('a@EXAMPLE.test', ['example.test']), true);
  assert.equal(domainAllowed('a@sub.example.test', ['example.test']), false);
  assert.equal(domainAllowed('a@example.test.evil', ['example.test']), false);
  assert.equal(domainAllowed('a@evil.test@example.test', ['example.test']), true, 'the domain is after the last @');
});

describe('OIDC not configured', () => {
  test('disabled; start is 404', async () => {
    const server = await startTestServer();
    try {
      const c = new Client(server.url);
      const info = await c.get('/auth/oidc');
      assert.deepEqual(info.body, { enabled: false });
      assertStatus(await c.get('/auth/oidc/start'), 404);
    } finally {
      await server.stop();
    }
  });
});

describe('OIDC sign-in', () => {
  const idp = new FakeIdp('vgate-test-client');
  let w: World;

  before(async () => {
    await idp.start();
    w = await world({
      VGATE_OIDC_ISSUER: idp.issuer,
      VGATE_OIDC_CLIENT_ID: idp.clientId,
      VGATE_OIDC_CLIENT_SECRET: 'test-client-secret',
      VGATE_OIDC_ALLOWED_DOMAINS: 'example.test',
      VGATE_OIDC_LABEL: 'Sign in with Example SSO',
    });
    for (const [email, name] of [
      ['sari@example.test', 'Sari'],
      ['budi@other.test', 'Budi'],
      ['dewi@example.test', 'Dewi'],
    ])
      assertStatus(await w.admin.post('/users', { email, name }), 201);
  });
  after(async () => {
    idp.stop();
    await w.server.stop();
  });

  /** Starts a flow, lets the fake provider sign `identity` in, and calls back. */
  async function signIn(
    identity: Identity,
    options: { returnTo?: string; tamper?: (q: URLSearchParams) => void; cookie?: string; challenge?: string } = {},
  ) {
    const start = await fetch(
      `${w.server.url}/api/v1/auth/oidc/start${options.returnTo ? `?returnTo=${encodeURIComponent(options.returnTo)}` : ''}`,
      { redirect: 'manual' },
    );
    assert.equal(start.status, 302);
    const oidcCookie = start.headers.getSetCookie().find((c) => c.startsWith('vgate_oidc='))!;
    assert.match(oidcCookie, /HttpOnly/i);
    const { code, state } = idp.authorize(start.headers.get('location')!, identity, options.challenge);
    const query = new URLSearchParams({ code, state });
    options.tamper?.(query);
    const cookie = options.cookie ?? oidcCookie.split(';')[0];
    const callback = await fetch(`${w.server.url}/api/v1/auth/oidc/callback?${query}`, {
      redirect: 'manual',
      headers: cookie ? { cookie } : {},
    });
    const session = callback.headers
      .getSetCookie()
      .find((c) => c.startsWith('vgate_session=') && !c.startsWith('vgate_session=;'));
    return { callback, session: session?.split(';')[0] };
  }

  test('the login page learns that SSO exists and its label', async () => {
    const info = await new Client(w.server.url).get('/auth/oidc');
    assert.deepEqual(info.body, { enabled: true, label: 'Sign in with Example SSO' });
  });

  test('a verified address of an existing user signs in, with PKCE, and is redirected to returnTo', async () => {
    const { callback, session } = await signIn(
      { sub: 'sari-123', email: 'Sari@example.test', email_verified: true },
      { returnTo: '/projects/shop' },
    );
    assert.equal(callback.status, 302, await callback.text());
    assert.equal(callback.headers.get('location'), '/projects/shop');
    assert.ok(session);
    const c = new Client(w.server.url);
    c.cookie = session!;
    const me = await c.get('/auth/me');
    assertStatus(me, 200);
    assert.equal(me.body.user.email, 'sari@example.test');
    const token = idp.tokenRequests.at(-1)!;
    assert.ok(token.get('code_verifier'), 'the verifier went to the token endpoint');
    const { rows } = await w.server.sql.query(`SELECT oidc_subject FROM users WHERE email = 'sari@example.test'`);
    assert.equal(rows[0].oidc_subject, `${idp.issuer} sari-123`);
    // Once linked, another subject with the same address is refused.
    const other = await signIn({ sub: 'impostor', email: 'sari@example.test', email_verified: true });
    assert.equal(other.callback.status, 403);
  });

  test('an account linked to SSO cannot sign in with a password; linking and SSO sign-in are audited', async () => {
    const created = await w.admin.post('/users', {
      email: 'pat@example.test',
      name: 'Pat',
      password: 'admin set this one',
    });
    assertStatus(created, 201);
    // Before linking, the (temporary) password works.
    assertStatus(await new Client(w.server.url).login('pat@example.test', 'admin set this one'), 200);
    const { callback } = await signIn({ sub: 'pat-1', email: 'pat@example.test', email_verified: true });
    assert.equal(callback.status, 302);
    // Signing in through the identity provider clears the temporary password's gate.
    const flag = await w.server.sql.query('SELECT must_change_password FROM users WHERE id = $1', [created.body.id]);
    assert.equal(flag.rows[0].must_change_password, false);
    const refused = await new Client(w.server.url).login('pat@example.test', 'admin set this one');
    assertStatus(refused, 401);
    assert.match(refused.body.message, /single sign-on/);
    // A wrong password gets the usual answer: linkage is only revealed to someone who knows the password.
    const wrong = await new Client(w.server.url).login('pat@example.test', 'not the password at all');
    assert.match(wrong.body.message, /wrong/);
    const { rows } = await w.server.sql.query(
      `SELECT action, details FROM audit_log WHERE target = $1 AND action IN ('user.oidc_linked', 'auth.login') ORDER BY seq`,
      [`user:${created.body.id}`],
    );
    assert.deepEqual(
      rows.map((r) => [r.action, r.details.method ?? null]),
      [
        ['auth.login', 'password'],
        ['user.oidc_linked', null],
        ['auth.login', 'oidc'],
      ],
    );
  });

  test('an absolute returnTo becomes /', async () => {
    const { callback } = await signIn(
      { sub: 'dewi-1', email: 'dewi@example.test', email_verified: true },
      { returnTo: 'https://evil.test/' },
    );
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), '/');
  });

  test('refused: other domain, unverified email, unknown user, disabled user', async () => {
    assertStatus(await w.admin.post('/users', { email: 'eko@example.test', name: 'Eko' }), 201);
    const cases: [Identity, number][] = [
      [{ sub: 'budi', email: 'budi@other.test', email_verified: true }, 403],
      [{ sub: 'dewi-2', email: 'dewi@example.test', email_verified: false }, 403],
      [{ sub: 'ghost', email: 'ghost@example.test', email_verified: true }, 403],
    ];
    for (const [identity, status] of cases) {
      const { callback, session } = await signIn(identity);
      assert.equal(callback.status, status, identity.email);
      assert.equal(session, undefined);
      const body = await callback.json();
      assert.equal(typeof body.message, 'string');
    }
    const users = await w.admin.get('/users?email=eko@example.test');
    assertStatus(await w.admin.patch(`/users/${users.body.items[0].id}`, { disabled: true }), 200);
    const disabled = await signIn({ sub: 'eko', email: 'eko@example.test', email_verified: true });
    assert.equal(disabled.callback.status, 403);
  });

  test('refused: state from another browser, missing cookie, wrong PKCE verifier, wrong nonce, replay', async () => {
    const sari = { sub: 'sari-123', email: 'sari@example.test', email_verified: true };
    const otherBrowser = await signIn(sari, { cookie: 'vgate_oidc=someone-elses-state' });
    assert.equal(otherBrowser.callback.status, 400);
    const noCookie = await signIn(sari, { cookie: '' });
    assert.equal(noCookie.callback.status, 400);
    const pkce = await signIn(sari, { challenge: 'not-the-challenge-the-server-made' });
    assert.equal(pkce.callback.status, 400);
    assert.match((await pkce.callback.json()).message, /error in the response body/);
    const nonce = await signIn({ ...sari, nonce: 'a-different-nonce' });
    assert.equal(nonce.callback.status, 400);
    assert.match((await nonce.callback.json()).message, /unexpected JWT claim value/); // the nonce claim
    assert.equal(nonce.session, undefined);

    // The same state cannot be used twice.
    const start = await fetch(`${w.server.url}/api/v1/auth/oidc/start`, { redirect: 'manual' });
    const cookie = start.headers
      .getSetCookie()
      .find((c) => c.startsWith('vgate_oidc='))!
      .split(';')[0];
    const first = idp.authorize(start.headers.get('location')!, sari);
    const ok = await fetch(`${w.server.url}/api/v1/auth/oidc/callback?${new URLSearchParams(first)}`, {
      redirect: 'manual',
      headers: { cookie },
    });
    assert.equal(ok.status, 302);
    const second = idp.authorize(start.headers.get('location')!, sari);
    const replay = await fetch(`${w.server.url}/api/v1/auth/oidc/callback?${new URLSearchParams(second)}`, {
      redirect: 'manual',
      headers: { cookie },
    });
    assert.equal(replay.status, 400);
  });
});
