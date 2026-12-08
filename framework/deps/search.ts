/**
 * Search index helper for both Elasticsearch and OpenSearch (`frameworkFetch`, no package).
 *
 * Read operations (`search`, `count`, `get`, `expectDocument`, `expectNone`) NEVER force an index refresh: forcing a
 * refresh on a shared cluster adds load the test has no business creating. Instead, `expectDocument` and `expectNone`
 * poll until the near-real-time refresh makes indexed documents visible.
 *
 * A "no document" answer proves something only if the helper could have seen the document, so `expectNone` with a query
 * reads the index's `refresh_interval` (read-only) and refuses when it is longer than `waitMs` or `-1`; it refuses an
 * index that does not exist; and the expect helpers refuse a query that matches every document (read directly, and by
 * comparing a read-only `_count` with and without the query). An index name that addresses several indices (`*`, `,`,
 * `_all`) is refused.
 *
 * Write operations (`index`, `delete`, `createIndex`) go through `guardDependency`.
 */
import { inspect } from 'node:util';
import { frameworkFetch, type DependencyGuard } from '../http/write-guard.ts';

export interface SearchConfig {
  /** Cluster HTTP(S) base URL, e.g. `http://127.0.0.1:59200`. May carry Basic auth or use `user`/`password`/`apiKey`. */
  url: string;
  user?: string;
  password?: string;
  apiKey?: string;
}

export interface SearchHit<T = Record<string, unknown>> {
  id: string;
  index: string;
  score: number | null;
  source: T;
}

export interface SearchDocument<T = Record<string, unknown>> {
  id: string;
  index: string;
  version: number | undefined;
  source: T;
}

export interface SearchQueryOptions {
  size?: number;
  from?: number;
  sort?: unknown[];
}

export interface SearchExpectOptions {
  /** How long to poll for visibility (without forcing refresh). Default 10s. */
  timeoutMs?: number;
  /** Polling interval in milliseconds. Default 250ms. */
  pollMs?: number;
}

export interface SearchExpectNoneOptions {
  /** How long to watch (default 2s, longer than ES/OS's 1s default refresh interval). */
  waitMs?: number;
  /** Polling interval in milliseconds. Default 250ms. */
  pollMs?: number;
  /**
   * The index may not exist (the service creates it with its first document). By default an index that does not exist
   * fails `expectNone`: a misspelt name would otherwise pass for ever.
   */
  indexMayBeMissing?: boolean;
}

