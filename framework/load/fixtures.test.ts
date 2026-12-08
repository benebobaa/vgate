/**
 * Real output, captured once from a Docker run of `vgate load` on example-payments (k6 2.4.0 from the pinned image and
 * the measuring proxy of that run, 2026-12-08): the shapes the parsers read are what the tools write, not what the
 * tests imagine. Regenerate with `VGATE_DOCKER_TESTS=1 VGATE_CAPTURE_DIR=<dir> tsx --test cli/load-docker.test.ts`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { judgeScenario, parseProxyResult } from './analyze.ts';
import { parseLoadConfig } from './config.ts';
import { extractSummary } from './k6.ts';

const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');
const scenario = parseLoadConfig(
  'scenarios:\n  list-charges:\n    script: load/list-charges.js\n    user: orders\n    rate: 50\n    duration: 30s\n    budgets: { p95Ms: 300, p99Ms: 800, errorRate: 0.01 }\n',
).scenarios[0];

describe('a real k6 2.4.0 summary (standard output of the entry script)', () => {
  const summary = extractSummary(fixture('k6-2.4.0-stdout.txt')) as {
    schema: string;
    metrics: Record<string, Record<string, number>>;
  };

  it('carries the sub-metrics of the measured window under the names the entry script gives them', () => {
    assert.equal(summary.schema, 'vgate.k6-summary/1');
    assert.deepEqual(Object.keys(summary.metrics).sort(), ['dropped', 'duration', 'failed', 'iterations', 'requests']);
    assert.equal(typeof summary.metrics.iterations.count, 'number');
    assert.equal(summary.metrics.dropped.count, 0, 'k6 reports a counter it incremented never: here it exists, at 0');
    for (const key of ['p(50)', 'p(95)', 'p(99)', 'max', 'med'])
      assert.equal(typeof summary.metrics.duration[key], 'number', key);
  });

  it('read by the judge with the proxy record of the same run: a pass, on the proxy’s numbers', () => {
    const proxy = parseProxyResult(fixture('proxy-result.json'));
    assert.ok(proxy, 'the proxy result of that run parses');
    const { row } = judgeScenario(scenario, {
      proxy,
      k6: { code: 0, timedOut: false, stdout: fixture('k6-2.4.0-stdout.txt'), stderr: '' },
    });
    assert.equal(row.state, 'pass', String(row.why));
    assert.equal(row.requests, proxy.requests);
    assert.equal(row.p95Ms, Math.round(proxy.latencyMs!.p95 * 1000) / 1000);
    assert.notEqual(row.p95Ms, Math.round(summary.metrics.duration['p(95)'] * 1000) / 1000, 'not k6’s number');
  });
});
