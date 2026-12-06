/** M2c: the stage ladder, releases, sign-off and promotion (docs/stages.md). One test per rule, attacks included. */
import assert from 'node:assert/strict';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { decisionStateCtes, releaseDecisionCtes } from '../src/decisions.ts';
import { assertStatus, Client, enrollRunner, world, type Runner, type World } from './helpers.ts';
import {
  createRelease,
  decisionRun,
  digest,
  getRelease,
  LADDER,
  releaseBody,
  setLadder,
  stageOf,
} from './stage-helpers.ts';

type Person = Awaited<ReturnType<World['person']>>;

describe('stage ladder and releases', () => {
  let w: World;
  let runner: Runner;
  let qa: Person;
  let qa2: Person;
  let stakeholder: Person;
  let stakeholder2: Person;
  let engineer: Person;
  let outsider: Person;
  let versions = 0;
  const nextVersion = () => `1.${++versions}.0`;

  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
    qa = await w.person('qa_lead');
    qa2 = await w.person('qa_lead');
    stakeholder = await w.person('stakeholder');
    stakeholder2 = await w.person('stakeholder');
    engineer = await w.person('engineer');
    outsider = await w.person(null);
  });
  after(() => w.server.stop());

  const audit = async (action: string) => {
    const page = await w.admin.get('/projects/shop/audit?limit=200');
    assertStatus(page, 200);
    return page.body.items.filter((e: { action: string }) => e.action === action);
  };

  /** A release with orders and payments, on a ladder, ready for runs. */
  async function newRelease(builds: Record<string, string> = {}) {
    const version = nextVersion();
    const map = { orders: digest(`${version}-orders`), payments: digest(`${version}-payments`), ...builds };
    const created = await createRelease(w, runner, releaseBody(version, map));
    assertStatus(created, 201);
    return { version, builds: map };
  }

  /** Passing decision runs on every build of the release at a stage. */
  async function clear(release: { builds: Record<string, string> }, stage: string) {
    for (const [service, d] of Object.entries(release.builds))
      await decisionRun(w, runner, { service, stage, digest: d });
  }

  test('a project with no ladder has none, and release endpoints answer 409', async () => {
    const ladder = await w.admin.get('/projects/shop/stages');
    assertStatus(ladder, 200);
    assert.deepEqual(ladder.body, { stages: [], updatedAt: null, updatedBy: null });
    for (const path of ['/projects/shop/releases', '/projects/shop/releases/1.0.0']) {
      const reply = await w.admin.get(path);
      assert.equal(reply.status, 409, path);
      assert.match(reply.body.message, /no stage ladder/);
    }
    const created = await createRelease(w, runner, releaseBody('1.0.0', { orders: digest('x') }));
    assert.equal(created.status, 409);
    assert.match(created.body.message, /no stage ladder/);
  });

  test('ladder validation: 1 to 10 unique stages, sign-off policy bounds, admin only', async () => {
    const stage = (name: string, signOff?: unknown) => ({ name, ...(signOff ? { signOff } : {}) });
    const bad: [string, unknown][] = [
      ['no stages', { stages: [] }],
      ['eleven stages', { stages: Array.from({ length: 11 }, (_, i) => stage(`s${i}`)) }],
      ['duplicate names', { stages: [stage('sit'), stage('sit')] }],
      ['an upper-case name', { stages: [stage('Sit')] }],
      ['a name starting with a dash', { stages: [stage('-sit')] }],
      ['a 33-character name', { stages: [stage('a'.repeat(33))] }],
      ['required above 5', { stages: [stage('sit', { required: 6, roles: ['admin'] })] }],
      ['a negative required', { stages: [stage('sit', { required: -1, roles: [] })] }],
      ['required without a role', { stages: [stage('sit', { required: 1, roles: [] })] }],
      ['the engineer role', { stages: [stage('sit', { required: 1, roles: ['engineer'] })] }],
      ['a repeated role', { stages: [stage('sit', { required: 1, roles: ['admin', 'admin'] })] }],
      ['an unknown field', { stages: [{ name: 'sit', extra: true }] }],
      ['an unknown top-level field', { stages: [stage('sit')], promote: 'auto' }],
      ['a missing name', { stages: [{ signOff: { required: 0, roles: [] } }] }],
    ];
    for (const [what, input] of bad)
      assert.equal((await w.admin.put('/projects/shop/stages', input)).status, 400, what);
    // Nobody but a project admin sets the ladder.
    for (const who of [qa, engineer, stakeholder])
      assert.equal((await who.client.put('/projects/shop/stages', { stages: [stage('sit')] })).status, 403);
    assert.equal((await outsider.client.put('/projects/shop/stages', { stages: [stage('sit')] })).status, 404);
    assert.equal((await new Client(w.server.url).put('/projects/shop/stages', { stages: [stage('sit')] })).status, 401);
    const noCsrf = await w.admin.request('PUT', '/projects/shop/stages', {
      json: { stages: [stage('sit')] },
      csrf: false,
    });
    assert.equal(noCsrf.status, 403);
    // Still no ladder after all that.
    assert.deepEqual((await w.admin.get('/projects/shop/stages')).body.stages, []);
  });

  test('setting the ladder: signOff defaults, anyone in the project reads it, the change is audited with old and new', async () => {
    const first = await w.admin.put('/projects/shop/stages', { stages: [{ name: 'sit' }, { name: 'production' }] });
    assertStatus(first, 200);
    assert.deepEqual(first.body.stages, [
      { name: 'sit', signOff: { required: 0, roles: [] }, requireCriteria: false, requireJourneys: [] },
      { name: 'production', signOff: { required: 0, roles: [] }, requireCriteria: false, requireJourneys: [] },
    ]);
    assert.equal(first.body.updatedBy, 'Ayu Admin');
    await setLadder(w);
    const expectedLadder = LADDER.map((s) => ({ ...s, requireCriteria: false, requireJourneys: [] }));
    for (const who of [qa, engineer, stakeholder]) {
      const read = await who.client.get('/projects/shop/stages');
      assertStatus(read, 200);
      assert.deepEqual(read.body.stages, expectedLadder);
    }
    assert.equal((await outsider.client.get('/projects/shop/stages')).status, 404);
    const [latest, earlier] = await audit('stages.updated');
    assert.deepEqual(latest.details.new, expectedLadder);
    assert.deepEqual(latest.details.old, [
      { name: 'sit', signOff: { required: 0, roles: [] }, requireCriteria: false, requireJourneys: [] },
      { name: 'production', signOff: { required: 0, roles: [] }, requireCriteria: false, requireJourneys: [] },
    ]);
    assert.deepEqual(earlier.details.old, []);
  });

  test('creating a release: a signed runner request, idempotent, 409 when the content differs, never by a person', async () => {
    const body = releaseBody('0.9.0', { payments: digest('p'), orders: digest('o') }, { changeId: 'pr-318' });
    const created = await createRelease(w, runner, body);
    assertStatus(created, 201);
    assert.equal(created.body.version, '0.9.0');
    assert.equal(created.body.commitSha, body.commitSha);
    assert.equal(created.body.changeId, 'pr-318');
    assert.deepEqual(created.body.builds, [
      { service: 'orders', digest: digest('o') },
      { service: 'payments', digest: digest('p') },
    ]);
    assert.deepEqual(created.body.createdBy, { type: 'runner', name: 'ci-runner' });
    assert.deepEqual(
      created.body.ladder.map((s: any) => [s.stage, s.state]),
      [
        ['sit', 'promoted'],
        ['uat', 'waiting'],
        ['production', 'not-reached'],
      ],
    );
    assert.ok(stageOf(created.body, 'sit').promotedAt);
    assert.deepEqual(stageOf(created.body, 'sit').promotedBy, { type: 'runner', name: 'ci-runner' });

    // The same content again, in another order of builds: 200 with the same release.
    const again = await createRelease(w, runner, { ...body, builds: [...body.builds].reverse() });
    assertStatus(again, 200);
    assert.equal(again.body.id, created.body.id);
    // Different content under the same version: 409, and nothing changes.
    for (const other of [
      { ...body, commitSha: 'd'.repeat(40) },
      { ...body, changeId: 'pr-319' },
      { ...body, changeId: undefined },
      {
        ...body,
        builds: [
          { service: 'orders', digest: digest('o2') },
          { service: 'payments', digest: digest('p') },
        ],
      },
      { ...body, builds: [{ service: 'orders', digest: digest('o') }] },
    ])
      assert.equal((await createRelease(w, runner, other)).status, 409);
    assert.deepEqual((await getRelease(w.admin, '0.9.0')).builds, created.body.builds);

    // People do not create releases: a session is not a credential for this endpoint.
    assert.equal((await w.admin.post('/projects/shop/releases', releaseBody('0.9.1', { a: digest('a') }))).status, 401);
    // Audited.
    const [entry] = await audit('release.created');
    assert.equal(entry.actor.type, 'runner');
    assert.equal(entry.details.version, '0.9.0');
  });

  test('release input is validated (400) and a runner of another project is refused (403)', async () => {
    const ok = releaseBody('2.0.0', { orders: digest('a') });
    const cases: [string, unknown][] = [
      ['no builds', { ...ok, builds: [] }],
      [
        '101 builds',
        { ...ok, builds: Array.from({ length: 101 }, (_, i) => ({ service: `s${i}`, digest: digest(`${i}`) })) },
      ],
      ['a duplicate service', { ...ok, builds: [ok.builds[0], { service: 'orders', digest: digest('b') }] }],
      ['an upper-case digest', { ...ok, builds: [{ service: 'orders', digest: `sha256:${'A'.repeat(64)}` }] }],
      ['a short digest', { ...ok, builds: [{ service: 'orders', digest: 'sha256:abc' }] }],
      ['no sha256 prefix', { ...ok, builds: [{ service: 'orders', digest: 'a'.repeat(64) }] }],
      ['a bad service name', { ...ok, builds: [{ service: 'Orders', digest: digest('a') }] }],
      ['a short commit', { ...ok, commitSha: 'c0ffee' }],
      ['an upper-case commit', { ...ok, commitSha: 'C'.repeat(40) }],
      ['a version starting with a dot', { ...ok, version: '.1' }],
      ['a version with a slash', { ...ok, version: '1/2' }],
      ['a 65-character version', { ...ok, version: 'v'.repeat(65) }],
      ['a bad change id', { ...ok, changeId: 'pull-1' }],
      ['an unknown field', { ...ok, notes: 'x' }],
    ];
    for (const [what, input] of cases) assert.equal((await createRelease(w, runner, input)).status, 400, what);
    // A runner enrolled in another project may not create releases in this one.
    assertStatus(await w.admin.post('/projects', { slug: 'other', name: 'Other' }), 201);
    const foreign = await enrollRunner(w, 'other', 'foreign');
    assert.equal((await createRelease(w, foreign, ok)).status, 403);
    // An unknown key and a bad signature are 401.
    assert.equal((await createRelease(w, { ...runner, keyId: 'ed25519:nope' }, ok)).status, 401);
  });

  test('digest binding: a run of another digest, or of none, never counts for a release', async () => {
    const release = await newRelease();
    // Right service and stage, but another build, and a run that says nothing about its build.
    await decisionRun(w, runner, {
      service: 'orders',
      stage: 'sit',
      digest: digest('another build'),
      outcome: 'passed',
    });
    await decisionRun(w, runner, { service: 'orders', stage: 'sit', outcome: 'passed' });
    // The right digest for the other service, and the right digest at the wrong stage.
    await decisionRun(w, runner, { service: 'payments', stage: 'sit', digest: release.builds.orders });
    await decisionRun(w, runner, { service: 'orders', stage: 'uat', digest: release.builds.orders });
    let sit = stageOf(await getRelease(w.admin, release.version), 'sit');
    const orders = sit.services.find((s: any) => s.service === 'orders');
    assert.equal(orders.state, 'pending');
    assert.equal(orders.lastRunId, null);
    assert.match(orders.reason, /no decision run on sha256:[0-9a-f]{64} at sit yet/);
    assert.equal(sit.services.find((s: any) => s.service === 'payments').state, 'pending');
    // Now the exact build.
    const good = await decisionRun(w, runner, { service: 'orders', stage: 'sit', digest: release.builds.orders });
    sit = stageOf(await getRelease(w.admin, release.version), 'sit');
    const now = sit.services.find((s: any) => s.service === 'orders');
    assert.equal(now.state, 'success');
    assert.equal(now.lastRunId, good);
    // A run with a digest that only differs in case is another build.
    const upper = `sha256:${release.builds.payments.slice('sha256:'.length).toUpperCase()}`;
    await decisionRun(w, runner, { service: 'payments', stage: 'sit', digest: upper });
    sit = stageOf(await getRelease(w.admin, release.version), 'sit');
    assert.equal(sit.services.find((s: any) => s.service === 'payments').state, 'pending');
  });

  test('every ladder state: waiting, blocked, eligible, promoted and not-reached', async () => {
    const release = await newRelease();
    const at = async () => getRelease(w.admin, release.version);
    // Just created: on sit, waiting for sit's evidence; uat and production are further away.
    let r = await at();
    assert.deepEqual(
      r.ladder.map((s: any) => s.state),
      ['promoted', 'waiting', 'not-reached'],
    );
    assert.deepEqual(stageOf(r, 'production').reasons, ['the release is not on uat yet']);
    assert.ok(stageOf(r, 'uat').reasons.some((m: string) => m.startsWith('orders at sit: no decision run')));
    assert.ok(stageOf(r, 'uat').reasons.includes('sign-off at sit: 0 of 1 approvals'));

    // Orders passes; payments fails: blocked, whatever else is missing.
    await decisionRun(w, runner, { service: 'orders', stage: 'sit', digest: release.builds.orders });
    const failed = await decisionRun(w, runner, {
      service: 'payments',
      stage: 'sit',
      digest: release.builds.payments,
      outcome: 'failed',
    });
    r = await at();
    assert.equal(stageOf(r, 'uat').state, 'blocked');
    const pay = stageOf(r, 'sit').services.find((s: any) => s.service === 'payments');
    assert.equal(pay.state, 'failure');
    assert.equal(pay.lastRunId, failed);
    assert.ok(
      stageOf(r, 'uat').reasons.some((m: string) => m.startsWith('payments at sit: the latest decision run failed')),
    );

    // A newer passing run of the group lifts a failed decision (the shared rule: the latest decision decides).
    await decisionRun(w, runner, { service: 'payments', stage: 'sit', digest: release.builds.payments });
    r = await at();
    assert.equal(stageOf(r, 'uat').state, 'waiting', 'decisions are clear, the sign-off is still missing');
    assert.equal(stageOf(r, 'sit').signOffMet, false);
    // The sign-off at sit (one qa_lead or admin) makes it eligible.
    assertStatus(
      await qa.client.post(`/projects/shop/releases/${release.version}/signoffs`, {
        stage: 'sit',
        decision: 'approve',
      }),
      201,
    );
    r = await at();
    assert.equal(stageOf(r, 'sit').signOffMet, true);
    assert.equal(stageOf(r, 'uat').state, 'eligible');
    assert.deepEqual(stageOf(r, 'uat').reasons, []);
    assert.equal(stageOf(r, 'production').state, 'not-reached');
    // Promoted to uat; production now waits for uat's own evidence.
    assertStatus(await qa.client.post(`/projects/shop/releases/${release.version}/promotions`, { to: 'uat' }), 201);
    r = await at();
    assert.deepEqual(
      r.ladder.map((s: any) => s.state),
      ['promoted', 'promoted', 'waiting'],
    );
    assert.equal(stageOf(r, 'uat').promotedBy.type, 'user');
    assert.ok(stageOf(r, 'uat').promotedAt);
    assert.ok(stageOf(r, 'production').reasons.includes('sign-off at uat: 0 of 1 approvals'));
  });

  test('a run that needs a person waits, an approved one is clear, a rejected one blocks (the shared rule)', async () => {
    const release = await newRelease();
    const at = async () => stageOf(await getRelease(w.admin, release.version), 'sit');
    const orders = await decisionRun(w, runner, {
      service: 'orders',
      stage: 'sit',
      digest: release.builds.orders,
      outcome: 'attention',
    });
    await decisionRun(w, runner, { service: 'payments', stage: 'sit', digest: release.builds.payments });
    let sit = await at();
    assert.equal(sit.services.find((s: any) => s.service === 'orders').state, 'pending');
    assert.match(sit.services.find((s: any) => s.service === 'orders').reason, /needs a person/);
    assertStatus(await qa.client.post(`/runs/${orders}/approvals`, { decision: 'reject', comment: 'wrong' }), 201);
    sit = await at();
    assert.equal(sit.services.find((s: any) => s.service === 'orders').state, 'failure');
    assert.match(sit.services.find((s: any) => s.service === 'orders').reason, /rejected/);
    assertStatus(await qa2.client.post(`/runs/${orders}/approvals`, { decision: 'approve' }), 201);
    sit = await at();
    assert.equal(sit.services.find((s: any) => s.service === 'orders').state, 'success');
    assert.match(sit.services.find((s: any) => s.service === 'orders').reason, /approved by a person/);
  });

  test("an agent's proven regression on the release's digest holds it, and a later decision pass does not lift it", async () => {
    const release = await newRelease();
    // A verification run on the release digest (written as a decision run, then turned into the agent's evidence).
    const verification = await decisionRun(w, runner, {
      service: 'orders',
      stage: 'sit',
      digest: release.builds.orders,
      outcome: 'failed',
    });
    await w.server.sql.query(`UPDATE runs SET kind = 'verification' WHERE id = $1`, [verification]);
    await decisionRun(w, runner, { service: 'orders', stage: 'sit', digest: release.builds.orders });
    await decisionRun(w, runner, { service: 'payments', stage: 'sit', digest: release.builds.payments });
    const sit = stageOf(await getRelease(w.admin, release.version), 'sit');
    const orders = sit.services.find((s: any) => s.service === 'orders');
    assert.equal(orders.state, 'failure');
    assert.equal(orders.lastRunId, verification);
    assert.match(orders.reason, /agent's verification proved a regression/);
  });

  test('sign-off: roles of the stage, a comment to reject, the stage must be reached, a person only', async () => {
    const release = await newRelease();
    const path = `/projects/shop/releases/${release.version}/signoffs`;
    // The stage's roles: sit is for qa_lead and admin, not a stakeholder, and no engineer signs off at all.
    assert.equal((await stakeholder.client.post(path, { stage: 'sit', decision: 'approve' })).status, 403);
    assert.equal((await engineer.client.post(path, { stage: 'sit', decision: 'approve' })).status, 403);
    assert.equal((await outsider.client.post(path, { stage: 'sit', decision: 'approve' })).status, 404);
    // A reject needs a comment; a bad stage and a bad decision are 400.
    assert.equal((await qa.client.post(path, { stage: 'sit', decision: 'reject' })).status, 400);
    assert.equal((await qa.client.post(path, { stage: 'sit', decision: 'reject', comment: '   ' })).status, 400);
    assert.equal((await qa.client.post(path, { stage: 'nope', decision: 'approve' })).status, 400);
    assert.equal((await qa.client.post(path, { stage: 'sit', decision: 'maybe' })).status, 400);
    assert.equal((await qa.client.post(path, { stage: 'sit' })).status, 400);
    // The release has not reached uat: not even the right role may sign there yet.
    const early = await stakeholder.client.post(path, { stage: 'uat', decision: 'approve' });
    assert.equal(early.status, 409);
    assert.match(early.body.message, /not reached uat/);
    // A person's act: no session, no CSRF.
    assert.equal((await new Client(w.server.url).post(path, { stage: 'sit', decision: 'approve' })).status, 401);
    assert.equal(
      (await qa.client.request('POST', path, { json: { stage: 'sit', decision: 'approve' }, csrf: false })).status,
      403,
    );
    // The right person: recorded, audited.
    const ok = await qa.client.post(path, { stage: 'sit', decision: 'approve', comment: ' looks fine ' });
    assertStatus(ok, 201);
    assert.equal(ok.body.stage, 'sit');
    assert.equal(ok.body.role, 'qa_lead');
    assert.equal(ok.body.comment, 'looks fine');
    assert.equal(ok.body.decision, 'approve');
    assert.ok(ok.body.id && ok.body.at && ok.body.user);
    assert.equal((await audit('release.signed_off'))[0].details.signOffId, ok.body.id);
    // A version that does not exist.
    assert.equal(
      (await qa.client.post('/projects/shop/releases/9.9.9/signoffs', { stage: 'sit', decision: 'approve' })).status,
      404,
    );
  });

  test("each person's latest sign-off counts, once, and any current rejection blocks", async () => {
    const release = await newRelease();
    await clear(release, 'sit');
    await clear(release, 'uat');
    const sign = (who: Person, stage: string, decision: string, comment?: string) =>
      who.client.post(`/projects/shop/releases/${release.version}/signoffs`, { stage, decision, comment });
    const at = async () => getRelease(w.admin, release.version);
    assertStatus(await sign(qa, 'sit', 'approve'), 201);
    assertStatus(await qa.client.post(`/projects/shop/releases/${release.version}/promotions`, { to: 'uat' }), 201);
    // production needs two distinct people from qa_lead/admin at... uat needs one stakeholder: approve twice is one.
    assertStatus(await sign(stakeholder, 'uat', 'approve'), 201);
    assertStatus(await sign(stakeholder, 'uat', 'approve'), 201);
    let r = await at();
    assert.equal(stageOf(r, 'uat').signOffs.length, 1, 'one latest sign-off per person');
    assert.equal(stageOf(r, 'uat').signOffMet, true);
    // A second person rejects: that blocks, whoever approved. The reasons name them and their comment.
    assertStatus(await sign(stakeholder2, 'uat', 'reject', 'the refund page is broken'), 201);
    r = await at();
    assert.equal(stageOf(r, 'production').state, 'blocked');
    assert.equal(stageOf(r, 'uat').signOffMet, false);
    assert.ok(
      stageOf(r, 'production').reasons.some((m: string) =>
        m.includes('rejected the release at uat: the refund page is broken'),
      ),
    );
    // It blocks until that person approves again; another person approving does not lift it.
    assertStatus(await sign(stakeholder, 'uat', 'approve'), 201);
    assert.equal(stageOf(await at(), 'production').state, 'blocked');
    assertStatus(await sign(stakeholder2, 'uat', 'approve'), 201);
    r = await at();
    assert.equal(stageOf(r, 'uat').signOffs.length, 2);
    assert.equal(stageOf(r, 'production').state, 'eligible');
    // A rejection followed by the same person's approval is not a rejection any more, and an approval followed by a
    // rejection is: the latest counts.
    assertStatus(await sign(stakeholder, 'uat', 'reject', 'changed my mind'), 201);
    assert.equal(stageOf(await at(), 'production').state, 'blocked');
  });

  test('promotion only to the next stage, only when eligible, with the reasons otherwise (409)', async () => {
    const release = await newRelease();
    const promote = (who: Person | { client: Client }, to: string) =>
      who.client.post(`/projects/shop/releases/${release.version}/promotions`, { to });
    // Not eligible: reasons in the answer, twice (details and reasons).
    const refused = await promote(qa, 'uat');
    assert.equal(refused.status, 409);
    assert.ok(refused.body.reasons.length >= 3);
    assert.deepEqual(refused.body.details, refused.body.reasons);
    assert.ok(refused.body.reasons.includes('sign-off at sit: 0 of 1 approvals'));
    // Skipping a stage: never, whatever the evidence says.
    for (const [service, d] of Object.entries(release.builds)) {
      await decisionRun(w, runner, { service, stage: 'sit', digest: d });
      await decisionRun(w, runner, { service, stage: 'uat', digest: d });
    }
    assertStatus(
      await qa.client.post(`/projects/shop/releases/${release.version}/signoffs`, {
        stage: 'sit',
        decision: 'approve',
      }),
      201,
    );
    const skipped = await promote(qa, 'production');
    assert.equal(skipped.status, 409);
    assert.deepEqual(skipped.body.reasons, ['the release is not on uat yet']);
    // Unknown stage: 400. Roles: only a qa_lead or admin; a stakeholder and an engineer are 403, an outsider 404.
    assert.equal((await promote(qa, 'nope')).status, 400);
    assert.equal((await promote(stakeholder, 'uat')).status, 403);
    assert.equal((await promote(engineer, 'uat')).status, 403);
    assert.equal((await promote(outsider, 'uat')).status, 404);
    assert.equal(
      (await new Client(w.server.url).post(`/projects/shop/releases/${release.version}/promotions`, { to: 'uat' }))
        .status,
      401,
    );
    const noCsrf = await qa.client.request('POST', `/projects/shop/releases/${release.version}/promotions`, {
      json: { to: 'uat' },
      csrf: false,
    });
    assert.equal(noCsrf.status, 403);
    assert.equal((await promote(qa, 'uat')).status, 201, 'nothing above changed the release');
  });

  test('a promotion freezes its evidence, is idempotent, audited, and changes no run, decision or sign-off', async () => {
    const release = await newRelease();
    const runs: string[] = [];
    for (const [service, d] of Object.entries(release.builds))
      runs.push(await decisionRun(w, runner, { service, stage: 'sit', digest: d }));
    const signOff = await qa.client.post(`/projects/shop/releases/${release.version}/signoffs`, {
      stage: 'sit',
      decision: 'approve',
    });
    assertStatus(signOff, 201);
    const before = await w.server.sql.query('SELECT id, outcome, approval FROM runs ORDER BY seq');
    const approvals = await w.server.sql.query('SELECT count(*)::int AS n FROM release_signoffs');
    const url = `/projects/shop/releases/${release.version}/promotions`;
    const first = await qa.client.post(url, { to: 'uat' });
    assertStatus(first, 201);
    assert.equal(first.body.stage, 'uat');
    assert.deepEqual(first.body.by, { type: 'user', name: first.body.by.name });
    assert.deepEqual([...first.body.evidence.runIds].sort(), [...runs].sort());
    assert.deepEqual(first.body.evidence.signOffIds, [signOff.body.id]);
    // Idempotent: 200 with the existing promotion, not a second one, and not another audit entry.
    const audited = (await audit('release.promoted')).length;
    for (const who of [qa, qa2, { client: w.admin }]) {
      const again = await who.client.post(url, { to: 'uat' });
      assert.equal(again.status, 200);
      assert.equal(again.body.id, first.body.id);
      assert.deepEqual(again.body.evidence, first.body.evidence);
    }
    assert.equal((await audit('release.promoted')).length, audited);
    // Promoting to the first stage, where the release already is: 200 too.
    const sit = await qa.client.post(url, { to: 'sit' });
    assert.equal(sit.status, 200);
    assert.equal(sit.body.stage, 'sit');
    // Evidence is frozen: later runs and sign-offs do not rewrite it.
    await decisionRun(w, runner, { service: 'orders', stage: 'sit', digest: release.builds.orders, outcome: 'failed' });
    const frozen = await qa.client.post(url, { to: 'uat' });
    assert.deepEqual(frozen.body.evidence, first.body.evidence);
    // Recording a promotion changed nothing else.
    assert.deepEqual(
      (await w.server.sql.query('SELECT id, outcome, approval FROM runs ORDER BY seq')).rows.slice(
        0,
        before.rows.length,
      ),
      before.rows,
    );
    assert.equal(
      (await w.server.sql.query('SELECT count(*)::int AS n FROM release_signoffs')).rows[0].n,
      approvals.rows[0].n,
    );
    const [entry] = await audit('release.promoted');
    assert.equal(entry.details.stage, 'uat');
    assert.equal(entry.details.version, release.version);
    assert.deepEqual(entry.details.evidence, first.body.evidence);
    assert.equal(entry.actor.type, 'user');
  });

  test('a rejection that commits first always wins over a promotion in flight', async () => {
    const headline: string[] = [];
    for (let round = 0; round < 8; round++) {
      const release = await newRelease();
      await clear(release, 'sit');
      await clear(release, 'uat');
      assertStatus(
        await qa.client.post(`/projects/shop/releases/${release.version}/signoffs`, {
          stage: 'sit',
          decision: 'approve',
        }),
        201,
      );
      assertStatus(await qa.client.post(`/projects/shop/releases/${release.version}/promotions`, { to: 'uat' }), 201);
      assertStatus(
        await stakeholder.client.post(`/projects/shop/releases/${release.version}/signoffs`, {
          stage: 'uat',
          decision: 'approve',
        }),
        201,
      );
      // Now the release is eligible for production; a rejection and a promotion race.
      const reject = stakeholder2.client.post(`/projects/shop/releases/${release.version}/signoffs`, {
        stage: 'uat',
        decision: 'reject',
        comment: 'found a bug',
      });
      const promote = (async () => {
        // The production sign-off at uat needs one stakeholder: one is enough, so this is eligible before the race.
        return qa.client.post(`/projects/shop/releases/${release.version}/promotions`, { to: 'production' });
      })();
      const [rejected, promoted] = await Promise.all([reject, promote]);
      assertStatus(rejected, 201);
      const rows = (
        await w.server.sql.query(
          `SELECT (SELECT at FROM release_signoffs WHERE release_id = r.id AND decision = 'reject') AS rejected_at,
                  (SELECT at FROM release_promotions WHERE release_id = r.id AND stage = 'production') AS promoted_at
             FROM releases r WHERE r.version = $1`,
          [release.version],
        )
      ).rows[0];
      if (promoted.status === 201) {
        // The promotion committed first: the rejection came after it, and the promotion stands.
        assert.ok(
          rows.promoted_at.getTime() <= rows.rejected_at.getTime(),
          'a promotion cannot follow a committed rejection',
        );
        headline.push('promoted-first');
      } else {
        // The rejection committed first: the promotion is refused and records nothing.
        assert.equal(promoted.status, 409);
        assert.equal(rows.promoted_at, null);
        assert.ok(promoted.body.reasons.some((m: string) => m.includes('rejected the release at uat: found a bug')));
        headline.push('rejected-first');
      }
    }
    assert.equal(headline.length, 8);
    // And with the rejection committed beforehand, a promotion is always refused.
    const release = await newRelease();
    await clear(release, 'sit');
    await clear(release, 'uat');
    assertStatus(
      await qa.client.post(`/projects/shop/releases/${release.version}/signoffs`, {
        stage: 'sit',
        decision: 'approve',
      }),
      201,
    );
    assertStatus(await qa.client.post(`/projects/shop/releases/${release.version}/promotions`, { to: 'uat' }), 201);
    assertStatus(
      await stakeholder.client.post(`/projects/shop/releases/${release.version}/signoffs`, {
        stage: 'uat',
        decision: 'approve',
      }),
      201,
    );
    assertStatus(
      await stakeholder2.client.post(`/projects/shop/releases/${release.version}/signoffs`, {
        stage: 'uat',
        decision: 'reject',
        comment: 'no',
      }),
      201,
    );
    const late = await qa.client.post(`/projects/shop/releases/${release.version}/promotions`, { to: 'production' });
    assert.equal(late.status, 409);
    assert.equal(stageOf(await getRelease(w.admin, release.version), 'production').state, 'blocked');
  });

  test('two promotions of the same release at once record one promotion', async () => {
    const release = await newRelease();
    for (const [service, d] of Object.entries(release.builds))
      await decisionRun(w, runner, { service, stage: 'sit', digest: d });
    assertStatus(
      await qa.client.post(`/projects/shop/releases/${release.version}/signoffs`, {
        stage: 'sit',
        decision: 'approve',
      }),
      201,
    );
    const url = `/projects/shop/releases/${release.version}/promotions`;
    const replies = await Promise.all([
      qa.client.post(url, { to: 'uat' }),
      qa2.client.post(url, { to: 'uat' }),
      w.admin.post(url, { to: 'uat' }),
    ]);
    assert.deepEqual(replies.map((r) => r.status).sort(), [200, 200, 201]);
    assert.equal(new Set(replies.map((r) => r.body.id)).size, 1);
    assert.equal((await audit('release.promoted')).filter((e: any) => e.details.version === release.version).length, 1);
  });

  test('a changed ladder: recorded promotions stand, a removed stage no longer counts', async () => {
    const release = await newRelease();
    for (const [service, d] of Object.entries(release.builds))
      await decisionRun(w, runner, { service, stage: 'sit', digest: d });
    assertStatus(
      await qa.client.post(`/projects/shop/releases/${release.version}/signoffs`, {
        stage: 'sit',
        decision: 'approve',
      }),
      201,
    );
    assertStatus(await qa.client.post(`/projects/shop/releases/${release.version}/promotions`, { to: 'uat' }), 201);
    // uat is removed: the ladder is sit, production, and sit's evidence decides about production.
    await setLadder(w, [LADDER[0], LADDER[2]]);
    let r = await getRelease(w.admin, release.version);
    assert.deepEqual(
      r.ladder.map((s: any) => [s.stage, s.state]),
      [
        ['sit', 'promoted'],
        ['production', 'eligible'],
      ],
    );
    // Put it back: the promotion to uat stood all along.
    await setLadder(w);
    r = await getRelease(w.admin, release.version);
    assert.deepEqual(
      r.ladder.map((s: any) => s.state),
      ['promoted', 'promoted', 'waiting'],
    );
    // A stage added in front of a promoted one counts as passed (the release is already above it).
    await setLadder(w, [{ name: 'dev' }, ...LADDER]);
    r = await getRelease(w.admin, release.version);
    assert.deepEqual(
      r.ladder.map((s: any) => s.state),
      ['promoted', 'promoted', 'promoted', 'waiting'],
    );
    await setLadder(w);
  });

  test('a reordered ladder never turns a promotion row into evidence: stages are reached in order, each on its own', async () => {
    // A fresh release is on sit (its creation row) and nothing else: no run, no sign-off anywhere.
    const release = await newRelease();
    // An admin moves sit last. Nothing may now count as promoted except the new first stage (where it starts).
    await setLadder(w, [LADDER[1], LADDER[2], LADDER[0]]);
    const r = await getRelease(w.admin, release.version);
    assert.deepEqual(
      r.ladder.map((s: any) => [s.stage, s.state]),
      [
        ['uat', 'promoted'],
        ['production', 'waiting'],
        ['sit', 'not-reached'],
      ],
    );
    // Neither production (no evidence at uat) nor sit (out of order) can be promoted to, or reported as reached.
    const prod = await qa.client.post(`/projects/shop/releases/${release.version}/promotions`, { to: 'production' });
    assert.equal(prod.status, 409);
    assert.ok(prod.body.reasons.length > 0);
    assert.equal(
      (await qa.client.post(`/projects/shop/releases/${release.version}/promotions`, { to: 'sit' })).status,
      409,
    );
    await setLadder(w);
  });

  test('releases are listed newest first, a page at a time, to every member and nobody else', async () => {
    const all = await w.admin.get('/projects/shop/releases?limit=200');
    assertStatus(all, 200);
    assert.ok(all.body.items.length >= 5);
    const times = all.body.items.map((r: any) => r.createdAt);
    assert.deepEqual(times, [...times].sort().reverse());
    const first = await w.admin.get('/projects/shop/releases?limit=2');
    assert.equal(first.body.items.length, 2);
    assert.ok(first.body.nextCursor);
    const second = await w.admin.get(`/projects/shop/releases?limit=2&cursor=${first.body.nextCursor}`);
    assert.deepEqual(
      [...first.body.items, ...second.body.items].map((r: any) => r.version),
      all.body.items.slice(0, 4).map((r: any) => r.version),
    );
    for (const who of [qa, engineer, stakeholder]) assertStatus(await who.client.get('/projects/shop/releases'), 200);
    assert.equal((await outsider.client.get('/projects/shop/releases')).status, 404);
    assert.equal((await outsider.client.get('/projects/shop/releases/0.9.0')).status, 404);
    assert.equal((await w.admin.get('/projects/shop/releases/no-such-version')).status, 404);
    assert.equal((await w.admin.get('/projects/shop/releases/bad%20version')).status, 404);
    assert.equal((await w.admin.get('/projects/shop/releases?limit=0')).status, 400);
    assert.equal((await w.admin.get('/projects/shop/releases?cursor=zzz')).status, 400);
  });

  test('releases are the shared decision rule, parameterised, not a copy of it', () => {
    assert.ok(releaseDecisionCtes().includes(decisionStateCtes()), 'releaseDecisionCtes embeds decisionStateCtes');
  });
});
