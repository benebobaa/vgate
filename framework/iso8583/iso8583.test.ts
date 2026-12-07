import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { CodecError, decode, decodeBody, encode, frameBody, readFrames } from './codec.ts';
import { answerViolations, iso8583StubViolations, mask, MAX_DELAY_MS, requestViolations } from './rules.ts';
import { checkSpec, parseSpec, type Iso8583Spec } from './spec.ts';
import { loadSpec } from './spec-yaml.ts';

const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Fictional core banking host specification (binary bitmap, 2-byte big-endian binary frame). */
function binarySpecRaw(): Record<string, unknown> {
  return {
    iso8583: 1987,
    frame: { prefix: 2, encoding: 'binary' },
    mti: { encoding: 'ascii' },
    bitmap: { encoding: 'binary' },
    fields: {
      2: { name: 'pan', type: 'n', length: 19, variable: 'LL', sensitive: 'pan' },
      3: { name: 'processingCode', type: 'n', length: 6 },
      4: { name: 'amount', type: 'n', length: 12 },
      7: { name: 'transmissionDateTime', type: 'n', length: 10, format: 'MMDDhhmmss' },
      11: { name: 'stan', type: 'n', length: 6 },
      12: { name: 'localTime', type: 'n', length: 6, format: 'hhmmss' },
      13: { name: 'localDate', type: 'n', length: 4, format: 'MMDD' },
      14: { name: 'expiryDate', type: 'n', length: 4, format: 'YYMM' },
      15: { name: 'settlementDate', type: 'n', length: 6, format: 'YYMMDD' },
      17: { name: 'captureTimestamp', type: 'n', length: 12, format: 'YYMMDDhhmmss' },
      35: { name: 'track2', type: 'z', length: 37, variable: 'LL' },
      37: { name: 'rrn', type: 'an', length: 12 },
      39: { name: 'responseCode', type: 'an', length: 2 },
      41: { name: 'terminalId', type: 'ans', length: 8 },
      52: { name: 'pinBlock', type: 'b', length: 8, sensitive: 'secret' },
      55: { name: 'iccData', type: 'b', length: 255, variable: 'LLL' },
      70: { name: 'networkInfoCode', type: 'n', length: 3 },
      102: { name: 'accountId', type: 'ans', length: 28, variable: 'LLL' },
    },
    messages: {
      '0200': {
        name: 'Financial request',
        required: [2, 3, 4, 7, 11, 37, 41],
        optional: [12, 13, 14, 15, 17, 35, 52, 55, 70, 102],
        answer: '0210',
      },
      '0210': {
        name: 'Financial response',
        required: [3, 4, 7, 11, 37, 39, 41],
        optional: [55, 102],
        responseCodes: ['00', '05', '51', '91', '96'],
      },
      '0420': {
        name: 'Reversal advice',
        required: [2, 3, 4, 7, 11, 37, 41],
        answer: '0430',
      },
      '0430': {
        name: 'Reversal response',
        required: [11, 37, 39, 41],
        responseCodes: ['00'],
      },
      '0800': {
        name: 'Network management',
        required: [7, 11, 70],
        answer: '0810',
      },
      '0810': {
        name: 'Network management response',
        required: [7, 11, 39, 70],
        responseCodes: ['00'],
      },
    },
    echo: [11, 37, 41],
  };
}

function makeSpec(overrides: Partial<Record<string, unknown>> = {}): Iso8583Spec {
  return parseSpec({ ...binarySpecRaw(), ...overrides });
}

