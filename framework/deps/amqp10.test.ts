/**
 * Amqp10Broker against a fake AMQP 1.0 broker (rhea's own server side, on 127.0.0.1): browse never consumes, exactly the
 * matched message is removed, a broker that cannot browse or select makes the helper refuse rather than consume, and
 * writes are guarded. The real brokers (ActiveMQ Artemis and Classic) are in amqp10-docker.test.ts.
 */
import assert from 'node:assert/strict';
import { createServer, type Server as HttpServer } from 'node:http';
import type { Server } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import rhea from 'rhea';
import type { Connection, EventContext, Sender } from 'rhea';
import { WriteRefused } from '../http/write-guard.ts';
import { Amqp10Broker } from './amqp10.ts';

interface Stored {
  id?: string;
  body: string;
  props: Record<string, unknown>;
}

type SelectorMode = 'honoured' | 'ignored' | 'dropped';

/** An in-memory broker: queues, topics, copy-mode browsing and `JMSMessageID` / property selectors, as the real ones do. */
class FakeBroker {
  readonly queues = new Map<string, Stored[]>();
  readonly #subscribers = new Map<string, Set<Sender>>();
  readonly accepted: string[] = [];
  readonly released: string[] = [];
  /** Credit the broker was given on browse links, to prove a refused browse never opened the tap. */
  creditGranted = 0;
  /** Every address a link was attached to: a refused read must attach nothing (attaching creates). */
  readonly attached: string[] = [];
  /** Topics that exist (the fake's queues exist once written to, or created by an attach, as on the real brokers). */
  readonly topics = new Set<string>();
  readonly connections = new Set<Connection>();
  /** False: the broker never confirms the end of a browse (no drain flow). */
  drain = true;
  /** True: like a broker that follows the last transfer with the drain-complete flow, even once the credit is spent. */
  drainAfterTransfer = false;
  copy = true;
  selector: SelectorMode = 'honoured';
  #server?: Server;
  port = 0;

