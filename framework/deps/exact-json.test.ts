import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertMatchValue,
  jsonNumber,
  JsonNumber,
  jsonOrText,
  matchValueEquals,
  parseExactJson,
} from './exact-json.ts';

describe('parseExactJson', () => {
  it('keeps safe integers as numbers and returns big integers, decimals and exponents as JsonNumber with the written text', () => {
    assert.deepEqual(parseExactJson('{"n":42,"neg":-7,"zero":0}'), { n: 42, neg: -7, zero: 0 });
    assert.deepEqual(parseExactJson('{"id":12345678901234567890,"amount":125000.50,"e":1e21,"neg":-0.10}'), {
      id: new JsonNumber('12345678901234567890'),
      amount: new JsonNumber('125000.50'),
      e: new JsonNumber('1e21'),
      neg: new JsonNumber('-0.10'),
    });
    assert.deepEqual(parseExactJson('[9007199254740991,9007199254740992]'), [
      9007199254740991,
      new JsonNumber('9007199254740992'),
    ]);
    assert.deepEqual(parseExactJson('10.5'), new JsonNumber('10.5'));
  });

  it('keeps a number and a string that look alike apart', () => {
    const parsed = parseExactJson('{"n":12345678901234567890,"s":"12345678901234567890"}') as Record<string, unknown>;
    assert.ok(parsed.n instanceof JsonNumber);
    assert.equal(typeof parsed.s, 'string');
    assert.equal(matchValueEquals(parsed.n, jsonNumber('12345678901234567890')), true);
    assert.equal(matchValueEquals(parsed.s, jsonNumber('12345678901234567890')), false);
    assert.equal(matchValueEquals(parsed.n, '12345678901234567890'), false);
    assert.equal(matchValueEquals(parsed.s, '12345678901234567890'), true);
    assert.equal(matchValueEquals(7, jsonNumber('7')), true);
    assert.equal(matchValueEquals(new JsonNumber('1.50'), jsonNumber('1.5')), false);
  });

  it('a string that merely starts like the internal marker stays a string', () => {
    assert.deepEqual(parseExactJson('{"a":"\\u0000vgate-number:abc:10.5"}'), { a: '\u0000vgate-number:abc:10.5' });
  });

  it('assertMatchValue accepts primitives and jsonNumber, refuses unsafe JS numbers and objects', () => {
    for (const ok of ['x', true, null, 7, -3, jsonNumber('10.5')]) assertMatchValue('t', 'k', ok);
    assert.throws(() => assertMatchValue('t', 'k', 10.5), /t match\.k is the number 10\.5.*jsonNumber\("10\.5"\)/);
    assert.throws(() => assertMatchValue('t', 'k', 2 ** 60), /not a safe integer/);
    assert.throws(() => assertMatchValue('t', 'k', Number.POSITIVE_INFINITY), /not a safe integer/);
    assert.throws(() => assertMatchValue('t', 'k', { a: 1 }), /must be a string, number, boolean/);
  });

  it('leaves numbers inside strings alone, including escaped quotes before them', () => {
    assert.deepEqual(parseExactJson('{"a":"x 12345678901234567890 \\" 1.50","b":"1.50"}'), {
      a: 'x 12345678901234567890 " 1.50',
      b: '1.50',
    });
  });

  it('still refuses what is not JSON: leading zeros, a bare minus, trailing text', () => {
    assert.throws(() => parseExactJson('{"a":007}'), SyntaxError);
    assert.throws(() => parseExactJson('{"a":01.5}'), SyntaxError);
    assert.throws(() => parseExactJson('{"a":-}'), SyntaxError);
    assert.throws(() => parseExactJson('{"a":1} x'), SyntaxError);
  });

  it('jsonOrText falls back to the text for a non-JSON payload', () => {
    assert.equal(jsonOrText('hello world'), 'hello world');
    assert.equal(jsonOrText('12abc'), '12abc');
    assert.deepEqual(jsonOrText('{"ok":true}'), { ok: true });
  });
});
