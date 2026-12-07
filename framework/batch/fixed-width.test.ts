/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- these tests edit parsed YAML one key at a time */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseFile, renderFile, validateFile, type Format } from './file.ts';
import { FileRefused } from './types.ts';
import { compile, edit, FILES, rawFixed, rawSettlement, settlement } from './testkit.ts';

const GOOD = [
  'H20261207',
  'DTR-0001             000000012500050IDRrent      ',
  'DTR-0002             000000000000010USD          ',
  'T00000002000000000012500060',
];
const crlf = (lines: string[], end = '\r\n') => Buffer.from(lines.join('\r\n') + end, 'latin1');
const reasons = async (bytes: Buffer, format: Format = settlement()) =>
  (await validateFile(format, bytes)).map((e) => e.reason);
const mentions = async (bytes: Buffer, expected: RegExp, format: Format = settlement()): Promise<void> => {
  const found = await reasons(bytes, format);
  assert.ok(
    found.some((r) => expected.test(r)),
    `no error matches ${expected}:\n${found.join('\n')}`,
  );
};

void test('a good settlement file parses into records with decimal strings, and renders back to the same bytes', async () => {
  const bytes = crlf(GOOD);
  const { records, errors } = await parseFile(settlement(), bytes);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    records.map((r) => [r.type, r.line]),
    [
      ['header', 1],
      ['detail', 2],
      ['detail', 3],
      ['trailer', 4],
    ],
  );
  assert.equal(records[1].fields.amount, '125000.50');
  assert.equal(records[1].fields.memo, 'rent');
  assert.equal(records[2].fields.memo, '');
  assert.equal(records[3].fields.total, '125000.60');
  assert.deepEqual(readFileSync(`${FILES}/settlement-20261207.txt`), bytes);
  // Rendered from parsed records (the { type, fields } shape) and from flat records.
  assert.deepEqual(renderFile(settlement(), records), bytes);
  assert.deepEqual(
    renderFile(settlement(), [
      { type: 'header', fileDate: '20261207' },
      { type: 'detail', transferId: 'TR-0001', amount: '125000.50', currency: 'IDR', memo: 'rent' },
      { type: 'detail', transferId: 'TR-0002', amount: '0.10', currency: 'USD' },
      { type: 'trailer', count: 2, total: '125000.60' },
    ]),
    bytes,
  );
});

const detailLine = (id: string, amount: string, currency = 'IDR', memo = '') =>
  'D' + id.padEnd(20, ' ') + amount + currency + memo.padEnd(10, ' ');

void test('a number padded with spaces where the format says 0, or the other way round, is an error', async () => {
  const withAmount = (amount: string) => crlf([GOOD[0], detailLine('TR-0001', amount), GOOD[2], GOOD[3]]);
  assert.deepEqual(
    (await reasons(withAmount('000000012500050'))).filter((r) => /amount/.test(r)),
    [],
  );
  await mentions(withAmount('       12500050'), /amount .*not padded or aligned as the format says/);
  await mentions(withAmount('00000125000.50 '), /amount .*not a number/);
  await mentions(withAmount('00000001250005X'), /amount .*not a number/);
  await mentions(withAmount('               '), /amount .*required but blank/);
  // A space-padded number format refuses zero padding and accepts spaces.
  const spaceFormat = compile(edit(rawFixed(), (r) => (r.records[1].fields[2].pad = ' ')));
  await mentions(Buffer.from('Dabcdef00012345\n', 'latin1'), /not padded or aligned as the format says/, spaceFormat);
  const ok = await parseFile(spaceFormat, Buffer.from('Dabcdef   12345\n', 'latin1'));
  assert.equal(ok.records[0]?.fields.amount, '123.45');
  // Zero amount, zero padded.
  assert.equal(
    (await parseFile(spaceFormat, Buffer.from('Dabcdef       0\n', 'latin1'))).records[0]?.fields.amount,
    '0.00',
  );
});

