/**
 * One adapter per database kind: it runs an invariant's query and hands back the violating rows. Whatever the engine,
 * an adapter holds three promises (docs/invariants.md):
 *
 *   - its own connection, never the application's, opened for the call and closed after it;
 *   - the session is read-only, enforced by the DATABASE (not by the client), and the transaction is always rolled
 *     back, so the query cannot change anything even if it is not what it looks like; the statement is sent so that the
 *     server itself refuses a second command in it (PostgreSQL: the extended protocol; MySQL: no multipleStatements);
 *   - at most `limit` rows come back, and `truncated` says whether a further one existed; with `countOnly` no value
 *     leaves the database at all, only how many rows there were.
 *
 * A failure (cannot connect, timeout, a syntax error) is thrown, never an empty result: the runner reads it as
 * `inconclusive`. Values come back as the server's own text (numbers, dates, decimals and big integers never pass
 * through a JavaScript number or a Date shifted into the runner's time zone).
 *
 * Adding a kind (mariadb, mssql, oracle, clickhouse...): write an `Adapter` factory and register it in ADAPTERS under
 * the kind's name, once its dependency helper exists.
 */
import mysql from 'mysql2/promise';
import pg from 'pg';
import { singleStatements } from '../deps/mysql.ts';

export type Row = Record<string, string | null>;

export interface ViolationOptions {
  /** Rows to return at most. */
  limit: number;
  timeoutMs: number;
  /** PostgreSQL: the schema(s) the query's names resolve in (`environments.<env>.db.schema`), as `search_path`. */
  schema?: string;
  /** Fetch no values, only count: a shared environment's data never leaves its database. */
  countOnly?: boolean;
}

export interface Violations {
  /** The violating rows (at most `limit`), as text; empty with `countOnly`. */
  rows: Row[];
  /** True when more than `limit` rows violated the rule. */
  truncated: boolean;
  /** How many violating rows were found, at most `limit`; absent: `rows.length`. */
  count?: number;
}

export interface Adapter {
  violations(sql: string, options: ViolationOptions): Promise<Violations>;
  close(): Promise<void>;
}

export type AdapterFactory = (url: string) => Adapter;

/** The query as a subquery that returns at most `limit + 1` rows (one more than reported, to know it was cut). */
export function wrapQuery(sql: string, limit: number, countOnly = false): string {
  // The newlines keep a trailing `-- comment` of the query from swallowing the closing parenthesis.
  return `SELECT ${countOnly ? '1 AS violation' : '*'} FROM (\n${sql}\n) AS vgate_violations LIMIT ${limit + 1}`;
}

/** `app` or `app, public` as a quoted `search_path` value; throws on anything that is not a list of plain names. */
export function searchPath(schema: string): string {
  const names = schema.split(',').map((name) => name.trim());
  if (names.some((name) => !/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(name)))
    throw new Error(`db.schema ${JSON.stringify(schema)} must be one or more plain schema names separated by commas`);
  return names.map((name) => `"${name}"`).join(', ');
}

/** A value as text, whatever the driver handed over. */
export function asText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'invalid date' : value.toISOString();
  if (Buffer.isBuffer(value)) return `<${value.length} bytes>`;
  return JSON.stringify(value);
}

function cut(rows: Array<Record<string, unknown>>, limit: number, countOnly: boolean): Violations {
  return {
    rows: countOnly
      ? []
      : rows.slice(0, limit).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, asText(v)]))),
    truncated: rows.length > limit,
    count: Math.min(rows.length, limit),
  };
}

const rawText = () => (value: string) => value;

/** Waits for `promise`, but not longer than `ms`: a dead network must not hang the run. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * PostgreSQL: `BEGIN READ ONLY` plus `default_transaction_read_only` on the session, `SET LOCAL` of the statement,
 * lock and idle-in-transaction timeouts, of `standard_conforming_strings` (so a backslash in '...' is what the load-time
 * check read) and of `search_path` when the environment names a schema, always `ROLLBACK`. The server refuses any write
 * in a read-only transaction. The query is sent over the extended protocol (`queryMode: 'extended'`): PostgreSQL
 * itself answers "cannot insert multiple commands into a prepared statement" to a second command, so a text that
 * smuggles `COMMIT; BEGIN READ WRITE; ...` past every client-side check still runs nothing.
 */
