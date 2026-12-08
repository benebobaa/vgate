/**
 * Azure Service Bus emulator helper over AMQP 1.0 (`rhea`, the package the Artemis/Classic helper uses; no Azure SDK).
 *
 * The emulator has no management API: its queues, topics and subscriptions exist only because the catalog kind wrote
 * them into Config.json, and it offers no filter on a receiving link, so a message cannot be taken by name. Everything
 * the tests do to observe is therefore PEEK (the `$management` link's `com.microsoft:peek-message`): it reads the
 * messages an entity holds, never locks, completes or removes one, so nothing is ever stolen from the service.
 *
 * - Topics: the kind adds a subscription, `vgate-spy`, to every topic, which only the tests read (never received from).
 *   `spy(topic)` notes the highest sequence number that subscription holds, then `expect` / `expectNone` see exactly
 *   the messages that arrive after it. The service's own subscriptions are untouched.
 * - Queues: `expect(queue, match)` and `expectNone(queue, match)` peek the messages the queue holds now. A queue the
 *   service consumes is only seen while a message is still on it: a message taken between two peeks is never seen,
 *   so `expectNone` on such a queue proves only that none was queued, not that none ever passed. For a queue the
 *   service consumes, send through a topic with a subscription the service reads and watch its `vgate-spy`. Removing
 *   a matched queue message is not offered: the emulator cannot receive one message by name.
 * - A peek that fails (a missing queue, a missing subscription, a closed link or connection, an error status) makes
 *   `expect` / `expectNone` throw; nothing passes by default. `expectNone` also refuses when more messages are queued
 *   than one look can read (`PEEK_LIMIT`), because it could not tell whether a later one matches.
 * - Writes (`send`) go through `guardDependency` (refused in a non-disposable environment unless allowWrites lists
 *   `<dependency>:send`). Peeking changes nothing and is not guarded.
 * - No credential reaches an error: the SAS key, the token built from it and the connection string are masked.
 * - JSON bodies keep their exact numbers (`value`, see exact-json.ts).
 *
 * Only the emulator (`UseDevelopmentEmulator=true`, plain AMQP) is spoken to; a real namespace is refused rather than
 * guessed at.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import rhea from 'rhea';
import type { Connection, EventContext, Receiver, Sender } from 'rhea';
import type { DependencyGuard } from '../http/write-guard.ts';
import { jsonOrText } from './exact-json.ts';

export { jsonNumber, JsonNumber } from './exact-json.ts';

export interface ServiceBusConfig {
  /** `Endpoint=sb://host:port;SharedAccessKeyName=...;SharedAccessKey=...;UseDevelopmentEmulator=true;` */
  connectionString: string;
  /** The topic subscription only the tests read (the kind adds it to every topic). Default `vgate-spy`. */
  spySubscription?: string;
}

export interface ServiceBusMessage {
  messageId: string | undefined;
  correlationId: string | undefined;
  subject: string | undefined;
  contentType: string | undefined;
  to: string | undefined;
  replyTo: string | undefined;
  sessionId: string | undefined;
  /** The broker's own order: strictly increasing in one queue or subscription. */
  sequenceNumber: number;
  enqueuedAt: string | undefined;
  /** UTF-8 text of the body. */
  body: string;
  /** Parsed JSON (big integers and decimals as `JsonNumber`), or the text when the body is not JSON. */
  value: unknown;
  /** AMQP application properties: the SDKs' user properties. */
  properties: Record<string, unknown>;
  /** True for a message a spy found in the subscription's dead-letter queue (it expired before the spy read it). */
  deadLettered?: boolean;
}

export interface ServiceBusSendOptions {
  properties?: Record<string, unknown>;
  /** Default: a random id. */
  messageId?: string;
  correlationId?: string;
  subject?: string;
  /** Default `text/plain` for a string body, `application/json` for an object. */
  contentType?: string;
}

export type ServiceBusMatch = (message: ServiceBusMessage) => boolean;

/** Messages one look (a run of peeks to the end) reads; beyond that `expectNone` and spies refuse. */
export const PEEK_LIMIT = 10_000;
const PEEK_PAGE = 100;
const DEFAULT_SPY_SUBSCRIPTION = 'vgate-spy';
const REQUEST_TIMEOUT_MS = 10_000;
/** `queue`, `topic`, `topic/Subscriptions/sub`; only the dead-letter sub-queue's own `$DeadLetterQueue` may end it. */
const ENTITY_PATH = /^[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9])?(?:\/\$DeadLetterQueue)?$/;
const DEAD_LETTER = '$DeadLetterQueue';

const highest = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Endpoint {
  host: string;
  port: number;
  keyName: string;
  key: string;
}

/**
 * A host that is an Azure Service Bus namespace in any cloud (`<name>.servicebus.windows.net`, `.servicebus.
 * chinacloudapi.cn`, ...). The emulator is reached as localhost, an address, or the single-label name of a container, so
 * `UseDevelopmentEmulator=true` on such a host is a mistake, and this helper would put a SAS token for it on a plain
 * connection to a real namespace's name.
 */
export function isRealNamespaceHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  if (name === 'localhost' || !name.includes('.')) return false;
  return /\.servicebus\.[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(name);
}