void test('a misaligned text is an error, found by the alignment rule and nothing else', async () => {
  // No pattern on the field: only padding and alignment can object.
  const loose = compile(
    edit(rawSettlement(), (r) => {
      delete r.records[1].fields[1].pattern;
    }),
  );
  const shifted = [GOOD[0], 'D' + '  TR-0001' + ' '.repeat(11) + GOOD[1].slice(21), GOOD[2], GOOD[3]];
  assert.equal(shifted[1].length, GOOD[1].length);
  assert.deepEqual(await reasons(crlf(GOOD), loose), []);
  const found = await reasons(crlf(shifted), loose);
  assert.deepEqual(found.length, 1, found.join('\n'));
  assert.match(found[0], /^transferId \(bytes 2-21\) has leading or trailing spaces/);
  // A right-aligned field accepts right-aligned text and refuses left-aligned text of the same (correct) length.
  const right = compile(edit(rawFixed(), (r) => (r.records[1].fields[1].align = 'right')));
  const file = (detail: string) => Buffer.from(`H20261207\n${detail}\nT00010000000100\n`, 'latin1');
  assert.deepEqual(await reasons(file('D   abc00000100'), right), []);
  assert.equal((await parseFile(right, file('D   abc00000100'))).records[1]?.fields.id, 'abc');
  const left = await reasons(file('Dabc   00000100'), right);
  assert.equal(left.length, 1, left.join('\n'));
  assert.match(left[0], /^id \(bytes 2-7\) has leading or trailing spaces/);
});

void test('a line of the wrong length is an error, short or long', async () => {
  await mentions(
    crlf([GOOD[0], GOOD[1].slice(0, -1), GOOD[2], GOOD[3]]),
    /detail line is 48 bytes but the record is 49/,
  );
  await mentions(crlf([GOOD[0], GOOD[1] + ' ', GOOD[2], GOOD[3]]), /detail line is 50 bytes but the record is 49/);
  await mentions(crlf([GOOD[0] + '0', GOOD[1], GOOD[2], GOOD[3]]), /header line is 10 bytes but the record is 9/);
});

void test('an unknown record type, two headers, a missing or misplaced trailer are errors', async () => {
  await mentions(crlf([GOOD[0], 'X' + GOOD[1].slice(1), GOOD[2], GOOD[3]]), /matches no record type/);
  await mentions(crlf([GOOD[0], GOOD[0], GOOD[1], GOOD[2], GOOD[3]]), /header occurs 2 times/);
  await mentions(crlf([GOOD[0], GOOD[1], GOOD[2]]), /the trailer record is missing/);
  await mentions(crlf([GOOD[1], GOOD[0], GOOD[2], GOOD[3]]), /header must be the first line/);
  await mentions(crlf([GOOD[0], GOOD[1], GOOD[3], GOOD[2]]), /trailer must be the last line/);
  await mentions(crlf([GOOD[0], GOOD[1], GOOD[3], GOOD[3]]), /trailer occurs 2 times/);
  await mentions(crlf([GOOD[1], GOOD[2], GOOD[3]]), /the header record is missing/);
  await mentions(crlf([GOOD[0], GOOD[3]]), /count is 00000002|trailer\.count is 2 but the file has 0 detail records/);
  // An empty file, an empty line, a blank last line.
  await mentions(Buffer.alloc(0), /the file is empty/);
  await mentions(crlf([GOOD[0], '', GOOD[1], GOOD[2], GOOD[3]]), /matches no record type/);
  await mentions(crlf([...GOOD, '']), /matches no record type/);
});

