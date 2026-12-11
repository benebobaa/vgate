/**
 * What the app's logs do to the verdict and to `vgate decide` (docs/logs.md): a sensitive or contract finding fails the
 * gate and blocks like a failed test; a capture that could not be judged needs a person when the service declares
 * `logs:` and is a note when it does not.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { LogFacts } from '../framework/logs/analyze.ts';
import { readProject, type Policy } from '../framework/project.ts';
import { treeState } from './commit.ts';
import { decide, decideFrom, type Decision, type ServiceDecision } from './decide.ts';
import { logsSummary, render, summarise, type Verdict } from './gate.ts';
import type { RiskReport } from './risk.ts';

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const facts = (overrides: Partial<LogFacts> = {}): LogFacts => ({
  declared: true,
  captured: 120,
  attributed: 80,
  windowed: 10,
  findings: { total: 0, sensitive: 0, contract: 0, byDetector: {} },
  first: [],
  ...overrides,
});
const leaking = (): LogFacts =>
  facts({
    findings: { total: 3, sensitive: 2, contract: 1, byDetector: { pan: 1, known: 1, contract: 1 } },
    first: [
      {
        kind: 'sensitive',
        detector: 'pan',
        name: 'card number',
        line: 41,
        tests: ['remit › [TRF-201] a transfer'],
        testCount: 1,
        attribution: 'trace',
        masked: '{"message":"debit 411111******1111"}',
      },
      {
        kind: 'contract',
        name: 'not-json',
        line: 42,
        tests: [],
        testCount: 0,
        attribution: 'run',
        message: 'the line is not one JSON object',
        masked: 'listening on 8093',
      },
    ],
  });

const verdictOf = (logs?: LogFacts, pass = logs === undefined || logs.findings.total === 0): Verdict => ({
  schema: 'vgate.verdict/1',
  service: 'remit',
  environment: 'local',
  verdict: pass ? 'pass' : 'fail',
  complete: true,
  startedAt: '2026-12-11T08:00:00.000Z',
  durationMs: 1200,
  expectations: {},
  steps: [{ name: 'test', status: 'pass', exitCode: 0, durationMs: 400, log: 'reports/gate/test.log' }],
  sandbox: { kind: 'declared', sealed: true, outbound: [] },
  ...(logs ? { logs } : {}),
  evidence: {},
});

describe('the logs in the gate verdict', () => {
  it('says in one line what the logs held', () => {
    assert.equal(logsSummary(facts()), 'logs: clean (120 lines)');
    assert.equal(
      logsSummary(leaking()),
      'logs: 2 sensitive values (pan 1, known 1), 1 line breaking the log contract in 120 lines',
    );
    assert.equal(
      logsSummary(facts({ captured: 0, unmeasured: 'the capture holds no line' })),
      'logs: not measured (the capture holds no line)',
    );
    assert.match(
      logsSummary({ ...leaking(), unmeasured: 'the log follower is no longer running' }),
      /not fully measured: the log follower is no longer running$/,
    );
  });

  it('puts it in the summary, and says nothing when there is nothing to say', () => {
    assert.match(summarise(verdictOf(leaking())), /GATE FAILED remit\/local: .*; logs: 2 sensitive values/);
    assert.match(summarise(verdictOf(facts())), /GATE PASSED .*; logs: clean \(120 lines\)/);
    assert.doesNotMatch(summarise(verdictOf()), /logs:/);
  });

  it('lists the findings masked, then what was not measured and not searched', () => {
    const lines = render(
      verdictOf({
        ...leaking(),
        unmeasured: 'the capture holds 90 of the 100 lines Docker has: lines were lost',
        skippedKnown: ['postgres.POSTGRES_PASSWORD (the same text as an ordinary setting)'],
      }),
    );
    assert.ok(
      lines.includes(
        'LOG SENSITIVE  line 41: pan card number [remit › [TRF-201] a transfer]: {"message":"debit 411111******1111"}',
      ),
    );
    assert.ok(lines.includes('LOG CONTRACT  line 42: the line is not one JSON object: listening on 8093'));
    assert.ok(lines.includes('LOG NOT MEASURED  the capture holds 90 of the 100 lines Docker has: lines were lost'));
    assert.ok(lines.some((l) => l.startsWith('LOG NOTE  not searched: postgres.POSTGRES_PASSWORD')));
  });
});

describe('decide on the logs', () => {
  const lowRisk: RiskReport = { tier: 'low', matches: [], low: 1, rules: 'built-in' };
  const policy: Policy = { autoMerge: 'low' };
  const svc = (overrides: Partial<ServiceDecision> = {}): ServiceDecision => ({
    name: 'remit',
    change: 'affected',
    gate: 'pass',
    guard: 'auto',
    failures: [],
    guardFindings: [],
    knownFailures: [],
    ...overrides,
  });
  const result = (services: ServiceDecision[]) =>
    decideFrom({ affected: services.map((s) => s.name), risk: lowRisk, policy, services });

  it('asks a person when a service that declares logs could not have them judged', () => {
    const decision = result([svc({ logs: { declared: true, findings: 0, unmeasured: 'the capture holds no line' } })]);
    assert.equal(decision.decision, 'needs-approval');
    assert.match(
      decision.reasons[0],
      /remit: the logs were not measured \(the capture holds no line\): a person confirms/,
    );
  });

  it('only notes it for a service that did not ask for its logs to be judged', () => {
    const services = [svc({ logs: { declared: false, findings: 0, unmeasured: 'the capture holds no line' } })];
    assert.equal(result(services).decision, 'merge');
  });

  it('is clean for judged logs and blocks on a failed gate', () => {
    assert.equal(result([svc({ logs: { declared: true, findings: 0 } })]).decision, 'merge');
    assert.equal(result([svc({ gate: 'fail', gateDetail: 'failed: logs (...)' })]).decision, 'blocked');
  });
});

// ---- from the evidence files --------------------------------------------------------------------------------------

function run(cwd: string, ...args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}
function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const sha = (root: string, path: string) =>
  createHash('sha256')
    .update(readFileSync(join(root, path)))
    .digest('hex');

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-decide-logs-'));
  dirs.push(root);
  run(root, 'init', '-q', '-b', 'main');
  run(root, 'config', 'user.email', 't@example.invalid');
  run(root, 'config', 'user.name', 't');
  put(root, 'vgate.yaml', 'version: 0.2.0\nservicesDir: regression\npolicy:\n  autoMerge: low\n');
  put(root, 'regression/remit/service.yaml', "spec: openapi.yaml\npaths: ['apps/remit/**']\n");
  put(root, 'regression/remit/openapi.yaml', 'openapi: 3.1.0\n');
  put(root, 'apps/remit/main.go', 'package main\n');
  run(root, 'add', '-A');
  run(root, 'commit', '-q', '-m', 'base');
  run(root, 'checkout', '-q', '-b', 'feature');
  put(root, 'apps/remit/main.go', 'package main // feature\n');
  run(root, 'commit', '-qam', 'feature');
  return root;
}

function evidence(root: string, logs: LogFacts | undefined, pass: boolean): void {
  const head = treeState(readProject(root));
  put(
    root,
    'evidence/remit/verdict.json',
    JSON.stringify({
      schema: 'vgate.verdict/1',
      service: 'remit',
      environment: 'local',
      verdict: pass ? 'pass' : 'fail',
      complete: true,
      startedAt: '2026-12-11T00:00:00.000Z',
      durationMs: 1,
      expectations: { 'regression/remit/openapi.yaml': sha(root, 'regression/remit/openapi.yaml') },
      commit: head,
      steps: [{ name: 'test', status: 'pass', exitCode: 0, durationMs: 1, log: 'x' }],
      tests: { total: 10, failed: 0, skipped: 0, failures: [], knownFailures: [] },
      sandbox: { kind: 'declared', sealed: true, outbound: [] },
      ...(logs ? { logs } : {}),
      evidence: {},
    }),
  );
  put(
    root,
    'evidence/remit/guard.json',
    JSON.stringify({
      schema: 'vgate.guard/1',
      service: 'remit',
      base: 'main',
      decision: 'auto',
      findings: [],
      info: [],
      head,
    }),
  );
}

describe('decide, from the evidence a gate left', () => {
  it('blocks on a verdict failed by the logs, and says what the logs held', async () => {
    const root = repo();
    evidence(root, leaking(), false);
    const out = await decide(readProject(root), { base: 'main', evidence: join(root, 'evidence') });
    const decision = out.data as Decision;
    assert.equal(decision.decision, 'blocked');
    assert.match(
      decision.reasons[0],
      /remit: gate failed \(failed: logs \(logs: 2 sensitive values \(pan 1, known 1\)/,
    );
    assert.match(readFileSync(join(root, 'reports/decision.md'), 'utf8'), /2 sensitive values/);
  });

  it('merges a clean one, asks a person for an unmeasured declared one, and notes an undeclared one', async () => {
    const clean = repo();
    evidence(clean, facts(), true);
    const merged = await decide(readProject(clean), { base: 'main', evidence: join(clean, 'evidence') });
    assert.equal((merged.data as Decision).decision, 'merge');

    const declared = repo();
    evidence(declared, facts({ captured: 0, unmeasured: 'the capture holds no line' }), true);
    const asked = await decide(readProject(declared), { base: 'main', evidence: join(declared, 'evidence') });
    assert.equal((asked.data as Decision).decision, 'needs-approval');

    const undeclared = repo();
    evidence(undeclared, facts({ declared: false, captured: 0, unmeasured: 'the capture holds no line' }), true);
    const noted = await decide(readProject(undeclared), { base: 'main', evidence: join(undeclared, 'evidence') });
    assert.equal((noted.data as Decision).decision, 'merge');
    assert.match(readFileSync(join(undeclared, 'reports/decision.md'), 'utf8'), /remit: logs not measured/);
  });
});
