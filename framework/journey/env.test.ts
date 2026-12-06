/**
 * Integration test for a sealed cross-service journey environment with real Docker Compose + CoreDNS + Toxiproxy.
 * Skipped unless VGATE_DOCKER_TESTS=1. Always cleans up via `journeyDown` in finally.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { readJourney } from './config.ts';
import {
  journeyDown,
  journeyEdgeBytes,
  journeyOutbound,
  journeyStatePath,
  journeyStatus,
  journeyUp,
  readJourneyEdgeBytes,
  readJourneyOutbound,
  readJourneyState,
  readSettledEdgeBytes,
  type JourneyEnvState,
} from './env.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

const DOCKERFILE = [
  'FROM node:22.20.0-alpine3.22',
  'WORKDIR /app',
  'COPY server.mjs ./',
  'USER node',
  'CMD ["node", "server.mjs"]',
].join('\n');

const PAYMENTS_SERVER = `
import { createServer } from 'node:http';
const port = Number(process.env.PORT ?? 8082);
createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === 'POST' && req.url === '/charge') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ charged: true, from: 'payments', orderId: body.orderId ?? null }));
    return;
  }
  res.writeHead(404);
  res.end();
}).listen(port, '0.0.0.0');
`;

const ORDERS_SERVER = `
import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
const port = Number(process.env.PORT ?? 8081);
const paymentsUrl = process.env.PAYMENTS_URL;
createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === 'POST' && req.url === '/checkout') {
    const upstream = await fetch(paymentsUrl + '/charge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: 'ord-1' }),
    });
    const payment = await upstream.json();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ order: 'ok', payment }));
    return;
  }
  if (req.url === '/phone-home') {
    try {
      await lookup('outside.example.invalid');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ blocked: false }));
    } catch {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ blocked: true }));
    }
    return;
  }
  res.writeHead(404);
  res.end();
}).listen(port, '0.0.0.0');
`;

const OPENAPI = stringify({
  openapi: '3.1.0',
  info: { title: 'Fixture', version: '1.0.0' },
  paths: { '/health': { get: { responses: { '200': { description: 'ok' } } } } },
});

function createFixtureProject(): { root: string; reports: string } {
  const root = mkdtempSync(join(tmpdir(), 'vgate-jdocker-'));
  temps.push(root);
  const reports = join(root, 'reports');
  const files: Record<string, string> = {
    'vgate.yaml': 'servicesDir: services\nreportsDir: reports\n',
    'services/orders/openapi.yaml': OPENAPI,
    'services/orders/deps/payments.openapi.yaml': OPENAPI,
    'services/orders/app/Dockerfile': DOCKERFILE,
    'services/orders/app/server.mjs': ORDERS_SERVER,
    'services/orders/service.yaml': stringify({
      name: 'orders',
      spec: 'openapi.yaml',
      environment: {
        app: {
          build: { context: 'services/orders/app' },
          port: 8081,
          health: '/health',
          env: { PORT: '8081', PAYMENTS_URL: '{payments.url}' },
        },
        dependencies: {
          payments: { kind: 'wiremock', faults: false },
        },
      },
      environments: {
        local: {
          disposable: true,
          baseUrl: '{app.url}',
          users: {},
          dependencies: {
            payments: { kind: 'http-stub', adminUrl: '{payments.adminUrl}', contract: 'deps/payments.openapi.yaml' },
          },
        },
      },
    }),
    'services/payments/openapi.yaml': OPENAPI,
    'services/payments/app/Dockerfile': DOCKERFILE,
    'services/payments/app/server.mjs': PAYMENTS_SERVER,
    'services/payments/service.yaml': stringify({
      name: 'payments',
      spec: 'openapi.yaml',
      environment: {
        app: {
          build: { context: 'services/payments/app' },
          port: 8082,
          health: '/health',
          env: { PORT: '8082' },
        },
        dependencies: {},
      },
      environments: {
        local: { disposable: true, baseUrl: '{app.url}', users: {} },
      },
    }),
    'services/mini-checkout/journey.yaml': stringify({
      name: 'mini-checkout',
      title: 'Orders calls payments through the wired edge proxy',
      members: {
        orders: { service: 'orders' },
        payments: { service: 'payments' },
      },
      wiring: { 'orders.payments': 'payments' },
      environments: { local: {} },
    }),
  };

  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return { root, reports };
}

function sampleState(composeFile: string): JourneyEnvState {
  return {
    schema: 'vgate.journey-env/1',
    journey: 'mini-checkout',
    runId: 'r1',
    project: 'vgate-journey_mini-checkout_r1',
    composeFile,
    edgeApi: 'http://127.0.0.1:44444',
    edges: [{ from: 'orders', dependency: 'payments', to: 'payments', proxy: 'orders-payments' }],
    members: {
      orders: { image: 'shop/orders:dev', digest: null, external: {} },
      payments: { image: 'shop/payments:dev', digest: null, external: {} },
    },
    startedAt: '2026-12-07T00:00:00.000Z',
  };
}

function metricsBody(counts: Record<string, number>): string {
  return Object.entries(counts)
    .map(
      ([proxy, bytes]) =>
        `toxiproxy_proxy_received_bytes_total{direction="upstream",listener="0.0.0.0:30000",proxy="${proxy}",upstream="x:80"} ${bytes}`,
    )
    .join('\n');
}

describe('readSettledEdgeBytes (unit, no Docker)', () => {
  it('flushes enabled proxies only and waits until two /metrics reads >= 250ms apart match', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    // Simulate Toxiproxy link goroutine finishing AFTER disable returns: read 1 sees 0, read 2 sees 420, read 3 sees 420.
    const snapshots = [
      { 'orders-payments': 0, 'orders-app': 100 },
      { 'orders-payments': 420, 'orders-app': 100 },
      { 'orders-payments': 420, 'orders-app': 100 },
    ];
    let metricReads = 0;
    const readTimes: number[] = [];

    const fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ method, url, body });
      if (url.endsWith('/proxies')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              'orders-payments': { enabled: true },
              'orders-app': { enabled: true },
              'payments-app': { enabled: false },
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes('/proxies/')) {
        return Promise.resolve(new Response('{}', { status: 200 }));
      }
      if (url.endsWith('/metrics')) {
        readTimes.push(now);
        const snap = snapshots[Math.min(metricReads++, snapshots.length - 1)];
        return Promise.resolve(new Response(metricsBody(snap), { status: 200 }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    }) as typeof fetch;

    const result = await readSettledEdgeBytes(
      'http://127.0.0.1:44444',
      ['orders-payments', 'orders-app', 'payments-app'],
      {
        fetchFn,
        nowFn: () => now,
        sleepFn: (ms) => {
          sleeps.push(ms);
          now += ms;
          return Promise.resolve();
        },
      },
    );

    assert.deepEqual(result, { 'orders-payments': 420, 'orders-app': 100, 'payments-app': 0 });
    assert.equal(metricReads, 3);
    // Final two identical reads were at least 250ms apart.
    assert.ok(readTimes[2] - readTimes[1] >= 250);
    // Already-disabled `payments-app` was NOT toggled; enabled proxies were disabled then re-enabled.
    assert.ok(!calls.some((c) => c.url.includes('/proxies/payments-app')));
    assert.ok(calls.some((c) => c.url.endsWith('/proxies/orders-payments') && c.body === '{"enabled":false}'));
    assert.ok(calls.some((c) => c.url.endsWith('/proxies/orders-payments') && c.body === '{"enabled":true}'));
  });

  it('throws when counters do not settle before the deadline', async () => {
    let now = 0;
    let tick = 0;
    const fetchFn = ((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/proxies')) return Promise.resolve(new Response('{}', { status: 200 }));
      return Promise.resolve(new Response(metricsBody({ 'orders-payments': ++tick * 10 }), { status: 200 }));
    }) as typeof fetch;

    await assert.rejects(
      () =>
        readSettledEdgeBytes('http://127.0.0.1:44444', ['orders-payments'], {
          fetchFn,
          timeoutMs: 1000,
          nowFn: () => now,
          sleepFn: (ms) => {
            now += ms;
            return Promise.resolve();
          },
        }),
      /did not settle within 1000ms/,
    );
  });

  it('throws on any non-ok /proxies, disable, or enable response', async () => {
    const failOn =
      (match: (url: string, body?: string) => boolean, status = 500): typeof fetch =>
      (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const body = typeof init?.body === 'string' ? init.body : undefined;
        if (match(url, body)) return Promise.resolve(new Response('boom', { status }));
        if (url.endsWith('/proxies'))
          return Promise.resolve(
            new Response(JSON.stringify({ 'orders-payments': { enabled: true } }), { status: 200 }),
          );
        return Promise.resolve(new Response('{}', { status: 200 }));
      };

    await assert.rejects(
      () =>
        readSettledEdgeBytes('http://127.0.0.1:44444', ['orders-payments'], {
          fetchFn: failOn((u) => u.endsWith('/proxies')),
        }),
      /GET .*\/proxies failed with status 500/,
    );
    await assert.rejects(
      () =>
        readSettledEdgeBytes('http://127.0.0.1:44444', ['orders-payments'], {
          fetchFn: failOn((u, b) => u.includes('/proxies/') && b === '{"enabled":false}'),
        }),
      /disable proxy "orders-payments".*status 500/,
    );
    await assert.rejects(
      () =>
        readSettledEdgeBytes('http://127.0.0.1:44444', ['orders-payments'], {
          fetchFn: failOn((u, b) => u.includes('/proxies/') && b === '{"enabled":true}', 503),
        }),
      /re-enable proxy "orders-payments".*status 503/,
    );
  });
});

describe('readJourneyEdgeBytes & readJourneyOutbound fail closed (unit, no Docker)', () => {
  it('throws when runtime.json or its baseline is missing, unreadable, or incomplete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-jbase-'));
    temps.push(dir);
    const composeFile = join(dir, 'compose.yaml');
    const state = sampleState(composeFile);
    const runtimeFile = join(dir, 'runtime.json');

    // Missing runtime.json
    await assert.rejects(() => readJourneyEdgeBytes(state), /Missing or unreadable edge baseline/);

    // Corrupt JSON
    writeFileSync(runtimeFile, '{not json');
    await assert.rejects(() => readJourneyEdgeBytes(state), /Missing or unreadable edge baseline/);

    // Pre-start runtime.json with no edgeBaseline
    writeFileSync(runtimeFile, JSON.stringify({ addresses: {}, serviceMember: {}, builtImages: [] }));
    await assert.rejects(() => readJourneyEdgeBytes(state), /Missing or unreadable edge baseline/);

    // Incomplete baseline (missing payments-app)
    writeFileSync(
      runtimeFile,
      JSON.stringify({
        addresses: {},
        serviceMember: {},
        edgeBaseline: { 'orders-payments': 0, 'orders-app': 100 },
        builtImages: [],
      }),
    );
    await assert.rejects(() => readJourneyEdgeBytes(state), /Incomplete edge baseline.*payments-app/);
  });

  it('throws when compose logs dns exits non-zero instead of returning an empty outbound list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-jout-'));
    temps.push(dir);
    const state = sampleState(join(dir, 'compose.yaml'));

    await assert.rejects(
      () =>
        readJourneyOutbound(state, {
          collectAddresses: () => Promise.resolve({}),
          compose: () => Promise.resolve({ code: 1, out: 'no such service: dns' }),
        }),
      /Could not read DNS logs for journey mini-checkout \(exit 1\): no such service: dns/,
    );
  });
});

describe('sealed journey environment (Docker integration)', { skip: !RUN_DOCKER }, () => {
  it('up -> orders reaches payments through edge -> journeyEdgeBytes counts orders-payments -> outbound watch catches DNS -> down leaves nothing', async () => {
    const { root, reports } = createFixtureProject();
    const journey = readJourney(root, 'mini-checkout');

    try {
      const state = await journeyUp({ journey, reportsDir: reports, projectRoot: root });
      assert.equal(state.schema, 'vgate.journey-env/1');
      assert.equal(state.journey, 'mini-checkout');
      assert.ok(readJourneyState(reports, 'mini-checkout'));

      const status = await journeyStatus(reports, 'mini-checkout');
      assert.equal(status.up, true);

      // Baseline right after startup: health checks must NOT count as traffic.
      const before = await journeyEdgeBytes(state);
      assert.deepEqual(before, { 'orders-payments': 0, 'orders-app': 0, 'payments-app': 0 });

      // Call orders through its front proxy; orders calls payments through the wired `orders-payments` edge proxy.
      const res = await fetch(`${state.members.orders.external.app.url}/checkout`, { method: 'POST' });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { order: string; payment: { charged: boolean; from: string } };
      assert.equal(body.order, 'ok');
      assert.equal(body.payment.charged, true);
      assert.equal(body.payment.from, 'payments');

      // Verify `journeyEdgeBytes` flushes keep-alive connections and sees exact traffic on `orders-app` and `orders-payments`.
      const afterCall = await journeyEdgeBytes(state);
      assert.ok(afterCall['orders-app'] > 0, `expected orders-app bytes > 0, got ${afterCall['orders-app']}`);
      assert.ok(
        afterCall['orders-payments'] > 0,
        `expected orders-payments bytes > 0, got ${afterCall['orders-payments']}`,
      );
      assert.equal(afterCall['payments-app'], 0, 'payments front proxy was not called directly');

      // Verify real Toxiproxy `/metrics` exposes per-proxy received byte counters for `orders-payments`.
      const rawMetrics = await (await fetch(`${state.edgeApi}/metrics`)).text();
      assert.match(rawMetrics, /toxiproxy_proxy_received_bytes_total\{[^}]*proxy="orders-payments"/);

      // Re-reading without new traffic returns identical counts (monotonic, never reset or inflated).
      const reread = await journeyEdgeBytes(state);
      assert.deepEqual(reread, afterCall);

      // Subsequent calls still succeed cleanly after flushing keep-alive links and increase byte counters.
      const res2 = await fetch(`${state.members.orders.external.app.url}/checkout`, { method: 'POST' });
      assert.equal(res2.status, 200);
      const afterSecond = await journeyEdgeBytes(state);
      assert.ok(
        afterSecond['orders-payments'] > afterCall['orders-payments'],
        `expected second call to increase orders-payments bytes (${afterSecond['orders-payments']} > ${afterCall['orders-payments']})`,
      );

      // Outbound watch: an external DNS lookup by orders-app is blocked and attributed to member `orders`.
      const outRes = await fetch(`${state.members.orders.external.app.url}/phone-home`);
      assert.equal(outRes.status, 200);
      assert.deepEqual(await outRes.json(), { blocked: true });
      const outbound = await journeyOutbound(state);
      assert.ok(
        outbound.some(
          (o) => o.from === 'orders-app' && o.member === 'orders' && o.host === 'outside.example.invalid' && o.blocked,
        ),
        `expected outbound attempt from orders-app, got ${JSON.stringify(outbound)}`,
      );
    } finally {
      const removed = await journeyDown(reports, 'mini-checkout');
      assert.equal(removed, true);
    }

    assert.equal(existsSync(journeyStatePath(reports, 'mini-checkout')), false);
    const leftover = spawnSync(
      'docker',
      [
        'ps',
        '-a',
        '--filter',
        `label=dev.vgate.reports=${resolve(reports)}`,
        '--filter',
        'label=dev.vgate.journey=mini-checkout',
        '--format',
        '{{.Names}}',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(leftover.stdout.trim(), '', `leftover containers: ${leftover.stdout}`);
  });
});
