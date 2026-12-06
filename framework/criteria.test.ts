import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CRITERIA_SCHEMA, validateCriteriaDocument, type CriteriaDocument } from '../packages/schema/criteria.ts';
import { validateManifest } from '../packages/schema/bundle.ts';
import { criterionTags, judgeCriteria, parseStory, readCriteria, type RunTest, type Story } from './criteria.ts';

const CHECKOUT = `story: CHECKOUT
title: Customers can pay for their cart
ticket: SHOP-412
criteria:
  - id: CHECKOUT-AC1
    status: accepted
    given: a cart of 2 items
    when: the customer pays
    then: an order is created
  - id: CHECKOUT-AC2
    status: accepted
    verifiedBy: manual
    reason: needs a phone
    given: a 3-D Secure card
    when: the customer approves
    then: the order is paid
  - id: CHECKOUT-AC3
    status: draft
    given: g
    when: w
    then: t
  - id: CHECKOUT-AC4
    status: retired
    given: g
    when: w
    then: t
`;

function story(): Story {
  const { story: s, problems } = parseStory(CHECKOUT, 'criteria/CHECKOUT.yaml');
  assert.deepEqual(problems, []);
  return s!;
}

const run = (title: string, outcome: RunTest['outcome'] = 'passed'): RunTest => ({
  title,
  file: 'checkout.spec.ts',
  outcome,
});

describe('criteria files', () => {
  it('parses a valid story', () => {
    const s = story();
    assert.equal(s.criteria.length, 4);
    assert.equal(s.criteria[0].verifiedBy, 'auto');
    assert.equal(s.criteria[1].reason, 'needs a phone');
  });

  it('names every problem instead of dropping the file', () => {
    const bad = parseStory(
      `story: OTHER\ntitle: x\nextra: 1\ncriteria:\n  - id: CHECKOUT-AC1\n    status: accepted\n    verifiedBy: manual\n    given: g\n    when: w\n  - id: CHECKOUT-AC1\n    status: accepted\n    given: g\n    when: w\n    then: t\n`,
      'criteria/CHECKOUT.yaml',
    );
    const text = bad.problems.join('\n');
    assert.match(text, /unknown field extra/);
    assert.match(text, /story must be CHECKOUT/);
    assert.match(text, /needs a reason/);
    assert.match(text, /then is required/);
    assert.match(text, /appears twice/);
  });

  it('rejects ids of the wrong grammar and unknown statuses', () => {
    const bad = parseStory(
      `story: CHECKOUT\ntitle: x\ncriteria:\n  - id: CHECKOUT-1\n    status: accepted\n    given: g\n    when: w\n    then: t\n  - id: CHECKOUT-AC2\n    status: approved\n    given: g\n    when: w\n    then: t\n`,
      'criteria/CHECKOUT.yaml',
    );
    assert.equal(bad.problems.length, 2);
  });

  it('invalid YAML is a problem, not an empty service', () => {
    const r = parseStory('story: [', 'criteria/X.yaml');
    assert.equal(r.story, null);
    assert.equal(r.problems.length, 1);
  });

  it('reads a directory, catching ids declared in two files and stray files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'criteria-'));
    mkdirSync(join(dir, 'criteria'));
    writeFileSync(join(dir, 'criteria', 'CHECKOUT.yaml'), CHECKOUT);
    writeFileSync(join(dir, 'criteria', 'notes.txt'), 'x');
    const r = readCriteria(dir);
    assert.equal(r.stories.length, 1);
    assert.match(r.problems.join('\n'), /only <STORY>.yaml files/);
    assert.deepEqual(readCriteria(join(dir, 'missing')), { stories: [], problems: [] });
  });
});

describe('criterion tags', () => {
  it('matches whole bracketed ids only', () => {
    assert.deepEqual(criterionTags('[CHECKOUT-AC1] [CHECKOUT-AC10] CHECKOUT-AC2 [checkout-ac3]'), [
      'CHECKOUT-AC1',
      'CHECKOUT-AC10',
    ]);
    assert.deepEqual(criterionTags('[SHOP-412-AC1] pays'), ['SHOP-412-AC1']);
  });
});