export const postgresAdapter: AdapterFactory = (url) => ({
  async violations(sql, { limit, timeoutMs, schema, countOnly = false }) {
    const path = schema === undefined ? undefined : searchPath(schema);
    const client = new pg.Client({
      connectionString: url,
      connectionTimeoutMillis: Math.min(timeoutMs, 15_000),
      query_timeout: timeoutMs + 2_000,
      options: '-c default_transaction_read_only=on',
      // Every value as the server's text: no JavaScript number for a bigint or numeric, no Date for a timestamp.
      types: { getTypeParser: rawText } as unknown as pg.ClientConfig['types'],
    });
    // A connection that breaks after the query started must not crash the process with an unhandled error event.
    client.on('error', () => undefined);
    try {
      await client.connect();
      await client.query('BEGIN READ ONLY');
      await client.query(
        [
          `SET LOCAL statement_timeout = ${Math.trunc(timeoutMs)}`,
          "SET LOCAL lock_timeout = '1s'",
          `SET LOCAL idle_in_transaction_session_timeout = ${Math.trunc(timeoutMs) + 5_000}`,
          "SET LOCAL standard_conforming_strings = 'on'",
          ...(path === undefined ? [] : [`SET LOCAL search_path = ${path}`]),
        ].join('; '),
      );
      // `queryMode` is pg's (>= 8.15) and not yet in @types/pg.
      const config = { text: wrapQuery(sql, limit, countOnly), queryMode: 'extended' } as pg.QueryConfig;
      const result = await client.query(config);
      return cut(result.rows as Array<Record<string, unknown>>, limit, countOnly);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await within(client.end(), 2_000, 'closing the connection').catch(() => undefined);
    }
  },
  async close() {},
});

/**
 * MySQL: `START TRANSACTION READ ONLY`, the session's `max_execution_time` (SELECT statements only: this is one) and
 * one-second lock waits (`innodb_lock_wait_timeout`, `lock_wait_timeout`), always `ROLLBACK`. The URL loses `multipleStatements` and `flags`, so a second statement cannot end the read-only
 * transaction. Decimals and big integers come back as text, dates as the stored text.
 */
export const mysqlAdapter: AdapterFactory = (url) => ({
  async violations(sql, { limit, timeoutMs, countOnly = false }) {
    const connection = await within(
      mysql.createConnection({
        uri: singleStatements(url),
        dateStrings: true,
        supportBigNumbers: true,
        bigNumberStrings: true,
        decimalNumbers: false,
        multipleStatements: false,
        connectTimeout: Math.min(timeoutMs, 15_000),
      }),
      Math.min(timeoutMs, 15_000) + 2_000,
      'connecting',
    );
    connection.on('error', () => undefined);
    try {
      await connection.query(
        `SET SESSION max_execution_time = ${Math.trunc(timeoutMs)}, innodb_lock_wait_timeout = 1, lock_wait_timeout = 1`,
      );
      await connection.query('START TRANSACTION READ ONLY');
      const [rows] = await connection.query({ sql: wrapQuery(sql, limit, countOnly), timeout: timeoutMs + 2_000 });
      return cut(rows as Array<Record<string, unknown>>, limit, countOnly);
    } finally {
      await connection.query('ROLLBACK').catch(() => undefined);
      await within(connection.end(), 2_000, 'closing the connection').catch(() => connection.destroy());
    }
  },
  async close() {},
});

/** The kinds invariants can run against, by the kind's name in service.yaml. */
export const ADAPTERS: Record<string, AdapterFactory> = {
  postgres: postgresAdapter,
  mysql: mysqlAdapter,
};
