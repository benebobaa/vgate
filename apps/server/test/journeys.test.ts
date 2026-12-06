/**
 * M5: cross-service journeys (docs/journeys.md): journey bundle 422 checks and storage, the project branch view, the
 * release view per stage, stage ladder `requireJourneys` eligibility and promotion refusals, and read tokens.
 * Invented example data only: a shop whose checkout journey runs orders, payments and an external fraud service.
 *
 * The bar: a release never becomes eligible on journey evidence that is missing, partial, from another commit, on
 * another digest, unsigned, or contradicted by the signed verdict. Each of those is tested below.
 */
import assert from 'node:assert/strict';
import { afterAll as after, afterEach, beforeAll as before, beforeEach, describe, test } from 'bun:test';
import type { BundleManifest } from '../../../packages/schema/bundle.ts';
import {
  CRITERIA_SCHEMA,
  expectedState,
  summarize,
  type CriteriaDocument,
  type StoryResult,
} from '../../../packages/schema/criteria.ts';
import { manifestJourney, type JourneyVerdictBlock } from '../../../packages/schema/journey.ts';
import { evaluateStageJourneys, whyNotCounted, type JourneyRunJson } from '../src/journeys.ts';
import {
  assertStatus,
  Client,
  doc,
  enrollRunner,
  manifest,
  sha256,
  signManifest,
  world,
  type FileSpec,
  type Runner,
  type World,
} from './helpers.ts';
import { createRelease, decisionRun, digest, getRelease, releaseBody, stageOf } from './stage-helpers.ts';

type Person = Awaited<ReturnType<World['person']>>;

const commitOf = (n: number) => n.toString(16).padStart(40, '0');
const FRAUD = digest('fraud-3.1');

interface Scenario {
  version: string;
  commit: string;
  d: { orders: string; payments: string };
}

/** A shared-environment journey block of the checkout journey on a scenario's release digests. */
function block(s: Scenario, over: Partial<JourneyVerdictBlock> = {}): JourneyVerdictBlock {
  return {
    name: 'checkout',
    env: 'sit',
    sealed: false,
    members: [
      { name: 'orders', service: 'orders', image: null, digest: s.d.orders },
      { name: 'payments', service: 'payments', image: null, digest: s.d.payments },
      { name: 'fraud', service: null, image: null, digest: FRAUD },
    ],
    edges: [{ from: 'orders', dependency: 'payments', to: 'payments', contract: 'compatible', bytes: null }],
    notRun: [],
    ...over,
  };
}

/** The block with one member changed. */
function withMember(b: JourneyVerdictBlock, name: string, patch: Partial<JourneyVerdictBlock['members'][number]>) {
  return { ...b, members: b.members.map((m) => (m.name === name ? { ...m, ...patch } : m)) };
}

/** A signed verdict.json for a journey run, optionally with extra fields. */
function verdictFile(b: JourneyVerdictBlock, word = 'pass', extra: Record<string, unknown> = {}): FileSpec {
  return doc('verdict.json', {
    schema: 'vgate.verdict/1',
    service: b.name,
    verdict: word,
    complete: true,
    journey: b,
    ...extra,
  });
}

interface PushOptions {
  stage?: string;
  commit?: string | null;
  branch?: string;
  /** The manifest's claim and verdict word (the signed verdict.json carries its own). */
  claim?: 'passed' | 'failed' | 'attention';
  files?: FileSpec[];
  overrides?: Partial<BundleManifest>;
}

/** Pushes a journey bundle through create, upload and complete; says which step answered last. */
async function pushJourney(w: World, runner: Runner, b: JourneyVerdictBlock, verdict: string, o: PushOptions = {}) {
  const files = o.files ?? [verdictFile(b, verdict)];
  const claim = o.claim ?? (verdict === 'pass' ? 'passed' : 'failed');
  const claimWord = { passed: 'pass', failed: 'fail', attention: 'needs-approval' }[claim];
  const m = manifest(w.slug, files, {
    kind: 'journey',
    service: b.name,
    stage: o.stage ?? 'sit',
    title: `journey ${b.name}`,
    outcome: claim,
    verdict: claimWord,
    journey: manifestJourney(b),
    pullRequest: undefined,
    commit: { sha: o.commit === undefined ? commitOf(1) : o.commit, branch: o.branch ?? 'main', dirty: false },
    ...(o.overrides ?? {}),
  });
  const anon = new Client(w.server.url);
  const created = await anon.pushBundle(signManifest(m, runner), runner);
  if (created.status !== 201 && created.status !== 200) return { step: 'create' as const, reply: created, manifest: m };
  for (const f of files) {
    const put = await anon.request('PUT', `/bundles/${m.id}/blobs/${sha256(f.bytes)}`, {
      body: f.bytes,
      headers: { 'content-type': 'application/octet-stream' },
    });
    assertStatus(put, 204);
  }
  const completed = await anon.post(`/bundles/${m.id}/complete`);
  return { step: 'complete' as const, reply: completed, manifest: m };
}

/** The journey run of a scenario's release commit: pushes and expects it to become a run. */
async function runJourney(w: World, runner: Runner, s: Scenario, b: JourneyVerdictBlock, verdict = 'pass', o = {}) {
  const pushed = await pushJourney(w, runner, b, verdict, { commit: s.commit, ...o });
  assertStatus(pushed.reply, 200);
  return pushed.reply.body.runId as string;
}

