import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { readProject } from '../framework/project.ts';
import { CRITERIA_SCHEMA, type CriteriaDocument } from '../packages/schema/criteria.ts';
import { clearTestResults, gate, readCriteriaBinding, render, summarise, type Verdict } from './gate.ts';
import { EXIT } from './output.ts';
import { currentRuntime } from './runtime.ts';

const scratch = mkdtempSync(join(tmpdir(), 'vgate-gate-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

function makeCriteriaDoc(overrides: Partial<CriteriaDocument> = {}): CriteriaDocument {
  return {
    schema: CRITERIA_SCHEMA,
    service: 'orders',
    commit: null,
    startedAt: '2026-12-06T08:00:00.000Z',
    summary: { accepted: 2, passed: 1, failed: 0, untested: 0, manual: 1, draft: 0, retired: 0 },
    stories: [
      {
        story: 'CHECKOUT',
        title: 'Checkout',
        ticket: null,
        url: null,
        file: 'services/orders/criteria/CHECKOUT.yaml',
        criteria: [
          {
            id: 'CHECKOUT-AC1',
            status: 'accepted',
            verifiedBy: 'auto',
            reason: null,
            given: 'a cart',
            when: 'pays',
            then: 'order created',
            priority: null,
            state: 'passed',
            tests: [{ title: '[CHECKOUT-AC1] pays', file: 'checkout.spec.ts', outcome: 'passed' }],
          },
          {
            id: 'CHECKOUT-AC2',
            status: 'accepted',
            verifiedBy: 'manual',
            reason: '3DS device',
            given: 'a 3DS card',
            when: 'approves',
            then: 'paid',
            priority: null,
            state: 'manual',
            tests: [],
          },
        ],
      },
    ],
    unknown: [],
    ...overrides,
  };
}

describe('gate', () => {
  it('leaves no earlier verdict behind when it stops before running a step', async () => {
    writeFileSync(join(scratch, 'vgate.yaml'), 'servicesDir: services\n');
    mkdirSync(join(scratch, 'reports'), { recursive: true });
    const verdict = join(scratch, 'reports', 'verdict.json');
    writeFileSync(verdict, JSON.stringify({ schema: 'vgate.verdict/1', service: 'svc', verdict: 'pass' }));

    // No service.yaml: nothing can be verified.
    const result = await gate(readProject(scratch), currentRuntime(), { service: 'svc', env: 'local', live: false });
    assert.equal(result.exitCode, EXIT.notReady);
    assert.equal(existsSync(verdict), false, 'a stale passing verdict.json survived a gate that verified nothing');
  });
});

describe("gate: an earlier run's screenshots are not this run's evidence", () => {
  it('clears test-results when the run includes the test step, and only then', () => {
    const reports = join(scratch, 'clear-reports');
    const shot = join(reports, 'test-results', 'api', 'old-test-chromium', 'test-finished-1.png');
    const plant = () => {
      mkdirSync(join(shot, '..'), { recursive: true });
      writeFileSync(shot, 'old');
    };
    plant();
    clearTestResults(reports, ['typecheck', 'lint']);
    assert.ok(existsSync(shot), 'a run without the test step leaves them');
    clearTestResults(reports, ['selftest', 'test', 'coverage']);
    assert.ok(!existsSync(join(reports, 'test-results')), 'a run with the test step clears them');
    clearTestResults(join(scratch, 'no-reports-yet'), ['test']);
  });
});

describe('gate: acceptance criteria binding, summary, rendering and --steps coverage without test', () => {
  it('binds exact bytes sha256 and summary when fresh and valid, and ignores stale/wrong-service/invalid files', () => {
    const reports = join(scratch, 'binding-reports');
    const file = join(reports, 'coverage', 'criteria.json');
    mkdirSync(dirname(file), { recursive: true });
    const doc = makeCriteriaDoc();
    const raw = `${JSON.stringify(doc, null, 2)}\n`;
    writeFileSync(file, raw);
    const expectedSha = createHash('sha256').update(Buffer.from(raw, 'utf8')).digest('hex');

    const binding = readCriteriaBinding(reports, 'orders', Date.now() - 5_000);
    assert.deepEqual(binding, { sha256: expectedSha, summary: doc.summary });

    // Wrong service -> ignored
    assert.equal(readCriteriaBinding(reports, 'other', Date.now() - 5_000), undefined);

    // Stale file older than run start -> ignored
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
    assert.equal(readCriteriaBinding(reports, 'orders', Date.now() - 5_000), undefined);

    // Forged state (fails validateCriteriaDocument) -> ignored
    const forged = structuredClone(doc);
    forged.stories[0].criteria[0].tests = [];
    writeFileSync(file, JSON.stringify(forged));
    assert.equal(readCriteriaBinding(reports, 'orders', Date.now() - 5_000), undefined);
  });

  it('includes criteria passed/accepted in summarise() and CRITERION / CRITERIA FILE lines in render()', () => {
    const baseVerdict: Verdict = {
      schema: 'vgate.verdict/1',
      service: 'orders',
      environment: 'local',
      verdict: 'fail',
      complete: true,
      startedAt: '2026-12-06T08:00:00.000Z',
      durationMs: 1200,
      expectations: {},
      steps: [{ name: 'coverage', status: 'fail', exitCode: 1, durationMs: 400, log: 'reports/gate/coverage.log' }],
      coverage: {
        covered: 1,
        demanded: 1,
        excluded: 0,
        percent: 100,
        gaps: [],
        undocumented: [],
        untested: [],
        criteriaProblems: ['criteria/BAD.yaml: then is required'],
        criteriaFailures: ['criterion CHECKOUT-AC1 has no passing test'],
      },
      criteria: {
        sha256: 'a'.repeat(64),
        summary: { accepted: 12, passed: 10, failed: 0, untested: 1, manual: 1, draft: 3, retired: 0 },
      },
      sandbox: { kind: 'script', sealed: false, outbound: [] },
      evidence: {},
    };
    assert.match(summarise(baseVerdict), /criteria 10\/12/);
    const lines = render(baseVerdict);
    assert.ok(lines.includes('CRITERIA FILE  criteria/BAD.yaml: then is required'));
    assert.ok(lines.includes('CRITERION  criterion CHECKOUT-AC1 has no passing test'));
  });

  it('a gate run with --steps coverage (excluding test) leaves accepted auto criteria untested and binds criteria.json', async () => {
    const root = join(scratch, 'partial-gate');
    const write = (rel: string, text: string) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    write('vgate.yaml', 'servicesDir: services\n');
    write(
      'services/orders/service.yaml',
      stringify({
        name: 'orders',
        spec: 'openapi.yaml',
        environments: { local: { baseUrl: 'http://127.0.0.1:9', users: { clerk: { token: 't' } } } },
      }),
    );
    write(
      'services/orders/openapi.yaml',
      stringify({
        openapi: '3.1.0',
        info: { title: 'orders', version: '1' },
        paths: { '/orders': { get: { responses: { '200': { description: 'ok' } } } } },
      }),
    );
    write(
      'services/orders/criteria/CHECKOUT.yaml',
      `story: CHECKOUT\ntitle: Checkout\ncriteria:\n  - id: CHECKOUT-AC1\n    status: accepted\n    given: cart\n    when: pays\n    then: order created\n`,
    );
    // Pre-existing passing JUnit report and observed calls from an earlier run.
    write(
      'reports/observed/1-w0.jsonl',
      `${JSON.stringify({ method: 'GET', path: '/orders', status: 200, code: null, test: 'ok' })}\n`,
    );
    write(
      'reports/junit/playwright-api.xml',
      '<testsuites><testsuite><testcase name="[CHECKOUT-AC1] pays" classname="checkout.spec.ts"/></testsuite></testsuites>\n',
    );

    const result = await gate(readProject(root), currentRuntime(), {
      service: 'orders',
      env: 'local',
      steps: ['coverage'],
      live: false,
    });
    assert.equal(result.exitCode, EXIT.failed, `${result.summary}\n${(result.text ?? []).join('\n')}`);
    const verdict = result.data as Verdict;
    assert.equal(verdict.verdict, 'fail');
    assert.equal(verdict.complete, false);
    assert.ok(verdict.criteria, 'verdict.json must bind criteria.json written in this run');
    const criteriaBytes = readFileSync(join(root, 'reports', 'coverage', 'criteria.json'));
    assert.equal(verdict.criteria.sha256, createHash('sha256').update(criteriaBytes).digest('hex'));
    assert.deepEqual(verdict.criteria.summary, {
      accepted: 1,
      passed: 0,
      failed: 0,
      untested: 1,
      manual: 0,
      draft: 0,
      retired: 0,
    });
    assert.match(result.summary, /criteria 0\/1/);
    assert.ok(
      (result.text ?? []).some((line) => line === 'CRITERION  criterion CHECKOUT-AC1 has no passing test'),
      JSON.stringify(result.text),
    );
  });
});
