import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHECKS, CHECK_KINDS, checkHeadline, checkKindOf, checkOutcome, checkVerdict } from './checks.ts';

void test('a check verdict is fail-closed: unknown words, missing findings and worse findings never pass', () => {
  assert.equal(checkVerdict({ verdict: 'pass', findings: [] }), 'pass');
  assert.equal(checkVerdict({ verdict: 'great', findings: [] }), 'inconclusive');
  assert.equal(checkVerdict({ verdict: 'pass' }), 'inconclusive');
  assert.equal(checkVerdict({ verdict: 'breach' }), 'breach');
  assert.equal(checkVerdict({ verdict: 'pass', findings: [{ severity: 'block', id: 'a', detail: 'x' }] }), 'breach');
  assert.equal(
    checkVerdict({ verdict: 'pass', findings: [{ severity: 'approve', id: 'a', detail: 'x' }] }),
    'needs-review',
  );
  assert.equal(checkVerdict({ verdict: 'pass', findings: [{ severity: 'note', id: 'a', detail: 'x' }] }), 'pass');
  // A finding this version cannot read, or with a severity it does not know, counts as a block.
  assert.equal(checkVerdict({ verdict: 'pass', findings: [null] }), 'breach');
  assert.equal(checkVerdict({ verdict: 'pass', findings: [{ severity: 'warn' }] }), 'breach');
  // Findings never make a verdict better.
  assert.equal(
    checkVerdict({ verdict: 'inconclusive', findings: [{ severity: 'approve', id: 'a', detail: 'x' }] }),
    'inconclusive',
  );
  assert.equal(checkVerdict({ verdict: 'not-applicable', findings: [] }), 'not-applicable');
});

void test('outcomes, headlines and kinds', () => {
  assert.equal(checkOutcome('pass'), 'passed');
  assert.equal(checkOutcome('breach'), 'failed');
  assert.equal(checkOutcome('needs-review'), 'attention');
  assert.equal(checkOutcome('inconclusive'), 'attention');
  assert.equal(checkOutcome('not-applicable'), 'neutral');
  assert.equal(
    checkHeadline({
      kind: 'load',
      service: 'payments',
      verdict: 'pass',
      findings: [{ severity: 'block', id: 'c', detail: 'd' }],
      reasons: ['checkout p95 412 ms > 300 ms'],
    }),
    'LOAD BREACH payments: checkout p95 412 ms > 300 ms',
  );
  for (const kind of CHECK_KINDS) assert.equal(checkKindOf(CHECKS[kind].schema), kind);
  assert.equal(checkKindOf('vgate.verdict/1'), undefined);
});
