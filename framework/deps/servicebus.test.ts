/**
 * ServiceBus against a fake Service Bus emulator (rhea's own server side, on 127.0.0.1): the credentials go through
 * `$cbs`, peeks go through `<entity>/$management`, and nothing the helper does ever receives, completes or removes a
 * message. The real emulator is in servicebus-docker.test.ts.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { Server } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import rhea from 'rhea';
import type { Connection, EventContext, Receiver, Sender } from 'rhea';
import { serviceBusConnectionString } from '../env/catalog/servicebus.ts';
import { WriteRefused } from '../http/write-guard.ts';
import { jsonNumber } from './exact-json.ts';
import {
  GAP_GRACE_MS,
  isRealNamespaceHost,
  parseServiceBusConnectionString,
  PEEK_LIMIT,
  ServiceBus,
} from './servicebus.ts';

const KEY = 'SAS_KEY_VALUE';

interface Stored {
  sequence: number;
  messageId: string;
  body: Buffer;
  contentType?: string;
  subject?: string;
  properties: Record<string, unknown>;
}

/** An in-memory emulator: entities that exist, `$cbs`, `$management` peek, and plain sends. */
class FakeEmulator {
  readonly entities = new Map<string, Stored[]>();
  /** Topic name -> its subscriptions: a send to a topic is copied into each `topic/Subscriptions/sub`. */
  readonly topics = new Map<string, string[]>();
  readonly peeks: Array<{ entity: string; from: number; count: number }> = [];
  /** Every link attached, as `<role>:<address>`: a receive from an entity would show up as `receive:<entity>`. */
  readonly attached: string[] = [];
  readonly tokens: Array<{ audience: string; valid: boolean }> = [];
  /** Statuses to answer the next peek with instead of the messages. */
  peekStatus: number | undefined;
  /** Answer this many peeks with the emulator's throttling error (503, "Please wait 1 seconds"), then behave. */
  throttlePeeks = 0;
  /** When false, the link to `$management` of an existing entity is closed by the broker right after it opens. */
  keepManagementLinks = true;
  /** A page size cap, as a broker may apply. */
  pageCap = 1000;
  /** When set, a send is rejected with this description. */
  rejectSends: string | undefined;
  readonly connections = new Set<Connection>();
  /** Sequence numbers are per queue and per topic (the same number in every subscription of a topic), from 1. */
  readonly #sequences = new Map<string, number>();
  /** The first sequence number of a fresh entity; 1 on the real emulator (measured), 0 to model a broker that starts at 0. */
  firstSequence = 1;
  /** How a peek on a topic itself (not a subscription) is answered: the real emulator's answer is in the Docker test. */
  topicPeek: 'error' | 'empty' = 'error';
  /** When true, a link to an entity that does not exist is attached and closed 20 ms later, as the real emulator does. */
  lateRefusal = false;
  /** Whether the broker checks the SAS token (the real emulator accepts any). The wrong-key tests turn it on. */
  checkTokens = false;
  /** When true, the broker returns the oldest page of an entity whatever `from-sequence-number` says. */
  ignoreFrom = false;
  #server?: Server;
  port = 0;
  readonly #replies = new Map<string, Sender>();
  readonly #authorized = new Set<Connection>();

