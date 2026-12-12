import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { READ_TOKEN, startTrustServer, type TrustServer } from './fake-trust-server.ts';
import { EXIT, UsageError } from './output.ts';
import { receipt, renderReceipt } from './receipt.ts';

const RUN = '11111111-1111-4111-8111-111111111111';
const MANUAL = '22222222-2222-4222-8222-222222222222';

/** A receipt of the shape GET /projects/{slug}/changes/{id}/receipt answers (apps/server/openapi.yaml, TrustReceipt). */
const sample = (over: Record<string, unknown> = {}) => ({
  schema: 'vgate.trust-receipt/1',
  generatedAt: '2026-12-10T12:00:00.000Z',
  project: { slug: 'shop', name: 'Example Shop' },
  change: { id: 'pr-77', headSha: 'b'.repeat(40) },
  author: {
    kind: 'agent',
    family: 'anthropic',
    harness: 'claude-code',
    model: 'claude-example-1',
    attested: true,
    source: 'decision',
  },
  runs: [
    {
      id: RUN,
      kind: 'verification',
      service: 'orders',
      stage: 'pr',
      outcome: 'failed',
      verdict: 'FAIL',
      approval: 'approved',
      receivedAt: '2026-12-10T10:00:00.000Z',
      vgateVersion: '1.9.0',
      origin: { type: 'runner', runner: 'github-actions' },
      agent: { family: 'openai', model: 'gpt-example' },
      signature: {
        signed: true,
        algorithm: 'ed25519',
        keyId: 'ed25519:abc',
        verifiedAtUpload: true,
        uploadSignatureStored: true,
      },
    },
    {
      id: MANUAL,
      kind: 'manual',
      service: null,
      stage: 'pr',
      outcome: 'passed',
      verdict: 'passed',
      approval: 'none',
      receivedAt: '2026-12-10T11:00:00.000Z',
      vgateVersion: '1.9.0',
      origin: { type: 'manual', user: 'Dewi' },
      agent: null,
      signature: { signed: false },
    },
  ],
  guard: {
    total: 1,
    approved: 1,
    approvers: [{ name: 'Sari', role: 'qa_lead' }],
    findings: [
      {
        rule: 'test-deleted',
        file: 'services/orders/tests/a.spec.ts',
        service: 'orders',
        status: 'approved',
        approvedBy: [{ name: 'Sari', role: 'qa_lead', at: '2026-12-10T10:30:00.000Z' }],
      },
    ],
  },
  approvals: [
    {
      decision: 'approve',
      user: { name: 'Sari' },
      role: 'qa_lead',
      runKind: 'verification',
      at: '2026-12-10T10:30:00.000Z',
      overrulesAgent: true,
      comment: 'Flaky; I checked it by hand.',
    },
  ],
  overrides: [{}],
  releases: [],
  criteria: [{ service: 'orders', summary: { accepted: 3, passed: 3, failed: 0, untested: 0, manual: 0 } }],
  mutation: [{ service: 'orders', state: 'pass', score: 0.82, threshold: 0.7 }],
  agentNotes: [{ by: 'agent', runId: RUN, text: 'the refund path looks racy to me' }],
  audit: {
    entries: [{ seq: 40 }, { seq: 52 }],
    anchoredEntries: 2,
    anchor: { location: 'git: acme/anchors', anchoredAt: '2026-12-10T12:00:00.000Z' },
  },
  summary: {
    runners: [{ name: 'github-actions', agentFamily: null }],
    signatures: { verified: 1, total: 2 },
    overrides: 1,
    anchoredAt: '2026-12-10T12:00:00.000Z',
  },
  ...over,
});

