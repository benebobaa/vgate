/**
 * Read access to a ClickHouse database over its HTTP interface (8123) via `fetch` — no external npm package.
 *
 * Parameterised queries use ClickHouse's native server-side query parameters (`{name:Type}` in SQL paired with
 * `param_name` query parameters). Every request sets `default_format=JSON` on the URL (no FORMAT is appended to the SQL,
 * and no statement is guessed to be a read or a write to decide whether to read the answer: any non-empty body is
 * parsed, and one that is not JSON is an error), with `output_format_json_quote_64bit_integers=1`,
 * `output_format_json_quote_decimals=1`, `output_format_decimal_trailing_zeros=1` and
 * `output_format_json_quote_denormals=1`, so 64-bit integers, decimals and Date/DateTime values come back as exact
 * strings and NaN/Inf come back as the strings "nan"/"inf" (null stays null). `wait_end_of_query=1` makes the server
 * buffer the answer, so an error raised half way through is an HTTP error, not a truncated 200; a JSON body with an
 * `exception` key is an error as well.
 *
 * Read-only on shared environments: enforced server-side with `readonly=1` on every HTTP request (ClickHouse itself
 * refuses any DDL/DML or setting change), plus client-side `isReadOnlySql` + `guard`.
 *
 * Limits (known, not handled): a JS `Date` parameter is sent as its UTC wall clock, and `readonly=1` is a session
 * setting, not a read-only user profile: where that matters, connect with a user whose profile is `readonly`.
 */
import { frameworkFetch, isReadOnlySql, type DependencyGuard } from '../http/write-guard.ts';

export type Row = Record<string, unknown>;
export type ClickHouseParams = Record<string, unknown>;

export interface ClickHouseOptions {
  /** Sends `readonly=1` so ClickHouse itself refuses writes (shared environment). */
  readOnly?: boolean;
  /** Runs before a statement that is not a plain read (`<dependency>:write`). */
  guard?: DependencyGuard;
}

export interface ParsedClickHouseUrl {
  origin: string;
  user?: string;
  password?: string;
  database?: string;
}

const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parses `http(s)://[user:password@]host:port[/database]` without leaking credentials on error. */
export function parseClickHouseUrl(url: string): ParsedClickHouseUrl {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('clickhouse: invalid connection URL');
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https')
    throw new Error(`clickhouse: expected http:// or https:// URL (got ${parsed.protocol})`);
  if (!parsed.hostname) throw new Error('clickhouse: URL must include a host');
  const database = decodeURIComponent(parsed.pathname.replace(/^\/|\/$/g, '')) || undefined;
  return {
    origin: `${parsed.protocol}//${parsed.host}`,
    user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    database,
  };
}

/** What ClickHouse's escaped text format reads back as the same string: `\\`, tab, newline and friends escaped. */
function escapeText(text: string): string {
  return text.replace(/[\\\t\n\r\b\f\0]/g, (c) => {
    const named: Record<string, string> = { '\t': 't', '\n': 'n', '\r': 'r', '\b': 'b', '\f': 'f', '\0': '0' };
    return `\\${named[c] ?? c}`;
  });
}

function utcText(date: Date): string {
  const iso = date.toISOString().replace('T', ' ').replace('Z', '');
  return date.getUTCMilliseconds() === 0 ? iso.slice(0, 19) : iso;
}

/** An element inside an Array(...) parameter, in ClickHouse's quoted literal syntax. */
function arrayElement(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (Array.isArray(value)) return `[${value.map(arrayElement).join(',')}]`;
  const text = value instanceof Date ? utcText(value) : typeof value === 'string' ? value : JSON.stringify(value);
  return `'${escapeText(text).replace(/'/g, "\\'")}'`;
}

/**
 * The value of a `param_<name>` URL parameter. ClickHouse reads it in its escaped text format, so a string is escaped
 * (a backslash, tab or newline in the value must not be taken for an escape sequence: that would change the value).
 */
export function formatParamValue(value: unknown): string {
  if (value === null || value === undefined) return '\\N';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'bigint' || typeof value === 'number') return String(value);
  if (value instanceof Date) return utcText(value);
  // An array is read as ClickHouse's quoted literal as it is, so only its elements are escaped.
  if (Array.isArray(value)) return arrayElement(value);
  if (typeof value === 'string') return escapeText(value);
  return escapeText(JSON.stringify(value));
}

/**
 * Whether the guard should treat `sql` as a read. isReadOnlySql reads MySQL and takes ClickHouse's `replace(` and
 * `merge(` table/string functions for statements, so those two are blanked first (ClickHouse has no REPLACE or MERGE
 * statement). Only the write guard uses it: the answer is read the same way whatever this says.
 */
