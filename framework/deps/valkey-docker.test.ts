/**
 * The valkey kind (and the redis kind, for the streams helper) on the real images, with the streams helper and the
 * cache helper on a `valkey://` URL. Skipped unless VGATE_DOCKER_TESTS=1; the containers (m7kv-valkey, m7kv-redis,
 * m7kv-idle) are removed in `finally`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClient } from 'redis';
import { redis } from '../env/catalog/redis.ts';
import { valkey } from '../env/catalog/valkey.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { normalizeRedisUrl, RedisCache } from './redis.ts';
import { RedisStreams } from './streams.ts';
import { docker, healthRefusesIdleContainer, RUN_DOCKER, startKind, type StartedKind } from './kv-docker-support.ts';

/** The service: a plain client with a consumer group on the stream, as an order-fulfilment service would have. */
async function exerciseStreams(url: string): Promise<void> {
  const service = createClient({ url: normalizeRedisUrl(url) }); // the service's own client speaks redis://
  service.on('error', () => undefined);
  await service.connect();
  const streams = await RedisStreams.connect(url);
  const stream = 'shop.orders';
  try {
    await service.flushAll();
    // The service's consumer group exists before the test acts; an older entry is already on the stream.
    await service.xGroupCreate(stream, 'fulfilment', '$', { MKSTREAM: true });
    await service.xAdd(stream, '*', { orderId: 'o-old', status: 'paid' });

    // spy BEFORE acting: the old entry is not seen, the new ones are.
    const spy = await streams.spy(stream);
    const second = await streams.spy(stream);
    await service.xAdd(stream, '*', { orderId: 'o-1', status: 'paid', amount: '125000.50' });
    const hit = await spy.expect({ orderId: 'o-1' }, { timeoutMs: 5_000 });
    assert.equal(hit.fields.amount, '125000.50', 'a decimal stays text');
    await assert.rejects(spy.expect({ orderId: 'o-old' }, { timeoutMs: 300 }), /No stream entry on shop\.orders/);
    await spy.expectNone({ orderId: 'o-2' }, { waitMs: 300 });
    await assert.rejects(spy.expectNone({ orderId: 'o-1' }, { waitMs: 300 }), /Expected no stream entry/);
    // A predicate works too, and an empty match is refused instead of matching everything.
    await spy.expect((entry) => entry.fields.status === 'paid', { timeoutMs: 1_000 });
    await assert.rejects(spy.expect({}), /empty match/);

    // Parallel workers: a spy started later sees only what came after its own start.
    const late = await streams.spy(stream);
    await service.xAdd(stream, '*', { orderId: 'o-2', status: 'refunded' });
    await late.expect({ orderId: 'o-2' }, { timeoutMs: 5_000 });
    await late.expectNone({ orderId: 'o-1' }, { waitMs: 300 });
    await second.expect({ orderId: 'o-2' }, { timeoutMs: 5_000 });
    await second.expect({ orderId: 'o-1' }, { timeoutMs: 5_000 });

    // Nothing was consumed, acknowledged or deleted: the service's group still receives every entry after the test read
    // them all, none is pending before the service reads, and the stream still has all three.
    assert.equal(await service.xLen(stream), 3);
    const before = await service.xInfoGroups(stream);
    assert.equal(before[0].pending, 0, 'the helper acknowledged or read through the group');
    assert.equal(before[0].consumers, 0, 'the helper joined the consumer group');
    const delivered = (await service.xReadGroup(
      'fulfilment',
      'worker-1',
      { key: stream, id: '>' },
      { COUNT: 10 },
    )) as unknown as Array<{ messages: Array<{ message: Record<string, string> }> }> | null;
    const ids = (delivered?.[0]?.messages ?? []).map((m) => m.message.orderId);
    assert.deepEqual(ids, ['o-old', 'o-1', 'o-2'], 'the group sees every entry, in order');
    assert.equal((await service.xInfoGroups(stream))[0].pending, 3);

    // A service that adds, handles and deletes an entry at once (XDEL, or MAXLEN trimming) is still seen: the spy waits
    // in XREAD BLOCK on the server instead of polling, so the entry is delivered the moment it is added.
    const fast = await streams.spy('shop.fast');
    await new Promise((resolve) => setTimeout(resolve, 200));
    await service.xAdd('shop.fast', '5000000000000-1', { orderId: 'o-fast' });
    await service.xDel('shop.fast', '5000000000000-1');
    assert.equal(await service.xLen('shop.fast'), 0, 'the entry is gone from the stream');
    assert.equal((await fast.expect({ orderId: 'o-fast' }, { timeoutMs: 5_000 })).id, '5000000000000-1');
    await assert.rejects(fast.expectNone({ orderId: 'o-fast' }, { waitMs: 100 }), /Expected no stream entry/);
    fast.stop();

    // The helper feeds the service: add is a write, so a guarded environment refuses it unless allowWrites lists it.
    const added = await streams.add(stream, { orderId: 'o-3', status: 'paid' });
    assert.match(added, /^\d+-\d+$/);
    assert.equal((await service.xRange(stream, added, added))?.[0]?.message?.orderId, 'o-3');
    const guarded = await RedisStreams.connect(
      url,
      guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'orders-cache'),
    );
    try {
      await assert.rejects(guarded.add(stream, { orderId: 'o-4' }), WriteRefused);
      assert.equal(await service.xLen(stream), 4, 'the refused write did not reach the stream');
      await guarded.spy(stream); // reading is allowed
    } finally {
      await guarded.close();
    }
  } finally {
    await streams.close();
    await service.quit();
  }
}

