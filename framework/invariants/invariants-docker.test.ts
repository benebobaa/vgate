/**
 * The invariants' adapters on the real PostgreSQL and MySQL images, started through the catalog kinds' own
 * definitions. Skipped unless VGATE_DOCKER_TESTS=1; the containers (m7inv-pg, m7inv-mysql) are removed in `finally`.
 *
 * What it proves: values come back as the server's text (a big integer, a decimal, a timestamp near midnight), at most
 * 20 rows and a `truncated` flag, a timeout is an error within the time, and the session cannot write: a function
 * that updates a table fails inside the read-only transaction and the table is unchanged. And, on PostgreSQL, the
 * database's own enforcement behind the load-time check: a text that smuggles `COMMIT; BEGIN READ WRITE; DELETE ...`
 * past every client-side lexer is refused by the server (extended protocol) and the table is unchanged; the session's
 * lock, idle and string settings are set; a lock held elsewhere ends in one second; `db.schema` is the search path;
 * a shared run fetches no value.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, describe, it } from 'node:test';
import mysqlDriver from 'mysql2/promise';
import pg from 'pg';
import { mysql } from '../env/catalog/mysql.ts';
import { postgres } from '../env/catalog/postgres.ts';
import type { DependencyKind, KindContext } from '../env/catalog/types.ts';
import { mysqlAdapter, postgresAdapter } from './adapters.ts';
import { parseInvariants, queryProblem } from './config.ts';
import { evaluateInvariants } from './runner.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

async function until(what: string, seconds: number, probe: () => boolean): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Starts a kind's image the way an environment does: its environment, health check and setup, on a mapped port. */
async function start(kind: DependencyKind, name: string, options: Record<string, unknown>) {
  const ctx: KindContext = {
    name,
    options,
    internal: { host: name, ports: { main: kind.ports.main } },
    external: { host: '127.0.0.1', ports: { main: 0 } },
  };
  docker('rm', '-f', name);
  const env = Object.entries(kind.environment!(ctx)).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  const run = docker('run', '-d', '--name', name, '-p', `127.0.0.1:0:${kind.ports.main}`, ...env, kind.defaultImage);
  assert.equal(run.status, 0, run.stderr);
  const { exec } = kind.health as { exec: string[] };
  await until(`${name} healthy`, kind.healthTimeout ?? 60, () => docker('exec', name, ...exec).status === 0);
  for (const command of kind.setup?.(ctx) ?? [])
    await until(`${name} setup`, 30, () => docker('exec', name, ...command).status === 0);
  const mapped = docker('port', name, `${kind.ports.main}/tcp`).stdout.trim().split('\n')[0];
  ctx.external.ports.main = Number(mapped.split(':').pop());
  return kind.exports(ctx.external, ctx).url;
}

const BIG = '9007199254740993'; // 2^53 + 1: a JavaScript number would read it as ...992
const sleepy = { limit: 20, timeoutMs: 1000 };

type Svc = Parameters<typeof evaluateInvariants>[1];
/** A service whose environment is sealed (data may be shown) or shared (it may not), at `url`. */
const service = (url: string, over: { disposable?: boolean; schema?: string } = {}): Svc =>
  ({
    env: {
      name: 'local',
      disposable: over.disposable ?? true,
      db: { url, ...(over.schema ? { schema: over.schema } : {}) },
      dependencies: {},
    },
    environment: {
      sealed: true,
      app: { port: 1, env: {}, health: '/' },
      dependencies: { postgres: { kind: 'postgres' } },
    },
  }) as unknown as Svc;

const EVIL_BACKSLASH =
  "SELECT '\\') AS a; COMMIT; BEGIN READ WRITE; DELETE FROM accounts WHERE id = 2; COMMIT; SELECT * FROM (SELECT 1 AS x WHERE false --'";
const EVIL_HASH =
  'SELECT 1 # 1 AS x) AS y; COMMIT; BEGIN READ WRITE; DELETE FROM accounts WHERE id = 2; COMMIT; SELECT * FROM (SELECT 1 AS z';

