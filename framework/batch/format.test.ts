/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- these tests edit parsed YAML one key at a time */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { checkFormat, loadFormat, loadFormatChecked, schemaProblem } from './format.ts';
import { compile, edit, FILES, rawCsv, rawFixed } from './testkit.ts';

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** The problems of a mutated format, which must be non-empty and mention `expected`. */
function refuses(raw: unknown, expected: RegExp): void {
  const problems = checkFormat(raw);
  assert.ok(problems.length > 0, `expected a problem matching ${expected}, got none`);
  assert.ok(
    problems.some((p) => expected.test(p)),
    `no problem matches ${expected}:\n${problems.join('\n')}`,
  );
}

void test('the invented formats are sound', () => {
  assert.equal(loadFormat(`${FILES}/settlement.format.yaml`).format, 'fixed-width');
  assert.equal(loadFormat(`${FILES}/recon.format.yaml`).format, 'csv');
  assert.equal(loadFormat(`${FILES}/notice.format.yaml`).format, 'xml');
  assert.deepEqual(checkFormat(rawFixed()), []);
  assert.deepEqual(checkFormat(rawCsv()), []);
});

void test('unknown keys are refused everywhere, never ignored', () => {
  refuses(
    edit(rawFixed(), (r) => (r.extra = 1)),
    /unknown key "extra"/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[0].occurence = 'first')),
    /unknown key "occurence"/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].lenght = 3)),
    /unknown key "lenght"/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].when.pos = 1)),
    /unknown key "pos"/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks[0].equal = 1)),
    /unknown key "equal"/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.columns[0].requierd = false)),
    /unknown key "requierd"/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.delimeter = ';')),
    /unknown key "delimeter"/,
  );
  refuses({ format: 'xml', encoding: 'utf-8', schema: 'a.xsd', lineEnding: 'lf' }, /unknown key "lineEnding"/);
});

void test('encoding and line ending are stated, never guessed', () => {
  refuses(
    edit(rawFixed(), (r) => delete r.encoding),
    /encoding is required/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.encoding = 'ebcdic')),
    /encoding must be one of/,
  );
  refuses(
    edit(rawFixed(), (r) => delete r.lineEnding),
    /lineEnding is required/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.lineEnding = 'cr')),
    /lineEnding must be one of/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.finalLineEnding = 'maybe')),
    /finalLineEnding must be one of/,
  );
  refuses({ format: 'pdf' }, /format must be one of/);
  refuses('nope', /must be a YAML mapping/);
  refuses({ ...rawFixed(), records: [] }, /at least one record type/);
});

void test('fields may not overlap, leave bytes undescribed, repeat a name or take a reserved one', () => {
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[2].at = 7)),
    /overlaps/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[2].at = 9)),
    /belong to no field/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[0].at = 2)),
    /belong to no field|overlaps/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[2].name = 'id')),
    /declared twice/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].name = 'type')),
    /reserved/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].name = '__proto__')),
    /must be letters/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].name = 'a b')),
    /must be letters/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].at = 0)),
    /at must be an integer/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].length = 1.5)),
    /length must be an integer/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields = [])),
    /at least one field/,
  );
});

void test('a record type is told by a literal that lies inside a constant field of that record', () => {
  refuses(
    edit(rawFixed(), (r) => (r.records[1].when.value = 'X')),
    /must lie inside a field/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].when.at = 2)),
    /must lie inside a field/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].when.at = 40)),
    /must lie inside a field/,
  );
  refuses(
    edit(rawFixed(), (r) => delete r.records[1].when),
    /when is required/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].when.value = '')),
    /value is required/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].when.value = 5)),
    /value is required/,
  );
  // A literal that is only a part of a longer constant is fine; one that is not a part of it is not.
  const longer = edit(rawFixed(), (r) => {
    r.records[0].fields[0] = { name: 'recordType', at: 1, length: 3, value: 'HDR' };
    r.records[0].fields[1].at = 4;
    r.records[0].when = { at: 1, value: 'HD' };
  });
  assert.deepEqual(checkFormat(longer), []);
  longer.records[0].when = { at: 1, value: 'HX' };
  refuses(longer, /must lie inside a field/);
});

