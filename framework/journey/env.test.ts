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
  readJourneyState,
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

      // Verify real Toxiproxy `/metrics` exposes per-proxy byte counters for `orders-payments`.
      const rawMetrics = await (await fetch(`${state.edgeApi}/metrics`)).text();
      assert.match(rawMetrics, /toxiproxy_proxy_sent_bytes_total\{[^}]*proxy="orders-payments"/);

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
