/**
 * IBM MQ through its messaging REST API v3, every message held to its queue's schema (docs/legacy.md, "IBM MQ").
 *
 * Parallel workers share the same queues without colliding: `expect()` lists message IDs via `/messagelist`,
 * non-destructively browses candidate messages via `GET /message?messageId=...`, validates the matching message
 * against its queue schema, and only then removes THAT message via `DELETE /message?messageId=...`. On `close()`,
 * every remaining message on every declared queue is browsed non-destructively and validated against its queue schema.
 */
import { inspect } from 'node:util';
import type { ProviderRow } from './coverage.ts';
import {
  assertValidMatch,
  decodeMqProperties,
  encodeMqProperties,
  loadQueueSchema,
  tryMatchMessage,
  validateQueueMessage,
  verifyQueueSchemaCompiles,
  type MqMatch,
  type MqPropertyValue,
  type QueueSchema,
} from './ibmmq-schema.ts';
import type { IbmMqDependency } from './legacy-config.ts';
import type { StubRecord } from './stubs.ts';
import { frameworkFetch, type DependencyGuard } from '../http/write-guard.ts';

export type { MqMatch, MqPropertyValue } from './ibmmq-schema.ts';

export interface MqPutOptions {
  /** Correlation ID (`ID:<48-hex>` or plain string), sent in `ibm-mq-md-correlationId`. */
  correlationId?: string;
  /** User properties, encoded into IBM MQ REST v3's `ibm-mq-usr` header. */
  properties?: Record<string, MqPropertyValue>;
}

export interface MqPutResult {
  messageId: string;
  correlationId: string | undefined;
}

export interface MqExpectOptions {
  /** How long to wait for a matching message. Default 10s. */
  timeoutMs?: number;
  /** Polling interval between queue browses. Default 100ms. */
  pollMs?: number;
}

export interface MqExpectNoneOptions {
  /** How long to watch the queue to confirm no matching message arrives. Default 1.5s. */
  waitMs?: number;
  /** Polling interval between queue browses. Default 100ms. */
  pollMs?: number;
}

export interface MqMessage<T = unknown> {
  body: string;
  /** Parsed DOM Document (for .xsd queues) or parsed JSON value (for .json queues). */
  parsed: T;
  correlationId: string | undefined;
  messageId: string;
  properties: Record<string, MqPropertyValue>;
}

export interface IbmMqConnectOptions {
  /** How long `connect()` waits for mqweb's REST API to finish starting on transient errors. Default 30s. */
  connectTimeoutMs?: number;
}

export class MqSchemaViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MqSchemaViolation';
  }
}

const CSRF_HEADER = 'ibm-mq-rest-csrf-token';
const CSRF_VALUE = 'vgate';
/** IBM MQ REST API v3 `messagelist` supports `limit` but no offset/cursor pagination. */
export const MQ_BROWSE_LIMIT = 1000;
const HEX_ID = /^ID:[0-9a-fA-F]{48}$/;

interface MessageListResponse {
  messages?: Array<{ messageId?: string; correlationId?: string; format?: string }>;
}

interface ListedQueue {
  messages: Array<{ messageId: string; correlationId?: string }>;
  /** True when `messagelist` returned the full limit, so unread messages may sit beyond it. */
  truncated: boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function validateCorrelationId(correlationId: string | undefined): void {
  if (correlationId === undefined) return;
  if (correlationId === '' || /[\r\n\0]/.test(correlationId)) {
    throw new Error('correlationId must be a non-empty single-line string');
  }
  if (correlationId.startsWith('ID:') && !HEX_ID.test(correlationId)) {
    throw new Error(
      `correlationId starting with "ID:" must be followed by 48 hex characters (24 bytes), got "${correlationId}"`,
    );
  }
}

/** Validates `restUrl` without echoing it (it may carry credentials if misconfigured). */
function validateRestUrl(name: string, restUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(restUrl);
  } catch {
    throw new Error(`restUrl of ${name} is not a valid URL`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`restUrl of ${name} must not contain credentials; use user/password`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`restUrl of ${name} must be an http or https URL`);
  }
  return restUrl.replace(/\/$/, '');
}

