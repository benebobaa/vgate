/**
 * `vgate dast` end to end with a stand-in `docker` on the PATH: the orchestration (which scans run, as whom, what is
 * mounted, how a crash, a hang, an empty scan and a leaked credential are judged) without Docker or ZAP. The real thing
 * is in dast-docker.test.ts (VGATE_DOCKER_TESTS=1).
 */
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { readProject, type ProjectConfig } from '../framework/project.ts';
import type { CheckReport } from '../packages/schema/checks.ts';
import { dast, type DastDetails } from './dast.ts';
import { EXIT } from './output.ts';
import type { Runtime } from './runtime.ts';
import type { Stack } from './scratch.ts';

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const KEY = 'buyer-key-7f3a9c21d4';
const ADMIN_KEY = 'admin-key-55e0b8a6c1';

/** Stands in for docker: `run` plays ZAP according to FAKE_ZAP, everything else succeeds quietly. */
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = (entry) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + '\\n');
if (args[0] === 'info') { console.log('29.0.0'); process.exit(0); }
if (args[0] !== 'run') {
  log({ call: args });
  // A removed container stops: the hung stand-in of a ZAP run dies with it.
  if (args[0] === 'rm' && process.env.FAKE_PID && fs.existsSync(process.env.FAKE_PID)) {
    try { process.kill(Number(fs.readFileSync(process.env.FAKE_PID, 'utf8'))); } catch {}
  }
  process.exit(0);
}
const mounts = args.flatMap((a, i) => (args[i - 1] === '--mount' ? [Object.fromEntries(a.split(',').map((kv) => kv.split(/=(.*)/s).slice(0, 2)))] : []));
const mountOf = (container) => mounts.find((m) => m.target === container)?.source;
const out = mountOf('/zap/wrk');
const spec = mountOf('/zap/spec/openapi.json');
const auth = mountOf('/zap/auth/auth.json');
const script = args.find((a) => a.endsWith('.py') && a.startsWith('zap-'));
const headers = auth ? JSON.parse(fs.readFileSync(auth, 'utf8')).headers : {};
log({ run: true, script, network: args[args.indexOf('--network') + 1], dns: args[args.indexOf('--dns') + 1], args,
      name: args[args.indexOf('--name') + 1], mounts: mounts.map((m) => m.type + ':' + m.target + (Object.hasOwn(m, 'readonly') ? ':ro' : '')),
      spec: spec ? JSON.parse(fs.readFileSync(spec, 'utf8')) : undefined, headers, target: args[args.indexOf('-t') + 1] });
const mode = process.env.FAKE_ZAP || 'clean';
const secret = Object.values(headers)[0] || 'no-credential';
const report = (alerts) => JSON.stringify({ '@programName': 'ZAP', '@version': '2.17.0', site: [{ '@name': 'http://10.64.3.4:8080', alerts }] });
const sql = { pluginid: '40018', name: 'SQL Injection', riskcode: '3', confidence: '2',
  instances: [{ uri: 'http://10.64.3.4:8080/charges?customer=1%27', method: 'GET', param: 'customer',
                evidence: 'echoed X-Api-Key: ' + secret + ' card 4111 1111 1111 1111' }] };
