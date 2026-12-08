/**
 * `vgate load` with Docker and the environment replaced (cli/load.ts LoadOps): what it reads, judges and writes. The
 * Docker-gated end-to-end test is cli/load-docker.test.ts.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import { loadService } from '../framework/config.ts';
import { K6_IMAGE, SUMMARY_END, SUMMARY_START, type DockerRun, type K6Container } from '../framework/load/k6.ts';
import { PROXY_IMAGE, RESULT_FILE, type ProxyContainer } from '../framework/load/measure.ts';
import { RESULT_SCHEMA, type ProxyResult } from '../framework/load/proxy/stats.ts';
import { readProject } from '../framework/project.ts';
import { checkHeadline, checkKindOf, checkVerdict } from '../packages/schema/checks.ts';
import { load, preflight, renderMarkdown, type LoadOps, type Target } from './load.ts';
import { EXIT, UsageError } from './output.ts';

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const TOKEN = 'buyer-key-7f3a9c1d5e';
const LOAD_YAML = `
scenarios:
  checkout:
    script: load/checkout.js
    user: buyer
    rate: 50
    duration: 60s
    budgets: { p95Ms: 300, p99Ms: 800, errorRate: 0.01 }
`;

const SERVICE_YAML = (extra = '') => `
name: svc
spec: openapi.yaml
environment:
  app: { build: { context: services/svc }, port: 8080, health: /health }
  dependencies: {}
environments:
  local:
    disposable: true
    baseUrl: '{app.url}'
    auth: { header: X-Api-Key, scheme: '' }
    users: { buyer: { token: ${TOKEN} } }
  staging:
    disposable: false
    baseUrl: https://staging.shop.example
    auth: { header: X-Api-Key, scheme: '' }
    users: { buyer: { token: ${TOKEN} } }
${extra}`;

function project(files: Record<string, string> = {}, serviceYaml = SERVICE_YAML()): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-loadcli-'));
  temps.push(root);
  const svc = join(root, 'services', 'svc');
  mkdirSync(join(svc, 'load'), { recursive: true });
  writeFileSync(join(root, 'vgate.yaml'), 'version: 0.0.0\nservicesDir: services\n');
  writeFileSync(join(svc, 'openapi.yaml'), 'openapi: 3.1.0\ninfo: { title: t, version: "1" }\npaths: {}\n');
  writeFileSync(join(svc, 'service.yaml'), serviceYaml);
  writeFileSync(join(svc, 'load', 'checkout.js'), 'export default function () {}\n');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(svc, path, '..'), { recursive: true });
    writeFileSync(join(svc, path), text);
  }
  return root;
}

const summaryOut = (metrics: Record<string, unknown>) =>
  `${SUMMARY_START}${JSON.stringify({ schema: 'vgate.k6-summary/1', metrics })}${SUMMARY_END}\n`;

/** Requests a scenario of these tests makes in its window (rate x seconds), by name. */
const TARGET: Record<string, number> = { checkout: 3000, browse: 200, one: 50, open: 3000 };
const targetOf = (name: string) => TARGET[name.split('-').pop() ?? ''] ?? 3000;

/** k6's health signal for a run that produced its target (it carries no number the judge uses). */
const healthy = (target = 3000) => ({
  duration: { 'p(95)': 130 },
  failed: { rate: 0 },
  requests: { count: target },
  iterations: { count: target },
});

/** What the proxy recorded for a healthy run of `requests` requests at the given p95. */
const proxyResult = (requests = 3000, p95 = 120, patch: Partial<ProxyResult> = {}): ProxyResult => ({
  schema: RESULT_SCHEMA,
  marked: true,
  markedAt: 1_700_000_000_000,
  windowMs: 60_000,
  complete: true,
  requests,
  before: 500,
  after: 0,
  errors: { status: 0, aborted: 0, upstream: 0, unanswered: 0 },
  statuses: { '200': requests },
  latencyMs: { p50: 40, p95, p99: 250, max: 900 },
  loopDelayP99Ms: 1,
  ...patch,
});

