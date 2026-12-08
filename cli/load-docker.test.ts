/**
 * `vgate load` against the real example-payments in a real sealed environment, with the real k6 image and the real
 * measuring proxy:
 *   - it passes on the service as it is (two scenarios: the seeded `list-charges` and an anonymous one), and the seed
 *     really is in the database;
 *   - it is a breach when the handler is slowed (a temporary copy with an injected delay, never committed into the
 *     service), and a script that patches k6's own http module to lie is not a pass;
 *   - it is inconclusive when the load cannot be produced (a script that sleeps, so its iterations cannot keep up with
 *     the virtual users vgate allows);
 *   - a hung app is a breach.
 *
 * Skipped unless VGATE_DOCKER_TESTS=1. It builds the app, starts Postgres, Kafka and a card acquirer stub, so give it a
 * few minutes and Docker's memory; every environment and container is removed in `finally`. Name what it starts with
 * `RUN_ID=<prefix>` (the run id is part of every container's name).
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { envDown } from '../framework/env/lifecycle.ts';
import { readProject } from '../framework/project.ts';
import { dockerOps, load, type LoadOps } from './load.ts';
import { run as dockerRun } from '../framework/env/lifecycle.ts';

const DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const skip = DOCKER ? false : 'set VGATE_DOCKER_TESTS=1 (needs Docker, builds an image, pulls grafana/k6)';
const REPO = join(import.meta.dirname, '..');
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A project of its own holding a copy of example-payments (without what vgate generates) that the test may edit. */
function projectWithPayments(): { root: string; service: string } {
  const root = mkdtempSync(join(tmpdir(), 'vgate-loadlive-'));
  temps.push(root);
  const service = join(root, 'services', 'example-payments');
  mkdirSync(join(root, 'services'), { recursive: true });
  writeFileSync(join(root, 'vgate.yaml'), 'version: 0.0.0\nservicesDir: services\n');
  cpSync(join(REPO, 'services', 'example-payments'), service, {
    recursive: true,
    filter: (source) => !/\/(generated|node_modules|tests)(\/|$)/.test(source),
  });
  return { root, service };
}

const options = { service: 'example-payments', env: 'local', live: true } as const;

function rows(root: string) {
  const doc = JSON.parse(readFileSync(join(root, 'reports', 'load.json'), 'utf8')) as {
    verdict: string;
    sealed: boolean;
    findings: Array<{ severity: string; id: string; detail: string }>;
    details: { scenarios: Array<Record<string, unknown>> };
  };
  process.stderr.write(`load.json: ${JSON.stringify({ verdict: doc.verdict, scenarios: doc.details.scenarios })}\n`);
  return doc;
}

/** Adds a scenario (a script and its load.yaml entry) to the copy of the service. */
function addScenario(service: string, name: string, script: string, extra = ''): void {
  writeFileSync(join(service, 'load', `${name}.js`), script);
  const file = join(service, 'load.yaml');
  writeFileSync(
    file,
    `${readFileSync(file, 'utf8')}  ${name}:\n    script: load/${name}.js\n    rate: 20\n    duration: 20s\n${extra}    budgets: { p95Ms: 400, errorRate: 0.01 }\n`,
  );
}

/** Ops that run for real, and watch: what the database held when k6 started, and what k6 wrote to standard output. */
function watching(): { ops: LoadOps; seeded: string[]; stdout: Record<string, string> } {
  const seeded: string[] = [];
  const stdout: Record<string, string> = {};
  const ops: LoadOps = {
    ...dockerOps,
    k6: async (container, secrets, timeoutMs) => {
      if (seeded.length === 0) {
        const ids = (
          await dockerRun('docker', ['ps', '-q', '--filter', 'label=com.docker.compose.service=postgres'])
        ).out
          .split('\n')
          .filter((id) => id !== '');
        for (const id of ids) {
          const counted = await dockerRun('docker', [
            'exec',
            id,
            'psql',
            '-U',
            'payments',
            '-d',
            'payments',
            '-tAc',
            "select count(*), count(distinct customer_id) from payments where customer_id like 'cust-load-%'",
          ]);
          if (counted.code === 0) seeded.push(counted.out.trim());
        }
      }
      const ran = await dockerOps.k6(container, secrets, timeoutMs);
      stdout[/^vgate-load-[^-]+-[0-9a-f]{4}-(.+)$/.exec(container.name)?.[1] ?? container.name] = ran.stdout;
      return ran;
    },
  };
  return { ops, seeded, stdout };
}

