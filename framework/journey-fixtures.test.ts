import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { APIRequestContext } from '@playwright/test';
import { stringify } from 'yaml';
import { Db } from './db/postgres.ts';
import { CallRecorder } from './http/client.ts';
import type { OpenApiContract } from './http/openapi.ts';
import { WriteRefused } from './http/write-guard.ts';
import {
  buildJourneyMembers,
  buildJourneyStubs,
  eventually,
  guardJourneyRequest,
  JourneyFaults,
  journeyFaultProxies,
  journeyKafkaDeps,
  journeyMailApiUrl,
  journeyStubSpecs,
  loadJourneyRuntime,
  memberDbConfig,
  memberServiceConfig,
  sealedOnlyError,
} from './journey.ts';
import { journeyStatePath, type JourneyEnvState } from './journey/env.ts';
import { statePath } from './env/lifecycle.ts';

const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

const OPENAPI = stringify({
  openapi: '3.1.0',
  info: { title: 'Test', version: '1.0.0' },
  paths: {
    '/health': { get: { responses: { '200': { description: 'ok' } } } },
    '/orders': { post: { responses: { '201': { description: 'created' } } } },
    '/orders/{id}': {
      put: { responses: { '200': { description: 'ok' } } },
      patch: { responses: { '200': { description: 'ok' } } },
      delete: { responses: { '204': { description: 'deleted' } } },
    },
    '/refunds': { post: { responses: { '200': { description: 'ok' } } } },
    '/charges': { post: { responses: { '200': { description: 'ok' } } } },
  },
});

const EVENT_SCHEMA = JSON.stringify({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string' } },
});

