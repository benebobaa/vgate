import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkVerdict } from '../../packages/schema/checks.ts';
import { parseJunit } from '../../cli/junit.ts';
import type { Adapter, AdapterFactory, Row } from './adapters.ts';
import type { Invariant } from './config.ts';
import {
  assertHold,
  buildReport,
  describeFailure,
  evaluateInvariants,
  fileFailure,
  isSealed,
  junitCases,
  maskRow,
  renderJunit,
  renderMarkdown,
  resolveTarget,
  safeError,
  scrubError,
  type InvariantResult,
} from './runner.ts';

const inv = (id: string, dependency = 'db', extra: Partial<Invariant> = {}): Invariant => ({
  id,
  dependency,
  description: `rule of ${id}`,
  query: 'SELECT 1',
  timeoutMs: 1000,
  ...extra,
});

type Svc = Parameters<typeof resolveTarget>[0];
const svc = (over: Record<string, unknown> = {}): Svc =>
  ({
    env: {
      name: 'local',
      disposable: true,
      db: { url: 'postgres://app:s3cretpw@127.0.0.1:5432/shop' },
      dependencies: {},
      ...over,
    },
    environment: {
      sealed: true,
      app: { port: 1, env: {}, health: '/' },
      dependencies: { postgres: { kind: 'postgres', options: {}, faults: false } },
    },
  }) as unknown as Svc;

/** An adapter that answers with `rows`, or throws `error`, and records what it was asked. */
function fake(rows: Row[] | Error, truncated = false, log: string[] = []): AdapterFactory {
  return (url) =>
    ({
      violations(sql, options) {
        log.push(`${url} | ${sql} | ${options.limit} | ${options.timeoutMs}`);
        return rows instanceof Error ? Promise.reject(rows) : Promise.resolve({ rows, truncated });
      },
      async close() {},
    }) satisfies Adapter;
}

describe('resolveTarget', () => {
  it('maps the declared postgres dependency, and `db`, to the environment db url', () => {
    assert.deepEqual(resolveTarget(svc(), 'postgres'), {
      kind: 'postgres',
      url: 'postgres://app:s3cretpw@127.0.0.1:5432/shop',
    });
    assert.equal(resolveTarget(svc(), 'db').kind, 'postgres');
  });

  it('maps a mysql dependency to its own url', () => {
    const s = svc({ dependencies: { ordersdb: { kind: 'mysql', url: 'mysql://ro:pw@127.0.0.1:3306/orders' } } });
    assert.deepEqual(resolveTarget(s, 'ordersdb'), { kind: 'mysql', url: 'mysql://ro:pw@127.0.0.1:3306/orders' });
  });

  it('refuses a kind without an adapter, an unknown name and an ambiguous postgres', () => {
    assert.throws(
      () => resolveTarget(svc({ dependencies: { cache: { kind: 'redis', url: 'redis://x' } } }), 'cache'),
      /kind redis/,
    );
    assert.throws(() => resolveTarget(svc(), 'nope'), /unknown dependency nope \(the service has: db, postgres\)/);
    const two = svc();
    (two.environment as { dependencies: Record<string, unknown> }).dependencies.second = { kind: 'postgres' };
    assert.throws(() => resolveTarget(two, 'postgres'), /2 postgres dependencies/);
  });

  it('refuses a declared mysql with no test-side url instead of using the postgres db', () => {
    const s = svc();
    (s.environment as { dependencies: Record<string, unknown> }).dependencies.orders = { kind: 'mysql' };
    assert.throws(() => resolveTarget(s, 'orders'), /needs environments\.local\.dependencies\.orders/);
  });

  it('says the environment is not up when the url is still a placeholder', () => {
    assert.throws(
      () => resolveTarget(svc({ db: { url: '{postgres.url}' } }), 'postgres'),
      (error: Error & { notUp?: boolean }) => error.notUp === true && /not up/.test(error.message),
    );
  });
});

