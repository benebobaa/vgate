/**
 * Read access to an Apache Cassandra or ScyllaDB cluster over CQL (native protocol port 9042), using `cassandra-driver`
 * (pure JavaScript, prepared statements only).
 *
 * Type rules: bigint (`Long`), varint (`Integer`), decimal (`BigDecimal`), uuid/timeuuid (`Uuid`/`TimeUuid`),
 * timestamp (`Date` -> UTC ISO-8601 string), date (`LocalDate`), time (`LocalTime`), inet (`InetAddress`) and
 * duration (`Duration`) are all normalized to exact strings (recursively inside lists, sets and maps) so values never
 * lose precision or shift into the runner's time zone.
 *
 * Read-only on shared environments: CQL has NO server-side read-only session or transaction mode. When `readOnly` is
 * true, any statement other than a single `SELECT` is refused client-side (`isReadOnlyCql` + `guard`).
 *
 * Reads run at LOCAL_QUORUM and `rows()` reads every page (the driver returns one page of `fetchSize` rows at a time):
 * a result with more than `MAX_ROWS` rows throws instead of being cut short, so `count()` and `expectNone()` never
 * judge a truncated answer.
 *
 * Limits (known, not handled): a JS `Date` parameter is sent as a CQL timestamp at its UTC instant, and the read-only
 * mode relies on the client-side check, not on a role that is read-only by permission: where that matters, connect
 * with such a role.
 */
import cassandra from 'cassandra-driver';
import type { Client, types as CassandraTypes } from 'cassandra-driver';
import type { DependencyGuard } from '../http/write-guard.ts';

export type Row = Record<string, unknown>;
export type CqlParams = unknown[] | Record<string, unknown>;

export interface CassandraOptions {
  /** Refuses any statement other than a single `SELECT` (CQL has no server-side read-only session). */
  readOnly?: boolean;
  /** Runs before a statement that is not a plain `SELECT` (`<dependency>:write`). */
  guard?: DependencyGuard;
  /** Overrides the datacenter name (default `datacenter1`, or `?localDataCenter=...` in the URL). */
  localDataCenter?: string;
}

export interface ParsedCassandraUrl {
  contactPoints: string[];
  keyspace?: string;
  localDataCenter: string;
  user?: string;
  password?: string;
}

/** Parses `cassandra://[user:pass@]host:port[/keyspace][?localDataCenter=...]`, also accepting `scylla://` / `scylladb://`. */
export function parseCassandraUrl(url: string, overrideDc?: string): ParsedCassandraUrl {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('cassandra: invalid connection URL');
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== 'cassandra' && scheme !== 'scylla' && scheme !== 'scylladb')
    throw new Error(`cassandra: expected cassandra://, scylla:// or scylladb:// URL (got ${parsed.protocol})`);
  if (!parsed.hostname) throw new Error('cassandra: URL must include a host');
  const port = parsed.port ? Number(parsed.port) : 9042;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('cassandra: URL port must be 1-65535');
  const keyspace = decodeURIComponent(parsed.pathname.replace(/^\/|\/$/g, '')) || undefined;
  const localDataCenter = overrideDc ?? parsed.searchParams.get('localDataCenter') ?? 'datacenter1';
  return {
    contactPoints: [`${parsed.hostname}:${port}`],
    keyspace,
    localDataCenter,
    user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
  };
}

/**
 * Strips CQL quoted strings (`'...'`, `"..."`, `$$...$$`) and comments (`--`, `//` up to the next `\n` or `\r`, and
 * `/* ... *\/`, which does not nest) so neither can hide a semicolon or a statement. The same line ends as Cassandra's
 * own lexer: a bare `\r` ends a line comment too. Returns undefined on unterminated strings/comments.
 */
