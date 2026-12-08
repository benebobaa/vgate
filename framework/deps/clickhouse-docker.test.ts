/**
 * ClickHouse against the real clickhouse/clickhouse-server:25.8.24.21-alpine image. Skipped unless
 * VGATE_DOCKER_TESTS=1; container `m7db-clickhouse` is removed in `finally`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { clickhouse } from '../env/catalog/clickhouse.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { WriteRefused, guardDependency } from '../http/write-guard.ts';
import { ClickHouseDb } from './clickhouse.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const CONTAINER = 'm7db-clickhouse';

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

async function until(what: string, seconds: number, probe: () => boolean): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

describe('clickhouse on the real image', { skip: !RUN_DOCKER }, () => {
  it('boots via the kind definition, runs init.sql, preserves types, polls async inserts and enforces readonly=1', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'vgate-m7db-clickhouse-'));
    const initFile = join(tmp, 'init.sql');
    // Two statements on purpose: the kind runs the file with --multiquery.
    writeFileSync(
      initFile,
      `CREATE TABLE shop_sales (
        id Int64,
        customer String,
        amount Decimal(18, 2),
        created_at DateTime('UTC'),
        sold_at DateTime64(3, 'UTC'),
        tags Array(String)
      ) ENGINE = MergeTree() ORDER BY id;
      CREATE TABLE shop_refunds (id Int64, amount Decimal(18, 2)) ENGINE = MergeTree() ORDER BY id;`,
    );
    const ctx: KindContext = {
      name: CONTAINER,
      options: { database: 'analytics', user: 'ingest', password: 'ch_dev_password', init: initFile },
      internal: { host: CONTAINER, ports: { http: 8123, native: 9000 } },
      external: { host: '127.0.0.1', ports: { http: 0, native: 0 } },
      envDir: tmp,
    };
    const kindDir = join(tmp, CONTAINER);
    mkdirSync(kindDir, { recursive: true });
    for (const [rel, contents] of Object.entries(clickhouse.files!(ctx))) {
      writeFileSync(join(kindDir, rel), contents);
    }

    docker('rm', '-f', CONTAINER);
    let db: ClickHouseDb | undefined;
    try {
      const env = Object.entries(clickhouse.environment!(ctx)).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      const mounts = Object.entries(clickhouse.mounts!(ctx)).flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]);
      const startedAt = Date.now();
      const run = docker(
        'run',
        '-d',
        '--name',
        CONTAINER,
        '-p',
        '127.0.0.1:0:8123',
        '-p',
        '127.0.0.1:0:9000',
        ...env,
        ...mounts,
        clickhouse.defaultImage,
      );
      assert.equal(run.status, 0, run.stderr);
      const httpPort = Number(docker('port', CONTAINER, '8123/tcp').stdout.trim().split('\n')[0].split(':').pop());
      const nativePort = Number(docker('port', CONTAINER, '9000/tcp').stdout.trim().split('\n')[0].split(':').pop());
      assert.ok(httpPort > 0 && nativePort > 0);

      const { exec } = clickhouse.health as { exec: string[] };
      await until(
        'clickhouse health check',
        clickhouse.healthTimeout ?? 90,
        () => docker('exec', CONTAINER, ...exec).status === 0,
      );
      console.log(`[m7db-clickhouse] healthy in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

      for (const cmd of clickhouse.setup!(ctx)) {
        const res = docker('exec', CONTAINER, ...cmd);
        assert.equal(res.status, 0, `setup failed: ${res.stdout}\n${res.stderr}`);
      }
      // A broken init file must fail the setup (no false pass on a half-built schema).
      docker('exec', CONTAINER, 'sh', '-c', "printf 'CREATE TABLE broken (' > /vgate/init/bad.sql");
      const badSetup = clickhouse.setup!({ ...ctx, options: { ...ctx.options, init: join(tmp, 'bad.sql') } });
      assert.equal(badSetup.length, 2, 'readiness query first, init second');
      assert.notEqual(docker('exec', CONTAINER, ...badSetup[1]).status, 0, 'a SQL error in init fails setup');

      ctx.external.ports.http = httpPort;
      ctx.external.ports.native = nativePort;
      const exported = clickhouse.exports(ctx.external, ctx);

      // Write as an app would: plain HTTP POST inserts, not through ClickHouseDb.
      const post = async (query: string, body?: string) => {
        const res = await fetch(
          `http://127.0.0.1:${httpPort}/?database=${encodeURIComponent(exported.database)}&query=${encodeURIComponent(query)}`,
          {
            method: 'POST',
            headers: { 'X-ClickHouse-User': exported.user, 'X-ClickHouse-Key': exported.password },
            body,
          },
        );
        assert.equal(res.status, 200, await res.text());
      };
      await post(
        'INSERT INTO shop_sales (id, customer, amount, created_at, sold_at, tags) FORMAT JSONEachRow',
        JSON.stringify({
          id: '9007199254740993',
          customer: 'fictional-buyer',
          amount: '125000.50',
          created_at: '2026-12-31 23:59:59',
          sold_at: '2026-12-31 23:59:59.999',
          tags: ['a\\b', 'c'],
        }) +
          '\n' +
          JSON.stringify({
            id: 2,
            customer: "O'Hara\\x\ttab\nline",
            amount: '0.05',
            created_at: '2026-01-01 00:00:00',
            sold_at: '2026-01-01 00:00:00.001',
            tags: ["it's", 'z'],
          }),
      );

      // Read back through ClickHouseDb with server-side parameters.
      db = ClickHouseDb.connect(exported.url);
      const row = await db.one(
        'SELECT id, customer, amount, created_at, sold_at, tags FROM shop_sales WHERE id = {id:Int64}',
        { id: '9007199254740993' },
      );
      assert.equal(row.id, '9007199254740993');
      assert.equal(typeof row.id, 'string');
      assert.equal(row.customer, 'fictional-buyer');
      assert.equal(row.amount, '125000.50');
      assert.equal(typeof row.amount, 'string');
      assert.equal(row.created_at, '2026-12-31 23:59:59');
      assert.equal(row.sold_at, '2026-12-31 23:59:59.999');
      assert.deepEqual(row.tags, ['a\\b', 'c']);
      assert.equal(
        await db.count('SELECT id FROM shop_sales WHERE customer = {c:String}', { c: 'fictional-buyer' }),
        1,
      );
      // Strings with a backslash, quote, tab and newline reach the server unchanged (an unescaped parameter would not match).
      const odd = await db.one('SELECT id, amount FROM shop_sales WHERE customer = {c:String}', {
        c: "O'Hara\\x\ttab\nline",
      });
      assert.deepEqual(odd, { id: '2', amount: '0.05' });
      assert.equal(
        await db.count('SELECT id FROM shop_sales WHERE hasAny(tags, {t:Array(String)})', { t: ["it's", 'nothing'] }),
        1,
      );
      assert.equal(
        await db.count('SELECT id FROM shop_sales WHERE hasAny(tags, {t:Array(String)})', { t: ['a\\b'] }),
        1,
      );
      assert.equal(
        await db.count('SELECT id FROM shop_sales WHERE created_at = {d:DateTime}', {
          d: new Date('2026-12-31T23:59:59Z'),
        }),
        1,
      );
      // The database is `analytics`, so init ran in it and the second statement of the file ran too.
      assert.equal((await db.one('SELECT count() AS n FROM shop_refunds')).n, '0');

      // Asynchronous insert polled with expect().
      const asyncWrite = new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          fetch(
            `http://127.0.0.1:${httpPort}/?database=${encodeURIComponent(exported.database)}&async_insert=1&wait_for_async_insert=1`,
            {
              method: 'POST',
              headers: { 'X-ClickHouse-User': exported.user, 'X-ClickHouse-Key': exported.password },
              body: "INSERT INTO shop_sales (id, customer, amount, created_at) VALUES (9007199254740994, 'fictional-async', 42.10, '2026-12-31 23:59:59')",
            },
          )
            .then((r) => (r.ok ? resolve() : reject(new Error(`async insert failed: ${r.status}`))))
            .catch(reject);
        }, 300);
      });
      const waited = await db.expect(
        'SELECT id, amount FROM shop_sales WHERE customer = {c:String}',
        { c: 'fictional-async' },
        { timeoutMs: 10_000, intervalMs: 150 },
      );
      await asyncWrite;
      assert.equal(waited[0].id, '9007199254740994');
      assert.equal(waited[0].amount, '42.10');

      await db.expectNone('SELECT id FROM shop_sales WHERE customer = {c:String}', { c: 'nobody' }, { withinMs: 300 });

      // A SELECT that merely contains replace( or merge( is read, not mistaken for a write and answered with [].
      assert.deepEqual(await db.rows("SELECT replace('abc', 'b', 'x') AS v"), [{ v: 'axc' }]);
      assert.deepEqual(
        await db.rows(
          `SELECT count() AS n FROM merge('${exported.database}', '^shop_sales$') WHERE customer = {c:String}`,
          { c: 'fictional-buyer' },
        ),
        [{ n: '1' }],
      );
      // NaN and Inf are distinguishable from NULL.
      assert.deepEqual(await db.one('SELECT nan AS a, inf AS b, -inf AS c, NULL AS d'), {
        a: 'nan',
        b: 'inf',
        c: '-inf',
        d: null,
      });
      // A server error is an error (wait_end_of_query makes it an HTTP error, never a truncated 200).
      await assert.rejects(db.rows('SELECT throwIf(number = 3) FROM numbers(10)'), /Code: 395/);

      // Client-side guard refusal on a shared environment.
      const roGuarded = ClickHouseDb.connect(exported.url, {
        readOnly: true,
        guard: guardDependency({ name: 'staging', disposable: false }, 'analytics'),
      });
      await assert.rejects(
        roGuarded.rows("INSERT INTO shop_sales VALUES (1, 'x', 1.00, '2026-01-01 00:00:00')"),
        WriteRefused,
      );

      // Prove ClickHouse's server-side readonly=1 itself rejects writes even without a client guard.
      const roServerOnly = ClickHouseDb.connect(exported.url, { readOnly: true });
      await assert.rejects(
        roServerOnly.rows(
          "INSERT INTO shop_sales VALUES (1, 'x', 1.00, '2026-01-01 00:00:00', '2026-01-01 00:00:00', [])",
        ),
        /readonly mode/i,
      );
      await assert.rejects(roServerOnly.rows('DROP TABLE shop_sales'), /readonly mode/i);
      await assert.rejects(roServerOnly.rows('SET readonly = 0'), /readonly/i);
      // Reads, with parameters, still work in the read-only session, and nothing was written or dropped.
      assert.equal(
        (await roServerOnly.one('SELECT count() AS n FROM shop_sales WHERE id = {id:Int64}', { id: 2 })).n,
        '1',
      );
      assert.equal((await db.one('SELECT count() AS n FROM shop_sales')).n, '3');
      if (process.env.VGATE_BUN_PROBE) {
        // The standalone binary (bun build --compile) must carry the helper: run a compiled probe against this container.
        const probe = spawnSync(
          process.env.VGATE_BUN_PROBE,
          ['clickhouse', exported.url, 'SELECT id, amount, sold_at FROM shop_sales WHERE id = 2'],
          { encoding: 'utf8' },
        );
        assert.equal(probe.status, 0, probe.stderr);
        console.log(`[bun-probe clickhouse] ${probe.stdout.trim()}`);
      }
    } finally {
      await db?.close();
      docker('rm', '-f', CONTAINER);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
