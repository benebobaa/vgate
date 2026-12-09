import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { after, afterEach, describe, it } from 'node:test';
import { parse } from 'yaml';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseSpec, type Iso8583Spec } from '../iso8583/spec.ts';
import { defineCard, inventedPan } from './cards.ts';
import type { TerminalConfig } from './config.ts';
import { FakeHost, pinOf, type HostAction, type HostHandler } from './fake-host.ts';
import { PinKey } from './pin-block.ts';
import {
  ReversalUnansweredError,
  Terminal,
  TerminalError,
  TerminalMessage,
  TerminalViolation,
  type TransactionResult,
} from './terminal.ts';
import { findTlv, parseTlv } from './tlv.ts';

const specPath = fileURLToPath(new URL('./testdata/acquirer.iso8583.yaml', import.meta.url));
const rawSpec = (): Record<string, unknown> => parse(readFileSync(specPath, 'utf8')) as Record<string, unknown>;
const SPEC = parseSpec(rawSpec(), specPath);

const NOW = new Date('2026-12-09T03:04:05Z'); // day 343 of 2026
const KEY = PinKey.fromHex('0123456789ABCDEFFEDCBA9876543210');
const PAN = inventedPan('1000001'); // 9999991000001..., Luhn-valid, invented range
const PIN = '482916';
const card = defineCard({ name: 'invented-1', pan: PAN, expiry: '3012', serviceCode: '201', pin: PIN });
const chipCard = defineCard({
  name: 'invented-chip',
  pan: inventedPan('2000002'),
  expiry: '3012',
  serviceCode: '201',
  pin: PIN,
  emv: {
    '82': '1980',
    '9F36': '0007',
    '9F26': 'A1B2C3D4E5F60718',
    '9F27': '80',
    '9F10': '0110A00003220000',
    '84': 'A0000000031010',
  },
});

