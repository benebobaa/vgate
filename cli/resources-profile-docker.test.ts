/**
 * `vgate resources` profiles against real Docker and real runtimes: a JVM app (JFR through JAVA_TOOL_OPTIONS) and a
 * Node app (NODE_OPTIONS --cpu-prof plus the allocation hook), each with a change that adds an expensive function
 * (`toDto`) and answers the same JSON shape. The profile diff must name that function, in the files and in the report,
 * and the profiling round must not be one of the measured rounds.
 *
 * Skipped unless VGATE_DOCKER_TESTS=1. Images: eclipse-temurin:21.0.7_6-jdk-alpine (364 MB, pulled), node:24.23.0-alpine3.24
 * (167 MB), busybox:1.36.1 (the profiler helper). Everything it starts has `m8prof` in its name (the services are
 * m8prof-jvm and m8prof-node), and each environment is brought down by `envDown` in `finally`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { envDown } from '../framework/env/lifecycle.ts';
import { readProject } from '../framework/project.ts';
import { DEFAULT_BUDGETS, type ResourcesReport } from '../framework/resources/types.ts';
import { resources } from './resources.ts';
import { currentRuntime } from './runtime.ts';

const DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const skip = DOCKER ? false : 'set VGATE_DOCKER_TESTS=1 (needs Docker, builds images, uses a JDK and a Node image)';
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const ITEMS = 30;

const JVM_DOCKERFILE = [
  'FROM eclipse-temurin:21.0.7_6-jdk-alpine',
  'WORKDIR /app',
  'COPY Server.java ./',
  'RUN javac -d /app Server.java',
  'USER 1000:1000',
  'CMD ["java", "-cp", "/app", "Server"]',
  '',
].join('\n');

const NODE_DOCKERFILE = [
  'FROM node:24.23.0-alpine3.24',
  'WORKDIR /app',
  'COPY server.mjs ./',
  'USER node',
  'CMD ["node", "server.mjs"]',
  '',
].join('\n');

/** The same JSON shape from both versions; the change builds each reference through an expensive, allocating `toDto`. */
const javaServer = (expensive: boolean) => `
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public class Server {
  static String ref(int id) { return "ord-" + id; }

  static String toDto(int id) {
    StringBuilder out = new StringBuilder();
    for (int i = 0; i < 40000; i++) {
      out.append(Integer.toHexString(id * 31 + i));
      if (out.length() > 64) out.setLength(8);
    }
    return "ord-" + id + "-" + out.substring(0, 4);
  }

  static String body() {
    StringBuilder b = new StringBuilder("{\\"orders\\":[");
    for (int id = 1; id <= ${ITEMS}; id++) {
      if (id > 1) b.append(',');
      b.append("{\\"id\\":").append(id).append(",\\"ref\\":\\"").append(${expensive ? 'toDto(id)' : 'ref(id)'}).append("\\"}");
    }
    return b.append("]}").toString();
  }

  public static void main(String[] args) throws Exception {
    HttpServer server = HttpServer.create(new InetSocketAddress(8080), 0);
    server.createContext("/", exchange -> {
      String path = exchange.getRequestURI().getPath();
      byte[] out;
      int status = 200;
      if (path.equals("/health")) out = "{\\"status\\":\\"UP\\"}".getBytes(StandardCharsets.UTF_8);
      else if (path.equals("/orders")) out = body().getBytes(StandardCharsets.UTF_8);
      else { status = 404; out = "{\\"error\\":\\"not found\\"}".getBytes(StandardCharsets.UTF_8); }
      exchange.getResponseHeaders().add("Content-Type", "application/json");
      exchange.sendResponseHeaders(status, out.length);
      exchange.getResponseBody().write(out);
      exchange.close();
    });
    server.start();
  }
}
`;

