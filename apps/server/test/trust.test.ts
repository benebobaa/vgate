/**
 * Trust (docs/trust.md): audit tokens and the entries endpoint that lets anyone recompute the chain, anchors reported
 * back, the auditor role (what it can and cannot do), the upload signature kept with a bundle, the runner key registry,
 * and the trust receipt of a change.
 */
import assert from 'node:assert/strict';
import { verify } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { CRITERIA_SCHEMA, summarize, type CriteriaDocument } from '../../../packages/schema/criteria.ts';
import { advanceChain, chainStart, type ChainEntry } from '../../../packages/verification/audit-chain.ts';
import { verifyEvidenceSignature } from '../../../packages/verification/signing.ts';
import {
  assertStatus,
  claimedVerifyJob,
  Client,
  doc,
  enableAgents,
  enrollRunner,
  manifest,
  push,
  sha256,
  verificationDoc,
  verificationManifest,
  world,
  type Reply,
  type Runner,
  type World,
} from './helpers.ts';
import { setLadder } from './stage-helpers.ts';

type Person = Awaited<ReturnType<World['person']>>;

/** A client that sends only an `Authorization: Bearer` header, as a CI job with a token does. */
function bearer(w: World, token: string) {
  const client = new Client(w.server.url);
  const get = (path: string) => client.get(path, { authorization: `Bearer ${token}` });
  const send = (method: string, path: string, json?: unknown) =>
    client.request(method, path, { json, headers: { authorization: `Bearer ${token}` } });
  return { get, send };
}

/** Every entry of the chain through GET /audit/entries, in pages of `limit`. */
async function fetchChain(client: { get: (path: string) => Promise<{ status: number; body: any }> }, limit = 1000) {
  const entries: ChainEntry[] = [];
  let after = 0;
  for (;;) {
    const page = await client.get(`/audit/entries?after=${after}&limit=${limit}`);
    assert.equal(page.status, 200);
    entries.push(...(page.body.items as ChainEntry[]));
    if (page.body.done || page.body.items.length === 0) return { entries, head: page.body.head };
    after = page.body.items[page.body.items.length - 1].seq;
  }
}

