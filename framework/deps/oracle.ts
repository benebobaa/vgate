/**
 * Read access to an Oracle database, for asserting what a call wrote (or did not write). Uses `oracledb` strictly in
 * pure-JavaScript THIN mode (never calls `initOracleClient`, requires no Oracle Instant Client binaries, and bundles
 * cleanly with `bun build --compile`).
 *
 * Type rules: NUMBER comes back as its exact text (`.5` as `0.5`). DATE and every TIMESTAMP variant come back as text
 * that the DATABASE produced: thin mode would hand them over as JS Dates (whole milliseconds, no time zone, built and
 * read in the runner's zone), so a SELECT that returns such a column is described first (`getStatementInfo`, parse
 * only) and run as `SELECT "A", TO_CHAR("D", fmt) AS "D" FROM (<your query>)`: DATE as `YYYY-MM-DD HH24:MI:SS`,
 * TIMESTAMP(n) as `YYYY-MM-DD HH24:MI:SS.FF<n>`, TIMESTAMP WITH TIME ZONE with ` TZH:TZM`, TIMESTAMP WITH LOCAL TIME
 * ZONE in UTC with ` +00:00`. Nothing goes through a JS Date. (A result with two columns of the same name that includes
 * a date column cannot be wrapped and throws: alias the columns.)
 *
 * Read-only on shared environments: `SET TRANSACTION READ ONLY` before every query (rolled back in `finally`), so the
 * server refuses DML with ORA-01456, AND anything but a single SELECT (or WITH ... SELECT without PL/SQL declarations)
 * is refused client-side (`isReadOnlyOracleSql` + `guard`), because Oracle commits implicitly before DDL, which would
 * end the read-only transaction first. A function that commits through an autonomous transaction is not caught. Column
 * names come back as Oracle upper-cases them.
 *
 * Limits (known, not handled): a JS `Date` bind goes through the driver's local-time conversion (bind a string and
 * TO_DATE/TO_TIMESTAMP it instead), and the read-only mode relies on the checks above, not on a database user that is
 * read-only by permission: where that matters, connect with such a user.
 */
import oracledb from 'oracledb';
import type { BindParameters, Connection, ExecuteOptions, FetchTypeResponse, Metadata, Pool } from 'oracledb';
import type { DependencyGuard } from '../http/write-guard.ts';

export type Row = Record<string, unknown>;
export type OracleBinds = Record<string, unknown> | unknown[];

export interface OracleOptions {
  /** Runs every query inside `SET TRANSACTION READ ONLY` on the server (shared environment). */
  readOnly?: boolean;
  /** Runs before a statement that is not a plain read (`<dependency>:write`). */
  guard?: DependencyGuard;
}

export interface ParsedOracleUrl {
  user: string;
  password: string;
  connectString: string;
}

/** Parses `oracle://user:password@host:port/service` without leaking credentials on error. */
export function parseOracleUrl(url: string): ParsedOracleUrl {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('oracle: invalid connection URL');
  }
  if (parsed.protocol.toLowerCase() !== 'oracle:')
    throw new Error(`oracle: expected oracle:// URL (got ${parsed.protocol})`);
  if (!parsed.hostname) throw new Error('oracle: URL must include a host');
  const port = parsed.port ? Number(parsed.port) : 1521;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('oracle: URL port must be 1-65535');
  const service = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!service) throw new Error('oracle: URL must include a service name in the path (e.g. /FREEPDB1)');
  return {
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    connectString: `${parsed.hostname}:${port}/${service}`,
  };
}

/** Oracle prints a NUMBER below 1 without its leading zero (`.5`, `-.25`); `0.5` is what every other tool shows. */
export function numberText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : JSON.stringify(value);
  return text.replace(/^(-?)\./, '$10.');
}

const DATE_TYPES = [
  oracledb.DB_TYPE_DATE,
  oracledb.DB_TYPE_TIMESTAMP,
  oracledb.DB_TYPE_TIMESTAMP_TZ,
  oracledb.DB_TYPE_TIMESTAMP_LTZ,
];

