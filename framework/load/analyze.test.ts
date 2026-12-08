import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { distinct, judgeScenario, judgeScenarios, notRun, parseProxyResult, type K6Outcome } from './analyze.ts';
import { type LoadScenario } from './config.ts';
import { SUMMARY_END, SUMMARY_START } from './k6.ts';
import { RESULT_SCHEMA, type ProxyResult } from './proxy/stats.ts';

const scenario = (patch: Partial<LoadScenario> = {}): LoadScenario => ({
  name: 'checkout',
  script: 'load/checkout.js',
  rate: 50,
  duration: '60s',
  durationS: 60,
  budgets: { p95Ms: 300, p99Ms: 800, errorRate: 0.01 },
  ...patch,
});

/** What the proxy recorded for a healthy run: 3000 requests in the 60 s window, p95 120 ms, no failures. */
const proxy = (patch: Partial<ProxyResult> = {}): ProxyResult => ({
  schema: RESULT_SCHEMA,
  marked: true,
  markedAt: 1_700_000_000_000,
  windowMs: 60_000,
  complete: true,
  requests: 3000,
  before: 500,
  after: 0,
  errors: { status: 0, aborted: 0, upstream: 0, unanswered: 0 },
  statuses: { '200': 3000 },
  latencyMs: { p50: 40, p95: 120, p99: 250, max: 900 },
  loopDelayP99Ms: 1.2,
  ...patch,
});

/** What k6 wrote for a healthy run (its health signal: iterations and drops). */
const k6Metrics = () => ({
  duration: { 'p(95)': 130 },
  failed: { rate: 0 },
  requests: { count: 3000 },
  iterations: { count: 3000 },
  dropped: null,
});

const k6 = (metrics: Record<string, unknown> | null = k6Metrics(), patch: Partial<K6Outcome> = {}): K6Outcome => ({
  code: 0,
  timedOut: false,
  stdout:
    metrics === null
      ? ''
      : `${SUMMARY_START}${JSON.stringify({ schema: 'vgate.k6-summary/1', metrics })}${SUMMARY_END}\n`,
  stderr: '',
  ...patch,
});

const run = (p: ProxyResult | undefined = proxy(), outcome: K6Outcome = k6(), s: LoadScenario = scenario()) =>
  judgeScenario(s, { proxy: p, k6: outcome });

describe('a scenario that holds', () => {
  it('passes with the numbers the proxy measured', () => {
    const { row } = run();
    assert.equal(row.state, 'pass');
    assert.equal(row.why, undefined);
    assert.deepEqual(
      [row.achievedRate, row.requests, row.p50Ms, row.p95Ms, row.p99Ms, row.maxMs, row.errorRate],
      [50, 3000, 40, 120, 250, 900, 0],
    );
    assert.deepEqual(row.budgets, { p95Ms: 300, p99Ms: 800, errorRate: 0.01 });
  });
});

describe('a broken budget is a breach', () => {
  it('names the budget, the number and the rate', () => {
    const { row, breaches } = run(proxy({ latencyMs: { p50: 40, p95: 412, p99: 500, max: 900 } }));
    assert.equal(row.state, 'breach');
    assert.deepEqual(
      breaches.map((b) => [b.id, b.detail]),
      [['p95', 'checkout p95 412 ms > 300 ms at 50/s']],
    );
  });
  it('is judged strictly above the budget: equal holds', () => {
    assert.equal(run(proxy({ latencyMs: { p50: 1, p95: 300, p99: 300, max: 300 } })).row.state, 'pass');
  });
  it('catches the error rate and the p99 too, and says what the errors were', () => {
    const { breaches } = run(
      proxy({
        latencyMs: { p50: 40, p95: 120, p99: 1500, max: 2000 },
        errors: { status: 90, aborted: 0, upstream: 6, unanswered: 0 },
      }),
    );
    assert.deepEqual(
      breaches.map((b) => b.id),
      ['p99', 'errorRate'],
    );
    assert.match(
      breaches[1].detail,
      /error rate 3.2 % > 1 % at 50\/s \(90 refused statuses, 6 connection errors of 3000\)/,
    );
  });
  it('stays a breach when the rate was not reached: less load would only look better', () => {
    const { row } = run(proxy({ requests: 1500, latencyMs: { p50: 1, p95: 900, p99: 900, max: 900 } }));
    assert.equal(row.state, 'breach');
    assert.match(row.why ?? '', /also: the app received 1500 requests in the window against at least 2850 expected/);
  });
});

