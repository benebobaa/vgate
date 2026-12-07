import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { readJourney } from './config.ts';
import { checkWiring, wiringFailed, wiringLines } from './wiring.ts';

const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

const DIGEST = `sha256:${'a'.repeat(64)}`;

function paymentsContract(change: (spec: Record<string, unknown>) => void = () => {}): string {
  const spec: Record<string, unknown> = {
    openapi: '3.1.0',
    info: { title: 'payments', version: '1.0.0' },
    paths: {
      '/charges': {
        post: {
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['orderId', 'amount'],
                  properties: {
                    orderId: { type: 'string' },
                    amount: { type: 'integer' },
                    currency: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'captured',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['chargeId', 'amount', 'status'],
                    properties: {
                      chargeId: { type: 'string' },
                      amount: { type: 'integer' },
                      status: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/charges/{id}': {
        get: {
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['chargeId'],
                    properties: { chargeId: { type: 'string' } },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  change(spec);
  return stringify(spec);
}

function makeProject(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-wiring-'));
  temps.push(root);
  const all: Record<string, string> = {
    'vgate.yaml': 'servicesDir: services\n',
    'services/orders/service.yaml': stringify({
      name: 'orders',
      spec: 'openapi.yaml',
      environment: {
        app: { image: 'shop/orders:dev', port: 8080, health: '/health', env: {} },
        dependencies: {
          payments: { kind: 'wiremock', faults: true },
          events: { kind: 'kafka' },
        },
      },
      environments: {
        local: {
          disposable: true,
          baseUrl: '{app.url}',
          users: {},
          dependencies: {
            payments: { kind: 'http-stub', adminUrl: '{payments.adminUrl}', contract: 'deps/payments.openapi.yaml' },
            events: {
              kind: 'kafka',
              brokers: ['{events.brokers}'],
              topics: {
                'orders.created': { schema: 'deps/events/orders.created.schema.json' },
                'payments.captured': { schema: 'deps/events/payments.captured.schema.json' },
              },
            },
          },
        },
      },
    }),
    'services/orders/openapi.yaml': 'openapi: 3.1.0\ninfo: { title: orders, version: "1" }\npaths: {}\n',
    'services/orders/deps/payments.openapi.yaml': paymentsContract(),
    'services/orders/deps/events/orders.created.schema.json': JSON.stringify({
      type: 'object',
      required: ['orderId', 'total'],
      properties: { orderId: { type: 'string' }, total: { type: 'integer' } },
    }),
    'services/orders/deps/events/payments.captured.schema.json': JSON.stringify({
      type: 'object',
      required: ['chargeId', 'amount'],
      properties: { chargeId: { type: 'string' }, amount: { type: 'integer' } },
    }),
    'services/payments/service.yaml': stringify({
      name: 'payments',
      spec: 'openapi.yaml',
      environment: {
        app: { image: 'shop/payments:dev', port: 8080, health: '/health', env: {} },
        dependencies: {
          events: { kind: 'kafka' },
          acquirer: { kind: 'wiremock' },
        },
      },
      environments: {
        local: {
          disposable: true,
          baseUrl: '{app.url}',
          users: {},
          dependencies: {
            events: {
              kind: 'kafka',
              brokers: ['{events.brokers}'],
              topics: {
                'payments.captured': { schema: 'deps/events/payments.captured.schema.json' },
              },
            },
          },
        },
      },
    }),
    'services/payments/openapi.yaml': paymentsContract(),
    'services/payments/deps/events/payments.captured.schema.json': JSON.stringify({
      type: 'object',
      required: ['chargeId', 'amount'],
      properties: {
        chargeId: { type: 'string' },
        amount: { type: 'integer' },
        receiptUrl: { type: 'string' },
      },
    }),
    'services/checkout/journey.yaml': stringify({
      name: 'checkout',
      title: 'A customer pays for a cart',
      members: {
        orders: { service: 'orders' },
        payments: { service: 'payments' },
      },
      wiring: { 'orders.payments': 'payments' },
      shared: [['orders.events', 'payments.events']],
    }),
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe('journey wiring check', () => {
  it('passes when consumer contract is compatible with provider spec (including additive provider changes) and topics agree', () => {
    const root = makeProject({
      'services/payments/openapi.yaml': paymentsContract((spec) => {
        const paths = spec.paths as Record<string, unknown>;
        paths['/health'] = { get: { responses: { '200': { description: 'ok' } } } };
      }),
    });
    const res = checkWiring(readJourney(root, 'checkout'));
    assert.equal(wiringFailed(res), false);
    assert.deepEqual(res.edges, [
      { from: 'orders', dependency: 'payments', to: 'payments', contract: 'compatible', findings: [] },
    ]);
    // orders.created is only declared by orders -> compatible; payments.captured agrees -> compatible
    assert.deepEqual(
      res.topics.map((t) => [t.topic, t.members, t.state]),
      [
        ['orders.created', ['orders'], 'compatible'],
        ['payments.captured', ['orders', 'payments'], 'compatible'],
      ],
    );
    assert.deepEqual(wiringLines(res), []);
  });

  it('flags a removed operation as breaking', () => {
    const root = makeProject({
      'services/payments/openapi.yaml': paymentsContract((spec) => {
        delete (spec.paths as Record<string, unknown>)['/charges/{id}'];
      }),
    });
    const res = checkWiring(readJourney(root, 'checkout'));
    assert.equal(wiringFailed(res), true);
    assert.equal(res.edges[0].contract, 'breaking');
    assert.ok(res.edges[0].findings.some((f) => f.includes('operation GET /charges/{id} removed')));
    assert.ok(wiringLines(res).some((l) => l.startsWith('WIRING  orders.payments -> payments breaking:')));
  });

  it('flags a retyped response property as breaking', () => {
    const root = makeProject({
      'services/payments/openapi.yaml': paymentsContract((spec) => {
        const paths = spec.paths as Record<string, Record<string, Record<string, Record<string, unknown>>>>;
        const schema = (
          paths['/charges'].post.responses['201'] as {
            content: { 'application/json': { schema: { properties: Record<string, unknown> } } };
          }
        ).content['application/json'].schema;
        schema.properties.amount = { type: 'string' };
      }),
    });
    const res = checkWiring(readJourney(root, 'checkout'));
    assert.equal(wiringFailed(res), true);
    assert.equal(res.edges[0].contract, 'breaking');
    assert.ok(res.edges[0].findings.some((f) => f.includes('response property amount changed type integer -> string')));
  });

  it('flags a newly required request field as breaking', () => {
    const root = makeProject({
      'services/payments/openapi.yaml': paymentsContract((spec) => {
        const paths = spec.paths as Record<string, Record<string, Record<string, unknown>>>;
        const schema = (
          paths['/charges'].post.requestBody as {
            content: { 'application/json': { schema: { required: string[] } } };
          }
        ).content['application/json'].schema;
        schema.required = ['orderId', 'amount', 'currency'];
      }),
    });
    const res = checkWiring(readJourney(root, 'checkout'));
    assert.equal(wiringFailed(res), true);
    assert.equal(res.edges[0].contract, 'breaking');
    assert.ok(res.edges[0].findings.some((f) => f.includes('request property currency newly required')));
  });

  it('marks an edge unknown when provider spec is missing (external member without spec)', () => {
    const root = makeProject({
      'services/orders/service.yaml': stringify({
        name: 'orders',
        spec: 'openapi.yaml',
        environment: {
          app: { image: 'shop/orders:dev', port: 8080, health: '/health', env: {} },
          dependencies: { fraud: { kind: 'wiremock', faults: true } },
        },
        environments: {
          local: {
            disposable: true,
            baseUrl: '{app.url}',
            users: {},
            dependencies: {
              fraud: { kind: 'http-stub', adminUrl: '{fraud.adminUrl}', contract: 'deps/payments.openapi.yaml' },
            },
          },
        },
      }),
      'services/checkout/journey.yaml': stringify({
        name: 'checkout',
        title: 'External member without spec',
        members: {
          orders: { service: 'orders' },
          fraud: { image: `registry.example/fraud@${DIGEST}`, port: 8080, health: '/health' },
        },
        wiring: { 'orders.fraud': 'fraud' },
      }),
    });
    const res = checkWiring(readJourney(root, 'checkout'));
    assert.equal(wiringFailed(res), true);
    assert.equal(res.edges[0].contract, 'unknown');
    assert.match(res.edges[0].findings[0] ?? '', /provider fraud has no contract/);
    assert.ok(wiringLines(res).some((l) => l.startsWith('WIRING  orders.fraud -> fraud unknown:')));
  });

  it('catches topic event drift when a required field is renamed or retyped', () => {
    const root = makeProject({
      'services/payments/deps/events/payments.captured.schema.json': JSON.stringify({
        type: 'object',
        required: ['chargeId', 'amountCents'],
        properties: { chargeId: { type: 'integer' }, amountCents: { type: 'integer' } },
      }),
    });
    const res = checkWiring(readJourney(root, 'checkout'));
    assert.equal(wiringFailed(res), true);
    const captured = res.topics.find((t) => t.topic === 'payments.captured');
    assert.ok(captured);
    assert.equal(captured.state, 'breaking');
    const joined = captured.findings.join('\n');
    assert.match(joined, /payments\.captured.*amount.*orders.*missing in payments/);
    assert.match(joined, /payments\.captured.*amountCents.*payments.*missing in orders/);
    assert.match(joined, /payments\.captured.*chargeId.*incompatible types.*orders: string.*payments: integer/);
    assert.ok(wiringLines(res).some((l) => l.startsWith('WIRING  topic payments.captured breaking:')));
  });
});

describe('journey wiring check: copies that hide a break', () => {
  it("marks an edge unknown when the consumer's copy does not load, instead of missing a removed response", () => {
    const root = makeProject({
      'services/orders/deps/payments.openapi.yaml': paymentsContract((spec) => {
        const post = (spec.paths as Record<string, Record<string, { responses: Record<string, unknown> }>>)['/charges']
          .post;
        post.responses['409'] = { description: 'duplicate' };
        // An unresolvable $ref elsewhere: the copy parses, but does not load.
        post.responses['422'] = { $ref: '#/components/responses/Missing' };
      }),
    });
    const res = checkWiring(readJourney(root, 'checkout'));
    assert.equal(res.edges[0].contract, 'unknown');
    assert.equal(wiringFailed(res), true);
    assert.ok(res.edges[0].findings.some((f) => f.startsWith("consumer orders's copy: it did not load")));
  });

  it('flags a required event field that another copy makes optional', () => {
    const root = makeProject({
      'services/payments/deps/events/payments.captured.schema.json': JSON.stringify({
        type: 'object',
        required: ['chargeId'],
        properties: { chargeId: { type: 'string' }, amount: { type: 'integer' } },
      }),
    });
    const captured = checkWiring(readJourney(root, 'checkout')).topics.find((t) => t.topic === 'payments.captured');
    assert.equal(captured?.state, 'breaking');
    assert.match(captured?.findings.join('\n') ?? '', /property amount required by orders is optional in payments/);
  });
});
