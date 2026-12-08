/**
 * Read access to a Microsoft SQL Server database, for asserting what a call wrote (or did not write). Parameterised
 * queries only (named `@name` or positional `?` rewritten to `@p1, @p2, ...`).
 *
 * Type rules (mssql-values.ts): BIGINT, DECIMAL/NUMERIC, MONEY/SMALLMONEY, DATE, TIME, DATETIME/SMALLDATETIME/DATETIME2
 * and DATETIMEOFFSET all come back as plain strings (UTC wall-clock fields with `useUTC: true`, never shifted into the
 * runner's time zone; the fraction has the column's own number of digits). tedious decodes TDS DECIMAL/NUMERIC and
 * MONEY through IEEE 754 float64, so a value with more than 15 significant digits, or of 1e21 or more, cannot be
 * returned exactly: the helper then throws naming the column (fail closed, never a rounded number) and the query
 * should `CAST(column AS VARCHAR(40))` in SQL.
 *
 * TLS: the certificate of a server on 127.0.0.1/localhost (the sealed environment's own) is trusted without a check;
 * any other host's certificate is validated, unless the URL says `?trustServerCertificate=true`.
 *
 * Read-only on shared environments: SQL Server has no read-only session mode. When `readOnly` is true, anything but a
 * single SELECT is refused client-side (`isReadOnlySql` + `isReadOnlyTSql` + `guard`) AND every query runs inside an
 * explicit transaction that is always rolled back (`BEGIN TRANSACTION` ... `ROLLBACK TRANSACTION`), so even a
 * side-effecting call cannot commit changes. A function with a side effect outside the transaction is not caught.
 *
 * Limits (known, not handled): a JS `Date` parameter is sent as DATETIMEOFFSET at its UTC instant; DATETIMEOFFSET
 * columns come back at that instant in UTC (the stored offset is dropped); and the read-only mode relies on the checks
 * above, not on a database user that is read-only by permission: where that matters, connect with such a user.
 */
import { isReadOnlySql, type DependencyGuard } from '../http/write-guard.ts';
import { mssqlRunner } from './mssql-runner.ts';
import type { MsSqlRunner, Row } from './mssql-values.ts';

export { normalizeMsSqlValue, parseMsSqlUrl, type ParsedMsSqlUrl } from './mssql-values.ts';
export type { MsSqlRunner, Row } from './mssql-values.ts';
export type MsSqlParams = Record<string, unknown> | unknown[];

export interface MsSqlOptions {
  /** Refuses non-reads client-side AND rolls back every query's transaction on a shared environment. */
  readOnly?: boolean;
  /** Runs before a statement that is not a plain read (`<dependency>:write`). */
  guard?: DependencyGuard;
}

/**
 * Index just past the block comment that starts at `start` (`/*`). T-SQL block comments nest, so `/* /* *\/ ' *\/` is
 * one comment; undefined when it is never closed.
 */
function blockCommentEnd(sql: string, start: number): number | undefined {
  let depth = 0;
  for (let i = start; i < sql.length;) {
    if (sql.startsWith('/*', i)) {
      depth += 1;
      i += 2;
    } else if (sql.startsWith('*/', i)) {
      depth -= 1;
      i += 2;
      if (depth === 0) return i;
    } else i += 1;
  }
  return undefined;
}

/** Index of the end of the line a `--` comment starts on (the `\r` or `\n` itself); the end of the text if none. */
function lineEnd(sql: string, from: number): number {
  const end = sql.slice(from).search(/[\r\n]/);
  return end < 0 ? sql.length : from + end;
}

/**
 * Rewrites positional `?` placeholders outside single-quoted strings, bracketed/double-quoted identifiers and SQL
 * comments into `@p1`, `@p2`, ... and returns the bound named map. When `params` is already a named record, returns
 * the SQL unchanged.
 */
export function bindMsSqlParams(
  sql: string,
  params: MsSqlParams = [],
): { sql: string; named: Record<string, unknown> } {
  if (!Array.isArray(params)) return { sql, named: params };
  if (params.length === 0) return { sql, named: {} };
  let out = '';
  let index = 0;
  for (let i = 0; i < sql.length;) {
    const c = sql[i];
    if (c === "'") {
      out += c;
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            out += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
    } else if (c === '"' || c === '[') {
      // `]]` inside [brackets] and `""` inside "quotes" are an escaped closer, not the end of the name.
      const close = c === '[' ? ']' : '"';
      out += c;
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        i += 1;
        if (sql[i - 1] === close) {
          if (sql[i] === close) {
            out += close;
            i += 1;
            continue;
          }
          break;
        }
      }
    } else if (sql.startsWith('--', i)) {
      const end = lineEnd(sql, i);
      out += sql.slice(i, end);
      i = end;
    } else if (sql.startsWith('/*', i)) {
      const end = blockCommentEnd(sql, i);
      if (end === undefined) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end);
      i = end;
    } else if (c === '?') {
      index += 1;
      out += `@p${index}`;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  const named: Record<string, unknown> = {};
  if (index === 0) {
    // Caller wrote `@p1`, `@p2`, ... explicitly with an array of values.
    params.forEach((value, i) => {
      named[`p${i + 1}`] = value;
    });
  } else {
    if (index !== params.length)
      throw new Error(`mssql: SQL has ${index} positional placeholder(s), got ${params.length} parameter(s)`);
    params.forEach((value, i) => {
      named[`p${i + 1}`] = value;
    });
  }
  return { sql: out, named };
}

