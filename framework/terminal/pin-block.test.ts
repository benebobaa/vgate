import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { describe, it } from 'node:test';
import { Buffer } from 'node:buffer';
import {
  clearPinBlock0,
  decryptPinBlock0,
  encryptPinBlock0,
  panField,
  PinBlockError,
  PinKey,
  pinFromClearBlock0,
  tdesEncrypt,
} from './pin-block.ts';

/*
 * Vectors and where they come from.
 *
 * TDES (the cipher under the PIN block), published:
 *  - NIST SP 800-67 Rev. 1, Appendix B (sample TDEA ECB encryption): keys 0123456789ABCDEF, 23456789ABCDEF01,
 *    456789ABCDEF0123, plaintext "The qufck brown fox jump" -> A826FD8CE53B855F CCE21C8112256FE6 68D5C05DD9B6B900.
 *  - The DES worked example of FIPS 46-3 / J. Orlin Grabisch, "The DES Algorithm Illustrated": key 133457799BBCDFF1,
 *    plaintext 0123456789ABCDEF -> 85E813540F0AB405. TDES with K1 = K2 = K3 is single DES, so the same vector holds.
 *
 * ISO 9564-1 format 0 (the clear block), by the standard's construction rules (PIN field 0 N P.. F.., PAN field 0000 and
 * the 12 rightmost PAN digits without the check digit, XOR). The first vector (PIN 1234, PAN 4000001234562000, clear
 * block 041234FEDCBA9DFF) is the worked example commonly quoted from public descriptions of ISO 9564 (for instance the
 * Wikipedia article "ISO 9564"); it was written down from those descriptions, not re-fetched or checked against the
 * paywalled standard (this lane had no network). The others were derived by hand from the same rules and checked
 * against a second implementation (a Python XOR of the two fields).
 *
 * Encrypted PIN blocks: the expected values were computed with the OpenSSL command line, a different implementation
 * from the one under test: echo <clear block> | xxd -r -p | openssl enc -des-ede -K <key> -nopad | xxd -p
 */

const hex = (value: Buffer): string => value.toString('hex').toUpperCase();

describe('TDES under the PIN key (published vectors)', () => {
  it('matches NIST SP 800-67 Appendix B (3-key TDEA, ECB)', () => {
    const key = PinKey.fromHex('0123456789ABCDEF23456789ABCDEF01456789ABCDEF0123');
    const out = tdesEncrypt(key, Buffer.from('The qufck brown fox jump', 'latin1'));
    assert.equal(hex(out), 'A826FD8CE53B855FCCE21C8112256FE668D5C05DD9B6B900');
  });

  it('matches the FIPS 46-3 DES example when all three keys are equal', () => {
    const des = '133457799BBCDFF1';
    for (const key of [des + des, des + des + des]) {
      assert.equal(hex(tdesEncrypt(PinKey.fromHex(key), Buffer.from('0123456789ABCDEF', 'hex'))), '85E813540F0AB405');
    }
  });
});