interface Calls {
  pulled: string[];
  started: number;
  stopped: number;
  removed: string[];
  containers: K6Container[];
  proxies: ProxyContainer[];
  secrets: Array<Record<string, string>>;
  order: string[];
}

interface FakeOptions {
  startError?: Error;
  appLogs?: string;
  /** What the proxy writes as it stops: a result, raw text, or null for no file at all. */
  proxy?: (proxy: ProxyContainer) => ProxyResult | string | null;
  proxyStartError?: string;
  pullError?: string;
  sealed?: boolean;
  credential?: { token: string; header: string; value: string };
}

function fakeOps(
  answer: (container: K6Container) => Partial<DockerRun> = (c) => ({ stdout: summaryOut(healthy(targetOf(c.name))) }),
  options: FakeOptions = {},
): { ops: LoadOps; calls: Calls } {
  const calls: Calls = {
    pulled: [],
    started: 0,
    stopped: 0,
    removed: [],
    containers: [],
    proxies: [],
    secrets: [],
    order: [],
  };
  const ops: LoadOps = {
    dockerReady: () => Promise.resolve(undefined),
    pull: (image) => {
      calls.pulled.push(image);
      calls.order.push('pull');
      return Promise.resolve(options.pullError);
    },
    start: (proj, svc) => {
      calls.started++;
      calls.order.push('start');
      if (options.startError) return Promise.reject(options.startError);
      const target: Target = {
        environment: 'local',
        sealed: options.sealed ?? true,
        upstream: 'http://vgate-upstream:8080',
        upstreamNetwork: 'vgate-loadup-fake1',
        addHost: false,
        generatorNetwork: 'vgate-load-fake1',
        service: loadService(svc.name, 'local', proj.root),
        appLogs: () => Promise.resolve(options.appLogs ?? ''),
        stop: () => (calls.stopped++, Promise.resolve()),
      };
      return Promise.resolve(target);
    },
    proxyStart: (proxy) => {
      calls.proxies.push(proxy);
      calls.order.push('proxyStart');
      return Promise.resolve(options.proxyStartError);
    },
    proxyStop: (proxy) => {
      calls.order.push('proxyStop');
      const wrote = options.proxy ? options.proxy(proxy) : proxyResult(Math.round(proxy.windowMs / 1000) * 50);
      if (wrote !== null)
        writeFileSync(join(proxy.outDir, RESULT_FILE), typeof wrote === 'string' ? wrote : JSON.stringify(wrote));
      return Promise.resolve();
    },
    k6: (container, secrets) => {
      calls.order.push('k6');
      calls.containers.push(container);
      calls.secrets.push(secrets);
      return Promise.resolve({ code: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1, ...answer(container) });
    },
    removeContainer: (name) => (calls.removed.push(name), Promise.resolve()),
    credential: (_target, user) =>
      Promise.resolve(
        options.credential ?? {
          token: `${user}-credential`.replace('buyer-credential', TOKEN),
          header: 'X-Api-Key',
          value: TOKEN,
        },
      ),
  };
  return { ops, calls };
}

const run = (root: string, options: Partial<Parameters<typeof load>[1]> = {}, ops = fakeOps().ops) =>
  load(readProject(root), { service: 'svc', env: 'local', live: false, ...options }, ops);

const report = (root: string) =>
  JSON.parse(readFileSync(join(root, 'reports', 'load.json'), 'utf8')) as {
    schema: string;
    kind: string;
    sealed: boolean;
    environment: string;
    verdict: string;
    findings: Array<{ severity: string; id: string; detail: string }>;
    reasons: string[];
    commit: unknown;
    details: { scenarios: Array<Record<string, unknown>>; partial?: boolean };
  };

afterEach(() => {
  delete process.env.VGATE_SIGNING_KEY;
});

