import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  addCounts,
  appendWorkLine,
  attributeWork,
  between,
  journalReading,
  mysqlReading,
  observedCallsFrom,
  parseWorkFeed,
  postgresReading,
  roundWorkOf,
  workFeedFile,
  workFeedOf,
  WorkMeter,
  workSources,
} from './work.ts';

const dirs: string[] = [];
const servers: Server[] = [];
after(() => {
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  servers.forEach((s) => s.close());
});

describe('counters as the servers print them', () => {
  it('reads pg_stat_statements: the calls, and the evictions as the epoch', () => {
    assert.deepEqual(postgresReading({ calls: '1234', dealloc: '0' }), { value: 1234, epoch: 0 });
    assert.deepEqual(postgresReading({ calls: '7' }), { value: 7 }); // before PostgreSQL 14: no pg_stat_statements_info
    assert.deepEqual(postgresReading({ calls: 0, dealloc: null }), { value: 0 });
    for (const bad of [undefined, {}, { calls: null }, { calls: 'many' }, { calls: '-3' }, { calls: '1.5' }])
      assert.equal(postgresReading(bad as never), null, JSON.stringify(bad));
  });

  it("reads MySQL and MariaDB's Questions from SHOW GLOBAL STATUS", () => {
    assert.deepEqual(mysqlReading([{ Variable_name: 'Questions', Value: '4821' }]), { value: 4821 });
    assert.equal(mysqlReading([{ Variable_name: 'Queries', Value: '9' }]), null);
    assert.equal(mysqlReading([]), null);
    assert.equal(mysqlReading(undefined), null);
    assert.equal(mysqlReading([{ Variable_name: 'Questions', Value: 'x' }]), null);
  });

  it("reads WireMock's journal total, a limited list is not shortened, and vgate's simulators' lists", () => {
    assert.deepEqual(journalReading({ requests: [{}], meta: { total: 12 }, requestJournalDisabled: false }), {
      value: 12,
    });
    assert.deepEqual(journalReading({ requests: [{}, {}, {}] }), { value: 3 });
    assert.deepEqual(journalReading({ seq: 9, calls: [{}, {}], violations: [] }), { value: 2 });
    for (const bad of [null, 'x', 4, {}, { requests: 'no' }]) assert.equal(journalReading(bad), null);
  });

  it('takes the work between two readings, less the cost of reading, and refuses a counter that lost history', () => {
    assert.equal(between({ value: 10 }, { value: 25 }), 15);
    assert.equal(between({ value: 10 }, { value: 25 }, 1), 14);
    assert.equal(between({ value: 10 }, { value: 10 }, 1), 0, 'never negative once the overhead is off');
    assert.equal(between({ value: 10 }, { value: 4 }), null, 'a counter that went backwards was reset: no difference');
    assert.equal(between({ value: 10, epoch: 0 }, { value: 30, epoch: 1 }), null, 'statements were evicted in between');
    assert.equal(between(null, { value: 3 }), null);
    assert.equal(between({ value: 3 }, undefined), null);
  });
});

