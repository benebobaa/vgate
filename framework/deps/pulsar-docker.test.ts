/**
 * PulsarTopics against the real broker, started through the pulsar kind. Skipped unless VGATE_DOCKER_TESTS=1; the
 * container (m7msg-pulsar) is removed in `after`.
 *
 * A plain WebSocket producer and a durable consumer (the service's own subscription, `billing`) act as the service. The
 * helper's reader must see every message without taking any from that subscription.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { pulsar } from '../env/catalog/pulsar.ts';
import { WriteRefused } from '../http/write-guard.ts';
import { RUN_DOCKER, startKind, type RunningKind } from './kind-container.ts';
import { PulsarTopics } from './pulsar.ts';

const TOPIC = 'persistent/public/default/orders.events';

/** The service's side: a plain producer. Returns when the broker acknowledged every message. */
async function produce(
  wsUrl: string,
  topic: string,
  messages: Array<{ text: string; properties?: object }>,
): Promise<void> {
  const socket = new WebSocket(`${wsUrl}/ws/v2/producer/${topic}`);
  // At most WINDOW messages unacknowledged: the proxy's producer queue holds about 1000 pending sends, and a burst
  // written all at once overflows it on a slow runner ("Producer send queue is full").
  const WINDOW = 200;
  await new Promise<void>((resolve, reject) => {
    let sent = 0;
    let acked = 0;
    const sendUpTo = () => {
      while (sent < messages.length && sent - acked < WINDOW) {
        const m = messages[sent];
        socket.send(
          JSON.stringify({
            payload: Buffer.from(m.text).toString('base64'),
            properties: m.properties ?? {},
            context: String(sent),
          }),
        );
        sent += 1;
      }
    };
    socket.addEventListener('error', () => reject(new Error('producer socket error')));
    socket.addEventListener('open', sendUpTo);
    socket.addEventListener('message', (event) => {
      const frame = JSON.parse(String(event.data)) as { result: string; errorMsg?: string };
      if (frame.result !== 'ok') return reject(new Error(frame.errorMsg ?? frame.result));
      if (++acked === messages.length) resolve();
      else sendUpTo();
    });
  });
  socket.close();
}

/** The service's own durable subscription: receives and acknowledges, as its consumer would. */
async function subscribe(
  wsUrl: string,
  topic: string,
  subscription: string,
): Promise<{ received: string[]; close(): void }> {
  const socket = new WebSocket(`${wsUrl}/ws/v2/consumer/${topic}/${subscription}`);
  const received: string[] = [];
  socket.addEventListener('message', (event) => {
    const frame = JSON.parse(String(event.data)) as { messageId?: string; payload?: string };
    if (!frame.messageId) return;
    received.push(Buffer.from(frame.payload ?? '', 'base64').toString());
    socket.send(JSON.stringify({ messageId: frame.messageId }));
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve());
    socket.addEventListener('error', () => reject(new Error('consumer socket error')));
  });
  return { received, close: () => socket.close() };
}

