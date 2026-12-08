import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ADAPTERS, asText, wrapQuery } from './adapters.ts';

describe('adapters (no database)', () => {
  it('wraps a query as a subquery limited to one row more than reported, safe against a trailing comment', () => {
    const sql = wrapQuery('SELECT 1 -- note', 20);
    assert.equal(sql, 'SELECT * FROM (\nSELECT 1 -- note\n) AS vgate_violations LIMIT 21');
  });

  it('turns every kind of value into text without a JavaScript number or a shifted date', () => {
    assert.equal(asText(null), null);
    assert.equal(asText(undefined), null);
    assert.equal(asText('9007199254740993'), '9007199254740993');
    assert.equal(asText(12n), '12');
    assert.equal(asText(true), 'true');
    assert.equal(asText(new Date('2026-12-07T23:59:59.999Z')), '2026-12-07T23:59:59.999Z');
    assert.equal(asText(Buffer.from('abc')), '<3 bytes>');
    assert.equal(asText({ a: 1 }), '{"a":1}');
  });

  it('has an adapter for postgres and mysql, the kinds that can be named today', () => {
    assert.deepEqual(Object.keys(ADAPTERS).sort(), ['mysql', 'postgres']);
  });

  it('reads a connection that cannot be made as an error, not as an empty result', async () => {
    await assert.rejects(
      ADAPTERS.postgres('postgres://x:y@127.0.0.1:1/z').violations('SELECT 1', { limit: 20, timeoutMs: 1000 }),
    );
    await assert.rejects(
      ADAPTERS.mysql('mysql://x:y@127.0.0.1:1/z').violations('SELECT 1', { limit: 20, timeoutMs: 1000 }),
    );
  });
});
