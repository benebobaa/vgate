import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { analyze, analyzeExtra, median, p95, slope } from './analyze.ts';
import { budgetsLoosened, resolveBudgets } from './budgets.ts';
import {
  DEFAULT_BUDGETS,
  type Budgets,
  type ProcessSample,
  type ResourceFinding,
  type RoundResult,
  type SideRun,
} from './types.ts';

const MIB = 1024 * 1024;
const ROUNDS = 5;

/** Per-side overrides. Series (fds, tcp, threads, rssMb) are [start, after round 1, ..., after round n]. */
interface Spec {
  rounds?: number;
  fds?: Array<number | null>;
  tcp?: Array<number | null>;
  threads?: Array<number | null>;
  rssMb?: Array<number | null>;
  /** Per measured round. */
  peakMb?: Array<number | null>;
  cpu?: Array<number | null>;
  failed?: number[];
  /** Per measured round: how many tests were selected (default 40). */
  total?: number[];
  /** Per measured round: how many of them were skipped (default: the field is absent). */
  skipped?: number[];
  /** Per measured round: calls' durations per operation. */
  latencies?: Array<Record<string, number[]>>;
}

const flat = (value: number, rounds: number) => Array.from({ length: rounds + 1 }, () => value);

/** A measured side: steady defaults unless `spec` says otherwise, plus a wild warm-up round that must be ignored. */
function run(side: 'base' | 'head', spec: Spec = {}): SideRun {
  const n = spec.rounds ?? ROUNDS;
  const fds = spec.fds ?? flat(40, n);
  const tcp = spec.tcp ?? flat(4, n);
  const threads = spec.threads ?? flat(12, n);
  const rss = spec.rssMb ?? flat(100, n);
  const sample = (i: number): ProcessSample => ({
    at: 1_700_000_000_000 + i * 1000,
    rssBytes: rss[i] === null ? null : rss[i] * MIB,
    fds: fds[i],
    tcp: tcp[i],
    threads: threads[i],
    cpuSeconds: null,
  });
  const round = (r: number): RoundResult => ({
    side,
    round: r,
    idle: sample(r),
    peakRssBytes: r === 0 ? 999 * MIB : spec.peakMb?.[r - 1] === null ? null : (spec.peakMb?.[r - 1] ?? 150) * MIB,
    cpuSeconds: r === 0 ? 99 : spec.cpu?.[r - 1] === undefined ? 1 : spec.cpu[r - 1],
    latencies:
      r === 0
        ? { 'GET /orders': [5000, 5000, 5000] }
        : (spec.latencies?.[r - 1] ?? { 'GET /orders': [10, 11, 12, 13] }),
    tests: {
      total: r === 0 ? 40 : (spec.total?.[r - 1] ?? 40),
      failed: r === 0 ? 0 : (spec.failed?.[r - 1] ?? 0),
      ...(spec.skipped && r > 0 ? { skipped: spec.skipped[r - 1] } : {}),
    },
    durationMs: 1000,
  });
  return {
    side,
    start: sample(0),
    rounds: Array.from({ length: n + 1 }, (_, r) => round(r)),
    probe: 'container',
  };
}

function budgets(change: (b: Budgets) => void = () => {}): Budgets {
  const b = structuredClone(DEFAULT_BUDGETS);
  change(b);
  return b;
}

const unmeasured = (n: number) => Array.from({ length: n + 1 }, () => null);
const ofKind = (findings: ResourceFinding[], signal: string, kind: string) =>
  findings.filter((f) => f.signal === signal && f.kind === kind);
/** Every round's calls to one operation take `ms`. */
const calls = (op: string, values: number[]) => values.map((v) => ({ [op]: [v, v, v] }));