  async listen(): Promise<void> {
    const container = rhea.create_container({ id: 'fake-broker' });
    container.on('message', (ctx: EventContext) => {
      const address = String(ctx.receiver?.target?.address);
      const message = ctx.message!;
      const stored: Stored = {
        ...(message.message_id !== undefined ? { id: String(message.message_id) } : {}),
        body: String(message.body),
        props: { ...(message.application_properties ?? {}) },
      };
      const subs = this.#subscribers.get(address);
      if (subs) {
        for (const sender of subs) sender.send({ ...message });
        return;
      }
      this.queue(address).push(stored);
    });
    container.on('connection_open', (ctx: EventContext) => void this.connections.add(ctx.connection));
    container.on('connection_close', (ctx: EventContext) => void this.connections.delete(ctx.connection));
    container.on('disconnected', (ctx: EventContext) => void this.connections.delete(ctx.connection));
    container.on('sender_open', (ctx: EventContext) => this.#attach(ctx.sender!));
    container.on('sendable', (ctx: EventContext) => this.#pump(ctx.sender!));
    container.on('sender_draining', (ctx: EventContext) => {
      this.#pump(ctx.sender!);
      // rhea's sender sends the drain flow only while it still holds credit: give it one to spend.
      if (this.drainAfterTransfer) (ctx.sender as unknown as { credit: number }).credit += 1;
      if (this.drain) ctx.sender!.set_drained(true);
    });
    container.on('accepted', (ctx: EventContext) => {
      const stored = this.#inflight.get(ctx.delivery!);
      if (!stored) return;
      const queue = this.queue(String(ctx.sender!.source.address));
      queue.splice(queue.indexOf(stored), 1);
      this.accepted.push(stored.body);
    });
    container.on('released', (ctx: EventContext) => {
      const stored = this.#inflight.get(ctx.delivery!);
      if (stored) this.released.push(stored.body);
    });
    container.on('sender_close', (ctx: EventContext) => {
      for (const subs of this.#subscribers.values()) subs.delete(ctx.sender!);
    });
    this.#server = container.listen({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => this.#server!.once('listening', resolve));
    this.port = (this.#server.address() as { port: number }).port;
  }

  close(): void {
    this.#server?.close();
  }

  queue(name: string): Stored[] {
    let list = this.queues.get(name);
    if (!list) this.queues.set(name, (list = []));
    return list;
  }

  /** Queue names a management lookup finds: what was written to or attached to, plus those the test names. */
  exists(name: string, kind: 'queue' | 'topic'): boolean {
    return kind === 'queue' ? this.queues.has(name) : this.topics.has(name);
  }

  readonly #inflight = new Map<unknown, Stored>();
  readonly #sent = new WeakMap<Sender, Set<Stored>>();

  /** The broker detaches every subscription link of the topics (a deleted topic, a restart of the address). */
  dropSubscriptions(): void {
    for (const subs of this.#subscribers.values()) for (const sender of subs) sender.close();
  }

  #attach(sender: Sender): void {
    const source = sender.source;
    this.attached.push(String(source.address));
    const caps = ([] as string[]).concat(source.capabilities ?? []);
    if (caps.includes('topic')) {
      const address = String(source.address);
      if (!this.#subscribers.has(address)) this.#subscribers.set(address, new Set());
      this.#subscribers.get(address)!.add(sender);
      return;
    }
    const echo: Record<string, unknown> = { address: source.address };
    if (this.copy && source.distribution_mode === 'copy') echo.distribution_mode = 'copy';
    if (this.selector !== 'dropped' && source.filter) echo.filter = source.filter;
    sender.set_source(echo as never);
  }

  #selects(selector: string | undefined, stored: Stored): boolean {
    if (!selector || this.selector === 'ignored') return true;
    const byId = /^JMSMessageID = '((?:[^']|'')*)'$/.exec(selector);
    if (byId) {
      const value = byId[1].replaceAll("''", "'");
      return stored.id !== undefined && (value === `ID:${stored.id}` || value === stored.id);
    }
    const byProperty = /^(\w+) = '((?:[^']|'')*)'$/.exec(selector);
    if (byProperty) return stored.props[byProperty[1]] === byProperty[2].replaceAll("''", "'");
    return false;
  }

  #pump(sender: Sender): void {
    if (this.#subscribers.get(String(sender.source.address))?.has(sender)) return;
    this.creditGranted += 1;
    // rhea hands a described filter over as a typed value whose `value` is the selector text.
    const filter = (sender.source.filter as Record<string, { value?: unknown } | undefined> | undefined)?.[
      'jms-selector'
    ];
    const selector = typeof filter?.value === 'string' ? filter.value : undefined;
    const isCopy = this.copy && sender.source.distribution_mode === 'copy';
    const sent = this.#sent.get(sender) ?? new Set<Stored>();
    this.#sent.set(sender, sent);
    for (const stored of [...this.queue(String(sender.source.address))]) {
      if (!sender.sendable()) return;
      if (sent.has(stored) || !this.#selects(selector, stored)) continue;
      if (!isCopy && [...this.#inflight.values()].includes(stored)) continue;
      sent.add(stored);
      const delivery = sender.send({
        ...(stored.id !== undefined ? { message_id: stored.id } : {}),
        body: stored.body,
        application_properties: stored.props,
      });
      if (!isCopy) this.#inflight.set(delivery, stored);
      if (!isCopy) return;
    }
  }
}

const fake = new FakeBroker();
const url = () => `amqp://127.0.0.1:${fake.port}`;
const brokers: Amqp10Broker[] = [];

/** The console's Jolokia API, in both layouts (Artemis and Classic), answering from the fake broker's destinations. */
const jolokia = {
  requests: [] as Array<{ path: string; auth?: string; origin?: string }>,
  /** When set, every lookup answers this status instead. */
  status: undefined as number | undefined,
  server: undefined as HttpServer | undefined,
  port: 0,
};

function startJolokia(): Promise<void> {
  jolokia.server = createServer((req, res) => {
    const path = decodeURIComponent(req.url ?? '');
    jolokia.requests.push({ path, auth: req.headers.authorization, origin: req.headers.origin });
    if (jolokia.status !== undefined) {
      res.writeHead(jolokia.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: jolokia.status, error: 'denied' }));
      return;
    }
    let found = false;
    const artemis =
      /\/console\/jolokia\/search\/org\.apache\.activemq\.artemis:address="([^"]+)",component=addresses(,subcomponent=queues)?/.exec(
        path,
      );
    const classic =
      /\/api\/jolokia\/search\/org\.apache\.activemq:type=Broker,brokerName=\*,destinationType=(Queue|Topic),destinationName=(.+)$/.exec(
        path,
      );
    if (artemis) found = fake.exists(artemis[1], artemis[2] ? 'queue' : 'topic');
    else if (classic) found = fake.exists(classic[2], classic[1] === 'Queue' ? 'queue' : 'topic');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 200, value: found ? ['org.apache.activemq:found'] : [] }));
  });
  return new Promise((resolve) =>
    jolokia.server!.listen(0, '127.0.0.1', () => {
      jolokia.port = (jolokia.server!.address() as { port: number }).port;
      resolve();
    }),
  );
}

