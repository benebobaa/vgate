import assert from 'node:assert/strict';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { describe, it } from 'node:test';
import { kindOf } from '../env/catalog/index.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { parseCatalogDependency } from './catalog-config.ts';
import { jsonNumber, Nats, NatsSpy, NatsStreamSpy } from './nats.ts';

function natsCtx(options: Record<string, unknown> = {}): KindContext {
  return {
    name: 'bus',
    options,
    internal: { host: 'bus', ports: { main: 4222, monitoring: 8222 } },
    external: { host: '127.0.0.1', ports: { main: 54222, monitoring: 58222 } },
  };
}

/** Minimal fake core-NATS TCP server on 127.0.0.1:0 (INFO, CONNECT, PING/PONG, SUB/UNSUB, PUB/HPUB -> MSG/HMSG). */
async function startFakeNats() {
  const subs = new Map<Socket, Map<string, string>>(); // socket -> sid -> subject
  const sockets = new Set<Socket>();

  const subjectMatches = (pattern: string, subject: string): boolean => {
    const p = pattern.split('.');
    const s = subject.split('.');
    for (let i = 0; i < p.length; i += 1) {
      if (p[i] === '>') return i < s.length;
      if (i >= s.length) return false;
      if (p[i] !== '*' && p[i] !== s[i]) return false;
    }
    return p.length === s.length;
  };

  const broadcast = (subject: string, payload: Buffer, headerBytes?: Buffer) => {
    for (const [sock, map] of subs) {
      for (const [sid, pattern] of map) {
        if (!subjectMatches(pattern, subject)) continue;
        if (headerBytes) {
          const total = headerBytes.length + payload.length;
          sock.write(
            Buffer.concat([
              Buffer.from(`HMSG ${subject} ${sid} ${headerBytes.length} ${total}\r\n`),
              headerBytes,
              payload,
              Buffer.from('\r\n'),
            ]),
          );
        } else {
          sock.write(
            Buffer.concat([Buffer.from(`MSG ${subject} ${sid} ${payload.length}\r\n`), payload, Buffer.from('\r\n')]),
          );
        }
      }
    }
  };

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    subs.set(socket, new Map());
    socket.on('close', () => {
      sockets.delete(socket);
      subs.delete(socket);
    });
    const addr = server.address() as AddressInfo;
    socket.write(
      `INFO ${JSON.stringify({
        server_id: 'FAKE',
        server_name: 'fake',
        version: '2.12.7',
        proto: 1,
        host: '127.0.0.1',
        port: addr.port,
        headers: true,
        max_payload: 1048576,
      })}\r\n`,
    );

    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let pending: { subject: string; headerLen?: number; totalLen: number } | undefined;

    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (pending) {
          if (buf.length < pending.totalLen + 2) return;
          const body = Buffer.from(buf.subarray(0, pending.totalLen));
          buf = buf.subarray(pending.totalLen + 2);
          const { subject, headerLen } = pending;
          pending = undefined;
          if (headerLen !== undefined) {
            broadcast(subject, body.subarray(headerLen), body.subarray(0, headerLen));
          } else {
            broadcast(subject, body);
          }
          continue;
        }
        const crlf = buf.indexOf('\r\n');
        if (crlf === -1) return;
        const line = buf.subarray(0, crlf).toString('utf8');
        buf = buf.subarray(crlf + 2);
        const parts = line.split(' ');
        const op = parts[0].toUpperCase();
        if (op === 'PING') {
          socket.write('PONG\r\n');
        } else if (op === 'CONNECT' || op === 'PONG') {
          // ok
        } else if (op === 'SUB') {
          const subject = parts[1];
          const sid = parts.length === 4 ? parts[3] : parts[2];
          subs.get(socket)?.set(sid, subject);
        } else if (op === 'UNSUB') {
          subs.get(socket)?.delete(parts[1]);
        } else if (op === 'PUB') {
          const subject = parts[1];
          const totalLen = Number(parts.at(-1));
          pending = { subject, totalLen };
        } else if (op === 'HPUB') {
          const subject = parts[1];
          const headerLen = Number(parts.at(-2));
          const totalLen = Number(parts.at(-1));
          pending = { subject, headerLen, totalLen };
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `nats://127.0.0.1:${port}`,
    publishFromService: (subject: string, payload: string | object) => {
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
      broadcast(subject, Buffer.from(text, 'utf8'));
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('nats catalog kind & config', () => {
  it('enables JetStream and monitoring, checks /healthz?js-enabled-only=true, and validates streams', () => {
    const kind = kindOf('nats');
    assert.ok(kind);
    assert.match(kind.defaultImage, /^nats:2\.\d+\.\d+-alpine$/);
    assert.ok('exec' in kind.health);
    assert.ok(kind.health.exec.join(' ').includes('js-enabled-only=true'));
    const cmd = kind.command!(natsCtx({ streams: [{ name: 'ORDERS', subjects: ['orders.>'] }] }));
    assert.ok(cmd.includes('-js'));
    assert.ok(cmd.includes('-m'));
    assert.ok(cmd.includes('8222'));
    // One setup command per stream, the request travelling as arguments (never spliced into the script).
    const streams = [
      { name: 'ORDERS', subjects: ['orders.>'] },
      { name: 'AUDIT', subjects: ['audit.*', "x'y"] },
    ];
    const setup = kind.setup!(natsCtx({ streams }));
    assert.equal(setup.length, 2);
    assert.deepEqual(
      setup.map((command) => command.slice(3)),
      streams.map((stream) => ['sh', stream.name, JSON.stringify(stream)]),
    );
    assert.ok(setup.every((command) => !command[2].includes("x'y") && command[2].includes('STREAM.CREATE')));
    assert.deepEqual(kind.setup!(natsCtx()), []);
    assert.throws(() => kind.setup!(natsCtx({ streams: [{ name: 'BAD NAME', subjects: ['a'] }] })), /\.name/);
    const ctx = natsCtx();
    assert.deepEqual(kind.exports(ctx.external, ctx), {
      url: 'nats://127.0.0.1:54222',
      monitoringUrl: 'http://127.0.0.1:58222',
      host: '127.0.0.1',
      port: '54222',
      monitoringPort: '58222',
    });

    assert.throws(() => kind.command!(natsCtx({ unknown: 1 })), /unknown nats option/);
    assert.throws(() => kind.command!(natsCtx({ streams: [{ name: 'BAD NAME', subjects: ['a'] }] })), /\.name/);
    assert.throws(() => kind.command!(natsCtx({ streams: [{ name: 'A', subjects: [] }] })), /\.subjects/);
    assert.throws(() => kind.command!(natsCtx({ streams: [{ name: 'A', subjects: ['a b'] }] })), /\.subjects/);
    assert.throws(
      () =>
        kind.command!(
          natsCtx({
            streams: [
              { name: 'A', subjects: ['a'] },
              { name: 'A', subjects: ['b'] },
            ],
          }),
        ),
      /duplicate stream/,
    );
    assert.throws(
      () => kind.command!(natsCtx({ streams: [{ name: 'A', subjects: ['a'], extra: true }] })),
      /unknown field/,
    );
  });

  it('parses nats test config with optional streams and refuses unknown fields or wrong schemes', () => {
    assert.deepEqual(
      parseCatalogDependency(
        'nats',
        { url: 'nats://127.0.0.1:4222', streams: [{ name: 'ORDERS', subjects: ['orders.>'] }] },
        'bus',
      ),
      {
        kind: 'nats',
        url: 'nats://127.0.0.1:4222',
        streams: [{ name: 'ORDERS', subjects: ['orders.>'] }],
      },
    );
    assert.throws(() => parseCatalogDependency('nats', { url: 'http://127.0.0.1:4222' }, 'bus'), /nats or tls URL/);
    assert.throws(
      () => parseCatalogDependency('nats', { url: 'nats://127.0.0.1:4222', extra: 1 }, 'bus'),
      /unknown field/,
    );
  });
});

describe('Nats helper against fake TCP server', () => {
  it('spies on core NATS subjects, parses JSON and headers, handles expectNone, and guards publish', async () => {
    const fake = await startFakeNats();
    const nats = await Nats.connect(fake.url);
    try {
      const spy = await nats.spy('shop.orders.*');
      fake.publishFromService('shop.orders.created', { orderId: 'ord-1', total: 42 });
      const msg = await spy.expect({ orderId: 'ord-1' }, { timeoutMs: 500 });
      assert.equal(msg.subject, 'shop.orders.created');
      assert.deepEqual(msg.value, { orderId: 'ord-1', total: 42 });

      // Publish with headers
      await nats.publish('shop.orders.paid', { orderId: 'ord-2' }, { headers: { 'x-trace': 'tr-9' } });
      const paid = await spy.expect((m) => (m.value as { orderId?: string }).orderId === 'ord-2', { timeoutMs: 500 });
      assert.deepEqual(paid.headers['x-trace'], ['tr-9']);

      // expectNone passes for unmatched filter and fails when matched
      await spy.expectNone({ orderId: 'ord-missing' }, { waitMs: 60 });
      await assert.rejects(spy.expectNone({ orderId: 'ord-1' }, { waitMs: 60 }), /Expected no NATS message/);

      // Anti-false-pass: empty match {} refused
      await assert.rejects(spy.expect({}), /empty match/);
      await assert.rejects(nats.spy('bad subject'), /without whitespace/);
      spy.stop();
    } finally {
      await nats.close();
    }

    // Write guard blocks publish in non-disposable environments
    const guarded = await Nats.connect(fake.url, {
      guard: guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'bus'),
    });
    try {
      await assert.rejects(guarded.publish('shop.orders.x', 'hi'), WriteRefused);
    } finally {
      await guarded.close();
      await fake.close();
    }
  });
});

describe('NATS spies keep the number type', () => {
  it('matches a decimal by its written text, so expectNone sees the message that holds 10.5', async () => {
    const fake = await startFakeNats();
    const nats = await Nats.connect(fake.url);
    try {
      const spy = await nats.spy('shop.orders.*');
      fake.publishFromService(
        'shop.orders.paid',
        '{"total":10.5,"id":12345678901234567890,"code":"12345678901234567890"}',
      );
      await spy.expect({ total: jsonNumber('10.5') }, { timeoutMs: 500 });
      await assert.rejects(spy.expectNone({ total: jsonNumber('10.5') }, { waitMs: 60 }), /Expected no NATS message/);
      await spy.expectNone({ total: jsonNumber('10.50') }, { waitMs: 30 });
      await spy.expectNone({ total: '10.5' }, { waitMs: 30 });
      // a big integer and the string of its digits are different values
      await spy.expectNone({ id: '12345678901234567890' }, { waitMs: 30 });
      await spy.expectNone({ code: jsonNumber('12345678901234567890') }, { waitMs: 30 });
      await spy.expect({ id: jsonNumber('12345678901234567890'), code: '12345678901234567890' }, { timeoutMs: 100 });
      await assert.rejects(
        spy.expectNone({ total: 10.5 }),
        /nats match\.total is the number 10\.5.*jsonNumber\("10\.5"\)/,
      );
      await assert.rejects(spy.expect({ id: Number('12345678901234567890') }), /not a safe integer/);
    } finally {
      await nats.close();
      await fake.close();
    }
  });
});

describe('NATS spy that cannot listen does not pass expectNone', () => {
  it('throws when the subscription ended before the deadline (closed generator, no messages)', async () => {
    // A subscription that is already done: its iterator ends at once, as one on a closed connection does.
    const closed = {
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }),
    };
    const dead = new NatsSpy(closed as never, 'orders.>');
    await assert.rejects(dead.expectNone(undefined, { waitMs: 100 }), /not listening.*subscription was closed/);
    await assert.rejects(dead.expect({ a: 1 }, { timeoutMs: 100 }), /not listening/);
  });

  it('throws when the subscription fails with an error, and keeps what it received first', async () => {
    async function* failing() {
      await Promise.resolve();
      yield { subject: 'orders.paid', data: Buffer.from('{"id":1}'), headers: undefined };
      throw new Error('Permissions Violation for Subscription to "orders.>"');
    }
    const spy = new NatsSpy(failing() as never, 'orders.>');
    await spy.expect({ id: 1 }, { timeoutMs: 200 });
    await assert.rejects(spy.expectNone({ id: 2 }, { waitMs: 100 }), /not listening.*Permissions Violation/);
  });

  it('throws when the connection is lost under a live spy (the client would reconnect and miss what came meanwhile)', async () => {
    const fake = await startFakeNats();
    const nats = await Nats.connect(fake.url);
    try {
      const spy = await nats.spy('shop.>');
      const pending = spy.expectNone({ id: 9 }, { waitMs: 3_000 });
      setTimeout(() => void fake.close(), 50);
      await assert.rejects(pending, /not listening/);
    } finally {
      await nats.close();
    }
  });

  it('refuses a subject the server would reject (empty token) before subscribing, and a wildcard to publish to', async () => {
    const fake = await startFakeNats();
    const nats = await Nats.connect(fake.url);
    try {
      await assert.rejects(nats.spy('orders..paid'), /empty token/);
      await assert.rejects(nats.spy('.orders'), /empty token/);
      await assert.rejects(nats.publish('orders.*', 'x'), /must not contain a wildcard/);
      await assert.rejects(nats.publishJetStream('orders.>', 'x'), /must not contain a wildcard/);
      const spy = await nats.spy('orders.>');
      spy.stop();
      await assert.rejects(spy.expectNone(undefined, { waitMs: 50 }), /spy was stopped/);
    } finally {
      await nats.close();
      await fake.close();
    }
  });
});