  async listen(): Promise<void> {
    const container = rhea.create_container({ id: 'fake-servicebus' });
    container.on('connection_open', (ctx: EventContext) => {
      // As the real emulator does: an open frame without a host name is closed at once.
      const open = (ctx.connection.remote as { open?: { hostname?: string } }).open;
      if (!open?.hostname)
        ctx.connection.close({
          condition: 'amqp:connection:forced',
          description: 'Host name (open.hostname) must be set.',
        });
      this.connections.add(ctx.connection);
    });
    container.on('connection_close', (ctx: EventContext) => void this.connections.delete(ctx.connection));
    container.on('disconnected', (ctx: EventContext) => void this.connections.delete(ctx.connection));
    container.on('receiver_open', (ctx: EventContext) => this.#receiverOpen(ctx.receiver!));
    container.on('sender_open', (ctx: EventContext) => this.#senderOpen(ctx.sender!));
    container.on('message', (ctx: EventContext) => this.#message(ctx));
    this.#server = container.listen({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => this.#server!.once('listening', resolve));
    this.port = (this.#server.address() as { port: number }).port;
  }

  close(): void {
    this.#server?.close();
  }

  queue(name: string): Stored[] {
    const list = this.entities.get(name);
    if (!list) throw new Error(`no entity ${name}`);
    return list;
  }

  addQueue(name: string): void {
    this.entities.set(name, []);
    this.entities.set(`${name}/$DeadLetterQueue`, []);
  }

  addTopic(name: string, subscriptions: string[]): void {
    this.topics.set(name, subscriptions);
    for (const sub of subscriptions) {
      this.entities.set(`${name}/Subscriptions/${sub}`, []);
      this.entities.set(`${name}/Subscriptions/${sub}/$DeadLetterQueue`, []);
    }
  }

  /** What the service would write: straight into the entity (or into every subscription of a topic). */
  put(destination: string, body: string, properties: Record<string, unknown> = {}, messageId?: string): Stored {
    const sequence = (this.#sequences.get(destination) ?? this.firstSequence - 1) + 1;
    this.#sequences.set(destination, sequence);
    const targets = this.topics.has(destination)
      ? this.topics.get(destination)!.map((sub) => `${destination}/Subscriptions/${sub}`)
      : [destination];
    const stored: Stored = {
      sequence,
      messageId: messageId ?? `m-${destination}-${sequence}`,
      body: Buffer.from(body),
      properties,
    };
    for (const target of targets) this.queue(target).push(stored);
    return stored;
  }

  reset(): void {
    this.entities.clear();
    this.topics.clear();
    this.#sequences.clear();
  }

  /**
   * A message leaves the entity without anyone reading it: a time-to-live that ran out (the emulator moves it to the
   * dead-letter queue, with its sequence number, when the entity is declared with dead-lettering on expiry, and else it
   * is gone), or a receiver elsewhere (`deadLetter: false`). `afterMs` models the emulator's sweep, which runs about once
   * a minute: until then the message is still on the entity.
   */
  expire(entity: string, match: (m: Stored) => boolean, { deadLetter = true, afterMs = 0 } = {}): void {
    const run = () => {
      const list = this.queue(entity);
      for (let i = list.length - 1; i >= 0; i--) {
        if (!match(list[i])) continue;
        const [gone] = list.splice(i, 1);
        if (deadLetter) this.queue(`${entity}/$DeadLetterQueue`).push(gone);
      }
      this.queue(`${entity}/$DeadLetterQueue`).sort((a, b) => a.sequence - b.sequence);
    };
    if (afterMs > 0) setTimeout(run, afterMs);
    else run();
  }

  has(address: string): boolean {
    return this.entities.has(address) || this.topics.has(address);
  }

  #receiverOpen(receiver: Receiver): void {
    // A client sender to `$cbs`, `<entity>/$management` or an entity.
    const address = String(receiver.target?.address);
    this.attached.push(`send:${address}`);
    const entity = address.replace(/\/\$management$/, '');
    if (address === '$cbs') return;
    if (!this.has(entity)) {
      const refuse = () =>
        receiver.close({
          condition: 'amqp:not-found',
          description: `The messaging entity '${entity}' could not be found.`,
        });
      if (this.lateRefusal) setTimeout(refuse, 20);
      else refuse();
    }
  }

  #senderOpen(sender: Sender): void {
    // A client receiver: the response link of `$cbs` or `<entity>/$management`. Answers go to it by reply_to.
    const address = String(sender.source?.address);
    this.attached.push(`receive:${address}`);
    const entity = address.replace(/\/\$management$/, '');
    if (address !== '$cbs' && !this.has(entity)) {
      const refuse = () =>
        sender.close({
          condition: 'amqp:not-found',
          description: `The messaging entity '${entity}' could not be found.`,
        });
      if (this.lateRefusal) setTimeout(refuse, 20);
      else refuse();
      return;
    }
    if (address !== '$cbs' && !address.endsWith('/$management')) {
      // Receiving from an entity: the helper must never do this.
      return;
    }
    const replyTo = String(sender.target?.address);
    this.#replies.set(replyTo, sender);
    if (!this.keepManagementLinks && address !== '$cbs')
      setTimeout(() => {
        // Dropped as a broker drops a link: no answer goes to it any more (a reply on a closed link would fail the
        // whole connection, which is not what this models).
        if (this.#replies.get(replyTo) === sender) this.#replies.delete(replyTo);
        sender.close();
      }, 5);
  }

  #reply(replyTo: string, correlationId: unknown, properties: Record<string, unknown>, body?: unknown): void {
    const sender = this.#replies.get(replyTo);
    if (!sender?.is_open()) return; // a request that arrived as its reply link closed goes unanswered
    sender.send({ correlation_id: correlationId, application_properties: properties, body: body ?? null } as never);
  }

  #message(ctx: EventContext): void {
    const receiver = ctx.receiver!;
    const message = ctx.message!;
    const address = String(receiver.target?.address);
    if (address === '$cbs') {
      const props = message.application_properties ?? {};
      const audience = String(props.name);
      const token = String(message.body);
      const parsed = new URLSearchParams(token.replace('SharedAccessSignature ', ''));
      const expected = createHmac('sha256', KEY)
        .update(`${encodeURIComponent(audience)}\n${parsed.get('se')}`)
        .digest('base64');
      // The real emulator accepts any token; with `checkTokens` this one refuses a token not built from KEY.
      const valid =
        props.operation === 'put-token' &&
        parsed.get('sig') === expected &&
        parsed.get('skn') === 'RootManageSharedAccessKey';
      this.tokens.push({ audience, valid });
      const accepted = valid || !this.checkTokens;
      if (accepted) this.#authorized.add(ctx.connection);
      this.#reply(
        String(message.reply_to),
        message.message_id,
        accepted
          ? { 'status-code': 202, 'status-description': 'Accepted' }
          : { 'status-code': 401, 'status-description': `Unauthorized for ${token}` },
      );
      return;
    }
    if (this.checkTokens && !this.#authorized.has(ctx.connection)) {
      receiver.close({ condition: 'amqp:unauthorized-access', description: 'no token' });
      return;
    }
    if (address.endsWith('/$management')) {
      this.#peek(address.replace(/\/\$management$/, ''), message);
      return;
    }
    // A plain send.
    if (this.rejectSends !== undefined) {
      ctx.delivery!.reject({ condition: 'amqp:precondition-failed', description: this.rejectSends });
      return;
    }
    const content = (message.body as { content?: Buffer })?.content ?? Buffer.from(String(message.body));
    const stored = this.put(
      address,
      Buffer.from(content).toString('utf8'),
      { ...(message.application_properties ?? {}) },
      String(message.message_id),
    );
    stored.contentType = message.content_type;
    stored.subject = message.subject;
  }

  #peek(
    entity: string,
    request: {
      application_properties?: Record<string, unknown>;
      body?: unknown;
      reply_to?: string;
      message_id?: unknown;
    },
  ): void {
    const replyTo = String(request.reply_to);
    if (!this.has(entity)) return; // a link the broker is about to close: nothing answers
    if (request.application_properties?.operation !== 'com.microsoft:peek-message')
      return this.#reply(replyTo, request.message_id, { statusCode: 501, statusDescription: 'not supported' });
    const body = request.body as { 'from-sequence-number'?: number; 'message-count'?: number };
    const from = Number(body?.['from-sequence-number'] ?? 0);
    const count = Math.min(Number(body?.['message-count'] ?? 1), this.pageCap);
    this.peeks.push({ entity, from, count });
    if (this.peekStatus !== undefined)
      return this.#reply(replyTo, request.message_id, { statusCode: this.peekStatus, statusDescription: 'forced' });
    if (this.throttlePeeks > 0) {
      this.throttlePeeks--;
      return this.#reply(replyTo, request.message_id, {
        statusCode: 503,
        statusDescription: 'The namespace is being throttled. Please wait 1 seconds and try again.',
      });
    }
    if (this.topics.has(entity))
      return this.#reply(
        replyTo,
        request.message_id,
        this.topicPeek === 'empty'
          ? { statusCode: 204, statusDescription: 'No Content' }
          : { statusCode: 400, statusDescription: `'${entity}' is a topic: peek one of its subscriptions` },
      );
    const page = this.queue(entity)
      .filter((m) => this.ignoreFrom || m.sequence >= from)
      .slice(0, count);
    if (page.length === 0)
      return this.#reply(replyTo, request.message_id, { statusCode: 204, statusDescription: 'No Content' });
    const messages = page.map((m) => ({
      message: rhea.message.encode({
        message_id: m.messageId,
        ...(m.contentType ? { content_type: m.contentType } : {}),
        ...(m.subject ? { subject: m.subject } : {}),
        message_annotations: { 'x-opt-sequence-number': rhea.types.wrap_long(m.sequence) },
        application_properties: m.properties,
        body: dataSection(m.body),
      }),
    }));
    this.#reply(
      replyTo,
      request.message_id,
      { statusCode: 200, statusDescription: 'OK' },
      rhea.types.wrap_map({ messages: rhea.types.wrap_list(messages.map((m) => rhea.types.wrap_map(m))) }),
    );
  }
}