/** Parses the emulator's connection string. Errors never quote it (it holds the key). */
export function parseServiceBusConnectionString(connectionString: string): Endpoint {
  const parts = new Map<string, string>();
  for (const part of connectionString.split(';')) {
    if (part.trim() === '') continue;
    const at = part.indexOf('=');
    if (at <= 0) throw new Error('Service Bus connection string is malformed (expected Key=Value; pairs)');
    parts.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
  }
  if (parts.get('usedevelopmentemulator')?.toLowerCase() !== 'true')
    throw new Error(
      'Service Bus connection string lacks UseDevelopmentEmulator=true: this helper speaks to the emulator only ' +
        '(plain AMQP) and refuses to guess at a real namespace',
    );
  const endpoint = parts.get('endpoint');
  const keyName = parts.get('sharedaccesskeyname');
  const key = parts.get('sharedaccesskey');
  if (!endpoint || !keyName || !key)
    throw new Error('Service Bus connection string needs Endpoint, SharedAccessKeyName and SharedAccessKey');
  let url: URL;
  try {
    url = new URL(endpoint.replace(/^sb:\/\//i, 'amqp://'));
  } catch {
    throw new Error('Service Bus connection string Endpoint is not a valid sb://host[:port] address');
  }
  if (!/^sb:\/\//i.test(endpoint) || url.hostname === '')
    throw new Error('Service Bus connection string Endpoint must be sb://host[:port]');
  if (isRealNamespaceHost(url.hostname))
    throw new Error(
      'Service Bus connection string Endpoint is a real Azure namespace (*.servicebus.*): this helper speaks to the ' +
        'emulator only, whatever the string says; use the emulator the catalog starts',
    );
  return { host: url.hostname, port: url.port ? Number(url.port) : 5672, keyName, key };
}

/** The body of an AMQP message as text: data sections (the SDKs' default), or a string/binary value. */
function bodyText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return Buffer.from(raw).toString('utf8');
  if (raw && typeof raw === 'object' && 'content' in raw) {
    const content = (raw as { content?: unknown }).content;
    if (Array.isArray(content)) return content.map(bodyText).join('');
    return bodyText(content);
  }
  if (raw === undefined || raw === null) return '';
  return JSON.stringify(raw);
}

function idText(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'bigint') return String(raw);
  return undefined;
}

type Decoded = ReturnType<typeof rhea.message.decode>;

const textOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** A broker's status description as text, whatever type it arrived in. */
const describeStatus = (...values: unknown[]): string => values.map(textOf).find((text) => text !== undefined) ?? '';

function toMessage(decoded: Decoded): ServiceBusMessage {
  const msg = decoded as unknown as Record<string, unknown>;
  const annotations = (msg.message_annotations ?? {}) as Record<string, unknown>;
  const sequence = annotations['x-opt-sequence-number'];
  const enqueued = annotations['x-opt-enqueued-time'];
  const body = bodyText(msg.body);
  return {
    messageId: idText(msg.message_id),
    correlationId: idText(msg.correlation_id),
    subject: textOf(msg.subject),
    contentType: textOf(msg.content_type),
    to: textOf(msg.to),
    replyTo: textOf(msg.reply_to),
    sessionId: textOf(msg.group_id),
    sequenceNumber: typeof sequence === 'number' ? sequence : Number(sequence),
    enqueuedAt:
      enqueued instanceof Date
        ? enqueued.toISOString()
        : typeof enqueued === 'number'
          ? new Date(enqueued).toISOString()
          : undefined,
    body,
    value: jsonOrText(body),
    properties: { ...((msg.application_properties ?? {}) as Record<string, unknown>) },
  };
}

function formatError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object') {
    const amqp = error as { condition?: string; description?: string };
    if (amqp.condition || amqp.description) return [amqp.condition, amqp.description].filter(Boolean).join(': ');
  }
  return String(error);
}

/** A request/response pair of links to one AMQP node (`$cbs`, `<entity>/$management`); one request at a time. */
class RequestLink {
  readonly #sender: Sender;
  readonly #receiver: Receiver;
  readonly #pending = new Map<
    string,
    (result: { properties: Record<string, unknown>; body: unknown } | Error) => void
  >();
  readonly #replyTo = `vgate-reply-${randomUUID()}`;
  #chain: Promise<unknown> = Promise.resolve();
  #closedReason: string | undefined;
  #opened = 0;
  #unwatch: (() => void) | undefined;
  /** Told the close reason by a request that waits for credit, so it fails at once instead of at its timeout. */
  readonly #creditWaiters = new Set<(reason: string) => void>();
  /** Set while `open` waits: told once when both links are confirmed, or when one is refused. */
  #opening: ((error?: Error) => void) | undefined;