/**
 * The statement as T-SQL reads it, for isReadOnlyTSql: string literals, `[bracketed]` and "quoted" names blanked,
 * comments dropped. Undefined when that is not clear (an unterminated string, name or comment).
 */
function tsqlCode(sql: string): string | undefined {
  let code = '';
  for (let i = 0; i < sql.length;) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '[') {
      const close = c === '[' ? ']' : c;
      let j = i + 1;
      for (;;) {
        if (j >= sql.length) return undefined;
        if (sql[j] === close) {
          if (sql[j + 1] === close) j += 2;
          else break;
        } else j += 1;
      }
      code += ' ? ';
      i = j + 1;
    } else if (sql.startsWith('/*', i)) {
      const end = blockCommentEnd(sql, i);
      if (end === undefined) return undefined;
      code += ' ';
      i = end;
    } else if (sql.startsWith('--', i)) {
      i = lineEnd(sql, i);
    } else {
      code += c;
      i += 1;
    }
  }
  return code.trim();
}

const TSQL_WRITING =
  /\b(INSERT|UPDATE|DELETE|MERGE|INTO|DROP|TRUNCATE|ALTER|CREATE|EXEC|EXECUTE|GRANT|REVOKE|DENY|BACKUP|RESTORE|DBCC|KILL|SHUTDOWN|RECONFIGURE|USE|SET|DECLARE|BEGIN|COMMIT|ROLLBACK|SAVE|TRAN|TRANSACTION|BULK|OPENROWSET|OPENQUERY|OPENDATASOURCE|WRITETEXT|UPDATETEXT|READTEXT)\b|\bNEXT\s+VALUE\s+FOR\b|\b(xp|sp)_\w+/i;

/**
 * True only for one T-SQL SELECT (or WITH ... SELECT) statement with no writing, DDL, EXEC, transaction-control or
 * SELECT ... INTO keyword and no `NEXT VALUE FOR` (a sequence moves outside any transaction). Stricter than
 * isReadOnlySql, which parses MySQL: T-SQL runs `SELECT 1 DROP TABLE t` as two statements without a `;`, and
 * `SELECT 1 COMMIT` would commit the transaction the read-only session relies on.
 */
export function isReadOnlyTSql(sql: string): boolean {
  const text = tsqlCode(sql);
  if (text === undefined || text.replace(/;\s*$/, '').includes(';')) return false;
  const first = /^\(*\s*([a-z]+)/i.exec(text)?.[1]?.toUpperCase();
  if (first !== 'SELECT' && first !== 'WITH') return false;
  return !TSQL_WRITING.test(text);
}

export class MsSqlDb {
  private constructor(
    private readonly runner: MsSqlRunner,
    private readonly readOnly: boolean,
    private readonly guard: DependencyGuard,
  ) {}

  /** `mssql://user:password@host:port/database` */
  static connect(url: string, options: MsSqlOptions = {}): MsSqlDb {
    return new MsSqlDb(mssqlRunner(url), options.readOnly === true, options.guard ?? (() => undefined));
  }

  /** @internal For unit tests injecting a fake runner without a live SQL Server. */
  static fromRunner(runner: MsSqlRunner, options: MsSqlOptions = {}): MsSqlDb {
    return new MsSqlDb(runner, options.readOnly === true, options.guard ?? (() => undefined));
  }

  async rows(sql: string, params: MsSqlParams = []): Promise<Row[]> {
    if (!isReadOnlySql(sql) || !isReadOnlyTSql(sql)) {
      this.guard('write');
      if (this.readOnly)
        throw new Error('mssql: only a single SELECT runs in read-only mode (SQL Server has no read-only session)');
    }
    const { sql: boundSql, named } = bindMsSqlParams(sql, params);
    return await this.runner.execute(boundSql, named, this.readOnly);
  }

  /** The single row a query returns; throws on zero or several, naming the count. */
  async one(sql: string, params: MsSqlParams = []): Promise<Row> {
    const rows = await this.rows(sql, params);
    if (rows.length !== 1) throw new Error(`Expected one row, got ${rows.length}: ${sql}`);
    return rows[0];
  }

  async count(sql: string, params: MsSqlParams = []): Promise<number> {
    return (await this.rows(sql, params)).length;
  }

  async close(): Promise<void> {
    await this.runner.close();
  }
}
