/**
 * The nats kind and the Nats helper (core subjects and JetStream) on the real image. Skipped unless
 * VGATE_DOCKER_TESTS=1; the containers (m7kv-nats, m7kv-idle) are removed in `finally`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AckPolicy, jetstream, jetstreamManager, RetentionPolicy } from '@nats-io/jetstream';
import { connect } from '@nats-io/transport-node';
import { nats } from '../env/catalog/nats.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { docker, healthRefusesIdleContainer, RUN_DOCKER, startKind, type StartedKind } from './kv-docker-support.ts';
import { jsonNumber, Nats } from './nats.ts';

const STREAMS = [{ name: 'ORDERS', subjects: ['orders.>'] }];

describe('nats on the real image', { skip: !RUN_DOCKER }, () => {
  it('starts with JetStream and monitoring, creates the declared streams, and the helper observes without taking anything', async () => {
    let started: StartedKind | undefined;
    let helper: Nats | undefined;
    const service = { nc: undefined as Awaited<ReturnType<typeof connect>> | undefined };
    try {
      started = await startKind(nats, 'm7kv-nats', { streams: STREAMS });
      const { url, monitoringUrl } = nats.exports(started.external, started.ctx);
      const varz = (await (await fetch(`${monitoringUrl}/varz`)).json()) as { version: string; jetstream: object };
      console.log(`nats: ${varz.version} healthy after ${started.healthyAfterMs} ms, memory ${started.memory}`);
      assert.ok(varz.jetstream, 'JetStream is enabled');
      // /healthz?js-enabled-only=true is what the kind's health check calls; it answers 200 here.
      assert.equal((await fetch(`${monitoringUrl}/healthz?js-enabled-only=true`)).status, 200);

      // The service: a plain client with a durable pull consumer that acknowledges explicitly.
      const nc = await connect({ servers: url });
      service.nc = nc;
      const js = jetstream(nc);
      const jsm = await jetstreamManager(nc);
      // The kind's setup made the stream before anything connected: the service finds it at start.
      assert.deepEqual((await jsm.streams.info('ORDERS')).config.subjects, ['orders.>']);
      await jsm.consumers.add('ORDERS', { durable_name: 'fulfilment', ack_policy: AckPolicy.Explicit });
      await js.publish('orders.created', JSON.stringify({ orderId: 'o-old' }));

      helper = await Nats.connect(url, { streams: STREAMS });

      // Core NATS spy: subscribed before the service acts; a copy reaches the test, the service still gets its own.
      const serviceSeen: string[] = [];
      const serviceSub = nc.subscribe('orders.created', { callback: (_e, m) => void serviceSeen.push(m.string()) });
      const spy = await helper.spy('orders.created');
      const none = await helper.spy('orders.cancelled');
      const stream = await helper.stream('ORDERS');
      const other = await helper.stream('ORDERS', { filterSubject: 'orders.cancelled' });
      const ack1 = await js.publish('orders.created', '{"orderId":"o-1","amount":125000.50,"n":12345678901234567890}');
      const hit = await spy.expect({ orderId: 'o-1' }, { timeoutMs: 5_000 });
      assert.equal(hit.subject, 'orders.created');
      assert.deepEqual((hit.value as { amount: unknown }).amount, jsonNumber('125000.50'));
      assert.deepEqual(
        (hit.value as { n: unknown }).n,
        jsonNumber('12345678901234567890'),
        'a big integer stays exact',
      );
      // The number keeps its type: a decimal is matched by its written text, never as a string or a rounded float.
      await spy.expect({ amount: jsonNumber('125000.50') }, { timeoutMs: 1_000 });
      await spy.expectNone({ amount: '125000.50' }, { waitMs: 200 });
      await spy.expectNone({ amount: jsonNumber('125000.5') }, { waitMs: 200 });
      await assert.rejects(spy.expectNone({ amount: 125000.5 }), /not a safe integer.*jsonNumber\("125000\.5"\)/);
      await assert.rejects(
        spy.expect({ orderId: 'o-old' }, { timeoutMs: 300 }),
        /No NATS message on orders\.created matching/,
      );
      await spy.expectNone({ orderId: 'o-2' }, { waitMs: 300 });
      await assert.rejects(spy.expectNone({ orderId: 'o-1' }, { waitMs: 300 }), /Expected no NATS message/);
      await none.expectNone(undefined, { waitMs: 300 });
      await assert.rejects(spy.expect({}), /empty match/);
      await assert.rejects(spy.expect({ orderId: { nested: 1 } }), /must be a string, number, boolean, jsonNumber/);
      assert.deepEqual(serviceSeen.length, 1, 'the service subscriber received its own copy');

      // JetStream: read from the sequence recorded at stream() time, never earlier, without a durable of our own.
      const fromStream = await stream.expect({ orderId: 'o-1' }, { timeoutMs: 5_000 });
      assert.equal(fromStream.seq, ack1.seq);
      await assert.rejects(
        stream.expect({ orderId: 'o-old' }, { timeoutMs: 400 }),
        /No JetStream message on ORDERS from seq/,
      );
      await stream.expectNone({ orderId: 'o-2' }, { waitMs: 400 });
      await assert.rejects(stream.expectNone({ orderId: 'o-1' }, { waitMs: 400 }), /Expected no JetStream message/);
      await other.expectNone(undefined, { waitMs: 400 });
      const later = await helper.stream('ORDERS');
      await js.publish('orders.created', JSON.stringify({ orderId: 'o-2' }));
      await later.expect({ orderId: 'o-2' }, { timeoutMs: 5_000 });
      await later.expectNone({ orderId: 'o-1' }, { waitMs: 300 });

      // The service's durable consumer saw nothing taken: all three messages pending, none acked or in flight.
      const info = await (await js.consumers.get('ORDERS', 'fulfilment')).info(true);
      assert.equal(info.num_pending, 3);
      assert.equal(info.num_ack_pending, 0);
      assert.equal(info.delivered.stream_seq, 0);
      const names: string[] = [];
      for await (const c of jsm.consumers.list('ORDERS')) names.push(c.name);
      assert.deepEqual(names, ['fulfilment'], 'the helper left no consumer behind');
      const consumer = await js.consumers.get('ORDERS', 'fulfilment');
      const orderIds: string[] = [];
      for await (const m of await consumer.fetch({ max_messages: 10, expires: 1_500 })) {
        orderIds.push(m.json<{ orderId: string }>().orderId);
        m.ack();
      }
      assert.deepEqual(orderIds, ['o-old', 'o-1', 'o-2']);
      serviceSub.unsubscribe();

      // The helper feeds the service: publish (core) and publishJetStream (acknowledged by the server).
      const heard: string[] = [];
      nc.subscribe('orders.paid', { callback: (_e, m) => void heard.push(m.string()) });
      await nc.flush();
      await helper.publish('orders.paid', { orderId: 'o-3' }, { headers: { 'x-source': 'test' } });
      const acked = await helper.publishJetStream('orders.created', { orderId: 'o-4' });
      assert.equal(acked.stream, 'ORDERS');
      assert.ok(acked.seq > 0);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(heard, ['{"orderId":"o-3"}']);

      // Guarded environment: reading is allowed, publishing and stream creation are refused unless allowWrites lists them.
      const guarded = await Nats.connect(url, {
        guard: guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'events'),
      });
      try {
        await (await guarded.spy('orders.created')).expectNone(undefined, { waitMs: 100 });
        await guarded.stream('ORDERS');
        await assert.rejects(guarded.publish('orders.paid', 'x'), WriteRefused);
        await assert.rejects(guarded.publishJetStream('orders.created', 'x'), WriteRefused);
        await assert.rejects(guarded.ensureStreams([{ name: 'SHIPMENTS', subjects: ['shipments.>'] }]), WriteRefused);
        await assert.rejects(jsm.streams.info('SHIPMENTS'), /stream not found/i);
      } finally {
        await guarded.close();
      }
      // A stream that exists with other subjects than declared is refused, not silently used.
      await assert.rejects(
        helper.ensureStreams([{ name: 'ORDERS', subjects: ['orders.created'] }]),
        /ORDERS already exists with subjects \[orders\.>\], not the declared \[orders\.created\]/,
      );
      await helper.ensureStreams([{ name: 'ORDERS', subjects: ['orders.>'] }]);
      // A subject the server would refuse is caught before it can make a silent spy.
      await assert.rejects(helper.spy('orders..paid'), /empty token/);

      // A WorkQueue stream: the service's consumer takes the message, and the helper reads by sequence without
      // creating a consumer (a second consumer on the same subjects would be refused by the server).
      await jsm.streams.add({ name: 'JOBS', subjects: ['jobs.>'], retention: RetentionPolicy.Workqueue });
      await jsm.consumers.add('JOBS', { durable_name: 'worker', ack_policy: AckPolicy.Explicit });
      const jobs = await helper.stream('JOBS');
      await js.publish('jobs.resize', JSON.stringify({ jobId: 'j-1' }));
      await jobs.expect({ jobId: 'j-1' }, { timeoutMs: 5_000 });
      await jobs.expectNone({ jobId: 'j-2' }, { waitMs: 300 });
      const worker = await js.consumers.get('JOBS', 'worker');
      assert.equal((await worker.info(true)).num_pending, 1, 'the work item is still there for the service');
      for await (const m of await worker.fetch({ max_messages: 1, expires: 1_500 })) m.ack();
      // Taken and removed by the service: the sequence is gone, and the helper says nothing arrived instead of crashing.
      await jobs.expectNone({ jobId: 'j-1' }, { waitMs: 300 });

      // A missing stream is named, not silently treated as empty.
      await assert.rejects(helper.stream('NOPE'), /not found/i);
      assert.equal(
        docker('exec', 'm7kv-nats', 'sh', '-c', 'command -v nats || true').stdout.trim(),
        '',
        'no nats CLI in the image',
      );
    } finally {
      await helper?.close();
      await service.nc?.close().catch(() => undefined);
      started?.stop();
    }
  });

  it('the health check is not satisfied by a container that is not running nats-server', () => {
    assert.equal(healthRefusesIdleContainer(nats, 'm7kv-idle'), true);
  });
});