const consoleUrl = (credentials = 'admin:console-pw@') => `http://${credentials}127.0.0.1:${jolokia.port}`;

async function connect(
  guard?: (operation: string) => void,
  flavor: 'artemis' | 'classic' = 'artemis',
): Promise<Amqp10Broker> {
  const broker = await Amqp10Broker.connect(url(), guard, { management: { flavor, url: consoleUrl() } });
  brokers.push(broker);
  return broker;
}

const body = (message: { body: string }) => message.body;

before(async () => {
  await fake.listen();
  await startJolokia();
});
after(async () => {
  for (const broker of brokers) await broker.close();
  fake.close();
  jolokia.server?.close();
});
beforeEach(() => {
  fake.queues.clear();
  fake.attached.length = 0;
  fake.topics.clear();
  fake.topics.add('audit');
  fake.drain = true;
  fake.drainAfterTransfer = false;
  jolokia.requests.length = 0;
  jolokia.status = undefined;
  fake.accepted.length = 0;
  fake.released.length = 0;
  fake.creditGranted = 0;
  fake.copy = true;
  fake.selector = 'honoured';
});

const put = (queue: string, id: string | undefined, text: string, props: Record<string, unknown> = {}) =>
  fake.queue(queue).push({ ...(id !== undefined ? { id } : {}), body: text, props });

