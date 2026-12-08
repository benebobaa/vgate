/**
 * PubSub against the real Pub/Sub emulator, started through the pubsub kind. Skipped unless VGATE_DOCKER_TESTS=1; the
 * container (m7msg-pubsub) is removed in `after`.
 *
 * A plain REST client acts as the service (publishes, and pulls from its own subscription `billing`). The helper's spy
 * has a subscription of its own, so the service's keeps every message.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { pubsub } from '../env/catalog/pubsub.ts';
import { WriteRefused } from '../http/write-guard.ts';
import { RUN_DOCKER, startKind, type RunningKind } from './kind-container.ts';
import { PubSub } from './pubsub.ts';

describe('pubsub on the real image', { skip: !RUN_DOCKER }, () => {
  let run: RunningKind;
  let base = '';
  const project = 'shop-test';
  const closers: Array<() => Promise<void>> = [];

  before(async () => {
    run = await startKind(pubsub, 'm7msg-pubsub', {
      project,
      topics: ['orders'],
      subscriptions: [{ name: 'billing', topic: 'orders' }],
    });
    base = `${run.exports.url}/v1/projects/${project}`;
    console.log(`pubsub: healthy in ${run.healthySeconds.toFixed(1)} s, setup ${run.setupSeconds.toFixed(1)} s`);
  });
  after(async () => {
    for (const close of closers.reverse()) await close();
    run?.stop();
  });

  const helper = (guard?: (operation: string) => void) => {
    const client = new PubSub({ endpoint: run.exports.emulatorHost, project }, guard);
    closers.push(() => client.close());
    return client;
  };

  /** The service's side: plain REST, no helper. */
  const servicePublish = async (topic: string, text: string) => {
    const res = await fetch(`${base}/topics/${topic}:publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [{ data: Buffer.from(text).toString('base64'), attributes: { source: 'svc' } }],
      }),
    });
    assert.equal(res.status, 200);
  };
  const servicePull = async (subscription: string): Promise<string[]> => {
    const res = await fetch(`${base}/subscriptions/${subscription}:pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxMessages: 50, returnImmediately: true }),
    });
    const body = (await res.json()) as { receivedMessages?: Array<{ ackId: string; message: { data: string } }> };
    const received = body.receivedMessages ?? [];
    if (received.length > 0)
      await fetch(`${base}/subscriptions/${subscription}:acknowledge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ackIds: received.map((r) => r.ackId) }),
      });
    return received.map((r) => Buffer.from(r.message.data, 'base64').toString());
  };

  it('creates the declared topics and subscriptions', async () => {
    const client = helper();
    assert.deepEqual(await client.listTopics(), [`projects/${project}/topics/orders`]);
    assert.deepEqual(await client.listSubscriptions(), [`projects/${project}/subscriptions/billing`]);
    assert.equal(run.exports.emulatorHost, `127.0.0.1:${run.external.ports.main}`);
  });

  it('a spy sees what the service publishes, and the service subscription still receives every message', async () => {
    const client = helper();
    const spy = await client.spy('orders');
    await servicePublish('orders', '{"orderId":"o-1"}');
    await servicePublish('orders', 'plain text');
    const first = await spy.expect((m) => (m.value as { orderId?: string })?.orderId === 'o-1');
    assert.deepEqual(first.attributes, { source: 'svc' });
    await spy.expect((m) => m.body === 'plain text');
    await spy.expectNone((m) => m.body === 'refund issued', { waitMs: 1000 });
    assert.deepEqual(await servicePull('billing'), ['{"orderId":"o-1"}', 'plain text'], 'nothing was stolen');
    assert.ok((await client.listSubscriptions()).some((s) => s.includes('/vgate-spy-')));
    await spy.stop();
    assert.deepEqual(
      await client.listSubscriptions(),
      [`projects/${project}/subscriptions/billing`],
      'the spy subscription is gone',
    );
  });

  it('does not see what was published before the spy was created, and refuses a topic that does not exist', async () => {
    await servicePublish('orders', 'old news');
    const client = helper();
    const spy = await client.spy('orders');
    await spy.expectNone(() => true, { waitMs: 800 });
    await spy.stop();
    await assert.rejects(client.spy('ordres'), /HTTP 404/);
    assert.deepEqual(
      (await client.listSubscriptions()).filter((s) => s.includes('/vgate-spy-')),
      [],
      'a refused spy left no subscription',
    );
    await servicePull('billing');
  });

  it('publish feeds the service; the write guard refuses publish and spy on a shared environment', async () => {
    const refuse = (operation: string) => {
      throw new WriteRefused('staging', `gcp:${operation}`);
    };
    await assert.rejects(helper(refuse).publish('orders', 'refused'), /gcp:publish/);
    await assert.rejects(helper(refuse).spy('orders'), /gcp:spy/);
    assert.deepEqual(await servicePull('billing'), [], 'a refused publish sent nothing');
    const { messageId } = await helper().publish('orders', { feed: 1 }, { tenant: 'shop' });
    assert.ok(messageId);
    assert.deepEqual(await servicePull('billing'), ['{"feed":1}']);
  });

  it('close deletes the spy subscriptions a test forgot to stop', async () => {
    const client = new PubSub({ endpoint: run.exports.url, project });
    await client.spy('orders');
    await client.spy('orders');
    assert.equal((await client.listSubscriptions()).filter((s) => s.includes('/vgate-spy-')).length, 2);
    await client.close();
    assert.equal((await client.listSubscriptions()).filter((s) => s.includes('/vgate-spy-')).length, 0);
  });
});
