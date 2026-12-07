import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { JOURNEY_JUNIT_REL } from '../framework/journey/coverage.ts';
import type { JourneyEnvState } from '../framework/journey/env.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { readProject } from '../framework/project.ts';
import { isPartial, validateJourneyBlock } from '../packages/schema/journey.ts';
import { journeyGate, NOT_RUN_REL, readNotRun, type JourneyGateHooks, type JourneyVerdict } from './journey-gate.ts';
import { EXIT, UsageError } from './output.ts';
import { currentRuntime } from './runtime.ts';

const temps: string[] = [];
const servers: Server[] = [];
after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((done) => s.close(() => done()))));
  temps.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const DIGEST_C = `sha256:${'c'.repeat(64)}`;

const PAYMENTS_SPEC = stringify({
  openapi: '3.1.0',
  info: { title: 'payments', version: '1' },
  paths: {
    '/charges': {
      post: {
        responses: {
          '201': {
            description: 'created',
            content: {
              'application/json': {
                schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
              },
            },
          },
        },
      },
    },
  },
});

const CRITERIA_YAML = stringify({
  story: 'CHECKOUT',
  title: 'Checkout journey',
  criteria: [
    {
      id: 'CHECKOUT-AC1',
      status: 'accepted',
      verifiedBy: 'auto',
      given: 'a cart',
      when: 'the customer checks out',
      then: 'order is paid',
    },
  ],
});

function makeProject(
  sitMembers: Record<string, { baseUrl: string; versionPath?: string }>,
  extra: Record<string, string> = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'vgate-jgate-'));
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
    'services/orders/openapi.yaml': 'openapi: 3.1.0\ninfo: { title: orders, version: "1" }\npaths: {}\n',
    'services/orders/deps/payments.openapi.yaml': PAYMENTS_SPEC,
    'services/payments/service.yaml': stringify({
      name: 'payments',
      spec: 'openapi.yaml',
      environment: {
        app: { image: 'shop/payments:dev', port: 8080, health: '/health', env: {} },
        dependencies: {},
      },
      environments: { local: { disposable: true, baseUrl: '{app.url}', users: {} } },
    }),
    'services/payments/openapi.yaml': PAYMENTS_SPEC,
    'services/checkout/journey.yaml': stringify({
      name: 'checkout',
      title: 'Customer pays for a cart',
      members: { orders: { service: 'orders' }, payments: { service: 'payments' } },
      wiring: { 'orders.payments': 'payments' },
      environments: {
        local: {},
        sit: { members: sitMembers },
      },
    }),
    ...extra,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, project: readProject(root) };
}

function fakeState(reportsDir: string): JourneyEnvState {
  return {
    schema: 'vgate.journey-env/1',
    journey: 'checkout',
    runId: 'run123',
    project: 'vgate-journey-checkout-run123',
    composeFile: join(reportsDir, 'env', 'journey-checkout', 'compose.yaml'),
    members: {
      orders: { image: 'vgate/orders-app:111111', digest: null, external: {} },
      payments: { image: 'vgate/payments-app:222222', digest: null, external: {} },
    },
    edges: [{ from: 'orders', dependency: 'payments', to: 'payments', proxy: 'orders-payments' }],
    edgeApi: 'http://127.0.0.1:18474',
    startedAt: new Date().toISOString(),
  };
}

function writeJunit(reportsDir: string, testcases: string[]) {
  const file = join(reportsDir, JOURNEY_JUNIT_REL);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `<testsuites><testsuite name="journey">${testcases.join('')}</testsuite></testsuites>`);
}

