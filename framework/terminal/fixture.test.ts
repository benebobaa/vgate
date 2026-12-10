/**
 * The `terminals` and `cards` fixtures end to end: a Playwright run of a throwaway project (a health endpoint, a fake
 * ISO 8583 host, a service.yaml with `terminals` and `cards`) whose one test plays a terminal. Proves the config is
 * read, `{...}`-free targets connect, the write guard is wired, undeclared names fail with the names there are, and
 * the masked transcript is attached to the test.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { loadSpec } from '../iso8583/spec-yaml.ts';
import { inventedPan } from './cards.ts';
import { FakeHost } from './fake-host.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const specPath = fileURLToPath(new URL('./testdata/acquirer.iso8583.yaml', import.meta.url));
const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

const run = (cwd: string, env: Record<string, string>): Promise<{ code: number | null; output: string }> =>
  new Promise((resolve) => {
    const child = spawn('./node_modules/.bin/playwright', ['test'], { cwd, env: { ...process.env, ...env } });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('close', (code) => resolve({ code, output }));
  });

function project(options: {
  target: string;
  baseUrl: string;
  disposable: boolean;
  allowWrites?: string[];
  pan: string;
}): string {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-terminal-fixture-'));
  temps.push(dir);
  const service = join(dir, 'services', 'atm');
  mkdirSync(join(service, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(dir, 'vgate.yaml'), 'servicesDir: services\nreportsDir: reports\n');
  writeFileSync(join(service, 'openapi.yaml'), 'openapi: 3.1.0\n');
  writeFileSync(join(service, 'acquirer.iso8583.yaml'), readFileSync(specPath, 'utf8'));
  writeFileSync(
    join(service, 'cards.yaml'),
    stringify({ 'invented-1': { pan: options.pan, expiry: '3012', serviceCode: '201', pin: '482916' } }),
  );
  writeFileSync(
    join(service, 'service.yaml'),
    stringify({
      name: 'atm',
      spec: 'openapi.yaml',
      environments: {
        local: {
          disposable: options.disposable,
          baseUrl: options.baseUrl,
          healthPath: '/health',
          users: {},
          ...(options.allowWrites ? { allowWrites: options.allowWrites } : {}),
          cards: 'cards.yaml',
          terminals: {
            'edc-1': {
              spec: 'acquirer.iso8583.yaml',
              target: options.target,
              type: 'pos',
              terminalId: 'EDC00001',
              merchantId: '000000000000001',
              timeoutMs: 500,
            },
          },
        },
      },
    }),
  );
  writeFileSync(
    join(service, 'tests', 'atm.spec.ts'),
    `import { createLegacyTest } from ${JSON.stringify(join(root, 'framework/deps/legacy-fixtures.ts'))};
import { PinKey } from ${JSON.stringify(join(root, 'framework/terminal/pin-block.ts'))};
const test = createLegacyTest<never>();
test('plays a terminal against the host', async ({ terminals, cards }) => {
  const edc = terminals['edc-1'];
  edc.pinKey = PinKey.fromHex('0123456789ABCDEFFEDCBA9876543210');
  const sale = await edc.purchase({ card: cards['invented-1'], amount: 150_000_00 });
  if (!sale.approved) throw new Error('not approved: ' + String(sale.responseCode));
  if (sale.request.fields[4] !== '000015000000') throw new Error('amount');
  let named = '';
  try { void terminals['edc-2']; } catch (error) { named = (error as Error).message; }
  if (!/No terminal dependency "edc-2" \\(have: edc-1\\)/.test(named)) throw new Error('names: ' + named);
  try { void cards['nope']; } catch (error) { if (!/No card dependency "nope" \\(have: invented-1\\)/.test((error as Error).message)) throw error; return; }
  throw new Error('an undeclared card did not fail');
});
`,
  );
  return dir;
}

describe('the terminals and cards fixtures', () => {
  it('play a terminal against a host in a disposable environment and attach the masked transcript', async () => {
    const host = await FakeHost.start(loadSpec(specPath), () => ({ answer: '00' }));
    const health = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => health.listen(0, '127.0.0.1', resolve));
    const address = health.address();
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    const pan = inventedPan('1000001');
    try {
      const dir = project({ target: host.target, baseUrl, disposable: true, pan });
      const { code, output } = await run(root, {
        VGATE_PROJECT: dir,
        SERVICE: 'atm',
        WORKERS: '1',
        CI: '1',
      });
      assert.equal(code, 0, output);
      assert.equal(host.requests.length, 1);
      const results = join(dir, 'reports', 'allure-results');
      const attachments = readdirSync(results).filter((name) => name.endsWith('-attachment.json'));
      assert.equal(attachments.length >= 1, true, `no attachment in ${results}: ${readdirSync(results).join(', ')}`);
      const transcript = readFileSync(join(results, attachments[0]), 'utf8');
      assert.match(transcript, /"direction": "sent"/);
      assert.ok(!transcript.includes(pan), 'the PAN is in the attached transcript');
      assert.match(transcript, /999999\*+\d{4}/);
    } finally {
      await host.stop();
      await new Promise<void>((resolve) => health.close(() => resolve()));
    }
  });

  it('refuse a write on an environment that is not disposable, before anything is sent', async () => {
    const host = await FakeHost.start(loadSpec(specPath), () => ({ answer: '00' }));
    const health = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => health.listen(0, '127.0.0.1', resolve));
    const address = health.address();
    const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    try {
      const dir = project({ target: host.target, baseUrl, disposable: false, pan: inventedPan('1000001') });
      const { code, output } = await run(root, {
        VGATE_PROJECT: dir,
        SERVICE: 'atm',
        WORKERS: '1',
        CI: '1',
      });
      assert.notEqual(code, 0, output);
      assert.match(output, /write refused in environment local: edc-1:purchase is not read-only/);
      assert.equal(host.requests.length, 0);
    } finally {
      await host.stop();
      await new Promise<void>((resolve) => health.close(() => resolve()));
    }
  });
});
