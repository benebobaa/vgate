import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { loadService } from '../framework/config.ts';
import type { Adapter, AdapterFactory, Row } from '../framework/invariants/adapters.ts';
import { readProject } from '../framework/project.ts';
import type { InvariantsDetails } from '../framework/invariants/runner.ts';
import { checkVerdict, type CheckReport } from '../packages/schema/checks.ts';
import { clearInvariantsJunit, gateInvariants, invariants, parseOnly } from './invariants.ts';
import { parseJunit } from './junit.ts';
import { EXIT, UsageError } from './output.ts';

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const INVARIANTS = `invariants:
  - id: SHOP-BALANCED
    dependency: db
    description: every order's lines add up to its total
    query: SELECT order_id FROM orders WHERE total <> 0
  - id: SHOP-NO-ORPHANS
    dependency: db
    description: every line has an order
    query: SELECT line_id FROM lines WHERE order_id IS NULL
`;

/**
 * `environment`: a sealed environment whose addresses are still placeholders (not up). `sealed`: the same, with a literal
 * database address (as if up): the one shape where a report may carry data.
 */
function project(
  options: { invariants?: string; environment?: boolean; sealed?: boolean; disposable?: boolean } = {},
): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-inv-cmd-'));
  dirs.push(root);
  writeFileSync(join(root, 'vgate.yaml'), 'version: 0.4.0\nservicesDir: regression\n');
  const dir = join(root, 'regression/shop');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'service.yaml'),
    `name: shop
spec: openapi.yaml
${options.environment || options.sealed ? 'environment:\n  app: { image: shop:1, port: 8080, health: /health }\n  dependencies:\n    db: { kind: postgres }\n' : ''}environments:
  local:
    disposable: ${options.disposable ?? true}
    baseUrl: ${options.environment ? "'{app.url}'" : 'http://127.0.0.1:1'}
    db: { url: ${options.environment ? "'{db.url}'" : "'postgres://ro:pw@127.0.0.1:1/shop'"} }
`,
  );
  if (options.invariants !== undefined) writeFileSync(join(dir, 'invariants.yaml'), options.invariants);
  return root;
}

const answer = (rows: Row[] | Error, truncated = false): { adapters: Record<string, AdapterFactory> } => ({
  adapters: {
    postgres: () =>
      ({
        violations: () => (rows instanceof Error ? Promise.reject(rows) : Promise.resolve({ rows, truncated })),
        async close() {},
      }) satisfies Adapter,
  },
});

const run = (root: string, evaluate = answer([]), only?: string[]) =>
  invariants(readProject(root), { service: 'shop', env: 'local', only, evaluate });

const written = (root: string) =>
  JSON.parse(readFileSync(join(root, 'reports/invariants.json'), 'utf8')) as CheckReport<InvariantsDetails>;

describe('vgate invariants', () => {
  it('passes, exit 0, when every invariant holds, and writes the report and its summary', async () => {
    const root = project({ invariants: INVARIANTS });
    const result = await run(root);
    assert.equal(result.exitCode, EXIT.ok);
    const report = written(root);
    assert.equal(report.verdict, 'pass');
    assert.equal(report.kind, 'invariants');
    assert.equal(report.sealed, false);
    assert.equal(report.details.invariants.length, 2);
    assert.ok(existsSync(join(root, 'reports/invariants.md')));
  });

  it('is a breach, exit 1, naming the invariant and its count: a shared environment shows no value', async () => {
    const root = project({ invariants: INVARIANTS });
    const result = await run(root, answer([{ order_id: 'ord_secret_9', pan: '4111111111111111' }]));
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(result.summary, /^INVARIANTS BREACH shop: SHOP-BALANCED violated: 1 row violate it/);
    const report = written(root);
    assert.equal(report.verdict, 'breach');
    assert.equal(report.findings[0].severity, 'block');
    assert.deepEqual(report.details.invariants[0].sample, []);
    for (const text of [
      readFileSync(join(root, 'reports/invariants.json'), 'utf8'),
      readFileSync(join(root, 'reports/invariants.md'), 'utf8'),
      JSON.stringify(result),
    ]) {
      assert.ok(!text.includes('ord_secret_9'), 'a value of shared data reached the report or the output');
      assert.ok(!text.includes('4111111111111111'));
    }
  });

  it('reports an error of shared data by SQLSTATE and condition name, never by the database message', async () => {
    const root = project({ invariants: INVARIANTS });
    const error = Object.assign(new Error('invalid input syntax for type integer: "alice@example.com"'), {
      severity: 'ERROR',
      code: '22P02',
    });
    const result = await run(root, answer(error));
    assert.equal(result.exitCode, EXIT.failed);
    const report = written(root);
    assert.equal(report.details.invariants[0].error, 'SQLSTATE 22P02 (invalid_text_representation)');
    for (const text of [
      readFileSync(join(root, 'reports/invariants.json'), 'utf8'),
      readFileSync(join(root, 'reports/invariants.md'), 'utf8'),
      JSON.stringify(result),
    ])
      assert.ok(!text.includes('alice@example.com'), 'the database message reached the report or the output');
  });

  it('is inconclusive, exit 1, when the query could not run: an error is not a pass', async () => {
    const root = project({ invariants: INVARIANTS });
    const result = await run(root, answer(new Error('canceling statement due to statement timeout')));
    assert.equal(result.exitCode, EXIT.failed);
    assert.equal(written(root).verdict, 'inconclusive');
    assert.equal(written(root).details.invariants[0].error, 'timed out');
    assert.equal(written(root).findings[0].severity, 'approve');
  });

  it('is not-applicable, exit 0, for a service without invariants.yaml', async () => {
    const root = project();
    const result = await run(root);
    assert.equal(result.exitCode, EXIT.ok);
    assert.equal(written(root).verdict, 'not-applicable');
  });

  it('is inconclusive, exit 1, for an invariants.yaml that does not parse (never "no invariants")', async () => {
    const root = project({ invariants: 'invariants: []\n' });
    const result = await run(root);
    assert.equal(result.exitCode, EXIT.failed);
    assert.equal(written(root).verdict, 'inconclusive');
    assert.match(written(root).reasons[0], /at least one invariant/);
  });

  it('--only runs some, and a partial run is needs-review, never a pass', async () => {
    const root = project({ invariants: INVARIANTS });
    const result = await run(root, answer([]), ['SHOP-BALANCED']);
    assert.equal(result.exitCode, EXIT.failed);
    const report = written(root);
    assert.equal(report.verdict, 'needs-review');
    assert.equal(report.details.invariants.length, 1);
    assert.notEqual(checkVerdict(report), 'pass');
    await assert.rejects(run(root, answer([]), ['SHOP-GHOST']), UsageError);
    assert.throws(() => parseOnly('A,,B'), UsageError);
    assert.deepEqual(parseOnly('A, B'), ['A', 'B']);
  });

  it('is not ready, exit 3, when the sealed environment is not up, and leaves no stale report', async () => {
    const root = project({ invariants: INVARIANTS, environment: true });
    mkdirSync(join(root, 'reports'), { recursive: true });
    writeFileSync(join(root, 'reports/invariants.json'), '{"verdict":"pass"}');
    const result = await run(root);
    assert.equal(result.exitCode, EXIT.notReady);
    assert.ok(!existsSync(join(root, 'reports/invariants.json')), 'a stale pass outlived the run');
    assert.match(result.next[0], /vgate up --service shop/);
  });

  it('runs against a shared environment (not disposable) as it is, on a read-only connection of its own', async () => {
    const root = project({ invariants: INVARIANTS, disposable: false });
    const result = await run(root);
    assert.equal(result.exitCode, EXIT.ok);
    assert.equal(written(root).sealed, false);
  });
});