describe('vgate load: no load.yaml', () => {
  it('is not-applicable, exit 0, starts nothing and still writes a report', async () => {
    const root = project();
    rmSync(join(root, 'services', 'svc', 'load.yaml'), { force: true });
    const { ops, calls } = fakeOps();
    const result = await run(root, {}, ops);
    assert.equal(result.exitCode, EXIT.ok);
    assert.equal(calls.started, 0);
    const doc = report(root);
    assert.equal(doc.verdict, 'not-applicable');
    assert.equal(doc.kind, 'load');
    assert.deepEqual(doc.findings, []);
  });
});

describe('vgate load: a service that holds its budgets', () => {
  it('passes and writes the shared check report with the scenario rows', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps();
    const result = await run(root, {}, ops);
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    assert.match(result.summary, /^LOAD PASS svc: checkout held its budgets at 50\/s for 60s/);
    const doc = report(root);
    assert.equal(checkKindOf(doc.schema), 'load');
    assert.equal(checkVerdict(doc), 'pass');
    assert.equal(doc.sealed, true);
    assert.equal(doc.environment, 'local');
    assert.ok('sha' in (doc.commit as object));
    assert.deepEqual(Object.keys(doc.details.scenarios[0]).sort(), [
      'achievedRate',
      'budgets',
      'durationS',
      'errorRate',
      'maxMs',
      'name',
      'p50Ms',
      'p95Ms',
      'p99Ms',
      'rate',
      'requests',
      'state',
    ]);
    assert.equal(doc.details.scenarios[0].state, 'pass');
    assert.equal(checkHeadline({ ...doc, kind: 'load', service: 'svc' }).startsWith('LOAD PASS svc: '), true);
    // The markdown and the logs exist for a person.
    assert.match(
      readFileSync(join(root, 'reports', 'load.md'), 'utf8'),
      /\| checkout \| 50\/s \| 50\/s \| 60s \| 3000 \|/,
    );
    assert.ok(existsSync(join(root, 'reports', 'load', 'checkout.k6.log')));
    assert.ok(existsSync(join(root, 'reports', 'load', 'checkout.summary.json')));
    // The environment was started once and stopped once, the container removed.
    assert.deepEqual([calls.started, calls.stopped], [1, 1]);
    assert.deepEqual(calls.removed, [calls.containers[0].name]);
    // The proxy's own record is kept for a person, and the report names both images, pinned by digest.
    assert.ok(existsSync(join(root, 'reports', 'load', 'checkout.proxy.json')));
    assert.equal((doc.details as unknown as { proxy: string }).proxy, PROXY_IMAGE);
    assert.equal((doc.details as unknown as { k6: string }).k6, K6_IMAGE);
  });

  it('pulls both images before the environment starts, then runs proxy, k6, proxy stop in that order (round 2 item 5)', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps();
    await run(root, {}, ops);
    assert.deepEqual(calls.pulled, [K6_IMAGE, PROXY_IMAGE]);
    assert.deepEqual(calls.order, ['pull', 'pull', 'start', 'proxyStart', 'k6', 'proxyStop']);
  });

  it('a pull that fails is not ready (exit 3) and starts nothing: a pull never happens inside the timed run', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps(undefined, { pullError: 'could not pull grafana/k6: no route' });
    const result = await run(root, {}, ops);
    assert.equal(result.exitCode, EXIT.notReady);
    assert.match(result.summary, /could not pull/);
    assert.equal(calls.started, 0);
  });

  it('writes the entry script itself, reads the service script read-only, and k6 joins only the generator network, where it sees the proxy and nothing else', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps();
    await run(root, {}, ops);
    const [container] = calls.containers;
    const [proxy] = calls.proxies;
    assert.equal(container.network, 'vgate-load-fake1');
    assert.equal(
      container.plainEnv.BASE_URL,
      'http://app:8080',
      'the script reaches the proxy under the name of the app',
    );
    assert.equal(proxy.upstream, 'http://vgate-upstream:8080', 'only the proxy reaches the app');
    assert.equal(proxy.upstreamNetwork, 'vgate-loadup-fake1');
    assert.notEqual(proxy.upstreamNetwork, container.network, 'k6 is never on the app’s network');
    // k6 sees only its entry directory and the proxy only its own: the result is out of the script's reach.
    assert.match(container.entryDir, /load\/checkout\/entry$/);
    assert.match(proxy.sourceDir, /load\/checkout\/proxy-src$/);
    assert.match(proxy.outDir, /load\/checkout\/proxy-out$/);
    assert.equal(proxy.windowMs, 60_000);
    assert.match(container.scriptHost, /services\/svc\/load$/);
    assert.equal(container.scriptTarget, '/scripts');
    const entry = readFileSync(join(container.entryDir, 'entry.js'), 'utf8');
    assert.match(entry, /"rate": 50/);
    assert.match(entry, /\/scripts\/checkout\.js/);
  });

  it('signs the report when a signing key is configured, like resources.json', async () => {
    process.env.VGATE_SIGNING_KEY = 'a-signing-key-for-the-test';
    const root = project({ 'load.yaml': LOAD_YAML });
    await run(root);
    const doc = JSON.parse(readFileSync(join(root, 'reports', 'load.json'), 'utf8')) as {
      payload?: { kind: string };
      signature?: { schema: string };
    };
    assert.equal(doc.signature?.schema, 'vgate.signature/1');
    assert.equal(doc.payload?.kind, 'load');
  });
});

