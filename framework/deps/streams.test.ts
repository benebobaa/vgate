import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';
import { kindOf } from '../env/catalog/index.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { parseCatalogDependency } from './catalog-config.ts';
import { parseDependencies } from './config.ts';
import { normalizeRedisUrl } from './redis.ts';
import { RedisStreams, type StreamClient, type StreamReader } from './streams.ts';

function valkeyCtx(options: Record<string, unknown> = {}): KindContext {
  return {
    name: 'cache',
    options,
    internal: { host: 'cache', ports: { main: 6379 } },
    external: { host: '127.0.0.1', ports: { main: 56379 } },
  };
}

/** In-memory Redis Stream stub that records every command called on it. */
function fakeStreamClient() {
  const streams = new Map<string, Array<{ id: string; message: Record<string, string> }>>();
  let seq = 0;
  const calls: string[] = [];
  const listeners = new Set<() => void>();
  const readers = { opened: 0, closed: 0, failNext: undefined as Error | undefined };

  const compareIds = (a: string, b: string): number => {
    const [am, as] = a.split('-').map(Number);
    const [bm, bs] = b.split('-').map(Number);
    return am !== bm ? am - bm : as - bs;
  };

  const client: StreamClient = {
    xRevRange(key, _start, _end, options) {
      calls.push(`XREVRANGE ${key}`);
      const list = [...(streams.get(key) ?? [])].reverse();
      return Promise.resolve(options?.COUNT ? list.slice(0, options.COUNT) : list);
    },
    xRange(key, start, _end, options) {
      calls.push(`XRANGE ${key} ${start}`);
      const exclusive = start.startsWith('(');
      const bound = exclusive ? start.slice(1) : start;
      const list = (streams.get(key) ?? []).filter((item) => {
        const cmp = compareIds(item.id, bound);
        return exclusive ? cmp > 0 : cmp >= 0;
      });
      return Promise.resolve(options?.COUNT ? list.slice(0, options.COUNT) : list);
    },
    xAdd(key, _id, message) {
      calls.push(`XADD ${key}`);
      seq += 1;
      const id = `1700000000000-${seq}`;
      const list = streams.get(key) ?? [];
      list.push({ id, message: { ...message } });
      streams.set(key, list);
      return Promise.resolve(id);
    },
    quit() {
      calls.push('QUIT');
      return Promise.resolve('OK');
    },
  };

  const append = (key: string, message: Record<string, string>) => {
    seq += 1;
    const id = `1700000000000-${seq}`;
    const list = streams.get(key) ?? [];
    list.push({ id, message: { ...message } });
    streams.set(key, list);
    for (const notify of [...listeners]) notify();
    return id;
  };

  /** XDEL / XACKDEL / MAXLEN trimming: the entry is gone from the stream. */
  const remove = (key: string, id: string) => {
    streams.set(
      key,
      (streams.get(key) ?? []).filter((item) => item.id !== id),
    );
  };

  /** A blocking plain XREAD on its own connection: answers at once when entries are stored, else when one arrives. */
  const openReader = (): Promise<StreamReader> => {
    readers.opened += 1;
    const reader: StreamReader = {
      xRead(key, id, { BLOCK, COUNT }) {
        calls.push(`XREAD ${key} ${id}`);
        if (readers.failNext) {
          const error = readers.failNext;
          readers.failNext = undefined;
          return Promise.reject(error);
        }
        const pick = () => (streams.get(key) ?? []).filter((item) => compareIds(item.id, id) > 0).slice(0, COUNT);
        const now = pick();
        if (now.length > 0) return Promise.resolve(now);
        return new Promise((resolve) => {
          const finish = (value: Array<{ id: string; message: Record<string, string> }>) => {
            listeners.delete(listener);
            clearTimeout(timer);
            resolve(value);
          };
          const listener = () => finish(pick());
          const timer = setTimeout(() => finish([]), BLOCK);
          listeners.add(listener);
        });
      },
      close() {
        readers.closed += 1;
        for (const notify of [...listeners]) notify();
      },
    };
    return Promise.resolve(reader);
  };

  return { client, calls, append, remove, openReader, readers };
}

