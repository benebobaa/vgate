/** Runs: manual results, sign-off, files served safely, lists and stats. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import {
  artifact,
  assertStatus,
  Client,
  doc,
  enrollRunner,
  manifest,
  PNG,
  push,
  sha256,
  uploadAndComplete,
  world,
  type Reply,
  type Runner,
  type World,
} from './helpers.ts';

describe('manual runs and sign-off', () => {
  let w: World;
  before(async () => {
    w = await world();
  });
  after(() => w.server.stop());

  test('an engineer uploads a manual result; they cannot sign it off; a stakeholder can', async () => {
    const engineer = await w.person('engineer');
    const stakeholder = await w.person('stakeholder');
    const files = [artifact('checkout/step-1.png', PNG, 'image/png')];
    const m = manifest('shop', files, {
      kind: 'manual',
      outcome: 'passed',
      verdict: 'passed',
      title: 'Checkout by hand on staging',
      stage: 'uat',
    });
    const created = await engineer.client.post('/projects/shop/manual-bundles', m);
    assertStatus(created, 201);
    // Only the uploader's session may add blobs or complete it.
    const stranger = new Client(w.server.url);
    assertStatus(await stranger.request('PUT', `/bundles/${m.id}/blobs/${sha256(PNG)}`, { body: PNG }), 401);
    assertStatus(await stakeholder.client.request('PUT', `/bundles/${m.id}/blobs/${sha256(PNG)}`, { body: PNG }), 404);
    assertStatus(await stakeholder.client.post(`/bundles/${m.id}/complete`), 404);
    assertStatus(await stranger.post(`/bundles/${m.id}/complete`), 401);
    // ...and with the CSRF header.
    assertStatus(
      await engineer.client.request('PUT', `/bundles/${m.id}/blobs/${sha256(PNG)}`, { body: PNG, csrf: false }),
      403,
    );
    const runId = await uploadAndComplete(engineer.client, m, files);
    const run = await stakeholder.client.get(`/runs/${runId}`);
    assertStatus(run, 200);
    assert.equal(run.body.kind, 'manual');
    assert.deepEqual(run.body.origin, { type: 'manual', user: run.body.origin.user, userId: engineer.id });
    const listed = await stakeholder.client.get('/projects/shop/runs?origin=manual');
    assert.equal(listed.body.items[0].origin.userId, engineer.id);
    assert.equal(run.body.signature.verified, false);

    const self = await engineer.client.post(`/runs/${runId}/approvals`, { decision: 'approve' });
    assertStatus(self, 403);
    // Even if they are promoted to a signing role.
    assertStatus(await w.admin.put(`/projects/shop/members/${engineer.id}`, { role: 'qa_lead' }), 200);
    assertStatus(await engineer.client.post(`/runs/${runId}/approvals`, { decision: 'approve' }), 403);

    assertStatus(await stakeholder.client.post(`/runs/${runId}/approvals`, { decision: 'maybe' }), 400);
    const signed = await stakeholder.client.post(`/runs/${runId}/approvals`, {
      decision: 'approve',
      comment: 'Looks right on staging.',
    });
    assertStatus(signed, 201);
    assert.equal(signed.body.decision, 'approve');
    assert.equal(signed.body.role, 'stakeholder');
    assert.equal(signed.body.comment, 'Looks right on staging.');
    assert.equal(signed.body.user.id, stakeholder.id);
    const detail = await w.admin.get(`/runs/${runId}`);
    assert.equal(detail.body.approval, 'approved');
    assert.equal(detail.body.approvals.length, 1);
    // A later rejection becomes the latest decision; the role is the one held at the time.
    assertStatus(await w.admin.put(`/projects/shop/members/${stakeholder.id}`, { role: 'qa_lead' }), 200);
    assertStatus(await stakeholder.client.post(`/runs/${runId}/approvals`, { decision: 'reject' }), 201);
    const later = await w.admin.get(`/runs/${runId}`);
    assert.equal(later.body.approval, 'rejected');
    assert.deepEqual(
      later.body.approvals.map((a: { role: string }) => a.role),
      ['stakeholder', 'qa_lead'],
    );
  });

  test('manual bundles: kind, outcome and project are checked; a stakeholder cannot upload', async () => {
    const engineer = await w.person('engineer');
    const stakeholder = await w.person('stakeholder');
    const base = { kind: 'manual' as const, outcome: 'passed' as const, verdict: 'passed' };
    assertStatus(await stakeholder.client.post('/projects/shop/manual-bundles', manifest('shop', [], base)), 403);
    assertStatus(
      await engineer.client.post('/projects/shop/manual-bundles', manifest('shop', [], { ...base, kind: 'gate' })),
      422,
    );
    assertStatus(
      await engineer.client.post(
        '/projects/shop/manual-bundles',
        manifest('shop', [], { ...base, outcome: 'neutral' }),
      ),
      422,
    );
    assertStatus(await engineer.client.post('/projects/shop/manual-bundles', manifest('elsewhere', [], base)), 422);
    const bad = manifest('shop', [artifact('../escape.png', PNG, 'image/png')], base);
    const reply = await engineer.client.post('/projects/shop/manual-bundles', bad);
    assertStatus(reply, 422);
    assert.ok(reply.body.details.length > 0);
    // Same id from another uploader is a conflict, not a takeover.
    const m = manifest('shop', [], base);
    assertStatus(await engineer.client.post('/projects/shop/manual-bundles', m), 201);
    assertStatus(await engineer.client.post('/projects/shop/manual-bundles', m), 200);
    const other = await w.person('engineer');
    assertStatus(await other.client.post('/projects/shop/manual-bundles', m), 409);
  });
});

describe('files', () => {
  let w: World;
  let runner: Runner;
  let runId = '';
  const html = Buffer.from('<html><script>alert(document.cookie)</script></html>');
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const video = Buffer.alloc(1000, 7);
  const text = Buffer.from('plain log line\n');
  const json = Buffer.from('{"a":1}');
  const js = Buffer.from('alert(1)');
  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
    const pushed = await push(w, runner, [
      artifact('ui/home.png', PNG, 'image/png'),
      artifact('report/index.html', html, 'text/html', 'report'),
      artifact('ui/logo.svg', svg, 'image/svg+xml'),
      artifact('video/run.mp4', video, 'video/mp4', 'video'),
      artifact('logs/app.log', text, 'text/plain', 'log'),
      artifact('data/raw.json', json, 'application/json', 'other'),
      artifact('x/app.js', js, 'application/javascript', 'other'),
    ]);
    runId = pushed.runId;
  });
  after(() => w.server.stop());

  const file = (sha: string, headers: Record<string, string> = {}, query = '') =>
    w.admin.get(`/runs/${runId}/files/${sha}${query}`, headers);

  const sandboxed = (headers: Headers) => {
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headers.get('content-security-policy'), "sandbox; default-src 'none'");
  };

  test('a PNG is inline with its own type', async () => {
    const reply = await file(sha256(PNG));
    assertStatus(reply, 200);
    assert.equal(reply.headers.get('content-type'), 'image/png');
    assert.match(reply.headers.get('content-disposition')!, /^inline; filename="home\.png"/);
    sandboxed(reply.headers);
  });

  test('HTML, SVG and JavaScript are octet-stream attachments, never rendered', async () => {
    for (const [bytes, name] of [
      [html, 'index.html'],
      [svg, 'logo.svg'],
      [js, 'app.js'],
    ] as const) {
      const reply = await file(sha256(bytes));
      assertStatus(reply, 200);
      assert.equal(reply.headers.get('content-type'), 'application/octet-stream', name);
      assert.match(
        reply.headers.get('content-disposition')!,
        new RegExp(`^attachment; filename="${name.replace('.', '\\.')}"`),
      );
      sandboxed(reply.headers);
      assert.equal(reply.text, bytes.toString());
    }
  });

  test('text and JSON are inline with an explicit UTF-8 charset', async () => {
    const t = await file(sha256(text));
    assert.equal(t.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.match(t.headers.get('content-disposition')!, /^inline/);
    sandboxed(t.headers);
    const j = await file(sha256(json));
    assert.equal(j.headers.get('content-type'), 'application/json; charset=utf-8');
  });

  test('?download forces an attachment', async () => {
    const reply = await file(sha256(PNG), {}, '?download=1');
    assert.match(reply.headers.get('content-disposition')!, /^attachment/);
  });

  test('video supports Range requests', async () => {
    const full = await fetch(`${w.server.url}/api/v1/runs/${runId}/files/${sha256(video)}`, {
      headers: { cookie: w.admin.cookie },
    });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(full.headers.get('content-type'), 'video/mp4');
    assert.equal((await full.arrayBuffer()).byteLength, 1000);
    const head = await fetch(`${w.server.url}/api/v1/runs/${runId}/files/${sha256(video)}`, {
      method: 'HEAD',
      headers: { cookie: w.admin.cookie },
    });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '1000');
    assert.equal(head.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    const part = await fetch(`${w.server.url}/api/v1/runs/${runId}/files/${sha256(video)}`, {
      headers: { cookie: w.admin.cookie, range: 'bytes=100-199' },
    });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 100-199/1000');
    assert.equal(part.headers.get('content-length'), '100');
    assert.equal((await part.arrayBuffer()).byteLength, 100);
    sandboxed(part.headers);
    const suffix = await fetch(`${w.server.url}/api/v1/runs/${runId}/files/${sha256(video)}`, {
      headers: { cookie: w.admin.cookie, range: 'bytes=-10' },
    });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get('content-range'), 'bytes 990-999/1000');
    await suffix.arrayBuffer();
    const open = await fetch(`${w.server.url}/api/v1/runs/${runId}/files/${sha256(video)}`, {
      headers: { cookie: w.admin.cookie, range: 'bytes=900-' },
    });
    assert.equal(open.headers.get('content-range'), 'bytes 900-999/1000');
    await open.arrayBuffer();
    const bad = await fetch(`${w.server.url}/api/v1/runs/${runId}/files/${sha256(video)}`, {
      headers: { cookie: w.admin.cookie, range: 'bytes=5000-6000' },
    });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('content-range'), 'bytes */1000');
    await bad.arrayBuffer();
  });

  test('a file of another run, or not in this run, is 404', async () => {
    assertStatus(await file(sha256(Buffer.from('nothing'))), 404);
    assertStatus(await file('not-a-sha'), 404);
    const other = await push(w, runner, [artifact('only.txt', 'only here', 'text/plain', 'log')]);
    assertStatus(await w.admin.get(`/runs/${runId}/files/${sha256(Buffer.from('only here'))}`), 404);
    assertStatus(await w.admin.get(`/runs/${other.runId}/files/${sha256(Buffer.from('only here'))}`), 200);
  });
});

