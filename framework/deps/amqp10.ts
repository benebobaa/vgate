/**
 * AMQP 1.0 broker helper for Apache ActiveMQ Artemis and Apache ActiveMQ Classic (built on `rhea`, Apache-2.0, pure JS).
 *
 * Observing without stealing:
 * - Multicast address / topic: `spy(address)` attaches a private subscription BEFORE the test acts, so the service's
 *   own subscribers still get every message and the test sees a copy (`spy.expect`, `spy.expectNone`).
 * - Anycast queue written by the service and read by nothing in the environment: `expect(queue, match)` browses
 *   (receiver source distribution-mode `copy`: the broker keeps every message), finds the message that satisfies
 *   `match`, then removes exactly that one with a second receiver whose selector names it (credit 1, accept), and
 *   returns it. Other messages, including those of other parallel workers, stay. `expect` refuses, consuming nothing,
 *   when the broker does not confirm `copy`, ignores or drops the selector, delivers another message than the matched
 *   one (it is released untouched), or the message cannot be named (no message id, and no `by` property).
 * - Anycast queue consumed by the service: feed it with `send` (guarded); never consume from it.
 *
 * Nothing passes by default. Both brokers create an address or queue the moment a client attaches to it, so a misspelt
 * name would be happy and empty, and `expectNone` would pass for ever. `browse`, `expectNone` and `spy` therefore ask
 * the broker's management API (Jolokia on the console port: `management`) whether the queue or topic exists BEFORE
 * attaching, and refuse otherwise; without a management endpoint they refuse too. A browse reports `complete: false`
 * when the broker never confirmed the end of the queue, and `expectNone` then refuses ("cannot prove absence"). A spy
 * whose link or connection closes after it opened records when and why, and `expect` / `expectNone` then throw
 * "closed at ..."; it keeps at most 10,000 messages and throws "buffer full" beyond that rather than drop silently.
 *
 * Read-only: `browse`, `expectNone` and everything on a spy that is not `spy()` itself. Guarded (refused in a
 * non-disposable environment unless allowWrites lists `<dependency>:<operation>`): `spy` (creates a subscription),
 * `send`, and `remove` (`expect`).
 */
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import rhea from 'rhea';
import type { Connection, ConnectionOptions, Container, Delivery, EventContext, Message, Receiver, Sender } from 'rhea';
import { frameworkFetch, type DependencyGuard } from '../http/write-guard.ts';

export interface Amqp10Message {
  messageId: string | undefined;
  correlationId: string | undefined;
  subject: string | undefined;
  /** UTF-8 text representation of the AMQP body. */
  body: string;
  /** Parsed JSON when `body` is valid JSON, or the decoded body value / string. */
  value: unknown;
  /** AMQP application_properties. */
  properties: Record<string, unknown>;
}

export interface Amqp10SendOptions {
  /** AMQP application_properties. */
  properties?: Record<string, unknown>;
  /** Explicit AMQP message_id; defaults to a random UUID so messages remain selectable. */
  messageId?: string;
  /** Optional AMQP correlation_id. */
  correlationId?: string;
  /** Optional AMQP subject. */
  subject?: string;
  /** Destination routing: `'anycast'` (queue, default) or `'multicast'` (topic). */
  routing?: 'anycast' | 'multicast';
}

export interface Amqp10BrowseResult {
  messages: Amqp10Message[];
  /** True when the queue held at least `maxMessages`, so unread messages may sit beyond the browse window. */
  truncated: boolean;
  /**
   * True when the broker confirmed (drain) that it had no more message to deliver. False when the browse ended on a
   * timeout or a closed link: the list may then be missing messages, and absence cannot be concluded from it.
   */
  complete: boolean;
}

/** The broker's management API, asked whether a queue or topic exists before the helper attaches to it. */
export interface Amqp10Management {
  /** Which Jolokia layout to ask: Artemis (`/console/jolokia`) or Classic (`/api/jolokia`). */
  flavor: 'artemis' | 'classic';
  /**
   * Console base URL, e.g. `http://127.0.0.1:8161`, with `user:password@` for Basic auth. Left out, it is the AMQP
   * host on port 8161 with the AMQP credentials (for Classic: the web user `admin` with the AMQP password), which is
   * how the catalog's kinds are set up.
   */
  url?: string;
}

export interface Amqp10ConnectOptions {
  /** Connection handshake timeout in milliseconds. Default 10s. */
  connectTimeoutMs?: number;
  /** The management API that tells whether a destination exists (see `Amqp10Management`). */
  management?: Amqp10Management;
}

/** Messages a spy keeps; beyond that it refuses `expect` / `expectNone` ("buffer full") instead of dropping silently. */
export const SPY_BUFFER_LIMIT = 10_000;

/** What a Jolokia ObjectName pattern can carry: names the catalog's kinds accept. */
const DESTINATION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const DEFAULT_BROWSE_LIMIT = 500;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * An AMQP message or correlation id as text. Only strings and numbers: a uuid or binary id arrives as raw bytes, which
 * a selector cannot name, so it is left undefined (and `expect` then refuses to remove by id, see `by`).
 */
function decodeId(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'bigint') return String(raw);
  return undefined;
}