describe('vgate load: a service that breaks a budget', () => {
  it('is a breach, exit 1, with one block finding per broken budget', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops } = fakeOps(undefined, { proxy: () => proxyResult(3000, 412) });
    const result = await run(root, {}, ops);
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(result.summary, /^LOAD BREACH svc: checkout p95 412 ms > 300 ms at 50\/s$/);
    const doc = report(root);
    assert.equal(doc.verdict, 'breach');
    assert.deepEqual(doc.findings, [
      { severity: 'block', id: 'checkout.p95', detail: 'checkout p95 412 ms > 300 ms at 50/s' },
    ]);
    assert.equal(doc.details.scenarios[0].state, 'breach');
  });
});

describe('vgate load: never a pass on a run that measured nothing', () => {
  const inconclusive = async (
    answer: Partial<DockerRun> | undefined,
    options: FakeOptions = {},
    files = { 'load.yaml': LOAD_YAML },
  ) => {
    const root = project(files);
    const result = await run(root, {}, fakeOps(answer ? () => answer : undefined, options).ops);
    assert.equal(result.exitCode, EXIT.failed, result.summary);
    const doc = report(root);
    assert.equal(doc.verdict, 'inconclusive', JSON.stringify(doc));
    assert.deepEqual(
      doc.findings.map((f) => [f.severity, f.id]),
      [['approve', 'checkout.inconclusive']],
    );
    return doc;
  };

  it('k6 crashed', async () => {
    const doc = await inconclusive({ code: 1, stderr: 'ERRO[0000] GoError: boom\n' });
    assert.match(doc.findings[0].detail, /exited with code 1: ERRO\[0000\] GoError: boom/);
  });
  it('k6 timed out', async () => {
    await inconclusive({ code: null, timedOut: true });
  });
  it('k6 wrote nothing', async () => {
    await inconclusive({ stdout: '' });
  });
  it('zero requests reached the app, whatever k6 says', async () => {
    await inconclusive(undefined, { proxy: () => proxyResult(0, 0, { latencyMs: null, statuses: {} }) });
  });
  it('the run was far below the target rate: the proxy counts what arrived', async () => {
    const doc = await inconclusive(undefined, { proxy: () => proxyResult(600) });
    assert.match(doc.findings[0].detail, /received 600 requests in the window against at least 2850/);
  });
  it('k6 dropped iterations', async () => {
    const dropped = { ...healthy(), dropped: { count: 500 } };
    const doc = await inconclusive({ stdout: summaryOut(dropped) });
    assert.match(doc.findings[0].detail, /dropped 500 of 3000 iterations/);
  });
  it('the proxy wrote no result, or one that is not a result', async () => {
    const none = await inconclusive(undefined, { proxy: () => null });
    assert.match(none.findings[0].detail, /measuring proxy left no result \(no result file\)/);
    const junk = await inconclusive(undefined, { proxy: () => '{"schema":"other"}' });
    assert.match(junk.findings[0].detail, /its result file is not a result/);
  });
  it('the proxy did not start: the scenario is not run, and k6 never starts', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps(undefined, { proxyStartError: 'could not start the measuring proxy: no space' });
    const result = await run(root, {}, ops);
    assert.equal(result.exitCode, EXIT.failed);
    assert.equal(calls.containers.length, 0);
    assert.match(report(root).findings[0].detail, /the measuring proxy did not start: could not start/);
    assert.deepEqual(calls.order.slice(-2), ['proxyStart', 'proxyStop'], 'the proxy is cleaned up, k6 never ran');
  });
  it('the generator never reached the window: no marker, and the reason k6 gave', async () => {
    const doc = await inconclusive(
      { code: 107, stderr: 'GoError: script exception\n' },
      { proxy: () => proxyResult(0, 0, { marked: false, markedAt: null, complete: false, latencyMs: null }) },
    );
    assert.match(doc.findings[0].detail, /never reached the measured window: k6 exited with code 107/);
  });
});