const TRANSIENT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * Only transient network/timeout errors are retried during `connect()`. Any non-network `TypeError` from `fetch`
 * (bad URL, credentials in URL, invalid header, bad port) is fatal and fails immediately.
 */
function isTransientFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  if (error instanceof TypeError) {
    if (error.message !== 'fetch failed') return false;
    const cause = (error as { cause?: unknown }).cause;
    if (!(cause instanceof Error) || cause instanceof TypeError) return false;
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string' && TRANSIENT_CODES.has(code)) return true;
    return /other side closed|socket|ECONN|ETIMEDOUT/i.test(cause.message);
  }
  return false;
}

export class IbmMq {
  readonly dependency: IbmMqDependency;
  readonly #baseUrl: string;
  readonly #basicToken: string;
  readonly #authHeader: string;
  readonly #password: string;
  readonly #guard: DependencyGuard;
  readonly #onRecord: (record: StubRecord) => void;
  readonly #schemas: Map<string, QueueSchema>;

  private constructor(
    readonly name: string,
    dependency: IbmMqDependency,
    baseUrl: string,
    guard: DependencyGuard,
    onRecord: (record: StubRecord) => void,
    schemas: Map<string, QueueSchema>,
  ) {
    // Keep credentials strictly in JS #private fields; never expose the password on `this.dependency` or inspect().
    this.dependency = { ...dependency, password: '[REDACTED]' };
    this.#baseUrl = baseUrl;
    this.#password = dependency.password;
    this.#basicToken = Buffer.from(`${dependency.user}:${dependency.password}`, 'utf8').toString('base64');
    this.#authHeader = `Basic ${this.#basicToken}`;
    this.#guard = guard;
    this.#onRecord = onRecord;
    this.#schemas = schemas;
  }