async function startVersionServer(routes: Record<string, { status?: number; body: string; contentType?: string }>) {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const hit = routes[path];
    if (!hit) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(hit.status ?? 200, { 'content-type': hit.contentType ?? 'application/json' });
    res.end(hit.body);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

const PASSING_PREPARE: JourneyGateHooks['prepare'] = () => ({ ok: true, actions: [] });

describe('journey gate: sealed runs', () => {
  it('passes on a sealed happy path, writes a valid verdict block with criteria binding, and tears down the env', async () => {
    const { project } = makeProject(
      {
        orders: { baseUrl: 'https://orders.sit.example.test' },
        payments: { baseUrl: 'https://payments.sit.example.test' },
      },
      { 'services/checkout/criteria/CHECKOUT.yaml': CRITERIA_YAML },
    );

    const calls: string[] = [];
    const hooks: JourneyGateHooks = {
      prepare: PASSING_PREPARE,
      journeyUp: (opts) => {
        calls.push(`up:${opts.journey.name}`);
        return Promise.resolve(fakeState(opts.reportsDir));
      },
      journeyDown: (_reports, journey) => {
        calls.push(`down:${journey}`);
        return Promise.resolve(true);
      },
      journeyEdgeBytes: () => Promise.resolve({ 'orders-payments': 18234, 'orders-app': 4096, 'payments-app': 2048 }),
      journeyOutbound: () =>
        Promise.resolve([
          // Outbound attempt by a dependency container is listed but does NOT fail the verdict.
          { from: 'orders-postgres', host: 'telemetry.example.test', port: null, blocked: true, member: 'orders' },
        ]),
      runTask: (taskName, taskArgs, extraEnv) => {
        calls.push(`task:${taskName}:${taskArgs.join(',')}`);
        if (taskName === 'journey:test') {
          assert.equal(extraEnv.JOURNEY, 'checkout');
          assert.equal(extraEnv.TEST_ENV, 'local');
          assert.ok(extraEnv.VGATE_RUN_STARTED);
          writeJunit(project.reportsDir, [
            '<testcase classname="checkout.spec.ts" name="[CHECKOUT-AC1] customer pays cart"/>',
            '<testcase classname="checkout.spec.ts" name="handles idempotent retry"/>',
          ]);
        }
        return Promise.resolve({ code: 0, output: `${taskName} ok`, durationMs: 10 });
      },
    };

    const result = await journeyGate(project, currentRuntime(), {
      journey: 'checkout',
      env: 'local',
      live: false,
      hooks,
    });

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, EXIT.ok);
    assert.match(result.summary, /^JOURNEY PASSED checkout\/local: 2 tests, 1 edge, wiring compatible/);
    assert.deepEqual(calls, [
      'task:typecheck:',
      'task:lint:',
      'up:checkout',
      'task:journey:test:JOURNEY=checkout,TEST_ENV=local',
      'down:checkout',
    ]);

    const onDisk = JSON.parse(readFileSync(join(project.reportsDir, 'verdict.json'), 'utf8')) as JourneyVerdict;
    assert.equal(onDisk.schema, 'vgate.verdict/1');
    assert.equal(onDisk.service, 'checkout');
    assert.equal(onDisk.environment, 'local');
    assert.equal(onDisk.verdict, 'pass');
    assert.equal(onDisk.complete, true);
    assert.deepEqual(validateJourneyBlock(onDisk.journey), []);
    assert.equal(onDisk.journey.sealed, true);
    assert.deepEqual(onDisk.journey.notRun, []);
    assert.equal(onDisk.journey.edges[0].bytes, 18234);
    assert.equal(onDisk.journey.edges[0].contract, 'compatible');
    assert.equal(onDisk.journey.members[0].digest, null);
    assert.equal(onDisk.journey.members[0].image, 'vgate/orders-app:111111');

    // Criteria binding matches exact bytes of reports/coverage/criteria.json
    const criteriaBytes = readFileSync(join(project.reportsDir, 'coverage', 'criteria.json'));
    assert.equal(onDisk.criteria?.sha256, createHash('sha256').update(criteriaBytes).digest('hex'));
    assert.equal(onDisk.criteria?.summary.passed, 1);
  });

  it('always calls journeyDown even when journey:test fails or throws, and fails verdict on member app outbound attempt', async () => {
    const { project } = makeProject({
      orders: { baseUrl: 'https://orders.sit.example.test' },
      payments: { baseUrl: 'https://payments.sit.example.test' },
    });

    let downCalled = 0;
    const result = await journeyGate(project, currentRuntime(), {
      journey: 'checkout',
      env: 'local',
      live: false,
      hooks: {
        prepare: PASSING_PREPARE,
        journeyUp: (opts) => Promise.resolve(fakeState(opts.reportsDir)),
        journeyDown: () => {
          downCalled++;
          return Promise.resolve(true);
        },
        journeyEdgeBytes: () => Promise.resolve({ 'orders-payments': 100, 'orders-app': 100, 'payments-app': 100 }),
        journeyOutbound: () =>
          Promise.resolve([
            { from: 'orders-app', host: 'evil.example.test', port: null, blocked: true, member: 'orders' },
          ]),
        runTask: (taskName) => {
          if (taskName === 'journey:test') return Promise.reject(new Error('playwright crashed'));
          return Promise.resolve({ code: 0, output: '', durationMs: 5 });
        },
      },
    });

    assert.equal(downCalled, 1, 'journeyDown must run even when journey:test throws');
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT.failed);

    // Also test outbound attempt alone failing an otherwise passing run
    downCalled = 0;
    const outboundRes = await journeyGate(project, currentRuntime(), {
      journey: 'checkout',
      env: 'local',
      live: false,
      hooks: {
        prepare: PASSING_PREPARE,
        journeyUp: (opts) => Promise.resolve(fakeState(opts.reportsDir)),
        journeyDown: () => {
          downCalled++;
          return Promise.resolve(true);
        },
        journeyEdgeBytes: () => Promise.resolve({ 'orders-payments': 100, 'orders-app': 100, 'payments-app': 100 }),
        journeyOutbound: () =>
          Promise.resolve([
            { from: 'payments-app', host: 'leak.example.test', port: null, blocked: true, member: 'payments' },
          ]),
        runTask: () => Promise.resolve({ code: 0, output: '', durationMs: 5 }),
      },
    });
    assert.equal(downCalled, 1);
    assert.equal(outboundRes.ok, false);
    assert.equal(outboundRes.exitCode, EXIT.failed);
    assert.ok(outboundRes.text?.some((l) => l.includes('OUTBOUND') && l.includes('leak.example.test')));
  });

  it('refuses --member-digest on a sealed run', async () => {
    const { project } = makeProject({
      orders: { baseUrl: 'https://orders.sit.example.test' },
      payments: { baseUrl: 'https://payments.sit.example.test' },
    });
    await assert.rejects(
      () =>
        journeyGate(project, currentRuntime(), {
          journey: 'checkout',
          env: 'local',
          memberDigests: [`orders=${DIGEST_A}`],
          live: false,
          hooks: { prepare: PASSING_PREPARE },
        }),
      UsageError,
    );
  });
});

