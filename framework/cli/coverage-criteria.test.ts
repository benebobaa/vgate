/**
 * Acceptance criteria judging in framework/cli/coverage-report.ts: passed, failed, skipped, absent, typo/unknown id,
 * stale JUnit reports, standalone run without VGATE_RUN_STARTED, VGATE_TESTS_RAN=0, known-failure/test.fail(),
 * invalid criteria files, stale criteria.json cleanup, and the example-orders reference criteria.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { validateCriteriaDocument, type CriteriaDocument } from '../../packages/schema/criteria.ts';
import { criterionTags, readCriteria } from '../criteria.ts';

const repo = resolve(import.meta.dirname, '..', '..');
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const CONTRACT = stringify({
  openapi: '3.1.0',
  info: { title: 'shop', version: '1' },
  paths: { '/orders': { get: { responses: { '200': { description: 'ok' } } } } },
});

const SERVICE = {
  name: 'orders',
  spec: 'openapi.yaml',
  environments: { local: { baseUrl: 'http://127.0.0.1:9', users: { clerk: { token: 't' } } } },
};

const OBSERVED = `${JSON.stringify({ method: 'GET', path: '/orders', status: 200, code: null, test: 'ok' })}\n`;

const STORY = `story: CHECKOUT
title: Customers can pay for their cart
ticket: SHOP-412
url: https://tracker.example/browse/SHOP-412
criteria:
  - id: CHECKOUT-AC1
    status: accepted
    given: a cart with 2 items
    when: the customer pays
    then: an order is created
  - id: CHECKOUT-AC2
    status: accepted
    verifiedBy: manual
    reason: requires physical 3DS device
    given: a card requiring 3DS
    when: the customer approves on phone
    then: payment succeeds
  - id: CHECKOUT-AC3
    status: draft
    given: an expired coupon
    when: applied at checkout
    then: rejected cleanly
  - id: CHECKOUT-AC4
    status: retired
    given: legacy voucher
    when: redeemed
    then: discount applied
`;

function makeProject(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-cov-criteria-'));
  temps.push(root);
  const all: Record<string, string> = {
    'vgate.yaml': 'servicesDir: services\n',
    'services/orders/service.yaml': stringify(SERVICE),
    'services/orders/openapi.yaml': CONTRACT,
    'reports/observed/1-w0.jsonl': OBSERVED,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function runCoverage(root: string, extraEnv: Record<string, string | undefined> = {}, strict = true) {
  const env: NodeJS.ProcessEnv = { ...process.env, VGATE_PROJECT: root, SERVICE: 'orders', TEST_ENV: 'local' };
  delete env.VGATE_RUN_STARTED;
  delete env.VGATE_TESTS_RAN;
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const args = ['--import', 'tsx', join(repo, 'framework', 'cli', 'coverage-report.ts')];
  if (strict) args.push('--strict');
  const run = spawnSync(process.execPath, args, { cwd: repo, encoding: 'utf8', env });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr, out: `${run.stdout}${run.stderr}` };
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

describe('coverage step: acceptance criteria', () => {
  it('writes valid criteria.json, coverage.json and coverage.md and passes strict when accepted auto criteria pass', () => {
    const started = new Date(Date.now() - 2000).toISOString();
    const root = makeProject({
      'services/orders/criteria/CHECKOUT.yaml': STORY,
      'reports/junit/playwright-api.xml': `<testsuites><testsuite name="checkout.spec.ts">
        <testcase name="POST /orders › [CHECKOUT-AC1] paying creates an order" classname="checkout.spec.ts" time="0.1"/>
      </testsuite></testsuites>`,
    });
    const run = runCoverage(root, { VGATE_RUN_STARTED: started });
    assert.equal(run.code, 0, run.out);

    const criteriaPath = join(root, 'reports', 'coverage', 'criteria.json');
    assert.ok(existsSync(criteriaPath));
    const doc = readJson<CriteriaDocument>(criteriaPath);
    assert.deepEqual(validateCriteriaDocument(doc), []);
    assert.equal(doc.schema, 'vgate.criteria/1');
    assert.equal(doc.service, 'orders');
    assert.equal(doc.commit, null);
    assert.equal(doc.startedAt, started);
    assert.deepEqual(doc.summary, { accepted: 2, passed: 1, failed: 0, untested: 0, manual: 1, draft: 1, retired: 1 });
    assert.equal(doc.stories[0].file, 'services/orders/criteria/CHECKOUT.yaml');
    assert.deepEqual(doc.stories[0].criteria[0].tests, [
      { title: 'POST /orders › [CHECKOUT-AC1] paying creates an order', file: 'checkout.spec.ts', outcome: 'passed' },
    ]);

    const cov = readJson<{
      criteria: { summary: CriteriaDocument['summary']; failures: string[]; problems: string[] };
    }>(join(root, 'reports', 'coverage', 'coverage.json'));
    assert.deepEqual(cov.criteria.summary, doc.summary);
    assert.deepEqual(cov.criteria.failures, []);
    assert.deepEqual(cov.criteria.problems, []);

    const md = readFileSync(join(root, 'reports', 'coverage', 'coverage.md'), 'utf8');
    assert.match(md, /## Acceptance criteria/);
    assert.match(md, /`CHECKOUT-AC1`/);
    assert.match(md, /`CHECKOUT-AC2`/);
  });

  it('marks failed, skipped, absent, and known-failure/test.fail() tests properly and fails strict', () => {
    const started = new Date(Date.now() - 2000).toISOString();

    // Failed test -> state failed
    const rFail = makeProject({
      'services/orders/criteria/CHECKOUT.yaml': STORY,
      'reports/junit/playwright-api.xml': `<testsuites><testsuite>
        <testcase name="[CHECKOUT-AC1] fails" classname="checkout.spec.ts"><failure message="boom"/></testcase>
      </testsuite></testsuites>`,
    });
    const outFail = runCoverage(rFail, { VGATE_RUN_STARTED: started });
    assert.equal(outFail.code, 1, outFail.out);
    assert.match(outFail.out, /CRITERION\s+criterion CHECKOUT-AC1 has a failing test/);
    const docFail = readJson<CriteriaDocument>(join(rFail, 'reports/coverage/criteria.json'));
    assert.deepEqual(validateCriteriaDocument(docFail), []);
    assert.equal(docFail.stories[0].criteria[0].state, 'failed');

    // Skipped test -> state untested
    const rSkip = makeProject({
      'services/orders/criteria/CHECKOUT.yaml': STORY,
      'reports/junit/playwright-api.xml': `<testsuites><testsuite>
        <testcase name="[CHECKOUT-AC1] skipped" classname="checkout.spec.ts"><skipped/></testcase>
      </testsuite></testsuites>`,
    });
    const outSkip = runCoverage(rSkip, { VGATE_RUN_STARTED: started });
    assert.equal(outSkip.code, 1, outSkip.out);
    assert.match(outSkip.out, /CRITERION\s+criterion CHECKOUT-AC1 has no passing test/);
    const docSkip = readJson<CriteriaDocument>(join(rSkip, 'reports/coverage/criteria.json'));
    assert.deepEqual(validateCriteriaDocument(docSkip), []);
    assert.equal(docSkip.stories[0].criteria[0].state, 'untested');

    // Absent test -> state untested
    const rAbsent = makeProject({
      'services/orders/criteria/CHECKOUT.yaml': STORY,
      'reports/junit/playwright-api.xml': `<testsuites><testsuite>
        <testcase name="unrelated test" classname="other.spec.ts"/>
      </testsuite></testsuites>`,
    });
    const outAbsent = runCoverage(rAbsent, { VGATE_RUN_STARTED: started });
    assert.equal(outAbsent.code, 1, outAbsent.out);
    assert.equal(
      readJson<CriteriaDocument>(join(rAbsent, 'reports/coverage/criteria.json')).stories[0].criteria[0].state,
      'untested',
    );

    // Known failure / test.fail() (no <failure> element, but <property name="known-failure">) -> NEVER proves criterion
    const rKnown = makeProject({
      'services/orders/criteria/CHECKOUT.yaml': STORY,
      'reports/junit/playwright-api.xml': `<testsuites><testsuite>
        <testcase name="[CHECKOUT-AC1] expected to fail" classname="checkout.spec.ts">
          <properties>
            <property name="known-failure" value="CHECKOUT-AC1 BUG-1 (owner qa, expires 2027-01-01): broken"/>
            <property name="fail" value="known failure BUG-1: broken"/>
          </properties>
        </testcase>
      </testsuite></testsuites>`,
    });
    const outKnown = runCoverage(rKnown, { VGATE_RUN_STARTED: started });
    assert.equal(outKnown.code, 1, outKnown.out);
    const docKnown = readJson<CriteriaDocument>(join(rKnown, 'reports/coverage/criteria.json'));
    assert.deepEqual(validateCriteriaDocument(docKnown), []);
    assert.equal(docKnown.stories[0].criteria[0].state, 'failed');
  });

  it('treats AC10 typo and unknown ids as failures and never lets AC10 prove AC1', () => {
    const started = new Date(Date.now() - 2000).toISOString();
    const root = makeProject({
      'services/orders/criteria/CHECKOUT.yaml': STORY,
      'reports/junit/playwright-api.xml': `<testsuites><testsuite>
        <testcase name="[CHECKOUT-AC10] typo tag" classname="checkout.spec.ts"/>
        <testcase name="[NOPE-AC9] unknown story" classname="checkout.spec.ts"/>
      </testsuite></testsuites>`,
    });
    const run = runCoverage(root, { VGATE_RUN_STARTED: started });
    assert.equal(run.code, 1, run.out);
    const doc = readJson<CriteriaDocument>(join(root, 'reports/coverage/criteria.json'));
    assert.deepEqual(validateCriteriaDocument(doc), []);
    assert.equal(doc.stories[0].criteria[0].state, 'untested');
    assert.deepEqual(doc.unknown, [
      { id: 'CHECKOUT-AC10', test: '[CHECKOUT-AC10] typo tag' },
      { id: 'NOPE-AC9', test: '[NOPE-AC9] unknown story' },
    ]);
    assert.match(run.out, /CHECKOUT-AC1 has no passing test/);
    assert.match(run.out, /\[CHECKOUT-AC10\], which no criteria file declares/);
    assert.match(run.out, /\[NOPE-AC9\], which no criteria file declares/);
  });

  it('ignores stale JUnit reports older than VGATE_RUN_STARTED and standalone runs without VGATE_RUN_STARTED', () => {
    const root = makeProject({
      'services/orders/criteria/CHECKOUT.yaml': STORY,
      'reports/junit/playwright-api.xml': `<testsuites><testsuite>
        <testcase name="[CHECKOUT-AC1] stale pass" classname="checkout.spec.ts"/>
      </testsuite></testsuites>`,
    });
    const junitFile = join(root, 'reports/junit/playwright-api.xml');
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(junitFile, oldTime, oldTime);

    // Run started AFTER the junit report was written: report must not be read.
    const staleRun = runCoverage(root, { VGATE_RUN_STARTED: new Date(Date.now() - 5_000).toISOString() });
    assert.equal(staleRun.code, 1, staleRun.out);
    assert.equal(
      readJson<CriteriaDocument>(join(root, 'reports/coverage/criteria.json')).stories[0].criteria[0].state,
      'untested',
    );

    // Standalone without VGATE_RUN_STARTED: every accepted auto criterion is untested even if file is new.
    const now = new Date();
    utimesSync(junitFile, now, now);
    const standalone = runCoverage(root, { VGATE_RUN_STARTED: undefined });
    assert.equal(standalone.code, 1, standalone.out);
    assert.equal(
      readJson<CriteriaDocument>(join(root, 'reports/coverage/criteria.json')).stories[0].criteria[0].state,
      'untested',
    );

    // Gate run that excluded test (VGATE_TESTS_RAN=0): untested even with fresh JUnit file.
    const skippedTestStep = runCoverage(root, {
      VGATE_RUN_STARTED: new Date(Date.now() - 5_000).toISOString(),
      VGATE_TESTS_RAN: '0',
    });
    assert.equal(skippedTestStep.code, 1, skippedTestStep.out);
    assert.equal(
      readJson<CriteriaDocument>(join(root, 'reports/coverage/criteria.json')).stories[0].criteria[0].state,
      'untested',
    );
  });

  it('never counts a playwright-ui.xml the contract coverage step does not own', () => {
    const started = new Date(Date.now() - 2000).toISOString();
    const root = makeProject({
      'services/orders/criteria/CHECKOUT.yaml': STORY,
      'reports/junit/playwright-api.xml': `<testsuites><testsuite><testcase name="ok" classname="a.spec.ts"/></testsuite></testsuites>`,
      'reports/junit/playwright-ui.xml': `<testsuites><testsuite>
        <testcase name="[CHECKOUT-AC1] planted" classname="planted.spec.ts"/>
      </testsuite></testsuites>`,
    });
    const run = runCoverage(root, { VGATE_RUN_STARTED: started });
    assert.notEqual(run.code, 0, run.out);
    const doc = readJson<CriteriaDocument>(join(root, 'reports', 'coverage', 'criteria.json'));
    assert.equal(doc.stories[0].criteria[0].state, 'untested');
    assert.deepEqual(doc.stories[0].criteria[0].tests, []);
  });

  it('writes nothing and deletes a stale criteria.json when the service has no criteria/ directory', () => {
    const root = makeProject({
      'reports/junit/playwright-api.xml': `<testsuites><testsuite><testcase name="ok" classname="a.spec.ts"/></testsuite></testsuites>`,
      'reports/coverage/criteria.json': '{"stale":true}\n',
    });
    const run = runCoverage(root, { VGATE_RUN_STARTED: new Date(Date.now() - 2000).toISOString() });
    assert.equal(run.code, 0, run.out);
    assert.equal(existsSync(join(root, 'reports/coverage/criteria.json')), false);
    const cov = readJson<Record<string, unknown>>(join(root, 'reports/coverage/coverage.json'));
    assert.equal('criteria' in cov, false);
  });

  it('fails strict on an invalid criteria file and removes any stale criteria.json', () => {
    const root = makeProject({
      'services/orders/criteria/BAD.yaml': `story: WRONG\ntitle: broken\ncriteria:\n  - id: BAD-AC1\n    status: accepted\n    verifiedBy: manual\n    given: g\n    when: w\n`,
      'reports/junit/playwright-api.xml': `<testsuites><testsuite><testcase name="[BAD-AC1] x" classname="a.spec.ts"/></testsuite></testsuites>`,
      'reports/coverage/criteria.json': '{"stale":true}\n',
    });
    const run = runCoverage(root, { VGATE_RUN_STARTED: new Date(Date.now() - 2000).toISOString() });
    assert.equal(run.code, 1, run.out);
    assert.equal(existsSync(join(root, 'reports/coverage/criteria.json')), false);
    assert.match(run.out, /CRITERIA FILE/);
    const cov = readJson<{ criteria: { problems: string[] } }>(join(root, 'reports/coverage/coverage.json'));
    assert.ok(cov.criteria.problems.length >= 2);
  });

  // The reference service lives in this repository only: the released runtime's selftest (a user's project) skips it.
  const exampleDir = join(repo, 'services', 'example-orders');
  it(
    'reads reference criteria in services/example-orders/criteria/ORDERS.yaml with zero problems and matching test tags',
    { skip: existsSync(exampleDir) ? false : 'services/example-orders is not in this checkout' },
    () => {
      const files = readCriteria(exampleDir);
      assert.deepEqual(files.problems, []);
      assert.equal(files.stories.length, 1);
      const [orders] = files.stories;
      assert.equal(orders.story, 'ORDERS');
      const acceptedAuto = orders.criteria.filter((c) => c.status === 'accepted' && c.verifiedBy === 'auto');
      const acceptedManual = orders.criteria.filter((c) => c.status === 'accepted' && c.verifiedBy === 'manual');
      const drafts = orders.criteria.filter((c) => c.status === 'draft');
      assert.equal(acceptedAuto.length, 3);
      assert.equal(acceptedManual.length, 1);
      assert.ok(acceptedManual[0].reason);
      assert.equal(drafts.length, 1);

      const specSources = [
        readFileSync(join(exampleDir, 'tests', 'orders.spec.ts'), 'utf8'),
        readFileSync(join(exampleDir, 'tests', 'mail.spec.ts'), 'utf8'),
      ].join('\n');
      const tagged = new Set(criterionTags(specSources));
      for (const c of acceptedAuto) {
        assert.ok(tagged.has(c.id), `expected example-orders tests to tag [${c.id}]`);
      }
    },
  );
});