describe('audit tokens, entries and anchors', () => {
  let w: World;
  let engineer: Person;
  before(async () => {
    w = await world();
    engineer = await w.person('engineer');
  });
  after(() => w.server.stop());

  async function newToken(name = 'anchor job', expiresInDays = 30) {
    const created = await w.admin.post('/audit/tokens', { name, expiresInDays });
    assertStatus(created, 201);
    assert.match(created.body.token, /^vga_[A-Za-z0-9_-]{43}$/);
    return created.body as { id: string; token: string };
  }

  test('only an instance admin issues, lists and revokes audit tokens; the secret is shown once', async () => {
    for (const reply of [
      await engineer.client.post('/audit/tokens', { name: 'x', expiresInDays: 1 }),
      await engineer.client.get('/audit/tokens'),
      await new Client(w.server.url).get('/audit/tokens'),
    ])
      assert.ok(reply.status === 403 || reply.status === 401, `status ${reply.status}`);
    assertStatus(await w.admin.post('/audit/tokens', { name: '', expiresInDays: 1 }), 400);
    assertStatus(await w.admin.post('/audit/tokens', { name: 'x', expiresInDays: 400 }), 400);
    const token = await newToken('the client QA lead');
    const listed = await w.admin.get('/audit/tokens');
    assertStatus(listed, 200);
    const row = listed.body.find((t: { id: string }) => t.id === token.id);
    assert.equal(row.name, 'the client QA lead');
    assert.equal(row.token, undefined, 'only the hash is stored; the list never carries the secret');
    assert.equal(JSON.stringify(listed.body).includes(token.token), false);
    const stored = await w.server.sql.query('SELECT token_sha256 FROM audit_tokens WHERE id = $1', [token.id]);
    assert.equal(stored.rows[0].token_sha256, sha256(token.token));
    // Revoke: the next request is a 401, and revoking again changes nothing.
    assertStatus(await w.admin.del(`/audit/tokens/${token.id}`), 204);
    assertStatus(await w.admin.del(`/audit/tokens/${token.id}`), 204);
    assert.equal((await bearer(w, token.token).get('/audit/head')).status, 401);
    assertStatus(await w.admin.del('/audit/tokens/00000000-0000-4000-8000-000000000000'), 404);
    const actions = (await w.admin.get('/audit/entries?limit=1000')).body.items.map(
      (e: { action: string }) => e.action,
    );
    assert.ok(actions.includes('audit_token.created') && actions.includes('audit_token.revoked'));
  });

  test('an audit token reads the chain and reports anchors, and nothing else', async () => {
    const { token } = await newToken();
    const t = bearer(w, token);
    for (const path of ['/audit/head', '/audit/verify', '/audit/entries', '/audit/anchors']) {
      const reply = await t.get(path);
      assert.equal(reply.status, 200, path);
    }
    // Everything else is a 403, whatever the permission a user would need.
    for (const [method, path] of [
      ['GET', '/auth/me'],
      ['GET', '/projects/shop'],
      ['GET', '/projects/shop/runs'],
      ['GET', '/projects/shop/audit'],
      ['GET', '/users'],
      ['GET', '/audit/tokens'],
      ['POST', '/audit/tokens'],
      ['DELETE', '/audit/tokens/00000000-0000-4000-8000-000000000000'],
      ['POST', '/projects/shop/members'],
      ['PUT', '/audit/head'],
    ] as const) {
      const reply = await t.send(method, path, method === 'GET' ? undefined : { name: 'x', expiresInDays: 1 });
      assert.equal(reply.status, 403, `${method} ${path}: ${reply.status} ${reply.text.slice(0, 120)}`);
    }
    // A malformed or unknown token is a 401; the cookie of a signed-in admin does not widen what a token may do.
    assert.equal((await bearer(w, 'vga_short').get('/audit/head')).status, 401);
    assert.equal((await bearer(w, `vga_${'A'.repeat(43)}`).get('/audit/head')).status, 401);
    const both = await w.admin.get('/projects/shop/runs', { authorization: `Bearer ${token}` });
    assert.equal(both.status, 403, 'a token replaces the session: the cookie is not consulted');
    // An expired token is a 401.
    await w.server.sql.query(`UPDATE audit_tokens SET expires_at = now() - interval '1 hour' WHERE token_sha256 = $1`, [
      sha256(token),
    ]);
    assert.equal((await t.get('/audit/head')).status, 401);
  });

  test('the entries are the whole chain, and recomputing every hash client-side agrees with the server', async () => {
    for (let i = 0; i < 5; i++) assertStatus(await w.admin.patch('/projects/shop', { name: `Example Shop ${i}` }), 200);
    const { token } = await newToken();
    const t = bearer(w, token);
    const { entries, head } = await fetchChain(t, 7); // small pages: the paging is part of the claim
    assert.ok(entries.length > 10);
    assert.deepEqual({ seq: entries.at(-1)!.seq, hash: entries.at(-1)!.hash }, head);
    const state = chainStart();
    assert.equal(advanceChain(state, entries), null, 'every link and hash recomputes');
    assert.equal(state.entries, entries.length);
    // The server's own verification agrees on the entry count.
    const verified = await t.get('/audit/verify');
    assert.equal(verified.body.ok, true);
    assert.equal(verified.body.entries, entries.length);
    // A page limit out of range, or a bad cursor, is refused.
    assert.equal((await t.get('/audit/entries?limit=0')).status, 400);
    assert.equal((await t.get('/audit/entries?limit=1001')).status, 400);
    assert.equal((await t.get('/audit/entries?after=-1')).status, 400);
    const empty = await t.get(`/audit/entries?after=${head.seq}`);
    assert.deepEqual(empty.body.items, []);
    assert.equal(empty.body.done, true);
  });

  test('a tampered row, or a removed one, fails the client-side check with a precise reason', async () => {
    const { token } = await newToken();
    const t = bearer(w, token);
    const { entries } = await fetchChain(t);
    const mid = Math.floor(entries.length / 2);
    const edited = entries.map((e, i) => (i === mid ? { ...e, details: { ...e.details, tampered: true } } : e));
    const hashBreak = advanceChain(chainStart(), edited);
    assert.equal(hashBreak?.kind, 'hash');
    assert.equal(hashBreak?.seq, entries[mid].seq);
    const removed = entries.filter((_, i) => i !== mid);
    const linkBreak = advanceChain(chainStart(), removed);
    assert.equal(linkBreak?.kind, 'link');
    assert.equal(linkBreak?.seq, entries[mid + 1].seq);
    // The same entry served twice (a server padding its answer) is out of order, not a longer chain.
    const repeated = [...entries.slice(0, 3), entries[2], ...entries.slice(3)];
    assert.equal(advanceChain(chainStart(), repeated)?.kind, 'order');
    // Entries in another order do not link.
    assert.equal(advanceChain(chainStart(), [entries[1], entries[0], ...entries.slice(2)])?.kind, 'link');
  });

  test('anchors: reported when the chain has exactly that hash, once, audited, and visible to readers', async () => {
    const { token, id } = await newToken('anchor job');
    const t = bearer(w, token);
    const head = (await t.get('/audit/head')).body;
    const input = {
      seq: head.seq,
      hash: head.hash,
      at: '2026-12-10T08:00:00.000Z',
      location: 'git: acme/vgate-anchors',
    };
    const created = await t.send('POST', '/audit/anchors', input);
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.seq, head.seq);
    assert.equal(created.body.reportedBy.type, 'audit_token');
    assert.equal(created.body.location, 'git: acme/vgate-anchors');
    // The same anchor again is the same anchor.
    const again = await t.send('POST', '/audit/anchors', input);
    assert.equal(again.status, 200);
    assert.equal(again.body.id, created.body.id);
    // An anchor the chain contradicts, or that is ahead of it, is refused with the reason.
    const wrong = await t.send('POST', '/audit/anchors', { ...input, hash: 'f'.repeat(64) });
    assert.equal(wrong.status, 409);
    assert.match(wrong.body.message, /has the hash/);
    const ahead = await t.send('POST', '/audit/anchors', { ...input, seq: head.seq + 1000 });
    assert.equal(ahead.status, 409);
    assert.match(ahead.body.message, /no audit entry/);
    assert.equal((await t.send('POST', '/audit/anchors', { ...input, extra: 1 })).status, 400);
    assert.equal((await t.send('POST', '/audit/anchors', { ...input, hash: 'xyz' })).status, 400);
    // A person who is not an instance admin cannot report one.
    assert.equal((await engineer.client.post('/audit/anchors', input)).status, 403);
    // An instance admin can; it lists, and the audit log says who reported it.
    const listed = await w.admin.get('/audit/anchors');
    assertStatus(listed, 200);
    assert.ok(listed.body.items.some((a: { id: string }) => a.id === created.body.id));
    const entries = (await w.admin.get('/audit/entries?limit=1000')).body.items as ChainEntry[];
    const reported = entries.filter((e) => e.action === 'audit.anchor_reported');
    assert.equal(reported.length, 1, 'the second report of the same anchor is not a second event');
    assert.equal(reported[0].actor.id, id);
    assert.equal(reported[0].details.seq, head.seq);
  });
});