describe('Amqp10Broker.expect on a queue the service writes', () => {
  it('browses, then removes exactly the matched message and returns it; the others stay', async () => {
    put('orders.in', 'm1', '{"n":1}', { k: 'a' });
    put('orders.in', 'm2', '{"n":2}', { k: 'b' });
    put('orders.in', 'm3', '{"n":3}', { k: 'c' });
    const broker = await connect();
    const got = await broker.expect('orders.in', (m) => (m.value as { n: number }).n === 2);
    assert.equal(got.messageId, 'm2');
    assert.deepEqual(got.value, { n: 2 });
    assert.deepEqual(got.properties, { k: 'b' });
    assert.deepEqual(
      fake.queue('orders.in').map((m) => m.id),
      ['m1', 'm3'],
    );
    assert.deepEqual(fake.accepted, ['{"n":2}']);
    assert.deepEqual(fake.released, []);
  });

  it('two parallel workers each remove their own message and never the other one', async () => {
    put('orders.in', 'w1', 'for worker one');
    put('orders.in', 'w2', 'for worker two');
    const [one, two] = await Promise.all([
      (await connect()).expect('orders.in', (m) => m.body === 'for worker one'),
      (await connect()).expect('orders.in', (m) => m.body === 'for worker two'),
    ]);
    assert.deepEqual([one.body, two.body], ['for worker one', 'for worker two']);
    assert.deepEqual(fake.queue('orders.in'), []);
  });

  it('waits for a message written after the call, and names what it waited for when none arrives', async () => {
    const broker = await connect();
    setTimeout(() => put('orders.in', 'late', 'arrives later'), 300);
    assert.equal((await broker.expect('orders.in', (m) => m.body === 'arrives later')).messageId, 'late');
    put('orders.in', 'other', 'something else');
    await assert.rejects(
      broker.expect('orders.in', (m) => m.body === 'never', { timeoutMs: 600 }),
      /No matching AMQP 1\.0 message on queue "orders\.in" after 600 ms \(1 other\(s\): something else\)/,
    );
    assert.deepEqual(fake.queue('orders.in').map(body), ['something else'], 'nothing was consumed on the way');
    assert.deepEqual(fake.accepted, ['arrives later']);
  });

  it('refuses when the broker does not confirm copy mode, before any credit is granted: it would consume', async () => {
    put('orders.in', 'm1', 'x');
    fake.copy = false;
    const broker = await connect();
    await assert.rejects(
      broker.expect('orders.in', () => true, { timeoutMs: 800 }),
      /did not accept AMQP 1\.0 distribution-mode "copy".*refusing to consume/,
    );
    assert.equal(fake.creditGranted, 0);
    assert.equal(fake.queue('orders.in').length, 1);
  });

  it('refuses when the broker drops the selector, and when it ignores it and hands out another message', async () => {
    put('orders.in', 'm1', 'first');
    put('orders.in', 'm2', 'second');
    const broker = await connect();
    fake.selector = 'dropped';
    await assert.rejects(
      broker.expect('orders.in', (m) => m.messageId === 'm2'),
      /did not accept the AMQP 1\.0 selector/,
    );
    fake.selector = 'ignored';
    await assert.rejects(
      broker.expect('orders.in', (m) => m.body === 'second'),
      /delivered a message other than the one matched.*released back to the queue untouched/,
    );
    assert.deepEqual(fake.accepted, [], 'nothing was consumed');
    assert.deepEqual(fake.released, ['first']);
    assert.equal(fake.queue('orders.in').length, 2);
  });

  it('refuses a message with no message id and says how to name it; by a property it removes the identical message', async () => {
    put('orders.in', undefined, 'over stomp', { orderId: 'o-1' });
    put('orders.in', undefined, 'another', { orderId: 'o-2' });
    const broker = await connect();
    await assert.rejects(
      broker.expect('orders.in', (m) => m.body === 'over stomp'),
      /no AMQP message id.*by: "<application property>".*Nothing was consumed/,
    );
    assert.equal(fake.queue('orders.in').length, 2);
    const got = await broker.expect('orders.in', (m) => m.body === 'over stomp', { by: 'orderId' });
    assert.equal(got.body, 'over stomp');
    assert.deepEqual(fake.queue('orders.in').map(body), ['another'], 'the other message with its own orderId stays');
  });

  it('by a property that two different messages share: releases the one it was not looking for and refuses', async () => {
    put('orders.in', undefined, 'first', { orderId: 'dup' });
    put('orders.in', undefined, 'second', { orderId: 'dup' });
    const broker = await connect();
    await assert.rejects(
      broker.expect('orders.in', (m) => m.body === 'second', { by: 'orderId' }),
      /the selector is not unique.*released back to the queue untouched/,
    );
    assert.deepEqual(fake.accepted, []);
    assert.equal(fake.queue('orders.in').length, 2);
  });

  it('refuses a property that cannot select exactly, and a selector keyword as a name', async () => {
    put('orders.in', undefined, 'x', { amount: 12.5, ok: true, ' bad': 'y', NOT: 'z' });
    const broker = await connect();
    await assert.rejects(
      broker.expect('orders.in', () => true, { by: 'amount' }),
      /only a string, a boolean or a safe integer/,
    );
    await assert.rejects(
      broker.expect('orders.in', () => true, { by: 'missing' }),
      /holds undefined/,
    );
    await assert.rejects(
      broker.expect('orders.in', () => true, { by: ' bad' }),
      /cannot be named in a selector/,
    );
    await assert.rejects(
      broker.expect('orders.in', () => true, { by: 'NOT' }),
      /cannot be named in a selector/,
    );
    assert.equal(fake.queue('orders.in').length, 1);
  });

  it('is refused by the write guard as <dependency>:remove, and consumes nothing', async () => {
    put('orders.in', 'm1', 'x');
    const refuse = (operation: string) => {
      throw new WriteRefused('staging', `jms:${operation}`);
    };
    const broker = await connect(refuse);
    await assert.rejects(
      broker.expect('orders.in', () => true),
      /write refused in environment staging: jms:remove/,
    );
    assert.equal(fake.creditGranted, 0);
    assert.equal(fake.queue('orders.in').length, 1);
  });
});

