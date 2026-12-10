/**
 * Work counters for `vgate resources` (docs/resources.md): how much work the dependencies did while a workload ran.
 * A change can stay fast on a small test database and still do far more work than before (a query per item of a list,
 * a second call to a provider per request), and work counts are close to deterministic, so they can block.
 *
 *   queries   statements a database ran. Postgres: `pg_stat_statements` (the catalog's postgres kind loads it for a
 *             resources run only, `measure` in its context); MySQL and MariaDB: the server's `Questions` counter
 *             (https://dev.mysql.com/doc/refman/8.4/en/server-status-variables.html#statvar_Questions). Every other
 *             engine is `unsupported`: named, never counted as zero.
 *   calls     requests a stubbed dependency's journal holds: WireMock's `GET /__admin/requests` (http-stub, soap-stub),
 *             vgate's ISO 8583 simulator's `GET /__admin/requests`, vgate's gRPC simulator's `GET /__admin/journal`.
 *
 * A counter is read as a snapshot; the work between two snapshots is the difference. A reading that cannot be taken, a
 * counter that went backwards (a journal cleared, a server restarted) or a Postgres statistics table that evicted
 * entries in between is `null`: unmeasured, never zero. Reading a counter costs statements of its own, so a meter
 * measures that overhead first (the smallest difference between back-to-back snapshots) and takes it off.
 *
 * Per-test attribution: an automatic fixture (framework/fixtures.ts) snapshots around every test and appends one line
 * to the work feed. The lines are only attributable when the tests run one at a time (one worker), which a resources
 * run arranges for. This module holds the readers, the feed and the pure aggregation; framework/resources/analyze.ts
 * judges.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { EnvironmentConfig } from '../config.ts';
import type { RoundWork, WorkCounts, WorkUnit } from './types.ts';

/** Set (to 1) by `vgate resources` for the tests it runs: the work fixture then writes the feed. */
export const WORK_FEED_ENV = 'VGATE_WORK_FEED';

/** Engines whose statements nothing here counts: they are named in the report, never treated as zero. */
const UNSUPPORTED_ENGINES = new Set([
  'mongodb',
  'mssql',
  'oracle',
  'clickhouse',
  'cassandra',
  'scylladb',
  'elasticsearch',
  'opensearch',
]);

export type WorkSource =
  | { kind: 'postgres'; name: string; url: string }
  | { kind: 'mysql'; name: string; url: string }
  | { kind: 'journal'; name: string; adminUrl: string; path: '/__admin/requests' | '/__admin/journal' };

/** What a service's tests can reach that a counter can be read from, and the engines that cannot be counted. */
export function workSources(env: Pick<EnvironmentConfig, 'db' | 'dependencies'>): {
  sources: WorkSource[];
  unsupported: string[];
} {
  const sources: WorkSource[] = [];
  const unsupported: string[] = [];
  if (env.db) sources.push({ kind: 'postgres', name: 'db', url: env.db.url });
  for (const [name, dep] of Object.entries(env.dependencies ?? {})) {
    if (dep.kind === 'mysql' || dep.kind === 'mariadb') sources.push({ kind: 'mysql', name, url: dep.url });
    else if (dep.kind === 'http-stub' || dep.kind === 'soap-stub' || dep.kind === 'iso8583-stub')
      sources.push({ kind: 'journal', name, adminUrl: dep.adminUrl, path: '/__admin/requests' });
    else if (dep.kind === 'grpc-stub')
      sources.push({ kind: 'journal', name, adminUrl: dep.adminUrl, path: '/__admin/journal' });
    else if (UNSUPPORTED_ENGINES.has(dep.kind)) unsupported.push(`${dep.kind} (${name})`);
  }
  return { sources, unsupported };
}

// ---------------------------------------------------------------------------------------------------------------
// Readings and differences (pure).
// ---------------------------------------------------------------------------------------------------------------

/** A counter's value and, when it can lose history under us, an epoch: a reading from another epoch is no baseline. */
export interface Reading {
  value: number;
  epoch?: number;
}

