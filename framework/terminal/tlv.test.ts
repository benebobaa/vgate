import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Buffer } from 'node:buffer';
import { buildTlv, buildTlvHex, describeTlv, emvTagName, findTlv, parseTlv, TlvError } from './tlv.ts';

/*
 * Where the expectations come from:
 *  - Length forms: ITU-T X.690 (08/2015) 8.1.3 (short form below 128, long form 0x81/0x82 for longer values) and
 *    EMV Book 3, Annex B2 ("Length"), which allows exactly those.
 *  - Tag forms: X.690 8.1.2 and EMV Book 3 Annex B1: a first byte with its low 5 bits set continues in the next byte
 *    (9F02, 5F2A, BF0C); bit 6 of the first byte marks a constructed object (6F, A5, BF0C).
 *  - The file control information of the payment systems directory, as written in EMV Book 1 section 11.3.4 and
 *    ISO/IEC 7816-4: DF name `1PAY.SYS.DDF01` (tag 84) inside the FCI template 6F, with the proprietary template A5
 *    holding SFI 88, language preference 5F2D and issuer code table index 9F11.
 *  - Data element lengths: EMV Book 3, Annex A (9F02 and 9F03 are 6 bytes, 9F1A and 5F2A 2, 95 5, 9A 3, 9C 1, 9F37 4,
 *    82 and 9F36 2, 9F26 8, 9F27 1).
 */

const bytes = (hex: string) => Buffer.from(hex, 'hex');

describe('BER-TLV build', () => {
  it('encodes the EMV tags of a sale as in field 55', () => {
    const hex = buildTlvHex([
      { tag: '9F02', value: '000000015000' },
      { tag: '9F03', value: '000000000000' },
      { tag: '9F1A', value: '0360' },
      { tag: '95', value: '0000000000' },
      { tag: '5F2A', value: '0360' },
      { tag: '9A', value: '261209' },
      { tag: '9C', value: '00' },
      { tag: '9F37', value: '1A2B3C4D' },
    ]);
    assert.equal(
      hex,
      '9F0206000000015000' +
        '9F0306000000000000' +
        '9F1A020360' +
        '95050000000000' +
        '5F2A020360' +
        '9A03261209' +
        '9C0100' +
        '9F37041A2B3C4D',
    );
  });

  it('encodes the payment systems directory FCI (constructed tags, nested)', () => {
    const fci = buildTlv([
      {
        tag: '6F',
        value: [
          { tag: '84', value: Buffer.from('1PAY.SYS.DDF01', 'latin1') },
          {
            tag: 'A5',
            value: [
              { tag: '88', value: '01' },
              { tag: '5F2D', value: '656E' },
              { tag: '9F11', value: '01' },
            ],
          },
        ],
      },
    ]);
    assert.equal(fci.toString('hex').toUpperCase(), '6F1E840E315041592E5359532E4444463031A50C8801015F2D02656E9F110101');
  });

  it('uses the short form up to 127 bytes and 0x81 / 0x82 beyond (X.690 8.1.3)', () => {
    const value = (n: number) => Buffer.alloc(n, 0xab);
    assert.deepEqual([...buildTlv([{ tag: '9F7F', value: value(127) }]).subarray(0, 3)], [0x9f, 0x7f, 0x7f]);
    assert.deepEqual([...buildTlv([{ tag: '9F7F', value: value(128) }]).subarray(0, 4)], [0x9f, 0x7f, 0x81, 0x80]);
    assert.deepEqual([...buildTlv([{ tag: '9F7F', value: value(255) }]).subarray(0, 4)], [0x9f, 0x7f, 0x81, 0xff]);
    assert.deepEqual(
      [...buildTlv([{ tag: '9F7F', value: value(256) }]).subarray(0, 5)],
      [0x9f, 0x7f, 0x82, 0x01, 0x00],
    );
  });

  it('names the common EMV tags', () => {
    const names = {
      '9F02': 'amountAuthorised',
      '9F03': 'amountOther',
      '9F1A': 'terminalCountryCode',
      '95': 'terminalVerificationResults',
      '5F2A': 'transactionCurrencyCode',
      '9A': 'transactionDate',
      '9C': 'transactionType',
      '9F37': 'unpredictableNumber',
      '82': 'applicationInterchangeProfile',
      '9F36': 'applicationTransactionCounter',
      '9F10': 'issuerApplicationData',
      '9F26': 'applicationCryptogram',
      '9F27': 'cryptogramInformationData',
      '84': 'dedicatedFileName',
      '4F': 'applicationIdentifier',
    };
    for (const [tag, name] of Object.entries(names)) assert.equal(emvTagName(tag), name, tag);
    assert.equal(emvTagName('9f02'), 'amountAuthorised');
    assert.equal(emvTagName('DF99'), undefined);
  });

  it('refuses what cannot be a tag or a value, precisely', () => {
    assert.throws(() => buildTlv([{ tag: '9F', value: '00' }]), /continues in the next byte but there is none/);
    assert.throws(() => buildTlv([{ tag: '9F8000', value: '00' }]), /leading zero/);
    assert.throws(() => buildTlv([{ tag: '9F8181818100', value: '00' }]), /1 to 4 bytes/);
    assert.throws(() => buildTlv([{ tag: 'ZZ', value: '00' }]), /1 to 4 bytes of hex/);
    assert.throws(() => buildTlv([{ tag: '00', value: '00' }]), /padding byte/);
    assert.throws(() => buildTlv([{ tag: '9F02', value: '0000' }]), /9F02 \(amountAuthorised\) is 6 byte\(s\), got 2/);
    assert.throws(() => buildTlv([{ tag: '9F02', value: '12G' }]), /hex text of whole bytes/);
    assert.throws(() => buildTlv([{ tag: '9F02', value: [{ tag: '84', value: '00' }] }]), /primitive/);
    assert.throws(() => buildTlv([{ tag: '6F', value: '00' }]), /constructed/);
  });
});