describe('valkey catalog kind & config', () => {
  it('is registered with a pinned alpine image, exec health check, memory cap, and redis-compatible exports', () => {
    const kind = kindOf('valkey');
    assert.ok(kind);
    assert.match(kind.defaultImage, /^valkey\/valkey:\d+\.\d+\.\d+-alpine$/);
    assert.ok('exec' in kind.health);
    const ctx = valkeyCtx();
    assert.deepEqual(kind.exports(ctx.internal, ctx), { url: 'redis://cache:6379', host: 'cache', port: '6379' });
    assert.deepEqual(kind.exports(ctx.external, ctx), {
      url: 'redis://127.0.0.1:56379',
      host: '127.0.0.1',
      port: '56379',
    });
    assert.ok(kind.command!(ctx).includes('--maxmemory'));
    assert.throws(() => kind.exports(ctx.external, valkeyCtx({ bogus: 1 })), /takes no options/);
  });

  it('normalizes valkey:// and valkeys:// URLs for node-redis without leaking credentials on error', () => {
    assert.equal(normalizeRedisUrl('redis://127.0.0.1:6379'), 'redis://127.0.0.1:6379');
    assert.equal(normalizeRedisUrl('rediss://127.0.0.1:6379'), 'rediss://127.0.0.1:6379');
    assert.equal(normalizeRedisUrl('valkey://user:pass@127.0.0.1:6379/0'), 'redis://user:pass@127.0.0.1:6379/0');
    assert.equal(normalizeRedisUrl('valkeys://127.0.0.1:6379'), 'rediss://127.0.0.1:6379');
    assert.throws(() => normalizeRedisUrl('http://127.0.0.1:6379'), /redis, rediss, valkey or valkeys/);
    assert.throws(
      () => normalizeRedisUrl('not a url secret-pass-99'),
      (err: Error) => !err.message.includes('secret-pass-99'),
    );
  });

  it('parses valkey on the test side and refuses unknown fields or wrong schemes', () => {
    assert.deepEqual(parseCatalogDependency('valkey', { url: 'redis://127.0.0.1:6379' }, 'c'), {
      kind: 'valkey',
      url: 'redis://127.0.0.1:6379',
    });
    assert.deepEqual(parseCatalogDependency('valkey', { url: 'valkey://127.0.0.1:6379' }, 'c'), {
      kind: 'valkey',
      url: 'valkey://127.0.0.1:6379',
    });
    const parsed = parseDependencies({ cache: { kind: 'valkey', url: '{cache.url}' } }, '/svc', false);
    assert.equal(parsed.cache.kind, 'valkey');
    assert.throws(
      () => parseCatalogDependency('valkey', { url: 'http://x:6379' }, 'c'),
      /redis or rediss or valkey or valkeys URL/,
    );
    assert.throws(
      () => parseCatalogDependency('valkey', { url: 'redis://127.0.0.1:6379', extra: true }, 'c'),
      /unknown field/,
    );
  });
});

describe('RedisStreams helper', () => {
  it('spy records last id before acting, reads only newer entries via XRANGE, and isolates parallel workers', async () => {
    const fake = fakeStreamClient();
    const beforeId = fake.append('orders.events', { orderId: 'ord-before', status: 'paid' });
    const streams = RedisStreams.fromClient(fake.client, undefined, fake.openReader);

    const workerA = await streams.spy('orders.events');
    assert.equal(workerA.afterId, beforeId);

    // Worker B's event arrives first, then worker B starts its own spy, then worker A's event arrives.
    fake.append('orders.events', { orderId: 'ord-other', status: 'paid' });
    const workerB = await streams.spy('orders.events');
    setTimeout(() => fake.append('orders.events', { orderId: 'ord-a', status: 'shipped' }), 20);

    const hit = await workerA.expect({ orderId: 'ord-a', status: 'shipped' }, { timeoutMs: 500, pollMs: 10 });
    assert.equal(hit.fields.orderId, 'ord-a');

    // Pre-spy entries are never returned even when matched.
    await assert.rejects(
      workerA.expect({ orderId: 'ord-before' }, { timeoutMs: 60, pollMs: 10 }),
      /No stream entry on orders\.events after/,
    );
    // Worker B sees nothing for ord-other (arrived before workerB started) and passes expectNone for its own ID.
    await workerB.expectNone({ orderId: 'ord-other' }, { waitMs: 60, pollMs: 10 });
    await assert.rejects(
      workerB.expectNone({ orderId: 'ord-a' }, { waitMs: 60, pollMs: 10 }),
      /Expected no stream entry/,
    );

    // Only read-only XREVRANGE, XRANGE and a plain XREAD (no group) were used for spying.
    assert.ok(fake.calls.every((cmd) => /^(XREVRANGE|XRANGE|XREAD) /.test(cmd)));
    await streams.close();
  });

  it('supports predicate matching, pagination over 500 entries, and missing streams starting at 0-0', async () => {
    const fake = fakeStreamClient();
    const streams = RedisStreams.fromClient(fake.client, undefined, fake.openReader);
    const spy = await streams.spy('new.stream');
    assert.equal(spy.afterId, '0-0');

    for (let i = 0; i < 505; i += 1) fake.append('new.stream', { n: String(i) });
    const last = await spy.expect((entry) => entry.fields.n === '504', { timeoutMs: 200, pollMs: 10 });
    assert.equal(last.fields.n, '504');
    await streams.close();
  });

  it('refuses empty match objects, invalid add fields, and guarded writes on non-disposable environments', async () => {
    const fake = fakeStreamClient();
    const guard = guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'cache');
    const streams = RedisStreams.fromClient(fake.client, guard, fake.openReader);
    const spy = await streams.spy('orders.events');

    await assert.rejects(spy.expect({}), /empty match/);
    await assert.rejects(spy.expectNone({}), /empty match/);
    await assert.rejects(streams.add('orders.events', {}), /at least one key/);
    await assert.rejects(streams.add('orders.events', { orderId: 123 as unknown as string }), /must be a string/);
    await assert.rejects(streams.add('orders.events', { orderId: 'ord-1' }), WriteRefused);
    assert.equal(inspect(streams), 'RedisStreams {}');

    const allowed = RedisStreams.fromClient(
      fake.client,
      guardDependency({ name: 'staging', disposable: false, allowWrites: ['cache:add'] }, 'cache'),
      fake.openReader,
    );
    const id = await allowed.add('orders.events', { orderId: 'ord-1' });
    assert.match(id, /^\d+-\d+$/);
    await streams.close();
  });
});

