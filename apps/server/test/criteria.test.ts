/**
 * M4: acceptance criteria (docs/criteria.md): pure aggregation rule, bundle 422 checks, storage in run_criteria and
 * run_manual_criteria, project branch view, release stage view with digest and manual-approval binding, stage ladder
 * `requireCriteria` eligibility and promotion refusals, and read tokens.
 */
import assert from 'node:assert/strict';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import {
  CRITERIA_SCHEMA,
  expectedState,
  summarize,
  type CriteriaDocument,
  type CriterionResult,
  type StoryResult,
} from '../../../packages/schema/criteria.ts';
import type { BundleManifest } from '../../../packages/schema/bundle.ts';
import { evaluateManualRunApproval, evaluateStageCriteria } from '../src/criteria.ts';
import {
  assertStatus,
  Client,
  doc,
  enrollRunner,
  manifest,
  push,
  sha256,
  signManifest,
  uploadAndComplete,
  world,
  type FileSpec,
  type Runner,
  type World,
} from './helpers.ts';
import { COMMIT, createRelease, decisionRun, digest, getRelease, releaseBody, stageOf } from './stage-helpers.ts';

type Person = Awaited<ReturnType<World['person']>>;

/** Builds a valid vgate.criteria/1 document for tests. */
function criteriaDoc(options: {
  service?: string;
  commit?: string | null;
  stories?: StoryResult[];
  unknown?: Array<{ id: string; test: string }>;
}): CriteriaDocument {
  const stories: StoryResult[] = options.stories ?? [
    {
      story: 'CHECKOUT',
      title: 'Customers can pay for their cart',
      ticket: 'SHOP-412',
      url: 'https://tracker.example/browse/SHOP-412',
      file: 'regression/orders/criteria/CHECKOUT.yaml',
      criteria: [
        criterion({
          id: 'CHECKOUT-AC1',
          status: 'accepted',
          verifiedBy: 'auto',
          tests: [
            { title: '[CHECKOUT-AC1] paying a cart creates an order', file: 'checkout.spec.ts', outcome: 'passed' },
          ],
        }),
        criterion({
          id: 'CHECKOUT-AC2',
          status: 'accepted',
          verifiedBy: 'manual',
          reason: 'needs a physical card terminal',
          tests: [],
        }),
        criterion({
          id: 'CHECKOUT-AC3',
          status: 'draft',
          verifiedBy: 'auto',
          tests: [],
        }),
        criterion({
          id: 'CHECKOUT-AC4',
          status: 'retired',
          verifiedBy: 'auto',
          tests: [],
        }),
      ],
    },
  ];
  return {
    schema: CRITERIA_SCHEMA,
    service: options.service ?? 'orders',
    commit: options.commit !== undefined ? options.commit : COMMIT,
    startedAt: '2026-12-06T08:00:00.000Z',
    summary: summarize(stories),
    stories,
    unknown: options.unknown ?? [],
  };
}

function criterion(
  input: Partial<CriterionResult> & {
    id: string;
    status?: CriterionResult['status'];
    verifiedBy?: CriterionResult['verifiedBy'];
  },
): CriterionResult {
  const status = input.status ?? 'accepted';
  const verifiedBy = input.verifiedBy ?? 'auto';
  const tests = input.tests ?? [];
  return {
    id: input.id,
    status,
    verifiedBy,
    reason: input.reason ?? (verifiedBy === 'manual' ? 'manual check required' : null),
    given: input.given ?? 'a signed-in customer with 2 items in the cart',
    when: input.when ?? 'the customer pays',
    then: input.then ?? 'an order is created with status paid',
    priority: input.priority ?? 'high',
    state: input.state ?? expectedState(status, verifiedBy, tests),
    tests,
  };
}

/** Builds a valid pair of [verdict.json, criteria.json] files with matching SHA-256 and summary. */
function gateFiles(c: CriteriaDocument, verdictWord = 'pass'): FileSpec[] {
  const cFile = doc('criteria.json', c, CRITERIA_SCHEMA);
  const vFile = doc(
    'verdict.json',
    {
      schema: 'vgate.verdict/1',
      verdict: verdictWord,
      criteria: { sha256: sha256(cFile.bytes), summary: c.summary },
    },
    'vgate.verdict/1',
  );
  return [vFile, cFile];
}