describe('ISO 8583 spec & YAML loader', () => {
  it('accepts a valid specification (including all 6 date/time formats) and loads it from YAML', () => {
    const raw = binarySpecRaw();
    assert.deepEqual(checkSpec(raw), []);

    const dir = mkdtempSync(join(tmpdir(), 'vgate-iso-spec-'));
    temps.push(dir);
    const yamlPath = join(dir, 'corebank.iso8583.yaml');
    writeFileSync(yamlPath, stringify(raw));

    const loaded = loadSpec(yamlPath);
    assert.equal(loaded.iso8583, 1987);
    assert.deepEqual(loaded.frame, { prefix: 2, encoding: 'binary' });
    assert.equal(loaded.fields[2].sensitive, 'pan');
    assert.equal(loaded.fields[7].format, 'MMDDhhmmss');
    assert.deepEqual(loaded.echo, [11, 37, 41]);
  });

  it('refuses frame: none with an explicit message-boundary error', () => {
    const errs = checkSpec({ ...binarySpecRaw(), frame: 'none' });
    assert.ok(errs.some((e) => /a message boundary is needed; use a length prefix/.test(e)));
  });

  it('refuses unknown field formats and format/type/length/variable mismatches', () => {
    const badFmt = binarySpecRaw();
    (badFmt.fields as Record<string, unknown>)[7] = {
      name: 'dt',
      type: 'n',
      length: 10,
      format: 'YYYY-MM-DD',
    };
    assert.ok(checkSpec(badFmt).some((e) => /spec\.fields\.7\.format must be one of/.test(e)));

    const badType = binarySpecRaw();
    (badType.fields as Record<string, unknown>)[7] = {
      name: 'dt',
      type: 'an',
      length: 10,
      format: 'MMDDhhmmss',
    };
    assert.ok(checkSpec(badType).some((e) => /applies only to type "n"/.test(e)));

    const badLen = binarySpecRaw();
    (badLen.fields as Record<string, unknown>)[7] = {
      name: 'dt',
      type: 'n',
      length: 8,
      format: 'MMDDhhmmss',
    };
    assert.ok(checkSpec(badLen).some((e) => /must equal format "MMDDhhmmss" length \(10\)/.test(e)));

    const badVar = binarySpecRaw();
    (badVar.fields as Record<string, unknown>)[7] = {
      name: 'dt',
      type: 'n',
      length: 10,
      variable: 'LL',
      format: 'MMDDhhmmss',
    };
    assert.ok(checkSpec(badVar).some((e) => /applies only to fixed-length fields/.test(e)));
  });

  it('refuses unknown keys at top-level, frame, mti, bitmap, field, and message levels', () => {
    const badTop = { ...binarySpecRaw(), extraKey: true };
    assert.ok(checkSpec(badTop).some((e) => /unknown key "extraKey"/.test(e)));

    const badFrame = { ...binarySpecRaw(), frame: { prefix: 2, encoding: 'binary', endian: 'be' } };
    assert.ok(checkSpec(badFrame).some((e) => /spec\.frame: unknown key "endian"/.test(e)));

    const badMti = { ...binarySpecRaw(), mti: { encoding: 'ascii', extra: 1 } };
    assert.ok(checkSpec(badMti).some((e) => /spec\.mti: unknown key "extra"/.test(e)));

    const badBitmap = { ...binarySpecRaw(), bitmap: { encoding: 'hex', pad: true } };
    assert.ok(checkSpec(badBitmap).some((e) => /spec\.bitmap: unknown key "pad"/.test(e)));

    const rawField = binarySpecRaw();
    (rawField.fields as Record<string, unknown>)[3] = { name: 'pc', type: 'n', length: 6, bogus: 1 };
    assert.ok(checkSpec(rawField).some((e) => /spec\.fields\.3: unknown key "bogus"/.test(e)));

    const rawMsg = binarySpecRaw();
    (rawMsg.messages as Record<string, unknown>)['0800'] = {
      name: 'Net',
      required: [7, 11, 70],
      answer: '0810',
      x: 1,
    };
    assert.ok(checkSpec(rawMsg).some((e) => /spec\.messages\.0800: unknown key "x"/.test(e)));
  });

  it('refuses invalid field numbers, lengths, undefined field references, dangling answers, and missing responseCodes', () => {
    const badFieldNums = binarySpecRaw();
    (badFieldNums.fields as Record<string, unknown>)[1] = { name: 'bm', type: 'b', length: 8 };
    (badFieldNums.fields as Record<string, unknown>)[129] = { name: 'tooHigh', type: 'n', length: 2 };
    const fieldErrs = checkSpec(badFieldNums);
    assert.ok(fieldErrs.some((e) => /spec\.fields\.1:.*2 and 128/.test(e)));
    assert.ok(fieldErrs.some((e) => /spec\.fields\.129:.*2 and 128/.test(e)));

    const badLens = binarySpecRaw();
    (badLens.fields as Record<string, unknown>)[3] = { name: 'pc', type: 'n', length: 0 };
    (badLens.fields as Record<string, unknown>)[2] = { name: 'pan', type: 'n', length: 100, variable: 'LL' };
    (badLens.fields as Record<string, unknown>)[102] = { name: 'acc', type: 'ans', length: 1000, variable: 'LLL' };
    const lenErrs = checkSpec(badLens);
    assert.ok(lenErrs.some((e) => /spec\.fields\.3\.length.*positive integer/.test(e)));
    assert.ok(lenErrs.some((e) => /spec\.fields\.2\.length.*LL maximum of 99/.test(e)));
    assert.ok(lenErrs.some((e) => /spec\.fields\.102\.length.*LLL maximum of 999/.test(e)));

    const undefRef = binarySpecRaw();
    (undefRef.messages as Record<string, unknown>)['0800'] = {
      name: 'Net',
      required: [7, 11, 99],
      optional: [98],
      answer: '0810',
    };
    undefRef.echo = [11, 97];
    const refErrs = checkSpec(undefRef);
    assert.ok(refErrs.some((e) => /0800\.required: field 99 is not defined/.test(e)));
    assert.ok(refErrs.some((e) => /0800\.optional: field 98 is not defined/.test(e)));
    assert.ok(refErrs.some((e) => /spec\.echo: field 97 is not defined/.test(e)));

    const badAnswers = binarySpecRaw();
    (badAnswers.messages as Record<string, unknown>)['0800'] = { name: 'Net', required: [7, 11, 70], answer: '0899' };
    (badAnswers.messages as Record<string, unknown>)['0430'] = { name: 'Rev resp', required: [11, 37, 39, 41] };
    const ansErrs = checkSpec(badAnswers);
    assert.ok(ansErrs.some((e) => /0800\.answer: MTI "0899" is not defined/.test(e)));
    assert.ok(ansErrs.some((e) => /0430: answer MTI carries field 39 and must declare responseCodes/.test(e)));

    const badCode = binarySpecRaw();
    (badCode.messages as Record<string, unknown>)['0430'] = {
      name: 'Rev resp',
      required: [11, 37, 39, 41],
      responseCodes: ['000'],
    };
    assert.ok(checkSpec(badCode).some((e) => /0430\.responseCodes: "000" is invalid/.test(e)));

    const badEnc = { ...binarySpecRaw(), mti: { encoding: 'bcd' }, frame: { prefix: 2, encoding: 'ascii' } };
    const encErrs = checkSpec(badEnc);
    assert.ok(encErrs.some((e) => /spec\.mti\.encoding must be "ascii"/.test(e)));
    assert.ok(encErrs.some((e) => /spec\.frame must be/.test(e)));
  });

  it('fails closed when loadSpec reads a missing or invalid YAML file', () => {
    assert.throws(() => loadSpec('/nonexistent/path/corebank.iso8583.yaml'));
    const dir = mkdtempSync(join(tmpdir(), 'vgate-iso-badyaml-'));
    temps.push(dir);
    const badPath = join(dir, 'bad.iso8583.yaml');
    writeFileSync(badPath, 'iso8583: 1987\nunknown: 1\n');
    assert.throws(() => loadSpec(badPath), /Invalid ISO 8583 specification/);
  });
});