/** A message body as the SDKs send it: one AMQP data section. */
const dataSection = (body: Buffer): unknown => rhea.message.data_section(body);

const fake = new FakeEmulator();
const connectionString = () => serviceBusConnectionString('127.0.0.1', fake.port);
const buses: ServiceBus[] = [];
const connect = async (guard?: (operation: string) => void, key = KEY) => {
  const bus = await ServiceBus.connect({ connectionString: connectionString().replace(KEY, key) }, guard);
  buses.push(bus);
  return bus;
};

before(async () => {
  await fake.listen();
});
after(async () => {
  for (const bus of buses) await bus.close();
  fake.close();
});
beforeEach(() => {
  fake.reset();
  fake.peeks.length = 0;
  fake.attached.length = 0;
  fake.tokens.length = 0;
  fake.peekStatus = undefined;
  fake.throttlePeeks = 0;
  fake.keepManagementLinks = true;
  fake.pageCap = 1000;
  fake.rejectSends = undefined;
  fake.firstSequence = 1;
  fake.topicPeek = 'error';
  fake.checkTokens = false;
  fake.ignoreFrom = false;
  fake.lateRefusal = false;
  fake.addQueue('orders');
  fake.addTopic('events', ['billing', 'vgate-spy']);
});

const bodies = (list: readonly { body: string }[]) => list.map((m) => m.body);

describe('parseServiceBusConnectionString', () => {
  it('reads the emulator form, with or without a port', () => {
    assert.deepEqual(parseServiceBusConnectionString(serviceBusConnectionString('bus', 5672)), {
      host: 'bus',
      port: 5672,
      keyName: 'RootManageSharedAccessKey',
      key: KEY,
    });
    assert.equal(
      parseServiceBusConnectionString(
        'Endpoint=sb://localhost;SharedAccessKeyName=k;SharedAccessKey=v;UseDevelopmentEmulator=true',
      ).port,
      5672,
    );
  });

  it('refuses a real namespace by its host, whatever UseDevelopmentEmulator says, and allows the hosts an emulator has', () => {
    const withHost = (host: string) =>
      `Endpoint=sb://${host};SharedAccessKeyName=k;SharedAccessKey=TOPSECRET;UseDevelopmentEmulator=true`;
    for (const real of [
      'prod.servicebus.windows.net',
      'PROD.ServiceBus.Windows.Net',
      'prod.servicebus.windows.net.',
      'prod.servicebus.chinacloudapi.cn',
      'prod.servicebus.usgovcloudapi.net',
      'prod.servicebus.cloudapi.de',
      'a.b.servicebus.example.org',
    ]) {
      assert.equal(isRealNamespaceHost(real), true, real);
      assert.throws(
        () => parseServiceBusConnectionString(withHost(real)),
        (error: Error) => {
          assert.match(error.message, /real Azure namespace/);
          assert.ok(!error.message.includes('TOPSECRET'), error.message);
          return true;
        },
        real,
      );
    }
    for (const local of ['localhost', '127.0.0.1', '10.0.0.5', 'bus', 'm7asb-bus', 'servicebus', 'emulator.internal']) {
      assert.equal(isRealNamespaceHost(local), false, local);
      assert.equal(parseServiceBusConnectionString(withHost(local)).host, local);
    }
  });

  it('refuses a real namespace, a missing part and a malformed string, never quoting the key', () => {
    for (const bad of [
      'Endpoint=sb://x.servicebus.windows.net/;SharedAccessKeyName=k;SharedAccessKey=TOPSECRET;',
      'Endpoint=sb://localhost;SharedAccessKeyName=k;UseDevelopmentEmulator=true',
      'Endpoint=http://localhost;SharedAccessKeyName=k;SharedAccessKey=TOPSECRET;UseDevelopmentEmulator=true',
      'TOPSECRET',
    ]) {
      assert.throws(
        () => parseServiceBusConnectionString(bad),
        (error: Error) => {
          assert.ok(!error.message.includes('TOPSECRET'), error.message);
          return true;
        },
        bad,
      );
    }
  });
});