describe('vgate load: the numbers are the proxy’s, not the script’s (round 2 item 2)', () => {
  it('a forged k6 summary that claims perfect numbers does not save a slow service', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const forged = {
      duration: { 'p(95)': 1, 'p(99)': 1, max: 1 },
      failed: { rate: 0 },
      requests: { count: 1 },
      iterations: { count: 3000 },
      dropped: null,
    };
    const { ops } = fakeOps(() => ({ stdout: summaryOut(forged) }), { proxy: () => proxyResult(3000, 900) });
    const result = await run(root, {}, ops);
    assert.equal(result.exitCode, EXIT.failed);
    const doc = report(root);
    assert.equal(doc.verdict, 'breach');
    assert.equal(doc.details.scenarios[0].p95Ms, 900);
    assert.equal(doc.details.scenarios[0].requests, 3000);
  });
  it('a hung app is a breach, not a quiet inconclusive (round 2 item 3)', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const hung = proxyResult(75, 0, {
      errors: { status: 0, aborted: 0, upstream: 0, unanswered: 75 },
      statuses: {},
      latencyMs: { p50: 69_000, p95: 69_000, p99: 69_000, max: 69_000 },
    });
    const { ops } = fakeOps(() => ({ stdout: summaryOut({ ...healthy(), iterations: { count: 75 } }) }), {
      proxy: () => hung,
    });
    await run(root, {}, ops);
    const doc = report(root);
    assert.equal(doc.verdict, 'breach');
    assert.ok(doc.findings.some((f) => f.severity === 'block' && f.id === 'checkout.errorRate'));
    assert.ok(doc.reasons.some((r) => /75 unanswered at the end of the window/.test(r)));
  });
  it('the report and the scenario row carry the proxy’s numbers only (a request that k6 never counted is counted)', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    await run(root, {}, fakeOps(undefined, { proxy: () => proxyResult(3100, 130) }).ops);
    const row = report(root).details.scenarios[0];
    assert.deepEqual([row.requests, row.p95Ms, row.achievedRate], [3100, 130, 51.67]);
  });
});