describe('ISO 9564 format 0', () => {
  it('builds the PAN field from the 12 rightmost digits without the check digit', () => {
    assert.equal(hex(panField('4000001234562000')), '0000000123456200');
    assert.equal(hex(panField('5432101234567891')), '0000210123456789');
    assert.equal(hex(panField('371449635398431')), '0000144963539843'); // 15-digit PAN
  });

  it('builds the clear block (PIN field XOR PAN field)', () => {
    assert.equal(hex(clearPinBlock0('1234', '4000001234562000')), '041234FEDCBA9DFF'); // ISO 9564 worked example
    assert.equal(hex(clearPinBlock0('123456', '5432101234567891')), '06121557DCBA9876');
    assert.equal(hex(clearPinBlock0('9876', '4111111111111111')), '049867EEEEEEEEEE');
    assert.equal(hex(clearPinBlock0('000000', '371449635398431')), '060014499CAC67BC');
  });

  it('encrypts the clear block under a 2-key and a 3-key zone PIN key', () => {
    const two = PinKey.fromHex('0123456789ABCDEFFEDCBA9876543210');
    const three = PinKey.fromHex('0123456789ABCDEFFEDCBA98765432100123456789ABCDEF'); // K1 K2 K1: the same key
    assert.equal(encryptPinBlock0('1234', '4000001234562000', two), '778C455FFCBD80FD'); // OpenSSL des-ede
    assert.equal(encryptPinBlock0('1234', '4000001234562000', three), '778C455FFCBD80FD'); // OpenSSL des-ede3
  });

  it('round-trips: a host decrypts the PIN it was sent, and a wrong key gives no PIN', () => {
    const key = PinKey.fromHex('0123456789ABCDEFFEDCBA9876543210');
    const block = encryptPinBlock0('482916', '5432101234567891', key);
    assert.equal(decryptPinBlock0(block, '5432101234567891', key), '482916');
    assert.throws(
      () => decryptPinBlock0(block, '5432101234567891', PinKey.fromHex('11111111111111112222222222222222')),
      PinBlockError,
    );
    // a different PAN is a different block: decrypting with another PAN does not yield the PIN
    assert.throws(() => decryptPinBlock0(block, '4111111111111111', key), PinBlockError);
  });

  it('parses a clear block and refuses what is not format 0, naming the problem but never the PIN', () => {
    const ok = clearPinBlock0('1234', '4000001234562000');
    assert.equal(pinFromClearBlock0(ok, '4000001234562000'), '1234');
    const wrongFormat = Buffer.from(ok);
    wrongFormat[0] ^= 0x30; // format nibble 3
    assert.throws(() => pinFromClearBlock0(wrongFormat, '4000001234562000'), /format nibble 3/);
    const shortPin = Buffer.from(ok);
    shortPin[0] = 0x03 ^ panField('4000001234562000')[0];
    assert.throws(() => pinFromClearBlock0(shortPin, '4000001234562000'), /length nibble 3/);
    const badFill = Buffer.from(ok);
    badFill[7] ^= 0x01;
    assert.throws(() => pinFromClearBlock0(badFill, '4000001234562000'), /fill nibbles/);
    for (const bad of [wrongFormat, shortPin, badFill]) {
      try {
        pinFromClearBlock0(bad, '4000001234562000');
      } catch (error) {
        assert.ok(!(error as Error).message.includes('1234'), (error as Error).message);
      }
    }
    assert.throws(() => pinFromClearBlock0(Buffer.alloc(7), '4000001234562000'), /8 bytes/);
  });

  it('refuses a malformed PIN, PAN or key without echoing it', () => {
    assert.throws(() => clearPinBlock0('123', '4000001234562000'), /PIN must be 4 to 12 digits/);
    assert.throws(() => clearPinBlock0('12345678901234', '4000001234562000'), /PIN must be 4 to 12 digits/);
    assert.throws(() => clearPinBlock0('12a4', '4000001234562000'), /PIN must be 4 to 12 digits/);
    assert.throws(() => clearPinBlock0('1234', '40000'), /PAN must be 13 to 19 digits/);
    assert.throws(() => PinKey.fromHex('0123'), /16 or 24 bytes.*got 2/);
    assert.throws(() => PinKey.fromHex('zz'), /hex text/);
    assert.throws(
      () => decryptPinBlock0('12', '4000001234562000', PinKey.fromHex('0123456789ABCDEFFEDCBA9876543210')),
      /16 hex characters/,
    );
  });

  it('never prints the key', () => {
    const key = PinKey.fromHex('0123456789ABCDEFFEDCBA9876543210');
    for (const shown of [JSON.stringify({ key }), inspect(key), String(key)]) {
      assert.ok(!/0123456789ABCDEF/i.test(shown), shown);
      assert.match(shown, /PinKey: 16 bytes/);
    }
  });
});