describe('journey gate: shared environment digests and not-run.json', () => {
  it('resolves digests from --member-digest and versionPath (JSON and plain text), records fresh not-run.json, and never starts an env', async () => {
    const baseUrl = await startVersionServer({
      '/orders/version': { body: JSON.stringify({ digest: DIGEST_A }), contentType: 'application/json' },
      '/payments/version': { body: `${DIGEST_B}\n`, contentType: 'text/plain' },
    });
    const { project } = makeProject({
      orders: { baseUrl, versionPath: '/orders/version' },
      payments: { baseUrl, versionPath: '/payments/version' },
    });

    let upCalled = false;
    const result = await journeyGate(project, currentRuntime(), {
      journey: 'checkout',
      env: 'sit',
      memberDigests: [`orders=${DIGEST_A}`], // matches /orders/version
      live: false,
      hooks: {
        prepare: PASSING_PREPARE,
        journeyUp: () => {
          upCalled = true;
          return Promise.reject(new Error('must not start env on shared run'));
        },
        runTask: (taskName) => {
          if (taskName === 'journey:test') {
            writeJunit(project.reportsDir, ['<testcase classname="checkout.spec.ts" name="pays cart"/>']);
            const notRunPath = join(project.reportsDir, NOT_RUN_REL);
            mkdirSync(dirname(notRunPath), { recursive: true });
            writeFileSync(notRunPath, JSON.stringify(['refund after a cut connection']));
          }
          return Promise.resolve({ code: 0, output: '', durationMs: 5 });
        },
      },
    });

    assert.equal(upCalled, false);
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, EXIT.ok);
    const verdict = result.data as JourneyVerdict;
    assert.equal(verdict.complete, true);
    assert.equal(isPartial(verdict.journey), false);
    assert.equal(verdict.journey.sealed, false);
    assert.equal(verdict.journey.edges[0].bytes, null);
    assert.deepEqual(
      verdict.journey.members.map((m) => [m.name, m.image, m.digest]),
      [
        ['orders', null, DIGEST_A],
        ['payments', null, DIGEST_B],
      ],
    );
    assert.deepEqual(verdict.journey.notRun, ['refund after a cut connection']);
    assert.ok(result.text?.includes('NOT RUN  refund after a cut connection (@sealed)'));
  });

  it('refuses with exit 3 before any test runs when --member-digest and versionPath disagree', async () => {
    const baseUrl = await startVersionServer({
      '/orders/version': { body: JSON.stringify({ digest: DIGEST_A }) },
    });
    const { project } = makeProject({
      orders: { baseUrl, versionPath: '/orders/version' },
      payments: { baseUrl },
    });

    let testRan = false;
    const result = await journeyGate(project, currentRuntime(), {
      journey: 'checkout',
      env: 'sit',
      memberDigests: [`orders=${DIGEST_C}`],
      live: false,
      hooks: {
        prepare: PASSING_PREPARE,
        runTask: () => {
          testRan = true;
          return Promise.resolve({ code: 0, output: '', durationMs: 5 });
        },
      },
    });

    assert.equal(testRan, false, 'no test may run when digests disagree');
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT.notReady);
    assert.match(result.summary, /orders/);
    assert.equal(existsSync(join(project.reportsDir, 'verdict.json')), false);
  });

  it('refuses a malformed digest from flag (UsageError) or from versionPath (exit 3)', async () => {
    const baseUrl = await startVersionServer({
      '/orders/version': { body: JSON.stringify({ digest: 'sha256:not-64-hex' }) },
    });
    const { project } = makeProject({
      orders: { baseUrl, versionPath: '/orders/version' },
      payments: { baseUrl },
    });

    await assert.rejects(
      () =>
        journeyGate(project, currentRuntime(), {
          journey: 'checkout',
          env: 'sit',
          memberDigests: ['orders=latest'],
          live: false,
          hooks: { prepare: PASSING_PREPARE },
        }),
      UsageError,
    );

    let testRan = false;
    const res = await journeyGate(project, currentRuntime(), {
      journey: 'checkout',
      env: 'sit',
      live: false,
      hooks: {
        prepare: PASSING_PREPARE,
        runTask: () => {
          testRan = true;
          return Promise.resolve({ code: 0, output: '', durationMs: 5 });
        },
      },
    });
    assert.equal(testRan, false);
    assert.equal(res.exitCode, EXIT.notReady);
    assert.match(res.summary, /orders/);
  });

  it('marks the verdict partial when a shared-env member has no digest, and ignores a stale not-run.json', async () => {
    const { project } = makeProject({
      orders: { baseUrl: 'https://orders.sit.example.test' },
      payments: { baseUrl: 'https://payments.sit.example.test' },
    });

    // Plant a stale not-run.json from an earlier run.
    const notRunFile = join(project.reportsDir, NOT_RUN_REL);
    mkdirSync(dirname(notRunFile), { recursive: true });
    writeFileSync(notRunFile, JSON.stringify(['stale skipped test']));
    const old = new Date(Date.now() - 60_000);
    utimesSync(notRunFile, old, old);

    // Direct helper check: stale file older than run start is ignored.
    assert.deepEqual(readNotRun(project.reportsDir, Date.now() - 5_000, false), { titles: [] });

    const result = await journeyGate(project, currentRuntime(), {
      journey: 'checkout',
      env: 'sit',
      memberDigests: [`orders=${DIGEST_A}`], // payments has no digest
      live: false,
      hooks: {
        prepare: PASSING_PREPARE,
        runTask: (taskName) => {
          if (taskName === 'journey:test') {
            writeJunit(project.reportsDir, ['<testcase classname="checkout.spec.ts" name="pays cart"/>']);
          }
          return Promise.resolve({ code: 0, output: '', durationMs: 5 });
        },
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, EXIT.ok);
    const verdict = result.data as JourneyVerdict;
    assert.equal(verdict.complete, false, 'missing member digest makes the verdict partial');
    assert.equal(isPartial(verdict.journey), true);
    assert.deepEqual(verdict.journey.notRun, [], 'stale not-run.json must be ignored');
    assert.match(result.summary, /partial/);
  });
});