void test('two record types a line could both be are refused', () => {
  refuses(
    edit(rawFixed(), (r) => {
      r.records[1].when = { at: 1, value: 'T' };
      r.records[1].fields[0].value = 'T';
    }),
    /cannot be told apart/,
  );
  // Literals at different positions never exclude each other.
  refuses(
    edit(rawFixed(), (r) => {
      r.records[1].fields[1] = { name: 'id', at: 2, length: 1, value: 'X' };
      r.records[1].fields.splice(2, 0, { name: 'pad2', at: 3, length: 5, value: '' });
      r.records[1].fields[3].at = 8;
      r.records[2].fields[0] = { name: 'recordType', at: 1, length: 1, value: 'T' };
      r.records[1].when = { at: 2, value: 'X' };
    }),
    /cannot be told apart/,
  );
  const prefix = edit(rawFixed(), (r) => {
    r.records[2].fields[0] = { name: 'recordType', at: 1, length: 2, value: 'DX' };
    r.records[2].fields[1].at = 3;
    r.records[2].fields[1].length = 2;
    r.records[2].fields[2].at = 5;
    r.records[2].when = { at: 1, value: 'DX' };
  });
  refuses(prefix, /cannot be told apart/);
  refuses(
    edit(rawFixed(), (r) => (r.records[2].type = 'detail')),
    /declared twice/,
  );
});

void test('at most one record type is first and one last', () => {
  refuses(
    edit(rawFixed(), (r) => (r.records[1].occurs = 'first')),
    /more than one record type occurs first/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].occurs = 'last')),
    /more than one record type occurs last/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].occurs = 'sometimes')),
    /occurs must be one of/,
  );
});

void test('checks name records and fields that exist, on numbers, in records that occur once', () => {
  refuses(
    edit(rawFixed(), (r) => (r.checks[0].field = 'footer.count')),
    /footer is not a record type/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks[0].field = 'trailer.cnt')),
    /trailer has no field cnt/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks[0].field = 'trailer')),
    /must be <record>\.<field>/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks[0].equals = { count: 'lines' })),
    /not a record type/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks[1].equals = { sum: 'detail.id' })),
    /detail\.id is text/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks[1].equals = { sum: 'detail.nope' })),
    /detail has no field nope/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks[1].equals = { sum: 'lines.amount' })),
    /lines is not a record type/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks[1].field = 'detail.amount')),
    /occurs any number of times/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks[0].equals = { count: 'detail', sum: 'detail.amount' })),
    /exactly one of count and sum/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks[0].equals = {})),
    /exactly one of count and sum/,
  );
  refuses(
    edit(rawFixed(), (r) => delete r.checks[0].equals),
    /equals is required/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks[0].field = 'header.fileDate')),
    /fileDate is date/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.checks = 'x')),
    /checks: must be a list/,
  );
});

void test('field options must make sense for their type', () => {
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[2].align = 'left')),
    /right-aligned/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[2].pad = 'x')),
    /padded with '0' or ' '/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].pad = 'ab')),
    /pad must be one printable/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].align = 'center')),
    /align must be left or right/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].scale = 2)),
    /scale only applies to numbers/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].signed = true)),
    /signed only applies to numbers/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[2].pattern = '[0-9]+')),
    /pattern does not apply to numbers/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[2].scale = 19)),
    /scale must be an integer from 0 to 18/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].type = 'blob')),
    /type must be one of/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].pattern = '(')),
    /not a regular expression/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[0].fields[1].length = 6)),
    /does not fit the date pattern/,
  );
  refuses(
    edit(rawFixed(), (r) => delete r.records[0].fields[1].pattern),
    /a date needs pattern/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[0].fields[1].pattern = 'YYYYMM')),
    /must contain DD exactly once/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[0].fields[1].pattern = 'YYYYMMDDYYYY')),
    /must contain YYYY exactly once/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[0].fields[1].pattern = 'YYMMDD')),
    /must contain YYYY exactly once|unknown character/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[0].fields[1].pattern = 'YYYY*MM*DD')),
    /unknown character/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[0].fields[1].pad = '0')),
    /pad does not apply to dates/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[0].fields[1].enum = ['20261207'])),
    /enum does not apply to dates/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].enum = [])),
    /enum must be a non-empty list/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].enum = [1, 2])),
    /enum must be a non-empty list/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].enum = ['a', 'a'])),
    /lists a value twice/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[2].enum = ['1.5'])),
    /enum value "1\.5" must have exactly 2/,
  );
  refuses(
    edit(rawFixed(), (r) => {
      r.records[1].fields[1].pattern = '[A-Z]+';
      r.records[1].fields[1].enum = ['abc'];
    }),
    /enum value "abc" does not match the pattern/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].required = 'yes')),
    /required must be true or false/,
  );
});