describe('BER-TLV parse', () => {
  it('round-trips a field 55 and finds tags by name', () => {
    const items = [
      { tag: '9F02', value: '000000015000' },
      { tag: '9F26', value: 'A1B2C3D4E5F60718' },
      { tag: '82', value: '1980' },
      { tag: '9F10', value: '0110A00003220000' },
      { tag: '9F36', value: '0001' },
    ];
    const parsed = parseTlv(buildTlv(items));
    assert.deepEqual(
      parsed.map((p) => p.tag),
      ['9F02', '9F26', '82', '9F10', '9F36'],
    );
    assert.equal(findTlv(parsed, '9F26'), 'A1B2C3D4E5F60718');
    assert.equal(findTlv(parsed, '9f36'), '0001');
    assert.equal(findTlv(parsed, '9F37'), undefined);
    // parsing and building again gives the same bytes
    assert.equal(buildTlvHex(parsed.map((p) => ({ tag: p.tag, value: p.value }))), buildTlvHex(items));
  });

  it('parses the FCI with its nesting and 2-byte tags', () => {
    const [fci] = parseTlv('6F1E840E315041592E5359532E4444463031A50C8801015F2D02656E9F110101');
    assert.equal(fci.tag, '6F');
    assert.equal(fci.constructed, true);
    assert.deepEqual(
      fci.children?.map((c) => c.tag),
      ['84', 'A5'],
    );
    assert.equal(fci.children?.[0].value.toString('latin1'), '1PAY.SYS.DDF01');
    const a5 = fci.children?.[1];
    assert.deepEqual(
      a5?.children?.map((c) => c.tag),
      ['88', '5F2D', '9F11'],
    );
    assert.equal(findTlv([fci], '5F2D'), '656E');
    assert.deepEqual(describeTlv(parseTlv('9F270180')), [
      { tag: '9F27', name: 'cryptogramInformationData', value: '80' },
    ]);
  });

  it('reads long-form lengths', () => {
    const body = 'AB'.repeat(200);
    const [item] = parseTlv(`9F7F81C8${body}`);
    assert.equal(item.value.length, 200);
    const [big] = parseTlv(`9F7F820100${'CD'.repeat(256)}`);
    assert.equal(big.value.length, 256);
    // a constructed object whose single child is 256 bytes long is 261 bytes with its own tag and length, so the parent needs a 2-byte length (0x82 0x01 0x05)
    const nested = buildTlv([{ tag: 'BF0C', value: [{ tag: '9F7F', value: 'EF'.repeat(256) }] }]);
    assert.equal(nested.subarray(0, 5).toString('hex'), 'bf0c820105');
    const [constructed] = parseTlv(nested);
    assert.equal(constructed.children?.[0].value.length, 256);
  });

  it('refuses malformed TLV, naming the offset and the rule', () => {
    const cases: Array<[string, RegExp]> = [
      ['9F', /offset 0: truncated tag/], // tag continues, data ends
      ['9F02', /offset 0: tag 9F02 has no length byte/],
      ['9F0206000000', /offset 2: tag 9F02: length 6 exceeds the 3 byte\(s\) left/],
      ['9F0206000000015000AA', /offset 9: tag AA has no length byte/], // trailing byte: a tag with no length
      ['9C0100' + '00', /offset 3: byte 0x00 is padding/],
      ['9C0100FF', /offset 3: byte 0xFF is padding/],
      ['9F7F80', /offset 2: tag 9F7F: indefinite length/],
      ['9F7FFF00', /length byte 0xFF/],
      ['9F7F8105' + 'AB'.repeat(5), /length 5 must use the short form/],
      ['9F7F820005' + 'AB'.repeat(5), /leading zero byte/],
      ['9F7F82', /truncated length/],
      ['9F7F850102030405', /length of 5 bytes is not supported/],
      ['9F808001', /offset 1: leading zero in a tag number/],
      ['9F818181818101', /longer than 4 bytes/],
      ['9F0202AABB', /offset 0: tag 9F02 \(amountAuthorised\) is 6 byte\(s\), got 2/],
      ['6F028405', /offset 3: tag 84: length 5 exceeds the 0 byte\(s\) left/], // a child that runs out inside its parent
      ['zz', /hex text of whole bytes/],
    ];
    for (const [input, pattern] of cases) assert.throws(() => parseTlv(input), pattern, `${input} -> ${pattern}`);
    assert.throws(() => parseTlv('5F2A'), TlvError);
  });
});

describe('bytes', () => {
  it('accepts bytes as input', () => {
    assert.equal(parseTlv(bytes('9C0100'))[0].tag, '9C');
  });
});