export function isReadOnlyClickHouseSql(sql: string): boolean {
  return isReadOnlySql(sql.replace(/\b(replace|merge)(?=\s*\()/gi, 'fn'));
}

export class ClickHouseDb {
  private readonly cfg: ParsedClickHouseUrl;
  private readonly readOnly: boolean;
  private readonly guard: DependencyGuard;

  constructor(url: string, options: ClickHouseOptions = {}) {
    this.cfg = parseClickHouseUrl(url);
    this.readOnly = options.readOnly === true;
    this.guard = options.guard ?? (() => undefined);
  }

  /** `http://user:password@host:8123/database` */
  static connect(url: string, options: ClickHouseOptions = {}): ClickHouseDb {
    return new ClickHouseDb(url, options);
  }

  private buildRequest(
    sql: string,
    params: ClickHouseParams,
  ): { url: string; headers: Record<string, string>; body: string } {
    const query = new URLSearchParams({
      default_format: 'JSON',
      wait_end_of_query: '1',
      output_format_json_quote_64bit_integers: '1',
      output_format_json_quote_decimals: '1',
      // Decimal(18, 2) 125000.50 reads back as '125000.50', not '125000.5'.
      output_format_decimal_trailing_zeros: '1',
      // NaN and Inf come back as "nan" and "inf", distinguishable from NULL.
      output_format_json_quote_denormals: '1',
    });
    if (this.cfg.database) query.set('database', this.cfg.database);
    if (this.readOnly) query.set('readonly', '1');
    for (const [key, value] of Object.entries(params)) {
      if (!PARAM_NAME.test(key))
        throw new Error(`clickhouse: invalid parameter name ${JSON.stringify(key)} (expected [A-Za-z_][A-Za-z0-9_]*)`);
      query.set(`param_${key}`, formatParamValue(value));
    }
    const headers: Record<string, string> = {
      'content-type': 'text/plain; charset=utf-8',
    };
    if (this.cfg.user !== undefined) headers['X-ClickHouse-User'] = this.cfg.user;
    if (this.cfg.password !== undefined) headers['X-ClickHouse-Key'] = this.cfg.password;
    return { url: `${this.cfg.origin}/?${query.toString()}`, headers, body: sql.trim().replace(/;\s*$/, '') };
  }

  async rows(sql: string, params: ClickHouseParams = {}): Promise<Row[]> {
    if (!isReadOnlyClickHouseSql(sql)) this.guard('write');
    // A write in a read-only session goes out as it is: the server's own refusal (readonly=1) is what comes back.
    const req = this.buildRequest(sql, params);
    const res = await frameworkFetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`ClickHouse query failed (${res.status}): ${text.trim()}`);
    }
    // An INSERT or DDL answers with an empty body; anything else is the JSON the URL asked for.
    if (text.trim() === '') return [];
    let parsed: { data?: Row[]; exception?: string };
    try {
      parsed = JSON.parse(text) as { data?: Row[]; exception?: string };
    } catch {
      throw new Error(`ClickHouse returned a body that is not JSON: ${text.slice(0, 200)}`);
    }
    if (typeof parsed !== 'object' || parsed === null)
      throw new Error(`ClickHouse returned a body that is not a JSON object: ${text.slice(0, 200)}`);
    if (parsed.exception !== undefined) throw new Error(`ClickHouse query failed: ${String(parsed.exception).trim()}`);
    if (!Array.isArray(parsed.data))
      throw new Error(`ClickHouse returned JSON without a data array: ${text.slice(0, 200)}`);
    return parsed.data.map((row) => ({ ...row }));
  }

  /** The single row a query returns; throws on zero or several, naming the count. */
  async one(sql: string, params: ClickHouseParams = {}): Promise<Row> {
    const rows = await this.rows(sql, params);
    if (rows.length !== 1) throw new Error(`Expected one row, got ${rows.length}: ${sql}`);
    return rows[0];
  }

  async count(sql: string, params: ClickHouseParams = {}): Promise<number> {
    return (await this.rows(sql, params)).length;
  }

  /**
   * Polls until `sql` returns at least one row (for asynchronous inserts / materialized views) and returns the rows.
   * Throws naming the query and timeout when nothing appears in time.
   */
  async expect(
    sql: string,
    params: ClickHouseParams = {},
    { timeoutMs = 10_000, intervalMs = 200 } = {},
  ): Promise<Row[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = await this.rows(sql, params);
      if (found.length > 0) return found;
      if (Date.now() >= deadline) throw new Error(`No ClickHouse rows for "${sql}" after ${timeoutMs} ms`);
      await new Promise((done) => setTimeout(done, Math.min(intervalMs, Math.max(10, deadline - Date.now()))));
    }
  }

  /** Asserts that `sql` returns no rows throughout `withinMs` (for "a rejected request writes nothing"). */
  async expectNone(
    sql: string,
    params: ClickHouseParams = {},
    { withinMs = 2_000, intervalMs = 200 } = {},
  ): Promise<void> {
    const deadline = Date.now() + withinMs;
    for (;;) {
      const found = await this.rows(sql, params);
      if (found.length > 0) throw new Error(`Expected no ClickHouse rows for "${sql}", got ${found.length}`);
      if (Date.now() >= deadline) return;
      await new Promise((done) => setTimeout(done, Math.min(intervalMs, Math.max(10, deadline - Date.now()))));
    }
  }

  async close(): Promise<void> {
    // Stateless HTTP over fetch; nothing to tear down.
  }
}