void test('line endings: every line has the declared one, and the last line follows finalLineEnding', async () => {
  const lf = Buffer.from(GOOD.join('\n') + '\n', 'latin1');
  await mentions(lf, /ends with a line feed alone, but the format says crlf/);
  const mixed = Buffer.from(GOOD[0] + '\r\n' + GOOD[1] + '\n' + GOOD[2] + '\r\n' + GOOD[3] + '\r\n', 'latin1');
  const found = await validateFile(settlement(), mixed);
  assert.deepEqual(
    found.map((e) => e.line),
    [2],
  );
  assert.match(found[0].reason, /mixed line endings/);
  await mentions(crlf(GOOD, ''), /the last line has no line ending/);
  await mentions(Buffer.from(GOOD.join('\r') + '\r', 'latin1'), /carriage return that is not followed by a line feed/);
  // The other way round: an lf format refuses CRLF lines, and a forbidden final ending refuses one.
  const lfFormat = compile(edit(rawSettlement(), (r) => ((r.lineEnding = 'lf'), (r.finalLineEnding = 'forbidden'))));
  assert.equal(lfFormat.format, 'fixed-width');
  const lines = GOOD.join('\n');
  assert.deepEqual(await reasons(Buffer.from(lines, 'latin1'), lfFormat), []);
  await mentions(Buffer.from(lines + '\n', 'latin1'), /ends with a line ending, which the format forbids/, lfFormat);
  await mentions(
    Buffer.from(GOOD.join('\r\n'), 'latin1'),
    /contains a carriage return, but the format says lf/,
    lfFormat,
  );
});

void test('dates must be real calendar dates', async () => {
  const header = (date: string) => crlf([`H${date}`, GOOD[1], GOOD[2], GOOD[3]]);
  assert.deepEqual(await reasons(header('20240229')), []); // 2024 is a leap year
  await mentions(header('20250229'), /not a calendar date/);
  await mentions(header('20261340'), /month 13/);
  await mentions(header('20261232'), /not a calendar date/);
  await mentions(header('20260431'), /not a calendar date: 2026-4 has 30 days/);
  await mentions(header('00001207'), /year 0000/);
  await mentions(header('2026120X'), /not a date written as YYYYMMDD/);
  await mentions(header('1900-229'), /not a date written as YYYYMMDD/);
  await mentions(header('19000229'), /not a calendar date/); // 1900 is not a leap year
  assert.deepEqual(await reasons(header('20000229')), []); // 2000 is
  const withTime = compile(
    edit(rawFixed(), (r) => {
      r.records[0].fields[1] = { name: 'fileDate', at: 2, length: 19, type: 'date', pattern: 'YYYY-MM-DD HH:mm:ss' };
    }),
  );
  assert.deepEqual(await reasons(Buffer.from('H2026-12-07 23:59:59\n', 'latin1'), withTime), [
    'the trailer record is missing (the last line must be one)',
  ]);
  await mentions(Buffer.from('H2026-12-07 24:00:00\n', 'latin1'), /hour 24/, withTime);
  await mentions(Buffer.from('H2026-12-07 23:60:00\n', 'latin1'), /minute 60/, withTime);
  await mentions(Buffer.from('H2026-12-07 23:59:60\n', 'latin1'), /second 60/, withTime);
});

void test('control totals: the count and the sum must match, and a sum that a float would get wrong still matches', async () => {
  const trailer = (count: number, total: string) =>
    `T${String(count).padStart(8, '0')}${total.replace('.', '').padStart(18, '0')}`;
  const detail = (id: number, amount: string) =>
    `DTR-${String(id).padStart(4, '0')}`.padEnd(21, ' ') + amount.replace('.', '').padStart(15, '0') + 'IDR          ';
  const file = (count: number, total: string, rows: string[]) => crlf([GOOD[0], ...rows, trailer(count, total)]);
  const rows = [detail(1, '10.50'), detail(2, '20.25')];
  assert.deepEqual(await reasons(file(2, '30.75', rows)), []);
  await mentions(file(3, '30.75', rows), /trailer\.count is 3 but the file has 2 detail records/);
  const total = await validateFile(settlement(), file(2, '30.76', rows));
  assert.equal(total.length, 1);
  assert.equal(total[0].line, 4);
  assert.equal(total[0].field, 'trailer.total');
  assert.match(total[0].reason, /trailer\.total is 30\.76 but the sum of detail\.amount over 2 records is 30\.75/);
  // 0.10 + 0.20 is 0.30000000000000004 as floats; 1000 x 0.10 is 99.9999999999986.
  assert.notEqual(0.1 + 0.2, 0.3);
  assert.deepEqual(await reasons(file(2, '0.30', [detail(1, '0.10'), detail(2, '0.20')])), []);
  const many = Array.from({ length: 1000 }, (_, i) => detail(i + 1, '0.10'));
  assert.notEqual(
    many.reduce((sum) => sum + 0.1, 0),
    100,
  );
  assert.deepEqual(await reasons(file(1000, '100.00', many)), []);
  await mentions(file(1000, '99.99', many), /sum of detail\.amount over 1000 records is 100\.00/);
  await mentions(file(1000, '100.01', many), /sum of detail\.amount over 1000 records is 100\.00/);
  // A file with no detail at all and a zero trailer is consistent.
  assert.deepEqual(await reasons(file(0, '0.00', [])), []);
  // Totals beyond 2^53 minor units are exact: ten amounts of 9999999999999.99 add up to 99999999999999.90.
  const huge = Array.from({ length: 10 }, (_, i) => detail(i + 1, '9999999999999.99'));
  assert.deepEqual(await reasons(file(10, '99999999999999.90', huge)), []);
  await mentions(file(10, '99999999999999.91', huge), /sum of detail\.amount over 10 records is 99999999999999\.90/);
});