function decodeBody(raw: unknown): { body: string; value: unknown } {
  if (typeof raw === 'string') {
    let value: unknown = raw;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      // plain text
    }
    return { body: raw, value };
  }
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    const text = Buffer.from(raw).toString('utf8');
    let value: unknown = text;
    try {
      value = JSON.parse(text) as unknown;
    } catch {
      // plain text
    }
    return { body: text, value };
  }
  if (raw && typeof raw === 'object' && 'content' in raw) {
    const content = (raw as { content?: unknown }).content;
    if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
      return decodeBody(content);
    }
  }
  if (raw === undefined || raw === null) {
    return { body: '', value: raw };
  }
  const body = JSON.stringify(raw);
  return { body, value: raw };
}

function toMessage(msg: Message): Amqp10Message {
  const { body, value } = decodeBody(msg.body);
  return {
    messageId: decodeId(msg.message_id),
    correlationId: decodeId(msg.correlation_id),
    subject: msg.subject,
    body,
    value,
    properties: { ...(msg.application_properties ?? {}) },
  };
}

function escapeSqlLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

/** Words a JMS selector reads as operators or literals, so they cannot name a property. */
const SELECTOR_WORDS = new Set(['NULL', 'TRUE', 'FALSE', 'NOT', 'AND', 'OR', 'BETWEEN', 'LIKE', 'IN', 'IS', 'ESCAPE']);

/** `key = value` for a JMS selector, from a message's own application property; refuses what it cannot state exactly. */
function propertySelector(key: string, value: unknown): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || SELECTOR_WORDS.has(key.toUpperCase()))
    throw new Error(`property "${key}" cannot be named in a selector (letters, digits and _, not a selector keyword)`);
  if (typeof value === 'string') return `${key} = '${escapeSqlLiteral(value)}'`;
  if (typeof value === 'boolean') return `${key} = ${value ? 'TRUE' : 'FALSE'}`;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return `${key} = ${value}`;
  throw new Error(
    `property "${key}" holds ${typeof value} ${String(value)}: only a string, a boolean or a safe integer can select`,
  );
}

/**
 * The same message: ids, subject, body and every application property equal (messages identical in all of them are
 * interchangeable; one that differs in any, even with the same message id, is another message).
 */
function sameMessage(a: Amqp10Message, b: Amqp10Message): boolean {
  return (
    a.messageId === b.messageId &&
    a.correlationId === b.correlationId &&
    a.subject === b.subject &&
    a.body === b.body &&
    JSON.stringify(sortKeys(a.properties)) === JSON.stringify(sortKeys(b.properties))
  );
}

function sortKeys(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object') {
    const amqp = err as { condition?: string; description?: string };
    if (amqp.condition || amqp.description) {
      return [amqp.condition, amqp.description].filter(Boolean).join(': ');
    }
  }
  return String(err);
}

interface ManagementTarget {
  flavor: 'artemis' | 'classic';
  baseUrl: string;
  authHeader: string | undefined;
  /** Credentials to blank out of any message. */
  secrets: string[];
}