const config = (over: Partial<TerminalConfig> = {}): TerminalConfig => ({
  spec: specPath,
  target: '127.0.0.1:1',
  type: 'pos',
  terminalId: 'EDC00001',
  merchantId: '000000000000001',
  timeoutMs: 120,
  reversalRetries: 2,
  currency: '360',
  utcOffsetMinutes: 420,
  startStan: 1,
  ...over,
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});
after(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function rig(
  options: {
    handler?: HostHandler;
    type?: 'pos' | 'atm';
    spec?: Iso8583Spec;
    config?: Partial<TerminalConfig>;
  } = {},
) {
  const spec = options.spec ?? SPEC;
  const host = await FakeHost.start(spec, options.handler);
  const terminal = new Terminal({
    name: 'edc-1',
    config: config({
      target: host.target,
      type: options.type ?? 'pos',
      ...(options.type === 'atm' ? { merchantId: undefined } : {}),
      ...options.config,
    }),
    spec,
    clock: () => NOW,
    pinKey: KEY,
  });
  cleanups.push(async () => {
    await terminal.close();
    await host.stop();
  });
  return { host, terminal };
}

/** Every string that must never appear in anything the terminal prints. */
const secretsOf = (host: FakeHost): string[] => [
  PAN,
  card.track2,
  PIN,
  chipCard.pan,
  ...host.requests.map((r) => r.fields[52]).filter((v): v is string => v !== undefined),
];

function assertNoSecrets(shown: string, host: FakeHost, label: string): void {
  for (const secret of secretsOf(host))
    assert.ok(
      !shown.includes(secret),
      `${label} shows ${secret.length > 12 ? `${secret.slice(0, 6)}...` : 'the PIN'}:\n${shown}`,
    );
}

const approve: HostHandler = () => ({ answer: '00' });

/** A host that checks the PIN block like an issuer: wrong PIN -> 55. */
const pinChecking =
  (expected: string): HostHandler =>
  (request) => {
    if (request.mti === '0200' || request.mti === '0201') {
      const pin = pinOf(request, KEY);
      if (pin !== undefined && pin !== expected) return { answer: '55' };
    }
    return { answer: '00' };
  };

describe('purchase', () => {
  it('sends a 0200 built from the card, the amount and the clock, and reads the approval', async () => {
    const { host, terminal } = await rig({ handler: pinChecking(PIN) });
    const sale = await terminal.purchase({ card, amount: 150_000_00 });
    assert.equal(sale.approved, true);
    assert.equal(sale.responseCode, '00');
    assert.equal(sale.timedOut, false);
    assert.equal(sale.request.mti, '0200');
    assert.equal(sale.answer?.mti, '0210');
    const f = sale.request.fields;
    assert.equal(f[2], PAN);
    assert.equal(f[3], '000000');
    assert.equal(f[4], '000015000000'); // minor units, zero-padded, never a float
    assert.equal(f[7], '1209030405'); // UTC, MMDDhhmmss
    assert.equal(f[11], '000001');
    assert.equal(f[12], '100405'); // local time, UTC+7
    assert.equal(f[13], '1209');
    assert.equal(f[14], '3012');
    assert.equal(f[22], '021'); // magstripe, PIN entry capable
    assert.equal(f[35], card.track2);
    assert.equal(f[37], '634310000001'); // year digit 6, day 343, local hour 10, STAN
    assert.equal(f[41], 'EDC00001');
    assert.equal(f[42], '000000000000001');
    assert.equal(f[49], '360');
    assert.equal(f[55], undefined);
    // the host could verify the PIN block (it declines a wrong PIN, so approval proves the block decrypts to the PIN)
    assert.equal(pinOf(host.requests[0], KEY), PIN);
    assert.deepEqual(
      host.requests.map((r) => r.mti),
      ['0200'],
    );
  });

  it("reads a decline as a decline: no reversal, the response code is the host's", async () => {
    const { host, terminal } = await rig({ handler: () => ({ answer: '51' }) });
    const sale = await terminal.purchase({ card, amount: 5_000_00 });
    assert.equal(sale.approved, false);
    assert.equal(sale.responseCode, '51');
    assert.equal(sale.reversal, undefined);
    assert.equal(host.requests.length, 1);
  });

  it("is declined for a wrong PIN, and a pin given on the call wins over the card's", async () => {
    const { terminal } = await rig({ handler: pinChecking(PIN) });
    assert.equal((await terminal.purchase({ card, amount: 100_00, pin: '000000' })).responseCode, '55');
    assert.equal((await terminal.purchase({ card, amount: 100_00, pin: PIN })).responseCode, '00');
  });

  it('sends no PIN block without a PIN, and refuses a PIN without a key (the error never holds the PIN)', async () => {
    const noPin = defineCard({ pan: PAN, expiry: '3012', serviceCode: '201' });
    const { host, terminal } = await rig();
    const sale = await terminal.purchase({ card: noPin, amount: 100_00 });
    assert.equal(sale.request.fields[52], undefined);
    assert.equal(sale.request.fields[22], '020');
    terminal.pinKey = undefined;
    await assert.rejects(terminal.purchase({ card, amount: 100_00 }), (error: Error) => {
      assert.match(error.message, /needs a zone PIN key/);
      assertNoSecrets(error.message, host, 'error');
      return true;
    });
    assert.equal(host.requests.length, 1);
  });

  it("builds field 55 from the terminal, the card and the test, with the card's cryptogram untouched", async () => {
    const { terminal } = await rig({ handler: approve });
    const sale = await terminal.purchase({ card: chipCard, amount: 150_000_00, emv: { '9F37': 'DEADBEEF' } });
    assert.equal(sale.request.fields[22], '051'); // chip, PIN
    const tlv = parseTlv(sale.request.fields[55]);
    const get = (tag: string) => findTlv(tlv, tag);
    assert.equal(get('9F02'), '000015000000');
    assert.equal(get('9F03'), '000000000000');
    assert.equal(get('9F1A'), '0360');
    assert.equal(get('5F2A'), '0360');
    assert.equal(get('95'), '0000000000');
    assert.equal(get('9A'), '261209');
    assert.equal(get('9C'), '00');
    assert.equal(get('9F37'), 'DEADBEEF'); // the test's value replaces the terminal's
    assert.equal(get('9F26'), 'A1B2C3D4E5F60718'); // supplied by the card: vgate derives no cryptogram
    assert.equal(get('82'), '1980');
    assert.equal(get('9F36'), '0007');
    assert.equal(get('9F27'), '80');
    assert.equal(get('84'), 'A0000000031010');
    // the unpredictable number is reproducible when the test does not give one
    const again = await terminal.purchase({ card: chipCard, amount: 1_00 });
    assert.match(findTlv(parseTlv(again.request.fields[55]), '9F37')!, /^[0-9A-F]{8}$/);
  });

  it('serialises calls and counts STANs per terminal, wrapping at 999999', async () => {
    const { terminal } = await rig();
    const [a, b] = await Promise.all([
      terminal.purchase({ card, amount: 1_00 }),
      terminal.purchase({ card, amount: 2_00 }),
    ]);
    assert.deepEqual([a.request.fields[11], b.request.fields[11]], ['000001', '000002']);
    terminal.setNextStan(999_999);
    const last = await terminal.purchase({ card, amount: 3_00 });
    const wrapped = await terminal.purchase({ card, amount: 4_00 });
    assert.deepEqual([last.request.fields[11], wrapped.request.fields[11]], ['999999', '000001']);
    assert.equal(wrapped.request.fields[37].slice(-6), '000001');
    assert.throws(() => terminal.setNextStan(0), /from 1 to 999999/);
    assert.throws(() => terminal.setNextStan(1_000_000), /from 1 to 999999/);
  });

  it('refuses amounts that are not whole minor units, before anything is sent', async () => {
    const { host, terminal } = await rig();
    for (const amount of [150_000.5, NaN, Infinity, 0, -1, 1e12, 2 ** 53, '15000', undefined, 10n] as unknown[]) {
      await assert.rejects(
        terminal.purchase({ card, amount: amount as number }),
        TerminalError,
        `amount ${String(amount)}`,
      );
    }
    await assert.rejects(
      terminal.purchase({ card, amount: 1.5 }),
      /integer number of minor units \(no floats, no strings\)/,
    );
    assert.equal(host.requests.length, 0);
    assert.equal(terminal.nextStan, 1, 'a refused amount uses no STAN');
  });

  it('refuses unknown options, the wrong terminal type and an environment that refuses writes', async () => {
    const { host, terminal } = await rig();
    await assert.rejects(
      terminal.purchase({ card, amount: 100, dispense: 'fault' } as never),
      /unknown option\(s\) dispense/,
    );
    await assert.rejects(terminal.withdraw({ card, amount: 100 }), /is a pos: withdraw is for an atm terminal/);
    assert.equal(host.requests.length, 0);
    const guarded = new Terminal({
      name: 'edc-1',
      config: config({ target: host.target }),
      spec: SPEC,
      pinKey: KEY,
      guard: (operation) => {
        if (operation !== 'balance') throw new Error(`write refused: edc-1:${operation}`);
      },
    });
    cleanups.push(() => guarded.close());
    await assert.rejects(guarded.purchase({ card, amount: 100_00 }), /write refused: edc-1:purchase/);
    await assert.rejects(
      guarded.reversal(new TerminalMessage(SPEC, { mti: '0200', fields: {} })),
      /write refused: edc-1:reversal/,
    );
    assert.equal(host.requests.length, 0);
    assert.equal((await guarded.balance({ card })).approved, true);
  });
});

describe('timeout and reversal', () => {
  it('reverses when the host is silent: 0420 with the original data elements, field 90 and a new STAN', async () => {
    const actions: HostAction[] = [{ silent: true }, { answer: '00' }];
    const { host, terminal } = await rig({ handler: (_r, i) => actions[i] });
    const sale = await terminal.purchase({ card, amount: 150_000_00 });
    assert.equal(sale.timedOut, true);
    assert.equal(sale.approved, false);
    assert.equal(sale.answer, undefined);
    assert.equal(sale.responseCode, undefined);
    assert.ok(sale.reversal);
    assert.equal(sale.reversal.kind, 'reversal');
    assert.equal(sale.reversal.approved, true);
    assert.equal(sale.reversal.answer?.mti, '0430');
    assert.deepEqual(
      host.requests.map((r) => r.mti),
      ['0200', '0420'],
    );
    const [original, reversal] = host.requests;
    const f = reversal.fields;
    for (const num of [2, 3, 4, 12, 13, 14, 22, 25, 37, 41, 42, 49])
      assert.equal(f[num], original.fields[num], `field ${num}`);
    assert.equal(f[35], undefined, 'no track data in a reversal');
    assert.equal(f[52], undefined, 'no PIN block in a reversal');
    assert.equal(f[11], '000002', 'a new STAN');
    assert.equal(f[90], `0200${original.fields[11]}${original.fields[7]}${'0'.repeat(22)}`);
    assert.equal(f[39], '68', 'reason: response received too late');
    assert.equal(f[7], '1209030405');
    assert.equal(terminal.nextStan, 3);
  });

  it('without field 90 in the specification the reversal reuses the original STAN', async () => {
    const raw = rawSpec();
    const messages = raw.messages as Record<string, { optional: number[] }>;
    messages['0420'].optional = messages['0420'].optional.filter((n) => n !== 90 && n !== 39);
    messages['0421'].optional = messages['0421'].optional.filter((n) => n !== 90 && n !== 39);
    const spec = parseSpec(raw);
    const actions: HostAction[] = [{ silent: true }, { answer: '00' }];
    const { host, terminal } = await rig({ spec, handler: (_r, i) => actions[i] });
    const sale = await terminal.purchase({ card, amount: 100_00 });
    assert.equal(sale.reversal?.approved, true);
    assert.equal(host.requests[1].fields[11], host.requests[0].fields[11]);
    assert.equal(host.requests[1].fields[90], undefined);
    assert.equal(host.requests[1].fields[39], undefined);
  });

  it('retries an unanswered reversal as 0421 advices a bounded number of times, then reports it', async () => {
    const { host, terminal } = await rig({
      handler: () => ({ silent: true }),
      config: { reversalRetries: 2, timeoutMs: 40 },
    });
    await assert.rejects(terminal.purchase({ card, amount: 150_000_00 }), (error: unknown) => {
      assert.ok(error instanceof ReversalUnansweredError);
      assert.match(
        error.message,
        /did not answer the reversal of STAN 000001 after 3 attempt\(s\) \(0420, 0421, 0421, 40ms each\)/,
      );
      assert.match(error.message, /may be unreversed on the host/);
      assertNoSecrets(error.message, host, 'error');
      // the purchase's result is on the error, nothing is dropped
      assert.equal(error.result.timedOut, true);
      assert.equal(error.result.reversal?.attempts.length, 3);
      assert.deepEqual(
        error.result.reversal?.attempts.map((a) => [a.request.mti, a.timedOut]),
        [
          ['0420', true],
          ['0421', true],
          ['0421', true],
        ],
      );
      assert.equal(error.result.reversal?.answer, undefined);
      assert.equal(error.result.reversal?.approved, false);
      return true;
    });
    assert.deepEqual(
      host.requests.map((r) => r.mti),
      ['0200', '0420', '0421', '0421'],
    );
    const stans = new Set(host.requests.slice(1).map((r) => r.fields[11]));
    assert.equal(stans.size, 1, "every retry carries the reversal's STAN, so the host can deduplicate");
  });

  it('sends no retries when reversalRetries is 0, and retries as 0420 when the specification has no 0421', async () => {
    const none = await rig({ handler: () => ({ silent: true }), config: { reversalRetries: 0, timeoutMs: 30 } });
    await assert.rejects(none.terminal.purchase({ card, amount: 1_00 }), ReversalUnansweredError);
    assert.deepEqual(
      none.host.requests.map((r) => r.mti),
      ['0200', '0420'],
    );

    const raw = rawSpec();
    delete (raw.messages as Record<string, unknown>)['0421'];
    const spec = parseSpec(raw);
    const same = await rig({ spec, handler: () => ({ silent: true }), config: { reversalRetries: 1, timeoutMs: 30 } });
    await assert.rejects(same.terminal.purchase({ card, amount: 1_00 }), ReversalUnansweredError);
    assert.deepEqual(
      same.host.requests.map((r) => r.mti),
      ['0200', '0420', '0420'],
    );
  });

  it('succeeds when a retried advice is answered, and says which attempt was', async () => {
    const actions: HostAction[] = [{ silent: true }, { silent: true }, { answer: '00' }];
    const { terminal } = await rig({ handler: (_r, i) => actions[i], config: { timeoutMs: 40 } });
    const sale = await terminal.purchase({ card, amount: 1_00 });
    assert.equal(sale.reversal?.approved, true);
    assert.deepEqual(
      sale.reversal?.attempts.map((a) => [a.request.mti, a.timedOut]),
      [
        ['0420', true],
        ['0421', false],
      ],
    );
  });

  it('records an answer that arrives after the terminal gave up, and still reversed', async () => {
    const actions: HostAction[] = [
      { answer: '00', delayMs: 90 },
      { answer: '00', delayMs: 50 },
    ];
    const { terminal } = await rig({ handler: (_r, i) => actions[i], config: { timeoutMs: 60 } });
    const sale = await terminal.purchase({ card, amount: 150_000_00 });
    assert.equal(sale.timedOut, true);
    assert.equal(sale.approved, false, 'a timeout is never an approval, even when the host approved late');
    assert.equal(sale.reversal?.approved, true);
    assert.equal(sale.lateAnswer?.fields[39], '00');
    assert.equal(terminal.lateAnswers.length, 1);
    assert.ok(terminal.transcript.some((e) => e.direction === 'late'));
  });

  it('reverses a sale on request (0420/0430) and reports a host that refuses the reversal', async () => {
    const actions: HostAction[] = [{ answer: '00' }, { answer: '25' }];
    const { host, terminal } = await rig({ handler: (_r, i) => actions[i] ?? { answer: '00' } });
    const sale = await terminal.purchase({ card, amount: 150_000_00 });
    const undone = await terminal.reversal(sale);
    assert.equal(undone.kind, 'reversal');
    assert.equal(undone.request.mti, '0420');
    assert.equal(undone.responseCode, '25');
    assert.equal(undone.approved, false);
    assert.equal(host.requests[1].fields[39], '17');
    // a sign-on is not a financial request: there is nothing to reverse
    await assert.rejects(
      terminal.reversal((await terminal.signOn()).request),
      /only a financial request \(0200\) can be reversed, not 0800/,
    );
  });

  it('does not reverse a balance inquiry or a sign-on that got no answer', async () => {
    const { host, terminal } = await rig({ handler: () => ({ silent: true }), config: { timeoutMs: 30 } });
    const balance = await terminal.balance({ card });
    assert.equal(balance.timedOut, true);
    assert.equal(balance.reversal, undefined);
    await assert.rejects(terminal.signOn(), /did not answer the sign-on \(0800\) within 30ms/);
    assert.deepEqual(
      host.requests.map((r) => r.mti),
      ['0200', '0800'],
    );
  });
});

describe('ATM', () => {
  const atm = (handler: HostHandler = approve, extra: Partial<TerminalConfig> = {}) =>
    rig({ type: 'atm', handler, config: { terminalId: 'ATM00001', ...extra } });

  it('withdraws cash: processing code 01, no reversal when the cash comes out', async () => {
    const { host, terminal } = await atm();
    const cash = await terminal.withdraw({ card, amount: 500_000_00 });
    assert.equal(cash.approved, true);
    assert.equal(cash.dispense, 'ok');
    assert.equal(cash.reversal, undefined);
    assert.equal(cash.request.fields[3], '010000');
    assert.equal(cash.request.fields[4], '000050000000');
    assert.equal(cash.request.fields[42], undefined, 'an atm has no merchant');
    assert.equal(host.requests.length, 1);
    assert.equal((await terminal.withdraw({ card, amount: 100_00, account: 'savings' })).request.fields[3], '011000');
    assert.equal((await terminal.withdraw({ card, amount: 100_00, account: 'checking' })).request.fields[3], '012000');
  });

  it('sends a full reversal when the dispenser faults after an approval', async () => {
    const { host, terminal } = await atm();
    const cash = await terminal.withdraw({ card, amount: 500_000_00, dispense: 'fault' });
    assert.equal(cash.approved, true);
    assert.equal(cash.dispense, 'fault');
    assert.equal(cash.timedOut, false);
    assert.equal(cash.reversal?.request.mti, '0420');
    assert.equal(cash.reversal?.answer?.mti, '0430');
    assert.equal(cash.reversal?.approved, true);
    const reversal = host.requests[1];
    assert.equal(reversal.fields[4], '000050000000', 'the full amount');
    assert.equal(reversal.fields[39], '22', 'reason: suspected malfunction');
    assert.equal(reversal.fields[95], undefined);
    assert.equal(reversal.fields[90].slice(0, 4), '0200');
  });

  it('sends a partial reversal with the replacement amount when only part of the cash came out', async () => {
    const { host, terminal } = await atm();
    const cash = await terminal.withdraw({ card, amount: 500_000_00, dispense: 'partial', dispensed: 300_000_00 });
    assert.equal(cash.dispense, 'partial');
    assert.equal(cash.dispensed, 300_000_00);
    assert.equal(cash.reversal?.approved, true);
    const reversal = host.requests[1];
    assert.equal(reversal.fields[4], '000050000000', 'original amount');
    assert.equal(
      reversal.fields[95],
      `000030000000${'0'.repeat(30)}`,
      'actual amount dispensed, 12 digits, then the unused amounts',
    );
    assert.equal(reversal.fields[95].length, 42);
  });

  it('does not reverse a declined withdrawal whatever the dispenser would have done', async () => {
    const { host, terminal } = await atm(() => ({ answer: '51' }));
    const cash = await terminal.withdraw({ card, amount: 500_000_00, dispense: 'fault' });
    assert.equal(cash.approved, false);
    assert.equal(cash.dispense, 'not-attempted');
    assert.equal(cash.reversal, undefined);
    assert.equal(host.requests.length, 1);
  });

  it('reverses a withdrawal the host never answered', async () => {
    const actions: HostAction[] = [{ silent: true }, { answer: '00' }];
    const { host, terminal } = await atm((_r, i) => actions[i], { timeoutMs: 40 });
    const cash = await terminal.withdraw({ card, amount: 500_000_00 });
    assert.equal(cash.timedOut, true);
    assert.equal(cash.dispense, 'not-attempted');
    assert.equal(cash.reversal?.approved, true);
    assert.deepEqual(
      host.requests.map((r) => r.mti),
      ['0200', '0420'],
    );
  });

  it('refuses a partial dispense that cannot be reported, and bad dispense options', async () => {
    const raw = rawSpec();
    const messages = raw.messages as Record<string, { optional: number[] }>;
    for (const mti of ['0420', '0421']) messages[mti].optional = messages[mti].optional.filter((n) => n !== 95);
    const { host, terminal } = await atm();
    const noReplacement = await rig({ type: 'atm', spec: parseSpec(raw), config: { terminalId: 'ATM00001' } });
    await assert.rejects(
      noReplacement.terminal.withdraw({ card, amount: 500_000_00, dispense: 'partial', dispensed: 100_000_00 }),
      /does not define field 95 \(replacement amount\)/,
    );
    await assert.rejects(
      terminal.withdraw({ card, amount: 100_00, dispense: 'partial' }),
      /dispensed \(the amount that came out\) must be an integer/,
    );
    await assert.rejects(
      terminal.withdraw({ card, amount: 100_00, dispense: 'partial', dispensed: 100_00 }),
      /less than the amount asked for/,
    );
    await assert.rejects(
      terminal.withdraw({ card, amount: 100_00, dispense: 'partial', dispensed: 50.5 }),
      /integer number of minor units/,
    );
    await assert.rejects(terminal.withdraw({ card, amount: 100_00, dispensed: 50_00 }), /only for dispense: 'partial'/);
    await assert.rejects(terminal.withdraw({ card, amount: 100_00, dispense: 'jam' as never }), /dispense must be/);
    assert.equal(host.requests.length, 0);
  });
});

describe('other messages', () => {
  it('asks for a balance (processing code 31, amount 0) and signs on (0800, field 70 = 001)', async () => {
    const { host, terminal } = await rig();
    const balance = await terminal.balance({ card });
    assert.equal(balance.approved, true);
    assert.equal(balance.request.fields[3], '310000');
    assert.equal(balance.request.fields[4], '000000000000');
    const signOn = await terminal.signOn();
    assert.equal(signOn.approved, true);
    assert.equal(signOn.request.mti, '0800');
    assert.equal(signOn.answer?.mti, '0810');
    assert.equal(host.requests[1].fields[70], '001');
    assert.equal(host.requests[1].fields[41], 'EDC00001');
  });

  it("repeats a request with the same STAN and RRN as 0201, to test the host's idempotency", async () => {
    const debits = new Map<string, number>();
    const { host, terminal } = await rig({
      handler: (request) => {
        const key = `${request.fields[11]}/${request.fields[37]}`;
        const seen = debits.get(key) ?? 0;
        debits.set(key, seen + 1);
        return { answer: '00' };
      },
    });
    const sale = await terminal.purchase({ card, amount: 150_000_00 });
    const again = await terminal.repeat(sale);
    assert.equal(again.kind, 'repeat');
    assert.equal(again.request.mti, '0201');
    assert.equal(again.approved, true);
    const [first, second] = host.requests;
    assert.deepEqual({ ...second.fields }, { ...first.fields }, 'same fields, same STAN, same RRN, same time');
    assert.equal(terminal.nextStan, 2, 'a repeat uses no new STAN');
    assert.equal(
      [...debits.values()].every((n) => n === 2),
      true,
    );
  });

  it('repeats with the original MTI when the specification has no repeat MTI', async () => {
    const raw = rawSpec();
    delete (raw.messages as Record<string, unknown>)['0201'];
    const { host, terminal } = await rig({ spec: parseSpec(raw) });
    const sale = await terminal.purchase({ card, amount: 1_00 });
    await terminal.repeat(sale);
    assert.deepEqual(
      host.requests.map((r) => r.mti),
      ['0200', '0200'],
    );
  });

  it('sends a raw message exactly as given, and waits for no answer when none is documented', async () => {
    const { host, terminal } = await rig();
    const result = await terminal.send({ mti: '0800', fields: { 7: '1209030405', 11: '000777', 70: '301' } });
    assert.equal(result.kind, 'raw');
    assert.equal(result.answer?.fields[70], '301');
    assert.equal(host.requests[0].fields[11], '000777');
    const oneWay = await terminal
      .send({ mti: '0810', fields: { 7: '1209030405', 11: '000778', 39: '00', 70: '301' } })
      .catch((e: Error) => e);
    assert.ok(oneWay instanceof TerminalViolation, 'an answer MTI is not a request: the specification refuses it');
  });
});

describe('the specification holds both directions', () => {
  it('refuses a request that breaks it, naming the field and the rule, and sends nothing', async () => {
    const { host, terminal } = await rig();
    await assert.rejects(terminal.purchase({ card, amount: 100_00, fields: { 99: 'x' } }), (error: unknown) => {
      assert.ok(error instanceof TerminalViolation);
      assert.equal(error.direction, 'request');
      assert.match(error.message, /nothing was sent/);
      assert.match(error.message, /field 99 is not defined in the specification/);
      return true;
    });
    await assert.rejects(
      terminal.purchase({ card, amount: 100_00, fields: { 49: '36' } }),
      /field 49 \(currency\): expected fixed length 3 characters, got 2/,
    );
    await assert.rejects(
      terminal.purchase({ card, amount: 100_00, fields: { 54: 'x' } }),
      /field 54 \(additionalAmounts\) is not documented for MTI 0200/,
    );
    await assert.rejects(
      terminal.send({
        mti: '0200',
        fields: { 2: PAN, 3: '000000', 4: '000000000100', 7: '1209030405', 11: '000009', 41: 'EDC00001' },
      }),
      /missing required field 37 \(rrn\)/,
    );
    await assert.rejects(terminal.send({ mti: '0300', fields: {} }), /request MTI "0300" is not documented/);
    assert.equal(host.requests.length, 0);
  });

  it('fails the call when the answer breaks the specification: undocumented code, broken echo, extra field', async () => {
    const cases: Array<[HostAction, RegExp]> = [
      [{ answer: '77' }, /response code "77" is not documented for 0210/],
      [{ answer: '00', fields: { 37: '999999999999' } }, /echo field 37 \(rrn\) must equal request value/],
      [
        { answer: '00', fields: { 42: '000000000000001' } },
        /field 42 \(merchantId\) is not documented for answer MTI 0210/,
      ],
    ];
    for (const [action, pattern] of cases) {
      const { host, terminal } = await rig({ handler: () => action });
      await assert.rejects(terminal.purchase({ card, amount: 100_00 }), (error: unknown) => {
        assert.ok(error instanceof TerminalViolation, String(error));
        assert.equal(error.direction, 'answer');
        assert.match(error.message, pattern);
        assertNoSecrets(error.message, host, 'violation');
        return true;
      });
      assert.equal(host.requests.length, 1, 'a broken answer is not answered with a reversal: the call fails');
    }
  });

  it('does not take an answer with the wrong MTI for the answer: the terminal waits, times out and reverses', async () => {
    const actions: HostAction[] = [{ answer: '00', mti: '0430' }, { answer: '00' }];
    const { terminal } = await rig({ handler: (_r, i) => actions[i], config: { timeoutMs: 40 } });
    const sale = await terminal.purchase({ card, amount: 1_00 });
    assert.equal(sale.timedOut, true);
    assert.equal(sale.approved, false);
    assert.equal(sale.reversal?.approved, true);
  });

  it('fails clearly on an undecodable answer and on a host that hangs up', async () => {
    const garbage = await rig({ handler: () => ({ garbage: true }) });
    await assert.rejects(garbage.terminal.purchase({ card, amount: 1_00 }), /undecodable message/);
    const hangup = await rig({ handler: () => ({ silent: true }), config: { timeoutMs: 2000 } });
    const pending = hangup.terminal.purchase({ card, amount: 1_00 });
    setTimeout(() => void hangup.host.stop(), 30).unref();
    await assert.rejects(pending, /the host closed the connection while waiting for 0210/);
  });

  it('says it cannot reach a host that is not there', async () => {
    const { terminal } = await rig({ config: { target: '127.0.0.1:1' } });
    await assert.rejects(terminal.purchase({ card, amount: 1_00 }), /cannot reach 127\.0\.0\.1:1/);
  });

  it('loads its specification from its config and says when the environment is not up (an unresolved target)', async () => {
    const terminal = Terminal.forConfig('edc-1', config({ target: '{app.iso8583}' }), { pinKey: KEY });
    cleanups.push(() => terminal.close());
    assert.equal(terminal.spec.messages['0200'].answer, '0210');
    await assert.rejects(
      terminal.purchase({ card, amount: 1_00 }),
      /target \{app\.iso8583\} is not resolved: the environment is not up/,
    );
  });

  it('refuses a specification without a STAN', () => {
    const raw = rawSpec();
    delete (raw.fields as Record<string, unknown>)['11'];
    for (const mti of Object.values(raw.messages as Record<string, { required: number[]; optional?: number[] }>)) {
      mti.required = mti.required.filter((n) => n !== 11);
    }
    raw.echo = [37, 41];
    assert.throws(
      () => new Terminal({ name: 'x', config: config(), spec: parseSpec(raw) }),
      /must define field 11 \(STAN\)/,
    );
  });
});

describe('masking', () => {
  const everything = async () => {
    const actions: HostAction[] = [{ silent: true }, { answer: '00' }, { answer: '00' }, { answer: '77' }];
    const { host, terminal } = await rig({ handler: (_r, i) => actions[i], config: { timeoutMs: 40 } });
    const timedOut = await terminal.purchase({ card: chipCard, amount: 150_000_00 });
    const ok = await terminal.purchase({ card, amount: 150_000_00 });
    const failure = await terminal.purchase({ card, amount: 1_00 }).catch((error: Error) => error);
    return { host, terminal, results: [timedOut, ok], failure };
  };

  it('keeps card numbers, track 2, expiry and PIN blocks out of results, JSON, inspect, the transcript and errors', async () => {
    const { host, terminal, results, failure } = await everything();
    assert.ok(failure instanceof TerminalViolation);
    for (const result of results) {
      assertNoSecrets(JSON.stringify(result), host, 'JSON');
      assertNoSecrets(inspect(result, { depth: 10 }), host, 'inspect');
      assertNoSecrets(inspect(result.request, { depth: 10 }), host, 'inspect(request)');
      assertNoSecrets(JSON.stringify(result.toJSON()), host, 'toJSON');
    }
    assertNoSecrets(JSON.stringify(terminal.transcript), host, 'transcript');
    assertNoSecrets(failure.message, host, 'violation');
    assertNoSecrets(inspect(card) + JSON.stringify(card) + String(card), host, 'card');
    assert.ok(!JSON.stringify(card).includes('3012'), 'the expiry is hidden too');
    assertNoSecrets(inspect(KEY) + JSON.stringify(KEY), host, 'key');
    // ... but what is masked is still useful: the PAN keeps its first 6 and last 4, secrets show their length
    const sent = terminal.transcript.find(
      (e) => e.direction === 'sent' && e.mti === '0200' && e.fields?.[11] === '000003',
    );
    assert.equal(sent?.fields?.[2], `${PAN.slice(0, 6)}${'*'.repeat(PAN.length - 10)}${PAN.slice(-4)}`);
    assert.equal(sent?.fields?.[35], `<${card.track2.length} bytes>`);
    assert.equal(sent?.fields?.[52], '<8 bytes>');
    assert.equal(sent?.fields?.[14], '<4 bytes>');
    assert.equal(sent?.fields?.[4], '000015000000', 'the amount is not secret');
  });

  it('still reads the real values for assertions', async () => {
    const { results } = await everything();
    assert.equal(results[1].request.fields[2], PAN);
    assert.equal(results[1].request.field(35), card.track2);
    assert.equal(results[1].request.message().fields[2], PAN);
  });

  it('scrubs a card number, track 2 or PIN block that a test put into a plain field and the specification then quoted', async () => {
    const { host, terminal } = await rig();
    const sale = await terminal.purchase({ card, amount: 1_00 });
    const block = sale.request.fields[52];
    for (const [value, shown] of [
      [PAN, /9{6}\*+\d{4}/],
      [card.track2, /<track 2>/],
      [block, /<PIN block>/],
    ] as const) {
      await assert.rejects(terminal.purchase({ card, amount: 1_00, fields: { 54: value } }), (error: Error) => {
        assert.match(error.message, shown);
        assertNoSecrets(error.message, host, 'error');
        return true;
      });
    }
    // a card-length number nobody told the terminal about is masked as well
    const stranger = '4111111111111111';
    await assert.rejects(terminal.purchase({ card, amount: 1_00, fields: { 54: stranger } }), (error: Error) => {
      assert.ok(!error.message.includes(stranger), error.message);
      assert.match(error.message, /411111\*{6}1111/);
      return true;
    });
  });
});

describe('transcript', () => {
  it('lists every exchange in order, with timeouts, using the fixed clock', async () => {
    const actions: HostAction[] = [{ silent: true }, { answer: '00' }];
    const { terminal } = await rig({ handler: (_r, i) => actions[i], config: { timeoutMs: 40 } });
    await terminal.purchase({ card, amount: 150_000_00 });
    const rows = terminal.transcript.map((e) => [e.seq, e.direction, e.mti]);
    assert.deepEqual(rows, [
      [1, 'sent', '0200'],
      [2, 'timeout', '0200'],
      [3, 'sent', '0420'],
      [4, 'received', '0430'],
    ]);
    assert.equal(terminal.transcript[0].at, '2026-12-09T03:04:05.000Z');
    assert.equal(terminal.transcript[0].terminal, 'edc-1');
    assert.match(terminal.transcript[1].note ?? '', /no answer to 0200 \(STAN 000001\) within 40ms/);
  });
});

describe('result of a call', () => {
  it('is a TransactionResult whose JSON carries the attempts', async () => {
    const { terminal } = await rig();
    const sale: TransactionResult = await terminal.purchase({ card, amount: 100_00 });
    const json = sale.toJSON() as { kind: string; approved: boolean; attempts: unknown[] };
    assert.equal(json.kind, 'purchase');
    assert.equal(json.approved, true);
    assert.equal(json.attempts.length, 1);
  });
});
