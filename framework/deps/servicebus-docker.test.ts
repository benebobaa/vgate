/**
 * ServiceBus against the real Azure Service Bus emulator, started the way an environment starts it: the catalog's own plan
 * (framework/env/generate.ts) for an `mssql` and a `servicebus` dependency, brought up by one `docker compose up` that
 * starts SQL Server and the emulator AT THE SAME TIME (as envUp does), then waited for with the lifecycle's own health
 * checks (SQL Server's exec check, the emulator's /health over HTTP through the edge). Skipped unless
 * VGATE_DOCKER_TESTS=1. The compose project is named m7asb-start, so every container and network it makes carries the
 * m7asb- prefix; `after` removes them.
 *
 * The service is another container (node, on the sealed network) running a plain rhea client of its own: it reaches the
 * emulator by name, sends, and receives with settlement, the way a service reads its queue. The helper under test runs on
 * the host through the edge's published port and must see what the service writes without taking it.
 *
 * What the emulator does, measured here and relied on by the helper (see the comments of the tests that pin it): a topic
 * numbers its messages from 1 in every subscription, without gaps; a peek on a topic itself answers "no content"; an
 * expired message is swept to the dead-letter queue (with its number) about once a minute and until then is still on the
 * subscription; the longest time to live it accepts is one hour.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import util from 'node:util';
import { join, resolve } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { parseEnvironment } from '../env/declare.ts';
import { plan, writeKindFiles, type Plan } from '../env/generate.ts';
import {
  compose,
  freePort,
  maskSecrets,
  randomSubnet,
  secretValuesOf,
  tailOf,
  waitAndSetUpDependencies,
  type ComposeTarget,
} from '../env/lifecycle.ts';
import { SERVICEBUS_SAS_KEY, servicebus } from '../env/catalog/servicebus.ts';
import { WriteRefused } from '../http/write-guard.ts';
import { RUN_DOCKER, docker } from './kind-container.ts';
import { GAP_GRACE_MS, ServiceBus } from './servicebus.ts';

const SVC_IMAGE = 'node:24.23.0-alpine3.24';
const ROOT = resolve(import.meta.dirname, '..', '..');

/** What the service does, as plain AMQP 1.0 + claims-based security, with no code of the helper's. */
const SERVICE_SCRIPT = `
import rhea from 'rhea';
import { createHmac, randomUUID } from 'node:crypto';
const [mode, entity, payload, wait = '8000'] = process.argv.slice(2);
const host = process.env.BUS_HOST, port = Number(process.env.BUS_PORT), key = process.env.BUS_KEY;
const done = (code, text) => { if (text) console.log(text); process.exit(code); };
setTimeout(() => done(2, 'timeout'), Number(wait) + 20000);
const connection = rhea.create_container().connect({ host, port, hostname: host, reconnect: false });
connection.on('error', (e) => done(3, 'connection error ' + e));
connection.on('disconnected', () => done(3, 'disconnected'));
async function authorize(audience) {
  const expiry = Math.floor(Date.now() / 1000) + 600;
  const sig = createHmac('sha256', key).update(encodeURIComponent(audience) + '\\n' + expiry).digest('base64');
  const token = 'SharedAccessSignature sr=' + encodeURIComponent(audience) + '&sig=' + encodeURIComponent(sig) + '&se=' + expiry + '&skn=RootManageSharedAccessKey';
  const replyTo = 'svc-' + randomUUID();
  const sender = connection.open_sender({ target: { address: '$cbs' } });
  const receiver = connection.open_receiver({ source: { address: '$cbs' }, target: { address: replyTo } });
  const answer = new Promise((resolve) => receiver.once('message', (c) => resolve(c.message.application_properties)));
  receiver.once('receiver_open', () => {});
  sender.once('sendable', () => sender.send({ message_id: randomUUID(), reply_to: replyTo, to: '$cbs', application_properties: { operation: 'put-token', type: 'servicebus.windows.net:sastoken', name: audience }, body: token }));
  const props = await answer;
  if (props['status-code'] !== 202 && props['status-code'] !== 200) done(4, 'cbs ' + JSON.stringify(props));
}
connection.once('connection_open', async () => {
  await authorize('sb://' + host + '/' + entity);
  if (mode === 'send') {
    const sender = connection.open_sender({ target: { address: entity } });
    sender.on('accepted', () => done(0, 'sent'));
    sender.on('rejected', () => done(5, 'rejected'));
    sender.once('sendable', () => {
      const { body, properties, messageId, ttl } = JSON.parse(payload);
      sender.send({ message_id: messageId, content_type: 'application/json', application_properties: properties ?? {}, ...(ttl ? { ttl } : {}), body: rhea.message.data_section(Buffer.from(body)) });
    });
  } else if (mode === 'burst') {
    // many messages down one link: 'prefix1' ... 'prefixN'. The emulator throttles a fast burst on a busy machine and
    // rejects some of it (seen on CI); a rejected message was not enqueued and gets no sequence number, so it is sent
    // again after a pause, as a client SDK does when the broker is busy.
    const { prefix, count } = JSON.parse(payload);
    const sender = connection.open_sender({ target: { address: entity } });
    const pending = Array.from({ length: count }, (_, i) => prefix + (i + 1));
    const ids = new Map();
    let accepted = 0, retries = 0;
    const pump = () => {
      while (sender.sendable() && pending.length > 0) {
        const id = pending.shift();
        ids.set(sender.send({ message_id: id, body: rhea.message.data_section(Buffer.from(id)) }), id);
      }
    };
    sender.on('sendable', pump);
    sender.on('accepted', () => { if (++accepted === count) done(0, 'sent ' + count); });
    sender.on('rejected', (c) => {
      if (++retries > count) return done(5, 'rejected');
      pending.unshift(ids.get(c.delivery));
      setTimeout(pump, 2000);
    });
  } else if (mode === 'peek') {
    // A raw peek of whatever path is named: what the emulator itself answers, with nothing of the helper's in between.
    const replyTo = 'peek-' + randomUUID();
    const sender = connection.open_sender({ target: { address: entity + '/$management' } });
    const receiver = connection.open_receiver({ source: { address: entity + '/$management' }, target: { address: replyTo } });
    receiver.once('message', (c) => {
      const p = c.message.application_properties;
      const found = c.message.body && c.message.body.messages;
      done(0, JSON.stringify({ status: p.statusCode ?? p['status-code'], count: found ? found.length : 0 }));
    });
    sender.once('sendable', () => sender.send({ message_id: randomUUID(), reply_to: replyTo, to: entity + '/$management', application_properties: { operation: 'com.microsoft:peek-message' }, body: rhea.types.wrap_map({ 'from-sequence-number': rhea.types.wrap_long(0), 'message-count': rhea.types.wrap_int(10) }) }));
  } else {
    const [count] = payload.split(',').map(Number);
    const seen = [];
    const receiver = connection.open_receiver({ source: { address: entity }, autoaccept: true, credit_window: 10 });
    receiver.on('message', (c) => {
      const raw = c.message.body;
      const content = raw && raw.content !== undefined ? raw.content : raw;
      seen.push({ id: c.message.message_id, body: Buffer.from(content).toString('utf8') });
      if (seen.length >= count) setTimeout(() => done(0, JSON.stringify(seen)), 300);
    });
    setTimeout(() => done(0, JSON.stringify(seen)), Number(wait));
  }
});
`;

