/** Enrolment, the signed upload protocol and everything it must refuse. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { signEvidence } from '../../../packages/verification/signing.ts';
import { collectGarbage } from '../src/bundles.ts';
import {
  artifact,
  assertStatus,
  Client,
  doc,
  enrollRunner,
  keyPair,
  manifest,
  PNG,
  push,
  selfCheckHeaders,
  sha256,
  signManifest,
  uploadAndComplete,
  world,
  type Runner,
  type World,
} from './helpers.ts';

describe('enrolment', () => {
  let w: World;
  before(async () => {
    w = await world();
  });
  after(() => w.server.stop());

  test('a token enrols one runner, once', async () => {
    const token = await w.admin.post('/projects/shop/enrollment-tokens', { expiresInMinutes: 30 });
    assertStatus(token, 201);
    assert.match(token.body.token, /^vget_/);
    const expires = Date.parse(token.body.expiresAt) - Date.now();
    assert.ok(expires > 29 * 60_000 && expires <= 30 * 60_000 + 5000);
    const anon = new Client(w.server.url);
    const first = await anon.post('/runners/enroll', {
      token: token.body.token,
      name: 'gha',
      publicKey: keyPair().publicKey,
    });
    assertStatus(first, 201);
    assert.equal(first.body.project, 'shop');
    assert.match(first.body.keyId, /^ed25519:[0-9a-f]{32}$/);
    const reuse = await anon.post('/runners/enroll', {
      token: token.body.token,
      name: 'gha2',
      publicKey: keyPair().publicKey,
    });
    assertStatus(reuse, 401);
    // The token is stored only as a hash.
    const { rows } = await w.server.sql.query('SELECT token_hash FROM enrollment_tokens');
    assert.ok(rows.every((r) => r.token_hash !== token.body.token && /^[0-9a-f]{64}$/.test(r.token_hash)));
    const audit = await w.server.sql.query(
      `SELECT * FROM audit_log WHERE action IN ('runner.enrolled', 'enrollment_token.issued')`,
    );
    assert.equal(audit.rows.length, 2);
  });

  test('an expired token is refused; an unknown one too', async () => {
    const token = await w.admin.post('/projects/shop/enrollment-tokens', {});
    await w.server.sql.query(`UPDATE enrollment_tokens SET expires_at = now() - interval '1 second'`);
    const anon = new Client(w.server.url);
    assertStatus(
      await anon.post('/runners/enroll', { token: token.body.token, name: 'x', publicKey: keyPair().publicKey }),
      401,
    );
    assertStatus(
      await anon.post('/runners/enroll', { token: 'vget_nope', name: 'x', publicKey: keyPair().publicKey }),
      401,
    );
  });

  test('only Ed25519 public keys; the same key twice is a conflict that does not burn the token', async () => {
    const anon = new Client(w.server.url);
    const t1 = (await w.admin.post('/projects/shop/enrollment-tokens', {})).body.token;
    assertStatus(await anon.post('/runners/enroll', { token: t1, name: 'x', publicKey: 'not a key' }), 400);
    const { generateKeyPairSync } = await import('node:crypto');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' });
    assertStatus(await anon.post('/runners/enroll', { token: t1, name: 'x', publicKey: rsa }), 400);
    const keys = keyPair();
    assertStatus(await anon.post('/runners/enroll', { token: t1, name: 'x', publicKey: keys.publicKey }), 201);
    const t2 = (await w.admin.post('/projects/shop/enrollment-tokens', {})).body.token;
    assertStatus(await anon.post('/runners/enroll', { token: t2, name: 'y', publicKey: keys.publicKey }), 409);
    assertStatus(await anon.post('/runners/enroll', { token: t2, name: 'y', publicKey: keyPair().publicKey }), 201);
  });

  test('expiresInMinutes is bounded', async () => {
    assertStatus(await w.admin.post('/projects/shop/enrollment-tokens', { expiresInMinutes: 1 }), 400);
    assertStatus(await w.admin.post('/projects/shop/enrollment-tokens', { expiresInMinutes: 10081 }), 400);
  });

  test('runner self-check: signed date within 5 minutes; revoked refused; last seen updated', async () => {
    const runner = await enrollRunner(w);
    const anon = new Client(w.server.url);
    const ok = await anon.get('/runners/self', selfCheckHeaders(runner));
    assertStatus(ok, 200);
    assert.equal(ok.body.keyId, runner.keyId);
    assert.equal(ok.body.revoked, false);
    assert.ok(ok.body.lastSeenAt);
    const stale = new Date(Date.now() - 6 * 60_000).toUTCString();
    assertStatus(await anon.get('/runners/self', selfCheckHeaders(runner, stale)), 401);
    const headers = selfCheckHeaders(runner);
    headers['x-vgate-date'] = new Date(Date.now() + 1000).toUTCString();
    assertStatus(await anon.get('/runners/self', headers), 401);
    const other = { ...runner, privateKey: keyPair().privateKey };
    assertStatus(await anon.get('/runners/self', selfCheckHeaders(other)), 401);
    assertStatus(await anon.get('/runners/self'), 401);
    assertStatus(await w.admin.del(`/projects/shop/runners/${runner.runnerId}`), 204);
    assertStatus(await anon.get('/runners/self', selfCheckHeaders(runner)), 401);
    const list = await w.admin.get('/projects/shop/runners');
    const listed = list.body.items.find((r: { id: string }) => r.id === runner.runnerId);
    assert.equal(listed.revoked, true);
    assert.equal(listed.enrolledBy, 'Ayu Admin');
  });
});

describe('signed bundles', () => {
  let w: World;
  let runner: Runner;
  const anon = () => new Client(w.server.url);
  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
    assertStatus(await w.admin.post('/projects', { slug: 'other', name: 'Other' }), 201);
  });
  after(() => w.server.stop());

  test('happy path: signed manifest, blobs, complete -> a run', async () => {
    const files = [
      doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' }),
      artifact('ui/home.png', PNG, 'image/png'),
      artifact('logs/app.log', 'started\n', 'text/plain', 'log'),
    ];
    const m = manifest('shop', files);
    const c = anon();
    const created = await c.pushBundle(signManifest(m, runner), runner);
    assertStatus(created, 201);
    assert.equal(created.body.state, 'pending');
    assert.equal(created.body.bundleId, m.id);
    assert.equal(created.body.runId ?? null, null);
    assert.deepEqual([...created.body.missing].sort(), files.map((f) => sha256(f.bytes)).sort());
    // Not complete until every blob is there.
    const early = await c.post(`/bundles/${m.id}/complete`);
    assertStatus(early, 409);
    assert.equal(early.body.details.length, 3);
    const runId = await uploadAndComplete(c, m, files);
    assert.ok(runId);
    const run = await w.admin.get(`/runs/${runId}`);
    assertStatus(run, 200);
    assert.equal(run.body.outcome, 'passed');
    assert.equal(run.body.origin.type, 'runner');
    assert.equal(run.body.origin.runner, 'ci-runner');
    assert.equal(run.body.origin.runnerRevoked, false);
    assert.equal(run.body.signature.verified, true);
    assert.equal(run.body.signature.keyId, runner.keyId);
    assert.deepEqual(run.body.documents['verdict.json'], { schema: 'vgate.verdict/1', verdict: 'pass' });
    assert.equal(run.body.files.length, 3);
    assert.equal(run.body.screenshots, 1);
    assert.deepEqual(run.body.consistency, []);
    assert.equal(run.body.pullRequest.number, 42);
    assert.equal(run.body.commit.branch, 'feature/orders');
    // Completing again is idempotent; so is re-sending the manifest.
    const again = await c.post(`/bundles/${m.id}/complete`);
    assertStatus(again, 200);
    assert.equal(again.body.runId, runId);
    const resend = await c.pushBundle(signManifest(m, runner), runner);
    assertStatus(resend, 200);
    assert.equal(resend.body.state, 'complete');
    assert.equal(resend.body.runId, runId);
    // Uploading to a complete bundle is a conflict.
    const put = await c.request('PUT', `/bundles/${m.id}/blobs/${sha256(PNG)}`, { body: PNG });
    assertStatus(put, 409);
    const audit = await w.server.sql.query(`SELECT * FROM audit_log WHERE action = 'run.created' AND target = $1`, [
      `run:${runId}`,
    ]);
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_type, 'runner');
  });

  test('a blob already stored is not asked for again (content addressing)', async () => {
    const files = [artifact('ui/home.png', PNG, 'image/png')];
    const m = manifest('shop', files);
    const created = await anon().pushBundle(signManifest(m, runner), runner);
    assertStatus(created, 201);
    assert.deepEqual(created.body.missing, []);
    const done = await anon().post(`/bundles/${m.id}/complete`);
    assertStatus(done, 200);
    assert.equal(done.body.state, 'complete');
    const { rows } = await w.server.sql.query('SELECT count(*)::int AS n FROM blobs WHERE sha256 = $1', [sha256(PNG)]);
    assert.equal(rows[0].n, 1);
  });

  test('same id with the same manifest is idempotent; with a different manifest a conflict', async () => {
    const m = manifest('shop', [artifact('a.txt', 'a', 'text/plain', 'log')]);
    assertStatus(await anon().pushBundle(signManifest(m, runner), runner), 201);
    const same = await anon().pushBundle(signManifest(m, runner), runner);
    assertStatus(same, 200);
    assert.equal(same.body.state, 'pending');
    const changed = await anon().pushBundle(signManifest({ ...m, summary: 'different' }, runner), runner);
    assertStatus(changed, 409);
  });

  test('refused signatures: tampered, other key, unknown key, revoked runner, algorithm confusion', async () => {
    const m = manifest('shop', []);
    const signed = signManifest(m, runner);

    const tampered = structuredClone(signed);
    tampered.payload.outcome = 'failed';
    tampered.payload.verdict = 'fail';
    assertStatus(await anon().pushBundle(tampered, runner), 401);

    const otherKey = signManifest(m, { keyId: runner.keyId, privateKey: keyPair().privateKey });
    assertStatus(await anon().pushBundle(otherKey, runner), 401);

    const bogus = { keyId: 'ed25519:00000000000000000000000000000000', privateKey: runner.privateKey };
    const unknownReply = await anon().pushBundle(signManifest(m, bogus), bogus);
    assertStatus(unknownReply, 401);
    assert.match(unknownReply.body.message, /unknown key/);

    // HMAC "signed" with the runner's public key as the shared secret: the classic algorithm-confusion forgery.
    const hmac = signEvidence(m, { algorithm: 'hmac-sha256', key: runner.publicKey, keyId: runner.keyId });
    const hmacReply = await anon().pushBundle(hmac, runner);
    assertStatus(hmacReply, 401);
    assert.match(hmacReply.body.message, /algorithm/i);
    // Relabelling the HMAC envelope as ed25519 does not help either.
    const relabelled = structuredClone(hmac);
    relabelled.signature.algorithm = 'ed25519';
    assertStatus(await anon().pushBundle(relabelled, runner), 401);

    assertStatus(await anon().pushBundle({ payload: m }, runner), 400);
    assertStatus(await anon().pushBundle(m, runner), 400);
    assertStatus(await anon().pushBundle({ payload: m, signature: { ...signed.signature, schema: 'x' } }, runner), 401);
    // The envelope must name the key that signed the request.
    const other = await enrollRunner(w, 'shop', 'other-runner');
    const crossed = await anon().pushBundle(signed, other);
    assertStatus(crossed, 401);
    assert.match(crossed.body.message, /different key/);
    const revoked = await enrollRunner(w, 'shop', 'to-revoke');
    const before = manifest('shop', []);
    assertStatus(await anon().pushBundle(signManifest(before, revoked), revoked), 201);
    assertStatus(await w.admin.del(`/projects/shop/runners/${revoked.runnerId}`), 204);
    const after = await anon().pushBundle(signManifest(manifest('shop', []), revoked), revoked);
    assertStatus(after, 401);
    assert.match(after.body.message, /revoked/);
    // A bundle it started before the revocation cannot be completed after it.
    assertStatus(await anon().post(`/bundles/${before.id}/complete`), 409);
    const { rows } = await w.server.sql.query('SELECT count(*)::int AS n FROM bundles');
    assert.ok(rows[0].n >= 1);
  });

  test('a runner pushes only to its own project, and never a manual bundle', async () => {
    const wrongProject = await anon().pushBundle(signManifest(manifest('other', []), runner), runner);
    assertStatus(wrongProject, 403);
    const manualKind = await anon().pushBundle(
      signManifest(manifest('shop', [], { kind: 'manual', verdict: 'passed' }), runner),
      runner,
    );
    assertStatus(manualKind, 422);
  });

  test('invalid manifests are 422 with details, including path traversal', async () => {
    const png = artifact('ui/home.png', PNG, 'image/png');
    for (const bad of ['../etc/passwd', '/etc/passwd', 'ui/../../x', 'ui\\x.png', 'a//b', './x', 'x\u0000y']) {
      const m = manifest('shop', [png]);
      m.artifacts[0].path = bad;
      const reply = await anon().pushBundle(signManifest(m, runner), runner);
      assertStatus(reply, 422);
      assert.equal(reply.body.error, 'unprocessable');
      assert.ok(
        reply.body.details.some((d: string) => d.includes('safe relative path')),
        bad,
      );
    }
    const m = manifest('shop', [png]);
    m.artifacts[0].sha256 = 'ABC';
    assertStatus(await anon().pushBundle(signManifest(m, runner), runner), 422);
    const notUuid = manifest('shop', [], { id: 'not-a-uuid' });
    assertStatus(await anon().pushBundle(signManifest(notUuid, runner), runner), 422);
  });

  test('blobs: hash mismatch, not listed, too large, wrong size', async () => {
    const bytes = Buffer.from('hello evidence');
    const files = [artifact('notes.txt', bytes, 'text/plain', 'log')];
    const m = manifest('shop', files);
    assertStatus(await anon().pushBundle(signManifest(m, runner), runner), 201);
    const url = `/bundles/${m.id}/blobs/${sha256(bytes)}`;
    // Same length, different bytes.
    const mismatch = await anon().request('PUT', url, { body: Buffer.from('HELLO evidence') });
    assertStatus(mismatch, 400);
    assert.match(mismatch.body.message, /hash/);
    // Shorter than listed.
    assertStatus(await anon().request('PUT', url, { body: Buffer.from('hello') }), 400);
    // Longer than listed: refused by Content-Length, and by counting when the length is not declared.
    assertStatus(await anon().request('PUT', url, { body: Buffer.from('hello evidence, and then some') }), 413);
    const chunked = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('hello evidence'));
        controller.enqueue(new TextEncoder().encode(' and more bytes'));
        controller.close();
      },
    });
    const streamed = await fetch(`${w.server.url}/api/v1${url}`, {
      method: 'PUT',
      body: chunked as BodyInit,
      duplex: 'half',
    } as RequestInit);
    assert.equal(streamed.status, 413);
    // A hash the manifest does not list.
    const other = Buffer.from('not in the manifest');
    assertStatus(await anon().request('PUT', `/bundles/${m.id}/blobs/${sha256(other)}`, { body: other }), 404);
    assertStatus(await anon().request('PUT', `/bundles/${randomUUID()}/blobs/${sha256(bytes)}`, { body: bytes }), 404);
    assertStatus(await anon().request('PUT', `/bundles/${m.id}/blobs/not-a-sha`, { body: bytes }), 404);
    // Nothing half-written is left behind, and the right bytes still go in.
    const { rows } = await w.server.sql.query('SELECT count(*)::int AS n FROM blobs WHERE sha256 = $1', [
      sha256(bytes),
    ]);
    assert.equal(rows[0].n, 0);
    assertStatus(await anon().request('PUT', url, { body: bytes }), 204);
    const { readdir } = await import('node:fs/promises');
    assert.deepEqual(await readdir(`${w.server.storageDir}/tmp`), []);
  });

  test('VGATE_MAX_BLOB_BYTES caps a blob below the manifest limit', async () => {
    const small = await world({ VGATE_MAX_BLOB_BYTES: '10' });
    try {
      const r = await enrollRunner(small);
      const big = artifact('big.txt', 'x'.repeat(11), 'text/plain', 'log');
      const m = manifest('shop', [big]);
      assertStatus(await new Client(small.server.url).pushBundle(signManifest(m, r), r), 201);
      const reply = await new Client(small.server.url).request('PUT', `/bundles/${m.id}/blobs/${sha256(big.bytes)}`, {
        body: big.bytes,
      });
      assertStatus(reply, 413);
      assert.equal(reply.body.error, 'too_large');
    } finally {
      await small.server.stop();
    }
  });

  test('consistency: a manifest claiming passed over a failing verdict.json becomes failed', async () => {
    const verdict = doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'fail', reasons: ['3 tests failed'] });
    const { runId } = await push(w, runner, [verdict], { outcome: 'passed', verdict: 'pass' });
    const run = await w.admin.get(`/runs/${runId}`);
    assert.equal(run.body.outcome, 'failed');
    assert.equal(run.body.consistency.length, 1);
    assert.match(run.body.consistency[0], /verdict\.json says "fail" \(failed\), but the manifest says passed/);
    const { rows } = await w.server.sql.query('SELECT claimed_outcome FROM runs WHERE id = $1', [runId]);
    assert.equal(rows[0].claimed_outcome, 'passed');
  });

  test('consistency: signed envelopes, guard decisions, the manifest verdict word, non-JSON documents', async () => {
    const envelope = signEvidence(
      { schema: 'vgate.decision/1', decision: 'blocked' },
      { algorithm: 'ed25519', key: runner.privateKey, keyId: 'ci-verdict' },
    );
    const files = [
      doc('decision.json', envelope, 'vgate.decision/1'),
      doc('guard.json', { schema: 'vgate.guard/1', decision: 'needs-human' }, 'vgate.guard/1'),
      doc('broken.json', 'x', 'vgate.verdict/1'),
    ];
    files[2].bytes = Buffer.from('{not json');
    const { runId } = await push(w, runner, files, { kind: 'decision', outcome: 'passed', verdict: 'merge' });
    const run = await w.admin.get(`/runs/${runId}`);
    assert.equal(run.body.outcome, 'failed');
    assert.deepEqual(run.body.documents['decision.json'], { schema: 'vgate.decision/1', decision: 'blocked' });
    assert.equal(run.body.documents['broken.json'], null);
    const text = run.body.consistency.join('\n');
    assert.match(text, /decision\.json says "blocked"/);
    assert.match(text, /guard\.json says "needs-human" \(attention\)/);
    assert.match(text, /broken\.json is not valid JSON/);

    const word = await push(w, runner, [], { outcome: 'passed', verdict: 'fail' });
    const wordRun = await w.admin.get(`/runs/${word.runId}`);
    assert.equal(wordRun.body.outcome, 'failed');
    assert.match(wordRun.body.consistency[0], /its own verdict "fail" means failed/);

    // A document that agrees, or is worse-reported in the manifest than in the evidence, is not a problem.
    const honest = await push(w, runner, [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' })], {
      outcome: 'failed',
      verdict: 'fail',
    });
    const honestRun = await w.admin.get(`/runs/${honest.runId}`);
    assert.equal(honestRun.body.outcome, 'failed');
    assert.deepEqual(honestRun.body.consistency, []);
  });

  test('quality checks: load, dast and invariants bundles are runs of their own kind, judged by checkVerdict', async () => {
    const report = (kind: string, over: Record<string, unknown> = {}) => ({
      schema: `vgate.${kind}/1`,
      kind,
      service: 'orders',
      environment: 'local',
      sealed: true,
      verdict: 'pass',
      reasons: ['ok'],
      findings: [],
      details: {},
      ...over,
    });
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['pass', {}, 'passed'],
      ['pass', { findings: [{ severity: 'block', id: 'checkout.p95', detail: 'p95 412 ms > 300 ms' }] }, 'failed'],
      ['pass', { findings: undefined }, 'attention'],
      [
        'dast',
        { verdict: 'needs-review', findings: [{ severity: 'approve', id: '10202:/login', detail: 'x' }] },
        'attention',
      ],
      [
        'invariants',
        { verdict: 'breach', findings: [{ severity: 'block', id: 'ledger.balanced', detail: 'x' }] },
        'failed',
      ],
    ];
    for (const [which, over, expected] of cases) {
      const kind = which === 'pass' ? 'load' : which;
      const claim = { kind: kind as 'load', outcome: 'passed' as const, verdict: 'pass' };
      const { runId } = await push(w, runner, [doc(`${kind}.json`, report(kind, over), `vgate.${kind}/1`)], claim);
      const run = await w.admin.get(`/runs/${runId}`);
      assert.equal(run.body.kind, kind);
      assert.equal(run.body.outcome, expected, `${kind} ${JSON.stringify(over)}`);
    }
  });

  test('quality checks: a load bundle without its report document is attention, even when it claims passed', async () => {
    const { runId } = await push(w, runner, [], { kind: 'load', outcome: 'passed', verdict: 'pass' });
    const run = await w.admin.get(`/runs/${runId}`);
    assert.equal(run.body.outcome, 'attention');
    assert.match(run.body.consistency.join('\n'), /must carry exactly one vgate\.load\/1 document \(found 0\)/);
  });

  test('pending bundles older than 24 hours and unreferenced blobs are collected', async () => {
    const bytes = Buffer.from(`abandoned ${randomUUID()}`);
    const files = [artifact('abandoned.txt', bytes, 'text/plain', 'log')];
    const m = manifest('shop', files);
    assertStatus(await anon().pushBundle(signManifest(m, runner), runner), 201);
    assertStatus(await anon().request('PUT', `/bundles/${m.id}/blobs/${sha256(bytes)}`, { body: bytes }), 204);
    const kept = await collectGarbage(w.server.deps.storage, w.server.dbUrl);
    assert.equal(kept.bundles, 0);
    await w.server.sql.query(`UPDATE bundles SET created_at = now() - interval '25 hours' WHERE id = $1`, [m.id]);
    const collected = await collectGarbage(w.server.deps.storage, w.server.dbUrl);
    assert.equal(collected.bundles, 1);
    assert.equal(collected.blobs, 1);
    const { rows } = await w.server.sql.query('SELECT count(*)::int AS n FROM blobs WHERE sha256 = $1', [
      sha256(bytes),
    ]);
    assert.equal(rows[0].n, 0);
    assert.equal(
      await w.server.deps.storage.exists(
        `blobs/${sha256(bytes).slice(0, 2)}/${sha256(bytes).slice(2, 4)}/${sha256(bytes)}`,
      ),
      false,
    );
    // Blobs of completed runs stay.
    const png = await w.server.sql.query('SELECT count(*)::int AS n FROM blobs WHERE sha256 = $1', [sha256(PNG)]);
    assert.equal(png.rows[0].n, 1);
    assertStatus(await anon().post(`/bundles/${m.id}/complete`), 404);
  });
});

describe('proof of possession across projects', () => {
  let w: World;
  let runnerA: Runner;
  let runnerB: Runner;
  const anon = () => new Client(w.server.url);
  const secret = Buffer.from(`project A's private screenshot ${randomUUID()}`);
  let runA = '';

  before(async () => {
    w = await world();
    assertStatus(await w.admin.post('/projects', { slug: 'beta', name: 'Beta' }), 201);
    runnerA = await enrollRunner(w, 'shop', 'runner-a');
    runnerB = await enrollRunner(w, 'beta', 'runner-b');
    runA = (await push(w, runnerA, [artifact('ui/secret.png', secret, 'image/png')])).runId;
  });
  after(() => w.server.stop());

  const listInB = async (bytes: Buffer, size = bytes.length) => {
    const m = manifest('beta', [artifact('stolen.png', bytes, 'image/png')]);
    m.artifacts[0].size = size;
    const created = await anon().pushBundle(signManifest(m, runnerB), runnerB);
    assertStatus(created, 201);
    return { m, created };
  };

  test('a hash only another project holds is missing, cannot be claimed without its bytes, and does not leak', async () => {
    const { m, created } = await listInB(secret);
    assert.deepEqual(created.body.missing, [sha256(secret)], 'global presence never counts');
    // Completing without uploading is refused with the missing list.
    const early = await anon().post(`/bundles/${m.id}/complete`);
    assertStatus(early, 409);
    assert.deepEqual(early.body.details, [sha256(secret)]);
    // A PUT is always hashed: wrong bytes of the right size are refused, an empty body too.
    const wrong = Buffer.alloc(secret.length, 0x41);
    assertStatus(await anon().request('PUT', `/bundles/${m.id}/blobs/${sha256(secret)}`, { body: wrong }), 400);
    assertStatus(
      await anon().request('PUT', `/bundles/${m.id}/blobs/${sha256(secret)}`, { body: Buffer.alloc(0) }),
      400,
    );
    assertStatus(await anon().post(`/bundles/${m.id}/complete`), 409);
    const state = await anon().pushBundle(signManifest(m, runnerB), runnerB);
    assertStatus(state, 200);
    assert.deepEqual(state.body.missing, [sha256(secret)]);
    // Nobody in B can reach A's file through any run.
    const bAdmin = await w.person(null);
    assertStatus(await w.admin.put(`/projects/beta/members/${bAdmin.id}`, { role: 'admin' }), 200);
    assertStatus(await bAdmin.client.get(`/runs/${runA}/files/${sha256(secret)}`), 404);
  });

  test('uploading the real bytes proves possession: stored once, usable by B', async () => {
    const { m } = await listInB(secret);
    const before = await w.server.sql.query('SELECT count(*)::int AS n FROM blobs');
    assertStatus(await anon().request('PUT', `/bundles/${m.id}/blobs/${sha256(secret)}`, { body: secret }), 204);
    const after = await w.server.sql.query('SELECT count(*)::int AS n FROM blobs');
    assert.equal(after.rows[0].n, before.rows[0].n, 'deduplicated in storage');
    const done = await anon().post(`/bundles/${m.id}/complete`);
    assertStatus(done, 200);
    const fileForB = await w.admin.get(`/runs/${done.body.runId}/files/${sha256(secret)}`);
    assertStatus(fileForB, 200);
    assert.equal(fileForB.text.length > 0, true);
  });

  test('re-use inside the same project still skips the upload', async () => {
    const m = manifest('shop', [artifact('again/secret.png', secret, 'image/png')]);
    const created = await anon().pushBundle(signManifest(m, runnerA), runnerA);
    assertStatus(created, 201);
    assert.deepEqual(created.body.missing, []);
    // A PUT of a proven hash is a no-op.
    assertStatus(
      await anon().request('PUT', `/bundles/${m.id}/blobs/${sha256(secret)}`, { body: Buffer.from('x') }),
      204,
    );
    assertStatus(await anon().post(`/bundles/${m.id}/complete`), 200);
  });

  test('a size that differs from the stored bytes is never proven', async () => {
    // Same project, real hash, wrong size: re-use does not apply, and no bytes can match both.
    const m = manifest('shop', [artifact('lying.png', secret, 'image/png')]);
    m.artifacts[0].size = secret.length + 5;
    const created = await anon().pushBundle(signManifest(m, runnerA), runnerA);
    assertStatus(created, 201);
    assert.deepEqual(created.body.missing, [sha256(secret)]);
    assertStatus(await anon().request('PUT', `/bundles/${m.id}/blobs/${sha256(secret)}`, { body: secret }), 400);
    const refused = await anon().post(`/bundles/${m.id}/complete`);
    assertStatus(refused, 409);
    assert.deepEqual(refused.body.details, [sha256(secret)]);
    // Another project claiming a smaller size cannot get it either.
    const { m: small } = await listInB(secret, secret.length - 1);
    assertStatus(await anon().request('PUT', `/bundles/${small.id}/blobs/${sha256(secret)}`, { body: secret }), 413);
    assertStatus(await anon().post(`/bundles/${small.id}/complete`), 409);
  });

  test('manual bundles follow the same rule', async () => {
    const engineer = await w.person(null);
    assertStatus(await w.admin.put(`/projects/beta/members/${engineer.id}`, { role: 'engineer' }), 200);
    const other = Buffer.from(`only in shop ${randomUUID()}`);
    await push(w, runnerA, [artifact('shop-only.txt', other, 'text/plain', 'log')]);
    const m = manifest('beta', [artifact('x.txt', other, 'text/plain', 'log')], {
      kind: 'manual',
      outcome: 'passed',
      verdict: 'passed',
    });
    const created = await engineer.client.post('/projects/beta/manual-bundles', m);
    assertStatus(created, 201);
    assert.deepEqual(created.body.missing, [sha256(other)]);
    assertStatus(await engineer.client.post(`/bundles/${m.id}/complete`), 409);
  });

  test('garbage collection keeps blobs any run or pending bundle references', async () => {
    const pendingBytes = Buffer.from(`pending ${randomUUID()}`);
    const m = manifest('beta', [artifact('p.txt', pendingBytes, 'text/plain', 'log')]);
    assertStatus(await anon().pushBundle(signManifest(m, runnerB), runnerB), 201);
    assertStatus(
      await anon().request('PUT', `/bundles/${m.id}/blobs/${sha256(pendingBytes)}`, { body: pendingBytes }),
      204,
    );
    await collectGarbage(w.server.deps.storage, w.server.dbUrl);
    const { rows } = await w.server.sql.query('SELECT sha256 FROM blobs WHERE sha256 = ANY($1)', [
      [sha256(pendingBytes), sha256(secret)],
    ]);
    assert.equal(rows.length, 2, 'a pending bundle and a run both keep their blobs');
    assertStatus(await w.admin.get(`/runs/${runA}/files/${sha256(secret)}`), 200);
  });
});