describe('judging criteria', () => {
  const state = (tests: RunTest[]) =>
    Object.fromEntries(
      judgeCriteria([story()], tests, 'regression/orders').stories[0].criteria.map((c) => [c.id, c.state]),
    );

  it('a passing test proves; drafts, manual and retired are never enforced', () => {
    const j = judgeCriteria([story()], [run('[CHECKOUT-AC1] pays')], 'regression/orders');
    assert.deepEqual(state([run('[CHECKOUT-AC1] pays')]), {
      'CHECKOUT-AC1': 'passed',
      'CHECKOUT-AC2': 'manual',
      'CHECKOUT-AC3': 'draft',
      'CHECKOUT-AC4': 'retired',
    });
    assert.deepEqual(j.failures, []);
    assert.equal(j.stories[0].file, 'regression/orders/criteria/CHECKOUT.yaml');
    assert.deepEqual(j.summary, { accepted: 2, passed: 1, failed: 0, untested: 0, manual: 1, draft: 1, retired: 1 });
  });

  it('skipped, absent or AC10-tagged tests prove nothing', () => {
    assert.equal(state([run('[CHECKOUT-AC1] pays', 'skipped')])['CHECKOUT-AC1'], 'untested');
    assert.equal(state([])['CHECKOUT-AC1'], 'untested');
    const j = judgeCriteria([story()], [run('[CHECKOUT-AC10] pays')], '');
    assert.equal(j.stories[0].criteria[0].state, 'untested');
    assert.deepEqual(j.unknown, [{ id: 'CHECKOUT-AC10', test: '[CHECKOUT-AC10] pays' }]);
    assert.equal(j.failures.length, 2);
  });

  it('one failing test fails the criterion even beside passing ones', () => {
    assert.equal(state([run('[CHECKOUT-AC1] a'), run('[CHECKOUT-AC1] b', 'failed')])['CHECKOUT-AC1'], 'failed');
  });

  it('produces a document the shared validator accepts, and the validator catches a forged state', () => {
    const j = judgeCriteria([story()], [run('[CHECKOUT-AC1] pays')], 'regression/orders');
    const doc: CriteriaDocument = {
      schema: CRITERIA_SCHEMA,
      service: 'orders',
      commit: 'a'.repeat(40),
      startedAt: new Date().toISOString(),
      summary: j.summary,
      stories: j.stories,
      unknown: j.unknown,
    };
    assert.deepEqual(validateCriteriaDocument(doc), []);
    const forged = structuredClone(doc);
    forged.stories[0].criteria[0].tests = [];
    assert.match(validateCriteriaDocument(forged).join('\n'), /not what its status and tests imply/);
    const skipped = structuredClone(doc);
    skipped.stories[0].criteria[0].tests[0].outcome = 'skipped';
    assert.match(validateCriteriaDocument(skipped).join('\n'), /not what its status and tests imply/);
    const counted = structuredClone(doc);
    counted.summary.untested = 5;
    assert.match(validateCriteriaDocument(counted).join('\n'), /summary does not match/);
    const borrowed = structuredClone(doc);
    borrowed.stories[0].criteria[0].tests[0].title = 'pays';
    assert.match(validateCriteriaDocument(borrowed).join('\n'), /does not carry/);
  });
});

describe('manifest criteria', () => {
  const base = {
    schema: 'vgate.bundle/1',
    id: '00000000-0000-4000-8000-000000000000',
    project: 'shop',
    stage: 'uat',
    title: 't',
    outcome: 'passed',
    verdict: 'pass',
    summary: '',
    commit: { sha: null, dirty: false },
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    vgateVersion: 'dev',
    documents: [],
    artifacts: [],
  };
  it('is only for manual bundles, with valid unique ids', () => {
    assert.deepEqual(validateManifest({ ...base, kind: 'manual', criteria: ['CHECKOUT-AC2'] }), []);
    assert.match(validateManifest({ ...base, kind: 'gate', criteria: ['CHECKOUT-AC2'] }).join(), /only for manual/);
    assert.match(validateManifest({ ...base, kind: 'manual', criteria: ['nope'] }).join(), /criterion ids/);
    assert.match(validateManifest({ ...base, kind: 'manual', criteria: ['A-AC1', 'A-AC1'] }).join(), /repeat/);
    assert.match(validateManifest({ ...base, kind: 'manual', criteria: [] }).join(), /1 to 200/);
  });
});

describe('criterion source', () => {
  it('accepts a single-line source and keeps it out of the evidence', () => {
    const text = CHECKOUT.replace(
      '    then: an order is created\n',
      '    then: an order is created\n    source: C1041\n',
    );
    const { story: s, problems } = parseStory(text, 'criteria/CHECKOUT.yaml');
    assert.deepEqual(problems, []);
    assert.equal(s!.criteria[0].source, 'C1041');
    const j = judgeCriteria([s!], [run('[CHECKOUT-AC1] pays')], '');
    assert.equal('source' in j.stories[0].criteria[0], false);
  });
});