void test('a constant must be a value the field can carry, as a string', () => {
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[0].value = 'DD')),
    /is 2 bytes but the field has 1/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[0].value = 7)),
    /value must be a string/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[0].fields[1].value = '20261340')),
    /value "20261340"/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[2].value = '1.5')),
    /value "1\.5"/,
  );
  // A blank filler is a constant of ''.
  assert.deepEqual(
    checkFormat(
      edit(rawFixed(), (r) => {
        r.records[1].fields[2].length = 6;
        r.records[1].fields.push({ name: 'filler', at: 14, length: 2, value: '' });
      }),
    ),
    [],
  );
});

void test('CSV formats: columns, header, delimiter and quote', () => {
  refuses(
    edit(rawCsv(), (r) => (r.columns = [])),
    /at least one column/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.columns[1].name = 'id')),
    /declared twice/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.columns[0].header = 'amount')),
    /used by two columns/,
  );
  refuses(
    edit(rawCsv(), (r) => {
      r.header = false;
      r.columns[0].header = 'x';
    }),
    /the format has no header line/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.delimiter = '"')),
    /delimiter and quote must differ/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.delimiter = 'ab')),
    /delimiter must be one punctuation character/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.delimiter = 'x')),
    /delimiter must be one punctuation character/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.quote = ' ')),
    /quote must be one punctuation character/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.checks = [])),
    /unknown key "checks"/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.columns[1].pad = '0')),
    /unknown key "pad"/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.columns[1].type = 'date')),
    /a date needs pattern/,
  );
  assert.deepEqual(checkFormat(edit(rawCsv(), (r) => (r.delimiter = '\t'))), []);
  assert.deepEqual(checkFormat(edit(rawCsv(), (r) => ((r.delimiter = ';'), (r.quote = "'")))), []);
});

void test('loadFormat reports every problem, and an XML format needs a schema that loads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-batch-'));
  temps.push(dir);
  assert.throws(() => loadFormat(join(dir, 'missing.yaml')), /does not exist/);
  writeFileSync(join(dir, 'bad.yaml'), 'format: fixed-width\nencoding: ascii\nencoding: utf-8\n');
  assert.throws(() => loadFormat(join(dir, 'bad.yaml')), /not valid YAML/);
  writeFileSync(join(dir, 'two.yaml'), 'format: fixed-width\nencoding: ebcdic\nextra: 1\nrecords: []\n');
  assert.throws(
    () => loadFormat(join(dir, 'two.yaml')),
    (error: Error) =>
      /unknown key "extra"/.test(error.message) &&
      /encoding must be one of/.test(error.message) &&
      /lineEnding is required/.test(error.message),
  );
  writeFileSync(join(dir, 'xml.yaml'), 'format: xml\nencoding: utf-8\nschema: gone.xsd\n');
  assert.throws(() => loadFormat(join(dir, 'xml.yaml')), /schema:/);
  writeFileSync(join(dir, 'broken.xsd'), '<xs:schema');
  writeFileSync(join(dir, 'xml2.yaml'), 'format: xml\nencoding: utf-8\nschema: broken.xsd\n');
  assert.throws(() => loadFormat(join(dir, 'xml2.yaml')), /schema:/);
  writeFileSync(join(dir, 'list.yaml'), '- a\n- b\n');
  assert.throws(() => loadFormat(join(dir, 'list.yaml')), /must be a YAML mapping/);
});

void test('a pattern is checked on its own before it is anchored: a pattern that closes the wrapper group is refused', () => {
  const broken = 'TR-[0-9]+)|(?:BAD';
  refuses(
    edit(rawCsv(), (r) => (r.columns[0].pattern = broken)),
    /pattern .* is not a regular expression/,
  );
  refuses(
    edit(rawFixed(), (r) => (r.records[1].fields[1].pattern = broken)),
    /is not a regular expression/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.columns[0].pattern = '(')),
    /is not a regular expression/,
  );
  assert.deepEqual(checkFormat(edit(rawCsv(), (r) => (r.columns[0].pattern = 'TR-[0-9]+|BAD'))), []);
  // An alternation inside the pattern stays anchored as a whole.
  const alternation = compile(edit(rawCsv(), (r) => (r.columns[0].pattern = 'TR-[0-9]+|BAD')));
  assert.equal(alternation.format, 'csv');
});

