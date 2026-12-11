import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cpuMillicores, memoryBytes, parseQuantity } from './quantity.ts';

describe('Kubernetes quantities', () => {
  it('reads memory as exact whole bytes', () => {
    const cases: Array<[string, number]> = [
      ['128974848', 128974848],
      ['129e6', 129_000_000],
      ['129M', 129_000_000],
      ['123Mi', 128_974_848],
      ['512Mi', 536_870_912],
      ['1Gi', 1_073_741_824],
      ['1G', 1_000_000_000],
      ['1.5Gi', 1_610_612_736],
      ['.5Gi', 536_870_912],
      ['1Ki', 1024],
      ['1k', 1000],
      ['2Ti', 2 * 1024 ** 4],
      ['1E3', 1000],
      ['1e3', 1000],
      ['5.', 5],
      ['+64Mi', 67_108_864],
      ['0', 0],
      // a fraction of a byte rounds up, as the server's Value() does
      ['500m', 1],
      ['1.0000001', 2],
    ];
    for (const [text, bytes] of cases) assert.equal(memoryBytes(text), bytes, text);
  });

  it('reads CPU as exact whole millicores', () => {
    const cases: Array<[string, number]> = [
      ['500m', 500],
      ['1.5', 1500],
      ['0.1', 100],
      ['2', 2000],
      ['250m', 250],
      ['1', 1000],
      ['0.0005', 1],
      ['100u', 1],
      ['1n', 1],
      ['2.5e0', 2500],
      ['4e-1', 400],
      ['0', 0],
    ];
    for (const [text, milli] of cases) assert.equal(cpuMillicores(text), milli, text);
  });

  it('uses no floating point: 0.1 + a value that floats would round wrongly stays exact', () => {
    // 0.1 and 0.7 are not representable as doubles; the exact fraction gives the exact millicores.
    assert.equal(cpuMillicores('0.7'), 700);
    assert.equal(cpuMillicores('1.001'), 1001);
    assert.deepEqual(parseQuantity('0.7'), { num: 7n, den: 10n });
    assert.equal(memoryBytes('1.1Gi'), 1_181_116_007); // 1.1 * 2^30 = 1181116006.4, rounded up
  });

  it('refuses what is not a quantity, naming it', () => {
    const invalid = [
      '',
      ' ',
      'abc',
      '1 Gi',
      '1gi',
      '1Mb',
      '1K',
      '-1',
      '-1Gi',
      '--1',
      '1.2.3',
      '1Ki5',
      '1e',
      'e3',
      'Mi',
      '1ei',
      '1Gi ',
      '0x10',
      '1_000',
      '1,5',
    ];
    for (const text of invalid)
      assert.throws(() => parseQuantity(text), /is not a Kubernetes quantity/, JSON.stringify(text));
    assert.throws(() => parseQuantity(undefined as unknown as string), /a quantity is text/);
    assert.throws(() => parseQuantity('1e99'), /exponent is out of range/);
    assert.throws(() => parseQuantity('1e-99'), /exponent is out of range/);
  });

  it('refuses a value too large to compare exactly', () => {
    assert.throws(() => memoryBytes('1E'), /too large/);
    assert.throws(() => memoryBytes('9Ei'), /too large/);
    assert.throws(() => cpuMillicores('9E'), /too large/);
  });
});
