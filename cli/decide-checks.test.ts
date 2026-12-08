/**
 * `vgate decide` and the quality checks `vgate load` and `vgate dast` (packages/schema/checks.ts): one report shape,
 * judged fail-closed, from a sealed environment on this very tree only. The reports below are hand-written: the
 * commands that produce them are tested with them. Invented shops only.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { readProject } from '../framework/project.ts';
import {
  CHECKS,
  type CheckFinding,
  type CheckKind,
  type CheckReport,
  type CheckVerdict,
} from '../packages/schema/checks.ts';
import { treeState, type TreeState } from './commit.ts';
import {
  capComment,
  decide,
  decideFrom,
  judgeCheck,
  judgeResources,
  readEvidence,
  renderMarkdown,
  type CheckJudgement,
  type Decision,
  type ServiceDecision,
} from './decide.ts';
import type { RiskReport } from './risk.ts';

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
const sha256 = (root: string, path: string) =>
  createHash('sha256')
    .update(readFileSync(join(root, path)))
    .digest('hex');

const tree: TreeState = { sha: 'a'.repeat(40), dirty: false, fingerprint: 'f' };
const older: TreeState = { ...tree, sha: 'b'.repeat(40) };

const finding = (severity: CheckFinding['severity'], id = 'checkout.p95', detail?: string): CheckFinding => ({
  severity,
  id,
  detail:
    detail ??
    (severity === 'block'
      ? 'checkout p95 412 ms is over its budget of 300 ms'
      : severity === 'approve'
        ? 'an accepted alert expired on 2026-12-01'
        : 'checkout p50 41 ms'),
});

const FINDINGS: Record<CheckVerdict, CheckFinding[]> = {
  'not-applicable': [],
  pass: [finding('note')],
  'needs-review': [finding('approve', '10202:/login')],
  inconclusive: [],
  breach: [finding('block'), finding('note')],
};

function report(
  kind: CheckKind,
  verdict: CheckVerdict,
  commit: TreeState,
  overrides: Partial<CheckReport> = {},
): CheckReport {
  return {
    schema: CHECKS[kind].schema,
    kind,
    service: 'notes',
    environment: 'local',
    sealed: true,
    startedAt: '2026-12-08T00:00:00.000Z',
    durationMs: 1000,
    commit,
    verdict,
    reasons: verdict === 'inconclusive' ? ['the generator reached 40 of 200 requests per second'] : [verdict],
    findings: FINDINGS[verdict],
    details: {},
    ...overrides,
  };
}

const KINDS = ['load', 'dast'] as const;
const WORD = { load: 'load test', dast: 'security scan' } as const;

describe('judgeCheck', () => {
  for (const kind of KINDS)
    describe(kind, () => {
      const judged = (reports: CheckReport[] | undefined, required = false) =>
        judgeCheck(kind, 'notes', reports, tree, required);

      it('blocks a breach whether or not the project required it, naming each blocking finding', () => {
        for (const required of [true, false]) {
          const r = judged([report(kind, 'breach', tree)], required);
          assert.deepEqual([r.state, r.blocking], ['breach', true]);
          assert.deepEqual(r.reasons, [`notes: ${WORD[kind]}: ${FINDINGS.breach[0].detail}`]);
          assert.equal(r.findings.length, 2, 'notes are kept for the comment');
        }
      });
      it('asks a person for needs-review or inconclusive, and nothing of a pass or not-applicable', () => {
        const review = judged([report(kind, 'needs-review', tree)], true);
        assert.deepEqual([review.state, review.blocking], ['needs-review', false]);
        assert.deepEqual(review.reasons, [`notes: ${WORD[kind]}: ${FINDINGS['needs-review'][0].detail}`]);
        const inconclusive = judged([report(kind, 'inconclusive', tree)], true);
        assert.deepEqual([inconclusive.state, inconclusive.blocking], ['inconclusive', false]);
        assert.match(inconclusive.reasons[0], /could not tell \(the generator reached 40 of 200/);
        const passed = judged([report(kind, 'pass', tree)], true);
        assert.deepEqual([passed.state, passed.blocking, passed.reasons], ['pass', false, []]);
        // Nothing to check is nothing only without the policy (round 2 below: with it, a person confirms).
        const nothing = judged([report(kind, 'not-applicable', tree)], false);
        assert.deepEqual([nothing.state, nothing.blocking, nothing.reasons], ['not-applicable', false, []]);
      });
      it('counts no evidence as missing: blocking only when required, saying how to run it', () => {
        const required = judged(undefined, true);
        assert.deepEqual([required.state, required.blocking, required.findings], ['missing', true, []]);
        assert.match(
          required.reasons[0],
          new RegExp(`^notes: ${WORD[kind]} not run: no ${CHECKS[kind].file} for this`),
        );
        assert.match(required.reasons[0], new RegExp(`run vgate ${kind} --service notes\\)`));
        const optional = judged([], false);
        assert.deepEqual([optional.state, optional.blocking], ['missing', false]);
      });
      it('counts a report for another tree as missing (there is no merge base to fall back on)', () => {
        const cases: Array<[string, unknown, RegExp]> = [
          ['another commit', older, /stale: it was computed on commit/],
          ['an edited tree', { ...tree, dirty: true, fingerprint: 'g' }, /stale: the working tree/],
          ['no commit', { sha: null, dirty: false, fingerprint: null }, /not bound to a commit/],
          ['no commit field', undefined, /not bound to a commit/],
          ['a commit that is not a commit', 'abc', /stale/],
          ['a commit without a sha', {}, /stale/],
        ];
        for (const [what, commit, why] of cases) {
          const r = judged([report(kind, 'pass', commit as TreeState)], true);
          assert.deepEqual([r.state, r.blocking], ['missing', true], what);
          assert.match(r.reasons[0], why, what);
        }
        assert.equal(
          judged([report(kind, 'breach', older)], false).blocking,
          false,
          'a stale breach says nothing about this tree',
        );
      });
      it('counts only a sealed report: a shared environment says nothing about this change', () => {
        const shared = report(kind, 'pass', tree, { sealed: false, environment: 'staging' });
        const r = judged([shared], true);
        assert.deepEqual([r.state, r.blocking], ['missing', true]);
        assert.match(r.reasons[0], /ran against a shared environment, not a sealed one/);
        assert.match(r.ignored?.[0] ?? '', /ran in staging, which says nothing about this change's code: not counted/);
        // Not even a breach of a shared environment counts against the change...
        assert.equal(judged([report(kind, 'breach', tree, { sealed: false, environment: 'staging' })]).blocking, false);
        // ... and a shared pass cannot stand in for a sealed breach, in either order.
        for (const order of [
          [shared, report(kind, 'breach', tree)],
          [report(kind, 'breach', tree), shared],
        ])
          assert.equal(judged(order, true).state, 'breach');
        // A report that does not say whether it was sealed is not a sealed one.
        for (const sealed of [undefined, 'true', 1, null])
          assert.equal(
            judged([report(kind, 'pass', tree, { sealed: sealed as unknown as boolean })], true).state,
            'missing',
            `sealed: ${String(sealed)}`,
          );
      });
      it('takes the worst current report, and never lets a stale one hide it or stand in for a pass', () => {
        assert.equal(judged([report(kind, 'pass', tree), report(kind, 'breach', tree)]).state, 'breach');
        assert.equal(judged([report(kind, 'breach', tree), report(kind, 'pass', tree)]).state, 'breach');
        assert.equal(
          judged([report(kind, 'needs-review', tree), report(kind, 'inconclusive', tree)]).state,
          'inconclusive',
        );
        assert.equal(judged([report(kind, 'pass', tree), report(kind, 'not-applicable', tree)]).state, 'pass');
        assert.equal(judged([report(kind, 'breach', older), report(kind, 'pass', tree)]).state, 'pass');
        assert.equal(judged([report(kind, 'breach', older), report(kind, 'breach', tree)]).state, 'breach');
        assert.equal(judged([report(kind, 'pass', older)], true).state, 'missing');
      });
      it('is fail-closed on a malformed report', () => {
        // A verdict this version does not know is a person's call, never a pass.
        const odd = judged([report(kind, 'pass', tree, { verdict: 'great' as CheckVerdict })]);
        assert.deepEqual([odd.state, odd.blocking], ['inconclusive', false]);
        // The verdict field never overrides its findings.
        assert.equal(judged([report(kind, 'pass', tree, { findings: [finding('block')] })]).state, 'breach');
        assert.equal(
          judged([report(kind, 'not-applicable', tree, { findings: [finding('approve')] })]).state,
          'needs-review',
        );
        assert.equal(
          judged([report(kind, 'pass', tree, { findings: [{ detail: 'no severity' } as never] })]).state,
          'breach',
        );
        // A pass whose findings were dropped proves nothing; a breach whose findings were dropped is still a breach.
        assert.equal(judged([report(kind, 'pass', tree, { findings: undefined as never })]).state, 'inconclusive');
        assert.equal(judged([report(kind, 'pass', tree, { findings: 'none' as never })]).state, 'inconclusive');
        const lost = judged([report(kind, 'breach', tree, { findings: undefined as never })]);
        assert.deepEqual([lost.state, lost.blocking], ['breach', true]);
        assert.match(lost.reasons[0], /breached \(breach\)/);
        // No verdict, no reasons, nothing: inconclusive, without a crash.
        const bare = judged([{ sealed: true, commit: tree, findings: [] } as unknown as CheckReport]);
        assert.equal(bare.state, 'inconclusive');
        assert.match(bare.reasons[0], /see the report/);
        // A report that is the other kind than its schema says can only make things worse.
        const other = kind === 'load' ? 'dast' : 'load';
        assert.equal(judged([report(kind, 'pass', tree, { kind: other })]).state, 'inconclusive');
        assert.equal(judged([report(kind, 'breach', tree, { kind: other })]).state, 'breach');
      });
    });
});

describe('decideFrom with load and dast', () => {
  const lowRisk: RiskReport = { tier: 'low', matches: [], low: 1, rules: 'built-in' };
  const green: ServiceDecision = {
    name: 'notes',
    change: 'affected',
    gate: 'pass',
    guard: 'auto',
    failures: [],
    guardFindings: [],
    knownFailures: [],
  };
  const decideWith = (load?: CheckJudgement, dast?: CheckJudgement) =>
    decideFrom({
      affected: ['notes'],
      risk: lowRisk,
      policy: { autoMerge: 'low' },
      services: [green],
      ...(load ? { load: [load] } : {}),
      ...(dast ? { dast: [dast] } : {}),
    });
  const judged = (kind: 'load' | 'dast', verdict: CheckVerdict | undefined, required = false) =>
    judgeCheck(kind, 'notes', verdict ? [report(kind, verdict, tree)] : undefined, tree, required);

  for (const kind of KINDS)
    it(`${kind}: blocks a breach, asks for needs-review or inconclusive, merges a pass`, () => {
      const decideKind = (c: CheckJudgement) => (kind === 'load' ? decideWith(c) : decideWith(undefined, c));
      assert.equal(decideKind(judged(kind, 'breach')).decision, 'blocked');
      assert.equal(decideKind(judged(kind, 'needs-review')).decision, 'needs-approval');
      assert.equal(decideKind(judged(kind, 'inconclusive')).decision, 'needs-approval');
      assert.deepEqual(decideKind(judged(kind, 'needs-review')).reasons, [
        `notes: ${WORD[kind]}: ${FINDINGS['needs-review'][0].detail}`,
      ]);
      assert.equal(decideKind(judged(kind, 'pass')).decision, 'merge');
      assert.equal(decideKind(judged(kind, 'not-applicable')).decision, 'merge');
      const blocked = decideKind(judged(kind, undefined, true));
      assert.equal(blocked.decision, 'blocked');
      assert.match(blocked.reasons[0], new RegExp(`${WORD[kind]} not run`));
      assert.equal(decideKind(judged(kind, undefined, false)).decision, 'merge');
    });
  it('blocks when one of the two breaks, whatever the other says', () => {
    assert.equal(decideWith(judged('load', 'pass'), judged('dast', 'breach')).decision, 'blocked');
    assert.equal(decideWith(judged('load', 'breach'), judged('dast', 'pass')).decision, 'blocked');
    assert.equal(decideWith(judged('load', 'needs-review'), judged('dast', 'breach')).decision, 'blocked');
  });
});

describe('readEvidence', () => {
  it('reads load.json and dast.json per service, and never reads invariants.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-checks-evidence-'));
    dirs.push(dir);
    write(dir, 'a/load.json', JSON.stringify(report('load', 'pass', tree)));
    write(dir, 'b/dast.json', JSON.stringify(report('dast', 'breach', tree)));
    write(dir, 'c/invariants.json', JSON.stringify(report('invariants', 'pass', tree)));
    const evidence = readEvidence(dir, dir);
    assert.equal(evidence.all.load.get('notes')?.length, 1);
    assert.equal(evidence.all.dast.get('notes')?.[0]?.verdict, 'breach');
    assert.equal(evidence.read.length, 2);
    assert.deepEqual(evidence.ignored, [], 'not even listed: decide does not look at it');
    // Under another name it is only a document of a schema decide does not judge.
    write(dir, 'd/load.json', JSON.stringify(report('invariants', 'breach', tree)));
    const renamed = readEvidence(dir, dir);
    assert.equal(renamed.all.load.get('notes')?.length, 1, 'the invariants report is not a load report');
    assert.match(renamed.ignored.join(), /unknown schema vgate\.invariants\/1/);
  });
  it('ignores a document that is not an object, whatever its kind: never a crash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-checks-evidence-'));
    dirs.push(dir);
    const values = ['null', '3', '"text"', '[1,2]', 'true', '{', ''];
    let n = 0;
    for (const name of ['load.json', 'dast.json', 'resources.json', 'verdict.json', 'guard.json'])
      for (const value of values) write(dir, `case${n++}/${name}`, value);
    write(dir, 'ok/load.json', JSON.stringify(report('load', 'pass', tree)));
    const evidence = readEvidence(dir, dir);
    assert.equal(evidence.read.length, 1);
    assert.equal(evidence.ignored.length, n);
    assert.ok(
      evidence.ignored.every((i) => /\(not (JSON|a JSON object)\)$/.test(i)),
      evidence.ignored.join('\n'),
    );
  });
});

describe('decide (git and evidence files)', () => {
  const base = 'version: 0.2.0\nservicesDir: regression\npolicy:\n  autoMerge: low\n';
  const requiredYaml = `${base}  load: required\n  dast: required\n`;
  const loadOnlyYaml = `${base}  load: required\n`;
  const dastOnlyYaml = `${base}  dast: required\n`;

  function monorepo(vgate: string): string {
    const root = mkdtempSync(join(tmpdir(), 'vgate-decide-checks-'));
    dirs.push(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@example.invalid');
    git(root, 'config', 'user.name', 't');
    write(root, 'vgate.yaml', vgate);
    write(root, 'regression/notes/service.yaml', "spec: openapi.yaml\npaths: ['apps/notes/**']\n");
    write(root, 'regression/notes/openapi.yaml', 'openapi: 3.1.0\n');
    write(root, 'apps/notes/main.go', 'package main\n');
    write(root, 'README.md', '# repo\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
    return root;
  }
  const verdict = (root: string, commit: TreeState) =>
    JSON.stringify({
      schema: 'vgate.verdict/1',
      service: 'notes',
      environment: 'local',
      verdict: 'pass',
      complete: true,
      startedAt: '2026-12-08T00:00:00.000Z',
      durationMs: 1,
      expectations: { 'regression/notes/openapi.yaml': sha256(root, 'regression/notes/openapi.yaml') },
      steps: [{ name: 'test', status: 'pass', exitCode: 0, durationMs: 1, log: 'x' }],
      tests: { total: 10, failed: 0, skipped: 0, failures: [], knownFailures: [] },
      coverage: { covered: 4, demanded: 4, excluded: 0, percent: 100, gaps: [], undocumented: [], untested: [] },
      evidence: {},
      commit,
    });
  /** A feature branch that changes the notes service's code, with a green gate and guard. */
  function featureRepo(vgate: string): { root: string; head: TreeState } {
    const root = monorepo(vgate);
    git(root, 'checkout', '-q', '-b', 'feature');
    write(root, 'apps/notes/main.go', 'package main // feature\n');
    git(root, 'commit', '-qam', 'feature');
    const head = treeState(readProject(root));
    write(root, 'evidence/notes/verdict.json', verdict(root, head));
    write(
      root,
      'evidence/notes/guard.json',
      JSON.stringify({
        schema: 'vgate.guard/1',
        service: 'notes',
        base: 'main',
        decision: 'auto',
        findings: [],
        info: [],
        head,
      }),
    );
    return { root, head };
  }
  const decision = async (root: string) => {
    const result = await decide(readProject(root), { base: 'main', evidence: join(root, 'evidence') });
    return { result, d: result.data as Decision, md: readFileSync(join(root, 'reports/decision.md'), 'utf8') };
  };
  const put = (root: string, r: unknown, at: string) => write(root, at, JSON.stringify(r));
  const at = (kind: 'load' | 'dast') => `evidence/notes/${CHECKS[kind].file}`;

  it('blocks a measured breach without any policy, and says what broke in the comment', async () => {
    for (const kind of KINDS) {
      const { root, head } = featureRepo(base);
      put(root, report(kind, 'breach', head), at(kind));
      const { d, md } = await decision(root);
      assert.equal(d.decision, 'blocked', kind);
      assert.deepEqual(d.reasons, [`notes: ${WORD[kind]}: ${FINDINGS.breach[0].detail}`]);
      assert.equal(d[kind]?.[0]?.state, 'breach');
      assert.match(md, kind === 'load' ? /\*\*Load test\*\*/ : /\*\*Security scan \(DAST\)\*\*/);
      assert.match(md, /- notes: ❌ (a budget is broken|an unaccepted alert)/);
      assert.match(md, /\| \| What \| Detail \|/);
      assert.match(md, /\| blocks \| checkout\.p95 \| checkout p95 412 ms is over its budget of 300 ms \|/);
      const json = JSON.parse(readFileSync(join(root, 'reports/decision.json'), 'utf8')) as Decision;
      assert.equal(json[kind]?.[0]?.state, 'breach');
    }
  });
  it('asks a person for needs-review or inconclusive, and merges a pass', async () => {
    for (const kind of KINDS)
      for (const [word, expected] of [
        ['needs-review', 'needs-approval'],
        ['inconclusive', 'needs-approval'],
        ['pass', 'merge'],
        // The policy requires the check here, so a service with nothing to check is confirmed by a person.
        ['not-applicable', 'needs-approval'],
      ] as const) {
        const { root, head } = featureRepo(kind === 'load' ? loadOnlyYaml : dastOnlyYaml);
        put(root, report(kind, word, head), at(kind));
        const { d } = await decision(root);
        assert.equal(d.decision, expected, `${kind} ${word}: ${d.reasons.join('; ')}`);
      }
  });
  it('with the policy, blocks on missing evidence and says how to produce it', async () => {
    const { root } = featureRepo(requiredYaml);
    const { result, d, md } = await decision(root);
    assert.equal(d.decision, 'blocked');
    assert.match(d.reasons.join('\n'), /notes: load test not run: no load\.json/);
    assert.match(d.reasons.join('\n'), /notes: security scan not run: no dast\.json/);
    assert.ok(result.next?.includes('vgate load --service notes'), result.next?.join());
    assert.ok(result.next?.includes('vgate dast --service notes'), result.next?.join());
    assert.match(md, /- notes: ❌ not run, and the project requires it/);
    assert.deepEqual(d.policy, { autoMerge: 'low', load: 'required', dast: 'required' });
  });
  it('requires only what the policy names: load required does not ask for a scan', async () => {
    const { root, head } = featureRepo(loadOnlyYaml);
    put(root, report('load', 'pass', head), at('load'));
    const { d } = await decision(root);
    assert.equal(d.decision, 'merge', d.reasons.join('; '));
    assert.deepEqual(d.dast, []);
    assert.equal(d.load?.[0]?.state, 'pass');
  });
  it('without the policy, missing or stale evidence has no effect', async () => {
    const { root } = featureRepo(base);
    const none = await decision(root);
    assert.equal(none.d.decision, 'merge', none.d.reasons.join('; '));
    assert.deepEqual([none.d.load, none.d.dast], [[], []]);
    put(root, report('load', 'breach', older), at('load'));
    const { d } = await decision(root);
    assert.equal(d.decision, 'merge', d.reasons.join('; '));
    assert.equal(d.load?.[0]?.state, 'missing');
  });
  it('counts a report for another tree as missing (stale tree), also for an uncommitted edit', async () => {
    const { root, head } = featureRepo(requiredYaml);
    put(root, report('load', 'pass', { ...head, sha: 'b'.repeat(40) }), at('load'));
    put(root, report('dast', 'pass', head), at('dast'));
    const { d } = await decision(root);
    assert.equal(d.decision, 'blocked');
    assert.match(d.reasons.join('\n'), /load test not run: the evidence is stale: it was computed on commit/);
    assert.equal(d.dast?.[0]?.state, 'pass');
    // The same report is right for the commit, but the tree was edited after the run.
    put(root, report('load', 'pass', head), at('load'));
    write(root, 'apps/notes/main.go', 'package main // edited after the load test\n');
    const edited = await decision(root);
    assert.equal(edited.d.decision, 'blocked', edited.d.reasons.join('; '));
    assert.match(edited.d.reasons.join('\n'), /stale/);
  });
  it('ignores a report from a shared environment: it neither satisfies the policy nor blocks', async () => {
    const { root, head } = featureRepo(requiredYaml);
    put(root, report('load', 'pass', head, { sealed: false, environment: 'staging' }), at('load'));
    put(root, report('dast', 'pass', head), at('dast'));
    const required = await decision(root);
    assert.equal(required.d.decision, 'blocked');
    assert.match(required.d.reasons.join('\n'), /load test not run: the evidence ran against a shared environment/);
    assert.match(required.md, /ran in staging, which says nothing about this change's code: not counted/);
    // A breach measured against staging says nothing about this change's code, so it does not block.
    const optional = featureRepo(base);
    put(optional.root, report('dast', 'breach', optional.head, { sealed: false, environment: 'staging' }), at('dast'));
    const { d } = await decision(optional.root);
    assert.equal(d.decision, 'merge', d.reasons.join('; '));
    // ... and next to a sealed breach it hides nothing.
    put(optional.root, report('dast', 'breach', optional.head), 'evidence/other/dast.json');
    assert.equal((await decision(optional.root)).d.decision, 'blocked');
  });
  it('holds the change to the merge base policy: turning load and dast off in the pull request skips nothing', async () => {
    const root = monorepo(requiredYaml);
    git(root, 'checkout', '-q', '-b', 'feature');
    write(root, 'vgate.yaml', `${base}  load: off\n  dast: off\n`);
    write(root, 'apps/notes/main.go', 'package main // feature\n');
    git(root, 'commit', '-qam', 'feature');
    mkdirSync(join(root, 'evidence'), { recursive: true });
    const { d } = await decision(root);
    assert.equal(d.decision, 'blocked');
    assert.ok(
      d.reasons.some((r) => /^notes: load test not run/.test(r)),
      d.reasons.join('\n'),
    );
    assert.ok(
      d.reasons.some((r) => /^notes: security scan not run/.test(r)),
      d.reasons.join('\n'),
    );
    assert.deepEqual(d.policy, { autoMerge: 'low', load: 'required', dast: 'required' });
  });
  it('lets a pull request ask for more than the base does', async () => {
    const root = monorepo(base);
    git(root, 'checkout', '-q', '-b', 'feature');
    write(root, 'vgate.yaml', loadOnlyYaml);
    write(root, 'apps/notes/main.go', 'package main // feature\n');
    git(root, 'commit', '-qam', 'feature');
    mkdirSync(join(root, 'evidence'), { recursive: true });
    const { d } = await decision(root);
    assert.equal(d.decision, 'blocked');
    assert.match(d.reasons.join('\n'), /load test not run/);
  });
  it('never lets a malformed report pass', async () => {
    const forged: Array<[string, (head: TreeState) => unknown, RegExp]> = [
      ['an unknown verdict', (h) => report('load', 'pass', h, { verdict: 'great' as CheckVerdict }), /could not tell/],
      ['no findings array', (h) => report('load', 'pass', h, { findings: undefined as never }), /could not tell/],
      [
        'a block finding under a pass',
        (h) => report('load', 'pass', h, { findings: [finding('block')] }),
        /over its budget/,
      ],
      [
        'an approve finding under a pass',
        (h) => report('load', 'pass', h, { findings: [finding('approve')] }),
        /accepted alert expired/,
      ],
      ['no verdict at all', (h) => ({ ...report('load', 'pass', h), verdict: undefined }), /could not tell/],
    ];
    for (const [what, make, why] of forged) {
      const { root, head } = featureRepo(loadOnlyYaml);
      put(root, make(head), at('load'));
      const { d } = await decision(root);
      assert.notEqual(d.decision, 'merge', what);
      assert.match(d.reasons.join('\n'), why, what);
    }
  });
  it('lets the worse of two reports decide, and a stale file hide nothing', async () => {
    const { root, head } = featureRepo(requiredYaml);
    put(root, report('dast', 'pass', head), at('dast'));
    put(root, report('load', 'pass', head), 'evidence/a/load.json');
    put(root, report('load', 'breach', older), 'evidence/b/load.json');
    assert.equal((await decision(root)).d.decision, 'merge', 'a stale breach is not about this tree');
    put(root, report('load', 'breach', head), 'evidence/c/load.json');
    assert.equal((await decision(root)).d.decision, 'blocked');
  });
  it('never reads invariants evidence: it passes nothing, and a missing load test still blocks', async () => {
    const { root, head } = featureRepo(loadOnlyYaml);
    put(root, report('invariants', 'pass', head), 'evidence/notes/invariants.json');
    const { d } = await decision(root);
    assert.equal(d.decision, 'blocked');
    assert.match(d.reasons.join('\n'), /load test not run/);
    assert.ok(!d.evidence.read.concat(d.evidence.ignored).some((i) => /invariants/.test(i)), 'decide never reads it');
    // Even a violated invariant, in the evidence of a pull request, blocks nothing here: the gate runs them.
    const free = featureRepo(base);
    put(free.root, report('invariants', 'breach', free.head), 'evidence/notes/invariants.json');
    assert.equal((await decision(free.root)).d.decision, 'merge');
  });
  it('requires nothing of a change that touches no service source (docs only)', async () => {
    const root = monorepo(requiredYaml);
    git(root, 'checkout', '-q', '-b', 'docs');
    write(root, 'README.md', '# repo, better explained\n');
    git(root, 'commit', '-qam', 'docs');
    mkdirSync(join(root, 'evidence'), { recursive: true });
    const { d } = await decision(root);
    assert.equal(d.decision, 'merge', d.reasons.join('; '));
    assert.deepEqual([d.load, d.dast], [[], []]);
  });
  it('renders the comment with each review and missing line', () => {
    const md = renderMarkdown({
      schema: 'vgate.decision/1',
      decision: 'blocked',
      reasons: ['x'],
      base: 'main',
      mergeBase: 'mb',
      head: 'h',
      policy: { autoMerge: 'low' },
      risk: { tier: 'low', matches: [], low: 1, rules: 'built-in' },
      services: [],
      deploy: { environments: [], checks: [], breakingPolicy: 'needs-approval' } as unknown as Decision['deploy'],
      migrations: [],
      knownFailures: [],
      changedFiles: 1,
      evidence: { read: [], ignored: [] },
      load: [judgeCheck('load', 'notes', [report('load', 'needs-review', tree)], tree, false)],
      dast: [judgeCheck('dast', 'notes', undefined, tree, true)],
    });
    assert.match(md, /\*\*Load test\*\*[\s\S]*- notes: 🟡 a person must look/);
    assert.match(md, /\| needs a person \| 10202:\/login \| an accepted alert expired on 2026-12-01 \|/);
    assert.match(md, /\*\*Security scan \(DAST\)\*\*[\s\S]*- notes: ❌ not run, and the project requires it/);
  });
});

