import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import cassandra from 'cassandra-driver';
import { catalogKinds, kindOf } from '../env/catalog/index.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { WriteRefused, guardDependency } from '../http/write-guard.ts';
import { parseCatalogDependency } from './catalog-config.ts';
import {
  CassandraDb,
  DriverCassandraRunner,
  MAX_ROWS,
  READ_CONSISTENCY,
  isReadOnlyCql,
  normalizeCqlValue,
  parseCassandraUrl,
  type CassandraClientLike,
  type CassandraRunner,
  type CqlPage,
} from './cassandra.ts';

const ctx = (options: Record<string, unknown> = {}): KindContext => ({
  name: 'events',
  options,
  internal: { host: 'events', ports: { main: 9042 } },
  external: { host: '127.0.0.1', ports: { main: 59042 } },
});

const staging = (allowWrites?: string[]) => ({ name: 'staging', disposable: false, allowWrites });

describe('cassandra and scylladb catalog kinds', () => {
  it('registers cassandra 5.0 with small JVM heap, exec health, keyspace setup and init mount', () => {
    const kind = kindOf('cassandra')!;
    assert.ok(catalogKinds().includes('cassandra'));
    assert.match(kind.defaultImage, /^cassandra:5\.0\./);
    assert.doesNotMatch(kind.defaultImage, /:latest$/);
    assert.deepEqual(kind.ports, { main: 9042 });
    assert.ok('exec' in kind.health);
    assert.match(kind.health.exec.join(' '), /cqlsh/);

    const c = ctx({ keyspace: 'shop_events', datacenter: 'dc_eu', init: '/abs/schema.cql' });
    const env = kind.environment!(c);
    assert.equal(env.MAX_HEAP_SIZE, '512M');
    assert.equal(env.HEAP_NEWSIZE, '128M');
    assert.equal(env.CASSANDRA_DC, 'dc_eu');
    assert.deepEqual(kind.mounts!(c), { '/abs/schema.cql': '/vgate/init/schema.cql' });
    assert.equal(kind.setup!(c).length, 2);
    assert.match(kind.setup!(c)[0].join(' '), /CREATE KEYSPACE IF NOT EXISTS shop_events/);
    assert.deepEqual(kind.setup!(c)[1], [
      'cqlsh',
      '127.0.0.1',
      '9042',
      '-k',
      'shop_events',
      '-f',
      '/vgate/init/schema.cql',
    ]);
    assert.deepEqual(kind.exports(c.external, c), {
      url: 'cassandra://127.0.0.1:59042/shop_events?localDataCenter=dc_eu',
      contactPoints: '127.0.0.1:59042',
      host: '127.0.0.1',
      port: '59042',
      keyspace: 'shop_events',
      datacenter: 'dc_eu',
    });

    assert.throws(() => kind.environment!(ctx({ keyspace: 'system' })), /reserved/);
    assert.throws(() => kind.environment!(ctx({ keyspace: 'system_auth' })), /reserved/);
    assert.throws(() => kind.environment!(ctx({ keyspace: 'BadKeyspace' })), /lower-case CQL identifier/);
    assert.throws(() => kind.environment!(ctx({ unknownOpt: 1 })), /unknown option\(s\) unknownOpt/);
  });

  it('registers scylladb with low-memory Seastar flags, exec health, keyspace setup and exports', () => {
    const kind = kindOf('scylladb')!;
    assert.ok(catalogKinds().includes('scylladb'));
    assert.match(kind.defaultImage, /^scylladb\/scylla:/);
    assert.doesNotMatch(kind.defaultImage, /:latest$/);
    assert.deepEqual(kind.ports, { main: 9042 });
    assert.ok('exec' in kind.health);
    const c = ctx({ keyspace: 'ledger' });
    assert.deepEqual(kind.command!(c), [
      '--smp',
      '1',
      '--memory',
      '512M',
      '--overprovisioned',
      '1',
      '--developer-mode',
      '1',
    ]);
    assert.equal(kind.exports(c.external, c).url, 'cassandra://127.0.0.1:59042/ledger');
    assert.throws(() => kind.command!(ctx({ unknownOpt: 1 })), /unknown option\(s\) unknownOpt/);
    // Scylla's CQL server listens on the container's address, so health and setup connect to `hostname -i`.
    assert.match(kind.health.exec.join(' '), /H=\$\(hostname -i\); H=\$\{H%% \*\}; cqlsh "\$H" 9042/);
    assert.doesNotMatch(kind.health.exec.join(' '), /127\.0\.0\.1/);
    const withInit = kind.setup!(ctx({ keyspace: 'ledger', init: '/abs/schema.cql' }));
    assert.equal(withInit.length, 2);
    assert.match(
      withInit[0].join(' '),
      /CREATE KEYSPACE IF NOT EXISTS ledger .*'NetworkTopologyStrategy', 'datacenter1': 1/,
    );
    assert.match(withInit[0].join(' '), /H=\$\(hostname -i\); H=\$\{H%% \*\}; cqlsh "\$H" 9042/);
    assert.match(withInit[1].join(' '), /cqlsh "\$H" 9042 -k ledger -f '\/vgate\/init\/schema.cql'$/);
    // A hostile init file name is one quoted shell word.
    const hostile = kind.setup!(ctx({ keyspace: 'ledger', init: "/abs/a'b; touch x.cql" }));
    assert.match(hostile[1].join(' '), /-f '\/vgate\/init\/a'\\''b; touch x\.cql'$/);
    // Scylla's datacenter is fixed: another name would be silently ignored, so it is refused.
    assert.throws(() => kind.command!(ctx({ datacenter: 'dc_eu' })), /fixed to datacenter1/);
    assert.equal(
      kind.exports(ctx({ datacenter: 'datacenter1' }).external, ctx({ datacenter: 'datacenter1' })).datacenter,
      'datacenter1',
    );
  });

  it('parses cassandra and scylladb test-side config and refuses unknown fields', () => {
    assert.deepEqual(
      parseCatalogDependency('cassandra', { kind: 'cassandra', url: 'cassandra://127.0.0.1:9042/app' }, 'c'),
      { kind: 'cassandra', url: 'cassandra://127.0.0.1:9042/app', localDataCenter: undefined },
    );
    assert.deepEqual(
      parseCatalogDependency(
        'scylladb',
        { kind: 'scylladb', url: 'scylla://127.0.0.1:9042/app', localDataCenter: 'dc1' },
        's',
      ),
      { kind: 'scylladb', url: 'scylla://127.0.0.1:9042/app', localDataCenter: 'dc1' },
    );
    assert.throws(
      () => parseCatalogDependency('cassandra', { kind: 'cassandra', url: 'http://127.0.0.1:9042/app' }, 'c'),
      /cassandra/,
    );
    assert.throws(
      () =>
        parseCatalogDependency('scylladb', { kind: 'scylladb', url: 'cassandra://127.0.0.1:9042/app', bogus: 1 }, 's'),
      /unknown field\(s\) bogus/,
    );
  });
});

describe('CassandraDb helper', () => {
  it('parses URLs without leaking credentials on error', () => {
    assert.deepEqual(parseCassandraUrl('cassandra://u:p%40ss@127.0.0.1:59042/shop?localDataCenter=dc2'), {
      contactPoints: ['127.0.0.1:59042'],
      keyspace: 'shop',
      localDataCenter: 'dc2',
      user: 'u',
      password: 'p@ss',
    });
    assert.throws(
      () => parseCassandraUrl('not-a-url-secret456'),
      (err: unknown) => {
        assert.doesNotMatch((err as Error).message, /secret456/);
        return true;
      },
    );
  });

  it('allows only single SELECT statements in isReadOnlyCql', () => {
    assert.equal(isReadOnlyCql('SELECT id, amount FROM orders WHERE id = ?'), true);
    assert.equal(isReadOnlyCql("/* ok */ SELECT 'INSERT' FROM orders WHERE id = ?;"), true);
    assert.equal(isReadOnlyCql('-- comment\nSELECT * FROM orders'), true);
    assert.equal(isReadOnlyCql('INSERT INTO orders (id) VALUES (?)'), false);
    assert.equal(isReadOnlyCql('UPDATE orders SET status = ? WHERE id = ?'), false);
    assert.equal(isReadOnlyCql('DELETE FROM orders WHERE id = ?'), false);
    assert.equal(isReadOnlyCql('BEGIN BATCH INSERT INTO orders (id) VALUES (1); APPLY BATCH'), false);
    assert.equal(isReadOnlyCql('TRUNCATE orders'), false);
    assert.equal(isReadOnlyCql('DROP TABLE orders'), false);
    assert.equal(isReadOnlyCql('SELECT * FROM orders; DELETE FROM orders'), false);
    assert.equal(isReadOnlyCql("SELECT 'unterminated"), false);
  });

  it('normalizes Long, Integer, BigDecimal, Uuid, timestamp, LocalDate, LocalTime and nested collections to strings', () => {
    const { Long, Integer, BigDecimal, Uuid, LocalDate, LocalTime } = cassandra.types;
    const uuid = Uuid.fromString('550e8400-e29b-41d4-a716-446655440000');
    assert.equal(normalizeCqlValue(Long.fromString('9007199254740993')), '9007199254740993');
    assert.equal(
      normalizeCqlValue(Integer.fromString('123456789012345678901234567890')),
      '123456789012345678901234567890',
    );
    assert.equal(normalizeCqlValue(BigDecimal.fromString('125000.50')), '125000.50');
    assert.equal(normalizeCqlValue(uuid), '550e8400-e29b-41d4-a716-446655440000');
    assert.equal(normalizeCqlValue(new Date('2026-12-31T23:59:59.000Z')), '2026-12-31T23:59:59.000Z');
    assert.equal(normalizeCqlValue(new LocalDate(2026, 12, 31)), '2026-12-31');
    assert.equal(normalizeCqlValue(LocalTime.fromString('23:59:59.123')), '23:59:59.123');
    assert.deepEqual(normalizeCqlValue([uuid, Long.fromString('42')]), ['550e8400-e29b-41d4-a716-446655440000', '42']);
  });

  it('refuses writes on shared environments and supports expect/expectNone', async () => {
    let attempts = 0;
    const runner: CassandraRunner = {
      execute: () => {
        attempts += 1;
        return Promise.resolve({ rows: attempts >= 2 ? [{ id: '1' }] : [] });
      },
      close: () => Promise.resolve(),
    };
    const db = CassandraDb.fromRunner(runner, { readOnly: true, guard: guardDependency(staging(), 'events') });
    await assert.rejects(db.rows('INSERT INTO t (id) VALUES (?)', ['1']), WriteRefused);
    assert.equal(attempts, 0);

    const rows = await db.expect('SELECT id FROM t WHERE id = ?', ['1'], { timeoutMs: 1_000, intervalMs: 15 });
    assert.deepEqual(rows, [{ id: '1' }]);
    assert.equal(attempts, 2);

    const roNoGuard = CassandraDb.fromRunner(runner, { readOnly: true });
    await assert.rejects(roNoGuard.rows('UPDATE t SET a = 1 WHERE id = 1'), /non-SELECT CQL refused/);
  });
});

describe('CQL read-only check (regression strings from the cold review)', () => {
  it('ends a -- or // comment at a bare \\r, like the Cassandra lexer, so nothing hides behind it', () => {
    assert.equal(isReadOnlyCql('--\rDELETE FROM shop.orders WHERE id = 1 /*\nSELECT */'), false);
    assert.equal(isReadOnlyCql('//\rTRUNCATE shop.orders /*\nSELECT */'), false);
    assert.equal(isReadOnlyCql('-- note\rSELECT * FROM t'), true);
    assert.equal(isReadOnlyCql('-- note\r\nSELECT * FROM t'), true);
    assert.equal(isReadOnlyCql('SELECT * FROM t'), true);
  });

  it('refuses anything but one SELECT once strings and comments are lexed away', () => {
    for (const bad of [
      'SELECT 1 FROM t; SELECT 2 FROM t',
      'SELECT * FROM t; /* x */ DELETE FROM t',
      'WITH x AS (SELECT 1) SELECT * FROM x',
      'SELECTED FROM t',
      "SELECT 'unterminated",
      'SELECT * FROM t /* unterminated',
      '',
      '   -- only a comment',
      ';',
      'BEGIN BATCH INSERT INTO t (id) VALUES (1); APPLY BATCH',
      'USE other_keyspace',
    ])
      assert.equal(isReadOnlyCql(bad), false, bad);
    for (const good of [
      "SELECT 'a; DELETE FROM t' FROM t",
      'SELECT "weird;col" FROM t',
      'SELECT $$ ; -- $$ FROM t',
      'select * from t where a = 1 allow filtering;',
      'SELECT update FROM t',
    ])
      assert.equal(isReadOnlyCql(good), true, good);
  });
});

describe('CassandraDb paging and consistency', () => {
  it('reads every page by following pageState', async () => {
    const seen: Array<string | undefined> = [];
    const pages: Record<string, CqlPage> = {
      first: { rows: [{ id: '1' }, { id: '2' }], pageState: 'p2' },
      p2: { rows: [{ id: '3' }], pageState: 'p3' },
      p3: { rows: [{ id: '4' }] },
    };
    const runner: CassandraRunner = {
      execute: (_cql, _params, pageState) => {
        seen.push(pageState);
        return Promise.resolve(pages[pageState ?? 'first']);
      },
      close: () => Promise.resolve(),
    };
    const db = CassandraDb.fromRunner(runner, { readOnly: true });
    assert.deepEqual(await db.rows('SELECT id FROM t'), [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }]);
    assert.deepEqual(seen, [undefined, 'p2', 'p3']);
    seen.length = 0;
    assert.equal(await db.count('SELECT id FROM t'), 4);
    // expectNone must see a row that only the last page holds.
    await assert.rejects(db.expectNone('SELECT id FROM t', [], { withinMs: 30, intervalMs: 10 }), /got 4/);
  });

  it('throws when a result is too long instead of returning a truncated one', async () => {
    const runner: CassandraRunner = {
      execute: () =>
        Promise.resolve({ rows: Array.from({ length: MAX_ROWS }, () => ({ id: '1' })), pageState: 'more' }),
      close: () => Promise.resolve(),
    };
    const db = CassandraDb.fromRunner(runner);
    await assert.rejects(db.count('SELECT id FROM t'), /more than 100000 rows/);
  });

  it('asks the driver for LOCAL_QUORUM, prepared, and passes the page state on', async () => {
    const calls: Array<{ cql: string; options: Record<string, unknown> }> = [];
    const client = {
      connect: () => Promise.resolve(),
      execute: (cql: string, _params: unknown, options: Record<string, unknown>) => {
        calls.push({ cql, options });
        return Promise.resolve({ rows: [], pageState: undefined });
      },
      shutdown: () => Promise.resolve(),
    } as unknown as CassandraClientLike;
    const runner = new DriverCassandraRunner(parseCassandraUrl('cassandra://127.0.0.1:9042/app'), client);
    await runner.execute('SELECT 1 FROM t', []);
    await runner.execute('SELECT 1 FROM t', [], 'abcd');
    assert.equal(READ_CONSISTENCY, cassandra.types.consistencies.localQuorum);
    assert.equal(calls[0].options.consistency, cassandra.types.consistencies.localQuorum);
    assert.equal(calls[0].options.prepare, true);
    assert.equal('pageState' in calls[0].options, false);
    assert.equal(calls[1].options.pageState, 'abcd');
  });

  it('does not cache a failed connect: the next call connects again', async () => {
    let connects = 0;
    const client = {
      connect: () => {
        connects += 1;
        return connects === 1 ? Promise.reject(new Error('no host available')) : Promise.resolve();
      },
      execute: () => Promise.resolve({ rows: [], pageState: undefined }),
      shutdown: () => Promise.resolve(),
    } as unknown as CassandraClientLike;
    const runner = new DriverCassandraRunner(parseCassandraUrl('cassandra://127.0.0.1:9042/app'), client);
    await assert.rejects(runner.execute('SELECT 1 FROM t', []), /no host available/);
    assert.deepEqual((await runner.execute('SELECT 1 FROM t', [])).rows, []);
    assert.equal(connects, 2);
    // A connect that worked is kept: no third connect.
    await runner.execute('SELECT 1 FROM t', []);
    assert.equal(connects, 2);
  });
});