interface FakeStored {
  seq: number;
  subject: string;
  text: string;
}

/** A JetStream manager answering STREAM.INFO and STREAM.MSG.GET (seq + next_by_subj) from an in-memory log. */
function fakeJsm(log: FakeStored[], subjects: string[] = ['orders.>'], failGet?: () => Error | undefined) {
  const requests: unknown[] = [];
  const matches = (filter: string, subject: string) => {
    if (filter === '>') return true;
    const f = filter.split('.');
    const t = subject.split('.');
    return f.length === t.length && f.every((token, i) => token === '*' || token === t[i]);
  };
  return {
    requests,
    log,
    streams: {
      info: () =>
        Promise.resolve({
          config: { subjects },
          state: { last_seq: log.reduce((max, m) => Math.max(max, m.seq), 0) },
        }),
      getMessage: (_name: string, query: { seq: number; next_by_subj: string }) => {
        requests.push(query);
        const failure = failGet?.();
        if (failure) return Promise.reject(failure);
        const hit = log.find((m) => m.seq >= query.seq && matches(query.next_by_subj, m.subject));
        return Promise.resolve(
          hit ? { seq: hit.seq, subject: hit.subject, data: Buffer.from(hit.text), header: undefined } : null,
        );
      },
    },
  };
}

describe('NatsStreamSpy reads by sequence', () => {
  it('expectNone sees a message that was already stored, however short the wait (no consumer race)', async () => {
    const jsm = fakeJsm([
      { seq: 5, subject: 'orders.paid', text: '{"id":"a"}' },
      { seq: 6, subject: 'orders.paid', text: '{"id":"b"}' },
    ]);
    const spy = new NatsStreamSpy(jsm as never, 'ORDERS', 5);
    await assert.rejects(spy.expectNone({ id: 'b' }, { waitMs: 1 }), /Expected no JetStream message.*#6 orders\.paid/);
    await assert.rejects(spy.expectNone(undefined, { waitMs: 0 }), /#5 orders\.paid/);
    await spy.expectNone({ id: 'zzz' }, { waitMs: 1 });
    // before startSeq is not seen
    const later = new NatsStreamSpy(jsm as never, 'ORDERS', 7);
    await later.expectNone(undefined, { waitMs: 1 });
    assert.deepEqual(jsm.requests[0], { seq: 5, next_by_subj: '>' });
  });

  it('expect waits for a message stored later and names what it saw otherwise', async () => {
    const jsm = fakeJsm([{ seq: 1, subject: 'orders.paid', text: '{"id":"a"}' }]);
    const spy = new NatsStreamSpy(jsm as never, 'ORDERS', 1, 'orders.paid');
    setTimeout(() => jsm.log.push({ seq: 2, subject: 'orders.paid', text: '{"id":"late","total":10.5}' }), 40);
    const found = await spy.expect({ id: 'late', total: jsonNumber('10.5') }, { timeoutMs: 1_000, pollMs: 10 });
    assert.equal(found.seq, 2);
    await assert.rejects(
      spy.expect({ id: 'never' }, { timeoutMs: 60, pollMs: 10 }),
      /No JetStream message on ORDERS from seq 1 matching .*\(2 other\(s\)/,
    );
    assert.deepEqual(jsm.requests[0], { seq: 1, next_by_subj: 'orders.paid' });
  });

  it('skips sequences the server removed (a WorkQueue message taken by the service) and filters by subject', async () => {
    const jsm = fakeJsm([
      { seq: 3, subject: 'orders.paid', text: '{"id":"a"}' },
      { seq: 9, subject: 'orders.refunded', text: '{"id":"r"}' },
    ]);
    const spy = new NatsStreamSpy(jsm as never, 'ORDERS', 1, 'orders.refunded');
    await assert.rejects(spy.expectNone({ id: 'r' }, { waitMs: 0 }), /#9 orders\.refunded/);
    await new NatsStreamSpy(jsm as never, 'ORDERS', 4, 'orders.paid').expectNone(undefined, { waitMs: 0 });
  });

  it('an unanswerable request throws instead of passing', async () => {
    const jsm = fakeJsm([{ seq: 1, subject: 'orders.paid', text: '{}' }], ['orders.>'], () => new Error('timeout'));
    const spy = new NatsStreamSpy(jsm as never, 'ORDERS', 1);
    await assert.rejects(spy.expectNone(undefined, { waitMs: 50 }), /timeout/);
    await assert.rejects(spy.expect({ a: 1 }, { timeoutMs: 50 }), /timeout/);
  });
});

describe('ensureStreams compares subjects', () => {
  it('passes for the same subjects in any order and throws for a stream declared with other subjects', async () => {
    const fake = await startFakeNats();
    const nats = await Nats.connect(fake.url);
    try {
      Reflect.set(nats, 'jsm', fakeJsm([], ['orders.paid', 'orders.refunded']));
      await nats.ensureStreams([{ name: 'ORDERS', subjects: ['orders.refunded', 'orders.paid'] }]);
      await assert.rejects(
        nats.ensureStreams([{ name: 'ORDERS', subjects: ['orders.paid'] }]),
        /ORDERS already exists with subjects \[orders\.paid, orders\.refunded\], not the declared \[orders\.paid\]/,
      );
      await assert.rejects(
        nats.ensureStreams([{ name: 'ORDERS', subjects: ['orders.paid', 'orders.cancelled'] }]),
        /already exists with subjects/,
      );
    } finally {
      await nats.close();
      await fake.close();
    }
  });
});