describe('resolveBudgets', () => {
  it('fills the defaults when neither side has a block', () => {
    assert.deepEqual(resolveBudgets(undefined, undefined), DEFAULT_BUDGETS);
  });

  it('takes the stricter of the base and the change: lower ceilings and percentages, more rounds', () => {
    const resolved = resolveBudgets(
      {
        workload: { rounds: 4 },
        latency: { regressPct: 10, p95Ms: 500, operations: { 'POST /orders': { p95Ms: 300 } } },
        memory: { peakMb: 512, leakMbPerRound: 4 },
        handles: { tolerance: 1 },
      },
      {
        workload: { rounds: 7 },
        latency: {
          regressPct: 30,
          minDeltaMs: 2,
          p95Ms: 800,
          operations: { 'POST /orders': { p95Ms: 200 }, 'GET /a': { p95Ms: 50 } },
        },
        memory: { peakMb: 1024, regressPct: 10 },
        cpu: { regressPct: 50 },
        handles: { tolerance: 5 },
      },
    );
    assert.deepEqual(resolved, {
      workload: { rounds: 7 },
      latency: {
        regressPct: 10,
        minDeltaMs: 2,
        p95Ms: 500,
        operations: { 'GET /a': { p95Ms: 50 }, 'POST /orders': { p95Ms: 200 } },
      },
      memory: { peakMb: 512, regressPct: 10, leakMbPerRound: 2 },
      cpu: { regressPct: 30 },
      handles: { tolerance: 1 },
      queries: { regressPct: 10, minDelta: 5 },
      calls: { regressPct: 10, minDelta: 2 },
      bytes: { regressPct: 25, minDelta: 1024 },
    });
  });

  it('keeps a ceiling only one side states', () => {
    assert.equal(resolveBudgets(undefined, { latency: { p95Ms: 400 } }).latency.p95Ms, 400);
    assert.equal(resolveBudgets({ memory: { peakMb: 256 } }, {}).memory.peakMb, 256);
  });

  it("always uses the base's grep: none there, or no block, is the whole suite", () => {
    assert.equal(
      resolveBudgets({ workload: { grep: '@perf' } }, { workload: { grep: '@fast' } }).workload.grep,
      '@perf',
    );
    assert.equal(resolveBudgets({ latency: { p95Ms: 500 } }, { workload: { grep: '@fast' } }).workload.grep, undefined);
    assert.equal(resolveBudgets(undefined, { workload: { grep: '@fast' } }).workload.grep, undefined);
  });

  it('rejects wrong types, negative numbers, too few rounds and unknown keys, naming the key', () => {
    const cases: Array<[unknown, RegExp]> = [
      ['fast', /service\.yaml: budgets must be a mapping/],
      [{ latency: { p95Ms: 'fast' } }, /service\.yaml: budgets\.latency\.p95Ms must be a number/],
      [{ memory: { peakMb: -1 } }, /budgets\.memory\.peakMb must be a number of 0 or more/],
      [{ workload: { rounds: 2 } }, /budgets\.workload\.rounds must be a whole number of 3 or more/],
      [{ workload: { rounds: 3.5 } }, /budgets\.workload\.rounds/],
      [{ workload: { grep: '' } }, /budgets\.workload\.grep/],
      [{ disk: {} }, /budgets\.disk is not a budget/],
      [{ cpu: { regresPct: 10 } }, /budgets\.cpu\.regresPct is not a budget/],
      [{ latency: { operations: { 'GET /a': { p95: 3 } } } }, /budgets\.latency\.operations\['GET \/a'\]\.p95 is not/],
      [{ latency: { operations: { 'GET /a': {} } } }, /operations\['GET \/a'\]\.p95Ms is required/],
    ];
    for (const [raw, error] of cases) assert.throws(() => resolveBudgets(undefined, raw), error);
    assert.throws(
      () => resolveBudgets({ handles: { tolerance: -2 } }, undefined, 'regression/orders/service.yaml'),
      /regression\/orders\/service\.yaml \(merge base\): budgets\.handles\.tolerance/,
    );
  });
});

describe('budgetsLoosened', () => {
  const base = {
    workload: { grep: '@perf', rounds: 5 },
    latency: { p95Ms: 500, operations: { 'POST /orders': { p95Ms: 300 } } },
    memory: { peakMb: 512 },
  };

  it('finds nothing when the change keeps or tightens every budget', () => {
    assert.deepEqual(budgetsLoosened(base, base), []);
    assert.deepEqual(
      budgetsLoosened(base, {
        ...base,
        latency: { p95Ms: 400, regressPct: 10, operations: { 'POST /orders': { p95Ms: 250 } } },
      }),
      [],
    );
  });

  it('judges a block the base did not have against the defaults', () => {
    assert.deepEqual(budgetsLoosened(undefined, { latency: { p95Ms: 500, regressPct: 10 } }), []);
    assert.equal(budgetsLoosened(undefined, { latency: { regressPct: 90 } }).length, 1);
    assert.equal(budgetsLoosened(undefined, { workload: { grep: '@perf' } }).length, 1);
    assert.deepEqual(budgetsLoosened(undefined, undefined), []);
    assert.deepEqual(budgetsLoosened(null, null), []);
  });

  it('finds a removed block', () => {
    assert.match(budgetsLoosened(base, undefined).join('\n'), /^budgets removed/);
  });

  it('finds a ceiling raised or removed', () => {
    assert.deepEqual(budgetsLoosened(base, { ...base, latency: { p95Ms: 800 }, memory: {} }), [
      'budgets.latency.p95Ms raised: 500 -> 800',
      "budgets.latency.operations['POST /orders'].p95Ms removed (was 300)",
      'budgets.memory.peakMb removed (was 512)',
    ]);
  });

  it('finds a percentage, a minimum or a tolerance raised, against the defaults when unstated', () => {
    assert.deepEqual(
      budgetsLoosened(
        { latency: { regressPct: 10 } },
        {
          latency: { regressPct: 15, minDeltaMs: 10 },
          memory: { regressPct: 30, leakMbPerRound: 3 },
          cpu: { regressPct: 31 },
          handles: { tolerance: 3 },
        },
      ),
      [
        'budgets.latency.regressPct raised: 10 -> 15',
        'budgets.latency.minDeltaMs raised: 5 -> 10',
        'budgets.memory.regressPct raised: 25 -> 30',
        'budgets.memory.leakMbPerRound raised: 2 -> 3',
        'budgets.cpu.regressPct raised: 30 -> 31',
        'budgets.handles.tolerance raised: 2 -> 3',
      ],
    );
  });

  it('finds fewer rounds and a grep added or changed, but not a grep removed', () => {
    assert.deepEqual(budgetsLoosened({ workload: { rounds: 6 } }, { workload: { rounds: 4, grep: '@perf' } }), [
      'budgets.workload.rounds lowered: 6 -> 4',
      "budgets.workload.grep added: '@perf' (the run would drive only those tests, not the whole suite)",
    ]);
    assert.deepEqual(budgetsLoosened(base, { ...base, workload: { grep: '@smoke' } }), [
      "budgets.workload.grep changed: '@perf' -> '@smoke'",
    ]);
    assert.deepEqual(budgetsLoosened(base, { ...base, workload: {} }), []);
  });

  it('never throws: an invalid block is itself a finding', () => {
    assert.match(
      budgetsLoosened(base, { latency: { p95Ms: 'slow' } })[0],
      /^budgets invalid: .*budgets\.latency\.p95Ms/,
    );
    assert.match(budgetsLoosened(base, 'nope')[0], /^budgets invalid/);
    assert.match(budgetsLoosened({ memory: [] }, base)[0], /base's budgets are invalid/);
  });
});

describe('statistics', () => {
  it('p95 by nearest rank, median, least-squares slope', () => {
    assert.equal(p95([]), null);
    assert.equal(p95([7]), 7);
    assert.equal(p95(Array.from({ length: 20 }, (_, i) => i + 1)), 19);
    assert.equal(p95(Array.from({ length: 100 }, (_, i) => 100 - i)), 95);
    assert.equal(median([]), null);
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 3, 2]), 2.5);
    assert.equal(slope([10, 12, 14, 16]), 2);
    assert.equal(slope([5, 5, 5]), 0);
    assert.equal(slope([10, null, 14]), 2);
    assert.equal(slope([10]), 0);
  });
});