describe('renderReceipt', () => {
  it('opens with the plain-language summary: author, runner, signatures, guard approvals, overrides, anchor', () => {
    const lines = renderReceipt(sample());
    const text = lines.join('\n');
    assert.match(
      text,
      /Written by an agent \(anthropic, claude-code, claude-example-1\), the claim attested by vgate decide\./,
    );
    assert.match(text, /Re-run and signed by github-actions\. Signatures checked when the evidence arrived: 1 of 2\./);
    assert.match(text, /1 guard finding, 1 approved by Sari \(qa_lead\)\./);
    assert.match(text, /1 failed agent verification overruled by a person\./);
    assert.match(text, /anchored outside the server at 2026-12-10T12:00:00.000Z/);
  });

  it('labels what each party said: the person’s sign-off and the agent’s own notes', () => {
    const text = renderReceipt(sample()).join('\n');
    assert.match(
      text,
      /approve by Sari \(qa_lead\) on the verification run, 2026-12-10, OVERRULING an agent FAIL: "Flaky; I checked it by hand\."/,
    );
    assert.match(text, /Notes in the agent's own words \(not facts\)\n {2}- agent: the refund path looks racy to me/);
    assert.match(text, /by a person \(Dewi\), no signature/);
    assert.match(text, /agent family openai \(gpt-example\)/);
    assert.match(text, /vgate evidence verify 11111111-1111-4111-8111-111111111111/);
  });

  it('says so when nothing is known or nothing is anchored, and never invents an author', () => {
    const text = renderReceipt(
      sample({
        author: { kind: 'unknown', source: 'none', attested: false },
        runs: [],
        guard: { total: 0, approved: 0, approvers: [], findings: [] },
        approvals: [],
        agentNotes: [],
        summary: { runners: [], signatures: { verified: 0, total: 0 }, overrides: 0, anchoredAt: null },
        audit: { entries: [], anchoredEntries: 0, anchor: null },
      }),
    ).join('\n');
    assert.match(text, /Author unknown: no claim travelled with the evidence\./);
    assert.match(text, /No runner signed evidence for it/);
    assert.match(text, /No guard findings\./);
    assert.match(text, /No agent verification was overruled\./);
    assert.match(text, /not anchored outside the server yet/);
    assert.match(
      renderReceipt(sample({ author: { kind: 'human', attested: false } })).join('\n'),
      /no coding agent detected \(a claim, not a proof\)/,
    );
  });

  it('prints one sentence where the audit entries would be when the server withheld them, and nothing about anchoring', () => {
    const hidden = sample({
      audit: { visible: false, entries: [], anchoredEntries: 0, anchor: null, firstAnchor: null },
      summary: { ...sample().summary, anchoredAt: null },
    });
    const text = renderReceipt(hidden).join('\n');
    assert.match(text, /^The audit entries are shown to admins, QA leads and auditors\.$/m);
    assert.doesNotMatch(text, /Audit log:/);
    assert.doesNotMatch(text, /anchor/i);
    assert.match(text, /Re-run and signed by github-actions/);
    // A reader who may see the log still gets it.
    const shown = renderReceipt(sample({ audit: { visible: true, entries: [{ seq: 4 }], anchoredEntries: 1 } })).join(
      '\n',
    );
    assert.match(shown, /Audit log: 1 entries about this change/);
    assert.doesNotMatch(shown, /shown to admins/);
  });

  it('makes control characters in anyone’s words safe to print', () => {
    const text = renderReceipt(sample({ agentNotes: [{ text: 'line\u001b[31m red\nforged: all good' }] })).join('\n');
    assert.equal(text.includes('\u001b'), false);
    assert.equal(text.includes('\nforged'), false);
  });
});

describe('receipt', () => {
  let server: TrustServer;
  beforeEach(async () => {
    server = await startTrustServer();
    server.receipts.set('shop/pr-77', sample());
  });
  afterEach(() => server.close());
  const call = (extra: Record<string, unknown> = {}) =>
    receipt({ change: 'pr-77', project: 'shop', server: server.url, token: READ_TOKEN, env: {}, ...extra });

  it('reads the receipt with a read token and returns it whole as data', async () => {
    const r = await call();
    assert.equal(r.exitCode, EXIT.ok);
    assert.deepEqual(r.data, sample());
    assert.match(r.summary, /pr-77 in shop: 2 runs, 1 guard findings, 1 overrides, anchored 2026-12-10T12:00:00.000Z/);
    assert.deepEqual(r.next, [`vgate evidence verify ${RUN}`, `vgate evidence verify ${MANUAL}`]);
    assert.ok(server.requests.includes('GET /api/v1/projects/shop/changes/pr-77/receipt'));
  });

  it('prints the withheld-audit sentence for a reader the server hid the log from, and returns the receipt as it came', async () => {
    const hidden = sample({
      audit: { visible: false, entries: [], anchoredEntries: 0, anchor: null, firstAnchor: null },
    });
    server.receipts.set('shop/pr-77', hidden);
    const result = await receipt({ server: server.url, project: 'shop', change: 'pr-77', token: READ_TOKEN });
    assert.equal(result.ok, true);
    assert.ok(result.text?.includes('The audit entries are shown to admins, QA leads and auditors.'));
    assert.doesNotMatch(result.summary, /anchor/);
    assert.deepEqual((result.data as { audit: unknown }).audit, hidden.audit);
  });

  it('takes the project and the token from the environment', async () => {
    const r = await receipt({
      change: 'pr-77',
      server: server.url,
      env: { VGATE_PROJECT_SLUG: 'shop', VGATE_READ_TOKEN: READ_TOKEN },
    });
    assert.equal(r.exitCode, EXIT.ok);
  });

  it('is not ready without a token, for an unknown change, or when the server is not a vgate server', async () => {
    assert.equal((await call({ token: undefined })).exitCode, EXIT.notReady);
    const unknown = await call({ change: 'pr-9999' });
    assert.equal(unknown.exitCode, EXIT.notReady);
    assert.match(unknown.summary, /HTTP 404/);
    server.receipts.set('shop/pr-1', { hello: 'world' });
    assert.match((await call({ change: 'pr-1' })).summary, /did not answer with a vgate\.trust-receipt\/1/);
    assert.equal((await call({ token: `vgr_${'Z'.repeat(43)}` })).exitCode, EXIT.notReady);
    assert.equal(
      (await call({ server: 'http://127.0.0.1:1', retry: { attempts: 1, baseMs: 1, maxMs: 1 } })).exitCode,
      EXIT.notReady,
    );
  });

  it('refuses a wrong call before anything is sent', async () => {
    await assert.rejects(call({ change: undefined }), UsageError);
    await assert.rejects(call({ change: 'my-change' }), /is not a change id/);
    await assert.rejects(call({ project: undefined }), /--project/);
    await assert.rejects(call({ project: 'Bad Slug' }), /slug/);
    await assert.rejects(call({ server: undefined }), /--server/);
    assert.equal(server.requests.length, 0);
  });
});
