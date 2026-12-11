/**
 * `vgate resources` work counters against real Docker, real Postgres with pg_stat_statements, and a real app: a
 * list endpoint that answers the same JSON but now runs one statement per row (an N+1) is a breach on `queries`, named
 * by its operation with `--attribution test`, and judged per round by default; and a change that does the same work
 * raises nothing about it.
 *
 * Skipped unless VGATE_DOCKER_TESTS=1. It builds the app twice per run and starts Postgres, so give it several minutes
 * and Docker's memory; every environment and container is removed in `finally`. Everything it starts has `m8eff` in
 * its name (the service is called m8eff-lister; each side gets its own run id), and both sealed environments are
 * brought down by `envDown`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { envDown } from '../framework/env/lifecycle.ts';
import { readProject } from '../framework/project.ts';
import type { ResourcesReport } from '../framework/resources/types.ts';
import { resources } from './resources.ts';
import { currentRuntime } from './runtime.ts';

const DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const skip = DOCKER ? false : 'set VGATE_DOCKER_TESTS=1 (needs Docker, builds an image, pulls postgres)';
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const KEY = 'lister-key-3c9a17e2';
const SERVICE = 'm8eff-lister';

const DOCKERFILE = [
  'FROM node:22.20.0-alpine3.22',
  'WORKDIR /app',
  'COPY package.json ./',
  'RUN npm install --omit=dev --no-audit --no-fund --loglevel=error',
  'COPY server.mjs ./',
  'USER node',
  'CMD ["node", "server.mjs"]',
  '',
].join('\n');

/** The same JSON from both versions: the base lists in one statement, the change in one per row. */
const server = (nPlusOne: boolean) => `
import { createServer } from 'node:http';
import pg from 'pg';
const db = new pg.Pool({ connectionString: process.env.LISTER_DB_URL, max: 4 });
const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};
async function list() {
${
  nPlusOne
    ? `  const ids = (await db.query('SELECT id FROM items ORDER BY id')).rows;
  const items = [];
  for (const { id } of ids) items.push((await db.query('SELECT id, name FROM items WHERE id = $1', [id])).rows[0]);
  return items;`
    : `  return (await db.query('SELECT id, name FROM items ORDER BY id')).rows;`
}
}
createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (url.pathname === '/health') return send(res, 200, { status: 'UP' });
    if (req.headers['x-api-key'] !== '${KEY}') return send(res, 401, { error: 'no key' });
    if (url.pathname === '/items' && req.method === 'GET') return send(res, 200, { items: await list() });
    const one = /^\\/items\\/(\\d+)$/.exec(url.pathname);
    if (one && req.method === 'GET') {
      const row = (await db.query('SELECT id, name FROM items WHERE id = $1', [one[1]])).rows[0];
      return row ? send(res, 200, row) : send(res, 404, { error: 'not found' });
    }
    send(res, 404, { error: 'not found' });
  } catch (error) {
    send(res, 500, { error: String(error) });
  }
}).listen(8080);
`;

const OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'Lister', version: '1.0.0' },
  security: [{ apiKey: [] }],
  components: {
    securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-Api-Key' } },
    schemas: {
      Item: {
        type: 'object',
        required: ['id', 'name'],
        properties: { id: { type: 'integer' }, name: { type: 'string' } },
      },
      Error: { type: 'object', required: ['error'], properties: { error: { type: 'string' } } },
    },
  },
  paths: {
    '/health': {
      get: {
        operationId: 'health',
        security: [],
        responses: {
          '200': {
            description: 'up',
            content: {
              'application/json': {
                schema: { type: 'object', required: ['status'], properties: { status: { type: 'string' } } },
              },
            },
          },
        },
      },
    },
    '/items': {
      get: {
        operationId: 'listItems',
        responses: {
          '200': {
            description: 'the items',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['items'],
                  properties: { items: { type: 'array', items: { $ref: '#/components/schemas/Item' } } },
                },
              },
            },
          },
        },
      },
    },
    '/items/{id}': {
      get: {
        operationId: 'getItem',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: {
          '200': {
            description: 'the item',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } },
          },
          '404': {
            description: 'not found',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
  },
};

const SPEC = `
import { createTest, expect } from '@vgate/framework/fixtures.ts';

const test = createTest<any>();
test.describe.configure({ mode: 'parallel' });

test.describe('GET /health', () => {
  test('[HLT-200] answers UP without a key', async ({ api }) => {
    expect((await api.anonymous().get('/health')).expectSuccess()).toEqual({ status: 'UP' });
  });
});

test.describe('GET /items', () => {
  test('[ITM-200-ALL] lists the twelve seeded items', async ({ api }) => {
    const body = (await api.as('reader').get('/items')).expectSuccess() as { items: unknown[] };
    expect(body.items).toHaveLength(12);
  });
  test('[ITM-200-FIRST] lists them in id order', async ({ api }) => {
    const body = (await api.as('reader').get('/items')).expectSuccess() as { items: Array<{ id: number }> };
    expect(body.items.map((i) => i.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
  test('[ITM-200-NAMES] names every item', async ({ api }) => {
    const body = (await api.as('reader').get('/items')).expectSuccess() as { items: Array<{ name: string }> };
    expect(body.items.every((i) => i.name.startsWith('item-'))).toBe(true);
  });
});

test.describe('GET /items/{id}', () => {
  test('[ITM-200-ONE] returns one item', async ({ api }) => {
    const body = (await api.as('reader').get('/items/{id}', { params: { id: 3 } })).expectSuccess() as { name: string };
    expect(body.name).toBe('item-3');
  });
  test('[ITM-404] answers 404 for an unknown item', async ({ api }) => {
    (await api.as('reader').get('/items/{id}', { params: { id: 999 } })).expectError(404);
  });
});
`;