describe('where the counters come from', () => {
  it('finds the database and the stubs the tests reach, and names the engines nothing counts', () => {
    const { sources, unsupported } = workSources({
      db: { url: 'postgres://app:app@127.0.0.1:5432/app' },
      dependencies: {
        payments: { kind: 'http-stub', adminUrl: 'http://127.0.0.1:1', contract: '/c.yaml' },
        ledger: { kind: 'grpc-stub', adminUrl: 'http://127.0.0.1:2', contract: '/l.proto' },
        kyc: { kind: 'soap-stub', adminUrl: 'http://127.0.0.1:3' },
        corebank: { kind: 'iso8583-stub', adminUrl: 'http://127.0.0.1:4' },
        shop: { kind: 'mariadb', url: 'mysql://app:app@127.0.0.1:3306/shop' },
        legacy: { kind: 'mysql', url: 'mysql://app:app@127.0.0.1:3307/legacy' },
        docs: { kind: 'mongodb', url: 'mongodb://127.0.0.1/docs' },
        cache: { kind: 'redis', url: 'redis://127.0.0.1' },
      },
    } as never);
    assert.deepEqual(
      sources.map((s) => [s.kind, s.name]),
      [
        ['postgres', 'db'],
        ['journal', 'payments'],
        ['journal', 'ledger'],
        ['journal', 'kyc'],
        ['journal', 'corebank'],
        ['mysql', 'shop'],
        ['mysql', 'legacy'],
      ],
    );
    assert.deepEqual(
      sources.filter((s) => s.kind === 'journal').map((s) => (s.kind === 'journal' ? s.path : '')),
      ['/__admin/requests', '/__admin/journal', '/__admin/requests', '/__admin/requests'],
    );
    assert.deepEqual(unsupported, ['mongodb (docs)']);
  });

  it('has nothing to open for a service with no database and no stub', async () => {
    assert.equal(await WorkMeter.open({}), undefined);
  });
});

/** A WireMock-shaped admin API whose journal a test controls. */
async function journal(): Promise<{ url: string; set: (n: number) => void; hits: () => number }> {
  let total = 0;
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    if (req.url?.startsWith('/__admin/requests')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ requests: total > 0 ? [{}] : [], meta: { total }, requestJournalDisabled: false }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    set: (n) => (total = n),
    hits: () => hits,
  };
}