  private constructor(
    readonly address: string,
    connection: Connection,
    private readonly mask: (text: string) => string,
    watchConnection: (listener: (reason: string) => void) => () => void,
  ) {
    this.#sender = connection.open_sender({ target: { address }, source: { address: `vgate-send-${randomUUID()}` } });
    this.#receiver = connection.open_receiver({
      source: { address },
      target: { address: this.#replyTo },
      autoaccept: true,
    });
    this.#receiver.on('message', (ctx: EventContext) => {
      const message = ctx.message;
      if (!message) return;
      const key = idText(message.correlation_id);
      const settle = key === undefined ? undefined : this.#pending.get(key);
      if (!settle || key === undefined) return;
      this.#pending.delete(key);
      settle({ properties: { ...(message.application_properties ?? {}) }, body: message.body });
    });
    // Every link event keeps a listener for the life of the link: rhea raises an error on the whole container for a link
    // closed with an error that nothing listens to, and that error takes the connection down with it.
    const opened = () => {
      this.#opened += 1;
      if (this.#opened === 2) this.#opening?.();
    };
    this.#sender.on('sender_open', opened);
    this.#receiver.on('receiver_open', opened);
    const closed = (what: string) => (ctx: EventContext) => {
      const error = ctx.sender?.error ?? ctx.receiver?.error;
      this.#markClosed(mask(`${what} ${error ? formatError(error) : 'closed'}`));
    };
    // One listener per event for the whole client (ServiceBus), not one per link: a link that opens a listener of its
    // own on the connection would trip Node's MaxListenersExceededWarning after ten entities.
    this.#unwatch = watchConnection((reason) => this.#markClosed(reason));
    this.#sender.on('sender_error', closed('request link:'));
    this.#sender.on('sender_close', closed('request link:'));
    this.#receiver.on('receiver_error', closed('response link:'));
    this.#receiver.on('receiver_close', closed('response link:'));
  }

  /** Attaches both links of `address` and waits until the broker confirms them; a refusal is an error naming why. */
  static async open(
    connection: Connection,
    address: string,
    mask: (text: string) => string,
    watchConnection: (listener: (reason: string) => void) => () => void,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<RequestLink> {
    const link = new RequestLink(address, connection, mask, watchConnection);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`${address}: attaching timed out after ${timeoutMs} ms`)),
          timeoutMs,
        );
        link.#opening = (error) => {
          clearTimeout(timer);
          if (error) reject(error);
          else resolve();
        };
        if (link.#closedReason !== undefined)
          link.#opening(new Error(`${address} refused the link: ${link.#closedReason}`));
      });
    } catch (error) {
      // A link the broker refused is closed by rhea itself once the broker's own detach has been answered. Closing it
      // first makes the emulator and rhea answer each other's attach for ever, so wait for that to finish.
      await link.#letClosesFinish();
      throw error;
    } finally {
      link.#opening = undefined;
    }
    return link;
  }

  /** Waits (at most 3 s) for both links to be closed on both ends, then closes whichever is still open. */
  async #letClosesFinish(): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && !(this.#sender.is_itself_closed() && this.#receiver.is_itself_closed()))
      await sleep(20);
    await this.close();
  }

  #markClosed(reason: string): void {
    if (this.#closedReason !== undefined) return;
    this.#closedReason = reason;
    this.#unwatch?.();
    this.#opening?.(new Error(`${this.address} refused the link: ${reason}`));
    for (const settle of this.#pending.values()) settle(new Error(`${this.address}: ${reason}`));
    this.#pending.clear();
    for (const wake of this.#creditWaiters) wake(reason);
    this.#creditWaiters.clear();
  }

  get closed(): boolean {
    return this.#closedReason !== undefined;
  }

  /** Sends one request and waits for its response (matched by correlation id). Requests run one after another. */
  request(
    properties: Record<string, unknown>,
    body: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<{ properties: Record<string, unknown>; body: unknown }> {
    const run = async () => {
      if (this.#closedReason !== undefined) throw new Error(`${this.address}: ${this.#closedReason}`);
      const id = randomUUID();
      const answer = new Promise<{ properties: Record<string, unknown>; body: unknown }>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new Error(`${this.address}: no response within ${timeoutMs} ms`));
        }, timeoutMs);
        this.#pending.set(id, (result) => {
          clearTimeout(timer);
          if (result instanceof Error) reject(result);
          else resolve(result);
        });
      });
      // The link may close while the request waits for credit: that rejection is read below, once the request is out.
      answer.catch(() => undefined);
      if (!this.#sender.sendable()) {
        await new Promise<void>((resolve, reject) => {
          const done = (error?: Error) => {
            clearTimeout(timer);
            this.#sender.removeListener('sendable', onSendable);
            this.#creditWaiters.delete(onClosed);
            if (error) reject(error);
            else resolve();
          };
          const onSendable = () => done();
          // A link that closes while the request waits for credit never grants it: fail with the reason at once.
          const onClosed = (reason: string) => done(new Error(`${this.address}: ${reason}`));
          const timer = setTimeout(
            () => done(new Error(`${this.address}: the request link granted no credit`)),
            timeoutMs,
          );
          this.#sender.once('sendable', onSendable);
          this.#creditWaiters.add(onClosed);
        });
      }
      this.#sender.send({
        message_id: id,
        reply_to: this.#replyTo,
        to: this.address,
        application_properties: properties,
        body,
      });
      return await answer;
    };
    const next = this.#chain.then(run, run);
    this.#chain = next.catch(() => undefined);
    return next;
  }

  close(): Promise<void> {
    this.#markClosed('closed by the helper');
    for (const link of [this.#sender, this.#receiver]) {
      try {
        if (!link.is_itself_closed()) link.close();
      } catch {
        // already gone
      }
    }
    return Promise.resolve();
  }
}

/** What a spy reads: its subscription and that subscription's dead-letter queue, each from a sequence number to the end. */
export interface SpyFeed {
  active(from: number): Promise<{ messages: ServiceBusMessage[]; complete: boolean }>;
  dead(from: number): Promise<{ messages: ServiceBusMessage[]; complete: boolean }>;
  /** Tells the client how far the spy has read, so the next spy on the topic starts its scan there. */
  remember(active: number | undefined, dead: number | undefined): void;
}

/** How long a skipped sequence number may stay unexplained (the broker moves an expired message in two steps). */
export const GAP_GRACE_MS = 1_000;

/**
 * Topic spy: the messages that reached the topic's `vgate-spy` subscription after `spy()` opened.
 *
 * Why it can prove absence (what the emulator does, measured on the real image, see servicebus-docker.test.ts): a topic
 * numbers its messages from 1, one counter per topic, the same number in every subscription, without a gap; a scheduled
 * message gets its number when it becomes due. A message leaves `vgate-spy` unread only by expiring, and `vgate-spy` is
 * declared with dead-lettering on expiry, so it lands in `vgate-spy/$DeadLetterQueue` with the number it had (the emulator
 * sweeps about once a minute; until then the expired message is still on the subscription). The spy reads both, takes a
 * message in either as seen, and checks the numbers: one missing from both means a message left `vgate-spy` unseen (a
 * reader took it) and the spy refuses to say anything is absent. A spy that opens on a subscription and dead-letter
 * queue that are both empty expects its first message to be number 1; the limit that remains is a message that left
 * before the spy's first look and left no trace in either (a reader took it from `vgate-spy` earlier, and nothing is
 * left to give the number away): that is not seen, and a later message only shows the gap if a number was skipped.
 */