describe('ServiceBus.expect / expectNone on a queue', () => {
  it('finds a queued message by a predicate on its body, JSON value, properties and ids, and removes nothing', async () => {
    fake.put('orders', '{"orderId":"o-1","amount":125000.50}', { tenant: 'shop' }, 'id-1');
    fake.put('orders', 'plain text', {}, 'id-2');
    const bus = await connect();
    const hit = await bus.expect('orders', (m) => (m.value as { orderId?: string })?.orderId === 'o-1');
    assert.equal(hit.messageId, 'id-1');
    assert.deepEqual(hit.properties, { tenant: 'shop' });
    assert.equal(hit.value && typeof hit.value, 'object');
    // the big decimal survives as written
    assert.equal(String((hit.value as { amount: unknown }).amount), '125000.50');
    assert.deepEqual((hit.value as { amount: unknown }).amount, jsonNumber('125000.50'));
    assert.ok(hit.sequenceNumber > 0);
    assert.equal((await bus.expect('orders', (m) => m.body === 'plain text')).messageId, 'id-2');
    assert.equal(fake.queue('orders').length, 2, 'both are still there');
    assert.deepEqual(
      fake.attached.filter((a) => a.startsWith('receive:') && !a.endsWith('$management') && a !== 'receive:$cbs'),
      [],
      'no receiver link was ever attached to an entity',
    );
  });

  it('waits for a message that arrives within the timeout, and says what it saw when none matches', async () => {
    fake.put('orders', 'other');
    const bus = await connect();
    setTimeout(() => fake.put('orders', 'late', {}, 'late-1'), 200);
    assert.equal((await bus.expect('orders', (m) => m.body === 'late', { timeoutMs: 3000 })).messageId, 'late-1');
    await assert.rejects(
      bus.expect('orders', (m) => m.body === 'never', { timeoutMs: 300, pollMs: 50 }),
      /No matching Service Bus message on queue "orders" after 300 ms \(2 other\(s\): other \| late\)/,
    );
  });

  it('expectNone passes on a queue that holds no match, and fails on one that does', async () => {
    fake.put('orders', 'something else');
    const bus = await connect();
    await bus.expectNone('orders', (m) => m.body === 'refund', { waitMs: 300, pollMs: 50 });
    fake.put('orders', 'refund');
    await assert.rejects(
      bus.expectNone('orders', (m) => m.body === 'refund', { waitMs: 300 }),
      /Expected no Service Bus message on queue "orders", found refund/,
    );
  });

  it('reads past one page: a match on the 250th message is found, and expectNone has looked at all of them', async () => {
    fake.pageCap = 100;
    for (let i = 1; i <= 250; i++) fake.put('orders', `m-${i}`);
    const bus = await connect();
    assert.equal((await bus.expect('orders', (m) => m.body === 'm-250')).body, 'm-250');
    await assert.rejects(
      bus.expectNone('orders', (m) => m.body === 'm-250', { waitMs: 100 }),
      /found m-250/,
    );
    await bus.expectNone('orders', (m) => m.body === 'm-251', { waitMs: 100 });
    assert.ok(
      fake.peeks.some((p) => p.from > 100),
      'it asked for the next page from where the last ended',
    );
  });

  it('never passes by default: a queue that does not exist, a peek the broker refuses, a link it closes, a lost connection', async () => {
    const bus = await connect();
    await assert.rejects(bus.expectNone('ordres'), /ordres.*not-found|could not be found/s);
    await assert.rejects(
      bus.expect('ordres', () => true, { timeoutMs: 200 }),
      /could not be found/,
    );
    fake.peekStatus = 500;
    await assert.rejects(bus.expectNone('orders'), /peek of "orders" failed: status 500/);
    await assert.rejects(
      bus.expect('orders', () => true, { timeoutMs: 100 }),
      /status 500/,
    );
    fake.peekStatus = undefined;
    const second = await connect();
    await second.expectNone('orders', () => true, { waitMs: 50 });
    for (const connection of fake.connections) connection.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await assert.rejects(
      second.expectNone('orders', () => true, { waitMs: 50 }),
      /connection is gone|closed|lost/,
    );
    await assert.rejects(
      second.expect('orders', () => true, { timeoutMs: 100 }),
      /connection is gone|closed|lost/,
    );
  });

  it('refuses expectNone when the queue holds more than one look can read', async () => {
    for (let i = 1; i <= PEEK_LIMIT + 5; i++) fake.put('orders', `m-${i}`);
    const bus = await connect();
    await assert.rejects(
      bus.expectNone('orders', (m) => m.body === 'zzz'),
      /cannot prove a message is absent/,
    );
  });

  it("looks at a long queue once in full and then only at what is new, so polling does not trip the emulator's throttling", async () => {
    fake.pageCap = 100;
    for (let i = 1; i <= 150; i++) fake.put('orders', `m-${i}`);
    const bus = await connect();
    await bus.expectNone('orders', (m) => m.body === 'zzz', { waitMs: 400, pollMs: 50 });
    const reads = fake.peeks.filter((p) => p.entity === 'orders');
    assert.ok(reads.length >= 5, `polled ${reads.length} times`);
    assert.deepEqual(
      reads.filter((p) => p.from <= 100).map((p) => p.from),
      [0],
      'the full scan happened once',
    );
    // a message that arrives later is found, one that was seen and then taken still counts as seen
    setTimeout(() => fake.put('orders', 'late'), 100);
    assert.equal((await bus.expect('orders', (m) => m.body === 'late', { timeoutMs: 3000, pollMs: 50 })).body, 'late');
    const taken = await bus.expect('orders', (m) => m.body === 'm-3', { timeoutMs: 1000 });
    fake.expire('orders', () => true, { deadLetter: false });
    assert.equal(taken.body, 'm-3');
  });

  for (const lateRefusal of [false, true]) {
    it(`refuses a topic given to the queue API, however the broker answers a peek on it (a missing entity refused ${lateRefusal ? 'after attaching, as the emulator does' : 'at attach'})`, async () => {
      fake.lateRefusal = lateRefusal;
      // Review R4: the real emulator answers a peek on a topic with "no content", so the call used to pass vacuously.
      fake.put('events', 'OrderCancelled');
      for (const answer of ['empty', 'error'] as const) {
        fake.topicPeek = answer;
        const bus = await connect();
        await assert.rejects(
          bus.expectNone('events', (m) => m.body === 'OrderCancelled', { waitMs: 50 }),
          answer === 'empty' ? /"events" is a topic, not a queue.*spy\("events"\)/s : /status 400/,
          answer,
        );
        await assert.rejects(
          bus.expect('events', () => true, { timeoutMs: 100 }),
          answer === 'empty' ? /is a topic, not a queue/ : /status 400/,
        );
        await assert.rejects(bus.peek('events'), answer === 'empty' ? /is a topic/ : /status 400/);
      }
      // and a queue of the same broker, empty, is still a queue
      fake.topicPeek = 'empty';
      await (await connect()).expectNone('orders', () => true, { waitMs: 50 });
    });
  }

  it('an empty queue is asked about once, and a queue name is never taken for a topic', async () => {
    fake.topicPeek = 'empty';
    const bus = await connect();
    await bus.expectNone('orders', () => true, { waitMs: 300, pollMs: 50 });
    const probes = () => fake.attached.filter((a) => a === 'receive:orders/Subscriptions/vgate-spy/$management').length;
    assert.equal(probes(), 1, 'a queue has no spy subscription: the probe is refused, once, and remembered');
    await bus.expectNone('orders', () => true, { waitMs: 100, pollMs: 50 });
    assert.equal(probes(), 1, 'not probed again');
  });

  it('a connection lost while asking whether an empty name is a topic never lets the empty answer stand', async () => {
    const bus = await connect();
    await bus.expectNone('orders', () => true, { waitMs: 10 });
    const second = await connect();
    fake.addQueue('fresh');
    const asking = second.expectNone('fresh', () => true, { waitMs: 10 });
    for (const connection of fake.connections) connection.close();
    await assert.rejects(asking, /connection is gone|closed|lost|failed|refused/);
  });

  it('a queue with more than PEEK_LIMIT messages: expect throws too when none of the first ones matches', async () => {
    for (let i = 1; i <= PEEK_LIMIT + 5; i++) fake.put('orders', `m-${i}`);
    const bus = await connect();
    await assert.rejects(
      bus.expect('orders', (m) => m.body === 'zzz', { timeoutMs: 2000 }),
      /holds at least 10000 messages and none of the first 10000 matches/,
    );
    assert.equal((await bus.expect('orders', (m) => m.body === 'm-7')).body, 'm-7');
  });

  it("waits once as long as the emulator's throttling error asks, and then reads; a second refusal is an error", async () => {
    fake.put('orders', 'x');
    const bus = await connect();
    fake.throttlePeeks = 1;
    const started = Date.now();
    assert.equal((await bus.expect('orders', (m) => m.body === 'x', { timeoutMs: 100 })).body, 'x');
    assert.ok(Date.now() - started >= 1000, 'it waited the second the broker asked for');
    fake.throttlePeeks = 2;
    await assert.rejects(
      bus.expectNone('orders', () => false, { waitMs: 10 }),
      /peek of "orders" failed: status 503.*throttled/,
    );
  });

  it('opens a link per entity without piling listeners on the connection (no MaxListenersExceededWarning)', async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error) => void warnings.push(`${warning.name}: ${warning.message}`);
    process.on('warning', onWarning);
    try {
      for (let i = 0; i < 25; i++) fake.addQueue(`q${i}`);
      const bus = await connect();
      for (let i = 0; i < 25; i++) await bus.expectNone(`q${i}`, () => true, { waitMs: 1 });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('warning', onWarning);
    }
    assert.deepEqual(
      warnings.filter((w) => /MaxListeners/.test(w)),
      [],
    );
  });

  it('every link learns of a lost connection through the one listener the client keeps', async () => {
    for (let i = 0; i < 12; i++) fake.addQueue(`l${i}`);
    const bus = await connect();
    for (let i = 0; i < 12; i++) await bus.expectNone(`l${i}`, () => true, { waitMs: 1 });
    for (const connection of fake.connections) connection.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (let i = 0; i < 12; i += 5)
      await assert.rejects(
        bus.expectNone(`l${i}`, () => true, { waitMs: 10 }),
        /connection is gone|closed|lost/,
      );
  });

  it('a management link the broker drops is opened again on the next call', async () => {
    fake.put('orders', 'one');
    const bus = await connect();
    fake.keepManagementLinks = false;
    await bus.expect('orders', (m) => m.body === 'one').catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    fake.keepManagementLinks = true;
    assert.equal((await bus.expect('orders', (m) => m.body === 'one', { timeoutMs: 2000 })).body, 'one');
  });

  it('rejects an entity name that is not a path of names', async () => {
    const bus = await connect();
    await assert.rejects(bus.expectNone('orders; drop'), /not valid/);
    await assert.rejects(
      bus.expect('../x', () => true),
      /not valid/,
    );
  });
});