describe('the auditor role', () => {
  let w: World;
  let runner: Runner;
  let auditor: Person;
  let lead: Person;
  let runId: string;
  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
    auditor = await w.person('auditor');
    lead = await w.person('qa_lead');
    await setLadder(w);
    const pushed = await push(w, runner, [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' })], {
      change: { id: 'pr-9' },
      pullRequest: { number: 9, headSha: 'a'.repeat(40) },
    });
    runId = pushed.runId;
  });
  after(() => w.server.stop());

  test('reads a project’s audit, runs, evidence, changes, runners’ keys and releases', async () => {
    const file = (await auditor.client.get(`/runs/${runId}`)).body.files[0];
    for (const path of [
      '/projects/shop',
      '/projects/shop/runs',
      `/runs/${runId}`,
      `/runs/${runId}/files/${file.sha256}`,
      `/runs/${runId}/bundle`,
      '/projects/shop/audit',
      '/projects/shop/changes',
      '/projects/shop/changes/pr-9',
      '/projects/shop/changes/pr-9/receipt',
      '/projects/shop/runners',
      '/projects/shop/runner-keys',
      '/projects/shop/releases',
      '/projects/shop/facets',
    ]) {
      const reply = await auditor.client.get(path);
      assert.equal(reply.status, 200, `${path}: ${reply.status} ${reply.text.slice(0, 120)}`);
    }
  });

  test('can do nothing else: no sign-off, no upload, no settings, no stats, no people, no agents', async () => {
    for (const path of [
      '/projects/shop/stats',
      '/projects/shop/kpis',
      '/projects/shop/members',
      '/projects/shop/notifications',
      '/projects/shop/incidents',
      '/projects/shop/jobs',
      '/projects/shop/agent-policy',
      '/projects/shop/tokens',
      '/projects/shop/ci-identities',
      '/projects/shop/integrations/github',
      '/projects/shop/stages',
      '/users',
      '/audit/head',
      '/audit/verify',
      '/audit/entries',
      '/audit/tokens',
    ]) {
      const reply = await auditor.client.get(path);
      assert.equal(reply.status, 403, `GET ${path}: ${reply.status}`);
    }
    for (const [method, path, json] of [
      ['POST', `/runs/${runId}/approvals`, { decision: 'approve' }],
      ['POST', '/projects/shop/manual-bundles', {}],
      ['POST', '/projects/shop/incidents', { title: 'x' }],
      ['POST', '/projects/shop/notifications', {}],
      ['POST', '/projects/shop/jobs', {}],
      ['POST', '/projects/shop/enrollment-tokens', {}],
      ['PUT', '/projects/shop/stages', { stages: [] }],
      ['PATCH', '/projects/shop', { name: 'x' }],
      ['DELETE', '/projects/shop/runners/00000000-0000-4000-8000-000000000000', undefined],
      ['POST', '/audit/anchors', { seq: 1, hash: 'a'.repeat(64), at: '2026-12-10T08:00:00.000Z' }],
    ] as const) {
      const reply = await auditor.client.request(method, path, { json });
      assert.equal(reply.status, 403, `${method} ${path}: ${reply.status} ${reply.text.slice(0, 120)}`);
    }
    // The run was not signed off by any of that.
    assert.equal((await lead.client.get(`/runs/${runId}`)).body.approval, 'none');
  });

  test('is a member of its own project only; another project does not exist for it', async () => {
    assertStatus(await w.admin.post('/projects', { slug: 'other', name: 'Other' }), 201);
    assert.equal((await auditor.client.get('/projects/other/runs')).status, 404);
  });

  test('a read token can be issued for the auditor: it reads like one, never like a stakeholder', async () => {
    const created = await w.admin.post('/projects/shop/tokens', {
      name: 'external audit',
      expiresInDays: 7,
      role: 'auditor',
    });
    assertStatus(created, 201);
    assert.equal(created.body.role, 'auditor');
    const stakeholder = await w.admin.post('/projects/shop/tokens', { name: 'deploy', expiresInDays: 7 });
    assert.equal(stakeholder.body.role, 'stakeholder', 'stakeholder is the default');
    const a = bearer(w, created.body.token);
    const s = bearer(w, stakeholder.body.token);
    for (const path of [
      '/projects/shop/runs',
      `/runs/${runId}/bundle`,
      '/projects/shop/audit',
      '/projects/shop/runner-keys',
    ])
      assert.equal((await a.get(path)).status, 200, path);
    assert.equal((await a.get('/projects/shop/stats')).status, 403);
    assert.equal((await s.get('/projects/shop/stats')).status, 200);
    // A stakeholder token cannot read the audit log; an auditor's can. Neither writes, neither reaches the chain.
    assert.equal((await s.get('/projects/shop/audit')).status, 403);
    assert.equal((await a.send('POST', `/runs/${runId}/approvals`, { decision: 'approve' })).status, 403);
    assert.equal((await a.get('/audit/head')).status, 403);
    assertStatus(await w.admin.post('/projects/shop/tokens', { name: 'x', expiresInDays: 7, role: 'root' }), 400);
  });
});

