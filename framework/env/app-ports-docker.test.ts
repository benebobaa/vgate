/**
 * `environment.app.ports` on a real sealed environment (docs/environments.md, docs/terminals.md). Skipped unless
 * VGATE_DOCKER_TESTS=1. It starts the app in a pinned `node:24.23.0-alpine3.24` image, with CoreDNS and the Toxiproxy
 * edge, and the app listens on HTTP (the health path) and on a raw TCP ISO 8583 port. The port is declared as
 * `ports: { iso8583: 8583 }`; the edge publishes it on a free host port; `{app.iso8583}` in a terminal's `target`
 * resolves to it. A terminal then sends a 0800 sign-on through the edge and gets its 0810.
 *
 * What it proves: the published port really reaches the app's second port through the edge (not only in the plan),
 * the placeholder resolves from the environment's state file by `loadService`, and the terminal's wire bytes and its
 * rules are the same ones the unit tests use. The sealed network stays sealed: only the edge container publishes.
 *
 * Everything it makes is removed in `finally`: the environment (`envDown`), the built image, the temporary project.
 * The service is named `m8term-ports`, so every container, network and the image carry that name (the compose
 * project is `vgate-m8term-ports-<run id>`). It never prunes.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { loadService } from '../config.ts';
import { Terminal } from '../terminal/terminal.ts';
import { envDown, envUp, readState } from './lifecycle.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const SERVICE = 'm8term-ports';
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

/**
 * A tiny app: HTTP on 8080 (`/health`) and an ISO 8583 listener on 8583 that answers a network management 0800 with its
 * 0810 (response code 00). Frame: four ASCII digits of length, the MTI, a hex bitmap (primary, and the secondary when
 * field 70 is there), then the fields. Only the fields of a sign-on are known (7, 11, 41, 70, and 39 in the answer).
 */
const SERVER = `
import { createServer as http } from 'node:http';
import { createServer as tcp } from 'node:net';

const LENGTHS = { 7: 10, 11: 6, 39: 2, 41: 8, 70: 3 };

function parse(body) {
  const mti = body.slice(0, 4);
  const first = body.slice(4, 20);
  const hasSecond = (parseInt(first.slice(0, 1), 16) & 8) !== 0;
  const bitmap = hasSecond ? body.slice(4, 36) : first;
  let at = 4 + bitmap.length;
  const fields = {};
  for (let bit = 2; bit <= bitmap.length * 4; bit++) {
    const byte = parseInt(bitmap[Math.floor((bit - 1) / 4)], 16);
    if (!(byte & (8 >> ((bit - 1) % 4)))) continue;
    const length = LENGTHS[bit];
    if (length === undefined) throw new Error('unknown field ' + bit);
    fields[bit] = body.slice(at, at + length);
    at += length;
  }
  return { mti, fields };
}

function build(mti, fields) {
  const bits = new Array(128).fill(0);
  bits[0] = 1;
  for (const key of Object.keys(fields)) bits[Number(key) - 1] = 1;
  let bitmap = '';
  for (let i = 0; i < 128; i += 4) bitmap += parseInt(bits.slice(i, i + 4).join(''), 2).toString(16).toUpperCase();
  const body = mti + bitmap + Object.keys(fields).map(Number).sort((a, b) => a - b).map((k) => fields[k]).join('');
  return String(body.length).padStart(4, '0') + body;
}

http((req, res) => {
  res.writeHead(req.url === '/health' ? 200 : 404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: req.url === '/health' }));
}).listen(8080, '0.0.0.0');

tcp((socket) => {
  let buffer = '';
  socket.on('error', () => undefined);
  socket.on('data', (chunk) => {
    buffer += chunk.toString('latin1');
    while (buffer.length >= 4 && buffer.length >= 4 + Number(buffer.slice(0, 4))) {
      const size = Number(buffer.slice(0, 4));
      const body = buffer.slice(4, 4 + size);
      buffer = buffer.slice(4 + size);
      try {
        const { mti, fields } = parse(body);
        if (mti !== '0800') throw new Error('unsupported ' + mti);
        socket.write(build('0810', { ...fields, 39: '00' }), 'latin1');
      } catch {
        socket.destroy();
      }
    }
  });
}).listen(8583, '0.0.0.0');
`;

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-appports-'));
  temps.push(root);
  const service = join(root, 'services', SERVICE);
  mkdirSync(join(service, 'app'), { recursive: true });
  mkdirSync(join(service, 'contracts'), { recursive: true });
  writeFileSync(join(root, 'vgate.yaml'), 'servicesDir: services\nreportsDir: reports\n');
  writeFileSync(join(service, 'app', 'Dockerfile'), DOCKERFILE);
  writeFileSync(join(service, 'app', 'server.mjs'), SERVER);
  cpSync(
    fileURLToPath(new URL('../terminal/testdata/acquirer.iso8583.yaml', import.meta.url)),
    join(service, 'contracts', 'acquirer.iso8583.yaml'),
  );
  writeFileSync(
    join(service, 'openapi.yaml'),
    stringify({
      openapi: '3.1.0',
      info: { title: 'Ports fixture', version: '1.0.0' },
      paths: { '/health': { get: { responses: { '200': { description: 'ok' } } } } },
    }),
  );
  writeFileSync(
    join(service, 'service.yaml'),
    stringify({
      name: SERVICE,
      spec: 'openapi.yaml',
      environment: {
        app: {
          build: { context: `services/${SERVICE}/app` },
          port: 8080,
          health: '/health',
          ports: { iso8583: 8583 },
        },
        dependencies: {},
      },
      environments: {
        local: {
          disposable: true,
          baseUrl: '{app.url}',
          users: {},
          terminals: {
            edc1: {
              spec: 'contracts/acquirer.iso8583.yaml',
              target: '{app.iso8583}',
              type: 'pos',
              terminalId: 'EDC00001',
              merchantId: '000000000000001',
              timeoutMs: 5000,
            },
          },
        },
      },
    }),
  );
  return root;
}

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