describe('journey gate: wiring, coverage failures, signing, and CLI main.ts wiring', () => {
  it('renders WIRING, UNEXERCISED and UNCALLED lines on failure and signs verdict.json when VGATE_SIGNING_KEY is set', async () => {
    const brokenPaymentsSpec = stringify({
      openapi: '3.1.0',
      info: { title: 'payments', version: '1' },
      paths: {},
    });
    const { project } = makeProject(
      {
        orders: { baseUrl: 'https://orders.sit.example.test' },
        payments: { baseUrl: 'https://payments.sit.example.test' },
      },
      { 'services/payments/openapi.yaml': brokenPaymentsSpec },
    );

    const prevKey = process.env.VGATE_SIGNING_KEY;
    process.env.VGATE_SIGNING_KEY = 'test-hmac-key-for-journey-verdict';
    try {
      const result = await journeyGate(project, currentRuntime(), {
        journey: 'checkout',
        env: 'local',
        live: false,
        hooks: {
          prepare: PASSING_PREPARE,
          journeyUp: (opts) => Promise.resolve(fakeState(opts.reportsDir)),
          journeyDown: () => Promise.resolve(true),
          journeyEdgeBytes: () => Promise.resolve({ 'orders-payments': 0, 'orders-app': 100 }),
          journeyOutbound: () => Promise.resolve([]),
          runTask: () => Promise.resolve({ code: 0, output: 'ok', durationMs: 5 }),
        },
      });
      assert.equal(result.ok, false);
      assert.equal(result.exitCode, EXIT.failed);
      assert.match(result.summary, /^JOURNEY FAILED checkout\/local:/);
      assert.ok(result.text?.some((l) => l.startsWith('WIRING  orders.payments -> payments breaking:')));
      assert.ok(result.text?.includes('UNEXERCISED  orders -> payments'));
      assert.ok(result.text?.includes('UNCALLED  payments'));

      const signed = JSON.parse(readFileSync(join(project.reportsDir, 'verdict.json'), 'utf8')) as {
        payload?: JourneyVerdict;
        signature?: { algorithm: string };
      };
      assert.ok(signed.signature, 'verdict.json should be signed when VGATE_SIGNING_KEY is set');
      assert.equal(signed.payload?.journey.edges[0].contract, 'breaking');
    } finally {
      if (prevKey === undefined) delete process.env.VGATE_SIGNING_KEY;
      else process.env.VGATE_SIGNING_KEY = prevKey;
    }
  });

  it('cli/main.ts rejects --journey with --service, rejects --member-digest without --journey, and wires up|down|status --journey', () => {
    const { root } = makeProject({
      orders: { baseUrl: 'https://orders.sit.example.test' },
      payments: { baseUrl: 'https://payments.sit.example.test' },
    });
    const runCli = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', join(import.meta.dirname, 'main.ts'), ...args, '--root', root, '--json'],
        {
          cwd: import.meta.dirname,
          encoding: 'utf8',
        },
      );

    for (const cmd of ['gate', 'up', 'down', 'status', 'push']) {
      const r = runCli(cmd, '--journey', 'checkout', '--service', 'orders');
      assert.equal(r.status, EXIT.usage, `${cmd} --journey + --service must exit 2`);
      assert.match(r.stdout, /not both/i);
    }

    const badDigestFlag = runCli('gate', '--service', 'orders', '--member-digest', `orders=${DIGEST_A}`);
    assert.equal(badDigestFlag.status, EXIT.usage);
    assert.match(badDigestFlag.stdout, /--member-digest belongs to --journey/);

    // status --journey reaches cli/journey-env.ts (nothing is running here, so it reads DOWN without Docker work).
    const status = runCli('status', '--journey', 'checkout');
    assert.equal(status.status, EXIT.ok, status.stdout);
    assert.match(status.stdout, /checkout: DOWN/);
  });
});