describe('valkey on the real image', { skip: !RUN_DOCKER }, () => {
  it('starts with its own definition, serves the cache and streams helpers through valkey:// URLs, and never steals entries', async () => {
    let started: StartedKind | undefined;
    try {
      started = await startKind(valkey, 'm7kv-valkey');
      const { url } = valkey.exports(started.external, started.ctx);
      const info = docker('exec', 'm7kv-valkey', 'valkey-cli', 'INFO', 'server').stdout;
      console.log(
        `valkey: ${info.match(/valkey_version:(\S+)/)?.[1]} healthy after ${started.healthyAfterMs} ms, memory ${started.memory}`,
      );
      assert.equal(
        docker('exec', 'm7kv-valkey', 'valkey-cli', 'CONFIG', 'GET', 'maxmemory').stdout.split('\n')[1],
        '134217728',
      );
      assert.equal(docker('exec', 'm7kv-valkey', 'valkey-cli', 'CONFIG', 'GET', 'save').stdout.split('\n')[1], '');

      // The cache helper takes the valkey:// spelling of the same URL.
      const service = createClient({ url });
      service.on('error', () => undefined);
      await service.connect();
      await service.set('shop:price:sku-1', JSON.stringify({ amount: '125000.50' }), { EX: 60 });
      const cache = await RedisCache.connect(url.replace(/^redis:/, 'valkey:'));
      try {
        const entry = await cache.get('shop:price:sku-1');
        assert.deepEqual(entry?.value, { amount: '125000.50' });
        assert.ok(entry && entry.ttlSeconds > 0 && entry.ttlSeconds <= 60);
        assert.equal(await cache.exists('shop:price:sku-2'), false);
      } finally {
        await cache.close();
        await service.quit();
      }

      await exerciseStreams(url.replace(/^redis:/, 'valkey:'));
    } finally {
      started?.stop();
    }
  });

  it('the streams helper behaves the same on the redis kind', async () => {
    let started: StartedKind | undefined;
    try {
      started = await startKind(redis, 'm7kv-redis');
      await exerciseStreams(redis.exports(started.external, started.ctx).url);
    } finally {
      started?.stop();
    }
  });

  it('the health check is not satisfied by a container that is not running the server', () => {
    assert.equal(healthRefusesIdleContainer(valkey, 'm7kv-idle'), true);
  });
});
