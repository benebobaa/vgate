import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parse, stringify } from 'yaml';
import { parseEnvironment } from '../env/declare.ts';
import { EDGE_IMAGE, plan, projectName } from '../env/generate.ts';
import { readJourney } from './config.ts';
import {
  journeyLabels,
  journeyPortKeys,
  journeyProjectName,
  journeyProjectPrefix,
  parseToxiproxyMetrics,
  planJourney,
  startupWaves,
} from './plan.ts';

const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const DIGEST = `sha256:${'a'.repeat(64)}`;

function makeProject(overrides: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-jplan-'));
  temps.push(root);
  const base: Record<string, string> = {
    'vgate.yaml': 'servicesDir: services\nreportsDir: reports\n',
    'services/orders/openapi.yaml': 'openapi: 3.1.0\n',
    'services/orders/deps/payments.openapi.yaml': 'openapi: 3.1.0\n',
    'services/orders/service.yaml': stringify({
      name: 'orders',
      spec: 'openapi.yaml',
      environment: {
        app: {
          build: { context: 'services/orders/app' },
          port: 8091,
          health: '/health',
          env: {
            DB_URL: '{db.url}',
            PAYMENTS_URL: '{payments.url}',
            BROKERS: '{events.brokers}',
          },
        },
        dependencies: {
          db: { kind: 'postgres', options: { database: 'orders' } },
          events: { kind: 'kafka', topics: { 'orders.created': { partitions: 3 } } },
          // Deliberately faults: false to prove wiring ALWAYS routes through the edge regardless of faults.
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
    'services/payments/openapi.yaml': 'openapi: 3.1.0\n',
    'services/payments/deps/acquirer.openapi.yaml': 'openapi: 3.1.0\n',
    'services/payments/service.yaml': stringify({
      name: 'payments',
      spec: 'openapi.yaml',
      environment: {
        app: {
          build: { context: 'services/payments/app' },
          port: 8092,
          health: '/health',
          env: {
            DB_URL: '{db.url}',
            ACQUIRER_URL: '{acquirer.url}',
            FRAUD_URL: '{fraud.url}',
            BROKERS: '{events.brokers}',
          },
        },
        dependencies: {
          db: { kind: 'postgres', options: { database: 'payments' } },
          events: { kind: 'kafka', topics: { 'payments.captured': { partitions: 2 } } },
          acquirer: { kind: 'wiremock', faults: true },
          fraud: { kind: 'wiremock', faults: true },
        },
      },
      environments: {
        local: { disposable: true, baseUrl: '{app.url}', users: {} },
      },
    }),
    'services/checkout/journey.yaml': stringify({
      name: 'checkout',
      title: 'Customer checks out through orders, payments, and fraud',
      members: {
        orders: { service: 'orders' },
        payments: { service: 'payments' },
        fraud: {
          image: `registry.example/fraud@${DIGEST}`,
          port: 8093,
          health: '/ready',
          env: { FRAUD_DB: '{db.url}' },
          dependencies: { db: { kind: 'postgres', options: { database: 'fraud' } } },
        },
      },
      wiring: {
        'orders.payments': 'payments',
        'payments.fraud': 'fraud',
      },
      shared: [['orders.events', 'payments.events']],
      environments: { local: {} },
    }),
    ...overrides,
  };
  for (const [rel, content] of Object.entries(base)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

function allocPorts(keys: string[]): (key: string) => number {
  const map = new Map<string, number>();
  let next = 43000;
  for (const k of keys) map.set(k, next++);
  return (key) => map.get(key) ?? 0;
}

describe('planJourney (unit, no Docker)', () => {
  it('publishes the named app ports of a member (docs/terminals.md) through its own front proxy', () => {
    const root = makeProject();
    const file = join(root, 'services/orders/service.yaml');
    const doc = parse(readFileSync(file, 'utf8')) as { environment: { app: { ports?: Record<string, number> } } };
    doc.environment.app.ports = { iso8583: 8583 };
    writeFileSync(file, stringify(doc));
    const journey = readJourney(root, 'checkout');
    assert.ok(journeyPortKeys(journey).includes('orders-app.iso8583'));
    const planned = planJourney({
      journey,
      runId: 'r1',
      hostPort: allocPorts(journeyPortKeys(journey)),
      subnet: '10.88.5.0/24',
      envDir: '/tmp/journey-checkout',
      appImages: { orders: 'vgate/orders-12345678-app:aaaa', payments: 'vgate/payments-12345678-app:bbbb' },
      labels: journeyLabels(join(root, 'reports'), 'checkout'),
      projectRoot: root,
    });
    assert.match(planned.members.orders.external.app.iso8583, /^127\.0\.0\.1:\d+$/);
    assert.ok(planned.edgeConfig.some((p) => p.name === 'orders-app-iso8583' && p.upstream === 'orders-app:8583'));
    assert.equal(planned.members.payments.external.app.iso8583, undefined);
  });

  it('builds one compose project with prefixed names, one dns, one edge with -proxy-metrics, and labels', () => {
    const root = makeProject();
    const journey = readJourney(root, 'checkout');
    const labels = journeyLabels(join(root, 'reports'), 'checkout');
    const planned = planJourney({
      journey,
      runId: 'r1',
      hostPort: allocPorts(journeyPortKeys(journey)),
      subnet: '10.88.5.0/24',
      envDir: '/tmp/journey-checkout',
      appImages: { orders: 'vgate/orders-12345678-app:aaaa', payments: 'vgate/payments-12345678-app:bbbb' },
      labels,
      projectRoot: root,
    });

    assert.equal(planned.project, 'vgate-journey_checkout_r1');
    assert.equal(journeyProjectName('Checkout', 'R1'), 'vgate-journey_checkout_r1');
    const compose = planned.compose as {
      name: string;
      networks: Record<string, { internal?: boolean; labels?: Record<string, string> }>;
      services: Record<
        string,
        {
          image?: string;
          command?: string[];
          ports?: string[];
          environment?: Record<string, string>;
          labels?: Record<string, string>;
          dns?: string[];
          dns_search?: string[];
          depends_on?: string[];
        }
      >;
    };

    assert.equal(compose.name, 'vgate-journey_checkout_r1');
    assert.equal(compose.networks.sealed.internal, true);
    assert.deepEqual(compose.networks.sealed.labels, labels);
    assert.deepEqual(compose.networks.edge.labels, labels);

    // One dns and one edge with -proxy-metrics.
    assert.ok(compose.services.dns);
    assert.ok(compose.services.edge);
    assert.equal(compose.services.edge.image, EDGE_IMAGE);
    assert.ok(compose.services.edge.command?.includes('-proxy-metrics'));

    // Only edge publishes host ports; every service carries labels and no search domain.
    for (const [name, svc] of Object.entries(compose.services)) {
      assert.deepEqual(svc.labels, labels, name);
      if (name !== 'edge') assert.equal(svc.ports, undefined, `${name} must publish nothing`);
      if (name !== 'dns') {
        assert.deepEqual(svc.dns, ['10.88.5.53'], name);
        assert.deepEqual(svc.dns_search, ['.'], name);
      }
    }

    // Prefixed member apps and private dependencies.
    assert.ok(compose.services['orders-app']);
    assert.ok(compose.services['payments-app']);
    assert.ok(compose.services['fraud-app']);
    assert.ok(compose.services['orders-db']);
    assert.ok(compose.services['payments-db']);
    assert.ok(compose.services['fraud-db']);
    assert.ok(compose.services['payments-acquirer'], 'unwired third-party stub stays a container');

    // In-project members use context-hashed build images; external member runs its pinned image.
    assert.equal(compose.services['orders-app'].image, 'vgate/orders-12345678-app:aaaa');
    assert.equal(planned.members.orders.digest, null);
    assert.equal(compose.services['fraud-app'].image, `registry.example/fraud@${DIGEST}`);
    assert.equal(planned.members.fraud.digest, DIGEST);
  });

  it('creates no container for wired stubs and routes their placeholders through edge proxies to target apps', () => {
    const root = makeProject();
    const journey = readJourney(root, 'checkout');
    const planned = planJourney({
      journey,
      runId: 'r1',
      hostPort: allocPorts(journeyPortKeys(journey)),
      subnet: '10.88.5.0/24',
      envDir: '/tmp/journey-checkout',
      projectRoot: root,
    });
    const services = (planned.compose as { services: Record<string, { depends_on?: string[] }> }).services;

    // Wired stubs must NOT exist as containers at all.
    assert.equal(services['orders-payments'], undefined, 'wired orders.payments must have no container');
    assert.equal(services['payments-fraud'], undefined, 'wired payments.fraud must have no container');

    // Both wiring edges have edge proxies pointing to the target member app (even orders.payments with faults: false).
    const ordersToPayments = planned.edgeConfig.find((p) => p.name === 'orders-payments');
    assert.ok(ordersToPayments);
    assert.equal(ordersToPayments.upstream, 'payments-app:8092');
    const ordersPayPort = ordersToPayments.listen.split(':')[1];
    assert.equal(planned.members.orders.appEnv.PAYMENTS_URL, `http://edge:${ordersPayPort}`);
    assert.equal(planned.members.orders.external.payments, undefined, 'wired stub has no tests-side adminUrl');

    const paymentsToFraud = planned.edgeConfig.find((p) => p.name === 'payments-fraud');
    assert.ok(paymentsToFraud);
    assert.equal(paymentsToFraud.upstream, 'fraud-app:8093');
    const payFraudPort = paymentsToFraud.listen.split(':')[1];
    assert.equal(planned.members.payments.appEnv.FRAUD_URL, `http://edge:${payFraudPort}`);

    // Private DBs resolve to each member's own prefixed container.
    assert.equal(planned.members.orders.appEnv.DB_URL, 'postgres://app:app@orders-db:5432/orders');
    assert.equal(planned.members.payments.appEnv.DB_URL, 'postgres://app:app@payments-db:5432/payments');
    assert.equal(planned.members.fraud.appEnv.FRAUD_DB, 'postgres://app:app@fraud-db:5432/fraud');

    // Front proxies exist for every member app on the edge, named `<member>-app`.
    for (const [name, port] of [
      ['orders', 8091],
      ['payments', 8092],
      ['fraud', 8093],
    ] as const) {
      const front = planned.edgeConfig.find((p) => p.name === `${name}-app`);
      assert.ok(front, `front proxy ${name}-app`);
      assert.equal(front.upstream, `${name}-app:${port}`);
      assert.match(planned.members[name].external.app.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    }

    // depends_on contains only real containers (no phantom wired stub).
    assert.ok(!services['orders-app'].depends_on?.includes('orders-payments'));
    assert.ok(services['orders-app'].depends_on?.includes('orders-db'));
    assert.ok(services['orders-app'].depends_on?.includes('orders-events'));
  });

  it('starts one container for a shared group, merges topics, and resolves every member to it', () => {
    const root = makeProject();
    const journey = readJourney(root, 'checkout');
    const planned = planJourney({
      journey,
      runId: 'r1',
      hostPort: allocPorts(journeyPortKeys(journey)),
      subnet: '10.88.5.0/24',
      envDir: '/tmp/journey-checkout',
      projectRoot: root,
    });
    const services = (planned.compose as { services: Record<string, unknown> }).services;

    // Named after the first entry (orders-events); payments-events does NOT exist.
    assert.ok(services['orders-events']);
    assert.equal(services['payments-events'], undefined);

    // Both members resolve `{events.brokers}` to the same shared container.
    assert.equal(planned.members.orders.appEnv.BROKERS, 'orders-events:9092');
    assert.equal(planned.members.payments.appEnv.BROKERS, 'orders-events:9092');
    assert.equal(planned.members.orders.external.events.brokers, planned.members.payments.external.events.brokers);

    // Topics from both members are merged on the single Kafka dependency.
    const kafkaDep = planned.dependencies.find((d) => d.name === 'orders-events');
    assert.ok(kafkaDep);
    const setup = kafkaDep.kind.setup?.(kafkaDep.ctx) ?? [];
    const createdTopics = setup.map((cmd) => cmd[cmd.indexOf('--topic') + 1]);
    assert.deepEqual(createdTopics.sort(), ['orders.created', 'payments.captured']);

    // Shared container has member: null in serviceMember map.
    assert.equal(planned.serviceMember['orders-events'], null);
    assert.equal(planned.serviceMember['orders-db'], 'orders');
    assert.equal(planned.serviceMember['orders-app'], 'orders');
    assert.equal(planned.serviceMember.dns, null);
    assert.equal(planned.serviceMember.edge, null);
  });

  it('refuses a shared group when the same topic has conflicting settings or options conflict', () => {
    const root = makeProject({
      'services/payments/service.yaml': stringify({
        name: 'payments',
        spec: 'openapi.yaml',
        environment: {
          app: { image: 'shop/payments:dev', port: 8092, health: '/health', env: {} },
          dependencies: {
            events: { kind: 'kafka', topics: { 'orders.created': { partitions: 1 } } },
            fraud: { kind: 'wiremock' },
          },
        },
        environments: { local: { disposable: true, baseUrl: '{app.url}', users: {} } },
      }),
    });
    const journey = readJourney(root, 'checkout');
    assert.throws(
      () =>
        planJourney({
          journey,
          runId: 'r1',
          hostPort: allocPorts(journeyPortKeys(journey)),
          subnet: '10.88.5.0/24',
          envDir: '/tmp/journey-checkout',
          projectRoot: root,
        }),
      /topic "orders\.created" has conflicting settings/,
    );
  });

  it('leaves a single service plan byte-for-byte unchanged (no -proxy-metrics, pub-app proxy)', () => {
    const decl = parseEnvironment(
      {
        app: { image: 'shop/orders:dev', port: 8080, health: '/health', env: { DB: '{db.url}' } },
        dependencies: { db: { kind: 'postgres' } },
      },
      { service: '/repo/services/orders', project: '/repo' },
    )!;
    const ports = new Map([
      ['edge.api', 41001],
      ['app', 41002],
      ['db.main', 41003],
    ]);
    const p = plan({
      service: 'orders',
      runId: 'r1',
      decl,
      hostPort: (k) => ports.get(k) ?? 0,
      subnet: '10.77.3.0/24',
      envDir: '/tmp/env',
    });
    const edge = (p.compose as { services: { edge: { command: string[] } } }).services.edge;
    assert.deepEqual(edge.command, ['-host=10.141.3.2', '-config=/config/edge.json']);
    assert.ok(p.edgeConfig.some((e) => e.name === 'pub-app' && e.upstream === 'app:8080'));
    assert.equal(p.project, 'vgate-orders-r1');
  });

  it('uses a compose project name that cannot collide with any service name or sibling journey prefix', () => {
    assert.notEqual(journeyProjectName('checkout', 'r1'), projectName('j-checkout', 'r1'));
    assert.notEqual(journeyProjectName('checkout', 'r1'), projectName('journey-checkout', 'r1'));
    assert.ok(journeyProjectName('checkout', 'r1').startsWith('vgate-'));
    assert.ok(journeyProjectName('checkout', 'r1').startsWith(journeyProjectPrefix('checkout')));
    assert.equal(journeyProjectName('a-b', 'r1').startsWith(journeyProjectPrefix('a')), false);
  });

  it('refuses compose service and edge proxy name collisions (member a + dep b-c vs member a-b + dep c)', () => {
    const svc = (name: string, deps: Record<string, unknown>) =>
      stringify({
        name,
        spec: 'openapi.yaml',
        environment: { app: { image: `shop/${name}:dev`, port: 8080, health: '/health', env: {} }, dependencies: deps },
        environments: { local: { disposable: true, baseUrl: '{app.url}', users: {} } },
      });
    const root = makeProject({
      'services/a/openapi.yaml': 'openapi: 3.1.0\n',
      'services/a/service.yaml': svc('a', { 'b-c': { kind: 'redis' } }),
      'services/a-b/openapi.yaml': 'openapi: 3.1.0\n',
      'services/a-b/service.yaml': svc('a-b', { c: { kind: 'redis' } }),
      'services/collide/journey.yaml': stringify({
        name: 'collide',
        title: 'Colliding dep names',
        members: { a: { service: 'a' }, 'a-b': { service: 'a-b' } },
        environments: { local: {} },
      }),
    });
    const journey = readJourney(root, 'collide');
    assert.throws(
      () =>
        planJourney({
          journey,
          runId: 'r1',
          hostPort: allocPorts(journeyPortKeys(journey)),
          subnet: '10.88.5.0/24',
          envDir: '/tmp/collide',
          projectRoot: root,
        }),
      /compose service name "a-b-c" collides between member "a" dependency "b-c" and member "a-b" dependency "c"/,
    );
  });
});

describe('parseToxiproxyMetrics & startupWaves', () => {
  it('sums received_bytes_total over both directions (catching cut connections) and ignores sent_bytes_total', () => {
    const sample = [
      '# HELP toxiproxy_proxy_received_bytes_total Total bytes received',
      '# TYPE toxiproxy_proxy_received_bytes_total counter',
      'toxiproxy_proxy_received_bytes_total{direction="upstream",listener="0.0.0.0:30000",proxy="orders-payments",upstream="payments-app:8092"} 120',
      'toxiproxy_proxy_received_bytes_total{direction="downstream",listener="0.0.0.0:30000",proxy="orders-payments",upstream="payments-app:8092"} 380',
      // Sent bytes are ignored (avoids double-counting and handles cut connections where sent is missing).
      'toxiproxy_proxy_sent_bytes_total{direction="upstream",listener="0.0.0.0:30000",proxy="orders-payments",upstream="payments-app:8092"} 120',
      'toxiproxy_proxy_received_bytes_total{direction="upstream",listener="0.0.0.0:20001",proxy="orders-app",upstream="orders-app:8091"} 1e+03',
      // Cut connection: received has bytes, sent has none.
      'toxiproxy_proxy_received_bytes_total{direction="upstream",listener="0.0.0.0:30001",proxy="cut-edge",upstream="x:80"} 64',
      'toxiproxy_proxy_received_bytes_total{direction="upstream",listener="0.0.0.0:20000",proxy="pub-orders-db-main",upstream="orders-db:5432"} 9999',
    ].join('\n');
    const bytes = parseToxiproxyMetrics(sample, ['orders-payments', 'orders-app', 'payments-app', 'cut-edge']);
    assert.deepEqual(bytes, {
      'orders-payments': 500,
      'orders-app': 1000,
      'payments-app': 0,
      'cut-edge': 64,
    });
  });

  it('orders providers before consumers and terminates cleanly on cycles', () => {
    assert.deepEqual(
      startupWaves(
        ['orders', 'payments', 'fraud'],
        [
          { from: 'orders', to: 'payments' },
          { from: 'payments', to: 'fraud' },
        ],
      ),
      [['fraud'], ['payments'], ['orders']],
    );
    assert.deepEqual(
      startupWaves(
        ['a', 'b'],
        [
          { from: 'a', to: 'b' },
          { from: 'b', to: 'a' },
        ],
      ),
      [['a', 'b']],
    );
  });
});
