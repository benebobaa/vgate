import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { JourneyConfigError, listJourneys, readJourney } from './config.ts';

const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));
const DIGEST = `sha256:${'f'.repeat(64)}`;

function service(name: string, deps: Record<string, unknown>, stubs: Record<string, unknown> = {}) {
  return stringify({
    name,
    spec: 'openapi.yaml',
    environment: {
      app: { image: `shop/${name}:dev`, port: 8080, health: '/health', env: {} },
      dependencies: deps,
    },
    environments: {
      local: { disposable: true, baseUrl: '{app.url}', users: {}, dependencies: stubs },
    },
  });
}

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-journey-'));
  temps.push(root);
  const all: Record<string, string> = {
    'vgate.yaml': 'servicesDir: services\n',
    'services/orders/service.yaml': service(
      'orders',
      { payments: { kind: 'wiremock', faults: true }, events: { kind: 'kafka' }, db: { kind: 'postgres' } },
      { payments: { kind: 'http-stub', adminUrl: '{payments.adminUrl}', contract: 'deps/payments.openapi.yaml' } },
    ),
    'services/orders/openapi.yaml': 'openapi: 3.1.0\n',
    'services/orders/deps/payments.openapi.yaml': 'openapi: 3.1.0\n',
    'services/payments/service.yaml': service('payments', {
      events: { kind: 'kafka' },
      acquirer: { kind: 'wiremock' },
    }),
    'services/payments/openapi.yaml': 'openapi: 3.1.0\n',
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const GOOD = {
  name: 'checkout',
  title: 'A customer pays; the payment service charges the card',
  members: {
    orders: { service: 'orders' },
    payments: { service: 'payments' },
    fraud: {
      image: `registry.example/fraud@${DIGEST}`,
      port: 8080,
      health: '/health',
      dependencies: { db: { kind: 'postgres' } },
    },
  },
  wiring: { 'orders.payments': 'payments' },
  shared: [['orders.events', 'payments.events']],
  environments: {
    local: {},
    sit: {
      members: {
        orders: { baseUrl: 'https://orders.sit.example.test', users: { clerk: { token: 't' } } },
        payments: { baseUrl: 'https://payments.sit.example.test', versionPath: '/version' },
        fraud: { baseUrl: 'https://fraud.sit.example.test' },
      },
    },
  },
};

function problems(journey: unknown, extra: Record<string, string> = {}): string {
  const root = project({ 'services/checkout/journey.yaml': stringify(journey), ...extra });
  try {
    readJourney(root, 'checkout');
    return '';
  } catch (error) {
    assert.ok(error instanceof JourneyConfigError, String(error));
    return error.problems.join('\n');
  }
}

describe('journey.yaml', () => {
  it('reads members, wiring, shared groups and environments', () => {
    const root = project({ 'services/checkout/journey.yaml': stringify(GOOD) });
    assert.deepEqual(listJourneys(root), ['checkout']);
    const j = readJourney(root, 'checkout');
    assert.deepEqual(
      j.members.map((m) => [m.name, m.service, m.digest]),
      [
        ['orders', 'orders', null],
        ['payments', 'payments', null],
        ['fraud', null, DIGEST],
      ],
    );
    assert.equal(j.members[0].specPath, join(root, 'services/orders/openapi.yaml'));
    assert.deepEqual(j.wiring, [
      {
        from: 'orders',
        dependency: 'payments',
        to: 'payments',
        consumerContract: join(root, 'services/orders/deps/payments.openapi.yaml'),
      },
    ]);
    assert.deepEqual(j.shared, [
      {
        entries: [
          { member: 'orders', dependency: 'events' },
          { member: 'payments', dependency: 'events' },
        ],
        kind: 'kafka',
      },
    ]);
    assert.equal(j.environments.local.sealed, true);
    assert.equal(j.environments.sit.sealed, false);
    assert.equal(j.environments.sit.members.payments.versionPath, '/version');
  });

  it('refuses what a journey cannot run or prove, listing every problem', () => {
    const p = problems({
      ...GOOD,
      title: '',
      members: { ...GOOD.members, fraud: { image: 'registry.example/fraud:latest', port: 8080 } },
      wiring: { 'orders.events': 'payments', 'orders.payments': 'orders', 'ghost.x': 'payments' },
      shared: [['orders.events', 'payments.acquirer'], ['orders.db']],
    });
    assert.match(p, /title is required/);
    assert.match(p, /must be pinned by digest/);
    assert.match(p, /only an HTTP stub \(wiremock\) can be wired, events is kafka/);
    assert.match(p, /cannot be wired to itself/);
    assert.match(p, /no member ghost/);
    assert.match(p, /must be one kind/);
    assert.match(p, /at least 2/);
  });

  it("keeps an external member's spec inside the journey directory, where the guard reads every edit to it", () => {
    const withSpec = (spec: string) => ({
      ...GOOD,
      members: { ...GOOD.members, fraud: { ...GOOD.members.fraud, spec } },
    });
    const contract = 'openapi: 3.1.0\ninfo: { title: fraud, version: "1" }\npaths: {}\n';
    assert.equal(problems(withSpec('specs/fraud.yaml'), { 'services/checkout/specs/fraud.yaml': contract }), '');
    assert.match(
      problems(withSpec('../contracts/fraud.yaml'), { 'services/contracts/fraud.yaml': contract }),
      /spec must be a file inside the journey directory, not \.\.\/contracts\/fraud\.yaml/,
    );
    assert.match(problems(withSpec('/etc/fraud.yaml')), /spec must be a file inside the journey directory/);
  });

  it('refuses a member without a sealed environment, a lone member, and a shared env that misses a member', () => {
    assert.match(
      problems(GOOD, {
        'services/payments/service.yaml': stringify({
          name: 'payments',
          spec: 'openapi.yaml',
          environments: { local: { baseUrl: 'http://127.0.0.1:1', users: {} } },
        }),
      }),
      /declares no environment, so it cannot join a sealed journey/,
    );
    assert.match(
      problems({ ...GOOD, members: { orders: { service: 'orders' } }, wiring: {}, shared: [] }),
      /at least 2 members/,
    );
    const env = structuredClone(GOOD.environments);
    delete (env.sit.members as Record<string, unknown>).fraud;
    assert.match(problems({ ...GOOD, environments: env }), /sit\.members\.fraud is missing/);
    assert.match(problems({ ...GOOD, name: 'other' }), /name must be checkout/);
    assert.match(problems(GOOD, { 'services/checkout/service.yaml': 'name: checkout\n' }), /never both/);
    assert.match(
      problems({
        ...GOOD,
        wiring: { 'orders.payments': 'payments' },
        shared: [['orders.payments', 'payments.acquirer']],
      }),
      /cannot also be shared/,
    );
  });

  it('parses and validates allowWrites on shared environment members', () => {
    const withAllow = structuredClone(GOOD);
    (withAllow.environments.sit.members.orders as Record<string, unknown>).allowWrites = ['POST /orders'];
    const root = project({ 'services/checkout/journey.yaml': stringify(withAllow) });
    const j = readJourney(root, 'checkout');
    assert.deepEqual(j.environments.sit.members.orders.allowWrites, ['POST /orders']);

    const badAllow = structuredClone(GOOD);
    (badAllow.environments.sit.members.orders as Record<string, unknown>).allowWrites = ['NOT A VALID ENTRY'];
    assert.match(problems(badAllow), /environments\.sit\.members\.orders\.allowWrites/);
  });

  it('ignores leftover or outdated single-service state files so readJourney never throws or leaks them', () => {
    const root = project({
      'services/checkout/journey.yaml': stringify(GOOD),
      // Stale single-service state missing `{payments.adminUrl}` and pointing `{app.url}` at an old port:
      // loadService() would throw on the missing placeholder or rewrite baseUrl; readJourney must ignore it.
      'reports/env/orders.json': JSON.stringify({
        schema: 'vgate.env/1',
        service: 'orders',
        runId: 'stale',
        project: 'vgate-orders-stale',
        composeFile: '/tmp/stale/compose.yaml',
        sealed: true,
        appInside: true,
        external: { app: { url: 'http://127.0.0.1:19999', port: '19999' } },
        published: [],
        addresses: {},
        startedAt: '2026-12-07T00:00:00.000Z',
      }),
    });
    const j = readJourney(root, 'checkout');
    assert.equal(j.members[0].config?.env.baseUrl, '{app.url}');
  });
});