const until = async (what: string, ms: number, probe: () => boolean) => {
  for (let waited = 0; !probe(); waited += 100) {
    if (waited >= ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

describe('pulsar on the real image', { skip: !RUN_DOCKER }, () => {
  let run: RunningKind;
  let wsUrl = '';
  let httpUrl = '';
  const closers: Array<() => Promise<void> | void> = [];

  before(async () => {
    run = await startKind(pulsar, 'm7msg-pulsar', { topics: ['orders.events', 'persistent://shop/retail/audit'] });
    wsUrl = run.exports.wsUrl;
    httpUrl = run.exports.httpUrl;
    console.log(`pulsar: healthy in ${run.healthySeconds.toFixed(1)} s, setup ${run.setupSeconds.toFixed(1)} s`);
  });
  after(async () => {
    for (const close of closers.reverse()) await close();
    run?.stop();
  });

  const helper = (guard?: (operation: string) => void) => {
    const topics = new PulsarTopics({ httpUrl, wsUrl }, guard);
    closers.push(() => topics.close());
    return topics;
  };
  const stats = async (topic: string) =>
    (await fetch(`${httpUrl}/admin/v2/${topic}/stats`).then((r) => r.json())) as {
      msgInCounter: number;
      subscriptions: Record<string, { msgBacklog: number }>;
    };

  it('creates the declared topics, the tenant and the namespace of one outside public/default', async () => {
    const list = (await fetch(`${httpUrl}/admin/v2/persistent/shop/retail`).then((r) => r.json())) as string[];
    assert.deepEqual(list, ['persistent://shop/retail/audit']);
    assert.deepEqual(await helper().listTopics(), ['persistent://public/default/orders.events']);
  });

  it('a spy sees what the service publishes, and the service subscription still receives every message', async () => {
    const service = await subscribe(wsUrl, TOPIC, 'billing');
    closers.push(() => service.close());
    const spy = await helper().spy('orders.events');
    await produce(wsUrl, TOPIC, [
      { text: '{"orderId":"o-1"}', properties: { source: 'svc' } },
      { text: '{"orderId":"o-2"}' },
      { text: 'plain text' },
    ]);
    const first = await spy.expect((m) => (m.value as { orderId?: string })?.orderId === 'o-1');
    assert.deepEqual(first.value, { orderId: 'o-1' });
    assert.deepEqual(first.properties, { source: 'svc' });
    await spy.expect((m) => m.body === 'plain text');
    await spy.expectNone((m) => (m.value as { orderId?: string })?.orderId === 'o-9', { waitMs: 1000 });
    await until('the service subscription to receive all three', 10_000, () => service.received.length === 3);
    assert.deepEqual(service.received, ['{"orderId":"o-1"}', '{"orderId":"o-2"}', 'plain text']);
    const afterwards = await stats(TOPIC);
    assert.equal(afterwards.subscriptions.billing.msgBacklog, 0, 'the service subscription lost and kept nothing back');
    assert.deepEqual(
      Object.keys(afterwards.subscriptions).filter((name) => name !== 'billing'),
      [Object.keys(afterwards.subscriptions).find((name) => name.startsWith('reader-'))],
      'the spy is a reader, not a subscription',
    );
    await spy.stop();
  });

  it('does not see what was published before it opened', async () => {
    await produce(wsUrl, TOPIC, [{ text: 'old news' }]);
    const spy = await helper().spy('orders.events');
    await spy.expectNone(() => true, { waitMs: 800 });
    await spy.stop();
  });

  it('keeps up with a burst larger than its receive queue', async () => {
    const spy = await helper().spy('orders.events');
    const burst = Array.from({ length: 1500 }, (_, i) => ({ text: `burst-${i}` }));
    await produce(wsUrl, TOPIC, burst);
    await spy.expect((m) => m.body === 'burst-1499', { timeoutMs: 20_000 });
    assert.equal(spy.messages.filter((m) => m.body.startsWith('burst-')).length, 1500);
    await spy.stop();
  });

  it('send feeds the service: its subscription receives it; the write guard refuses it on a shared environment', async () => {
    const service = await subscribe(wsUrl, TOPIC, 'fulfilment');
    closers.push(() => service.close());
    const before = (await stats(TOPIC)).msgInCounter;
    const refuse = (operation: string) => {
      throw new WriteRefused('staging', `events:${operation}`);
    };
    await assert.rejects(helper(refuse).send('orders.events', 'refused'), /events:send/);
    assert.equal((await stats(TOPIC)).msgInCounter, before, 'a refused send published nothing');
    const sent = await helper().send('orders.events', { feed: 1 }, { tenant: 'shop' });
    assert.ok(sent.messageId);
    await until('the service to receive the fed message', 10_000, () => service.received.includes('{"feed":1}'));
    // A reader needs no permission: it holds no subscription and changes nothing.
    await (await helper(refuse).spy('orders.events')).stop();
  });

  it('a spy on a topic of another namespace, and on a topic that does not exist (refused)', async () => {
    const spy = await helper().spy('persistent://shop/retail/audit');
    await produce(wsUrl, 'persistent/shop/retail/audit', [{ text: 'audited' }]);
    await spy.expect((m) => m.body === 'audited');
    await spy.stop();
    await assert.rejects(helper().spy('ordres.events'), /does not exist/);
    assert.equal(
      (await fetch(`${httpUrl}/admin/v2/persistent/public/default`).then((r) => r.json() as Promise<string[]>)).some(
        (t) => t.endsWith('ordres.events'),
      ),
      false,
      'refusing did not create the topic',
    );
  });
});