function git(cwd: string, ...args: string[]): void {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (done.status !== 0) throw new Error(`git ${args.join(' ')}: ${done.stderr}`);
}

/** A project of its own with the service committed at the base; the app of the change is written over it, uncommitted. */
function project(nPlusOne: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'vgate-resources-docker-'));
  temps.push(root);
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write('vgate.yaml', 'servicesDir: services\n');
  write(
    `services/${SERVICE}/service.yaml`,
    stringify({
      name: SERVICE,
      spec: 'openapi.yaml',
      environment: {
        app: {
          build: { context: `services/${SERVICE}/app` },
          port: 8080,
          health: '/health',
          env: { LISTER_DB_URL: '{postgres.url}' },
        },
        dependencies: {
          postgres: {
            kind: 'postgres',
            options: { database: 'lister', user: 'lister', password: 'lister' },
            seed: 'seed.sql',
          },
        },
      },
      environments: {
        local: {
          disposable: true,
          baseUrl: '{app.url}',
          healthPath: '/health',
          auth: { header: 'X-Api-Key', scheme: '' },
          db: { url: '{postgres.url}' },
          users: { reader: { token: KEY } },
        },
      },
    }),
  );
  write(`services/${SERVICE}/openapi.yaml`, stringify(OPENAPI));
  write(
    `services/${SERVICE}/seed.sql`,
    `CREATE TABLE items (id integer PRIMARY KEY, name text NOT NULL);\nINSERT INTO items SELECT n, 'item-' || n FROM generate_series(1, 12) AS n;\n`,
  );
  write(`services/${SERVICE}/app/Dockerfile`, DOCKERFILE);
  write(
    `services/${SERVICE}/app/package.json`,
    JSON.stringify({ name: 'lister', private: true, type: 'module', dependencies: { pg: '8.23.1' } }),
  );
  write(`services/${SERVICE}/app/.dockerignore`, 'node_modules\n');
  write(`services/${SERVICE}/app/server.mjs`, server(false));
  write(`services/${SERVICE}/tests/lister.spec.ts`, SPEC);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'm8eff@example.invalid');
  git(root, 'config', 'user.name', 'm8eff');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  // The change: an N+1 that answers the same JSON, or a refactor that does the same work (a comment).
  write(
    `services/${SERVICE}/app/server.mjs`,
    nPlusOne ? server(true) : `${server(false)}\n// refactored: same statements\n`,
  );
  return readProject(root);
}

async function compare(nPlusOne: boolean, attribution: 'test' | 'round' | undefined) {
  const proj = project(nPlusOne);
  const started = Date.now();
  try {
    const result = await resources(proj, currentRuntime(), {
      service: SERVICE,
      base: 'HEAD',
      env: 'local',
      rounds: 3,
      attribution,
      live: true,
    });
    const report = JSON.parse(readFileSync(join(proj.reportsDir, 'resources.json'), 'utf8')) as ResourcesReport;
    process.stderr.write(
      `resources-docker (${nPlusOne ? 'n+1' : 'same'}, ${attribution ?? 'default'}): ${result.summary} in ${((Date.now() - started) / 1000).toFixed(0)} s\n`,
    );
    for (const f of report.findings) process.stderr.write(`  ${f.severity} ${f.signal} ${f.kind}: ${f.detail}\n`);
    return { result, report };
  } finally {
    await envDown(proj.reportsDir, SERVICE);
  }
}

describe('vgate resources work counters (Docker)', { skip }, () => {
  it('blocks an N+1 and names the operation', { timeout: 25 * 60_000 }, async () => {
    const { result, report } = await compare(true, 'test');
    assert.equal(report.verdict, 'breach', result.summary);
    const q = report.findings.filter((f) => f.signal === 'queries' && f.kind === 'regression');
    assert.equal(q.length, 1, JSON.stringify(report.findings));
    assert.equal(q[0].severity, 'block');
    assert.equal(q[0].operation, 'GET /items');
    assert.equal(q[0].per, 'operation');
    assert.equal(q[0].head, (q[0].base as number) * 13);
    assert.equal(result.exitCode, 1);
  });

  it('by default it blocks too, judged per round', { timeout: 25 * 60_000 }, async () => {
    const { report } = await compare(true, undefined);
    assert.equal(report.verdict, 'breach', JSON.stringify(report.findings));
    const q = report.findings.filter((f) => f.signal === 'queries' && f.kind === 'regression');
    assert.equal(q.length, 1);
    assert.equal(q[0].per, 'round');
    assert.equal(q[0].severity, 'block');
  });

  it('says nothing about work when the change did not change it', { timeout: 25 * 60_000 }, async () => {
    const { report } = await compare(false, undefined);
    assert.deepEqual(
      report.findings.filter((f) => f.signal === 'queries' || f.signal === 'calls'),
      [],
    );
    assert.notEqual(report.verdict, 'breach', JSON.stringify(report.findings));
  });
});