  [inspect.custom](): string {
    const queues = [...this.#schemas.keys()].join(', ');
    return `IbmMq { name: ${JSON.stringify(this.name)}, restUrl: ${JSON.stringify(this.#baseUrl)}, queueManager: ${JSON.stringify(this.dependency.queueManager)}, user: ${JSON.stringify(this.dependency.user)}, queues: [${queues}] }`;
  }

  #mask(text: string): string {
    let out = text;
    if (this.#password) {
      out = out.replaceAll(this.#password, '[REDACTED]');
      const encoded = encodeURIComponent(this.#password);
      if (encoded !== this.#password) out = out.replaceAll(encoded, '[REDACTED]');
    }
    if (this.#basicToken) out = out.replaceAll(this.#basicToken, '[REDACTED]');
    return out;
  }

  /** `onRecord` receives `{ dependency, operation: '<queue>', status: 'put' | 'received' }`. */
  static async connect(
    name: string,
    dependency: IbmMqDependency,
    guard: DependencyGuard,
    onRecord: (record: StubRecord) => void,
    options: IbmMqConnectOptions = {},
  ): Promise<IbmMq> {
    const baseUrl = validateRestUrl(name, dependency.restUrl);
    const entries = Object.entries(dependency.queues);
    if (entries.length === 0) {
      throw new Error(`ibmmq dependency "${name}" must declare at least one queue with its schema`);
    }
    const schemas = new Map<string, QueueSchema>(
      entries.map(([queue, { schema }]) => [queue, loadQueueSchema(queue, schema)]),
    );
    // Compile every XSD eagerly so a broken schema fails connect() instead of passing silently on an empty queue.
    for (const [queue, schema] of schemas) await verifyQueueSchemaCompiles(queue, schema);
    const mq = new IbmMq(name, dependency, baseUrl, guard, onRecord, schemas);
    await mq.#waitReady(entries[0][0], options.connectTimeoutMs ?? 30_000);
    return mq;
  }

  #queueUrl(queue: string, resource: 'message' | 'messagelist', query?: Record<string, string>): string {
    const qm = encodeURIComponent(this.dependency.queueManager);
    const q = encodeURIComponent(queue);
    const suffix = query ? `?${new URLSearchParams(query).toString()}` : '';
    return `${this.#baseUrl}/ibmmq/rest/v3/messaging/qmgr/${qm}/queue/${q}/${resource}${suffix}`;
  }

  async #request(
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    extraHeaders: Record<string, string> = {},
    body?: string,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: this.#authHeader,
      ...(method === 'POST' || method === 'DELETE' ? { [CSRF_HEADER]: CSRF_VALUE } : {}),
      ...extraHeaders,
    };
    return await frameworkFetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  }

  /** Waits until the messaging REST API responds, retrying transient boot/network errors and failing fast on 4xx/TypeError. */
  async #waitReady(probeQueue: string, timeoutMs: number): Promise<void> {
    const url = this.#queueUrl(probeQueue, 'messagelist', { limit: '1' });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let lastReason: string;
      try {
        const res = await this.#request('GET', url);
        const text = await res.text();
        if (res.ok) return;
        if (res.status < 500 || res.status === 501) {
          throw new Error(
            this.#mask(
              `IBM MQ ${this.name}: messaging REST API rejected readiness probe on queue ${probeQueue} (HTTP ${res.status}): ${text.slice(0, 300)}`,
            ),
          );
        }
        lastReason = `HTTP ${res.status}: ${text.slice(0, 200)}`;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith(`IBM MQ ${this.name}:`)) throw error;
        if (!isTransientFetchError(error)) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(this.#mask(`IBM MQ ${this.name}: messaging REST API request failed: ${reason}`), {
            cause: error,
          });
        }
        const cause = (error as { cause?: { message?: string } }).cause?.message;
        lastReason = cause ? `${(error as Error).message} (${cause})` : (error as Error).message;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          this.#mask(
            `IBM MQ ${this.name}: messaging REST API did not become ready within ${timeoutMs}ms (${lastReason})`,
          ),
        );
      }
      await sleep(Math.min(500, Math.max(10, deadline - Date.now())));
    }
  }

  #schemaOf(queue: string): QueueSchema {
    const schema = this.#schemas.get(queue);
    if (!schema) {
      throw new Error(
        `Queue "${queue}" is not declared on ibmmq dependency "${this.name}" (declared: ${[...this.#schemas.keys()].join(', ')})`,
      );
    }
    return schema;
  }

  async #listMessages(queue: string): Promise<ListedQueue> {
    const url = this.#queueUrl(queue, 'messagelist', { limit: String(MQ_BROWSE_LIMIT) });
    const res = await this.#request('GET', url);
    const text = await res.text();
    if (res.status === 204) return { messages: [], truncated: false };
    if (!res.ok) {
      throw new Error(
        this.#mask(`IBM MQ ${this.name}: GET ${queue}/messagelist -> HTTP ${res.status} ${text.slice(0, 300)}`),
      );
    }
    let payload: MessageListResponse;
    try {
      payload = JSON.parse(text) as MessageListResponse;
    } catch (error) {
      throw new Error(`IBM MQ ${this.name}: ${queue}/messagelist returned invalid JSON: ${(error as Error).message}`, {
        cause: error,
      });
    }
    if (!Array.isArray(payload.messages)) {
      throw new Error(`IBM MQ ${this.name}: ${queue}/messagelist response missing "messages" array`);
    }
    const messages = payload.messages.flatMap((entry) =>
      typeof entry.messageId === 'string' && entry.messageId !== ''
        ? [{ messageId: entry.messageId, correlationId: entry.correlationId }]
        : [],
    );
    return { messages, truncated: payload.messages.length >= MQ_BROWSE_LIMIT };
  }

  /** Puts a text message onto `queue` after holding it to the queue's schema and write guard. */
  async put(queue: string, body: string, options: MqPutOptions = {}): Promise<MqPutResult> {
    const schema = this.#schemaOf(queue);
    if (this.dependency.queues[queue]?.direction === 'out')
      throw new MqSchemaViolation(
        `Refused put to ${this.name} queue ${queue}: it is an out queue (the service puts on it); a test only checks what the service put`,
      );
    this.#guard('put');
    validateCorrelationId(options.correlationId);
    const usrHeader = encodeMqProperties(options.properties);
    const check = await validateQueueMessage(schema, body);
    if (!check.ok) {
      throw new MqSchemaViolation(
        `Refused put to ${this.name} queue ${queue}: message breaks its schema (${schema.schemaPath}):\n  ` +
          check.violations.join('\n  '),
      );
    }
    const headers: Record<string, string> = {
      'Content-Type': 'text/plain;charset=utf-8',
      ...(options.correlationId !== undefined ? { 'ibm-mq-md-correlationId': options.correlationId } : {}),
      ...(usrHeader !== undefined ? { 'ibm-mq-usr': usrHeader } : {}),
    };
    const res = await this.#request('POST', this.#queueUrl(queue, 'message'), headers, body);
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        this.#mask(`IBM MQ ${this.name}: POST ${queue}/message -> HTTP ${res.status} ${text.slice(0, 300)}`),
      );
    }
    this.#onRecord({ dependency: this.name, operation: queue, status: 'put' });
    return {
      messageId: res.headers.get('ibm-mq-md-messageid') ?? '',
      correlationId: options.correlationId,
    };
  }

  /**
   * Browses `queue` until a message carries `match`, holds it to the queue's schema, removes THAT message by its
   * messageId, and returns it. Never consumes unrelated messages belonging to other parallel workers.
   */
  async expect<T = unknown>(queue: string, match: MqMatch, options: MqExpectOptions = {}): Promise<MqMessage<T>> {
    const schema = this.#schemaOf(queue);
    if (this.dependency.queues[queue]?.direction === 'in')
      throw new MqSchemaViolation(
        `Refused expect on ${this.name} queue ${queue}: it is an in queue (the service reads it); taking a message would take the service's input`,
      );
    assertValidMatch(schema, match);
    this.#guard('get');
    const timeoutMs = options.timeoutMs ?? 10_000;
    const pollMs = options.pollMs ?? 100;
    const deadline = Date.now() + timeoutMs;
    const checked = new Set<string>();
    let sawTruncated = false;

    for (;;) {
      const listed = await this.#listMessages(queue);
      if (listed.truncated) sawTruncated = true;
      for (const entry of listed.messages) {
        if (checked.has(entry.messageId)) continue;
        const browseRes = await this.#request('GET', this.#queueUrl(queue, 'message', { messageId: entry.messageId }));
        const body = await browseRes.text();
        if (browseRes.status === 204) {
          checked.add(entry.messageId);
          continue;
        }
        if (!browseRes.ok) {
          throw new Error(
            this.#mask(
              `IBM MQ ${this.name}: GET ${queue}/message?messageId=${entry.messageId} -> HTTP ${browseRes.status} ${body.slice(0, 300)}`,
            ),
          );
        }
        if (!tryMatchMessage(schema, body, match)) {
          checked.add(entry.messageId);
          continue;
        }
        const check = await validateQueueMessage(schema, body);
        if (!check.ok) {
          throw new MqSchemaViolation(
            `Message ${entry.messageId} on ${this.name} queue ${queue} matched ${JSON.stringify(match)} but breaks its schema (${schema.schemaPath}):\n  ` +
              check.violations.join('\n  '),
          );
        }
        const delRes = await this.#request('DELETE', this.#queueUrl(queue, 'message', { messageId: entry.messageId }));
        const delText = await delRes.text();
        if (delRes.status === 204) {
          // Another parallel worker removed this exact message between browse and delete; keep looking.
          checked.add(entry.messageId);
          continue;
        }
        if (!delRes.ok) {
          throw new Error(
            this.#mask(
              `IBM MQ ${this.name}: DELETE ${queue}/message?messageId=${entry.messageId} -> HTTP ${delRes.status} ${delText.slice(0, 300)}`,
            ),
          );
        }
        this.#onRecord({ dependency: this.name, operation: queue, status: 'received' });
        return {
          body,
          parsed: check.parsed as T,
          correlationId:
            delRes.headers.get('ibm-mq-md-correlationid') ??
            browseRes.headers.get('ibm-mq-md-correlationid') ??
            entry.correlationId,
          messageId: delRes.headers.get('ibm-mq-md-messageid') ?? entry.messageId,
          properties: decodeMqProperties(delRes.headers.get('ibm-mq-usr') ?? browseRes.headers.get('ibm-mq-usr')),
        };
      }
      if (Date.now() >= deadline) {
        const truncation = sawTruncated
          ? `queue ${queue} holds at least ${MQ_BROWSE_LIMIT} messages and was too long to search completely; `
          : '';
        throw new Error(
          `No message on ${this.name} queue ${queue} matched ${JSON.stringify(match)} within ${timeoutMs}ms ` +
            `(${truncation}${checked.size} other message(s) inspected)`,
        );
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /** Watches `queue` for `waitMs` (read-only browse) and fails if any message carries `match` or queue hits the browse limit. */
  async expectNone(queue: string, match: MqMatch, options: MqExpectNoneOptions = {}): Promise<void> {
    const schema = this.#schemaOf(queue);
    assertValidMatch(schema, match);
    const waitMs = options.waitMs ?? 1_500;
    const pollMs = options.pollMs ?? 100;
    const deadline = Date.now() + waitMs;
    const checked = new Set<string>();

    for (;;) {
      const listed = await this.#listMessages(queue);
      for (const entry of listed.messages) {
        if (checked.has(entry.messageId)) continue;
        const browseRes = await this.#request('GET', this.#queueUrl(queue, 'message', { messageId: entry.messageId }));
        const body = await browseRes.text();
        if (browseRes.status === 204) {
          checked.add(entry.messageId);
          continue;
        }
        if (!browseRes.ok) {
          throw new Error(
            this.#mask(
              `IBM MQ ${this.name}: GET ${queue}/message?messageId=${entry.messageId} -> HTTP ${browseRes.status} ${body.slice(0, 300)}`,
            ),
          );
        }
        if (tryMatchMessage(schema, body, match)) {
          throw new Error(
            `Expected no message on ${this.name} queue ${queue} matching ${JSON.stringify(match)}, found ${entry.messageId}`,
          );
        }
        checked.add(entry.messageId);
      }
      if (listed.truncated) {
        throw new Error(
          `queue ${queue} holds at least ${MQ_BROWSE_LIMIT} messages; vgate cannot prove a message is absent`,
        );
      }
      if (Date.now() >= deadline) return;
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /**
   * Non-destructively browses every declared queue and validates every remaining message against its queue schema.
   * Messages that pass remain on the queue; any schema violation or queue hitting the browse limit throws.
   */
  async close(): Promise<void> {
    const failures: string[] = [];
    for (const [queue, schema] of this.#schemas) {
      const listed = await this.#listMessages(queue);
      if (listed.truncated) {
        failures.push(
          `${queue}: queue holds at least ${MQ_BROWSE_LIMIT} messages; vgate could not check every remaining message`,
        );
      }
      for (const entry of listed.messages) {
        const browseRes = await this.#request('GET', this.#queueUrl(queue, 'message', { messageId: entry.messageId }));
        const body = await browseRes.text();
        if (browseRes.status === 204) continue;
        if (!browseRes.ok) {
          failures.push(
            this.#mask(`${queue} (${entry.messageId}): GET -> HTTP ${browseRes.status} ${body.slice(0, 200)}`),
          );
          continue;
        }
        const check = await validateQueueMessage(schema, body);
        if (!check.ok) {
          failures.push(this.#mask(`${queue} (${entry.messageId}): ${check.violations.join('; ')}`));
        }
      }
    }
    if (failures.length > 0) {
      throw new MqSchemaViolation(
        `IBM MQ ${this.name}: unverified or invalid message(s) left on declared queue(s) at close:\n  ` +
          failures.join('\n  '),
      );
    }
  }
}

/** One row per (queue, direction): `put` (a test fed it) and `received` (a test checked a message on it). */
export function mqCoverage(name: string, dependency: IbmMqDependency, records: StubRecord[]): ProviderRow[] {
  // An out queue can only be covered by checking what the service put, an in queue only by putting on it.
  const statuses = { out: ['received'], in: ['put'] } as const;
  return Object.entries(dependency.queues).flatMap(([queue, { direction }]) =>
    (direction ? statuses[direction] : (['put', 'received'] as const)).map((status) => ({
      dependency: name,
      operation: queue,
      status,
      stubbed: records.some((r) => r.dependency === name && r.operation === queue && String(r.status) === status),
    })),
  );
}