function cqlCode(cql: string): string | undefined {
  let code = '';
  for (let i = 0; i < cql.length;) {
    const c = cql[i];
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < cql.length) {
        if (cql[j] === c) {
          if (cql[j + 1] === c) {
            j += 2;
            continue;
          }
          break;
        }
        j += 1;
      }
      if (j >= cql.length) return undefined;
      code += ' ? ';
      i = j + 1;
    } else if (cql.startsWith('$$', i)) {
      const end = cql.indexOf('$$', i + 2);
      if (end < 0) return undefined;
      code += ' ? ';
      i = end + 2;
    } else if (cql.startsWith('/*', i)) {
      const end = cql.indexOf('*/', i + 2);
      if (end < 0) return undefined;
      code += ' ';
      i = end + 2;
    } else if (cql.startsWith('--', i) || cql.startsWith('//', i)) {
      const end = cql.slice(i).search(/[\r\n]/);
      i = end < 0 ? cql.length : i + end;
    } else {
      code += c;
      i += 1;
    }
  }
  return code.trim();
}

/**
 * True only for a single CQL `SELECT` statement: after the strings and comments are lexed away, exactly one statement
 * remains and its first word is SELECT. (A CQL SELECT cannot contain a write, so no keyword list is needed on top.)
 */
export function isReadOnlyCql(cql: string): boolean {
  const text = cqlCode(cql);
  if (text === undefined || text === '' || text.replace(/;\s*$/, '').includes(';')) return false;
  return /^SELECT(?![A-Za-z0-9_])/i.test(text);
}

const { Long, Integer, BigDecimal, Uuid, TimeUuid, LocalDate, LocalTime, InetAddress, Duration, Tuple } =
  cassandra.types;

/** Recursively converts Cassandra driver values into plain JSON-friendly JS values with exact strings for special types. */
export function normalizeCqlValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (
    value instanceof Long ||
    value instanceof Integer ||
    value instanceof BigDecimal ||
    value instanceof Uuid ||
    value instanceof TimeUuid ||
    value instanceof LocalDate ||
    value instanceof LocalTime ||
    value instanceof InetAddress ||
    value instanceof Duration
  ) {
    return value.toString();
  }
  if (value instanceof Tuple) {
    return value.values().map(normalizeCqlValue);
  }
  if (Array.isArray(value)) {
    return value.map(normalizeCqlValue);
  }
  if (value instanceof Set) {
    return [...value].map(normalizeCqlValue);
  }
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()].map(([k, v]) => [String(normalizeCqlValue(k)), normalizeCqlValue(v)]),
    );
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeCqlValue(v);
    }
    return out;
  }
  return value;
}

function normalizeRow(row: CassandraTypes.Row): Row {
  const out: Row = {};
  for (const key of row.keys()) {
    out[key] = normalizeCqlValue(row.get(key));
  }
  return out;
}

/** One page of a result: its rows and, when the server has more, the opaque `pageState` to ask for the next page. */
export interface CqlPage {
  rows: Row[];
  pageState?: string;
}

export interface CassandraRunner {
  execute(cql: string, params: CqlParams, pageState?: string): Promise<CqlPage>;
  close(): Promise<void>;
}

/** The consistency level of every read: LOCAL_QUORUM (see `CassandraDb.expectNone` for why not ALL). */
export const READ_CONSISTENCY = cassandra.types.consistencies.localQuorum;

/** The driver surface the runner needs; a fake with these three methods stands in for a cluster in tests. */
export type CassandraClientLike = Pick<Client, 'connect' | 'execute' | 'shutdown'>;

export class DriverCassandraRunner implements CassandraRunner {
  private readonly client: CassandraClientLike;
  private connected: Promise<void> | undefined;

  constructor(cfg: ParsedCassandraUrl, client?: CassandraClientLike) {
    if (client) {
      this.client = client;
      return;
    }
    const authProvider =
      cfg.user !== undefined ? new cassandra.auth.PlainTextAuthProvider(cfg.user, cfg.password ?? '') : undefined;
    this.client = new cassandra.Client({
      contactPoints: cfg.contactPoints,
      localDataCenter: cfg.localDataCenter,
      ...(cfg.keyspace ? { keyspace: cfg.keyspace } : {}),
      ...(authProvider ? { authProvider } : {}),
    });
  }

  /** Connects once; a failed connect is forgotten, so the next call tries again instead of replaying the failure. */
  private ensureConnected(): Promise<void> {
    if (!this.connected) {
      const attempt = this.client.connect();
      this.connected = attempt;
      attempt.catch(() => {
        if (this.connected === attempt) this.connected = undefined;
      });
    }
    return this.connected;
  }