/** The part of a column's metadata the helper reads. */
export type ColumnInfo = Pick<Metadata<unknown>, 'name' | 'dbType' | 'scale' | 'precision'>;

const isDateType = (m: ColumnInfo): boolean => DATE_TYPES.some((t) => t.num === m.dbType?.num);

/**
 * How `oracledb` returns a column so that nothing is rounded or shifted: NUMBER as exact text. A date column never
 * reaches this handler as a date: dates are wrapped in TO_CHAR before the query runs (see dateSelect), so one that does
 * arrive means the wrapping was skipped, and is an error rather than a Date that looks right.
 */
export function oracleFetchTypeHandler(metaData: Metadata<unknown>): FetchTypeResponse | undefined {
  if (metaData.dbType?.num === oracledb.DB_TYPE_NUMBER.num) return { type: oracledb.STRING, converter: numberText };
  if (isDateType(metaData))
    throw new Error(
      `oracle: column ${metaData.name} is a date/time type that was not converted by the database; this is a bug in the helper`,
    );
  return undefined;
}

const quoteName = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Fraction digits of a TIMESTAMP column: its declared precision, or all nine when the driver did not say. */
function fractionDigits(m: ColumnInfo): number {
  const digits = m.scale ?? m.precision;
  return digits === undefined || !Number.isInteger(digits) || digits < 0 || digits > 9 ? 9 : digits;
}

/** The select-list expression that makes the database print one column as text; undefined for a column of another type. */
function dateExpression(m: ColumnInfo): string | undefined {
  const col = quoteName(m.name);
  const num = m.dbType?.num;
  const fraction = (n: number) => (n > 0 ? `.FF${n}` : '');
  if (num === oracledb.DB_TYPE_DATE.num) return `TO_CHAR(${col}, 'YYYY-MM-DD HH24:MI:SS')`;
  if (num === oracledb.DB_TYPE_TIMESTAMP.num)
    return `TO_CHAR(${col}, 'YYYY-MM-DD HH24:MI:SS${fraction(fractionDigits(m))}')`;
  if (num === oracledb.DB_TYPE_TIMESTAMP_TZ.num)
    return `TO_CHAR(${col}, 'YYYY-MM-DD HH24:MI:SS${fraction(fractionDigits(m))} TZH:TZM')`;
  if (num === oracledb.DB_TYPE_TIMESTAMP_LTZ.num)
    return `TO_CHAR(SYS_EXTRACT_UTC(CAST(${col} AS TIMESTAMP WITH TIME ZONE)), 'YYYY-MM-DD HH24:MI:SS${fraction(fractionDigits(m))}') || ' +00:00'`;
  return undefined;
}

/**
 * The query to run for a SELECT whose columns are `columns`: the query itself when it returns no date column, else the
 * query wrapped so the database formats every date column. Throws when the columns cannot be told apart by name.
 */
export function dateSelect(sql: string, columns: ColumnInfo[]): string {
  if (!columns.some(isDateType)) return sql;
  const names = columns.map((m) => m.name);
  const duplicate = names.find((name, i) => names.indexOf(name) !== i);
  if (duplicate !== undefined)
    throw new Error(
      `oracle: the result has more than one column named ${duplicate} and a date column, so it cannot be read exactly; give each column its own alias`,
    );
  const list = columns.map((m) => {
    const expression = dateExpression(m);
    return expression ? `${expression} AS ${quoteName(m.name)}` : quoteName(m.name);
  });
  // The newline keeps a trailing `-- comment` of the query from swallowing the closing parenthesis.
  return `SELECT ${list.join(', ')} FROM (\n${sql.trim().replace(/;\s*$/, '')}\n)`;
}

const SESSION_NLS_SQL =
  "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' " +
  "NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF6' " +
  "NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF6 TZH:TZM' " +
  "NLS_NUMERIC_CHARACTERS = '.,'";