describe('environment.app.ports on a real sealed environment', { skip: !RUN_DOCKER }, () => {
  it(
    'a terminal signs on through the edge to the app second port, via {app.iso8583}',
    { timeout: 10 * 60_000 },
    async () => {
      const root = fixture();
      const reports = join(root, 'reports');
      let image: string | undefined;
      const terminals: Terminal[] = [];
      try {
        const decl = loadService(SERVICE, 'local', root).environment!;
        const state = await envUp({ service: SERVICE, decl, reportsDir: reports, projectRoot: root });
        image = state.appImage;
        process.stderr.write(
          `environment up: project ${state.project}, published ${JSON.stringify(state.published)}\n`,
        );

        // The port is published on the host by the edge, under its own name.
        const published = state.published.find((p) => p.key === 'app.iso8583');
        assert.ok(published, `no app.iso8583 in ${JSON.stringify(state.published)}`);
        assert.match(state.external.app.iso8583, /^127\.0\.0\.1:\d+$/);
        assert.equal(state.external.app.iso8583, `127.0.0.1:${String(published.hostPort)}`);

        // Sealed: of this project's containers, only the edge publishes host ports.
        const containers = docker(
          'ps',
          '--filter',
          `label=com.docker.compose.project=${state.project}`,
          '--format',
          '{{.Names}}|{{.Ports}}',
        );
        assert.equal(containers.status, 0, containers.stderr);
        const publishing = containers.stdout
          .trim()
          .split('\n')
          .filter((line) => line.includes('->'))
          .map((line) => line.split('|')[0]);
        process.stderr.write(`containers: ${containers.stdout.trim().split('\n').join('; ')}\n`);
        assert.deepEqual(
          publishing.filter((name) => !name.includes('-edge')),
          [],
          `only the edge may publish: ${publishing.join(', ')}`,
        );

        // The terminal's target resolves from the state file, and the sign-on goes through the edge.
        const svc = loadService(SERVICE, 'local', root);
        const config = svc.env.terminals?.edc1;
        assert.ok(config, 'the terminal is loaded');
        assert.equal(config.target, state.external.app.iso8583);
        const terminal = Terminal.forConfig('edc1', config);
        terminals.push(terminal);
        const result = await terminal.signOn();
        process.stderr.write(`sign-on: ${JSON.stringify(terminal.transcript.map((t) => ({ ...t })))}\n`);
        assert.equal(result.responseCode, '00');
        assert.equal(result.answer?.mti, '0810');
        assert.equal(result.attempts.length, 1);
      } finally {
        for (const terminal of terminals) await terminal.close().catch(() => undefined);
        await envDown(reports, SERVICE);
        if (image) docker('rmi', '-f', image);
        assert.equal(readState(reports, SERVICE), undefined);
        // Nothing of this run is left: no container, network or image carrying the service's name.
        const left = docker('ps', '-a', '--filter', `name=${SERVICE}`, '--format', '{{.Names}}');
        assert.equal(left.stdout.trim(), '', `containers left: ${left.stdout}`);
        const networks = docker('network', 'ls', '--filter', `name=${SERVICE}`, '--format', '{{.Name}}');
        assert.equal(networks.stdout.trim(), '', `networks left: ${networks.stdout}`);
      }
    },
  );
});
