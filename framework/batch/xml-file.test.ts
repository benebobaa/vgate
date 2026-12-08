import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseFile, renderFile, validateFile } from './file.ts';
import { loadFormat, type XmlFormat } from './format.ts';
import { forLibxml } from './xml-file.ts';
import { FILES } from './testkit.ts';

const notice = loadFormat(`${FILES}/notice.format.yaml`) as XmlFormat;
const body = (amount: string) => `<Notice xmlns="urn:example:notice"><id>N-1</id><amount>${amount}</amount></Notice>`;
const withDeclaration = (encoding: string, amount = '12.50') =>
  `<?xml version="1.0" encoding="${encoding}"?>\n${body(amount)}\n`;
const reasons = async (text: string | Buffer, format: XmlFormat = notice) =>
  (await validateFile(format, Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8'))).map((e) => e.reason);

void test('a file valid against the schema passes', async () => {
  assert.deepEqual(await reasons(readFileSync(`${FILES}/notice-ok.xml`)), []);
  assert.deepEqual((await parseFile(notice, Buffer.from(body('1.00')))).records, []);
});

void test('a file that breaks the schema, or is not XML, fails with the reasons and line numbers', async () => {
  const wrong = await validateFile(notice, Buffer.from(`<?xml version="1.0"?>\n${body('-1')}\n`));
  assert.ok(wrong.length > 0);
  assert.equal(wrong[0].line, 2);
  assert.notDeepEqual(await reasons(body('1.234')), []);
  assert.notDeepEqual(await reasons(body('abc')), []);
  assert.notDeepEqual(await reasons('<Notice xmlns="urn:example:notice"><id>1</id></Notice>'), []);
  assert.match((await reasons('<Notice'))[0], /not well-formed/);
  assert.notDeepEqual(await reasons('<Other/>'), []);
  assert.deepEqual(await reasons(Buffer.alloc(0)), ['the file is empty']);
});

void test('the declared encoding is held to the bytes and to the XML declaration', async () => {
  assert.deepEqual(await reasons(withDeclaration('UTF-8')), []);
  assert.match(
    (await reasons(withDeclaration('ISO-8859-1')))[0],
    /XML declaration says encoding ISO-8859-1 but the format says utf-8/,
  );
  const latin1 = { ...notice, encoding: 'latin1' } as XmlFormat;
  assert.deepEqual(await reasons(Buffer.from(withDeclaration('ISO-8859-1'), 'latin1'), latin1), []);
  assert.match((await reasons(Buffer.from(body('1.00'), 'latin1'), latin1))[0], /needs an XML declaration/);
  assert.match((await reasons(withDeclaration('UTF-8'), latin1))[0], /says encoding UTF-8 but the format says latin1/);
  const ascii = { ...notice, encoding: 'ascii' } as XmlFormat;
  assert.deepEqual(await reasons(withDeclaration('US-ASCII'), ascii), []);
  assert.match((await reasons(Buffer.from([0x3c, 0xe9]), ascii))[0], /not ASCII/);
  assert.match((await reasons(Buffer.from([0x3c, 0xe9])))[0], /not valid UTF-8/);
  assert.match(
    (await reasons(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body('1.00'))])))[0],
    /byte order mark/,
  );
});

void test('a schema that cannot be applied is an error, never a pass', async () => {
  const gone = { ...notice, schema: `${FILES}/no-such.xsd` } as XmlFormat;
  const found = await reasons(body('1.00'), gone);
  assert.equal(found.length, 1);
  assert.match(found[0], /could not be applied/);
});

void test('an XML folder takes no records', () => {
  assert.throws(() => renderFile(notice, [{ id: 'N-1' }]), /an XML file has no records/);
});

// A latin1 file is decoded once by us; libxml2 must not decode it again (it is handed UTF-8 text, so the declaration
// it sees says UTF-8). With café, a double decode makes 5 characters of 4 and "cafÃ©" of "café".
const word = (name: string, encoding = 'latin1'): XmlFormat => ({
  format: 'xml',
  encoding: encoding as XmlFormat['encoding'],
  schema: `${FILES}/${name}`,
});
const doc = (value: string, declared = 'ISO-8859-1') =>
  `<?xml version="1.0" encoding="${declared}"?>\n<Doc xmlns="urn:example:word"><word>${value}</word></Doc>\n`;
const latin1 = (text: string, declared?: string) => Buffer.from(doc(text, declared), 'latin1');

void test('a latin1 file with non-ASCII text is judged on the characters it holds, not on their UTF-8 bytes', async () => {
  const cafe = word('word-enum-cafe.xsd');
  assert.deepEqual(await reasons(latin1('café'), cafe), [], 'café matches an enumeration of café');
  assert.notDeepEqual(await reasons(latin1('cafe'), cafe), []);
  assert.notDeepEqual(await reasons(latin1('cafÃ©'), cafe), [], 'the mojibake text is not café');
  const four = word('word-length4.xsd');
  assert.deepEqual(await reasons(latin1('café'), four), [], 'café is 4 characters, not 5');
  const five = await reasons(latin1('cafés'), four);
  assert.match(five.join('\n'), /length of '5'/, 'cafés is 5 characters, not 6');
  // The other way round: a schema that spells the mojibake must not be satisfied by a real café.
  const mojibake = word('word-enum-mojibake.xsd');
  assert.notDeepEqual(await reasons(latin1('café'), mojibake), [], 'no false pass through a double decode');
  assert.deepEqual(await reasons(latin1('cafÃ©'), mojibake), []);
});

void test('every declared alias of latin1 is accepted, and libxml2 is never asked to decode it', async () => {
  const cafe = word('word-enum-cafe.xsd');
  for (const alias of ['ISO-8859-1', 'iso-8859-1', 'latin1', 'LATIN1', 'iso8859-1', 'iso_8859-1'])
    assert.deepEqual(await reasons(latin1('café', alias), cafe), [], alias);
  assert.match(
    (await reasons(latin1('café', 'windows-1252'), cafe))[0],
    /says encoding windows-1252 but the format says latin1/,
  );
  assert.deepEqual(await reasons(Buffer.from(doc('café', 'UTF-8'), 'utf8'), word('word-enum-cafe.xsd', 'utf-8')), []);
  assert.deepEqual(await reasons(Buffer.from(doc('café', 'UTF-8'), 'utf8'), word('word-length4.xsd', 'utf-8')), []);
  assert.notDeepEqual(await reasons(Buffer.from(doc('cafés', 'UTF-8'), 'utf8'), word('word-length4.xsd', 'utf-8')), []);
});

void test('forLibxml rewrites only the XML declaration', () => {
  assert.equal(forLibxml(`<?xml version="1.0" encoding='latin1'?><a/>`), `<?xml version="1.0" encoding="UTF-8"?><a/>`);
  assert.equal(forLibxml('<?xml version="1.0"?><a/>'), '<?xml version="1.0"?><a/>');
  assert.equal(
    forLibxml('<?xml version="1.0" encoding="ISO-8859-1"?><a>encoding="x"</a>'),
    '<?xml version="1.0" encoding="UTF-8"?><a>encoding="x"</a>',
  );
});