const PROJECT = 'm7asb-start';
const SQL_NAME = 'sql';
const BUS_NAME = 'bus';
/** The compose project's containers (compose names them `<project>-<service>-1`). */
const SQL = `${PROJECT}-${SQL_NAME}-1`;
const BUS = `${PROJECT}-${BUS_NAME}-1`;

describe('servicebus on the real image', { skip: !RUN_DOCKER }, () => {
  let scriptDir = '';
  let envDir = '';
  let state: ComposeTarget;
  let planned: Plan;
  let connectionString = '';
  let internalConnectionString = '';
  const closers: Array<() => Promise<void>> = [];
  let healthySeconds = 0;

  /** The service, in a container of its own on the sealed network. */
  const service = (mode: 'send' | 'receive' | 'peek' | 'burst', entity: string, payload: string, waitMs = 8000) => {
    const run = docker(
      'run',
      '--rm',
      '--network',
      `${PROJECT}_sealed`,
      '--name',
      `m7asb-svc-${Date.now()}`,
      '-v',
      `${join(ROOT, 'node_modules')}:/work/node_modules:ro`,
      '-v',
      `${join(scriptDir, 'svc.mjs')}:/work/svc.mjs:ro`,
      '-w',
      '/work',
      '-e',
      `BUS_HOST=${BUS_NAME}`,
      '-e',
      'BUS_PORT=5672',
      '-e',
      `BUS_KEY=${SERVICEBUS_SAS_KEY}`,
      SVC_IMAGE,
      'node',
      'svc.mjs',
      mode,
      entity,
      payload,
      String(waitMs),
    );
    assert.equal(run.status, 0, `service ${mode} ${entity}: ${run.stdout}${run.stderr}`);
    return run.stdout.trim();
  };
  const serviceSend = (
    entity: string,
    body: string,
    properties: Record<string, unknown> = {},
    messageId = `svc-${Date.now()}`,
    ttl?: number,
  ) => assert.equal(service('send', entity, JSON.stringify({ body, properties, messageId, ttl })), 'sent');
  const serviceReceive = (entity: string, count: number, waitMs = 8000) =>
    JSON.parse(service('receive', entity, String(count), waitMs)) as Array<{ id: string; body: string }>;
  const serviceBurst = (entity: string, prefix: string, count: number) =>
    assert.equal(service('burst', entity, JSON.stringify({ prefix, count })), `sent ${count}`);
  const rawPeek = async (entity: string) => {
    for (let attempt = 0; ; attempt++) {
      const answer = JSON.parse(service('peek', entity, '')) as { status: number; count: number };
      // 503 is the emulator's throttling after the bursts above ("wait 10 seconds"): ask again once it has passed.
      if (answer.status !== 503 || attempt >= 3) return answer;
      await new Promise((resolve) => setTimeout(resolve, 11_000));
    }
  };

  before(async () => {
    scriptDir = mkdtempSync(join(tmpdir(), 'vgate-asb-svc-'));
    writeFileSync(join(scriptDir, 'svc.mjs'), SERVICE_SCRIPT);
    envDir = mkdtempSync(join(tmpdir(), 'vgate-asb-env-'));

    const decl = parseEnvironment(
      {
        // The "app" is never started: the plan wants one, and wiremock is already on the machine.
        app: { image: 'wiremock/wiremock:3.13.1', port: 8080, health: '/__admin/health' },
        dependencies: {
          [SQL_NAME]: { kind: 'mssql', acceptLicense: true },
          [BUS_NAME]: {
            kind: 'servicebus',
            acceptLicense: true,
            sqlServer: SQL_NAME,
            queues: ['orders', 'audit', 'bulk'],
            topics: [
              { name: 'events', subscriptions: ['billing'] },
              { name: 'gaps', subscriptions: ['svc'] },
              { name: 'expiry', subscriptions: ['svc'] },
              { name: 'bulkt', subscriptions: ['svc'] },
            ],
          },
        },
      },
      { service: ROOT, project: ROOT },
    )!;
    docker('compose', '-p', PROJECT, 'down', '-v', '--remove-orphans');
    const ports = new Map<string, number>();
    for (const key of ['edge.api', 'app', `${SQL_NAME}.main`, `${BUS_NAME}.main`, `${BUS_NAME}.http`])
      ports.set(key, await freePort());
    for (let attempt = 1; ; attempt++) {
      planned = plan({
        service: 'm7asb',
        runId: 'start',
        decl,
        hostPort: (key) => ports.get(key) ?? 0,
        subnet: randomSubnet(),
        envDir,
      });
      // The plan names its project vgate-<service>-<run>; this test's resources must all carry the m7asb- prefix.
      (planned.compose as { name: string }).name = PROJECT;
      const composeFile = join(envDir, 'compose.yaml');
      writeFileSync(composeFile, stringify(planned.compose));
      writeFileSync(join(envDir, 'edge.json'), JSON.stringify(planned.edgeConfig, null, 2));
      writeFileSync(join(envDir, 'Corefile'), planned.corefile);
      writeKindFiles(envDir, planned.files);
      state = { project: PROJECT, composeFile };
      // SQL Server and the emulator start in the same `up`, as envUp starts every dependency: the emulator is not
      // started after SQL Server is healthy.
      const started = Date.now();
      const up = await compose(state, ['up', '-d', '--remove-orphans', 'dns', 'edge', SQL_NAME, BUS_NAME]);
      if (up.code !== 0) {
        await compose(state, ['down', '-v', '--remove-orphans']);
        if (attempt < 3 && /overlap|Pool overlaps/i.test(up.out)) continue;
        throw new Error(`compose up failed: ${up.out}`);
      }
      // The lifecycle's own wait: SQL Server's exec check, the emulator's /health through the edge, then each kind's setup.
      await waitAndSetUpDependencies(planned.dependencies, planned.migrations, state);
      healthySeconds = (Date.now() - started) / 1000;
      break;
    }
    console.log(
      `servicebus: SQL Server and the emulator, started together, both healthy ${healthySeconds.toFixed(1)} s after compose up`,
    );
    connectionString = planned.external[BUS_NAME].connectionString;
    const busDep = planned.dependencies.find((d) => d.name === BUS_NAME)!;
    internalConnectionString = servicebus.exports(busDep.ctx.internal, busDep.ctx).connectionString;
  });

  // The emulator allows 10 concurrent connections to its namespace (documented quota), and answers more with a throttling
  // error: a test closes its connection when it is done.
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close().catch(() => undefined);
  });

  after(async () => {
    if (state) await compose(state, ['down', '-v', '--remove-orphans']);
    for (const dir of [envDir, scriptDir]) if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const helper = async (guard?: (operation: string) => void, cs = connectionString) => {
    const client = await ServiceBus.connect({ connectionString: cs }, guard);
    closers.push(() => client.close());
    return client;
  };

  it('starts alongside SQL Server, not after it: both came up from one compose up, and the emulator answers /health through the edge', async () => {
    assert.ok(healthySeconds > 0 && healthySeconds < 300, `healthy after ${healthySeconds} s`);
    const busDep = planned.dependencies.find((d) => d.name === BUS_NAME)!;
    const health = servicebus.health;
    if (!('http' in health)) throw new Error('servicebus health is an http check');
    const res = await fetch(`http://127.0.0.1:${busDep.hostPorts[health.http.port]}${health.http.path}`);
    assert.equal(res.status, 200);
    // the emulator's own log says what it did about the database it started alongside
    const logs = (await compose(state, ['logs', '--no-color', '--no-log-prefix', BUS_NAME])).out;
    assert.match(logs, /Creating database 'SbMessageContainerDatabase00001'/);
    for (const name of [BUS, SQL])
      assert.equal(docker('inspect', '-f', '{{.State.Running}}', name).stdout.trim(), 'true');
  });

  it('exports a connection string for the host and one for the app that name the emulator and its development key', () => {
    assert.match(
      connectionString,
      /^Endpoint=sb:\/\/127\.0\.0\.1:\d+;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;$/,
    );
    assert.equal(
      internalConnectionString,
      `Endpoint=sb://${BUS_NAME}:5672;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;`,
    );
  });

  it('the emulator prints the sa password and a connection string with it in its log, and the failure tail masks both', async () => {
    const saPassword = planned.dependencies.find((d) => d.name === SQL_NAME)!.kind.environment!(
      planned.dependencies.find((d) => d.name === SQL_NAME)!.ctx,
    ).MSSQL_SA_PASSWORD;
    const logs = (await compose(state, ['logs', '--no-color', '--no-log-prefix', BUS_NAME])).out;
    // Measured: the emulator's SQL setup logs `Data Source=<sql>,1433;User id=sa;Password=<sa password>;...`.
    assert.ok(
      logs.includes(`Password=${saPassword}`),
      'the real emulator logs the sa password (why the tail is masked)',
    );
    const masked = maskSecrets(tailOf(logs, 500), secretValuesOf(planned.dependencies));
    assert.ok(!masked.includes(saPassword), 'masked');
    assert.match(masked, /User id=sa;Password=\*\*\*;/);
  });

  it('a queue: sees what the service sent from inside the network, and the service still receives it', async () => {
    const client = await helper();
    await client.expectNone('orders', () => true, { waitMs: 500 });
    serviceSend('orders', '{"orderId":"o-1","amount":125000.50}', { tenant: 'shop' }, 'svc-order-1');
    const hit = await client.expect('orders', (m) => (m.value as { orderId?: string })?.orderId === 'o-1', {
      timeoutMs: 15_000,
    });
    assert.equal(hit.messageId, 'svc-order-1');
    assert.deepEqual(hit.properties, { tenant: 'shop' });
    assert.equal(String((hit.value as { amount: unknown }).amount), '125000.50');
    await assert.rejects(
      client.expectNone('orders', (m) => m.messageId === 'svc-order-1', { waitMs: 300 }),
      /Expected no Service Bus message on queue "orders"/,
    );
    await client.expectNone('orders', (m) => m.messageId === 'svc-order-other', { waitMs: 300 });
    // The helper looked twice and more: the service's consumer still gets the message, once.
    const received = serviceReceive('orders', 1);
    assert.deepEqual(
      received.map((m) => m.id),
      ['svc-order-1'],
      'nothing was stolen',
    );
    assert.deepEqual(serviceReceive('orders', 1, 1500), [], 'and it was delivered once');
    await client.expectNone('orders', () => true, { waitMs: 300 });
  });

  it('a topic: a spy sees what the service publishes, and the service subscription still receives every message', async () => {
    const client = await helper();
    const spy = await client.spy('events');
    serviceSend('events', '{"kind":"paid","orderId":"o-9"}', { source: 'svc' }, 'svc-event-1');
    serviceSend('events', 'second event', {}, 'svc-event-2');
    const first = await spy.expect((m) => (m.value as { kind?: string })?.kind === 'paid', { timeoutMs: 15_000 });
    assert.equal(first.messageId, 'svc-event-1');
    assert.deepEqual(first.properties, { source: 'svc' });
    await spy.expect((m) => m.body === 'second event');
    await spy.expectNone((m) => m.body === 'refund issued', { waitMs: 500 });
    // measured: one counter per topic, from 1, the same number in every subscription, no gap
    assert.deepEqual(
      spy.messages.map((m) => m.sequenceNumber),
      [first.sequenceNumber, first.sequenceNumber + 1],
    );
    const received = serviceReceive('events/Subscriptions/billing', 2);
    assert.deepEqual(
      received.map((m) => m.id).sort(),
      ['svc-event-1', 'svc-event-2'],
      'the billing subscription kept every message',
    );
    // The spy reads its own subscription: still there for a second spy that opens before the next message only.
    const later = await client.spy('events');
    await later.expectNone(() => true, { waitMs: 500 });
    serviceSend('events', 'third', {}, 'svc-event-3');
    await later.expect((m) => m.body === 'third', { timeoutMs: 15_000 });
    assert.equal(later.messages.length, 1, 'a spy opened later did not see what came before it');
    assert.deepEqual(
      serviceReceive('events/Subscriptions/billing', 1).map((m) => m.id),
      ['svc-event-3'],
    );
  });

  it('measured numbering: a fresh topic starts at 1 and counts without a gap, in every subscription', async () => {
    const client = await helper();
    const spy = await client.spy('events');
    for (const body of ['n1', 'n2', 'n3']) await client.send('events', body);
    await spy.expect((m) => m.body === 'n3', { timeoutMs: 15_000 });
    const numbers = spy.messages.map((m) => m.sequenceNumber);
    assert.deepEqual(
      numbers,
      numbers.map((_, i) => numbers[0] + i),
      'contiguous',
    );
    const own = await client.peek('events/Subscriptions/billing');
    const same = own.filter((m) => ['n1', 'n2', 'n3'].includes(m.body)).map((m) => m.sequenceNumber);
    assert.deepEqual(same, numbers, 'the same numbers in the service subscription');
    assert.equal(serviceReceive('events/Subscriptions/billing', 3).length, 3, 'drained, for the tests that follow');
    const fresh = await client.spy('gaps');
    await client.send('gaps', 'first of gaps');
    assert.equal(
      (await fresh.expect(() => true, { timeoutMs: 15_000 })).sequenceNumber,
      1,
      'a fresh topic numbers from 1',
    );
  });

  it('send feeds the service: the helper writes a queue message and a topic message the service then receives', async () => {
    const client = await helper();
    const { messageId } = await client.send('audit', { fed: 1 }, { properties: { origin: 'vgate' }, subject: 'fed' });
    assert.deepEqual(
      serviceReceive('audit', 1).map((m) => [m.id, m.body]),
      [[messageId, '{"fed":1}']],
    );
    const spy = await client.spy('events');
    await client.send('events', 'from the test', { messageId: 'test-event-1' });
    await spy.expect((m) => m.messageId === 'test-event-1' && m.contentType === 'text/plain', { timeoutMs: 15_000 });
    assert.deepEqual(
      serviceReceive('events/Subscriptions/billing', 1).map((m) => m.id),
      ['test-event-1'],
    );
  });

  it('the write guard refuses send on a shared environment, and sends nothing', async () => {
    const refuse = (operation: string) => {
      throw new WriteRefused('staging', `bus:${operation}`);
    };
    const client = await helper(refuse);
    await assert.rejects(client.send('orders', 'refused'), /bus:send/);
    await client.expectNone('orders', () => true, { waitMs: 300 });
    assert.deepEqual(serviceReceive('orders', 1, 1500), []);
  });

  it('paging: 150 messages on one entity (more than a peek page) are all read, from a queue and from a topic spy', async () => {
    const client = await helper();
    serviceBurst('bulk', 'q-', 150);
    const queued = await client.peek('bulk');
    assert.equal(queued.length, 150, 'every message of a queue past the first page');
    assert.equal((await client.expect('bulk', (m) => m.body === 'q-150', { timeoutMs: 15_000 })).body, 'q-150');
    await client.expectNone('bulk', (m) => m.body === 'q-151', { waitMs: 300 });
    await assert.rejects(
      client.expectNone('bulk', (m) => m.body === 'q-150', { waitMs: 300 }),
      /found q-150/,
    );
    const spy = await client.spy('bulkt');
    serviceBurst('bulkt', 't-', 150);
    assert.equal((await spy.expect((m) => m.body === 't-150', { timeoutMs: 15_000 })).body, 't-150');
    await spy.expectNone((m) => m.body === 't-151', { waitMs: 300 });
    assert.equal(spy.messages.length, 150);
    // a spy opened after 150 messages sits on the subscription starts from where the last one ended, not from 0
    const again = await client.spy('bulkt');
    await client.send('bulkt', 't-151');
    assert.equal((await again.expect(() => true, { timeoutMs: 15_000 })).body, 't-151');
  });

  it('a topic given to the queue API is refused (the emulator answers a peek on a topic with "no content")', async () => {
    // What the emulator itself says, asked over a raw link with nothing of the helper's in between:
    assert.deepEqual(
      await rawPeek('events'),
      { status: 204, count: 0 },
      'a topic peeked as a queue: no content, not an error',
    );
    assert.equal((await rawPeek('orders')).status, 204, 'an empty queue answers the same way');
    const client = await helper();
    await assert.rejects(
      client.expectNone('events', () => true, { waitMs: 300 }),
      /"events" is a topic, not a queue.*spy\("events"\)/s,
    );
    await assert.rejects(
      client.expect('events', () => true, { timeoutMs: 300 }),
      /is a topic, not a queue/,
    );
    await assert.rejects(client.peek('events'), /is a topic/);
    await client.expectNone('orders', () => true, { waitMs: 300 }); // a queue of the same emulator is fine
  });

  it('a message read from vgate-spy by another reader is a gap the spy refuses to explain away', async () => {
    const client = await helper();
    const spy = await client.spy('gaps');
    // `gaps` was numbered 1..n by the test above; the next messages are n+1, n+2.
    const before = (await client.peek('gaps/Subscriptions/vgate-spy')).length;
    serviceSend('gaps', 'taken', {}, 'gap-1');
    await spy.expect((m) => m.messageId === 'gap-1', { timeoutMs: 15_000 });
    assert.equal((await client.peek('gaps/Subscriptions/vgate-spy')).length, before + 1);
    const late = await client.spy('gaps');
    serviceSend('gaps', 'removed before the spy looks', {}, 'gap-2');
    // another reader takes everything on vgate-spy (the receiver's credit window pulls more than one)
    assert.ok(
      serviceReceive('gaps/Subscriptions/vgate-spy', 3).some((m) => m.id === 'gap-2'),
      'another reader takes gap-2 from vgate-spy',
    );
    serviceSend('gaps', 'after', {}, 'gap-3');
    await assert.rejects(
      late.expectNone((m) => m.messageId === 'gap-2', { waitMs: 300 }),
      /left "vgate-spy" before the spy saw them/,
    );
  });

  it('a message with a short time to live that left the subscription before the spy looked is never reported absent', async () => {
    // Review finding 1: vgate-spy is declared with dead-lettering on expiry, so the message lands in
    // vgate-spy/$DeadLetterQueue (with its number); until the emulator's sweep (about once a minute) it is still on the
    // subscription. Either way the spy sees it, and expectNone fails.
    const client = await helper();
    const early = await client.spy('expiry');
    const watching = await client.spy('expiry'); // does not look until the message has been swept
    serviceSend('expiry', 'expiring', {}, 'ttl-1', 2000);
    serviceSend('expiry', 'plain', {}, 'ttl-2');
    await new Promise((resolve) => setTimeout(resolve, 3000)); // past the 2 s time to live
    await assert.rejects(
      early.expectNone((m) => m.messageId === 'ttl-1', { waitMs: 300 }),
      /Expected no Service Bus message on topic "expiry", got/,
    );
    // wait for the sweep: the message moves to the dead-letter queue with the number it had
    const dead = 'expiry/Subscriptions/vgate-spy/$DeadLetterQueue';
    let waited = 0;
    for (; waited < 120; waited += 2) {
      if ((await client.peek(dead)).some((m) => m.messageId === 'ttl-1')) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    const moved = (await client.peek(dead)).find((m) => m.messageId === 'ttl-1');
    assert.ok(moved, `swept to the dead-letter queue within ${waited} s`);
    console.log(
      `servicebus: an expired message reached vgate-spy/$DeadLetterQueue ${waited + 3} s after it was sent (ttl 2 s)`,
    );
    const onSubscription = (await client.peek('expiry/Subscriptions/vgate-spy')).map((m) => m.messageId);
    assert.ok(!onSubscription.includes('ttl-1'), 'and it left the subscription');
    // the spy that read it before the sweep still has it; the one that looks only now finds it in the dead-letter queue
    await assert.rejects(
      early.expectNone((m) => m.messageId === 'ttl-1', { waitMs: 300 }),
      /got/,
    );
    const found = await watching.expect((m) => m.messageId === 'ttl-1', { timeoutMs: 5000 });
    assert.equal(found.deadLettered, true);
    assert.equal(found.sequenceNumber, moved.sequenceNumber);
    await assert.rejects(
      watching.expectNone((m) => m.messageId === 'ttl-1', { waitMs: 300 }),
      /got/,
    );
    await watching.expectNone((m) => m.messageId === 'never-sent', { waitMs: GAP_GRACE_MS + 500 });
  });

  it('never passes by default: a queue or a topic that does not exist is an error, not an empty one', async () => {
    const client = await helper();
    await assert.rejects(client.expectNone('ordres'), /ordres/);
    await assert.rejects(
      client.expect('ordres', () => true, { timeoutMs: 500 }),
      /ordres/,
    );
    await assert.rejects(client.spy('evnts'), /cannot spy on topic "evnts"/);
  });

  it('no secret in any error the real emulator provokes: the key and a token built from it never appear', async () => {
    // The emulator accepts any key (it checks nothing of the token), so a wrong key is not an error to provoke here; it
    // is covered against a fake that refuses it (servicebus.test.ts). What is checked here is every failure this emulator
    // does produce: a missing queue, a missing topic, a missing send target, a name that is no name.
    const client = await helper();
    const messages: string[] = [];
    for (const attempt of [
      () => client.expectNone('ordres'),
      () => client.expect('ordres', () => true, { timeoutMs: 300 }),
      () => client.spy('evnts'),
      () => client.spy('orders'),
      () => client.send('nowhere', 'x'),
      () => client.peek('orders; drop'),
    ]) {
      await assert.rejects(attempt(), (error: Error) => {
        messages.push(error.message);
        return true;
      });
    }
    assert.equal(messages.length, 6);
    for (const message of messages) {
      assert.ok(!message.includes(SERVICEBUS_SAS_KEY), message);
      assert.ok(!/sig=|SharedAccessSignature|SharedAccessKey/.test(message), message);
    }
    assert.match(messages[0], /ordres.*could not be found/s);
    assert.ok(!util.inspect(client).includes(SERVICEBUS_SAS_KEY));
  });

  it('opens a link to every entity without a MaxListenersExceededWarning', async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error) => void warnings.push(warning.name);
    process.on('warning', onWarning);
    try {
      const client = await helper();
      for (const queue of ['orders', 'audit', 'bulk'])
        await client.expectNone(queue, () => true, { waitMs: 1 }).catch(() => undefined);
      for (const topic of ['events', 'gaps', 'expiry', 'bulkt']) await client.spy(topic);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('warning', onWarning);
    }
    assert.ok(!warnings.includes('MaxListenersExceededWarning'), warnings.join(','));
  });

  it('reports what the two containers cost', () => {
    const stats = docker(
      'stats',
      '--no-stream',
      '--format',
      '{{.Name}} {{.MemUsage}} {{.CPUPerc}}',
      BUS,
      SQL,
    ).stdout.trim();
    console.log(`servicebus memory (emulator + SQL Server): ${stats.replaceAll('\n', ' | ')}`);
    assert.match(stats, new RegExp(BUS));
  });
});
