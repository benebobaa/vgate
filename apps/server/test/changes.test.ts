/** M2a: changes, the five KPIs (hand-computed), incidents. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { changeIdOf } from '../../../packages/schema/bundle.ts';
import { mondayUtc, windowStart } from '../src/changes.ts';
import { assertStatus, enrollRunner, manifest, push, world, type Reply, type Runner, type World } from './helpers.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SHA1 = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0';
const SHA2 = 'b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1';
const BRANCH = changeIdOf({ branch: 'feature/login' }, (t) => createHash('sha256').update(t).digest('hex'))!;

describe('changes and KPIs', () => {
  let w: World;
  let runner: Runner;
  const now = new Date();
  const recent = new Date(now.getTime() - 6 * HOUR);
  const older = new Date(recent.getTime() - 14 * DAY);
  const ancient = new Date(now.getTime() - 40 * DAY);
  const runsOf: Record<string, string[]> = {};

  type Kind = 'gate' | 'decision';
  type Outcome = 'passed' | 'failed' | 'attention';
  const VERDICT: Record<Kind, Record<Outcome, string>> = {
    gate: { passed: 'pass', failed: 'fail', attention: 'needs-approval' },
    decision: { passed: 'merge', failed: 'blocked', attention: 'needs-approval' },
  };

  /** One run of a change at a given time, on a commit (`sha`); returns its id. */
  async function run(
    change: string,
    kind: Kind,
    outcome: Outcome,
    at: Date,
    extra: { cost?: number; revert?: boolean; sha?: string; service?: string } = {},
  ): Promise<string> {
    const pr = /^pr-(\d+)$/.exec(change);
    const sha = extra.sha ?? SHA1;
    const { runId } = await push(w, runner, [], {
      kind,
      outcome,
      verdict: VERDICT[kind][outcome],
      title: `${kind} ${change}`,
      ...(extra.service ? { service: extra.service } : {}),
      change: { id: change, ...(extra.revert ? { revert: true } : {}) },
      ...(extra.cost !== undefined ? { cost: { usd: extra.cost, agent: 'claude-code' } } : {}),
      pullRequest: pr
        ? { number: Number(pr[1]), url: `https://git.example.test/shop/pull/${pr[1]}`, headSha: sha }
        : undefined,
      commit: { sha, branch: pr ? `feature/${change}` : 'feature/login', dirty: false },
    });
    await w.server.sql.query('UPDATE runs SET received_at = $2 WHERE id = $1', [runId, at.toISOString()]);
    (runsOf[change] ??= []).push(runId);
    return runId;
  }

  /** A sign-off `hours` after the run was received. */
  async function signOff(runId: string, decision: 'approve' | 'reject', hours: number) {
    assertStatus(await w.admin.post(`/runs/${runId}/approvals`, { decision }), 201);
    await w.server.sql.query(
      `UPDATE runs SET first_signoff_at = received_at + make_interval(hours => $2) WHERE id = $1`,
      [runId, hours],
    );
    await w.server.sql.query(
      `UPDATE approvals SET at = (SELECT received_at FROM runs WHERE id = $1) + make_interval(hours => $2)
        WHERE run_id = $1 AND decision = $3`,
      [runId, hours, decision],
    );
  }

  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
    // A: accepted, nobody needed, cost 1.25 + 0.75.
    await run('pr-1', 'gate', 'passed', recent, { cost: 1.25 });
    await run('pr-1', 'decision', 'passed', recent, { cost: 0.75 });
    // B: a gate failed, the code changed (SHA2), it passed; a decision that needed a person, approved after 3 h.
    // Reworked (same gate group, later run on another commit); cost 4.
    await run('pr-2', 'gate', 'failed', recent, { cost: 4 });
    await run('pr-2', 'gate', 'passed', recent, { sha: SHA2 });
    await signOff(await run('pr-2', 'decision', 'attention', recent, { sha: SHA2 }), 'approve', 3);
    // C (two weeks earlier): blocked. Rejected; cost 1.
    await run('pr-3', 'decision', 'failed', older, { cost: 1 });
    // D: a revert, accepted without anyone.
    await run('pr-4', 'decision', 'passed', recent, { revert: true });
    // E (two weeks earlier): needs a person, nobody signed off yet. Open; cost 0.5.
    await run('pr-5', 'decision', 'attention', older, { cost: 0.5 });
    // F: rejected after 2 h, new code, approved after 5 h. Accepted, reworked, 7 h of review.
    await signOff(await run('pr-6', 'decision', 'attention', recent), 'reject', 2);
    await signOff(await run('pr-6', 'decision', 'attention', recent, { sha: SHA2 }), 'approve', 5);
    // G: first run 40 days ago, accepted recently: outside a 30-day window. Not reworked: the failure was a gate,
    // the later run a decision (another group).
    await run('pr-7', 'gate', 'failed', ancient);
    await run('pr-7', 'decision', 'passed', recent);
    // H: a branch with only a passing gate. Open.
    await run(BRANCH, 'gate', 'passed', recent);
    // I: a gate failed and passed on the same commit (a flaky re-run), then passed. Accepted, not reworked.
    await run('pr-8', 'gate', 'failed', recent);
    await run('pr-8', 'gate', 'passed', recent);
    await run('pr-8', 'decision', 'passed', recent);
    // J (R2): a gate needed a person, the decision too and was approved after 1 h. Accepted, not reworked.
    await run('pr-9', 'gate', 'attention', recent);
    await signOff(await run('pr-9', 'decision', 'attention', recent), 'approve', 1);
    // K (R2b): one service's gate failed, another's passed, same commit; the decision passed. Not reworked.
    await run('pr-10', 'gate', 'failed', recent, { service: 'svc-a' });
    await run('pr-10', 'gate', 'passed', recent, { service: 'svc-b' });
    await run('pr-10', 'decision', 'passed', recent);
    // L: two services decided on one commit: svc-a blocked, svc-b passed later. Rejected (a later pass in one service
    // never hides a failure in another), not reworked.
    await run('pr-12', 'decision', 'failed', recent, { service: 'svc-a' });
    await run('pr-12', 'decision', 'passed', recent, { service: 'svc-b' });
    // Manual uploads: one on A trying to retitle it, point it elsewhere and mark it a revert (all ignored); M, a
    // change with only manual runs (listed, never counted in the KPIs).
    const engineer = await w.person('engineer');
    for (const [changeId, title] of [
      ['pr-1', 'TOTALLY DIFFERENT TITLE'],
      ['pr-11', 'manual pr-11'],
    ] as const) {
      const m = manifest('shop', [], {
        kind: 'manual',
        outcome: 'passed',
        verdict: 'passed',
        title,
        change: { id: changeId, revert: true },
        pullRequest: { number: 99, url: 'https://evil.example.test/phish', headSha: SHA2 },
      });
      assertStatus(await engineer.client.post('/projects/shop/manual-bundles', m), 201);
      const done = await engineer.client.post(`/bundles/${m.id}/complete`);
      assertStatus(done, 200);
      await w.server.sql.query('UPDATE runs SET received_at = $2 WHERE id = $1', [
        done.body.runId,
        recent.toISOString(),
      ]);
      (runsOf[changeId] ??= []).push(done.body.runId);
    }
    // Escaped defects: one this week (from A), one two weeks ago, one 45 days ago.
    for (const [at, changeId] of [
      [recent, 'pr-1'],
      [older, undefined],
      [new Date(now.getTime() - 45 * DAY), undefined],
    ] as const)
      assertStatus(
        await w.admin.post('/projects/shop/incidents', {
          title: 'Checkout total wrong',
          severity: 'high',
          detectedAt: at.toISOString(),
          ...(changeId ? { changeId } : {}),
        }),
        201,
      );
  });
  after(() => w.server.stop());

  test('the five KPIs, hand-computed, over two windows', async () => {
    const zeroWeek = { changes: 0, accepted: 0, reworked: 0, reverts: 0, escapedDefects: 0, costUsd: 0 };
    const week = (d: Date) => mondayUtc(d).toISOString().slice(0, 10);
    const cases: [number, Record<string, unknown>, Record<string, Record<string, number>>][] = [
      [
        30,
        {
          days: 30,
          changes: 11, // A B C D E F H I J K L (G's first run is 40 days ago; M has only manual runs)
          accepted: 7, // A B D F I J K (not L: svc-a blocked it)
          acceptanceRate: 7 / 11,
          humanReview: { medianHours: 0, unattendedShare: 4 / 7 }, // hours 0 3 0 7 0 1 0; nobody for A D I K
          reworkRate: 2 / 7, // B, F
          reverts: 1, // D
          revertRate: 1 / 7, // accepted reverts / accepted
          escapedDefects: 2, // the one 45 days ago is outside
          cost: { totalUsd: 7.5, perAcceptedChangeUsd: 3, measuredChanges: 4 }, // A 2 + B 4 + C 1 + E 0.5; (2 + 4) / 2
        },
        {
          [week(recent)]: { changes: 9, accepted: 7, reworked: 2, reverts: 1, escapedDefects: 1, costUsd: 6 },
          [week(older)]: { changes: 2, accepted: 0, reworked: 0, reverts: 0, escapedDefects: 1, costUsd: 1.5 },
        },
      ],
      [
        7,
        {
          days: 7,
          changes: 9, // A B D F H I J K L
          accepted: 7,
          acceptanceRate: 7 / 9,
          humanReview: { medianHours: 0, unattendedShare: 4 / 7 },
          reworkRate: 2 / 7,
          reverts: 1,
          revertRate: 1 / 7,
          escapedDefects: 1,
          cost: { totalUsd: 6, perAcceptedChangeUsd: 3, measuredChanges: 2 },
        },
        { [week(recent)]: { changes: 9, accepted: 7, reworked: 2, reverts: 1, escapedDefects: 1, costUsd: 6 } },
      ],
    ];
    for (const [days, expected, weeks] of cases) {
      const reply = await w.admin.get(`/projects/shop/kpis?days=${days}`);
      assertStatus(reply, 200);
      const { weekly, ...numbers } = reply.body;
      assert.deepEqual(numbers, expected, `days=${days}`);
      // Mondays (UTC) from the window's first week to this one, zero-filled.
      const first = mondayUtc(windowStart(days));
      const count = Math.floor((mondayUtc(new Date()).getTime() - first.getTime()) / (7 * DAY)) + 1;
      assert.equal(weekly.length, count);
      assert.equal(weekly[0].weekStart, first.toISOString().slice(0, 10));
      for (const row of weekly) {
        assert.equal(new Date(`${row.weekStart}T00:00:00Z`).getUTCDay(), 1, 'weeks start on Monday');
        const { weekStart, ...counts } = row;
        assert.deepEqual(counts, weeks[weekStart] ?? zeroWeek, `days=${days} week ${weekStart}`);
      }
    }
  });

  test('ratios are null with nothing to divide by', async () => {
    assertStatus(await w.admin.post('/projects', { slug: 'quiet', name: 'Quiet' }), 201);
    const reply = await w.admin.get('/projects/quiet/kpis?days=14');
    assert.equal(reply.body.changes, 0);
    assert.equal(reply.body.acceptanceRate, null);
    assert.equal(reply.body.reworkRate, null);
    assert.equal(reply.body.revertRate, null);
    assert.deepEqual(reply.body.humanReview, { medianHours: null, unattendedShare: null });
    assert.deepEqual(reply.body.cost, { totalUsd: 0, perAcceptedChangeUsd: null, measuredChanges: 0 });
    assert.ok(reply.body.weekly.every((w: Record<string, number>) => w.changes === 0));
    assertStatus(await w.admin.get('/projects/shop/kpis?days=0'), 400);
    assertStatus(await w.admin.get('/projects/shop/kpis?days=366'), 400);
  });

  test('each change, as the list shows it', async () => {
    const all = await w.admin.get('/projects/shop/changes?limit=200');
    assertStatus(all, 200);
    const byId = Object.fromEntries(all.body.items.map((c: { id: string }) => [c.id, c]));
    const pick = (id: string) => {
      const c = byId[id];
      return [c.state, c.reworked, c.revert, c.humanReviewHours, c.costUsd, c.runs];
    };
    assert.deepEqual(pick('pr-1'), ['accepted', false, false, 0, 2, 3]); // the manual upload counts as a run only
    assert.deepEqual(pick('pr-2'), ['accepted', true, false, 3, 4, 3]);
    assert.deepEqual(pick('pr-3'), ['rejected', false, false, 0, 1, 1]);
    assert.deepEqual(pick('pr-4'), ['accepted', false, true, 0, null, 1]);
    assert.deepEqual(pick('pr-5'), ['open', false, false, null, 0.5, 1]);
    assert.deepEqual(pick('pr-6'), ['accepted', true, false, 7, null, 2]);
    assert.deepEqual(pick('pr-7'), ['accepted', false, false, 0, null, 2]);
    assert.deepEqual(pick('pr-8'), ['accepted', false, false, 0, null, 3]);
    assert.deepEqual(pick('pr-9'), ['accepted', false, false, 1, null, 2]);
    assert.deepEqual(pick('pr-10'), ['accepted', false, false, 0, null, 3]);
    assert.deepEqual(pick('pr-11'), ['open', false, false, null, null, 1]);
    assert.deepEqual(pick(BRANCH), ['open', false, false, null, null, 1]);
    // A person's upload never renames a change, points it elsewhere or marks it a revert.
    assert.equal(byId['pr-1'].title, 'decision pr-1');
    assert.deepEqual(byId['pr-1'].pullRequest, {
      number: 1,
      url: 'https://git.example.test/shop/pull/1',
      headSha: SHA1,
    });
    assert.equal(byId['pr-11'].title, 'manual pr-11');
    assert.equal(byId['pr-11'].manualOnly, true);
    assert.ok(
      all.body.items
        .filter((c: { id: string }) => c.id !== 'pr-11')
        .every((c: { manualOnly: boolean }) => !c.manualOnly),
    );
    assert.equal((await w.admin.get('/projects/shop/changes/pr-11')).body.manualOnly, true);
    assert.equal((await w.admin.get('/projects/shop/changes/pr-1')).body.manualOnly, false);
    assert.equal(byId['pr-11'].pullRequest, null);
    assert.equal(byId['pr-2'].pullRequest.number, 2);
    assert.equal(byId[BRANCH].pullRequest, null);
    assert.equal(byId[BRANCH].branch, 'feature/login');
    // acceptedAt: the passing decision's arrival, or the approval that accepted it.
    assert.equal(byId['pr-1'].acceptedAt, recent.toISOString());
    assert.equal(byId['pr-2'].acceptedAt, new Date(recent.getTime() + 3 * HOUR).toISOString());
    assert.equal(byId['pr-3'].acceptedAt, null);
    assert.equal(byId['pr-12'].state, 'rejected', 'svc-a blocked it; svc-b passing later does not hide that');
    assert.equal(byId['pr-12'].acceptedAt, null);
    assert.equal(byId['pr-7'].firstRunAt, ancient.toISOString());
  });

  test('state filter and cursor pagination, most recently active first', async () => {
    const states = async (state: string) =>
      (await w.admin.get(`/projects/shop/changes?state=${state}`)).body.items.map((c: { id: string }) => c.id).sort();
    assert.deepEqual(await states('accepted'), ['pr-1', 'pr-10', 'pr-2', 'pr-4', 'pr-6', 'pr-7', 'pr-8', 'pr-9']);
    assert.deepEqual(await states('rejected'), ['pr-12', 'pr-3']);
    assert.deepEqual(await states('open'), [BRANCH, 'pr-11', 'pr-5'].sort());
    assertStatus(await w.admin.get('/projects/shop/changes?state=merged'), 400);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Reply = await w.admin.get(`/projects/shop/changes?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...page.body.items.map((c: { id: string }) => c.id));
      cursor = page.body.nextCursor;
    } while (cursor);
    assert.equal(seen.length, 13);
    assert.equal(new Set(seen).size, 13);
    // The last change pushed (M, manual) is the most recently active.
    assert.equal(seen[0], 'pr-11');
    // Paging with a state filter is keyset-paged too.
    const firstAccepted: Reply = await w.admin.get('/projects/shop/changes?state=accepted&limit=5');
    assert.equal(firstAccepted.body.items.length, 5);
    const rest = await w.admin.get(
      `/projects/shop/changes?state=accepted&limit=5&cursor=${firstAccepted.body.nextCursor}`,
    );
    assert.equal(rest.body.items.length, 3);
    assert.equal(rest.body.nextCursor, null);
  });

  test('a change in detail: every run oldest first, and the incidents it caused', async () => {
    const detail = await w.admin.get('/projects/shop/changes/pr-2');
    assertStatus(detail, 200);
    assert.deepEqual(
      detail.body.timeline.map((r: { id: string }) => r.id),
      runsOf['pr-2'],
    );
    assert.equal(detail.body.timeline[0].change.id, 'pr-2');
    assert.deepEqual(detail.body.timeline[0].cost, { usd: 4, agent: 'claude-code' });
    assert.equal(detail.body.timeline[1].cost, null);
    assert.deepEqual(detail.body.incidents, []);
    const one = await w.admin.get('/projects/shop/changes/pr-1');
    assert.equal(one.body.incidents.length, 1);
    assert.equal(one.body.incidents[0].changeId, 'pr-1');
    assertStatus(await w.admin.get('/projects/shop/changes/pr-999'), 404);
    assertStatus(await w.admin.get('/projects/shop/changes/not-a-change'), 404);
  });

  test('a manual result may name its change but never an agent cost', async () => {
    const engineer = await w.person('engineer');
    const base = { kind: 'manual' as const, outcome: 'passed' as const, verdict: 'passed', change: { id: 'pr-2' } };
    const withCost = manifest('shop', [], { ...base, cost: { usd: 3 } });
    const refused = await engineer.client.post('/projects/shop/manual-bundles', withCost);
    assertStatus(refused, 422);
    assert.match(refused.body.message, /cost/);
    const ok = manifest('shop', [], base);
    assertStatus(await engineer.client.post('/projects/shop/manual-bundles', ok), 201);
    const done = await engineer.client.post(`/bundles/${ok.id}/complete`);
    const run = await w.admin.get(`/runs/${done.body.runId}`);
    assert.deepEqual(run.body.change, { id: 'pr-2' });
    assert.equal(run.body.cost, null);
  });
});

describe('incidents', () => {
  let w: World;
  before(async () => {
    w = await world();
  });
  after(() => w.server.stop());

  test('recorded by engineers and up, read by every member, http(s) links only, audited', async () => {
    const engineer = await w.person('engineer');
    const stakeholder = await w.person('stakeholder');
    const input = {
      title: 'Refund applied twice',
      severity: 'critical',
      detectedAt: '2026-11-20T08:30:00.000Z',
      description: 'Found by support.',
      link: 'https://tickets.example.test/INC-3',
      changeId: 'pr-12',
      service: 'example-payments',
    };
    for (const link of ['javascript:alert(1)', 'ftp://tickets.example.test/x', 'not a url'])
      assertStatus(await engineer.client.post('/projects/shop/incidents', { ...input, link }), 400);
    assertStatus(await engineer.client.post('/projects/shop/incidents', { ...input, changeId: 'PR 12' }), 400);
    assertStatus(await engineer.client.post('/projects/shop/incidents', { ...input, severity: 'meh' }), 400);
    assertStatus(await stakeholder.client.post('/projects/shop/incidents', input), 403);
    const created = await engineer.client.post('/projects/shop/incidents', input);
    assertStatus(created, 201);
    assert.equal(created.body.status, 'open');
    assert.equal(created.body.reportedBy.id, engineer.id);
    assert.equal(created.body.link, input.link);
    assert.equal(created.body.resolvedAt, null);
    const id = created.body.id;

    const resolved = await engineer.client.patch(`/projects/shop/incidents/${id}`, {
      status: 'resolved',
      regressionTest: '[INC-3] a refund is applied once',
    });
    assertStatus(resolved, 200);
    assert.equal(resolved.body.status, 'resolved');
    assert.ok(resolved.body.resolvedAt);
    assert.equal(resolved.body.regressionTest, '[INC-3] a refund is applied once');
    const reopened = await engineer.client.patch(`/projects/shop/incidents/${id}`, { status: 'open', changeId: null });
    assert.equal(reopened.body.resolvedAt, null);
    assert.ok(!('changeId' in reopened.body));
    assert.equal(reopened.body.regressionTest, '[INC-3] a refund is applied once');
    assertStatus(await stakeholder.client.patch(`/projects/shop/incidents/${id}`, { status: 'resolved' }), 403);
    assertStatus(
      await engineer.client.patch(`/projects/shop/incidents/${crypto.randomUUID()}`, { status: 'open' }),
      404,
    );

    for (let i = 0; i < 4; i++)
      await engineer.client.post('/projects/shop/incidents', { ...input, title: `Another ${i}` });
    const first = await stakeholder.client.get('/projects/shop/incidents?limit=3');
    assertStatus(first, 200);
    assert.equal(first.body.items[0].title, 'Another 3', 'newest first');
    const second = await stakeholder.client.get(`/projects/shop/incidents?limit=3&cursor=${first.body.nextCursor}`);
    assert.equal(second.body.items.length, 2);
    assert.equal(second.body.nextCursor, null);

    const { rows } = await w.server.sql.query(`SELECT action FROM audit_log WHERE target = $1 ORDER BY seq`, [
      `incident:${id}`,
    ]);
    assert.deepEqual(
      rows.map((r) => r.action),
      ['incident.created', 'incident.updated', 'incident.updated'],
    );
  });
});