describe('resolveTarget: schema and connection settings', () => {
  it('carries environments.<env>.db.schema in the target', () => {
    const s = svc({ db: { url: 'postgres://app:pw@127.0.0.1:5432/shop', schema: 'ledger' } });
    assert.deepEqual(resolveTarget(s, 'db'), {
      kind: 'postgres',
      url: 'postgres://app:pw@127.0.0.1:5432/shop',
      schema: 'ledger',
    });
    assert.throws(
      () => resolveTarget(svc({ db: { url: 'postgres://x@127.0.0.1/shop', schema: 'a; DROP TABLE t' } }), 'db'),
      /plain schema names/,
    );
  });

  it('refuses a url that would override the adapter: options, search_path, currentSchema, in any case', () => {
    for (const query of [
      '?options=-c%20default_transaction_read_only%3Doff',
      '?sslmode=disable&options=-c%20search_path%3Dx',
      '?search_path=other',
      '?currentSchema=other',
      '?CURRENTSCHEMA=other',
      '?application_name=a&PGOPTIONS=-c%20x',
    ]) {
      assert.throws(
        () => resolveTarget(svc({ db: { url: `postgres://app:pw@127.0.0.1:5432/shop${query}` } }), 'db'),
        /carries options, search_path or currentSchema/,
        query,
      );
    }
    const mysql = svc({ dependencies: { orders: { kind: 'mysql', url: 'mysql://ro:pw@h/orders?initCommand=x' } } });
    assert.throws(() => resolveTarget(mysql, 'orders'), /carries options/);
    // The guard describes such a target without refusing it, so the change is compared rather than thrown.
    assert.equal(
      resolveTarget(svc({ db: { url: 'postgres://h/shop?options=x' } }), 'db', undefined, { lenient: true }).kind,
      'postgres',
    );
  });
});

describe('isSealed', () => {
  it('is true only for a disposable environment of a sealed declared environment with an image app', () => {
    assert.equal(isSealed(svc()), true);
    assert.equal(isSealed(svc({ disposable: false })), false);
    assert.equal(isSealed(svc({ disposable: undefined })), false);
    const hostApp = svc();
    (hostApp.environment as unknown as { app: { command: string } }).app.command = 'node server.js';
    assert.equal(isSealed(hostApp), false);
    assert.equal(isSealed({ ...svc(), environment: undefined }), false);
  });
});

describe('a shared environment shows no data', () => {
  const rows = [{ charge_id: 'ch_secret_1', note: 'alice@example.com' }];

  it('counts without fetching values, and keeps no sample, where the run is not sealed', async () => {
    const asked: Array<boolean | undefined> = [];
    const factory: AdapterFactory = () => ({
      violations(_sql, options) {
        asked.push(options.countOnly);
        return Promise.resolve({ rows: options.countOnly ? [] : rows, truncated: false, count: rows.length });
      },
      async close() {},
    });
    const [shared] = await evaluateInvariants([inv('INV-ONE', 'postgres')], svc({ disposable: false }), {
      adapters: { postgres: factory },
    });
    assert.equal(shared.state, 'violated');
    assert.equal(shared.violations, 1);
    assert.deepEqual(shared.sample, []);
    const [sealed] = await evaluateInvariants([inv('INV-ONE', 'postgres')], svc(), { adapters: { postgres: factory } });
    assert.equal(sealed.sample[0].charge_id, 'ch_secret_1');
    assert.deepEqual(asked, [true, false]);
    const text = JSON.stringify(buildReport({ ...base, sealed: false, results: [shared], declared: 1 }));
    assert.ok(!text.includes('ch_secret_1') && !text.includes('alice'), text);
    assert.match(describeFailure(shared), /^INV-ONE violated: 1 row violate it$/);
  });

  it('reports an error as SQLSTATE and condition name, never the database message', async () => {
    const error = Object.assign(new Error('invalid input syntax for type integer: "alice@example.com"'), {
      severity: 'ERROR',
      code: '22P02',
    });
    const [shared] = await evaluateInvariants([inv('INV-ONE', 'postgres')], svc({ disposable: false }), {
      adapters: { postgres: fake(error) },
    });
    assert.equal(shared.error, 'SQLSTATE 22P02 (invalid_text_representation)');
    const [sealed] = await evaluateInvariants([inv('INV-ONE', 'postgres')], svc(), {
      adapters: { postgres: fake(error) },
    });
    assert.match(sealed.error ?? '', /invalid input syntax/); // a sealed run's data is vgate's own: the message helps
  });

  it('safeError names a SQLSTATE, a MySQL code, a network code or a timeout, and nothing else', () => {
    const pg = (code: string) => Object.assign(new Error('secret text'), { severity: 'ERROR', code });
    assert.equal(safeError(pg('42P01')), 'SQLSTATE 42P01 (undefined_table)');
    assert.equal(safeError(pg('57014')), 'SQLSTATE 57014 (query_canceled)');
    assert.equal(safeError(pg('XX000')), 'SQLSTATE XX000 (condition not listed)');
    assert.equal(
      safeError(Object.assign(new Error('Unknown column x'), { code: 'ER_BAD_FIELD_ERROR', sqlState: '42S22' })),
      'MySQL ER_BAD_FIELD_ERROR (SQLSTATE 42S22)',
    );
    assert.equal(safeError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })), 'connection error ECONNREFUSED');
    assert.equal(safeError(new Error('Query read timeout')), 'timed out');
    assert.equal(safeError(new Error('the row 4111111111111111 is bad')), 'the query failed');
    assert.equal(safeError('alice@example.com'), 'the query failed');
  });
});