function makeProject(withJourneyState = true, withStaleServiceState = false): { root: string; reports: string } {
  const root = mkdtempSync(join(tmpdir(), 'vgate-jfix-'));
  temps.push(root);
  const reports = join(root, 'reports');
  const files: Record<string, string> = {
    'vgate.yaml': 'servicesDir: services\nreportsDir: reports\n',
    'services/orders/openapi.yaml': OPENAPI,
    'services/orders/deps/payments.openapi.yaml': OPENAPI,
    'services/orders/deps/events/orders.created.schema.json': EVENT_SCHEMA,
    'services/orders/service.yaml': stringify({
      name: 'orders',
      spec: 'openapi.yaml',
      environment: {
        app: {
          image: 'shop/orders:dev',
          port: 8091,
          health: '/health',
          env: { DB: '{db.url}', PAY: '{payments.url}' },
        },
        dependencies: {
          db: { kind: 'postgres', options: { database: 'orders' } },
          events: { kind: 'kafka', topics: { 'orders.created': { partitions: 3 } } },
          payments: { kind: 'wiremock', faults: true },
          mail: { kind: 'mailpit' },
        },
      },
      environments: {
        local: {
          disposable: true,
          baseUrl: '{app.url}',
          auth: { header: 'X-Api-Key', scheme: '' },
          db: { url: '{db.url}', schema: 'public' },
          users: { clerk: { token: 'local-clerk-key' } },
          dependencies: {
            payments: { kind: 'http-stub', adminUrl: '{payments.adminUrl}', contract: 'deps/payments.openapi.yaml' },
            events: {
              kind: 'kafka',
              brokers: ['{events.brokers}'],
              topics: { 'orders.created': { schema: 'deps/events/orders.created.schema.json' } },
            },
            mail: { kind: 'mailpit', apiUrl: '{mail.apiUrl}' },
          },
        },
      },
    }),
    'services/payments/openapi.yaml': OPENAPI,
    'services/payments/deps/acquirer.openapi.yaml': OPENAPI,
    'services/payments/deps/events/payments.captured.schema.json': EVENT_SCHEMA,
    'services/payments/service.yaml': stringify({
      name: 'payments',
      spec: 'openapi.yaml',
      environment: {
        app: { image: 'shop/payments:dev', port: 8092, health: '/health', env: { ACQ: '{acquirer.url}' } },
        dependencies: {
          db: { kind: 'postgres', options: { database: 'payments' } },
          events: { kind: 'kafka', topics: { 'payments.captured': { partitions: 3 } } },
          acquirer: { kind: 'wiremock', faults: true },
        },
      },
      environments: {
        local: {
          disposable: true,
          baseUrl: '{app.url}',
          db: { url: '{db.url}' },
          users: { service: { token: 'local-pay-key' } },
          dependencies: {
            acquirer: {
              kind: 'http-stub',
              adminUrl: '{acquirer.adminUrl}',
              contract: 'deps/acquirer.openapi.yaml',
              proxy: '{acquirer.proxy}',
            },
            proxies: { kind: 'toxiproxy', url: '{edge.api}' },
            events: {
              kind: 'kafka',
              brokers: ['{events.brokers}'],
              topics: { 'payments.captured': { schema: 'deps/events/payments.captured.schema.json' } },
            },
          },
        },
      },
    }),
    'services/checkout/journey.yaml': stringify({
      name: 'checkout',
      title: 'Customer checks out and payment is captured',
      members: {
        orders: { service: 'orders' },
        payments: { service: 'payments' },
      },
      wiring: { 'orders.payments': 'payments' },
      shared: [['orders.events', 'payments.events']],
      environments: {
        local: {},
        sit: {
          members: {
            orders: {
              baseUrl: 'https://orders.sit.example.test',
              users: { clerk: { token: '${SIT_ORDERS_KEY:-sit-fallback}' } },
              allowWrites: ['POST /orders'],
            },
            payments: {
              baseUrl: 'https://payments.sit.example.test',
              users: { service: { token: 'sit-pay-key' } },
            },
          },
        },
      },
    }),
  };

  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }

  if (withStaleServiceState) {
    // A stale, incomplete single-service state with DIFFERENT ports and missing placeholders:
    // neither readJourney nor any journey fixture may read or break on it.
    const stalePath = statePath(reports, 'orders');
    mkdirSync(dirname(stalePath), { recursive: true });
    writeFileSync(
      stalePath,
      JSON.stringify({
        schema: 'vgate.env/1',
        service: 'orders',
        runId: 'stale',
        project: 'vgate-orders-stale',
        composeFile: join(reports, 'env/orders/compose.yaml'),
        sealed: true,
        appInside: true,
        external: {
          app: { url: 'http://127.0.0.1:19999', port: '19999' },
          db: { url: 'postgres://app:app@127.0.0.1:19998/orders' },
          events: { brokers: '127.0.0.1:19997' },
          mail: { apiUrl: 'http://127.0.0.1:19996' },
          edge: { api: 'http://127.0.0.1:19995' },
        },
        published: [],
        addresses: {},
        startedAt: new Date().toISOString(),
      }),
    );
  }

  if (withJourneyState) {
    const state: JourneyEnvState = {
      schema: 'vgate.journey-env/1',
      journey: 'checkout',
      runId: 'r1',
      project: 'vgate-journey_checkout_r1',
      composeFile: join(reports, 'env/journey-checkout/compose.yaml'),
      edgeApi: 'http://127.0.0.1:42001',
      edges: [{ from: 'orders', dependency: 'payments', to: 'payments', proxy: 'orders-payments' }],
      members: {
        orders: {
          image: 'shop/orders:dev',
          digest: null,
          external: {
            edge: { api: 'http://127.0.0.1:42001' },
            app: { url: 'http://127.0.0.1:42010', port: '42010' },
            db: { url: 'postgres://app:app@127.0.0.1:42011/orders' },
            events: { brokers: '127.0.0.1:42012' },
            mail: { apiUrl: 'http://127.0.0.1:42013' },
          },
        },
        payments: {
          image: 'shop/payments:dev',
          digest: null,
          external: {
            edge: { api: 'http://127.0.0.1:42001' },
            app: { url: 'http://127.0.0.1:42020', port: '42020' },
            db: { url: 'postgres://app:app@127.0.0.1:42021/payments' },
            events: { brokers: '127.0.0.1:42012' },
            acquirer: { adminUrl: 'http://127.0.0.1:42022', proxy: 'payments-acquirer' },
          },
        },
      },
      startedAt: new Date().toISOString(),
    };
    const path = journeyStatePath(reports, 'checkout');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(state, null, 2));
  }

  return { root, reports };
}