describe('ISO 8583 codec', () => {
  it('matches hand-computed wire hex vector for 0200 with 2-byte binary frame and binary bitmap', () => {
    const spec = makeSpec();
    const msg = {
      mti: '0200',
      fields: {
        2: '4000001234560002', // LL '16' + 16 ASCII digits = 18 bytes
        3: '000000', // 6 bytes
        4: '000000050000', // 12 bytes
        7: '1207183000', // 10 bytes
        11: '000123', // 6 bytes
        37: 'REF000000123', // 12 bytes
        41: 'TERM 001', // 8 bytes
        52: '0123456789ABCDEF', // 8 raw bytes
      },
    };

    const expectedHex = [
      '005C',
      '30323030',
      '7220000008801000',
      '3136',
      '34303030303031323334353630303032',
      '303030303030',
      '303030303030303530303030',
      '31323037313833303030',
      '303030313233',
      '524546303030303030313233',
      '5445524D20303031',
      '0123456789ABCDEF',
    ].join('');

    const encoded = encode(spec, msg);
    assert.equal(encoded.toString('hex').toUpperCase(), expectedHex);
    assert.deepEqual(decode(spec, encoded), msg);
  });

  it('matches hand-computed wire hex vector for 0200 with 4-digit ASCII frame, hex bitmap, and secondary bitmap', () => {
    const spec = makeSpec({
      frame: { prefix: 4, encoding: 'ascii' },
      bitmap: { encoding: 'hex' },
    });
    const msg = {
      mti: '0200',
      fields: {
        3: '000000',
        4: '000000012500',
        7: '1207183001',
        11: '000007',
        35: '4000001234560002=2912101', // track-2 (z, LL)
        70: '301', // secondary bitmap field
        102: 'ACCT-0001', // secondary bitmap field (ans, LLL)
      },
    };

    const expectedAscii =
      '0111' +
      '0200' +
      'B220000020000000' +
      '0400000004000000' +
      '000000' +
      '000000012500' +
      '1207183001' +
      '000007' +
      '244000001234560002=2912101' +
      '301' +
      '009ACCT-0001';
    const expectedHex = Buffer.from(expectedAscii, 'ascii').toString('hex').toUpperCase();

    const encoded = encode(spec, msg);
    assert.equal(encoded.toString('hex').toUpperCase(), expectedHex);
    assert.deepEqual(decode(spec, encoded), msg);
  });

  it('round-trips LLL binary fields', () => {
    const spec = makeSpec();
    const msg = {
      mti: '0200',
      fields: {
        3: '000000',
        55: '9F2608AABBCCDDEEFF0011',
      },
    };
    const encoded = encode(spec, msg);
    assert.deepEqual(decode(spec, encoded), msg);
  });

  it('validates date/time formats on encode, decode, and rules (calendar & leap-year rules)', () => {
    const spec = makeSpec();
    // Valid values for all 6 formats, including Feb 29 when year is unknown or leap year (2024, 2000)
    const valid = {
      mti: '0200',
      fields: {
        2: '4000001234560002',
        3: '000000',
        4: '000000050000',
        7: '0229235959', // MMDDhhmmss: Feb 29 allowed (year unknown), 23:59:59
        11: '000001',
        12: '000000', // hhmmss
        13: '0229', // MMDD: Feb 29 allowed (year unknown)
        14: '2812', // YYMM
        15: '240229', // YYMMDD: 2024 is leap year
        17: '000229123045', // YYMMDDhhmmss: 2000 is leap year
        37: 'REF000000001',
        41: 'TERM0001',
      },
    };
    assert.deepEqual(requestViolations(spec, valid), []);
    assert.deepEqual(decode(spec, encode(spec, valid)), valid);

    // Invalid calendar/time values refused on encode
    assert.throws(() => encode(spec, { mti: '0200', fields: { 7: '1301000000' } }), /invalid month 13/);
    assert.throws(() => encode(spec, { mti: '0200', fields: { 7: '0001000000' } }), /invalid month 00/);
    assert.throws(() => encode(spec, { mti: '0200', fields: { 7: '0431120000' } }), /invalid day 31 for month 04/);
    assert.throws(() => encode(spec, { mti: '0200', fields: { 7: '0230120000' } }), /invalid day 30 for month 02/);
    assert.throws(() => encode(spec, { mti: '0200', fields: { 7: '0101240000' } }), /invalid hour 24/);
    assert.throws(() => encode(spec, { mti: '0200', fields: { 7: '0101126000' } }), /invalid minute 60/);
    assert.throws(() => encode(spec, { mti: '0200', fields: { 7: '0101120060' } }), /invalid second 60/);
    assert.throws(() => encode(spec, { mti: '0200', fields: { 15: '250229' } }), /invalid day 29 for month 02/);
    assert.throws(() => encode(spec, { mti: '0200', fields: { 14: '2513' } }), /invalid month 13/);
    assert.throws(() => encode(spec, { mti: '0200', fields: { 12: '240000' } }), /invalid hour 24/);

    // Invalid date on the wire is also refused on decode!
    const badWireBody = Buffer.concat([
      Buffer.from('0200', 'ascii'),
      Buffer.from('0200000000000000', 'hex'), // bit 7 only
      Buffer.from('0230120000', 'ascii'), // Feb 30
    ]);
    assert.throws(() => decode(spec, frameBody(spec, badWireBody)), /invalid day 30 for month 02/);
  });

  it('refuses bit 1 set with an all-zero secondary bitmap (binary and hex) and refuses lowercase hex bitmaps on decode', () => {
    // Binary bitmap with bit 1 set + 8 zero bytes for secondary bitmap
    const binSpec = makeSpec();
    const zeroSecBinary = Buffer.concat([
      Buffer.from('0200', 'ascii'),
      Buffer.from('A000000000000000', 'hex'), // bits 1 and 3
      Buffer.from('0000000000000000', 'hex'), // all-zero secondary
      Buffer.from('000000', 'ascii'),
    ]);
    assert.throws(() => decodeBody(binSpec, zeroSecBinary), /secondary bitmap is all zeros/);

    // Hex bitmap with bit 1 set + all-zero secondary bitmap (probe2 E2)
    const hexSpec = makeSpec({ frame: { prefix: 4, encoding: 'ascii' }, bitmap: { encoding: 'hex' } });
    const zeroSecHex = Buffer.from('0200' + 'A020000000000000' + '0000000000000000' + '000000' + '000001', 'ascii');
    assert.throws(() => decodeBody(hexSpec, zeroSecHex), /secondary bitmap is all zeros/);

    // Lowercase hex primary bitmap refused (probe2 E3)
    const lowerPrimary = Buffer.from(
      '0200' + 'a020000000000000' + '0400000000000000' + '000000' + '000001' + '301',
      'ascii',
    );
    assert.throws(() => decodeBody(hexSpec, lowerPrimary), /invalid primary uppercase hex bitmap/);

    // Lowercase hex secondary bitmap refused
    const lowerSecondary = Buffer.from(
      '0200' + 'A020000000000000' + '040000000000000a' + '000000' + '000001' + '301',
      'ascii',
    );
    assert.throws(() => decodeBody(hexSpec, lowerSecondary), /invalid secondary uppercase hex bitmap/);
  });

  it('left-pads fixed n fields only when { pad: true } is passed and never pads non-n or truncates', () => {
    const spec = makeSpec();
    assert.throws(
      () => encode(spec, { mti: '0200', fields: { 4: '50000' } }),
      (err: unknown) => err instanceof CodecError && /field 4 \(amount\)/.test(err.message),
    );
    const encoded = encode(spec, { mti: '0200', fields: { 4: '50000' } }, { pad: true });
    assert.deepEqual(decode(spec, encoded), { mti: '0200', fields: { 4: '000000050000' } });
    assert.throws(
      () => encode(spec, { mti: '0200', fields: { 4: '1234567890123' } }, { pad: true }),
      /exceeds fixed length 12/,
    );
    assert.throws(() => encode(spec, { mti: '0200', fields: { 37: 'SHORT' } }, { pad: true }), /field 37 \(rrn\)/);
    assert.throws(
      () => encode(spec, { mti: '0200', fields: { 41: 'TERM' } }, { pad: true }),
      /field 41 \(terminalId\)/,
    );
    assert.throws(() => encode(spec, { mti: '0200', fields: { 52: '0123' } }, { pad: true }), /field 52 \(pinBlock\)/);
  });

  it('refuses undefined fields, bad charsets, bad lengths, and non-canonical keys on encode', () => {
    const spec = makeSpec();
    assert.throws(() => encode(spec, { mti: '0200', fields: { 99: '123' } }), /field 99 is not defined/);
    assert.throws(() => encode(spec, { mti: '0200', fields: { 3: '12345A' } }), /field 3 \(processingCode\):.*digits/);
    assert.throws(
      () => encode(spec, { mti: '0200', fields: { 37: 'REF 00000123' } }),
      /field 37 \(rrn\):.*alphanumeric/,
    );
    assert.throws(
      () => encode(spec, { mti: '0200', fields: { 41: 'TERM\n001' } }),
      /field 41 \(terminalId\):.*printable ASCII/,
    );
    assert.throws(() => encode(spec, { mti: '0200', fields: { 35: '4000=ABC' } }), /field 35 \(track2\):.*track-2/);
    assert.throws(
      () => encode(spec, { mti: '0200', fields: { 52: '0123456789abcdef' } }),
      /field 52 \(pinBlock\):.*uppercase hex/,
    );
    assert.throws(
      () => encode(spec, { mti: '0200', fields: { 52: '0123456789ABCDE' } }),
      /field 52 \(pinBlock\):.*even/,
    );
    assert.throws(
      () => encode(spec, { mti: '0200', fields: { 2: '12345678901234567890' } }),
      /field 2 \(pan\):.*exceeds maximum 19/,
    );
    assert.throws(() => encode(spec, { mti: '0200', fields: { 2: '' } }), /field 2 \(pan\):.*must not be empty/);
    assert.throws(() => encode(spec, { mti: '02AB', fields: {} }), /invalid MTI/);
    assert.throws(
      () => encode(spec, { mti: '0200', fields: { '03': '000000' } as unknown as Record<number, string> }),
      /invalid field number "03"/,
    );
  });

  it('refuses trailing bytes, undefined bitmap bits, over-max length prefixes, and high-bit non-ASCII bytes on decode', () => {
    const spec = makeSpec();
    const valid = encode(spec, { mti: '0200', fields: { 3: '000000' } });

    assert.throws(() => decode(spec, Buffer.concat([valid, Buffer.from([0x00])])), /trailing bytes after frame/);

    const bodyPlusExtra = Buffer.concat([valid.subarray(2), Buffer.from('X', 'ascii')]);
    assert.throws(() => decode(spec, frameBody(spec, bodyPlusExtra)), /trailing bytes after last bitmap field/);

    const undefBitBody = Buffer.from(valid.subarray(2));
    undefBitBody[4 + 1] |= 0x80; // field 9 undefined
    assert.throws(() => decode(spec, frameBody(spec, undefBitBody)), /undefined field 9/);

    const overMaxBody = Buffer.concat([
      Buffer.from('0200', 'ascii'),
      Buffer.from('4000000000000000', 'hex'),
      Buffer.from('20' + '4'.repeat(20), 'ascii'),
    ]);
    assert.throws(() => decode(spec, frameBody(spec, overMaxBody)), /length prefix 20 exceeds maximum 19/);

    const zeroLenBody = Buffer.concat([
      Buffer.from('0200', 'ascii'),
      Buffer.from('4000000000000000', 'hex'),
      Buffer.from('00', 'ascii'),
    ]);
    assert.throws(() => decode(spec, frameBody(spec, zeroLenBody)), /length prefix must be positive/);

    const highBitBody = Buffer.from(valid.subarray(2));
    highBitBody[0] = 0xb0;
    assert.throws(() => decode(spec, frameBody(spec, highBitBody)), /invalid MTI/);

    const highBitFieldBody = Buffer.from(valid.subarray(2));
    highBitFieldBody[4 + 8] = 0xb0;
    assert.throws(() => decode(spec, frameBody(spec, highBitFieldBody)), /field 3 \(processingCode\):.*digits/);
  });

  it('readFrames handles split chunks, coalesced chunks, ASCII framing, and refuses truncated/corrupt streams', async () => {
    for (const frame of [{ prefix: 2, encoding: 'binary' } as const, { prefix: 4, encoding: 'ascii' } as const]) {
      const spec = makeSpec({ frame });
      const m1 = { mti: '0200', fields: { 3: '000000', 11: '000001' } };
      const m2 = { mti: '0200', fields: { 3: '000000', 11: '000002' } };
      const f1 = encode(spec, m1);
      const f2 = encode(spec, m2);
      const combined = Buffer.concat([f1, f2]);

      const oneByteChunks = Array.from(combined, (b) => Buffer.from([b]));
      const fromSingleBytes: Buffer[] = [];
      for await (const fr of readFrames(spec, oneByteChunks)) fromSingleBytes.push(fr);
      assert.equal(fromSingleBytes.length, 2);
      assert.deepEqual(decode(spec, fromSingleBytes[0]), m1);
      assert.deepEqual(decode(spec, fromSingleBytes[1]), m2);

      const fromCoalesced: Buffer[] = [];
      for await (const fr of readFrames(spec, [combined])) fromCoalesced.push(fr);
      assert.equal(fromCoalesced.length, 2);
      assert.deepEqual(decode(spec, fromCoalesced[0]), m1);
      assert.deepEqual(decode(spec, fromCoalesced[1]), m2);

      await assert.rejects(async () => {
        for await (const _ of readFrames(spec, [f1.subarray(0, f1.length - 1)])) {
          // should throw before completing
        }
      }, /truncated frame at end of stream/);
    }

    const asciiSpec = makeSpec({ frame: { prefix: 4, encoding: 'ascii' } });
    await assert.rejects(async () => {
      for await (const _ of readFrames(asciiSpec, [Buffer.from('ABCD0200', 'ascii')])) {
        // should throw
      }
    }, /invalid 4-digit ASCII frame header/);
  });
});