describe('the whole run has a time budget', () => {
  it('reads what it did not reach as inconclusive, never as holds', async () => {
    const slow: AdapterFactory = () => ({
      violations: () => new Promise((resolve) => setTimeout(() => resolve({ rows: [], truncated: false }), 60)),
      async close() {},
    });
    const results = await evaluateInvariants(
      [inv('INV-ONE', 'postgres'), inv('INV-TWO', 'postgres'), inv('INV-THREE', 'postgres')],
      svc(),
      { adapters: { postgres: slow }, budgetMs: 40 },
    );
    assert.deepEqual(
      results.map((r) => r.state),
      ['holds', 'inconclusive', 'inconclusive'],
    );
    assert.match(results[1].error ?? '', /^not run: the whole run's time budget/);
  });

  it('bounds each query by the time left', async () => {
    const seen: number[] = [];
    const factory: AdapterFactory = () => ({
      violations(_sql, options) {
        seen.push(options.timeoutMs);
        return Promise.resolve({ rows: [], truncated: false });
      },
      async close() {},
    });
    await evaluateInvariants([inv('INV-ONE', 'postgres', { timeoutMs: 100_000 })], svc(), {
      adapters: { postgres: factory },
      budgetMs: 5_000,
    });
    assert.ok(seen[0] <= 5_000 && seen[0] > 0, String(seen[0]));
  });
});

describe('maskRow and scrubError', () => {
  it('masks card numbers, credential shapes and secret-named columns, and cuts long values', () => {
    const row = maskRow({
      id: '7',
      note: 'paid with 4111111111111111 today',
      key: 'AKIAABCDEFGHIJKLMNOP',
      api_token: 'plain-token',
      password: 'hunter2',
      card_number: '12',
      blank: null,
      long: 'x'.repeat(500),
    });
    assert.equal(row.id, '7');
    assert.equal(row.note, 'paid with 411111******1111 today');
    assert.equal(row.key, '<redacted>');
    assert.equal(row.api_token, '<redacted>');
    assert.equal(row.password, '<redacted>');
    assert.equal(row.card_number, '<redacted>');
    assert.equal(row.blank, null);
    assert.equal(row.long?.length, 201);
  });

  it('keeps the first line of an error, without a password or a url credential', () => {
    const error = new Error(
      'password authentication failed for user "app" at postgres://app:s3cretpw@db:5432/shop\nsecond line',
    );
    const text = scrubError(error, ['s3cretpw']);
    assert.ok(!text.includes('s3cretpw'), text);
    assert.ok(!text.includes('second line'));
    assert.match(text, /password authentication failed/);
  });
});

describe('evaluateInvariants', () => {
  it('holds only when the query returned no row and was run read-only, bounded by the limit and timeout', async () => {
    const log: string[] = [];
    const [r] = await evaluateInvariants([inv('INV-ONE', 'postgres')], svc(), {
      adapters: { postgres: fake([], false, log) },
    });
    assert.equal(r.state, 'holds');
    assert.equal(r.violations, 0);
    assert.deepEqual(log, ['postgres://app:s3cretpw@127.0.0.1:5432/shop | SELECT 1 | 20 | 1000']);
  });

  it('is violated by any row, with the masked sample and the count', async () => {
    const rows = [{ charge_id: 'ch_1', note: '4111111111111111' }];
    const [r] = await evaluateInvariants([inv('INV-ONE', 'postgres')], svc(), { adapters: { postgres: fake(rows) } });
    assert.equal(r.state, 'violated');
    assert.equal(r.violations, 1);
    assert.equal(r.truncated, false);
    assert.equal(r.sample[0].note, '411111******1111');
  });

  it('reports 20+ when more rows existed, and never reports more than 20 rows even from a careless adapter', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ n: String(i) }));
    const [a] = await evaluateInvariants([inv('INV-ONE', 'postgres')], svc(), {
      adapters: { postgres: fake(many.slice(0, 20), true) },
    });
    assert.equal(a.violations, 20);
    assert.equal(a.truncated, true);
    const [b] = await evaluateInvariants([inv('INV-ONE', 'postgres')], svc(), { adapters: { postgres: fake(many) } });
    assert.equal(b.sample.length, 20);
    assert.equal(b.truncated, true);
  });

  it('reads an error, a timeout, an unknown dependency and a missing adapter as inconclusive, never as holds', async () => {
    const adapters = { postgres: fake(new Error('canceling statement due to statement timeout\nHINT: nope')) };
    const results = await evaluateInvariants(
      [inv('INV-TIMEOUT', 'postgres'), inv('INV-UNKNOWN', 'ghost'), inv('INV-NOADAPTER', 'postgres')],
      svc(),
      { adapters: { ...adapters, postgres: adapters.postgres } },
    );
    assert.deepEqual(
      results.map((r) => r.state),
      ['inconclusive', 'inconclusive', 'inconclusive'],
    );
    assert.equal(results[0].error, 'canceling statement due to statement timeout');
    assert.match(results[1].error ?? '', /unknown dependency ghost/);
    const none = await evaluateInvariants([inv('INV-NOADAPTER', 'postgres')], svc(), { adapters: {} });
    assert.equal(none[0].state, 'inconclusive');
  });

  it('never puts the database password in an error', async () => {
    const [r] = await evaluateInvariants([inv('INV-ONE', 'postgres')], svc(), {
      adapters: { postgres: fake(new Error('connect failed for postgres://app:s3cretpw@127.0.0.1:5432/shop')) },
    });
    assert.ok(!JSON.stringify(r).includes('s3cretpw'), JSON.stringify(r));
  });

  it('one failing invariant does not stop the others', async () => {
    let call = 0;
    const flaky: AdapterFactory = () => ({
      violations() {
        return call++ === 0 ? Promise.reject(new Error('boom')) : Promise.resolve({ rows: [], truncated: false });
      },
      async close() {},
    });
    const results = await evaluateInvariants([inv('INV-ONE', 'postgres'), inv('INV-TWO', 'postgres')], svc(), {
      adapters: { postgres: flaky },
    });
    assert.deepEqual(
      results.map((r) => r.state),
      ['inconclusive', 'holds'],
    );
  });
});