describe('Amqp10Broker.expect: what it accepts is what it returns', () => {
  it('returns the message it accepted when the broker confirms the drain right after the transfer (no lost message)', async () => {
    fake.drainAfterTransfer = true;
    put('orders', 'm1', 'order-42');
    const broker = await connect();
    for (let attempt = 0; attempt < 5; attempt++) {
      put('orders', `m${attempt + 2}`, 'order-42');
      const got = await broker.expect('orders', (m) => m.body === 'order-42', { timeoutMs: 3000 });
      assert.match(got.messageId ?? '', /^m\d+$/, 'the message that was accepted is reported, never "nothing found"');
    }
    assert.equal(fake.accepted.length, 5);
    assert.equal(fake.queue('orders').length, 1, 'exactly one message was removed each time');
  });

  it('accepts only the browsed message: another one with the same message id is released untouched', async () => {
    put('orders', 'dup-id', 'alpha');
    put('orders', 'dup-id', 'beta');
    const broker = await connect();
    await assert.rejects(
      broker.expect('orders', (m) => m.body === 'beta'),
      /Refused selective removal.*released back to the queue untouched/,
    );
    assert.deepEqual(fake.accepted, [], 'nothing was consumed');
    assert.deepEqual(fake.released, ['alpha']);
    assert.deepEqual(fake.queue('orders').map(body), ['alpha', 'beta']);
  });

  it("checks the caller's match again on the delivered message before accepting it", async () => {
    put('orders', 'm1', 'x');
    const broker = await connect();
    let first = true;
    await assert.rejects(
      broker.expect('orders', () => {
        const answer = first;
        first = false;
        return answer;
      }),
      /Refused selective removal/,
    );
    assert.deepEqual(fake.accepted, []);
    assert.deepEqual(fake.released, ['x']);
    assert.equal(fake.queue('orders').length, 1);
  });

  it('an unrelated difference (the body) is enough to tell two messages with the same id apart, by a property too', async () => {
    put('orders', undefined, 'same', { orderId: 'o-1', attempt: 1 });
    put('orders', undefined, 'same', { orderId: 'o-1', attempt: 2 });
    const broker = await connect();
    await assert.rejects(
      broker.expect('orders', (m) => m.properties.attempt === 2, { by: 'orderId' }),
      /Refused selective removal/,
    );
    assert.deepEqual(fake.accepted, []);
    assert.equal(fake.queue('orders').length, 2);
  });
});