/** Pushes a gate bundle through step 1 (POST /bundles), step 2 (PUT blobs), and returns step 3's reply. */
async function pushUntilComplete(w: World, runner: Runner, files: FileSpec[], overrides: Partial<BundleManifest> = {}) {
  const m = manifest(w.slug, files, {
    service: 'orders',
    commit: { sha: COMMIT, branch: 'main', dirty: false },
    ...overrides,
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

/** Uploads and completes a manual bundle naming criteria ids. */
async function uploadManual(
  w: World,
  uploader: Client,
  options: {
    service?: string;
    stage: string;
    digest?: string;
    criteria?: string[];
    outcome?: 'passed' | 'failed' | 'attention';
  },
): Promise<string> {
  const m = manifest(w.slug, [], {
    kind: 'manual',
    service: options.service ?? 'orders',
    stage: options.stage,
    outcome: options.outcome ?? 'passed',
    verdict: options.outcome ?? 'passed',
    title: `manual check ${options.stage}`,
    ...(options.digest ? { build: { digest: options.digest } } : {}),
    ...(options.criteria ? { criteria: options.criteria } : {}),
  });
  const created = await uploader.post(`/projects/${w.slug}/manual-bundles`, m);
  assertStatus(created, 201);
  return uploadAndComplete(uploader, m, []);
}

describe('criteria pure rules', () => {
  const now = new Date('2026-12-06T09:00:00.000Z');

  test('evaluateManualRunApproval: requires a passed outcome, approve by someone else, and no current rejection', () => {
    const base = {
      runId: 'run-1',
      outcome: 'passed',
      uploaderId: 'user-u',
      uploaderName: 'Eka Engineer',
      receivedAt: now,
      runApproval: 'approved',
      latestDecision: 'approve' as const,
      latestApproverId: 'user-q',
      latestApproverName: 'Rina QA',
      hasCurrentRejection: false,
    };
    assert.deepEqual(evaluateManualRunApproval(base), {
      runId: 'run-1',
      uploadedBy: 'Eka Engineer',
      approved: true,
      approvedBy: 'Rina QA',
      at: now.toISOString(),
    });
    // Self-approval never counts.
    assert.equal(evaluateManualRunApproval({ ...base, latestApproverId: 'user-u' }).approved, false);
    assert.equal(evaluateManualRunApproval({ ...base, latestApproverId: 'user-u' }).approvedBy, null);
    // Current rejection blocks even if latest overall decision is approve.
    assert.equal(evaluateManualRunApproval({ ...base, hasCurrentRejection: true }).approved, false);
    assert.equal(evaluateManualRunApproval({ ...base, hasCurrentRejection: true }).approvedBy, null);
    // Failed manual run never proves a criterion.
    assert.equal(evaluateManualRunApproval({ ...base, outcome: 'failed' }).approved, false);
    assert.equal(evaluateManualRunApproval({ ...base, outcome: 'attention' }).approved, false);
    // Unapproved run never counts.
    assert.equal(
      evaluateManualRunApproval({ ...base, runApproval: 'none', latestDecision: null, latestApproverId: null })
        .approved,
      false,
    );
    // Rejected latest approval never counts.
    assert.equal(
      evaluateManualRunApproval({ ...base, runApproval: 'rejected', latestDecision: 'reject' }).approved,
      false,
    );
  });

  test('evaluateStageCriteria: missing gate run, missing criteria doc, untested, failed, manual and draft/retired', () => {
    const none = () => [];
    const d = digest('orders-v1');

    // Missing gate run -> waiting (not met, not blocked).
    const noGate = evaluateStageCriteria(
      'uat',
      [{ service: 'orders', digest: d, gateRunId: null, hasCriteriaDoc: false, criteria: [] }],
      none,
    );
    assert.equal(noGate.met, false);
    assert.equal(noGate.blocked, false);
    assert.match(noGate.reasons[0], /orders.*no gate run.*uat/);

    // Gate run without criteria document -> waiting (not met, not blocked).
    const noDoc = evaluateStageCriteria(
      'uat',
      [{ service: 'orders', digest: d, gateRunId: 'g1', hasCriteriaDoc: false, criteria: [] }],
      none,
    );
    assert.equal(noDoc.met, false);
    assert.equal(noDoc.blocked, false);
    assert.match(noDoc.reasons[0], /orders.*no acceptance criteria document/);

    // Untested accepted criterion -> waiting.
    const untested = evaluateStageCriteria(
      'uat',
      [
        {
          service: 'orders',
          digest: d,
          gateRunId: 'g1',
          hasCriteriaDoc: true,
          criteria: [{ id: 'CHECKOUT-AC1', status: 'accepted', state: 'untested' }],
        },
      ],
      none,
    );
    assert.equal(untested.met, false);
    assert.equal(untested.blocked, false);
    assert.match(untested.reasons[0], /orders CHECKOUT-AC1 is untested at uat/);

    // Failed accepted criterion -> blocked.
    const failed = evaluateStageCriteria(
      'uat',
      [
        {
          service: 'orders',
          digest: d,
          gateRunId: 'g1',
          hasCriteriaDoc: true,
          criteria: [
            { id: 'CHECKOUT-AC1', status: 'accepted', state: 'failed' },
            { id: 'CHECKOUT-AC2', status: 'accepted', state: 'manual' },
          ],
        },
      ],
      none,
    );
    assert.equal(failed.met, false);
    assert.equal(failed.blocked, true);
    assert.equal(failed.reasons.length, 2);
    assert.match(failed.reasons[0], /orders CHECKOUT-AC1 failed at uat/);
    assert.equal(failed.reasons[1], 'orders CHECKOUT-AC2 (manual) has no approved manual evidence at uat');

    // Manual criterion with unapproved evidence -> still waiting.
    const unapprovedManual = evaluateStageCriteria(
      'uat',
      [
        {
          service: 'orders',
          digest: d,
          gateRunId: 'g1',
          hasCriteriaDoc: true,
          criteria: [{ id: 'CHECKOUT-AC2', status: 'accepted', state: 'manual' }],
        },
      ],
      () => [{ runId: 'm1', uploadedBy: 'Eka', approved: false, approvedBy: null, at: now.toISOString() }],
    );
    assert.equal(unapprovedManual.met, false);
    assert.equal(unapprovedManual.blocked, false);
    assert.equal(unapprovedManual.reasons[0], 'orders CHECKOUT-AC2 (manual) has no approved manual evidence at uat');

    // All accepted passed or approved manual, plus draft/retired -> met.
    const ok = evaluateStageCriteria(
      'uat',
      [
        {
          service: 'orders',
          digest: d,
          gateRunId: 'g1',
          hasCriteriaDoc: true,
          criteria: [
            { id: 'CHECKOUT-AC1', status: 'accepted', state: 'passed' },
            { id: 'CHECKOUT-AC2', status: 'accepted', state: 'manual' },
            { id: 'CHECKOUT-AC3', status: 'draft', state: 'draft' },
            { id: 'CHECKOUT-AC4', status: 'retired', state: 'retired' },
          ],
        },
      ],
      (svc, id) =>
        svc === 'orders' && id === 'CHECKOUT-AC2'
          ? [{ runId: 'm1', uploadedBy: 'Eka', approved: true, approvedBy: 'Rina', at: now.toISOString() }]
          : [],
    );
    assert.equal(ok.met, true);
    assert.equal(ok.blocked, false);
    assert.deepEqual(ok.reasons, []);
    assert.deepEqual(ok.runIds.sort(), ['g1', 'm1']);
  });
});

describe('criteria bundles and storage', () => {
  let w: World;
  let runner: Runner;
  let engineer: Person;

  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
    engineer = await w.person('engineer');
  });
  after(() => w.server.stop());

  test('422 when criteria document is in a non-gate bundle (runner or manual, declared or smuggled)', async () => {
    const c = criteriaDoc({});
    const files = gateFiles(c);
    // Decision bundle carrying criteria.json -> 422 at create.
    const dec = await pushUntilComplete(w, runner, files, { kind: 'decision', verdict: 'merge' });
    assert.equal(dec.step, 'create');
    assert.equal(dec.reply.status, 422);
    assert.match(dec.reply.body.details.join(' '), /only allowed in a gate or journey bundle/);

    // Guard bundle carrying criteria.json -> 422 at create.
    const grd = await pushUntilComplete(w, runner, [doc('criteria.json', c, CRITERIA_SCHEMA)], {
      kind: 'guard',
      verdict: 'auto',
    });
    assert.equal(grd.step, 'create');
    assert.equal(grd.reply.status, 422);

    // Manual bundle carrying criteria.json -> 422 at create.
    const cFile = doc('criteria.json', c, CRITERIA_SCHEMA);
    const man = manifest(w.slug, [cFile], { kind: 'manual', outcome: 'passed', verdict: 'passed' });
    const manReply = await engineer.client.post(`/projects/${w.slug}/manual-bundles`, man);
    assert.equal(manReply.status, 422);

    // Non-gate bundle smuggling a vgate.criteria/1 body under another declared schema -> 422 at complete.
    const smuggled = await pushUntilComplete(w, runner, [doc('notes.json', c, 'vgate.other/1')], {
      kind: 'other',
      verdict: 'ok',
    });
    assert.equal(smuggled.step, 'complete');
    assert.equal(smuggled.reply.status, 422);
    assert.match(smuggled.reply.body.message, /only allowed in a gate or journey bundle/);
  });

  test('422 on hash mismatch, summary mismatch, service/commit mismatch, forged state, and missing half of binding', async () => {
    const c = criteriaDoc({});
    const cFile = doc('criteria.json', c, CRITERIA_SCHEMA);
    const runsBefore = (await w.server.sql.query('SELECT count(*)::int AS n FROM runs')).rows[0].n;

    // 1. Hash mismatch between verdict.criteria.sha256 and criteria.json bytes.
    const badHash = await pushUntilComplete(w, runner, [
      doc('verdict.json', {
        schema: 'vgate.verdict/1',
        verdict: 'pass',
        criteria: { sha256: '0'.repeat(64), summary: c.summary },
      }),
      cFile,
    ]);
    assert.equal(badHash.step, 'complete');
    assert.equal(badHash.reply.status, 422);
    assert.match(badHash.reply.body.message, /SHA-256/);

    // 2. Summary mismatch between verdict.criteria.summary and criteria.json summary.
    const badSummary = await pushUntilComplete(w, runner, [
      doc('verdict.json', {
        schema: 'vgate.verdict/1',
        verdict: 'pass',
        criteria: { sha256: sha256(cFile.bytes), summary: { ...c.summary, passed: 99 } },
      }),
      cFile,
    ]);
    assert.equal(badSummary.step, 'complete');
    assert.equal(badSummary.reply.status, 422);
    assert.match(badSummary.reply.body.message, /summary/);

    // 3. Service mismatch (criteria.service != manifest.service).
    const badService = await pushUntilComplete(w, runner, gateFiles(c), { service: 'payments' });
    assert.equal(badService.step, 'complete');
    assert.equal(badService.reply.status, 422);
    assert.match(badService.reply.body.message, /service/);

    // 4. Commit mismatch, short commit prefix, and null commit.
    const wrongCommit = await pushUntilComplete(w, runner, gateFiles(c), {
      commit: { sha: 'deadbeef'.repeat(5), branch: 'main', dirty: false },
    });
    assert.equal(wrongCommit.reply.status, 422);
    const shortCommit = await pushUntilComplete(w, runner, gateFiles(c), {
      commit: { sha: COMMIT.slice(0, 12), branch: 'main', dirty: false },
    });
    assert.equal(shortCommit.reply.status, 422);
    const nullCommit = await pushUntilComplete(w, runner, gateFiles(criteriaDoc({ commit: null })), {
      commit: { sha: null, branch: 'main', dirty: false },
    });
    assert.equal(nullCommit.reply.status, 422);

    // 5. Forged state: skipped test claimed as passed, empty tests claimed as passed, typo'd tag.
    const skippedForged = structuredClone(c);
    skippedForged.stories[0].criteria[0].tests[0].outcome = 'skipped';
    assert.equal((await pushUntilComplete(w, runner, gateFiles(skippedForged))).reply.status, 422);

    const emptyForged = structuredClone(c);
    emptyForged.stories[0].criteria[0].tests = [];
    assert.equal((await pushUntilComplete(w, runner, gateFiles(emptyForged))).reply.status, 422);

    const typoTag = structuredClone(c);
    typoTag.stories[0].criteria[0].tests[0].title = '[CHECKOUT-AC10] paying a cart creates an order';
    assert.equal((await pushUntilComplete(w, runner, gateFiles(typoTag))).reply.status, 422);

    // 6. Verdict has criteria binding, but no criteria.json document in the bundle.
    const missingDoc = await pushUntilComplete(w, runner, [
      doc('verdict.json', {
        schema: 'vgate.verdict/1',
        verdict: 'pass',
        criteria: { sha256: sha256(cFile.bytes), summary: c.summary },
      }),
    ]);
    assert.equal(missingDoc.reply.status, 422);
    assert.match(missingDoc.reply.body.message, /carries no vgate\.criteria\/1/);

    // 7. criteria.json present, but verdict.json lacks `criteria` (or no verdict.json at all).
    const missingBinding = await pushUntilComplete(w, runner, [
      doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' }),
      cFile,
    ]);
    assert.equal(missingBinding.reply.status, 422);
    assert.match(missingBinding.reply.body.message, /does not bind/);

    const noVerdict = await pushUntilComplete(w, runner, [cFile]);
    assert.equal(noVerdict.reply.status, 422);

    // 8. Manifest `criteria` field on a non-manual bundle -> 422 (validateManifest).
    const gateWithManualIds = manifest(w.slug, [], { kind: 'gate', criteria: ['CHECKOUT-AC2'] });
    const gateRes = await new Client(w.server.url).pushBundle(signManifest(gateWithManualIds, runner), runner);
    assert.equal(gateRes.status, 422);

    // None of those rejected bundles became runs.
    const runsAfter = (await w.server.sql.query('SELECT count(*)::int AS n FROM runs')).rows[0].n;
    assert.equal(runsAfter, runsBefore);
  });

  test('happy path stores run_criteria rows, large (>256 KiB) criteria docs work, and manual bundles store run_manual_criteria', async () => {
    const c = criteriaDoc({});
    const res = await pushUntilComplete(w, runner, gateFiles(c));
    assert.equal(res.step, 'complete');
    assertStatus(res.reply, 200);
    const runId = res.reply.body.runId as string;

    const stored = await w.server.sql.query('SELECT * FROM run_criteria WHERE run_id = $1 ORDER BY criterion_id', [
      runId,
    ]);
    assert.equal(stored.rows.length, 4);
    assert.deepEqual(
      stored.rows.map((r) => [r.service, r.story, r.criterion_id, r.status, r.verified_by, r.state]),
      [
        ['orders', 'CHECKOUT', 'CHECKOUT-AC1', 'accepted', 'auto', 'passed'],
        ['orders', 'CHECKOUT', 'CHECKOUT-AC2', 'accepted', 'manual', 'manual'],
        ['orders', 'CHECKOUT', 'CHECKOUT-AC3', 'draft', 'auto', 'draft'],
        ['orders', 'CHECKOUT', 'CHECKOUT-AC4', 'retired', 'auto', 'retired'],
      ],
    );
    assert.equal(stored.rows[0].ticket, 'SHOP-412');
    assert.equal(stored.rows[0].url, 'https://tracker.example/browse/SHOP-412');
    assert.equal(stored.rows[0].priority, 'high');
    assert.equal(stored.rows[1].reason, 'needs a physical card terminal');
    assert.equal((stored.rows[0].tests as unknown[]).length, 1);

    // Large criteria.json (> 256 KiB): truncated in run_files.parsed, yet validated, indexed, and readable via API.
    const bigCriteria = Array.from({ length: 180 }, (_, i) =>
      criterion({
        id: `NOTES-AC${i + 1}`,
        given: `a customer opens note ${i + 1} `.padEnd(600, 'x'),
        when: `the customer saves note ${i + 1} `.padEnd(600, 'y'),
        then: `note ${i + 1} is persisted `.padEnd(600, 'z'),
        tests: [{ title: `[NOTES-AC${i + 1}] saves note ${i + 1}`, file: 'notes.spec.ts', outcome: 'passed' }],
      }),
    );
    const bigDoc = criteriaDoc({
      service: 'notes',
      stories: [
        {
          story: 'NOTES',
          title: 'Customer notes',
          ticket: null,
          url: null,
          file: 'regression/notes/criteria/NOTES.yaml',
          criteria: bigCriteria,
        },
      ],
    });
    const bigFiles = gateFiles(bigDoc);
    assert.ok(bigFiles[1].bytes.length > 256 * 1024, 'fixture exceeds 256 KiB inlineBytes');
    const bigRes = await pushUntilComplete(w, runner, bigFiles, {
      service: 'notes',
      commit: { sha: COMMIT, branch: 'large-branch', dirty: false },
    });
    assertStatus(bigRes.reply, 200);
    const rf = (
      await w.server.sql.query(`SELECT parsed, document_truncated FROM run_files WHERE run_id = $1 AND schema = $2`, [
        bigRes.reply.body.runId,
        CRITERIA_SCHEMA,
      ])
    ).rows[0];
    assert.equal(rf.document_truncated, true);
    assert.equal(rf.parsed, null);
    const bigRowCount = (
      await w.server.sql.query('SELECT count(*)::int AS n FROM run_criteria WHERE run_id = $1', [
        bigRes.reply.body.runId,
      ])
    ).rows[0].n;
    assert.equal(bigRowCount, 180);
    const bigView = await w.admin.get('/projects/shop/criteria?branch=large-branch&service=notes');
    assertStatus(bigView, 200);
    assert.equal(bigView.body.services.length, 1);
    assert.equal(bigView.body.services[0].summary.passed, 180);
    assert.equal(bigView.body.services[0].stories[0].criteria.length, 180);

    // Manual bundle naming criteria stores run_manual_criteria rows.
    const manualRunId = await uploadManual(w, engineer.client, {
      service: 'orders',
      stage: 'uat',
      digest: digest('orders-m'),
      criteria: ['CHECKOUT-AC2'],
    });
    const mc = await w.server.sql.query('SELECT criterion_id FROM run_manual_criteria WHERE run_id = $1', [
      manualRunId,
    ]);
    assert.deepEqual(
      mc.rows.map((r) => r.criterion_id),
      ['CHECKOUT-AC2'],
    );
  });
});

describe('project criteria view', () => {
  let w: World;
  let runner: Runner;
  let outsider: Person;
  let iadmin: Person;

  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
    outsider = await w.person(null);
    iadmin = await w.person(null, { instanceAdmin: true });
  });
  after(() => w.server.stop());

  test('picks newest gate run per service on the branch, handles services without criteria, filters and validates params', async () => {
    // Older gate run on main for orders: AC1 failed.
    const failedDoc = criteriaDoc({
      service: 'orders',
      stories: [
        {
          story: 'CHECKOUT',
          title: 'Customers can pay for their cart',
          ticket: 'SHOP-412',
          url: null,
          file: 'regression/orders/criteria/CHECKOUT.yaml',
          criteria: [
            criterion({
              id: 'CHECKOUT-AC1',
              tests: [{ title: '[CHECKOUT-AC1] pays', file: 'checkout.spec.ts', outcome: 'failed' }],
            }),
          ],
        },
      ],
    });
    const oldOrders = await pushUntilComplete(w, runner, gateFiles(failedDoc, 'fail'), {
      service: 'orders',
      outcome: 'failed',
      verdict: 'fail',
      commit: { sha: COMMIT, branch: 'main', dirty: false },
    });
    assertStatus(oldOrders.reply, 200);

    // Newer gate run on main for orders: AC1 passed + AC2 manual.
    const passDoc = criteriaDoc({ service: 'orders' });
    const newOrders = await pushUntilComplete(w, runner, gateFiles(passDoc), {
      service: 'orders',
      commit: { sha: COMMIT, branch: 'main', dirty: false },
      build: { digest: digest('orders-main') },
    });
    assertStatus(newOrders.reply, 200);

    // A newer decision run on main for orders must NOT supersede the gate run.
    await push(w, runner, [], {
      kind: 'decision',
      service: 'orders',
      stage: 'pr',
      outcome: 'passed',
      verdict: 'merge',
      commit: { sha: COMMIT, branch: 'main', dirty: false },
    });

    // Another branch for orders: must not pollute main.
    const branchDoc = criteriaDoc({
      service: 'orders',
      stories: [
        {
          story: 'CHECKOUT',
          title: 'Cart',
          ticket: null,
          url: null,
          file: 'regression/orders/criteria/CHECKOUT.yaml',
          criteria: [criterion({ id: 'CHECKOUT-AC1', tests: [] })],
        },
      ],
    });
    const branchRun = await pushUntilComplete(w, runner, gateFiles(branchDoc, 'fail'), {
      service: 'orders',
      outcome: 'failed',
      verdict: 'fail',
      commit: { sha: COMMIT, branch: 'feature/cart', dirty: false },
    });
    assertStatus(branchRun.reply, 200);

    // Payments: older gate run had criteria, newest gate run on main has NO criteria.json -> must show stories empty!
    const oldPayDoc = criteriaDoc({
      service: 'payments',
      stories: [
        {
          story: 'PAY',
          title: 'Payments',
          ticket: null,
          url: null,
          file: 'regression/payments/criteria/PAY.yaml',
          criteria: [
            criterion({
              id: 'PAY-AC1',
              tests: [{ title: '[PAY-AC1] charges card', file: 'pay.spec.ts', outcome: 'passed' }],
            }),
          ],
        },
      ],
    });
    assertStatus((await pushUntilComplete(w, runner, gateFiles(oldPayDoc), { service: 'payments' })).reply, 200);
    const noCriteriaPay = await push(w, runner, [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' })], {
      kind: 'gate',
      service: 'payments',
      commit: { sha: COMMIT, branch: 'main', dirty: false },
    });

    // Default branch is main.
    const main = await w.admin.get('/projects/shop/criteria');
    assertStatus(main, 200);
    assert.equal(main.body.branch, 'main');
    assert.deepEqual(
      main.body.services.map((s: any) => s.service),
      ['orders', 'payments'],
    );
    const ordersView = main.body.services[0];
    assert.equal(ordersView.runId, newOrders.reply.body.runId);
    assert.equal(ordersView.commitSha, COMMIT);
    assert.equal(ordersView.digest, digest('orders-main'));
    assert.equal(ordersView.summary.passed, 1);
    assert.equal(ordersView.summary.manual, 1);
    assert.equal(ordersView.stories[0].criteria[1].manualEvidence, undefined);

    const paymentsView = main.body.services[1];
    assert.equal(paymentsView.runId, noCriteriaPay.runId);
    assert.deepEqual(paymentsView.stories, []);
    assert.equal(paymentsView.summary.accepted, 0);
    assert.deepEqual(main.body.totals, passDoc.summary);

    // Filter by service.
    const onlyOrders = await w.admin.get('/projects/shop/criteria?service=orders');
    assertStatus(onlyOrders, 200);
    assert.equal(onlyOrders.body.services.length, 1);
    assert.equal(onlyOrders.body.services[0].service, 'orders');

    // Service with no gate run on the branch is omitted.
    const missingSvc = await w.admin.get('/projects/shop/criteria?service=notes');
    assertStatus(missingSvc, 200);
    assert.deepEqual(missingSvc.body.services, []);
    assert.equal(missingSvc.body.totals.accepted, 0);

    // Feature branch shows untested state from that branch.
    const feat = await w.admin.get('/projects/shop/criteria?branch=feature/cart');
    assertStatus(feat, 200);
    assert.equal(feat.body.branch, 'feature/cart');
    assert.equal(feat.body.services.length, 1);
    assert.equal(feat.body.services[0].summary.untested, 1);

    // Validation and access control.
    assert.equal((await w.admin.get('/projects/shop/criteria?branch=')).status, 400);
    assert.equal((await w.admin.get('/projects/shop/criteria?service=BAD_SVC')).status, 400);
    assert.equal((await outsider.client.get('/projects/shop/criteria')).status, 404);
    assert.equal((await iadmin.client.get('/projects/shop/criteria')).status, 403);
    assert.equal((await new Client(w.server.url).get('/projects/shop/criteria')).status, 401);
  });
});

