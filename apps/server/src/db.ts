/**
 * Postgres through Bun's native client (Bun.SQL): a small query interface, a transaction helper, and the
 * migrations run at startup.
 *
 * Conventions every query follows: jsonb parameters are passed as JSON text and cast with `$n::text::jsonb` (Bun
 * would store a JS string as a JSON string), and int8 values come back as strings, so callers convert with Number().
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SQL } from 'bun';
import { log } from './log.ts';

export type Row = Record<string, any>;

export interface QueryResult<T extends Row = Row> {
  rows: T[];
  rowCount: number;
}

/** Anything a query can run on: the pool or a transaction. */
export interface Queryable {
  query<T extends Row = Row>(text: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface Tx extends Queryable {
  readonly inTransaction: true;
}

export interface Db extends Queryable {
  readonly sql: SQL;
  end(): Promise<void>;
}

function wrap(runner: { unsafe(text: string, params?: unknown[]): Promise<unknown> }) {
  return async <T extends Row = Row>(text: string, params: unknown[] = []): Promise<QueryResult<T>> => {
    const result = (await runner.unsafe(text, params)) as T[] & { count?: number | null };
    return { rows: [...result], rowCount: result.count ?? result.length };
  };
}

export function createPool(url: string, max = 20, applicationName = 'vgate-server'): Db {
  // No JIT: these are short OLTP queries, and the planner's (over)estimate for the change aggregates would otherwise
  // spend seconds compiling a query that runs in milliseconds. The application name tells pools apart in pg_stat_activity.
  const sql = new SQL({
    url,
    max,
    idleTimeout: 30,
    connection: { jit: 'off', application_name: applicationName },
  });
  return { sql, query: wrap(sql), end: () => sql.close() };
}

export async function transaction<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.sql.begin(async (inner) => fn({ query: wrap(inner), inTransaction: true })) as Promise<T>;
}

/** Whether an error is Postgres's unique_violation (Bun puts the SQLSTATE in `errno`). */
export function isUniqueViolation(error: unknown): boolean {
  const e = error as { errno?: unknown; code?: unknown } | null;
  return e?.errno === '23505' || e?.code === '23505';
}

/** Advisory lock keys: one place, so two features never share one by accident. */
export const LOCKS = {
  migrations: 7_461_001,
  audit: 7_461_002,
  blobGc: 7_461_003,
  setup: 7_461_004,
  /** With hashtext(project || ':' || sha) as the second key: one GitHub status delivery per commit at a time. */
  githubStatus: 7_461_005,
  /** The hourly agent audit (agents.ts runAgentAudit): one replica at a time. */
  agentAudit: 7_461_006,
  /** With hashtext(project id) as the second key: one stage ladder write per project at a time (routes/stages.ts). */
  stageLadder: 7_461_007,
} as const;

export async function migrationFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
}

/**
 * Applies every migration not yet applied, in order, each in its own transaction, under an advisory lock so two
 * replicas starting together do not race. Runs on its own connection (VGATE_MIGRATIONS_DATABASE_URL when the runtime
 * role does not own the schema).
 */
export async function migrate(url: string, dir: string): Promise<string[]> {
  const files = await migrationFiles(dir);
  const sql = new SQL({ url, max: 1 });
  const applied: string[] = [];
  try {
    const conn = await sql.reserve();
    try {
      await conn.unsafe('SELECT pg_advisory_lock($1)', [LOCKS.migrations]);
      await conn.unsafe(
        'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
      );
      const rows = (await conn.unsafe('SELECT name FROM schema_migrations')) as { name: string }[];
      const done = new Set(rows.map((r) => r.name));
      for (const name of files) {
        if (done.has(name)) continue;
        const text = await readFile(join(dir, name), 'utf8');
        await conn.unsafe('BEGIN');
        try {
          await conn.unsafe(text);
          await conn.unsafe('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
          await conn.unsafe('COMMIT');
        } catch (error) {
          await conn.unsafe('ROLLBACK');
          throw new Error(`migration ${name} failed: ${(error as Error).message}`);
        }
        applied.push(name);
        log('info', 'migration applied', { name });
      }
    } finally {
      await conn.unsafe('SELECT pg_advisory_unlock($1)', [LOCKS.migrations]).catch(() => undefined);
      conn.release();
    }
  } finally {
    await sql.close();
  }
  return applied;
}

/** Whether every migration file has been applied (readiness). */
export async function migrationsCurrent(db: Queryable, dir: string): Promise<boolean> {
  const files = await migrationFiles(dir);
  const { rows } = await db.query('SELECT name FROM schema_migrations');
  const done = new Set(rows.map((r) => r.name as string));
  return files.every((f) => done.has(f));
}
