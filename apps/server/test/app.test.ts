/** The dashboard, headers, errors, configuration, migrations, and the pure helpers. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { crossCheck, documentVerdict, unwrapDocument } from '../src/bundles.ts';
import { ConfigError, loadConfig, MAX_DELIVERY_TIMEOUT_MS } from '../src/config.ts';
import { CLAIM_BATCH, DELIVERY_CONCURRENCY, outboxLeaseSeconds } from '../src/notify.ts';
import { migrate } from '../src/db.ts';
import { parseRange } from '../src/routes/runs.ts';
import { DASHBOARD_CSP } from '../src/static.ts';
import { Client, startTestServer, type TestServer } from './helpers.ts';

describe('dashboard and headers', () => {
  let server: TestServer;
  let base: string;
  let dir: string;
  before(async () => {
    base = await mkdtemp(join(tmpdir(), 'vgate-dashboard-'));
    dir = join(base, 'dist');
    await mkdir(join(dir, 'assets'), { recursive: true });
    await writeFile(join(dir, 'index.html'), '<!doctype html><title>vgate</title><div id="root"></div>');
    await writeFile(join(dir, 'assets', 'app-abc123.js'), 'console.log(1)');
    await writeFile(join(base, 'secret-outside.txt'), 'outside');
    server = await startTestServer({ VGATE_DASHBOARD_DIR: dir });
  });
  after(async () => {
    await server.stop();
    await rm(base, { recursive: true, force: true });
  });

  test('index.html with the strict CSP, and SPA fallback for app routes', async () => {
    for (const path of ['/', '/projects/shop/runs/123', '/login']) {
      const res = await fetch(`${server.url}${path}`);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(res.headers.get('content-security-policy'), DASHBOARD_CSP);
      assert.match(await res.text(), /id="root"/);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    }
    assert.match(DASHBOARD_CSP, /script-src 'self'/);
    assert.match(DASHBOARD_CSP, /frame-ancestors 'none'/);
    assert.match(DASHBOARD_CSP, /object-src 'none'/);
  });

  test('assets are served with long caching; a missing asset is 404, not the SPA', async () => {
    const res = await fetch(`${server.url}/assets/app-abc123.js`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.match(res.headers.get('cache-control')!, /immutable/);
    assert.equal((await fetch(`${server.url}/assets/missing.js`)).status, 404);
    assert.equal((await fetch(`${server.url}/assets/missing-chunk`)).status, 404);
    assert.equal((await fetch(`${server.url}/missing.css`)).status, 404);
  });

  test('an app route that only looks like a file is the SPA (a release version with dots)', async () => {
    for (const path of ['/p/shop/releases/1.0.0', '/p/shop/releases/2.4.1-rc.1', '/p/shop/releases/v1.0.js']) {
      const res = await fetch(`${server.url}${path}`);
      assert.equal(res.status, 200, path);
      assert.match(await res.text(), /id="root"/, path);
    }
  });

  test('no path traversal out of the dashboard directory', async () => {
    for (const path of [
      '/../secret-outside.txt',
      '/%2e%2e/secret-outside.txt',
      '/assets/%2e%2e/%2e%2e/secret-outside.txt',
    ]) {
      const res = await fetch(`${server.url}${path}`);
      const text = await res.text();
      assert.ok(!text.includes('outside'), path);
    }
  });

  test('API errors are the Error shape; unknown API paths are JSON 404s, never the SPA', async () => {
    const res = await fetch(`${server.url}/api/v1/nope`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'not_found', message: 'No such endpoint.' });
    assert.equal((await fetch(`${server.url}/api/v2/x`)).status, 404);
    const bad = await new Client(server.url).request('POST', '/auth/login', {
      body: '{not json',
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'bad_request');
    assert.ok(!bad.text.includes('at '), 'no stack trace');
    assert.ok(bad.headers.get('x-request-id'));
  });

  test('an oversized JSON body is 413', async () => {
    const res = await new Client(server.url).request('POST', '/auth/login', {
      body: JSON.stringify({ email: 'x', password: 'y'.repeat(2 * 1024 * 1024) }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(res.status, 413);
    assert.equal(res.body.error, 'too_large');
  });

  test('migrations are applied once; running them again changes nothing', async () => {
    const applied = await migrate(server.dbUrl, server.deps.migrationsDir);
    assert.deepEqual(applied, []);
    const { rows } = await server.sql.query('SELECT name FROM schema_migrations');
    assert.deepEqual(
      rows.map((r) => r.name),
      [
        '0001_init.sql',
        '0002_changes_incidents_github.sql',
        '0003_agent_jobs.sql',
        '0004_agent_sandbox.sql',
        '0005_run_author_family.sql',
        '0006_stage_ladder.sql',
        '0007_criteria.sql',
        '0008_journeys.sql',
      ],
    );
  });
});

describe('configuration', () => {
  test('defaults and validation', () => {
    const c = loadConfig({ VGATE_DATABASE_URL: 'postgres://x/y' });
    assert.equal(c.port, 8080);
    assert.equal(c.sessionTtlHours, 168);
    assert.equal(c.agentAuditIntervalMs, 3_600_000);
    assert.equal(c.agentLeaseSeconds, 120);
    assert.equal(
      loadConfig({ VGATE_DATABASE_URL: 'postgres://x/y', VGATE_AGENT_LEASE_SECONDS: '600' }).agentLeaseSeconds,
      600,
    );
    for (const bad of ['29', '3601', 'soon'])
      assert.throws(
        () => loadConfig({ VGATE_DATABASE_URL: 'postgres://x/y', VGATE_AGENT_LEASE_SECONDS: bad }),
        /VGATE_AGENT_LEASE_SECONDS/,
      );
    assert.equal(c.secureCookies, false);
    assert.equal(c.storage.kind, 'fs');
    assert.equal(c.oidc, undefined);
    assert.equal(c.allowPrivateWebhooks, false);
    const https = loadConfig({ VGATE_DATABASE_URL: 'postgres://x/y', VGATE_PUBLIC_URL: 'https://vgate.example.test/' });
    assert.equal(https.secureCookies, true);
    assert.equal(https.publicUrl, 'https://vgate.example.test');
    assert.throws(() => loadConfig({}), ConfigError);
    assert.throws(() => loadConfig({ VGATE_DATABASE_URL: 'x', VGATE_STORAGE: 'ftp' }), ConfigError);
    assert.throws(() => loadConfig({ VGATE_DATABASE_URL: 'x', VGATE_STORAGE: 's3' }), /VGATE_S3_BUCKET/);
    assert.throws(() => loadConfig({ VGATE_DATABASE_URL: 'x', VGATE_OIDC_ISSUER: 'https://idp' }), /CLIENT_ID/);
    assert.throws(() => loadConfig({ VGATE_DATABASE_URL: 'x', VGATE_SESSION_TTL_HOURS: '0' }), ConfigError);
    assert.throws(() => loadConfig({ VGATE_DATABASE_URL: 'x', VGATE_PUBLIC_URL: 'ftp://x' }), ConfigError);
    // A delivery's deadline is capped so every wave of a claimed batch ends inside the outbox lease.
    assert.equal(loadConfig({ VGATE_DATABASE_URL: 'x' }).deliveryTimeoutMs, 10_000);
    assert.equal(loadConfig({ VGATE_DATABASE_URL: 'x', VGATE_DELIVERY_TIMEOUT_MS: '60000' }).deliveryTimeoutMs, 60_000);
    assert.throws(
      () => loadConfig({ VGATE_DATABASE_URL: 'x', VGATE_DELIVERY_TIMEOUT_MS: '60001' }),
      /VGATE_DELIVERY_TIMEOUT_MS must be at most 60000/,
    );
    // The worker's own connections for GitHub statuses: 3 by default, 1 to 8.
    assert.equal(loadConfig({ VGATE_DATABASE_URL: 'x' }).deliveryDbConnections, 3);
    assert.throws(() => loadConfig({ VGATE_DATABASE_URL: 'x', VGATE_DELIVERY_DB_CONNECTIONS: '0' }), ConfigError);
    assert.throws(() => loadConfig({ VGATE_DATABASE_URL: 'x', VGATE_DELIVERY_DB_CONNECTIONS: '9' }), /at most 8/);
    // The lease outlasts every wave of a claimed batch running to its deadline, whatever the settings.
    for (let connections = 1; connections <= 8; connections++)
      for (const timeout of [1, 10_000, 45_500, MAX_DELIVERY_TIMEOUT_MS]) {
        const waves = Math.ceil(CLAIM_BATCH / Math.min(DELIVERY_CONCURRENCY, connections));
        const lease = outboxLeaseSeconds({ deliveryTimeoutMs: timeout, deliveryDbConnections: connections });
        assert.ok(lease * 1000 >= waves * timeout + 30_000, `${connections} connections, ${timeout} ms: ${lease} s`);
        assert.ok(lease >= 300);
      }
    const s3 = loadConfig({
      VGATE_DATABASE_URL: 'x',
      VGATE_STORAGE: 's3',
      VGATE_S3_BUCKET: 'evidence',
      VGATE_S3_ENDPOINT: 'http://minio:9000',
      VGATE_S3_FORCE_PATH_STYLE: '1',
    });
    assert.equal(s3.storage.kind === 's3' && s3.storage.s3.forcePathStyle, true);
    const oidc = loadConfig({
      VGATE_DATABASE_URL: 'x',
      VGATE_OIDC_ISSUER: 'https://idp.example.test',
      VGATE_OIDC_CLIENT_ID: 'c',
      VGATE_OIDC_ALLOWED_DOMAINS: 'Example.test, other.test ,',
    });
    assert.deepEqual(oidc.oidc?.allowedDomains, ['example.test', 'other.test']);
  });
});

describe('pure helpers', () => {
  test('parseRange', () => {
    assert.equal(parseRange(undefined, 100), null);
    assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
    assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange('bytes=-5', 100), { start: 95, end: 99 });
    assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 });
    for (const bad of ['bytes=100-', 'bytes=9-0', 'bytes=-0', 'bytes=-', 'items=0-1', 'bytes=0-1,5-6', 'bytes=a-b'])
      assert.equal(parseRange(bad, 100), 'invalid', bad);
  });

  test('documentVerdict and unwrapDocument', () => {
    assert.equal(documentVerdict('vgate.verdict/1', { verdict: 'fail' }), 'fail');
    assert.equal(documentVerdict('vgate.guard/1', { decision: 'auto' }), 'auto');
    assert.equal(documentVerdict('vgate.decision/1', { decision: { decision: 'blocked' } }), 'blocked');
    assert.equal(documentVerdict('vgate.flake/1', { verdict: 'fail' }), null, 'only schemas that carry a verdict');
    assert.equal(documentVerdict('vgate.verdict/1', null), null);
    assert.deepEqual(unwrapDocument({ payload: { a: 1 }, signature: { schema: 'vgate.signature/1' } }), { a: 1 });
    assert.deepEqual(unwrapDocument({ payload: 1 }), { payload: 1 });
  });

  test('crossCheck never lets a manifest look better than its evidence', () => {
    const d = (verdict: string, schema = 'vgate.verdict/1') => ({
      path: 'v.json',
      schema,
      payload: { schema, verdict },
    });
    assert.deepEqual(crossCheck({ outcome: 'passed', verdict: 'pass', kind: 'gate' }, [d('pass')]), {
      outcome: 'passed',
      problems: [],
    });
    assert.equal(crossCheck({ outcome: 'passed', verdict: 'pass', kind: 'gate' }, [d('fail')]).outcome, 'failed');
    assert.equal(
      crossCheck({ outcome: 'passed', verdict: 'pass', kind: 'gate' }, [d('needs-approval', 'vgate.migrations/1')])
        .outcome,
      'attention',
    );
    assert.equal(
      crossCheck({ outcome: 'attention', verdict: 'needs-approval', kind: 'gate' }, [d('fail')]).outcome,
      'failed',
    );
    assert.equal(crossCheck({ outcome: 'failed', verdict: 'fail', kind: 'gate' }, [d('pass')]).outcome, 'failed');
    assert.equal(
      crossCheck({ outcome: 'passed', verdict: 'pass', kind: 'resources' }, [d('not-applicable', 'vgate.resources/1')])
        .outcome,
      'neutral',
    );
    // A manual result's verdict word is a person's own; only its documents are checked.
    assert.equal(crossCheck({ outcome: 'passed', verdict: 'Looks fine', kind: 'manual' }, []).outcome, 'passed');
    const mislabelled = crossCheck({ outcome: 'passed', verdict: 'pass', kind: 'gate' }, [
      { path: 'g.json', schema: 'vgate.flake/1', payload: { schema: 'vgate.verdict/1', verdict: 'fail' } },
    ]);
    assert.equal(mislabelled.outcome, 'failed', 'the file’s own schema decides how it is read');
    assert.equal(mislabelled.problems.length, 2);
  });
});
