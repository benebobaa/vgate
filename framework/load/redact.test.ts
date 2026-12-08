import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { luhn, redact } from './redact.ts';

describe('redact', () => {
  it('cuts out a credential, its URL-encoded form and the value after a scheme', () => {
    const out = redact('Authorization: Bearer abc123xyz!! and ?t=abc123xyz%21%21', ['Bearer abc123xyz!!']);
    assert.ok(!out.includes('abc123xyz'), out);
    assert.match(out, /\[redacted\]/);
  });
  it('leaves a short value alone: it would wreck the log', () => {
    assert.equal(redact('id 12 of 12', ['12']), 'id 12 of 12');
  });
  it('replaces a card number that passes Luhn, with or without separators, and keeps other numbers', () => {
    assert.ok(luhn('4242424242424242'));
    assert.ok(!luhn('4242424242424241'));
    assert.equal(redact('card 4242424242424242 paid'), 'card [card] paid');
    assert.equal(redact('card 4242 4242 4242 4242 paid'), 'card [card] paid');
    assert.equal(redact('card 4242-4242-4242-4242 paid'), 'card [card] paid');
    assert.equal(redact('order 1234567890123456 placed'), 'order 1234567890123456 placed');
    assert.equal(redact('took 1700000000000 ms'), 'took 1700000000000 ms');
  });
  it('cuts the longer secret first when one contains another', () => {
    assert.equal(redact('k=secret-token-long', ['secret-token-long', 'secret-token']), 'k=[redacted]');
  });
});
