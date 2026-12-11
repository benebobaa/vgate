import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { readProject, type Policy } from '../framework/project.ts';
import type { ResourceFinding, ResourcesReport } from '../framework/resources/types.ts';
import { affectedServices, changeSet, computeAffected } from './affected.ts';
import { treeState, type TreeState } from './commit.ts';
import {
  currentWorst,
  decide,
  decideFrom,
  DECISION_MARKER,
  judgeMigrations,
  judgeMutation,
  judgeResources,
  mdCode,
  mdText,
  readEvidence,
  renderMarkdown,
  type Decision,
  type ResourcesCheck,
  type ServiceDecision,
} from './decide.ts';
import { matchesGlob } from './glob.ts';
import { STEPS } from './gate.ts';
import type { MigrationsReport } from './migrations.ts';
import type { MutationReport } from './mutate.ts';
import { EXIT } from './output.ts';
import { assessRisk, type RiskReport } from './risk.ts';

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function run(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** A monorepo: two services with `paths:`, their code under apps/, a shared lib, docs; base committed on main. */
function monorepo(vgate = 'version: 0.2.0\nservicesDir: regression\npolicy:\n  autoMerge: low\n'): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-decide-'));
  dirs.push(root);
  run(root, 'init', '-q', '-b', 'main');
  run(root, 'config', 'user.email', 't@example.invalid');
  run(root, 'config', 'user.name', 't');
  write(root, 'vgate.yaml', vgate);
  write(root, 'regression/notes/service.yaml', "spec: openapi.yaml\npaths: ['apps/notes/**']\n");
  write(root, 'regression/notes/openapi.yaml', 'openapi: 3.1.0\n');
  write(root, 'regression/orders/service.yaml', "spec: openapi.yaml\npaths: ['apps/orders/**', 'libs/shared/**']\n");
  write(root, 'regression/orders/openapi.yaml', 'openapi: 3.1.0\n');
  write(root, 'apps/notes/main.go', 'package main\n');
  write(root, 'apps/orders/main.go', 'package main\n');
  write(root, 'libs/shared/util.go', 'package shared\n');
  write(root, 'README.md', '# repo\n');
  run(root, 'add', '-A');
  run(root, 'commit', '-q', '-m', 'base');
  return root;
}

const sha = (root: string, path: string) =>
  createHash('sha256')
    .update(readFileSync(join(root, path)))
    .digest('hex');

function verdict(root: string, service: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 'vgate.verdict/1',
    service,
    environment: 'local',
    verdict: 'pass',
    complete: true,
    startedAt: '2026-11-18T00:00:00.000Z',
    durationMs: 1,
    expectations: { [`regression/${service}/openapi.yaml`]: sha(root, `regression/${service}/openapi.yaml`) },
    steps: [{ name: 'test', status: 'pass', exitCode: 0, durationMs: 1, log: 'x' }],
    tests: { total: 10, failed: 0, skipped: 0, failures: [], knownFailures: [] },
    coverage: { covered: 4, demanded: 4, excluded: 0, percent: 100, gaps: [], undocumented: [], untested: [] },
    evidence: {},
    ...overrides,
  });
}

const guardJson = (service: string, decision = 'auto', base = 'main', findings: unknown[] = []) =>
  JSON.stringify({ schema: 'vgate.guard/1', service, base, decision, findings, info: [] });

describe('matchesGlob', () => {
  it('reads *, ?, ** and {a,b} like .gitignore, over the whole path', () => {
    assert.ok(matchesGlob('db/migrations/001.sql', 'db/migrations/**'));
    assert.ok(matchesGlob('svc/internal/auth/token.go', '**/{auth,security}/**'));
    assert.ok(matchesGlob('auth/x.go', '**/{auth,security}/**'), '**/ matches zero directories');
    assert.ok(matchesGlob('.env.local', '**/{.env,.env.*}'));
    assert.ok(!matchesGlob('apps/notes/main.go', 'apps/*.go'), '* stays within a directory');
    assert.ok(matchesGlob('apps/a.go', 'apps/?.go'));
    assert.ok(!matchesGlob('authors/x.go', '**/auth/**'), 'a directory name matches whole, not as a prefix');
    assert.ok(matchesGlob('src/Data/Migrations/0001_Init.cs', '**/migrations/**'), 'case does not hide a path');
  });
});

describe('affectedServices', () => {
  const paths: Record<string, string[] | undefined> = {
    notes: ['apps/notes/**'],
    orders: ['apps/orders/**', 'libs/shared/**'],
  };
  const of = (files: string[], pathsOf = (s: string) => paths[s]) =>
    affectedServices(files, ['notes', 'orders'], '', 'regression', pathsOf).map((s) => s.name);

  it('maps code changes to the services whose paths cover them', () => {
    assert.deepEqual(of(['apps/notes/main.go']), ['notes']);
    assert.deepEqual(of(['libs/shared/util.go']), ['orders']);
  });
  it('affects a service through its own directory, and every service through vgate.yaml or shared test files', () => {
    assert.deepEqual(of(['regression/orders/tests/x.spec.ts']), ['orders']);
    assert.deepEqual(of(['vgate.yaml']), ['notes', 'orders']);
    assert.deepEqual(of(['regression/tsconfig.json']), ['notes', 'orders']);
  });
  it('leaves a docs-only change with no affected service', () => {
    assert.deepEqual(of(['README.md', 'docs/guide.md']), []);
  });
  it('treats a service without paths: as depending on every change outside the other services', () => {
    const noPaths = (s: string) => (s === 'notes' ? undefined : paths[s]);
    assert.deepEqual(of(['README.md'], noPaths), ['notes']);
    assert.deepEqual(
      of(['regression/orders/tests/x.spec.ts'], noPaths),
      ['orders'],
      'another service is not a dependency',
    );
  });
});