describe('ServiceBus.spy on a topic', () => {
  it("sees what is published after it opened, from the tests' own subscription, and leaves the service's alone", async () => {
    fake.put('events', 'before the spy');
    const bus = await connect();
    const spy = await bus.spy('events');
    fake.put('events', '{"kind":"paid","orderId":"o-9"}', { source: 'svc' }, 'e-1');
    fake.put('events', 'second');
    const first = await spy.expect((m) => (m.value as { kind?: string })?.kind === 'paid');
    assert.deepEqual(first.properties, { source: 'svc' });
    assert.equal(first.messageId, 'e-1');
    await spy.expect((m) => m.body === 'second');
    await spy.expectNone((m) => m.body === 'refund', { waitMs: 200, pollMs: 50 });
    await spy.expectNone((m) => m.body === 'before the spy', { waitMs: 100 });
    assert.deepEqual(bodies(spy.messages), ['{"kind":"paid","orderId":"o-9"}', 'second']);
    assert.deepEqual(
      fake.queue('events/Subscriptions/billing').map((m) => m.body.toString()),
      ['before the spy', '{"kind":"paid","orderId":"o-9"}', 'second'],
      'the service subscription kept every message',
    );
    assert.ok(
      fake.peeks.every((p) => /\/Subscriptions\/vgate-spy(\/\$DeadLetterQueue)?$/.test(p.entity)),
      'only the spy subscription and its dead-letter queue were read',
    );
    assert.deepEqual(
      fake.attached.filter((a) => a.includes('billing')),
      [],
      'the service subscription was never attached to',
    );
  });

  it('two spies keep their own start: the later one does not see what came before it', async () => {
    const bus = await connect();
    const early = await bus.spy('events');
    fake.put('events', 'one');
    await early.expect((m) => m.body === 'one');
    const late = await bus.spy('events');
    fake.put('events', 'two');
    await late.expect((m) => m.body === 'two');
    await late.expectNone((m) => m.body === 'one', { waitMs: 100 });
    await early.expect((m) => m.body === 'two');
    assert.deepEqual(bodies(late.messages), ['two']);
    assert.deepEqual(bodies(early.messages), ['one', 'two']);
  });

  it("refuses a topic that does not exist, or one without the tests' subscription", async () => {
    fake.addTopic('bare', ['billing']);
    const bus = await connect();
    await assert.rejects(bus.spy('evnts'), /cannot spy on topic "evnts".*vgate-spy/s);
    await assert.rejects(bus.spy('bare'), /cannot spy on topic "bare".*the topic needs the subscription "vgate-spy"/s);
  });

  it('never passes once it cannot look: a stopped spy, a failing peek, a lost connection', async () => {
    const bus = await connect();
    const spy = await bus.spy('events');
    fake.peekStatus = 500;
    await assert.rejects(
      spy.expectNone(() => true, { waitMs: 50 }),
      /status 500/,
    );
    await assert.rejects(
      spy.expect(() => true, { timeoutMs: 100 }),
      /status 500/,
    );
    fake.peekStatus = undefined;
    await spy.expectNone(() => true, { waitMs: 50 });
    spy.stop();
    await assert.rejects(
      spy.expectNone(() => true, { waitMs: 50 }),
      /was stopped/,
    );
    const other = await connect();
    const doomed = await other.spy('events');
    for (const connection of fake.connections) connection.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await assert.rejects(
      doomed.expectNone(() => true, { waitMs: 50 }),
      /connection is gone|closed|lost/,
    );
  });

  const SPY = 'events/Subscriptions/vgate-spy';

  it('a message that left vgate-spy unseen (expired without dead-lettering, or received by another reader) is never reported absent', async () => {
    // Review R2: the spy once peeked only on expect/expectNone, so a message that vanished before the first peek left no
    // trace and expectNone passed.
    const bus = await connect();
    const spy = await bus.spy('events');
    fake.put('events', 'OrderCancelled');
    fake.expire(SPY, (m) => m.body.toString() === 'OrderCancelled', { deadLetter: false });
    fake.put('events', 'later');
    await assert.rejects(
      spy.expectNone((m) => m.body === 'OrderCancelled', { waitMs: 50, pollMs: 20 }),
      /sequence number 1 left "vgate-spy" before the spy saw them.*cannot prove/s,
    );
    // The same refusal on the next look: the spy does not forget what it could not see.
    await assert.rejects(
      spy.expectNone(() => false, { waitMs: 10 }),
      /left "vgate-spy"/,
    );
    assert.deepEqual(bodies(spy.messages), ['later']);
  });

  it('a gap does not stop expect from returning a message that did arrive', async () => {
    const bus = await connect();
    const spy = await bus.spy('events');
    fake.put('events', 'a');
    fake.put('events', 'b');
    fake.put('events', 'c');
    fake.expire(SPY, (m) => m.body.toString() === 'b', { deadLetter: false });
    assert.equal((await spy.expect((m) => m.body === 'c')).body, 'c');
  });

  it('a message that expired into the dead-letter queue is seen there: found by expect, never passed by expectNone', async () => {
    const bus = await connect();
    const spy = await bus.spy('events');
    fake.put('events', 'before');
    await spy.expect((m) => m.body === 'before');
    fake.put('events', 'OrderCancelled');
    fake.put('events', 'later');
    fake.expire(SPY, (m) => m.body.toString() === 'OrderCancelled');
    await assert.rejects(
      spy.expectNone((m) => m.body === 'OrderCancelled', { waitMs: 50 }),
      /Expected no Service Bus message on topic "events", got OrderCancelled/,
    );
    const hit = await spy.expect((m) => m.body === 'OrderCancelled');
    assert.equal(hit.deadLettered, true);
    assert.equal(hit.sequenceNumber, 2);
    // and the gap it left in the subscription is explained by it: nothing else is refused
    await spy.expectNone((m) => m.body === 'refund', { waitMs: GAP_GRACE_MS + 200, pollMs: 100 });
    assert.deepEqual(bodies(spy.messages), ['before', 'OrderCancelled', 'later']);
  });

  it('a message read on the subscription and expired afterwards is one message, not two', async () => {
    const bus = await connect();
    const spy = await bus.spy('events');
    fake.put('events', 'seen first');
    await spy.expect((m) => m.body === 'seen first');
    fake.expire(SPY, () => true);
    await spy.expectNone((m) => m.body === 'nothing', { waitMs: 100 });
    assert.deepEqual(bodies(spy.messages), ['seen first']);
  });

  it('the emulator moves an expired message in two steps: a number missing for a moment is not yet a gap', async () => {
    const bus = await connect();
    const spy = await bus.spy('events');
    fake.put('events', 'a');
    fake.put('events', 'b');
    fake.put('events', 'c');
    // leaves the subscription now, reaches the dead-letter queue 300 ms later
    const stored = fake.queue(SPY).find((m) => m.body.toString() === 'b')!;
    fake.expire(SPY, (m) => m === stored, { deadLetter: false });
    setTimeout(() => fake.queue(`${SPY}/$DeadLetterQueue`).push(stored), 300);
    await assert.rejects(
      spy.expectNone((m) => m.body === 'b', { waitMs: 50, pollMs: 50 }),
      /got b/,
    );
  });

  it('an empty vgate-spy at open is read from 0: a broker that numbers from 0 loses nothing', async () => {
    // Review R3 and nit 8.
    fake.firstSequence = 0;
    const bus = await connect();
    const spy = await bus.spy('events');
    fake.put('events', 'OrderCancelled');
    await assert.rejects(
      spy.expectNone((m) => m.body === 'OrderCancelled', { waitMs: 50 }),
      /got OrderCancelled/,
    );
    assert.deepEqual(
      fake.peeks.filter((p) => p.entity === SPY).map((p) => p.from),
      [0, 0, 1],
      'every look at an empty subscription starts at 0, and the next one after message 0',
    );
  });

  it('reads past one page: 150 messages published after the spy opened are all seen, and a late one is not missed', async () => {
    fake.pageCap = 100;
    const bus = await connect();
    const spy = await bus.spy('events');
    for (let i = 1; i <= 150; i++) fake.put('events', i === 150 ? 'refund' : `m-${i}`);
    await assert.rejects(
      spy.expectNone((m) => m.body === 'refund', { waitMs: 100 }),
      /got refund/,
    );
    assert.equal(spy.messages.length, 150);
    assert.ok(
      fake.peeks.some((p) => p.entity === SPY && p.from > 100),
      'it asked for the second page from where the first ended',
    );
  });

  it('a broker that ignores the sequence number cannot make a stale page look like the end', async () => {
    // Review R1.
    fake.pageCap = 100;
    for (let i = 1; i <= 150; i++) fake.put('orders', i === 150 ? 'refund' : `m-${i}`);
    fake.ignoreFrom = true;
    const bus = await connect();
    await assert.rejects(
      bus.expectNone('orders', (m) => m.body === 'refund', { waitMs: 50 }),
      /the broker returned no new message past 101/,
    );
    await assert.rejects(
      bus.expect('orders', (m) => m.body === 'refund', { timeoutMs: 100 }),
      /the broker returned no new message past 101/,
    );
  });

  it('opening a spy again starts where the last one ended, and a long-lived vgate-spy is never capped', async () => {
    for (let i = 1; i <= PEEK_LIMIT + 5; i++) fake.put('events', `old-${i}`);
    const bus = await connect();
    const first = await bus.spy('events');
    fake.peeks.length = 0;
    fake.put('events', 'new');
    await first.expect((m) => m.body === 'new');
    const again = await bus.spy('events');
    const opening = fake.peeks.filter((p) => p.entity === SPY).map((p) => p.from);
    assert.ok(
      opening.slice(-2).every((from) => from > PEEK_LIMIT),
      `the next spy scanned from the end of the last (${opening.slice(-3).join(', ')}), not from 0`,
    );
    fake.put('events', 'newer');
    await again.expect((m) => m.body === 'newer');
    assert.deepEqual(bodies(again.messages), ['newer']);
  });

  it('never passes when the dead-letter queue cannot be read', async () => {
    fake.entities.delete(`${SPY}/$DeadLetterQueue`);
    const bus = await connect();
    await assert.rejects(bus.spy('events'), /cannot spy on topic "events".*vgate-spy/s);
  });

  it('a different spy subscription name is honoured', async () => {
    fake.addTopic('custom', ['mine']);
    const bus = await ServiceBus.connect({ connectionString: connectionString(), spySubscription: 'mine' });
    buses.push(bus);
    const spy = await bus.spy('custom');
    fake.put('custom', 'x');
    assert.equal((await spy.expect(() => true)).body, 'x');
  });
});