describe('a breach never reads as equal numbers (round 2 item 10)', () => {
  it('shows enough digits that the two sides differ', () => {
    const { breaches } = run(proxy({ latencyMs: { p50: 1, p95: 300.04, p99: 300.04, max: 301 } }));
    assert.equal(breaches[0].detail, 'checkout p95 300.04 ms > 300 ms at 50/s');
  });
  it('even for a few thousandths of a millisecond', () => {
    assert.deepEqual(distinct(300.0004, 300, 1, ' ms'), ['300.0004 ms', '300 ms']);
    assert.deepEqual(distinct(412, 300, 1, ' ms'), ['412 ms', '300 ms']);
  });
  it('and for a percentage', () => {
    const { breaches } = run(
      proxy({ errors: { status: 31, aborted: 0, upstream: 0, unanswered: 0 } }),
      k6(),
      scenario({ budgets: { errorRate: 0.01 } }),
    );
    assert.match(breaches[0].detail, /error rate 1.03 % > 1 %/);
    assert.deepEqual(distinct(0.010001, 0.01, 2, ' %', 100), ['1.0001 %', '1 %']);
  });
});

describe('a hung app is a breach (round 2 item 3)', () => {
  it('every request unanswered at the end of the window: errors and latency break the budgets', () => {
    const hung = proxy({
      requests: 75,
      errors: { status: 0, aborted: 0, upstream: 0, unanswered: 75 },
      statuses: {},
      latencyMs: { p50: 69_000, p95: 69_000, p99: 69_000, max: 69_000 },
    });
    // k6 itself ran out of virtual users: its summary says so, and that is only a further reason.
    const { row, breaches } = run(hung, k6({ ...k6Metrics(), iterations: { count: 75 }, dropped: { count: 2925 } }));
    assert.equal(row.state, 'breach');
    assert.deepEqual(
      breaches.map((b) => b.id),
      ['p95', 'p99', 'errorRate'],
    );
    assert.match(breaches[2].detail, /error rate 100 % > 1 % .*75 unanswered at the end of the window of 75/);
    assert.match(row.why ?? '', /also: the app received 75 requests/);
  });
});