const result = (
  state: InvariantResult['state'],
  id = 'INV-ONE',
  over: Partial<InvariantResult> = {},
): InvariantResult => ({
  id,
  dependency: 'postgres',
  description: `rule of ${id}`,
  state,
  violations: state === 'violated' ? 2 : 0,
  truncated: false,
  sample: state === 'violated' ? [{ charge_id: 'ch_1' }, { charge_id: 'ch_2' }] : [],
  durationMs: 5,
  ...(state === 'inconclusive' ? { error: 'timed out' } : {}),
  ...over,
});
const base = {
  service: 'ledger',
  environment: 'local',
  sealed: true,
  startedAt: '2026-12-08T00:00:00.000Z',
  durationMs: 10,
  commit: { sha: 'a'.repeat(40), dirty: false, fingerprint: 'f' },
};

describe('buildReport', () => {
  it('is not-applicable without invariants, pass when all hold, breach when one is violated', () => {
    assert.equal(buildReport({ ...base, results: [], declared: 0 }).verdict, 'not-applicable');
    assert.equal(
      buildReport({ ...base, results: [result('holds'), result('holds', 'INV-TWO')], declared: 2 }).verdict,
      'pass',
    );
    const breach = buildReport({ ...base, results: [result('holds'), result('violated', 'INV-TWO')], declared: 2 });
    assert.equal(breach.verdict, 'breach');
    assert.deepEqual(
      breach.findings.map((f) => [f.severity, f.id]),
      [['block', 'INV-TWO']],
    );
    assert.match(breach.reasons[0], /INV-TWO violated: 2 rows violate it: \{"charge_id":"ch_1"\}/);
  });

  it('is inconclusive (approve finding) when one could not be evaluated, and a violation still wins', () => {
    const unsure = buildReport({ ...base, results: [result('holds'), result('inconclusive', 'INV-TWO')], declared: 2 });
    assert.equal(unsure.verdict, 'inconclusive');
    assert.equal(unsure.findings[0].severity, 'approve');
    assert.equal(
      buildReport({ ...base, results: [result('inconclusive'), result('violated', 'INV-TWO')], declared: 2 }).verdict,
      'breach',
    );
  });

  it('never passes when nothing was evaluated, or only some were (--only)', () => {
    assert.equal(buildReport({ ...base, results: [], declared: 3 }).verdict, 'inconclusive');
    const partial = buildReport({ ...base, results: [result('holds')], declared: 3 });
    assert.equal(partial.verdict, 'needs-review');
    assert.equal(partial.details.partial, true);
    assert.notEqual(checkVerdict(partial), 'pass');
  });

  it('has the check report shape', () => {
    const report = buildReport({ ...base, results: [result('violated')], declared: 1, vgate: 'dev' });
    assert.equal(report.schema, 'vgate.invariants/1');
    assert.equal(report.kind, 'invariants');
    assert.equal(report.details.invariants[0].violations, 2);
    assert.ok(renderMarkdown(report).includes('| INV-ONE | violated | 2 rows |'));
  });
});

