/* eslint-disable @typescript-eslint/no-unsafe-member-access -- these tests edit parsed YAML one key at a time */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { splitCells } from './csv.ts';
import { parseFile, renderFile, validateFile } from './file.ts';
import { FileRefused } from './types.ts';
import { compile, edit, FILES, rawCsv, recon } from './testkit.ts';

const HEADER = 'transfer_id,clearing_ref,amount,currency,status,settled_on,reason';
const ROW1 = 'TR-0001,CH884201,125000.50,IDR,SETTLED,2026-12-07,';
const ROW2 = 'TR-0002,CH884202,0.10,USD,REJECTED,2026-12-07,"unknown account, closed"';
const file = (lines: string[], end = '\r\n') => Buffer.from(lines.join('\r\n') + end, 'utf8');
const reasons = async (bytes: Buffer, format: Parameters<typeof validateFile>[0] = recon()) =>
  (await validateFile(format, bytes)).map((e) => e.reason);
const mentions = async (bytes: Buffer, expected: RegExp, format: Parameters<typeof validateFile>[0] = recon()) => {
  const found = await reasons(bytes, format);
  assert.ok(
    found.some((r) => expected.test(r)),
    `no error matches ${expected}:\n${found.join('\n')}`,
  );
};
const row = (changes: Partial<Record<string, string>> = {}) => {
  const base: Record<string, string> = {
    transferId: 'TR-0001',
    clearingRef: 'CH884201',
    amount: '1.00',
    currency: 'IDR',
    status: 'SETTLED',
    settledOn: '2026-12-07',
    reason: '',
  };
  return { ...base, ...changes } as Record<string, string>;
};
const line = (r: Record<string, string>) => Object.values(r).join(',');

void test('a reconciliation file parses and renders back to the same bytes', async () => {
  const bytes = file([HEADER, ROW1, ROW2]);
  assert.deepEqual(readFileSync(`${FILES}/recon-20261207.csv`), bytes);
  const { records, errors } = await parseFile(recon(), bytes);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    records.map((r) => [r.type, r.line]),
    [
      ['row', 2],
      ['row', 3],
    ],
  );
  assert.equal(records[1].fields.reason, 'unknown account, closed');
  assert.equal(records[1].fields.amount, '0.10');
  assert.deepEqual(renderFile(recon(), records), bytes);
  // Quoting is accepted either way: a provider that quotes every field is still sending the same file.
  const allQuoted = file([HEADER, '"TR-0001","CH884201","125000.50","IDR","SETTLED","2026-12-07",""']);
  assert.deepEqual(await reasons(allQuoted), []);
});

void test('RFC 4180 quoting: doubled quotes, delimiters inside quotes, and every malformed quote is an error', () => {
  assert.deepEqual(splitCells('a,"b,c","d""e",', ',', '"'), ['a', 'b,c', 'd"e', '']);
  assert.deepEqual(splitCells(',', ',', '"'), ['', '']);
  assert.deepEqual(splitCells('""', ',', '"'), ['']);
  assert.deepEqual(splitCells("a;'b;c'", ';', "'"), ['a', 'b;c']);
  assert.match((splitCells('a,"b', ',', '"') as { error: string }).error, /never closed/);
  assert.match((splitCells('a,"b"c', ',', '"') as { error: string }).error, /text after a closing quote/);
  assert.match((splitCells('a,b"c', ',', '"') as { error: string }).error, /quote inside an unquoted field/);
  assert.match((splitCells('a,"b" ,c', ',', '"') as { error: string }).error, /text after a closing quote/);
});

void test('the header must name the declared columns, in order, once', async () => {
  await mentions(file([HEADER.replace('amount', 'total'), ROW1]), /header is .* but the format says/);
  await mentions(file(['clearing_ref,transfer_id,' + HEADER.split(',').slice(2).join(','), ROW1]), /header is/);
  await mentions(file([HEADER + ',extra', ROW1]), /header is/);
  await mentions(file([ROW1, ROW1]), /header is/);
  await mentions(file([HEADER, HEADER, ROW1]), /repeats the header line/);
  await mentions(file(['"' + HEADER, ROW1]), /header has a quoted field that is never closed/);
});

