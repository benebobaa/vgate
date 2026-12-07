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

void test('local-name paths compile to the XPath WireMock evaluates', () => {
  assert.equal(
    localPathXPath('Req/customer/id'),
    "//*[local-name()='Req']/*[local-name()='customer']/*[local-name()='id']/text()",
  );
  assert.deepEqual(xmlBodyPatterns({ 'Req/id': 7 }), [
    { matchesXPath: { expression: "//*[local-name()='Req']/*[local-name()='id']/text()", equalTo: '7' } },
  ]);
  for (const bad of ['', 'a//b', 'ns:a', 'a[1]', "a/b'c", '/a'])
    assert.throws(() => parseLocalPath(bad), /not a local-name path/);
});

void test('XML that is not well-formed throws', () => {
  assert.throws(() => parseXml('<a><b></a>'), /not well-formed/);
  assert.throws(() => parseXml(''), /not well-formed|no root/);
});