describe('a run that could not produce the load is inconclusive, never a pass', () => {
  const inconclusive = (p: ProxyResult | undefined, outcome: K6Outcome = k6(), s = scenario()) => {
    const { row } = run(p, outcome, s);
    assert.equal(row.state, 'inconclusive', JSON.stringify(row));
    return row.why ?? '';
  };

  it('a dead generator that sent too few requests names why it died (round 2 item 3)', () => {
    const why = inconclusive(
      proxy({ requests: 1200, latencyMs: { p50: 30, p95: 90, p99: 120, max: 200 } }),
      k6(null, { code: 137, stderr: 'fatal error: out of memory\nKilled\n' }),
    );
    assert.match(why, /the app received 1200 requests/);
    assert.match(why, /k6 exited with code 137: Killed/);
  });
  it('the generator never reached the measured window', () => {
    const why = inconclusive(
      proxy({ marked: false, markedAt: null, complete: false, requests: 0, latencyMs: null }),
      k6(null, { code: 107, stderr: 'GoError: script exception\n' }),
    );
    assert.match(why, /never reached the measured window: k6 exited with code 107: GoError/);
  });
  it('no start marker without a k6 failure still says so', () =>
    assert.match(
      inconclusive(proxy({ marked: false, markedAt: null, complete: false, requests: 0, latencyMs: null })),
      /no start marker arrived/,
    ));
  it('the proxy left no result', () => {
    const { row } = judgeScenario(scenario(), { proxy: undefined, proxyProblem: 'no result file', k6: k6() });
    assert.equal(row.state, 'inconclusive');
    assert.match(row.why ?? '', /measuring proxy left no result \(no result file\)/);
    assert.equal(row.p95Ms, null);
  });
  it('zero requests reached the app, however good k6 says the run was', () => {
    const why = inconclusive(
      proxy({ requests: 0, latencyMs: null, errors: { status: 0, aborted: 0, upstream: 0, unanswered: 0 } }),
    );
    assert.match(why, /no request reached the app/);
    const { row } = run(proxy({ requests: 0, latencyMs: null }));
    assert.deepEqual(
      [row.p95Ms, row.errorRate, row.requests],
      [null, null, 0],
      'nothing is shown for what was not measured',
    );
  });
  it('the window was cut short', () => assert.match(inconclusive(proxy({ complete: false })), /window was cut short/));
  it('too few requests (below 95 % of rate x window), edge included', () => {
    assert.match(inconclusive(proxy({ requests: 2849 })), /2849 requests in the window against at least 2850/);
    assert.equal(run(proxy({ requests: 2850 })).row.state, 'pass');
  });
  it('the measuring proxy itself was saturated', () =>
    assert.match(inconclusive(proxy({ loopDelayP99Ms: 120 })), /proxy was saturated \(its event loop lagged 120 ms/));
  it('k6 wrote no summary', () => assert.match(inconclusive(proxy(), k6(null)), /k6 wrote no summary/));
  it('k6 did not finish in time', () =>
    assert.match(inconclusive(proxy(), k6(null, { code: null, timedOut: true })), /did not finish in time/));
  it('a non-zero exit with a summary that looks fine is still inconclusive', () =>
    assert.match(inconclusive(proxy(), k6(k6Metrics(), { code: 99 })), /exited with code 99/));
  it('k6 ran fewer iterations than 95 % of the target', () => {
    assert.match(
      inconclusive(proxy(), k6({ ...k6Metrics(), iterations: { count: 2800 } })),
      /ran 2800 of 3000 iterations/,
    );
    assert.equal(run(proxy(), k6({ ...k6Metrics(), iterations: { count: 2850 } })).row.state, 'pass');
  });
  it('k6 dropped more than 1 % of the target iterations', () => {
    assert.match(
      inconclusive(proxy(), k6({ ...k6Metrics(), dropped: { count: 40 } })),
      /dropped 40 of 3000 iterations \(1.33 %\)/,
    );
    assert.equal(run(proxy(), k6({ ...k6Metrics(), dropped: { count: 30 } })).row.state, 'pass');
  });
  it('a budgeted number the proxy has no value for', () => {
    const why = inconclusive(proxy({ latencyMs: null }));
    assert.match(why, /p95 was not measured/);
  });
});

describe('what k6 says is a health signal that can only make a result worse (round 2 item 2)', () => {
  it('a forged summary (p95 1 ms, 1500 iterations) does not hide what the proxy measured', () => {
    const forged = k6({
      duration: { 'p(95)': 1, 'p(99)': 1, max: 1, med: 1 },
      failed: { rate: 0 },
      requests: { count: 1 },
      iterations: { count: 3000 },
      dropped: null,
    });
    const { row } = run(proxy({ latencyMs: { p50: 200, p95: 900, p99: 950, max: 1000 } }), forged);
    assert.equal(row.state, 'breach');
    assert.equal(row.p95Ms, 900, 'the number in the report is the proxy’s');
    assert.equal(row.requests, 3000);
  });
  it('a perfect forged summary cannot make up for a window the proxy never saw', () => {
    const { row } = run(proxy({ marked: false, markedAt: null, complete: false, requests: 0, latencyMs: null }), k6());
    assert.equal(row.state, 'inconclusive');
  });
  it('k6’s own latency and error figures are not used: a slower k6 view does not fail a run the proxy passes', () => {
    const noisy = k6({ ...k6Metrics(), duration: { 'p(95)': 5000 }, failed: { rate: 0.9 } });
    assert.equal(run(proxy(), noisy).row.state, 'pass');
  });
});

describe('the error rate is always judged', () => {
  it('a scenario with no error-rate budget is held to 1 %, so fast failures cannot pass a latency budget', () => {
    const failing = proxy({
      errors: { status: 3000, aborted: 0, upstream: 0, unanswered: 0 },
      latencyMs: { p50: 1, p95: 2, p99: 3, max: 4 },
    });
    const { row, breaches } = run(failing, k6(), scenario({ budgets: { p95Ms: 300 } }));
    assert.equal(row.state, 'breach');
    assert.equal(row.budgets.errorRate, 0.01);
    assert.deepEqual(
      breaches.map((b) => b.id),
      ['errorRate'],
    );
  });
  it('a declared error-rate budget wins over the default', () => {
    const some = proxy({ errors: { status: 600, aborted: 0, upstream: 0, unanswered: 0 } });
    assert.equal(run(some, k6(), scenario({ budgets: { errorRate: 0.5 } })).row.state, 'pass');
  });
});

describe('no secret reaches a report', () => {
  it('cuts a credential and a card number out of what k6 said', () => {
    const { row } = judgeScenario(
      scenario(),
      {
        proxy: proxy({ requests: 10 }),
        k6: k6(null, {
          code: 1,
          stderr: 'level=error msg="auth failed for key sk-live-9f8e7d6c5b card 4242424242424242"',
        }),
      },
      ['sk-live-9f8e7d6c5b'],
    );
    assert.ok(!(row.why ?? '').includes('sk-live'));
    assert.ok(!(row.why ?? '').includes('4242424242424242'));
    assert.match(row.why ?? '', /\[redacted\]/);
    assert.match(row.why ?? '', /\[card\]/);
  });
});

describe('parsing the proxy result', () => {
  it('reads what the proxy writes', () => {
    assert.deepEqual(parseProxyResult(JSON.stringify(proxy())), proxy());
  });
  it('refuses anything that is not one: junk, another schema, a missing or mistyped field', () => {
    for (const text of [
      '',
      'not json',
      'null',
      '[]',
      JSON.stringify({ ...proxy(), schema: 'other/1' }),
      JSON.stringify({ ...proxy(), requests: '3000' }),
      JSON.stringify({ ...proxy(), requests: -1 }),
      JSON.stringify({ ...proxy(), errors: undefined }),
      JSON.stringify({ ...proxy(), errors: { status: 'x', aborted: 0, upstream: 0, unanswered: 0 } }),
      JSON.stringify({ ...proxy(), latencyMs: { p50: 1, p95: 'fast', p99: 3, max: 4 } }),
    ])
      assert.equal(parseProxyResult(text), undefined, text);
  });
});

describe('the verdict of several scenarios', () => {
  const pass = () => judgeScenario(scenario({ name: 'browse' }), { proxy: proxy(), k6: k6() });
  const breach = () => run(proxy({ latencyMs: { p50: 1, p95: 412, p99: 500, max: 600 } }));
  const unable = () =>
    judgeScenario(scenario({ name: 'refund' }), {
      proxy: undefined,
      k6: k6(null, { code: 1 }),
    });

  it('passes only when every scenario passes, with a reason for each', () => {
    const judged = judgeScenarios([pass(), run()]);
    assert.equal(judged.verdict, 'pass');
    assert.deepEqual(judged.findings, []);
    assert.equal(judged.reasons.length, 2);
  });
  it('is a breach with a block finding per broken budget, the headline first', () => {
    const judged = judgeScenarios([pass(), unable(), breach()]);
    assert.equal(judged.verdict, 'breach');
    assert.equal(judged.reasons[0], 'checkout p95 412 ms > 300 ms at 50/s', 'the headline is the breach');
    assert.match(judged.reasons[1], /^refund: the measuring proxy left no result/);
    const blocks = judged.findings.filter((f) => f.severity === 'block');
    assert.deepEqual(blocks, [
      { severity: 'block', id: 'checkout.p95', detail: 'checkout p95 412 ms > 300 ms at 50/s' },
    ]);
    assert.deepEqual(
      judged.findings.filter((f) => f.severity === 'approve').map((f) => f.id),
      ['refund.inconclusive'],
    );
  });
  it('is inconclusive with an approve finding per scenario that could not tell', () => {
    const judged = judgeScenarios([pass(), unable()]);
    assert.equal(judged.verdict, 'inconclusive');
    assert.equal(judged.findings.length, 1);
    assert.equal(judged.findings[0].severity, 'approve');
    assert.match(judged.findings[0].detail, /^refund: /);
  });
  it('a scenario that was not run is inconclusive, so a partial run is never a pass', () => {
    const judged = judgeScenarios([pass(), notRun(scenario({ name: 'refund' }), 'not run: --scenario left it out')]);
    assert.equal(judged.verdict, 'inconclusive');
    assert.equal(judged.findings[0].id, 'refund.inconclusive');
  });
});