function count(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * The reading of one row of `SELECT sum(calls)::text AS calls, dealloc::text AS dealloc ...` over pg_stat_statements
 * (`dealloc`: how often it evicted entries to make room, from pg_stat_statements_info; absent before PostgreSQL 14).
 * An eviction between two snapshots lost statements, so the epoch changes with it. Null when the row is no counter.
 */
export function postgresReading(row: { calls?: unknown; dealloc?: unknown } | undefined): Reading | null {
  const value = count(row?.calls);
  if (value === null) return null;
  const dealloc = count(row?.dealloc);
  return dealloc === null ? { value } : { value, epoch: dealloc };
}

/** The reading of the rows of `SHOW GLOBAL STATUS LIKE 'Questions'`: [{ Variable_name: 'Questions', Value: '1234' }]. */
export function mysqlReading(
  rows: ReadonlyArray<{ Variable_name?: unknown; Value?: unknown }> | undefined,
): Reading | null {
  const row = rows?.find((r) => r.Variable_name === 'Questions');
  const value = count(row?.Value);
  return value === null ? null : { value };
}

/**
 * The reading of a request journal's JSON: WireMock's `{ requests: [...], meta: { total } }` (`meta.total` counts the
 * whole journal, so a `limit` does not shorten it), vgate's simulators' `{ requests: [...] }` or
 * `{ calls: [...] }`.
 */
export function journalReading(body: unknown): Reading | null {
  if (typeof body !== 'object' || body === null) return null;
  const doc = body as { requests?: unknown; calls?: unknown; meta?: { total?: unknown } };
  const total = count(doc.meta?.total);
  if (total !== null) return { value: total };
  if (Array.isArray(doc.requests)) return { value: doc.requests.length };
  if (Array.isArray(doc.calls)) return { value: doc.calls.length };
  return null;
}

/**
 * The work between two readings, less the `overhead` of reading. Null when either reading is missing, the counter
 * changed epoch or went backwards (history was lost: the difference means nothing). Never negative.
 */
export function between(
  before: Reading | null | undefined,
  after: Reading | null | undefined,
  overhead = 0,
): number | null {
  if (!before || !after || before.epoch !== after.epoch) return null;
  const raw = after.value - before.value;
  return raw < 0 ? null : Math.max(0, raw - overhead);
}

// ---------------------------------------------------------------------------------------------------------------
// The meter: one open connection per source.
// ---------------------------------------------------------------------------------------------------------------

interface Reader {
  /** `queries:<name>` or `calls:<name>`. */
  key: string;
  name: string;
  kind: 'queries' | 'calls';
  /** What reading the counter adds to the counter itself (statements of the meter): measured at open. */
  overhead: number;
  read(): Promise<Reading | null>;
  close(): Promise<void>;
}

export type Snapshot = Record<string, Reading | null>;

const PG_STATEMENTS =
  "SELECT COALESCE(sum(calls), 0)::text AS calls, (SELECT dealloc::text FROM pg_stat_statements_info) AS dealloc FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND query NOT LIKE '%pg_stat_statements%'";
const PG_STATEMENTS_OLD =
  "SELECT COALESCE(sum(calls), 0)::text AS calls FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND query NOT LIKE '%pg_stat_statements%'";

type Opened = { reader?: Reader; problem?: string };

async function openPostgres(source: Extract<WorkSource, { kind: 'postgres' }>): Promise<Opened> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: source.url, connectionTimeoutMillis: 5000 });
  client.on('error', () => undefined);
  try {
    await client.connect();
    const probe = await client.query<{ ext: boolean; info: boolean }>(
      "SELECT to_regclass('pg_stat_statements') IS NOT NULL AS ext, to_regclass('pg_stat_statements_info') IS NOT NULL AS info",
    );
    if (!probe.rows[0]?.ext) {
      await client.end().catch(() => undefined);
      return {
        problem: `pg_stat_statements is not installed in ${source.name}'s database, so its statements cannot be counted (a resources run starts the catalog's postgres with it)`,
      };
    }
    const sql = probe.rows[0].info ? PG_STATEMENTS : PG_STATEMENTS_OLD;
    return {
      reader: {
        key: `queries:${source.name}`,
        name: source.name,
        kind: 'queries',
        overhead: 0,
        read: async () => postgresReading((await client.query<{ calls?: unknown; dealloc?: unknown }>(sql)).rows[0]),
        close: () => client.end().catch(() => undefined),
      },
    };
  } catch (error) {
    await client.end().catch(() => undefined);
    return { problem: `${source.name}'s statements cannot be counted: ${(error as Error).message.split('\n')[0]}` };
  }
}

async function openMysql(source: Extract<WorkSource, { kind: 'mysql' }>): Promise<Opened> {
  const { createConnection } = await import('mysql2/promise');
  try {
    const connection = await createConnection({ uri: source.url, connectTimeout: 5000 });
    connection.on('error', () => undefined);
    return {
      reader: {
        key: `queries:${source.name}`,
        name: source.name,
        kind: 'queries',
        overhead: 0,
        read: async () => {
          const [rows] = await connection.query("SHOW GLOBAL STATUS LIKE 'Questions'");
          return mysqlReading(rows as Array<{ Variable_name?: unknown; Value?: unknown }>);
        },
        close: () => connection.end().catch(() => undefined),
      },
    };
  } catch (error) {
    return { problem: `${source.name}'s statements cannot be counted: ${(error as Error).message.split('\n')[0]}` };
  }
}

