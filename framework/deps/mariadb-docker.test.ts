/**
 * MariaDB unit tests (always run) and Docker-gated test against the real mariadb:11.8.9 image (skipped unless
 * VGATE_DOCKER_TESTS=1; container `m7db-mariadb` is removed in `finally`).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createConnection } from 'mysql2/promise';
import { catalogKinds, kindOf } from '../env/catalog/index.ts';
import { mariadb } from '../env/catalog/mariadb.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { WriteRefused, guardDependency } from '../http/write-guard.ts';
import { parseCatalogDependency } from './catalog-config.ts';
import { MySqlDb, singleStatements } from './mysql.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const CONTAINER = 'm7db-mariadb';

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

async function until(what: string, seconds: number, probe: () => boolean): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

describe('mariadb catalog kind and test config', () => {
  const kind = kindOf('mariadb')!;

  it('is registered with a pinned 11.8 LTS image, 64M buffer pool cap, exec health and URL-encoded exports', () => {
    assert.ok(catalogKinds().includes('mariadb'));
    assert.match(kind.defaultImage, /^mariadb:11\.8\./);
    assert.doesNotMatch(kind.defaultImage, /:latest$/);
    assert.deepEqual(kind.ports, { main: 3306 });
    assert.ok('exec' in kind.health);
    assert.match(kind.health.exec.join(' '), /mariadb-admin ping/);
    assert.deepEqual(kind.command!({} as KindContext), ['mariadbd', '--innodb-buffer-pool-size=64M']);

    const c: KindContext = {
      name: 'orders',
      options: { database: 'shop', user: 'shop_app', password: 'p@ss/word', init: '/abs/init.sql' },
      internal: { host: 'orders', ports: { main: 3306 } },
      external: { host: '127.0.0.1', ports: { main: 53306 } },
    };
    assert.deepEqual(kind.environment!(c), {
      MARIADB_DATABASE: 'shop',
      MARIADB_USER: 'shop_app',
      MARIADB_PASSWORD: 'p@ss/word',
      MARIADB_ROOT_PASSWORD: 'root',
    });
    assert.deepEqual(kind.mounts!(c), { '/abs/init.sql': '/docker-entrypoint-initdb.d/init.sql' });
    assert.equal(kind.exports(c.external, c).url, 'mysql://shop_app:p%40ss%2Fword@127.0.0.1:53306/shop');

    assert.throws(() => kind.environment!({ ...c, options: { user: 'root' } }), /administrator/);
    assert.throws(() => kind.environment!({ ...c, options: { unknownOpt: 1 } }), /unknown option\(s\) unknownOpt/);
  });

  it('parses mariadb test-side config with mysql:// and mariadb:// schemes and refuses unknown fields', () => {
    assert.deepEqual(
      parseCatalogDependency('mariadb', { kind: 'mariadb', url: 'mysql://u:p@127.0.0.1:3306/shop' }, 'm'),
      {
        kind: 'mariadb',
        url: 'mysql://u:p@127.0.0.1:3306/shop',
      },
    );
    assert.deepEqual(
      parseCatalogDependency('mariadb', { kind: 'mariadb', url: 'mariadb://u:p@127.0.0.1:3306/shop' }, 'm'),
      { kind: 'mariadb', url: 'mariadb://u:p@127.0.0.1:3306/shop' },
    );
    assert.equal(
      singleStatements('mariadb://u:p@127.0.0.1:3306/shop?multipleStatements=true'),
      'mariadb://u:p@127.0.0.1:3306/shop',
    );
    assert.throws(
      () => parseCatalogDependency('mariadb', { kind: 'mariadb', url: 'postgres://u:p@h/db' }, 'm'),
      /mysql or mariadb/,
    );
    assert.throws(
      () => parseCatalogDependency('mariadb', { kind: 'mariadb', url: 'mysql://u:p@h/db', extra: 1 }, 'm'),
      /unknown field\(s\) extra/,
    );
  });
});

describe('mariadb on the real image', { skip: !RUN_DOCKER }, () => {
  it('boots via the kind definition, runs init.sql, preserves bigint/decimal/timestamp types and enforces read-only', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'vgate-m7db-mariadb-'));
    const initFile = join(tmp, 'init.sql');
    writeFileSync(
      initFile,
      `CREATE TABLE shop_orders (
        id BIGINT PRIMARY KEY,
        customer VARCHAR(64) NOT NULL,
        amount DECIMAL(18, 2) NOT NULL,
        placed_at DATETIME NOT NULL,
        big_u BIGINT UNSIGNED NOT NULL DEFAULT 0,
        wide DECIMAL(38, 10) NOT NULL DEFAULT 0,
        ms DATETIME(3) NULL
      );`,
    );
    const ctx: KindContext = {
      name: CONTAINER,
      options: { database: 'shop', user: 'shop_app', password: 'shop_dev_password', init: initFile },
      internal: { host: CONTAINER, ports: { main: 3306 } },
      external: { host: '127.0.0.1', ports: { main: 0 } },
    };
    docker('rm', '-f', CONTAINER);
    let db: MySqlDb | undefined;
    let roDb: MySqlDb | undefined;
    let roServerOnly: MySqlDb | undefined;
    try {
      const env = Object.entries(mariadb.environment!(ctx)).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      const mounts = Object.entries(mariadb.mounts!(ctx)).flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]);
      const cmd = mariadb.command!(ctx);
      const startedAt = Date.now();
      const run = docker(
        'run',
        '-d',
        '--name',
        CONTAINER,
        '-p',
        '127.0.0.1:0:3306',
        ...env,
        ...mounts,
        mariadb.defaultImage,
        ...cmd,
      );
      assert.equal(run.status, 0, run.stderr);
      const mapped = docker('port', CONTAINER, '3306/tcp').stdout.trim().split('\n')[0];
      const port = Number(mapped.split(':').pop());
      assert.ok(port > 0, `no mapped port in ${JSON.stringify(mapped)}`);

      const { exec } = mariadb.health as { exec: string[] };
      await until(
        'mariadb health check',
        mariadb.healthTimeout ?? 120,
        () => docker('exec', CONTAINER, ...exec).status === 0,
      );
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(`[m7db-mariadb] healthy in ${elapsedSec}s`);

      ctx.external.ports.main = port;
      const exported = mariadb.exports(ctx.external, ctx);

      // Write as an app would, through a separate plain mysql2 connection (not through MySqlDb).
      const appConn = await createConnection(exported.url);
      await appConn.execute('INSERT INTO shop_orders (id, customer, amount, placed_at) VALUES (?, ?, ?, ?)', [
        '9007199254740993',
        'fictional-customer-ada',
        '125000.50',
        '2026-12-31 23:59:59',
      ]);
      await appConn.query(
        "UPDATE shop_orders SET big_u = 18446744073709551615, wide = 12345678901234567890.0123456789, ms = '2026-12-31 23:59:59.999' WHERE id = 9007199254740993",
      );
      await appConn.end();

      // Read back through MySqlDb using mariadb:// scheme too.
      const mariadbUrl = exported.url.replace(/^mysql:\/\//, 'mariadb://');
      db = MySqlDb.connect(mariadbUrl, { exactNumbers: true });
      const row = await db.one('SELECT id, customer, amount, placed_at FROM shop_orders WHERE id = ?', [
        '9007199254740993',
      ]);
      assert.equal(row.id, '9007199254740993');
      assert.equal(typeof row.id, 'string');
      assert.equal(row.customer, 'fictional-customer-ada');
      assert.equal(row.amount, '125000.50');
      assert.equal(typeof row.amount, 'string');
      assert.equal(row.placed_at, '2026-12-31 23:59:59');
      assert.equal(typeof row.placed_at, 'string');
      // Digits a JS number cannot hold, and a fraction of a second right before midnight.
      assert.deepEqual(await db.one('SELECT big_u, wide, ms FROM shop_orders WHERE id = ?', ['9007199254740993']), {
        big_u: '18446744073709551615',
        wide: '12345678901234567890.0123456789',
        ms: '2026-12-31 23:59:59.999',
      });
      assert.equal(await db.count('SELECT id FROM shop_orders WHERE customer = ?', ['fictional-customer-ada']), 1);

      // Client-side write guard + server-side READ ONLY session on a shared environment.
      roDb = MySqlDb.connect(exported.url, {
        readOnly: true,
        exactNumbers: true,
        guard: guardDependency({ name: 'staging', disposable: false }, 'orders'),
      });
      await assert.rejects(roDb.rows("DELETE FROM shop_orders WHERE id = '9007199254740993'"), WriteRefused);
      assert.equal(
        (await roDb.one('SELECT id FROM shop_orders WHERE id = ?', ['9007199254740993'])).id,
        '9007199254740993',
      );

      // Prove MariaDB's server-side SET SESSION TRANSACTION READ ONLY itself refuses writes even without the client guard.
      roServerOnly = MySqlDb.connect(exported.url, { readOnly: true, exactNumbers: true });
      await assert.rejects(
        roServerOnly.rows(
          "INSERT INTO shop_orders (id, customer, amount, placed_at) VALUES (1, 'x', 1.00, '2026-01-01 00:00:00')",
        ),
        /READ ONLY/i,
      );
      // DDL too: the read-only session does not let a table be dropped or created.
      await assert.rejects(roServerOnly.rows('DROP TABLE shop_orders'), /READ ONLY/i);
      await assert.rejects(roServerOnly.rows('CREATE TABLE shop_extra (id INT)'), /READ ONLY/i);
      assert.equal((await roServerOnly.one('SELECT COUNT(*) AS n FROM shop_orders')).n, '1');
      if (process.env.VGATE_BUN_PROBE) {
        // The standalone binary (bun build --compile) must carry the helper: run a compiled probe against this container.
        const probe = spawnSync(
          process.env.VGATE_BUN_PROBE,
          ['mariadb', exported.url, 'SELECT id, amount, placed_at FROM shop_orders'],
          { encoding: 'utf8' },
        );
        assert.equal(probe.status, 0, probe.stderr);
        console.log(`[bun-probe mariadb] ${probe.stdout.trim()}`);
      }
    } finally {
      await roServerOnly?.close();
      await roDb?.close();
      await db?.close();
      docker('rm', '-f', CONTAINER);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
