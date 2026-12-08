/**
 * PulsarTopics against a fake Pulsar on 127.0.0.1: the admin REST API (topic lists) and the WebSocket reader and producer
 * endpoints, with a minimal RFC 6455 server written here (node has no WebSocket server). The real broker is in
 * pulsar-docker.test.ts.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { inspect } from 'node:util';
import { WriteRefused } from '../http/write-guard.ts';
import { PulsarTopics } from './pulsar.ts';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface FakeSocket {
  socket: Socket;
  send(text: string): void;
  path: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  query: URLSearchParams;
  received: string[];
}

const existing = new Set<string>();
const readers = new Set<FakeSocket>();
const sockets = new Set<FakeSocket>();
const adminCalls: Array<{ method: string; path: string; auth?: string }> = [];
let producerFailure: string | undefined;
let seq = 0;
let server: Server;
let httpUrl = '';

function frame(text: string): Buffer {
  const payload = Buffer.from(text);
  const head =
    payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
  return Buffer.concat([head, payload]);
}

function onFrames(socket: Socket, handle: (text: string) => void): void {
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      }
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const data = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buffer = buffer.subarray(offset + 4 + length);
      if (opcode === 8) {
        socket.end(Buffer.from([0x88, 0]));
        return;
      }
      if (opcode === 1) handle(data.toString());
    }
  });
}

before(async () => {
  server = createServer((req, res) => {
    const target = new URL(req.url ?? '/', 'http://x');
    adminCalls.push({ method: req.method ?? 'GET', path: target.pathname, auth: req.headers.authorization });
    const m = /^\/admin\/v2\/(persistent|non-persistent)\/([^/]+)\/([^/]+)(\/partitioned)?$/.exec(target.pathname);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (!m) return void res.end('[]');
    const prefix = `${m[1]}://${m[2]}/${m[3]}/`;
    res.end(JSON.stringify(m[4] ? [] : [...existing].filter((t) => t.startsWith(prefix))));
  });
  server.on('upgrade', (req, socket: Socket) => {
    const target = new URL(req.url ?? '/', 'http://x');
    const accept = createHash('sha1')
      .update(String(req.headers['sec-websocket-key']) + GUID)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const fake: FakeSocket = {
      socket,
      path: target.pathname,
      url: req.url ?? '',
      headers: req.headers,
      query: target.searchParams,
      received: [],
      send: (text) => void socket.write(frame(text)),
    };
    sockets.add(fake);
    socket.on('close', () => {
      sockets.delete(fake);
      readers.delete(fake);
    });
    socket.on('error', () => undefined);
    const topic = target.pathname.replace(/^\/ws\/v2\/(reader|producer)\//, '');
    if (target.pathname.startsWith('/ws/v2/reader/')) {
      readers.add(fake);
      onFrames(socket, (text) => fake.received.push(text));
    } else {
      onFrames(socket, (text) => {
        const { payload, properties, context } = JSON.parse(text) as {
          payload: string;
          properties?: Record<string, string>;
          context: string;
        };
        if (producerFailure)
          return fake.send(JSON.stringify({ result: 'send-error:3', errorMsg: producerFailure, context }));
        const messageId = `id-${++seq}`;
        for (const reader of readers)
          if (reader.path.endsWith(`/${topic}`))
            reader.send(JSON.stringify({ messageId, payload, properties, publishTime: 't' }));
        fake.send(JSON.stringify({ result: 'ok', messageId, context }));
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  httpUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => {
  for (const s of sockets) s.socket.destroy();
  server.close();
});
beforeEach(() => {
  existing.clear();
  existing.add('persistent://public/default/orders.events');
  existing.add('persistent://shop/retail/audit');
  adminCalls.length = 0;
  producerFailure = undefined;
});

const refuse = (operation: string): never => {
  throw new WriteRefused('staging', `events:${operation}`);
};

describe('PulsarTopics.spy', () => {
  it('opens a reader at the latest message (no subscription), sees what is sent after, decoded, and answers each frame', async () => {
    const pulsar = new PulsarTopics({ httpUrl });
    const spy = await pulsar.spy('orders.events');
    assert.equal([...readers][0].path, '/ws/v2/reader/persistent/public/default/orders.events');
    assert.equal([...readers][0].query.get('messageId'), 'latest');
    await pulsar.send('orders.events', { orderId: 'o-1' }, { source: 'svc' });
    await pulsar.send('orders.events', 'plain text');
    const first = await spy.expect((m) => (m.value as { orderId?: string })?.orderId === 'o-1');
    assert.deepEqual(first.value, { orderId: 'o-1' });
    assert.equal(first.body, '{"orderId":"o-1"}');
    assert.deepEqual(first.properties, { source: 'svc' });
    const second = await spy.expect((m) => m.body === 'plain text');
    assert.equal(second.value, 'plain text');
    await spy.expectNone((m) => m.body === 'never', { waitMs: 200 });
    await assert.rejects(
      spy.expectNone((m) => m.body === 'plain text', { waitMs: 200 }),
      /Expected no Pulsar message/,
    );
    await assert.rejects(
      spy.expect((m) => m.body === 'never', { timeoutMs: 300 }),
      /No matching Pulsar message on "persistent:\/\/public\/default\/orders\.events" after 300 ms \(2 other\(s\)/,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const acks = [...readers][0].received.map((t) => (JSON.parse(t) as { messageId: string }).messageId);
    assert.deepEqual(
      acks,
      [first.messageId, second.messageId],
      'the reader acknowledges what it read, to keep receiving',
    );
    await spy.stop();
    await pulsar.close();
  });

  it('a spy whose WebSocket closes after it opened says so on expect and expectNone, instead of passing on silence', async () => {
    const pulsar = new PulsarTopics({ httpUrl });
    const spy = await pulsar.spy('orders.events');
    await pulsar.send('orders.events', 'seen');
    await spy.expect((m) => m.body === 'seen');
    await spy.expectNone((m) => m.body === 'other', { waitMs: 100 });
    [...readers][0].socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await assert.rejects(
      spy.expectNone((m) => m.body === 'other', { waitMs: 100 }),
      /Pulsar spy on "persistent:\/\/public\/default\/orders\.events" closed at \d{4}-\d\d-\d\dT[\d:.]+Z \(/,
    );
    await assert.rejects(
      spy.expect((m) => m.body === 'other', { timeoutMs: 200 }),
      /closed at /,
    );
    assert.equal((await spy.expect((m) => m.body === 'seen')).body, 'seen', 'what it saw before is still true');
    await pulsar.close();
  });

  it('a spy that closes while expectNone is waiting fails it, and so does a close during expect', async () => {
    const pulsar = new PulsarTopics({ httpUrl });
    const spy = await pulsar.spy('orders.events');
    setTimeout(() => [...readers][0].socket.destroy(), 100);
    await assert.rejects(
      spy.expectNone(() => true, { waitMs: 2000 }),
      /closed at /,
    );
    const second = await pulsar.spy('orders.events');
    setTimeout(() => [...readers][0].socket.destroy(), 100);
    await assert.rejects(
      second.expect(() => false, { timeoutMs: 2000 }),
      /closed at /,
    );
    await pulsar.close();
  });

  it('a spy that holds its limit of messages says "buffer full" instead of dropping silently', async () => {
    const pulsar = new PulsarTopics({ httpUrl });
    const spy = await pulsar.spy('orders.events', { bufferLimit: 3 });
    for (const n of [1, 2, 3, 4, 5]) await pulsar.send('orders.events', `m${n}`);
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
    await pulsar.close();
  });

  it('does not see what was sent before it opened', async () => {
    const pulsar = new PulsarTopics({ httpUrl });
    await pulsar.send('orders.events', 'before');
    const spy = await pulsar.spy('orders.events');
    await spy.expectNone(() => true, { waitMs: 200 });
    await pulsar.close();
  });

  it('a topic that does not exist is an error, not a reader on nothing that would pass expectNone for ever', async () => {
    const pulsar = new PulsarTopics({ httpUrl });
    await assert.rejects(
      pulsar.spy('ordres.events'),
      /topic "persistent:\/\/public\/default\/ordres\.events" does not exist/,
    );
    assert.equal(readers.size, 0);
    // A topic in another namespace is looked up there, in the right domain.
    await (await pulsar.spy('persistent://shop/retail/audit')).stop();
    await assert.rejects(pulsar.spy('non-persistent://shop/retail/audit'), /does not exist/);
    assert.ok(adminCalls.some((c) => c.path === '/admin/v2/non-persistent/shop/retail'));
    await pulsar.close();
  });

  it('close stops every spy left open, and the reader socket closes', async () => {
    const pulsar = new PulsarTopics({ httpUrl });
    await pulsar.spy('orders.events');
    await pulsar.spy('orders.events');
    assert.equal(readers.size, 2);
    await pulsar.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(readers.size, 0);
  });

  it('refuses a topic name it cannot form a path from', async () => {
    const pulsar = new PulsarTopics({ httpUrl });
    await assert.rejects(pulsar.spy('../etc'), /invalid Pulsar topic/);
    await assert.rejects(pulsar.send('a b', 'x'), /invalid Pulsar topic/);
  });
});

describe('PulsarTopics.send and createTopic', () => {
  it('is refused by the write guard as <dependency>:send, before a socket opens', async () => {
    const pulsar = new PulsarTopics({ httpUrl }, refuse);
    await assert.rejects(pulsar.send('orders.events', 'x'), /events:send/);
    await assert.rejects(pulsar.createTopic('new.topic'), /events:create-topic/);
    assert.equal(sockets.size, 0);
    assert.deepEqual(adminCalls, []);
  });

  it('a producer error is reported with the broker text', async () => {
    const pulsar = new PulsarTopics({ httpUrl });
    producerFailure = 'Topic is terminated';
    await assert.rejects(pulsar.send('orders.events', 'x'), /rejected: Topic is terminated/);
  });

  it('spying is not a write: it needs no permission on a shared environment', async () => {
    const pulsar = new PulsarTopics({ httpUrl }, refuse);
    const spy = await pulsar.spy('orders.events');
    await spy.stop();
    await pulsar.close();
  });

  it('derives the WebSocket URL from the admin URL, and takes a token without ever echoing it', async () => {
    const pulsar = new PulsarTopics({ httpUrl, token: 'tok-s3cr3t' });
    const spy = await pulsar.spy('orders.events');
    const reader = [...readers][0];
    assert.equal(reader.headers.authorization, 'Bearer tok-s3cr3t', 'the WebSocket carries the token as a header');
    assert.equal(reader.query.get('token'), null, 'and never in the URL');
    assert.doesNotMatch(reader.url, /s3cr3t/);
    await pulsar.send('orders.events', 'x');
    const producer = [...sockets].find((candidate) => candidate.path.startsWith('/ws/v2/producer/'));
    assert.equal(producer?.headers.authorization, 'Bearer tok-s3cr3t');
    assert.doesNotMatch(producer?.url ?? '', /s3cr3t/);
    assert.equal(adminCalls[0].auth, 'Bearer tok-s3cr3t');
    await spy.stop();
    assert.doesNotMatch(inspect(pulsar), /s3cr3t/);
    const dead = new PulsarTopics({ httpUrl: 'http://127.0.0.1:1', token: 'tok-s3cr3t' });
    await assert.rejects(dead.spy('orders.events'), (error: Error) => {
      assert.doesNotMatch(error.message, /s3cr3t/);
      return true;
    });
  });

  it('refuses URLs of the wrong scheme', () => {
    assert.throws(() => new PulsarTopics({ httpUrl: 'pulsar://x:6650' }), /must be http or https/);
    assert.throws(() => new PulsarTopics({ httpUrl: 'http://x', wsUrl: 'http://x' }), /must be ws or wss/);
    assert.throws(() => new PulsarTopics({ httpUrl: 'nonsense' }), /not a valid URL/);
  });
});