export class ServiceBusSpy {
  readonly #seen: ServiceBusMessage[] = [];
  readonly #seenSequences = new Set<number>();
  /** Highest sequence number known when the spy opened (undefined: nothing was known, so peeking starts at 0). */
  readonly #baseline: number | undefined;
  #lastActive: number | undefined;
  #highestDead: number | undefined;
  /** Skipped sequence numbers not yet found in the dead-letter queue, with when each was first missed. */
  readonly #missing = new Map<number, number>();
  #stopped = false;

  constructor(
    readonly topic: string,
    readonly subscription: string,
    baseline: number | undefined,
    private readonly feed: SpyFeed,
  ) {
    this.#baseline = baseline;
    this.#lastActive = baseline;
  }

  async #refresh(): Promise<void> {
    if (this.#stopped) throw new Error(`Service Bus spy on topic "${this.topic}" was stopped`);
    // The subscription first, then its dead-letter queue: a message that expires between the two reads is found in the
    // second; read the other way round it could be missed by both.
    const active = await this.feed.active(this.#lastActive === undefined ? 0 : this.#lastActive + 1);
    const dead = await this.feed.dead(this.#baseline === undefined ? 0 : this.#baseline + 1);
    if (!active.complete || !dead.complete) this.#overflow();
    const now = Date.now();
    for (const message of active.messages) {
      const last = this.#lastActive;
      // Nothing known at open: a topic numbers from 1, so the first message must be 1 (or 0, for a broker that starts there).
      const expected = last === undefined ? 1 : last + 1;
      if (message.sequenceNumber > expected) {
        if (message.sequenceNumber - expected > PEEK_LIMIT) this.#fail([expected]);
        for (let n = expected; n < message.sequenceNumber; n++)
          if (!this.#seenSequences.has(n)) this.#missing.set(n, now);
      }
      this.#take(message);
      this.#lastActive = Math.max(last ?? message.sequenceNumber, message.sequenceNumber);
    }
    let late = false;
    for (const message of dead.messages) {
      this.#highestDead = Math.max(this.#highestDead ?? message.sequenceNumber, message.sequenceNumber);
      // A message the spy already read on the subscription before it expired is not new when it turns up here.
      if (this.#seenSequences.has(message.sequenceNumber)) continue;
      this.#take({ ...message, deadLettered: true });
      late = true;
    }
    if (late) this.#seen.sort((a, b) => a.sequenceNumber - b.sequenceNumber);
    if (this.#seen.length > PEEK_LIMIT) this.#overflow();
    for (const n of [...this.#missing.keys()]) if (this.#seenSequences.has(n)) this.#missing.delete(n);
    const overdue = [...this.#missing].filter(([, since]) => now - since >= GAP_GRACE_MS).map(([n]) => n);
    if (overdue.length > 0) this.#fail(overdue);
    this.feed.remember(this.#lastActive, this.#highestDead);
  }

  #overflow(): never {
    throw new Error(
      `Service Bus spy on topic "${this.topic}" holds ${PEEK_LIMIT} messages (buffer full): it cannot tell whether a ` +
        `later message matches. Narrow the test, or open the spy later`,
    );
  }

  #take(message: ServiceBusMessage): void {
    this.#seen.push(message);
    this.#seenSequences.add(message.sequenceNumber);
  }

  #fail(sequences: number[]): never {
    const shown = sequences.slice(0, 5).join(', ') + (sequences.length > 5 ? ', ...' : '');
    throw new Error(
      `Service Bus spy on topic "${this.topic}": message(s) with sequence number ${shown} left "${this.subscription}" ` +
        `before the spy saw them (they expired without being dead-lettered, or another reader received them), so the ` +
        `spy cannot prove that no matching message arrived. Nothing else may read "${this.subscription}"`,
    );
  }

  /** Waits until every skipped sequence number is explained, or fails once one stays missing past the grace period. */
  async #settle(pollMs: number): Promise<void> {
    while (this.#missing.size > 0) {
      await sleep(Math.min(pollMs, GAP_GRACE_MS / 4));
      await this.#refresh();
    }
  }

  /** The first message (since the spy opened) for which `match` holds, within `timeoutMs`. */
  async expect(match: ServiceBusMatch, { timeoutMs = 10_000, pollMs = 150 } = {}): Promise<ServiceBusMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await this.#refresh();
      const hit = this.#seen.find(match);
      if (hit) return hit;
      if (Date.now() >= deadline) {
        await this.#settle(pollMs);
        const preview =
          this.#seen
            .slice(0, 3)
            .map((m) => m.body.slice(0, 80))
            .join(' | ') || 'none';
        throw new Error(
          `No matching Service Bus message on topic "${this.topic}" (subscription "${this.subscription}") after ` +
            `${timeoutMs} ms (${this.#seen.length} other(s): ${preview})`,
        );
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /** Proves no message matching `match` reached the topic within `waitMs`; throws when it could not look. */
  async expectNone(match: ServiceBusMatch = () => true, { waitMs = 1_500, pollMs = 150 } = {}): Promise<void> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      await this.#refresh();
      const hit = this.#seen.find(match);
      if (hit)
        throw new Error(`Expected no Service Bus message on topic "${this.topic}", got ${hit.body.slice(0, 120)}`);
      if (Date.now() >= deadline) {
        // A skipped sequence number is a message that may match: wait for the dead-letter queue to explain it, or fail.
        await this.#settle(pollMs);
        const late = this.#seen.find(match);
        if (late)
          throw new Error(`Expected no Service Bus message on topic "${this.topic}", got ${late.body.slice(0, 120)}`);
        return;
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  get messages(): readonly ServiceBusMessage[] {
    return this.#seen;
  }

  /** Ends the spy. Nothing is deleted: the subscription belongs to the kind and other spies read it too. */
  stop(): void {
    this.#stopped = true;
  }
}

export class ServiceBus {
  readonly #connection: Connection;
  readonly #guard: DependencyGuard;
  readonly #endpoint: Endpoint;
  readonly #spySubscription: string;
  readonly #secrets: string[];
  readonly #links = new Map<string, Promise<RequestLink>>();
  readonly #watchers = new Set<(reason: string) => void>();
  readonly #authorized = new Set<string>();
  /** Per topic (lower case), the highest sequence number its spy subscription and dead-letter queue have held. */
  readonly #spyHighest = new Map<string, { active: number | undefined; dead: number | undefined }>();
  /** Names found not to be topics, so a queue is asked about once. */
  readonly #queues = new Set<string>();
  #cbs: Promise<RequestLink> | undefined;
  #lost: string | undefined;
  #closed = false;

  private constructor(connection: Connection, endpoint: Endpoint, guard: DependencyGuard, spySubscription: string) {
    this.#connection = connection;
    this.#endpoint = endpoint;
    this.#guard = guard;
    this.#spySubscription = spySubscription;
    this.#secrets = [endpoint.key, encodeURIComponent(endpoint.key)];
    // The only listeners this client puts on the connection for losing it: every link asks to be told through them.
    const lost = (reason: string, linkReason: string) => () => {
      this.#lost ??= reason;
      for (const listener of [...this.#watchers]) listener(linkReason);
    };
    connection.on('disconnected', lost('connection lost', 'the connection was lost'));
    connection.on(
      'connection_close',
      lost('connection closed by the broker', 'the connection was closed by the broker'),
    );
    connection.on('connection_error', lost('connection error', 'the connection failed'));
    connection.on('protocol_error', lost('protocol error', 'the connection failed (protocol error)'));
  }

  /** Links ask to be told when the connection is lost; returns how to stop being told. */
  readonly #watchConnection = (listener: (reason: string) => void): (() => void) => {
    this.#watchers.add(listener);
    if (this.#lost !== undefined) listener(`the connection is gone (${this.#lost})`);
    return () => void this.#watchers.delete(listener);
  };

  [inspect.custom](): string {
    return `ServiceBus { host: ${JSON.stringify(this.#endpoint.host)}, port: ${this.#endpoint.port} }`;
  }

  #mask(text: string): string {
    let out = text;
    // Longest first: a token holds its own signature, and masking that first would leave the rest of the token behind.
    for (const secret of [...this.#secrets].sort((a, b) => b.length - a.length))
      out = out.replaceAll(secret, '[REDACTED]');
    return out;
  }

  static async connect(
    config: ServiceBusConfig,
    guard: DependencyGuard = () => undefined,
    { connectTimeoutMs = 10_000 }: { connectTimeoutMs?: number } = {},
  ): Promise<ServiceBus> {
    const endpoint = parseServiceBusConnectionString(config.connectionString);
    const spy = config.spySubscription ?? DEFAULT_SPY_SUBSCRIPTION;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(spy)) throw new Error('Service Bus spySubscription is not a valid name');
    const mask = (text: string) =>
      text.replaceAll(endpoint.key, '[REDACTED]').replaceAll(encodeURIComponent(endpoint.key), '[REDACTED]');
    const container = rhea.create_container({ id: `vgate-servicebus-${randomUUID()}` });
    const connection = container.connect({
      host: endpoint.host,
      port: endpoint.port,
      // The emulator closes a connection whose open frame has no host name ("open.hostname must be set").
      hostname: endpoint.host,
      reconnect: false,
    });
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        for (const event of ['connection_open', 'connection_error', 'protocol_error', 'disconnected', 'error'])
          connection.removeAllListeners(event);
      };
      const fail = (ctx: EventContext | Error) => {
        cleanup();
        const error =
          ctx instanceof Error ? ctx : (ctx.error ?? ctx.connection?.error ?? new Error('connection error'));
        reject(new Error(mask(`Service Bus connect ${endpoint.host}:${endpoint.port} failed: ${formatError(error)}`)));
      };
      const timer = setTimeout(() => {
        cleanup();
        connection.close();
        reject(
          new Error(`Service Bus connect ${endpoint.host}:${endpoint.port} timed out after ${connectTimeoutMs} ms`),
        );
      }, connectTimeoutMs);
      connection.once('connection_open', () => {
        cleanup();
        resolve();
      });
      connection.once('connection_error', fail);
      connection.once('protocol_error', fail);
      connection.once('disconnected', fail);
      connection.once('error', fail);
    });
    connection.on('error', () => undefined);
    connection.on('connection_error', () => undefined);
    connection.on('protocol_error', () => undefined);
    connection.on('disconnected', () => undefined);
    return new ServiceBus(connection, endpoint, guard, spy);
  }

  /** Claims-based security: a SAS token for `entity`, put to `$cbs` once per entity. */
  async #authorize(entity: string): Promise<void> {
    if (this.#authorized.has(entity)) return;
    const { host, keyName, key } = this.#endpoint;
    const audience = `sb://${host}/${entity}`;
    const expiry = Math.floor(Date.now() / 1000) + 3_600;
    const signature = createHmac('sha256', key)
      .update(`${encodeURIComponent(audience)}\n${expiry}`)
      .digest('base64');
    const token =
      `SharedAccessSignature sr=${encodeURIComponent(audience)}&sig=${encodeURIComponent(signature)}` +
      `&se=${expiry}&skn=${encodeURIComponent(keyName)}`;
    this.#secrets.push(signature, encodeURIComponent(signature), token);
    this.#cbs ??= RequestLink.open(this.#connection, '$cbs', (text) => this.#mask(text), this.#watchConnection);
    let cbs: RequestLink;
    try {
      cbs = await this.#cbs;
    } catch (error) {
      this.#cbs = undefined;
      throw error;
    }
    if (cbs.closed) {
      this.#cbs = undefined;
      throw new Error('Service Bus credentials link closed; nothing can be observed');
    }
    const response = await cbs.request(
      { operation: 'put-token', type: 'servicebus.windows.net:sastoken', name: audience },
      token,
    );
    const status = Number(response.properties['status-code']);
    if (status !== 200 && status !== 202)
      throw new Error(
        this.#mask(
          `Service Bus refused the credentials for "${entity}": status ${status} ${describeStatus(response.properties['status-description'])}`,
        ),
      );
    this.#authorized.add(entity);
  }

  #management(entity: string): Promise<RequestLink> {
    const existing = this.#links.get(entity);
    if (existing) return existing;
    const opened = (async () => {
      await this.#authorize(entity);
      return await RequestLink.open(
        this.#connection,
        `${entity}/$management`,
        (text) => this.#mask(text),
        this.#watchConnection,
      );
    })();
    this.#links.set(entity, opened);
    opened.catch(() => this.#links.delete(entity));
    return opened;
  }

  #entity(path: string): string {
    if (!ENTITY_PATH.test(path)) throw new Error(`Service Bus entity name ${JSON.stringify(path)} is not valid`);
    return path;
  }

  #peekRequest(link: RequestLink, from: number) {
    return link.request(
      { operation: 'com.microsoft:peek-message' },
      rhea.types.wrap_map({
        'from-sequence-number': rhea.types.wrap_long(from),
        'message-count': rhea.types.wrap_int(PEEK_PAGE),
      }),
    );
  }

  /**
   * One peek request: the messages `entity` holds from `from` on (at most one page), oldest first; none when the entity
   * is empty past `from`. A page the broker fills with messages that are all older than `from` is an error, never "the
   * end": a broker that ignores the sequence number would otherwise hide every message past its first page.
   */
  async #peekPage(entity: string, from: number): Promise<ServiceBusMessage[]> {
    if (this.#closed) throw new Error('Service Bus client is closed');
    if (this.#lost !== undefined)
      throw new Error(`Service Bus connection is gone (${this.#lost}); nothing can be observed`);
    let link = await this.#management(entity);
    if (link.closed) {
      // Closed since it was opened (a lost link, an expired token): present the credentials again on a new one.
      this.#links.delete(entity);
      this.#authorized.delete(entity);
      link = await this.#management(entity);
    }
    let response = await this.#peekRequest(link, from);
    let status = Number(response.properties.statusCode ?? response.properties['status-code']);
    if (status === 503) {
      // The emulator throttles a client that reads a few hundred messages within a couple of seconds ("Please wait 10
      // seconds and try again"). Wait as long as it asks, once; a second refusal is an error like any other.
      const asked = /wait (\d+) second/i.exec(
        describeStatus(response.properties.statusDescription, response.properties['status-description']),
      );
      await sleep(Math.min(Number(asked?.[1] ?? 10), 15) * 1000 + 250);
      response = await this.#peekRequest(link, from);
      status = Number(response.properties.statusCode ?? response.properties['status-code']);
    }
    if (status === 204) return [];
    if (status !== 200)
      throw new Error(
        this.#mask(
          `Service Bus peek of "${entity}" failed: status ${status} ${describeStatus(response.properties.statusDescription, response.properties['status-description'])}`,
        ),
      );
    const entries = ((response.body as { messages?: Array<{ message?: Buffer }> } | undefined)?.messages ??
      []) as Array<{
      message?: Buffer;
    }>;
    if (entries.length === 0) return [];
    const fresh: ServiceBusMessage[] = [];
    for (const entry of entries) {
      if (!entry.message) continue;
      const parsed = toMessage(rhea.message.decode(Buffer.from(entry.message)));
      if (!Number.isFinite(parsed.sequenceNumber))
        throw new Error(`Service Bus peek of "${entity}" returned a message without a sequence number`);
      if (parsed.sequenceNumber >= from) fresh.push(parsed);
    }
    if (fresh.length === 0)
      throw new Error(
        `Service Bus peek of "${entity}": the broker returned no new message past ${from} (it answered ` +
          `${entries.length} older one(s)), so the end of the entity cannot be found`,
      );
    return fresh;
  }

  /**
   * Peeks the messages an entity (`queue`, or `topic/Subscriptions/sub`) holds from `fromSequence` on, in order, to the
   * end. `complete` is false when `PEEK_LIMIT` messages were read before the end. Read-only.
   */
  async #peekFrom(entity: string, fromSequence: number): Promise<{ messages: ServiceBusMessage[]; complete: boolean }> {
    const messages: ServiceBusMessage[] = [];
    let next = fromSequence;
    for (;;) {
      const page = await this.#peekPage(entity, next);
      if (page.length === 0) return { messages, complete: true };
      let highest = next - 1;
      for (const message of page) {
        messages.push(message);
        highest = Math.max(highest, message.sequenceNumber);
      }
      next = highest + 1;
      if (messages.length >= PEEK_LIMIT) return { messages, complete: false };
    }
  }

  /**
   * The highest sequence number `entity` holds from `from` on, or undefined when it holds nothing there. Reads every
   * page to the end and keeps nothing, so no count caps it (the spy's baseline needs only this number).
   */
  async #highestFrom(entity: string, from: number): Promise<number | undefined> {
    let highest: number | undefined;
    let next = from;
    for (;;) {
      const page = await this.#peekPage(entity, next);
      if (page.length === 0) return highest;
      for (const message of page) highest = Math.max(highest ?? message.sequenceNumber, message.sequenceNumber);
      next = (highest ?? next) + 1;
    }
  }

  /**
   * Everything the queue holds now. A topic peeked as a queue is answered with "no content" by the emulator (measured), so
   * an empty answer for a bare name is checked: if the name is a topic (it has the kind's `vgate-spy` subscription) the
   * call is refused, because nothing could ever be found on it.
   */
  async #peekAll(entity: string, from = 0): Promise<{ messages: ServiceBusMessage[]; complete: boolean }> {
    try {
      const result = await this.#peekFrom(entity, from);
      if (
        from === 0 &&
        result.messages.length === 0 &&
        !entity.includes('/') &&
        !this.#queues.has(entity.toLowerCase())
      ) {
        if (await this.#isTopic(entity))
          throw new Error(
            `"${entity}" is a topic, not a queue: a queue peek on it always comes back empty. Use spy("${entity}")`,
          );
        this.#queues.add(entity.toLowerCase());
      }
      return result;
    } catch (error) {
      throw new Error(this.#mask(formatError(error)), { cause: error });
    }
  }

  /**
   * Whether `name` has a spy subscription, which only a topic can have: a peek of `name/Subscriptions/<spy>` is answered
   * for a topic, and for a queue the emulator closes the link (it attaches first, so attaching alone proves nothing).
   */
  async #isTopic(name: string): Promise<boolean> {
    try {
      await this.#peekPage(`${name}/Subscriptions/${this.#spySubscription}`, 0);
      return true;
    } catch (error) {
      // Only a link the broker closed (no such subscription) says "not a topic". A lost connection, a timeout, a status
      // such as throttling or a credential problem says nothing, and must not let an empty answer stand.
      if (
        this.#lost === undefined &&
        !this.#closed &&
        /request link:|response link:|refused the link/.test(formatError(error))
      )
        return false;
      throw error;
    }
  }

  /** Everything `queue` (or `topic/Subscriptions/sub`) holds now, oldest first. Read-only. */
  async peek(
    entity: string,
    { maxMessages = PEEK_LIMIT }: { maxMessages?: number } = {},
  ): Promise<ServiceBusMessage[]> {
    const { messages } = await this.#peekAll(this.#entity(entity));
    return messages.slice(0, maxMessages);
  }

  /**
   * Watches a topic from now on: notes the highest sequence number its `vgate-spy` subscription holds, and sees what
   * arrives after. Refuses a topic without that subscription (the kind adds it; an environment not made by the kind must
   * declare it). Read-only.
   */
  async spy(topic: string): Promise<ServiceBusSpy> {
    const entity = `${this.#entity(topic)}/Subscriptions/${this.#spySubscription}`;
    const dead = `${entity}/${DEAD_LETTER}`;
    const key = topic.toLowerCase();
    const known = this.#spyHighest.get(key);
    let active: number | undefined;
    let deadLetter: number | undefined;
    try {
      // Only the highest number is needed, so nothing is kept and no count caps the scan; a spy opened before starts
      // where the last one ended.
      active = (await this.#highestFrom(entity, known?.active === undefined ? 0 : known.active + 1)) ?? known?.active;
      deadLetter = (await this.#highestFrom(dead, known?.dead === undefined ? 0 : known.dead + 1)) ?? known?.dead;
    } catch (error) {
      throw new Error(
        this.#mask(
          `Service Bus cannot spy on topic "${topic}": ${formatError(error)} (the topic needs the subscription ` +
            `"${this.#spySubscription}" the catalog kind adds to every topic)`,
        ),
        { cause: error },
      );
    }
    this.#spyHighest.set(key, { active, dead: deadLetter });
    const read = (path: string, deadLettered: boolean) => async (from: number) => {
      try {
        const page = await this.#peekFrom(path, from);
        return deadLettered ? { ...page, messages: page.messages.map((m) => ({ ...m, deadLettered: true })) } : page;
      } catch (error) {
        throw new Error(this.#mask(formatError(error)), { cause: error });
      }
    };
    const feed: SpyFeed = {
      active: read(entity, false),
      dead: read(dead, true),
      remember: (a, d) => {
        const now = this.#spyHighest.get(key);
        this.#spyHighest.set(key, { active: highest(a, now?.active), dead: highest(d, now?.dead) });
      },
    };
    // Where the subscription ended, counting what already left it for the dead-letter queue.
    const baseline =
      active === undefined && deadLetter === undefined ? undefined : Math.max(active ?? -1, deadLetter ?? -1);
    return new ServiceBusSpy(topic, this.#spySubscription, baseline, feed);
  }

  /**
   * The first message queued on `queue` for which `match` holds, within `timeoutMs`. It is only looked at: nothing is
   * removed (see the header). Read-only.
   */
  async expect(
    queue: string,
    match: ServiceBusMatch,
    { timeoutMs = 10_000, pollMs = 150 }: { timeoutMs?: number; pollMs?: number } = {},
  ): Promise<ServiceBusMessage> {
    const deadline = Date.now() + timeoutMs;
    const look = this.#queueLook(this.#entity(queue));
    for (;;) {
      const { messages, complete } = await look();
      const hit = messages.find(match);
      if (hit) return hit;
      // No match among the first PEEK_LIMIT messages says nothing about the rest: say so instead of waiting and failing
      // with "no matching message".
      if (!complete)
        throw new Error(
          `Queue "${queue}" holds at least ${PEEK_LIMIT} messages and none of the first ${PEEK_LIMIT} matches; vgate ` +
            `cannot look past them`,
        );
      if (Date.now() >= deadline) {
        const preview =
          messages
            .slice(0, 3)
            .map((m) => m.body.slice(0, 80))
            .join(' | ') || 'none';
        throw new Error(
          `No matching Service Bus message on queue "${queue}" after ${timeoutMs} ms (${messages.length} other(s): ${preview})`,
        );
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /**
   * One queue, looked at again and again: the first look reads everything the queue holds, each later one only what came
   * after the highest sequence number already read (the emulator throttles a client that keeps reading hundreds of
   * messages, 503 "wait 10 seconds"). Every look returns everything read so far, so a message seen once is not forgotten
   * when the service takes it before the next look.
   */
  #queueLook(entity: string): () => Promise<{ messages: ServiceBusMessage[]; complete: boolean }> {
    const read: ServiceBusMessage[] = [];
    let next = 0;
    let complete = true;
    return async () => {
      if (complete) {
        const page = await this.#peekAll(entity, next);
        read.push(...page.messages);
        for (const message of page.messages) next = Math.max(next, message.sequenceNumber + 1);
        complete = page.complete;
      }
      return { messages: read, complete };
    };
  }

  /**
   * Proves no message matching `match` is queued on `queue` during `waitMs`. For a queue the service consumes this says
   * only that none was waiting when looked at (see the header). Refuses a queue that does not exist, a look that
   * failed, and a queue holding more than `PEEK_LIMIT` messages. Read-only.
   */
  async expectNone(
    queue: string,
    match: ServiceBusMatch = () => true,
    { waitMs = 1_500, pollMs = 150 }: { waitMs?: number; pollMs?: number } = {},
  ): Promise<void> {
    const deadline = Date.now() + waitMs;
    const look = this.#queueLook(this.#entity(queue));
    for (;;) {
      const { messages, complete } = await look();
      const hit = messages.find(match);
      if (hit) throw new Error(`Expected no Service Bus message on queue "${queue}", found ${hit.body.slice(0, 120)}`);
      if (!complete)
        throw new Error(
          `Queue "${queue}" holds at least ${PEEK_LIMIT} messages; vgate cannot prove a message is absent`,
        );
      if (Date.now() >= deadline) return;
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /** Sends one message to a queue or topic and waits for the broker to accept it. Guarded (`<dependency>:send`). */
  async send(
    entity: string,
    body: string | object,
    options: ServiceBusSendOptions = {},
  ): Promise<{ messageId: string }> {
    this.#guard('send');
    this.#entity(entity);
    if (this.#closed) throw new Error('Service Bus client is closed');
    if (this.#lost !== undefined) throw new Error(`Service Bus connection is gone (${this.#lost})`);
    await this.#authorize(entity);
    const messageId = options.messageId ?? `vgate-${randomUUID()}`;
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const sender = this.#connection.open_sender({ target: { address: entity } });
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(
          () => settle(new Error(`Service Bus send to "${entity}" timed out`)),
          REQUEST_TIMEOUT_MS,
        );
        const settle = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve();
        };
        // These listeners stay for the life of the link: rhea raises an error on the whole container for a link closed
        // with an error that nothing listens to, and that error takes the connection down with it.
        const closed = (ctx: EventContext) =>
          settle(
            new Error(
              this.#mask(`Service Bus send to "${entity}" failed: ${formatError(ctx.sender?.error ?? 'link closed')}`),
            ),
          );
        sender.on('sender_error', closed);
        sender.on('sender_close', closed);
        sender.on('accepted', () => settle());
        const notAccepted = (outcome: string) => (ctx: EventContext) =>
          settle(
            new Error(
              this.#mask(
                `Service Bus send to "${entity}" was ${outcome}: ${formatError((ctx.delivery as { remote_state?: { error?: unknown } } | undefined)?.remote_state?.error ?? 'no reason given')}`,
              ),
            ),
          );
        sender.on('rejected', notAccepted('rejected'));
        sender.on('released', notAccepted('released'));
        sender.on('modified', notAccepted('modified'));
        const dataSection: unknown = rhea.message.data_section(Buffer.from(text, 'utf8'));
        sender.once('sendable', () => {
          sender.send({
            message_id: messageId,
            ...(options.correlationId !== undefined ? { correlation_id: options.correlationId } : {}),
            ...(options.subject !== undefined ? { subject: options.subject } : {}),
            content_type: options.contentType ?? (typeof body === 'string' ? 'text/plain' : 'application/json'),
            durable: true,
            ...(options.properties ? { application_properties: options.properties } : {}),
            body: dataSection,
          });
        });
      });
    } finally {
      try {
        sender.close();
      } catch {
        // already closed
      }
    }
    return { messageId };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#links.values()) {
      try {
        await (await pending).close();
      } catch {
        // never opened
      }
    }
    try {
      if (this.#cbs) await (await this.#cbs).close();
    } catch {
      // never opened
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      this.#connection.once('connection_close', () => {
        clearTimeout(timer);
        resolve();
      });
      this.#connection.once('disconnected', () => {
        clearTimeout(timer);
        resolve();
      });
      this.#connection.close();
    });
  }
}
