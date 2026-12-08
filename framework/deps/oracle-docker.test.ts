/**
 * Oracle Database Free against the real gvenzl/oracle-free:23.26.3-slim-faststart image (native arm64/amd64).
 * Skipped unless VGATE_DOCKER_TESTS=1; container `m7db-oracle` is removed in `finally`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import oracledb from 'oracledb';
import { oracle } from '../env/catalog/oracle.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { WriteRefused, guardDependency } from '../http/write-guard.ts';
import { OracleDb, ThinOracleRunner, parseOracleUrl } from './oracle.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const CONTAINER = 'm7db-oracle';

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

async function until(what: string, seconds: number, probe: () => boolean): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

describe('oracle on the real image', { skip: !RUN_DOCKER }, () => {
  it('boots via the kind definition, runs init.sql, preserves NUMBER/DATE/TIMESTAMP as strings and enforces SET TRANSACTION READ ONLY', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'vgate-m7db-oracle-'));
    const initFile = join(tmp, 'init.sql');
    writeFileSync(
      initFile,
      `CREATE TABLE shop_accounts (
        id NUMBER(20, 0) PRIMARY KEY,
        holder VARCHAR2(64) NOT NULL,
        balance NUMBER(18, 2) NOT NULL,
        opened_on DATE NOT NULL,
        updated_at TIMESTAMP(3) NOT NULL,
        micro TIMESTAMP(6) NOT NULL,
        zoned TIMESTAMP(3) WITH TIME ZONE,
        local_ts TIMESTAMP(6) WITH LOCAL TIME ZONE
      );`,
    );
    const ctx: KindContext = {
      name: CONTAINER,
      options: { user: 'bank_app', password: 'bank_dev_password', init: initFile },
      internal: { host: CONTAINER, ports: { main: 1521 } },
      external: { host: '127.0.0.1', ports: { main: 0 } },
    };
    docker('rm', '-f', CONTAINER);
    let db: OracleDb | undefined;
    let roDb: OracleDb | undefined;
    try {
      const env = Object.entries(oracle.environment!(ctx)).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      const mounts = Object.entries(oracle.mounts!(ctx)).flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]);
      const startedAt = Date.now();
      const run = docker(
        'run',
        '-d',
        '--name',
        CONTAINER,
        '-p',
        '127.0.0.1:0:1521',
        ...env,
        ...mounts,
        oracle.defaultImage,
      );
      assert.equal(run.status, 0, run.stderr);
      const port = Number(docker('port', CONTAINER, '1521/tcp').stdout.trim().split('\n')[0].split(':').pop());
      assert.ok(port > 0);

      const { exec } = oracle.health as { exec: string[] };
      await until(
        'oracle health check',
        oracle.healthTimeout ?? 180,
        () => docker('exec', CONTAINER, ...exec).status === 0,
      );
      console.log(`[m7db-oracle] healthy in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

      for (const cmd of oracle.setup!(ctx)) {
        const res = docker('exec', CONTAINER, ...cmd);
        assert.equal(res.status, 0, `setup failed: ${res.stdout}\n${res.stderr}`);
      }

      // A broken init file must fail the setup (no false pass on a half-built schema).
      docker('exec', '-u', 'root', CONTAINER, 'sh', '-c', "printf 'CREATE TABLE broken (\\n' > /vgate/init/bad.sql");
      const badSetup = oracle.setup!({ ...ctx, options: { ...ctx.options, init: join(tmp, 'bad.sql') } });
      assert.equal(badSetup.length, 2, 'readiness query first, init second');
      assert.notEqual(
        docker('exec', CONTAINER, ...badSetup[1]).status,
        0,
        'an unterminated last statement fails setup',
      );
      // A real SQL error fails setup too (a table that exists already), and so does PL/SQL that compiled with errors.
      docker(
        'exec',
        '-u',
        'root',
        CONTAINER,
        'sh',
        '-c',
        "printf 'CREATE TABLE shop_accounts (id NUMBER);\\n' > /vgate/init/dup.sql",
      );
      const dupSetup = oracle.setup!({ ...ctx, options: { ...ctx.options, init: join(tmp, 'dup.sql') } });
      assert.notEqual(docker('exec', CONTAINER, ...dupSetup[1]).status, 0, 'a SQL error in init fails setup');
      docker(
        'exec',
        '-u',
        'root',
        CONTAINER,
        'sh',
        '-c',
        "printf 'CREATE OR REPLACE PROCEDURE shop_bad AS BEGIN missing_proc(; END;\\n/\\n' > /vgate/init/plsql.sql",
      );
      const plsqlSetup = oracle.setup!({ ...ctx, options: { ...ctx.options, init: join(tmp, 'plsql.sql') } });
      assert.notEqual(docker('exec', CONTAINER, ...plsqlSetup[1]).status, 0, 'a compile error in init fails setup');

      ctx.external.ports.main = port;
      const exported = oracle.exports(ctx.external, ctx);

      // Write as an app would through a second plain oracledb connection (thin mode).
      const appConn = await oracledb.getConnection({
        user: exported.user,
        password: exported.password,
        connectString: exported.connectString,
      });
      try {
        await appConn.execute('DROP PROCEDURE shop_bad').catch(() => undefined);
        await appConn.execute(
          `INSERT INTO shop_accounts (id, holder, balance, opened_on, updated_at, micro, zoned, local_ts)
           VALUES (TO_NUMBER(:id), :holder, TO_NUMBER(:balance), TO_DATE(:opened, 'YYYY-MM-DD HH24:MI:SS'), TO_TIMESTAMP(:updated, 'YYYY-MM-DD HH24:MI:SS.FF6'), TO_TIMESTAMP(:updated, 'YYYY-MM-DD HH24:MI:SS.FF6'),
                   TO_TIMESTAMP_TZ('2026-12-31 23:59:59.123 +07:00', 'YYYY-MM-DD HH24:MI:SS.FF3 TZH:TZM'),
                   TO_TIMESTAMP_TZ('2026-12-31 23:59:59.123456 +07:00', 'YYYY-MM-DD HH24:MI:SS.FF6 TZH:TZM'))`,
          {
            id: '9007199254740993',
            holder: 'fictional-holder-ada',
            balance: '125000.55',
            opened: '2026-12-31 23:59:59',
            updated: '2026-12-31 23:59:59.123456',
          },
          { autoCommit: true },
        );
        await appConn.execute(
          `INSERT INTO shop_accounts (id, holder, balance, opened_on, updated_at, micro)
           VALUES (2, 'fictional-holder-bob', 0.5, TO_DATE('2026-01-01 00:00:00', 'YYYY-MM-DD HH24:MI:SS'), TO_TIMESTAMP('2026-01-01 00:00:00.001', 'YYYY-MM-DD HH24:MI:SS.FF3'), TO_TIMESTAMP('2026-01-01 00:00:00.000001', 'YYYY-MM-DD HH24:MI:SS.FF6'))`,
          {},
          { autoCommit: true },
        );
      } finally {
        await appConn.close();
      }

      // Read back through OracleDb.
      db = OracleDb.connect(exported.url);
      const row = await db.one(
        'SELECT id, holder, balance, opened_on, updated_at FROM shop_accounts WHERE id = TO_NUMBER(:id)',
        { id: '9007199254740993' },
      );
      assert.equal(row.ID, '9007199254740993');
      assert.equal(typeof row.ID, 'string');
      assert.equal(row.HOLDER, 'fictional-holder-ada');
      assert.equal(row.BALANCE, '125000.55');
      assert.equal(typeof row.BALANCE, 'string');
      assert.equal(row.OPENED_ON, '2026-12-31 23:59:59');
      assert.equal(row.UPDATED_AT, '2026-12-31 23:59:59.123');
      // TIMESTAMP(6), WITH TIME ZONE and WITH LOCAL TIME ZONE come back as the database's own text, nothing rounded.
      const wide = await db.one('SELECT micro, zoned, local_ts FROM shop_accounts WHERE id = TO_NUMBER(:id)', {
        id: '9007199254740993',
      });
      assert.equal(wide.MICRO, '2026-12-31 23:59:59.123456');
      assert.equal(wide.ZONED, '2026-12-31 23:59:59.123 +07:00');
      assert.equal(wide.LOCAL_TS, '2026-12-31 16:59:59.123456 +00:00');
      assert.equal((await db.one('SELECT micro FROM shop_accounts WHERE id = 2')).MICRO, '2026-01-01 00:00:00.000001');
      // An expression, an alias and a bind inside a wrapped query.
      assert.deepEqual(
        await db.one('SELECT opened_on AS d, id + 1 AS next_id FROM shop_accounts WHERE id = :id', { id: 2 }),
        { D: '2026-01-01 00:00:00', NEXT_ID: '3' },
      );
      assert.equal(await db.count('SELECT id FROM shop_accounts WHERE holder = :h', { h: 'fictional-holder-ada' }), 1);
      // A fraction below one and the first microsecond of the year come back as the stored text.
      const second = await db.one('SELECT balance, opened_on, updated_at FROM shop_accounts WHERE id = :id', { id: 2 });
      assert.equal(second.BALANCE, '0.5');
      assert.equal(second.OPENED_ON, '2026-01-01 00:00:00');
      assert.equal(second.UPDATED_AT, '2026-01-01 00:00:00.001');

      // Client-side write guard on shared environment.
      roDb = OracleDb.connect(exported.url, {
        readOnly: true,
        guard: guardDependency({ name: 'staging', disposable: false }, 'core'),
      });
      await assert.rejects(roDb.rows('DELETE FROM shop_accounts'), WriteRefused);
      // Why the client-side refusal exists too: Oracle commits before DDL, so a READ ONLY transaction does not stop it.
      const raw = await oracledb.getConnection({
        user: exported.user,
        password: exported.password,
        connectString: exported.connectString,
      });
      try {
        await raw.execute('SET TRANSACTION READ ONLY');
        await raw.execute('CREATE TABLE shop_slipped (id NUMBER)');
        await raw.execute('DROP TABLE shop_slipped');
      } finally {
        await raw.close();
      }
      // OracleDb refuses DDL in a read-only session before it reaches the server, with or without a guard.
      const roNoGuard = OracleDb.connect(exported.url, { readOnly: true });
      try {
        await assert.rejects(
          roNoGuard.rows('CREATE TABLE shop_extra (id NUMBER)'),
          /only a single SELECT runs in read-only mode/,
        );
        await assert.rejects(roNoGuard.rows('TRUNCATE TABLE shop_accounts'), /read-only mode/);
        await assert.rejects(roNoGuard.rows('BEGIN DELETE FROM shop_accounts; COMMIT; END;'), /read-only mode/);
      } finally {
        await roNoGuard.close();
      }
      assert.equal(await db.count('SELECT id FROM shop_accounts'), 2);
      assert.equal(
        (await roDb.one('SELECT id FROM shop_accounts WHERE id = TO_NUMBER(:id)', { id: '9007199254740993' })).ID,
        '9007199254740993',
      );

      // Prove Oracle's server-side SET TRANSACTION READ ONLY rejects writes with ORA-01456 even without the client guard.
      // (Through the runner: OracleDb itself refuses an INSERT before it gets that far.)
      const serverOnly = new ThinOracleRunner(parseOracleUrl(exported.url));
      try {
        await assert.rejects(
          serverOnly.execute(
            "INSERT INTO shop_accounts (id, holder, balance, opened_on, updated_at, micro) VALUES (1, 'x', 1, SYSDATE, SYSTIMESTAMP, SYSTIMESTAMP)",
            {},
            true,
          ),
          /ORA-01456/,
        );
      } finally {
        await serverOnly.close();
      }
      if (process.env.VGATE_BUN_PROBE) {
        const probe = spawnSync(
          process.env.VGATE_BUN_PROBE,
          ['oracle', exported.url, 'SELECT id, balance FROM shop_accounts'],
          { encoding: 'utf8' },
        );
        assert.equal(probe.status, 0, probe.stderr);
        console.log(`[bun-probe oracle] ${probe.stdout.trim()}`);
      }
    } finally {
      await roDb?.close();
      await db?.close();
      docker('rm', '-f', CONTAINER);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