function managementTarget(
  management: Amqp10Management | undefined,
  host: string,
  username: string | undefined,
  password: string | undefined,
): ManagementTarget | undefined {
  if (!management) return undefined;
  let url: URL;
  let user: string | undefined;
  let pass: string | undefined;
  if (management.url !== undefined) {
    try {
      url = new URL(management.url);
    } catch {
      throw new Error('AMQP 1.0 management url is not a valid URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      throw new Error(`AMQP 1.0 management url must be http or https (got ${url.protocol})`);
    user = url.username ? decodeURIComponent(url.username) : undefined;
    pass = url.password ? decodeURIComponent(url.password) : undefined;
  } else {
    url = new URL(`http://${host.includes(':') ? `[${host}]` : host}:8161`);
    user = management.flavor === 'classic' ? 'admin' : username;
    pass = password;
  }
  url.username = '';
  url.password = '';
  const token =
    user !== undefined || pass !== undefined
      ? Buffer.from(`${user ?? ''}:${pass ?? ''}`).toString('base64')
      : undefined;
  return {
    flavor: management.flavor,
    baseUrl: url.toString().replace(/\/$/, ''),
    authHeader: token ? `Basic ${token}` : undefined,
    secrets: [...(pass ? [pass, encodeURIComponent(pass)] : []), ...(token ? [token] : [])],
  };
}

/** Private topic subscription opened before the test acts; receives copies without stealing from the service. */
export class Amqp10Spy {
  readonly #received: Amqp10Message[] = [];
  readonly #waiters = new Set<() => void>();
  readonly #receiver: Receiver;
  readonly #onStop: () => void;
  readonly #bufferLimit: number;
  #stopped = false;
  #closed: { at: string; reason: string } | undefined;
  #overflowed = false;

  constructor(
    readonly address: string,
    receiver: Receiver,
    onStop: () => void,
    bufferLimit = SPY_BUFFER_LIMIT,
  ) {
    this.#receiver = receiver;
    this.#onStop = onStop;
    this.#bufferLimit = bufferLimit;
  }

  /** @internal */
  push(message: Amqp10Message): void {
    if (this.#received.length >= this.#bufferLimit) this.#overflowed = true;
    else this.#received.push(message);
    this.#wakeAll();
  }

  /** @internal The link or the connection closed after the spy opened (not through `stop()`). */
  markClosed(reason: string): void {
    if (this.#stopped || this.#closed) return;
    this.#closed = { at: new Date().toISOString(), reason };
    this.#wakeAll();
  }

  #wakeAll(): void {
    for (const wake of [...this.#waiters]) wake();
  }

  /** The error that says why this spy can no longer tell absence from deafness; undefined while it can. */
  #cannotObserve(): Error | undefined {
    if (this.#closed)
      return new Error(
        `AMQP 1.0 spy on "${this.address}" closed at ${this.#closed.at} (${this.#closed.reason}): what the topic carried ` +
          `since then was not seen, so it proves nothing. Open a new spy before the test acts`,
      );
    if (this.#overflowed)
      return new Error(
        `AMQP 1.0 spy on "${this.address}" is full (buffer full: ${this.#bufferLimit} messages) and dropped what ` +
          `came after, so it cannot tell whether a later message matches. Narrow the test, or open the spy later`,
      );
    return undefined;
  }

  async #wait(ms: number): Promise<void> {
    await new Promise<void>((done) => {
      const wake = () => {
        this.#waiters.delete(wake);
        clearTimeout(timer);
        done();
      };
      const timer = setTimeout(wake, ms);
      this.#waiters.add(wake);
    });
  }

  /** First message (since this spy attached) for which `match` holds, within `timeoutMs`. */
  async expect(match: (message: Amqp10Message) => boolean, { timeoutMs = 10_000 } = {}): Promise<Amqp10Message> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.#received.find(match);
      if (hit) return hit;
      const deaf = this.#cannotObserve();
      if (deaf) throw deaf;
      const left = deadline - Date.now();
      if (left <= 0) {
        const preview =
          this.#received
            .slice(0, 3)
            .map((m) => m.body.slice(0, 80))
            .join(' | ') || 'none';
        throw new Error(
          `No matching AMQP 1.0 message on topic "${this.address}" after ${timeoutMs} ms (${this.#received.length} other(s): ${preview})`,
        );
      }
      await this.#wait(left);
    }
  }

  /** Proves no message matching `match` arrives within `waitMs`; throws if the spy stopped hearing meanwhile. */
  async expectNone(match: (message: Amqp10Message) => boolean = () => true, { waitMs = 1_500 } = {}): Promise<void> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const hit = this.#received.find(match);
      if (hit) {
        throw new Error(`Expected no AMQP 1.0 message on topic "${this.address}", got ${hit.body.slice(0, 120)}`);
      }
      const deaf = this.#cannotObserve();
      if (deaf) throw deaf;
      const left = deadline - Date.now();
      if (left <= 0) return;
      await this.#wait(left);
    }
  }

  get messages(): readonly Amqp10Message[] {
    return this.#received;
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#onStop();
    await new Promise<void>((resolve) => {
      if (this.#receiver.is_closed()) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 1_000);
      this.#receiver.once('receiver_close', () => {
        clearTimeout(timer);
        resolve();
      });
      this.#receiver.close();
    });
  }
}

export class Amqp10Broker {
  readonly #container: Container;
  readonly #connection: Connection;
  readonly #guard: DependencyGuard;
  readonly #host: string;
  readonly #port: number;
  readonly #secrets: string[];
  readonly #management: ManagementTarget | undefined;
  readonly #topicPrefix: string;
  readonly #queuePrefix: string;
  readonly #spies = new Set<Amqp10Spy>();
  #closed = false;