void test('every row has the declared columns, and every cell fits its column', async () => {
  const ok = (r: Record<string, string>) => file([HEADER, line(r)]);
  assert.deepEqual(await reasons(ok(row())), []);
  await mentions(file([HEADER, ROW1 + ',x']), /has 8 columns but the format has 7/);
  await mentions(file([HEADER, 'TR-1,CH1']), /has 2 columns/);
  await mentions(file([HEADER, '']), /is an empty line/);
  await mentions(file([HEADER, ROW1, '']), /is an empty line/);
  for (const [bad, expected] of [
    ['1.5', /amount .*exactly 2 decimal digits/],
    ['1', /exactly 2 decimal digits/],
    ['1e3', /not a decimal number/],
    ['01.00', /not a decimal number/],
    [' 1.00', /not a decimal number/],
    ['1,00', /columns/],
    ['-1.00', /negative/],
    ['', /required but blank/],
    ['1.00.0', /not a decimal number/],
  ] as const)
    await mentions(ok(row({ amount: bad })), expected);
  await mentions(ok(row({ currency: 'EUR' })), /currency .*not one of/);
  await mentions(ok(row({ status: 'settled' })), /status .*not one of/);
  await mentions(ok(row({ settledOn: '2026-02-30' })), /not a calendar date/);
  await mentions(ok(row({ settledOn: '07/12/2026' })), /not a date written as YYYY-MM-DD/);
  await mentions(ok(row({ settledOn: '' })), /settledOn .*required but blank/);
  await mentions(ok(row({ transferId: 'tr-1' })), /transferId .*does not match the pattern/);
  await mentions(ok(row({ clearingRef: 'A B' })), /must not contain whitespace/);
  assert.deepEqual(await reasons(ok(row({ reason: 'ok' }))), []); // reason is optional, blank or not
});

void test('line endings and the final line ending hold for every line', async () => {
  await mentions(Buffer.from([HEADER, ROW1].join('\n') + '\n'), /line feed alone, but the format says crlf/);
  const mixed = Buffer.from(HEADER + '\r\n' + ROW1 + '\n' + ROW2 + '\r\n');
  assert.deepEqual(
    (await validateFile(recon(), mixed)).map((e) => e.line),
    [2],
  );
  await mentions(file([HEADER, ROW1], ''), /the last line has no line ending/);
  const lf = compile(edit(rawCsv(), (r) => (r.finalLineEnding = 'forbidden')));
  assert.deepEqual(await reasons(Buffer.from('id,amount,note\nabc,1.00,\nabd,2.00,x'), lf), []);
  await mentions(Buffer.from('id,amount,note\nabc,1.00,\n'), /format forbids/, lf);
  await mentions(Buffer.from('id,amount,note\r\nabc,1.00,\r\n'), /carriage return, but the format says lf/, lf);
  await mentions(Buffer.alloc(0), /the file is empty/);
  // A value with a line break inside quotes cannot be a row of its own: refused.
  await mentions(Buffer.from('id,amount,note\nabc,1.00,"two\nlines"\n'), /never closed|columns/, compile(rawCsv()));
});

void test('encodings: utf-8 and latin1 are decoded strictly, a BOM is refused', async () => {
  const format = (encoding: string) => compile(edit(rawCsv(), (r) => (r.encoding = encoding)));
  const cafe = (bytes: number[]) =>
    Buffer.concat([Buffer.from('id,amount,note\nabc,1.00,'), Buffer.from(bytes), Buffer.from('\n')]);
  await mentions(cafe([0xc3, 0xa9]), /byte 0xC3 is not ASCII/, format('ascii'));
  assert.equal((await parseFile(format('utf-8'), cafe([0xc3, 0xa9]))).records[0].fields.note, 'é');
  await mentions(cafe([0xe9]), /not valid UTF-8/, format('utf-8'));
  assert.equal((await parseFile(format('latin1'), cafe([0xe9]))).records[0].fields.note, 'é');
  await mentions(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), cafe([0x41])]), /byte order mark/, format('utf-8'));
  assert.throws(() => renderFile(format('ascii'), [{ id: 'abc', amount: '1.00', note: 'café' }]), /cannot hold/);
  assert.deepEqual(
    renderFile(format('latin1'), [{ id: 'abc', amount: '1.00', note: 'café' }]),
    Buffer.concat([Buffer.from('id,amount,note\nabc,1.00,caf'), Buffer.from([0xe9]), Buffer.from('\n')]),
  );
});

