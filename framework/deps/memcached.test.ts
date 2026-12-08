import assert from 'node:assert/strict';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { describe, it } from 'node:test';
import { kindOf } from '../env/catalog/index.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { parseCatalogDependency } from './catalog-config.ts';
import { assertMemcachedKey, Memcached, parseMemcachedTarget } from './memcached.ts';

function memcachedCtx(options: Record<string, unknown> = {}): KindContext {
  return {
    name: 'cache',
    options,
    internal: { host: 'cache', ports: { main: 11211 } },
    external: { host: '127.0.0.1', ports: { main: 61211 } },
  };
}

/** Minimal fake Memcached ASCII server on 127.0.0.1:0, with optional byte-by-byte response chunking. */
async function startFakeMemcached(chunkSize?: number) {
  const store = new Map<string, { data: Buffer; flags: number; exptime?: number }>();
  const sockets = new Set<Socket>();
  /** Every command line the server received, in order; `getDelayMs` makes `get` answer late. */
  const log: string[] = [];
  const control = { getDelayMs: 0 };

  const send = (socket: Socket, payload: Buffer) => {
    if (!chunkSize) {
      socket.write(payload);
      return;
    }
    for (let i = 0; i < payload.length; i += chunkSize) {
      socket.write(payload.subarray(i, i + chunkSize));
    }
  };

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let pendingSet: { key: string; flags: number; bytes: number; exptime: number } | undefined;

    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (pendingSet) {
          if (buf.length < pendingSet.bytes + 2) return;
          const data = Buffer.from(buf.subarray(0, pendingSet.bytes));
          buf = buf.subarray(pendingSet.bytes + 2);
          store.set(pendingSet.key, { data, flags: pendingSet.flags, exptime: pendingSet.exptime });
          pendingSet = undefined;
          send(socket, Buffer.from('STORED\r\n'));
          continue;
        }
        const crlf = buf.indexOf('\r\n');
        if (crlf === -1) return;
        const line = buf.subarray(0, crlf).toString('utf8');
        buf = buf.subarray(crlf + 2);
        const parts = line.split(' ');
        const cmd = parts[0];
        log.push(cmd);
        if (cmd === 'version') {
          send(socket, Buffer.from('VERSION 1.6.44-fake\r\n'));
        } else if (cmd === 'quit') {
          socket.end();
          return;
        } else if (cmd === 'get') {
          const item = store.get(parts[1]);
          const reply = item
            ? Buffer.concat([
                Buffer.from(`VALUE ${parts[1]} ${item.flags} ${item.data.length}\r\n`),
                item.data,
                Buffer.from('\r\nEND\r\n'),
              ])
            : Buffer.from('END\r\n');
          if (control.getDelayMs > 0) setTimeout(() => send(socket, reply), control.getDelayMs);
          else send(socket, reply);
        } else if (cmd === 'set') {
          pendingSet = { key: parts[1], flags: Number(parts[2]), exptime: Number(parts[3]), bytes: Number(parts[4]) };
        } else if (cmd === 'delete') {
          send(socket, Buffer.from(store.delete(parts[1]) ? 'DELETED\r\n' : 'NOT_FOUND\r\n'));
        } else {
          send(socket, Buffer.from('ERROR\r\n'));
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `memcached://127.0.0.1:${port}`,
    store,
    log,
    control,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('memcached catalog kind & config', () => {
  it('pins alpine 1.6.x, caps memory at -m 64 by default, uses exec health, and refuses unknown options', () => {
    const kind = kindOf('memcached');
    assert.ok(kind);
    assert.match(kind.defaultImage, /^memcached:1\.6\.\d+-alpine$/);
    assert.ok('exec' in kind.health);
    assert.deepEqual(kind.command!(memcachedCtx()), ['memcached', '-m', '64']);
    assert.deepEqual(kind.command!(memcachedCtx({ memoryMb: 32 })), ['memcached', '-m', '32']);
    assert.throws(() => kind.command!(memcachedCtx({ memoryMb: 0 })), /between 1 and 512/);
    assert.throws(() => kind.command!(memcachedCtx({ memoryMb: '64' })), /between 1 and 512/);
    assert.throws(() => kind.command!(memcachedCtx({ unknown: true })), /unknown memcached option/);
    const ctx = memcachedCtx();
    assert.deepEqual(kind.exports(ctx.external, ctx), {
      url: 'memcached://127.0.0.1:61211',
      address: '127.0.0.1:61211',
      host: '127.0.0.1',
      port: '61211',
    });
  });

  it('parses memcached test config and refuses wrong schemes or extra fields', () => {
    assert.deepEqual(parseCatalogDependency('memcached', { url: 'memcached://127.0.0.1:11211' }, 'm'), {
      kind: 'memcached',
      url: 'memcached://127.0.0.1:11211',
    });
    assert.throws(() => parseCatalogDependency('memcached', { url: 'redis://127.0.0.1:11211' }, 'm'), /memcached URL/);
    assert.throws(
      () => parseCatalogDependency('memcached', { url: 'memcached://127.0.0.1:11211', extra: 1 }, 'm'),
      /unknown field/,
    );
    assert.deepEqual(parseMemcachedTarget('127.0.0.1:11211'), { host: '127.0.0.1', port: 11211 });
  });

  it('refuses keys with whitespace, CRLF injection, control characters, or > 250 bytes', () => {
    assert.doesNotThrow(() => assertMemcachedKey('shop:cart:cust-1'));
    assert.throws(() => assertMemcachedKey(''), /non-empty/);
    assert.throws(() => assertMemcachedKey('bad key'), /disallowed/);
    assert.throws(() => assertMemcachedKey('k\r\nflush_all\r\n'), /disallowed/);
    assert.throws(() => assertMemcachedKey('k'.repeat(251)), /maximum 250/);
  });
});

describe('Memcached helper against fake TCP server', () => {
  it('supports text, JSON, arbitrary binary buffers with CRLF/NUL, fragmented TCP chunks, and concurrent calls', async () => {
    const fake = await startFakeMemcached(3);
    const client = await Memcached.connect(fake.url);
    try {
      assert.equal(await client.version(), '1.6.44-fake');
      assert.equal(await client.get('missing'), undefined);

      // JSON value
      await client.set('shop:item:1', JSON.stringify({ sku: 'BOOK-1', price: '19.99' }), { flags: 7 });
      const jsonEntry = await client.get('shop:item:1');
      assert.ok(jsonEntry);
      assert.equal(jsonEntry.flags, 7);
      assert.deepEqual(jsonEntry.value, { sku: 'BOOK-1', price: '19.99' });

      // Binary buffer containing CRLF, NUL, and non-UTF8 bytes
      const binary = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x45, 0x4e, 0x44, 0x0d, 0x0a, 0xfe, 0x01]);
      await client.set('shop:blob:1', binary, { flags: 42 });
      const binEntry = await client.get('shop:blob:1');
      assert.ok(binEntry);
      assert.ok(binEntry.buffer.equals(binary));
      assert.equal(binEntry.flags, 42);

      // Concurrent requests serialize cleanly
      const results = await Promise.all([client.get('shop:item:1'), client.get('shop:blob:1'), client.get('missing')]);
      assert.equal(results[0]?.key, 'shop:item:1');
      assert.ok(results[1]?.buffer.equals(binary));
      assert.equal(results[2], undefined);

      // expectKey waits for async write; expectNone holds when absent and fails when present
      setTimeout(() => fake.store.set('shop:later', { data: Buffer.from('ready'), flags: 0 }), 40);
      const later = await client.expectKey('shop:later', { timeoutMs: 500, pollMs: 10 });
      assert.equal(later.text, 'ready');
      await client.expectNone('shop:never', { waitMs: 60, pollMs: 10 });
      await assert.rejects(client.expectNone('shop:later', { waitMs: 60, pollMs: 10 }), /Expected no Memcached key/);

      // delete
      assert.equal(await client.delete('shop:later'), true);
      assert.equal(await client.delete('shop:later'), false);
    } finally {
      await client.close();
      await fake.close();
    }
  });

  it('guards set and delete in non-disposable environments while allowing reads', async () => {
    const fake = await startFakeMemcached();
    fake.store.set('shop:read', { data: Buffer.from('ok'), flags: 0 });
    const guard = guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'cache');
    const client = await Memcached.connect(fake.url, guard);
    try {
      assert.equal((await client.get('shop:read'))?.text, 'ok');
      await assert.rejects(client.set('shop:w', 'x'), WriteRefused);
      await assert.rejects(client.delete('shop:read'), WriteRefused);
    } finally {
      await client.close();
      await fake.close();
    }
  });

  it('refuses a ttl above 30 days, which memcached would read as an absolute Unix time (the item expires at once)', async () => {
    const fake = await startFakeMemcached();
    const client = await Memcached.connect(fake.url);
    try {
      await assert.rejects(
        client.set('shop:ttl', 'x', { ttlSeconds: 2_592_001 }),
        /ttlSeconds 2592001 is more than 30 days \(2592000\).*absolute Unix time/,
      );
      await assert.rejects(client.set('shop:ttl', 'x', { ttlSeconds: 1_700_000_000 }), /more than 30 days/);
      assert.equal(fake.store.has('shop:ttl'), false);
      await client.set('shop:ttl', 'x', { ttlSeconds: 2_592_000 });
      assert.equal(fake.store.get('shop:ttl')?.exptime, 2_592_000);
    } finally {
      await client.close();
      await fake.close();
    }
  });

  it('close() sends quit after the commands already in flight, and refuses new ones', async () => {
    const fake = await startFakeMemcached();
    fake.store.set('shop:slow', { data: Buffer.from('late'), flags: 0 });
    const client = await Memcached.connect(fake.url);
    try {
      fake.control.getDelayMs = 80;
      const inFlight = client.get('shop:slow');
      const queued = client.get('shop:slow');
      const closing = client.close();
      await assert.rejects(client.get('shop:slow'), /closed/);
      assert.equal((await inFlight)?.text, 'late');
      assert.equal((await queued)?.text, 'late');
      await closing;
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(fake.log, ['version', 'get', 'get', 'quit']);
    } finally {
      await client.close();
      await fake.close();
    }
  });
});