const nodeServer = (expensive: boolean) => `
import { createServer } from 'node:http';
const ref = (id) => 'ord-' + id;
function toDto(id) {
  let out = '';
  for (let i = 0; i < 40000; i++) {
    out += (id * 31 + i).toString(16);
    if (out.length > 64) out = out.slice(0, 8);
  }
  return 'ord-' + id + '-' + out.slice(0, 4);
}
function body() {
  const orders = [];
  for (let id = 1; id <= ${ITEMS}; id++) orders.push({ id, ref: ${expensive ? 'toDto(id)' : 'ref(id)'} });
  return JSON.stringify({ orders });
}
createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  const send = (status, text) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(text);
  };
  if (path === '/health') return send(200, '{"status":"UP"}');
  if (path === '/orders') return send(200, body());
  send(404, '{"error":"not found"}');
}).listen(8080);
`;

const OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'Orders', version: '1.0.0' },
  paths: {
    '/health': {
      get: {
        operationId: 'health',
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
    '/orders': {
      get: {
        operationId: 'listOrders',
        responses: {
          '200': {
            description: 'the orders',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['orders'],
                  properties: {
                    orders: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['id', 'ref'],
                        properties: { id: { type: 'integer' }, ref: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

/** Six tests of five calls each: enough work for a sampling profiler, the same for both sides. */
const SPEC = `
import { createTest, expect } from '@vgate/framework/fixtures.ts';

const test = createTest<any>();
test.describe.configure({ mode: 'parallel' });

for (const n of [1, 2, 3, 4, 5, 6]) {
  test('[ORD-200-' + n + '] lists the ${ITEMS} orders', async ({ api }) => {
    for (let i = 0; i < 5; i++) {
      const body = (await api.anonymous().get('/orders')).expectSuccess() as { orders: Array<{ id: number; ref: string }> };
      expect(body.orders).toHaveLength(${ITEMS});
      expect(body.orders[0].ref.startsWith('ord-1')).toBe(true);
    }
  });
}

test('[HLT-200] answers UP', async ({ api }) => {
  expect((await api.anonymous().get('/health')).expectSuccess()).toEqual({ status: 'UP' });
});
`;

function git(cwd: string, ...args: string[]): void {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (done.status !== 0) throw new Error(`git ${args.join(' ')}: ${done.stderr}`);
}

const FILES = {
  jvm: { file: 'Server.java', dockerfile: JVM_DOCKERFILE, server: javaServer },
  node: { file: 'server.mjs', dockerfile: NODE_DOCKERFILE, server: nodeServer },
} as const;

/** A project of its own with the service committed at the base; the app of the change is written over it. */
function project(runtime: 'jvm' | 'node', service: string) {
  const root = mkdtempSync(join(tmpdir(), 'vgate-profile-docker-'));
  temps.push(root);
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const { file, dockerfile, server } = FILES[runtime];
  write('vgate.yaml', 'servicesDir: services\n');
  write(
    `services/${service}/service.yaml`,
    stringify({
      name: service,
      spec: 'openapi.yaml',
      environment: {
        app: { build: { context: `services/${service}/app` }, port: 8080, health: '/health', env: {} },
      },
      environments: {
        local: {
          disposable: true,
          baseUrl: '{app.url}',
          healthPath: '/health',
          users: { anyone: { token: 'unused-token-1' } },
        },
      },
      budgets: { profile: { runtime } },
    }),
  );
  write(`services/${service}/openapi.yaml`, stringify(OPENAPI));
  write(`services/${service}/app/Dockerfile`, dockerfile);
  write(`services/${service}/app/${file}`, server(false));
  write(`services/${service}/tests/orders.spec.ts`, SPEC);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'm8prof@example.invalid');
  git(root, 'config', 'user.name', 'm8prof');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  write(`services/${service}/app/${file}`, server(true));
  return readProject(root);
}

async function profiled(runtime: 'jvm' | 'node') {
  const service = `m8prof-${runtime}`;
  const proj = project(runtime, service);
  const started = Date.now();
  try {
    const result = await resources(proj, currentRuntime(), {
      service,
      base: 'HEAD',
      env: 'local',
      rounds: 3,
      live: true,
    });
    const report = JSON.parse(readFileSync(join(proj.reportsDir, 'resources.json'), 'utf8')) as ResourcesReport;
    process.stderr.write(
      `resources-profile-docker (${runtime}): ${result.summary} in ${((Date.now() - started) / 1000).toFixed(0)} s\n`,
    );
    for (const f of report.findings)
      process.stderr.write(
        `  ${f.severity} ${f.signal} ${f.kind}: ${f.detail}${f.explainedBy ? ` [${f.explainedBy.join('; ')}]` : ''}\n`,
      );
    process.stderr.write(`  profile: ${JSON.stringify({ ...report.profile, cpu: undefined, alloc: undefined })}\n`);
    return { proj, report };
  } finally {
    await envDown(proj.reportsDir, service);
  }
}

function checkProfile(runtime: 'jvm' | 'node', { proj, report }: Awaited<ReturnType<typeof profiled>>) {
  const p = report.profile;
  assert.ok(p, 'the report has a profile');
  assert.equal(p.runtime, runtime);
  assert.equal(p.status, 'compared', JSON.stringify(p.notes));
  assert.ok(p.calls.base >= 30 && p.calls.head >= 30, `calls ${JSON.stringify(p.calls)}`);
  assert.ok(p.cpu && p.alloc, JSON.stringify(p.notes));
  // The change's own top entries are significant increases. A sampler charges time to the function it caught
  // running: Node's V8 profile has the added function itself first, a JVM's has the JDK method toDto calls (inlined
  // callees), so for the added function itself the diff's inclusive (total) ranking is the one that names it.
  for (const kind of [p.cpu, p.alloc]) {
    assert.equal(kind.top[0].significant, true, JSON.stringify(kind.top.slice(0, 3)));
    assert.ok(kind.top[0].self.change > 0);
  }
  if (runtime === 'node') for (const kind of [p.cpu, p.alloc]) assert.match(kind.top[0].fn, /toDto/);
  // evidence: the diff, a flame graph and a pprof per side and kind
  for (const rel of [
    'resources/profile-diff.json',
    'resources/flame-cpu.html',
    'resources/flame-alloc.html',
    'resources/profile-base-cpu.pb.gz',
    'resources/profile-head-cpu.pb.gz',
    'resources/profile-base-alloc.pb.gz',
    'resources/profile-head-alloc.pb.gz',
  ])
    assert.ok(existsSync(join(proj.reportsDir, rel)), rel);
  const diff = JSON.parse(readFileSync(join(proj.reportsDir, 'resources/profile-diff.json'), 'utf8')) as {
    schema: string;
    cpu: { topTotals: Array<{ fn: string; total: { change: number } }> };
    alloc: { topTotals: Array<{ fn: string; total: { change: number } }> };
  };
  assert.equal(diff.schema, 'vgate.profile-diff/1');
  for (const kind of [diff.cpu, diff.alloc]) {
    const added = kind.topTotals.find((e) => /toDto/.test(e.fn));
    assert.ok(added, JSON.stringify(kind.topTotals.map((e) => e.fn)));
    assert.ok(added.total.change > 0, JSON.stringify(added));
  }
  // the profiling round is an extra round after the measured ones: the warm-up and the budget's rounds, not one more
  for (const side of [report.sides?.base, report.sides?.head])
    assert.equal(side?.rounds.length, 1 + DEFAULT_BUDGETS.workload.rounds);
  assert.ok(!report.findings.some((f) => f.signal === 'profile' && f.severity !== 'note'));
}

describe('vgate resources profiles (Docker)', { skip }, () => {
  it('jvm: JFR names the function the change added', { timeout: 30 * 60_000 }, async () => {
    checkProfile('jvm', await profiled('jvm'));
  });

  it(
    'node: --cpu-prof and the allocation hook name the function the change added',
    { timeout: 30 * 60_000 },
    async () => {
      checkProfile('node', await profiled('node'));
    },
  );
});
