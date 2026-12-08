/**
 * Amqp10Broker against the real brokers, each started through its own kind (activemq-artemis, activemq-classic). Skipped
 * unless VGATE_DOCKER_TESTS=1; the containers (m7msg-artemis, m7msg-classic) are removed in `after`, one at a time.
 *
 * A second plain client acts as the service (rhea; a STOMP socket for the protocol that differs), then the helper
 * proves it sees it, that expectNone holds, that the service's own subscriber still receives every message, and that
 * removal takes exactly the matched message.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import rhea from 'rhea';
import type { Connection, EventContext } from 'rhea';
import { activemqArtemis } from '../env/catalog/activemq-artemis.ts';
import { activemqClassic } from '../env/catalog/activemq-classic.ts';
import type { DependencyKind } from '../env/catalog/types.ts';
import { WriteRefused } from '../http/write-guard.ts';
import { Amqp10Broker } from './amqp10.ts';
import { RUN_DOCKER, startKind, type RunningKind } from './kind-container.ts';

/** One STOMP SEND with a receipt, as a service speaking STOMP would write. */
async function stompSend(
  port: number,
  login: { user: string; password: string },
  destination: string,
  headers: Record<string, string>,
  text: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let buffer = '';
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const end = buffer.indexOf('\0');
        if (end < 0) return;
        const command = buffer.slice(0, end).replace(/^\n+/, '').split('\n')[0];
        buffer = buffer.slice(end + 1);
        if (command === 'CONNECTED') {
          const lines = Object.entries({ destination, receipt: 'r1', 'content-type': 'text/plain', ...headers });
          socket.write(`SEND\n${lines.map(([k, v]) => `${k}:${v}`).join('\n')}\n\n${text}\0`);
        } else if (command === 'RECEIPT') {
          socket.write('DISCONNECT\n\n\0');
          socket.end();
          resolve();
        } else reject(new Error(`STOMP ${command}`));
      }
    });
    socket.on('connect', () =>
      socket.write(`CONNECT\naccept-version:1.2\nhost:x\nlogin:${login.user}\npasscode:${login.password}\n\n\0`),
    );
  });
}

/** A plain AMQP 1.0 client, the way the service under test would hold one: a subscriber, a publisher, a consumer. */
function plainClient(url: string): { connection: Connection; close(): void } {
  const parsed = new URL(url);
  const connection = rhea.create_container().connect({
    host: parsed.hostname,
    port: Number(parsed.port),
    username: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    reconnect: false,
  });
  connection.on('error', () => undefined);
  return { connection, close: () => connection.close() };
}

async function publish(
  client: { connection: Connection },
  target: { address: string; capabilities: string[] },
  messages: Array<{ id?: string; body: string; props?: Record<string, unknown> }>,
): Promise<void> {
  const sender = client.connection.open_sender({ target });
  await new Promise<void>((resolve, reject) => {
    let left = messages.length;
    sender.on('sendable', () => {
      for (const m of messages.splice(0))
        sender.send({
          ...(m.id !== undefined ? { message_id: m.id } : {}),
          body: m.body,
          application_properties: m.props ?? {},
        });
    });
    sender.on('accepted', () => (--left === 0 ? resolve() : undefined));
    sender.on('rejected', () => reject(new Error('rejected')));
    sender.on('sender_error', () => reject(new Error('sender_error')));
  });
  sender.close();
}

interface Flavour {
  kind: DependencyKind;
  container: string;
  /** Which Jolokia layout the helper asks whether a queue exists. */
  management: 'artemis' | 'classic';
  options: Record<string, unknown>;
  /** How a plain client addresses a topic and a queue. */
  topic(name: string): { address: string; capabilities: string[] };
  queue(name: string): { address: string; capabilities: string[] };
  stomp: { port: string; queue(name: string): string; headers: Record<string, string> };
  /** Does the broker give a message written over STOMP an AMQP message id? */
  stompMessagesHaveIds: boolean;
}

const FLAVOURS: Flavour[] = [
  {
    kind: activemqArtemis,
    container: 'm7msg-artemis',
    management: 'artemis',
    options: { addresses: ['audit'], queues: ['orders.in', 'orders.out'] },
    topic: (name) => ({ address: name, capabilities: ['topic'] }),
    queue: (name) => ({ address: name, capabilities: ['queue'] }),
    stomp: { port: 'stompPort', queue: (name) => name, headers: { 'destination-type': 'ANYCAST' } },
    stompMessagesHaveIds: false,
  },
  {
    kind: activemqClassic,
    container: 'm7msg-classic',
    management: 'classic',
    options: { queues: ['orders.in', 'orders.out'], topics: ['audit'] },
    topic: (name) => ({ address: `topic://${name}`, capabilities: ['topic'] }),
    queue: (name) => ({ address: `queue://${name}`, capabilities: ['queue'] }),
    stomp: { port: 'stompPort', queue: (name) => `/queue/${name}`, headers: {} },
    stompMessagesHaveIds: true,
  },
];