describe('ServiceBus.send', () => {
  it('writes to a queue or a topic with the ids and properties given, and the broker holds exactly that', async () => {
    const bus = await connect();
    const { messageId } = await bus.send(
      'orders',
      { orderId: 'o-1', amount: 5 },
      { properties: { tenant: 'shop' }, subject: 'created' },
    );
    assert.match(messageId, /^vgate-/);
    const [stored] = fake.queue('orders');
    assert.equal(stored.messageId, messageId);
    assert.equal(stored.body.toString(), '{"orderId":"o-1","amount":5}');
    assert.deepEqual(stored.properties, { tenant: 'shop' });
    assert.equal(stored.contentType, 'application/json');
    assert.equal(stored.subject, 'created');
    const spy = await bus.spy('events');
    await bus.send('events', 'hello', { messageId: 'mine' });
    assert.equal((await spy.expect((m) => m.body === 'hello')).messageId, 'mine');
    assert.equal(fake.queue('events/Subscriptions/billing').length, 1);
  });

  it('is refused by the write guard as <dependency>:send, before anything leaves', async () => {
    const refuse = (operation: string) => {
      throw new WriteRefused('staging', `bus:${operation}`);
    };
    const bus = await connect(refuse);
    await assert.rejects(bus.send('orders', 'x'), /write refused in environment staging: bus:send/);
    assert.equal(fake.queue('orders').length, 0);
    assert.deepEqual(fake.tokens, [], 'not even a credential was presented');
    // reading is never guarded
    await bus.expectNone('orders', () => true, { waitMs: 50 });
  });

  it('reports a send the broker did not accept, and a missing entity', async () => {
    const bus = await connect();
    fake.rejectSends = 'message too large';
    await assert.rejects(bus.send('orders', 'x'), /send to "orders" was rejected.*message too large/);
    fake.rejectSends = undefined;
    await assert.rejects(bus.send('nowhere', 'x'), /send to "nowhere" failed.*could not be found/);
  });
});

