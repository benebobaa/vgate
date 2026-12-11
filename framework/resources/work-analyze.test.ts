import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { analyze, analyzeExtra } from './analyze.ts';
import { budgetsLoosened, parseBudgets, resolveBudgets } from './budgets.ts';
import {
  DEFAULT_BUDGETS,
  type Budgets,
  type ResourceFinding,
  type RoundResult,
  type RoundWork,
  type SideRun,
  type WorkCounts,
  type WorkUnit,
} from './types.ts';

const MIB = 1024 * 1024;

/** A unit: an operation exercised by `httpCalls` calls, with its counters. */
const op = (
  httpCalls: number,
  queries: number | null | undefined,
  calls: Record<string, number | null> = {},
): WorkUnit => ({
  operation: true,
  httpCalls,
  tests: 1,
  counts: { ...(queries === undefined ? {} : { queries }), calls },
});
const testUnit = (httpCalls: number, queries: number | null, calls: Record<string, number | null> = {}): WorkUnit => ({
  operation: false,
  httpCalls,
  tests: 1,
  counts: { queries, calls },
});

const attributed = (total: WorkCounts, units: Record<string, WorkUnit>): RoundWork => ({
  total,
  attribution: 'test',
  units,
});
const perRound = (total: WorkCounts): RoundWork => ({ total, attribution: 'round' });

interface Spec {
  /** Per measured round. */
  work?: Array<RoundWork | undefined>;
  sizes?: Array<Record<string, number[]> | undefined>;
  rounds?: number;
}

function side(name: 'base' | 'head', spec: Spec = {}): SideRun {
  const n = spec.rounds ?? 5;
  const idle = { at: 0, rssBytes: 100 * MIB, fds: 40, tcp: 4, threads: 12, cpuSeconds: null };
  return {
    side: name,
    start: idle,
    probe: 'container',
    rounds: Array.from({ length: n + 1 }, (_, r): RoundResult => {
      const work = r === 0 ? undefined : spec.work?.[r - 1];
      const sizes = r === 0 ? undefined : spec.sizes?.[r - 1];
      return {
        side: name,
        round: r,
        idle,
        peakRssBytes: 150 * MIB,
        cpuSeconds: 1,
        latencies: { 'GET /orders': [10, 11, 12, 13], 'POST /orders': [20, 21, 22] },
        ...(sizes ? { sizes } : {}),
        ...(work ? { work } : {}),
        tests: { total: 8, failed: 0 },
        durationMs: 1000,
      };
    }),
  };
}

const rounds = <T>(values: T[]): T[] => values;
const same = <T>(value: T, n = 5): T[] => Array.from({ length: n }, () => value);
const findings = (b: SideRun, h: SideRun, budgets: Budgets = DEFAULT_BUDGETS, extra?: SideRun | null) =>
  analyze(b, h, budgets, extra);
const of = (list: ResourceFinding[], signal: string, kind?: string) =>
  list.filter((f) => f.signal === signal && (kind === undefined || f.kind === kind));

/**
 * The N+1 fixture: GET /orders is exercised by 4 calls a round; the base runs one statement per call, the head one
 * for the list and one per item (10 items).
 */
const baseOrders = (): RoundWork =>
  attributed(
    { queries: 24, calls: {} },
    {
      'GET /orders': op(4, 4),
      'POST /orders': op(2, 20),
    },
  );
const headOrders = (perCallStatements: number): RoundWork =>
  attributed(
    { queries: 20 + 4 * perCallStatements, calls: {} },
    {
      'GET /orders': op(4, 4 * perCallStatements),
      'POST /orders': op(2, 20),
    },
  );

