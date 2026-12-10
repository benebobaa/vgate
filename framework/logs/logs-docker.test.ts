/**
 * The whole log path on a real sealed environment (docs/logs.md). Skipped unless VGATE_DOCKER_TESTS=1. A tiny app in a
 * pinned `node:24.23.0-alpine3.24` image answers `POST /pay` and logs JSON lines, one of which carries the full card
 * number it was sent (the seeded bug), one a 16-digit order id that is not a card number, and one a one-time code the
 * test told the check to watch for.
 *
 * What it proves: `envUp` starts the capture of the app container's output, the client's `traceparent` reaches the app
 * and comes back in its log lines (attribution by trace id), `logs.expect` finds the audit event, `judgeLogs` finds the
 * card number (`pan`) and the watched code (`known`) with their values masked in the findings file, raises nothing for
 * the order id, and the follower is gone after `envDown`.
 *
 * Everything it makes is removed in `finally`: the environment (`envDown`), the built image, the temporary project.
 * The service is named `m8logs-pan`, so every container, network and the image carry that name. It never prunes.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { loadService } from '../config.ts';
import { envDown, envUp, readState } from '../env/lifecycle.ts';
import { readCapture, logsDirOf, pidAlive } from './capture.ts';
import { judgeLogs } from './evidence.ts';
import { newTraceId, traceparentOf } from './lines.ts';
import { Logs } from './logs.ts';
import { recordTestWindow } from './trace.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const SERVICE = 'm8logs-pan';
const PAN = '4111111111111111'; // the documented Visa test number
const ORDER_ID = '4111111111111112'; // 16 digits, fails Luhn: an order id, not a card
const CODE = 'tok-7Qx9Zr41Lm'; // a value the test asks the check to watch for

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const DOCKERFILE = [
  'FROM node:24.23.0-alpine3.24',
  'WORKDIR /app',
  'COPY server.mjs ./',
  'USER node',
  'CMD ["node", "server.mjs"]',
  '',
].join('\n');

const SERVER = `
import { createServer } from 'node:http';

const log = (level, message, fields = {}) =>
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), level, message, ...fields }));

createServer((req, res) => {
  const traceId = (req.headers.traceparent ?? '').split('-')[1];
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    if (req.url === '/pay' && req.method === 'POST') {
      const { card, code } = JSON.parse(body);
      log('debug', 'debit card ' + card, { traceId });
      log('info', 'payment accepted order ${ORDER_ID}', { traceId, event: 'payment.accepted', amount: 150000 });
      log('info', 'session ' + code, { traceId });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    } else {
      res.writeHead(req.url === '/health' ? 200 : 404, { 'Content-Type': 'application/json' }).end('{}');
    }
  });
}).listen(8080, '0.0.0.0', () => log('info', 'listening', { port: 8080 }));
`;

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-logsdocker-'));
  temps.push(root);
  const service = join(root, 'services', SERVICE);
  mkdirSync(join(service, 'app'), { recursive: true });
  writeFileSync(join(root, 'vgate.yaml'), 'servicesDir: services\nreportsDir: reports\n');
  writeFileSync(join(service, 'app', 'Dockerfile'), DOCKERFILE);
  writeFileSync(join(service, 'app', 'server.mjs'), SERVER);
  writeFileSync(
    join(service, 'openapi.yaml'),
    stringify({
      openapi: '3.1.0',
      info: { title: 'Logs fixture', version: '1.0.0' },
      paths: { '/health': { get: { responses: { '200': { description: 'ok' } } } } },
    }),
  );
  writeFileSync(
    join(service, 'service.yaml'),
    stringify({
      name: SERVICE,
      spec: 'openapi.yaml',
      logs: {
        format: 'json',
        required: ['timestamp', 'level', 'message'],
        levels: ['debug', 'info', 'warn', 'error'],
      },
      environment: {
        app: { build: { context: `services/${SERVICE}/app` }, port: 8080, health: '/health' },
        dependencies: {},
      },
      environments: { local: { disposable: true, baseUrl: '{app.url}', users: {} } },
    }),
  );
  return root;
}

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

describe('the log check on a real sealed environment', { skip: !RUN_DOCKER }, () => {
  it(
    'captures the app output, attributes it by trace id and finds the seeded card number',
    { timeout: 10 * 60_000 },
    async () => {
      const root = fixture();
      const reports = join(root, 'reports');
      let image: string | undefined;
      let follower: number | undefined;
      try {
        const decl = loadService(SERVICE, 'local', root).environment!;
        const state = await envUp({ service: SERVICE, decl, reportsDir: reports, projectRoot: root });
        image = state.appImage;
        const capture = readCapture(reports, SERVICE);
        assert.ok(capture, 'envUp starts a capture');
        assert.equal(capture.kind, 'docker');
        follower = capture.pid;
        assert.ok(follower !== undefined && pidAlive(follower), 'the follower is running');

        const svc = loadService(SERVICE, 'local', root);
        const traceId = newTraceId();
        const logs = new Logs({ reportsDir: reports, service: SERVICE, config: svc.logs!, traceId });
        logs.track(CODE, 'session code');
        const startedAt = new Date();
        const answer = await fetch(`${state.external.app.url}/pay`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', traceparent: traceparentOf(traceId) },
          body: JSON.stringify({ card: PAN, code: CODE }),
        });
        assert.equal(answer.status, 200);

        // The audit event is found by its trace id, with its fields.
        const entry = await logs.expect({ event: 'payment.accepted', fields: { amount: 150000 }, timeoutMs: 15_000 });
        assert.equal(entry.json?.traceId, traceId);
        recordTestWindow(logsDirOf(reports, SERVICE), 0, {
          test: 'logs fixture > pays',
          traceId,
          startedAt: startedAt.toISOString(),
          endedAt: new Date().toISOString(),
        });

        const facts = await judgeLogs(svc, reports);
        assert.ok(facts, 'logs are judged');
        process.stderr.write(`logs facts: ${JSON.stringify({ ...facts, first: facts.first.length })}\n`);
        assert.equal(facts.unmeasured, undefined);
        assert.ok(facts.captured >= 4, `captured ${facts.captured}`);
        const found = facts.first.map((f) => `${f.detector}:${f.name}`).sort();
        assert.deepEqual(found, ['known:session code', 'pan:card number']);
        assert.ok(facts.first.every((f) => f.attribution === 'trace' && f.tests[0] === 'logs fixture > pays'));
        assert.equal(facts.findings.contract, 0);

        // Nothing the check wrote repeats a value.
        const file = readFileSync(join(reports, 'logs', 'findings.jsonl'), 'utf8');
        for (const secret of [PAN, CODE])
          assert.ok(!file.includes(secret), `findings.jsonl shows ${secret.slice(0, 4)}...`);
        assert.match(file, /411111\*{6}1111/);
        assert.ok(!file.includes(ORDER_ID), 'the order id is neither a finding nor shown');
        assert.equal(facts.first.filter((f) => f.detector === 'pan').length, 1);

        // The same capture proves a quiet test: nothing at error level was logged.
        await logs.expectNone({ level: 'error', waitMs: 500 });
      } finally {
        await envDown(reports, SERVICE);
        if (image) docker('rmi', '-f', image);
        assert.equal(readState(reports, SERVICE), undefined);
        if (follower !== undefined)
          assert.equal(pidAlive(follower), false, 'the follower stopped with the environment');
        const left = docker('ps', '-a', '--filter', `name=${SERVICE}`, '--format', '{{.Names}}');
        assert.equal(left.stdout.trim(), '', `containers left: ${left.stdout}`);
        const networks = docker('network', 'ls', '--filter', `name=${SERVICE}`, '--format', '{{.Name}}');
        assert.equal(networks.stdout.trim(), '', `networks left: ${networks.stdout}`);
      }
    },
  );
});