describe('release criteria, manual approvals, requireCriteria eligibility and read tokens', () => {
  let w: World;
  let runner: Runner;
  let qa: Person;
  let stakeholder: Person;
  let engineer: Person;
  let outsider: Person;

  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
    qa = await w.person('qa_lead');
    stakeholder = await w.person('stakeholder');
    engineer = await w.person('engineer');
    outsider = await w.person(null);
  });
  after(() => w.server.stop());

  test('409 without ladder; requireCriteria validated, defaulted on old rows, and audited', async () => {
    assert.equal((await w.admin.get('/projects/shop/releases/1.0.0/criteria')).status, 409);

    // Invalid requireCriteria -> 400.
    assert.equal(
      (await w.admin.put('/projects/shop/stages', { stages: [{ name: 'sit', requireCriteria: 'yes' }] })).status,
      400,
    );

    // Simulate a legacy stage_ladders row without requireCriteria -> GET normalizes to false.
    await w.server.sql.query(
      `INSERT INTO stage_ladders (project_id, stages)
       SELECT id, '[{"name":"sit","signOff":{"required":0,"roles":[]}}]'::jsonb FROM projects WHERE slug = 'shop'`,
    );
    const legacy = await w.admin.get('/projects/shop/stages');
    assertStatus(legacy, 200);
    assert.deepEqual(legacy.body.stages, [
      { name: 'sit', signOff: { required: 0, roles: [] }, requireCriteria: false, requireJourneys: [] },
    ]);

    // Set ladder with requireCriteria: true on sit, false on uat.
    const ladder = [
      { name: 'sit', signOff: { required: 1, roles: ['qa_lead', 'admin'] }, requireCriteria: true },
      { name: 'uat', signOff: { required: 0, roles: [] }, requireCriteria: false },
      { name: 'production', signOff: { required: 0, roles: [] } },
    ];
    const put = await w.admin.put('/projects/shop/stages', { stages: ladder });
    assertStatus(put, 200);
    assert.deepEqual(
      put.body.stages.map((s: any) => [s.name, s.requireCriteria]),
      [
        ['sit', true],
        ['uat', false],
        ['production', false],
      ],
    );
    const audit = (await w.admin.get('/projects/shop/audit?limit=10')).body.items.find(
      (e: any) => e.action === 'stages.updated',
    );
    assert.equal(audit.details.new[0].requireCriteria, true);
    assert.equal(audit.details.new[2].requireCriteria, false);
  });

  test('release criteria digest/stage scoping, manual approvals/rejections, eligibility states and promotion 409 reasons', async () => {
    const ordersDigest = digest('orders-1.0.0');
    const paymentsDigest = digest('payments-1.0.0');
    assertStatus(
      await createRelease(w, runner, releaseBody('1.0.0', { orders: ordersDigest, payments: paymentsDigest })),
      201,
    );

    // Passing decisions and sign-off at sit — everything except criteria is clear!
    await decisionRun(w, runner, { service: 'orders', stage: 'sit', digest: ordersDigest });
    await decisionRun(w, runner, { service: 'payments', stage: 'sit', digest: paymentsDigest });
    assertStatus(
      await qa.client.post('/projects/shop/releases/1.0.0/signoffs', { stage: 'sit', decision: 'approve' }),
      201,
    );

    // Noise that must NEVER count for sit on ordersDigest:
    // 1) Gate run on another digest.
    assertStatus(
      (
        await pushUntilComplete(w, runner, gateFiles(criteriaDoc({ service: 'orders' })), {
          service: 'orders',
          stage: 'sit',
          build: { digest: digest('orders-other-build') },
        })
      ).reply,
      200,
    );
    // 2) Gate run on another stage (uat).
    assertStatus(
      (
        await pushUntilComplete(w, runner, gateFiles(criteriaDoc({ service: 'orders' })), {
          service: 'orders',
          stage: 'uat',
          build: { digest: ordersDigest },
        })
      ).reply,
      200,
    );
    // 3) Gate run WITHOUT a build digest.
    assertStatus(
      (
        await pushUntilComplete(w, runner, gateFiles(criteriaDoc({ service: 'orders' })), {
          service: 'orders',
          stage: 'sit',
        })
      ).reply,
      200,
    );

    // Release is still WAITING for uat because no qualifying gate run exists at sit!
    let rel = await getRelease(w.admin, '1.0.0');
    assert.equal(stageOf(rel, 'uat').state, 'waiting');
    assert.ok(stageOf(rel, 'uat').reasons.some((r: string) => /orders has no gate run/.test(r)));
    assert.ok(stageOf(rel, 'uat').reasons.some((r: string) => /payments has no gate run/.test(r)));
    let promo = await qa.client.post('/projects/shop/releases/1.0.0/promotions', { to: 'uat' });
    assert.equal(promo.status, 409);
    assert.ok(promo.body.reasons.some((r: string) => /orders has no gate run/.test(r)));

    // Release criteria view shows only reached stage [sit], with runId null and met: false.
    let rc = await w.admin.get('/projects/shop/releases/1.0.0/criteria');
    assertStatus(rc, 200);
    assert.equal(rc.body.version, '1.0.0');
    assert.deepEqual(
      rc.body.stages.map((s: any) => s.stage),
      ['sit'],
    );
    assert.equal(rc.body.stages[0].required, true);
    assert.equal(rc.body.stages[0].met, false);
    assert.equal(rc.body.stages[0].services[0].runId, null);

    // Explicit ?stage=uat works even before reaching uat, and shows required: false, met: false (payments missing).
    const uatOnly = await w.admin.get('/projects/shop/releases/1.0.0/criteria?stage=uat');
    assertStatus(uatOnly, 200);
    assert.equal(uatOnly.body.stages.length, 1);
    assert.equal(uatOnly.body.stages[0].stage, 'uat');
    assert.equal(uatOnly.body.stages[0].required, false);
    assert.equal(uatOnly.body.stages[0].met, false);

    // Validation & 404 on release criteria endpoint.
    assert.equal((await w.admin.get('/projects/shop/releases/1.0.0/criteria?stage=BAD')).status, 400);
    assert.equal((await w.admin.get('/projects/shop/releases/1.0.0/criteria?stage=unknown')).status, 400);
    assert.equal((await w.admin.get('/projects/shop/releases/9.9.9/criteria')).status, 404);
    assert.equal((await outsider.client.get('/projects/shop/releases/1.0.0/criteria')).status, 404);

    // Gate run for payments at sit on paymentsDigest WITHOUT criteria.json -> still waiting!
    await push(w, runner, [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' })], {
      kind: 'gate',
      service: 'payments',
      stage: 'sit',
      commit: { sha: COMMIT, branch: 'main', dirty: false },
      build: { digest: paymentsDigest },
    });
    rel = await getRelease(w.admin, '1.0.0');
    assert.equal(stageOf(rel, 'uat').state, 'waiting');
    assert.ok(
      stageOf(rel, 'uat').reasons.some((r: string) =>
        /payments gate run at sit has no acceptance criteria document/.test(r),
      ),
    );

    // Now give payments a passing criteria gate run at sit.
    const payDoc = criteriaDoc({
      service: 'payments',
      stories: [
        {
          story: 'PAY',
          title: 'Payments',
          ticket: null,
          url: null,
          file: 'regression/payments/criteria/PAY.yaml',
          criteria: [
            criterion({
              id: 'PAY-AC1',
              tests: [{ title: '[PAY-AC1] settles card', file: 'pay.spec.ts', outcome: 'passed' }],
            }),
          ],
        },
      ],
    });
    const payGate = await pushUntilComplete(w, runner, gateFiles(payDoc), {
      service: 'payments',
      stage: 'sit',
      build: { digest: paymentsDigest },
    });
    assertStatus(payGate.reply, 200);

    // Give orders a gate run with a FAILED criterion -> uat becomes BLOCKED!
    const failedOrdersDoc = criteriaDoc({
      service: 'orders',
      stories: [
        {
          story: 'CHECKOUT',
          title: 'Checkout',
          ticket: 'SHOP-412',
          url: null,
          file: 'regression/orders/criteria/CHECKOUT.yaml',
          criteria: [
            criterion({
              id: 'CHECKOUT-AC1',
              tests: [{ title: '[CHECKOUT-AC1] pays', file: 'checkout.spec.ts', outcome: 'failed' }],
            }),
          ],
        },
      ],
    });
    assertStatus(
      (
        await pushUntilComplete(w, runner, gateFiles(failedOrdersDoc, 'fail'), {
          service: 'orders',
          stage: 'sit',
          outcome: 'failed',
          verdict: 'fail',
          build: { digest: ordersDigest },
        })
      ).reply,
      200,
    );
    rel = await getRelease(w.admin, '1.0.0');
    assert.equal(stageOf(rel, 'uat').state, 'blocked');
    assert.ok(stageOf(rel, 'uat').reasons.includes('orders CHECKOUT-AC1 failed at sit'));
    promo = await qa.client.post('/projects/shop/releases/1.0.0/promotions', { to: 'uat' });
    assert.equal(promo.status, 409);
    assert.ok(promo.body.reasons.includes('orders CHECKOUT-AC1 failed at sit'));

    // Give orders a newer gate run with AC1 untested -> uat becomes WAITING.
    const untestedOrdersDoc = criteriaDoc({
      service: 'orders',
      stories: [
        {
          story: 'CHECKOUT',
          title: 'Checkout',
          ticket: 'SHOP-412',
          url: null,
          file: 'regression/orders/criteria/CHECKOUT.yaml',
          criteria: [criterion({ id: 'CHECKOUT-AC1', tests: [] })],
        },
      ],
    });
    assertStatus(
      (
        await pushUntilComplete(w, runner, gateFiles(untestedOrdersDoc, 'fail'), {
          service: 'orders',
          stage: 'sit',
          outcome: 'failed',
          verdict: 'fail',
          build: { digest: ordersDigest },
        })
      ).reply,
      200,
    );
    rel = await getRelease(w.admin, '1.0.0');
    assert.equal(stageOf(rel, 'uat').state, 'waiting');
    assert.ok(stageOf(rel, 'uat').reasons.includes('orders CHECKOUT-AC1 is untested at sit'));

    // Give orders a newer gate run with AC1 passed + AC2 manual (draft/retired ignored).
    const ordersGate = await pushUntilComplete(w, runner, gateFiles(criteriaDoc({ service: 'orders' })), {
      service: 'orders',
      stage: 'sit',
      build: { digest: ordersDigest },
    });
    assertStatus(ordersGate.reply, 200);
    rel = await getRelease(w.admin, '1.0.0');
    assert.equal(stageOf(rel, 'uat').state, 'waiting');
    assert.deepEqual(stageOf(rel, 'uat').reasons, [
      'orders CHECKOUT-AC2 (manual) has no approved manual evidence at sit',
    ]);

    // Noise manual runs that must NEVER prove CHECKOUT-AC2 at sit on ordersDigest:
    // - Wrong digest
    const wrongDigestManual = await uploadManual(w, engineer.client, {
      service: 'orders',
      stage: 'sit',
      digest: digest('wrong'),
      criteria: ['CHECKOUT-AC2'],
    });
    assertStatus(await qa.client.post(`/runs/${wrongDigestManual}/approvals`, { decision: 'approve' }), 201);
    // - Wrong stage
    const wrongStageManual = await uploadManual(w, engineer.client, {
      service: 'orders',
      stage: 'uat',
      digest: ordersDigest,
      criteria: ['CHECKOUT-AC2'],
    });
    assertStatus(await qa.client.post(`/runs/${wrongStageManual}/approvals`, { decision: 'approve' }), 201);
    // - Failed manual run even if approved
    const failedManual = await uploadManual(w, engineer.client, {
      service: 'orders',
      stage: 'sit',
      digest: ordersDigest,
      outcome: 'failed',
      criteria: ['CHECKOUT-AC2'],
    });
    assertStatus(await qa.client.post(`/runs/${failedManual}/approvals`, { decision: 'approve' }), 201);

    rel = await getRelease(w.admin, '1.0.0');
    assert.equal(stageOf(rel, 'uat').state, 'waiting');

    // Real manual run by engineer on sit + ordersDigest naming CHECKOUT-AC2.
    const manualRunId = await uploadManual(w, engineer.client, {
      service: 'orders',
      stage: 'sit',
      digest: ordersDigest,
      criteria: ['CHECKOUT-AC2'],
    });
    // Unapproved: still waiting!
    rel = await getRelease(w.admin, '1.0.0');
    assert.equal(stageOf(rel, 'uat').state, 'waiting');
    // Uploader cannot self-approve (403).
    assertStatus(await engineer.client.post(`/runs/${manualRunId}/approvals`, { decision: 'approve' }), 403);

    // QA approves -> now eligible!
    assertStatus(await qa.client.post(`/runs/${manualRunId}/approvals`, { decision: 'approve' }), 201);
    rc = await w.admin.get('/projects/shop/releases/1.0.0/criteria');
    assertStatus(rc, 200);
    assert.equal(rc.body.stages[0].met, true);
    assert.deepEqual(rc.body.stages[0].reasons, []);
    const ac1 = rc.body.stages[0].services[0].stories[0].criteria[0];
    const ac2 = rc.body.stages[0].services[0].stories[0].criteria[1];
    assert.equal(ac1.manualEvidence, undefined);
    const manualEv = ac2.manualEvidence.find((m: any) => m.runId === manualRunId);
    assert.equal(manualEv.approved, true);
    assert.ok(manualEv.approvedBy);

    // Stakeholder rejects -> rejection blocks!
    assertStatus(
      await stakeholder.client.post(`/runs/${manualRunId}/approvals`, { decision: 'reject', comment: 'blurry photo' }),
      201,
    );
    rel = await getRelease(w.admin, '1.0.0');
    assert.equal(stageOf(rel, 'uat').state, 'waiting');
    assert.equal((await qa.client.post('/projects/shop/releases/1.0.0/promotions', { to: 'uat' })).status, 409);

    // QA approving again does NOT override stakeholder's standing rejection.
    assertStatus(await qa.client.post(`/runs/${manualRunId}/approvals`, { decision: 'approve' }), 201);
    rel = await getRelease(w.admin, '1.0.0');
    assert.equal(stageOf(rel, 'uat').state, 'waiting');

    // Stakeholder lifts rejection by approving -> eligible again!
    assertStatus(await stakeholder.client.post(`/runs/${manualRunId}/approvals`, { decision: 'approve' }), 201);
    rel = await getRelease(w.admin, '1.0.0');
    assert.equal(stageOf(rel, 'uat').state, 'eligible');
    assert.deepEqual(stageOf(rel, 'uat').reasons, []);

    // Promote to uat succeeds and freezes gate + manual run ids in evidence!
    const promoted = await qa.client.post('/projects/shop/releases/1.0.0/promotions', { to: 'uat' });
    assertStatus(promoted, 201);
    assert.ok(promoted.body.evidence.runIds.includes(ordersGate.reply.body.runId));
    assert.ok(promoted.body.evidence.runIds.includes(payGate.reply.body.runId));
    assert.ok(promoted.body.evidence.runIds.includes(manualRunId));

    // Release criteria without stage now includes both reached stages [sit, uat].
    rc = await w.admin.get('/projects/shop/releases/1.0.0/criteria');
    assertStatus(rc, 200);
    assert.deepEqual(
      rc.body.stages.map((s: any) => s.stage),
      ['sit', 'uat'],
    );

    // All project member roles can read both criteria endpoints.
    for (const who of [qa, stakeholder, engineer]) {
      assertStatus(await who.client.get('/projects/shop/criteria'), 200);
      assertStatus(await who.client.get('/projects/shop/releases/1.0.0/criteria'), 200);
    }

    // Leaving uat (requireCriteria: false) to production needs only decisions, NOT gate criteria!
    await decisionRun(w, runner, { service: 'orders', stage: 'uat', digest: ordersDigest });
    await decisionRun(w, runner, { service: 'payments', stage: 'uat', digest: paymentsDigest });
    rel = await getRelease(w.admin, '1.0.0');
    assert.equal(stageOf(rel, 'production').state, 'eligible');
    assertStatus(await qa.client.post('/projects/shop/releases/1.0.0/promotions', { to: 'production' }), 201);
  });

  test('read token can GET both criteria endpoints for its own project, and nothing else new', async () => {
    assertStatus(await w.admin.post('/projects', { slug: 'other', name: 'Other' }), 201);
    const created = await w.admin.post('/projects/shop/tokens', { name: 'criteria reader', expiresInDays: 30 });
    assertStatus(created, 201);
    const token = created.body.token as string;
    const asToken = new Client(w.server.url);
    const hdr = { authorization: `Bearer ${token}` };

    assertStatus(await asToken.get('/projects/shop/criteria', hdr), 200);
    assertStatus(await asToken.get('/projects/shop/releases/1.0.0/criteria', hdr), 200);
    assertStatus(await asToken.get('/projects/shop/releases/1.0.0/criteria?stage=sit', hdr), 200);

    // Another project or non-GET -> 403.
    assert.equal((await asToken.get('/projects/other/criteria', hdr)).status, 403);
    assert.equal((await asToken.get('/projects/other/releases/1.0.0/criteria', hdr)).status, 403);
    assert.equal((await asToken.request('POST', '/projects/shop/criteria', { json: {}, headers: hdr })).status, 403);
    assert.equal(
      (await asToken.request('POST', '/projects/shop/releases/1.0.0/criteria', { json: {}, headers: hdr })).status,
      403,
    );

    // Revoked token -> 401.
    assertStatus(await w.admin.del(`/projects/shop/tokens/${created.body.id}`), 204);
    assert.equal((await asToken.get('/projects/shop/criteria', hdr)).status, 401);
    assert.equal((await asToken.get('/projects/shop/releases/1.0.0/criteria', hdr)).status, 401);
  });
});