void test('encodings: ascii refuses bytes above 0x7F, latin1 reads them, utf-8 refuses invalid sequences and counts bytes', async () => {
  const withCafe = (format: object, bytes: Buffer) => parseFile(compile(format), bytes);
  const base = edit(rawFixed(), (r) => {
    r.records[1].fields[1] = { name: 'id', at: 2, length: 6, type: 'text' };
  });
  const row = (id: Buffer) => Buffer.concat([Buffer.from('D'), id, Buffer.from('00012345\n')]);
  const caf = Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9]), Buffer.from('  ')]);
  const ascii = await withCafe(base, row(caf));
  assert.match(ascii.errors[0].reason, /byte 0xE9 is not ASCII/);
  assert.equal(ascii.errors[0].line, 1);
  const latin1 = await withCafe(
    edit(base, (r) => (r.encoding = 'latin1')),
    row(caf),
  );
  assert.equal(latin1.records[0].fields.id, 'café');
  assert.deepEqual(
    latin1.errors.map((e) => e.reason).filter((r) => !/trailer|header/.test(r)),
    [],
  );
  // utf-8: é is two bytes, so a six-byte field holds "café" plus two spaces only when the bytes add up.
  const utf8 = edit(base, (r) => (r.encoding = 'utf-8'));
  const twoBytes = Buffer.concat([Buffer.from('café', 'utf8'), Buffer.from('  ')]);
  assert.equal(twoBytes.length, 7);
  assert.equal((await withCafe(utf8, row(twoBytes))).records.length, 0); // seven bytes: the line is too long
  const fits = Buffer.concat([Buffer.from('café', 'utf8'), Buffer.from(' ')]);
  assert.equal(fits.length, 6);
  assert.equal((await withCafe(utf8, row(fits))).records[0].fields.id, 'café');
  const invalid = await withCafe(utf8, row(caf));
  assert.match(invalid.errors[0].reason, /not valid UTF-8/);
  // A field that cuts a multi-byte character in two is an error of that field.
  const cut = await withCafe(
    utf8,
    Buffer.concat([Buffer.from('D'), Buffer.from('abcde', 'utf8'), Buffer.from('é', 'utf8'), Buffer.from('0001234\n')]),
  );
  assert.ok(
    cut.errors.some((e) => /cuts a multi-byte character/.test(e.reason)),
    JSON.stringify(cut.errors),
  );
  // A byte order mark is refused.
  const bom = await withCafe(utf8, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), row(fits)]));
  assert.match(bom.errors[0].reason, /byte order mark/);
});