describe('ServiceBus: credentials', () => {
  it('presents a valid SAS token for each entity once, and never repeats it', async () => {
    fake.put('orders', 'x');
    const bus = await connect();
    await bus.expect('orders', () => true);
    await bus.expect('orders', () => true);
    await bus.send('orders', 'y');
    assert.deepEqual(
      fake.tokens.map((t) => [t.audience, t.valid]),
      [[`sb://127.0.0.1/orders`, true]],
    );
  });

  it('a wrong key is refused by a broker that checks tokens, and nothing it prints holds the key or a token built from it', async () => {
    fake.checkTokens = true;
    const bus = await connect(undefined, 'WRONGKEY_VALUE');
    for (const attempt of [
      () => bus.expectNone('orders'),
      () => bus.expect('orders', () => true, { timeoutMs: 100 }),
      () => bus.spy('events'),
      () => bus.send('orders', 'x'),
    ]) {
      await assert.rejects(attempt(), (error: Error) => {
        assert.match(error.message, /refused the credentials/);
        assert.ok(!error.message.includes('WRONGKEY_VALUE'), error.message);
        assert.ok(!/sig=|SharedAccessSignature/.test(error.message), error.message);
        return true;
      });
    }
  });

  it('a request link that closes while waiting for credit fails at once with the close reason, not after the timeout', async () => {
    // A broker that attaches `<entity>/$management` but grants it no credit, then closes it with an error.
    const container = rhea.create_container({ id: 'no-credit', credit_window: 0 });
    const replies = new Map<string, Sender>();
    container.on('receiver_open', (ctx: EventContext) => {
      const address = String(ctx.receiver!.target?.address);
      if (address === '$cbs') (ctx.receiver as unknown as { flow(credit: number): void }).flow(10);
      else
        setTimeout(
          () => ctx.receiver!.close({ condition: 'amqp:internal-error', description: 'the node was taken away' }),
          100,
        );
    });
    container.on('sender_open', (ctx: EventContext) => {
      replies.set(String(ctx.sender!.target?.address), ctx.sender!);
    });
    container.on('message', (ctx: EventContext) => {
      const message = ctx.message!;
      replies.get(String(message.reply_to))?.send({
        correlation_id: message.message_id,
        application_properties: { 'status-code': 202 },
        body: null,
      });
    });
    const server = container.listen({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const bus = await ServiceBus.connect({
      connectionString: serviceBusConnectionString('127.0.0.1', (server.address() as { port: number }).port),
    });
    buses.push(bus);
    const started = Date.now();
    await assert.rejects(
      bus.expectNone('orders', () => true, { waitMs: 10 }),
      /the node was taken away|closed|refused/,
    );
    assert.ok(Date.now() - started < 5_000, `failed in ${Date.now() - started} ms, not at the 10 s request timeout`);
    server.close();
  });

  it('prints no key when it prints itself', async () => {
    const bus = await connect();
    const shown = (await import('node:util')).inspect(bus);
    assert.ok(!shown.includes(KEY), shown);
    assert.match(shown, /ServiceBus \{ host: "127\.0\.0\.1"/);
  });

  it('a connection that cannot be made says so without the key', async () => {
    await assert.rejects(
      ServiceBus.connect({ connectionString: serviceBusConnectionString('127.0.0.1', 1) }, undefined, {
        connectTimeoutMs: 1000,
      }),
      (error: Error) => {
        assert.match(error.message, /Service Bus connect 127\.0\.0\.1:1 failed|timed out/);
        assert.ok(!error.message.includes(KEY), error.message);
        return true;
      },
    );
  });
});