describe('journey gate: evidence that proves nothing never passes', () => {
  const sealedHooks = (
    project: ProjectConfig,
    testcases: string[] | null,
    outbound: JourneyGateHooks['journeyOutbound'] = () => Promise.resolve([]),
  ): JourneyGateHooks => ({
    prepare: PASSING_PREPARE,
    journeyUp: (opts) => Promise.resolve(fakeState(opts.reportsDir)),
    journeyDown: () => Promise.resolve(true),
    journeyEdgeBytes: () => Promise.resolve({ 'orders-payments': 100, 'orders-app': 100, 'payments-app': 100 }),
    journeyOutbound: outbound,
    runTask: (taskName) => {
      if (taskName === 'journey:test' && testcases !== null) writeJunit(project.reportsDir, testcases);
      return Promise.resolve({ code: 0, output: '', durationMs: 1 });
    },
  });
  const sealedProject = () =>
    makeProject({
      orders: { baseUrl: 'https://orders.sit.example.test' },
      payments: { baseUrl: 'https://payments.sit.example.test' },
    }).project;

  it('fails a run whose every test was skipped, or whose test step left no JUnit report', async () => {
    const skippedProject = sealedProject();
    const skipped = await journeyGate(skippedProject, currentRuntime(), {
      journey: 'checkout',
      env: 'local',
      live: false,
      hooks: sealedHooks(skippedProject, [
        '<testcase classname="checkout.spec.ts" name="pays"><skipped/></testcase>',
        '<testcase classname="checkout.spec.ts" name="declines"><skipped/></testcase>',
      ]),
    });
    assert.equal(skipped.ok, false);
    assert.equal((skipped.data as JourneyVerdict).verdict, 'fail');
    assert.match(skipped.summary, /no tests ran/);
    assert.ok(skipped.text?.includes('NO TESTS  every test was skipped'));

    const silentProject = sealedProject();
    const silent = await journeyGate(silentProject, currentRuntime(), {
      journey: 'checkout',
      env: 'local',
      live: false,
      hooks: sealedHooks(silentProject, null),
    });
    assert.equal(silent.ok, false);
    assert.match(silent.summary, /the test step left no JUnit report/);
  });

  it('fails a sealed run when the outbound watch could not be read', async () => {
    const project = sealedProject();
    const result = await journeyGate(project, currentRuntime(), {
      journey: 'checkout',
      env: 'local',
      live: false,
      hooks: sealedHooks(project, ['<testcase classname="checkout.spec.ts" name="pays"/>'], () =>
        Promise.reject(new Error('docker compose logs failed')),
      ),
    });
    assert.equal(result.ok, false);
    assert.deepEqual((result.data as JourneyVerdict).problems, ['the outbound watch failed']);
    assert.ok(result.text?.includes('OUTBOUND WATCH FAILED  docker compose logs failed'));
  });

  it('marks a shared run with a skipped test partial, and resolves ${VAR} in a member baseUrl before reading its digest', async () => {
    const host = (await startVersionServer({ '/version': { body: JSON.stringify({ digest: DIGEST_A }) } })).slice(
      'http://'.length,
    );
    const { project } = makeProject({
      orders: { baseUrl: 'http://${CHECKOUT_TEST_HOST}', versionPath: '/version' },
      payments: { baseUrl: `http://${host}` },
    });
    const run = () =>
      journeyGate(project, currentRuntime(), {
        journey: 'checkout',
        env: 'sit',
        memberDigests: [`payments=${DIGEST_B}`],
        live: false,
        hooks: {
          prepare: PASSING_PREPARE,
          runTask: (taskName) => {
            if (taskName === 'journey:test')
              writeJunit(project.reportsDir, [
                '<testcase classname="checkout.spec.ts" name="pays"/>',
                '<testcase classname="checkout.spec.ts" name="refunds"><skipped/></testcase>',
              ]);
            return Promise.resolve({ code: 0, output: '', durationMs: 1 });
          },
        },
      });

    delete process.env.CHECKOUT_TEST_HOST;
    const missing = await run();
    assert.equal(missing.exitCode, EXIT.notReady);
    assert.match(missing.summary, /CHECKOUT_TEST_HOST is required/);

    process.env.CHECKOUT_TEST_HOST = host;
    try {
      const result = await run();
      const verdict = result.data as JourneyVerdict;
      assert.equal(verdict.journey.members.find((m) => m.name === 'orders')?.digest, DIGEST_A);
      assert.equal(verdict.complete, false);
      assert.deepEqual(verdict.problems, ['1 skipped on a shared environment']);
      assert.ok(result.text?.some((line) => line.startsWith('SKIPPED  1 test(s) skipped on sit')));
    } finally {
      delete process.env.CHECKOUT_TEST_HOST;
    }
  });
});