describe('round 2: not-applicable under a required policy', () => {
  for (const kind of KINDS) {
    it(`${kind}: a service that declares nothing to check needs a person while the policy requires it`, () => {
      const na = (required: boolean) =>
        judgeCheck(kind, 'notes', [report(kind, 'not-applicable', tree)], tree, required);
      const asked = na(true);
      assert.deepEqual([asked.state, asked.blocking], ['not-applicable', false]);
      assert.deepEqual(asked.reasons, [
        `notes: no ${kind} scenarios declared while policy.${kind} is required: a person confirms the service needs none`,
      ]);
      assert.deepEqual([na(false).reasons, na(false).blocking], [[], false], 'without the policy: nothing');
      // A current pass next to it is the worse of the two: nothing to confirm.
      const both = judgeCheck(
        kind,
        'notes',
        [report(kind, 'not-applicable', tree), report(kind, 'pass', tree)],
        tree,
        true,
      );
      assert.deepEqual([both.state, both.reasons], ['pass', []]);
    });
  }
  const lowRisk: RiskReport = { tier: 'low', matches: [], low: 1, rules: 'built-in' };
  const green: ServiceDecision = {
    name: 'notes',
    change: 'affected',
    gate: 'pass',
    guard: 'auto',
    failures: [],
    guardFindings: [],
    knownFailures: [],
  };
  it('decideFrom turns it into needs-approval, and merges without the policy', () => {
    const decideWith = (required: boolean) =>
      decideFrom({
        affected: ['notes'],
        risk: lowRisk,
        policy: { autoMerge: 'low' },
        services: [green],
        load: [judgeCheck('load', 'notes', [report('load', 'not-applicable', tree)], tree, required)],
      });
    assert.equal(decideWith(true).decision, 'needs-approval');
    assert.match(decideWith(true).reasons[0], /no load scenarios declared while policy\.load is required/);
    assert.equal(decideWith(false).decision, 'merge');
  });
});