describe('what the server keeps to prove a run, and who may check it', () => {
  let w: World;
  let runner: Runner;
  before(async () => {
    w = await world();
    runner = await enrollRunner(w, 'shop', 'ci-runner');
  });
  after(() => w.server.stop());

  test('the signed manifest and the runner’s upload signature are kept and verify with the runner’s public key', async () => {
    const { runId, manifest: m } = await push(w, runner, [
      doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' }),
    ]);
    const reply = await w.admin.get(`/runs/${runId}/bundle`);
    assertStatus(reply, 200);
    const bundle = reply.body;
    assert.equal(bundle.project, 'shop');
    assert.equal(bundle.origin, 'runner');
    assert.equal(bundle.manifest.id, m.id);
    // The manifest signature verifies exactly as signed: Ed25519, over the canonical JSON.
    assert.deepEqual(
      verifyEvidenceSignature(
        { payload: bundle.manifest, signature: bundle.signature },
        {
          key: runner.publicKey,
          expectedAlgorithm: 'ed25519',
        },
      ),
      { ok: true },
    );
    // And so does the upload request's signature, with what it covers.
    assert.equal(bundle.upload.keyId, runner.keyId);
    assert.match(bundle.upload.bodySha256, /^[0-9a-f]{64}$/);
    assert.equal(
      verify(
        null,
        Buffer.from(`POST /api/v1/bundles ${bundle.upload.date} ${bundle.upload.bodySha256}`),
        runner.publicKey,
        Buffer.from(bundle.upload.signature, 'base64'),
      ),
      true,
    );
    // A different key does not verify it.
    const other = await enrollRunner(w, 'shop', 'other');
    assert.equal(
      verify(
        null,
        Buffer.from(`POST /api/v1/bundles ${bundle.upload.date} ${bundle.upload.bodySha256}`),
        other.publicKey,
        Buffer.from(bundle.upload.signature, 'base64'),
      ),
      false,
    );
    // The receipt says it was stored.
    const run = (await w.admin.get(`/projects/shop/runs?limit=1`)).body.items[0];
    assert.equal(run.id, runId);
  });

  test('a manual bundle has no runner signature; a run id nobody can see is a 404', async () => {
    const engineer = await w.person('engineer');
    const m = manifest('shop', [], { kind: 'manual', outcome: 'passed', verdict: 'passed', title: 'manual check' });
    assertStatus(await engineer.client.post('/projects/shop/manual-bundles', m), 201);
    const done = await engineer.client.post(`/bundles/${m.id}/complete`);
    assertStatus(done, 200);
    const bundle = await engineer.client.get(`/runs/${done.body.runId}/bundle`);
    assertStatus(bundle, 200);
    assert.equal(bundle.body.origin, 'manual');
    assert.equal(bundle.body.signature, null);
    assert.equal(bundle.body.upload, null);
    // A person outside the project learns nothing, and a stranger neither.
    const outsider = await w.person(null);
    assert.equal((await outsider.client.get(`/runs/${done.body.runId}/bundle`)).status, 404);
    assert.equal((await new Client(w.server.url).get(`/runs/${done.body.runId}/bundle`)).status, 401);
  });

  test('the registry names every key: public key, validity, revocation', async () => {
    const keys = await w.admin.get('/projects/shop/runner-keys');
    assertStatus(keys, 200);
    const mine = keys.body.items.find((k: { keyId: string }) => k.keyId === runner.keyId);
    assert.equal(mine.algorithm, 'ed25519');
    assert.equal(mine.publicKey.trim(), runner.publicKey.trim());
    assert.equal(mine.revokedAt, null);
    assert.equal(mine.ci, false);
    const one = await w.admin.get(`/projects/shop/runner-keys?keyId=${encodeURIComponent(runner.keyId)}`);
    assert.equal(one.body.items.length, 1);
    assert.equal((await w.admin.get('/projects/shop/runner-keys?keyId=ed25519:nope')).body.items.length, 0);
    // The runner list carries the public key too.
    const runners = await w.admin.get('/projects/shop/runners');
    assert.equal(runners.body.items[0].publicKey.includes('BEGIN PUBLIC KEY'), true);
    // A revoked key stays in the registry, with when it was revoked: signatures from before keep their meaning.
    assertStatus(await w.admin.del(`/projects/shop/runners/${runner.runnerId}`), 204);
    const after = (await w.admin.get(`/projects/shop/runner-keys?keyId=${encodeURIComponent(runner.keyId)}`)).body
      .items[0];
    assert.match(after.revokedAt, /^\d{4}-\d\d-\d\dT/);
    // Another project's members cannot read this registry.
    assertStatus(await w.admin.post('/projects', { slug: 'other', name: 'Other' }), 201);
    const outsider = await w.person(null);
    assert.equal((await outsider.client.get('/projects/shop/runner-keys')).status, 404);
  });
});