describe('postgres adapter on the real image', { skip: !RUN_DOCKER }, () => {
  const name = 'm7inv-pg';
  let url = '';
  let app: pg.Client;

  before(async () => {
    url = await start(postgres, name, { database: 'shop', user: 'app', password: 'app' });
    // The application's own connection writes the data, as the service would.
    app = new pg.Client({ connectionString: url });
    await app.connect();
    await app.query(
      `CREATE TABLE postings (id bigint PRIMARY KEY, amount numeric(20,4), posted timestamptz, day date, note text)`,
    );
    await app.query(
      `INSERT INTO postings VALUES (${BIG}, 125000.5000, '2026-12-07 23:59:59.999+00', '2026-12-07', 'card 4111111111111111')`,
    );
    await app.query(`INSERT INTO postings SELECT g, 1, now(), current_date, 'x' FROM generate_series(1, 30) g`);
    await app.query(`CREATE TABLE counters (n int); INSERT INTO counters VALUES (0)`);
    await app.query(
      `CREATE FUNCTION bump() RETURNS int LANGUAGE sql AS $$ UPDATE counters SET n = n + 1 RETURNING n $$`,
    );
    await app.query(`CREATE SEQUENCE seq`);
    await app.query(`CREATE TABLE accounts (id int PRIMARY KEY); INSERT INTO accounts VALUES (1), (2), (3)`);
    await app.query(`CREATE TABLE ledger_entries (id int); INSERT INTO ledger_entries VALUES (1)`);
    await app.query(`CREATE SCHEMA ledger; CREATE TABLE entries (id int); INSERT INTO entries VALUES (1)`);
    await app.query(`CREATE TABLE ledger.entries (id int); INSERT INTO ledger.entries VALUES (7), (8)`);
  });

  after(async () => {
    await app?.end().catch(() => undefined);
    docker('rm', '-f', name);
  });

  const count = async (table: string) =>
    Number(((await app.query(`SELECT count(*)::int AS n FROM ${table}`)).rows as Array<{ n: number }>)[0].n);

  it('reads values as text, caps the rows, times out, and cannot write', async () => {
    const adapter = postgresAdapter(url);
    const one = await adapter.violations(`SELECT id, amount, posted, day, note FROM postings WHERE id = ${BIG}`, {
      limit: 20,
      timeoutMs: 5000,
    });
    assert.deepEqual(one.rows, [
      {
        id: BIG,
        amount: '125000.5000',
        posted: '2026-12-07 23:59:59.999+00',
        day: '2026-12-07',
        note: 'card 4111111111111111',
      },
    ]);
    assert.equal(one.truncated, false);

    const many = await adapter.violations('SELECT id FROM postings', { limit: 20, timeoutMs: 5000 });
    assert.equal(many.rows.length, 20);
    assert.equal(many.truncated, true);
    const exactly = await adapter.violations('SELECT id FROM postings WHERE id <= 20', { limit: 20, timeoutMs: 5000 });
    assert.equal(exactly.rows.length, 20);
    assert.equal(exactly.truncated, false);
    const none = await adapter.violations('SELECT id FROM postings WHERE false', { limit: 20, timeoutMs: 5000 });
    assert.deepEqual(none, { rows: [], truncated: false, count: 0 });

    const started = Date.now();
    await assert.rejects(adapter.violations('SELECT pg_sleep(10)', sleepy), /timeout|timed out/i);
    assert.ok(Date.now() - started < 6000, 'the timeout was not enforced in time');

    // Whatever the query is, the database refuses to write in the session.
    await assert.rejects(adapter.violations('SELECT bump()', { limit: 20, timeoutMs: 5000 }), /read-only transaction/);
    await assert.rejects(
      adapter.violations(`SELECT nextval('seq')`, { limit: 20, timeoutMs: 5000 }),
      /read-only transaction/,
    );
    await assert.rejects(
      adapter.violations(`SELECT set_config('transaction_read_only', 'off', true), bump()`, {
        limit: 20,
        timeoutMs: 5000,
      }),
      /read-only|read-write/,
    );
    assert.equal(await count('counters WHERE n <> 0'), 0, 'a write got through the read-only session');
  });

  it('refuses a second command at the server: the payloads that hid a statement from a lexer delete nothing', async () => {
    const adapter = postgresAdapter(url);
    for (const evil of [EVIL_BACKSLASH, EVIL_HASH]) {
      // The load-time check refuses both too (config.test.ts); here the database alone must hold.
      assert.ok(queryProblem(evil), 'the load-time check should refuse the payload');
      await assert.rejects(
        adapter.violations(evil, { limit: 20, timeoutMs: 5000 }),
        /cannot insert multiple commands into a prepared statement/,
        evil,
      );
      assert.equal(await count('accounts'), 3, 'a row was deleted through a smuggled statement');
      assert.equal(await count('ledger_entries'), 1);
    }
  });

  it('sets the session limits and reads strings as the load-time check does', async () => {
    const adapter = postgresAdapter(url);
    const { rows } = await adapter.violations(
      `SELECT current_setting('lock_timeout') AS lock_timeout,
              current_setting('idle_in_transaction_session_timeout') AS idle,
              current_setting('statement_timeout') AS statement,
              current_setting('standard_conforming_strings') AS strings,
              current_setting('transaction_read_only') AS read_only`,
      { limit: 20, timeoutMs: 5000 },
    );
    assert.deepEqual(rows, [{ lock_timeout: '1s', idle: '10s', statement: '5s', strings: 'on', read_only: 'on' }]);
  });

  it('gives up on a lock held elsewhere after one second, not after the query timeout', async () => {
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE accounts IN ACCESS EXCLUSIVE MODE');
      const started = Date.now();
      await assert.rejects(
        postgresAdapter(url).violations('SELECT id FROM accounts', { limit: 20, timeoutMs: 30_000 }),
        /lock timeout|lock_not_available/i,
      );
      const waited = Date.now() - started;
      assert.ok(waited < 5000, `waited ${waited} ms for a lock`);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  });

  it('searches the environment`s db.schema, not public, when it names one', async () => {
    const adapter = postgresAdapter(url);
    const read = (schema?: string) =>
      adapter.violations('SELECT id FROM entries ORDER BY id', { limit: 20, timeoutMs: 5000, schema });
    assert.deepEqual((await read()).rows, [{ id: '1' }]);
    assert.deepEqual((await read('ledger')).rows, [{ id: '7' }, { id: '8' }]);
    assert.deepEqual((await read('ledger, public')).rows, [{ id: '7' }, { id: '8' }]);
    await assert.rejects(read('ledger"; DROP TABLE accounts; --'), /plain schema names/);

    const invariants = parseInvariants(`invariants:
  - id: ENTRIES-ONE
    dependency: db
    description: every entry is violating, to see which table is read
    query: SELECT id FROM entries
`);
    const [inSchema] = await evaluateInvariants(invariants, service(url, { schema: 'ledger' }));
    assert.deepEqual(inSchema.sample, [{ id: '7' }, { id: '8' }]);
    const [inPublic] = await evaluateInvariants(invariants, service(url));
    assert.deepEqual(inPublic.sample, [{ id: '1' }]);
    // A url that carries its own search path would override the adapter's: refused before any connection.
    const [refused] = await evaluateInvariants(invariants, service(`${url}?options=-c%20search_path%3Dpublic`));
    assert.equal(refused.state, 'inconclusive');
    assert.match(refused.error ?? '', /carries options, search_path or currentSchema/);
  });

  it('through the runner: a masked sample in a sealed run, no value and no message in a shared one', async () => {
    const invariants = parseInvariants(`invariants:
  - id: POSTINGS-NO-CARD
    dependency: db
    description: no posting note holds a card number
    query: SELECT id, note FROM postings WHERE note LIKE 'card%'
  - id: POSTINGS-BROKEN
    dependency: db
    description: a query naming a table that does not exist
    query: SELECT * FROM missing_table
  - id: POSTINGS-CAST
    dependency: db
    description: a cast whose error message would quote the data
    query: SELECT id FROM postings WHERE id = ${BIG} AND CAST(note AS int) > 0
  - id: POSTINGS-HOLDS
    dependency: db
    description: no posting has a negative amount
    query: SELECT id FROM postings WHERE amount < 0
`);
    const [violated, broken, cast, holds] = await evaluateInvariants(invariants, service(url));
    assert.equal(violated.state, 'violated');
    assert.equal(violated.sample[0].note, 'card 411111******1111');
    assert.equal(broken.state, 'inconclusive');
    assert.match(broken.error ?? '', /missing_table/);
    assert.ok(!(broken.error ?? '').includes('app:app'));
    assert.match(cast.error ?? '', /invalid input syntax/);
    assert.equal(holds.state, 'holds');

    const shared = await evaluateInvariants(invariants, service(url, { disposable: false }));
    assert.deepEqual(
      shared.map((r) => [r.id, r.state, r.violations, r.sample.length]),
      [
        ['POSTINGS-NO-CARD', 'violated', 1, 0],
        ['POSTINGS-BROKEN', 'inconclusive', 0, 0],
        ['POSTINGS-CAST', 'inconclusive', 0, 0],
        ['POSTINGS-HOLDS', 'holds', 0, 0],
      ],
    );
    assert.equal(shared[1].error, 'SQLSTATE 42P01 (undefined_table)');
    assert.equal(shared[2].error, 'SQLSTATE 22P02 (invalid_text_representation)');
    const text = JSON.stringify(shared);
    assert.ok(!text.includes('4111') && !text.includes('invalid input') && !text.includes('postings'), text);
  });
});