describe('lists and stats', () => {
  let w: World;
  let runner: Runner;
  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
  });
  after(() => w.server.stop());

  test('newest first, cursor pagination, filters', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      const outcome = i % 3 === 0 ? 'failed' : 'passed';
      const { runId } = await push(w, runner, [], {
        outcome,
        verdict: outcome === 'failed' ? 'fail' : 'pass',
        stage: i < 4 ? 'pr' : 'sit',
        service: i % 2 ? 'example-orders' : 'example-payments',
        commit: { sha: `${String(i).repeat(7)}abcdef`, branch: i < 2 ? 'main' : 'feature/x', dirty: false },
      });
      ids.unshift(runId);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const reply: Reply = await w.admin.get(`/projects/shop/runs?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      assertStatus(reply, 200);
      seen.push(...reply.body.items.map((r: { id: string }) => r.id));
      cursor = reply.body.nextCursor;
      pages++;
    } while (cursor);
    assert.equal(pages, 3);
    assert.deepEqual(seen, ids);
    const failed = await w.admin.get('/projects/shop/runs?outcome=failed');
    assert.equal(failed.body.items.length, 3);
    assert.equal((await w.admin.get('/projects/shop/runs?stage=sit')).body.items.length, 3);
    assert.equal((await w.admin.get('/projects/shop/runs?service=example-orders')).body.items.length, 3);
    assert.equal((await w.admin.get('/projects/shop/runs?branch=main')).body.items.length, 2);
    assert.equal((await w.admin.get('/projects/shop/runs?commit=3333333')).body.items.length, 1);
    assert.equal((await w.admin.get('/projects/shop/runs?origin=manual')).body.items.length, 0);
    assert.equal((await w.admin.get('/projects/shop/runs?origin=runner')).body.items.length, 7);
    assert.equal((await w.admin.get('/projects/shop/runs?kind=gate')).body.items.length, 7);
    assertStatus(await w.admin.post(`/runs/${ids[0]}/approvals`, { decision: 'approve' }), 201);
    assert.equal((await w.admin.get('/projects/shop/runs?approval=approved')).body.items.length, 1);
    assert.equal((await w.admin.get('/projects/shop/runs?approval=none')).body.items.length, 6);
    assertStatus(await w.admin.get('/projects/shop/runs?cursor=garbage'), 400);
    assertStatus(await w.admin.get('/projects/shop/runs?limit=500'), 400);
    assertStatus(await w.admin.get('/projects/shop/runs?commit=12'), 400);
    const facets = await w.admin.get('/projects/shop/facets');
    assertStatus(facets, 200);
    assert.deepEqual(facets.body.services, ['example-orders', 'example-payments']);
    assert.deepEqual(facets.body.stages, ['pr', 'sit']);
    assert.deepEqual(facets.body.branches, ['feature/x', 'main'], 'most recently seen first');
    const summary = (await w.admin.get('/projects/shop/runs?limit=1')).body.items[0];
    assert.equal(summary.origin.type, 'runner');
    assert.ok(!('userId' in summary.origin));
    for (const key of [
      'id',
      'project',
      'stage',
      'kind',
      'title',
      'outcome',
      'verdict',
      'summary',
      'commit',
      'startedAt',
      'receivedAt',
      'origin',
      'approval',
    ])
      assert.ok(key in summary, key);
  });

  test('stats: counts, manual share, pass rate, sign-off and a zero-filled daily series', async () => {
    const s = await world();
    try {
      const r = await enrollRunner(s);
      const make = (outcome: 'passed' | 'failed' | 'attention' | 'neutral', verdict: string) =>
        push(s, r, [], { outcome, verdict });
      const p1 = await make('passed', 'pass');
      await make('passed', 'pass');
      await make('failed', 'fail');
      const a1 = await make('attention', 'needs-approval');
      await make('attention', 'needs-approval');
      await make('neutral', 'not-applicable');
      const engineer = await s.person('engineer');
      const m = manifest('shop', [], { kind: 'manual', outcome: 'passed', verdict: 'passed' });
      assertStatus(await engineer.client.post('/projects/shop/manual-bundles', m), 201);
      assertStatus(await engineer.client.post(`/bundles/${m.id}/complete`), 200);
      // Sign-offs: one approval after 2 hours, one rejection after 4.
      assertStatus(await s.admin.post(`/runs/${a1.runId}/approvals`, { decision: 'approve' }), 201);
      assertStatus(await s.admin.post(`/runs/${p1.runId}/approvals`, { decision: 'reject' }), 201);
      await s.server.sql.query(`UPDATE runs SET first_signoff_at = received_at + interval '2 hours' WHERE id = $1`, [
        a1.runId,
      ]);
      await s.server.sql.query(`UPDATE runs SET first_signoff_at = received_at + interval '4 hours' WHERE id = $1`, [
        p1.runId,
      ]);
      // One run outside a 7-day window.
      const old = await make('failed', 'fail');
      await s.server.sql.query(`UPDATE runs SET received_at = now() - interval '10 days' WHERE id = $1`, [old.runId]);

      const stats = await s.admin.get('/projects/shop/stats?days=7');
      assertStatus(stats, 200);
      const b = stats.body;
      assert.equal(b.days, 7);
      assert.equal(b.runs, 7);
      assert.deepEqual(b.byOutcome, { passed: 3, failed: 1, attention: 2, neutral: 1 });
      assert.equal(b.manualShare, 1 / 7);
      assert.equal(b.passRate, 3 / 6);
      assert.deepEqual(b.signOff, { approved: 1, rejected: 1, pending: 1, medianHours: 3 });
      assert.equal(b.daily.length, 7);
      const today = new Date().toISOString().slice(0, 10);
      assert.equal(b.daily[6].date, today);
      assert.deepEqual(b.daily[6], { date: today, passed: 3, failed: 1, attention: 2, neutral: 1, manual: 1 });
      for (const day of b.daily.slice(0, 6))
        assert.deepEqual([day.passed, day.failed, day.attention, day.neutral, day.manual], [0, 0, 0, 0, 0]);
      const wide = await s.admin.get('/projects/shop/stats');
      assert.equal(wide.body.days, 30);
      assert.equal(wide.body.runs, 8);
      assert.equal(wide.body.daily.length, 30);
      assertStatus(await s.admin.get('/projects/shop/stats?days=0'), 400);
      assertStatus(await s.admin.get('/projects/shop/stats?days=366'), 400);
      const empty = await s.admin.post('/projects', { slug: 'empty', name: 'Empty' });
      assertStatus(empty, 201);
      const none = await s.admin.get('/projects/empty/stats?days=3');
      assert.equal(none.body.runs, 0);
      assert.equal(none.body.manualShare, 0);
      assert.equal(none.body.passRate, null);
      assert.equal(none.body.signOff.medianHours, null);
      assert.equal(none.body.daily.length, 3);
    } finally {
      await s.server.stop();
    }
  });

  test('a run of a revoked runner stays, marked revoked', async () => {
    const temp = await enrollRunner(w, 'shop', 'temporary');
    const { runId } = await push(w, temp, [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' })]);
    assertStatus(await w.admin.del(`/projects/shop/runners/${temp.runnerId}`), 204);
    const run = await w.admin.get(`/runs/${runId}`);
    assert.equal(run.body.origin.runnerRevoked, true);
    assertStatus(await w.admin.get(`/runs/${randomUUID()}`), 404);
    assertStatus(await w.admin.get('/runs/not-a-uuid'), 404);
  });
});
