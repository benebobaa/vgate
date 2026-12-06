import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { readJourney } from './config.ts';
import { checkJourneyCoverage, JOURNEY_JUNIT_REL } from './coverage.ts';

const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

function makeProject(files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vgate-jcov-'));
  temps.push(root);
  const all: Record<string, string> = {
    'vgate.yaml': 'servicesDir: services\n',
    'services/orders/service.yaml': stringify({
      name: 'orders',
      spec: 'openapi.yaml',
      environment: {
        app: { image: 'shop/orders:dev', port: 8080, health: '/health', env: {} },
        dependencies: { payments: { kind: 'wiremock', faults: true } },
      },
      environments: { local: { disposable: true, baseUrl: '{app.url}', users: {} } },
    }),
    'services/orders/openapi.yaml': 'openapi: 3.1.0\ninfo: { title: orders, version: "1" }\npaths: {}\n',
    'services/payments/service.yaml': stringify({
      name: 'payments',
      spec: 'openapi.yaml',
      environment: {
        app: { image: 'shop/payments:dev', port: 8080, health: '/health', env: {} },
        dependencies: {},
      },
      environments: { local: { disposable: true, baseUrl: '{app.url}', users: {} } },
    }),
    'services/payments/openapi.yaml': 'openapi: 3.1.0\ninfo: { title: payments, version: "1" }\npaths: {}\n',
    'services/checkout/journey.yaml': stringify({
      name: 'checkout',
      title: 'Customer pays for cart',
      members: { orders: { service: 'orders' }, payments: { service: 'payments' } },
      wiring: { 'orders.payments': 'payments' },
      environments: {
        local: {},
        sit: {
          members: {
            orders: { baseUrl: 'https://orders.sit.example.test' },
            payments: { baseUrl: 'https://payments.sit.example.test' },
          },
        },
      },
    }),
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const reportsDir = join(root, 'reports');
  mkdirSync(reportsDir, { recursive: true });
  return { root, reportsDir, journey: readJourney(root, 'checkout') };
}

const CRITERIA_YAML = stringify({
  story: 'CHECKOUT',
  title: 'Checkout flow',
  criteria: [
    {
      id: 'CHECKOUT-AC1',
      status: 'accepted',
      verifiedBy: 'auto',
      given: 'a cart',
      when: 'the customer pays',
      then: 'payment is captured',
    },
  ],
});

function writeJunit(reportsDir: string, testcases: string[]): string {
  const file = join(reportsDir, JOURNEY_JUNIT_REL);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `<testsuites><testsuite name="journey">${testcases.join('')}</testsuite></testsuites>`);
  return file;
}

describe('journey coverage', () => {
  it('passes on a sealed run when every wiring edge and member front proxy carried traffic and criteria pass', () => {
    const { root, reportsDir, journey } = makeProject({
      'services/checkout/criteria/CHECKOUT.yaml': CRITERIA_YAML,
    });
    const started = new Date(Date.now() - 1000).toISOString();
    writeJunit(reportsDir, ['<testcase classname="checkout.spec.ts" name="[CHECKOUT-AC1] pays cart"/>']);

    const res = checkJourneyCoverage({
      journey,
      projectRoot: root,
      reportsDir,
      sealed: true,
      edgeBytes: { 'orders-payments': 4096, 'orders-app': 1024, 'payments-app': 512 },
      runStarted: started,
      testsRan: true,
      commit: 'a'.repeat(40),
    });

    assert.equal(res.failed, false);
    assert.deepEqual(res.unexercised, []);
    assert.deepEqual(res.uncalled, []);
    assert.deepEqual(res.lines, []);
    assert.equal(res.edges[0].bytes, 4096);
    assert.ok(existsSync(join(reportsDir, 'coverage', 'criteria.json')));
    const doc = JSON.parse(readFileSync(join(reportsDir, 'coverage', 'criteria.json'), 'utf8')) as {
      service: string;
      summary: { passed: number };
    };
    assert.equal(doc.service, 'checkout');
    assert.equal(doc.summary.passed, 1);
  });

  it('fails with UNEXERCISED when a wiring edge carried 0 bytes and UNCALLED when a member front proxy carried 0 bytes', () => {
    const { root, reportsDir, journey } = makeProject();
    const res = checkJourneyCoverage({
      journey,
      projectRoot: root,
      reportsDir,
      sealed: true,
      edgeBytes: { 'orders-payments': 0, 'orders-app': 1024 },
      runStarted: new Date().toISOString(),
      testsRan: true,
      commit: null,
    });
    assert.equal(res.failed, true);
    assert.equal(res.unexercised.length, 1);
    assert.deepEqual(res.uncalled, ['payments']);
    assert.ok(res.lines.includes('UNEXERCISED  orders -> payments'));
    assert.ok(res.lines.includes('UNCALLED  payments'));
  });

  it('counts a member reached only over a wiring edge as called', () => {
    const { root, reportsDir, journey } = makeProject();
    const res = checkJourneyCoverage({
      journey,
      projectRoot: root,
      reportsDir,
      sealed: true,
      edgeBytes: { 'orders-payments': 512, 'orders-app': 1024, 'payments-app': 0 },
      runStarted: new Date().toISOString(),
      testsRan: true,
      commit: null,
    });
    assert.deepEqual(res.unexercised, []);
    assert.deepEqual(res.uncalled, []);
    assert.ok(!res.lines.some((line) => line.startsWith('UNCALLED')));
  });

  it('skips byte checks and records bytes: null on a shared environment', () => {
    const { root, reportsDir, journey } = makeProject();
    const res = checkJourneyCoverage({
      journey,
      projectRoot: root,
      reportsDir,
      sealed: false,
      runStarted: new Date().toISOString(),
      testsRan: true,
      commit: null,
    });
    assert.equal(res.failed, false);
    assert.equal(res.edges[0].bytes, null);
    assert.deepEqual(res.unexercised, []);
    assert.deepEqual(res.uncalled, []);
  });

  it('fails when a test carries an unknown criterion id or when the JUnit report is stale', () => {
    const { root, reportsDir, journey } = makeProject({
      'services/checkout/criteria/CHECKOUT.yaml': CRITERIA_YAML,
    });
    const started = new Date(Date.now() - 1000).toISOString();
    const junit = writeJunit(reportsDir, [
      '<testcase classname="checkout.spec.ts" name="[CHECKOUT-AC1] pays cart"/>',
      '<testcase classname="checkout.spec.ts" name="[CHECKOUT-AC99] unknown criterion"/>',
    ]);

    const unknownRes = checkJourneyCoverage({
      journey,
      projectRoot: root,
      reportsDir,
      sealed: false,
      runStarted: started,
      testsRan: true,
      commit: null,
    });
    assert.equal(unknownRes.failed, true);
    assert.ok(unknownRes.lines.some((l) => l.includes('CRITERION') && l.includes('CHECKOUT-AC99')));

    // Now write a passing JUnit but stamp it older than runStarted -> must fail as untested (no stale pass)
    writeJunit(reportsDir, ['<testcase classname="checkout.spec.ts" name="[CHECKOUT-AC1] pays cart"/>']);
    const old = new Date(Date.now() - 60_000);
    utimesSync(junit, old, old);
    const staleRes = checkJourneyCoverage({
      journey,
      projectRoot: root,
      reportsDir,
      sealed: false,
      runStarted: new Date().toISOString(),
      testsRan: true,
      commit: null,
    });
    assert.equal(staleRes.failed, true);
    assert.ok(staleRes.lines.some((l) => l.includes('CRITERION') && l.includes('CHECKOUT-AC1')));
  });
});