void test('a CSV without a header, another delimiter and another quote', async () => {
  const bare = compile(edit(rawCsv(), (r) => ((r.header = false), (r.delimiter = ';'), (r.quote = "'"))));
  const bytes = renderFile(bare, [
    { id: 'a;b', amount: '1.00', note: "it's" },
    { id: 'c', amount: '2.00' },
  ]);
  assert.equal(bytes.toString(), "'a;b';1.00;'it''s'\nc;2.00;\n");
  const { records, errors } = await parseFile(bare, bytes);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    records.map((r) => r.fields),
    [
      { id: 'a;b', amount: '1.00', note: "it's" },
      { id: 'c', amount: '2.00', note: '' },
    ],
  );
  assert.equal(records[0].line, 1);
  await mentions(Buffer.from('c,2.00,\n'), /columns/, bare);
});

void test('rendering refuses what does not fit a column, and every reason is listed', () => {
  const fail = (rows: Record<string, unknown>[], expected: RegExp) =>
    assert.throws(
      () => renderFile(recon(), rows),
      (error: unknown) => error instanceof FileRefused && expected.test(error.message),
    );
  fail([row({ amount: '1.5' })], /amount must have exactly 2/);
  fail([{ ...row(), amount: 1.5 }], /give decimal amounts as strings/);
  fail([{ ...row(), colour: 'red' }], /there is no column colour/);
  fail([{ ...row(), type: 'detail' }], /a CSV record is of type "row"/);
  fail([{ ...row(), currency: undefined }], /currency is not one of|required but blank/);
  fail([{ ...row(), settledOn: '2026-13-01' }], /month 13/);
  fail([row({ transferId: 'tr' })], /does not match the pattern/);
  assert.throws(
    () => renderFile(recon(), [row({ amount: '1.5' }), row({ currency: 'EUR' })]),
    (error: unknown) => error instanceof FileRefused && error.errors.length === 2 && error.errors[1].line === 2,
  );
  // Leading and trailing spaces survive quoting.
  const text = renderFile(recon(), [row({ reason: ' padded ' })]).toString();
  assert.match(text, /," padded "\r\n$/);
});

void test('a one-column file with a blank optional value renders a row that parses back', async () => {
  const one = compile({
    format: 'csv',
    encoding: 'ascii',
    lineEnding: 'lf',
    columns: [{ name: 'note', type: 'text', required: false }],
  });
  const bytes = renderFile(one, [{ note: '' }, { note: 'x' }, { note: '' }]);
  assert.equal(bytes.toString(), 'note\n""\nx\n""\n');
  const parsed = await parseFile(one, bytes);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(
    parsed.records.map((r) => r.fields.note),
    ['', 'x', ''],
  );
  assert.deepEqual(renderFile(one, parsed.records), bytes);
  // Without a header, and with a bare empty line still refused.
  const bare = compile({ ...rawCsv(), columns: [{ name: 'note', type: 'text', required: false }], header: false });
  assert.equal(renderFile(bare, [{ note: '' }]).toString(), '""\n');
  assert.deepEqual((await parseFile(bare, Buffer.from('""\n'))).errors, []);
  assert.deepEqual(
    (await parseFile(bare, Buffer.from('\n'))).errors.map((e) => e.reason),
    ['is an empty line'],
  );
  // A multi-column file keeps blank cells unquoted.
  assert.equal(
    renderFile(compile(rawCsv()), [{ id: 'a', amount: '1.00', note: '' }]).toString(),
    'id,amount,note\na,1.00,\n',
  );
});

void test('a fields property that is not an object is no column and is refused, not skipped', () => {
  const format = compile(rawCsv());
  for (const fields of ['bogus', 5, null, ['id'], true])
    assert.throws(
      () => renderFile(format, [{ id: 'a', amount: '1.00', fields }]),
      (error: unknown) => error instanceof FileRefused && /there is no column fields/.test(error.message),
      String(fields),
    );
  // The parsed shape still works.
  assert.equal(
    renderFile(format, [{ type: 'row', fields: { id: 'a', amount: '1.00' } }]).toString(),
    'id,amount,note\na,1.00,\n',
  );
  assert.throws(() => renderFile(format, [{ id: 'a', amount: '1.00', fields: { id: 'b', amount: '2.00' } }]), /either/);
});