describe('vgate load against example-payments (Docker)', { skip }, () => {
  it(
    'passes on the real service, sealed, on seeded rows, anonymous scenarios included',
    { timeout: 20 * 60_000 },
    async () => {
      const { root, service } = projectWithPayments();
      // An anonymous scenario: the health endpoint, with no user, so k6 gets no AUTH_HEADER at all.
      addScenario(
        service,
        'open-health',
        "import http from 'k6/http';\nexport default function () {\n  const headers = __ENV.AUTH_HEADER ? { [__ENV.AUTH_HEADER]: __ENV.AUTH_VALUE } : {};\n  http.get(`${__ENV.BASE_URL}/health`, { headers });\n}\n",
      );
      const { ops, seeded, stdout } = watching();
      const started = Date.now();
      try {
        const result = await load(readProject(root), options, ops);
        process.stderr.write(`pass run: ${((Date.now() - started) / 1000).toFixed(0)} s, ${result.summary}\n`);
        const doc = rows(root);
        assert.equal(result.exitCode, 0, result.summary);
        assert.equal(doc.verdict, 'pass');
        assert.equal(doc.sealed, true);
        const [charges, health] = doc.details.scenarios;
        assert.deepEqual(
          [charges.name, charges.state, health.name, health.state],
          ['list-charges', 'pass', 'open-health', 'pass'],
        );
        assert.ok((charges.achievedRate as number) >= 47.5, `achieved ${String(charges.achievedRate)}/s`);
        assert.ok((charges.requests as number) >= 1400);
        assert.ok((health.requests as number) >= 380);
        // The proxy's own record: every status of the seeded scenario was a 200, and the anonymous one had no false 401.
        for (const name of ['list-charges', 'open-health']) {
          const proxy = JSON.parse(readFileSync(join(root, 'reports', 'load', `${name}.proxy.json`), 'utf8')) as {
            statuses: Record<string, number>;
            errors: Record<string, number>;
          };
          assert.deepEqual(Object.keys(proxy.statuses), ['200'], `${name}: ${JSON.stringify(proxy.statuses)}`);
          assert.deepEqual(Object.values(proxy.errors), [0, 0, 0, 0]);
        }
        // The seed is in the database: ten customers, twenty charges each.
        assert.ok(seeded.includes('200|10'), `seed rows: ${JSON.stringify(seeded)}`);
        // The report and the logs hold no credential.
        const key = process.env.EXAMPLE_PAYMENTS_API_KEY ?? 'payments-key';
        for (const file of ['load.json', 'load.md', 'load/list-charges.k6.log', 'load/list-charges.summary.json'])
          assert.ok(!readFileSync(join(root, 'reports', file), 'utf8').includes(key), `${file} holds the key`);
        const capture = process.env.VGATE_CAPTURE_DIR;
        if (capture) {
          mkdirSync(capture, { recursive: true });
          writeFileSync(join(capture, 'k6-stdout.txt'), stdout['list-charges'] ?? '');
          writeFileSync(join(capture, 'load.json'), readFileSync(join(root, 'reports', 'load.json'), 'utf8'));
          writeFileSync(
            join(capture, 'list-charges.proxy.json'),
            readFileSync(join(root, 'reports', 'load', 'list-charges.proxy.json'), 'utf8'),
          );
        }
      } finally {
        await envDown(join(root, 'reports'), 'example-payments');
      }
    },
  );

  it(
    'is a breach when the handler is slowed by 400 ms, and a script that patches k6 to lie is not a pass',
    { timeout: 20 * 60_000 },
    async () => {
      const { root, service } = projectWithPayments();
      const server = join(service, 'app', 'server.ts');
      const text = readFileSync(server, 'utf8');
      const slowed = text.replace(
        'async function listCharges(url: URL): Promise<{ charges: ChargeDetail[] }> {',
        'async function listCharges(url: URL): Promise<{ charges: ChargeDetail[] }> {\n  await new Promise((resolve) => setTimeout(resolve, 400));',
      );
      assert.notEqual(slowed, text, 'the delay was injected');
      writeFileSync(server, slowed);
      // A script that replaces k6's http.get with one that answers at once: it makes no request, and says it succeeded.
      addScenario(
        service,
        'forger',
        "import http from 'k6/http';\nhttp.get = () => ({ status: 200, timings: { duration: 1 }, body: '' });\nexport default function () {\n  http.get(`${__ENV.BASE_URL}/charges`);\n}\n",
      );
      const started = Date.now();
      try {
        const result = await load(readProject(root), options);
        process.stderr.write(`breach run: ${((Date.now() - started) / 1000).toFixed(0)} s, ${result.summary}\n`);
        const doc = rows(root);
        assert.equal(result.exitCode, 1, result.summary);
        assert.equal(doc.verdict, 'breach');
        assert.equal(doc.details.scenarios[0].state, 'breach');
        assert.ok(
          doc.findings.some((f) => f.severity === 'block' && f.id === 'list-charges.p95'),
          JSON.stringify(doc.findings),
        );
        const forger = doc.details.scenarios[1];
        assert.notEqual(forger.state, 'pass', `the forging script must not pass: ${JSON.stringify(forger)}`);
      } finally {
        await envDown(join(root, 'reports'), 'example-payments');
      }
    },
  );

  it('is inconclusive when the script cannot keep up with the rate', { timeout: 20 * 60_000 }, async () => {
    const { root, service } = projectWithPayments();
    // Every iteration holds its virtual user for 5 s: 50/s needs 250 of them, vgate allows 75.
    writeFileSync(
      join(service, 'load', 'list-charges.js'),
      `import http from 'k6/http';\nimport { sleep } from 'k6';\nexport default function () {\n  http.get(\`\${__ENV.BASE_URL}/charges?customer=c1\`, { headers: { [__ENV.AUTH_HEADER]: __ENV.AUTH_VALUE } });\n  sleep(5);\n}\n`,
    );
    // Budgets nobody could break, so the only thing wrong with this run is that the load cannot be produced.
    writeFileSync(
      join(service, 'load.yaml'),
      'scenarios:\n  list-charges:\n    script: load/list-charges.js\n    user: orders\n    rate: 50\n    duration: 30s\n    budgets: { p95Ms: 60000, p99Ms: 60000, errorRate: 1 }\n',
    );
    const started = Date.now();
    try {
      const result = await load(readProject(root), options);
      process.stderr.write(`inconclusive run: ${((Date.now() - started) / 1000).toFixed(0)} s, ${result.summary}\n`);
      const doc = rows(root);
      assert.equal(result.exitCode, 1, result.summary);
      assert.equal(doc.verdict, 'inconclusive');
      assert.equal(doc.details.scenarios[0].state, 'inconclusive');
      assert.match(String(doc.details.scenarios[0].why), /received \d+ requests in the window|dropped/);
    } finally {
      await envDown(join(root, 'reports'), 'example-payments');
    }
  });

  it('a hung app is a breach, not a quiet inconclusive', { timeout: 20 * 60_000 }, async () => {
    const { root, service } = projectWithPayments();
    const server = join(service, 'app', 'server.ts');
    const text = readFileSync(server, 'utf8');
    // Every list request is accepted and never answered.
    const hung = text.replace(
      'async function listCharges(url: URL): Promise<{ charges: ChargeDetail[] }> {',
      'async function listCharges(url: URL): Promise<{ charges: ChargeDetail[] }> {\n  await new Promise(() => undefined);',
    );
    assert.notEqual(hung, text, 'the hang was injected');
    writeFileSync(server, hung);
    const started = Date.now();
    try {
      const result = await load(readProject(root), options);
      process.stderr.write(`hung run: ${((Date.now() - started) / 1000).toFixed(0)} s, ${result.summary}\n`);
      const doc = rows(root);
      assert.equal(result.exitCode, 1, result.summary);
      assert.equal(doc.verdict, 'breach', JSON.stringify(doc.details.scenarios));
      assert.ok(doc.findings.some((f) => f.severity === 'block' && f.id === 'list-charges.errorRate'));
      assert.match(JSON.stringify(doc.findings), /unanswered at the end of the window|given up on/);
    } finally {
      await envDown(join(root, 'reports'), 'example-payments');
    }
  });

  it(
    'a stack the person started (allowLoad: true): the proxy reaches the host through the default bridge, k6 only the proxy',
    { timeout: 10 * 60_000 },
    async () => {
      const hits: string[] = [];
      const app: Server = createServer((req, res) => {
        hits.push(`${req.method} ${req.url} host=${req.headers.host}`);
        res.writeHead(200).end('ok');
      });
      await new Promise<void>((done) => app.listen(0, '0.0.0.0', done));
      const port = (app.address() as AddressInfo).port;
      const root = mkdtempSync(join(tmpdir(), 'vgate-loadlive-host-'));
      temps.push(root);
      const svc = join(root, 'services', 'svc');
      mkdirSync(join(svc, 'load'), { recursive: true });
      writeFileSync(join(root, 'vgate.yaml'), 'version: 0.0.0\nservicesDir: services\n');
      writeFileSync(join(svc, 'openapi.yaml'), 'openapi: 3.1.0\ninfo: { title: t, version: "1" }\npaths: {}\n');
      writeFileSync(
        join(svc, 'service.yaml'),
        `name: svc\nspec: openapi.yaml\nenvironments:\n  local:\n    disposable: true\n    allowLoad: true\n    baseUrl: http://127.0.0.1:${port}\n    healthPath: /health\n    users: {}\n`,
      );
      writeFileSync(
        join(svc, 'load.yaml'),
        'scenarios:\n  ping:\n    script: load/ping.js\n    rate: 20\n    duration: 10s\n    budgets: { p95Ms: 400 }\n',
      );
      writeFileSync(
        join(svc, 'load', 'ping.js'),
        "import http from 'k6/http';\nexport default function () {\n  http.get(`${__ENV.BASE_URL}/ping`);\n}\n",
      );
      try {
        const result = await load(readProject(root), { service: 'svc', env: 'local', live: true });
        process.stderr.write(`host run: ${result.summary}\n`);
        const doc = rows(root);
        assert.equal(result.exitCode, 0, result.summary);
        assert.equal(doc.sealed, false, 'a run that vgate did not seal says so');
        assert.equal(doc.details.scenarios[0].state, 'pass');
        assert.ok(
          hits.filter((h) => h.startsWith('GET /ping')).length >= 190,
          `${hits.length} requests reached the app`,
        );
        assert.ok(!hits.some((h) => h.includes('/__vgate/')), 'the proxy’s own paths never reach the app');
      } finally {
        await new Promise((done) => app.close(done));
      }
    },
  );
});
