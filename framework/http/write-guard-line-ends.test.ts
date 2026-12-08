import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isReadOnlyCql } from '../deps/cassandra.ts';
import { isReadOnlyTSql } from '../deps/mssql.ts';
import { isReadOnlyOracleSql } from '../deps/oracle.ts';
import { isReadOnlySql } from './write-guard.ts';

describe('a bare \\r ends a line comment in every read-only check', () => {
  it('MySQL / MariaDB (`--` and `#`)', () => {
    assert.equal(isReadOnlySql('SELECT 1 -- \r; DELETE FROM t'), false);
    assert.equal(isReadOnlySql('SELECT 1 # note\r; DELETE FROM t'), false);
    assert.equal(isReadOnlySql('SELECT 1 -- \r; DELETE FROM t /*\nSELECT */'), false);
    assert.equal(isReadOnlySql('SELECT 1 -- note\rFROM t'), true);
    assert.equal(isReadOnlySql('SELECT 1 # note\r\nFROM t'), true);
  });

  it('T-SQL, CQL and Oracle use the same line end', () => {
    assert.equal(isReadOnlyTSql('SELECT 1 --\rDELETE FROM t'), false);
    assert.equal(isReadOnlyCql('--\rDELETE FROM shop.orders WHERE id = 1 /*\nSELECT */'), false);
    assert.equal(isReadOnlyCql('//\rTRUNCATE shop.orders /*\nSELECT */'), false);
    assert.equal(isReadOnlyOracleSql('SELECT 1 FROM dual --\r; DELETE FROM t'), false);
  });
});
