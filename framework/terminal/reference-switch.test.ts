/*
 * The reference ATM switch (reference-switch.ts) and the proof that a terminal catches its two seeded bugs, in the
 * style of example-remit's prove-bugs script: the same checks run against the clean switch (all must pass) and against
 * each bug (exactly the expected checks must fail, with the reason the check writes itself).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { parseSpec } from '../iso8583/spec.ts';
import { defineCard, inventedPan } from './cards.ts';
import { PinKey } from './pin-block.ts';
import { ReferenceSwitch, type SwitchBugs } from './reference-switch.ts';
import { Terminal } from './terminal.ts';

const specPath = fileURLToPath(new URL('./testdata/acquirer.iso8583.yaml', import.meta.url));
const SPEC = parseSpec(parse(readFileSync(specPath, 'utf8')), specPath);
const KEY = PinKey.fromHex('0123456789ABCDEFFEDCBA9876543210');
const PAN = inventedPan('3000003');
const PIN = '482916';
const card = defineCard({ pan: PAN, expiry: '3012', serviceCode: '201', pin: PIN });
const OPENING = 2_000_000_00; // IDR 2,000,000.00 in minor units

interface Rig {
  sw: ReferenceSwitch;
  atm: Terminal;
}

async function rig(bugs: SwitchBugs): Promise<Rig> {
  const sw = await ReferenceSwitch.start(SPEC, KEY, bugs);
  sw.open(PAN, { pin: PIN, balance: OPENING });
  const atm = new Terminal({
    name: 'atm-1',
    config: {
      spec: specPath,
      target: sw.target,
      type: 'atm',
      terminalId: 'ATM00001',
      timeoutMs: 500,
      reversalRetries: 1,
      currency: '360',
      utcOffsetMinutes: 0,
      startStan: 1,
    },
    spec: SPEC,
    clock: () => new Date('2026-12-09T03:04:05Z'),
    pinKey: KEY,
  });
  return { sw, atm };
}

/** The checks. Each throws with its own message when the switch is wrong, which is what a gate would report. */
const CHECKS: Record<string, (r: Rig) => Promise<void>> = {
  'ATM-WITHDRAW-OK': async ({ sw, atm }) => {
    const cash = await atm.withdraw({ card, amount: 500_000_00 });
    assert.equal(cash.approved, true);
    assert.equal(sw.balanceOf(PAN), OPENING - 500_000_00, 'a withdrawal debits the account once');
  },
  'ATM-DISPENSE-FAULT-CREDITED': async ({ sw, atm }) => {
    const cash = await atm.withdraw({ card, amount: 500_000_00, dispense: 'fault' });
    assert.equal(cash.reversal?.approved, true, 'the switch accepts the reversal');
    assert.equal(sw.balanceOf(PAN), OPENING, 'the cash did not come out, so the account must be whole again');
  },
  'ATM-PARTIAL-DISPENSE-CREDITED': async ({ sw, atm }) => {
    await atm.withdraw({ card, amount: 500_000_00, dispense: 'partial', dispensed: 300_000_00 });
    assert.equal(sw.balanceOf(PAN), OPENING - 300_000_00, 'only the cash that came out is debited');
  },
  'ATM-REPEAT-DEBITED-ONCE': async ({ sw, atm }) => {
    const cash = await atm.withdraw({ card, amount: 500_000_00 });
    const again = await atm.repeat(cash);
    assert.equal(again.request.mti, '0201');
    assert.equal(again.approved, true);
    assert.equal(sw.balanceOf(PAN), OPENING - 500_000_00, 'a repeat of the same request must not debit again');
  },
  'ATM-SAME-STAN-DEBITED-ONCE': async ({ sw, atm }) => {
    await atm.withdraw({ card, amount: 500_000_00 });
    atm.setNextStan(1); // the terminal restarts (power cut) and reuses a STAN
    await atm.withdraw({ card, amount: 500_000_00 });
    assert.equal(
      sw.balanceOf(PAN),
      OPENING - 500_000_00,
      'a second request with the same STAN is the same transaction',
    );
  },
  'ATM-REVERSAL-TWICE-CREDITED-ONCE': async ({ sw, atm }) => {
    const cash = await atm.withdraw({ card, amount: 500_000_00, dispense: 'fault' });
    await atm.reversal(cash.request); // the operator reverses again; the first was already applied
    assert.equal(sw.balanceOf(PAN), OPENING, 'a reversal gives the money back once');
  },
  'ATM-WRONG-PIN': async ({ sw, atm }) => {
    const cash = await atm.withdraw({ card, amount: 100_00, pin: '000000' });
    assert.equal(cash.responseCode, '55');
    assert.equal(sw.balanceOf(PAN), OPENING, 'a refused withdrawal debits nothing');
  },
  'ATM-INSUFFICIENT-FUNDS': async ({ sw, atm }) => {
    const cash = await atm.withdraw({ card, amount: OPENING + 1 });
    assert.equal(cash.responseCode, '51');
    assert.equal(sw.balanceOf(PAN), OPENING);
  },
  'ATM-BALANCE': async ({ atm }) => {
    const answer = (await atm.balance({ card })).answer;
    assert.equal(answer?.fields[54], `0001360C${String(OPENING).padStart(12, '0')}`);
  },
};

/** Runs every check on a fresh switch; returns check id -> the failure's first line (undefined when it passed). */
async function run(bugs: SwitchBugs): Promise<Record<string, string | undefined>> {
  const out: Record<string, string | undefined> = {};
  for (const [id, check] of Object.entries(CHECKS)) {
    const r = await rig(bugs);
    try {
      await check(r);
      out[id] = undefined;
    } catch (error) {
      out[id] = (error as Error).message.split('\n')[0];
    } finally {
      await r.atm.close();
      await r.sw.stop();
    }
  }
  return out;
}

const failing = (results: Record<string, string | undefined>): string[] =>
  Object.entries(results)
    .filter(([, message]) => message !== undefined)
    .map(([id]) => id);

describe('the reference ATM switch and the terminal that catches its bugs', () => {
  it('passes every check when it is clean', async () => {
    assert.deepEqual(failing(await run({})), []);
  });

  it('bug 1, no reversal handling: a dispense fault leaves the account debited', async () => {
    const results = await run({ noReversal: true });
    assert.deepEqual(failing(results), [
      'ATM-DISPENSE-FAULT-CREDITED',
      'ATM-PARTIAL-DISPENSE-CREDITED',
      'ATM-REVERSAL-TWICE-CREDITED-ONCE',
    ]);
    assert.match(
      results['ATM-DISPENSE-FAULT-CREDITED'] ?? '',
      /the cash did not come out, so the account must be whole again/,
    );
  });

  it('bug 2, a duplicate is debited twice: a repeat and a reused STAN both take the money again', async () => {
    const results = await run({ duplicateDebits: true });
    assert.deepEqual(failing(results), ['ATM-REPEAT-DEBITED-ONCE', 'ATM-SAME-STAN-DEBITED-ONCE']);
  });

  it('every check names its own reason when it fails (not a generic error)', async () => {
    const messages = await run({ noReversal: true, duplicateDebits: true });
    for (const message of Object.values(messages))
      if (message !== undefined) assert.doesNotMatch(message, /ECONN|timed out|closed/);
  });
});