describe('analyze', () => {
  it('passes a change that behaves like the base', () => {
    const result = analyze(run('base'), run('head'), budgets());
    assert.equal(result.verdict, 'pass');
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.reasons, ['pass: nothing leaks, exceeds a ceiling or regresses against the base']);
  });

  it('blocks file descriptors that grow steadily and never return to idle', () => {
    const result = analyze(run('base'), run('head', { fds: [40, 45, 50, 55, 60, 65] }), budgets());
    assert.equal(result.verdict, 'breach');
    const [leak] = ofKind(result.findings, 'fds', 'leak');
    assert.equal(leak.severity, 'block');
    assert.equal(
      leak.detail,
      'open file descriptors grew by 25 over 5 rounds (5 per round) and did not return to idle; the base grew by 0',
    );
    assert.deepEqual([leak.base, leak.head, leak.limit], [0, 25, 2]);
    assert.deepEqual(result.reasons, ['breach: 1 leak (fds)', leak.detail]);
  });

  it('asks a person about handle growth that is not steady', () => {
    const result = analyze(run('base'), run('head', { fds: [40, 52, 41, 50, 44, 48] }), budgets());
    assert.equal(result.verdict, 'regressed');
    const [leak] = ofKind(result.findings, 'fds', 'leak');
    assert.equal(leak.severity, 'approve');
    assert.match(leak.detail, /grew by 8 over 5 rounds but not steadily/);
  });

  it('asks a person about a leak the base shares: the change runs its own tests on the base too', () => {
    const growing = [40, 45, 50, 55, 60, 65];
    const result = analyze(
      run('base', { threads: growing }),
      run('head', { threads: [40, 45, 50, 56, 61, 66] }),
      budgets(),
    );
    assert.equal(result.verdict, 'regressed');
    const [shared] = ofKind(result.findings, 'threads', 'pre-existing');
    assert.equal(shared.severity, 'approve');
    assert.equal(
      shared.detail,
      'threads grew by 26 over 5 rounds on the change and by 25 on the base: both leak, the leak must still be ' +
        'fixed, and a person must confirm the base really had it',
    );
    assert.equal(result.reasons[0], 'regressed: 1 leak the base shares (threads)');
  });

  it('notes a base leak the change does not have, and passes', () => {
    const result = analyze(run('base', { fds: [40, 45, 50, 55, 60, 65] }), run('head'), budgets());
    assert.equal(result.verdict, 'pass');
    assert.equal(ofKind(result.findings, 'fds', 'improvement')[0].severity, 'note');
  });

  it('blocks a TCP connection leak beyond what the base gained', () => {
    const result = analyze(
      run('base', { tcp: [4, 5, 5, 6, 6, 6] }),
      run('head', { tcp: [4, 6, 8, 10, 12, 14] }),
      budgets(),
    );
    assert.equal(result.verdict, 'breach');
    const [leak] = ofKind(result.findings, 'tcp', 'leak');
    assert.match(leak.detail, /^TCP connections grew by 10 over 5 rounds \(2 per round\).*the base grew by 2$/);
  });

  it('tolerates growth within the tolerance', () => {
    assert.equal(analyze(run('base'), run('head', { fds: [40, 41, 41, 42, 42, 42] }), budgets()).verdict, 'pass');
  });

  it('blocks idle memory that grows steadily', () => {
    const result = analyze(run('base'), run('head', { rssMb: [100, 105, 110, 115, 120, 125] }), budgets());
    assert.equal(result.verdict, 'breach');
    const [leak] = ofKind(result.findings, 'memory', 'leak');
    assert.equal(leak.severity, 'block');
    assert.equal(
      leak.detail,
      'idle memory grew by 5 MiB per round over 5 rounds (100 MiB to 125 MiB) and did not return; ' +
        'the base grew by 0 MiB per round and 2 MiB per round is allowed',
    );
  });

  it('asks a person about memory that grows but not steadily', () => {
    const result = analyze(run('base'), run('head', { rssMb: [100, 112, 108, 122, 118, 130] }), budgets());
    assert.equal(result.verdict, 'regressed');
    assert.equal(ofKind(result.findings, 'memory', 'leak')[0].severity, 'approve');
  });

  it("allows growth up to 1% of the base's idle memory per round for a large heap", () => {
    const big = (perRound: number) => Array.from({ length: 6 }, (_, i) => 2000 + i * perRound);
    const base = run('base', { rssMb: flat(2000, 5) });
    assert.equal(analyze(base, run('head', { rssMb: big(15) }), budgets()).verdict, 'pass');
    const leaking = analyze(base, run('head', { rssMb: big(25) }), budgets());
    assert.equal(leaking.verdict, 'breach');
    assert.equal(ofKind(leaking.findings, 'memory', 'leak')[0].limit, 20);
  });

  it('asks a person about memory growth the base shares, and notes growth only the base had', () => {
    const growing = [100, 105, 110, 115, 120, 125];
    const shared = analyze(run('base', { rssMb: growing }), run('head', { rssMb: growing }), budgets());
    assert.equal(shared.verdict, 'regressed');
    const [finding] = ofKind(shared.findings, 'memory', 'pre-existing');
    assert.equal(finding.severity, 'approve');
    assert.match(
      finding.detail,
      /^idle memory grew by 5 MiB per round .* on the change and by 5 MiB per round on the base: both leak/,
    );
    const fixed = analyze(run('base', { rssMb: growing }), run('head'), budgets());
    assert.equal(fixed.verdict, 'pass');
    assert.equal(ofKind(fixed.findings, 'memory', 'improvement').length, 1);
  });

  it('blocks a peak above the ceiling', () => {
    const result = analyze(
      run('base'),
      run('head', { peakMb: [600, 610, 590, 620, 600] }),
      budgets((b) => (b.memory.peakMb = 512)),
    );
    assert.equal(result.verdict, 'breach');
    const [ceiling] = ofKind(result.findings, 'memory', 'ceiling');
    assert.equal(ceiling.detail, 'peak memory reached 600 MiB, above the ceiling of 512 MiB (the base: 150 MiB)');
  });

  it('asks a person about a peak well above the base, and notes one well below', () => {
    const higher = analyze(run('base'), run('head', { peakMb: [200, 200, 200, 200, 200] }), budgets());
    assert.equal(higher.verdict, 'regressed');
    assert.equal(
      ofKind(higher.findings, 'memory', 'regression')[0].detail,
      'peak memory rose from 150 MiB to 200 MiB (+33%), more than the 25% allowed',
    );
    const lower = analyze(run('base'), run('head', { peakMb: [100, 100, 100, 100, 100] }), budgets());
    assert.equal(lower.verdict, 'pass');
    assert.equal(ofKind(lower.findings, 'memory', 'improvement').length, 1);
  });

  it('ignores a peak difference below 5 MiB however large in percent', () => {
    const base = run('base', { peakMb: [10, 10, 10, 10, 10] });
    assert.equal(analyze(base, run('head', { peakMb: [14, 14, 14, 14, 14] }), budgets()).verdict, 'pass');
  });

  it('blocks an operation above its own ceiling, or the global one', () => {
    const slow = calls('POST /orders', [350, 360, 340, 355, 345]);
    const own = analyze(
      run('base'),
      run('head', { latencies: slow }),
      budgets((b) => {
        b.latency.p95Ms = 1000;
        b.latency.operations = { 'POST /orders': { p95Ms: 300 } };
      }),
    );
    assert.equal(own.verdict, 'breach');
    const [ceiling] = ofKind(own.findings, 'latency', 'ceiling');
    assert.equal(ceiling.operation, 'POST /orders');
    assert.equal(ceiling.limit, 300);
    assert.equal(
      ceiling.detail,
      'POST /orders answered in 350 ms at p95, above its ceiling of 300 ms (the base does not serve it)',
    );
    const global = analyze(
      run('base'),
      run('head', { latencies: slow }),
      budgets((b) => (b.latency.p95Ms = 200)),
    );
    assert.equal(ofKind(global.findings, 'latency', 'ceiling')[0].limit, 200);
  });

  it('asks a person about an operation consistently slower than the base', () => {
    const base = run('base', { latencies: calls('GET /orders', [20, 22, 21, 20, 23]) });
    const head = run('head', { latencies: calls('GET /orders', [40, 41, 39, 42, 40]) });
    const result = analyze(base, head, budgets());
    assert.equal(result.verdict, 'regressed');
    const [regression] = ofKind(result.findings, 'latency', 'regression');
    assert.equal(
      regression.detail,
      'GET /orders got slower at p95, from 21 ms to 40 ms (+90%), in 5 of 5 rounds; 20% is allowed',
    );
    assert.deepEqual(result.reasons, ['regressed: 1 regression (latency)', regression.detail]);
  });

  it('passes a slower median that is not consistent across rounds', () => {
    // The median goes from 30 ms to 40 ms, but the change is slower in only 2 of the 5 rounds.
    const base = run('base', { latencies: calls('GET /orders', [10, 10, 100, 30, 30]) });
    const head = run('head', { latencies: calls('GET /orders', [40, 40, 40, 20, 20]) });
    assert.equal(analyze(base, head, budgets()).verdict, 'pass');
  });

  it('passes a slowdown below minDeltaMs', () => {
    const base = run('base', { latencies: calls('GET /orders', [2, 2, 2, 2, 2]) });
    const head = run('head', { latencies: calls('GET /orders', [4, 4, 4, 4, 4]) });
    assert.equal(analyze(base, head, budgets()).verdict, 'pass');
  });

  it('judges no operation with fewer than 3 calls on a side', () => {
    const once = (ms: number): Array<Record<string, number[]>> => [
      { 'GET /rare': [ms] },
      { 'GET /rare': [ms] },
      {},
      {},
      {},
    ];
    const result = analyze(
      run('base', { latencies: once(10) }),
      run('head', { latencies: once(900) }),
      budgets((b) => (b.latency.p95Ms = 100)),
    );
    assert.equal(result.verdict, 'pass');
    const baseRare = run('base', { latencies: [{ 'GET /rare': [10] }, {}, {}, {}, {}] });
    const headRare = run('head', { latencies: calls('GET /rare', [90, 90, 90, 90, 90]) });
    const rare = analyze(baseRare, headRare, budgets());
    assert.equal(ofKind(rare.findings, 'latency', 'regression').length, 0);
    assert.equal(rare.verdict, 'inconclusive', 'the two sides called it a different number of times');
  });

  it('holds an operation only the change serves to the ceilings alone, and asks why the base never called it', () => {
    const both = Array.from({ length: 5 }, () => ({ 'GET /orders': [10, 11, 12, 13], 'POST /new': [80, 80, 80] }));
    const head = run('head', { latencies: both });
    const result = analyze(run('base'), head, budgets());
    assert.equal(result.verdict, 'inconclusive');
    assert.deepEqual(
      result.findings.map((f) => [f.signal, f.kind]),
      [['workload', 'inconclusive']],
    );
    assert.equal(
      analyze(
        run('base'),
        head,
        budgets((b) => (b.latency.p95Ms = 50)),
      ).verdict,
      'breach',
    );
  });

  it('notes an operation consistently faster than the base', () => {
    const base = run('base', { latencies: calls('GET /orders', [40, 40, 40, 40, 40]) });
    const head = run('head', { latencies: calls('GET /orders', [20, 20, 20, 20, 20]) });
    const result = analyze(base, head, budgets());
    assert.equal(result.verdict, 'pass');
    assert.equal(ofKind(result.findings, 'latency', 'improvement').length, 1);
  });

  it('asks a person about more CPU per round than the base allows', () => {
    const result = analyze(run('base'), run('head', { cpu: [1.5, 1.4, 1.6, 1.5, 1.5] }), budgets());
    assert.equal(result.verdict, 'regressed');
    assert.equal(
      ofKind(result.findings, 'cpu', 'regression')[0].detail,
      "the app used 1.5 s of CPU per round against the base's 1 s (+50%), more than the 30% allowed",
    );
    const tiny = analyze(
      run('base', { cpu: [0.1, 0.1, 0.1, 0.1, 0.1] }),
      run('head', { cpu: [0.14, 0.14, 0.14, 0.14, 0.14] }),
      budgets(),
    );
    assert.equal(tiny.verdict, 'pass');
  });

  it("asks a person when the change's signals cannot be measured, never counting them as zero", () => {
    const head = run('head', {
      fds: unmeasured(5),
      tcp: unmeasured(5),
      threads: unmeasured(5),
      rssMb: unmeasured(5),
      peakMb: [null, null, null, null, null],
      cpu: [null, null, null, null, null],
    });
    const result = analyze(run('base'), head, budgets());
    assert.equal(result.verdict, 'regressed');
    assert.deepEqual(
      result.findings.map((f) => [f.signal, f.kind, f.severity]),
      [
        ['fds', 'unmeasured', 'approve'],
        ['tcp', 'unmeasured', 'approve'],
        ['threads', 'unmeasured', 'approve'],
        ['memory', 'unmeasured', 'approve'],
        ['memory', 'unmeasured', 'approve'],
        ['cpu', 'unmeasured', 'approve'],
      ],
    );
    assert.equal(result.reasons[0], 'regressed: 6 unmeasured signals (fds, tcp, threads, memory, cpu)');
  });

  it("judges the change's growth alone when the base could not be measured, with a note", () => {
    const result = analyze(
      run('base', { fds: unmeasured(5) }),
      run('head', { fds: [40, 45, 50, 55, 60, 65] }),
      budgets(),
    );
    assert.equal(result.verdict, 'breach');
    assert.equal(ofKind(result.findings, 'fds', 'unmeasured')[0].severity, 'note');
  });

  it("is inconclusive when the change's own workload fails", () => {
    const result = analyze(run('base'), run('head', { failed: [0, 3, 0, 2, 0] }), budgets());
    assert.equal(result.verdict, 'inconclusive');
    const [finding] = ofKind(result.findings, 'workload', 'inconclusive');
    assert.match(finding.detail, /^the change's own workload failed in round 2: 3 of 40 tests \(and in 1 more\)/);
    assert.equal(result.reasons[0], 'inconclusive: 1 reason the run cannot tell (workload)');
  });

  it('notes tests that fail only on the base (behaviour the change adds)', () => {
    const result = analyze(run('base', { failed: [2, 2, 2, 2, 2] }), run('head'), budgets());
    assert.equal(result.verdict, 'pass');
    assert.match(result.findings[0].detail, /^2 tests fail on the base code \(behaviour the change adds\)/);
    assert.equal(result.findings[0].severity, 'note');
    assert.equal(result.findings[0].kind, 'context');
  });

  it('is inconclusive when a round ran no test on either side', () => {
    for (const side of ['head', 'base'] as const) {
      const empty = run(side, { total: [40, 0, 40, 40, 40] });
      const result = side === 'head' ? analyze(run('base'), empty, budgets()) : analyze(empty, run('head'), budgets());
      assert.equal(result.verdict, 'inconclusive');
      const words = side === 'head' ? 'the change' : 'the base';
      assert.ok(
        result.findings.some((f) => f.detail === `no test ran in round 2 on ${words}: the workload measured nothing`),
        side,
      );
    }
  });

  it('is inconclusive when the two sides ran a different number of tests in a round', () => {
    const result = analyze(run('base'), run('head', { total: [40, 40, 12, 12, 40] }), budgets());
    assert.equal(result.verdict, 'inconclusive');
    const [finding] = ofKind(result.findings, 'workload', 'inconclusive');
    assert.equal(
      finding.detail,
      'round 3 executed 12 tests on the change but 40 on the base (and in 1 more), so the two sides did not do the same work',
    );
  });

  it("asks a person when no call's response time was recorded on the change", () => {
    const silent = Array.from({ length: 5 }, () => ({}));
    const result = analyze(run('base', { latencies: silent }), run('head', { latencies: silent }), budgets());
    assert.equal(result.verdict, 'regressed');
    assert.deepEqual(
      ofKind(result.findings, 'latency', 'unmeasured').map((f) => [f.severity, f.detail]),
      [
        [
          'approve',
          "no call was recorded through vgate's HTTP client on the change, so response times were not measured",
        ],
      ],
    );
    // The base recorded nothing but the change did (a fixed 5xx is not recorded on the base): nothing to compare.
    const baseSilent = analyze(run('base', { latencies: silent }), run('head'), budgets());
    assert.equal(baseSilent.verdict, 'inconclusive', 'the change called GET /orders and the base did not');
    assert.match(ofKind(baseSilent.findings, 'latency', 'unmeasured')[0].detail, /on the base, so the change's/);
  });

  it('asks a person when an operation with its own ceiling was never called, or too rarely to judge', () => {
    const rare: Array<Record<string, number[]>> = [{ 'GET /orders': [10, 10, 10], 'GET /rare': [5] }, {}, {}, {}, {}];
    const result = analyze(
      run('base', { latencies: rare }),
      run('head', { latencies: rare }),
      budgets((b) => (b.latency.operations = { 'POST /orders': { p95Ms: 300 }, 'GET /rare': { p95Ms: 50 } })),
    );
    assert.equal(result.verdict, 'regressed');
    assert.deepEqual(
      ofKind(result.findings, 'latency', 'unmeasured').map((f) => [f.operation, f.severity, f.detail]),
      [
        [
          'GET /rare',
          'approve',
          'the budgets hold GET /rare to 50 ms but the change called it only 1 time in a run, fewer than the 3 needed to check its ceiling',
        ],
        [
          'POST /orders',
          'approve',
          "the budgets hold POST /orders to 300 ms but the change never called it through vgate's HTTP client, so its ceiling was not checked",
        ],
      ],
    );
  });

  it('is inconclusive with fewer measured rounds than the budget asks for, even when there are 3 or more', () => {
    const result = analyze(run('base'), run('head', { rounds: 4 }), budgets());
    assert.equal(result.verdict, 'inconclusive');
    assert.equal(
      ofKind(result.findings, 'workload', 'inconclusive')[0].detail,
      'only 4 measured rounds ran on the change and 5 on the base, fewer than the 5 asked for; ' +
        'a run that stopped early is never judged as complete',
    );
    assert.equal(
      analyze(
        run('base', { rounds: 7 }),
        run('head', { rounds: 7 }),
        budgets((b) => (b.workload.rounds = 7)),
      ).verdict,
      'pass',
    );
  });

  it('still judges the change on its own when the base did not run enough rounds: a leak still blocks', () => {
    for (const baseRounds of [0, 2]) {
      const leaking = analyze(
        run('base', { rounds: baseRounds }),
        run('head', { fds: [40, 45, 50, 55, 60, 65] }),
        budgets(),
      );
      assert.equal(leaking.verdict, 'breach', `base rounds ${baseRounds}`);
      const [leak] = ofKind(leaking.findings, 'fds', 'leak');
      assert.equal(leak.base, null);
      assert.equal(
        leak.detail,
        'open file descriptors grew by 25 over 5 rounds (5 per round) and did not return to idle',
      );
      assert.equal(ofKind(leaking.findings, 'workload', 'inconclusive').length, 1);
    }
    const memory = analyze(
      run('base', { rounds: 0 }),
      run('head', { rssMb: [100, 105, 110, 115, 120, 125] }),
      budgets(),
    );
    assert.equal(memory.verdict, 'breach');
    const peak = analyze(
      run('base', { rounds: 1 }),
      run('head', { peakMb: [600, 600, 600, 600, 600] }),
      budgets((b) => (b.memory.peakMb = 512)),
    );
    assert.equal(peak.verdict, 'breach');
    assert.equal(
      ofKind(peak.findings, 'memory', 'ceiling')[0].detail,
      'peak memory reached 600 MiB, above the ceiling of 512 MiB',
    );
    const clean = analyze(run('base', { rounds: 0 }), run('head'), budgets());
    assert.equal(clean.verdict, 'inconclusive');
    assert.deepEqual(
      clean.findings.map((f) => [f.signal, f.kind]),
      [['workload', 'inconclusive']],
    );
  });

  it('still checks the ceilings on whatever rounds the change ran when it ran fewer than 3', () => {
    const slow = analyze(
      run('base'),
      run('head', { rounds: 2, latencies: calls('POST /orders', [400, 400]) }),
      budgets((b) => (b.latency.p95Ms = 300)),
    );
    assert.equal(slow.verdict, 'breach');
    assert.equal(
      ofKind(slow.findings, 'latency', 'ceiling')[0].detail,
      'POST /orders answered in 400 ms at p95, above its ceiling of 300 ms',
    );
    const peak = analyze(
      run('base'),
      run('head', { rounds: 1, peakMb: [700] }),
      budgets((b) => (b.memory.peakMb = 512)),
    );
    assert.equal(peak.verdict, 'breach');
    const growing = analyze(run('base'), run('head', { rounds: 2, fds: [40, 60, 80] }), budgets());
    assert.equal(growing.verdict, 'inconclusive');
  });

  it('is inconclusive when the change calls an operation fewer or more times than the base in a round', () => {
    const twenty = Array.from({ length: 20 }, () => 10);
    const base = run('base', { latencies: Array.from({ length: 5 }, () => ({ 'POST /orders': twenty })) });
    const fewer = Array.from({ length: 5 }, (_, i) => ({ 'POST /orders': i === 1 ? [10, 10, 10, 10] : twenty }));
    const result = analyze(base, run('head', { latencies: fewer }), budgets());
    assert.equal(result.verdict, 'inconclusive');
    const [finding] = ofKind(result.findings, 'workload', 'inconclusive');
    assert.equal(
      finding.detail,
      'POST /orders was called 20 times on the base but 4 on the change in round 2: the two sides did not do the same work',
    );
    assert.deepEqual([finding.operation, finding.base, finding.head], ['POST /orders', 20, 4]);
    const more = analyze(
      run('base'),
      run('head', { latencies: Array.from({ length: 5 }, () => ({ 'GET /orders': [10, 11, 12, 13, 14] })) }),
      budgets(),
    );
    assert.equal(more.verdict, 'inconclusive');
    assert.match(
      ofKind(more.findings, 'workload', 'inconclusive')[0].detail,
      /^GET \/orders was called 4 times on the base but 5 on the change in round 1 \(and 4 more\)/,
    );
  });

  it('is inconclusive when the change calls an operation 3 or more times in a round that the base called less', () => {
    const base = run('base', {
      latencies: Array.from({ length: 5 }, (_, i) => ({
        'GET /orders': [10, 11, 12, 13],
        'POST /pay': i === 3 ? [9] : [],
      })),
    });
    const head = run('head', {
      latencies: Array.from({ length: 5 }, (_, i) => ({
        'GET /orders': [10, 11, 12, 13],
        'POST /pay': i === 3 ? [9, 9, 9] : [],
      })),
    });
    const result = analyze(base, head, budgets());
    assert.equal(result.verdict, 'inconclusive');
    assert.equal(
      ofKind(result.findings, 'workload', 'inconclusive')[0].detail,
      'POST /pay was called 1 time on the base but 3 on the change in round 4: the two sides did not do the same work',
    );
  });

  it('holds even a rarely called operation to the same count: one skipped cleanup call changes the work', () => {
    // One DELETE /cache per round: the change skips it in round 3 only.
    const cleanup = (skipIn: number | null) =>
      Array.from({ length: 5 }, (_, i) => ({
        'GET /orders': [10, 11, 12, 13],
        'DELETE /cache': i === skipIn ? [] : [5],
      }));
    const result = analyze(
      run('base', { latencies: cleanup(null) }),
      run('head', { latencies: cleanup(2) }),
      budgets(),
    );
    assert.equal(result.verdict, 'inconclusive');
    assert.equal(
      ofKind(result.findings, 'workload', 'inconclusive')[0].detail,
      'DELETE /cache was called 1 time on the base but 0 on the change in round 3: the two sides did not do the same work',
    );
    assert.equal(
      analyze(run('base', { latencies: cleanup(null) }), run('head', { latencies: cleanup(null) }), budgets()).verdict,
      'pass',
    );
  });

  it('compares the tests each side executed: selected minus skipped', () => {
    const allSkipped = analyze(run('base'), run('head', { skipped: [0, 40, 0, 0, 0] }), budgets());
    assert.equal(allSkipped.verdict, 'inconclusive');
    assert.ok(
      allSkipped.findings.some(
        (f) => f.detail === 'no test ran in round 2 on the change: the workload measured nothing',
      ),
    );
    const fewer = analyze(run('base'), run('head', { skipped: [0, 0, 5, 0, 0] }), budgets());
    assert.deepEqual(
      ofKind(fewer.findings, 'workload', 'inconclusive').map((f) => f.detail),
      [
        'round 3 executed 35 tests on the change but 40 on the base, so the two sides did not do the same work',
        '5 tests were skipped on the change but not on the base in round 3',
      ],
    );
    // Two more tests selected and both skipped: as many executed, but the change still hides tests the base ran.
    const hidden = analyze(
      run('base', { skipped: [1, 1, 1, 1, 1] }),
      run('head', { total: [42, 40, 40, 40, 40], skipped: [3, 1, 1, 1, 1] }),
      budgets(),
    );
    assert.deepEqual(
      ofKind(hidden.findings, 'workload', 'inconclusive').map((f) => f.detail),
      ['2 more tests were skipped on the change than on the base in round 1'],
    );
    const same = analyze(
      run('base', { skipped: [2, 2, 2, 2, 2] }),
      run('head', { skipped: [2, 2, 2, 2, 2] }),
      budgets(),
    );
    assert.equal(same.verdict, 'pass');
    assert.equal(analyze(run('base', { skipped: [0, 0, 0, 0, 0] }), run('head'), budgets()).verdict, 'pass');
  });

  it("counts an operation's own ceiling as checked when the change's own new tests called it enough", () => {
    const limits = budgets((b) => (b.latency.operations = { 'POST /new': { p95Ms: 300 } }));
    const extra = run('head', { latencies: calls('POST /new', [80, 80, 80, 80, 80]) });
    assert.equal(analyze(run('base'), run('head'), limits).verdict, 'regressed');
    assert.equal(analyze(run('base'), run('head'), limits, extra).verdict, 'pass');
    assert.equal(analyze(run('base'), run('head'), limits, null).verdict, 'regressed');
  });

  it('is inconclusive with fewer than 3 measured rounds on a side', () => {
    const result = analyze(run('base', { rounds: 2 }), run('head', { fds: [40, 60, 80], rounds: 2 }), budgets());
    assert.equal(result.verdict, 'inconclusive');
    assert.deepEqual(
      result.findings.map((f) => [f.signal, f.kind]),
      [['workload', 'inconclusive']],
    );
    assert.equal(analyze(run('base'), run('head', { rounds: 2 }), budgets()).verdict, 'inconclusive');
  });

  it('a block outranks an inconclusive workload, and every reason is listed block first', () => {
    const head = run('head', { fds: [40, 45, 50, 55, 60, 65], failed: [1, 0, 0, 0, 0] });
    const result = analyze(run('base'), head, budgets());
    assert.equal(result.verdict, 'breach');
    assert.equal(
      result.reasons[0],
      'breach: 1 leak (fds); a person must also look at 1 reason the run cannot tell (workload)',
    );
    assert.match(result.reasons[1], /^open file descriptors/);
    assert.match(result.reasons[2], /^the change's own workload failed/);
  });

  it('is deterministic', () => {
    const head = run('head', { fds: [40, 45, 50, 55, 60, 65], cpu: [2, 2, 2, 2, 2] });
    assert.deepEqual(analyze(run('base'), head, budgets()), analyze(run('base'), head, budgets()));
  });
});

describe('analyzeExtra', () => {
  const details = (findings: ResourceFinding[]) => findings.map((f) => f.detail);

  it('finds nothing in a clean change-only phase', () => {
    assert.deepEqual(analyzeExtra(run('head'), budgets()), { findings: [] });
  });

  it('blocks steady handle growth and asks a person about noisy growth, with no base to compare', () => {
    const [steady] = analyzeExtra(run('head', { tcp: [4, 6, 8, 10, 12, 14] }), budgets()).findings;
    assert.deepEqual([steady.signal, steady.kind, steady.severity, steady.base], ['tcp', 'leak', 'block', null]);
    assert.equal(
      steady.detail,
      "in the change's own new tests, TCP connections grew by 10 over 5 rounds (2 per round) and did not return to idle",
    );
    const [noisy] = analyzeExtra(run('head', { fds: [40, 52, 41, 50, 44, 48] }), budgets()).findings;
    assert.deepEqual([noisy.kind, noisy.severity], ['leak', 'approve']);
  });

  it('blocks steady memory growth and asks a person about noisy growth', () => {
    const [steady] = analyzeExtra(run('head', { rssMb: [100, 105, 110, 115, 120, 125] }), budgets()).findings;
    assert.equal(steady.severity, 'block');
    assert.equal(
      steady.detail,
      "in the change's own new tests, idle memory grew by 5 MiB per round over 5 rounds (100 MiB to 125 MiB) " +
        'and did not return; 2 MiB per round is allowed',
    );
    const [noisy] = analyzeExtra(run('head', { rssMb: [100, 112, 108, 122, 118, 130] }), budgets()).findings;
    assert.deepEqual([noisy.kind, noisy.severity], ['leak', 'approve']);
  });

  it('blocks a peak or an operation above its ceiling', () => {
    const limits = budgets((b) => {
      b.memory.peakMb = 512;
      b.latency.operations = { 'POST /new': { p95Ms: 50 } };
    });
    const extra = run('head', {
      peakMb: [600, 600, 600, 600, 600],
      latencies: calls('POST /new', [80, 80, 80, 80, 80]),
    });
    assert.deepEqual(details(analyzeExtra(extra, limits).findings), [
      "in the change's own new tests, peak memory reached 600 MiB, above the ceiling of 512 MiB",
      "in the change's own new tests, POST /new answered in 80 ms at p95, above its ceiling of 50 ms",
    ]);
  });

  it('asks a person about signals it could not measure, but never about CPU or a missing base', () => {
    const extra = run('head', {
      fds: unmeasured(5),
      rssMb: unmeasured(5),
      cpu: [null, null, null, null, null],
      latencies: Array.from({ length: 5 }, () => ({})),
    });
    const { findings } = analyzeExtra(extra, budgets());
    assert.deepEqual(
      findings.map((f) => [f.signal, f.kind, f.severity]),
      [
        ['fds', 'unmeasured', 'approve'],
        ['memory', 'unmeasured', 'approve'],
        ['latency', 'unmeasured', 'approve'],
      ],
    );
    assert.ok(findings.every((f) => f.detail.startsWith("in the change's own new tests, ")));
    assert.ok(findings.every((f) => !/base/.test(f.detail)));
  });

  it('is inconclusive when its tests fail, a round runs none, or it ran fewer rounds than asked', () => {
    assert.deepEqual(details(analyzeExtra(run('head', { failed: [0, 2, 0, 0, 1] }), budgets()).findings), [
      "in the change's own new tests, 2 of 40 tests failed in round 2 (and in 1 more), so the measurements cannot be trusted",
    ]);
    assert.deepEqual(details(analyzeExtra(run('head', { total: [12, 12, 0, 12, 12] }), budgets()).findings), [
      "in the change's own new tests, no test ran in round 3: the workload measured nothing",
    ]);
    const skippedAll = analyzeExtra(run('head', { total: [12, 12, 12, 12, 12], skipped: [0, 12, 0, 0, 0] }), budgets());
    assert.deepEqual(details(skippedAll.findings), [
      "in the change's own new tests, no test ran in round 2: the workload measured nothing",
    ]);
    const short = analyzeExtra(run('head', { rounds: 4 }), budgets()).findings;
    assert.deepEqual(
      short.map((f) => [f.signal, f.kind, f.severity, f.detail]),
      [
        [
          'workload',
          'inconclusive',
          'approve',
          "in the change's own new tests, only 4 measured rounds ran, fewer than the 5 asked for; " +
            'a run that stopped early is never judged as complete',
        ],
      ],
    );
  });

  it('checks only the ceilings with fewer than 3 rounds, and nothing but the workload with none', () => {
    const limits = budgets((b) => (b.memory.peakMb = 512));
    const two = analyzeExtra(run('head', { rounds: 2, fds: [40, 60, 80], peakMb: [700, 700] }), limits).findings;
    assert.deepEqual(
      two.map((f) => [f.signal, f.kind, f.severity]),
      [
        ['workload', 'inconclusive', 'approve'],
        ['memory', 'ceiling', 'block'],
      ],
    );
    const none = analyzeExtra(run('head', { rounds: 0 }), limits).findings;
    assert.deepEqual(details(none), [
      "in the change's own new tests, only 0 measured rounds ran, fewer than the 5 asked for; nothing was measured",
    ]);
  });
});