export interface OracleRunner {
  execute(sql: string, binds: OracleBinds, readOnly: boolean): Promise<Row[]>;
  close(): Promise<void>;
}

export class ThinOracleRunner implements OracleRunner {
  private poolPromise: Promise<Pool> | undefined;
  private closed = false;
  /** @internal How often a read-only read meeting ORA-01466 runs again (about 5 s in all); tests shorten the delay. */
  protected snapshotRetry = { attempts: 10, delayMs: 500 };

  constructor(private readonly cfg: ParsedOracleUrl) {}

  /** @internal Overridden by unit tests to hand out a fake pool. */
  protected pool(): Promise<Pool> {
    if (this.closed) return Promise.reject(new Error('oracle: connection pool is closed'));
    if (!this.poolPromise) {
      this.poolPromise = oracledb.createPool({
        user: this.cfg.user,
        password: this.cfg.password,
        connectString: this.cfg.connectString,
        poolMin: 0,
        poolMax: 2,
        poolIncrement: 1,
        sessionCallback: (connection: Connection, _requestedTag: string, done: (error?: Error) => void) => {
          connection.execute(SESSION_NLS_SQL).then(
            () => done(),
            (err: unknown) => done(err instanceof Error ? err : new Error(String(err))),
          );
        },
      });
    }
    return this.poolPromise;
  }

  async execute(sql: string, binds: OracleBinds, readOnly: boolean): Promise<Row[]> {
    const pool = await this.pool();
    const conn = await pool.getConnection();
    const opts: ExecuteOptions = {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
      fetchTypeHandler: oracleFetchTypeHandler,
      autoCommit: !readOnly,
    };
    const prepare = async (): Promise<string> => {
      // Parse only: tells the column types without running the query. Only a SELECT has columns to look at.
      const info = await conn.getStatementInfo(sql);
      return info.statementType === oracledb.STMT_TYPE_SELECT && info.metaData ? dateSelect(sql, info.metaData) : sql;
    };
    try {
      for (let attempt = 1; ; attempt++) {
        if (readOnly) {
          // Server-enforced read-only transaction: Oracle refuses any write with ORA-01456.
          await conn.execute('SET TRANSACTION READ ONLY');
        }
        try {
          const result = await conn.execute<Row>(await prepare(), binds as BindParameters, opts);
          return (result.rows ?? []).map((row) => ({ ...row }));
        } catch (error) {
          // ORA-01466: a read-only transaction may not read a table whose definition is newer than its snapshot (a
          // table created or altered in the last few seconds, as a migration or init.sql just did). It passes once the
          // snapshot is later, so the read runs again in a new read-only transaction; it is a read, so running it again
          // cannot change what it finds. Seen on CI right after init.sql.
          const retry = readOnly && (error as { code?: string }).code === 'ORA-01466';
          if (!retry || attempt >= this.snapshotRetry.attempts) throw error;
        } finally {
          if (readOnly) await conn.rollback().catch(() => undefined);
        }
        await new Promise((resolve) => setTimeout(resolve, this.snapshotRetry.delayMs));
      }
    } finally {
      await conn.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (!this.poolPromise) return;
    const pool = await this.poolPromise.catch(() => undefined);
    this.poolPromise = undefined;
    if (pool) await pool.close(0).catch(() => undefined);
  }
}

/**
 * Strips Oracle string literals (`'...'` with `''` as the only escape, `q'[...]'` and the other q-quote delimiters,
 * `nq'...'`), quoted names (`"..."`) and comments (`--` to the end of the line, `/* ... *\/`, which does not nest)
 * so none of them can hide a statement. Oracle has no backslash escapes: `'\'` is a complete string. Undefined when a
 * string, name or comment is not closed.
 */
function oracleCode(sql: string): string | undefined {
  const isWord = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_$#]/.test(ch);
  const QUOTE_CLOSER: Record<string, string> = { '[': ']', '{': '}', '(': ')', '<': '>' };
  let code = '';
  for (let i = 0; i < sql.length;) {
    const c = sql[i];
    const qMatch = !isWord(sql[i - 1]) ? /^n?q'/i.exec(sql.slice(i, i + 3)) : null;
    const delimiter = qMatch ? sql[i + qMatch[0].length] : undefined;
    if (qMatch && delimiter !== undefined && !/\s/.test(delimiter)) {
      const end = sql.indexOf(`${QUOTE_CLOSER[delimiter] ?? delimiter}'`, i + qMatch[0].length + 1);
      if (end < 0) return undefined;
      code += ' ? ';
      i = end + 2;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      for (;;) {
        if (j >= sql.length) return undefined;
        if (sql[j] === c) {
          if (sql[j + 1] === c) j += 2;
          else break;
        } else j += 1;
      }
      code += c === "'" ? ' ? ' : ' name ';
      i = j + 1;
    } else if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) return undefined;
      code += ' ';
      i = end + 2;
    } else if (sql.startsWith('--', i)) {
      const end = sql.slice(i).search(/[\r\n]/);
      i = end < 0 ? sql.length : i + end;
    } else {
      code += c;
      i += 1;
    }
  }
  return code.trim();
}

