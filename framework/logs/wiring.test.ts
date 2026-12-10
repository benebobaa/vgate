/**
 * The M8 helpers hand the log check the secrets they use (docs/logs.md): the code `sms` returned, and the card number,
 * track 2, PIN and PIN block a terminal sent.
 */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parse } from 'yaml';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseSpec } from '../iso8583/spec.ts';
import { project } from '../project.ts';
import { SinkSource } from '../sms/sink-source.ts';
import { startSmsSink } from '../sms/sink-server.ts';
import { Sms } from '../sms/sms.ts';
import { defineCard, inventedPan } from '../terminal/cards.ts';
import { FakeHost } from '../terminal/fake-host.ts';
import { PinKey } from '../terminal/pin-block.ts';
import { Terminal } from '../terminal/terminal.ts';
import { logsDirOf } from './capture.ts';
import { recordedKnown } from './known.ts';

const service = `logs-wiring-${process.pid}`;
const dir = logsDirOf(project.reportsDir, service);
let previous: string | undefined;

before(() => {
  previous = process.env.SERVICE;
  process.env.SERVICE = service;
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'capture.json'),
    JSON.stringify({
      schema: 'vgate.logs-capture/1',
      service,
      kind: 'host',
      stamped: false,
      startedAt: '',
      clockSkewMs: 0,
    }),
  );
});
after(() => {
  if (previous === undefined) delete process.env.SERVICE;
  else process.env.SERVICE = previous;
  rmSync(dir, { recursive: true, force: true });
});

describe('what the helpers record for the log check', () => {
  it('records the code sms returned', async () => {
    const sink = await startSmsSink({});
    try {
      const sms = await Sms.start(new SinkSource(sink.adminUrl), { pollMs: 10 });
      await fetch(`${sink.url}/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+6281234567890', text: 'Kode verifikasi Anda 735192' }),
      });
      const otp = await sms.expect({ to: '+6281234567890', match: /kode verifikasi anda (\d{6})/i, timeoutMs: 2_000 });
      assert.equal(otp.code, '735192');
      assert.ok(recordedKnown(dir).some((k) => k.value === '735192' && k.label === 'one-time code received by sms'));
    } finally {
      await sink.close();
    }
  });

  it('records the card number, track 2, PIN and PIN block a terminal used', async () => {
    const specPath = fileURLToPath(new URL('../terminal/testdata/acquirer.iso8583.yaml', import.meta.url));
    const spec = parseSpec(parse(readFileSync(specPath, 'utf8')) as Record<string, unknown>, specPath);
    const host = await FakeHost.start(spec, () => ({ answer: '00' }));
    const pan = inventedPan('3000003');
    const card = defineCard({ name: 'wired', pan, expiry: '3012', serviceCode: '201', pin: '584031' });
    const terminal = new Terminal({
      name: 'edc-w',
      config: {
        spec: specPath,
        target: host.target,
        type: 'pos',
        terminalId: 'EDC00009',
        merchantId: '000000000000001',
        timeoutMs: 500,
        reversalRetries: 1,
        currency: '360',
        utcOffsetMinutes: 420,
        startStan: 1,
      },
      spec,
      clock: () => new Date('2026-12-09T03:04:05Z'),
      pinKey: PinKey.fromHex('0123456789ABCDEFFEDCBA9876543210'),
    });
    try {
      assert.equal((await terminal.purchase({ card, amount: 100_00 })).responseCode, '00');
      const known = recordedKnown(dir);
      const has = (kind: string, value?: string) =>
        known.some((k) => k.kind === kind && (value === undefined || k.value === value));
      assert.ok(has('pan', pan));
      assert.ok(has('track', card.track2));
      assert.ok(has('pin', '584031'));
      assert.ok(has('pin-block'));
      // The labels name the terminal, never the value.
      assert.ok(known.every((k) => !k.label.includes(pan) && !k.label.includes('584031')));
    } finally {
      await terminal.close();
      await host.stop();
    }
  });
});