  async execute(cql: string, params: CqlParams, pageState?: string): Promise<CqlPage> {
    await this.ensureConnected();
    const result = await this.client.execute(cql, params, {
      prepare: true,
      consistency: READ_CONSISTENCY,
      ...(pageState ? { pageState } : {}),
    });
    return { rows: result.rows.map(normalizeRow), pageState: result.pageState || undefined };
  }

  async close(): Promise<void> {
    await this.client.shutdown();
  }
}

/** The most rows one `rows()` call reads across all pages; more than this throws rather than truncating. */
export const MAX_ROWS = 100_000;

export class CassandraDb {
  private constructor(
    private readonly runner: CassandraRunner,
    private readonly readOnly: boolean,
    private readonly guard: DependencyGuard,
  ) {}

  /** `cassandra://host:9042/keyspace` (works for both Apache Cassandra and ScyllaDB). */
  static connect(url: string, options: CassandraOptions = {}): CassandraDb {
    const cfg = parseCassandraUrl(url, options.localDataCenter);
    return new CassandraDb(
      new DriverCassandraRunner(cfg),
      options.readOnly === true,
      options.guard ?? (() => undefined),
    );
  }

  /** @internal For unit tests injecting a fake runner without a live cluster. */
  static fromRunner(runner: CassandraRunner, options: CassandraOptions = {}): CassandraDb {
    return new CassandraDb(runner, options.readOnly === true, options.guard ?? (() => undefined));
  }

  async rows(cql: string, params: CqlParams = []): Promise<Row[]> {
    if (!isReadOnlyCql(cql)) {
      this.guard('write');
      if (this.readOnly)
        throw new Error('cassandra: non-SELECT CQL refused in read-only mode (CQL has no read-only session)');
    }
    const rows: Row[] = [];
    let pageState: string | undefined;
    do {
      const page = await this.runner.execute(cql, params, pageState);
      rows.push(...page.rows);
      if (rows.length > MAX_ROWS)
        throw new Error(
          `cassandra: "${cql}" returned more than ${MAX_ROWS} rows; narrow the query (a cut-short result would make count() and expectNone() wrong)`,
        );
      pageState = page.pageState;
    } while (pageState);
    return rows;
  }

  /** The single row a query returns; throws on zero or several, naming the count. */
  async one(cql: string, params: CqlParams = []): Promise<Row> {
    const rows = await this.rows(cql, params);
    if (rows.length !== 1) throw new Error(`Expected one row, got ${rows.length}: ${cql}`);
    return rows[0];
  }

  async count(cql: string, params: CqlParams = []): Promise<number> {
    return (await this.rows(cql, params)).length;
  }

  /** Polls until `cql` returns at least one row (for eventual consistency / async writes) and returns them. */
  async expect(cql: string, params: CqlParams = [], { timeoutMs = 10_000, intervalMs = 200 } = {}): Promise<Row[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = await this.rows(cql, params);
      if (found.length > 0) return found;
      if (Date.now() >= deadline) throw new Error(`No CQL rows for "${cql}" after ${timeoutMs} ms`);
      await new Promise((done) => setTimeout(done, Math.min(intervalMs, Math.max(10, deadline - Date.now()))));
    }
  }

  /**
   * Asserts that `cql` returns no rows throughout `withinMs`. Like every read it runs at LOCAL_QUORUM, not ALL: an
   * application that writes at LOCAL_QUORUM (the usual choice) is always seen by a LOCAL_QUORUM read, while ALL would
   * fail the check whenever one replica is down. A write the app acknowledged at ONE may not be seen yet; that is why
   * the check repeats until `withinMs`.
   */
  async expectNone(cql: string, params: CqlParams = [], { withinMs = 2_000, intervalMs = 200 } = {}): Promise<void> {
    const deadline = Date.now() + withinMs;
    for (;;) {
      const found = await this.rows(cql, params);
      if (found.length > 0) throw new Error(`Expected no CQL rows for "${cql}", got ${found.length}`);
      if (Date.now() >= deadline) return;
      await new Promise((done) => setTimeout(done, Math.min(intervalMs, Math.max(10, deadline - Date.now()))));
    }
  }

  async close(): Promise<void> {
    await this.runner.close();
  }
}