/** What one look at the index found: the document, or whether the index itself is missing. */
interface Probe<T> {
  doc?: SearchDocument<T>;
  indexMissing: boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** The clauses of one `bool` section (`must`, `filter`, ...): a single query object or a list of them. */
const clausesOf = (value: unknown): Record<string, unknown>[] =>
  (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter(isRecord);

const MATCH_ALL_TEXT = /^[\s()*:]*\*[\s()*:]*$/;

/**
 * A query that matches every document, however it is wrapped: `{}`, `match_all` (also inside `bool` must/filter/should,
 * `constant_score`, `dis_max`, `function_score`, `boosting`), a `bool` with no positive clause (it is "everything except"),
 * a `query_string` / `simple_query_string` of `*` or `*:*`, and `exists` on `_id`. A last backstop in the expect helpers
 * compares a `_count` with and without the query, for what this cannot read.
 */
function matchesEverything(query: Record<string, unknown>): boolean {
  const keys = Object.keys(query);
  if (keys.length === 0) return true;
  // A key beside the query itself (`boost`, `_name`) changes nothing: look at each query kind present.
  return keys.some((key) => {
    const inner = query[key];
    switch (key) {
      case 'match_all':
        return true;
      case 'bool': {
        if (!isRecord(inner)) return false;
        const positive = [...clausesOf(inner.must), ...clausesOf(inner.filter)];
        const should = clausesOf(inner.should);
        if (positive.length > 0) return positive.every(matchesEverything);
        if (should.length > 0) return should.some(matchesEverything);
        return true;
      }
      case 'constant_score':
        return isRecord(inner) && isRecord(inner.filter) && matchesEverything(inner.filter);
      case 'dis_max':
        return isRecord(inner) && clausesOf(inner.queries).some(matchesEverything);
      case 'function_score':
        return isRecord(inner) && (!isRecord(inner.query) || matchesEverything(inner.query));
      case 'boosting':
        return isRecord(inner) && isRecord(inner.positive) && matchesEverything(inner.positive);
      case 'query_string':
      case 'simple_query_string':
        return isRecord(inner) && typeof inner.query === 'string' && MATCH_ALL_TEXT.test(inner.query);
      case 'exists':
        return isRecord(inner) && (inner.field === '_id' || inner.field === '_index');
      default:
        return false;
    }
  });
}

/**
 * Index names that expand to several indices (`orders-*`, `a,b`, `_all`) make "a document exists / no document exists"
 * answer for other indices too: refused.
 */
function assertIndexName(index: string): void {
  if (typeof index !== 'string' || index === '') throw new Error('Search index name must be a non-empty string');
  if (/[*,]/.test(index) || index === '_all' || index === '.')
    throw new Error(
      `Search index name ${JSON.stringify(index)} would address more than one index (no "*", "," or "_all"): ` +
        `name the one index`,
    );
}

/** Refuses a query that matches every document in the expect helpers, so a test never passes on any random doc. */
function assertSpecificQueryOrId(queryOrId: string | Record<string, unknown>, where: string): void {
  if (typeof queryOrId === 'string') {
    if (queryOrId === '') throw new Error(`${where}: document id must be a non-empty string`);
    return;
  }
  if (!isRecord(queryOrId)) {
    throw new Error(`${where}: expected a document id string or a non-empty query object`);
  }
  if (matchesEverything(queryOrId))
    throw new Error(
      `${where}: ${JSON.stringify(queryOrId)} matches every document; pass a specific filter or document id`,
    );
}

/** `1s`, `500ms`, `1m`, `-1` as milliseconds (`-1` stays -1); undefined when it is none of those. */
function refreshIntervalMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const match = /^(-?\d+)(ms|s|m|h|d)?$/.exec(String(raw).trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (amount < 0) return -1;
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] ?? 'ms'] ?? 1;
  return amount * unit;
}

/** Elasticsearch and OpenSearch answer 404 with this error type for an index that does not exist. */
const indexMissing = (text: string): boolean => /index_not_found_exception/.test(text);

export class SearchIndex {
  readonly #baseUrl: string;
  readonly #authHeader: string | undefined;
  readonly #secrets: string[];
  readonly #guard: DependencyGuard;

  constructor(config: SearchConfig, guard: DependencyGuard = () => undefined) {
    let parsed: URL;
    try {
      parsed = new URL(config.url);
    } catch {
      throw new Error('Search url is not a valid URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Search url must be http or https (got ${parsed.protocol})`);
    }
    const urlUser = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    const urlPass = parsed.password ? decodeURIComponent(parsed.password) : undefined;
    parsed.username = '';
    parsed.password = '';
    this.#baseUrl = parsed.toString().replace(/\/$/, '');

    const user = config.user ?? urlUser;
    const password = config.password ?? urlPass;
    const secrets: string[] = [];
    if (config.apiKey) {
      this.#authHeader = `ApiKey ${config.apiKey}`;
      secrets.push(config.apiKey);
    } else if (user !== undefined || password !== undefined) {
      const token = Buffer.from(`${user ?? ''}:${password ?? ''}`, 'utf8').toString('base64');
      this.#authHeader = `Basic ${token}`;
      if (password) secrets.push(password, encodeURIComponent(password));
      secrets.push(token);
    }
    this.#secrets = secrets.filter(Boolean);
    this.#guard = guard;
  }

  [inspect.custom](): string {
    return `SearchIndex { url: ${JSON.stringify(this.#baseUrl)} }`;
  }

  #mask(text: string): string {
    let out = text;
    for (const secret of this.#secrets) {
      out = out.replaceAll(secret, '[REDACTED]');
    }
    return out;
  }

