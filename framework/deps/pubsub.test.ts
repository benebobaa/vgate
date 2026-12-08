/**
 * PubSub against a fake Pub/Sub REST API on 127.0.0.1 that keeps the semantics that matter here: every subscription of a
 * topic gets its own copy of every message published after it was created, and a message stays with its subscription
 * until that subscription acknowledges it. The real emulator is in pubsub-docker.test.ts.
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { WriteRefused } from '../http/write-guard.ts';
import { PubSub } from './pubsub.ts';

interface Pending {
  ackId: string;
  message: Record<string, unknown>;
}

const topics = new Set<string>();
const subscriptions = new Map<string, { topic: string; queue: Pending[] }>();
const calls: string[] = [];
/** Every request body the fake received, by `<METHOD> <path>`. */
const bodies: Array<{ call: string; body: Record<string, unknown> }> = [];
/** The fake keeps a subscription's own settings, as sent. */
const created = new Map<string, Record<string, unknown>>();
let failDelete = false;
let hangPullMs = 0;
let seq = 0;
let server: Server;
let endpoint = '';

const readBody = async (req: IncomingMessage): Promise<string> => {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  return text;
};

before(async () => {
  server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      const path = new URL(req.url ?? '/', 'http://x').pathname.replace(/^\/v1\//, '');
      const raw = await readBody(req);
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      calls.push(`${method} ${path}`);
      bodies.push({ call: `${method} ${path}`, body });
      const reply = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      let m = /^projects\/([^/]+)\/topics\/([^/:]+)(?::(publish))?$/.exec(path);
      if (m) {
        const topic = decodeURIComponent(m[2]);
        if (m[3] === 'publish') {
          if (!topics.has(topic)) return reply(404, { error: { status: 'NOT_FOUND' } });
          const ids: string[] = [];
          for (const message of body.messages as Array<Record<string, unknown>>) {
            const messageId = String(++seq);
            ids.push(messageId);
            for (const sub of subscriptions.values())
              if (sub.topic === topic)
                sub.queue.push({ ackId: `ack-${messageId}`, message: { ...message, messageId, publishTime: 't' } });
          }
          return reply(200, { messageIds: ids });
        }
        if (method === 'PUT') {
          if (topics.has(topic)) return reply(409, {});
          topics.add(topic);
          return reply(200, {});
        }
      }
      m = /^projects\/([^/]+)\/subscriptions\/([^/:]+)(?::(pull|acknowledge))?$/.exec(path);
      if (m) {
        const name = decodeURIComponent(m[2]);
        const sub = subscriptions.get(name);
        if (method === 'PUT') {
          const topic = String(body.topic).split('/').pop() ?? '';
          if (!topics.has(topic)) return reply(404, { error: { message: 'Subscription topic does not exist' } });
          if (sub) return reply(409, {});
          subscriptions.set(name, { topic, queue: [] });
          created.set(name, body);
          return reply(200, {});
        }
        if (method === 'DELETE') {
          if (failDelete) return reply(500, { error: { message: 'backend unavailable' } });
          return subscriptions.delete(name) ? reply(200, {}) : reply(404, {});
        }
        if (!sub) return reply(404, {});
        if (m[3] === 'pull') {
          if (hangPullMs > 0) await new Promise((resolve) => setTimeout(resolve, hangPullMs));
          const wanted = Number(body.maxMessages ?? 100);
          return reply(
            200,
            sub.queue.length ? { receivedMessages: sub.queue.slice(0, wanted).map((p) => ({ ...p })) } : {},
          );
        }
        if (m[3] === 'acknowledge') {
          const acked = new Set(body.ackIds as string[]);
          sub.queue = sub.queue.filter((p) => !acked.has(p.ackId));
          return reply(200, {});
        }
      }
      if (/^projects\/[^/]+\/topics$/.test(path))
        return reply(200, { topics: [...topics].map((t) => ({ name: `projects/p/topics/${t}` })) });
      if (/^projects\/[^/]+\/subscriptions$/.test(path))
        return reply(200, {
          subscriptions: [...subscriptions.keys()].map((s) => ({ name: `projects/p/subscriptions/${s}` })),
        });
      return reply(400, { error: 'unsupported' });
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());
beforeEach(() => {
  topics.clear();
  subscriptions.clear();
  calls.length = 0;
  bodies.length = 0;
  created.clear();
  failDelete = false;
  hangPullMs = 0;
  topics.add('orders');
  subscriptions.set('billing', { topic: 'orders', queue: [] });
});

const refuse = (operation: string): never => {
  throw new WriteRefused('staging', `gcp:${operation}`);
};

describe('PubSub.spy', () => {
  it('gets its own copy: the service subscription keeps every message, whatever the spy pulls and acknowledges', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test' });
    const spy = await pubsub.spy('orders');
    await pubsub.publish('orders', { orderId: 'o-1' }, { source: 'svc' });
    await pubsub.publish('orders', { orderId: 'o-2' });
    const first = await spy.expect((m) => (m.value as { orderId: string }).orderId === 'o-1');
    assert.deepEqual(first.attributes, { source: 'svc' });
    assert.deepEqual(first.value, { orderId: 'o-1' });
    await spy.expect((m) => (m.value as { orderId: string }).orderId === 'o-2');
    assert.equal(subscriptions.get('billing')!.queue.length, 2, 'the service subscription still holds both');
    const mine = [...subscriptions.entries()].find(([name]) => name.startsWith('vgate-spy-'))!;
    assert.equal(mine[1].queue.length, 0, 'the spy acknowledged only what it pulled from its own subscription');
    assert.ok(
      calls.every((c) => !c.includes('subscriptions/billing')),
      'it never touched the service subscription',
    );
    await spy.stop();
    assert.deepEqual([...subscriptions.keys()], ['billing'], 'its subscription is deleted after the test');
  });

  it('expect finds the same message again (it is a log, not a queue), and expectNone holds then fails', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test' });
    const spy = await pubsub.spy('orders');
    await spy.expectNone(() => true, { waitMs: 200 });
    await pubsub.publish('orders', 'refund issued');
    const again = [
      await spy.expect((m) => m.body === 'refund issued'),
      await spy.expect((m) => m.body === 'refund issued'),
    ];
    assert.equal(again[0].messageId, again[1].messageId);
    await assert.rejects(
      spy.expectNone((m) => m.body === 'refund issued', { waitMs: 200 }),
      /Expected no Pub\/Sub message/,
    );
    await assert.rejects(
      spy.expect((m) => m.body === 'never', { timeoutMs: 300 }),
      /No matching Pub\/Sub message on topic "orders" \(subscription "vgate-spy-.*"\) after 300 ms \(1 other\(s\): refund issued\)/,
    );
    await spy.stop();
  });

  it('does not see what was published before it was created', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test' });
    await pubsub.publish('orders', 'before');
    const spy = await pubsub.spy('orders');
    await spy.expectNone(() => true, { waitMs: 200 });
    await spy.stop();
  });

  it('a topic that does not exist is an error, not a spy on nothing that would pass expectNone for ever', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test' });
    await assert.rejects(pubsub.spy('ordres'), /spy create subscription on "ordres": HTTP 404/);
  });

  it('close deletes every spy subscription a test left behind', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test' });
    await pubsub.spy('orders');
    await pubsub.spy('orders');
    assert.equal(subscriptions.size, 3);
    await pubsub.close();
    assert.deepEqual([...subscriptions.keys()], ['billing']);
  });

  it('creates its subscription with a one-day expiry, and pulls without returnImmediately', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test' });
    const spy = await pubsub.spy('orders');
    assert.deepEqual(created.get(spy.subscription)?.expirationPolicy, { ttl: '86400s' });
    await pubsub.publish('orders', 'x');
    await spy.expect((m) => m.body === 'x');
    await spy.expectNone((m) => m.body === 'y', { waitMs: 100 });
    const pulls = bodies.filter((b) => b.call.endsWith(':pull'));
    assert.ok(pulls.length >= 2);
    for (const pull of pulls) assert.equal('returnImmediately' in pull.body, false, JSON.stringify(pull.body));
    await spy.stop();
  });

  it('a pull the server holds on to is cut off by the spy, so expect still ends at its own deadline', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test' });
    const spy = await pubsub.spy('orders');
    hangPullMs = 3000;
    const started = Date.now();
    await assert.rejects(
      spy.expect((m) => m.body === 'never', { timeoutMs: 200 }),
      /No matching Pub\/Sub message/,
    );
    assert.ok(Date.now() - started < 2500, `took ${Date.now() - started} ms`);
    hangPullMs = 0;
    await spy.stop();
  });

  it('a spy leaves the registry only after its subscription is deleted: a failed delete is reported and close() retries it', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test' });
    const spy = await pubsub.spy('orders');
    failDelete = true;
    await assert.rejects(spy.stop(), /delete spy subscription .*HTTP 500/);
    await assert.rejects(pubsub.close(), /left 1 spy subscription\(s\) behind/);
    assert.equal(subscriptions.size, 2, 'the subscription is still there');
    failDelete = false;
    await pubsub.close();
    assert.deepEqual([...subscriptions.keys()], ['billing'], 'the second close deleted it');
    await pubsub.close();
  });

  it('a spy that holds its limit of messages says "buffer full" instead of dropping silently, and stops pulling', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test' });
    const spy = await pubsub.spy('orders', { bufferLimit: 3 });
    for (const n of [1, 2, 3, 4, 5]) await pubsub.publish('orders', `m${n}`);
    assert.equal((await spy.expect((m) => m.body === 'm2')).body, 'm2', 'a message it holds is still found');
    await assert.rejects(
      spy.expect((m) => m.body === 'm5', { timeoutMs: 300 }),
      /buffer full/,
    );
    await assert.rejects(
      spy.expectNone((m) => m.body === 'm5', { waitMs: 100 }),
      /buffer full/,
    );
    const mine = [...subscriptions.entries()].find(([name]) => name.startsWith('vgate-spy-'))!;
    assert.equal(mine[1].queue.length, 2, 'it never acknowledged what it had no room for');
    await spy.stop();
  });

  it('is guarded as <dependency>:spy, creating nothing', async () => {
    await assert.rejects(new PubSub({ endpoint, project: 'p' }, refuse).spy('orders'), /gcp:spy/);
    assert.deepEqual(calls, []);
  });
});