void test('signs: refused unless the format says signed, written as a leading minus, never negative zero', async () => {
  const unsigned = compile(edit(rawFixed(), (r) => (r.records[1].fields[2].length = 8)));
  assert.throws(() => renderFile(unsigned, [{ type: 'detail', id: 'a', amount: '-1.00' }]), /negative.*allows no sign/);
  await mentions(Buffer.from('Dabc   -0000100\n', 'latin1'), /has a sign|is not a number/, unsigned);
  for (const pad of ['0', ' ']) {
    const signed = compile(
      edit(rawFixed(), (r) => {
        r.records[1].fields[2].signed = true;
        r.records[1].fields[2].pad = pad;
      }),
    );
    const negative = renderFile(signed, [{ type: 'detail', id: 'abc', amount: '-12.50' }]).toString('latin1');
    const positive = renderFile(signed, [{ type: 'detail', id: 'abc', amount: '12.50' }]).toString('latin1');
    assert.equal(negative, pad === '0' ? 'Dabc   -0001250\n' : 'Dabc      -1250\n');
    assert.equal(positive, pad === '0' ? 'Dabc   00001250\n' : 'Dabc       1250\n');
    assert.equal((await parseFile(signed, Buffer.from(negative, 'latin1'))).records[0].fields.amount, '-12.50');
    assert.throws(() => renderFile(signed, [{ type: 'detail', id: 'abc', amount: '-0.00' }]), /negative zero/);
    assert.throws(() => renderFile(signed, [{ type: 'detail', id: 'abc', amount: '+1.00' }]), /not a decimal number/);
    const noSign = Buffer.from(pad === '0' ? 'Dabc   -0000000\n' : 'Dabc         -0\n', 'latin1');
    assert.ok((await parseFile(signed, noSign)).errors.some((e) => /negative zero/.test(e.reason)));
  }
});

void test('rendering refuses what does not fit, instead of truncating, padding or ignoring', () => {
  const fail = (record: Record<string, unknown>, expected: RegExp) =>
    assert.throws(
      () => renderFile(settlement(), [record]),
      (error: unknown) => error instanceof FileRefused && expected.test(error.message),
    );
  const detail = { type: 'detail', transferId: 'TR-1', amount: '1.00', currency: 'IDR' };
  fail({ ...detail, transferId: 'TR-' + '1'.repeat(30) }, /transferId is 33 bytes but the field has 20/);
  fail({ ...detail, amount: '1.5' }, /amount must have exactly 2 decimal digits/);
  fail({ ...detail, amount: '1' }, /amount must have exactly 2 decimal digits/);
  fail({ ...detail, amount: '1.005' }, /amount must have exactly 2 decimal digits/);
  fail({ ...detail, amount: 1.5 }, /give decimal amounts as strings/);
  fail({ ...detail, amount: '12345678901234.50' }, /amount needs 16 bytes but the field has 15/);
  fail({ ...detail, amount: '01.00' }, /not a decimal number/);
  fail({ ...detail, amount: '' }, /amount is required but blank/);
  fail({ ...detail, amount: undefined }, /amount is required but blank/);
  fail({ ...detail, currency: 'EUR' }, /currency is not one of "IDR", "USD"/);
  fail({ ...detail, currency: 'ID R' }, /currency is a code/);
  fail({ ...detail, transferId: 'tr-1' }, /does not match the pattern TR-/);
  fail({ ...detail, memo: ' pad' }, /leading or trailing spaces/);
  fail({ ...detail, memo: 'a\nb' }, /control character/);
  fail({ ...detail, memo: 'x'.repeat(11) }, /memo is 11 bytes but the field has 10/);
  fail({ ...detail, colour: 'red' }, /detail has no field colour/);
  fail({ ...detail, recordType: 'X' }, /recordType must be "D"/);
  fail({ type: 'footer' }, /unknown record type "footer"/);
  fail({ ...detail, memo: true }, /memo must be a string/);
  fail({ ...detail, fields: {} }, /either/);
  fail({ type: 'header', fileDate: '2026-12-07' }, /fileDate is not a date written as YYYYMMDD/);
  // The constant is filled in; giving it right is fine.
  const ok = renderFile(settlement(), [{ ...detail, recordType: 'D' }]).toString('latin1');
  assert.equal(ok.length, 49 + 2);
  // Every reason of every record is reported, not the first.
  assert.throws(
    () =>
      renderFile(settlement(), [
        { ...detail, amount: '1.5' },
        { ...detail, currency: 'EUR' },
      ]),
    (error: unknown) => error instanceof FileRefused && error.errors.length === 2 && error.errors[1].line === 2,
  );
  // A latin1 character cannot be written in an ascii file.
  assert.throws(() => renderFile(settlement(), [{ ...detail, memo: 'café' }]), /cannot hold/);
});