describe('vgate load: what it will not run', () => {
  it('a load.yaml that does not load is inconclusive, never "no scenarios", and starts nothing', async () => {
    const root = project({ 'load.yaml': 'scenarios:\n  checkout: { script: load/checkout.js, rate: 0 }\n' });
    const { ops, calls } = fakeOps();
    const result = await run(root, {}, ops);
    assert.equal(result.exitCode, EXIT.failed);
    assert.equal(calls.started, 0);
    const doc = report(root);
    assert.equal(doc.verdict, 'inconclusive');
    assert.equal(doc.findings[0].id, 'load.yaml');
  });

  it('a missing script, a script that leaves the service directory by a symbolic link, and an unknown user', async () => {
    const root = project({
      'load.yaml': `scenarios:
  gone: { script: load/gone.js, rate: 5, duration: 10s, budgets: { p95Ms: 100 } }
  linked: { script: load/linked.js, rate: 5, duration: 10s, budgets: { p95Ms: 100 } }
  nobody: { script: load/checkout.js, user: ghost, rate: 5, duration: 10s, budgets: { p95Ms: 100 } }
`,
    });
    const outside = join(root, 'outside.js');
    writeFileSync(outside, 'export default function () {}\n');
    symlinkSync(outside, join(root, 'services', 'svc', 'load', 'linked.js'));
    const { ops, calls } = fakeOps();
    const result = await run(root, {}, ops);
    assert.equal(result.exitCode, EXIT.failed);
    assert.equal(calls.started, 0, 'nothing runnable: nothing is started');
    const doc = report(root);
    assert.equal(doc.verdict, 'inconclusive');
    const why: Record<string, string> = Object.fromEntries(
      doc.details.scenarios.map((s) => [String(s.name), String(s.why)]),
    );
    assert.match(why.gone, /does not exist/);
    assert.match(why.linked, /not a file inside the service directory/);
    assert.match(why.nobody, /user ghost is not in service.yaml/);
  });

  it('a single script in the service root is mounted as that file, not as the whole service', async () => {
    const root = project({
      'load.yaml': 'scenarios:\n  one: { script: one.js, rate: 5, duration: 10s, budgets: { p95Ms: 100 } }\n',
      'one.js': 'export default function () {}\n',
    });
    const { ops, calls } = fakeOps();
    await run(root, {}, ops);
    assert.match(calls.containers[0].scriptHost, /services\/svc\/one\.js$/);
    assert.equal(calls.containers[0].scriptTarget, '/scripts/one.js');
  });

  it('a shared environment without allowLoad: true is refused before anything starts', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps();
    await assert.rejects(run(root, { env: 'staging' }, ops), (error: Error) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, /allowLoad: true/);
      return true;
    });
    assert.equal(calls.started, 0);
    assert.equal(existsSync(join(root, 'reports', 'load.json')), false);
  });

  it('a shared environment with allowLoad: true runs, and its report is not sealed', async () => {
    const root = project(
      { 'load.yaml': LOAD_YAML },
      SERVICE_YAML().replace(
        '  staging:\n    disposable: false',
        '  staging:\n    disposable: false\n    allowLoad: true',
      ),
    );
    const { ops } = fakeOps();
    const shared: LoadOps = {
      ...ops,
      start: (_proj, svc, options) =>
        Promise.resolve({
          environment: options.env,
          sealed: false,
          upstream: 'https://staging.shop.example',
          addHost: false,
          generatorNetwork: 'vgate-load-fake2',
          service: loadService(svc.name, 'staging', root),
          appLogs: () => Promise.resolve(''),
          stop: () => Promise.resolve(),
        }),
    };
    const result = await run(root, { env: 'staging' }, shared);
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    const doc = report(root);
    assert.equal(doc.sealed, false);
    assert.equal(doc.environment, 'staging');
    assert.match(renderMarkdown(doc as never), /not sealed/);
  });

  it('an app that runs outside a sealed environment needs allowLoad: true too, even in a disposable environment (round 2 item 7)', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps(undefined, { sealed: false });
    await assert.rejects(run(root, {}, ops), (error: Error) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, /allowLoad: true/);
      assert.match(error.message, /outside a sealed environment/);
      return true;
    });
    assert.equal(calls.stopped, 1, 'what was started is stopped');
    assert.equal(calls.containers.length, 0, 'k6 never ran');
    assert.equal(existsSync(join(root, 'reports', 'load.json')), false);
    // With the decision written down, the same run goes ahead and its report says it is not sealed.
    const allowed = project(
      { 'load.yaml': LOAD_YAML },
      SERVICE_YAML().replace('  local:\n    disposable: true', '  local:\n    disposable: true\n    allowLoad: true'),
    );
    const result = await run(allowed, {}, fakeOps(undefined, { sealed: false }).ops);
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    assert.equal(report(allowed).sealed, false);
  });

  it('a disposable environment vgate does not start (no environment: block) needs allowLoad: true as well', async () => {
    const root = project(
      { 'load.yaml': LOAD_YAML },
      SERVICE_YAML().replace(/environment:\n {2}app:.*\n {2}dependencies: \{\}\n/, ''),
    );
    const { ops, calls } = fakeOps();
    await assert.rejects(run(root, {}, ops), /allowLoad: true/);
    assert.equal(calls.started, 0);
  });

  it('an environment that does not start is not ready (exit 3): no stale report survives', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    mkdirSync(join(root, 'reports'), { recursive: true });
    writeFileSync(join(root, 'reports', 'load.json'), '{"verdict":"pass"}');
    const { ops, calls } = fakeOps(undefined, { startError: new Error('the app of svc did not build:\nboom') });
    const result = await run(root, {}, ops);
    assert.equal(result.exitCode, EXIT.notReady);
    assert.match(result.summary, /did not start/);
    assert.equal(existsSync(join(root, 'reports', 'load.json')), false);
    assert.equal(calls.containers.length, 0);
  });

  it('Docker missing is not ready (exit 3)', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops } = fakeOps();
    const result = await run(root, {}, { ...ops, dockerReady: () => Promise.resolve('Docker is not running') });
    assert.equal(result.exitCode, EXIT.notReady);
  });

  it('removes the environment even when k6 cannot even be started', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps();
    const broken: LoadOps = { ...ops, k6: () => Promise.reject(new Error('docker vanished')) };
    await assert.rejects(run(root, {}, broken), /docker vanished/);
    assert.equal(calls.stopped, 1);
    assert.ok(calls.removed.includes(calls.proxies[0].name), 'and so is the proxy');
  });
});

