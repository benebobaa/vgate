import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { after, describe, it } from 'node:test';
import {
  DEFAULT_BUDGETS,
  type ProcessSample,
  type ResourceFinding,
  type ResourcesReport,
  type SideRun,
} from '../framework/resources/types.ts';
import { readProject } from '../framework/project.ts';
import { git } from './guard.ts';
import { UsageError } from './output.ts';
import {
  headlineOf,
  higher,
  judgeRun,
  latenciesFrom,
  listedTests,
  overlayServices,
  removeNodeModules,
  symlinksUnder,
  withEnvironment,
  environmentFiles,
  addedTests,
  testPath,
  resources,
  roundPlan,
  sizesFrom,
  steady,
  sweepResources,
  toResult,
  unmeasuredSide,
  verdictOf,
} from './resources.ts';
import type { Runtime } from './runtime.ts';

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const temp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

const sample = (fds: number, over: Partial<ProcessSample> = {}): ProcessSample => ({
  at: 0,
  rssBytes: 50 * 1024 * 1024,
  fds,
  tcp: 1,
  threads: 10,
  cpuSeconds: 1,
  ...over,
});

/** A side whose idle fds after each measured round are `fds` (the start at `start`). */
function side(name: 'base' | 'head', start: number, fds: number[]): SideRun {
  const latencies = { 'GET /orders/{id}': [10, 11, 12, 10, 11] };
  return {
    side: name,
    start: sample(start),
    probe: 'container',
    rounds: [0, ...fds].map((value, round) => ({
      side: name,
      round,
      idle: sample(round === 0 ? start : value),
      peakRssBytes: 60 * 1024 * 1024,
      cpuSeconds: 0.5,
      latencies,
      tests: { total: 4, failed: 0 },
      durationMs: 1000,
    })),
  };
}

describe('the order of the rounds', () => {
  it('interleaves: both warm-ups, then base/head in odd rounds and head/base in even ones', () => {
    assert.deepEqual(
      roundPlan(3, true).map((s) => `${s.side}${s.round}`),
      ['base0', 'head0', 'base1', 'head1', 'head2', 'base2', 'base3', 'head3'],
    );
  });

  it('with a host app on a fixed port, runs every round of the base first, before any of the change runs here', () => {
    assert.deepEqual(
      roundPlan(3, false).map((s) => `${s.side}${s.round}`),
      ['base0', 'base1', 'base2', 'base3', 'head0', 'head1', 'head2', 'head3'],
    );
  });

  it('never runs a side twice in one round, and runs each measured round once per side', () => {
    const plan = roundPlan(5, true);
    for (let round = 0; round <= 5; round++)
      assert.deepEqual(
        plan
          .filter((s) => s.round === round)
          .map((s) => s.side)
          .sort(),
        ['base', 'head'],
      );
  });
});

describe('settling and sampling', () => {
  it('is steady when fds, connections and threads hold still; memory may move', () => {
    assert.equal(steady(sample(10), sample(10, { rssBytes: 1 })), true);
    assert.equal(steady(sample(10), sample(11)), false);
    assert.equal(steady(sample(10, { tcp: null }), sample(10, { tcp: null })), true);
    assert.equal(steady(sample(10, { tcp: null }), sample(10, { tcp: 1 })), false);
  });

  it('keeps the highest RSS seen, a known value winning over an unknown one', () => {
    assert.equal(higher(null, 5), 5);
    assert.equal(higher(7, null), 7);
    assert.equal(higher(7, 9), 9);
    assert.equal(higher(null, null), null);
  });
});