void test('a file that is wrong everywhere reports a bounded list and says how many more', async () => {
  const bad = Buffer.from(Array.from({ length: 150 }, () => 'Z').join('\r\n') + '\r\n', 'latin1');
  const found = await validateFile(settlement(), bad);
  assert.ok(found.length > 100 && found.length <= 104, String(found.length));
  assert.ok(found.some((e) => /and \d+ more problems/.test(e.reason)));
});

void test('a constant field is held: a filler must stay blank, a literal must stay the literal', async () => {
  const withFiller = compile(
    edit(rawFixed(), (r) => {
      r.records[1].fields[2].length = 6;
      r.records[1].fields.push({ name: 'filler', at: 14, length: 2, value: '' });
    }),
  );
  assert.deepEqual(
    (await parseFile(withFiller, Buffer.from('Dabcdef001234  \n', 'latin1'))).errors
      .map((e) => e.reason)
      .filter((r) => !/trailer|header/.test(r)),
    [],
  );
  await mentions(Buffer.from('Dabcdef001234XX\n', 'latin1'), /filler .*must be ""/, withFiller);
});

void test('a control field left blank does not skip its check', async () => {
  const optional = compile(
    edit(rawSettlement(), (r) => {
      r.records[2].fields[1].required = false;
      r.records[2].fields[1].pad = ' ';
    }),
  );
  const blank = crlf([GOOD[0], GOOD[1], GOOD[2], 'T' + ' '.repeat(8) + GOOD[3].slice(9)]);
  await mentions(blank, /trailer\.count is blank, so the control total cannot be checked/, optional);
});

void test('whatever single byte is changed, a file the parser accepts is exactly what the renderer would write', async () => {
  const good = crlf(GOOD);
  const formats = [settlement(), compile(edit(rawSettlement(), (r) => (r.records[1].fields[2].signed = true)))];
  let accepted = 0;
  for (const format of formats) {
    for (let at = 0; at < good.length; at += 1) {
      for (const byte of [0x20, 0x30, 0x39, 0x58, 0x2d, 0x0d, 0x0a, 0x00, 0xe9, 0x41]) {
        const changed = Buffer.from(good);
        changed[at] = byte;
        const { records, errors } = await parseFile(format, changed);
        if (errors.length > 0) continue;
        accepted += 1;
        assert.deepEqual(renderFile(format, records), changed, `byte ${at} -> 0x${byte.toString(16)}`);
      }
    }
  }
  // The mutation that changes nothing is accepted; so are the digit and letter swaps that keep a valid file.
  assert.ok(accepted > 20, `only ${accepted} mutations were accepted`);
});

void test('a U+FEFF that is data inside a field survives a round trip (it is not taken for a byte order mark)', async () => {
  const utf8 = compile(
    edit(rawFixed(), (r) => {
      r.encoding = 'utf-8';
      r.records[1].fields[1] = { name: 'id', at: 2, length: 6, type: 'text', pad: '_' };
    }),
  );
  const records = [
    { type: 'header', fileDate: '20261207' },
    { type: 'detail', id: '\uFEFFab', amount: '1.00' },
    { type: 'trailer', count: 1, total: '1.00' },
  ];
  const bytes = renderFile(utf8, records);
  const parsed = await parseFile(utf8, bytes);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.records[1].fields.id, '\uFEFFab');
  assert.deepEqual(renderFile(utf8, parsed.records), bytes);
});
