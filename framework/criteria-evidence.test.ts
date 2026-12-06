import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { validateCriteriaDocument } from '../packages/schema/criteria.ts';
import { writeCriteriaEvidence, type CriteriaRun } from './criteria-evidence.ts';

const STORY = `story: SHOP\ntitle: Shop\ncriteria:\n  - id: SHOP-AC1\n    status: accepted\n    given: g\n    when: w\n    then: t\n`;
const junit = (title: string, body = '') =>
  `<testsuites><testsuite name="s"><testcase name="${title}" classname="a.spec.ts">${body}</testcase></testsuite></testsuites>`;

function setup(withCriteria = true) {
  const root = mkdtempSync(join(tmpdir(), 'crit-ev-'));
  const svcDir = join(root, 'regression', 'shop');
  const reports = join(root, 'reports');
  mkdirSync(withCriteria ? join(svcDir, 'criteria') : svcDir, { recursive: true });
  mkdirSync(join(reports, 'junit'), { recursive: true });
  mkdirSync(join(reports, 'coverage'), { recursive: true });
  if (withCriteria) writeFileSync(join(svcDir, 'criteria', 'SHOP.yaml'), STORY);
  else writeFileSync(join(svcDir, 'README'), '');
  const report = join(reports, 'junit', 'playwright-api.xml');
  const run = (over: Partial<CriteriaRun> = {}): CriteriaRun => ({
    service: { name: 'shop', dir: svcDir },
    projectRoot: root,
    reportsDir: reports,
    junitFiles: [report],
    runStarted: new Date(Date.now() - 60_000).toISOString(),
    testsRan: true,
    commit: 'c'.repeat(40),
    ...over,
  });
  return { root, svcDir, reports, report, run, out: join(reports, 'coverage', 'criteria.json') };
}

describe('criteria evidence', () => {
  it('a fresh passing report proves and writes a valid document', () => {
    const t = setup();
    writeFileSync(t.report, junit('[SHOP-AC1] works'));
    const ev = writeCriteriaEvidence(t.run())!;
    assert.equal(ev.failed, false);
    const doc = JSON.parse(readFileSync(t.out, 'utf8')) as unknown;
    assert.deepEqual(validateCriteriaDocument(doc), []);
    assert.equal((doc as { stories: Array<{ file: string }> }).stories[0].file, 'regression/shop/criteria/SHOP.yaml');
  });

  it('a report older than the run, an unknown start, or a run without the test step proves nothing', () => {
    const t = setup();
    writeFileSync(t.report, junit('[SHOP-AC1] works'));
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(t.report, old, old);
    assert.equal(writeCriteriaEvidence(t.run())!.judgement.summary.untested, 1);
    writeFileSync(t.report, junit('[SHOP-AC1] works'));
    assert.equal(writeCriteriaEvidence(t.run({ runStarted: undefined }))!.judgement.summary.untested, 1);
    assert.equal(writeCriteriaEvidence(t.run({ runStarted: 'nonsense' }))!.judgement.summary.untested, 1);
    assert.equal(writeCriteriaEvidence(t.run({ testsRan: false }))!.failed, true);
  });

  it('a skipped or expected-to-fail test proves nothing', () => {
    const t = setup();
    writeFileSync(t.report, junit('[SHOP-AC1] works', '<skipped/>'));
    assert.equal(writeCriteriaEvidence(t.run())!.judgement.summary.untested, 1);
    writeFileSync(t.report, junit('[SHOP-AC1] works', '<properties><property name="fail" value=""/></properties>'));
    assert.equal(writeCriteriaEvidence(t.run())!.judgement.summary.failed, 1);
  });

  it('removes a stale criteria.json when the service has no criteria, and when files are invalid', () => {
    const none = setup(false);
    writeFileSync(none.out, '{}');
    assert.equal(writeCriteriaEvidence(none.run()), undefined);
    assert.equal(existsSync(none.out), false);
    const bad = setup();
    writeFileSync(join(bad.svcDir, 'criteria', 'SHOP.yaml'), 'story: SHOP\ntitle: x\ncriteria: []\n');
    writeFileSync(bad.out, '{}');
    const ev = writeCriteriaEvidence(bad.run())!;
    assert.equal(ev.failed, true);
    assert.equal(ev.written, false);
    assert.equal(existsSync(bad.out), false);
  });
});
