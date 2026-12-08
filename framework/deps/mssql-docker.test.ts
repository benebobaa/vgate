/**
 * Microsoft SQL Server against the real mcr.microsoft.com/mssql/server image (platform linux/amd64, emulated on
 * arm64). Skipped unless VGATE_DOCKER_TESTS=1; container `m7db-mssql` is removed in `finally`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Connection, Request } from 'tedious';
import { mssql } from '../env/catalog/mssql.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { WriteRefused, guardDependency } from '../http/write-guard.ts';
import { MsSqlDb, parseMsSqlUrl } from './mssql.ts';
import { mssqlRunner } from './mssql-runner.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const CONTAINER = 'm7db-mssql';

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

async function until(what: string, seconds: number, probe: () => boolean): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function plainInsert(url: string): Promise<void> {
  const cfg = parseMsSqlUrl(url);
  const conn = await new Promise<Connection>((resolve, reject) => {
    const c = new Connection({
      server: cfg.server,
      authentication: { type: 'default', options: { userName: cfg.userName, password: cfg.password } },
      options: {
        port: cfg.port,
        database: cfg.database,
        encrypt: cfg.encrypt,
        trustServerCertificate: cfg.trustServerCertificate,
        useUTC: true,
      },
    });
    c.once('connect', (err: Error | undefined) => (err ? reject(new Error(err.message)) : resolve(c)));
    c.connect();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const req = new Request(
        `INSERT INTO shop_ledger (id, customer, amount, booked_date, booked_at, booked_ms, legacy_at, small_at, clock, stamped, wide, price, half)
         VALUES (9007199254740993, N'fictional-account-ada', 125000.50, '2026-12-31', '2026-12-31 23:59:59',
           '2026-12-31 23:59:59.999', '2026-12-31 23:59:59.997', '2026-12-31 23:59:00', '23:59:59.999',
           '2026-12-31 23:59:59.999 +07:00', 12345678901234567.0123456789, 99.5, 0.5)`,
        (err) => (err ? reject(new Error(err.message)) : resolve()),
      );
      conn.execSql(req);
    });
  } finally {
    await new Promise<void>((resolve) => {
      conn.once('end', () => resolve());
      conn.close();
    });
  }
}

describe('mssql on the real image', { skip: !RUN_DOCKER }, () => {
  it('boots via the kind definition, creates DB/login/init, preserves types and refuses/rolls back writes in read-only', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'vgate-m7db-mssql-'));
    const initFile = join(tmp, 'init.sql');
    writeFileSync(
      initFile,
      `CREATE TABLE shop_ledger (
        id BIGINT PRIMARY KEY,
        customer NVARCHAR(64) NOT NULL,
        amount DECIMAL(18, 2) NOT NULL,
        booked_date DATE NOT NULL,
        booked_at DATETIME2(0) NOT NULL,
        booked_ms DATETIME2(3) NOT NULL,
        legacy_at DATETIME NOT NULL,
        small_at SMALLDATETIME NOT NULL,
        clock TIME(3) NOT NULL,
        stamped DATETIMEOFFSET(3) NOT NULL,
        wide DECIMAL(38, 10) NOT NULL,
        price MONEY NOT NULL,
        half DECIMAL(38, 18) NOT NULL
      );`,
    );
    const ctx: KindContext = {
      name: CONTAINER,
      options: {
        acceptLicense: true,
        database: 'shop_ledger',
        user: 'shop_app',
        password: 'Shop#2026!User',
        init: initFile,
      },
      internal: { host: CONTAINER, ports: { main: 1433 } },
      external: { host: '127.0.0.1', ports: { main: 0 } },
    };
    docker('rm', '-f', CONTAINER);
    let db: MsSqlDb | undefined;
    let roDb: MsSqlDb | undefined;
    try {
      const env = Object.entries(mssql.environment!(ctx)).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      const mounts = Object.entries(mssql.mounts!(ctx)).flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]);
      const startedAt = Date.now();
      const run = docker(
        'run',
        '-d',
        '--name',
        CONTAINER,
        '--platform',
        mssql.platform!,
        '-p',
        '127.0.0.1:0:1433',
        ...env,
        ...mounts,
        mssql.defaultImage,
      );
      assert.equal(run.status, 0, run.stderr);
      const port = Number(docker('port', CONTAINER, '1433/tcp').stdout.trim().split('\n')[0].split(':').pop());
      assert.ok(port > 0);

      const { exec } = mssql.health as { exec: string[] };
      await until(
        'mssql health check',
        mssql.healthTimeout ?? 180,
        () => docker('exec', CONTAINER, ...exec).status === 0,
      );
      console.log(`[m7db-mssql] healthy in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

      for (const cmd of mssql.setup!(ctx)) {
        const res = docker('exec', CONTAINER, ...cmd);
        assert.equal(res.status, 0, `setup failed: ${res.stdout}\n${res.stderr}`);
      }

      // A broken init file must fail the setup (sqlcmd -b), never half-build a schema silently.
      docker(
        'exec',
        '-u',
        'root',
        CONTAINER,
        'sh',
        '-c',
        "mkdir -p /vgate/init && printf 'CREATE TABLE broken (' > /vgate/init/bad.sql",
      );
      const badSetup = mssql.setup!({ ...ctx, options: { ...ctx.options, init: join(tmp, 'bad.sql') } });
      assert.notEqual(docker('exec', CONTAINER, ...badSetup[1]).status, 0, 'a SQL error in init fails setup');

      ctx.external.ports.main = port;
      const exported = mssql.exports(ctx.external, ctx);

      // Write as an app would through a second plain tedious connection.
      await plainInsert(exported.url);

      // Read back through MsSqlDb with both positional and named params.
      db = MsSqlDb.connect(exported.url);
      const row = await db.one(
        'SELECT id, customer, amount, booked_date, booked_at, booked_ms, legacy_at, small_at, clock, stamped, price FROM shop_ledger WHERE id = ?',
        ['9007199254740993'],
      );
      assert.deepEqual(row, {
        id: '9007199254740993',
        customer: 'fictional-account-ada',
        amount: '125000.50',
        booked_date: '2026-12-31',
        booked_at: '2026-12-31 23:59:59',
        booked_ms: '2026-12-31 23:59:59.999',
        legacy_at: '2026-12-31 23:59:59.997',
        small_at: '2026-12-31 23:59:00',
        clock: '23:59:59.999',
        // The stored +07:00 offset is normalised: the instant, in UTC.
        stamped: '2026-12-31 16:59:59.999 +00:00',
        price: '99.5000',
      });
      // DECIMAL(38,18) holding 0.5 is exact: the digits are counted without the scale padding.
      assert.equal((await db.one('SELECT half FROM shop_ledger')).half, '0.500000000000000000');
      // A decimal the driver cannot read exactly is an error, never a rounded number; CAST reads it exactly.
      await assert.rejects(db.rows('SELECT wide FROM shop_ledger'), /column wide .*more than 15 significant digits/);
      assert.equal(
        (await db.one('SELECT CAST(wide AS VARCHAR(40)) AS wide FROM shop_ledger')).wide,
        '12345678901234567.0123456789',
      );
      assert.equal(
        await db.count('SELECT id FROM shop_ledger WHERE customer = @customer', { customer: 'fictional-account-ada' }),
        1,
      );

      // Read-only refusal on shared environment (client-side guard + rolled-back transaction).
      assert.equal((await db.one('SELECT @@TRANCOUNT AS tc')).tc, 0);
      roDb = MsSqlDb.connect(exported.url, {
        readOnly: true,
        guard: guardDependency({ name: 'staging', disposable: false }, 'ledger'),
      });
      await assert.rejects(roDb.rows('DELETE FROM shop_ledger WHERE id = 9007199254740993'), WriteRefused);
      // Without a guard the helper still refuses anything but one SELECT, T-SQL's second statement without a ';' included.
      const roNoGuard = MsSqlDb.connect(exported.url, { readOnly: true });
      await assert.rejects(roNoGuard.rows('DELETE FROM shop_ledger'), /only a single SELECT runs in read-only mode/);
      await assert.rejects(roNoGuard.rows('SELECT 1 DROP TABLE shop_ledger'), /read-only mode/);
      await assert.rejects(roNoGuard.rows('SELECT * INTO shop_copy FROM shop_ledger'), /read-only mode/);
      await assert.rejects(roNoGuard.rows('SELECT 1 COMMIT'), /read-only mode/);
      await assert.rejects(roNoGuard.rows('SELECT NEXT VALUE FOR dbo.shop_seq'), /read-only mode/);
      await roNoGuard.close();
      assert.equal(await db.count('SELECT id FROM shop_ledger'), 1);
      // The rollback holds on its own, whatever the client-side check lets through: a write run through the
      // read-only runner is rolled back, a table created in it is gone again.
      const rollbackOnly = mssqlRunner(exported.url);
      try {
        await rollbackOnly.execute('DELETE FROM shop_ledger; CREATE TABLE shop_scratch (id INT)', {}, true);
      } finally {
        await rollbackOnly.close();
      }
      assert.equal(await db.count('SELECT id FROM shop_ledger'), 1);
      assert.equal((await db.one("SELECT COUNT(*) AS n FROM sys.tables WHERE name = 'shop_scratch'")).n, 0);
      // Proves MsSqlDb wraps every read-only query in an explicit transaction (which it rolls back in finally).
      assert.equal((await roDb.one('SELECT @@TRANCOUNT AS tc')).tc, 1);
      assert.equal(
        (await roDb.one('SELECT id FROM shop_ledger WHERE id = @id', { id: '9007199254740993' })).id,
        '9007199254740993',
      );
      if (process.env.VGATE_BUN_PROBE) {
        const probe = spawnSync(
          process.env.VGATE_BUN_PROBE,
          ['mssql', exported.url, 'SELECT id, amount FROM shop_ledger'],
          {
            encoding: 'utf8',
          },
        );
        assert.equal(probe.status, 0, probe.stderr);
        console.log(`[bun-probe mssql] ${probe.stdout.trim()}`);
      }
    } finally {
      await roDb?.close();
      await db?.close();
      docker('rm', '-f', CONTAINER);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