describe('vgate load --scenario: a partial run is never a pass', () => {
  const TWO = `${LOAD_YAML}  browse:
    script: load/browse.js
    rate: 20
    duration: 10s
    budgets: { p95Ms: 200 }
`;
  it('runs only the named scenario and reports the other as not run, so the verdict is inconclusive', async () => {
    const root = project({ 'load.yaml': TWO, 'load/browse.js': 'export default function () {}\n' });
    const { ops, calls } = fakeOps();
    const result = await run(root, { scenarios: ['checkout'] }, ops);
    assert.equal(result.exitCode, EXIT.failed);
    assert.equal(calls.containers.length, 1);
    const doc = report(root);
    assert.equal(doc.verdict, 'inconclusive');
    assert.equal(doc.details.partial, true);
    assert.deepEqual(
      doc.details.scenarios.map((s) => [s.name, s.state]),
      [
        ['checkout', 'pass'],
        ['browse', 'inconclusive'],
      ],
    );
    assert.match(doc.findings[0].detail, /browse: not run/);
  });
  it('refuses an unknown name', async () => {
    const root = project({ 'load.yaml': TWO });
    await assert.rejects(run(root, { scenarios: ['nope'] }), UsageError);
  });
  it('runs every scenario one after another when none is named', async () => {
    const root = project({ 'load.yaml': TWO, 'load/browse.js': 'export default function () {}\n' });
    const { ops, calls } = fakeOps();
    await run(root, {}, ops);
    assert.deepEqual(
      calls.containers.map((c) => c.name.split('-').pop()),
      ['checkout', 'browse'],
    );
    assert.equal(report(root).verdict, 'pass');
  });
});