describe('PubSub publish and administration', () => {
  it('publishes base64 data with attributes, for an object as JSON', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test' });
    const { messageId } = await pubsub.publish('orders', { a: 1 }, { k: 'v' });
    assert.ok(messageId);
    const queued = subscriptions.get('billing')!.queue[0].message;
    assert.equal(Buffer.from(String(queued.data), 'base64').toString(), '{"a":1}');
    assert.deepEqual(queued.attributes, { k: 'v' });
  });

  it('publish, createTopic and createSubscription are refused by the guard before any request', async () => {
    const pubsub = new PubSub({ endpoint, project: 'p' }, refuse);
    await assert.rejects(pubsub.publish('orders', 'x'), /gcp:publish/);
    await assert.rejects(pubsub.createTopic('t'), /gcp:create-topic/);
    await assert.rejects(pubsub.createSubscription('s', 'orders'), /gcp:create-subscription/);
    assert.deepEqual(calls, []);
  });

  it('createTopic and createSubscription accept one that exists; listing is a read', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test' }, (operation) => {
      if (!operation.startsWith('create')) throw new Error('reads must not be guarded');
    });
    await pubsub.createTopic('orders');
    await pubsub.createTopic('refunds');
    await pubsub.createSubscription('billing', 'orders');
    assert.deepEqual(await pubsub.listTopics(), ['projects/p/topics/orders', 'projects/p/topics/refunds']);
    assert.deepEqual(await pubsub.listSubscriptions(), ['projects/p/subscriptions/billing']);
  });

  it('takes PUBSUB_EMULATOR_HOST style host:port or a URL, and refuses anything else', () => {
    assert.doesNotThrow(() => new PubSub({ endpoint: 'localhost:8085', project: 'p' }));
    assert.doesNotThrow(() => new PubSub({ endpoint: 'http://localhost:8085/', project: 'p' }));
    assert.throws(() => new PubSub({ endpoint: 'ftp://x', project: 'p' }), /must be http or https/);
    assert.throws(() => new PubSub({ endpoint: 'http://x', project: '' }), /project is required/);
  });

  it('a failed call names the status, never the token', async () => {
    const pubsub = new PubSub({ endpoint, project: 'shop-test', token: 'tok-s3cr3t' });
    await assert.rejects(pubsub.publish('nope', 'x'), (error: Error) => {
      assert.match(error.message, /Pub\/Sub publish to "nope": HTTP 404/);
      assert.doesNotMatch(error.message, /s3cr3t/);
      return true;
    });
  });
});
