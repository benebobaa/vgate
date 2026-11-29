import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canonicalJson } from './signing.ts';

describe('canonicalJson', () => {
  it('orders keys by code unit, whatever the locale', () => {
    // Under cs_CZ, localeCompare puts "ch" after "h" and treats "sch"/"sha" differently; code-unit order never moves.
    assert.equal(
      canonicalJson({ sha256: 1, schema: 2, Zeta: 3, alpha: 4, chata: 5, hrad: 6 }),
      '{"Zeta":3,"alpha":4,"chata":5,"hrad":6,"schema":2,"sha256":1}',
    );
  });
});
