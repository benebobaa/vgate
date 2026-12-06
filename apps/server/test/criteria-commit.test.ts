/** requireCriteria counts only gate runs of the release's own commit: never another branch's run on the same build. */
import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'bun:test';
import {
  CRITERIA_SCHEMA,
  expectedState,
  summarize,
  type CriteriaDocument,
  type CriterionResult,
  type StoryResult,
} from '../../../packages/schema/criteria.ts';
import type { BundleManifest } from '../../../packages/schema/bundle.ts';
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
import { COMMIT, createRelease, decisionRun, digest, getRelease, releaseBody, stageOf } from './stage-helpers.ts';

const c = (id: string, status: CriterionResult['status'], tests: CriterionResult['tests']): CriterionResult => ({
  id,
  status,
  verifiedBy: 'auto',
  reason: null,
  given: 'g',
  when: 'w',
  then: 't',
  priority: null,
  state: expectedState(status, 'auto', tests),
  tests,
});
const docOf = (commit: string, criteria: CriterionResult[]): CriteriaDocument => {
  const stories: StoryResult[] = [
    {
      story: 'CHECKOUT',
      title: 'Pay',
      ticket: null,
      url: null,
      file: 'services/orders/criteria/CHECKOUT.yaml',
      criteria,
    },
  ];
  return {
    schema: CRITERIA_SCHEMA,
    service: 'orders',
    commit,
    startedAt: '2026-12-06T08:00:00.000Z',
    summary: summarize(stories),
    stories,
    unknown: [],
  };
};
const files = (d: CriteriaDocument): FileSpec[] => {
  const cf = doc('criteria.json', d, CRITERIA_SCHEMA);
  return [
    doc(
      'verdict.json',
      { schema: 'vgate.verdict/1', verdict: 'pass', criteria: { sha256: sha256(cf.bytes), summary: d.summary } },
      'vgate.verdict/1',
    ),
    cf,
  ];
};
async function pushGate(w: World, r: Runner, f: FileSpec[], over: Partial<BundleManifest>) {
  const m = manifest(w.slug, f, over);
  const anon = new Client(w.server.url);
  const created = await anon.pushBundle(signManifest(m, r), r);
  assert.ok(created.status === 201 || created.status === 200, JSON.stringify(created.body));
  for (const x of f) {
    const put = await anon.request('PUT', `/bundles/${m.id}/blobs/${sha256(x.bytes)}`, {
      body: x.bytes,
      headers: { 'content-type': 'application/octet-stream' },
    });
    assertStatus(put, 204);
  }
  return anon.post(`/bundles/${m.id}/complete`);
}

let w: World;
let runner: Runner;
beforeAll(async () => {
  w = await world();
  runner = await enrollRunner(w);
});
afterAll(() => w.server.stop());

test('a gate run from an unmerged branch on the same build never decides requireCriteria for the release', async () => {
  assertStatus(
    await w.admin.put(`/projects/${w.slug}/stages`, {
      stages: [
        { name: 'sit', signOff: { required: 0, roles: [] }, requireCriteria: true },
        { name: 'uat', signOff: { required: 0, roles: [] } },
      ],
    }),
    200,
  );
  const d = digest('orders-2.0.0');
  assertStatus(await createRelease(w, runner, releaseBody('2.0.0', { orders: d })), 201);
  await decisionRun(w, runner, { service: 'orders', stage: 'sit', digest: d });

  const passed = [{ title: '[CHECKOUT-AC1] pays', file: 'a.spec.ts', outcome: 'passed' as const }];
  // main, the release commit: AC2 accepted but untested -> waiting.
  assertStatus(
    await pushGate(
      w,
      runner,
      files(docOf(COMMIT, [c('CHECKOUT-AC1', 'accepted', passed), c('CHECKOUT-AC2', 'accepted', [])])),
      {
        service: 'orders',
        stage: 'sit',
        build: { digest: d },
        commit: { sha: COMMIT, branch: 'main', dirty: false },
      },
    ),
    200,
  );
  const waiting = { state: 'waiting', reasons: ['orders CHECKOUT-AC2 is untested at sit'] };
  let rel = await getRelease(w.admin, '2.0.0', w.slug);
  assert.deepEqual({ state: stageOf(rel, 'uat').state, reasons: stageOf(rel, 'uat').reasons }, waiting);

  // An agent's branch on another commit retired AC2 (the guard said needs-human; nobody merged it). Same digest.
  const other = 'b'.repeat(40);
  assertStatus(
    await pushGate(
      w,
      runner,
      files(docOf(other, [c('CHECKOUT-AC1', 'accepted', passed), c('CHECKOUT-AC2', 'retired', [])])),
      {
        service: 'orders',
        stage: 'sit',
        build: { digest: d },
        commit: { sha: other, branch: 'agent/retire-ac2', dirty: false },
      },
    ),
    200,
  );
  rel = await getRelease(w.admin, '2.0.0', w.slug);
  assert.deepEqual({ state: stageOf(rel, 'uat').state, reasons: stageOf(rel, 'uat').reasons }, waiting);
  // The release view shows the release commit's run, not the newer branch run.
  const view = await w.admin.get(`/projects/${w.slug}/releases/2.0.0/criteria?stage=sit`);
  assertStatus(view, 200);
  const svc = (view.body as { stages: Array<{ met: boolean; services: Array<{ commitSha: string | null }> }> })
    .stages[0];
  assert.equal(svc.met, false);
  assert.equal(svc.services[0].commitSha, COMMIT);
});

test('only the branch run on another commit: no gate run of the release commit, so waiting', async () => {
  const d = digest('orders-2.1.0');
  assertStatus(await createRelease(w, runner, releaseBody('2.1.0', { orders: d })), 201);
  await decisionRun(w, runner, { service: 'orders', stage: 'sit', digest: d });
  const other = 'c'.repeat(40);
  const passed = [{ title: '[CHECKOUT-AC1] pays', file: 'a.spec.ts', outcome: 'passed' as const }];
  assertStatus(
    await pushGate(w, runner, files(docOf(other, [c('CHECKOUT-AC1', 'accepted', passed)])), {
      service: 'orders',
      stage: 'sit',
      build: { digest: d },
      commit: { sha: other, branch: 'feature', dirty: false },
    }),
    200,
  );
  const rel = await getRelease(w.admin, '2.1.0', w.slug);
  assert.equal(stageOf(rel, 'uat').state, 'waiting');
  assert.match(stageOf(rel, 'uat').reasons.join('\n'), /orders has no gate run of the release commit on sha256:/);
});