describe('journey fixtures on a shared environment (TEST_ENV != local)', () => {
  it('throws `<fixture> needs the sealed environment (tag the test @sealed)` for every sealed-only fixture', () => {
    const { root } = makeProject(false);
    const ctx = loadJourneyRuntime({ journeyName: 'checkout', envName: 'sit', projectRoot: root });
    assert.equal(ctx.sealed, false);
    assert.equal(ctx.state, undefined);

    assert.throws(() => journeyKafkaDeps(ctx), /events needs the sealed environment \(tag the test @sealed\)/);
    assert.throws(() => journeyMailApiUrl(ctx), /mail needs the sealed environment \(tag the test @sealed\)/);
    assert.throws(() => journeyStubSpecs(ctx), /stubs needs the sealed environment \(tag the test @sealed\)/);
    assert.throws(
      () => buildJourneyStubs(ctx, new Map()),
      /stubs needs the sealed environment \(tag the test @sealed\)/,
    );
    assert.throws(
      () => memberDbConfig(ctx, ctx.journey.members[0]),
      /members\.orders\.db needs the sealed environment \(tag the test @sealed\)/,
    );
    assert.equal(sealedOnlyError('faults').message, 'faults needs the sealed environment (tag the test @sealed)');

    // Building `members` for `members.orders.api` succeeds on a shared env; touching `.db` throws.
    const fakeRequest = {} as APIRequestContext;
    const { members } = buildJourneyMembers(
      ctx,
      fakeRequest,
      new Map<string, OpenApiContract>(),
      new Map<string, Db>(),
      () => new CallRecorder(undefined, 'test'),
    );
    assert.ok(members.orders.api, 'members.orders.api works on a shared environment');
    assert.throws(() => members.orders.db, /members\.orders\.db needs the sealed environment \(tag the test @sealed\)/);
  });

  it('uses journey.yaml environments.<env> baseUrl, users, allowWrites and disposable: false while enforcing the write guard', async () => {
    const { root } = makeProject(false);
    const ctx = loadJourneyRuntime({ journeyName: 'checkout', envName: 'sit', projectRoot: root });
    const ordersCfg = memberServiceConfig(ctx, ctx.journey.members[0], { SIT_ORDERS_KEY: 'live-sit-token' });
    assert.equal(ordersCfg.env.baseUrl, 'https://orders.sit.example.test');
    assert.deepEqual(ordersCfg.env.users, { clerk: { token: 'live-sit-token' } });
    assert.deepEqual(ordersCfg.env.auth, { header: 'X-Api-Key', scheme: '' });
    assert.equal(ordersCfg.env.disposable, false);
    assert.deepEqual(ordersCfg.env.allowWrites, ['POST /orders']);

    // ApiClient on a shared env allows GET and allowWrites (POST /orders), refuses DELETE/PUT/PATCH and unlisted POST.
    const sent: string[] = [];
    const fakeReq = {
      fetch: (url: string, init?: { method?: string }) => {
        sent.push(`${init?.method ?? 'GET'} ${url}`);
        return Promise.resolve({
          status: () => (init?.method === 'POST' ? 201 : 200),
          headers: () => ({}),
          text: () => Promise.resolve(''),
        });
      },
      post: (url: string) => {
        sent.push(`POST ${url}`);
        return Promise.resolve({});
      },
      delete: (url: string) => {
        sent.push(`DELETE ${url}`);
        return Promise.resolve({});
      },
    } as unknown as APIRequestContext;

    const { members } = buildJourneyMembers(
      ctx,
      fakeReq,
      new Map<string, OpenApiContract>(),
      new Map<string, Db>(),
      () => new CallRecorder(undefined, 'test'),
    );
    await members.orders.api.as('clerk').get('/health');
    await members.orders.api.as('clerk').post('/orders', { body: {} });
    assert.equal(sent.length, 2);

    await assert.rejects(
      () => members.orders.api.as('clerk').delete('/orders/{id}', { params: { id: '1' } }),
      WriteRefused,
    );
    await assert.rejects(
      () => members.orders.api.as('clerk').put('/orders/{id}', { params: { id: '1' }, body: {} }),
      WriteRefused,
    );
    await assert.rejects(
      () => members.orders.api.as('clerk').patch('/orders/{id}', { params: { id: '1' }, body: {} }),
      WriteRefused,
    );
    await assert.rejects(() => members.orders.api.as('clerk').post('/refunds', { body: {} }), WriteRefused);
    // Refused calls never reached request.fetch.
    assert.equal(sent.length, 2);

    // Playwright `request` fixture guard allows member's allowWrites and refuses other operations & other hosts.
    const guarded = guardJourneyRequest(
      fakeReq,
      ctx,
      ctx.journey.members.map((m) => memberServiceConfig(ctx, m)),
    );
    await guarded.post('https://orders.sit.example.test/orders');
    await assert.rejects(() => guarded.delete('https://orders.sit.example.test/orders/1'), WriteRefused);
    await assert.rejects(() => guarded.post('https://other-host.example.test/orders'), WriteRefused);
  });

  it('drops placeholder-bearing local origin and refuses placeholder-bearing local auth on shared environments', () => {
    const { root } = makeProject(false, true);
    const ctx = loadJourneyRuntime({ journeyName: 'checkout', envName: 'sit', projectRoot: root });
    const orders = structuredClone(ctx.journey.members[0]);
    orders.config!.env.origin = '{app.url}';
    const cfg = memberServiceConfig(ctx, orders);
    assert.equal(cfg.env.origin, undefined);

    const withAuthPlaceholder = structuredClone(ctx.journey.members[0]);
    withAuthPlaceholder.config!.env.auth = {
      session: { login: { path: '/login', body: { url: '{idp.url}' } }, cookie: 'sid' },
    };
    assert.throws(
      () => memberServiceConfig(ctx, withAuthPlaceholder),
      /local auth config uses a sealed placeholder and cannot be used on shared environment sit/,
    );
  });
});

