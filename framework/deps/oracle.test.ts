import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import oracledb from 'oracledb';
import type { Metadata } from 'oracledb';
import { catalogKinds, kindOf } from '../env/catalog/index.ts';
import { splitSetup } from '../env/lifecycle.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { WriteRefused, guardDependency } from '../http/write-guard.ts';
import { parseCatalogDependency } from './catalog-config.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'oracledb';
import { initCommand, terminatorCheck } from '../env/catalog/oracle.ts';
import {
  OracleDb,
  ThinOracleRunner,
  dateSelect,
  isReadOnlyOracleSql,
  numberText,
  oracleFetchTypeHandler,
  parseOracleUrl,
  type OracleRunner,
} from './oracle.ts';

const ctx = (options: Record<string, unknown> = {}): KindContext => ({
  name: 'core',
  options,
  internal: { host: 'core', ports: { main: 1521 } },
  external: { host: '127.0.0.1', ports: { main: 51521 } },
});

const staging = (allowWrites?: string[]) => ({ name: 'staging', disposable: false, allowWrites });

describe('oracle catalog kind', () => {
  const kind = kindOf('oracle')!;

  it('is registered with a pinned multi-arch image and exec healthcheck', () => {
    assert.ok(catalogKinds().includes('oracle'));
    assert.match(kind.defaultImage, /^gvenzl\/oracle-free:23\./);
    assert.doesNotMatch(kind.defaultImage, /:latest$/);
    assert.equal(kind.platform, undefined);
    assert.deepEqual(kind.ports, { main: 1521 });
    assert.ok('exec' in kind.health);
    assert.match(kind.health.exec.join(' '), /healthcheck\.sh/);
    assert.match(kind.health.exec.join(' '), /SELECT 1 FROM DUAL/);
  });

  it('validates user, password, unknown options, init setup and exports', () => {
    const c = ctx({ user: 'bank_app', password: 'bank_pass_2026', init: '/abs/schema.sql' });
    const env = kind.environment!(c);
    assert.equal(env.ORACLE_RANDOM_PASSWORD, 'true');
    assert.equal(env.APP_USER, 'bank_app');
    assert.equal(env.APP_USER_PASSWORD, 'bank_pass_2026');
    assert.deepEqual(kind.mounts!(c), { '/abs/schema.sql': '/vgate/init/schema.sql' });

    // The first setup command is a readiness query (so `migrate:` waits for the database); the init is the second.
    const setup = kind.setup!(c);
    assert.equal(setup.length, 2);
    assert.match(setup[0].join(' '), /sqlplus .*SELECT 1 FROM DUAL|SELECT 1 FROM DUAL.*sqlplus/);
    assert.doesNotMatch(setup[0].join(' '), /@\/vgate\/init/);
    assert.match(setup[1].join(' '), /WHENEVER SQLERROR EXIT FAILURE ROLLBACK/);
    assert.doesNotMatch(setup[1].join(' '), /SQL\.SQLCODE/);
    assert.match(setup[1].join(' '), /user_errors/i);
    assert.match(setup[1].join(' '), /@\/vgate\/init\/schema\.sql/);
    // Password stays in env, never in setup argv.
    assert.doesNotMatch(setup.flat().join(' '), /bank_pass_2026/);
    // With `migrate:` only the readiness query runs before the migrations; the init runs after them.
    assert.deepEqual(splitSetup(setup, true), { before: [setup[0]], after: [setup[1]] });
    // Without an init the readiness query is still the only command.
    assert.equal(kind.setup!(ctx({})).length, 1);
    assert.throws(() => kind.environment!(ctx({ init: '/abs/my schema.sql' })), /init file name may not contain/);

    assert.deepEqual(kind.exports(c.external, c), {
      url: 'oracle://bank_app:bank_pass_2026@127.0.0.1:51521/FREEPDB1',
      connectString: '127.0.0.1:51521/FREEPDB1',
      host: '127.0.0.1',
      port: '51521',
      user: 'bank_app',
      password: 'bank_pass_2026',
      service: 'FREEPDB1',
    });

    assert.throws(() => kind.environment!(ctx({ user: 'sys' })), /administrative account/);
    assert.throws(() => kind.environment!(ctx({ user: 'SYSTEM' })), /administrative account/);
    assert.throws(() => kind.environment!(ctx({ user: '1bad' })), /Oracle identifier/);
    assert.throws(() => kind.environment!(ctx({ password: 'a/b' })), /without @, \//);
    assert.throws(() => kind.environment!(ctx({ unknownOpt: true })), /unknown option\(s\) unknownOpt/);
  });

  it('parses oracle test-side config and refuses unknown fields', () => {
    assert.deepEqual(
      parseCatalogDependency('oracle', { kind: 'oracle', url: 'oracle://app:pw@127.0.0.1:1521/FREEPDB1' }, 'db'),
      {
        kind: 'oracle',
        url: 'oracle://app:pw@127.0.0.1:1521/FREEPDB1',
      },
    );
    assert.throws(
      () => parseCatalogDependency('oracle', { kind: 'oracle', url: 'http://h:1521/FREEPDB1' }, 'db'),
      /oracle/,
    );
    assert.throws(
      () => parseCatalogDependency('oracle', { kind: 'oracle', url: 'oracle://a:b@h:1521/FREEPDB1', extra: 1 }, 'db'),
      /unknown field\(s\) extra/,
    );
  });
});

describe('OracleDb helper', () => {
  it('loads oracledb in pure-JS thin mode', () => {
    assert.equal(oracledb.thin, true);
  });

  it('returns NUMBER as exact text, and refuses to hand a date over as a JS Date', () => {
    const handler = (dbType: Metadata<unknown>['dbType'], scale?: number) =>
      oracleFetchTypeHandler({ name: 'C', dbType, scale });
    const number = handler(oracledb.DB_TYPE_NUMBER);
    assert.equal(number?.type, oracledb.STRING);
    assert.equal(number?.converter?.('12345678901234567890.12'), '12345678901234567890.12');
    assert.equal(handler(oracledb.DB_TYPE_VARCHAR), undefined);
    // Dates are formatted by the database before the query runs; one that still arrives is a bug, not a Date.
    for (const type of [
      oracledb.DB_TYPE_DATE,
      oracledb.DB_TYPE_TIMESTAMP,
      oracledb.DB_TYPE_TIMESTAMP_TZ,
      oracledb.DB_TYPE_TIMESTAMP_LTZ,
    ])
      assert.throws(() => handler(type, 6), /column C is a date\/time type that was not converted by the database/);
  });

  it('writes the missing zero of a NUMBER below 1 (.5 -> 0.5, -.25 -> -0.25)', () => {
    assert.equal(numberText('.5'), '0.5');
    assert.equal(numberText('-.25'), '-0.25');
    assert.equal(numberText('0.5'), '0.5');
    assert.equal(numberText('10.5'), '10.5');
    assert.equal(numberText('-3'), '-3');
    assert.equal(numberText(null), null);
    assert.equal(oracleFetchTypeHandler({ name: 'N', dbType: oracledb.DB_TYPE_NUMBER })?.converter?.('.5'), '0.5');
  });

  it('has the database format every date column: DATE, TIMESTAMP(0..9), WITH TIME ZONE, WITH LOCAL TIME ZONE', () => {
    const column = (name: string, dbType: Metadata<unknown>['dbType'], scale?: number) => ({ name, dbType, scale });
    assert.equal(dateSelect('SELECT 1 FROM dual', [column('N', oracledb.DB_TYPE_NUMBER)]), 'SELECT 1 FROM dual');
    const sql = dateSelect('SELECT * FROM t WHERE id = :id -- note;', [
      column('ID', oracledb.DB_TYPE_NUMBER),
      column('d', oracledb.DB_TYPE_DATE),
      column('T0', oracledb.DB_TYPE_TIMESTAMP, 0),
      column('T6', oracledb.DB_TYPE_TIMESTAMP, 6),
      column('T9', oracledb.DB_TYPE_TIMESTAMP, 9),
      column('TUNK', oracledb.DB_TYPE_TIMESTAMP),
      column('TZ3', oracledb.DB_TYPE_TIMESTAMP_TZ, 3),
      column('LTZ', oracledb.DB_TYPE_TIMESTAMP_LTZ, 6),
      column('A"B', oracledb.DB_TYPE_DATE),
    ]);
    assert.ok(sql.startsWith('SELECT "ID", TO_CHAR("d", \'YYYY-MM-DD HH24:MI:SS\') AS "d", '), sql);
    assert.ok(sql.includes(`TO_CHAR("T0", 'YYYY-MM-DD HH24:MI:SS') AS "T0"`), sql);
    assert.ok(sql.includes(`TO_CHAR("T6", 'YYYY-MM-DD HH24:MI:SS.FF6') AS "T6"`), sql);
    assert.ok(sql.includes(`TO_CHAR("T9", 'YYYY-MM-DD HH24:MI:SS.FF9') AS "T9"`), sql);
    assert.ok(sql.includes(`TO_CHAR("TUNK", 'YYYY-MM-DD HH24:MI:SS.FF9') AS "TUNK"`), sql);
    assert.ok(sql.includes(`TO_CHAR("TZ3", 'YYYY-MM-DD HH24:MI:SS.FF3 TZH:TZM') AS "TZ3"`), sql);
    assert.ok(
      sql.includes(
        `TO_CHAR(SYS_EXTRACT_UTC(CAST("LTZ" AS TIMESTAMP WITH TIME ZONE)), 'YYYY-MM-DD HH24:MI:SS.FF6') || ' +00:00' AS "LTZ"`,
      ),
      sql,
    );
    assert.ok(sql.includes(`AS "A""B"`), sql);
    // The query sits on lines of its own: a trailing comment or semicolon cannot reach the closing parenthesis.
    assert.ok(sql.endsWith('FROM (\nSELECT * FROM t WHERE id = :id -- note\n)') || sql.endsWith(' -- note;\n)'), sql);
    assert.throws(
      () =>
        dateSelect('SELECT a.d, b.d FROM a, b', [
          column('D', oracledb.DB_TYPE_DATE),
          column('D', oracledb.DB_TYPE_DATE),
        ]),
      /more than one column named D/,
    );
    // Duplicate names are fine when no date is involved: the query runs as it is.
    assert.equal(
      dateSelect('SELECT 1, 1 FROM dual', [column('N', oracledb.DB_TYPE_NUMBER), column('N', oracledb.DB_TYPE_NUMBER)]),
      'SELECT 1, 1 FROM dual',
    );
  });

  describe('the runner describes a SELECT first and runs the wrapped text, with no Date in sight', () => {
    interface Call {
      kind: 'describe' | 'execute';
      sql: string;
      options?: Record<string, unknown>;
    }
    const run = async (info: { statementType: number; metaData?: unknown }, sql: string, readOnly: boolean) => {
      const calls: Call[] = [];
      const connection = {
        getStatementInfo: (text: string) => {
          calls.push({ kind: 'describe', sql: text });
          return Promise.resolve(info);
        },
        execute: (text: string, _binds: unknown, options?: Record<string, unknown>) => {
          calls.push({ kind: 'execute', sql: text, options });
          return Promise.resolve({ rows: [{ D: '2026-12-31 23:59:59' }] });
        },
        rollback: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      class Fake extends ThinOracleRunner {
        protected override pool() {
          return Promise.resolve({ getConnection: () => Promise.resolve(connection) } as unknown as Pool);
        }
      }
      const rows = await new Fake(parseOracleUrl('oracle://u:p@127.0.0.1:1521/FREEPDB1')).execute(sql, {}, readOnly);
      return { rows, calls };
    };

    it('wraps a SELECT that has a date column', async () => {
      const { rows, calls } = await run(
        { statementType: oracledb.STMT_TYPE_SELECT, metaData: [{ name: 'D', dbType: oracledb.DB_TYPE_DATE }] },
        'SELECT d FROM t',
        true,
      );
      assert.deepEqual(rows, [{ D: '2026-12-31 23:59:59' }]);
      assert.deepEqual(
        calls.map((c) => c.kind),
        ['execute', 'describe', 'execute'],
      );
      assert.equal(calls[0].sql, 'SET TRANSACTION READ ONLY');
      assert.equal(calls[1].sql, 'SELECT d FROM t');
      assert.match(
        calls[2].sql,
        /^SELECT TO_CHAR\("D", 'YYYY-MM-DD HH24:MI:SS'\) AS "D" FROM \(\nSELECT d FROM t\n\)$/,
      );
    });

    it('runs a SELECT without a date column, and a statement that is not a SELECT, as it is', async () => {
      const plain = await run(
        { statementType: oracledb.STMT_TYPE_SELECT, metaData: [{ name: 'N', dbType: oracledb.DB_TYPE_NUMBER }] },
        'SELECT n FROM t',
        false,
      );
      assert.equal(plain.calls.at(-1)?.sql, 'SELECT n FROM t');
      const dml = await run({ statementType: oracledb.STMT_TYPE_INSERT }, 'INSERT INTO t VALUES (1)', false);
      assert.equal(dml.calls.at(-1)?.sql, 'INSERT INTO t VALUES (1)');
    });
  });

  describe('ORA-01466 (a table newer than the read-only snapshot)', () => {
    const tableTooNew = () =>
      Object.assign(new Error('ORA-01466: unable to read data - table definition has changed'), {
        code: 'ORA-01466',
      });
    /** A connection whose query fails with `failures` errors first, then returns one row. */
    const runner = (failures: Error[], attempts = 10) => {
      const calls: string[] = [];
      const connection = {
        getStatementInfo: () => Promise.resolve({ statementType: oracledb.STMT_TYPE_SELECT, metaData: [] }),
        execute: (text: string) => {
          calls.push(text);
          if (text === 'SET TRANSACTION READ ONLY') return Promise.resolve({});
          const failure = failures.shift();
          return failure ? Promise.reject(failure) : Promise.resolve({ rows: [{ N: 1 }] });
        },
        rollback: () => {
          calls.push('ROLLBACK');
          return Promise.resolve();
        },
        close: () => Promise.resolve(),
      };
      class Fake extends ThinOracleRunner {
        protected override snapshotRetry = { attempts, delayMs: 1 };
        protected override pool() {
          return Promise.resolve({ getConnection: () => Promise.resolve(connection) } as unknown as Pool);
        }
      }
      return { runner: new Fake(parseOracleUrl('oracle://u:p@127.0.0.1:1521/FREEPDB1')), calls };
    };

    it('runs the read again in a new read-only transaction until the snapshot is late enough', async () => {
      const { runner: r, calls } = runner([tableTooNew(), tableTooNew()]);
      assert.deepEqual(await r.execute('SELECT n FROM t', {}, true), [{ N: 1 }]);
      // Every attempt is its own read-only transaction, rolled back before the next.
      assert.deepEqual(calls, [
        ...['SET TRANSACTION READ ONLY', 'SELECT n FROM t', 'ROLLBACK'],
        ...['SET TRANSACTION READ ONLY', 'SELECT n FROM t', 'ROLLBACK'],
        ...['SET TRANSACTION READ ONLY', 'SELECT n FROM t', 'ROLLBACK'],
      ]);
    });

    it('gives up after its attempts, and never retries another error or a session that is not read-only', async () => {
      const always = runner(Array.from({ length: 5 }, tableTooNew), 3);
      await assert.rejects(always.runner.execute('SELECT n FROM t', {}, true), /ORA-01466/);
      assert.equal(always.calls.filter((c) => c === 'SELECT n FROM t').length, 3);

      const other = runner([
        Object.assign(new Error('ORA-00942: table or view does not exist'), { code: 'ORA-00942' }),
      ]);
      await assert.rejects(other.runner.execute('SELECT n FROM t', {}, true), /ORA-00942/);
      assert.equal(other.calls.filter((c) => c === 'SELECT n FROM t').length, 1);

      const writable = runner([tableTooNew()]);
      await assert.rejects(writable.runner.execute('SELECT n FROM t', {}, false), /ORA-01466/);
      assert.equal(writable.calls.filter((c) => c === 'SELECT n FROM t').length, 1);
    });
  });

  it('parses oracle:// URLs without leaking credentials on error', () => {
    assert.deepEqual(parseOracleUrl('oracle://bank_app:p%23ss@127.0.0.1:51521/FREEPDB1'), {
      user: 'bank_app',
      password: 'p#ss',
      connectString: '127.0.0.1:51521/FREEPDB1',
    });
    assert.throws(
      () => parseOracleUrl('bad-secret-value'),
      (err: unknown) => {
        assert.doesNotMatch((err as Error).message, /bad-secret-value/);
        return true;
      },
    );
    assert.throws(() => parseOracleUrl('oracle://a:b@127.0.0.1:1521/'), /service name/);
  });

  it('guards non-reads and propagates readOnly flag to the runner', async () => {
    const calls: Array<{ sql: string; binds: unknown; readOnly: boolean }> = [];
    const runner: OracleRunner = {
      execute: (sql, binds, readOnly) => {
        calls.push({ sql, binds, readOnly });
        return Promise.resolve([{ ID: '9007199254740993' }]);
      },
      close: () => Promise.resolve(),
    };
    const db = OracleDb.fromRunner(runner, { readOnly: true, guard: guardDependency(staging(), 'core') });
    await assert.rejects(db.rows('DELETE FROM accounts'), WriteRefused);
    assert.equal(calls.length, 0);

    const row = await db.one('SELECT id FROM accounts WHERE id = :id', { id: '9007199254740993' });
    assert.deepEqual(row, { ID: '9007199254740993' });
    assert.equal(calls[0].readOnly, true);
    assert.equal(await db.count('SELECT id FROM accounts'), 1);

    // Without a guard a read-only session still refuses DDL and DML (Oracle commits before DDL).
    const noGuard = OracleDb.fromRunner(runner, { readOnly: true });
    await assert.rejects(noGuard.rows('TRUNCATE TABLE accounts'), /only a single SELECT runs in read-only mode/);
    await assert.rejects(noGuard.rows('DROP TABLE accounts'), /read-only mode/);
    assert.equal(calls.length, 2);
  });
});

describe('Oracle read-only check (regression strings from the cold review)', () => {
  it('refuses WITH FUNCTION / WITH PROCEDURE, whose PL/SQL can run DML or DDL', () => {
    const attack =
      "WITH FUNCTION f(p VARCHAR2 DEFAULT '\\') RETURN NUMBER IS PRAGMA AUTONOMOUS_TRANSACTION; BEGIN EXECUTE IMMEDIATE 'TRUNCATE TABLE orders'; RETURN 1; END; SELECT f(NULL) FROM dual --'";
    assert.equal(isReadOnlyOracleSql(attack), false);
    assert.equal(
      isReadOnlyOracleSql('WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual'),
      false,
    );
    // No semicolon to trip over: the declaration itself is refused.
    assert.equal(isReadOnlyOracleSql('WITH\nFUNCTION f RETURN NUMBER IS BEGIN RETURN 1 END SELECT f FROM dual'), false);
    assert.equal(isReadOnlyOracleSql('WITH /* c */ PROCEDURE p IS BEGIN NULL END SELECT 1 FROM dual'), false);
    assert.equal(isReadOnlyOracleSql('WITH c AS (SELECT 1 AS n FROM dual) SELECT n FROM c'), true);
  });

  it('reads strings the Oracle way: no backslash escapes, q-quotes, doubled quotes', () => {
    // MySQL's lexer sees `'\'` as an open string here; in Oracle it is a complete string.
    assert.equal(isReadOnlyOracleSql("SELECT '\\' AS a FROM dual; DELETE FROM t"), false);
    assert.equal(isReadOnlyOracleSql("SELECT '\\' AS a FROM dual"), true);
    for (const ok of [
      "SELECT q'[it's; DELETE FROM t]' FROM dual",
      "SELECT q'(a;b)' FROM dual",
      "SELECT Q'{a';'b}' FROM dual",
      "SELECT nq'<x;y>' FROM dual",
      "SELECT q'!a;b!' FROM dual",
      "SELECT 'it''s; DROP TABLE t' FROM dual",
      'SELECT "weird;name" FROM t',
      'SELECT a /* ; DELETE */ FROM t;',
    ])
      assert.equal(isReadOnlyOracleSql(ok), true, ok);
    for (const bad of [
      "SELECT q'[x]' FROM dual; DELETE FROM t",
      "SELECT faq'x' FROM dual; DELETE FROM t",
      "SELECT q'[unterminated FROM dual",
      "SELECT 'open",
      'SELECT 1 FROM dual /* open',
      'SELECT 1 FROM dual; SELECT 2 FROM dual',
      'INSERT INTO t VALUES (1)',
      'DELETE FROM t',
      'TRUNCATE TABLE t',
      'BEGIN NULL; END;',
      'SELECT * FROM t FOR UPDATE',
      '',
      '-- only a comment',
    ])
      assert.equal(isReadOnlyOracleSql(bad), false, bad);
  });

  it('ends a -- comment at a bare \\r', () => {
    assert.equal(isReadOnlyOracleSql('SELECT 1 FROM dual --\r; DELETE FROM t'), false);
    assert.equal(isReadOnlyOracleSql('SELECT 1 FROM dual --\r; DELETE FROM t /*\nSELECT */'), false);
    assert.equal(isReadOnlyOracleSql('SELECT 1 FROM dual --\r\nWHERE 1 = 1'), true);
  });

  it('is what OracleDb uses, with and without a guard', async () => {
    const runner: OracleRunner = { execute: () => Promise.resolve([]), close: () => Promise.resolve() };
    const db = OracleDb.fromRunner(runner, { readOnly: true });
    await assert.rejects(
      db.rows('WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual'),
      /only a single SELECT runs in read-only mode/,
    );
    await assert.rejects(db.rows("SELECT q'[x]' FROM dual; DELETE FROM t"), /read-only mode/);
    assert.deepEqual(await db.rows("SELECT q'[x;y]' FROM dual"), []);
  });
});

describe('Oracle init script', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-oracle-init-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const check = (content: string): number => {
    const file = join(dir, 'init.sql');
    writeFileSync(file, content);
    try {
      execFileSync('sh', ['-c', terminatorCheck(file)], { stdio: 'pipe' });
      return 0;
    } catch (err) {
      return (err as { status: number }).status;
    }
  };

  it('accepts a file whose last meaningful line ends with ; or is a lone /', () => {
    assert.equal(check('CREATE TABLE t (id NUMBER);\n'), 0);
    assert.equal(check('CREATE TABLE t (id NUMBER);   \n\n\n'), 0);
    assert.equal(check('CREATE TABLE t (id NUMBER);\r\n'), 0);
    assert.equal(check('BEGIN NULL; END;\n/\n'), 0);
    assert.equal(check('BEGIN NULL; END;\n/   \n\n'), 0);
    assert.equal(check('INSERT INTO t VALUES (1);\n-- the end\n'), 0);
  });

  it('refuses a file whose last statement has no terminator (sqlplus would drop it)', () => {
    assert.equal(check('CREATE TABLE t (id NUMBER)\n'), 1);
    assert.equal(check('INSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2)\n'), 1);
    assert.equal(check('BEGIN NULL; END\n'), 1);
    assert.equal(check(''), 1);
    assert.equal(check('\n\n-- only a comment\n'), 1);
  });

  it('checks USER_ERRORS after the file and rolls back on a SQL error, with no SQL.SQLCODE exit', () => {
    const command = initCommand('/vgate/init/schema.sql');
    assert.match(command, /'WHENEVER SQLERROR EXIT FAILURE ROLLBACK'/);
    assert.match(command, /'WHENEVER OSERROR EXIT FAILURE ROLLBACK'/);
    assert.doesNotMatch(command, /SQL\.SQLCODE/);
    const script = command.slice(command.indexOf('printf'));
    assert.ok(
      script.indexOf('@/vgate/init/schema.sql') < script.indexOf('user_errors'),
      'USER_ERRORS is read after the file',
    );
    assert.ok(script.indexOf('user_errors') < script.indexOf("'EXIT'"));
    assert.match(script, /RAISE_APPLICATION_ERROR\(-20999/);
    // The terminator check runs first, with the file name quoted.
    assert.ok(command.startsWith("last=$(grep -v -e '^[[:space:]]*$' -e '^[[:space:]]*--' '/vgate/init/schema.sql'"));
  });
});
