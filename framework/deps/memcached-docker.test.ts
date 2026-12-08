/**
 * The memcached kind and the Memcached helper on the real image. Skipped unless VGATE_DOCKER_TESTS=1; the containers
 * (m7kv-memcached, m7kv-idle) are removed in `finally`.
 */
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { describe, it } from 'node:test';
import { memcached } from '../env/catalog/memcached.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { docker, healthRefusesIdleContainer, RUN_DOCKER, startKind, type StartedKind } from './kv-docker-support.ts';
import { jsonNumber, Memcached } from './memcached.ts';

/** One request on its own connection, as another process (the service) would make it; returns what the server sent. */
function plainRequest(port: number, request: Buffer, until: RegExp): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    let received = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
      if (until.test(received)) {
        socket.end();
        resolve(received);
      }
    });
    socket.on('error', reject);
    socket.on('connect', () => socket.write(request));
  });
}

describe('memcached on the real image', { skip: !RUN_DOCKER }, () => {
  it('starts with -m 64 and its own health check, and the helper sees what another client stores, exactly', async () => {
    let started: StartedKind | undefined;
    let helper: Memcached | undefined;
    try {
      started = await startKind(memcached, 'm7kv-memcached');
      const port = started.hostPorts.main;
      const { url } = memcached.exports(started.external, started.ctx);
      const version = docker(
        'exec',
        'm7kv-memcached',
        'sh',
        '-c',
        "printf 'version\\r\\nquit\\r\\n' | nc 127.0.0.1 11211",
      );
      console.log(
        `memcached: ${version.stdout.trim()} healthy after ${started.healthyAfterMs} ms, memory ${started.memory}`,
      );
      const limit = docker(
        'exec',
        'm7kv-memcached',
        'sh',
        '-c',
        "printf 'stats settings\\r\\nquit\\r\\n' | nc 127.0.0.1 11211",
      );
      assert.match(limit.stdout, /STAT maxbytes 67108864/, '-m 64 reached the server');

      helper = await Memcached.connect(url);

      // Nothing yet: get is undefined and expectNone holds; expectKey names what it waited for.
      assert.equal(await helper.get('session:u-1'), undefined);
      await helper.expectNone('session:u-1', { waitMs: 300 });
      await assert.rejects(
        helper.expectKey('session:u-1', { timeoutMs: 300 }),
        /"session:u-1" did not appear within 300 ms/,
      );

      // The service writes after the helper started waiting: expectKey sees it, text, JSON, flags and TTL honoured.
      const waiting = helper.expectKey('session:u-1', { timeoutMs: 5_000 });
      const payload = '{"user":"u-1","balance":"125000.50","id":12345678901234567890}';
      await plainRequest(
        port,
        Buffer.from(`set session:u-1 7 0 ${Buffer.byteLength(payload)}\r\n${payload}\r\n`),
        /STORED\r\n/,
      );
      const entry = await waiting;
      assert.equal(entry.text, payload);
      assert.equal(entry.flags, 7);
      assert.deepEqual(entry.value, {
        user: 'u-1',
        balance: '125000.50',
        id: jsonNumber('12345678901234567890'),
      });
      await assert.rejects(
        helper.expectNone('session:u-1', { waitMs: 300 }),
        /Expected no Memcached key "session:u-1"/,
      );

      // Binary values with CRLF and NUL inside survive byte for byte, both ways.
      const binary = Buffer.from([0x00, 0x0d, 0x0a, 0xff, 0xfe, 0x0d, 0x0a, 0x45, 0x4e, 0x44, 0x0d, 0x0a, 0x00]);
      await plainRequest(
        port,
        Buffer.concat([Buffer.from(`set blob:1 0 0 ${binary.length}\r\n`), binary, Buffer.from('\r\n')]),
        /STORED\r\n/,
      );
      assert.ok((await helper.get('blob:1'))?.buffer.equals(binary));
      await helper.set('blob:2', binary, { ttlSeconds: 60, flags: 3 });
      // Above 30 days memcached would read the ttl as a Unix time in the past and drop the item at once: refused.
      await assert.rejects(helper.set('blob:old', 'x', { ttlSeconds: 2_592_001 }), /more than 30 days/);
      await helper.set('blob:30d', 'x', { ttlSeconds: 2_592_000 });
      assert.equal(
        (await helper.get('blob:30d'))?.text,
        'x',
        'a ttl of exactly 30 days is relative and the item lives',
      );
      const echoed = await plainRequest(port, Buffer.from('get blob:2\r\n'), /END\r\n$/);
      assert.ok(
        echoed.startsWith(`VALUE blob:2 3 ${binary.length}\r\n`),
        'another client sees the helper write with its flags',
      );
      assert.ok((await helper.get('blob:2'))?.buffer.equals(binary));

      // A TTL the service set expires: the helper does not keep it alive, expectNone then holds.
      await plainRequest(port, Buffer.from('set temp:1 0 1 2\r\nhi\r\n'), /STORED\r\n/);
      assert.equal((await helper.get('temp:1'))?.text, 'hi');
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      await helper.expectNone('temp:1', { waitMs: 200 });

      // delete reports whether there was something; a key the text protocol cannot carry is refused before it is sent.
      assert.equal(await helper.delete('blob:1'), true);
      assert.equal(await helper.delete('blob:1'), false);
      assert.equal(await helper.get('blob:1'), undefined);
      await assert.rejects(helper.get('has space'), /whitespace/);
      await assert.rejects(helper.get('a\r\nflush_all'), /whitespace|control/);
      assert.equal((await helper.get('session:u-1'))?.text, payload, 'the refused keys changed nothing');

      // Guarded environment: reads pass, set and delete are refused unless allowWrites lists them.
      const guarded = await Memcached.connect(
        url,
        guardDependency({ name: 'staging', disposable: false, allowWrites: ['sessions:set'] }, 'sessions'),
      );
      try {
        assert.equal((await guarded.get('session:u-1'))?.text, payload);
        await guarded.set('blob:3', 'ok');
        await assert.rejects(guarded.delete('blob:3'), WriteRefused);
        assert.equal((await guarded.get('blob:3'))?.text, 'ok', 'the refused delete did not happen');
      } finally {
        await guarded.close();
      }
    } finally {
      await helper?.close();
      started?.stop();
    }
  });

  it('the health check is not satisfied by a container that is not running memcached', () => {
    assert.equal(healthRefusesIdleContainer(memcached, 'm7kv-idle'), true);
  });
});