describe('round 2: git-level', () => {
  const base = 'version: 0.2.0\nservicesDir: regression\npolicy:\n  autoMerge: low\n';
  function repo(vgate: string, onBranch?: (root: string) => void) {
    const root = mkdtempSync(join(tmpdir(), 'vgate-decide-checks2-'));
    dirs.push(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@example.invalid');
    git(root, 'config', 'user.name', 't');
    write(root, 'vgate.yaml', vgate);
    write(root, 'regression/notes/service.yaml', "spec: openapi.yaml\npaths: ['apps/notes/**']\n");
    write(root, 'regression/notes/openapi.yaml', 'openapi: 3.1.0\n');
    write(root, 'apps/notes/main.go', 'package main\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
    git(root, 'checkout', '-q', '-b', 'feature');
    onBranch?.(root);
    write(root, 'apps/notes/main.go', 'package main // feature\n');
    git(root, 'commit', '-qam', 'feature');
    const head = treeState(readProject(root));
    write(
      root,
      'evidence/notes/verdict.json',
      JSON.stringify({
        schema: 'vgate.verdict/1',
        service: 'notes',
        environment: 'local',
        verdict: 'pass',
        complete: true,
        startedAt: '2026-12-08T00:00:00.000Z',
        durationMs: 1,
        expectations: { 'regression/notes/openapi.yaml': sha256(root, 'regression/notes/openapi.yaml') },
        steps: [{ name: 'test', status: 'pass', exitCode: 0, durationMs: 1, log: 'x' }],
        tests: { total: 10, failed: 0, skipped: 0, failures: [], knownFailures: [] },
        coverage: { covered: 4, demanded: 4, excluded: 0, percent: 100, gaps: [], undocumented: [], untested: [] },
        evidence: {},
        commit: head,
      }),
    );
    write(
      root,
      'evidence/notes/guard.json',
      JSON.stringify({
        schema: 'vgate.guard/1',
        service: 'notes',
        base: 'main',
        decision: 'auto',
        findings: [],
        info: [],
        head,
      }),
    );
    return { root, head };
  }
  const decision = async (root: string) => {
    const result = await decide(readProject(root), { base: 'main', evidence: join(root, 'evidence') });
    return { d: result.data as Decision, md: readFileSync(join(root, 'reports/decision.md'), 'utf8') };
  };

  it('not-applicable: needs a person with the policy (also when the pull request switches it off), nothing without', async () => {
    for (const kind of KINDS) {
      const required = repo(`${base}  ${kind}: required\n`);
      write(
        required.root,
        `evidence/notes/${CHECKS[kind].file}`,
        JSON.stringify(report(kind, 'not-applicable', required.head)),
      );
      const asked = await decision(required.root);
      assert.equal(asked.d.decision, 'needs-approval', asked.d.reasons.join('; '));
      assert.ok(
        asked.d.reasons.includes(
          `notes: no ${kind} scenarios declared while policy.${kind} is required: a person confirms the service needs none`,
        ),
        asked.d.reasons.join('\n'),
      );
      assert.match(asked.md, /no scenarios declared while the policy requires the check/);

      const off = repo(`${base}  ${kind}: required\n`, (root) => write(root, 'vgate.yaml', `${base}  ${kind}: off\n`));
      write(off.root, `evidence/notes/${CHECKS[kind].file}`, JSON.stringify(report(kind, 'not-applicable', off.head)));
      assert.equal((await decision(off.root)).d.decision, 'needs-approval', `${kind}: switched off by the change`);

      const free = repo(base);
      write(
        free.root,
        `evidence/notes/${CHECKS[kind].file}`,
        JSON.stringify(report(kind, 'not-applicable', free.head)),
      );
      assert.equal((await decision(free.root)).d.decision, 'merge', `${kind}: no policy`);
    }
  });

  it('writes a document that is null, a number, an array or a string as ignored, for load, dast and an existing kind', async () => {
    const { root, head } = repo(base);
    for (const value of ['null', '7', '[]', '"x"']) {
      for (const name of ['load.json', 'dast.json', 'resources.json']) write(root, `evidence/notes/${name}`, value);
      const { d } = await decision(root);
      assert.equal(d.decision, 'merge', `${value}: ${d.reasons.join('; ')}`);
      assert.ok(
        d.evidence.ignored.some((i) => /load\.json \(not a JSON object\)/.test(i)),
        value,
      );
    }
    void head;
  });

  it('keeps the comment under 65536 characters with 10,000 findings, and the reasons to ten and a count', async () => {
    for (const kind of KINDS) {
      const { root, head } = repo(base);
      const findings = Array.from({ length: 10_000 }, (_, i) =>
        finding('block', `scenario${i}.p95`, `scenario ${i} p95 ${'x'.repeat(2_000)}`),
      );
      write(root, `evidence/notes/${CHECKS[kind].file}`, JSON.stringify(report(kind, 'breach', head, { findings })));
      const { d, md } = await decision(root);
      assert.equal(d.decision, 'blocked');
      assert.equal(d.reasons.length, 11, `${kind}: ten reasons and the count`);
      assert.equal(d.reasons[10], `notes: and 9990 more (see ${CHECKS[kind].file})`);
      assert.ok(
        d.reasons.every((r) => r.length < 450),
        'each reason is clipped',
      );
      assert.ok(md.length < 65_536, `${kind}: the comment is ${md.length} characters`);
      assert.match(md, /^<!-- vgate:decision -->/);
    }
  });
});

describe('round 2: caps and clipping', () => {
  it('judgeCheck lists ten reasons per service, then counts the rest, for breach and for approve findings', () => {
    for (const kind of KINDS) {
      const many = (severity: 'block' | 'approve') =>
        Array.from({ length: 25 }, (_, i) => finding(severity, `f${i}`, `finding ${i}`));
      const breach = judgeCheck(
        kind,
        'notes',
        [report(kind, 'breach', tree, { findings: many('block') })],
        tree,
        false,
      );
      assert.equal(breach.reasons.length, 11);
      assert.equal(breach.reasons[10], `notes: and 15 more (see ${CHECKS[kind].file})`);
      assert.equal(breach.findings.length, 25, 'every finding stays in the judgement for the tables');
      const review = judgeCheck(
        kind,
        'notes',
        [report(kind, 'needs-review', tree, { findings: many('approve') })],
        tree,
        false,
      );
      assert.equal(review.reasons.length, 11);
      const ten = judgeCheck(
        kind,
        'notes',
        [report(kind, 'breach', tree, { findings: many('block').slice(0, 10) })],
        tree,
        false,
      );
      assert.equal(ten.reasons.length, 10, 'ten need no count');
    }
  });
  it('resources reasons are capped the same way', () => {
    const findings = Array.from({ length: 30 }, (_, i) => ({
      kind: 'leak',
      signal: 'fds',
      severity: 'block',
      detail: `open files grew by ${i}`,
    }));
    const judged = judgeResources(
      'notes',
      {
        schema: 'vgate.resources/1',
        service: 'notes',
        verdict: 'breach',
        mergeBase: 'mb',
        commit: tree,
        findings,
        reasons: [],
      } as never,
      'mb',
      tree,
      false,
    );
    assert.equal(judged.reasons.length, 11);
    assert.equal(judged.reasons[10], 'notes: and 20 more (see resources.json)');
  });
  it('capComment cuts a long text at a line, keeps the marker, and leaves a short one alone', () => {
    assert.equal(capComment('short'), 'short');
    const long = `<!-- vgate:decision -->\n${'a line\n'.repeat(50_000)}`;
    const cut = capComment(long);
    assert.ok(cut.length < 65_536);
    assert.match(cut, /^<!-- vgate:decision -->/);
    assert.match(cut, /the comment was cut/);
  });
});

describe('round 2: inconclusive keeps its headline', () => {
  for (const kind of KINDS)
    it(`${kind}: an inconclusive report with approve findings lists the headline first`, () => {
      const r = judgeCheck(
        kind,
        'notes',
        [report(kind, 'inconclusive', tree, { findings: [finding('approve', 'x', 'an alert expired')] })],
        tree,
        false,
      );
      assert.equal(r.state, 'inconclusive');
      assert.match(r.reasons[0], /could not tell \(the generator reached 40 of 200/);
      assert.equal(r.reasons[1], `notes: ${WORD[kind]}: an alert expired`);
      assert.equal(r.reasons.length, 2);
    });
});

describe('round 2: untrusted words are never looked up on the prototype', () => {
  const words = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
  it('the comment shows the raw severity word, escaped, for load, dast and resources findings', () => {
    for (const word of words) {
      const odd = { severity: word, id: 'x_y', detail: `d ${word}` } as unknown as CheckFinding;
      const resourceOdd = {
        kind: 'leak',
        signal: word,
        severity: word,
        detail: `r ${word}`,
        base: 0,
        head: 1,
        limit: 2,
      };
      const md = renderMarkdown({
        schema: 'vgate.decision/1',
        decision: 'blocked',
        reasons: ['x'],
        base: 'main',
        mergeBase: 'mb',
        head: 'h',
        policy: { autoMerge: 'low' },
        risk: { tier: 'low', matches: [], low: 1, rules: 'built-in' },
        services: [],
        deploy: { configured: false, checks: [] },
        migrations: [],
        knownFailures: [],
        changedFiles: 1,
        evidence: { read: [], ignored: [] },
        load: [
          {
            service: 'notes',
            kind: 'load',
            state: 'breach',
            findings: [odd, finding('block')],
            reasons: ['x'],
            blocking: true,
          },
        ],
        dast: [
          { service: 'notes', kind: 'dast', state: 'needs-review', findings: [odd], reasons: ['x'], blocking: false },
        ],
        resources: [
          { service: 'notes', state: 'breach', findings: [resourceOdd as never], reasons: ['x'], blocking: true },
        ],
      });
      const escaped = word.replace(/_/g, '\\_');
      assert.ok(md.includes(`| ${escaped} | x\\_y | d ${escaped} |`), `${word}: ${md}`);
      assert.ok(md.includes(`| ${escaped} | ${escaped} | r ${escaped} |`) || md.includes(`${escaped} |`), word);
      assert.ok(!md.includes('function'), `${word}: a prototype member was printed`);
      assert.ok(!md.includes('[object Object]'), word);
    }
  });
});