describe('a meter over a stub journal', () => {
  const env = (adminUrl: string) =>
    ({
      dependencies: {
        payments: { kind: 'http-stub', adminUrl, contract: '/c.yaml' },
        docs: { kind: 'mongodb', url: 'mongodb://x' },
      },
    }) as never;

  it('counts the calls between two snapshots, and says which engines it does not count', async () => {
    const stub = await journal();
    const meter = await WorkMeter.open(env(stub.url));
    assert.ok(meter?.readable);
    assert.deepEqual(meter.unsupported, ['mongodb (docs)']);
    stub.set(4);
    const before = await meter.snapshot();
    stub.set(10);
    const after = await meter.snapshot();
    assert.deepEqual(meter.counts(before, after), { calls: { payments: 6 } });
    await meter.close();
  });

  it('a journal that was cleared in between is unmeasured, never zero or negative', async () => {
    const stub = await journal();
    const meter = (await WorkMeter.open(env(stub.url))) as WorkMeter;
    stub.set(9);
    const before = await meter.snapshot();
    stub.set(2);
    assert.deepEqual(meter.counts(before, await meter.snapshot()), { calls: { payments: null } });
  });

  it('an admin API that is down is unmeasured with its reason, never zero', async () => {
    const stub = await journal();
    const meter = (await WorkMeter.open(env(stub.url))) as WorkMeter;
    const before = await meter.snapshot();
    servers.forEach((s) => s.close());
    const after = await meter.snapshot();
    assert.deepEqual(meter.counts(before, after), { calls: { payments: null } });
    assert.ok(
      meter.problems.some((p) => /payments could not be read/.test(p)),
      JSON.stringify(meter.problems),
    );
  });

  it('a database that cannot be reached is a problem and an unmeasured counter, never a zero', async () => {
    const meter = (await WorkMeter.open({ db: { url: 'postgres://app:app@127.0.0.1:1/app' } })) as WorkMeter;
    assert.equal(meter.readable, false);
    assert.match(meter.problems[0], /db's statements cannot be counted/);
    assert.deepEqual(meter.counts({}, {}), { queries: null, calls: {} });
  });
});

describe('the work feed and its attribution', () => {
  it('writes one line per test and reads them back by run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-work-'));
    dirs.push(dir);
    appendWorkLine(workFeedFile(dir, 'abc', 0), {
      test: 'a.spec.ts > GET /orders',
      queries: 3,
      calls: { payments: 1 },
    });
    appendWorkLine(workFeedFile(dir, 'abc', 0), {
      test: 'a.spec.ts > unread',
      queries: null,
      calls: { payments: null },
    });
    appendWorkLine(workFeedFile(dir, 'other', 0), { test: 'x', calls: {} });
    const lines = parseWorkFeed(workFeedOf(dir, 'abc'));
    assert.deepEqual(lines, [
      { test: 'a.spec.ts > GET /orders', queries: 3, calls: { payments: 1 } },
      { test: 'a.spec.ts > unread', queries: null, calls: { payments: null } },
    ]);
    assert.equal(readFileSync(workFeedFile(dir, 'abc', 0), 'utf8').split('\n').length, 3);
    assert.deepEqual(workFeedOf(dir, undefined), []);
    assert.deepEqual(parseWorkFeed(['not json\n{"test":"t","calls":{}}\n{"nothing":1}\n']), [{ test: 't', calls: {} }]);
  });

  const observed = (test: string, op: string, status = 200) =>
    JSON.stringify({ method: op.split(' ')[0], path: op.split(' ')[1], status, test });

  it('attributes a test that calls one operation to that operation, and adds the tests up', () => {
    const calls = observedCallsFrom([
      [
        observed('t1', 'GET /orders'),
        observed('t1', 'GET /orders'),
        observed('t2', 'GET /orders'),
        observed('t3', 'POST /orders'),
        observed('t3', 'GET /orders/{id}'),
      ].join('\n'),
    ]);
    const units = attributeWork(
      [
        { test: 't1', queries: 4, calls: { payments: 0 } },
        { test: 't2', queries: 2, calls: { payments: 0 } },
        { test: 't3', queries: 9, calls: { payments: 1 } },
        { test: 't4', queries: 1, calls: { payments: 0 } },
      ],
      calls,
    );
    assert.deepEqual(units['GET /orders'], {
      operation: true,
      httpCalls: 3,
      tests: 2,
      counts: { queries: 6, calls: { payments: 0 } },
    });
    assert.deepEqual(units['test: t3'], {
      operation: false,
      httpCalls: 2,
      tests: 1,
      counts: { queries: 9, calls: { payments: 1 } },
    });
    assert.deepEqual(units['test: t4'], {
      operation: false,
      httpCalls: 0,
      tests: 1,
      counts: { queries: 1, calls: { payments: 0 } },
    });
  });

  it('a test whose work could not be read leaves its unit unmeasured, not lower', () => {
    const units = attributeWork(
      [
        { test: 't1', queries: 4, calls: {} },
        { test: 't2', queries: null, calls: {} },
      ],
      observedCallsFrom([[observed('t1', 'GET /a'), observed('t2', 'GET /a')].join('\n')]),
    );
    assert.equal(units['GET /a'].counts.queries, null);
    assert.equal(addCounts({ queries: 1, calls: { a: 1 } }, { queries: undefined, calls: { a: null } }).calls.a, null);
    assert.equal(addCounts({ calls: {} }, { calls: {} }).queries, undefined);
  });

  it('keeps old observed lines readable: a line without a body size is a call all the same', () => {
    assert.deepEqual(observedCallsFrom([`${observed('t', 'GET /a')}\nnot json\n{"method":"GET"}\n`]), [
      { test: 't', operation: 'GET /a' },
    ]);
  });

  it('a round has test attribution only when units came out of the feed', () => {
    const notes = { unsupported: [], problems: [] };
    assert.equal(roundWorkOf({ queries: 5, calls: {} }, undefined, notes).attribution, 'round');
    assert.equal(roundWorkOf({ queries: 5, calls: {} }, {}, notes).attribution, 'round');
    const units = attributeWork([{ test: 't', queries: 1, calls: {} }], []);
    assert.equal(
      roundWorkOf({ queries: 5, calls: {} }, units, { unsupported: ['mongodb (d)'], problems: ['p'] }).attribution,
      'test',
    );
    assert.deepEqual(
      roundWorkOf({ queries: 5, calls: {} }, units, { unsupported: ['mongodb (d)'], problems: ['p'] }).unsupported,
      ['mongodb (d)'],
    );
  });
});