function openJournal(source: Extract<WorkSource, { kind: 'journal' }>): Opened {
  const url = `${source.adminUrl.replace(/\/$/, '')}${source.path}${source.path === '/__admin/requests' ? '?limit=1' : ''}`;
  return {
    reader: {
      key: `calls:${source.name}`,
      name: source.name,
      kind: 'calls',
      overhead: 0,
      read: async () => {
        const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
        return response.ok ? journalReading(await response.json()) : null;
      },
      close: () => Promise.resolve(),
    },
  };
}

/** Back-to-back snapshots this many times measure the cost of reading. */
const CALIBRATION_READS = 4;

export class WorkMeter {
  private constructor(
    private readonly readers: Reader[],
    /** Engines with no counter, by name. */
    readonly unsupported: string[],
    /** Why a source could not be read, one sentence each. */
    readonly problems: string[],
    /** The sources the environment has that a counter was asked of (a failed one included). */
    private readonly wanted: WorkSource[],
  ) {}

  /** Opens every source; undefined when the environment has nothing to count and nothing unsupported to name. */
  static async open(env: Pick<EnvironmentConfig, 'db' | 'dependencies'>): Promise<WorkMeter | undefined> {
    const { sources, unsupported } = workSources(env);
    if (sources.length === 0 && unsupported.length === 0) return undefined;
    const readers: Reader[] = [];
    const problems: string[] = [];
    for (const source of sources) {
      const opened =
        source.kind === 'postgres'
          ? await openPostgres(source)
          : source.kind === 'mysql'
            ? await openMysql(source)
            : openJournal(source);
      if (opened.reader) readers.push(opened.reader);
      else if (opened.problem) problems.push(opened.problem);
    }
    const meter = new WorkMeter(readers, unsupported, problems, sources);
    await meter.calibrate();
    return meter;
  }

  /** Reading a statement counter runs a statement: the least it adds between two back-to-back reads is the overhead. */
  private async calibrate(): Promise<void> {
    for (const reader of this.readers.filter((r) => r.kind === 'queries')) {
      let least: number | null = null;
      let previous = await reader.read().catch(() => null);
      for (let i = 0; i < CALIBRATION_READS; i++) {
        const next = await reader.read().catch(() => null);
        const raw = previous && next && previous.epoch === next.epoch ? next.value - previous.value : null;
        if (raw !== null && raw >= 0) least = least === null ? raw : Math.min(least, raw);
        previous = next;
      }
      reader.overhead = least ?? 0;
    }
  }

  /** Whether any counter is readable at all. */
  get readable(): boolean {
    return this.readers.length > 0;
  }

  /** Every counter's reading now; a counter that cannot be read is null, and its problem is remembered. */
  async snapshot(): Promise<Snapshot> {
    const out: Snapshot = {};
    for (const reader of this.readers) {
      try {
        out[reader.key] = await reader.read();
      } catch (error) {
        out[reader.key] = null;
        const why = `${reader.name} could not be read: ${(error as Error).message.split('\n')[0]}`;
        if (!this.problems.includes(why)) this.problems.push(why);
      }
    }
    return out;
  }

  /** The work between two snapshots. `queries` is absent when the environment has no statement counter at all. */
  counts(before: Snapshot, after: Snapshot): WorkCounts {
    const wantsQueries = this.wanted.some((s) => s.kind === 'postgres' || s.kind === 'mysql');
    let queries: number | null | undefined;
    if (wantsQueries) {
      queries = 0;
      const sources = this.wanted.filter((s) => s.kind === 'postgres' || s.kind === 'mysql');
      for (const source of sources) {
        const reader = this.readers.find((r) => r.key === `queries:${source.name}`);
        const d = reader ? between(before[reader.key], after[reader.key], reader.overhead) : null;
        queries = d === null || queries === null ? null : queries + d;
      }
    }
    const calls: Record<string, number | null> = {};
    for (const source of this.wanted.filter((s) => s.kind === 'journal')) {
      const key = `calls:${source.name}`;
      calls[source.name] = between(before[key], after[key]);
    }
    return { ...(queries !== undefined ? { queries } : {}), calls };
  }