describe('JUnit', () => {
  it('records each invariant as `[INV] <ID> <description>` that the gate reads as a test: pass, fail and inconclusive', () => {
    const xml = renderJunit(
      junitCases([
        result('holds'),
        result('violated', 'INV-TWO', { description: 'a <b> & "c"' }),
        result('inconclusive', 'INV-THREE'),
      ]),
      'ledger',
    );
    const summary = parseJunit(xml);
    assert.equal(summary.total, 3);
    assert.equal(summary.failed, 2);
    assert.deepEqual(
      summary.failures.map((f) => f.title),
      ['[INV] INV-TWO a <b> & "c"', '[INV] INV-THREE rule of INV-THREE'],
    );
    assert.equal(summary.failures[0].id, 'INV:INV-TWO');
    assert.equal(summary.failures[1].id, 'INV:INV-THREE');
    assert.match(summary.failures[0].message, /^INV-TWO violated: 2 rows violate it: \{"charge_id":"ch_1"\}/);
    assert.match(summary.failures[1].message, /^INV-THREE inconclusive: timed out/);
  });

  it('names 20+ in the failure message', () => {
    const xml = renderJunit(junitCases([result('violated', 'INV-ONE', { violations: 20, truncated: true })]), 'ledger');
    assert.match(parseJunit(xml).failures[0].message, /20\+ rows violate it/);
  });

  it('keeps the message to one line of at most 400 characters however many rows there are', () => {
    const sample = Array.from({ length: 20 }, (_, i) => ({ k: `value-${i}-${'x'.repeat(30)}` }));
    const xml = renderJunit(junitCases([result('violated', 'INV-ONE', { violations: 20, sample })]), 'ledger');
    const [failure] = parseJunit(xml).failures;
    assert.ok(failure.message.length <= 400 && !failure.message.includes('\n'));
    assert.match(failure.message, /^INV-ONE violated: 20 rows/);
  });

  it('is one failing case when the file or the evaluation is unusable', () => {
    const summary = parseJunit(
      renderJunit([fileFailure('invariants.yaml invariants[0].query must start with SELECT\nmore')], 'ledger'),
    );
    assert.equal(summary.failed, 1);
    assert.match(summary.failures[0].message, /^INVARIANTS-FILE inconclusive: invariants\.yaml invariants\[0\]/);
  });
});

describe('assertHold', () => {
  it('passes only when something was evaluated and all of it holds', () => {
    assert.doesNotThrow(() => assertHold([result('holds')]));
    assert.throws(() => assertHold([]), /nothing was checked/);
    assert.throws(
      () => assertHold([result('holds'), result('violated', 'INV-TWO')]),
      /1 of 2 invariants did not hold[\s\S]*INV-TWO violated: 2 rows/,
    );
    assert.throws(() => assertHold([result('inconclusive')]), /inconclusive: timed out/);
  });
});