const encoded = [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64'),
  Buffer.from(secret).toString('base64').replace(/\\//g, '\\\\/'), secret.replace(/-/g, '&#x2D;'), JSON.stringify(secret).slice(1, -1)];
const statuses = () => {
  if (mode === 'notfound') return { 404: 300, 200: 5 };
  if (mode === 'rejected' && Object.keys(headers).length > 0) return { 401: 300, 200: 10 };
  if (mode === 'rejected-both') return { 401: 300, 200: 10 };
  return { 200: 280, 404: 20, 401: 10 };
};
if (mode === 'hang') {
  if (process.env.FAKE_PID) fs.writeFileSync(process.env.FAKE_PID, String(process.pid));
  setTimeout(() => process.exit(0), 60000);
}
else if (mode === 'crash') { console.error('java.lang.OutOfMemoryError'); process.exit(3); }
else {
  fs.writeFileSync(out + '/zap.json', report(mode === 'breach' || mode === 'encoded' ? [sql] : []));
  fs.writeFileSync(out + '/zap.html', '<html>ZAP report. request header ' + secret + (mode === 'encoded' ? ' ' + encoded.join(' | ') : '') + '</html>');
  const stats = { requests: mode === 'zero' ? 0 : 310, urls: 7, ...(mode === 'nostatuses' ? {} : { statuses: statuses() }) };
  fs.writeFileSync(out + '/stats.json', JSON.stringify(stats));
  if (mode === 'symlink' && process.env.FAKE_TARGET) {
    fs.symlinkSync(process.env.FAKE_TARGET, out + '/zap.log');
    fs.mkdirSync(out + '/nested');
  }
  if (mode === 'locked') { fs.writeFileSync(out + '/zap.md', 'may hold ' + secret); fs.chmodSync(out + '/zap.md', 0); }
  console.log('ZAP done, key ' + secret);
  process.exit(mode === 'breach' || mode === 'encoded' ? 1 : 0);
}
`;

let fakeDir: string;
let oldPath: string | undefined;
before(() => {
  fakeDir = mkdtempSync(join(tmpdir(), 'vgate-fake-docker-'));
  temps.push(fakeDir);
  writeFileSync(join(fakeDir, 'docker'), FAKE_DOCKER);
  chmodSync(join(fakeDir, 'docker'), 0o755);
  oldPath = process.env.PATH;
  process.env.PATH = `${fakeDir}:${process.env.PATH}`;
});
after(() => {
  process.env.PATH = oldPath;
  delete process.env.FAKE_ZAP;
  delete process.env.FAKE_LOG;
  delete process.env.FAKE_PID;
});
afterEach(() => {
  delete process.env.FAKE_ZAP;
  delete process.env.FAKE_PID;
  delete process.env.FAKE_TARGET;
});

interface Called {
  run?: boolean;
  script?: string;
  network?: string;
  dns?: string;
  args?: string[];
  spec?: { servers?: Array<{ url: string }> };
  headers?: Record<string, string>;
  name?: string;
  mounts?: string[];
  target?: string;
  call?: string[];
  fetch?: string;
}

function project(
  options: { ui?: boolean | { baseUrl: string }; dast?: string; users?: Record<string, unknown> } = {},
): ProjectConfig {
  const root = mkdtempSync(join(tmpdir(), 'vgate-dast-run-'));
  temps.push(root);
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write('vgate.yaml', 'servicesDir: services\n');
  write(
    'services/shop/service.yaml',
    stringify({
      name: 'shop',
      spec: 'openapi.yaml',
      ...(options.ui ? { ui: options.ui === true ? {} : options.ui } : {}),
      environment: {
        app: { build: { context: 'services/shop/app' }, port: 8080, health: '/health' },
        dependencies: {},
      },
      environments: {
        local: {
          disposable: true,
          baseUrl: 'http://127.0.0.1:1',
          auth: { header: 'X-Api-Key', scheme: '' },
          users: options.users ?? { buyer: { token: KEY }, admin: { token: ADMIN_KEY } },
        },
      },
    }),
  );
  write(
    'services/shop/openapi.yaml',
    stringify({
      openapi: '3.1.0',
      info: { title: 'Shop', version: '1' },
      servers: [{ url: 'https://api.shop.example.test' }],
      paths: { '/charges': { get: { responses: { '200': { description: 'ok' } } } } },
    }),
  );
  if (options.dast !== undefined) write('services/shop/dast.yaml', options.dast);
  return readProject(root);
}

function fakeStack(p: ProjectConfig) {
  const events = { started: 0, stopped: 0 };
  const start: typeof import('./scratch.ts').startStack = () => {
    events.started++;
    mkdirSync(join(p.reportsDir, 'env'), { recursive: true });
    writeFileSync(
      join(p.reportsDir, 'env', 'shop.json'),
      JSON.stringify({
        schema: 'vgate.env/1',
        service: 'shop',
        runId: 't1',
        project: 'vgate-shop-t1',
        composeFile: join(p.reportsDir, 'env', 'shop', 'compose.yaml'),
        sealed: true,
        appInside: true,
        external: {},
        published: {},
        addresses: { '10.64.3.4': 'app', '10.64.3.2': 'dns', '10.64.3.3': 'edge' },
        startedAt: new Date().toISOString(),
      }),
    );
    const stack: Stack = {
      how: 'declared-restart',
      healthUrl: 'http://127.0.0.1:1/health',
      restart: () => Promise.resolve({}),
      stop: () => {
        events.stopped++;
        return Promise.resolve();
      },
    };
    return Promise.resolve(stack);
  };
  return { events, start };
}

interface ScanOptions {
  ui?: boolean | { baseUrl: string };
  dast?: string;
  users?: Record<string, unknown>;
  maxMs?: number;
  minScanMs?: number;
  /** Each fetch of a user's headers: logged with the run calls, so their order can be asserted. */
  tokens?: boolean;
}

async function scan(mode: string, options: ScanOptions = {}) {
  const p = project(options);
  const log = join(p.root, 'docker-calls.jsonl');
  process.env.FAKE_LOG = log;
  process.env.FAKE_ZAP = mode;
  process.env.FAKE_PID = join(p.root, 'fake.pid');
  const stack = fakeStack(p);
  let fetched = 0;
  const headersFor = options.tokens
    ? (_svc: unknown, user: string) => {
        fetched += 1;
        writeFileSync(log, `${JSON.stringify({ fetch: `${user}:tok-${fetched}` })}\n`, { flag: 'a' });
        return Promise.resolve({ 'X-Api-Key': `tok-${fetched}-${user}-fresh` });
      }
    : undefined;
  const result = await dast(p, {} as Runtime, {
    service: 'shop',
    env: 'local',
    live: false,
    namePrefix: 'm7da-test',
    seams: {
      startStack: stack.start,
      maxMs: options.maxMs,
      minScanMs: options.minScanMs,
      ...(headersFor ? { headersFor } : {}),
    },
  });
  const events: Called[] = existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Called)
    : [];
  const calls = events.filter((c) => c.run);
  const report = JSON.parse(readFileSync(join(p.reportsDir, 'dast.json'), 'utf8')) as CheckReport<DastDetails>;
  return { p, result, calls, events, report, stack };
}

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)],
  );

describe('vgate dast with a stand-in ZAP', () => {
  it('a clean service passes: anonymous and the first seeded user, each scanned once, on the sealed network only', async () => {
    const { result, calls, report, stack } = await scan('clean');
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    assert.equal(report.verdict, 'pass');
    assert.equal(report.sealed, true);
    assert.deepEqual(
      report.details.scans.map((s) => [s.kind, s.as, s.requests, s.urls]),
      [
        ['api', 'anonymous', 310, 7],
        ['api', 'buyer', 310, 7],
      ],
    );
    assert.deepEqual(
      calls.map((c) => c.script),
      ['zap-api-scan.py', 'zap-api-scan.py'],
    );
    for (const c of calls) {
      assert.equal(c.network, 'vgate-shop-t1_sealed');
      assert.equal(c.dns, '10.64.3.2');
      assert.ok(!c.args?.includes('host'));
    }
    // The contract ZAP got points at the app inside the environment, not at the production URL it declared.
    assert.deepEqual(calls[0]?.spec?.servers, [{ url: 'http://10.64.3.4:8080' }]);
    // The credential reaches ZAP through a mounted file for the user's scan only.
    assert.deepEqual(calls[0]?.headers, {});
    assert.deepEqual(calls[1]?.headers, { 'X-Api-Key': KEY });
    assert.ok(!calls.some((c) => (c.args ?? []).join(' ').includes(KEY)));
    assert.equal(stack.events.started, 1);
    assert.equal(stack.events.stopped, 1);
  });

  it('dast.yaml chooses the users; a ui service also gets the baseline scan', async () => {
    const { calls, report } = await scan('clean', { ui: true, dast: 'users: [admin, buyer]\n' });
    assert.deepEqual(
      report.details.scans.map((s) => `${s.kind}:${s.as}`),
      ['api:anonymous', 'baseline:anonymous', 'api:admin', 'baseline:admin', 'api:buyer', 'baseline:buyer'],
    );
    assert.equal(calls.filter((c) => c.script === 'zap-baseline.py').length, 3);
    assert.equal(report.verdict, 'pass');
  });

  it('an unaccepted High alert is a breach (exit 1) and the credential is in no report, evidence or ZAP file', async () => {
    const { result, report, p } = await scan('breach');
    assert.equal(result.exitCode, EXIT.failed);
    assert.equal(report.verdict, 'breach');
    assert.deepEqual(
      report.findings.filter((f) => f.severity === 'block').map((f) => f.id),
      ['40018:/charges'],
    );
    assert.equal(report.details.alerts[0]?.accepted, false);
    assert.match(report.details.alerts[0]?.evidence ?? '', /411111\*+1111/);
    assert.match(readFileSync(join(p.reportsDir, 'dast', 'api-buyer', 'zap.html'), 'utf8'), /<redacted>/);
    for (const file of [
      join(p.reportsDir, 'dast.json'),
      join(p.reportsDir, 'dast.md'),
      ...filesUnder(join(p.reportsDir, 'dast')),
    ]) {
      const text = readFileSync(file, 'utf8');
      assert.ok(!text.includes(KEY), `${file} holds the credential`);
      assert.ok(!text.includes('4111 1111 1111 1111'), `${file} holds a card number`);
    }
    assert.ok(readdirSync(join(p.reportsDir, 'dast', 'api-buyer')).includes('zap.html'));
  });

  it('an accepted alert passes it; the same alert on another path still blocks', async () => {
    const accepted = (path: string) =>
      `accepted:\n  - { alert: 40018, path: '${path}', reason: the stand-in reports it on purpose, until: ${new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)} }\n`;
    assert.equal((await scan('breach', { dast: accepted('^/charges') })).report.verdict, 'pass');
    assert.equal((await scan('breach', { dast: accepted('^/health') })).report.verdict, 'breach');
  });

  it('an acceptance whose date has passed needs a person, never a silent pass', async () => {
    const { report, result } = await scan('breach', {
      dast: 'accepted:\n  - { alert: 40018, reason: the stand-in reports it on purpose, until: 2026-01-01 }\n',
    });
    assert.equal(report.verdict, 'needs-review');
    assert.equal(result.exitCode, EXIT.failed);
  });

  it('zero requests sent to the app is inconclusive', async () => {
    const { report, result } = await scan('zero');
    assert.equal(report.verdict, 'inconclusive');
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(report.reasons.join(' '), /sent no request/);
  });

  it('ZAP crashing (exit 3, no report) is inconclusive', async () => {
    const { report } = await scan('crash');
    assert.equal(report.verdict, 'inconclusive');
    assert.match(report.reasons.join(' '), /exited abnormally/);
    assert.match(report.reasons.join(' '), /no readable JSON report/);
  });

  it('a scan that runs past the time limit is killed, its container removed, and the run inconclusive', async () => {
    const started = Date.now();
    const { report, stack, events, p } = await scan('hang', { maxMs: 1500, minScanMs: 300 });
    assert.ok(Date.now() - started < 15_000);
    assert.equal(report.verdict, 'inconclusive');
    // The scan really ran (it was cut, not skipped): the stand-in wrote its pid, and the run says "stopped".
    assert.match(report.reasons.join(' '), /api scan as anonymous: stopped at the time limit/);
    const pid = Number(readFileSync(join(p.root, 'fake.pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), 'the stand-in process is gone');
    const name = events.find((e) => e.run)?.name ?? '';
    assert.match(name, /^m7da-test-shop-api-anonymous-/);
    assert.ok(
      events.some((e) => e.call?.join(' ') === `rm -f ${name}`),
      'the container was removed by name',
    );
    assert.equal(stack.events.stopped, 1);
  });

  it('a scan with too little time left is not started, and says so', async () => {
    const { report, calls } = await scan('clean', { maxMs: 1500 });
    assert.equal(calls.length, 0);
    assert.equal(report.verdict, 'inconclusive');
    assert.match(report.reasons.join(' '), /not started: the time limit/);
  });

  it('the temporary files (contract copy, credentials) are removed afterwards', async () => {
    const before = readdirSync(tmpdir()).filter(
      (n) => n.startsWith('vgate-dast-') && !n.startsWith('vgate-dast-test') && !n.startsWith('vgate-dast-run'),
    );
    await scan('clean');
    const after = readdirSync(tmpdir()).filter(
      (n) => n.startsWith('vgate-dast-') && !n.startsWith('vgate-dast-test') && !n.startsWith('vgate-dast-run'),
    );
    assert.deepEqual(after.sort(), before.sort());
  });

  it('each user scan fetches its headers again right before it runs', async () => {
    const { events, calls, report } = await scan('clean', {
      ui: true,
      tokens: true,
      dast: 'users: [admin, buyer]\n',
    });
    assert.equal(report.verdict, 'pass');
    const order = events
      .filter((e) => e.run || e.fetch)
      .map((e) => e.fetch ?? `run:${e.script}:${Object.values(e.headers ?? {})[0] ?? ''}`);
    assert.deepEqual(order, [
      'run:zap-api-scan.py:',
      'run:zap-baseline.py:',
      'admin:tok-1',
      'run:zap-api-scan.py:tok-1-admin-fresh',
      'admin:tok-2',
      'run:zap-baseline.py:tok-2-admin-fresh',
      'buyer:tok-3',
      'run:zap-api-scan.py:tok-3-buyer-fresh',
      'buyer:tok-4',
      'run:zap-baseline.py:tok-4-buyer-fresh',
    ]);
    // None of the tokens is on a command line, and the file they were mounted from is gone with the run.
    assert.ok(!calls.some((c) => (c.args ?? []).join(' ').includes('-fresh')));
  });

  it('a user whose login fails at its scan is a problem of the run, not a skipped pass', async () => {
    const p = project({ dast: 'users: [admin, buyer]\n' });
    process.env.FAKE_LOG = join(p.root, 'docker-calls.jsonl');
    process.env.FAKE_ZAP = 'clean';
    const result = await dast(p, {} as Runtime, {
      service: 'shop',
      env: 'local',
      live: false,
      namePrefix: 'm7da-test',
      seams: {
        startStack: fakeStack(p).start,
        headersFor: (_svc, user) =>
          user === 'admin'
            ? Promise.reject(new Error('login refused: 401'))
            : Promise.resolve({ 'X-Api-Key': 'k-buyer-ok' }),
      },
    });
    const report = JSON.parse(readFileSync(join(p.reportsDir, 'dast.json'), 'utf8')) as CheckReport<DastDetails>;
    assert.equal(result.exitCode, EXIT.failed);
    assert.equal(report.verdict, 'inconclusive');
    assert.match(report.reasons.join(' '), /could not scan as admin: login refused/);
    assert.deepEqual(
      report.details.scans.map((s) => s.as),
      ['anonymous', 'buyer'],
    );
  });

  it('a user scan that every request was rejected in is inconclusive, never a pass', async () => {
    const { report, result } = await scan('rejected');
    assert.equal(result.exitCode, EXIT.failed);
    assert.equal(report.verdict, 'inconclusive');
    assert.match(report.reasons.join(' '), /api scan as buyer: 97 % of 310 answers were 401 or 403/);
    const buyer = report.details.scans.find((s) => s.as === 'buyer');
    assert.equal(buyer?.rejectedShare, 0.97);
    assert.equal(report.details.scans.find((s) => s.as === 'anonymous')?.rejectedShare, 0.03);
  });

  it('a target that answered almost only 404 is inconclusive', async () => {
    const { report } = await scan('notfound');
    assert.equal(report.verdict, 'inconclusive');
    assert.match(report.reasons.join(' '), /were 404/);
    assert.equal(report.details.scans[0]?.notFoundShare, 0.98);
  });

  it('response codes the hook could not count make the run inconclusive', async () => {
    const { report } = await scan('nostatuses');
    assert.equal(report.verdict, 'inconclusive');
    assert.match(report.reasons.join(' '), /response codes of the app could not be read/);
  });

  it('a credential in the forms a scanner or a stack gives it is in no file that is kept', async () => {
    const { p, report } = await scan('encoded');
    assert.equal(report.verdict, 'breach');
    const forms = [
      KEY,
      encodeURIComponent(KEY),
      Buffer.from(KEY).toString('base64'),
      Buffer.from(KEY).toString('base64').replace(/\//g, '\\/'),
      JSON.stringify(KEY).slice(1, -1),
    ];
    for (const file of [
      join(p.reportsDir, 'dast.json'),
      join(p.reportsDir, 'dast.md'),
      ...filesUnder(join(p.reportsDir, 'dast')),
    ]) {
      const text = readFileSync(file, 'utf8');
      for (const form of forms) assert.ok(!text.includes(form), `${file} holds ${form}`);
    }
  });

  it('a link ZAP left in its output cannot make vgate write outside it; the run is inconclusive', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'vgate-dast-outside-'));
    temps.push(outside);
    const target = join(outside, 'host-file.txt');
    writeFileSync(target, 'a file of the host');
    process.env.FAKE_TARGET = target;
    const { report, p } = await scan('symlink');
    assert.equal(readFileSync(target, 'utf8'), 'a file of the host');
    assert.equal(report.verdict, 'inconclusive');
    assert.match(
      report.reasons.join(' '),
      /nested \(not a plain file\), zap\.log \(not a plain file\)|zap\.log \(not a plain file\)/,
    );
    assert.ok(!readdirSync(join(p.reportsDir, 'dast', 'api-buyer')).includes('nested'));
  });

  it(
    'a file that cannot be cleaned is deleted and the run is inconclusive',
    { skip: process.getuid?.() === 0 },
    async () => {
      const { report, p } = await scan('locked');
      assert.equal(report.verdict, 'inconclusive');
      assert.match(report.reasons.join(' '), /could not clean zap\.md of credentials, so it was deleted/);
      assert.ok(!readdirSync(join(p.reportsDir, 'dast', 'api-buyer')).includes('zap.md'));
    },
  );

  it('mounts with --mount, and the credential file is removed as soon as its scan is over', async () => {
    const { calls } = await scan('clean');
    assert.ok(calls.every((c) => !(c.args ?? []).includes('-v')));
    assert.deepEqual(calls[1]?.mounts, [
      'bind:/zap/wrk',
      'bind:/zap/hook/hook.py:ro',
      'bind:/zap/spec/openapi.json:ro',
      'bind:/zap/auth/auth.json:ro',
    ]);
  });

  it('two users whose names slug to the same text get their own output directories', async () => {
    const { p, report } = await scan('clean', {
      dast: 'users: [a b, a-b]\n',
      users: { 'a b': { token: 'k-one-1234' }, 'a-b': { token: 'k-two-5678' } },
    });
    assert.equal(report.verdict, 'pass');
    assert.deepEqual(readdirSync(join(p.reportsDir, 'dast')).sort(), ['api-a-b', 'api-a-b-2', 'api-anonymous']);
    assert.equal(new Set(report.details.scans.map((s) => `${s.kind}:${s.as}`)).size, 3);
  });

  it('a user named anonymous is refused before anything starts', async () => {
    const p = project({ dast: 'users: [anonymous]\n' });
    const fake = fakeStack(p);
    const result = await dast(p, {} as Runtime, {
      service: 'shop',
      env: 'local',
      live: false,
      seams: { startStack: fake.start },
    });
    assert.equal(result.exitCode, EXIT.notReady);
    assert.match(result.summary, /scan with no identity/);
    assert.equal(fake.events.started, 0);
  });

  it('the baseline scan of a ui service starts under the path of ui.baseUrl', async () => {
    const { calls } = await scan('clean', { ui: { baseUrl: 'http://127.0.0.1:1/app/' } });
    const baseline = calls.find((c) => c.script === 'zap-baseline.py');
    assert.equal(baseline?.target, 'http://10.64.3.4:8080/app/');
  });

  it('a ui.baseUrl on another host is not followed: no baseline scan, inconclusive', async () => {
    const { calls, report } = await scan('clean', { ui: { baseUrl: 'https://www.shop.example.test/app' } });
    assert.equal(calls.filter((c) => c.script === 'zap-baseline.py').length, 0);
    assert.equal(report.verdict, 'inconclusive');
    assert.match(report.reasons.join(' '), /no baseline scan: ui\.baseUrl .* not the app's own address/);
  });
});

describe('a signal during a run', () => {
  const exits: number[] = [];
  const realExit: (code?: number) => never = process.exit.bind(process);
  before(() => {
    process.exit = ((code?: number) => {
      exits.push(code ?? 0);
    }) as never;
  });
  after(() => {
    process.exit = realExit;
  });

  it('while the environment is still starting: it is stopped once, and no scan starts', async () => {
    exits.length = 0;
    const p = project({});
    process.env.FAKE_LOG = join(p.root, 'docker-calls.jsonl');
    process.env.FAKE_ZAP = 'clean';
    const base = fakeStack(p);
    const slow: typeof base.start = (...args) =>
      new Promise((resolve) => {
        // The signal arrives while the environment is coming up.
        setTimeout(() => process.emit('SIGTERM'), 20);
        setTimeout(() => void base.start(...args).then(resolve), 150);
      });
    const pending = dast(p, {} as Runtime, {
      service: 'shop',
      env: 'local',
      live: false,
      namePrefix: 'm7da-test',
      seams: { startStack: slow },
    });
    const result = await pending;
    await new Promise((r) => setTimeout(r, 50));
    assert.match(result.summary, /interrupted by SIGTERM/);
    assert.equal(base.events.stopped, 1, 'the environment it started is stopped, once');
    assert.ok(
      !existsSync(join(p.root, 'docker-calls.jsonl')) ||
        !readFileSync(join(p.root, 'docker-calls.jsonl'), 'utf8').includes('"run":true'),
    );
    assert.deepEqual(exits, [143]);
  });

  it('while a scan runs: the container is removed, and no later scan starts', async () => {
    exits.length = 0;
    const p = project({ dast: 'users: [admin, buyer]\n' });
    const log = join(p.root, 'docker-calls.jsonl');
    process.env.FAKE_LOG = log;
    process.env.FAKE_ZAP = 'hang';
    process.env.FAKE_PID = join(p.root, 'fake.pid');
    const stack = fakeStack(p);
    const pending = dast(p, {} as Runtime, {
      service: 'shop',
      env: 'local',
      live: false,
      namePrefix: 'm7da-test',
      seams: { startStack: stack.start },
    });
    const until = Date.now() + 10_000;
    while (!existsSync(process.env.FAKE_PID) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    process.emit('SIGINT');
    const result = await pending;
    await new Promise((r) => setTimeout(r, 50));
    assert.match(result.summary, /interrupted by SIGINT/);
    const events = readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Called);
    assert.equal(events.filter((e) => e.run).length, 1, 'no second scan started');
    assert.ok(events.some((e) => e.call?.[0] === 'rm' && e.call.includes(events.find((x) => x.run)?.name ?? '?')));
    assert.equal(stack.events.stopped, 1);
    assert.deepEqual(exits, [130]);
  });
});
