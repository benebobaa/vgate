import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { catalogKinds, kindOf } from '../env/catalog/index.ts';
import { splitSetup } from '../env/lifecycle.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { WriteRefused, guardDependency } from '../http/write-guard.ts';
import { parseCatalogDependency } from './catalog-config.ts';
import { ClickHouseDb, formatParamValue, isReadOnlyClickHouseSql, parseClickHouseUrl } from './clickhouse.ts';

const ctx = (options: Record<string, unknown> = {}, envDir?: string): KindContext => ({
  name: 'analytics',
  options,
  internal: { host: 'analytics', ports: { http: 8123, native: 9000 } },
  external: { host: '127.0.0.1', ports: { http: 58123, native: 59000 } },
  envDir,
});

const staging = (allowWrites?: string[]) => ({ name: 'staging', disposable: false, allowWrites });

describe('clickhouse catalog kind', () => {
  const kind = kindOf('clickhouse')!;

  it('is registered with a pinned 25.x LTS image, http + native ports, memory cap and exec health', () => {
    assert.ok(catalogKinds().includes('clickhouse'));
    assert.match(kind.defaultImage, /^clickhouse\/clickhouse-server:25\./);
    assert.doesNotMatch(kind.defaultImage, /:latest$/);
    assert.deepEqual(kind.ports, { http: 8123, native: 9000 });
    assert.ok('exec' in kind.health);
    assert.match(kind.health.exec.join(' '), /clickhouse-client/);

    const c = ctx({ database: 'events', user: 'ingest', password: 'p@ss/word', init: '/abs/init.sql' }, '/tmp/env');
    assert.deepEqual(kind.environment!(c), {
      CLICKHOUSE_DB: 'events',
      CLICKHOUSE_USER: 'ingest',
      CLICKHOUSE_PASSWORD: 'p@ss/word',
    });
    assert.ok(kind.files!(c)['vgate-memory.xml'].includes('max_server_memory_usage'));
    assert.deepEqual(kind.mounts!(c), {
      '/tmp/env/analytics/vgate-memory.xml': '/etc/clickhouse-server/config.d/vgate-memory.xml',
      '/abs/init.sql': '/vgate/init/init.sql',
    });
    // The first setup command is a readiness query; init runs after it, inside the configured database, and the
    // password never reaches argv. Health and setup talk to the container's own address, not the loopback.
    const setup = kind.setup!(c);
    assert.equal(setup.length, 2);
    assert.match(setup[0].join(' '), /H=\$\(hostname -i\); H=\$\{H%% \*\};.*--host "\$H".*--query "SELECT 1"/);
    assert.match(
      setup[1].join(' '),
      /--host "\$H" .*--database "\$CLICKHOUSE_DB" --multiquery --queries-file '\/vgate\/init\/init.sql'/,
    );
    assert.match(kind.health.exec.join(' '), /--host "\$H"/);
    assert.doesNotMatch(kind.health.exec.join(' '), /127\.0\.0\.1|localhost/);
    assert.doesNotMatch(setup.flat().join(' '), /p@ss/);
    // With `migrate:` only the readiness query runs before the migrations; the init runs after them.
    const split = splitSetup(setup, true);
    assert.deepEqual(split.before, [setup[0]]);
    assert.deepEqual(split.after, [setup[1]]);
    // Without an init the readiness query is still the (only) setup command, so `migrate:` has something to wait on.
    assert.equal(kind.setup!(ctx({}, '/tmp/env')).length, 1);
    assert.match(kind.setup!(ctx({}, '/tmp/env'))[0].join(' '), /--query "SELECT 1"/);
    assert.deepEqual(kind.exports(c.external, c), {
      url: 'http://ingest:p%40ss%2Fword@127.0.0.1:58123/events',
      httpUrl: 'http://ingest:p%40ss%2Fword@127.0.0.1:58123/events',
      host: '127.0.0.1',
      port: '58123',
      httpPort: '58123',
      nativePort: '59000',
      user: 'ingest',
      password: 'p@ss/word',
      database: 'events',
    });
    assert.throws(() => kind.environment!(ctx({ unknownOpt: 1 })), /unknown option\(s\) unknownOpt/);
  });

  it('validates database and user as identifiers (they end up in shell commands and the URL path)', () => {
    for (const bad of ['a b', 'x"; rm -rf /', 'db-name', '1db', 'a/b', 'a$(id)']) {
      assert.throws(() => kind.environment!(ctx({ database: bad })), /database must be an identifier/, bad);
      assert.throws(() => kind.environment!(ctx({ user: bad })), /user must be an identifier/, bad);
    }
    assert.doesNotThrow(() => kind.environment!(ctx({ database: '_events2', user: 'Ingest_1' })));
    // The password may be anything: it travels in the environment, never in a command.
    assert.doesNotThrow(() => kind.environment!(ctx({ password: 'a b"c$(d)' })));
  });

  it('refuses to mount without an environment directory (like ibmmq)', () => {
    assert.throws(() => kind.mounts!(ctx({})), /envDir is required/);
  });

  it('quotes the init file name as one shell word, whatever it contains', () => {
    const c = ctx({ init: '/abs/it\'s $(x) "y".sql' }, '/tmp/env');
    const command = kind.setup!(c)[1][2];
    assert.match(command, /--queries-file '\/vgate\/init\/it'\\''s \$\(x\) "y"\.sql'$/);
  });

  it('parses clickhouse test-side config and refuses unknown fields', () => {
    assert.deepEqual(
      parseCatalogDependency('clickhouse', { kind: 'clickhouse', url: 'http://app:app@127.0.0.1:8123/events' }, 'a'),
      { kind: 'clickhouse', url: 'http://app:app@127.0.0.1:8123/events' },
    );
    assert.throws(
      () => parseCatalogDependency('clickhouse', { kind: 'clickhouse', url: 'tcp://127.0.0.1:9000' }, 'a'),
      /http or https/,
    );
    assert.throws(
      () => parseCatalogDependency('clickhouse', { kind: 'clickhouse', url: 'http://127.0.0.1:8123', nope: 1 }, 'a'),
      /unknown field\(s\) nope/,
    );
  });
});

describe('ClickHouseDb against a fake HTTP server', () => {
  let baseUrl = '';
  let requests: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];
  let handler: (req: IncomingMessage, body: string, res: ServerResponse) => void;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ url: req.url ?? '/', headers: req.headers, body });
      handler(req, body, res);
    });
  });

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://ingest:p%40ss@127.0.0.1:${addr.port}/events`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends auth headers, JSON quoting settings, server-side params, and readonly=1 when readOnly', async () => {
    requests = [];
    handler = (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: '9007199254740993', amount: '125000.50', created_at: '2026-12-31 23:59:59' }],
        }),
      );
    };
    const db = ClickHouseDb.connect(baseUrl, { readOnly: true, guard: guardDependency(staging(), 'analytics') });
    const row = await db.one('SELECT id, amount, created_at FROM sales WHERE id = {id:Int64}', {
      id: '9007199254740993',
    });
    assert.deepEqual(row, {
      id: '9007199254740993',
      amount: '125000.50',
      created_at: '2026-12-31 23:59:59',
    });
    assert.equal(requests.length, 1);
    const reqUrl = new URL(requests[0].url, 'http://127.0.0.1');
    assert.equal(reqUrl.searchParams.get('database'), 'events');
    assert.equal(reqUrl.searchParams.get('default_format'), 'JSON');
    assert.equal(reqUrl.searchParams.get('wait_end_of_query'), '1');
    assert.equal(reqUrl.searchParams.get('output_format_json_quote_denormals'), '1');
    assert.equal(reqUrl.searchParams.get('output_format_json_quote_64bit_integers'), '1');
    assert.equal(reqUrl.searchParams.get('output_format_json_quote_decimals'), '1');
    assert.equal(reqUrl.searchParams.get('output_format_decimal_trailing_zeros'), '1');
    assert.equal(reqUrl.searchParams.get('readonly'), '1');
    assert.equal(reqUrl.searchParams.get('param_id'), '9007199254740993');
    assert.equal(requests[0].headers['x-clickhouse-user'], 'ingest');
    assert.equal(requests[0].headers['x-clickhouse-key'], 'p@ss');
    // No FORMAT is appended: the format comes from the URL.
    assert.doesNotMatch(requests[0].body, /FORMAT/i);

    // Client-side write guard blocks before hitting HTTP.
    await assert.rejects(db.rows('INSERT INTO sales VALUES (1)'), WriteRefused);
    assert.equal(requests.length, 1);
    await db.close();
  });

  it('polls with expect() until rows arrive and names the query on timeout', async () => {
    let attempts = 0;
    handler = (_req, _body, res) => {
      attempts += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: attempts >= 3 ? [{ id: '1' }] : [] }));
    };
    const db = ClickHouseDb.connect(baseUrl);
    const rows = await db.expect(
      'SELECT id FROM sales WHERE id = {id:String}',
      { id: '1' },
      { timeoutMs: 2_000, intervalMs: 20 },
    );
    assert.deepEqual(rows, [{ id: '1' }]);
    assert.equal(attempts, 3);

    handler = (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    };
    await assert.rejects(
      db.expect('SELECT id FROM sales WHERE id = {id:String}', { id: 'missing' }, { timeoutMs: 60, intervalMs: 15 }),
      /No ClickHouse rows for "SELECT id FROM sales WHERE id = \{id:String\}" after 60 ms/,
    );
    await db.expectNone(
      'SELECT id FROM sales WHERE id = {id:String}',
      { id: 'missing' },
      { withinMs: 50, intervalMs: 15 },
    );
  });

  it('sends a write in a read-only session as it is, so the server answers with its own refusal', async () => {
    requests = [];
    handler = (_req, _body, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('Code: 164. DB::Exception: events: Cannot execute query in readonly mode. (READONLY)');
    };
    const db = ClickHouseDb.connect(baseUrl, { readOnly: true });
    await assert.rejects(db.rows("INSERT INTO sales VALUES (1, 'x')"), /Cannot execute query in readonly mode/);
    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0].url, 'http://127.0.0.1').searchParams.get('readonly'), '1');
    assert.equal(requests[0].body, "INSERT INTO sales VALUES (1, 'x')");
  });

  it('reads the answer of a SELECT that merely looks like a write (replace(, merge()) instead of returning []', async () => {
    for (const sql of [
      "SELECT replace('abc', 'b', 'x') AS v",
      "SELECT * FROM merge('events', '^t') ORDER BY id",
      "SELECT REPLACE ('abc', 'b', 'x') AS v",
    ]) {
      requests = [];
      handler = (_req, _body, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ v: 'axc' }] }));
      };
      const guarded = ClickHouseDb.connect(baseUrl, { guard: guardDependency(staging(), 'analytics') });
      assert.deepEqual(await guarded.rows(sql), [{ v: 'axc' }], sql);
      assert.equal(requests.length, 1);
    }
    assert.equal(isReadOnlyClickHouseSql("SELECT replace('a', 'b', 'c')"), true);
    assert.equal(isReadOnlyClickHouseSql("SELECT * FROM merge(currentDatabase(), '^t')"), true);
    // A real write is still a write (and `REPLACE INTO` is not blanked: it has no parenthesis straight after).
    assert.equal(isReadOnlyClickHouseSql("INSERT INTO t VALUES ('replace(')"), false);
    assert.equal(isReadOnlyClickHouseSql('REPLACE INTO t VALUES (1)'), false);
  });

  it('never returns [] for a body it could not read', async () => {
    const respond = (body: string, status = 200) => {
      handler = (_req, _body, res) => {
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.end(body);
      };
    };
    const db = ClickHouseDb.connect(baseUrl);
    respond('1\t2\n');
    await assert.rejects(db.rows('SELECT 1, 2'), /not JSON/);
    respond('[1,2]');
    await assert.rejects(db.rows('SELECT 1'), /without a data array/);
    respond('{"meta":[]}');
    await assert.rejects(db.rows('SELECT 1'), /without a data array/);
    respond('null');
    await assert.rejects(db.rows('SELECT 1'), /not a JSON object/);
    // An INSERT or DDL answers with an empty body: that is the one case that is [].
    respond('');
    assert.deepEqual(await db.rows('CREATE TABLE t (x Int8) ENGINE = Memory'), []);
  });

  it('throws when a 200 answer carries an exception, and sends wait_end_of_query so errors are not truncations', async () => {
    requests = [];
    handler = (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ exception: 'Code: 395. DB::Exception: boom (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)' }));
    };
    const db = ClickHouseDb.connect(baseUrl);
    await assert.rejects(db.rows('SELECT throwIf(1)'), /ClickHouse query failed: Code: 395/);
    assert.equal(new URL(requests[0].url, 'http://127.0.0.1').searchParams.get('wait_end_of_query'), '1');
  });

  it('keeps NaN and Inf distinguishable from NULL (quoted denormals)', async () => {
    handler = (_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ a: 'nan', b: 'inf', c: null }] }));
    };
    const db = ClickHouseDb.connect(baseUrl);
    assert.deepEqual(await db.one('SELECT nan AS a, inf AS b, NULL AS c'), { a: 'nan', b: 'inf', c: null });
  });

  it('formats parameter values so ClickHouse reads back the same value', () => {
    assert.equal(formatParamValue('a\\b\tc\nd'), 'a\\\\b\\tc\\nd');
    assert.equal(formatParamValue("it's"), "it's");
    assert.equal(formatParamValue(null), '\\N');
    assert.equal(formatParamValue(true), '1');
    assert.equal(formatParamValue(9007199254740993n), '9007199254740993');
    assert.equal(formatParamValue(new Date(Date.UTC(2026, 11, 31, 23, 59, 59))), '2026-12-31 23:59:59');
    assert.equal(formatParamValue(new Date(Date.UTC(2026, 11, 31, 23, 59, 59, 5))), '2026-12-31 23:59:59.005');
    assert.equal(formatParamValue([1, 2]), '[1,2]');
    // Array(String): quoted elements, a quote or backslash inside one escaped.
    assert.equal(formatParamValue(["a'b", 'c\\d']), "['a\\'b','c\\\\d']");
  });

  it('rejects bad URLs and parameter names without leaking secrets', async () => {
    assert.throws(
      () => parseClickHouseUrl('not-a-url-secret999'),
      (err: unknown) => {
        assert.doesNotMatch((err as Error).message, /secret999/);
        return true;
      },
    );
    const db = ClickHouseDb.connect(baseUrl);
    await assert.rejects(db.rows('SELECT 1', { 'bad-name': 1 }), /invalid parameter name/);
  });
});