describe('vgate load: no secret in a report, a log or a command line', () => {
  it("keeps the seeded user's credential and card numbers out of every file it writes", async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps(
      () => ({
        code: 1,
        // The script can put anything it likes into what k6 reports: the credential, a card number.
        stdout: summaryOut({ ...healthy(), note: `key ${TOKEN} pan 4242424242424242` }),
        stderr: `level=warn msg="request failed" key=${TOKEN} pan=4242424242424242\n`,
      }),
      { appLogs: `GET /charges 401 X-Api-Key: ${TOKEN}\ncard=4242 4242 4242 4242\n` },
    );
    await run(root, {}, ops);
    const files = ['load.json', 'load.md', 'load/checkout.k6.log', 'load/checkout.summary.json', 'load/app.log'];
    for (const file of files) {
      const text = readFileSync(join(root, 'reports', file), 'utf8');
      assert.ok(!text.includes(TOKEN), `${file} holds the credential`);
      assert.ok(
        !text.includes('4242424242424242') && !text.includes('4242 4242 4242 4242'),
        `${file} holds a card number`,
      );
    }
    // The credential travels in the docker client's environment, never in the container's arguments.
    const [container] = calls.containers;
    assert.ok(!JSON.stringify(container).includes(TOKEN));
    assert.equal(calls.secrets[0].TOKEN, TOKEN);
  });
});

describe('vgate load: an anonymous scenario (round 2 item 6)', () => {
  const OPEN = `
scenarios:
  open:
    script: load/checkout.js
    rate: 50
    duration: 60s
    budgets: { p95Ms: 300 }
`;
  it('sets no AUTH_HEADER, AUTH_VALUE or TOKEN at all, so a script can test for them', async () => {
    const root = project({ 'load.yaml': OPEN });
    const { ops, calls } = fakeOps();
    const result = await run(root, {}, ops);
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    const [container] = calls.containers;
    assert.deepEqual(container.plainEnv, { BASE_URL: 'http://app:8080' }, 'no empty header name');
    assert.deepEqual(container.secretEnv, [], 'no empty secret');
    assert.deepEqual(calls.secrets[0], {});
    assert.equal(report(root).verdict, 'pass', 'no false breach');
  });
  it('a user whose credential is empty (a service with open endpoints) is anonymous too', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps(undefined, { credential: { token: '', header: '', value: '' } });
    await run(root, {}, ops);
    assert.deepEqual(calls.containers[0].plainEnv, { BASE_URL: 'http://app:8080' });
    assert.deepEqual(calls.containers[0].secretEnv, []);
  });
  it('a scenario with a user still gets all three', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps();
    await run(root, {}, ops);
    assert.deepEqual(calls.containers[0].plainEnv, { BASE_URL: 'http://app:8080', AUTH_HEADER: 'X-Api-Key' });
    assert.deepEqual(calls.containers[0].secretEnv, ['TOKEN', 'AUTH_VALUE']);
  });
});

describe('vgate load: expectStatus (round 2 item 2)', () => {
  it('reaches the proxy, which is what decides what an error is', async () => {
    const root = project({
      'load.yaml':
        'scenarios:\n  checkout:\n    script: load/checkout.js\n    rate: 50\n    duration: 60s\n    expectStatus: [200, 404]\n    budgets: { p95Ms: 300 }\n',
    });
    const { ops, calls } = fakeOps();
    await run(root, {}, ops);
    assert.deepEqual(calls.proxies[0].expectStatus, [200, 404]);
  });
  it('is absent from the proxy when the scenario declares none (below 400 is fine)', async () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const { ops, calls } = fakeOps();
    await run(root, {}, ops);
    assert.equal(calls.proxies[0].expectStatus, undefined);
  });
});

describe('preflight', () => {
  it('accepts a script inside the service and finds its location', () => {
    const root = project({ 'load.yaml': LOAD_YAML });
    const svc = loadService('svc', 'local', root);
    const scenario = {
      name: 'checkout',
      script: 'load/checkout.js',
      user: 'buyer',
      rate: 5,
      duration: '10s',
      durationS: 10,
      budgets: { p95Ms: 1 },
    };
    assert.ok(preflight(scenario, svc).scriptHost?.endsWith('load/checkout.js'));
    assert.match(preflight({ ...scenario, user: 'ghost' }, svc).problem ?? '', /ghost/);
  });
});