describe('mysql adapter on the real image', { skip: !RUN_DOCKER }, () => {
  it('reads values as text, caps the rows, times out, and cannot write', async () => {
    const name = 'm7inv-mysql';
    try {
      const url = await start(mysql, name, { database: 'shop', user: 'app', password: 'app' });
      const root = await mysqlDriver.createConnection({
        uri: url.replace('app:app', 'root:root'),
        multipleStatements: true,
      });
      await root.query('SET GLOBAL log_bin_trust_function_creators = 1');
      await root.query(`CREATE TABLE postings (id BIGINT PRIMARY KEY, amount DECIMAL(20,4), posted DATETIME(3), day DATE, note TEXT);
        CREATE TABLE counters (n INT);
        INSERT INTO counters VALUES (0);
        INSERT INTO postings VALUES (${BIG}, 125000.5, '2026-12-07 23:59:59.999', '2026-12-07', 'card 4111111111111111');
        INSERT INTO postings (id, amount, posted, day, note) WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 30) SELECT n, 1, now(), curdate(), 'x' FROM s;
        CREATE FUNCTION bump() RETURNS INT MODIFIES SQL DATA BEGIN UPDATE counters SET n = n + 1; RETURN 1; END;`);

      const adapter = mysqlAdapter(url);
      const one = await adapter.violations(`SELECT id, amount, posted, day, note FROM postings WHERE id = ${BIG}`, {
        limit: 20,
        timeoutMs: 5000,
      });
      assert.deepEqual(one.rows, [
        {
          id: BIG,
          amount: '125000.5000',
          posted: '2026-12-07 23:59:59.999',
          day: '2026-12-07',
          note: 'card 4111111111111111',
        },
      ]);

      const many = await adapter.violations('SELECT id FROM postings', { limit: 20, timeoutMs: 5000 });
      assert.equal(many.rows.length, 20);
      assert.equal(many.truncated, true);
      assert.deepEqual(
        await adapter.violations('SELECT id FROM postings WHERE 1 = 0', { limit: 20, timeoutMs: 5000 }),
        { rows: [], truncated: false, count: 0 },
      );

      // A shared run fetches no value: the rows are counted in the database.
      const counted = await adapter.violations('SELECT id, note FROM postings', {
        limit: 20,
        timeoutMs: 5000,
        countOnly: true,
      });
      assert.deepEqual(counted, { rows: [], truncated: true, count: 20 });
      // Lock waits end in a second.
      const { rows: limits } = await adapter.violations(
        'SELECT @@session.innodb_lock_wait_timeout AS innodb, @@session.lock_wait_timeout AS metadata, @@session.max_execution_time AS ms',
        { limit: 20, timeoutMs: 5000 },
      );
      assert.deepEqual(limits, [{ innodb: '1', metadata: '1', ms: '5000' }]);

      const started = Date.now();
      await assert.rejects(adapter.violations('SELECT id FROM postings WHERE SLEEP(5) = 0', sleepy));
      assert.ok(Date.now() - started < 6000, 'the timeout was not enforced in time');

      await assert.rejects(adapter.violations('SELECT bump()', { limit: 20, timeoutMs: 5000 }), /READ ONLY/i);
      const [rows] = await root.query('SELECT n FROM counters');
      assert.equal((rows as Array<{ n: number }>)[0].n, 0, 'a write got through the read-only session');

      // A second statement cannot be smuggled in through the connection string.
      await assert.rejects(
        mysqlAdapter(`${url}?multipleStatements=true`).violations('SELECT 1; UPDATE counters SET n = 9', {
          limit: 20,
          timeoutMs: 5000,
        }),
      );
      const [after] = await root.query('SELECT n FROM counters');
      assert.equal((after as Array<{ n: number }>)[0].n, 0);
      await root.end();
    } finally {
      docker('rm', '-f', name);
    }
  });
});