void test('null delimiter and quote are refused, like any other wrong value', () => {
  refuses(
    edit(rawCsv(), (r) => (r.delimiter = null)),
    /delimiter must be one punctuation character/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.quote = null)),
    /quote must be one punctuation character/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.delimiter = 5)),
    /delimiter must be one punctuation character/,
  );
});

void test('constants, enum values and CSV headers must be writable in the format encoding, and enum values must fit the field', () => {
  const ascii = (change: (field: Record<string, unknown>) => void) =>
    edit(rawFixed(), (r) => {
      change(r.records[1].fields[1] as Record<string, unknown>);
    });
  refuses(
    ascii((f) => (f.value = 'café')),
    /value "café" contains "é" \(U\+00E9\), which ascii cannot hold/,
  );
  assert.deepEqual(
    checkFormat(
      edit(
        ascii((f) => (f.value = 'café')),
        (r) => (r.encoding = 'latin1'),
      ),
    ),
    [],
    'the same constant is fine in latin1',
  );
  refuses(
    ascii((f) => ((f.type = 'code'), (f.length = 3), (f.enum = ['OK', 'TOOLONG']))),
    /enum value "TOOLONG" is 7 bytes but the field has 3/,
  );
  refuses(
    ascii((f) => ((f.pad = '0'), (f.align = 'left'), (f.enum = ['A0']))),
    /enum value "A0" begins or ends with the pad character/,
  );
  refuses(
    ascii((f) => (f.enum = ['café'])),
    /enum value "café" contains/,
  );
  // Lengths are bytes: five bytes of UTF-8 do not fit four.
  refuses(
    edit(
      ascii((f) => ((f.length = 4), (f.enum = ['café']))),
      (r) => ((r.encoding = 'utf-8'), (r.records[1].fields[2].at = 6), (r.records[1].fields[2].length = 8)),
    ),
    /enum value "café" is 5 bytes but the field has 4/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.columns[0].header = 'café')),
    /header "café" contains/,
  );
  refuses(
    edit(rawCsv(), (r) => (r.columns[0].enum = ['café'])),
    /enum value "café" contains/,
  );
  assert.deepEqual(checkFormat(edit(rawCsv(), (r) => ((r.encoding = 'utf-8'), (r.columns[0].header = 'café')))), []);
});

void test('loadFormat refuses a schema that is not an XML Schema, and loadFormatChecked one that does not compile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-batch-'));
  temps.push(dir);
  const format = (xsd: string) => {
    writeFileSync(join(dir, 'x.xsd'), xsd);
    writeFileSync(join(dir, 'x.format.yaml'), 'format: xml\nencoding: utf-8\nschema: x.xsd\n');
    return join(dir, 'x.format.yaml');
  };
  assert.throws(
    () => loadFormat(format('<notASchema/>')),
    /x\.xsd is not an XML Schema: its root element is notASchema/,
  );
  assert.throws(
    () => loadFormat(format('<schema xmlns="urn:other"/>')),
    /is not an XML Schema/,
    'the namespace counts, not just the name',
  );
  const undefinedType =
    '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="A" type="xs:nope"/></xs:schema>';
  // The sync loader cannot compile; the checked one does, and says why.
  assert.equal(loadFormat(format(undefinedType)).format, 'xml');
  await assert.rejects(
    loadFormatChecked(format(undefinedType)),
    /does not compile[\s\S]*does not resolve to a\(n\) type definition/,
  );
  await assert.rejects(loadFormatChecked(format('<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"')), /schema:/);
  assert.equal((await loadFormatChecked(`${FILES}/notice.format.yaml`)).format, 'xml');
  assert.equal(await schemaProblem(await loadFormatChecked(`${FILES}/settlement.format.yaml`)), undefined);
  // An imported schema that is not a schema is refused too.
  writeFileSync(
    join(dir, 'main.xsd'),
    '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:include schemaLocation="inc.xsd"/></xs:schema>',
  );
  writeFileSync(join(dir, 'inc.xsd'), '<nope/>');
  writeFileSync(join(dir, 'inc.format.yaml'), 'format: xml\nencoding: utf-8\nschema: main.xsd\n');
  assert.throws(() => loadFormat(join(dir, 'inc.format.yaml')), /inc\.xsd is not an XML Schema/);
});