  private constructor(
    container: Container,
    connection: Connection,
    guard: DependencyGuard,
    host: string,
    port: number,
    password: string | undefined,
    management: ManagementTarget | undefined,
  ) {
    this.#container = container;
    this.#connection = connection;
    this.#guard = guard;
    this.#host = host;
    this.#port = port;
    this.#management = management;
    this.#secrets = [...(password ? [password, encodeURIComponent(password)] : []), ...(management?.secrets ?? [])];
    // A spy cannot hear once its connection is gone: it records that, and says so when asked to prove anything.
    const lost = (reason: string) => () => {
      for (const spy of this.#spies) spy.markClosed(reason);
    };
    connection.on('disconnected', lost('connection lost'));
    connection.on('connection_close', lost('connection closed by the broker'));
    connection.on('connection_error', lost('connection error'));
    connection.on('protocol_error', lost('protocol error'));
    // ActiveMQ Classic advertises `topic-prefix: 'topic://'` and `queue-prefix: 'queue://'` in the AMQP open frame,
    // while ActiveMQ Artemis routes by terminus capability on the bare address.
    const props = (connection.properties ?? {}) as Record<string, unknown>;
    this.#topicPrefix = typeof props['topic-prefix'] === 'string' ? props['topic-prefix'] : '';
    this.#queuePrefix = typeof props['queue-prefix'] === 'string' ? props['queue-prefix'] : '';
  }

  [inspect.custom](): string {
    return `Amqp10Broker { host: ${JSON.stringify(this.#host)}, port: ${this.#port}, product: ${JSON.stringify(this.product)} }`;
  }

  /** Product name reported by the broker in its AMQP 1.0 open frame, if any. */
  get product(): string | undefined {
    const raw: unknown = this.#connection.properties?.product;
    return typeof raw === 'string' ? raw : undefined;
  }

  #mask(text: string): string {
    let out = text;
    for (const secret of this.#secrets) out = out.replaceAll(secret, '[REDACTED]');
    return out;
  }

  /**
   * Whether `name` exists as a queue or a topic, from the broker's management API. Attaching a link to a missing one
   * would CREATE it (both brokers auto-create), so every read path asks first.
   */
  async #destinationExists(name: string, kind: 'queue' | 'topic'): Promise<boolean> {
    const target = this.#management;
    if (!target)
      throw new Error(
        `Cannot tell whether ${kind} "${name}" exists: this broker was connected without a management endpoint, and ` +
          `attaching to a missing ${kind} would create it. Connect with { management: { flavor, url } } (the catalog ` +
          `fixture does, from the dependency's managementUrl). Nothing was attached`,
      );
    const bare = name.replace(/^(?:queue|topic):\/\//, '');
    if (!DESTINATION_NAME.test(bare))
      throw new Error(
        `${kind} name ${JSON.stringify(name)} cannot be checked against the management API (use letters, digits, ".", ` +
          `"_" and "-"). Nothing was attached`,
      );
    const pattern =
      target.flavor === 'artemis'
        ? kind === 'queue'
          ? `org.apache.activemq.artemis:address="${bare}",component=addresses,subcomponent=queues,routing-type="anycast",queue="${bare}",*`
          : `org.apache.activemq.artemis:address="${bare}",component=addresses,*`
        : `org.apache.activemq:type=Broker,brokerName=*,destinationType=${kind === 'queue' ? 'Queue' : 'Topic'},destinationName=${bare}`;
    const base = `${target.baseUrl}${target.flavor === 'artemis' ? '/console/jolokia' : '/api/jolokia'}`;
    let text: string;
    let status: number;
    try {
      const res = await frameworkFetch(`${base}/search/${encodeURI(pattern)}`, {
        headers: { Origin: 'http://localhost', ...(target.authHeader ? { Authorization: target.authHeader } : {}) },
        signal: AbortSignal.timeout(10_000),
      });
      status = res.status;
      text = await res.text();
    } catch (error) {
      throw new Error(
        this.#mask(
          `Cannot tell whether ${kind} "${name}" exists: the management API at ${target.baseUrl} did not answer ` +
            `(${formatError(error)}). Nothing was attached`,
        ),
        { cause: error },
      );
    }
    let value: unknown;
    try {
      const json = JSON.parse(text) as { status?: number; value?: unknown };
      if (status === 200 && json.status === 200) value = json.value;
    } catch {
      // not JSON: reported below
    }
    if (!Array.isArray(value))
      throw new Error(
        this.#mask(
          `Cannot tell whether ${kind} "${name}" exists: the management API at ${target.baseUrl} answered HTTP ` +
            `${status} ${text.slice(0, 160)}. Nothing was attached`,
        ),
      );
    return value.length > 0;
  }

  #missing(name: string, kind: 'queue' | 'topic'): Error {
    return new Error(
      `AMQP 1.0 ${kind} "${name}" does not exist on the broker. Attaching would create it (the broker auto-creates), ` +
        `and an empty ${kind} that is a typo would pass every "no message" check, so nothing was attached. Declare it ` +
        `in the environment, or wait until the service has created it`,
    );
  }

  #resolveAddress(address: string, routing: 'anycast' | 'multicast'): string {
    if (routing === 'multicast' && this.#topicPrefix && !address.startsWith(this.#topicPrefix)) {
      return `${this.#topicPrefix}${address}`;
    }
    if (routing === 'anycast' && this.#queuePrefix && !address.startsWith(this.#queuePrefix)) {
      return `${this.#queuePrefix}${address}`;
    }
    return address;
  }

  /** Connects to `amqp://[user:password@]host[:port]` (or `amqps://...`). */
  static async connect(
    url: string,
    guard: DependencyGuard = () => undefined,
    options: Amqp10ConnectOptions = {},
  ): Promise<Amqp10Broker> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('AMQP 1.0 URL is not a valid URL');
    }
    if (parsed.protocol !== 'amqp:' && parsed.protocol !== 'amqps:') {
      throw new Error(`AMQP 1.0 URL must use amqp:// or amqps:// (got ${parsed.protocol})`);
    }
    const tls = parsed.protocol === 'amqps:';
    const host = parsed.hostname;
    const port = parsed.port ? Number(parsed.port) : tls ? 5671 : 5672;
    const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;

    const mask = (text: string) => {
      if (!password) return text;
      const encoded = encodeURIComponent(password);
      return text.replaceAll(password, '[REDACTED]').replaceAll(encoded, '[REDACTED]');
    };

    const container = rhea.create_container({ id: `vgate-amqp10-${randomUUID()}` });
    const connection = container.connect({
      host,
      port,
      ...(tls ? { transport: 'tls' as const } : {}),
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      reconnect: false,
    } as ConnectionOptions);

    const timeoutMs = options.connectTimeoutMs ?? 10_000;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        connection.removeListener('connection_open', onOpen);
        connection.removeListener('connection_error', onError);
        connection.removeListener('protocol_error', onError);
        connection.removeListener('disconnected', onDisconnected);
        connection.removeListener('error', onError);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (ctx: EventContext | Error) => {
        cleanup();
        const err = ctx instanceof Error ? ctx : (ctx.error ?? ctx.connection?.error ?? new Error('connection error'));
        reject(new Error(mask(`AMQP 1.0 connect ${host}:${port} failed: ${formatError(err)}`)));
      };
      const onDisconnected = (ctx: EventContext) => {
        cleanup();
        const err = ctx.error ?? new Error('disconnected before connection_open');
        reject(new Error(mask(`AMQP 1.0 connect ${host}:${port} failed: ${formatError(err)}`)));
      };
      const timer = setTimeout(() => {
        cleanup();
        connection.close();
        reject(new Error(`AMQP 1.0 connect ${host}:${port} timed out after ${timeoutMs} ms`));
      }, timeoutMs);

      connection.once('connection_open', onOpen);
      connection.once('connection_error', onError);
      connection.once('protocol_error', onError);
      connection.once('disconnected', onDisconnected);
      connection.once('error', onError);
    });

    // Prevent unhandled connection errors from crashing the test worker after connect().
    connection.on('error', () => undefined);
    connection.on('connection_error', () => undefined);
    connection.on('protocol_error', () => undefined);
    connection.on('disconnected', () => undefined);

    return new Amqp10Broker(
      container,
      connection,
      guard,
      host,
      port,
      password,
      managementTarget(options.management, host, username, password),
    );
  }

  /**
   * Attaches a private subscription to a multicast address (topic) BEFORE the test acts. The service's own subscribers
   * continue to receive every message.
   */
  async spy(address: string, { bufferLimit = SPY_BUFFER_LIMIT }: { bufferLimit?: number } = {}): Promise<Amqp10Spy> {
    this.#guard('spy');
    if (!(await this.#destinationExists(address, 'topic'))) throw this.#missing(address, 'topic');
    const resolved = this.#resolveAddress(address, 'multicast');
    const pending: Amqp10Message[] = [];
    // eslint-disable-next-line prefer-const -- read by the message handler before the spy exists
    let spy: Amqp10Spy | undefined;

    const receiver = this.#connection.open_receiver({
      source: {
        address: resolved,
        capabilities: ['topic'],
        expiry_policy: 'link-detach',
      },
      autoaccept: true,
    });

    receiver.on('message', (ctx: EventContext) => {
      if (!ctx.message) return;
      const msg = toMessage(ctx.message);
      if (spy) spy.push(msg);
      else pending.push(msg);
    });

    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        receiver.removeListener('receiver_open', onOpen);
        receiver.removeListener('receiver_error', onError);
        receiver.removeListener('receiver_close', onClose);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (ctx: EventContext) => {
        cleanup();
        reject(new Error(this.#mask(`AMQP 1.0 spy on "${address}" failed: ${formatError(ctx.receiver?.error)}`)));
      };
      const onClose = (ctx: EventContext) => {
        cleanup();
        reject(
          new Error(
            this.#mask(`AMQP 1.0 spy on "${address}" closed before opening: ${formatError(ctx.receiver?.error)}`),
          ),
        );
      };
      const timer = setTimeout(() => {
        cleanup();
        receiver.close();
        reject(new Error(`AMQP 1.0 spy on "${address}" timed out waiting for receiver_open`));
      }, 10_000);
      receiver.once('receiver_open', onOpen);
      receiver.once('receiver_error', onError);
      receiver.once('receiver_close', onClose);
    });

    spy = new Amqp10Spy(address, receiver, () => this.#spies.delete(spy!), bufferLimit);
    const deaf = spy;
    receiver.on('receiver_close', (ctx: EventContext) =>
      deaf.markClosed(this.#mask(`link closed${ctx.receiver?.error ? `: ${formatError(ctx.receiver.error)}` : ''}`)),
    );
    receiver.on('receiver_error', (ctx: EventContext) =>
      deaf.markClosed(this.#mask(`link error: ${formatError(ctx.receiver?.error)}`)),
    );
    for (const msg of pending) spy.push(msg);
    this.#spies.add(spy);
    return spy;
  }

  /**
   * Non-destructively browses an anycast queue using AMQP 1.0 `distribution_mode: 'copy'`. Refuses immediately without
   * granting credit if the broker does not confirm `distribution_mode: 'copy'` in its attach response.
   */
  async browse(
    queue: string,
    options: { maxMessages?: number; drainTimeoutMs?: number } = {},
  ): Promise<Amqp10BrowseResult> {
    // Attaching to a missing queue would create it: look first, and attach nothing when it is not there.
    if (!(await this.#destinationExists(queue, 'queue'))) throw this.#missing(queue, 'queue');
    return await this.#attachBrowse(queue, options);
  }

  /** The browse itself, for a queue known to exist. */
  async #attachBrowse(
    queue: string,
    { maxMessages = DEFAULT_BROWSE_LIMIT, drainTimeoutMs = 1_000 } = {},
  ): Promise<Amqp10BrowseResult> {
    const resolved = this.#resolveAddress(queue, 'anycast');
    const messages: Amqp10Message[] = [];
    const receiver = this.#connection.open_receiver({
      source: {
        address: resolved,
        distribution_mode: 'copy',
        capabilities: ['queue'],
      },
      credit_window: 0,
      autoaccept: false,
    });

    let complete = false;
    try {
      await new Promise<void>((resolve, reject) => {
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        // eslint-disable-next-line prefer-const -- read by `finish`, which the timer itself calls
        let openTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (err?: Error) => {
          if (drainTimer) clearTimeout(drainTimer);
          if (openTimer) clearTimeout(openTimer);
          receiver.removeAllListeners('receiver_open');
          receiver.removeAllListeners('message');
          receiver.removeAllListeners('receiver_drained');
          receiver.removeAllListeners('receiver_error');
          receiver.removeAllListeners('receiver_close');
          if (err) reject(err);
          else resolve();
        };

        openTimer = setTimeout(() => {
          finish(new Error(`AMQP 1.0 browse on queue "${queue}" timed out waiting for receiver_open`));
        }, 10_000);

        receiver.once('receiver_open', (ctx: EventContext) => {
          if (openTimer) clearTimeout(openTimer);
          const remoteMode = ctx.receiver?.source?.distribution_mode;
          if (remoteMode !== 'copy') {
            finish(
              new Error(
                `Refused browse on queue "${queue}": broker did not accept AMQP 1.0 distribution-mode "copy" ` +
                  `(got ${JSON.stringify(remoteMode)}); refusing to consume messages`,
              ),
            );
            return;
          }
          receiver.add_credit(maxMessages);
          receiver.drain_credit();
          drainTimer = setTimeout(() => finish(), drainTimeoutMs);
        });

        receiver.on('message', (ctx: EventContext) => {
          if (ctx.message) messages.push(toMessage(ctx.message));
          if (messages.length >= maxMessages) finish();
        });

        receiver.once('receiver_drained', () => {
          complete = true;
          finish();
        });
        receiver.once('receiver_error', (ctx: EventContext) => {
          finish(
            new Error(this.#mask(`AMQP 1.0 browse on queue "${queue}" failed: ${formatError(ctx.receiver?.error)}`)),
          );
        });
        receiver.once('receiver_close', (ctx: EventContext) => {
          const err = ctx.receiver?.error;
          if (err) {
            finish(new Error(this.#mask(`AMQP 1.0 browse on queue "${queue}" closed: ${formatError(err)}`)));
          } else {
            finish();
          }
        });
      });
    } finally {
      await new Promise<void>((resolve) => {
        if (receiver.is_closed()) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1_000);
        receiver.once('receiver_close', () => {
          clearTimeout(timer);
          resolve();
        });
        receiver.close();
      });
    }

    return { messages, truncated: messages.length >= maxMessages, complete };
  }

  /**
   * Removes ONE specific message: a receiver whose selector is `expr`, with credit 1, that accepts the delivered message
   * only when `isExpected` confirms it is the one browsed. Returns the removed message, `undefined` if no message
   * matched the selector, or throws if the broker ignored the selector or delivered another message (which is released
   * back to the queue untouched).
   */
  async #removeWhere(
    queue: string,
    expr: string,
    isExpected: (message: Amqp10Message) => boolean,
    timeoutMs = 2_000,
  ): Promise<Amqp10Message | undefined> {
    const resolved = this.#resolveAddress(queue, 'anycast');
    const receiver = this.#connection.open_receiver({
      source: {
        address: resolved,
        capabilities: ['queue'],
        filter: rhea.filter.selector(expr),
      },
      credit_window: 0,
      autoaccept: false,
    });
    // Set once a disposition (accept or release) was sent: the link is then closed only after a moment, so the frame
    // is on the wire before the detach.
    let dispositionSent = false;

    try {
      return await new Promise<Amqp10Message | undefined>((resolve, reject) => {
        // eslint-disable-next-line prefer-const -- read by `finish`, which the timer itself calls
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        let settled = false;
        // A message was delivered. From then on the outcome is decided in the message handler alone: the drain
        // confirmation that follows the transfer, and the timer, must not settle an accepted message as "nothing".
        let delivered = false;
        const finish = (err?: Error, msg?: Amqp10Message) => {
          if (settled) return;
          settled = true;
          if (waitTimer) clearTimeout(waitTimer);
          receiver.removeAllListeners('receiver_open');
          receiver.removeAllListeners('message');
          receiver.removeAllListeners('receiver_drained');
          receiver.removeAllListeners('receiver_error');
          receiver.removeAllListeners('receiver_close');
          if (err) reject(err);
          else resolve(msg);
        };

        waitTimer = setTimeout(() => {
          if (!delivered) finish();
        }, timeoutMs);

        receiver.once('receiver_open', (ctx: EventContext) => {
          const remoteFilter = ctx.receiver?.source?.filter;
          if (!remoteFilter || Object.keys(remoteFilter).length === 0) {
            finish(
              new Error(
                `Refused selective removal on queue "${queue}": broker did not accept the AMQP 1.0 selector filter; ` +
                  `refusing to consume unfiltered messages`,
              ),
            );
            return;
          }
          receiver.add_credit(1);
          receiver.drain_credit();
        });

        receiver.once('message', (ctx: EventContext) => {
          delivered = true;
          const delivery: Delivery | undefined = ctx.delivery;
          if (!ctx.message || !delivery) {
            finish();
            return;
          }
          const got = toMessage(ctx.message);
          if (!isExpected(got)) {
            // The broker ignored the selector, or another message answers it too: release it untouched and refuse.
            delivery.release({ delivery_failed: false });
            dispositionSent = true;
            finish(
              new Error(
                `Refused selective removal on queue "${queue}": the broker delivered a message other than the one ` +
                  `matched for selector ${expr} (it ignored the selector, or the selector is not unique: two messages ` +
                  `can share an id, in which case pass { by: "<application property>" }); that message was released ` +
                  `back to the queue untouched`,
              ),
            );
            return;
          }
          delivery.accept();
          dispositionSent = true;
          finish(undefined, got);
        });

        receiver.once('receiver_drained', () => {
          // The drain confirmation follows the transfer when a message was delivered: it then settles nothing.
          if (!delivered) finish();
        });

        receiver.once('receiver_error', (ctx: EventContext) => {
          if (delivered) return;
          finish(
            new Error(
              this.#mask(`AMQP 1.0 selector receive on queue "${queue}" failed: ${formatError(ctx.receiver?.error)}`),
            ),
          );
        });
        receiver.once('receiver_close', (ctx: EventContext) => {
          if (delivered) return;
          const err = ctx.receiver?.error;
          if (err) {
            finish(new Error(this.#mask(`AMQP 1.0 selector receive on queue "${queue}" closed: ${formatError(err)}`)));
          } else {
            finish();
          }
        });
      });
    } finally {
      if (dispositionSent) await sleep(50);
      await new Promise<void>((resolve) => {
        if (receiver.is_closed()) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1_000);
        receiver.once('receiver_close', () => {
          clearTimeout(timer);
          resolve();
        });
        receiver.close();
      });
    }
  }

  /** Removes the browsed `hit` (see `expect`); undefined when it is no longer on the queue. */
  async #removeHit(
    queue: string,
    hit: Amqp10Message,
    match: (message: Amqp10Message) => boolean,
    by: string | undefined,
  ): Promise<Amqp10Message | undefined> {
    // Accepted only when the delivered message is the browsed one in every respect (ids, subject, body, properties:
    // two messages can share an id) AND still satisfies the caller's match; anything else is released untouched.
    const isExpected = (got: Amqp10Message) => sameMessage(got, hit) && match(got);
    if (by !== undefined) {
      const expr = propertySelector(by, hit.properties[by]);
      const removed = await this.#removeWhere(queue, expr, isExpected);
      if (removed) return removed;
      return await this.#stillQueued(queue, (m) => sameMessage(m, hit), `selector ${expr}`);
    }
    if (!hit.messageId) {
      throw new Error(
        `Cannot remove the matched message from queue "${queue}": it has no AMQP message id (ActiveMQ Artemis gives ` +
          `none to a message written over STOMP). Pass { by: "<application property>" } naming a property whose ` +
          `value identifies the message, or write it over a protocol that sets a message id. Nothing was consumed.`,
      );
    }
    // The AMQP-JMS mapping names a plain string id `foo` as `ID:foo`; an id already prefixed `ID:` keeps its prefix.
    const candidates = hit.messageId.startsWith('ID:') ? [hit.messageId] : [`ID:${hit.messageId}`, hit.messageId];
    for (const candidate of candidates) {
      const removed = await this.#removeWhere(queue, `JMSMessageID = '${escapeSqlLiteral(candidate)}'`, isExpected);
      if (removed) return removed;
    }
    return await this.#stillQueued(queue, (m) => sameMessage(m, hit), 'a JMSMessageID selector');
  }

  /** After a selector found nothing: undefined if the message is gone, else the broker did not match it, so refuse. */
  async #stillQueued(queue: string, same: (message: Amqp10Message) => boolean, how: string): Promise<undefined> {
    const after = await this.#attachBrowse(queue);
    if (after.messages.some(same))
      throw new Error(
        `Refused to consume from queue "${queue}": the matched message is still queued but the broker did not match ` +
          `it with ${how}; nothing was consumed`,
      );
    return undefined;
  }

  /**
   * For an anycast queue the service writes to and nothing in the environment reads: browses (without consuming) until a
   * message satisfies `match`, then removes exactly that message and returns it. Other messages, including those of
   * other parallel workers, stay on the queue. Guarded (`<dependency>:remove`).
   *
   * The message is named to the broker by its AMQP message id (a selector on `JMSMessageID`). A message that has none
   * (ActiveMQ Artemis gives none to a message written over STOMP) can be removed `by` an application property whose
   * value identifies it: the helper then accepts only a delivered message identical to the matched one, and releases
   * any other. When neither names the message exactly, it refuses rather than consume.
   */
  async expect(
    queue: string,
    match: (message: Amqp10Message) => boolean,
    { timeoutMs = 10_000, pollMs = 150, by }: { timeoutMs?: number; pollMs?: number; by?: string } = {},
  ): Promise<Amqp10Message> {
    this.#guard('remove');
    const deadline = Date.now() + timeoutMs;
    let lastCount = 0;
    let lastPreview = 'none';
    let sawTruncated = false;
    let queueMissing: boolean;

    for (;;) {
      // The service may create the queue within the timeout: a missing queue is waited for, never attached to (which
      // would create it), and named in the error if it is still missing at the deadline.
      queueMissing = !(await this.#destinationExists(queue, 'queue'));
      if (!queueMissing) {
        const { messages, truncated } = await this.#attachBrowse(queue);
        if (truncated) sawTruncated = true;
        lastCount = messages.length;
        lastPreview =
          messages
            .slice(0, 3)
            .map((m) => m.body.slice(0, 80))
            .join(' | ') || 'none';

        const hit = messages.find(match);
        if (hit) {
          const removed = await this.#removeHit(queue, hit, match, by);
          if (removed) return removed;
          // Gone already (another parallel worker removed this very message): look again until the deadline.
        }
      }

      if (Date.now() >= deadline) {
        const truncation = sawTruncated ? `queue exceeded browse limit (${DEFAULT_BROWSE_LIMIT}); ` : '';
        throw new Error(
          `No matching AMQP 1.0 message on queue "${queue}" after ${timeoutMs} ms ` +
            (queueMissing ? '(the queue does not exist)' : `(${truncation}${lastCount} other(s): ${lastPreview})`),
        );
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /**
   * Non-destructively browses `queue` for `waitMs` and fails if any message matches `match`. Read-only. Refuses when the
   * queue does not exist, when a browse did not complete, and when the queue holds more than the browse window.
   */
  async expectNone(
    queue: string,
    match: (message: Amqp10Message) => boolean = () => true,
    { waitMs = 1_500, pollMs = 150 } = {},
  ): Promise<void> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const { messages, truncated, complete } = await this.browse(queue);
      const hit = messages.find(match);
      if (hit) {
        throw new Error(`Expected no AMQP 1.0 message on queue "${queue}", found ${hit.body.slice(0, 120)}`);
      }
      if (!complete && !truncated) {
        throw new Error(
          `The browse of queue "${queue}" did not complete (the broker never confirmed the end of the queue), so the ` +
            `list may be missing messages: vgate cannot prove absence`,
        );
      }
      if (truncated) {
        throw new Error(
          `Queue "${queue}" holds at least ${DEFAULT_BROWSE_LIMIT} messages; vgate cannot prove a message is absent`,
        );
      }
      if (Date.now() >= deadline) return;
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /**
   * Sends a message to an anycast queue (default) or multicast topic (when `options.routing === 'multicast'`).
   * Guarded (`<dependency>:send`).
   */
  async send(
    destination: string,
    body: string | object,
    options: Amqp10SendOptions = {},
  ): Promise<{ messageId: string }> {
    this.#guard('send');
    const routing = options.routing ?? 'anycast';
    const resolved = this.#resolveAddress(destination, routing);
    const messageId = options.messageId ?? `vgate-${randomUUID()}`;
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const contentType = typeof body === 'string' ? 'text/plain' : 'application/json';

    const sender: Sender = this.#connection.open_sender({
      target: {
        address: resolved,
        capabilities: [routing === 'multicast' ? 'topic' : 'queue'],
      },
    });

    try {
      await new Promise<void>((resolve, reject) => {
        let sent = false;
        const cleanup = () => {
          clearTimeout(timer);
          sender.removeAllListeners('sendable');
          sender.removeAllListeners('accepted');
          sender.removeAllListeners('rejected');
          sender.removeAllListeners('released');
          sender.removeAllListeners('sender_error');
          sender.removeAllListeners('sender_close');
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`AMQP 1.0 send to "${destination}" timed out`));
        }, 10_000);

        sender.on('sendable', () => {
          if (sent) return;
          sent = true;
          sender.send({
            message_id: messageId,
            ...(options.correlationId !== undefined ? { correlation_id: options.correlationId } : {}),
            ...(options.subject !== undefined ? { subject: options.subject } : {}),
            content_type: contentType,
            durable: true,
            ...(options.properties ? { application_properties: options.properties } : {}),
            body: text,
          });
        });
        sender.once('accepted', () => {
          cleanup();
          resolve();
        });
        sender.once('rejected', (ctx: EventContext) => {
          cleanup();
          reject(
            new Error(
              this.#mask(`AMQP 1.0 send to "${destination}" rejected: ${formatError(ctx.delivery?.remote_state)}`),
            ),
          );
        });
        sender.once('released', () => {
          cleanup();
          reject(new Error(`AMQP 1.0 send to "${destination}" was released by the broker`));
        });
        sender.once('sender_error', (ctx: EventContext) => {
          cleanup();
          reject(new Error(this.#mask(`AMQP 1.0 send to "${destination}" failed: ${formatError(ctx.sender?.error)}`)));
        });
        sender.once('sender_close', (ctx: EventContext) => {
          if (!sent) {
            cleanup();
            reject(
              new Error(this.#mask(`AMQP 1.0 sender for "${destination}" closed: ${formatError(ctx.sender?.error)}`)),
            );
          }
        });
      });
    } finally {
      await new Promise<void>((resolve) => {
        if (sender.is_closed()) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1_000);
        sender.once('sender_close', () => {
          clearTimeout(timer);
          resolve();
        });
        sender.close();
      });
    }

    return { messageId };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const spy of [...this.#spies]) {
      await spy.stop().catch(() => undefined);
    }
    await new Promise<void>((resolve) => {
      if (this.#connection.is_closed()) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 1_000);
      this.#connection.once('connection_close', () => {
        clearTimeout(timer);
        resolve();
      });
      this.#connection.close();
    });
    // Ensure rhea's container holds no leftover listeners.
    this.#container.removeAllListeners();
  }
}