describe('the trust receipt', () => {
  let w: World;
  let runner: Runner;
  let lead: Person;
  let stakeholder: Person;
  let engineer: Person;
  const head = 'b'.repeat(40);
  let decisionRun: string;
  let failedVerifyRun: string;
  let manualRun: string;
  let receipt: any;

  function criteria(service: string, commit: string): CriteriaDocument {
    const stories: CriteriaDocument['stories'] = [
      {
        story: 'CHECKOUT',
        title: 'Customers can pay for their cart',
        ticket: null,
        url: null,
        file: 'regression/orders/criteria/CHECKOUT.yaml',
        criteria: [
          {
            id: 'CHECKOUT-AC1',
            status: 'accepted',
            verifiedBy: 'auto',
            reason: null,
            given: 'a cart',
            when: 'the customer pays',
            then: 'an order exists',
            priority: 'high',
            state: 'passed',
            tests: [{ title: '[CHECKOUT-AC1] pays', file: 'checkout.spec.ts', outcome: 'passed' }],
          },
        ],
      },
    ];
    return {
      schema: CRITERIA_SCHEMA,
      service,
      commit,
      startedAt: '2026-12-06T08:00:00.000Z',
      summary: summarize(stories),
      stories,
      unknown: [],
    };
  }

  before(async () => {
    w = await world();
    runner = await enrollRunner(w, 'shop', 'github-actions');
    lead = await w.person('qa_lead');
    stakeholder = await w.person('stakeholder');
    engineer = await w.person('engineer');
    await enableAgents(w);

    // The decision: written by an agent (an attested author), a guard finding, a mutation score.
    const decision = doc(
      'decision.json',
      {
        schema: 'vgate.decision/1',
        decision: 'needs-approval',
        head,
        author: {
          harness: 'claude-code',
          family: 'anthropic',
          model: 'claude-example-1',
          sessionId: 'session-abc',
          evidence: {},
          at: '2026-12-10T07:00:00.000Z',
        },
        services: [
          {
            name: 'example-orders',
            guardFindings: [
              {
                rule: 'test-deleted',
                file: 'services/example-orders/tests/refund.spec.ts',
                detail: 'a test was removed',
              },
            ],
          },
        ],
        mutation: [{ service: 'example-orders', state: 'pass', score: 0.82, threshold: 0.7 }],
      },
      'vgate.decision/1',
    );
    decisionRun = (
      await push(w, runner, [decision], {
        kind: 'decision',
        service: undefined,
        outcome: 'attention',
        verdict: 'needs-approval',
        title: 'decision pr-77',
        commit: { sha: head, branch: 'agent/refunds', dirty: false },
        pullRequest: { number: 77, headSha: head },
        change: { id: 'pr-77' },
      })
    ).runId;
    assertStatus(
      await lead.client.post(`/runs/${decisionRun}/approvals`, {
        decision: 'approve',
        comment: 'the removed test is replaced',
      }),
      201,
    );

    // A gate with its acceptance criteria.
    const c = criteria('example-orders', 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0');
    const cFile = doc('criteria.json', c, CRITERIA_SCHEMA);
    const vFile = doc(
      'verdict.json',
      { schema: 'vgate.verdict/1', verdict: 'pass', criteria: { sha256: sha256(cFile.bytes), summary: c.summary } },
      'vgate.verdict/1',
    );
    await push(w, runner, [vFile, cFile], { change: { id: 'pr-77' }, pullRequest: { number: 77, headSha: head } });

    // An agent verification that failed (evidence-backed), with a note of the agent's own, overruled by the QA lead.
    const job = await claimedVerifyJob(w, runner, { number: 77, headSha: head }, 'openai');
    const verification = await push(
      w,
      runner,
      [verificationDoc(job.id, 'FAIL', { headSha: head, notes: ['the refund path looks racy to me'] })],
      verificationManifest(job.id, { number: 77, headSha: head }, 'failed'),
    );
    failedVerifyRun = verification.runId;
    assertStatus(
      await lead.client.post(`/runs/${failedVerifyRun}/approvals`, {
        decision: 'approve',
        comment: 'The timing test is flaky; I checked the refund by hand.',
      }),
      201,
    );

    // A person's manual result on the same change.
    const m = manifest('shop', [], {
      kind: 'manual',
      outcome: 'passed',
      verdict: 'passed',
      title: 'manual refund check',
      change: { id: 'pr-77' },
    });
    assertStatus(await engineer.client.post('/projects/shop/manual-bundles', m), 201);
    manualRun = (await engineer.client.post(`/bundles/${m.id}/complete`)).body.runId;
    assertStatus(await stakeholder.client.post(`/runs/${manualRun}/approvals`, { decision: 'approve' }), 201);

    // Somebody outside writes the head down and tells the server.
    const tokenReply = await w.admin.post('/audit/tokens', { name: 'anchor', expiresInDays: 30 });
    const t = bearer(w, tokenReply.body.token);
    const tip = (await t.get('/audit/head')).body;
    assertStatus(
      await w.admin.post('/audit/anchors', {
        seq: tip.seq,
        hash: tip.hash,
        at: '2026-12-10T12:00:00.000Z',
        location: 'git: acme/anchors',
      }),
      201,
    );
    const reply = await lead.client.get('/projects/shop/changes/pr-77/receipt');
    assertStatus(reply, 200);
    receipt = reply.body;
  });
  after(() => w.server.stop());

  test('names the change and its author, attested by vgate decide', () => {
    assert.equal(receipt.schema, 'vgate.trust-receipt/1');
    assert.equal(receipt.project.slug, 'shop');
    assert.equal(receipt.change.id, 'pr-77');
    assert.equal(receipt.change.headSha, head);
    assert.equal(receipt.change.pullRequest.number, 77);
    assert.deepEqual(
      {
        kind: receipt.author.kind,
        family: receipt.author.family,
        harness: receipt.author.harness,
        model: receipt.author.model,
        sessionId: receipt.author.sessionId,
        attested: receipt.author.attested,
        source: receipt.author.source,
      },
      {
        kind: 'agent',
        family: 'anthropic',
        harness: 'claude-code',
        model: 'claude-example-1',
        sessionId: 'session-abc',
        attested: true,
        source: 'decision',
      },
    );
  });

  test('lists every run that judged it: runner, agent family, signature, verdict, decision', () => {
    const kinds = receipt.runs.map((r: { kind: string }) => r.kind);
    assert.deepEqual(kinds.sort(), ['decision', 'gate', 'manual', 'verification']);
    const verification = receipt.runs.find((r: { kind: string }) => r.kind === 'verification');
    assert.equal(verification.origin.runner, 'github-actions');
    assert.equal(verification.agent.family, 'openai', 'the agent that wrote the tests, from the job it answers');
    assert.equal(verification.outcome, 'failed');
    assert.equal(verification.signature.signed, true);
    assert.equal(verification.signature.algorithm, 'ed25519');
    assert.equal(verification.signature.keyId, runner.keyId);
    assert.equal(verification.signature.verifiedAtUpload, true);
    assert.equal(verification.signature.uploadSignatureStored, true);
    assert.match(verification.vgateVersion, /\d/);
    const decision = receipt.runs.find((r: { kind: string }) => r.kind === 'decision');
    assert.equal(decision.verdict, 'needs-approval');
    assert.equal(decision.approval, 'approved');
    const manual = receipt.runs.find((r: { kind: string }) => r.kind === 'manual');
    assert.equal(manual.origin.type, 'manual');
    assert.equal(manual.signature.signed, false, 'a person’s result is never presented as signed evidence');
    assert.equal(manual.agent, null);
    assert.deepEqual(receipt.summary.signatures, { verified: 3, total: 4 });
    assert.ok(
      receipt.summary.runners.some((r: { name: string; agentFamily: string | null }) => r.name === 'github-actions'),
    );
  });

  test('shows the guard findings and who approved each', () => {
    assert.equal(receipt.guard.total, 1);
    assert.equal(receipt.guard.approved, 1);
    const finding = receipt.guard.findings[0];
    assert.equal(finding.rule, 'test-deleted');
    assert.equal(finding.service, 'example-orders');
    assert.equal(finding.status, 'approved');
    assert.equal(finding.approvedBy[0].name, lead.email.length > 0 ? finding.approvedBy[0].name : '');
    assert.equal(finding.approvedBy[0].role, 'qa_lead');
    assert.deepEqual(
      receipt.guard.approvers.map((a: { role: string }) => a.role),
      ['qa_lead'],
    );
  });

  test('shows human sign-offs with role and comment, and the override of an agent’s FAIL', () => {
    const byRun = (id: string) => receipt.approvals.filter((a: { runId: string }) => a.runId === id);
    const signOff = byRun(decisionRun)[0];
    assert.equal(signOff.by, 'human');
    assert.equal(signOff.role, 'qa_lead');
    assert.equal(signOff.comment, 'the removed test is replaced');
    assert.equal(signOff.overrulesAgent, false);
    assert.equal(byRun(manualRun)[0].role, 'stakeholder');
    assert.equal(receipt.overrides.length, 1);
    assert.equal(receipt.overrides[0].runId, failedVerifyRun);
    assert.equal(receipt.overrides[0].overrulesAgent, true);
    assert.equal(receipt.overrides[0].comment, 'The timing test is flaky; I checked the refund by hand.');
    assert.equal(receipt.summary.overrides, 1);
  });

  test('labels what an agent wrote as the agent’s, and reads criteria and mutation from signed documents', () => {
    assert.deepEqual(receipt.agentNotes, [
      { by: 'agent', runId: failedVerifyRun, text: 'the refund path looks racy to me' },
    ]);
    assert.equal(receipt.criteria.length, 1);
    assert.equal(receipt.criteria[0].service, 'example-orders');
    assert.equal(receipt.criteria[0].summary.passed, 1);
    assert.deepEqual(
      receipt.mutation.map((m: { service: string; score: number; threshold: number }) => [
        m.service,
        m.score,
        m.threshold,
      ]),
      [['example-orders', 0.82, 0.7]],
    );
  });

  test('links the evidence and the agent’s transcript', async () => {
    const verification = receipt.runs.find((r: { kind: string }) => r.kind === 'verification');
    assert.ok(verification.evidence.documents.some((d: { path: string }) => d.path === 'verification.json'));
    const document = verification.evidence.documents[0];
    // The link works for a member and serves exactly the bytes the receipt names.
    const bytes = await fetch(`${w.server.url}${document.url}`, { headers: { cookie: lead.client.cookie } });
    assert.equal(bytes.status, 200);
    assert.equal(sha256(Buffer.from(await bytes.arrayBuffer())), document.sha256);
  });

  test('carries the audit entries about the change, with their hashes, and the anchor covering them', async () => {
    assert.ok(receipt.audit.entries.length >= 8);
    const actions = receipt.audit.entries.map((e: { action: string }) => e.action);
    for (const a of ['bundle.created', 'run.created', 'approval.recorded']) assert.ok(actions.includes(a), a);
    const chain = (await w.admin.get('/audit/entries?limit=1000')).body.items as ChainEntry[];
    for (const e of receipt.audit.entries) {
      const real = chain.find((c) => c.seq === e.seq)!;
      assert.equal(real.hash, e.hash, `entry ${e.seq}`);
      assert.equal(real.target, e.target);
    }
    assert.equal(receipt.audit.anchor.location, 'git: acme/anchors');
    assert.equal(receipt.audit.anchor.anchoredAt, '2026-12-10T12:00:00.000Z');
    assert.equal(receipt.audit.firstAnchor.id, receipt.audit.anchor.id);
    assert.equal(receipt.audit.anchoredEntries, receipt.audit.entries.length);
    assert.equal(receipt.summary.anchoredAt, '2026-12-10T12:00:00.000Z');
  });

  test('an entry made after the last anchor is not covered; and a change nobody knows is a 404', async () => {
    // New activity on the change: an approval of the manual run by another person comes after the anchor.
    const another = await w.person('stakeholder');
    assertStatus(
      await another.client.post(`/runs/${manualRun}/approvals`, { decision: 'approve', comment: 'seen' }),
      201,
    );
    const after = (await lead.client.get('/projects/shop/changes/pr-77/receipt')).body;
    assert.equal(after.audit.anchor, null, 'the newest entries are newer than every anchor');
    assert.equal(after.summary.anchoredAt, null);
    assert.equal(after.audit.anchoredEntries, after.audit.entries.length - 1);
    assert.equal((await lead.client.get('/projects/shop/changes/pr-9999/receipt')).status, 404);
    assert.equal((await lead.client.get('/projects/shop/changes/not-a-change/receipt')).status, 404);
  });

  test('a change followed by more than a hundred anchors still finds the ones that cover it', async () => {
    const tokenReply = await w.admin.post('/audit/tokens', { name: 'many anchors', expiresInDays: 1 });
    const t = bearer(w, tokenReply.body.token);
    const posted: number[] = [];
    for (let i = 0; i < 105; i++) {
      // Each report is itself an audit entry, so every anchor names a new head.
      const tip = (await t.get('/audit/head')).body;
      assertStatus(
        await w.admin.post('/audit/anchors', { seq: tip.seq, hash: tip.hash, at: '2026-12-11T00:00:00.000Z' }),
        201,
      );
      posted.push(tip.seq);
    }
    const r = (await lead.client.get('/projects/shop/changes/pr-77/receipt')).body;
    assert.equal(r.audit.firstAnchor.seq, posted[0]);
    assert.equal(r.audit.anchor.seq, posted[posted.length - 1]);
    assert.equal(r.audit.anchoredEntries, r.audit.entries.length);
  });

  test('every role that sees changes sees the receipt; a stranger does not', async () => {
    for (const who of [lead, stakeholder, engineer])
      assert.equal((await who.client.get('/projects/shop/changes/pr-77/receipt')).status, 200);
    const outsider = await w.person(null);
    assert.equal((await outsider.client.get('/projects/shop/changes/pr-77/receipt')).status, 404);
    assert.equal((await new Client(w.server.url).get('/projects/shop/changes/pr-77/receipt')).status, 401);
  });

  test('the audit entries are shown only to whoever may read the audit log on its own', async () => {
    const auditor = await w.person('auditor');
    const tokens = async (role?: 'auditor') => {
      const made = await w.admin.post('/projects/shop/tokens', {
        name: `receipt ${role ?? 'stakeholder'}`,
        expiresInDays: 7,
        ...(role ? { role } : {}),
      });
      assertStatus(made, 201);
      return bearer(w, made.body.token);
    };
    const admin = w.admin;
    // The hidden case is a real test only if the log holds entries about this change.
    const known = (await lead.client.get('/projects/shop/changes/pr-77/receipt')).body;
    assert.ok(known.audit.entries.length >= 8, 'the change has audit entries');
    assert.ok(known.audit.entries.every((e: { target: string }) => /^(run|bundle|job):/.test(e.target)));

    const seen: [string, { get(path: string): Promise<Reply> }, boolean][] = [
      ['admin', admin, true],
      ['qa_lead', lead.client, true],
      ['auditor member', auditor.client, true],
      ['auditor read token', await tokens('auditor'), true],
      ['engineer', engineer.client, false],
      ['stakeholder', stakeholder.client, false],
      ['stakeholder read token', await tokens(), false],
    ];
    for (const [who, client, mayRead] of seen) {
      const reply = await client.get('/projects/shop/changes/pr-77/receipt');
      assertStatus(reply, 200);
      const audit = reply.body.audit;
      assert.equal(audit.visible, mayRead, who);
      // The rule is the audit log's own: whoever may not read /audit is not told its entries here either.
      assert.equal((await client.get('/projects/shop/audit')).status === 200, mayRead, `${who}: GET /audit`);
      if (mayRead) {
        assert.equal(audit.entries.length, known.audit.entries.length, who);
        assert.ok(
          audit.entries.every((e: { hash: string }) => /^[0-9a-f]{64}$/.test(e.hash)),
          who,
        );
      } else {
        assert.deepEqual(
          audit,
          { visible: false, entries: [], anchoredEntries: 0, anchor: null, firstAnchor: null },
          who,
        );
        assert.equal(reply.body.summary.anchoredAt, null, who);
        // Nothing of the log leaks through the rest of the receipt either: no hash of an entry, no entry sequence.
        const text = JSON.stringify(reply.body);
        for (const e of known.audit.entries)
          assert.ok(!text.includes(e.hash), `${who} sees the hash of entry ${e.seq}`);
        // The rest of the receipt is what they may read anyway: the runs, the guard, the sign-offs.
        assert.equal(reply.body.runs.length, known.runs.length, who);
        assert.equal(reply.body.approvals.length, known.approvals.length, who);
      }
    }
  });
});

describe('a change with no claim and no agent', () => {
  let w: World;
  let runner: Runner;
  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
  });
  after(() => w.server.stop());

  test('its author is unknown, never guessed; a claim that found no agent says so', async () => {
    await push(w, runner, [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' })], {
      change: { id: 'pr-5' },
      pullRequest: { number: 5, headSha: 'c'.repeat(40) },
    });
    const bare = (await w.admin.get('/projects/shop/changes/pr-5/receipt')).body;
    assert.equal(bare.author.kind, 'unknown');
    assert.equal(bare.author.source, 'none');
    assert.equal(bare.author.attested, false);
    assert.deepEqual(bare.agentNotes, []);
    assert.equal(bare.guard.total, 0);
    assert.equal(bare.audit.anchor, null);

    const claim = doc(
      'claim.json',
      {
        schema: 'vgate.claim/1',
        at: '2026-12-10T07:00:00.000Z',
        detected: { harness: 'unknown', family: 'unknown', evidence: {} },
        tree: { headSha: 'd'.repeat(40), fingerprint: 'f'.repeat(64) },
        trail: { events: 0, digest: 'genesis' },
      },
      'vgate.claim/1',
    );
    await push(w, runner, [claim], {
      kind: 'other',
      change: { id: 'pr-6' },
      pullRequest: { number: 6, headSha: 'd'.repeat(40) },
    });
    const human = (await w.admin.get('/projects/shop/changes/pr-6/receipt')).body;
    assert.equal(human.author.kind, 'human');
    assert.equal(human.author.source, 'claim');
    assert.equal(
      human.author.attested,
      false,
      'a bare claim document is the pusher’s word: the server cannot check its key',
    );
  });
});