  async close(): Promise<void> {
    await Promise.all(this.readers.map((r) => r.close().catch(() => undefined)));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The feed and the attribution (pure).
// ---------------------------------------------------------------------------------------------------------------

/** One line of the work feed: the work one test did, as the fixture measured it. */
export interface WorkLine {
  /** The test as the observed-call feed names it (`file > describe > title`). */
  test: string;
  queries?: number | null;
  calls: Record<string, number | null>;
}

export const workFeedFile = (reportsDir: string, runId: string, worker: number) =>
  join(reportsDir, 'work', `${runId}-w${worker}.jsonl`);

export function appendWorkLine(file: string, line: WorkLine): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(line)}\n`);
}

/** The text of every work-feed file of one test run (its RUN_ID). */
export function workFeedOf(reportsDir: string, runId: string | undefined): string[] {
  const dir = join(reportsDir, 'work');
  if (!runId || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.startsWith(`${runId}-w`) && f.endsWith('.jsonl'))
    .map((f) => readFileSync(join(dir, f), 'utf8'));
}

/** The lines of work-feed text; a line that is not one is skipped. */
export function parseWorkFeed(texts: string[]): WorkLine[] {
  const out: WorkLine[] = [];
  for (const text of texts)
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const doc = JSON.parse(line) as { test?: unknown; queries?: unknown; calls?: unknown };
        if (typeof doc.test !== 'string') continue;
        const calls: Record<string, number | null> = {};
        if (typeof doc.calls === 'object' && doc.calls !== null)
          for (const [name, value] of Object.entries(doc.calls)) calls[name] = count(value);
        out.push({
          test: doc.test,
          ...(doc.queries === undefined ? {} : { queries: count(doc.queries) }),
          calls,
        });
      } catch {
        continue;
      }
    }
  return out;
}

/** One call of the observed-call feed: which test made it, and to which operation. */
export interface ObservedCall {
  test: string;
  /** `METHOD /path/{template}`. */
  operation: string;
}

/** The calls of observed-feed text (one JSON object per line); lines that are not calls are skipped. */
export function observedCallsFrom(texts: string[]): ObservedCall[] {
  const out: ObservedCall[] = [];
  for (const text of texts)
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const call = JSON.parse(line) as { method?: unknown; path?: unknown; test?: unknown };
        if (typeof call.method === 'string' && typeof call.path === 'string' && typeof call.test === 'string')
          out.push({ test: call.test, operation: `${call.method} ${call.path}` });
      } catch {
        continue;
      }
    }
  return out;
}

const plus = (a: number | null | undefined, b: number | null | undefined): number | null | undefined =>
  a === undefined && b === undefined ? undefined : a === null || b === null ? null : (a ?? 0) + (b ?? 0);

/** Two sets of counts added: a counter either side could not read stays unread. */
export function addCounts(a: WorkCounts, b: WorkCounts): WorkCounts {
  const queries = plus(a.queries, b.queries);
  const calls: Record<string, number | null> = {};
  for (const name of new Set([...Object.keys(a.calls), ...Object.keys(b.calls)]))
    calls[name] = plus(a.calls[name], b.calls[name]) as number | null; // never undefined: the name is in one of them
  return { ...(queries !== undefined ? { queries } : {}), calls };
}

/**
 * The work of every test, attributed. A test whose observed calls all go to one operation belongs to that operation
 * (the work of every such test is added up: `GET /orders` as the tests exercise it); any other test (several
 * operations, or none through vgate's client) is a unit of its own, named `test: <title>`, and the report says "per
 * test" for it. Pure and deterministic: units come out in the order the feed gave them.
 */
export function attributeWork(lines: WorkLine[], calls: ObservedCall[]): Record<string, WorkUnit> {
  const operationsOf = new Map<string, Map<string, number>>();
  for (const call of calls) {
    const ops = operationsOf.get(call.test) ?? new Map<string, number>();
    ops.set(call.operation, (ops.get(call.operation) ?? 0) + 1);
    operationsOf.set(call.test, ops);
  }
  const units: Record<string, WorkUnit> = {};
  for (const line of lines) {
    const ops = operationsOf.get(line.test);
    const single = ops?.size === 1 ? [...ops.keys()][0] : undefined;
    const key = single ?? `test: ${line.test}`;
    const httpCalls = ops ? [...ops.values()].reduce((a, b) => a + b, 0) : 0;
    const own: WorkCounts = { ...(line.queries !== undefined ? { queries: line.queries } : {}), calls: line.calls };
    const unit = units[key];
    units[key] = unit
      ? { ...unit, tests: unit.tests + 1, httpCalls: unit.httpCalls + httpCalls, counts: addCounts(unit.counts, own) }
      : { operation: single !== undefined, httpCalls, tests: 1, counts: own };
  }
  return units;
}

/** A round's work as the report keeps it. `units` makes the attribution `test`; without them it is `round`. */
export function roundWorkOf(
  total: WorkCounts,
  units: Record<string, WorkUnit> | undefined,
  notes: { unsupported: string[]; problems: string[] },
): RoundWork {
  return {
    total,
    attribution: units && Object.keys(units).length > 0 ? 'test' : 'round',
    ...(units && Object.keys(units).length > 0 ? { units } : {}),
    ...(notes.unsupported.length > 0 ? { unsupported: notes.unsupported } : {}),
    ...(notes.problems.length > 0 ? { problems: notes.problems } : {}),
  };
}
