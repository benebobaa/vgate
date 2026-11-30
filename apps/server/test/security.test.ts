/** The security review's findings (round 2), each with the behaviour that closes it. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { entryHash, GENESIS } from '../src/audit.ts';
import { crossCheck, DOCUMENT_SLOTS } from '../src/bundles.ts';
import { loadConfig } from '../src/config.ts';
import { LARGE_BODY_SLOTS } from '../src/http.ts';
import { postGuarded } from '../src/notify.ts';
import { MANUAL_SLOTS } from '../src/routes/bundles.ts';
import { startServer } from '../src/server.ts';
import { assertSafeTarget, isPrivateAddress, UnsafeTargetError } from '../src/ssrf.ts';
import {
  adminQuery,
  artifact,
  assertStatus,
  bundleHeaders,
  Client,
  doc,
  enrollRunner,
  manifest,
  PASSWORD,
  push,
  sha256,
  signManifest,
  startTestServer,
  world,
  type Runner,
  type World,
} from './helpers.ts';

describe('H1: POST /bundles authenticates before it reads', () => {
  let w: World;
  let runner: Runner;
  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
  });
  after(() => w.server.stop());

  test('without the headers, or with an unknown key, the body is never read', async () => {
    // A body that never ends: a server that read before authenticating would hang here.
    const endless = () =>
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(64 * 1024));
          return new Promise((resolve) => setTimeout(resolve, 50));
        },
      });
    for (const headers of [
      {},
      bundleHeaders({ keyId: 'ed25519:00000000000000000000000000000000', privateKey: runner.privateKey }, '{}'),
    ]) {
      const started = Date.now();
      const res = await fetch(`${w.server.url}/api/v1/bundles`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: endless(),
        duplex: 'half',
        signal: AbortSignal.timeout(5000),
      } as RequestInit);
      assert.equal(res.status, 401);
      assert.ok(Date.now() - started < 3000);
    }
  });

  test('a stale date, a wrong signature or a body that does not match its hash is refused', async () => {
    const m = manifest('shop', []);
    const envelope = signManifest(m, runner);
    const stale = new Date(Date.now() - 10 * 60_000).toUTCString();
    assertStatus(await new Client(w.server.url).pushBundle(envelope, runner, { date: stale }), 401);
    const forged = await new Client(w.server.url).pushBundle(envelope, runner, {
      headers: { 'x-vgate-runner-signature': Buffer.alloc(64).toString('base64') },
    });
    assertStatus(forged, 401);
    const swapped = await new Client(w.server.url).pushBundle(envelope, runner, {
      tamperBody: (body) => body.replace('"passed"', '"failed"'),
    });
    assertStatus(swapped, 400);
    assert.match(swapped.body.message, /X-Vgate-Content-SHA256/);
    assertStatus(await new Client(w.server.url).pushBundle(envelope, runner), 201);
  });

  test('a manifest body is at most 4 MB, and only a few are read at once', async () => {
    const big = { payload: { pad: 'x'.repeat(4 * 1024 * 1024 + 10) }, signature: { keyId: runner.keyId } };
    const tooBig = await new Client(w.server.url).pushBundle(big, runner);
    assertStatus(tooBig, 413);
    const held = Array.from({ length: LARGE_BODY_SLOTS.max }, () => LARGE_BODY_SLOTS.tryAcquire());
    try {
      const busy = await new Client(w.server.url).pushBundle(signManifest(manifest('shop', []), runner), runner);
      assertStatus(busy, 429);
    } finally {
      for (const release of held) release?.();
    }
    assertStatus(await new Client(w.server.url).pushBundle(signManifest(manifest('shop', []), runner), runner), 201);
  });

  test('manual manifests: the same cap, and a few at once per person', async () => {
    const engineer = await w.person('engineer');
    const held = Array.from({ length: MANUAL_SLOTS.max }, () => MANUAL_SLOTS.tryAcquire(engineer.id));
    const m = manifest('shop', [], { kind: 'manual', outcome: 'passed', verdict: 'passed' });
    try {
      assertStatus(await engineer.client.post('/projects/shop/manual-bundles', m), 429);
    } finally {
      for (const release of held) release?.();
    }
    assertStatus(await engineer.client.post('/projects/shop/manual-bundles', m), 201);
    const huge = { ...m, id: randomUUID(), summary: 'x'.repeat(4 * 1024 * 1024) };
    assertStatus(await engineer.client.post('/projects/shop/manual-bundles', huge), 413);
  });

  test('a new bundle is on the audit record', async () => {
    const { manifest: m } = await push(w, runner, []);
    const { rows } = await w.server.sql.query(
      `SELECT * FROM audit_log WHERE action = 'bundle.created' AND target = $1`,
      [`bundle:${m.id}`],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor_type, 'runner');
  });
});

describe('H2: documents are parsed once, bounded, and only small ones are kept', () => {
  let w: World;
  let runner: Runner;
  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
  });
  after(() => w.server.stop());

  test('too many documents, too many document bytes, or one file under several paths: 422', async () => {
    const many = manifest('shop', []);
    many.documents = Array.from({ length: 65 }, (_, i) => ({
      path: `d${i}.json`,
      sha256: sha256(`doc ${i}`),
      size: 10,
      mediaType: 'application/json',
      schema: 'vgate.verdict/1',
    }));
    const r1 = await new Client(w.server.url).pushBundle(signManifest(many, runner), runner);
    assertStatus(r1, 422);
    assert.ok(r1.body.details.some((d: string) => /at most 64 documents/.test(d)));
    const heavy = manifest('shop', []);
    heavy.documents = [0, 1, 2].map((i) => ({
      path: `big${i}.json`,
      sha256: sha256(`big ${i}`),
      size: 12 * 1024 * 1024,
      mediaType: 'application/json',
      schema: 'vgate.verdict/1',
    }));
    const r2 = await new Client(w.server.url).pushBundle(signManifest(heavy, runner), runner);
    assertStatus(r2, 422);
    assert.ok(r2.body.details.some((d: string) => /total at most/.test(d)));
    const verdict = doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' });
    const twice = manifest('shop', [verdict, { ...verdict, path: 'again.json' }]);
    const r3 = await new Client(w.server.url).pushBundle(signManifest(twice, runner), runner);
    assertStatus(r3, 422);
    assert.ok(r3.body.details.some((d: string) => /same file/.test(d)));
  });

  test('a large document still decides the outcome, but is read through the file URL', async () => {
    const padding = 'x'.repeat(300 * 1024);
    const big = doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'fail', padding });
    const small = doc('guard.json', { schema: 'vgate.guard/1', decision: 'auto' }, 'vgate.guard/1');
    const { runId } = await push(w, runner, [big, small], { outcome: 'passed', verdict: 'pass' });
    const run = await w.admin.get(`/runs/${runId}`);
    assert.equal(run.body.outcome, 'failed');
    assert.deepEqual(run.body.documentsTruncated, ['verdict.json']);
    assert.ok(!('verdict.json' in run.body.documents));
    assert.deepEqual(run.body.documents['guard.json'], { schema: 'vgate.guard/1', decision: 'auto' });
    const file = await w.admin.get(`/runs/${runId}/files/${sha256(big.bytes)}`);
    assertStatus(file, 200);
    assert.equal(file.text.length, big.bytes.length);
    const { rows } = await w.server.sql.query(
      `SELECT parsed, document_truncated FROM run_files WHERE run_id = $1 AND path = 'verdict.json'`,
      [runId],
    );
    assert.equal(rows[0].parsed, null);
    assert.equal(rows[0].document_truncated, true);
  });

  test('only a few completions parse documents at once', async () => {
    const files = [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass', n: randomUUID() })];
    const m = manifest('shop', files);
    const anon = new Client(w.server.url);
    assertStatus(await anon.pushBundle(signManifest(m, runner), runner), 201);
    assertStatus(
      await anon.request('PUT', `/bundles/${m.id}/blobs/${sha256(files[0].bytes)}`, { body: files[0].bytes }),
      204,
    );
    const held = Array.from({ length: DOCUMENT_SLOTS.max }, () => DOCUMENT_SLOTS.tryAcquire());
    try {
      assertStatus(await anon.post(`/bundles/${m.id}/complete`), 429);
    } finally {
      for (const release of held) release?.();
    }
    assertStatus(await anon.post(`/bundles/${m.id}/complete`), 200);
  });

  test('L12: an unreadable document that should carry a verdict is never a pass', () => {
    const result = crossCheck({ outcome: 'passed', verdict: 'pass', kind: 'gate' }, [
      { path: 'verdict.json', schema: 'vgate.verdict/1', payload: undefined },
    ]);
    assert.equal(result.outcome, 'attention');
    const other = crossCheck({ outcome: 'passed', verdict: 'pass', kind: 'gate' }, [
      { path: 'notes.json', schema: 'vgate.flake/1', payload: undefined },
    ]);
    assert.equal(other.outcome, 'passed');
  });
});

describe('M5: a slow notification target cannot stall delivery', () => {
  let hang: Server;
  let base = '';
  before(async () => {
    // Accepts the request and never answers.
    hang = createServer(() => undefined);
    await new Promise<void>((resolve) => hang.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(hang.address() as AddressInfo).port}`;
  });
  after(() => {
    hang.closeAllConnections();
    hang.close();
  });

  test('one absolute deadline per delivery', async () => {
    const started = Date.now();
    await assert.rejects(postGuarded(`${base}/hook`, '{}', {}, true, 300), /no answer within 300 ms/);
    assert.ok(Date.now() - started < 2000);
  });

  test('a hanging target does not hold back the others', async () => {
    const w = await world({ VGATE_ALLOW_PRIVATE_WEBHOOKS: '1', VGATE_DELIVERY_TIMEOUT_MS: '500' });
    const ok = createServer((req, res) => {
      req.resume();
      req.on('end', () => res.writeHead(204).end());
    });
    await new Promise<void>((resolve) => ok.listen(0, '127.0.0.1', resolve));
    try {
      const runner = await enrollRunner(w);
      for (const target of [`${base}/a`, `${base}/b`, `http://127.0.0.1:${(ok.address() as AddressInfo).port}/ok`])
        assertStatus(
          await w.admin.post('/projects/shop/notifications', { channel: 'webhook', target, events: ['run.failed'] }),
          201,
        );
      await push(w, runner, [], { outcome: 'failed', verdict: 'fail' });
      const started = Date.now();
      assert.equal(await w.server.deps.notifier.deliverDue(), 3);
      assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
      const { rows } = await w.server.sql.query('SELECT status, last_error FROM notification_outbox ORDER BY id');
      assert.deepEqual(
        rows.map((r) => r.status),
        ['pending', 'pending', 'delivered'],
      );
      assert.match(rows[0].last_error, /no answer within 500 ms/);
    } finally {
      ok.close();
      await w.server.stop();
    }
  });
});

describe('M7: storage quotas and pending bundles', () => {
  let w: World;
  let runner: Runner;
  before(async () => {
    w = await world({ VGATE_PROJECT_QUOTA_BYTES: '1000', VGATE_MAX_PENDING_BUNDLES: '2' });
    runner = await enrollRunner(w);
  });
  after(() => w.server.stop());

  test('a project cannot store past its quota; the same bytes count once', async () => {
    const a = artifact('a.bin', 'a'.repeat(600), 'application/octet-stream', 'other');
    await push(w, runner, [a]);
    await push(w, runner, [{ ...a, path: 'again.bin' }]);
    const b = artifact('b.bin', 'b'.repeat(600), 'application/octet-stream', 'other');
    const over = await new Client(w.server.url).pushBundle(signManifest(manifest('shop', [b]), runner), runner);
    assertStatus(over, 413);
    assert.match(over.body.message, /quota/);
  });

  test('at most N pending bundles per runner', async () => {
    await w.server.sql.query(`DELETE FROM bundles WHERE state = 'pending'`);
    const anon = new Client(w.server.url);
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const m = manifest('shop', []);
      ids.push(m.id);
      assertStatus(await anon.pushBundle(signManifest(m, runner), runner), 201);
    }
    const third = await anon.pushBundle(signManifest(manifest('shop', []), runner), runner);
    assertStatus(third, 429);
    assert.match(third.body.message, /pending/);
    // Re-sending a pending one is still fine; completing one makes room.
    assertStatus(await anon.post(`/bundles/${ids[0]}/complete`), 200);
    assertStatus(await anon.pushBundle(signManifest(manifest('shop', []), runner), runner), 201);
  });
});

describe('L8, L9: permissions are re-checked when they are used', () => {
  let w: World;
  before(async () => {
    w = await world();
  });
  after(() => w.server.stop());

  test('a removed member cannot finish a manual bundle', async () => {
    const engineer = await w.person('engineer');
    const files = [artifact('step.txt', `by hand ${randomUUID()}`, 'text/plain', 'log')];
    const m = manifest('shop', files, { kind: 'manual', outcome: 'passed', verdict: 'passed' });
    assertStatus(await engineer.client.post('/projects/shop/manual-bundles', m), 201);
    assertStatus(await w.admin.del(`/projects/shop/members/${engineer.id}`), 204);
    assertStatus(
      await engineer.client.request('PUT', `/bundles/${m.id}/blobs/${sha256(files[0].bytes)}`, {
        body: files[0].bytes,
      }),
      404,
    );
    assertStatus(await engineer.client.post(`/bundles/${m.id}/complete`), 404);
    // A stakeholder (who may not upload manual results) cannot finish one either.
    const other = await w.person('engineer');
    const m2 = manifest('shop', [], { kind: 'manual', outcome: 'passed', verdict: 'passed' });
    assertStatus(await other.client.post('/projects/shop/manual-bundles', m2), 201);
    assertStatus(await w.admin.put(`/projects/shop/members/${other.id}`, { role: 'stakeholder' }), 200);
    assertStatus(await other.client.post(`/bundles/${m2.id}/complete`), 403);
  });

  test('enrolment tokens die with their issuer’s right to issue them; they can be listed and revoked', async () => {
    const lead = await w.person('qa_lead');
    const token = await lead.client.post('/projects/shop/enrollment-tokens', {});
    assertStatus(token, 201);
    const list = await w.admin.get('/projects/shop/enrollment-tokens');
    assertStatus(list, 200);
    const listed = list.body.items.find((t: { issuedBy: { id: string } }) => t.issuedBy.id === lead.id);
    assert.equal(listed.state, 'active');
    assert.ok(!JSON.stringify(list.body).includes(token.body.token), 'token values are never listed');
    assertStatus(await w.admin.put(`/projects/shop/members/${lead.id}`, { role: 'engineer' }), 200);
    const enroll = (t: string) =>
      new Client(w.server.url).post('/runners/enroll', {
        token: t,
        name: 'x',
        publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }),
      });
    assertStatus(await enroll(token.body.token), 401);
    const after = (await w.admin.get('/projects/shop/enrollment-tokens')).body.items.find(
      (t: { id: string }) => t.id === listed.id,
    );
    assert.equal(after.state, 'revoked');

    // An issuer who is disabled: their tokens stop working.
    const lead2 = await w.person('qa_lead');
    const t2 = await lead2.client.post('/projects/shop/enrollment-tokens', {});
    assertStatus(await w.admin.patch(`/users/${lead2.id}`, { disabled: true }), 200);
    assertStatus(await enroll(t2.body.token), 401);

    // Revoked by hand.
    const t3 = await w.admin.post('/projects/shop/enrollment-tokens', {});
    const id3 = (await w.admin.get('/projects/shop/enrollment-tokens')).body.items[0].id;
    assertStatus(await w.admin.del(`/projects/shop/enrollment-tokens/${id3}`), 204);
    assertStatus(await enroll(t3.body.token), 401);
    assertStatus(await w.admin.del(`/projects/shop/enrollment-tokens/${randomUUID()}`), 404);
    const engineer = await w.person('engineer');
    assertStatus(await engineer.client.get('/projects/shop/enrollment-tokens'), 403);
    const t4 = await w.admin.post('/projects/shop/enrollment-tokens', {});
    assertStatus(await enroll(t4.body.token), 201);
  });
});

describe('L10: the audit log under a role that cannot rewrite it, and anchored heads', () => {
  test('truncate is refused; a non-owner runtime role cannot disable the triggers', async () => {
    const owner = await startTestServer();
    const role = `vgate_app_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const dbName = new URL(owner.dbUrl).pathname.slice(1);
    try {
      await assert.rejects(owner.sql.query('TRUNCATE audit_log'), /append-only/);
      await adminQuery(`CREATE ROLE ${role} LOGIN PASSWORD 'app-pass'`);
      await owner.sql.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${role}`);
      await owner.sql.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await owner.sql.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
      await owner.sql.query(`REVOKE UPDATE, DELETE, TRUNCATE ON audit_log, schema_migrations FROM ${role}`);
      await owner.sql.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
      const appUrl = new URL(owner.dbUrl);
      appUrl.username = role;
      appUrl.password = 'app-pass';
      const config = loadConfig({
        VGATE_DATABASE_URL: appUrl.toString(),
        VGATE_MIGRATIONS_DATABASE_URL: owner.dbUrl,
        PORT: '0',
        VGATE_STORAGE: 'fs',
        VGATE_STORAGE_DIR: owner.storageDir,
      });
      const app = await startServer(config, { workers: false, hostname: '127.0.0.1' });
      try {
        const c = new Client(app.url);
        assertStatus(await c.post('/auth/setup', { email: 'a@example.test', name: 'A', password: PASSWORD }), 201);
        assertStatus(await c.post('/projects', { slug: 'shop', name: 'Shop' }), 201);
        assert.equal((await c.get('/audit/verify')).body.ok, true);
        await assert.rejects(app.deps.db.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update'), /owner/);
        await assert.rejects(app.deps.db.query(`UPDATE audit_log SET target = 'x'`), /permission denied/);
        await assert.rejects(app.deps.db.query('DELETE FROM audit_log'), /permission denied/);
      } finally {
        await app.close();
      }
    } finally {
      await owner.stop();
      await adminQuery(`DROP ROLE IF EXISTS ${role}`);
    }
  });

  test('an exported head catches deleted newest entries', async () => {
    const w = await world();
    try {
      const head = await w.admin.get('/audit/head');
      assertStatus(head, 200);
      assert.ok(head.body.seq > 0);
      assert.match(head.body.hash, /^[0-9a-f]{64}$/);
      const ok = await w.admin.get(`/audit/verify?seq=${head.body.seq}&hash=${head.body.hash}`);
      assert.deepEqual(ok.body, { ok: true, entries: head.body.seq, brokenAt: null, anchorOk: true });
      assertStatus(await w.admin.get(`/audit/verify?seq=${head.body.seq}`), 400);
      // The newest entry disappears (only an owner with the trigger off could): the chain alone still verifies.
      await w.server.sql.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update');
      await w.server.sql.query('DELETE FROM audit_log WHERE seq = $1', [head.body.seq]);
      await w.server.sql.query('ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_update');
      assert.equal((await w.admin.get('/audit/verify')).body.ok, true);
      const anchored = await w.admin.get(`/audit/verify?seq=${head.body.seq}&hash=${head.body.hash}`);
      assert.equal(anchored.body.ok, false);
      assert.equal(anchored.body.anchorOk, false);
      const person = await w.person(null);
      assertStatus(await person.client.get('/audit/head'), 403);
    } finally {
      await w.server.stop();
    }
  });

  test('the hash uses code-unit key order, whatever the locale (LANG=cs_CZ.UTF-8)', () => {
    const fields = {
      seq: 7,
      at: '2026-11-28T10:00:00.000Z',
      projectId: null,
      actor: { type: 'system' as const },
      action: 'user.updated',
      target: 'user:x',
      details: { h: 3, ch: 1, d: 2, Č: 4, c: 5, Z: 6 },
    };
    // In Czech collation "ch" sorts after "h", and "Č" after "c"; code-unit order puts Z, c, ch, d, h, Č.
    const expected =
      '{"action":"user.updated","actor":{"type":"system"},"at":"2026-11-28T10:00:00.000Z",' +
      '"details":{"Z":6,"c":5,"ch":1,"d":2,"h":3,"Č":4},"projectId":null,"seq":7,"target":"user:x"}';
    const here = entryHash(GENESIS, fields);
    assert.equal(here, new Bun.CryptoHasher('sha256').update(GENESIS + expected).digest('hex'));
    // Bun's ICU ignores LANG, so the locale check runs the shared canonicalJson under Node (where LANG selects the
    // collation) when a Node with type stripping is available; the literal above already pins code-unit order.
    let child: string | null = null;
    try {
      child = execFileSync(
        'node',
        [
          '--experimental-strip-types',
          '--no-warnings',
          '-e',
          `import(${JSON.stringify(new URL('../../../packages/verification/signing.ts', import.meta.url).pathname)}).then((m) =>
             console.log(JSON.stringify({ canonical: m.canonicalJson(${JSON.stringify(fields.details)}),
                                          collation: ['h', 'ch', 'd'].sort((a, b) => a.localeCompare(b)) })))`,
        ],
        { env: { ...process.env, LANG: 'cs_CZ.UTF-8', LC_ALL: 'cs_CZ.UTF-8' } },
      ).toString();
    } catch {
      child = null;
    }
    if (child) {
      const result = JSON.parse(child);
      if (result.collation.join() === 'd,h,ch')
        assert.equal(result.canonical, '{"Z":6,"c":5,"ch":1,"d":2,"h":3,"Č":4}', 'Czech collation must not matter');
    }
  });
});

describe('L16: SSRF ranges that hide an IPv4 address', () => {
  test('IPv4-compatible and IPv4-translated IPv6 addresses are refused', async () => {
    for (const ip of ['::7f00:1', '::a9fe:a9fe', '::127.0.0.1', '::ffff:0:7f00:1', '::ffff:0:a9fe:a9fe', '::', '::1'])
      assert.equal(isPrivateAddress(ip), true, ip);
    for (const url of [
      'https://[::127.0.0.1]/',
      'https://[::ffff:0:7f00:1]/',
      'https://2130706433/',
      'https://0x7f.1/',
    ])
      await assert.rejects(assertSafeTarget(url, false), UnsafeTargetError, url);
  });
});

describe('M6, L14: approvals name the session that signed', () => {
  test('approval.recorded carries the session label', async () => {
    const w = await world();
    try {
      const runner = await enrollRunner(w);
      const { runId } = await push(w, runner, [], { outcome: 'attention', verdict: 'needs-approval' });
      const stakeholder = await w.person('stakeholder');
      assertStatus(await stakeholder.client.post(`/runs/${runId}/approvals`, { decision: 'approve' }), 201);
      const { rows } = await w.server.sql.query(
        `SELECT a.details, l.details AS login FROM audit_log a, audit_log l
          WHERE a.action = 'approval.recorded' AND l.action = 'auth.login' AND l.target = $1
          ORDER BY l.seq DESC LIMIT 1`,
        [`user:${stakeholder.id}`],
      );
      assert.match(rows[0].details.session, /^[0-9a-f]{12}$/);
      assert.equal(rows[0].details.session, rows[0].login.session);
    } finally {
      await w.server.stop();
    }
  });
});
