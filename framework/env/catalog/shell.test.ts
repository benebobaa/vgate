import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { CONTAINER_ADDRESS, shQuote } from './shell.ts';

const sh = (script: string): string => execFileSync('sh', ['-c', script], { encoding: 'utf8' });

describe('shell helpers for the database kinds', () => {
  it('shQuote makes any string one literal shell word', () => {
    for (const value of ['plain', "it's", 'with "double" and $(id) and `tick`', 'a b; touch pwned', '', '\\n \\\\ *']) {
      assert.equal(sh(`printf %s ${shQuote(value)}`), value);
    }
  });

  it('CONTAINER_ADDRESS keeps the first address when hostname -i lists several', () => {
    assert.equal(sh(`hostname() { echo "172.17.0.2 fd00::2"; }; ${CONTAINER_ADDRESS} printf %s "$H"`), '172.17.0.2');
    assert.equal(sh(`hostname() { echo "172.17.0.2"; }; ${CONTAINER_ADDRESS} printf %s "$H"`), '172.17.0.2');
  });
});