describe('journey fixtures on a sealed environment (TEST_ENV = local)', () => {
  it('resolves local origin, keycloak, users and auth placeholders against journey state and throws when missing', () => {
    const { root } = makeProject(true, true);
    const ctx = loadJourneyRuntime({ journeyName: 'checkout', envName: 'local', projectRoot: root });
    ctx.state!.members.orders.external.idp = { url: 'http://127.0.0.1:42099' };

    const orders = structuredClone(ctx.journey.members[0]);
    orders.config!.env.origin = '{app.url}';
    orders.config!.env.keycloak = { url: '{idp.url}', realm: 'shop', clientId: 'orders' };
    const cfg = memberServiceConfig(ctx, orders);
    assert.equal(cfg.env.origin, 'http://127.0.0.1:42010');
    assert.equal(cfg.env.keycloak?.url, 'http://127.0.0.1:42099');
    assert.equal(cfg.env.disposable, true);

    const missing = structuredClone(ctx.journey.members[0]);
    missing.config!.env.origin = '{ghost.url}';
    assert.throws(() => memberServiceConfig(ctx, missing), /unknown placeholder \{ghost\.url\}/);
  });
  it('refuses when the sealed journey environment is not up', () => {
    const { root } = makeProject(false);
    assert.throws(
      () => loadJourneyRuntime({ journeyName: 'checkout', envName: 'local', projectRoot: root }),
      /sealed environment is not up.*vgate up --journey checkout/,
    );
  });

  it('reads exclusively from journey state and never from a stale single-service state file', () => {
    const { root } = makeProject(true, true);
    const ctx = loadJourneyRuntime({ journeyName: 'checkout', envName: 'local', projectRoot: root });

    const ordersSvc = memberServiceConfig(ctx, ctx.journey.members[0]);
    assert.equal(ordersSvc.env.baseUrl, 'http://127.0.0.1:42010');
    assert.deepEqual(ordersSvc.env.users, { clerk: { token: 'local-clerk-key' } });

    const ordersDb = memberDbConfig(ctx, ctx.journey.members[0]);
    assert.equal(ordersDb.url, 'postgres://app:app@127.0.0.1:42011/orders');
    assert.equal(ordersDb.schema, 'public');

    const kafka = journeyKafkaDeps(ctx);
    assert.deepEqual(Object.keys(kafka), ['orders-events']);
    assert.deepEqual(kafka['orders-events'].brokers, ['127.0.0.1:42012']);
    assert.deepEqual(Object.keys(kafka['orders-events'].topics).sort(), ['orders.created', 'payments.captured']);

    assert.equal(journeyMailApiUrl(ctx), 'http://127.0.0.1:42013');
  });

  it('exposes only unwired third-party stubs and refuses wired dependencies', () => {
    const { root } = makeProject(true);
    const ctx = loadJourneyRuntime({ journeyName: 'checkout', envName: 'local', projectRoot: root });
    const { proxy } = buildJourneyStubs(ctx, new Map());

    // Wired dependency must NOT be stubbable: never silently fall back to a stub.
    assert.throws(() => proxy.orders.payments, /wired to "payments", not a stub/);
    // Unwired third-party stub IS exposed with its journey-state adminUrl.
    assert.equal(proxy.payments.acquirer.name, 'payments.acquirer');
    assert.throws(() => proxy.ghost, /No journey member "ghost"/);
  });

  it('validates proxy names on JourneyFaults against the journey edge proxies', async () => {
    const { root } = makeProject(true);
    const ctx = loadJourneyRuntime({ journeyName: 'checkout', envName: 'local', projectRoot: root });
    const proxies = journeyFaultProxies(ctx.state!);
    assert.ok(proxies.includes('orders-payments'));
    assert.ok(proxies.includes('payments-acquirer'));
    assert.ok(proxies.includes('orders-app'));
    assert.ok(proxies.includes('payments-app'));

    const faults = new JourneyFaults(ctx.state!.edgeApi, proxies);
    await assert.rejects(() => faults.down('nonexistent-proxy'), /Unknown edge proxy "nonexistent-proxy"/);
  });
});

describe('eventually()', () => {
  it('polls until the condition stops throwing and returns the value', async () => {
    let tries = 0;
    const val = await eventually(
      () => {
        tries++;
        if (tries < 3) throw new Error(`not yet (${tries})`);
        return 'booked';
      },
      { timeoutMs: 2000, intervalMs: 10 },
    );
    assert.equal(val, 'booked');
    assert.equal(tries, 3);
  });

  it('throws with the last error when the deadline expires', async () => {
    await assert.rejects(
      () =>
        eventually(
          () => {
            throw new Error('still pending');
          },
          { timeoutMs: 60, intervalMs: 15 },
        ),
      /eventually\(\) timed out after 60ms: still pending/,
    );
  });
});