describe('Amqp10Broker: a destination that does not exist is never a pass, and never created', () => {
  it('browse, expectNone and spy refuse a missing queue or topic, and attach nothing (attaching would create it)', async () => {
    const broker = await connect();
    await assert.rejects(broker.browse('ordres'), /queue "ordres" does not exist on the broker.*nothing was attached/);
    await assert.rejects(
      broker.expectNone('ordres', () => true, { waitMs: 100 }),
      /queue "ordres" does not exist/,
    );
    await assert.rejects(broker.spy('adit'), /topic "adit" does not exist on the broker.*nothing was attached/);
    assert.deepEqual(fake.attached, [], 'no link was opened');
    assert.equal(fake.queues.has('ordres'), false);
    assert.equal(fake.topics.has('adit'), false);
  });

  it('expect waits for a queue the service creates later, and names a queue that never appeared', async () => {
    const broker = await connect();
    setTimeout(() => put('orders.late', 'm1', 'hello'), 300);
    assert.equal((await broker.expect('orders.late', () => true, { timeoutMs: 3000 })).body, 'hello');
    await assert.rejects(
      broker.expect('ordres', () => true, { timeoutMs: 400, pollMs: 50 }),
      /No matching AMQP 1\.0 message on queue "ordres" after 400 ms \(the queue does not exist\)/,
    );
    assert.equal(fake.attached.includes('ordres'), false);
  });

  it('asks the Artemis layout for an anycast queue of that name, and Classic for a Queue or a Topic, as the admin user', async () => {
    put('orders.in', 'm1', 'x');
    fake.topics.add('audit');
    await (await connect(undefined, 'artemis')).browse('orders.in');
    await (await connect(undefined, 'artemis')).spy('audit');
    await (await connect(undefined, 'classic')).browse('orders.in');
    await (await connect(undefined, 'classic')).spy('audit');
    const paths = jolokia.requests.map((r) => r.path);
    assert.match(
      paths[0],
      /^\/console\/jolokia\/search\/org\.apache\.activemq\.artemis:address="orders\.in",component=addresses,subcomponent=queues,routing-type="anycast",queue="orders\.in",\*$/,
    );
    assert.match(
      paths[1],
      /^\/console\/jolokia\/search\/org\.apache\.activemq\.artemis:address="audit",component=addresses,\*$/,
    );
    assert.equal(
      paths[2],
      '/api/jolokia/search/org.apache.activemq:type=Broker,brokerName=*,destinationType=Queue,destinationName=orders.in',
    );
    assert.equal(
      paths[3],
      '/api/jolokia/search/org.apache.activemq:type=Broker,brokerName=*,destinationType=Topic,destinationName=audit',
    );
    for (const request of jolokia.requests) {
      assert.equal(request.auth, `Basic ${Buffer.from('admin:console-pw').toString('base64')}`);
      assert.equal(request.origin, 'http://localhost');
    }
  });

  it('without a management endpoint it refuses rather than attach blind', async () => {
    put('orders.in', 'm1', 'x');
    const blind = await Amqp10Broker.connect(url());
    brokers.push(blind);
    await assert.rejects(blind.browse('orders.in'), /without a management endpoint.*Nothing was attached/);
    await assert.rejects(blind.expectNone('orders.in'), /without a management endpoint/);
    await assert.rejects(blind.spy('audit'), /without a management endpoint/);
    assert.deepEqual(fake.attached, []);
  });

  it('a management API that errors, or a name it cannot be asked about, is a refusal that never shows the console password', async () => {
    put('orders.in', 'm1', 'x');
    const broker = await Amqp10Broker.connect(url(), undefined, {
      management: { flavor: 'artemis', url: consoleUrl('admin:s3cr3t-console@') },
    });
    brokers.push(broker);
    jolokia.status = 401;
    await assert.rejects(broker.browse('orders.in'), (error: Error) => {
      assert.match(error.message, /Cannot tell whether queue "orders\.in" exists.*HTTP 401.*Nothing was attached/);
      assert.doesNotMatch(error.message, /s3cr3t/);
      return true;
    });
    jolokia.status = undefined;
    await assert.rejects(broker.browse('a b'), /cannot be checked against the management API/);
    await assert.rejects(broker.browse('x",*'), /cannot be checked against the management API/);
    const dead = await Amqp10Broker.connect(url(), undefined, {
      management: { flavor: 'classic', url: 'http://admin:s3cr3t-console@127.0.0.1:1' },
    });
    brokers.push(dead);
    await assert.rejects(dead.browse('orders.in'), (error: Error) => {
      assert.match(error.message, /management API at http:\/\/127\.0\.0\.1:1 did not answer/);
      assert.doesNotMatch(error.message, /s3cr3t/);
      return true;
    });
    assert.deepEqual(fake.attached, []);
  });

  it('a management URL that is not http(s) is refused at connect', async () => {
    await assert.rejects(
      Amqp10Broker.connect(url(), undefined, { management: { flavor: 'artemis', url: 'ftp://x' } }),
      /management url must be http or https/,
    );
  });
});