describe('RedisStreams spy keeps up with a service that acks and deletes', () => {
  it('sees an entry that was added and removed again before any XRANGE could run (XACK + XDEL, MAXLEN trim)', async () => {
    const fake = fakeStreamClient();
    const streams = RedisStreams.fromClient(fake.client, undefined, fake.openReader);
    const spy = await streams.spy('orders.events');
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The service adds, handles and deletes within one tick: no 100 ms poll could have seen it.
    const id = fake.append('orders.events', { orderId: 'ord-fast', status: 'paid' });
    fake.remove('orders.events', id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const hit = await spy.expect({ orderId: 'ord-fast' }, { timeoutMs: 300, pollMs: 10 });
    assert.equal(hit.id, id);
    await assert.rejects(
      spy.expectNone({ orderId: 'ord-fast' }, { waitMs: 50, pollMs: 10 }),
      /Expected no stream entry/,
    );
    await streams.close();
  });

  it('catches up with XRANGE for entries stored while no read was waiting, without reporting any twice', async () => {
    const fake = fakeStreamClient();
    const streams = RedisStreams.fromClient(fake.client, undefined, fake.openReader);
    const spy = await streams.spy('orders.events');
    for (let i = 0; i < 3; i += 1) fake.append('orders.events', { n: String(i) });
    assert.deepEqual(
      (await spy.entries()).map((entry) => entry.fields.n),
      ['0', '1', '2'],
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(
      (await spy.entries()).map((entry) => entry.fields.n),
      ['0', '1', '2'],
    );
    await streams.close();
  });

  it('throws from expectNone and expect when the blocking read failed, instead of passing', async () => {
    const fake = fakeStreamClient();
    const streams = RedisStreams.fromClient(fake.client, undefined, fake.openReader);
    fake.readers.failNext = new Error('Connection is closed.');
    const spy = await streams.spy('orders.events');
    await assert.rejects(
      spy.expectNone({ orderId: 'x' }, { waitMs: 200, pollMs: 10 }),
      /stopped reading: Connection is closed\., so it cannot show that nothing arrived/,
    );
    await assert.rejects(spy.expect({ orderId: 'x' }, { timeoutMs: 100, pollMs: 10 }), /stopped reading/);
    await streams.close();
  });

  it('stop() and close() close the reader connection of each spy, once', async () => {
    const fake = fakeStreamClient();
    const streams = RedisStreams.fromClient(fake.client, undefined, fake.openReader);
    const first = await streams.spy('a');
    await streams.spy('b');
    assert.equal(fake.readers.opened, 2);
    first.stop();
    first.stop();
    assert.equal(fake.readers.closed, 1);
    await streams.close();
    assert.equal(fake.readers.closed, 2);
  });
});