  async #request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      ...(this.#authHeader ? { Authorization: this.#authHeader } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };
    return await frameworkFetch(`${this.#baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  }

  /** Runs a read-only search query against `index` (never refreshes). */
  async search<T = Record<string, unknown>>(
    index: string,
    query: Record<string, unknown>,
    options: SearchQueryOptions = {},
  ): Promise<SearchHit<T>[]> {
    assertIndexName(index);
    const payload: Record<string, unknown> = {
      query,
      ...(options.size !== undefined ? { size: options.size } : {}),
      ...(options.from !== undefined ? { from: options.from } : {}),
      ...(options.sort !== undefined ? { sort: options.sort } : {}),
    };
    const res = await this.#request('POST', `/${encodeURIComponent(index)}/_search`, payload);
    const text = await res.text();
    if (!res.ok) {
      throw new Error(this.#mask(`Search ${index}/_search: HTTP ${res.status} ${text.slice(0, 300)}`));
    }
    const json = JSON.parse(text) as {
      hits?: { hits?: Array<{ _id: string; _index: string; _score?: number | null; _source?: T }> };
    };
    return (json.hits?.hits ?? []).map((hit) => ({
      id: hit._id,
      index: hit._index,
      score: hit._score ?? null,
      source: (hit._source ?? {}) as T,
    }));
  }

  /** Counts documents matching `query` (or all documents in `index` when omitted). Read-only, never refreshes. */
  async count(index: string, query?: Record<string, unknown>): Promise<number> {
    assertIndexName(index);
    const res =
      query !== undefined
        ? await this.#request('POST', `/${encodeURIComponent(index)}/_count`, { query })
        : await this.#request('GET', `/${encodeURIComponent(index)}/_count`);
    const text = await res.text();
    if (!res.ok) {
      throw new Error(this.#mask(`Search ${index}/_count: HTTP ${res.status} ${text.slice(0, 300)}`));
    }
    const json = JSON.parse(text) as { count?: number };
    return json.count ?? 0;
  }

  /** Fetches a single document by id, or `undefined` when it does not exist. Read-only. */
  async get<T = Record<string, unknown>>(index: string, id: string): Promise<SearchDocument<T> | undefined> {
    return (await this.#getById<T>(index, id)).doc;
  }

  async #getById<T>(index: string, id: string): Promise<Probe<T>> {
    assertIndexName(index);
    const res = await this.#request('GET', `/${encodeURIComponent(index)}/_doc/${encodeURIComponent(id)}`);
    const text = await res.text();
    if (res.status === 404) return { indexMissing: indexMissing(text) };
    if (!res.ok) {
      throw new Error(this.#mask(`Search ${index}/_doc/${id}: HTTP ${res.status} ${text.slice(0, 300)}`));
    }
    const json = JSON.parse(text) as { _id: string; _index: string; _version?: number; found?: boolean; _source?: T };
    if (json.found === false) return { indexMissing: false };
    return {
      indexMissing: false,
      doc: { id: json._id, index: json._index, version: json._version, source: (json._source ?? {}) as T },
    };
  }

  /**
   * Polls `index` until a document matching `queryOrId` (either a document id string or a Query DSL object) becomes
   * visible. Never forces a refresh. An index that does not exist yet is waited for, as the service may create it.
   */
  async expectDocument<T = Record<string, unknown>>(
    index: string,
    queryOrId: string | Record<string, unknown>,
    options: SearchExpectOptions = {},
  ): Promise<SearchDocument<T>> {
    assertSpecificQueryOrId(queryOrId, 'expectDocument');
    assertIndexName(index);
    await this.#assertNotEveryDocument(index, queryOrId, 'expectDocument');
    const timeoutMs = options.timeoutMs ?? 10_000;
    const pollMs = options.pollMs ?? 250;
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      const probe = await this.#probeOne<T>(index, queryOrId);
      if (probe.doc) return probe.doc;
      if (Date.now() >= deadline) {
        const desc = typeof queryOrId === 'string' ? `id ${JSON.stringify(queryOrId)}` : JSON.stringify(queryOrId);
        throw new Error(
          `No document in search index "${index}" matching ${desc} after ${timeoutMs} ms` +
            (probe.indexMissing ? ' (the index does not exist)' : ''),
        );
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /**
   * Polls `index` for `waitMs` (default 2s, exceeding ES/OS's 1s default refresh interval) and fails if any document
   * matches `queryOrId`. Never forces a refresh. Fails on an index that does not exist (a misspelt name would pass for
   * ever) unless `indexMayBeMissing` says the service creates it lazily.
   */
  async expectNone(
    index: string,
    queryOrId: string | Record<string, unknown>,
    options: SearchExpectNoneOptions = {},
  ): Promise<void> {
    assertSpecificQueryOrId(queryOrId, 'expectNone');
    assertIndexName(index);
    const waitMs = options.waitMs ?? 2_000;
    await this.#assertNotEveryDocument(index, queryOrId, 'expectNone');
    await this.#assertRefreshWithin(index, queryOrId, waitMs);
    const pollMs = options.pollMs ?? 250;
    const deadline = Date.now() + waitMs;

    for (;;) {
      const probe = await this.#probeOne(index, queryOrId);
      if (probe.doc) {
        const desc = typeof queryOrId === 'string' ? `id ${JSON.stringify(queryOrId)}` : JSON.stringify(queryOrId);
        throw new Error(
          `Expected no document in search index "${index}" matching ${desc}, found id ${JSON.stringify(probe.doc.id)}`,
        );
      }
      if (probe.indexMissing && !options.indexMayBeMissing)
        throw new Error(
          `Search index "${index}" does not exist, so "no document" proves nothing (a misspelt name would pass for ` +
            `ever). Declare it under indices:, or pass { indexMayBeMissing: true } when the service creates it itself`,
        );
      if (Date.now() >= deadline) return;
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /**
   * Backstop for a query `matchesEverything` cannot read: a read-only `_count` with the query and one without. Equal and
   * above one document means the query selects every document, so a hit would prove nothing about the one the test means.
   */
  async #assertNotEveryDocument(
    index: string,
    queryOrId: string | Record<string, unknown>,
    where: string,
  ): Promise<void> {
    if (typeof queryOrId === 'string') return;
    const all = await this.#countOrMissing(index);
    if (all === undefined || all <= 1) return;
    const matching = await this.#countOrMissing(index, queryOrId);
    if (matching === all)
      throw new Error(
        `${where}: the query matches every document in "${index}" (${all} of ${all}); pass a specific filter or ` +
          `document id: ${JSON.stringify(queryOrId).slice(0, 200)}`,
      );
  }

  /** `_count` of `index` (with `query`, if given); undefined when the index does not exist. */
  async #countOrMissing(index: string, query?: Record<string, unknown>): Promise<number | undefined> {
    const res =
      query !== undefined
        ? await this.#request('POST', `/${encodeURIComponent(index)}/_count`, { query })
        : await this.#request('GET', `/${encodeURIComponent(index)}/_count`);
    const text = await res.text();
    if (res.status === 404 && indexMissing(text)) return undefined;
    if (!res.ok) throw new Error(this.#mask(`Search ${index}/_count: HTTP ${res.status} ${text.slice(0, 300)}`));
    return (JSON.parse(text) as { count?: number }).count ?? 0;
  }

  /**
   * A query becomes visible only at the index's next refresh, so `expectNone` can prove absence only when it watches at
   * least one refresh interval. It reads the interval (read-only) and REFUSES, rather than waiting longer than the
   * `waitMs` the test asked for, when the interval is longer than `waitMs` or refreshing is off (`-1`). A lookup by id is
   * real time and needs no such wait.
   */
  async #assertRefreshWithin(
    index: string,
    queryOrId: string | Record<string, unknown>,
    waitMs: number,
  ): Promise<void> {
    if (typeof queryOrId === 'string') return;
    const res = await this.#request(
      'GET',
      `/${encodeURIComponent(index)}/_settings/index.refresh_interval?include_defaults=true&flat_settings=true`,
    );
    const text = await res.text();
    if (res.status === 404) return; // the index is missing: the polling below reports it
    if (!res.ok) throw new Error(this.#mask(`Search ${index}/_settings: HTTP ${res.status} ${text.slice(0, 300)}`));
    const entry = Object.values(JSON.parse(text) as Record<string, Record<string, Record<string, unknown>>>)[0];
    const raw = entry?.settings?.['index.refresh_interval'] ?? entry?.defaults?.['index.refresh_interval'];
    const ms = refreshIntervalMs(raw);
    if (ms === undefined)
      throw new Error(
        `expectNone: cannot read the refresh interval of "${index}" (${JSON.stringify(raw)}), so it cannot tell how ` +
          `long a new document takes to become searchable`,
      );
    if (ms < 0 || ms > waitMs)
      throw new Error(
        `expectNone: index "${index}" refreshes ${ms < 0 ? 'never (refresh_interval -1)' : `every ${ms} ms`}, which is ` +
          `${ms < 0 ? 'not visible to search at all' : `longer than waitMs (${waitMs} ms)`}: a query would miss a ` +
          `document indexed just before, so "no document" proves nothing. Look it up by id (real time), or pass ` +
          `waitMs of at least ${ms < 0 ? 'the interval once refreshing is on' : `${ms + 500}`}`,
      );
  }

  async #probeOne<T>(index: string, queryOrId: string | Record<string, unknown>): Promise<Probe<T>> {
    if (typeof queryOrId === 'string') return await this.#getById<T>(index, queryOrId);
    const res = await this.#request('POST', `/${encodeURIComponent(index)}/_search`, { query: queryOrId, size: 1 });
    const text = await res.text();
    if (res.status === 404 && indexMissing(text)) return { indexMissing: true };
    if (!res.ok) {
      throw new Error(this.#mask(`Search ${index}/_search: HTTP ${res.status} ${text.slice(0, 300)}`));
    }
    const json = JSON.parse(text) as {
      hits?: { hits?: Array<{ _id: string; _index: string; _source?: T }> };
    };
    const hit = json.hits?.hits?.[0];
    if (!hit) return { indexMissing: false };
    return {
      indexMissing: false,
      doc: { id: hit._id, index: hit._index, version: undefined, source: (hit._source ?? {}) as T },
    };
  }

  /** Indexes (creates or replaces) a document by id without forcing a refresh. Guarded (`<dependency>:index`). */
  async index(index: string, id: string, document: Record<string, unknown>): Promise<{ id: string; result: string }> {
    this.#guard('index');
    assertIndexName(index);
    const res = await this.#request('PUT', `/${encodeURIComponent(index)}/_doc/${encodeURIComponent(id)}`, document);
    const text = await res.text();
    if (!res.ok) {
      throw new Error(this.#mask(`Search index ${index}/_doc/${id}: HTTP ${res.status} ${text.slice(0, 300)}`));
    }
    const json = JSON.parse(text) as { _id?: string; result?: string };
    return { id: json._id ?? id, result: json.result ?? 'created' };
  }

  /** Deletes a document by id (returns false if 404). Never forces a refresh. Guarded (`<dependency>:delete`). */
  async delete(index: string, id: string): Promise<boolean> {
    this.#guard('delete');
    assertIndexName(index);
    const res = await this.#request('DELETE', `/${encodeURIComponent(index)}/_doc/${encodeURIComponent(id)}`);
    if (res.status === 404) return false;
    const text = await res.text();
    if (!res.ok) {
      throw new Error(this.#mask(`Search delete ${index}/_doc/${id}: HTTP ${res.status} ${text.slice(0, 300)}`));
    }
    return true;
  }

  /** Creates an index (ignores `resource_already_exists_exception`). Guarded (`<dependency>:create-index`). */
  async createIndex(
    index: string,
    spec: { mappings?: Record<string, unknown>; settings?: Record<string, unknown> } = {},
  ): Promise<void> {
    this.#guard('create-index');
    assertIndexName(index);
    const res = await this.#request('PUT', `/${encodeURIComponent(index)}`, spec);
    if (res.ok) return;
    const text = await res.text();
    if (res.status === 400 && text.includes('resource_already_exists_exception')) return;
    throw new Error(this.#mask(`Search createIndex ${index}: HTTP ${res.status} ${text.slice(0, 300)}`));
  }
}