describe('Amqp10Broker.expectNone and browse', () => {
  it('a browse the broker never confirmed as complete says so, and expectNone refuses to prove absence from it', async () => {
    put('q', 'a', 'one');
    const broker = await connect();
    assert.equal((await broker.browse('q')).complete, true, 'a drained browse is complete');
    fake.drain = false;
    const partial = await broker.browse('q', { drainTimeoutMs: 200 });
    assert.equal(partial.complete, false);
    assert.deepEqual(partial.messages.map(body), ['one'], 'what arrived is still reported');
    await assert.rejects(
      broker.expectNone('q', (m) => m.body === 'refund issued', { waitMs: 100 }),
      /did not complete.*vgate cannot prove absence/,
    );
    await assert.rejects(
      broker.expectNone('q', (m) => m.body === 'one', { waitMs: 100 }),
      /Expected no AMQP 1\.0 message on queue "q", found one/,
      'a message that is there is still reported as such',
    );
  });

  it('browse reads without consuming, whatever it is called with', async () => {
    put('q', 'a', '1');
    put('q', 'b', '2');
    const broker = await connect();
    for (let i = 0; i < 3; i++) assert.deepEqual((await broker.browse('q')).messages.map(body), ['1', '2']);
    assert.equal(fake.queue('q').length, 2);
    assert.deepEqual(fake.accepted, []);
  });

  it('passes while nothing matches, fails the moment a match is queued, and needs no write permission', async () => {
    put('q', 'a', 'harmless');
    const broker = await connect((operation) => {
      throw new WriteRefused('staging', `jms:${operation}`);
    });
    await broker.expectNone('q', (m) => m.body === 'refund issued', { waitMs: 400 });
    setTimeout(() => put('q', 'b', 'refund issued'), 150);
    await assert.rejects(
      broker.expectNone('q', (m) => m.body === 'refund issued', { waitMs: 1500 }),
      /Expected no AMQP 1\.0 message on queue "q", found refund issued/,
    );
    assert.equal(fake.queue('q').length, 2, 'looking consumed nothing');
  });

  it('a queue larger than the browse window cannot prove a message is absent', async () => {
    for (let i = 0; i < 500; i++) put('big', `m${i}`, `n${i}`);
    const broker = await connect();
    await assert.rejects(
      broker.expectNone('big', (m) => m.body === 'not-there', { waitMs: 200 }),
      /holds at least 500 messages; vgate cannot prove a message is absent/,
    );
  });
});