async function counter(w: World): Promise<{ runs: number; journeys: number; members: number; criteria: number }> {
  const one = async (table: string) => (await w.server.sql.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
  return {
    runs: await one('runs'),
    journeys: await one('run_journeys'),
    members: await one('run_journey_members'),
    criteria: await one('run_criteria'),
  };
}

function criteriaDoc(service: string, commit: string, outcome: 'passed' | 'failed' = 'passed'): CriteriaDocument {
  const tests = [{ title: '[CHECKOUT-AC1] paying creates an order', file: 'checkout.spec.ts', outcome }];
  const stories: StoryResult[] = [
    {
      story: 'CHECKOUT',
      title: 'Customers can pay for their cart',
      ticket: null,
      url: null,
      file: 'regression/criteria/CHECKOUT.yaml',
      criteria: [
        {
          id: 'CHECKOUT-AC1',
          status: 'accepted',
          verifiedBy: 'auto',
          reason: null,
          given: 'a customer with 2 items in the cart',
          when: 'the customer pays',
          then: 'an order is created with status paid',
          priority: 'high',
          state: expectedState('accepted', 'auto', tests),
          tests,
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

/** The [verdict.json, criteria.json] pair that binds a criteria document to its verdict, plus extra verdict fields. */
function boundFiles(c: CriteriaDocument, verdictExtra: Record<string, unknown> = {}, word = 'pass'): FileSpec[] {
  const cFile = doc('criteria.json', c, CRITERIA_SCHEMA);
  return [
    doc('verdict.json', {
      schema: 'vgate.verdict/1',
      verdict: word,
      criteria: { sha256: sha256(cFile.bytes), summary: c.summary },
      ...verdictExtra,
    }),
    cFile,
  ];
}

let scenarios = 0;
/** A release of its own (commit, digests) with sit's decision runs passed: only journeys can still hold it back. */
async function release(w: World, runner: Runner, over: Record<string, unknown> = {}): Promise<Scenario> {
  const n = ++scenarios + 1; // the commit of n = 1 is the one noise bundles use by default
  const s: Scenario = {
    version: `1.${n}.0`,
    commit: commitOf(n),
    d: { orders: digest(`orders-${n}`), payments: digest(`payments-${n}`) },
  };
  assertStatus(await createRelease(w, runner, releaseBody(s.version, s.d, { commitSha: s.commit, ...over })), 201);
  await decisionRun(w, runner, { service: 'orders', stage: 'sit', digest: s.d.orders });
  await decisionRun(w, runner, { service: 'payments', stage: 'sit', digest: s.d.payments });
  return s;
}

const LADDER = [
  { name: 'sit', signOff: { required: 0, roles: [] }, requireJourneys: ['checkout'] },
  { name: 'uat', signOff: { required: 0, roles: [] } },
  { name: 'production', signOff: { required: 0, roles: [] } },
];

describe('journey bundles and storage', () => {
  let w: World;
  let runner: Runner;
  let engineer: Person;
  const s: Scenario = { version: 'x', commit: commitOf(1), d: { orders: digest('o'), payments: digest('p') } };

  // A fresh instance per test: a bundle refused at completion stays pending, and a project holds only 20 of those.
  beforeEach(async () => {
    w = await world();
    runner = await enrollRunner(w);
    engineer = await w.person('engineer');
  });
  afterEach(() => w.server.stop());

  const refused = async (what: string, pushed: Awaited<ReturnType<typeof pushJourney>>, step: string, re: RegExp) => {
    assert.equal(pushed.reply.status, 422, `${what}: ${pushed.reply.text}`);
    assert.equal(pushed.step, step, what);
    assert.match(pushed.reply.text, re, what);
  };

  test('422 when the verdict document is missing, doubled, has no journey block, or the block is not valid', async () => {
    const before = await counter(w);
    const b = block(s);
    const none = await pushJourney(w, runner, b, 'pass', { files: [] });
    await refused('no verdict document', none, 'create', /exactly once \(found 0\)/);
    const only = await pushJourney(w, runner, b, 'pass', { files: [doc('notes.json', { a: 1 }, 'vgate.other/1')] });
    await refused('only another document', only, 'create', /exactly once \(found 0\)/);
    const twice = await pushJourney(w, runner, b, 'pass', {
      files: [verdictFile(b), doc('verdict-2.json', { schema: 'vgate.verdict/1', verdict: 'pass', note: 2 })],
    });
    await refused('two verdict documents', twice, 'create', /exactly once \(found 2\)/);
    // The one verdict document is declared another schema, but says it is a verdict: smuggled.
    const smuggled = await pushJourney(w, runner, b, 'pass', {
      files: [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass', journey: b }, 'vgate.other/1')],
    });
    await refused('declared as another schema', smuggled, 'create', /exactly once \(found 0\)/);
    const bare = await pushJourney(w, runner, b, 'pass', {
      files: [doc('verdict.json', { schema: 'vgate.verdict/1', service: 'checkout', verdict: 'pass' })],
    });
    await refused('no journey block', bare, 'complete', /carries no journey block/);
    const nullBlock = await pushJourney(w, runner, b, 'pass', {
      files: [doc('verdict.json', { schema: 'vgate.verdict/1', service: 'checkout', verdict: 'pass', journey: null })],
    });
    await refused('null journey block', nullBlock, 'complete', /carries no journey block/);
    // A block that breaks the shared rules (a sealed run is on env local) while the manifest copy is well-formed.
    const bad = block(s, { sealed: true });
    const invalid = await pushJourney(w, runner, bad, 'pass');
    await refused(
      'invalid block',
      invalid,
      'complete',
      /journey block is not valid[\s\S]*sealed journey run has env local/,
    );
    const oneMember = block(s, { members: block(s).members.slice(0, 1), edges: [] });
    const fewMembers = await pushJourney(w, runner, oneMember, 'pass', { files: [verdictFile(oneMember)] });
    assert.equal(fewMembers.reply.status, 422);
    // The block is an array, a string.
    for (const journey of [[], 'checkout', 7]) {
      const odd = await pushJourney(w, runner, b, 'pass', {
        files: [doc('verdict.json', { schema: 'vgate.verdict/1', service: 'checkout', verdict: 'pass', journey })],
      });
      assert.equal(odd.reply.status, 422, JSON.stringify(journey));
    }
    assert.deepEqual(await counter(w), before, 'none of them became a run');
  });

  test('422 when the manifest and the signed verdict disagree on the members, a digest, the environment or the name', async () => {
    const before = await counter(w);
    const b = block(s);
    const lie = async (what: string, manifestBlock: JourneyVerdictBlock, re: RegExp) =>
      refused(
        what,
        await pushJourney(w, runner, b, 'pass', { overrides: { journey: manifestJourney(manifestBlock) } }),
        'complete',
        re,
      );
    await lie(
      'a digest',
      withMember(b, 'orders', { digest: digest('another build') }),
      /journey\.members do not match/,
    );
    await lie('a member dropped', { ...b, members: b.members.slice(0, 2) }, /journey\.members do not match/);
    await lie(
      'a member added',
      { ...b, members: [...b.members, { name: 'ledger', service: 'ledger', image: null, digest: FRAUD }] },
      /journey\.members do not match/,
    );
    await lie('a service', withMember(b, 'fraud', { service: 'fraud' }), /journey\.members do not match/);
    await lie('a digest dropped', withMember(b, 'payments', { digest: null }), /journey\.members do not match/);
    await lie('the environment', { ...b, env: 'uat' }, /journey\.env does not match/);
    // The manifest's own name is checked against its service at create; the verdict's is checked at completion.
    const renamed = { ...b, name: 'refunds' };
    const named = await pushJourney(w, runner, b, 'pass', {
      overrides: { service: 'refunds', journey: manifestJourney(renamed) },
    });
    await refused('another journey name', named, 'complete', /journey\.name does not match/);

    // The manifest's service is not the journey's name.
    const service = await pushJourney(w, runner, b, 'pass', { overrides: { service: 'orders' } });
    await refused('service is not the journey name', service, 'create', /service must be the journey name/);
    // The verdict is for another journey than the one named.
    const other = await pushJourney(w, runner, b, 'pass', { files: [verdictFile(b, 'pass', { service: 'refunds' })] });
    await refused('verdict.service', other, 'complete', /verdict\.json is for .*refunds.*not the journey checkout/);
    assert.deepEqual(await counter(w), before);
  });

  test('a journey block anywhere but a journey bundle is refused, and a manual bundle cannot be a journey', async () => {
    const before = await counter(w);
    const b = block(s);
    // The manifest's block on a gate bundle.
    const m = manifest(w.slug, [verdictFile(b)], { kind: 'gate', service: 'orders', journey: manifestJourney(b) });
    const onGate = await new Client(w.server.url).pushBundle(signManifest(m, runner), runner);
    assert.equal(onGate.status, 422);
    assert.match(onGate.text, /journey is only for journey bundles/);
    // The signed verdict's block on a gate bundle (or a decision bundle).
    for (const kind of ['gate', 'decision', 'other'] as const) {
      const pushed = await pushJourney(w, runner, b, 'pass', {
        overrides: { kind, service: 'orders', journey: undefined, verdict: kind === 'decision' ? 'merge' : 'pass' },
      });
      await refused(`verdict block in a ${kind} bundle`, pushed, 'complete', /only allowed in a journey bundle/);
    }
    // A person cannot upload one.
    const man = manifest(w.slug, [verdictFile(b)], {
      kind: 'journey',
      service: 'checkout',
      journey: manifestJourney(b),
    });
    const manual = await engineer.client.post(`/projects/${w.slug}/manual-bundles`, man);
    assert.equal(manual.status, 422);
    assert.deepEqual(await counter(w), before);
  });

  test('a valid journey run stores its block and one row per member, with partial computed by the server', async () => {
    const b = block(s, {
      edges: [
        { from: 'orders', dependency: 'payments', to: 'payments', contract: 'compatible', bytes: null },
        { from: 'orders', dependency: 'fraud', to: 'fraud', contract: 'unknown', bytes: null },
      ],
      notRun: ['refund after a cut connection @sealed'],
    });
    const ok = await pushJourney(w, runner, b, 'pass');
    assert.equal(ok.step, 'complete');
    assertStatus(ok.reply, 200);
    const runId = ok.reply.body.runId;
    const run = (await w.server.sql.query('SELECT kind, service, stage, outcome FROM runs WHERE id = $1', [runId]))
      .rows[0];
    assert.deepEqual({ ...run }, { kind: 'journey', service: 'checkout', stage: 'sit', outcome: 'passed' });
    const stored = (await w.server.sql.query('SELECT * FROM run_journeys WHERE run_id = $1', [runId])).rows[0];
    assert.equal(stored.journey, 'checkout');
    assert.equal(stored.env, 'sit');
    assert.equal(stored.sealed, false);
    assert.equal(stored.partial, false);
    assert.deepEqual(stored.edges, b.edges);
    assert.deepEqual(stored.not_run, b.notRun);
    const members = (
      await w.server.sql.query('SELECT name, service, digest FROM run_journey_members WHERE run_id = $1 ORDER BY ord', [
        runId,
      ])
    ).rows;
    assert.deepEqual(
      members.map((r: any) => [r.name, r.service, r.digest]),
      b.members.map((m) => [m.name, m.service, m.digest]),
    );

    // A member without a digest on a shared environment makes the run partial.
    const partial = await pushJourney(w, runner, withMember(b, 'orders', { digest: null }), 'pass');
    assertStatus(partial.reply, 200);
    assert.equal(
      (await w.server.sql.query('SELECT partial FROM run_journeys WHERE run_id = $1', [partial.reply.body.runId]))
        .rows[0].partial,
      true,
    );
    // A sealed run with local builds is not partial (it just never counts for a release).
    const sealed = block(s, {
      env: 'local',
      sealed: true,
      members: block(s).members.map((m) => ({
        ...m,
        digest: m.service === null ? FRAUD : null,
        image: `img-${m.name}`,
      })),
    });
    const local = await pushJourney(w, runner, sealed, 'pass', { stage: 'pr' });
    assertStatus(local.reply, 200);
    assert.equal(
      (await w.server.sql.query('SELECT partial, sealed FROM run_journeys WHERE run_id = $1', [local.reply.body.runId]))
        .rows[0].partial,
      false,
    );
  });

  test('422 when the verdict states no verdict word, or judged another commit than the bundle is filed under', async () => {
    const b = block(s);
    for (const [what, extra] of [
      ['no verdict word', { verdict: undefined }],
      ['a null verdict word', { verdict: null }],
      ['an empty verdict word', { verdict: '' }],
    ] as const) {
      const pushed = await pushJourney(w, runner, b, 'pass', { files: [verdictFile(b, 'pass', extra)] });
      await refused(what, pushed, 'complete', /states no verdict/);
    }
    const otherCommit = await pushJourney(w, runner, b, 'pass', {
      commit: commitOf(1),
      files: [verdictFile(b, 'pass', { commit: { sha: commitOf(2), dirty: false } })],
    });
    await refused('another commit', otherCommit, 'complete', /judged commit .* filed under/);
    const sameCommit = await pushJourney(w, runner, b, 'pass', {
      commit: commitOf(1),
      files: [verdictFile(b, 'pass', { commit: { sha: commitOf(1), dirty: false } })],
    });
    assertStatus(sameCommit.reply, 200);
  });

  test('a large verdict keeps complete, service and commit for the checks', async () => {
    const titles = Array.from({ length: 1000 }, (_, i) => `checkout journey test ${i} ${'x'.repeat(300)}`);
    const b = block(s, { notRun: titles });
    const partialOf = async (runId: string) =>
      (await w.server.sql.query('SELECT partial FROM run_journeys WHERE run_id = $1', [runId])).rows[0].partial;

    const complete = await pushJourney(w, runner, b, 'pass', { files: [verdictFile(b)] });
    assertStatus(complete.reply, 200);
    assert.equal(await partialOf(complete.reply.body.runId), false);

    const incomplete = await pushJourney(w, runner, b, 'pass', {
      files: [verdictFile(b, 'pass', { complete: false })],
    });
    assertStatus(incomplete.reply, 200);
    assert.equal(await partialOf(incomplete.reply.body.runId), true);

    for (const service of [null, 123]) {
      const files = [verdictFile(b, 'pass', { service })];
      assert.ok(files[0].bytes.length > 256 * 1024);
      await refused(
        `large verdict with service ${String(service)}`,
        await pushJourney(w, runner, b, 'pass', { files }),
        'complete',
        /verdict\.json is for/,
      );
    }
    const otherCommit = await pushJourney(w, runner, b, 'pass', {
      commit: commitOf(1),
      files: [verdictFile(b, 'pass', { commit: { sha: commitOf(2), dirty: false } })],
    });
    await refused('large verdict of another commit', otherCommit, 'complete', /judged commit/);
  });

  test('a verdict past the inline size (a long notRun list) is still checked and stored', async () => {
    const titles = Array.from(
      { length: 1000 },
      (_, i) => `a test of the checkout journey number ${i} ${'x'.repeat(300)}`,
    );
    const b = block(s, { notRun: titles });
    const files = [verdictFile(b)];
    assert.ok(files[0].bytes.length > 256 * 1024, 'the verdict is larger than the inline limit');
    const ok = await pushJourney(w, runner, b, 'pass', { files });
    assertStatus(ok.reply, 200);
    const stored = (
      await w.server.sql.query('SELECT jsonb_array_length(not_run) AS n FROM run_journeys WHERE run_id = $1', [
        ok.reply.body.runId,
      ])
    ).rows[0];
    assert.equal(stored.n, 1000);
    // Its block is still held to the manifest: a lie in a large verdict is refused too.
    const lie = await pushJourney(w, runner, b, 'pass', {
      files,
      overrides: { journey: manifestJourney(withMember(b, 'orders', { digest: digest('x') })) },
    });
    assert.equal(lie.reply.status, 422);
  });

  test("a journey's criteria.json is bound and stored like a gate's, under the journey's name", async () => {
    const b = block(s);
    const c = criteriaDoc('checkout', commitOf(1));
    const before = await counter(w);
    const ok = await pushJourney(w, runner, b, 'pass', { files: boundFiles(c, { service: 'checkout', journey: b }) });
    assertStatus(ok.reply, 200);
    const after = await counter(w);
    assert.equal(after.criteria, before.criteria + 1);
    const row = (
      await w.server.sql.query('SELECT service, criterion_id, state FROM run_criteria WHERE run_id = $1', [
        ok.reply.body.runId,
      ])
    ).rows[0];
    assert.deepEqual({ ...row }, { service: 'checkout', criterion_id: 'CHECKOUT-AC1', state: 'passed' });
    // The service's criteria view is built from gate runs only: a journey's criteria are not a service's.
    const view = await w.admin.get(`/projects/${w.slug}/criteria`);
    assertStatus(view, 200);
    assert.deepEqual(view.body.services, []);

    // Bound exactly like a gate's: a criteria document for another journey, or another commit, or unbound, is 422.
    const wrongService = await pushJourney(w, runner, b, 'pass', {
      files: boundFiles(criteriaDoc('orders', commitOf(1)), { service: 'checkout', journey: b }),
    });
    await refused('criteria for another service', wrongService, 'complete', /does not match manifest\.service/);
    const wrongCommit = await pushJourney(w, runner, b, 'pass', {
      files: boundFiles(criteriaDoc('checkout', commitOf(9)), { service: 'checkout', journey: b }),
    });
    await refused('criteria of another commit', wrongCommit, 'complete', /criteria\.json commit/);
    const cFile = doc('criteria.json', c, CRITERIA_SCHEMA);
    const unbound = await pushJourney(w, runner, b, 'pass', { files: [verdictFile(b), cFile] });
    await refused('criteria the verdict does not bind', unbound, 'complete', /does not bind criteria\.json/);
    // And the binding does not replace the journey check: bound criteria with no journey block is still 422.
    const noBlock = await pushJourney(w, runner, b, 'pass', { files: boundFiles(c, { service: 'checkout' }) });
    await refused('bound criteria, no journey block', noBlock, 'complete', /carries no journey block/);
    assert.equal((await counter(w)).criteria, after.criteria);
  });
});

describe('project journeys view', () => {
  let w: World;
  let runner: Runner;
  let outsider: Person;
  const s: Scenario = { version: 'x', commit: commitOf(1), d: { orders: digest('o'), payments: digest('p') } };

  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
    outsider = await w.person(null);
  });
  after(() => w.server.stop());

  test('the newest completed run of each journey on the branch, with members, edges, verdict and notRun', async () => {
    const b = block(s, { notRun: ['refund after a cut connection @sealed'] });
    // checkout: an older passing run, then a newer failing one on main; a newer passing one on another branch.
    await pushJourney(w, runner, b, 'pass');
    const failing = await pushJourney(w, runner, b, 'fail', { commit: commitOf(2) });
    assertStatus(failing.reply, 200);
    await pushJourney(w, runner, b, 'pass', { branch: 'feature/refunds', commit: commitOf(3) });
    // refunds: one run on main.
    const refunds = block(s, { name: 'refunds' });
    const refundRun = await pushJourney(w, runner, refunds, 'pass');
    assertStatus(refundRun.reply, 200);
    // A gate run and a service's own noise never appear here.
    await pushJourney(w, runner, b, 'pass', { branch: 'main', stage: 'pr', commit: commitOf(4) });

    const main = await w.admin.get(`/projects/${w.slug}/journeys`);
    assertStatus(main, 200);
    assert.equal(main.body.branch, 'main');
    assert.deepEqual(
      main.body.journeys.map((j: any) => j.journey),
      ['checkout', 'refunds'],
    );
    const checkout = main.body.journeys[0];
    assert.equal(checkout.runId, (await newest(w, 'checkout', 'main')).id);
    assert.equal(checkout.commitSha, commitOf(4), 'the newest completed run of the journey on main');
    assert.equal(checkout.outcome, 'passed');
    assert.equal(checkout.verdict, 'pass');
    assert.equal(checkout.partial, false);
    assert.equal(checkout.sealed, false);
    assert.equal(checkout.env, 'sit');
    assert.deepEqual(checkout.notRun, ['refund after a cut connection @sealed']);
    assert.deepEqual(checkout.edges, b.edges);
    assert.deepEqual(checkout.members, b.members);
    assert.match(checkout.at, /^\d{4}-\d\d-\d\dT/);

    const one = await w.admin.get(`/projects/${w.slug}/journeys?journey=refunds`);
    assert.deepEqual(
      one.body.journeys.map((j: any) => j.journey),
      ['refunds'],
    );
    const feature = await w.admin.get(`/projects/${w.slug}/journeys?branch=feature/refunds`);
    assert.deepEqual(
      feature.body.journeys.map((j: any) => [j.journey, j.commitSha]),
      [['checkout', commitOf(3)]],
    );
    const nothing = await w.admin.get(`/projects/${w.slug}/journeys?branch=nowhere`);
    assert.deepEqual(nothing.body, { branch: 'nowhere', journeys: [] });
    assert.deepEqual((await w.admin.get(`/projects/${w.slug}/journeys?journey=ledger`)).body.journeys, []);

    // Validation and access.
    assert.equal((await w.admin.get(`/projects/${w.slug}/journeys?journey=Bad_Name`)).status, 400);
    assert.equal((await w.admin.get(`/projects/${w.slug}/journeys?branch=`)).status, 400);
    assert.equal((await w.admin.get(`/projects/${w.slug}/journeys?branch=${'a'.repeat(256)}`)).status, 400);
    assert.equal((await w.admin.get('/projects/nope/journeys')).status, 404);
    assert.equal((await outsider.client.get(`/projects/${w.slug}/journeys`)).status, 404);
    assert.equal((await new Client(w.server.url).get(`/projects/${w.slug}/journeys`)).status, 401);
  });

  test('a read token reads it for its own project only', async () => {
    assertStatus(await w.admin.post('/projects', { slug: 'other', name: 'Other' }), 201);
    const created = await w.admin.post(`/projects/${w.slug}/tokens`, { name: 'journeys reader', expiresInDays: 30 });
    assertStatus(created, 201);
    const hdr = { authorization: `Bearer ${created.body.token as string}` };
    const asToken = new Client(w.server.url);
    assertStatus(await asToken.get(`/projects/${w.slug}/journeys`, hdr), 200);
    assert.equal((await asToken.get('/projects/other/journeys', hdr)).status, 403);
    assert.equal(
      (await asToken.request('POST', `/projects/${w.slug}/journeys`, { json: {}, headers: hdr })).status,
      403,
    );
  });
});

/** The newest completed journey run of a journey on a branch, straight from the database. */
async function newest(w: World, journey: string, branch: string): Promise<{ id: string }> {
  const { rows } = await w.server.sql.query(
    `SELECT id FROM runs WHERE kind = 'journey' AND service = $1 AND branch = $2 ORDER BY seq DESC LIMIT 1`,
    [journey, branch],
  );
  return { id: rows[0].id as string };
}

describe('release journeys and requireJourneys', () => {
  let w: World;
  let runner: Runner;
  let qa: Person;
  let outsider: Person;

  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
    qa = await w.person('qa_lead');
    outsider = await w.person(null);
    assertStatus(await w.admin.put(`/projects/${w.slug}/stages`, { stages: LADDER }), 200);
  });
  after(() => w.server.stop());

  const uat = async (version: string) => stageOf(await getRelease(w.admin, version), 'uat');
  const journeysAt = async (version: string, stage = 'sit') => {
    const reply = await w.admin.get(`/projects/${w.slug}/releases/${version}/journeys?stage=${stage}`);
    assertStatus(reply, 200);
    return reply.body.stages[0];
  };

  test('requireJourneys is validated, stored, returned, audited and defaults to none', async () => {
    const bad: Array<[string, unknown]> = [
      ['not an array', 'checkout'],
      ['an upper-case name', ['Checkout']],
      ['a name with a slash', ['a/b']],
      ['an empty name', ['']],
      ['a name that is too long', ['a'.repeat(64)]],
      ['a number', [7]],
      ['a duplicate', ['checkout', 'checkout']],
      ['more than 50', Array.from({ length: 51 }, (_, i) => `journey-${i}`)],
    ];
    for (const [what, requireJourneys] of bad)
      assert.equal(
        (await w.admin.put(`/projects/${w.slug}/stages`, { stages: [{ name: 'sit', requireJourneys }] })).status,
        400,
        what,
      );
    const fifty = Array.from({ length: 50 }, (_, i) => `journey-${i}`);
    assertStatus(
      await w.admin.put(`/projects/${w.slug}/stages`, { stages: [{ name: 'sit', requireJourneys: fifty }] }),
      200,
    );
    // Nobody but a project admin sets it.
    assert.equal(
      (await qa.client.put(`/projects/${w.slug}/stages`, { stages: [{ name: 'sit', requireJourneys: ['checkout'] }] }))
        .status,
      403,
    );

    // A ladder row from before M5 has none; a new one defaults to none.
    await w.server.sql.query(
      `UPDATE stage_ladders SET stages = '[{"name":"sit","signOff":{"required":0,"roles":[]},"requireCriteria":true}]'::jsonb`,
    );
    const legacy = await w.admin.get(`/projects/${w.slug}/stages`);
    assert.deepEqual(legacy.body.stages, [
      { name: 'sit', signOff: { required: 0, roles: [] }, requireCriteria: true, requireJourneys: [] },
    ]);
    const put = await w.admin.put(`/projects/${w.slug}/stages`, { stages: LADDER });
    assertStatus(put, 200);
    assert.deepEqual(
      put.body.stages.map((s: any) => [s.name, s.requireJourneys]),
      [
        ['sit', ['checkout']],
        ['uat', []],
        ['production', []],
      ],
    );
    const audit = (await w.admin.get(`/projects/${w.slug}/audit?limit=10`)).body.items.find(
      (e: any) => e.action === 'stages.updated',
    );
    assert.deepEqual(audit.details.new[0].requireJourneys, ['checkout']);
    assert.deepEqual(audit.details.new[1].requireJourneys, []);
  });

  test('missing, partial, other-commit, other-digest, other-stage and digestless evidence never counts: the stage keeps waiting', async () => {
    const s = await release(w, runner);
    assert.equal((await uat(s.version)).state, 'waiting');
    assert.ok(
      (await uat(s.version)).reasons.includes('checkout has no journey run of the release commit at sit'),
      'missing evidence is waiting, with its reason',
    );
    const refusal = await qa.client.post(`/projects/${w.slug}/releases/${s.version}/promotions`, { to: 'uat' });
    assert.equal(refusal.status, 409);
    assert.ok(refusal.body.reasons.includes('checkout has no journey run of the release commit at sit'));

    const attempts: Array<[string, () => Promise<unknown>, RegExp]> = [
      [
        'another commit on the very same digests',
        () => runJourney(w, runner, s, block(s), 'pass', { commit: commitOf(900) }),
        /has no journey run of the release commit/,
      ],
      [
        'the release commit at another stage',
        () => runJourney(w, runner, s, block(s), 'pass', { stage: 'uat' }),
        /has no journey run of the release commit/,
      ],
      [
        'a member on another digest',
        () => runJourney(w, runner, s, withMember(block(s), 'payments', { digest: digest('payments-old') })),
        new RegExp(`checkout at sit ran payments on ${digest('payments-old')} not the release's ${s.d.payments}`),
      ],
      [
        'a member on a digest of another release service',
        () => runJourney(w, runner, s, withMember(block(s), 'orders', { digest: s.d.payments })),
        new RegExp(`ran orders on ${s.d.payments} not the release's ${s.d.orders}`),
      ],
      [
        'a partial run: a member of the release without a digest',
        () => runJourney(w, runner, s, withMember(block(s), 'orders', { digest: null })),
        /checkout at sit is partial: orders ran without a build digest/,
      ],
      [
        'a partial run: an external member without a digest',
        () => runJourney(w, runner, s, withMember(block(s), 'fraud', { digest: null })),
        /checkout at sit is partial: fraud ran without a build digest/,
      ],
      [
        'a sealed run whose external member has no digest (not partial, but a member without one)',
        () =>
          runJourney(w, runner, s, {
            ...block(s, { env: 'local', sealed: true }),
            members: [
              { name: 'orders', service: 'orders', image: 'img-orders', digest: s.d.orders },
              { name: 'payments', service: 'payments', image: 'img-payments', digest: s.d.payments },
              { name: 'fraud', service: null, image: 'img-fraud', digest: null },
            ],
          }),
        /checkout at sit ran fraud without a build digest/,
      ],
      [
        'a sealed run of local builds',
        () =>
          runJourney(w, runner, s, {
            ...block(s, { env: 'local', sealed: true }),
            members: block(s).members.map((m) => ({
              ...m,
              image: `img-${m.name}`,
              digest: m.service === null ? FRAUD : null,
            })),
          }),
        /ran orders without a build digest, not the release's/,
      ],
      [
        'a run whose journey is another name',
        () => runJourney(w, runner, s, block(s, { name: 'refunds' })),
        /has no journey run of the release commit/,
      ],
    ];
    for (const [what, attempt, reason] of attempts) {
      await attempt();
      const status = await uat(s.version);
      assert.equal(status.state, 'waiting', what);
      if (!/another commit|another stage|another name/.test(what))
        assert.match(status.reasons.join('\n'), reason, what);
      const view = await journeysAt(s.version);
      assert.equal(view.met, false, what);
      assert.equal(view.journeys.find((j: any) => j.journey === 'checkout').run, null, what);
      assert.equal(
        (await qa.client.post(`/projects/${w.slug}/releases/${s.version}/promotions`, { to: 'uat' })).status,
        409,
        what,
      );
    }
    // Everything above left the release exactly where it was: nothing was promoted.
    assert.equal(stageOf(await getRelease(w.admin, s.version), 'uat').state, 'waiting');
  });

  test('a partial run never counts, whatever its outcome (the CLI reports a passed partial run as attention)', async () => {
    const s = await release(w, runner);
    const partial = withMember(block(s), 'orders', { digest: null });
    for (const [claim, word] of [
      ['attention', 'needs-approval'],
      ['passed', 'pass'],
    ] as const) {
      const pushed = await pushJourney(w, runner, partial, word, { commit: s.commit, claim });
      assertStatus(pushed.reply, 200);
      const stored = (await w.server.sql.query('SELECT outcome FROM runs WHERE id = $1', [pushed.reply.body.runId]))
        .rows[0];
      assert.equal(stored.outcome, claim);
      assert.notEqual((await uat(s.version)).state, 'eligible', claim);
      const view = await journeysAt(s.version);
      assert.equal(view.met, false, claim);
      assert.equal(view.journeys[0].run, null, claim);
    }
    // A failed partial run does not block either: it is not evidence of this release's digests (it waits).
    await pushJourney(w, runner, partial, 'fail', { commit: s.commit });
    assert.equal((await uat(s.version)).state, 'waiting');
  });

  test('a run that left steps out is partial and never counts, even when its manifest claims passed', async () => {
    const s = await release(w, runner);
    for (const extra of [{ complete: false }, { complete: undefined }]) {
      const pushed = await pushJourney(w, runner, block(s), 'pass', {
        commit: s.commit,
        claim: 'passed',
        files: [verdictFile(block(s), 'pass', extra)],
      });
      assertStatus(pushed.reply, 200);
      const stored = (
        await w.server.sql.query('SELECT partial FROM run_journeys WHERE run_id = $1', [pushed.reply.body.runId])
      ).rows[0];
      assert.equal(stored.partial, true);
      assert.notEqual((await uat(s.version)).state, 'eligible');
      const view = await journeysAt(s.version);
      assert.equal(view.met, false);
      assert.equal(view.journeys[0].run, null);
      assert.match(view.journeys[0].reasons.join('\n'), /checkout at sit is partial: it left gate steps out/);
    }
  });

  test('a counting passing run makes the stage eligible, and the promotion freezes it as evidence', async () => {
    const s = await release(w, runner);
    const runId = await runJourney(w, runner, s, block(s));
    const status = await uat(s.version);
    assert.equal(status.state, 'eligible');
    assert.deepEqual(status.reasons, []);

    const view = await journeysAt(s.version);
    assert.equal(view.met, true);
    assert.deepEqual(view.required, ['checkout']);
    assert.deepEqual(view.reasons, []);
    assert.equal(view.journeys.length, 1);
    assert.equal(view.journeys[0].required, true);
    assert.equal(view.journeys[0].run.runId, runId);
    assert.equal(view.journeys[0].run.commitSha, s.commit);
    assert.equal(view.journeys[0].run.outcome, 'passed');
    assert.deepEqual(view.journeys[0].run.members, block(s).members);
    assert.deepEqual(view.journeys[0].reasons, []);

    const promoted = await qa.client.post(`/projects/${w.slug}/releases/${s.version}/promotions`, { to: 'uat' });
    assertStatus(promoted, 201);
    assert.ok(promoted.body.evidence.runIds.includes(runId), 'the journey run is part of what the promotion froze');
  });

  test('the newest counting run decides: a failure blocks, and a later pass lifts it', async () => {
    const s = await release(w, runner);
    await runJourney(w, runner, s, block(s));
    assert.equal((await uat(s.version)).state, 'eligible');
    const failed = await runJourney(w, runner, s, block(s), 'fail');
    let status = await uat(s.version);
    assert.equal(status.state, 'blocked', 'a failed counting run of a required journey blocks, not just waits');
    assert.ok(status.reasons.includes('checkout failed at sit'));
    let view = await journeysAt(s.version);
    assert.equal(view.met, false);
    assert.equal(view.journeys[0].run.runId, failed);
    assert.equal(view.journeys[0].run.outcome, 'failed');
    const refusal = await qa.client.post(`/projects/${w.slug}/releases/${s.version}/promotions`, { to: 'uat' });
    assert.equal(refusal.status, 409);
    assert.ok(refusal.body.reasons.includes('checkout failed at sit'));

    // A newer failing run that does not count (partial) neither blocks nor lifts: the failure still stands.
    await runJourney(w, runner, s, withMember(block(s), 'orders', { digest: null }), 'pass');
    assert.equal((await uat(s.version)).state, 'blocked');
    await runJourney(w, runner, s, block(s));
    status = await uat(s.version);
    assert.equal(status.state, 'eligible');
    view = await journeysAt(s.version);
    assert.equal(view.met, true);
  });

  test("a manifest that claims a pass can never outvote the signed verdict's fail", async () => {
    const s = await release(w, runner);
    const b = block(s);
    // The manifest says passed; the signed verdict.json says fail.
    const lying = await pushJourney(w, runner, b, 'fail', { commit: s.commit, claim: 'passed' });
    assertStatus(lying.reply, 200);
    const run = (await w.server.sql.query('SELECT outcome FROM runs WHERE id = $1', [lying.reply.body.runId])).rows[0];
    assert.equal(run.outcome, 'failed');
    assert.equal((await uat(s.version)).state, 'blocked');
    // A verdict that is not a pass at all (needs attention) keeps it waiting, never eligible.
    const t = await release(w, runner);
    const unsure = await pushJourney(w, runner, block(t), 'needs-approval', { commit: t.commit, claim: 'passed' });
    assertStatus(unsure.reply, 200);
    const state = await uat(t.version);
    assert.notEqual(state.state, 'eligible');
    assert.notEqual((await journeysAt(t.version)).met, true);
  });

  test('a sign-off does not stand in for a journey: both are needed', async () => {
    assertStatus(
      await w.admin.put(`/projects/${w.slug}/stages`, {
        stages: [
          { name: 'sit', signOff: { required: 1, roles: ['qa_lead'] }, requireJourneys: ['checkout'] },
          { name: 'uat', signOff: { required: 0, roles: [] } },
        ],
      }),
      200,
    );
    const s = await release(w, runner);
    assertStatus(
      await qa.client.post(`/projects/${w.slug}/releases/${s.version}/signoffs`, { stage: 'sit', decision: 'approve' }),
      201,
    );
    assert.equal((await uat(s.version)).state, 'waiting');
    await runJourney(w, runner, s, block(s));
    assert.equal((await uat(s.version)).state, 'eligible');
    assertStatus(await w.admin.put(`/projects/${w.slug}/stages`, { stages: LADDER }), 200);
  });

  test('a stage with requireJourneys and requireCriteria needs both, and either one failing blocks', async () => {
    assertStatus(
      await w.admin.put(`/projects/${w.slug}/stages`, {
        stages: [
          { name: 'sit', signOff: { required: 0, roles: [] }, requireCriteria: true, requireJourneys: ['checkout'] },
          { name: 'uat', signOff: { required: 0, roles: [] } },
        ],
      }),
      200,
    );
    const gate = async (s: Scenario, service: 'orders' | 'payments', outcome: 'passed' | 'failed' = 'passed') => {
      const c = criteriaDoc(service, s.commit, outcome);
      const files = boundFiles(c, {}, outcome === 'passed' ? 'pass' : 'fail');
      const m = manifest(w.slug, files, {
        service,
        stage: 'sit',
        commit: { sha: s.commit, branch: 'main', dirty: false },
        build: { digest: s.d[service] },
        outcome: outcome === 'passed' ? 'passed' : 'failed',
        verdict: outcome === 'passed' ? 'pass' : 'fail',
      });
      const anon = new Client(w.server.url);
      assertStatus(await anon.pushBundle(signManifest(m, runner), runner), 201);
      for (const f of files)
        assertStatus(
          await anon.request('PUT', `/bundles/${m.id}/blobs/${sha256(f.bytes)}`, {
            body: f.bytes,
            headers: { 'content-type': 'application/octet-stream' },
          }),
          204,
        );
      assertStatus(await anon.post(`/bundles/${m.id}/complete`), 200);
    };

    // Criteria proven, journey missing: waiting, and only the journey is named.
    const a = await release(w, runner);
    await gate(a, 'orders');
    await gate(a, 'payments');
    let status = await uat(a.version);
    assert.equal(status.state, 'waiting');
    assert.deepEqual(status.reasons, ['checkout has no journey run of the release commit at sit']);
    // Journey proven, criteria missing: waiting on the criteria.
    const b = await release(w, runner);
    await runJourney(w, runner, b, block(b));
    status = await uat(b.version);
    assert.equal(status.state, 'waiting');
    assert.match(status.reasons.join('\n'), /orders has no gate run of the release commit/);
    assert.doesNotMatch(status.reasons.join('\n'), /checkout/);
    // Both proven: eligible.
    await gate(b, 'orders');
    await gate(b, 'payments');
    assert.equal((await uat(b.version)).state, 'eligible');
    assertStatus(await qa.client.post(`/projects/${w.slug}/releases/${b.version}/promotions`, { to: 'uat' }), 201);
    // Criteria failed, journey passed: blocked on the criteria. Journey failed, criteria passed: blocked on it.
    const c = await release(w, runner);
    await runJourney(w, runner, c, block(c));
    await gate(c, 'orders', 'failed');
    await gate(c, 'payments');
    status = await uat(c.version);
    assert.equal(status.state, 'blocked');
    assert.match(status.reasons.join('\n'), /CHECKOUT-AC1 failed at sit/);
    const d = await release(w, runner);
    await gate(d, 'orders');
    await gate(d, 'payments');
    await runJourney(w, runner, d, block(d), 'fail');
    status = await uat(d.version);
    assert.equal(status.state, 'blocked');
    assert.deepEqual(status.reasons, ['checkout failed at sit']);
    const both = await release(w, runner);
    await gate(both, 'orders', 'failed');
    await runJourney(w, runner, both, block(both), 'fail');
    status = await uat(both.version);
    assert.equal(status.state, 'blocked');
    assert.ok(status.reasons.includes('checkout failed at sit'));
    assert.ok(status.reasons.some((r: string) => /CHECKOUT-AC1 failed/.test(r)));
    assertStatus(await w.admin.put(`/projects/${w.slug}/stages`, { stages: LADDER }), 200);
  });

  test('the release view: stages reached, other journeys that ran, validation, 404 and 409', async () => {
    const s = await release(w, runner);
    // A journey the stage does not require ran there and failed: shown, never blocking.
    const refunds = block(s, { name: 'refunds' });
    const refundsRun = await runJourney(w, runner, s, refunds, 'fail');
    await runJourney(w, runner, s, block(s));
    assert.equal((await uat(s.version)).state, 'eligible', 'a journey that is not required never blocks');

    const all = await w.admin.get(`/projects/${w.slug}/releases/${s.version}/journeys`);
    assertStatus(all, 200);
    assert.equal(all.body.version, s.version);
    assert.deepEqual(
      all.body.stages.map((x: any) => x.stage),
      ['sit'],
      'only the stages the release has reached',
    );
    const sit = all.body.stages[0];
    assert.deepEqual(
      sit.journeys.map((j: any) => [j.journey, j.required, j.run?.runId === refundsRun ? 'refunds-run' : 'a-run']),
      [
        ['checkout', true, 'a-run'],
        ['refunds', false, 'refunds-run'],
      ],
    );
    assert.equal(sit.met, true);
    assert.deepEqual(sit.journeys[1].reasons, ['refunds failed at sit']);

    // Once promoted, uat is reached; it requires nothing, so it is met, and lists nothing that ran elsewhere.
    assertStatus(await qa.client.post(`/projects/${w.slug}/releases/${s.version}/promotions`, { to: 'uat' }), 201);
    const reached = await w.admin.get(`/projects/${w.slug}/releases/${s.version}/journeys`);
    assert.deepEqual(
      reached.body.stages.map((x: any) => [x.stage, x.met, x.required, x.journeys.length]),
      [
        ['sit', true, ['checkout'], 2],
        ['uat', true, [], 0],
      ],
    );
    // An explicit stage works before the release reaches it; a stage requiring nothing is met.
    const prod = await journeysAt(s.version, 'production');
    assert.deepEqual(
      [prod.stage, prod.met, prod.required, prod.journeys, prod.reasons],
      ['production', true, [], [], []],
    );

    // Runs of another commit never appear for this release, not even listed.
    const other = await release(w, runner);
    await runJourney(w, runner, other, block(other, { name: 'ledger-sync' }));
    assert.deepEqual(
      (await journeysAt(s.version)).journeys.map((j: any) => j.journey),
      ['checkout', 'refunds'],
    );

    const base = `/projects/${w.slug}/releases/${s.version}/journeys`;
    assert.equal((await w.admin.get(`${base}?stage=BAD`)).status, 400);
    assert.equal((await w.admin.get(`${base}?stage=nowhere`)).status, 400);
    assert.equal((await w.admin.get(`/projects/${w.slug}/releases/9.9.9/journeys`)).status, 404);
    assert.equal((await w.admin.get(`/projects/${w.slug}/releases/bad%20version/journeys`)).status, 404);
    assert.equal((await outsider.client.get(base)).status, 404);
    assert.equal((await new Client(w.server.url).get(base)).status, 401);
    // 409 without a ladder: a project that has none.
    assertStatus(await w.admin.post('/projects', { slug: 'bare', name: 'Bare' }), 201);
    assert.equal((await w.admin.get('/projects/bare/releases/1.0.0/journeys')).status, 409);
  });

  test('a read token reads the release journeys for its own project only', async () => {
    const s = await release(w, runner);
    assertStatus(await w.admin.post('/projects', { slug: 'other', name: 'Other' }), 201);
    const created = await w.admin.post(`/projects/${w.slug}/tokens`, { name: 'journeys reader', expiresInDays: 30 });
    assertStatus(created, 201);
    const hdr = { authorization: `Bearer ${created.body.token as string}` };
    const asToken = new Client(w.server.url);
    assertStatus(await asToken.get(`/projects/${w.slug}/releases/${s.version}/journeys`, hdr), 200);
    assertStatus(await asToken.get(`/projects/${w.slug}/releases/${s.version}/journeys?stage=sit`, hdr), 200);
    assert.equal((await asToken.get(`/projects/other/releases/${s.version}/journeys`, hdr)).status, 403);
    assert.equal(
      (await asToken.request('POST', `/projects/${w.slug}/releases/${s.version}/journeys`, { json: {}, headers: hdr }))
        .status,
      403,
    );
    assertStatus(await w.admin.del(`/projects/${w.slug}/tokens/${created.body.id}`), 204);
    assert.equal((await asToken.get(`/projects/${w.slug}/releases/${s.version}/journeys`, hdr)).status, 401);
  });
});

describe('journey rules, as pure functions', () => {
  const builds = [
    { service: 'orders', digest: digest('o') },
    { service: 'payments', digest: digest('p') },
  ];
  const run = (over: Partial<JourneyRunJson> = {}, id = 'r1'): JourneyRunJson => ({
    journey: 'checkout',
    runId: id,
    commitSha: commitOf(1),
    env: 'sit',
    sealed: false,
    verdict: 'pass',
    outcome: 'passed',
    partial: false,
    at: '2026-12-06T09:00:00.000Z',
    members: [
      { name: 'orders', service: 'orders', image: null, digest: digest('o') },
      { name: 'payments', service: 'payments', image: null, digest: digest('p') },
      { name: 'fraud', service: null, image: null, digest: FRAUD },
    ],
    edges: [],
    notRun: [],
    ...over,
  });
  const by = (...runs: JourneyRunJson[]) => new Map([['checkout', runs]]);

  test('whyNotCounted names the member, the digest it ran on and the release digest', () => {
    assert.deepEqual(whyNotCounted(run(), 'sit', builds), []);
    const other = run({
      members: [
        { name: 'orders', service: 'orders', image: null, digest: digest('o') },
        { name: 'payments', service: 'payments', image: null, digest: digest('p-old') },
      ],
    });
    assert.deepEqual(whyNotCounted(other, 'sit', builds), [
      `checkout at sit ran payments on ${digest('p-old')} not the release's ${digest('p')}`,
    ]);
    // A member outside the release's services need only carry a digest.
    assert.deepEqual(whyNotCounted(run(), 'sit', [builds[0]]), []);
    assert.deepEqual(
      whyNotCounted(run({ members: [{ name: 'fraud', service: null, image: 'x', digest: null }] }), 'sit', builds),
      ['checkout at sit ran fraud without a build digest'],
    );
  });

  test('evaluateStageJourneys: missing and partial wait, failed blocks, passed meets, not-required never changes met', () => {
    const none = evaluateStageJourneys('sit', ['checkout'], builds, new Map());
    assert.equal(none.met, false);
    assert.equal(none.blocked, false);
    assert.deepEqual(none.reasons, ['checkout has no journey run of the release commit at sit']);

    const partial = evaluateStageJourneys('sit', ['checkout'], builds, by(run({ partial: true })));
    assert.equal(partial.met, false);
    assert.equal(partial.blocked, false);
    assert.equal(partial.journeys[0].run, null);

    const failed = evaluateStageJourneys('sit', ['checkout'], builds, by(run({ outcome: 'failed', verdict: 'fail' })));
    assert.equal(failed.met, false);
    assert.equal(failed.blocked, true);
    assert.deepEqual(failed.reasons, ['checkout failed at sit']);

    const attention = evaluateStageJourneys(
      'sit',
      ['checkout'],
      builds,
      by(run({ outcome: 'attention', verdict: 'needs-approval' })),
    );
    assert.equal(attention.met, false);
    assert.equal(attention.blocked, false);

    const ok = evaluateStageJourneys('sit', ['checkout'], builds, by(run()));
    assert.equal(ok.met, true);
    assert.deepEqual(ok.runIds, ['r1']);

    // Newest first: the newest counting run decides; a newer one that does not count is skipped.
    const newerPartial = run({ partial: true }, 'r2');
    assert.equal(evaluateStageJourneys('sit', ['checkout'], builds, by(newerPartial, run())).met, true);
    const newerFailed = run({ outcome: 'failed', verdict: 'fail' }, 'r3');
    assert.equal(evaluateStageJourneys('sit', ['checkout'], builds, by(newerFailed, run())).blocked, true);

    // Nothing required: met whatever ran; the journeys that ran are listed.
    const free = evaluateStageJourneys('sit', [], builds, by(run({ outcome: 'failed', verdict: 'fail' })));
    assert.equal(free.met, true);
    assert.equal(free.blocked, false);
    assert.deepEqual(
      free.journeys.map((j) => [j.journey, j.required]),
      [['checkout', false]],
    );
    assert.deepEqual(evaluateStageJourneys('sit', [], builds, new Map()).journeys, []);
  });
});