describe('statements per operation (N+1)', () => {
  it('blocks a list endpoint that now runs a query per item, in every round, naming the operation and the per-call numbers', () => {
    const result = findings(side('base', { work: same(baseOrders()) }), side('head', { work: same(headOrders(11)) }));
    assert.equal(result.verdict, 'breach');
    const q = of(result.findings, 'queries');
    assert.equal(q.length, 1, JSON.stringify(q));
    assert.equal(q[0].kind, 'regression');
    assert.equal(q[0].severity, 'block');
    assert.equal(q[0].operation, 'GET /orders');
    assert.equal(q[0].per, 'operation');
    assert.equal(q[0].base, 4);
    assert.equal(q[0].head, 44);
    assert.match(
      q[0].detail,
      /^GET \/orders ran 44 statements per round against the base's 4 \(\+1000%\): 11 per call against 1, in 5 of 5 rounds/,
    );
  });

  it('asks a person when the extra queries show in some rounds only', () => {
    const noisy = rounds([headOrders(11), headOrders(1), headOrders(11), headOrders(11), headOrders(11)]);
    const result = findings(side('base', { work: same(baseOrders()) }), side('head', { work: noisy }));
    const q = of(result.findings, 'queries');
    assert.equal(result.verdict, 'regressed');
    assert.equal(q[0].severity, 'approve');
    assert.match(q[0].detail, /in 4 of 5 rounds/);
  });

  it('ignores a rise under minDelta however large in percent, and one under regressPct however large in statements', () => {
    // 4 -> 8 statements: +100% but only 4 more (minDelta 5)
    assert.equal(
      findings(side('base', { work: same(baseOrders()) }), side('head', { work: same(headOrders(2)) })).findings.filter(
        (f) => f.signal === 'queries',
      ).length,
      0,
    );
    // 1000 -> 1050: +5% (regressPct 10), 50 more
    const big = (n: number) => perRound({ queries: n, calls: {} });
    const result = findings(side('base', { work: same(big(1000)) }), side('head', { work: same(big(1050)) }));
    assert.equal(of(result.findings, 'queries').length, 0);
    assert.equal(result.verdict, 'pass');
  });

  it('judges the whole round when the tests could not be snapshotted one by one, and says it is per round', () => {
    const result = findings(
      side('base', { work: same(perRound({ queries: 100, calls: {} })) }),
      side('head', { work: same(perRound({ queries: 140, calls: {} })) }),
    );
    const q = of(result.findings, 'queries');
    assert.equal(q.length, 1);
    assert.equal(q[0].per, 'round');
    assert.equal(q[0].severity, 'block');
    assert.match(q[0].detail, /^the database ran 140 statements per round against the base's 100 \(\+40%\)/);
  });

  it('names a test, not an operation, when the test calls several (per test)', () => {
    const base = attributed(
      { queries: 30, calls: {} },
      { 'test: orders.spec.ts > checkout': testUnit(3, 10), 'GET /health': op(1, 20) },
    );
    const head = attributed(
      { queries: 90, calls: {} },
      { 'test: orders.spec.ts > checkout': testUnit(3, 70), 'GET /health': op(1, 20) },
    );
    const q = of(findings(side('base', { work: same(base) }), side('head', { work: same(head) })).findings, 'queries');
    assert.equal(q.length, 1);
    assert.equal(q[0].per, 'test');
    assert.equal(q[0].operation, undefined);
    assert.match(
      q[0].detail,
      /^per test: "orders\.spec\.ts > checkout" ran 70 statements per round against the base's 10/,
    );
  });

  it('still names the round when the extra statements are in no attributed unit', () => {
    const base = attributed({ queries: 100, calls: {} }, { 'GET /orders': op(4, 40) });
    const head = attributed({ queries: 160, calls: {} }, { 'GET /orders': op(4, 40) });
    const q = of(findings(side('base', { work: same(base) }), side('head', { work: same(head) })).findings, 'queries');
    assert.equal(q.length, 1);
    assert.equal(q[0].per, 'round');
  });

  it('notes a fall that most rounds show, and a rise that the base shares is not a rise', () => {
    const result = findings(side('base', { work: same(headOrders(11)) }), side('head', { work: same(baseOrders()) }));
    assert.equal(result.verdict, 'pass');
    assert.ok(of(result.findings, 'queries', 'improvement').length >= 1);
    assert.equal(
      of(
        findings(side('base', { work: same(baseOrders()) }), side('head', { work: same(baseOrders()) })).findings,
        'queries',
      ).length,
      0,
    );
  });

  it('a regressPct and minDelta of the budgets change what counts', () => {
    const budgets = { ...DEFAULT_BUDGETS, queries: { regressPct: 500, minDelta: 5 } };
    assert.equal(
      of(
        findings(side('base', { work: same(baseOrders()) }), side('head', { work: same(headOrders(11)) }), budgets)
          .findings,
        'queries',
        'regression',
      ).length,
      1,
    );
    const lax = { ...DEFAULT_BUDGETS, queries: { regressPct: 1500, minDelta: 5 } };
    assert.equal(
      of(
        findings(side('base', { work: same(baseOrders()) }), side('head', { work: same(headOrders(11)) }), lax)
          .findings,
        'queries',
      ).length,
      0,
    );
  });
});

describe('a per-call ceiling', () => {
  const budgets = (perCall: number): Budgets => ({
    ...DEFAULT_BUDGETS,
    queries: { ...DEFAULT_BUDGETS.queries, operations: { 'GET /orders': { perCall } } },
  });

  it('blocks an operation that runs more statements per call than its ceiling', () => {
    const result = findings(
      side('base', { work: same(baseOrders()) }),
      side('head', { work: same(headOrders(11)) }),
      budgets(3),
    );
    const ceiling = of(result.findings, 'queries', 'ceiling');
    assert.equal(ceiling.length, 1);
    assert.equal(ceiling[0].severity, 'block');
    assert.equal(ceiling[0].head, 11);
    assert.match(ceiling[0].detail, /^GET \/orders ran 11 statements per call, above its ceiling of 3/);
  });

  it('holds when the operation stays under it', () => {
    const result = findings(
      side('base', { work: same(baseOrders()) }),
      side('head', { work: same(baseOrders()) }),
      budgets(3),
    );
    assert.equal(of(result.findings, 'queries', 'ceiling').length, 0);
    assert.equal(of(result.findings, 'queries', 'unmeasured').length, 0);
    assert.equal(result.verdict, 'pass');
  });

  it('asks a person when the ceiling could not be checked: no test exercised only that operation, or only the round was counted', () => {
    const multi = attributed({ queries: 50, calls: {} }, { 'test: a > b': testUnit(2, 50) });
    const a = findings(side('base', { work: same(multi) }), side('head', { work: same(multi) }), budgets(3));
    assert.equal(of(a.findings, 'queries', 'unmeasured').length, 1);
    assert.equal(a.verdict, 'regressed');
    assert.match(a.findings.find((f) => f.kind === 'unmeasured')?.detail ?? '', /ceiling was not checked/);
    const b = findings(
      side('base', { work: same(perRound({ queries: 5, calls: {} })) }),
      side('head', { work: same(perRound({ queries: 5, calls: {} })) }),
      budgets(3),
    );
    assert.equal(of(b.findings, 'queries', 'unmeasured').length, 1);
  });

  it("counts the ceiling as checked when the change's own new tests exercised the operation", () => {
    const multi = attributed({ queries: 50, calls: {} }, { 'test: a > b': testUnit(2, 50) });
    const extra = side('head', { work: same(baseOrders()) });
    const result = findings(
      side('base', { work: same(multi) }),
      side('head', { work: same(multi) }),
      budgets(3),
      extra,
    );
    assert.equal(of(result.findings, 'queries', 'unmeasured').length, 0);
  });

  it('is checked in the change-only phase too: it blocks there', () => {
    const extra = analyzeExtra(side('head', { work: same(headOrders(11)) }), budgets(3));
    const blocked = extra.findings.filter((f) => f.severity === 'block');
    assert.equal(blocked.length, 1);
    assert.match(blocked[0].detail, /^in the change's own new tests, GET \/orders ran 11 statements per call/);
  });
});

describe('calls to a stubbed dependency', () => {
  const withCalls = (n: number) =>
    attributed({ queries: 10, calls: { payments: n } }, { 'POST /orders': op(4, 10, { payments: n }) });

  it('blocks a second provider call per request, in every round', () => {
    const result = findings(side('base', { work: same(withCalls(4)) }), side('head', { work: same(withCalls(8)) }));
    const c = of(result.findings, 'calls');
    assert.equal(c.length, 1, JSON.stringify(c));
    assert.equal(c[0].kind, 'regression');
    assert.equal(c[0].severity, 'block');
    assert.equal(c[0].dependency, 'payments');
    assert.equal(c[0].operation, 'POST /orders');
    assert.match(
      c[0].detail,
      /^POST \/orders \(calls to payments\) made 8 calls per round against the base's 4 \(\+100%\)/,
    );
    assert.equal(result.verdict, 'breach');
  });

  it('ignores a rise under minDelta (calls: 2 more at least)', () => {
    assert.equal(
      of(
        findings(side('base', { work: same(withCalls(1)) }), side('head', { work: same(withCalls(2)) })).findings,
        'calls',
      ).length,
      0,
    );
  });

  it('reports a dependency the base never called as context, never as a regression', () => {
    const result = findings(side('base', { work: same(withCalls(0)) }), side('head', { work: same(withCalls(6)) }));
    const c = of(result.findings, 'calls');
    assert.ok(c.length >= 1 && c.every((f) => f.kind === 'context' && f.severity === 'note'), JSON.stringify(c));
    assert.match(c[0].detail, /the change calls payments, which the base never called: 6 calls per round/);
    assert.equal(result.verdict, 'pass');
  });

  it('judges each dependency on its own', () => {
    const two = (p: number, k: number) => perRound({ queries: 10, calls: { payments: p, kyc: k } });
    const result = findings(side('base', { work: same(two(10, 10)) }), side('head', { work: same(two(10, 30)) }));
    const c = of(result.findings, 'calls');
    assert.deepEqual(
      c.map((f) => [f.dependency, f.severity]),
      [['kyc', 'block']],
    );
  });
});

describe('a counter that cannot be read is unmeasured, never zero', () => {
  const unread = (problem: string): RoundWork => ({
    total: { queries: null, calls: {} },
    attribution: 'round',
    problems: [problem],
  });

  it('asks a person when the change statements cannot be counted, with the reason', () => {
    const result = findings(
      side('base', { work: same(perRound({ queries: 10, calls: {} })) }),
      side('head', { work: same(unread('pg_stat_statements is not installed')) }),
    );
    const u = of(result.findings, 'queries', 'unmeasured');
    assert.equal(u.length, 1);
    assert.equal(u[0].severity, 'approve');
    assert.equal(u[0].head, null);
    assert.match(
      u[0].detail,
      /could not be counted on the change \(pg_stat_statements is not installed\), so extra work cannot be ruled out/,
    );
    assert.equal(result.verdict, 'regressed');
  });

  it("notes, and does not block, when only the base's cannot be counted", () => {
    const result = findings(
      side('base', { work: same(unread('boom')) }),
      side('head', { work: same(perRound({ queries: 500, calls: {} })) }),
    );
    const u = of(result.findings, 'queries', 'unmeasured');
    assert.equal(u.length, 1);
    assert.equal(u[0].severity, 'note');
    assert.equal(result.verdict, 'pass');
  });

  it('never blocks a rise in the rounds that could be compared when some rounds could not be read', () => {
    const good = (n: number) => perRound({ queries: n, calls: {} });
    const head = rounds([good(140), good(140), perRound({ queries: null, calls: {} }), good(140), good(140)]);
    const result = findings(side('base', { work: same(good(100)) }), side('head', { work: head }));
    const q = of(result.findings, 'queries');
    assert.equal(q.length, 1);
    assert.equal(q[0].severity, 'approve');
    assert.match(q[0].detail, /1 not readable/);
  });

  it('says nothing about a service with no database and no stub, and names the engines it does not count', () => {
    assert.equal(findings(side('base'), side('head')).findings.length, 0);
    const mongo: RoundWork = { total: { calls: {} }, attribution: 'round', unsupported: ['mongodb (docs)'] };
    const result = findings(side('base', { work: same(mongo) }), side('head', { work: same(mongo) }));
    const u = of(result.findings, 'queries', 'unmeasured');
    assert.equal(u.length, 1);
    assert.equal(u[0].severity, 'note');
    assert.match(u[0].detail, /the statements of mongodb \(docs\) are not counted/);
    assert.equal(result.verdict, 'pass');
  });

  it('asks a person when a dependency journal cannot be read on the change', () => {
    const head: RoundWork = { total: { calls: { payments: null } }, attribution: 'round' };
    const result = findings(
      side('base', { work: same({ total: { calls: { payments: 3 } }, attribution: 'round' }) }),
      side('head', { work: same(head) }),
    );
    const u = of(result.findings, 'calls', 'unmeasured');
    assert.equal(u.length, 1);
    assert.equal(u[0].dependency, 'payments');
    assert.equal(u[0].severity, 'approve');
  });
});

describe('response size per operation', () => {
  const sizes = (n: number) => ({ 'GET /orders': [n, n, n, n] });
  const budgets = (extra: Partial<Budgets['bytes']> = {}): Budgets => ({
    ...DEFAULT_BUDGETS,
    bytes: { ...DEFAULT_BUDGETS.bytes, ...extra },
  });

  it('asks a person when an operation answers with consistently more data', () => {
    const result = findings(side('base', { sizes: same(sizes(10_000)) }), side('head', { sizes: same(sizes(40_000)) }));
    const b = of(result.findings, 'bytes');
    assert.equal(b.length, 1);
    assert.equal(b[0].kind, 'regression');
    assert.equal(b[0].severity, 'approve');
    assert.equal(b[0].operation, 'GET /orders');
    assert.match(
      b[0].detail,
      /^GET \/orders answers with more data at p95, from 9\.8 KiB to 39\.1 KiB \(\+300%\), in 5 of 5 rounds; 25% is allowed/,
    );
    assert.equal(result.verdict, 'regressed');
  });

  it('ignores a difference under minDelta or under regressPct, and a rise only some rounds show', () => {
    assert.equal(
      of(
        findings(side('base', { sizes: same(sizes(100)) }), side('head', { sizes: same(sizes(900)) })).findings,
        'bytes',
      ).length,
      0,
    );
    assert.equal(
      of(
        findings(side('base', { sizes: same(sizes(100_000)) }), side('head', { sizes: same(sizes(110_000)) })).findings,
        'bytes',
      ).length,
      0,
    );
    const mixed = rounds([sizes(40_000), sizes(10_000), sizes(10_000), sizes(10_000), sizes(10_000)]);
    assert.equal(
      of(findings(side('base', { sizes: same(sizes(10_000)) }), side('head', { sizes: mixed })).findings, 'bytes')
        .length,
      0,
    );
  });

  it('blocks a response above its own ceiling', () => {
    const result = findings(
      side('base', { sizes: same(sizes(10_000)) }),
      side('head', { sizes: same(sizes(70_000)) }),
      budgets({ operations: { 'GET /orders': { p95Bytes: 65_536 } } }),
    );
    const c = of(result.findings, 'bytes', 'ceiling');
    assert.equal(c.length, 1);
    assert.equal(c[0].severity, 'block');
    assert.match(c[0].detail, /^GET \/orders answered with 68\.4 KiB at p95, above its ceiling of 64 KiB/);
    assert.equal(result.verdict, 'breach');
  });

  it('asks a person when a ceiling was never checked, and counts the change-only phase as checking it', () => {
    const ceilings = budgets({ operations: { 'GET /nothing': { p95Bytes: 10 } } });
    const result = findings(side('base', { sizes: same(sizes(1)) }), side('head', { sizes: same(sizes(1)) }), ceilings);
    assert.equal(of(result.findings, 'bytes', 'unmeasured').length, 1);
    const checked = findings(
      side('base', { sizes: same(sizes(1)) }),
      side('head', { sizes: same(sizes(1)) }),
      ceilings,
      side('head', { sizes: same({ 'GET /nothing': [1, 1, 1] }) }),
    );
    assert.equal(of(checked.findings, 'bytes', 'unmeasured').length, 0);
  });

  it('notes an operation that answers with consistently less data', () => {
    const result = findings(side('base', { sizes: same(sizes(40_000)) }), side('head', { sizes: same(sizes(10_000)) }));
    assert.equal(of(result.findings, 'bytes', 'improvement').length, 1);
    assert.equal(result.verdict, 'pass');
  });

  it('reads a feed from before sizes were recorded: nothing to judge, nothing broken', () => {
    const result = findings(side('base'), side('head'));
    assert.equal(of(result.findings, 'bytes').length, 0);
    assert.equal(result.verdict, 'pass');
  });

  it('judges an operation with fewer than 3 calls on a side by nothing', () => {
    const few = { 'GET /orders': [10, 10] };
    const huge = { 'GET /orders': [90_000, 90_000] };
    const once = (value: typeof few) => [value, undefined, undefined, undefined, undefined];
    assert.equal(
      of(findings(side('base', { sizes: once(few) }), side('head', { sizes: once(huge) })).findings, 'bytes').length,
      0,
    );
  });

  it('judges the change-only phase against its ceilings, with no base', () => {
    const extra = analyzeExtra(
      side('head', { sizes: same(sizes(70_000)) }),
      budgets({ operations: { 'GET /orders': { p95Bytes: 65_536 } } }),
    );
    assert.equal(extra.findings.filter((f) => f.signal === 'bytes' && f.severity === 'block').length, 1);
  });
});

describe('budgets for the work signals', () => {
  it('fills the defaults and takes the stricter of the base and the change', () => {
    assert.deepEqual(resolveBudgets(undefined, undefined).queries, { regressPct: 10, minDelta: 5 });
    const resolved = resolveBudgets(
      {
        queries: { regressPct: 20, minDelta: 3, operations: { 'GET /orders': { perCall: 5 } } },
        calls: { regressPct: 50 },
        bytes: { operations: { 'GET /a': { p95Bytes: 5000 } } },
      },
      {
        queries: { regressPct: 10, operations: { 'GET /orders': { perCall: 8 }, 'GET /b': { perCall: 2 } } },
        calls: { minDelta: 1 },
        bytes: { regressPct: 40, operations: { 'GET /a': { p95Bytes: 9000 } } },
      },
    );
    assert.deepEqual(resolved.queries, {
      regressPct: 10,
      minDelta: 3,
      operations: { 'GET /b': { perCall: 2 }, 'GET /orders': { perCall: 5 } },
    });
    assert.deepEqual(resolved.calls, { regressPct: 10, minDelta: 1 });
    assert.deepEqual(resolved.bytes, { regressPct: 25, minDelta: 1024, operations: { 'GET /a': { p95Bytes: 5000 } } });
  });

  it('rejects wrong types, negative numbers and unknown keys, naming the key', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ queries: { regressPct: 'lots' } }, /budgets\.queries\.regressPct must be a number/],
      [{ queries: { minDelta: -1 } }, /budgets\.queries\.minDelta must be a number of 0 or more/],
      [{ queries: { perCall: 3 } }, /budgets\.queries\.perCall is not a budget/],
      [{ queries: { operations: { 'GET /a': { p95Ms: 3 } } } }, /operations\['GET \/a'\]\.p95Ms is not/],
      [
        { queries: { operations: { 'GET /a': {} } } },
        /operations\['GET \/a'\]\.perCall is required \(the operation's ceiling in statements per call\)/,
      ],
      [{ calls: { regressPct: -5 } }, /budgets\.calls\.regressPct/],
      [
        { bytes: { operations: { 'GET /a': { p95Bytes: 'big' } } } },
        /operations\['GET \/a'\]\.p95Bytes must be a number/,
      ],
      [{ bytes: { minDelta: 'x' } }, /budgets\.bytes\.minDelta/],
    ];
    for (const [raw, error] of cases) assert.throws(() => resolveBudgets(undefined, raw), error);
  });

  it('refuses a sizing block that names no file, both kinds, a path outside the repository or an unknown key', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ sizing: {} }, /needs exactly one of manifests/],
      [
        { sizing: { manifests: ['a.yaml'], values: { file: 'v.yaml', cpuRequest: 'a.b' } } },
        /needs exactly one of manifests/,
      ],
      [{ sizing: { manifests: [] } }, /non-empty list/],
      [{ sizing: { manifests: ['/etc/x.yaml'] } }, /must be a path inside the repository/],
      [{ sizing: { manifests: ['../x.yaml'] } }, /must be a path inside the repository/],
      [{ sizing: { manifests: ['deploy/${ENV}.yaml'] } }, /must be a path inside the repository/],
      [{ sizing: { manifests: [3] } }, /budgets\.sizing\.manifests\[0\] must be a path/],
      [{ sizing: { manifests: ['a.yaml'], container: '' } }, /container must be a container name/],
      [{ sizing: { manifests: ['a.yaml'], cpu: 1 } }, /budgets\.sizing\.cpu is not a budget/],
      [{ sizing: { values: { file: 'v.yaml' } } }, /names no quantity/],
      [{ sizing: { values: { file: 'v.yaml', cpuRequest: 'resources..cpu' } } }, /dotted path/],
      [{ sizing: { values: { file: 'v.yaml', cpu: 'a.b' } } }, /sizing\.values\.cpu is not a budget/],
    ];
    for (const [raw, error] of cases) assert.throws(() => resolveBudgets(undefined, raw), error);
  });

  it('keeps the sizing pointer of the change, else the base, and never treats it as a budget to loosen', () => {
    const base = { sizing: { manifests: ['deploy/old.yaml'], container: 'a' } };
    const head = { sizing: { manifests: ['deploy/new.yaml'] } };
    assert.deepEqual(resolveBudgets(base, head).sizing, { manifests: ['deploy/new.yaml'] });
    assert.deepEqual(resolveBudgets(base, undefined).sizing, { manifests: ['deploy/old.yaml'], container: 'a' });
    assert.deepEqual(budgetsLoosened(base, head), []);
    assert.deepEqual(budgetsLoosened(base, { queries: { regressPct: 10 } }), []);
    assert.equal(
      parseBudgets({ sizing: { values: { file: 'v.yaml', memoryLimit: 'resources.limits.memory' } } }, 'f')?.sizing
        ?.values?.memoryLimit,
      'resources.limits.memory',
    );
  });

  it('asks about a loosened work budget: a ceiling removed or raised, a percentage or minimum raised', () => {
    const before = {
      queries: { operations: { 'GET /orders': { perCall: 3 } } },
      bytes: { operations: { 'GET /a': { p95Bytes: 5000 } } },
    };
    assert.deepEqual(budgetsLoosened(before, before), []);
    assert.deepEqual(
      budgetsLoosened(before, { ...before, queries: { operations: { 'GET /orders': { perCall: 2 } } } }),
      [],
    );
    assert.deepEqual(
      budgetsLoosened(before, { bytes: before.bytes, queries: { operations: { 'GET /orders': { perCall: 9 } } } }),
      ["budgets.queries.operations['GET /orders'].perCall raised: 3 -> 9"],
    );
    assert.deepEqual(budgetsLoosened(before, { queries: {}, bytes: before.bytes }), [
      "budgets.queries.operations['GET /orders'].perCall removed (was 3)",
    ]);
    assert.deepEqual(
      budgetsLoosened(before, { queries: before.queries, bytes: { operations: { 'GET /a': { p95Bytes: 9000 } } } }),
      ["budgets.bytes.operations['GET /a'].p95Bytes raised: 5000 -> 9000"],
    );
    assert.deepEqual(
      budgetsLoosened(before, {
        ...before,
        queries: { ...before.queries, regressPct: 50, minDelta: 50 },
        calls: { regressPct: 99, minDelta: 9 },
        bytes: { ...before.bytes, regressPct: 90, minDelta: 99999 },
      }),
      [
        'budgets.queries.regressPct raised: 10 -> 50',
        'budgets.queries.minDelta raised: 5 -> 50',
        'budgets.calls.regressPct raised: 10 -> 99',
        'budgets.calls.minDelta raised: 2 -> 9',
        'budgets.bytes.regressPct raised: 25 -> 90',
        'budgets.bytes.minDelta raised: 1024 -> 99999',
      ],
    );
    // a new block is compared with the defaults: looser than them is a loosening, equal is not
    assert.equal(budgetsLoosened(undefined, { queries: { regressPct: 30 } }).length, 1);
    assert.deepEqual(
      budgetsLoosened(undefined, { queries: { regressPct: 10 }, bytes: { operations: { 'GET /a': { p95Bytes: 1 } } } }),
      [],
    );
  });
});

describe('the work signals are deterministic', () => {
  it('judges the same sides to the same findings, in the same order', () => {
    const a = findings(side('base', { work: same(baseOrders()) }), side('head', { work: same(headOrders(11)) }));
    const b = findings(side('base', { work: same(baseOrders()) }), side('head', { work: same(headOrders(11)) }));
    assert.deepEqual(a, b);
  });
});