for (const flavour of FLAVOURS) {
  describe(`${flavour.kind.kind} on the real image`, { skip: !RUN_DOCKER }, () => {
    let run: RunningKind;
    const opened: Array<() => Promise<void> | void> = [];

    before(async () => {
      run = await startKind(flavour.kind, flavour.container, flavour.options);
      // Reported in the run's output: the measured time to a healthy, set-up broker.
      console.log(
        `${flavour.kind.kind}: healthy in ${run.healthySeconds.toFixed(1)} s, setup ${run.setupSeconds.toFixed(1)} s`,
      );
    });
    after(async () => {
      for (const close of opened.reverse()) await close();
      run?.stop();
    });

    const helper = async (guard?: (operation: string) => void) => {
      const broker = await Amqp10Broker.connect(run.exports.url, guard, {
        management: { flavor: flavour.management, url: run.exports.managementUrl },
      });
      opened.push(() => broker.close());
      return broker;
    };
    const client = () => {
      const c = plainClient(run.exports.url);
      opened.push(() => c.close());
      return c;
    };
    const queueMessages = async (name: string) => (await (await helper()).browse(name)).messages;

    it('is healthy by its own health check and exports a URL the helper connects to', async () => {
      assert.match(run.exports.url, /^amqp:\/\/app:[^@]+@127\.0\.0\.1:\d+$/);
      assert.equal(run.internalExports.host, flavour.container);
      const broker = await helper();
      assert.ok(broker.product, 'the broker names its product in the AMQP open frame');
    });

    it('a queue or topic that does not exist is refused, and attaching to check would have created it: it is not', async () => {
      const broker = await helper();
      // Twice: had the first look attached, the broker would have created the queue and the second would find it.
      for (let i = 0; i < 2; i++) {
        await assert.rejects(broker.browse('ordres.in'), /queue "ordres\.in" does not exist on the broker/);
        await assert.rejects(
          broker.expectNone('ordres.in', () => true, { waitMs: 200 }),
          /does not exist/,
        );
        await assert.rejects(broker.spy('adit'), /topic "adit" does not exist on the broker/);
      }
      // A queue that exists passes the same look, and one that is declared but empty proves absence for real.
      await broker.expectNone('orders.out', () => true, { waitMs: 300 });
      assert.equal((await broker.browse('orders.out')).complete, true, 'the broker confirmed the end of the queue');
      // Without a management endpoint the helper refuses to attach blind.
      const blind = await Amqp10Broker.connect(run.exports.url);
      opened.push(() => blind.close());
      await assert.rejects(blind.browse('orders.out'), /without a management endpoint/);
    });

    it('spy sees what the service publishes to a topic, and the service subscriber still receives every message', async () => {
      const broker = await helper();
      const service = client();
      const received: string[] = [];
      const subscriber = service.connection.open_receiver({ source: flavour.topic('audit') });
      subscriber.on('message', (ctx: EventContext) =>
        received.push(String((ctx.message as { body?: unknown } | undefined)?.body)),
      );
      await new Promise((resolve) => subscriber.once('receiver_open', resolve));
      const spy = await broker.spy('audit');
      await publish(client(), flavour.topic('audit'), [
        { id: 'a1', body: '{"event":"created"}', props: { source: 'svc' } },
        { id: 'a2', body: '{"event":"paid"}' },
      ]);
      const created = await spy.expect((m) => (m.value as { event?: string }).event === 'created');
      assert.deepEqual(created.properties, { source: 'svc' });
      await spy.expect((m) => (m.value as { event?: string }).event === 'paid');
      await spy.expectNone((m) => (m.value as { event?: string }).event === 'refunded', { waitMs: 1000 });
      for (let i = 0; i < 50 && received.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(received, ['{"event":"created"}', '{"event":"paid"}'], 'nothing was stolen from the subscriber');
      await spy.stop();
      // After the spy detached, a broker without its subscription still serves the service.
      await publish(client(), flavour.topic('audit'), [{ id: 'a3', body: 'after' }]);
      for (let i = 0; i < 50 && received.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(received[2], 'after');
    });

    it('browses a queue the service writes without consuming, and removes exactly the matched message', async () => {
      const broker = await helper();
      await publish(client(), flavour.queue('orders.in'), [
        { id: 'o-1', body: '{"n":1}', props: { k: 'a' } },
        { id: 'o-2', body: '{"n":2}', props: { k: 'b' } },
        { id: 'o-3', body: '{"n":3}', props: { k: 'c' } },
      ]);
      for (let i = 0; i < 3; i++) assert.equal((await broker.browse('orders.in')).messages.length, 3);
      await broker.expectNone('orders.in', (m) => m.body === '{"n":9}', { waitMs: 500 });
      assert.equal((await broker.browse('orders.in')).messages.length, 3, 'looking consumed nothing');
      const got = await broker.expect('orders.in', (m) => (m.value as { n?: number }).n === 2);
      assert.equal(got.messageId, 'o-2');
      assert.deepEqual(got.properties, { k: 'b' });
      assert.deepEqual(
        (await broker.browse('orders.in')).messages.map((m) => m.messageId),
        ['o-1', 'o-3'],
      );
      await assert.rejects(
        broker.expectNone('orders.in', (m) => m.messageId === 'o-1', { waitMs: 300 }),
        /Expected no AMQP 1\.0 message on queue "orders\.in"/,
      );
      // Two parallel workers on one queue each take their own message and leave the rest.
      const other = await helper();
      await publish(client(), flavour.queue('orders.in'), [
        { id: 'w-1', body: 'worker one' },
        { id: 'w-2', body: 'worker two' },
      ]);
      const [one, two] = await Promise.all([
        broker.expect('orders.in', (m) => m.body === 'worker one'),
        other.expect('orders.in', (m) => m.body === 'worker two'),
      ]);
      assert.deepEqual([one.messageId, two.messageId], ['w-1', 'w-2']);
      assert.deepEqual(
        (await broker.browse('orders.in')).messages.map((m) => m.messageId),
        ['o-1', 'o-3'],
      );
      // A match that never comes consumes nothing and names what it waited for.
      await assert.rejects(
        broker.expect('orders.in', (m) => m.body === 'never', { timeoutMs: 1500 }),
        /No matching AMQP 1\.0 message on queue "orders\.in" after 1500 ms \(2 other\(s\)/,
      );
      assert.equal((await broker.browse('orders.in')).messages.length, 2);
      // Clear the queue for the next test, through the helper itself.
      await broker.expect('orders.in', (m) => m.messageId === 'o-1');
      await broker.expect('orders.in', (m) => m.messageId === 'o-3');
    });

    it('a message written over STOMP: removed by its id where the broker gives one, else only by a property it carries', async () => {
      const broker = await helper();
      const login = { user: 'app', password: run.exports.password };
      const port = Number(run.exports[flavour.stomp.port]);
      for (const n of [1, 2])
        await stompSend(
          port,
          login,
          flavour.stomp.queue('orders.in'),
          { ...flavour.stomp.headers, orderId: `s-${n}` },
          `stomp body ${n}`,
        );
      const browsed = (await broker.browse('orders.in')).messages;
      assert.deepEqual(browsed.map((m) => m.body).sort(), ['stomp body 1', 'stomp body 2']);
      assert.equal(
        browsed.every((m) => m.messageId !== undefined),
        flavour.stompMessagesHaveIds,
      );
      assert.equal(
        browsed[0].properties.orderId !== undefined,
        true,
        'a STOMP header arrives as an application property',
      );
      if (!flavour.stompMessagesHaveIds) {
        await assert.rejects(
          broker.expect('orders.in', (m) => m.body === 'stomp body 2'),
          /no AMQP message id.*by: "<application property>".*Nothing was consumed/,
        );
        assert.equal((await broker.browse('orders.in')).messages.length, 2, 'the refusal consumed nothing');
      }
      const got = await broker.expect('orders.in', (m) => m.body === 'stomp body 2', { by: 'orderId' });
      assert.equal(got.properties.orderId, 's-2');
      assert.deepEqual(
        (await broker.browse('orders.in')).messages.map((m) => m.body),
        ['stomp body 1'],
      );
      await broker.expect('orders.in', (m) => m.body === 'stomp body 1', { by: 'orderId' });
      assert.deepEqual((await broker.browse('orders.in')).messages, []);
    });

    it('feeds a queue the service itself consumes: the service gets the message, the helper never consumes', async () => {
      const broker = await helper();
      const service = client();
      const delivered: string[] = [];
      const consumer = service.connection.open_receiver({ source: flavour.queue('orders.out') });
      consumer.on('message', (ctx: EventContext) =>
        delivered.push(String((ctx.message as { body?: unknown } | undefined)?.body)),
      );
      await new Promise((resolve) => consumer.once('receiver_open', resolve));
      const sent = await broker.send('orders.out', { feed: 1 }, { properties: { tenant: 'shop' } });
      assert.match(sent.messageId, /^vgate-/);
      for (let i = 0; i < 50 && delivered.length < 1; i++) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(delivered, ['{"feed":1}']);
    });

    it('write guard: remove, spy and send are refused as <dependency>:<operation>, and nothing is consumed or sent', async () => {
      await publish(client(), flavour.queue('orders.in'), [{ id: 'g-1', body: 'guarded' }]);
      const refuse = (operation: string) => {
        throw new WriteRefused('staging', `jms:${operation}`);
      };
      const guarded = await helper(refuse);
      await assert.rejects(
        guarded.expect('orders.in', () => true),
        /jms:remove/,
      );
      await assert.rejects(guarded.spy('audit'), /jms:spy/);
      await assert.rejects(guarded.send('orders.out', 'x'), /jms:send/);
      assert.deepEqual(
        (await queueMessages('orders.in')).map((m) => m.messageId),
        ['g-1'],
      );
      assert.deepEqual((await guarded.browse('orders.in')).messages.length, 1, 'browsing needs no permission');
      await (await helper()).expect('orders.in', (m) => m.messageId === 'g-1');
    });
  });
}