/**
 * True only for one Oracle SELECT (or WITH ... SELECT) statement, read with Oracle's own lexer (not MySQL's). Refused:
 * several statements, `WITH FUNCTION` / `WITH PROCEDURE` (PL/SQL declared in the query: its body can run DML or DDL
 * and commit autonomously), `FOR UPDATE` (row locks) and anything that does not start with SELECT or WITH.
 */
export function isReadOnlyOracleSql(sql: string): boolean {
  const code = oracleCode(sql);
  if (code === undefined) return false;
  const text = code.replace(/;\s*$/, '');
  if (text === '' || text.includes(';')) return false;
  if (!/^\(*\s*(SELECT|WITH)(?![A-Za-z0-9_$#])/i.test(text)) return false;
  if (/^WITH\s+(FUNCTION|PROCEDURE)(?![A-Za-z0-9_$#])/i.test(text)) return false;
  return !/\bFOR\s+UPDATE\b/i.test(text);
}

export class OracleDb {
  private constructor(
    private readonly runner: OracleRunner,
    private readonly readOnly: boolean,
    private readonly guard: DependencyGuard,
  ) {}

  /** `oracle://user:password@host:port/service` (pure-JS thin mode only). */
  static connect(url: string, options: OracleOptions = {}): OracleDb {
    if (!oracledb.thin) throw new Error('oracle: oracledb must run in pure-JS thin mode');
    const cfg = parseOracleUrl(url);
    return new OracleDb(new ThinOracleRunner(cfg), options.readOnly === true, options.guard ?? (() => undefined));
  }

  /** @internal For unit tests injecting a fake runner without a live Oracle instance. */
  static fromRunner(runner: OracleRunner, options: OracleOptions = {}): OracleDb {
    return new OracleDb(runner, options.readOnly === true, options.guard ?? (() => undefined));
  }

  async rows(sql: string, binds: OracleBinds = []): Promise<Row[]> {
    if (!isReadOnlyOracleSql(sql)) {
      this.guard('write');
      if (this.readOnly)
        throw new Error(
          'oracle: only a single SELECT runs in read-only mode (DDL would commit the read-only transaction)',
        );
    }
    return await this.runner.execute(sql, binds, this.readOnly);
  }

  /** The single row a query returns; throws on zero or several, naming the count. */
  async one(sql: string, binds: OracleBinds = []): Promise<Row> {
    const rows = await this.rows(sql, binds);
    if (rows.length !== 1) throw new Error(`Expected one row, got ${rows.length}: ${sql}`);
    return rows[0];
  }

  async count(sql: string, binds: OracleBinds = []): Promise<number> {
    return (await this.rows(sql, binds)).length;
  }

  async close(): Promise<void> {
    await this.runner.close();
  }
}