describe('Amqp10Broker.spy on a topic', () => {
  it('sees what is published after it attached, in order, and expectNone holds for what never comes', async () => {
    const broker = await connect();
    const publisher = await connect();
    const spy = await broker.spy('audit');
    await publisher.send('audit', { event: 'created' }, { routing: 'multicast', properties: { source: 'svc' } });
    await publisher.send('audit', { event: 'paid' }, { routing: 'multicast' });
    const first = await spy.expect((m) => (m.value as { event: string }).event === 'created');
    assert.deepEqual(first.properties, { source: 'svc' });
    await spy.expect((m) => (m.value as { event: string }).event === 'paid');
    await spy.expectNone((m) => (m.value as { event: string }).event === 'refunded', { waitMs: 300 });
    assert.deepEqual(
      spy.messages.map((m) => (m.value as { event: string }).event),
      ['created', 'paid'],
    );
    await assert.rejects(
      spy.expect((m) => m.body === 'never', { timeoutMs: 300 }),
      /No matching AMQP 1\.0 message on topic "audit" after 300 ms \(2 other\(s\)/,
    );
    await assert.rejects(
      spy.expectNone((m) => m.body.includes('paid'), { waitMs: 300 }),
      /Expected no AMQP 1\.0 message/,
    );
    await spy.stop();
    assert.equal(fake.queue('audit').length, 0, 'a topic keeps no messages');
  });

  it('does not see what was published before it attached', async () => {
    const publisher = await connect();
    await publisher.send('audit', 'before', { routing: 'multicast' });
    const spy = await (await connect()).spy('audit');
    await spy.expectNone(() => true, { waitMs: 300 });
  });

  it('a spy whose link the broker closed says so, instead of reading the silence as "no message"', async () => {
    const broker = await connect();
    const publisher = await connect();
    const spy = await broker.spy('audit');
    await publisher.send('audit', 'seen', { routing: 'multicast' });
    await spy.expect((m) => m.body === 'seen');
    await spy.expectNone((m) => m.body === 'other', { waitMs: 100 });
    fake.dropSubscriptions();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await assert.rejects(
      spy.expectNone((m) => m.body === 'other', { waitMs: 100 }),
      /AMQP 1\.0 spy on "audit" closed at \d{4}-\d\d-\d\dT[\d:.]+Z \(link closed/,
    );
    await assert.rejects(
      spy.expect((m) => m.body === 'other', { timeoutMs: 200 }),
      /closed at /,
    );
    assert.equal((await spy.expect((m) => m.body === 'seen')).body, 'seen', 'what it saw before is still true');
  });

  it('a spy whose connection is lost fails an expectNone that was already waiting', async () => {
    const lonely = await connect();
    const spy = await lonely.spy('audit');
    setTimeout(() => {
      for (const connection of fake.connections) connection.close();
    }, 100);
    await assert.rejects(
      spy.expectNone(() => true, { waitMs: 3000 }),
      /closed at .*\(connection (closed|lost)/,
    );
  });

  it('a spy that holds its limit of messages says "buffer full" instead of dropping silently', async () => {
    const broker = await connect();
    const publisher = await connect();
    const spy = await broker.spy('audit', { bufferLimit: 3 });
    for (const n of [1, 2, 3, 4, 5]) await publisher.send('audit', `m${n}`, { routing: 'multicast' });
    assert.equal((await spy.expect((m) => m.body === 'm2')).body, 'm2', 'a message it holds is still found');
    await assert.rejects(
      spy.expect((m) => m.body === 'm5', { timeoutMs: 300 }),
      /buffer full/,
    );
    await assert.rejects(
      spy.expectNone((m) => m.body === 'm5', { waitMs: 100 }),
      /buffer full/,
    );
    assert.equal(spy.messages.length, 3);
  });

  it('is guarded as <dependency>:spy', async () => {
    const broker = await connect((operation) => {
      throw new WriteRefused('staging', `jms:${operation}`);
    });
    await assert.rejects(broker.spy('audit'), /jms:spy/);
  });
});

describe('Amqp10Broker.send feeds a queue the service reads', () => {
  it('delivers with a message id the caller can name, JSON for objects, and the properties', async () => {
    const broker = await connect();
    const sent = await broker.send('orders.out', { n: 1 }, { properties: { tenant: 'shop' }, messageId: 'fixed-1' });
    assert.equal(sent.messageId, 'fixed-1');
    const generated = await broker.send('orders.out', 'plain text');
    assert.match(generated.messageId, /^vgate-/);
    assert.deepEqual(fake.queue('orders.out'), [
      { id: 'fixed-1', body: '{"n":1}', props: { tenant: 'shop' } },
      { id: generated.messageId, body: 'plain text', props: {} },
    ]);
  });

  it('is refused by the write guard as <dependency>:send before anything leaves', async () => {
    const broker = await connect((operation) => {
      throw new WriteRefused('staging', `jms:${operation}`);
    });
    await assert.rejects(broker.send('orders.out', 'x'), /jms:send/);
    assert.equal(fake.queue('orders.out').length, 0);
  });
});

describe('Amqp10Broker.connect', () => {
  it('refuses a URL that is not amqp, and an unreachable broker names the address but never the password', async () => {
    await assert.rejects(Amqp10Broker.connect('http://127.0.0.1:5672'), /must use amqp:\/\/ or amqps:\/\//);
    await assert.rejects(Amqp10Broker.connect('not a url'), /not a valid URL/);
    await assert.rejects(
      Amqp10Broker.connect('amqp://app:s3cr3t%2Fpw@127.0.0.1:1', undefined, { connectTimeoutMs: 2000 }),
      (error: Error) => {
        assert.match(error.message, /AMQP 1\.0 connect 127\.0\.0\.1:1 failed/);
        assert.doesNotMatch(error.message, /s3cr3t/);
        return true;
      },
    );
  });
});
