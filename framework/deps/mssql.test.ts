import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { catalogKinds, kindOf } from '../env/catalog/index.ts';
import { isComplexSqlServerPassword, MSSQL_LICENSE_URL } from '../env/catalog/mssql.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { WriteRefused, guardDependency } from '../http/write-guard.ts';
import { parseCatalogDependency } from './catalog-config.ts';
import { TediousRunner, type TransactionConnection } from './mssql-runner.ts';
import {
  MsSqlDb,
  bindMsSqlParams,
  isReadOnlyTSql,
  normalizeMsSqlValue,
  parseMsSqlUrl,
  type MsSqlRunner,
} from './mssql.ts';

const ctx = (options: Record<string, unknown> = {}): KindContext => ({
  name: 'ledger',
  options,
  internal: { host: 'ledger', ports: { main: 1433 } },
  external: { host: '127.0.0.1', ports: { main: 51433 } },
});

const staging = (allowWrites?: string[]) => ({ name: 'staging', disposable: false, allowWrites });

describe('mssql catalog kind', () => {
  const kind = kindOf('mssql')!;

  it('is registered with a pinned amd64 image and an exec sqlcmd health check', () => {
    assert.ok(catalogKinds().includes('mssql'));
    assert.match(kind.defaultImage, /^mcr\.microsoft\.com\/mssql\/server:\d{4}-/);
    assert.doesNotMatch(kind.defaultImage, /:latest$/);
    assert.equal(kind.platform, 'linux/amd64');
    assert.deepEqual(kind.ports, { main: 1433 });
    assert.ok('exec' in kind.health);
    assert.match(kind.health.exec.join(' '), /\/opt\/mssql-tools18\/bin\/sqlcmd/);
    assert.match(kind.health.exec.join(' '), /-C/);
    assert.match(kind.health.exec.join(' '), /-b/);
  });

  it('refuses to start without acceptLicense: true and never accepts the licence silently', () => {
    for (const bad of [{}, { acceptLicense: false }, { acceptLicense: 'Y' }, { acceptLicense: 'true' }]) {
      assert.throws(
        () => kind.environment!(ctx(bad)),
        (err: unknown) => {
          const msg = (err as Error).message;
          assert.match(msg, /Microsoft SQL Server starts only with Microsoft's licence accepted/);
          assert.ok(msg.includes(MSSQL_LICENSE_URL));
          assert.match(msg, /acceptLicense: true on ledger/);
          return true;
        },
      );
    }
  });

  it('validates credentials, password complexity, unknown options, init mount and exports', () => {
    const c = ctx({
      acceptLicense: true,
      database: 'shop_ledger',
      user: 'shop_app',
      password: 'Shop#2026!User',
      saPassword: 'Admin#2026!Root',
      init: '/abs/seed.sql',
    });
    const env = kind.environment!(c);
    assert.equal(env.ACCEPT_EULA, 'Y');
    assert.equal(env.MSSQL_PID, 'Developer');
    assert.equal(env.MSSQL_MEMORY_LIMIT_MB, '2048');
    assert.equal(env.MSSQL_SA_PASSWORD, 'Admin#2026!Root');
    assert.equal(env.VGATE_DB, 'shop_ledger');
    assert.equal(env.VGATE_APP_USER, 'shop_app');
    assert.equal(env.VGATE_APP_PASSWORD, 'Shop#2026!User');
    assert.deepEqual(kind.mounts!(c), { '/abs/seed.sql': '/vgate/init/seed.sql' });

    const setup = kind.setup!(c);
    assert.equal(setup.length, 2);
    // Passwords must never appear in setup command argv (lifecycle logs argv on timeout).
    assert.doesNotMatch(setup.flat().join(' '), /Shop#2026!User/);
    assert.doesNotMatch(setup.flat().join(' '), /Admin#2026!Root/);
    assert.match(setup[1].join(' '), /-C -b -x -i "\$VGATE_INIT"/);
    // Every sqlcmd call switches `$(variable)` substitution off (-x): a password or script holding `$(x)` stays text.
    const sqlcmdCalls = [...setup.flat(), ...(kind.health as { exec: string[] }).exec]
      .join('\n')
      .split('sqlcmd')
      .slice(1);
    assert.equal(sqlcmdCalls.length, 4);
    for (const call of sqlcmdCalls) assert.match(call, / -b -x /, call);

    const ext = kind.exports(c.external, c);
    assert.equal(ext.url, 'mssql://shop_app:Shop%232026!User@127.0.0.1:51433/shop_ledger');
    assert.equal(ext.host, '127.0.0.1');
    assert.equal(ext.port, '51433');
    assert.equal(ext.database, 'shop_ledger');

    // Refusals: sa user, system database, weak password, unknown option.
    assert.throws(() => kind.environment!(ctx({ acceptLicense: true, user: 'sa' })), /administrator/);
    assert.throws(() => kind.environment!(ctx({ acceptLicense: true, user: 'SA' })), /administrator/);
    assert.throws(() => kind.environment!(ctx({ acceptLicense: true, database: 'master' })), /system database/);
    assert.throws(() => kind.environment!(ctx({ acceptLicense: true, password: 'weak' })), /complexity/);
    assert.throws(() => kind.environment!(ctx({ acceptLicense: true, saPassword: 'alllowercase1' })), /complexity/);
    assert.throws(() => kind.environment!(ctx({ acceptLicense: true, bogus: 1 })), /unknown option\(s\) bogus/);
    assert.equal(isComplexSqlServerPassword('VgateApp#2026!'), true);
    assert.equal(isComplexSqlServerPassword('short1A'), false);
  });

  it('parses mssql test-side config and refuses unknown fields', () => {
    assert.deepEqual(parseCatalogDependency('mssql', { kind: 'mssql', url: 'mssql://u:p@127.0.0.1:1433/app' }, 'd'), {
      kind: 'mssql',
      url: 'mssql://u:p@127.0.0.1:1433/app',
    });
    assert.equal(
      parseCatalogDependency('mssql', { kind: 'mssql', url: 'sqlserver://u:p@127.0.0.1:1433/app' }, 'd')?.kind,
      'mssql',
    );
    assert.throws(() => parseCatalogDependency('mssql', { kind: 'mssql', url: 'mysql://u:p@h/db' }, 'd'), /mssql/);
    assert.throws(
      () => parseCatalogDependency('mssql', { kind: 'mssql', url: 'mssql://u:p@h/db', extra: 1 }, 'd'),
      /unknown field\(s\) extra/,
    );
  });
});

describe('MsSqlDb helper', () => {
  it('parses URLs without leaking passwords on error', () => {
    const parsed = parseMsSqlUrl('mssql://shop:p%40ss%2F1@127.0.0.1:51433/orders?encrypt=false');
    assert.deepEqual(parsed, {
      server: '127.0.0.1',
      port: 51433,
      userName: 'shop',
      password: 'p@ss/1',
      database: 'orders',
      encrypt: false,
      trustServerCertificate: true,
    });
    assert.throws(
      () => parseMsSqlUrl('not-a-url-secret123'),
      (err: unknown) => {
        assert.doesNotMatch((err as Error).message, /secret123/);
        return true;
      },
    );
    assert.throws(() => parseMsSqlUrl('mssql://u:p@127.0.0.1:1433/'), /database name/);
  });

  it('binds both named and positional parameters without touching string literals or comments', () => {
    assert.deepEqual(
      bindMsSqlParams("SELECT '?' AS q, /* ? */ id FROM t WHERE id = ? AND status = ? -- ?\n", [42, 'open']),
      {
        sql: "SELECT '?' AS q, /* ? */ id FROM t WHERE id = @p1 AND status = @p2 -- ?\n",
        named: { p1: 42, p2: 'open' },
      },
    );
    assert.deepEqual(bindMsSqlParams('SELECT id FROM t WHERE id = @id', { id: 'abc' }), {
      sql: 'SELECT id FROM t WHERE id = @id',
      named: { id: 'abc' },
    });
    assert.throws(() => bindMsSqlParams('SELECT * FROM t WHERE a = ? AND b = ?', [1]), /2 positional placeholder/);
  });

  it('normalizes decimals, bigints, money and dates to exact strings without time-zone shifts', () => {
    assert.equal(normalizeMsSqlValue('9007199254740993', 'BigInt'), '9007199254740993');
    assert.equal(normalizeMsSqlValue(125000.5, 'DecimalN', 2), '125000.50');
    assert.equal(normalizeMsSqlValue(99.1, 'Money'), '99.1000');
    // 2026-12-31 23:59:59 UTC (would shift to 2027-01-01 in UTC+7 if local time were used).
    const nearMidnight = new Date(Date.UTC(2026, 11, 31, 23, 59, 59));
    assert.equal(normalizeMsSqlValue(nearMidnight, 'Date'), '2026-12-31');
    assert.equal(normalizeMsSqlValue(nearMidnight, 'DateTime2', 0), '2026-12-31 23:59:59');
    assert.equal(normalizeMsSqlValue(nearMidnight, 'DateTimeOffset', 0), '2026-12-31 23:59:59 +00:00');
    // The fraction has the column's own number of digits, with tedious' 100 ns remainder.
    const fraction = new Date(Date.UTC(2026, 11, 31, 23, 59, 59, 120));
    Object.defineProperty(fraction, 'nanosecondsDelta', { value: 0.0000456 });
    assert.equal(normalizeMsSqlValue(fraction, 'DateTime2', 3), '2026-12-31 23:59:59.120');
    assert.equal(normalizeMsSqlValue(fraction, 'DateTime2', 7), '2026-12-31 23:59:59.1200456');
    assert.equal(normalizeMsSqlValue(fraction, 'Time', 7), '23:59:59.1200456');
    assert.equal(normalizeMsSqlValue(nearMidnight, 'DateTimeN', undefined, 'c', 4), '2026-12-31 23:59:59');
    assert.equal(normalizeMsSqlValue(nearMidnight, 'DateTimeN', undefined, 'c', 8), '2026-12-31 23:59:59.000');
  });

  it('never returns a rounded decimal: more than 15 significant digits throws naming the column', () => {
    assert.equal(normalizeMsSqlValue(-0.05, 'DecimalN', 2), '-0.05');
    assert.equal(normalizeMsSqlValue(123456789012.345, 'DecimalN', 3), '123456789012.345');
    assert.throws(
      () => normalizeMsSqlValue(Number('12345678901234.567'), 'DecimalN', 3, 'balance'),
      /column balance .*more than 15 significant digits.*CAST\(balance AS VARCHAR\(40\)\)/,
    );
    assert.throws(
      () => normalizeMsSqlValue(Number('922337203685477.5807'), 'Money', undefined, 'total'),
      /column total/,
    );
  });

  it('isReadOnlyTSql: one SELECT only, however the second statement is hidden', () => {
    for (const ok of [
      'SELECT id FROM t WHERE name = ?',
      'select [update] from t -- DELETE',
      "SELECT 'DROP TABLE t; DELETE' AS x",
      'WITH c AS (SELECT 1 AS n) SELECT n FROM c;',
      'SELECT deleted_at, insert_count FROM t',
    ])
      assert.equal(isReadOnlyTSql(ok), true, ok);
    for (const bad of [
      'SELECT 1 DROP TABLE t',
      'SELECT 1; DELETE FROM t',
      'SELECT * INTO copy FROM t',
      'EXEC sp_who',
      'SELECT 1 EXEC xp_cmdshell',
      'WITH c AS (SELECT 1 AS n) DELETE FROM t',
      'SELECT 1 /* open comment',
      "SELECT 'open",
      'SET NOCOUNT ON',
      'DECLARE @x INT',
      'SELECT * FROM OPENROWSET(BULK',
      '',
    ])
      assert.equal(isReadOnlyTSql(bad), false, bad);
  });

  it('enforces read-only client-side and passes rollback=true on every query in shared environments', async () => {
    const calls: Array<{ sql: string; named: Record<string, unknown>; rollback: boolean }> = [];
    const runner: MsSqlRunner = {
      execute: (sql, named, rollback) => {
        calls.push({ sql, named, rollback });
        return Promise.resolve([{ id: '1' }]);
      },
      close: () => Promise.resolve(),
    };
    const db = MsSqlDb.fromRunner(runner, { readOnly: true, guard: guardDependency(staging(), 'ledger') });
    await assert.rejects(db.rows('DELETE FROM ledger_entries'), WriteRefused);
    assert.equal(calls.length, 0);

    const row = await db.one('SELECT id FROM ledger_entries WHERE id = ?', ['1']);
    assert.deepEqual(row, { id: '1' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].rollback, true);
    assert.equal(calls[0].sql, 'SELECT id FROM ledger_entries WHERE id = @p1');
    assert.equal(await db.count('SELECT id FROM ledger_entries'), 1);

    // Even without a guard, readOnly refuses non-read SQL.
    const roNoGuard = MsSqlDb.fromRunner(runner, { readOnly: true });
    await assert.rejects(roNoGuard.rows('INSERT INTO t VALUES (1)'), /only a single SELECT runs in read-only mode/);
    // A second statement without a semicolon is still a write in T-SQL.
    await assert.rejects(roNoGuard.rows('SELECT 1 DROP TABLE t'), /read-only mode/);
    assert.equal(calls.length, 2);
  });
});

describe('T-SQL read-only check (regression strings from the cold review)', () => {
  it('reads nested block comments the way SQL Server does, so a quote inside one hides nothing', () => {
    assert.equal(isReadOnlyTSql("SELECT 1 /* /* */ ' */ DELETE FROM orders; COMMIT --'"), false);
    assert.equal(isReadOnlyTSql("SELECT 1 /* /* */ ' */ UPDATE accounts SET balance = 0 COMMIT --'"), false);
    assert.equal(isReadOnlyTSql('SELECT 1 /* a /* b */ c */ FROM t'), true);
    assert.equal(isReadOnlyTSql('SELECT 1 /* a /* b */ c'), false);
  });

  it('ends a -- comment at a bare \\r', () => {
    assert.equal(isReadOnlyTSql('SELECT 1 --\rDELETE FROM t'), false);
    assert.equal(isReadOnlyTSql('SELECT 1 --\r\nFROM t'), true);
    assert.equal(isReadOnlyTSql('SELECT 1 -- DELETE FROM t\rFROM t'), true);
  });

  it('refuses transaction control, which would end the transaction the read-only session relies on', () => {
    for (const bad of [
      'SELECT 1 COMMIT',
      'SELECT 1 ROLLBACK',
      'SELECT 1 COMMIT TRAN',
      'SELECT 1 COMMIT TRANSACTION',
      'SELECT 1 SAVE TRAN x',
      'SELECT 1 BEGIN TRAN',
      'SELECT 1 BEGIN TRANSACTION',
      'SELECT 1 ROLLBACK TRANSACTION',
    ])
      assert.equal(isReadOnlyTSql(bad), false, bad);
    // Names that merely contain the words are fine.
    assert.equal(isReadOnlyTSql('SELECT committed_at, [begin], rolled_back FROM t'), true);
  });

  it('refuses NEXT VALUE FOR: a sequence moves outside any transaction, so rollback cannot undo it', () => {
    assert.equal(isReadOnlyTSql('SELECT NEXT VALUE FOR dbo.seq'), false);
    assert.equal(isReadOnlyTSql('SELECT NEXT   VALUE\nFOR dbo.seq'), false);
    assert.equal(isReadOnlyTSql("SELECT 'NEXT VALUE FOR x' AS note"), true);
  });
});

describe('bindMsSqlParams lexing', () => {
  it('keeps `]]` inside [brackets] (and `""` inside "quotes") as part of the name', () => {
    assert.deepEqual(bindMsSqlParams('SELECT [a]]?] FROM t WHERE x = ?', [1]), {
      sql: 'SELECT [a]]?] FROM t WHERE x = @p1',
      named: { p1: 1 },
    });
    assert.deepEqual(bindMsSqlParams('SELECT "a""?" FROM t WHERE x = ?', [1]), {
      sql: 'SELECT "a""?" FROM t WHERE x = @p1',
      named: { p1: 1 },
    });
  });

  it('ends a -- comment at \\r and nests block comments, so only a real placeholder is rewritten', () => {
    assert.equal(bindMsSqlParams('SELECT 1 -- ?\rFROM t WHERE x = ?', [1]).sql, 'SELECT 1 -- ?\rFROM t WHERE x = @p1');
    assert.equal(
      bindMsSqlParams("SELECT 1 /* /* ? */ ' ? */ FROM t WHERE x = ?", [1]).sql,
      "SELECT 1 /* /* ? */ ' ? */ FROM t WHERE x = @p1",
    );
  });
});

describe('DECIMAL and MONEY values read as float64', () => {
  it('throws for 1e21 and up, whatever the scale, and never prints an exponent', () => {
    for (const big of [1e21, 1.5e22, -1e21, 1e21 + 1, Number.POSITIVE_INFINITY, Number.NaN])
      assert.throws(() => normalizeMsSqlValue(big, 'DecimalN', 0, 'amount'), /column amount/, String(big));
    assert.throws(() => normalizeMsSqlValue(1e21, 'Money', undefined, 'total'), /column total/);
  });

  it('counts significant digits without the scale padding', () => {
    // DECIMAL(38,18) holding 0.5 is exact; padded to 19 digits it used to be refused.
    assert.equal(normalizeMsSqlValue(0.5, 'DecimalN', 18, 'amount'), '0.500000000000000000');
    assert.equal(normalizeMsSqlValue(0.1, 'DecimalN', 18, 'amount'), '0.100000000000000000');
    assert.equal(normalizeMsSqlValue(-0.25, 'NumericN', 4, 'amount'), '-0.2500');
    assert.equal(normalizeMsSqlValue(123456789012345, 'DecimalN', 0, 'amount'), '123456789012345');
    assert.equal(normalizeMsSqlValue(0, 'DecimalN', 2, 'amount'), '0.00');
    assert.equal(normalizeMsSqlValue(1e-7, 'DecimalN', 9, 'amount'), '0.000000100');
    assert.equal(normalizeMsSqlValue(1.5e-7, 'DecimalN', 8, 'amount'), '0.00000015');
    // 16 significant digits: already rounded by float64, so it throws.
    assert.throws(() => normalizeMsSqlValue(1234567890123456, 'DecimalN', 0, 'amount'), /column amount/);
    assert.throws(() => normalizeMsSqlValue(1000000000000000000, 'DecimalN', 0, 'amount'), /column amount/);
  });
});

describe('TLS trust (parseMsSqlUrl)', () => {
  it('trusts the server certificate only for the loopback host of the sealed environment', () => {
    for (const host of ['127.0.0.1', 'localhost', '127.0.0.2', '[::1]', 'LOCALHOST'])
      assert.equal(parseMsSqlUrl(`mssql://u:p@${host}:1433/app`).trustServerCertificate, true, host);
    for (const host of ['db.staging.example.test', '10.0.0.5', '127.0.0.1.example.test', 'sqlserver'])
      assert.equal(parseMsSqlUrl(`mssql://u:p@${host}:1433/app`).trustServerCertificate, false, host);
  });

  it('lets an explicit trustServerCertificate in the URL decide', () => {
    assert.equal(
      parseMsSqlUrl('mssql://u:p@db.example.test/app?trustServerCertificate=true').trustServerCertificate,
      true,
    );
    assert.equal(parseMsSqlUrl('mssql://u:p@127.0.0.1/app?trustServerCertificate=false').trustServerCertificate, false);
  });
});

describe('read-only rollback', () => {
  /** A runner on a fake connection: only the transaction calls are real, the query itself is stubbed. */
  class FakeTx extends TediousRunner {
    constructor(
      private readonly rollbackError: Error | undefined,
      private readonly queryError: Error | undefined,
      readonly log: string[],
    ) {
      super({ server: 'unused', options: {}, authentication: { type: 'default', options: {} } });
    }
    protected override open(): Promise<TransactionConnection> {
      return Promise.resolve({
        beginTransaction: (cb: (err: Error | null) => void) => {
          this.log.push('begin');
          cb(null);
        },
        rollbackTransaction: (cb: (err: Error | null) => void) => {
          this.log.push('rollback');
          cb(this.rollbackError ?? null);
        },
        close: () => {
          this.log.push('close');
        },
      } as unknown as TransactionConnection);
    }
    protected override execOne(): Promise<Array<Record<string, unknown>>> {
      this.log.push('query');
      return this.queryError ? Promise.reject(this.queryError) : Promise.resolve([{ ok: 1 }]);
    }
  }

  it('begins, queries, rolls back', async () => {
    const log: string[] = [];
    assert.deepEqual(await new FakeTx(undefined, undefined, log).execute('SELECT 1 AS ok', {}, true), [{ ok: 1 }]);
    assert.deepEqual(log, ['begin', 'query', 'rollback']);
  });

  it('surfaces a failed ROLLBACK as an error, drops the connection, even when the query worked', async () => {
    const log: string[] = [];
    const runner = new FakeTx(new Error('connection reset'), undefined, log);
    await assert.rejects(
      runner.execute('SELECT 1 AS ok', {}, true),
      /ROLLBACK of the read-only transaction failed \(connection reset\); the connection was dropped$/,
    );
    assert.deepEqual(log, ['begin', 'query', 'rollback', 'close']);
  });

  it('reports both when the query and the ROLLBACK failed', async () => {
    const runner = new FakeTx(new Error('connection reset'), new Error('Invalid object name'), []);
    await assert.rejects(
      runner.execute('SELECT * FROM nope', {}, true),
      /ROLLBACK .* failed \(connection reset\).*the query itself had failed: Invalid object name/,
    );
  });

  it('rethrows the query error as it is when the rollback itself worked', async () => {
    const runner = new FakeTx(undefined, new Error('Invalid object name'), []);
    await assert.rejects(runner.execute('SELECT * FROM nope', {}, true), /^Error: Invalid object name$/);
  });

  it('does not open a transaction when rollback is false', async () => {
    const log: string[] = [];
    await new FakeTx(undefined, undefined, log).execute('SELECT 1 AS ok', {}, false);
    assert.deepEqual(log, ['query']);
  });
});