describe('ISO 8583 rules, stub validation, and masking', () => {
  const spec = makeSpec();
  const validReq = {
    mti: '0200',
    fields: {
      2: '4000001234560002',
      3: '000000',
      4: '000000050000',
      7: '1207183000',
      11: '000123',
      37: 'REF000000123',
      41: 'TERM 001',
    },
  };
  const validAns = {
    mti: '0210',
    fields: {
      3: '000000',
      4: '000000050000',
      7: '1207183000',
      11: '000123',
      37: 'REF000000123',
      39: '00',
      41: 'TERM 001',
    },
  };

  it('validates requests and rejects undocumented MTI, response MTI, missing required, and undocumented fields', () => {
    assert.deepEqual(requestViolations(spec, validReq), []);
    assert.ok(requestViolations(spec, { mti: '9999', fields: {} }).some((v) => /not documented/.test(v)));
    assert.ok(requestViolations(spec, validAns).some((v) => /response MTI/.test(v)));

    const missingAmount = { mti: '0200', fields: { ...validReq.fields } };
    delete (missingAmount.fields as Record<number, string>)[4];
    assert.ok(requestViolations(spec, missingAmount).some((v) => /missing required field 4/.test(v)));

    const withField39 = { mti: '0200', fields: { ...validReq.fields, 39: '00' } };
    assert.ok(
      requestViolations(spec, withField39).some((v) =>
        /field 39 \(responseCode\) is not documented for MTI 0200/.test(v),
      ),
    );
  });

  it('validates answers and rejects wrong MTI, undocumented response code, echo mismatch, invented absent echo, and undocumented fields', () => {
    assert.deepEqual(answerViolations(spec, validReq, validAns), []);

    assert.ok(
      answerViolations(spec, validReq, { ...validAns, mti: '0430' }).some((v) => /expected answer MTI "0210"/.test(v)),
    );
    assert.ok(
      answerViolations(spec, validReq, { ...validAns, fields: { ...validAns.fields, 39: '99' } }).some((v) =>
        /response code "99" is not documented/.test(v),
      ),
    );
    assert.ok(
      answerViolations(spec, validReq, { ...validAns, fields: { ...validAns.fields, 37: 'OTHER0000999' } }).some((v) =>
        /echo field 37 \(rrn\) must equal/.test(v),
      ),
    );
    assert.ok(
      answerViolations(spec, validReq, { ...validAns, fields: { ...validAns.fields, 2: '4000001234560002' } }).some(
        (v) => /field 2 \(pan\) is not documented for answer MTI 0210/.test(v),
      ),
    );

    // Item 9 (probe2 F): an echo field absent from the request must be absent from the answer (cannot be invented).
    const optEchoSpec = parseSpec({
      iso8583: 1987,
      frame: { prefix: 2, encoding: 'binary' },
      mti: { encoding: 'ascii' },
      bitmap: { encoding: 'binary' },
      fields: {
        11: { name: 'stan', type: 'n', length: 6 },
        37: { name: 'rrn', type: 'an', length: 12 },
        39: { name: 'rc', type: 'an', length: 2 },
      },
      messages: {
        '0800': { name: 'Net', required: [11], optional: [37], answer: '0810' },
        '0810': { name: 'NetResp', required: [11, 39], optional: [37], responseCodes: ['00'] },
      },
      echo: [11, 37],
    });
    assert.deepEqual(
      answerViolations(
        optEchoSpec,
        { mti: '0800', fields: { 11: '000001' } },
        { mti: '0810', fields: { 11: '000001', 39: '00' } },
      ),
      [],
    );
    assert.ok(
      answerViolations(
        optEchoSpec,
        { mti: '0800', fields: { 11: '000001' } },
        { mti: '0810', fields: { 11: '000001', 37: 'INVENTED0001', 39: '00' } },
      ).some((v) => /echo field 37 \(rrn\) is absent from request and must not be invented in answer/.test(v)),
    );
  });

  it('validates stubs per rule with iso8583StubViolations (including delayMs cap/integer and optional echo rules)', () => {
    assert.deepEqual(
      iso8583StubViolations(spec, {
        mti: '0200',
        match: { 11: '000123' },
        answer: { fields: { 3: '000000', 4: '000000050000', 7: '1207183000', 39: '51' } },
        delayMs: MAX_DELAY_MS,
      }),
      [],
    );
    assert.deepEqual(
      iso8583StubViolations(spec, { mti: '0200', match: { 11: '000123' }, noAnswer: true, delayMs: 0 }),
      [],
    );

    // delayMs bounds & integer check (Item 11)
    for (const badDelay of [-1, 1.5, MAX_DELAY_MS + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.ok(
        iso8583StubViolations(spec, { mti: '0200', match: { 11: '000123' }, noAnswer: true, delayMs: badDelay }).some(
          (v) => /delayMs must be an integer between 0 and 60000/.test(v),
        ),
        `expected delayMs ${String(badDelay)} to be rejected`,
      );
    }

    assert.ok(
      iso8583StubViolations(spec, {
        mti: '0200',
        match: {},
        answer: { fields: { 3: '000000', 4: '000000050000', 7: '1207183000', 39: '00' } },
      }).some((v) => /match is empty/.test(v)),
    );
    assert.ok(
      iso8583StubViolations(spec, { mti: '0210', match: { 11: '000123' }, noAnswer: true }).some((v) =>
        /does not document an answer MTI/.test(v),
      ),
    );
    assert.ok(
      iso8583StubViolations(spec, {
        mti: '0200',
        match: { 11: '000123' },
        answer: { fields: { 3: '000000', 4: '000000050000', 7: '1207183000', 39: '88' } },
      }).some((v) => /response code "88" is not documented/.test(v)),
    );
    assert.ok(
      iso8583StubViolations(spec, {
        mti: '0200',
        match: { 11: '000123' },
        answer: { fields: { 3: '000000', 4: '000000050000', 7: '1207183000', 11: '999999', 39: '00' } },
      }).some((v) => /echo field 11 \(stan\) in answer\.fields.*differs from match/.test(v)),
    );
    assert.ok(
      iso8583StubViolations(spec, {
        mti: '0200',
        match: { 11: '000123' },
        answer: { fields: { 3: '000000', 4: '000000050000', 7: '1207183000', 37: 'FIXEDRRN1234', 39: '00' } },
      }).some((v) => /field 37 \(rrn\) is an echo field/.test(v)),
    );
    assert.ok(
      iso8583StubViolations(spec, {
        mti: '0200',
        match: { 11: '000123' },
        noAnswer: true,
        answer: { fields: { 3: '000000', 4: '000000050000', 7: '1207183000', 39: '00' } },
      }).some((v) => /answer must not be set when noAnswer is true/.test(v)),
    );
    assert.ok(
      iso8583StubViolations(spec, {
        mti: '0200',
        match: { 11: '000123' },
        answer: { fields: { 39: '00' } },
      }).some((v) => /missing required field 3/.test(v)),
    );
    assert.ok(
      iso8583StubViolations(spec, {
        mti: '0200',
        match: { 39: '00' },
        noAnswer: true,
      }).some((v) => /match: field 39 \(responseCode\) is not documented for request MTI 0200/.test(v)),
    );
  });

  it('masks sensitive PAN and secret fields without mutating the original message', () => {
    const msg = {
      mti: '0200',
      fields: {
        2: '4000001234560002',
        11: '000123',
        52: '0123456789ABCDEF',
      },
    };
    const masked = mask(spec, msg);
    assert.equal(masked.fields[2], '400000******0002');
    assert.equal(masked.fields[11], '000123');
    assert.equal(masked.fields[52], '<8 bytes>');
    assert.equal(msg.fields[2], '4000001234560002');
    assert.equal(msg.fields[52], '0123456789ABCDEF');

    const shortPan = mask(spec, { mti: '0200', fields: { 2: '12345678' } });
    assert.equal(shortPan.fields[2], '********');
  });
});