describe('computeAffected (git)', () => {
  it('reads commits, uncommitted and untracked changes since the merge base, and lists deleted services', () => {
    const root = monorepo();
    run(root, 'checkout', '-q', '-b', 'feature');
    write(root, 'apps/notes/main.go', 'package main // changed\n');
    run(root, 'commit', '-qam', 'notes');
    write(root, 'libs/shared/new.go', 'package shared\n'); // untracked
    rmSync(join(root, 'regression/notes'), { recursive: true });
    write(root, 'apps/notes/main.go', 'package main // again\n');
    const project = readProject(root);
    const change = changeSet(project, 'main');
    assert.ok(!('result' in change));
    const report = computeAffected(project, change);
    assert.ok(report.changedFiles.includes('libs/shared/new.go'), 'untracked files count');
    assert.deepEqual(
      report.services.map((s) => s.name),
      ['orders'],
    );
    assert.deepEqual(report.deleted, ['notes']);
  });
  it('refuses to answer when git cannot list the change, rather than reporting an empty one', () => {
    const root = monorepo();
    run(root, 'checkout', '-q', '-b', 'feature');
    const tree = run(root, 'rev-parse', 'main^{tree}');
    rmSync(join(root, '.git/objects', tree.slice(0, 2), tree.slice(2)), { force: true });
    const change = changeSet(readProject(root), 'main');
    assert.ok('result' in change, 'a missing base tree is not "no change"');
    assert.equal(change.result.exitCode, EXIT.notReady);
  });
  it("sees paths git would quote (non-ASCII) and a submodule bump under a service's paths", () => {
    const root = monorepo();
    const lib = mkdtempSync(join(tmpdir(), 'vgate-sub-'));
    dirs.push(lib);
    run(lib, 'init', '-q', '-b', 'main');
    write(lib, 'x.go', 'package x\n');
    run(lib, 'add', '-A');
    run(lib, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'one');
    run(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'libs/shared/vendored');
    run(root, 'commit', '-q', '-m', 'submodule');
    run(root, 'checkout', '-q', '-b', 'feature');
    write(lib, 'x.go', 'package x // two\n');
    run(lib, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-qam', 'two');
    run(join(root, 'libs/shared/vendored'), 'pull', '-q', 'origin', 'main');
    write(root, 'apps/notes/übersicht.go', 'package main\n');
    write(root, '.github/workflows/çi.yml', 'on: push\n');
    run(root, 'add', '-A');
    run(root, 'commit', '-q', '-m', 'feature');
    const project = readProject(root);
    const change = changeSet(project, 'main');
    assert.ok(!('result' in change));
    assert.deepEqual(change.files, ['.github/workflows/çi.yml', 'apps/notes/übersicht.go', 'libs/shared/vendored/']);
    assert.deepEqual(
      computeAffected(project, change).services.map((s) => s.name),
      ['notes', 'orders'],
    );
    assert.equal(assessRisk(change.files, project.risk).tier, 'high', 'a new workflow is a judge file');
  });
});

describe('assessRisk', () => {
  const tier = (files: string[], rules?: Parameters<typeof assessRisk>[1]) => assessRisk(files, rules).tier;

  it('uses the built-in rules without a risk: block', () => {
    assert.equal(tier(['services/api/db/migrations/0042_add.sql']), 'high');
    assert.equal(tier(['internal/billing/charge.go']), 'high');
    assert.equal(tier(['go.sum']), 'medium');
    assert.equal(tier(['internal/notes/list.go']), 'low');
    assert.equal(tier(['internal/billing/README.md']), 'low', 'documentation first, wherever it lives');
  });
  it('keeps the judge files high whatever the project says, and lets the first matching rule win', () => {
    const rules = [
      { tier: 'low' as const, path: '**' },
      { tier: 'high' as const, path: 'db/**' },
    ];
    assert.equal(tier(['vgate.yaml'], rules), 'high');
    assert.equal(tier(['.github/workflows/ci.yml'], rules), 'high');
    assert.equal(tier(['db/x.sql'], rules), 'low', 'the earlier low rule matched first');
  });
  it('is the highest tier of the change and lists what placed it there', () => {
    const report = assessRisk(['README.md', 'go.sum', 'db/migrations/1.sql'], undefined);
    assert.equal(report.tier, 'high');
    assert.deepEqual(
      report.matches.map((m) => [m.file, m.tier]),
      [
        ['db/migrations/1.sql', 'high'],
        ['go.sum', 'medium'],
      ],
    );
    assert.equal(report.low, 1);
  });
});

describe('decideFrom', () => {
  const lowRisk: RiskReport = { tier: 'low', matches: [], low: 1, rules: 'built-in' };
  const policy: Policy = { autoMerge: 'low' };
  const svc = (overrides: Partial<ServiceDecision> = {}): ServiceDecision => ({
    name: 'notes',
    change: 'affected',
    gate: 'pass',
    guard: 'auto',
    failures: [],
    guardFindings: [],
    knownFailures: [],
    ...overrides,
  });
  const decision = (services: ServiceDecision[], risk = lowRisk, p = policy) =>
    decideFrom({
      affected: services.filter((s) => s.change === 'affected').map((s) => s.name),
      risk,
      policy: p,
      services,
    }).decision;

  it('merges a green, unweakened, low-risk change', () => {
    assert.equal(decision([svc()]), 'merge');
  });
  it('blocks on a failed gate or missing evidence, before anything else', () => {
    assert.equal(decision([svc({ gate: 'fail', gateDetail: 'test' })]), 'blocked');
    assert.equal(decision([svc({ gate: 'missing', gateDetail: 'none', guard: 'needs-human' })]), 'blocked');
  });
  it('asks a human when the guard found weakened expectations or did not run, or a service was deleted', () => {
    assert.equal(decision([svc({ guard: 'needs-human' })]), 'needs-approval');
    assert.equal(decision([svc({ guard: 'missing', guardDetail: 'no guard' })]), 'needs-approval');
    assert.equal(decision([svc(), svc({ name: 'orders', change: 'deleted', gate: 'missing' })]), 'needs-approval');
  });
  it('asks a human when the change is riskier than the policy allows, and always under autoMerge: none', () => {
    const high: RiskReport = { tier: 'high', matches: [], low: 0, rules: 'built-in' };
    assert.equal(decision([svc()], high), 'needs-approval');
    assert.equal(decision([svc()], lowRisk, { autoMerge: 'none' }), 'needs-approval');
    assert.equal(decision([svc()], high, { autoMerge: 'high' }), 'merge');
  });
  it("asks a human for a change to the judge's own files even under autoMerge: high", () => {
    const judge = assessRisk(['CODEOWNERS', 'src/x.go'], undefined);
    assert.equal(decision([svc()], judge, { autoMerge: 'high' }), 'needs-approval');
    assert.equal(decision([svc()], assessRisk(['db/migrations/1.sql'], undefined), { autoMerge: 'high' }), 'merge');
  });
  it('merges a change that affects no service, saying so', () => {
    const result = decideFrom({ affected: [], risk: lowRisk, policy, services: [] });
    assert.deepEqual(result, { decision: 'merge', reasons: ['no service is affected by this change'] });
  });
});

describe('decide (git and evidence files)', () => {
  function featureRepo(): string {
    const root = monorepo();
    run(root, 'checkout', '-q', '-b', 'feature');
    write(root, 'apps/notes/main.go', 'package main // feature\n');
    run(root, 'commit', '-qam', 'feature');
    return root;
  }

  it('merges with a current, passing verdict and an auto guard, and writes the comment', async () => {
    const root = featureRepo();
    const head = treeState(readProject(root));
    write(root, 'evidence/notes/verdict.json', verdict(root, 'notes', { commit: head }));
    write(root, 'evidence/notes/guard.json', JSON.stringify({ ...(JSON.parse(guardJson('notes')) as object), head }));
    const result = await decide(readProject(root), { base: 'main', evidence: join(root, 'evidence') });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    const md = readFileSync(join(root, 'reports/decision.md'), 'utf8');
    assert.ok(md.startsWith(DECISION_MARKER));
    assert.match(md, /Verified: may merge/);
    assert.equal((JSON.parse(readFileSync(join(root, 'reports/decision.json'), 'utf8')) as Decision).decision, 'merge');
  });
  it('blocks when the verdict was computed against other expectations (stale evidence)', async () => {
    const root = featureRepo();
    write(root, 'evidence/notes/verdict.json', verdict(root, 'notes'));
    write(root, 'evidence/notes/guard.json', guardJson('notes'));
    write(root, 'regression/notes/openapi.yaml', 'openapi: 3.1.0\n# changed after the gate\n');
    const result = await decide(readProject(root), { base: 'main', evidence: join(root, 'evidence') });
    assert.equal((result.data as Decision).decision, 'blocked');
    assert.match((result.data as Decision).reasons[0], /stale/);
  });
  it('does not accept a guard that compared with another base', async () => {
    const root = featureRepo();
    const head = treeState(readProject(root));
    write(root, 'evidence/notes/verdict.json', verdict(root, 'notes', { commit: head }));
    write(
      root,
      'evidence/notes/guard.json',
      JSON.stringify({ ...(JSON.parse(guardJson('notes', 'auto', 'feature')) as object), head }),
    );
    const result = await decide(readProject(root), { base: 'main', evidence: join(root, 'evidence') });
    assert.equal((result.data as Decision).decision, 'needs-approval');
    assert.equal(result.exitCode, EXIT.failed);
  });
  it('lets a failing or partial verdict win over another file that claims a pass, whatever its date', async () => {
    for (const [first, second] of [
      ['a', 'z'],
      ['z', 'a'],
    ]) {
      const root = featureRepo();
      write(root, `evidence/${first}/notes/verdict.json`, verdict(root, 'notes', { verdict: 'fail' }));
      const forged = verdict(root, 'notes', { startedAt: '9999-01-01T00:00:00.000Z' });
      write(root, `evidence/${second}/notes/verdict.json`, forged);
      write(root, 'evidence/notes/guard.json', guardJson('notes'));
      const result = await decide(readProject(root), { base: 'main', evidence: join(root, 'evidence') });
      assert.equal((result.data as Decision).decision, 'blocked', `${first} fails, ${second} claims a pass`);
    }
  });
  it('removes an earlier decision before deciding, so a run that stops early leaves none behind', async () => {
    const root = featureRepo();
    write(root, 'reports/decision.json', '{"decision":"merge"}');
    write(root, 'regression/notes/service.yaml', 'paths: not-a-list\n');
    await assert.rejects(() => decide(readProject(root), { base: 'main', evidence: join(root, 'regression') }));
    assert.ok(!existsSync(join(root, 'reports/decision.json')));
  });
  it('blocks on a partial gate run', async () => {
    const root = featureRepo();
    write(root, 'evidence/notes/verdict.json', verdict(root, 'notes', { complete: false }));
    write(root, 'evidence/notes/guard.json', guardJson('notes'));
    assert.equal(
      ((await decide(readProject(root), { base: 'main', evidence: join(root, 'evidence') })).data as Decision).decision,
      'blocked',
    );
  });
});

describe('decide: evidence bound to the commit', () => {
  function featureRepo(): string {
    const root = monorepo();
    run(root, 'checkout', '-q', '-b', 'feature');
    write(root, 'apps/notes/main.go', 'package main // feature\n');
    run(root, 'commit', '-qam', 'feature');
    return root;
  }
  /** Evidence as CI makes it: verdict and guard taken on the tree as it is now. */
  function evidenceNow(root: string, overrides: Record<string, unknown> = {}): void {
    const head = treeState(readProject(root));
    write(root, 'evidence/notes/verdict.json', verdict(root, 'notes', { commit: head, ...overrides }));
    write(root, 'evidence/notes/guard.json', JSON.stringify({ ...(JSON.parse(guardJson('notes')) as object), head }));
  }
  const decision = async (root: string) =>
    (await decide(readProject(root), { base: 'main', evidence: join(root, 'evidence') })).data as Decision;

  it('merges on evidence taken on this commit and this tree (vgate output and the evidence itself do not count)', async () => {
    const root = featureRepo();
    evidenceNow(root);
    // Written by vgate after the gate ran: reports and generated types are its output, not the code under judgement.
    write(root, 'reports/stack/notes.log', 'vgate output, not part of the change');
    write(root, 'regression/notes/generated/openapi.ts', 'export {};');
    const d = await decision(root);
    assert.equal(d.decision, 'merge', d.reasons.join('; '));
    assert.equal(d.services[0].gateDetail, undefined);
  });
  it('blocks on a verdict from an earlier commit, and asks again for a guard from one', async () => {
    const root = featureRepo();
    evidenceNow(root);
    write(root, 'apps/notes/main.go', 'package main // pushed after the gate\n');
    run(root, 'commit', '-qam', 'later push');
    const d = await decision(root);
    assert.equal(d.decision, 'blocked');
    assert.match(d.services[0].gateDetail ?? '', /computed on commit [0-9a-f]{12}, this is [0-9a-f]{12}/);
    assert.match(d.services[0].guardDetail ?? '', /stale/);
  });
  it('blocks on a verdict when the working tree changed after the gate ran', async () => {
    const root = featureRepo();
    evidenceNow(root);
    write(root, 'apps/notes/main.go', 'package main // edited, not committed\n');
    const d = await decision(root);
    assert.equal(d.decision, 'blocked');
    assert.match(d.services[0].gateDetail ?? '', /working tree changed/);
  });
  it('never counts evidence that names no commit inside git: a change can commit such a file itself', async () => {
    for (const commit of [undefined, { sha: null, dirty: false, fingerprint: null }]) {
      const root = featureRepo();
      evidenceNow(root, { commit });
      const d = await decision(root);
      assert.equal(d.decision, 'blocked', d.reasons.join('; '));
      assert.match(d.services[0].gateDetail ?? '', /not bound to a commit/);
    }
  });
  it('records no commit outside git, and a full sha with a clean or dirty state inside', () => {
    const plain = mkdtempSync(join(tmpdir(), 'vgate-tree-'));
    dirs.push(plain);
    write(plain, 'vgate.yaml', 'version: 0.2.0\n');
    assert.deepEqual(treeState(readProject(plain)), { sha: null, dirty: false, fingerprint: null });
    const root = featureRepo();
    const clean = treeState(readProject(root));
    assert.match(clean.sha ?? '', /^[0-9a-f]{40}$/);
    assert.equal(clean.dirty, false);
    write(root, 'apps/notes/new.go', 'package main\n');
    const dirty = treeState(readProject(root));
    assert.equal(dirty.sha, clean.sha);
    assert.equal(dirty.dirty, true);
    assert.notEqual(dirty.fingerprint, clean.fingerprint);
  });
});

describe('decision comment escaping', () => {
  const hostile =
    'a|b`c\n<img src=x onerror=alert(1)> [click](http://evil.invalid) ![](http://t.invalid) @everyone <!-- vgate:decision -->';
  const md = renderMarkdown({
    schema: 'vgate.decision/1',
    decision: 'blocked',
    reasons: [`${hostile}: gate failed`],
    base: 'main',
    mergeBase: 'abc',
    head: 'def',
    policy: { autoMerge: 'low' },
    risk: {
      tier: 'high',
      matches: [{ file: hostile, tier: 'high', rule: 'x', reason: hostile }],
      low: 0,
      rules: 'built-in',
    },
    services: [
      {
        name: hostile,
        change: 'affected',
        gate: 'fail',
        gateDetail: hostile,
        guard: 'needs-human',
        tests: { total: 1, failed: 1, knownFailures: 0 },
        failures: [{ id: 'X-1', title: hostile, file: hostile, line: 3, message: hostile }],
        guardFindings: [{ rule: 'tests-weakened', file: hostile, detail: hostile }],
        knownFailures: [{ id: hostile, ticket: hostile, title: hostile }],
      },
    ],
    knownFailures: [{ id: hostile, ticket: hostile, title: hostile, service: hostile }],
    resources: [
      {
        service: hostile,
        state: 'breach',
        findings: [{ signal: hostile, kind: 'leak', severity: 'block', operation: hostile, detail: hostile, base: 1 }],
        reasons: [hostile],
        blocking: true,
      },
      { service: hostile, state: 'missing', findings: [], reasons: [hostile], blocking: true },
    ],
    changedFiles: 1,
    detailsUrl: 'javascript:alert(1)',
    evidence: { read: [], ignored: [] },
  } as unknown as Decision);

  // Code spans show their content literally (no HTML, links or mentions there): judge the text outside them.
  const outsideCode = (text: string) => text.replace(/(?<![\\`])(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, '');
  it('keeps every hostile value on its own line, as text: no HTML, links, images, mentions or second marker', () => {
    const lines = md.split('\n');
    assert.equal(lines[0], DECISION_MARKER);
    assert.equal(md.split(DECISION_MARKER).length, 2, 'the marker appears once, at the top');
    const text = outsideCode(md.slice(DECISION_MARKER.length));
    assert.ok(!/<img|<!--/.test(text), 'no raw HTML or comment');
    for (const line of lines.filter((l) => l.includes('onerror')))
      assert.match(line, /^( {2})?(- |\| |\*\*)/, `stays inside its list item, row or heading: ${line}`);
    assert.ok(!/(^|[^\\])\[click/.test(text), 'no link');
    assert.ok(!/(^|[^\\])!\[/.test(text), 'no image');
    assert.ok(!text.includes('@everyone'), 'no mention');
    assert.ok(!md.includes('javascript:'), 'only an http(s) details link');
  });
  it('keeps the table to its five columns', () => {
    const row = md.split('\n').find((l) => l.startsWith('| ') && l.includes('onerror'));
    assert.ok(row);
    assert.equal(row.replace(/\\\|/g, '').split('|').length - 1, 6);
  });
  it('keeps the resource findings table to its six columns', () => {
    const row = md.split('\n').find((l) => l.startsWith('| blocks |'));
    assert.ok(row);
    assert.equal(row.replace(/\\\|/g, '').split('|').length - 1, 7);
  });
  it('fences code spans past any backtick run, on one line', () => {
    assert.equal(mdCode('a`b'), '``a`b``');
    assert.equal(mdCode('`x'), '`` `x ``');
    assert.equal(mdCode('a\nb'), '`a b`');
    assert.equal(mdText('<b>|x\ny'), '&lt;b&gt;\\|x y');
  });
});

describe('renderMarkdown', () => {
  it('names failures by scenario and guard findings in plain words', () => {
    const md = renderMarkdown({
      schema: 'vgate.decision/1',
      decision: 'blocked',
      reasons: ['notes: gate failed (failed: test)'],
      deploy: { configured: false, checks: [] },
      migrations: [],
      base: 'main',
      mergeBase: 'abc',
      head: 'def',
      policy: { autoMerge: 'low' },
      risk: {
        tier: 'medium',
        matches: [{ file: 'go.sum', tier: 'medium', rule: 'x', reason: 'dependencies' }],
        low: 0,
        rules: 'built-in',
      },
      services: [
        {
          name: 'notes',
          change: 'affected',
          gate: 'fail',
          gateDetail: 'failed: test',
          guard: 'needs-human',
          tests: { total: 3, failed: 1, knownFailures: 0 },
          failures: [{ id: 'CRT-201', title: 't', file: 'notes.spec.ts', line: 12, message: 'POST /notes -> 500' }],
          guardFindings: [
            { rule: 'tests-weakened', file: 'regression/notes/tests/notes.spec.ts', detail: 'assertions 5 -> 3' },
          ],
          knownFailures: [],
        },
      ],
      knownFailures: [],
      changedFiles: 2,
      evidence: { read: [], ignored: [] },
    });
    assert.match(md, /❌ Blocked/);
    assert.match(md, /`CRT-201` `notes\.spec\.ts:12`: POST \/notes -&gt; 500/);
    assert.match(md, /Tests were removed or now check less/);
    assert.match(md, /medium: `go\.sum` \(dependencies\)/);
    assert.ok(!md.includes('{'), 'no raw JSON');
  });
});

describe('vgate.yaml policy and risk', () => {
  const project = (text: string) => {
    const root = mkdtempSync(join(tmpdir(), 'vgate-policy-'));
    dirs.push(root);
    write(root, 'vgate.yaml', text);
    return () => readProject(root);
  };
  it('defaults to every change needing a human, and reads tiers in the order written', () => {
    assert.deepEqual(project('version: 1.0.0\n')().policy, { autoMerge: 'none' });
    const read = project(
      "policy: { autoMerge: medium }\nrisk:\n  low: ['docs/**']\n  high: [{ path: 'db/**', reason: schema }]\n",
    )();
    assert.deepEqual(read.policy, { autoMerge: 'medium' });
    assert.deepEqual(read.risk, [
      { tier: 'low', path: 'docs/**', reason: undefined },
      { tier: 'high', path: 'db/**', reason: 'schema' },
    ]);
  });
  it('reads policy.resources: required, and off or absent as not required', () => {
    assert.deepEqual(project('policy: { autoMerge: low, resources: required }\n')().policy, {
      autoMerge: 'low',
      resources: 'required',
    });
    assert.deepEqual(project('policy: { autoMerge: low, resources: off }\n')().policy, { autoMerge: 'low' });
    assert.deepEqual(project('policy: { autoMerge: low }\n')().policy, { autoMerge: 'low' });
    assert.throws(project('policy: { resources: always }\n'), /policy\.resources must be required or off/);
    assert.throws(project('policy: { resources: true }\n'), /policy\.resources must be required or off/);
  });
  it('reads policy.load and policy.dast: required, and off or absent as not required', () => {
    assert.deepEqual(project('policy: { autoMerge: low, load: required, dast: required }\n')().policy, {
      autoMerge: 'low',
      load: 'required',
      dast: 'required',
    });
    assert.deepEqual(project('policy: { autoMerge: low, dast: required }\n')().policy, {
      autoMerge: 'low',
      dast: 'required',
    });
    assert.deepEqual(project('policy: { autoMerge: low, load: off, dast: off }\n')().policy, { autoMerge: 'low' });
    assert.deepEqual(project('policy: { autoMerge: low, load: }\n')().policy, { autoMerge: 'low' });
    for (const name of ['load', 'dast']) {
      assert.throws(project(`policy: { ${name}: always }\n`), new RegExp(`policy\\.${name} must be required or off`));
      assert.throws(project(`policy: { ${name}: true }\n`), new RegExp(`policy\\.${name} must be required or off`));
      assert.throws(project(`policy: { ${name}: false }\n`), new RegExp(`policy\\.${name} must be required or off`));
    }
  });
  it('refuses an unknown tier or policy value with the field named', () => {
    assert.throws(project('policy: { autoMerge: always }\n'), /policy\.autoMerge/);
    assert.throws(project('risk: { critical: [] }\n'), /risk\.critical is not a tier/);
    assert.throws(project('risk: { high: [{ reason: x }] }\n'), /risk\.high\[0\] needs a path/);
  });
});

describe('resource budgets (docs/resources.md)', () => {
  const tree: TreeState = { sha: 'a'.repeat(40), dirty: false, fingerprint: 'f' };
  const finding = (
    severity: ResourceFinding['severity'],
    overrides: Partial<ResourceFinding> = {},
  ): ResourceFinding => ({
    signal: 'fds',
    kind: severity === 'block' ? 'leak' : severity === 'approve' ? 'regression' : 'improvement',
    severity,
    detail:
      severity === 'block'
        ? 'open file descriptors grew by 4 per round on the change (0 on the base): a leak'
        : severity === 'approve'
          ? 'POST /orders p95 went from 12 ms to 19 ms (+58%, budget 20%)'
          : 'GET /orders got faster: 30 ms -> 20 ms',
    base: 0,
    head: 4,
    limit: 2,
    ...overrides,
  });
  const FINDINGS: Record<ResourcesReport['verdict'], ResourceFinding[]> = {
    pass: [finding('note')],
    'not-applicable': [],
    regressed: [finding('approve', { signal: 'latency', operation: 'POST /orders', base: 12, head: 19, limit: 20 })],
    breach: [finding('block'), finding('note')],
    inconclusive: [],
  };
  function report(
    verdict: ResourcesReport['verdict'],
    mergeBase: string,
    commit: TreeState,
    overrides: Partial<ResourcesReport> = {},
  ): ResourcesReport {
    return {
      schema: 'vgate.resources/1',
      service: 'notes',
      verdict,
      mergeBase,
      commit,
      startedAt: '2026-11-29T00:00:00.000Z',
      durationMs: 1,
      budgets: {
        workload: { rounds: 5 },
        latency: { regressPct: 20, minDeltaMs: 5 },
        memory: { regressPct: 25, leakMbPerRound: 2 },
        cpu: { regressPct: 30 },
        handles: { tolerance: 2 },
        queries: { regressPct: 10, minDelta: 5 },
        calls: { regressPct: 10, minDelta: 2 },
        bytes: { regressPct: 25, minDelta: 1024 },
      },
      how: 'declared',
      sides: { base: null, head: null },
      findings: FINDINGS[verdict],
      reasons:
        verdict === 'inconclusive' ? ["the change's own workload failed in round 2 (3 of 40 tests)"] : [`${verdict}`],
      ...overrides,
    };
  }

  describe('judgeResources', () => {
    it('blocks on a breach whether or not the project required it, naming each blocking finding', () => {
      for (const required of [true, false]) {
        const r = judgeResources('notes', report('breach', 'mb', tree), 'mb', tree, required);
        assert.equal(r.state, 'breach');
        assert.equal(r.blocking, true);
        assert.deepEqual(r.reasons, [`notes: ${FINDINGS.breach[0].detail}`]);
        assert.equal(r.findings.length, 2, 'notes are kept for the comment');
      }
    });
    it('asks a person for a regression or an inconclusive run, and nothing of a pass or not-applicable', () => {
      const regressed = judgeResources('notes', report('regressed', 'mb', tree), 'mb', tree, false);
      assert.deepEqual([regressed.state, regressed.blocking], ['regressed', false]);
      assert.deepEqual(regressed.reasons, [`notes: ${FINDINGS.regressed[0].detail}`]);
      const inconclusive = judgeResources('notes', report('inconclusive', 'mb', tree), 'mb', tree, true);
      assert.deepEqual([inconclusive.state, inconclusive.blocking], ['inconclusive', false]);
      assert.match(inconclusive.reasons[0], /could not tell \(the change's own workload failed/);
      for (const verdict of ['pass', 'not-applicable'] as const) {
        const r = judgeResources('notes', report(verdict, 'mb', tree), 'mb', tree, true);
        assert.deepEqual([r.state, r.blocking, r.reasons], [verdict, false, []]);
      }
    });
    it('counts no, stale or other-base evidence as missing: blocking only when required', () => {
      const cases: Array<[string, ResourcesReport | undefined, RegExp]> = [
        ['none', undefined, /no resources\.json/],
        ['another base', report('pass', 'other', tree), /another base/],
        ['another commit', report('pass', 'mb', { ...tree, sha: 'b'.repeat(40) }), /stale: it was computed on commit/],
        ['an edited tree', report('pass', 'mb', { ...tree, dirty: true, fingerprint: 'g' }), /stale: the working tree/],
        ['no commit', report('pass', 'mb', { sha: null, dirty: false, fingerprint: null }), /not bound to a commit/],
      ];
      for (const [what, evidence, why] of cases) {
        const required = judgeResources('notes', evidence, 'mb', tree, true);
        assert.deepEqual([required.state, required.blocking], ['missing', true], what);
        assert.match(required.reasons[0], /^notes: resource budgets not measured: /, what);
        assert.match(required.reasons[0], why, what);
        assert.match(required.reasons[0], /run vgate resources --service notes --base <base>/, what);
        const optional = judgeResources('notes', evidence, 'mb', tree, false);
        assert.deepEqual([optional.state, optional.blocking], ['missing', false], what);
      }
      assert.equal(
        judgeResources('notes', report('breach', 'mb', { ...tree, sha: 'b'.repeat(40) }), 'mb', tree, false).blocking,
        false,
        'a stale breach says nothing about this tree',
      );
    });
    it('never takes the verdict field over its findings, nor an unknown verdict for a pass', () => {
      const forged = report('pass', 'mb', tree, { findings: [finding('block')] });
      assert.equal(judgeResources('notes', forged, 'mb', tree, false).state, 'breach');
      const quiet = report('not-applicable', 'mb', tree, { findings: [finding('approve')] });
      assert.equal(judgeResources('notes', quiet, 'mb', tree, false).state, 'regressed');
      const odd = report('pass', 'mb', tree, { verdict: 'great' as ResourcesReport['verdict'] });
      assert.equal(judgeResources('notes', odd, 'mb', tree, false).state, 'inconclusive');
    });
  });

  describe('decideFrom', () => {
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
    const decideWith = (check: ResourcesCheck) =>
      decideFrom({
        affected: ['notes'],
        risk: lowRisk,
        policy: { autoMerge: 'low' },
        services: [green],
        resources: [check],
      });
    const judged = (verdict: ResourcesReport['verdict'] | undefined, required = false) =>
      judgeResources('notes', verdict && report(verdict, 'mb', tree), 'mb', tree, required);

    it('blocks a breach, asks for a regression or an inconclusive run, merges a pass', () => {
      assert.equal(decideWith(judged('breach')).decision, 'blocked');
      assert.equal(decideWith(judged('regressed')).decision, 'needs-approval');
      assert.equal(decideWith(judged('inconclusive')).decision, 'needs-approval');
      assert.deepEqual(decideWith(judged('regressed')).reasons, [`notes: ${FINDINGS.regressed[0].detail}`]);
      assert.equal(decideWith(judged('pass')).decision, 'merge');
      assert.equal(decideWith(judged('not-applicable')).decision, 'merge');
    });
    it('blocks on missing evidence only when it is required', () => {
      const blocked = decideWith(judged(undefined, true));
      assert.equal(blocked.decision, 'blocked');
      assert.match(blocked.reasons[0], /resource budgets not measured/);
      assert.equal(decideWith(judged(undefined, false)).decision, 'merge');
    });
  });

  describe('evidence', () => {
    const write2 = (dir: string, files: Array<[string, ResourcesReport]>) => {
      for (const [name, r] of files) {
        mkdirSync(join(dir, name), { recursive: true });
        writeFileSync(join(dir, name, 'resources.json'), JSON.stringify(r));
      }
    };
    it('of two reports for one service the worse wins, in either order', () => {
      const pairs: Array<[ResourcesReport['verdict'], ResourcesReport['verdict']]> = [
        ['breach', 'pass'],
        ['inconclusive', 'regressed'],
        ['regressed', 'pass'],
        ['pass', 'not-applicable'],
        ['regressed', 'not-applicable'],
      ];
      for (const [worse, better] of pairs)
        for (const order of [
          [worse, better],
          [better, worse],
        ]) {
          const dir = mkdtempSync(join(tmpdir(), 'vgate-res-evidence-'));
          dirs.push(dir);
          write2(dir, [
            ['a', report(order[0], 'mb', tree)],
            ['b', report(order[1], 'mb', tree)],
          ]);
          const evidence = readEvidence(dir, dir);
          assert.equal(evidence.resources.get('notes')?.verdict, worse, `${order.join(' then ')}`);
          assert.equal(evidence.read.length, 2);
        }
    });
    it('ranks a report by its findings too: a pass with a blocking finding is a breach', () => {
      const dir = mkdtempSync(join(tmpdir(), 'vgate-res-evidence-'));
      dirs.push(dir);
      write2(dir, [
        ['a', report('pass', 'mb', tree, { findings: [finding('block')] })],
        ['b', report('regressed', 'mb', tree)],
      ]);
      assert.equal(readEvidence(dir, dir).resources.get('notes')?.findings[0]?.severity, 'block');
    });
  });

  describe('decide (git and evidence files)', () => {
    const requiredYaml = 'version: 0.2.0\nservicesDir: regression\npolicy:\n  autoMerge: low\n  resources: required\n';
    /** A feature branch that changes the notes service's code. */
    function featureRepo(vgate?: string): { root: string; head: TreeState; mergeBase: string } {
      const root = monorepo(vgate);
      run(root, 'checkout', '-q', '-b', 'feature');
      write(root, 'apps/notes/main.go', 'package main // feature\n');
      run(root, 'commit', '-qam', 'feature');
      const head = treeState(readProject(root));
      write(root, 'evidence/notes/verdict.json', verdict(root, 'notes', { commit: head }));
      write(root, 'evidence/notes/guard.json', JSON.stringify({ ...(JSON.parse(guardJson('notes')) as object), head }));
      return { root, head, mergeBase: run(root, 'merge-base', 'main', 'HEAD') };
    }
    const decision = async (root: string) => {
      const result = await decide(readProject(root), { base: 'main', evidence: join(root, 'evidence') });
      return { result, d: result.data as Decision, md: readFileSync(join(root, 'reports/decision.md'), 'utf8') };
    };
    const evidence = (root: string, r: ResourcesReport, at = 'evidence/notes/resources.json') =>
      write(root, at, JSON.stringify(r));

    it('blocks on a measured breach without the policy, and says what leaked in the comment', async () => {
      const { root, head, mergeBase } = featureRepo();
      evidence(root, report('breach', mergeBase, head));
      const { d, md } = await decision(root);
      assert.equal(d.decision, 'blocked');
      assert.deepEqual(d.reasons, [`notes: ${FINDINGS.breach[0].detail}`]);
      assert.equal(d.resources?.[0]?.state, 'breach');
      assert.match(md, /\*\*Resource budgets\*\*/);
      assert.match(md, /- notes: ❌ a leak or a broken limit/);
      assert.match(md, /\| \| Signal \| What \| Base \| Head \| Limit \|/);
      assert.match(md, /\| blocks \| open files \| open file descriptors grew by 4 per round .* \| 0 \| 4 \| 2 \|/);
      assert.match(md, /\| note \| open files \| GET \/orders got faster/);
      const json = JSON.parse(readFileSync(join(root, 'reports/decision.json'), 'utf8')) as Decision;
      assert.equal(json.resources?.[0]?.state, 'breach');
    });
    it('asks a person for a regression or an inconclusive run, and merges a pass', async () => {
      for (const [verdict, expected] of [
        ['regressed', 'needs-approval'],
        ['inconclusive', 'needs-approval'],
        ['pass', 'merge'],
      ] as const) {
        const { root, head, mergeBase } = featureRepo(requiredYaml);
        evidence(root, report(verdict, mergeBase, head));
        const { d, md } = await decision(root);
        assert.equal(d.decision, expected, `${verdict}: ${d.reasons.join('; ')}`);
        if (verdict === 'regressed')
          assert.match(md, /\| needs a person \| response time \(POST \/orders\) \| POST \/orders p95 went from 12 ms/);
      }
    });
    it('with policy.resources required, blocks on missing, stale or other-base evidence, and says how to fix it', async () => {
      const { root } = featureRepo(requiredYaml);
      const missing = await decision(root);
      assert.equal(missing.d.decision, 'blocked');
      assert.match(missing.d.reasons[0], /^notes: resource budgets not measured: no resources\.json/);
      assert.ok(
        missing.result.next?.includes('vgate resources --service notes --base main'),
        missing.result.next?.join(),
      );
      assert.match(missing.md, /- notes: ❌ not measured, and the project requires it/);

      for (const [what, stale] of [
        ['another commit', (head: TreeState, mb: string) => report('pass', mb, { ...head, sha: 'b'.repeat(40) })],
        ['another base', (head: TreeState) => report('pass', 'c'.repeat(40), head)],
      ] as const) {
        const repo = featureRepo(requiredYaml);
        evidence(repo.root, stale(repo.head, repo.mergeBase));
        const { d } = await decision(repo.root);
        assert.equal(d.decision, 'blocked', what);
        assert.match(
          d.reasons.join('\n'),
          /resource budgets not measured: the evidence (is stale|was measured against another base)/,
        );
      }
    });
    it('without the policy, missing or stale evidence has no effect', async () => {
      const { root, head, mergeBase } = featureRepo();
      assert.equal((await decision(root)).d.decision, 'merge');
      evidence(root, report('breach', mergeBase, { ...head, sha: 'b'.repeat(40) }));
      const { d } = await decision(root);
      assert.equal(d.decision, 'merge', d.reasons.join('; '));
      assert.equal(d.resources?.[0]?.state, 'missing');
    });
    it('never lets a stale file hide a current breach or regression (without the policy)', async () => {
      const { root, head, mergeBase } = featureRepo();
      const older = { ...head, sha: 'b'.repeat(40) };
      // File order puts the stale one first; equally bad, it used to be the one kept, and then judged missing.
      evidence(root, report('breach', mergeBase, older), 'evidence/a/resources.json');
      evidence(root, report('breach', mergeBase, head), 'evidence/b/resources.json');
      const breach = await decision(root);
      assert.equal(breach.d.decision, 'blocked', breach.d.reasons.join('; '));
      assert.equal(breach.d.resources?.[0]?.state, 'breach');
      evidence(root, report('regressed', mergeBase, head), 'evidence/b/resources.json');
      const regressed = await decision(root);
      assert.equal(regressed.d.decision, 'needs-approval', regressed.d.reasons.join('; '));
      assert.equal(regressed.d.resources?.[0]?.state, 'regressed');
    });
    it('never lets a stale or other-base file stand in for a current pass (with the policy)', async () => {
      const { root, head, mergeBase } = featureRepo(requiredYaml);
      evidence(root, report('pass', mergeBase, head), 'evidence/a/resources.json');
      evidence(root, report('breach', mergeBase, { ...head, sha: 'b'.repeat(40) }), 'evidence/b/resources.json');
      evidence(root, report('inconclusive', 'c'.repeat(40), head), 'evidence/c/resources.json');
      const { d } = await decision(root);
      assert.equal(d.decision, 'merge', d.reasons.join('; '));
      assert.equal(d.resources?.[0]?.state, 'pass');
    });
    it('renders a report with a change-only phase (sides.extra) and neutral context notes', async () => {
      const { root, head, mergeBase } = featureRepo();
      const side = {
        side: 'head' as const,
        start: { at: 0, rssBytes: null, fds: null, tcp: null, threads: null, cpuSeconds: null },
        rounds: [],
        probe: 'container' as const,
      };
      evidence(
        root,
        report('pass', mergeBase, head, {
          sides: { base: side, head: side, extra: side },
          findings: [
            finding('note', {
              kind: 'context',
              signal: 'workload',
              detail: '2 tests the change adds ran on its code alone',
            }),
          ],
        }),
      );
      const { d, md } = await decision(root);
      assert.equal(d.decision, 'merge', d.reasons.join('; '));
      assert.match(md, /\| note \| the test run \| 2 tests the change adds ran on its code alone \|/);
    });
    it('lets the worse of two reports decide', async () => {
      const { root, head, mergeBase } = featureRepo();
      evidence(root, report('pass', mergeBase, head), 'evidence/a/resources.json');
      evidence(root, report('breach', mergeBase, head), 'evidence/b/resources.json');
      evidence(root, report('not-applicable', mergeBase, head), 'evidence/c/resources.json');
      assert.equal((await decision(root)).d.decision, 'blocked');
    });
    it('requires nothing of a change that touches no service source (docs only)', async () => {
      const root = monorepo(requiredYaml);
      run(root, 'checkout', '-q', '-b', 'docs');
      write(root, 'README.md', '# repo, better explained\n');
      run(root, 'commit', '-qam', 'docs');
      mkdirSync(join(root, 'evidence'), { recursive: true });
      const { d } = await decision(root);
      assert.equal(d.decision, 'merge', d.reasons.join('; '));
      assert.deepEqual(d.resources, []);
    });
    it("holds the change to the merge base's policy: turning policy.resources off in the pull request does not skip it", async () => {
      const root = monorepo(requiredYaml);
      run(root, 'checkout', '-q', '-b', 'feature');
      write(root, 'vgate.yaml', 'version: 0.2.0\nservicesDir: regression\npolicy:\n  autoMerge: low\n');
      write(root, 'apps/notes/main.go', 'package main // feature\n');
      run(root, 'commit', '-qam', 'feature');
      mkdirSync(join(root, 'evidence'), { recursive: true });
      const { d } = await decision(root);
      assert.equal(d.decision, 'blocked');
      assert.ok(
        d.reasons.some((r) => /^notes: resource budgets not measured/.test(r)),
        d.reasons.join('\n'),
      );
    });
  });
});

describe('evidence about this change only: the worst of the current reports', () => {
  const tree: TreeState = { sha: 'a'.repeat(40), dirty: false, fingerprint: 'f' };
  const older: TreeState = { ...tree, sha: 'b'.repeat(40) };
  it('migrations: a stale blocked file neither blocks a current safe one nor hides a current blocked one', () => {
    const m = (verdict: MigrationsReport['verdict'], commit: TreeState, mergeBase = 'mb') =>
      ({
        schema: 'vgate.migrations/1',
        service: 'items',
        mergeBase,
        commit,
        verdict,
        reasons: [verdict],
      }) as unknown as MigrationsReport;
    const judge = (reports: MigrationsReport[]) => judgeMigrations('items', ['db/1.sql'], reports, 'mb', tree).state;
    assert.equal(judge([m('blocked', older), m('safe', tree)]), 'safe');
    assert.equal(judge([m('blocked', tree, 'other'), m('safe', tree)]), 'safe');
    assert.equal(judge([m('blocked', older), m('blocked', tree)]), 'blocked');
    assert.equal(judge([m('safe', tree), m('needs-approval', tree)]), 'needs-approval', 'the worst current one');
    assert.equal(judge([m('safe', older)]), 'missing');
  });
  it('mutation: a stale low score neither stands in for a current one nor hides a current low one', () => {
    const r = (score: number, commit: TreeState, mergeBase = 'mb') =>
      ({
        schema: 'vgate.mutation/1',
        service: 'orders',
        mergeBase,
        commit,
        verdict: 'pass',
        counts: { killed: Math.round(score * 10), survived: 10 - Math.round(score * 10), score },
        mutants: [],
        reasons: [],
      }) as unknown as MutationReport;
    const judge = (reports: MutationReport[]) => judgeMutation('orders', reports, 'mb', tree, 0.7);
    assert.equal(judge([r(0.1, older), r(0.9, tree)]).state, 'pass');
    assert.equal(judge([r(0.1, tree, 'other'), r(0.9, tree)]).state, 'pass');
    const low = judge([r(0.1, older), r(0.5, tree), r(0.9, tree)]);
    assert.deepEqual([low.state, low.score], ['below', 0.5], 'the weakest current one');
    assert.match(judge([r(0.9, older)]).reasons[0], /stale/);
  });
});

describe('malformed evidence ranks', () => {
  it('a NaN rank counts as the worst and never hides a worse report', () => {
    const now: TreeState = { sha: 'abc', fingerprint: 'f' } as TreeState;
    const a = { mergeBase: 'm', commit: now, rank: Number.NaN };
    const b = { mergeBase: 'm', commit: now, rank: 3 };
    for (const order of [
      [a, b],
      [b, a],
    ]) {
      const picked = currentWorst(order, 'm', now, (r) => r.rank);
      assert.ok('report' in picked);
      assert.equal(Number.isNaN(picked.report.rank), true);
    }
  });
});

describe('F14: split-platform mobile verdicts merged in decide', () => {
  function mobileRepo() {
    const root = mkdtempSync(join(tmpdir(), 'vgate-decide-mobile-'));
    dirs.push(root);
    run(root, 'init', '-q', '-b', 'main');
    run(root, 'config', 'user.email', 't@example.invalid');
    run(root, 'config', 'user.name', 't');
    write(root, 'vgate.yaml', 'version: 0.2.0\nservicesDir: services\npolicy:\n  autoMerge: low\n');
    write(
      root,
      'services/cups/service.yaml',
      [
        'name: cups',
        "paths: ['apps/cups/**']",
        'mobile:',
        '  android:',
        '    appId: com.example.cups',
        '    app: app/app-debug.apk',
        '    devices: [{ name: pixel-34, api: 34 }]',
        '  ios:',
        '    appId: com.example.cups',
        '    app: app/Cups.app',
        '    devices: [{ name: iphone-15, type: iPhone 15 }]',
        'environments:',
        '  local:',
        '    baseUrl: http://localhost:8090',
      ].join('\n'),
    );
    write(root, 'apps/cups/main.kt', 'fun main() {}\n');
    run(root, 'add', '-A');
    run(root, 'commit', '-q', '-m', 'base');
    run(root, 'checkout', '-q', '-b', 'feature');
    write(root, 'apps/cups/main.kt', 'fun main() { println("hi") }\n');
    run(root, 'commit', '-qam', 'change');
    return root;
  }

  const allSteps = (failed?: string) =>
    STEPS.map((name) => ({
      name,
      status: name === failed ? 'fail' : 'pass',
      exitCode: name === failed ? 1 : 0,
      durationMs: 1,
      log: `reports/gate/${name}.log`,
    }));

  const platformVerdict = (
    root: string,
    platform: 'android' | 'ios',
    now: TreeState,
    over: Record<string, unknown> = {},
  ) =>
    JSON.stringify({
      schema: 'vgate.verdict/1',
      service: 'cups',
      environment: 'local',
      verdict: 'pass',
      complete: false,
      startedAt: '2026-11-30T00:00:00.000Z',
      durationMs: 10,
      expectations: { 'services/cups/service.yaml': sha(root, 'services/cups/service.yaml') },
      commit: now,
      steps: allSteps(),
      tests: { total: 2, failed: 0, skipped: 0, failures: [], knownFailures: [] },
      coverage: { covered: 2, demanded: 2, excluded: 0, percent: 100, gaps: [], undocumented: [], untested: [] },
      mobile: {
        devices: [
          platform === 'android'
            ? { platform: 'android', name: 'pixel-34', model: 'emu', os: '14', ran: true }
            : {
                platform: 'android',
                name: 'pixel-34',
                model: '',
                os: '',
                ran: false,
                skipped: true,
                reason: 'unselected',
              },
          platform === 'ios'
            ? { platform: 'ios', name: 'iphone-15', model: 'iPhone 15', os: '17.5', ran: true }
            : {
                platform: 'ios',
                name: 'iphone-15',
                model: '',
                os: '',
                ran: false,
                skipped: true,
                reason: 'unselected',
              },
        ],
        flows: [
          {
            platform,
            device: platform === 'android' ? 'pixel-34' : 'iphone-15',
            flow: 'login',
            result: 'pass',
            screenshots: 1,
          },
        ],
        crashes: 0,
        anrs: 0,
        a11y: 0,
        findings: [],
      },
      evidence: {},
      ...over,
    });

  it('both-pass: merges android and ios verdicts on the same commit into a complete passing gate', async () => {
    const root = mobileRepo();
    const project = readProject(root);
    const ev = join(root, 'evidence');
    const now = treeState(project, [ev]);
    write(root, 'evidence/android/verdict.json', platformVerdict(root, 'android', now));
    write(root, 'evidence/ios/verdict.json', platformVerdict(root, 'ios', now));
    write(
      root,
      'evidence/guard/guard.json',
      JSON.stringify({
        schema: 'vgate.guard/1',
        service: 'cups',
        base: 'main',
        head: now,
        decision: 'auto',
        findings: [],
        info: [],
      }),
    );
    const result = await decide(project, { base: 'main', evidence: ev });
    const d = result.data as Decision;
    assert.equal(d.decision, 'merge', d.reasons.join('; '));
    assert.equal(d.services[0].gate, 'pass');
    assert.deepEqual(d.services[0].tests, { total: 4, failed: 0, knownFailures: 0 });
    assert.deepEqual(d.services[0].coverage, { covered: 4, demanded: 4 });
  });

  it('one-fail: blocks when android passes and ios fails', async () => {
    const root = mobileRepo();
    const project = readProject(root);
    const ev = join(root, 'evidence');
    const now = treeState(project, [ev]);
    write(root, 'evidence/android/verdict.json', platformVerdict(root, 'android', now));
    write(
      root,
      'evidence/ios/verdict.json',
      platformVerdict(root, 'ios', now, {
        verdict: 'fail',
        steps: allSteps('test'),
        tests: {
          total: 2,
          failed: 1,
          skipped: 0,
          failures: [{ file: 'login', title: 'login', message: 'boom' }],
          knownFailures: [],
        },
      }),
    );
    write(
      root,
      'evidence/guard/guard.json',
      JSON.stringify({
        schema: 'vgate.guard/1',
        service: 'cups',
        base: 'main',
        head: now,
        decision: 'auto',
        findings: [],
        info: [],
      }),
    );
    const result = await decide(project, { base: 'main', evidence: ev });
    const d = result.data as Decision;
    assert.equal(d.decision, 'blocked');
    assert.equal(d.services[0].gate, 'fail');
    assert.match(d.services[0].gateDetail ?? '', /failed: test/);
  });

  it('one-missing: blocks when only android ran (ios missing, or ios missing steps)', async () => {
    const root = mobileRepo();
    const project = readProject(root);
    const ev = join(root, 'evidence');
    const now = treeState(project, [ev]);
    write(root, 'evidence/android/verdict.json', platformVerdict(root, 'android', now));
    write(
      root,
      'evidence/guard/guard.json',
      JSON.stringify({
        schema: 'vgate.guard/1',
        service: 'cups',
        base: 'main',
        head: now,
        decision: 'auto',
        findings: [],
        info: [],
      }),
    );
    const missingIos = (await decide(project, { base: 'main', evidence: ev })).data as Decision;
    assert.equal(missingIos.decision, 'blocked');
    assert.equal(missingIos.services[0].gate, 'missing');
    assert.match(missingIos.services[0].gateDetail ?? '', /missing devices: ios iphone-15/);

    // Both platforms present, but ios only ran test+coverage (not all steps) -> still blocked.
    write(
      root,
      'evidence/ios/verdict.json',
      platformVerdict(root, 'ios', now, {
        steps: [{ name: 'test', status: 'pass', exitCode: 0, durationMs: 1, log: 'l' }],
      }),
    );
    const partialSteps = (await decide(project, { base: 'main', evidence: ev })).data as Decision;
    assert.equal(partialSteps.decision, 'blocked');
    assert.equal(partialSteps.services[0].gate, 'missing');
    assert.match(partialSteps.services[0].gateDetail ?? '', /missing steps/);
  });
});
