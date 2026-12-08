/**
 * `vgate dast` against real Docker and the real ZAP image: a clean service passes, the same service with an HTML
 * answer served without CSP and anti-clickjacking headers (as the anonymous caller and, behind the key, as the user) is a breach, and a scan cut by the time limit is inconclusive. Skipped unless
 * VGATE_DOCKER_TESTS=1 (it pulls the ZAP image, about 2.3 GB, and runs it for minutes). Cleans up in `finally`.
 *
 * The service is a few lines of Node with no dependencies, so the run measures ZAP and not an app's database or broker.
 * Every container of this test is named with the prefix VGATE_DAST_TEST_PREFIX (default `vgate-dast-test`), and the
 * sealed environment's compose project with RUN_ID `${prefix}`, so a person can find and remove them.
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { envDown } from '../framework/env/lifecycle.ts';
import { readProject, type ProjectConfig } from '../framework/project.ts';
import type { CheckReport } from '../packages/schema/checks.ts';
import { dast, sweepZap, type DastDetails } from './dast.ts';
import { currentRuntime } from './runtime.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const PREFIX = process.env.VGATE_DAST_TEST_PREFIX ?? 'vgate-dast-test';
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const KEY = 'buyer-key-7f3a9c21d4e8';

const DOCKERFILE = [
  'FROM node:22.20.0-alpine3.22',
  'WORKDIR /app',
  'COPY server.mjs ./',
  'USER node',
  'CMD ["node", "server.mjs"]',
  '',
].join('\n');

const HARDENING = `{
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
}`;

/** The clean app answers JSON only, hardened; the vulnerable one reflects a value into an HTML page without those headers. */
const server = (vulnerable: boolean) => `
import { createServer } from 'node:http';
const HARDENING = ${HARDENING};
const KEY = '${KEY}';
createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...HARDENING });
    return res.end(JSON.stringify({ status: 'UP' }));
  }
  if (url.pathname === '/greet' && req.method === 'GET') {
    const name = url.searchParams.get('name') ?? 'friend';
    ${
      vulnerable
        ? `res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<html><body><p>Hello ' + name + '</p></body></html>');`
        : `res.writeHead(200, { 'Content-Type': 'application/json', ...HARDENING });
    return res.end(JSON.stringify({ greeting: 'Hello ' + name.replace(/[^A-Za-z0-9 ]/g, '').slice(0, 40) }));`
    }
  }
  if (url.pathname === '/orders' && req.method === 'GET') {
    if (req.headers['x-api-key'] !== KEY) {
      res.writeHead(401, { 'Content-Type': 'application/json', ...HARDENING });
      return res.end(JSON.stringify({ code: 'unauthorized' }));
    }
    const note = url.searchParams.get('note') ?? '';
    ${
      vulnerable
        ? `res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<html><body><p>Order note: ' + note + '</p></body></html>');`
        : `res.writeHead(200, { 'Content-Type': 'application/json', ...HARDENING });
    return res.end(JSON.stringify({ note: note.replace(/[^A-Za-z0-9 ]/g, '').slice(0, 40) }));`
    }
  }
  res.writeHead(404, { 'Content-Type': 'application/json', ...HARDENING });
  res.end(JSON.stringify({ code: 'not_found' }));
}).listen(8080, '0.0.0.0');
`;

const OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'Greeter', version: '1.0.0' },
  servers: [{ url: 'https://greeter.example.test' }],
  components: { securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-Api-Key' } } },
  paths: {
    '/health': {
      get: {
        operationId: 'health',
        responses: { '200': { description: 'up', content: { 'application/json': { schema: { type: 'object' } } } } },
      },
    },
    '/orders': {
      get: {
        operationId: 'listOrders',
        security: [{ apiKey: [] }],
        parameters: [{ name: 'note', in: 'query', required: false, schema: { type: 'string' } }],
        responses: { '200': { description: 'orders' }, '401': { description: 'no key' } },
      },
    },
    '/greet': {
      get: {
        operationId: 'greet',
        parameters: [{ name: 'name', in: 'query', required: false, schema: { type: 'string' } }],
        responses: { '200': { description: 'a greeting' } },
      },
    },
  },
};

function tinyProject(vulnerable: boolean, dastYaml?: string): ProjectConfig {
  const root = mkdtempSync(join(tmpdir(), 'vgate-dast-docker-'));
  temps.push(root);
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write('vgate.yaml', 'servicesDir: services\n');
  write(
    'services/greeter/service.yaml',
    stringify({
      name: 'greeter',
      spec: 'openapi.yaml',
      environment: {
        app: { build: { context: 'services/greeter/app' }, port: 8080, health: '/health' },
        dependencies: {},
      },
      environments: {
        local: {
          disposable: true,
          baseUrl: '{app.url}',
          healthPath: '/health',
          auth: { header: 'X-Api-Key', scheme: '' },
          users: { buyer: { token: KEY } },
        },
      },
    }),
  );
  write('services/greeter/openapi.yaml', stringify(OPENAPI));
  write('services/greeter/app/Dockerfile', DOCKERFILE);
  write('services/greeter/app/server.mjs', server(vulnerable));
  if (dastYaml !== undefined) write('services/greeter/dast.yaml', dastYaml);
  return readProject(root);
}

async function scan(vulnerable: boolean, options: { maxMs?: number; minScanMs?: number } = {}) {
  const project = tinyProject(vulnerable);
  process.env.RUN_ID = PREFIX.replace(/[^a-z0-9]/gi, '').slice(0, 8);
  const started = Date.now();
  try {
    const result = await dast(project, currentRuntime(), {
      service: 'greeter',
      env: 'local',
      live: true,
      namePrefix: PREFIX,
      seams: { maxMs: options.maxMs, minScanMs: options.minScanMs },
    });
    const report = JSON.parse(readFileSync(join(project.reportsDir, 'dast.json'), 'utf8')) as CheckReport<DastDetails>;
    if (process.env.VGATE_DAST_TEST_KEEP)
      cpSync(
        project.reportsDir,
        `${process.env.VGATE_DAST_TEST_KEEP}/${vulnerable ? 'vulnerable' : 'clean'}-${options.maxMs ?? 0}`,
        { recursive: true },
      );
    console.error(`dast-docker: ${result.summary} in ${((Date.now() - started) / 1000).toFixed(0)}s`);
    return { result, report, project };
  } finally {
    await sweepZap(project, 'greeter');
    await envDown(project.reportsDir, 'greeter');
  }
}

describe('vgate dast with real ZAP', { skip: !RUN_DOCKER && 'set VGATE_DOCKER_TESTS=1 to run Docker tests' }, () => {
  it('a clean service passes', { timeout: 20 * 60_000 }, async () => {
    const { result, report } = await scan(false);
    assert.equal(report.verdict, 'pass', `${result.summary}\n${report.reasons.join('\n')}`);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(
      report.details.scans.map((s) => s.as),
      ['anonymous', 'buyer'],
    );
    assert.ok(report.details.scans.every((s) => s.requests > 0));
    // The user was let in: the share of 401 and 403 is measured and well below the limit of 90 %.
    const buyer = report.details.scans.find((s) => s.as === 'buyer');
    assert.ok(buyer?.rejectedShare !== undefined && buyer.rejectedShare < 0.9, JSON.stringify(buyer));
    assert.ok(buyer.notFoundShare !== undefined && buyer.notFoundShare < 0.9, JSON.stringify(buyer));
  });

  it(
    'an HTML answer without CSP and frame protection is a breach, named by plugin id and path',
    { timeout: 20 * 60_000 },
    async () => {
      const { result, report, project } = await scan(true);
      assert.equal(report.verdict, 'breach', `${result.summary}\n${report.reasons.join('\n')}`);
      assert.equal(result.exitCode, 1);
      const blocked = report.findings.filter((f) => f.severity === 'block').map((f) => f.id);
      assert.ok(blocked.includes('10038:/greet'), blocked.join(', '));
      assert.ok(blocked.includes('10020:/greet'), blocked.join(', '));
      // /orders answers HTML only with the key: ZAP sees it there only if the user's header reached the app.
      assert.ok(blocked.includes('10038:/orders'), blocked.join(', '));
      // The credential is in no file the run wrote, ZAP's own reports and log included.
      const files = readdirSync(project.reportsDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
      assert.ok(files.length > 4);
      for (const file of files) {
        const path = join(file.parentPath, file.name);
        if (path.includes(`${join(project.reportsDir, 'env')}`)) continue;
        assert.ok(!readFileSync(path, 'utf8').includes(KEY), `${path} holds the credential`);
      }
    },
  );

  it('a scan cut by the time limit is inconclusive', { timeout: 10 * 60_000 }, async () => {
    // 5 s cannot hold a scan (ZAP alone takes longer to start), so the first scan is always cut; minScanMs below it makes
    // that scan start rather than be skipped. A 25 s limit was not enough: on a fast runner both scans finished in 24 s.
    const { result, report } = await scan(false, { maxMs: 5_000, minScanMs: 1_000 });
    assert.equal(report.verdict, 'inconclusive', result.summary);
    assert.equal(result.exitCode, 1);
    // The scan was running when the limit came (not skipped for lack of time): the reason says it was stopped.
    assert.match(report.reasons.join(' '), /stopped at the time limit/, report.reasons.join(' | '));
  });
});