describe('latencies from the observed calls', () => {
  it('groups the successful calls by operation template, in milliseconds', () => {
    const w0 = [
      { method: 'GET', path: '/orders/{id}', status: 200, code: null, validated: true, test: 'a', durationMs: 12 },
      { method: 'GET', path: '/orders/{id}', status: 404, code: 'ORD404', validated: true, test: 'b', durationMs: 3 },
      { method: 'POST', path: '/orders', status: 201, code: null, validated: true, test: 'c', durationMs: 40 },
      // A feed written before durations were recorded: skipped, not counted as 0.
      { method: 'POST', path: '/orders', status: 201, code: null, validated: true, test: 'd' },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n');
    const w1 = `${JSON.stringify({ method: 'GET', path: '/orders/{id}', status: 200, durationMs: 14 })}\nnot json\n`;
    assert.deepEqual(latenciesFrom([w0, w1]), { 'GET /orders/{id}': [12, 14], 'POST /orders': [40] });
  });
});

describe('response sizes from the observed calls', () => {
  it('groups the successful calls by operation template, in bytes, and reads a feed from before sizes were recorded', () => {
    const w0 = [
      {
        method: 'GET',
        path: '/orders',
        status: 200,
        code: null,
        validated: true,
        test: 'a',
        durationMs: 12,
        responseBytes: 2048,
      },
      {
        method: 'GET',
        path: '/orders',
        status: 500,
        code: null,
        validated: true,
        test: 'b',
        durationMs: 3,
        responseBytes: 90,
      },
      {
        method: 'GET',
        path: '/orders',
        status: 200,
        code: null,
        validated: true,
        test: 'c',
        durationMs: 3,
        responseBytes: 0,
      },
      // from before sizes were recorded: skipped, never counted as 0 bytes
      { method: 'POST', path: '/orders', status: 201, code: null, validated: true, test: 'd', durationMs: 4 },
      { method: 'POST', path: '/orders', status: 201, responseBytes: -4 },
      { method: 'POST', path: '/orders', status: 201, responseBytes: 'big' },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n');
    const w1 = `${JSON.stringify({ method: 'GET', path: '/orders', status: 200, responseBytes: 4096 })}\nnot json\n`;
    assert.deepEqual(sizesFrom([w0, w1]), { 'GET /orders': [2048, 0, 4096] });
    assert.deepEqual(sizesFrom([]), {});
  });
});

describe('the trees', () => {
  const put = (root: string, file: string, text: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), text);
  };

  it("makes the change's services directory trunk's, but for the service's own app code", () => {
    const base = temp('vgate-res-');
    const head = temp('vgate-res-');
    put(base, 'orders/service.yaml', 'name: base\n');
    put(base, 'orders/tests/a.spec.ts', 'base test');
    put(base, 'orders/app/server.ts', 'base code');
    put(base, 'orders/Dockerfile', 'FROM base');
    put(base, '_shared/helpers.ts', 'base helper');
    put(base, 'other/service.yaml', 'other at base');
    put(head, 'orders/service.yaml', 'name: head\npaths: [services/orders/tests/**]\n');
    put(head, 'orders/tests/b.spec.ts', 'head-only test');
    put(head, 'orders/app/server.ts', 'head code');
    put(head, 'orders/Dockerfile', 'FROM head');
    put(head, 'orders/go.mod', 'module head');
    put(head, '_shared/helpers.ts', 'head helper');
    put(head, '_shared/new.ts', 'head-only helper');
    overlayServices(base, head, 'orders');
    const read = (f: string) => readFileSync(join(head, f), 'utf8');
    assert.equal(read('orders/service.yaml'), 'name: base\n');
    assert.equal(read('orders/tests/a.spec.ts'), 'base test');
    assert.equal(existsSync(join(head, 'orders/tests/b.spec.ts')), false, "paths: never keeps the change's tests");
    assert.equal(read('orders/app/server.ts'), 'head code');
    assert.equal(read('orders/Dockerfile'), 'FROM head');
    assert.equal(read('orders/go.mod'), 'module head');
    assert.equal(read('_shared/helpers.ts'), 'base helper');
    assert.equal(existsSync(join(head, '_shared/new.ts')), false);
    assert.equal(read('other/service.yaml'), 'other at base');
  });

  it('removes every node_modules below the services directory, and finds every symlink without following it', () => {
    const dir = temp('vgate-res-');
    put(dir, 'orders/node_modules/@vgate/framework/fixtures.ts', 'fake');
    put(dir, 'node_modules/x/index.js', 'fake');
    put(dir, 'orders/app/server.ts', 'code');
    assert.deepEqual(removeNodeModules(dir).sort(), ['node_modules', 'orders/node_modules']);
    assert.equal(existsSync(join(dir, 'orders/node_modules')), false);
    assert.equal(existsSync(join(dir, 'orders/app/server.ts')), true);
    assert.deepEqual(symlinksUnder(dir), []);
    const outside = temp('vgate-res-');
    put(outside, 'evil.spec.ts', 'x');
    symlinkSync(outside, join(dir, 'orders', 'tests'));
    assert.deepEqual(symlinksUnder(dir), ['orders/tests']);
  });

  it("takes the change's environment block as plain data, and keeps the base's everything else, comments too", () => {
    const base = [
      '# the base',
      'name: orders',
      'environment:',
      '  app: { build: { context: services/orders/app }, port: 8080, health: /health }',
      'environments:',
      '  local: { baseUrl: "{app.url}", disposable: true } # the tests\' view',
      'budgets: { workload: { grep: "@perf" } }',
      '',
    ].join('\n');
    const head = [
      'name: orders',
      'x-db: &db { kind: postgres, options: { seed: seed/orders.sql, database: tests, schema: app } }',
      'environment:',
      '  app: { build: { context: services/orders/app }, port: 8080, health: /health }',
      '  dependencies:',
      '    db: *db',
      '    cache: { kind: redis, migrate: { dir: db/migrations, tool: goose } }',
      '    idp: { kind: keycloak, realmFile: realm.json }',
      'environments:',
      '  local: { baseUrl: "{app.url}", disposable: true, users: { cheat: {} } }',
      'budgets: { workload: { grep: "@cheap" } }',
      '',
    ].join('\n');
    const merged = withEnvironment(base, head);
    const read = parse(merged) as Record<string, Record<string, Record<string, unknown>>>;
    assert.deepEqual(read.environment.dependencies.db, {
      kind: 'postgres',
      options: { seed: 'seed/orders.sql', database: 'tests', schema: 'app' },
    });
    assert.deepEqual(read.environments, { local: { baseUrl: '{app.url}', disposable: true } });
    assert.deepEqual(read.budgets, { workload: { grep: '@perf' } });
    assert.match(merged, /# the base/);
    assert.match(merged, /# the tests' view/);
    assert.equal((parse(withEnvironment(base, 'name: orders\n')) as Record<string, unknown>).environment, undefined);
    // Only what the kinds declare as files (and migrate.dir) is a path: `database: tests` is not.
    assert.deepEqual(environmentFiles(head), [
      { path: 'seed/orders.sql', from: 'service' },
      { path: 'db/migrations', from: 'project' },
      { path: 'realm.json', from: 'service' },
    ]);
  });
});

describe('the verdict', () => {
  it('follows analyze: a block is a breach, an inconclusive approve is inconclusive, another approve regressed', () => {
    const f = (severity: 'block' | 'approve' | 'note', kind: 'leak' | 'inconclusive' = 'leak') => ({
      signal: 'fds' as const,
      kind,
      severity,
      detail: 'x',
    });
    assert.equal(verdictOf([]), 'pass');
    assert.equal(verdictOf([f('note')]), 'pass');
    assert.equal(verdictOf([f('approve')]), 'regressed');
    assert.equal(verdictOf([f('approve'), f('approve', 'inconclusive')]), 'inconclusive');
    assert.equal(verdictOf([f('block'), f('approve', 'inconclusive')]), 'breach');
  });

  it('judges a steady fd leak in the change as a breach, and equal sides as a pass', () => {
    const leak = judgeRun(
      { base: side('base', 20, [20, 20, 20, 20, 20]), head: side('head', 20, [25, 30, 35, 40, 45]) },
      DEFAULT_BUDGETS,
    );
    assert.equal(leak.verdict, 'breach');
    assert.ok(leak.findings.some((x) => x.signal === 'fds' && x.kind === 'leak' && x.severity === 'block'));
    const same = judgeRun(
      { base: side('base', 20, [20, 20, 20, 20, 20]), head: side('head', 20, [20, 20, 20, 20, 20]) },
      DEFAULT_BUDGETS,
    );
    assert.equal(same.verdict, 'pass');
  });

  const B3 = { ...DEFAULT_BUDGETS, workload: { rounds: 3 } };

  it('blocks an N+1 the run measured, and keeps the right-sizing advice as notes that never decide', () => {
    const withWork = (name: 'base' | 'head', queries: number): SideRun => {
      const run = side(name, 20, [20, 20, 20, 20, 20]);
      return {
        ...run,
        rounds: run.rounds.map((r) => ({
          ...r,
          work: {
            attribution: 'test' as const,
            total: { queries: queries + 10, calls: {} },
            units: { 'GET /orders/{id}': { operation: true, httpCalls: 5, tests: 1, counts: { queries, calls: {} } } },
          },
        })),
      };
    };
    const advice: ResourceFinding = {
      signal: 'sizing',
      kind: 'context',
      severity: 'note',
      detail: 'memory: requests 2 GiB, peak 60 MiB in the test workload: 3 % used (the request looks large)',
    };
    const judged = judgeRun(
      { base: withWork('base', 5), head: withWork('head', 55), findings: [advice] },
      DEFAULT_BUDGETS,
    );
    assert.equal(judged.verdict, 'breach');
    assert.ok(
      judged.findings.some(
        (f) => f.signal === 'queries' && f.severity === 'block' && f.operation === 'GET /orders/{id}',
      ),
    );
    assert.ok(judged.findings.includes(advice));
    assert.ok(!/requests 2 GiB/.test(judged.reasons[0]), 'advice is never the headline');
    const calm = judgeRun(
      { base: withWork('base', 5), head: withWork('head', 5), findings: [advice] },
      DEFAULT_BUDGETS,
    );
    assert.equal(calm.verdict, 'pass');
    assert.match(calm.reasons[0], /^pass:/);
    assert.ok(calm.findings.includes(advice));
  });

  it('judges the change on its own when the base never ran: a leak still blocks, and nothing passes', () => {
    const quiet = judgeRun(
      { base: unmeasuredSide('base'), head: side('head', 20, [20, 20, 20]), stopped: 'the base did not start' },
      B3,
    );
    assert.equal(quiet.verdict, 'inconclusive');
    assert.equal(quiet.reasons[0], 'inconclusive: the base did not start');
    const leaking = judgeRun(
      { base: unmeasuredSide('base'), head: side('head', 20, [25, 30, 35]), stopped: 'the base did not start' },
      B3,
    );
    assert.equal(leaking.verdict, 'breach');
    assert.ok(leaking.findings.some((x) => x.signal === 'fds' && x.severity === 'block'));
    assert.ok(leaking.reasons.includes('the base did not start'));
  });

  it('runs analyze on what a stopped run measured: inconclusive, unless a leak was already seen', () => {
    const timedOut = judgeRun(
      { base: side('base', 20, [20, 20, 20]), head: side('head', 20, [20, 20, 20]), stopped: 'time limit' },
      B3,
    );
    assert.equal(timedOut.verdict, 'inconclusive');
    assert.equal(timedOut.findings[0].kind, 'inconclusive');
    const nothing = judgeRun({ base: unmeasuredSide('base'), head: unmeasuredSide('head'), stopped: 'time limit' }, B3);
    assert.notEqual(nothing.verdict, 'pass');
    const leakSeen = judgeRun(
      { base: side('base', 20, [20, 20, 20]), head: side('head', 20, [25, 30, 35]), stopped: 'time limit' },
      B3,
    );
    assert.equal(leakSeen.verdict, 'breach');
    assert.ok(leakSeen.reasons.includes('time limit'));
  });

  it('judges the change-only phase too: a leak in the new tests blocks, a quiet one passes', () => {
    const quiet = { base: side('base', 20, [20, 20, 20]), head: side('head', 20, [20, 20, 20]) };
    const leakingExtra = judgeRun({ ...quiet, extra: side('head', 30, [40, 50, 60]) }, B3);
    assert.equal(leakingExtra.verdict, 'breach');
    assert.ok(leakingExtra.findings.some((f) => f.severity === 'block' && /new tests/.test(f.detail)));
    assert.equal(judgeRun({ ...quiet, extra: side('head', 30, [30, 30, 30]) }, B3).verdict, 'pass');
    // A new service: nothing to compare, its own tests judged alone, and a person looks at it.
    const fresh = judgeRun(
      {
        base: null,
        head: null,
        extra: side('head', 30, [30, 30, 30]),
        findings: [{ signal: 'workload', kind: 'inconclusive', severity: 'approve', detail: 'orders is new' }],
      },
      B3,
    );
    assert.equal(fresh.verdict, 'inconclusive');
    assert.equal(fresh.reasons[0], 'inconclusive: orders is new');
  });

  it('a note never decides; the worst part leads the reasons', () => {
    const note = { signal: 'workload' as const, kind: 'context' as const, severity: 'note' as const, detail: 'n' };
    const quiet = { base: side('base', 20, [20, 20, 20]), head: side('head', 20, [20, 20, 20]) };
    const judged = judgeRun({ ...quiet, findings: [note] }, B3);
    assert.equal(judged.verdict, 'pass');
    assert.match(judged.reasons[0], /^pass/);
    assert.ok(judged.reasons.includes('n'));
  });

  it('names a listed test by its path below the tests, wherever the tree lives (through a symlinked temp dir too)', () => {
    const tree = temp('vgate-res-');
    mkdirSync(join(tree, 'services', 'shop', 'tests', 'sub'), { recursive: true });
    writeFileSync(join(tree, 'services', 'shop', 'tests', 'sub', 'a.spec.ts'), '');
    const tests = join(tree, 'services', 'shop', 'tests');
    assert.equal(testPath(join(tests, 'sub', 'a.spec.ts'), tests), 'sub/a.spec.ts');
    assert.equal(testPath('/elsewhere/b.spec.ts', tests), '/elsewhere/b.spec.ts');
  });

  it('reads the tests of playwright --list, and which the change added', () => {
    const out = [
      'Listing tests:',
      '  [api] › items.spec.ts:4:3 › GET /items/{id} › [ITM-200] answers each item',
      '  [api] › items.spec.ts:13:3 › GET /health › [HLT-200] answers UP',
      'Total: 2 tests in 1 file',
      '',
    ].join('\n');
    const base = listedTests(out)!;
    assert.deepEqual(base, [
      { file: 'items.spec.ts', title: 'GET /items/{id} › [ITM-200] answers each item' },
      { file: 'items.spec.ts', title: 'GET /health › [HLT-200] answers UP' },
    ]);
    assert.deepEqual(listedTests('Listing tests:\nTotal: 0 tests in 0 files\n'), []);
    assert.equal(listedTests('Error: SyntaxError in a.spec.ts'), undefined);
    // A test moved to another line is the same test; a renamed one is new.
    const head = listedTests(
      out.replace('items.spec.ts:13:3', 'items.spec.ts:40:3') + '  [api] › new.spec.ts:2:1 › GET /new › [NEW-200] x\n',
    )!;
    assert.deepEqual(addedTests(head, base), [{ file: 'new.spec.ts', title: 'GET /new › [NEW-200] x' }]);
    assert.deepEqual(addedTests(head.slice(0, 2), base), []);
    const withNew = [...base, { file: 'new.spec.ts', title: 'GET /new › [NEW-200] x' }];
    assert.deepEqual(addedTests(withNew, base), [{ file: 'new.spec.ts', title: 'GET /new › [NEW-200] x' }]);
  });
});

describe('the result', () => {
  const report = (verdict: ResourcesReport['verdict'], reasons: string[]): ResourcesReport => ({
    schema: 'vgate.resources/1',
    service: 'orders',
    verdict,
    mergeBase: 'a'.repeat(40),
    commit: { sha: 'b'.repeat(40), dirty: false, fingerprint: 'f' },
    startedAt: new Date(0).toISOString(),
    durationMs: 1,
    budgets: DEFAULT_BUDGETS,
    how: 'declared',
    sides: { base: null, head: null },
    findings: [],
    reasons,
  });

  it('heads with the verdict and the service, without repeating the verdict word', () => {
    assert.equal(
      headlineOf(report('breach', ['breach: open file descriptors leak 5 per round'])),
      'RESOURCES BREACH orders: open file descriptors leak 5 per round',
    );
    assert.equal(headlineOf(report('pass', [])), 'RESOURCES OK orders');
  });

  it('exits 0 for pass and not-applicable, 1 otherwise, with the report as data', () => {
    for (const [verdict, code] of [
      ['pass', 0],
      ['not-applicable', 0],
      ['regressed', 1],
      ['breach', 1],
      ['inconclusive', 1],
    ] as const) {
      const result = toResult(report(verdict, [`${verdict}: x`]), 'reports/resources.json');
      assert.equal(result.exitCode, code, verdict);
      assert.equal(result.command, 'resources');
      assert.equal((result.data as ResourcesReport).schema, 'vgate.resources/1');
    }
  });
});

describe('vgate resources', () => {
  /** A project with one service `api` (no environment: a stack.sh service), committed as the base. */
  const repo = (disposable = true) => {
    const root = temp('vgate-res-');
    writeFileSync(join(root, 'vgate.yaml'), 'version: 0.0.0\nservicesDir: services\n');
    mkdirSync(join(root, 'services', 'api', 'tests'), { recursive: true });
    mkdirSync(join(root, 'services', 'api', 'app'), { recursive: true });
    writeFileSync(
      join(root, 'services', 'api', 'service.yaml'),
      `spec: openapi.yaml\nenvironments:\n  local:\n    baseUrl: http://127.0.0.1:1\n    disposable: ${disposable}\n    users: {}\n`,
    );
    writeFileSync(join(root, 'services', 'api', 'app', 'server.ts'), 'export {};\n');
    writeFileSync(join(root, 'services', 'api', 'tests', 'a.spec.ts'), '// a\n');
    for (const args of [
      ['init', '-q'],
      ['add', '-A'],
      ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base'],
    ])
      git(root, args);
    return root;
  };
  const run = (root: string, extra: { rounds?: number; env?: string } = {}) =>
    resources(readProject(root), { root } as Runtime, {
      service: 'api',
      base: 'HEAD',
      env: extra.env ?? 'local',
      rounds: extra.rounds,
      live: false,
    });

  it('is not applicable when the change touches only the service tests, and says so in a report', async () => {
    const root = repo();
    writeFileSync(join(root, 'services', 'api', 'tests', 'a.spec.ts'), '// a, changed\n');
    const result = await run(root);
    assert.equal(result.exitCode, 0);
    assert.match(result.summary, /^RESOURCES NOT APPLICABLE api/);
    const written = JSON.parse(readFileSync(join(root, 'reports', 'resources.json'), 'utf8')) as ResourcesReport;
    assert.equal(written.verdict, 'not-applicable');
    assert.equal(written.mergeBase, git(root, ['rev-parse', 'HEAD']).out.trim());
    assert.equal(written.commit.dirty, true);
    assert.ok(existsSync(join(root, 'reports', 'resources.md')));
  });

  it('--rounds only raises the budget: fewer rounds than budgeted never take effect', async () => {
    const root = repo();
    writeFileSync(join(root, 'services', 'api', 'tests', 'a.spec.ts'), '// changed\n');
    await run(root, { rounds: 3 });
    const read = () =>
      (JSON.parse(readFileSync(join(root, 'reports', 'resources.json'), 'utf8')) as ResourcesReport).budgets.workload
        .rounds;
    assert.equal(read(), 5);
    await run(root, { rounds: 8 });
    assert.equal(read(), 8);
  });

  it("refuses to compare a prebuilt image (the base's code is never built), judged by the change's budgets when the base's are invalid", async () => {
    const root = repo();
    const yaml = join(root, 'services', 'api', 'service.yaml');
    const env = 'environment:\n  app: { image: "registry.example/api:1", port: 8080, health: /health }\n';
    writeFileSync(yaml, `${readFileSync(yaml, 'utf8')}${env}budgets: { latency: { regressPct: "lots" } }\n`);
    git(root, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'image, bad budgets']);
    writeFileSync(
      yaml,
      `${readFileSync(yaml, 'utf8').replace(/budgets:.*\n/, '')}budgets: { latency: { regressPct: 10 } }\n`,
    );
    writeFileSync(join(root, 'services', 'api', 'app', 'server.ts'), 'export const changed = 1;\n');
    const result = await run(root);
    assert.equal(result.exitCode, 1);
    assert.match(result.summary, /^RESOURCES INCONCLUSIVE api: the app is a prebuilt image/);
    const written = JSON.parse(readFileSync(join(root, 'reports', 'resources.json'), 'utf8')) as ResourcesReport;
    assert.equal(written.verdict, 'inconclusive');
    assert.ok(written.findings.some((f) => /the base's budgets are invalid/.test(f.detail)));
    assert.equal(written.budgets.latency.regressPct, 10);
  });

  it('refuses fewer than 3 rounds and a shared environment before anything starts', async () => {
    await assert.rejects(run(repo(), { rounds: 2 }), UsageError);
    const shared = repo(false);
    writeFileSync(join(shared, 'services', 'api', 'app', 'server.ts'), 'export const x = 1;\n');
    await assert.rejects(run(shared), /environment local is not disposable/);
  });

  it('sweeps what an interrupted run left: both scratch copies and the marker; a live run is left alone', async () => {
    const root = repo();
    const p = readProject(root);
    const copies = ['head', 'base'].map((s) => {
      const scratch = temp(`vgate-resources-${s}-`);
      writeFileSync(join(scratch, 'left.txt'), 'x');
      return { side: s, scratch, scratchReports: join(scratch, 'reports') };
    });
    const marker = (pid: number) => {
      mkdirSync(join(p.reportsDir, 'resources'), { recursive: true });
      writeFileSync(
        join(p.reportsDir, 'resources', 'api.run.json'),
        JSON.stringify({
          schema: 'vgate.resources-run/1',
          pid,
          service: 'api',
          gitTop: root,
          startedAt: new Date().toISOString(),
          copies,
        }),
      );
    };
    marker(process.ppid); // a live process that is not this one
    assert.equal((await sweepResources(p, 'api')).busy, process.ppid);
    assert.equal(existsSync(copies[0].scratch), true);
    marker(2 ** 22 + 12345); // no such process
    const swept = await sweepResources(p, 'api');
    assert.equal(swept.removed.filter((r) => r.startsWith('its scratch worktree')).length, 2, JSON.stringify(swept));
    assert.equal(existsSync(copies[0].scratch) || existsSync(copies[1].scratch), false);
    assert.equal(existsSync(join(p.reportsDir, 'resources', 'api.run.json')), false);
  });
});