describe('gateInvariants (the test step)', () => {
  const service = (inv?: string, sealed = true) => {
    const root = project({ invariants: inv, sealed });
    const reports = join(root, 'reports');
    return { svc: loadService('shop', 'local', root), reports };
  };
  const junit = (reports: string) => readFileSync(join(reports, 'junit/invariants.xml'), 'utf8');

  it('does nothing for a service without invariants.yaml, and removes an older file', async () => {
    const { svc, reports } = service();
    mkdirSync(join(reports, 'junit'), { recursive: true });
    writeFileSync(join(reports, 'junit/invariants.xml'), 'stale');
    const out = await gateInvariants(svc, reports);
    assert.deepEqual(out, { ran: false, failed: false, lines: [] });
    assert.ok(!existsSync(join(reports, 'junit/invariants.xml')));
  });

  it('records every invariant as a passing test case when all hold', async () => {
    const { svc, reports } = service(INVARIANTS);
    const out = await gateInvariants(svc, reports, answer([]));
    assert.equal(out.failed, false);
    const summary = parseJunit(junit(reports));
    assert.equal(summary.total, 2);
    assert.equal(summary.failed, 0);
    assert.match(
      junit(reports),
      /name="\[INV\] SHOP-BALANCED every order&apos;s|name="\[INV\] SHOP-BALANCED every order's/,
    );
  });

  it('fails the step when one is violated: the case names the id, the count and the masked rows', async () => {
    const { svc, reports } = service(INVARIANTS);
    const out = await gateInvariants(svc, reports, answer([{ order_id: '9' }, { order_id: '10' }]));
    assert.equal(out.failed, true);
    const summary = parseJunit(junit(reports));
    assert.equal(summary.failed, 2);
    assert.match(
      summary.failures[0].message,
      /^SHOP-BALANCED violated: 2 rows violate it: \{"order_id":"9"\}; \{"order_id":"10"\}/,
    );
  });

  it('shows no value and no database message in the JUnit of a shared environment', async () => {
    const root = project({ invariants: INVARIANTS, disposable: false });
    const reports = join(root, 'reports');
    const out = await gateInvariants(
      loadService('shop', 'local', root),
      reports,
      answer([{ order_id: 'ord_secret_9' }]),
    );
    assert.equal(out.failed, true);
    assert.ok(!junit(reports).includes('ord_secret_9'));
    assert.ok(!out.lines.join('\n').includes('ord_secret_9'));
    assert.match(parseJunit(junit(reports)).failures[0].message, /^SHOP-BALANCED violated: 1 row violate it$/);
  });

  it('fails the step when one could not be evaluated', async () => {
    const { svc, reports } = service(INVARIANTS);
    const out = await gateInvariants(svc, reports, answer(new Error('connection refused')));
    assert.equal(out.failed, true);
    assert.match(parseJunit(junit(reports)).failures[0].message, /inconclusive: connection refused/);
  });

  it('fails the step, with one failing case, when invariants.yaml is unusable', async () => {
    const { svc, reports } = service('invariants:\n  - id: lower\n');
    const out = await gateInvariants(svc, reports, answer([]));
    assert.equal(out.failed, true);
    const summary = parseJunit(junit(reports));
    assert.equal(summary.failed, 1);
    assert.match(summary.failures[0].message, /^INVARIANTS-FILE inconclusive/);
  });

  it('clearInvariantsJunit removes the previous run', () => {
    const { reports } = service(INVARIANTS);
    mkdirSync(join(reports, 'junit'), { recursive: true });
    writeFileSync(join(reports, 'junit/invariants.xml'), 'x');
    clearInvariantsJunit(reports);
    assert.ok(!existsSync(join(reports, 'junit/invariants.xml')));
  });
});
