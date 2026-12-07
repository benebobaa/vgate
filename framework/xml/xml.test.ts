import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import {
  loadSchemaSet,
  localPathXPath,
  localValue,
  parseLocalPath,
  parseXml,
  selectLocal,
  serializeXml,
  validateXsd,
  xmlBodyPatterns,
  xmlMatches,
  xpathLiteral,
} from './xml.ts';

const schema = resolve(import.meta.dirname, 'testdata/transfer.xsd');
const transfer = (amount: string, extra = '') =>
  `<t:Transfer xmlns:t="urn:example:transfer"><t:id>tr-1</t:id><t:amount>${amount}</t:amount>${extra}</t:Transfer>`;

void test('a valid message passes its schema, imports included', async () => {
  assert.deepEqual(await validateXsd(transfer('10.50'), schema), []);
});

void test('a message that breaks an imported type, adds an element or is not XML fails with reasons', async () => {
  assert.notDeepEqual(await validateXsd(transfer('-1'), schema), []);
  assert.notDeepEqual(await validateXsd(transfer('1.234'), schema), []);
  assert.notDeepEqual(await validateXsd(transfer('1.00', '<t:note>x</t:note>'), schema), []);
  const broken = await validateXsd('<t:Transfer', schema);
  assert.match(broken[0], /not well-formed/);
  // An element the schema does not declare globally is refused, not ignored.
  assert.notDeepEqual(await validateXsd('<Other/>', schema), []);
});

void test('a schemaLocation that is a URL is refused, never fetched', () => {
  assert.throws(() => loadSchemaSet(resolve(import.meta.dirname, 'testdata/url-import.xsd')), /is a URL/);
});

void test('local-name paths ignore namespaces, select descendants then children', () => {
  const doc = parseXml(
    `<s:Envelope xmlns:s="urn:soap"><s:Body><k:Req xmlns:k="urn:k"><k:customer><k:id>c-1</k:id></k:customer></k:Req></s:Body></s:Envelope>`,
  );
  assert.equal(localValue(doc, 'Req/customer/id'), 'c-1');
  assert.equal(localValue(doc, 'customer/id'), 'c-1');
  assert.equal(localValue(doc, 'Req/id'), undefined); // id is not a child of Req
  assert.equal(selectLocal(doc, 'id').length, 1);
  assert.ok(xmlMatches(doc, { 'Req/customer/id': 'c-1' }));
  assert.ok(!xmlMatches(doc, { 'Req/customer/id': 'c-2' }));
  assert.match(serializeXml(selectLocal(doc, 'Req')[0]), /^<k:Req xmlns:k="urn:k">/);
});

void test('local-name paths compare XPath string-values (descendant text and CDATA, ignoring comments)', () => {
  const doc = parseXml(
    `<k:Req xmlns:k="urn:k"><k:id>cmt-<!-- split -->1</k:id><k:nested><k:a>foo</k:a><!-- x --><k:b><![CDATA[bar]]></k:b></k:nested></k:Req>`,
  );
  assert.equal(localValue(doc, 'Req/id'), 'cmt-1');
  assert.equal(localValue(doc, 'Req/nested'), 'foobar');
  assert.ok(xmlMatches(doc, { 'Req/id': 'cmt-1', 'Req/nested': 'foobar' }));
});

void test('local-name paths compile to the XPath WireMock evaluates, with safe XPath string literals', () => {
  assert.equal(
    localPathXPath('Req/customer/id'),
    "//*[local-name()='Req']/*[local-name()='customer']/*[local-name()='id']",
  );
  assert.deepEqual(xmlBodyPatterns({ 'Req/id': 7 }), [
    { matchesXPath: "//*[local-name()='Req']/*[local-name()='id'][.='7']" },
  ]);
  assert.equal(xpathLiteral("O'Brien"), '"O\'Brien"');
  assert.equal(xpathLiteral('a"b'), "'a\"b'");
  assert.equal(xpathLiteral(`a'b"c`), `concat('a',"'",'b"c')`);
  assert.equal(xpathLiteral(`'"`), `concat("'",'"')`);
  assert.deepEqual(xmlBodyPatterns({ 'Req/name': `O'Brien "Jr"` }), [
    {
      matchesXPath: `//*[local-name()='Req']/*[local-name()='name'][.=concat('O',"'",'Brien "Jr"')]`,
    },
  ]);
  for (const bad of ['', 'a//b', 'ns:a', 'a[1]', "a/b'c", '/a'])
    assert.throws(() => parseLocalPath(bad), /not a local-name path/);
});

void test('XML that is not well-formed throws (including bare ampersands outside CDATA/comments)', () => {
  assert.throws(() => parseXml('<a><b></a>'), /not well-formed/);
  assert.throws(() => parseXml(''), /not well-formed|no root/);
  assert.throws(() => parseXml('<a>A & B</a>'), /unescaped "&"/);
  assert.throws(() => parseXml('<a>A&B</a>'), /unescaped "&"/);
  assert.doesNotThrow(() => parseXml('<a>A &amp; B <!-- & --> <![CDATA[x & y]]></a>'));
});
