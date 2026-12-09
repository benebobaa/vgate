import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkTarget, parseTerminals, splitTarget } from './config.ts';

const dir = '/repo/services/switch';
const edc = {
  spec: 'contracts/acquirer.iso8583.yaml',
  target: '{app.iso8583}',
  type: 'pos',
  terminalId: 'EDC00001',
  merchantId: '000000000000001',
};

describe('parseTerminals', () => {
  it('parses a terminal, resolves its specification against the service and fills the defaults', () => {
    const { 'edc-1': t } = parseTerminals({ 'edc-1': edc }, dir);
    assert.deepEqual(t, {
      spec: '/repo/services/switch/contracts/acquirer.iso8583.yaml',
      target: '{app.iso8583}',
      type: 'pos',
      terminalId: 'EDC00001',
      merchantId: '000000000000001',
      timeoutMs: 30000,
      reversalRetries: 3,
      currency: '360',
      utcOffsetMinutes: 0,
      startStan: 1,
    });
  });

  it('is empty without a block and takes an atm without a merchant', () => {
    assert.deepEqual(parseTerminals(undefined, dir), {});
    const { atm } = parseTerminals(
      {
        atm: {
          ...edc,
          type: 'atm',
          merchantId: undefined,
          target: '127.0.0.1:8583',
          timeoutMs: 5000,
          reversalRetries: 0,
        },
      },
      dir,
    );
    assert.equal(atm.merchantId, undefined);
    assert.equal(atm.timeoutMs, 5000);
    assert.equal(atm.reversalRetries, 0);
  });

  it('refuses what is wrong, naming the key', () => {
    const bad = (over: Record<string, unknown>, pattern: RegExp, name = 'edc-1') =>
      assert.throws(() => parseTerminals({ [name]: { ...edc, ...over } }, dir), pattern);
    bad({ type: 'kiosk' }, /terminals\.edc-1\.type must be pos or atm/);
    bad({ type: undefined }, /type must be pos or atm/);
    bad({ spec: undefined }, /spec is required/);
    bad({ target: undefined }, /target is required/);
    bad({ target: 'nohost' }, /target must be host:port/);
    bad({ target: 'host:99999' }, /target must be host:port/);
    bad({ terminalId: '' }, /terminalId is required/);
    bad({ terminalId: 'X'.repeat(17) }, /terminalId must be 1 to 16 printable/);
    bad({ merchantId: undefined }, /merchantId is required for a pos terminal/);
    bad({ merchantId: 'M'.repeat(16) }, /merchantId must be 1 to 15/);
    bad({ timeoutMs: 0 }, /timeoutMs must be an integer from 1 to 600000/);
    bad({ timeoutMs: '30000' }, /timeoutMs must be an integer/);
    bad({ timeoutMs: 1.5 }, /timeoutMs must be an integer/);
    bad({ reversalRetries: -1 }, /reversalRetries must be an integer from 0 to 10/);
    bad({ currency: 360 }, /currency must be a 3-digit ISO 4217 code written as text/);
    bad({ startStan: 0 }, /startStan must be an integer from 1 to 999999/);
    bad({ utcOffsetMinutes: 900 }, /utcOffsetMinutes/);
    bad({ pin: '1234' }, /unknown key\(s\) pin/);
    bad({}, /a terminal name is a lower-case label/, 'EDC 1');
    assert.throws(() => parseTerminals([edc], dir), /must be a map of name -> terminal/);
    assert.throws(() => parseTerminals({ a: 'x' }, dir), /must be a map/);
  });

  it('checks and splits targets', () => {
    checkTarget('{app.iso8583}', 'x');
    checkTarget('localhost:8583', 'x');
    checkTarget('[::1]:8583', 'x');
    assert.deepEqual(splitTarget('127.0.0.1:41003'), { host: '127.0.0.1', port: 41003 });
    assert.deepEqual(splitTarget('[::1]:8583'), { host: '::1', port: 8583 });
    assert.throws(() => splitTarget('http://x:1'), /is not host:port/);
  });
});
