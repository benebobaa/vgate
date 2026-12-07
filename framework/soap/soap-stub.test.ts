import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import type { SoapStubDependency } from '../deps/legacy-config.ts';
import type { StubRecord } from '../deps/stubs.ts';
import { buildEnvelope, parseEnvelope } from './envelope.ts';
import {
  SoapStub,
  soapCoverage,
  soapStubViolations,
  soapWireMockRequest,
  StubViolation,
  type SoapCallsQuery,
  type SoapStubSpec,
} from './soap-stub.ts';
import { WsdlContract } from './wsdl.ts';

const SCREENING_WSDL = resolve(import.meta.dirname, 'testdata/screening.wsdl');
const SCREENING_12_WSDL = resolve(import.meta.dirname, 'testdata/screening-soap12.wsdl');
const DUAL_WSDL = resolve(import.meta.dirname, 'testdata/dual-screening.wsdl');
const HEADERS_WSDL = resolve(import.meta.dirname, 'testdata/ping-headers.wsdl');
const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';

const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

const VALID_RESPONSE =
  '<ScreenCustomerResponse xmlns="urn:example:screening">' +
  '<screeningId>scr-100</screeningId><decision>CLEAR</decision>' +
  '</ScreenCustomerResponse>';

const VALID_FAULT_DETAIL =
  '<UnknownCustomerFault xmlns="urn:example:screening">' +
  '<customerId>cus-999</customerId><reason>unknown customer</reason>' +
  '</UnknownCustomerFault>';

const screenRequest = (customerId: string, extra = '', country = 'SG') =>
  `<kyc:ScreenCustomerRequest xmlns:kyc="urn:example:screening">` +
  `<kyc:customerId>${customerId}</kyc:customerId>` +
  `<kyc:fullName>Ayu Lestari</kyc:fullName>` +
  `<kyc:country>${country}</kyc:country>${extra}` +
  `</kyc:ScreenCustomerRequest>`;

const SOAP11_HEADERS = {
  'Content-Type': 'text/xml; charset=utf-8',
  SOAPAction: '"urn:example:screening/ScreenCustomer"',
};

/** Evaluates WireMock Java regex with leading `(?i:...)` prefix group (supporting nested parens) in JS. */
function testJavaCaseInsensitivePrefixPattern(pattern: string, input: string): boolean {
  if (!pattern.startsWith('(?i:')) return new RegExp(pattern).test(input);
  let depth = 0;
  let end = -1;
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] === '\\') {
      i += 1;
      continue;
    }
    if (pattern[i] === '(') depth += 1;
    else if (pattern[i] === ')') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > 4, `unbalanced (?i:...) in ${pattern}`);
  const ciPrefix = pattern.slice(4, end);
  const csSuffix = pattern.slice(end + 1);
  const prefixMatch = new RegExp(ciPrefix, 'i').exec(input);
  if (!prefixMatch || prefixMatch.index !== 0) return false;
  return new RegExp(`^${csSuffix}`).test(input.slice(prefixMatch[0].length));
}

describe('soapStubViolations: a SOAP stub may never lie about the provider', () => {
  const contract = WsdlContract.load(SCREENING_WSDL);
  const contract12 = WsdlContract.load(SCREENING_12_WSDL);
  const headersContract = WsdlContract.load(HEADERS_WSDL);
  const match = { 'ScreenCustomerRequest/customerId': 'cus-1' };

  it('accepts a conforming response body and a documented fault with conforming detail', async () => {
    assert.deepEqual(
      await soapStubViolations(contract, { operation: 'ScreenCustomer', match, body: VALID_RESPONSE }),
      [],
    );
    assert.deepEqual(
      await soapStubViolations(contract, {
        operation: 'ScreenCustomer',
        match,
        fault: { name: 'UnknownCustomer', detail: VALID_FAULT_DETAIL, code: 'soap:Client' },
      }),
      [],
    );
    assert.deepEqual(
      await soapStubViolations(contract12, {
        operation: 'ScreenCustomer',
        match,
        fault: { name: 'UnknownCustomer', detail: VALID_FAULT_DETAIL, code: 'soap:Sender' },
      }),
      [],
    );
  });

  it('refuses an unknown operation', async () => {
    const [v] = await soapStubViolations(contract, { operation: 'DeleteCustomer', match, body: VALID_RESPONSE });
    assert.match(v, /not an operation.*ScreenCustomer, GetScreeningStatus/);
  });

  it('refuses an empty match, empty match values, and invalid local-name match keys', async () => {
    const [empty] = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match: {},
      body: VALID_RESPONSE,
    });
    assert.match(empty, /match is empty/);

    // Probe p3 case D: empty-string match value is refused.
    const [emptyVal] = await soapStubViolations(contract12, {
      operation: 'ScreenCustomer',
      match: { 'ScreenCustomerRequest/customerId': '' },
      body: VALID_RESPONSE,
    });
    assert.match(emptyVal, /must not be empty/);

    for (const badKey of ['', 'ns:customerId', '//customerId', 'a[1]', 'ScreenCustomerRequest//customerId']) {
      const violations = await soapStubViolations(contract, {
        operation: 'ScreenCustomer',
        match: { [badKey]: 'cus-1' },
        body: VALID_RESPONSE,
      });
      assert.ok(violations.length > 0, `expected violation for key "${badKey}"`);
      assert.match(violations[0], /not a local-name path/);
    }
  });

  it('refuses invalid fault codes per SOAP version (probe p3 case C)', async () => {
    const [wrong12] = await soapStubViolations(contract12, {
      operation: 'ScreenCustomer',
      match,
      fault: { name: 'UnknownCustomer', detail: VALID_FAULT_DETAIL, code: 'soap:Client' },
    });
    assert.match(wrong12, /fault code "soap:Client" is not valid for SOAP 1\.2/);

    const [nonsense] = await soapStubViolations(contract12, {
      operation: 'ScreenCustomer',
      match,
      fault: { name: 'UnknownCustomer', detail: VALID_FAULT_DETAIL, code: 'tns:Whatever' },
    });
    assert.match(nonsense, /fault code "tns:Whatever" is not valid for SOAP 1\.2/);

    const [wrong11] = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
      fault: { name: 'UnknownCustomer', detail: VALID_FAULT_DETAIL, code: 'soap:Sender' },
    });
    assert.match(wrong11, /fault code "soap:Sender" is not valid for SOAP 1\.1/);
  });

  it('enforces declared output SOAP headers on stub specs and refuses undeclared or schema-invalid ones', async () => {
    const pingMatch = { 'PingRequest/id': 'p-1' };
    const pingRes = '<PingResponse xmlns="urn:example:ping"><ok>true</ok></PingResponse>';
    const validTrace = '<Trace xmlns="urn:example:ping"><traceId>tr-1</traceId></Trace>';

    // PingWithTrace requires Trace output header.
    const [missing] = await soapStubViolations(headersContract, {
      operation: 'PingWithTrace',
      match: pingMatch,
      body: pingRes,
    });
    assert.match(missing, /requires output SOAP header/);

    // Invalid XSD inside Trace header is refused.
    const invalidTrace = await soapStubViolations(headersContract, {
      operation: 'PingWithTrace',
      match: pingMatch,
      body: pingRes,
      headers: ['<Trace xmlns="urn:example:ping"><bogus/></Trace>'],
    });
    assert.ok(invalidTrace.some((v) => v.includes('output SOAP header')));

    // Undeclared header on an operation with no output headers is refused.
    const [undeclared] = await soapStubViolations(headersContract, {
      operation: 'Ping',
      match: pingMatch,
      body: pingRes,
      headers: [validTrace],
    });
    assert.match(undeclared, /declares no output SOAP headers/);

    // Valid Trace header passes.
    assert.deepEqual(
      await soapStubViolations(headersContract, {
        operation: 'PingWithTrace',
        match: pingMatch,
        body: pingRes,
        headers: [validTrace],
      }),
      [],
    );
  });

  it('refuses a response body whose root element is another operation output or has the wrong namespace', async () => {
    const wrongOp = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
      body: '<GetScreeningStatusResponse xmlns="urn:example:screening"><screeningId>s1</screeningId><decision>CLEAR</decision></GetScreeningStatusResponse>',
    });
    assert.match(wrongOp[0], /does not match ScreenCustomer output element/);

    const wrongNs = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
      body: '<ScreenCustomerResponse><screeningId>s1</screeningId><decision>CLEAR</decision></ScreenCustomerResponse>',
    });
    assert.match(wrongNs[0], /does not match ScreenCustomer output element/);
  });

  it('refuses a response body that fails XSD validation (bad enum, missing required element, unknown extra element, malformed XML)', async () => {
    const badEnum = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
      body: '<ScreenCustomerResponse xmlns="urn:example:screening"><screeningId>s1</screeningId><decision>APPROVED</decision></ScreenCustomerResponse>',
    });
    assert.ok(badEnum.length > 0);

    const extraField = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
      body: '<ScreenCustomerResponse xmlns="urn:example:screening"><screeningId>s1</screeningId><decision>CLEAR</decision><bonus>1</bonus></ScreenCustomerResponse>',
    });
    assert.ok(extraField.length > 0, 'unknown extra element must be refused');

    const malformed = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
      body: '<ScreenCustomerResponse',
    });
    assert.match(malformed[0], /not well-formed/);
  });

  it('refuses an undocumented fault name, a wrong fault detail element, or a fault detail breaking the XSD', async () => {
    const unknownFault = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
      fault: { name: 'RateLimited', detail: VALID_FAULT_DETAIL },
    });
    assert.match(unknownFault[0], /fault "RateLimited" is not documented for ScreenCustomer/);

    const wrongDetailEl = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
      fault: {
        name: 'UnknownCustomer',
        detail:
          '<InvalidDocumentFault xmlns="urn:example:screening"><field>id</field><message>bad</message></InvalidDocumentFault>',
      },
    });
    assert.match(wrongDetailEl[0], /does not match documented detail element/);

    const invalidDetailXsd = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
      fault: {
        name: 'UnknownCustomer',
        detail:
          '<UnknownCustomerFault xmlns="urn:example:screening"><customerId>x</customerId><reason>short id</reason></UnknownCustomerFault>',
      },
    });
    assert.ok(invalidDetailXsd.length > 0, 'customerId shorter than minLength 3 must fail XSD');
  });

  it('refuses specs with both body and fault, or neither, or negative delayMs', async () => {
    const both = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
      body: VALID_RESPONSE,
      fault: { name: 'UnknownCustomer', detail: VALID_FAULT_DETAIL },
    } as unknown as SoapStubSpec);
    assert.match(both[0], /not both/);

    const neither = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
    } as unknown as SoapStubSpec);
    assert.match(neither[0], /either body or fault/);

    const badDelay = await soapStubViolations(contract, {
      operation: 'ScreenCustomer',
      match,
      body: VALID_RESPONSE,
      delayMs: -5,
    });
    assert.match(badDelay[0], /delayMs/);
  });
});

describe('soapWireMockRequest: WireMock request matchers for SOAP 1.1 and 1.2', () => {
  it('matches SOAP 1.1 Content-Type text/xml, SOAPAction, namespace-aware Envelope/Body/input XPath, and string-value match predicate', () => {
    const contract = WsdlContract.load(SCREENING_WSDL);
    const op = contract.operation('ScreenCustomer')!;
    const req = soapWireMockRequest(op, { 'ScreenCustomerRequest/customerId': 'cus-1' });
    assert.equal(req.method, 'POST');
    assert.equal(req.urlPath, '/soap/screening');
    const hdrs = req.headers as { 'Content-Type': { matches: string }; SOAPAction: { matches: string } };
    assert.equal(testJavaCaseInsensitivePrefixPattern(hdrs['Content-Type'].matches, 'text/xml; charset=utf-8'), true);
    assert.equal(testJavaCaseInsensitivePrefixPattern(hdrs['Content-Type'].matches, 'TEXT/XML'), true);
    assert.equal(testJavaCaseInsensitivePrefixPattern(hdrs['Content-Type'].matches, 'application/json'), false);
    assert.equal(testJavaCaseInsensitivePrefixPattern(hdrs['Content-Type'].matches, 'application/soap+xml'), false);

    const actionRegex = new RegExp(hdrs.SOAPAction.matches);
    assert.equal(actionRegex.test('urn:example:screening/ScreenCustomer'), true);
    assert.equal(actionRegex.test('"urn:example:screening/ScreenCustomer"'), true);
    assert.equal(actionRegex.test('"urn:example:screening/ScreenCustomer'), false);
    assert.equal(actionRegex.test('"urn:example:screening/GetScreeningStatus"'), false);

    assert.deepEqual(req.bodyPatterns, [
      {
        matchesXPath:
          "/*[local-name()='Envelope' and namespace-uri()='http://schemas.xmlsoap.org/soap/envelope/']" +
          "/*[local-name()='Body' and namespace-uri()='http://schemas.xmlsoap.org/soap/envelope/']" +
          "/*[local-name()='ScreenCustomerRequest' and namespace-uri()='urn:example:screening']",
        xPathNamespaces: { s: 'http://schemas.xmlsoap.org/soap/envelope/' },
      },
      {
        matchesXPath: "//*[local-name()='ScreenCustomerRequest']/*[local-name()='customerId'][.='cus-1']",
      },
    ]);
  });

  it('matches SOAP 1.2 Content-Type action parameter against real header values and enforces namespace-uri() for SOAP 1.2', () => {
    const contract = WsdlContract.load(SCREENING_12_WSDL);
    const op = contract.operation('ScreenCustomer')!;
    const req = soapWireMockRequest(op, { 'ScreenCustomerRequest/customerId': 'cus-1' });
    assert.equal(req.urlPath, '/soap12/screening');
    const pattern = (req.headers as { 'Content-Type': { matches: string } })['Content-Type'].matches;

    assert.equal(
      testJavaCaseInsensitivePrefixPattern(
        pattern,
        'application/soap+xml; charset=utf-8; action="urn:example:screening/ScreenCustomer"',
      ),
      true,
    );
    assert.equal(
      testJavaCaseInsensitivePrefixPattern(
        pattern,
        'APPLICATION/SOAP+XML; ACTION=urn:example:screening/ScreenCustomer; charset=utf-8',
      ),
      true,
    );
    assert.equal(
      testJavaCaseInsensitivePrefixPattern(
        pattern,
        'application/soap+xml; action="urn:example:screening/ScreenCustomer"',
      ),
      true,
    );
    // Rejects wrong action, case-mismatched action, missing action, decoy x-action, or SOAP 1.1 text/xml.
    assert.equal(
      testJavaCaseInsensitivePrefixPattern(
        pattern,
        'application/soap+xml; charset=utf-8; action="urn:example:screening/Other"',
      ),
      false,
    );
    assert.equal(
      testJavaCaseInsensitivePrefixPattern(
        pattern,
        'application/soap+xml; charset=utf-8; action="URN:EXAMPLE:SCREENING/ScreenCustomer"',
      ),
      false,
    );
    assert.equal(testJavaCaseInsensitivePrefixPattern(pattern, 'application/soap+xml; charset=utf-8'), false);
    assert.equal(
      testJavaCaseInsensitivePrefixPattern(
        pattern,
        'application/soap+xml; x-action="urn:example:screening/ScreenCustomer"',
      ),
      false,
    );
    assert.equal(
      testJavaCaseInsensitivePrefixPattern(
        pattern,
        'text/xml; charset=utf-8; action="urn:example:screening/ScreenCustomer"',
      ),
      false,
    );
    assert.match(
      String((req.bodyPatterns as Array<{ matchesXPath: string }>)[0].matchesXPath),
      /namespace-uri\(\)='http:\/\/www\.w3\.org\/2003\/05\/soap-envelope'/,
    );
  });
});

interface FakeJournalEntry {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

async function withFakeWireMock(
  journal: FakeJournalEntry[],
  fn: (ctx: {
    adminUrl: string;
    mappings: Array<{ id: string; body: Record<string, unknown> }>;
    deleted: string[];
    findQueries: Array<Record<string, unknown>>;
  }) => Promise<void>,
): Promise<void> {
  const mappings: Array<{ id: string; body: Record<string, unknown> }> = [];
  const deleted: string[] = [];
  const findQueries: Array<Record<string, unknown>> = [];
  let nextId = 1;

  const readBody = async (req: IncomingMessage): Promise<string> => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    return raw;
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const raw = await readBody(req);
      if (req.method === 'POST' && req.url === '/__admin/mappings') {
        const id = `map-${nextId++}`;
        mappings.push({ id, body: JSON.parse(raw) as Record<string, unknown> });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id }));
        return;
      }
      if (req.method === 'DELETE' && req.url?.startsWith('/__admin/mappings/')) {
        deleted.push(req.url.slice('/__admin/mappings/'.length));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      if (req.method === 'POST' && req.url === '/__admin/requests/find') {
        const query = JSON.parse(raw) as Record<string, unknown>;
        findQueries.push(query);
        const matching = journal.filter((entry) => entry.url === query.urlPath && entry.method === query.method);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ requests: matching }));
        return;
      }
      res.writeHead(404);
      res.end();
    })();
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address() as AddressInfo;
  try {
    await fn({ adminUrl: `http://127.0.0.1:${port}`, mappings, deleted, findQueries });
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

describe('SoapStub: stub(), remove(), cleanup(), calls() and coverage', () => {
  it('registers WireMock mappings for response and fault, records onStub, and removes mappings on remove()/cleanup()', async () => {
    await withFakeWireMock([], async ({ adminUrl, mappings, deleted }) => {
      const records: StubRecord[] = [];
      const dep: SoapStubDependency = { kind: 'soap-stub', adminUrl, contract: SCREENING_WSDL };
      const stub = SoapStub.forDependency('kyc', dep, (r) => records.push(r));

      const h1 = await stub.stub(
        { operation: 'ScreenCustomer', match: { 'ScreenCustomerRequest/customerId': 'cus-1' }, body: VALID_RESPONSE },
        150,
      );
      const h2 = await stub.stub({
        operation: 'ScreenCustomer',
        match: { 'ScreenCustomerRequest/customerId': 'cus-2' },
        fault: { name: 'UnknownCustomer', detail: VALID_FAULT_DETAIL },
      });

      assert.equal(mappings.length, 2);
      const resp1 = mappings[0].body.response as {
        status: number;
        headers: Record<string, string>;
        body: string;
        fixedDelayMilliseconds?: number;
      };
      assert.equal(resp1.status, 200);
      assert.equal(resp1.headers['Content-Type'], 'text/xml; charset=utf-8');
      assert.equal(resp1.fixedDelayMilliseconds, 150);
      assert.equal(parseEnvelope(resp1.body, '1.1').kind, 'payload');

      const resp2 = mappings[1].body.response as { status: number; headers: Record<string, string>; body: string };
      assert.equal(resp2.status, 500);
      assert.equal(resp2.headers['Content-Type'], 'text/xml; charset=utf-8');
      const parsedFault = parseEnvelope(resp2.body, '1.1');
      assert.equal(parsedFault.kind, 'fault');
      assert.equal(parsedFault.fault.detail?.localName, 'UnknownCustomerFault');

      assert.deepEqual(records, [
        { dependency: 'kyc', operation: 'ScreenCustomer', status: 'response' },
        { dependency: 'kyc', operation: 'ScreenCustomer', status: 'fault:UnknownCustomer' },
      ]);

      await h1.remove();
      assert.deepEqual(deleted, [h1.id]);
      await stub.cleanup();
      assert.deepEqual(deleted, [h1.id, h2.id]);
    });
  });

  it('calls() requires a non-empty match (blocker: isolation under parallel workers, probe p3 cases B/B2)', async () => {
    const journal: FakeJournalEntry[] = [
      {
        method: 'POST',
        url: '/soap/screening',
        headers: SOAP11_HEADERS,
        body: buildEnvelope('1.1', screenRequest('other-test')),
      },
    ];
    await withFakeWireMock(journal, async ({ adminUrl }) => {
      const stub = SoapStub.forDependency('kyc', { kind: 'soap-stub', adminUrl, contract: SCREENING_WSDL });
      await assert.rejects(
        () => stub.calls({ operation: 'ScreenCustomer' } as unknown as SoapCallsQuery),
        /Invalid calls\(\) match/,
      );
      await assert.rejects(() => stub.calls({ operation: 'ScreenCustomer', match: {} }), /match is empty/);
      await assert.rejects(
        () => stub.calls({ operation: 'ScreenCustomer', match: { 'ScreenCustomerRequest/customerId': '' } }),
        /must not be empty/,
      );
    });
  });

  it('cleanup() validates requests matching every created stub and throws StubViolation AFTER deleting mappings', async () => {
    const journal: FakeJournalEntry[] = [
      {
        method: 'POST',
        url: '/soap/screening',
        headers: SOAP11_HEADERS,
        body: buildEnvelope('1.1', screenRequest('cus-bad-xsd', '', '12')),
      },
    ];
    await withFakeWireMock(journal, async ({ adminUrl, deleted }) => {
      const stub = SoapStub.forDependency('kyc', { kind: 'soap-stub', adminUrl, contract: SCREENING_WSDL });
      const handle = await stub.stub({
        operation: 'ScreenCustomer',
        match: { 'ScreenCustomerRequest/customerId': 'cus-bad-xsd' },
        body: VALID_RESPONSE,
      });
      await assert.rejects(() => stub.cleanup(), StubViolation);
      // Mapping MUST already be deleted even though cleanup() threw.
      assert.deepEqual(deleted, [handle.id]);
    });
  });

  it('calls() filters locally (never via WireMock bodyPatterns), separates hash-colliding IDs, and skips other operations on the same path', async () => {
    // "cus.r.3n" and "cus.r.50" have identical Java String hashCodes: WireMock journal search confuses them.
    const journal: FakeJournalEntry[] = [
      {
        method: 'POST',
        url: '/soap/screening',
        headers: SOAP11_HEADERS,
        body: buildEnvelope('1.1', screenRequest('cus.r.3n')),
      },
      {
        method: 'POST',
        url: '/soap/screening',
        headers: { 'Content-Type': 'text/xml; charset=utf-8', soapaction: 'urn:example:screening/ScreenCustomer' },
        body: buildEnvelope('1.1', screenRequest('cus.r.50')),
      },
      {
        method: 'POST',
        url: '/soap/screening',
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          SOAPAction: '"urn:example:screening/GetScreeningStatus"',
        },
        body: buildEnvelope(
          '1.1',
          '<GetScreeningStatusRequest xmlns="urn:example:screening"><screeningId>scr-1</screeningId></GetScreeningStatusRequest>',
        ),
      },
    ];

    await withFakeWireMock(journal, async ({ adminUrl, findQueries }) => {
      const stub = SoapStub.forDependency('kyc', { kind: 'soap-stub', adminUrl, contract: SCREENING_WSDL });
      const calls3n = await stub.calls({
        operation: 'ScreenCustomer',
        match: { 'ScreenCustomerRequest/customerId': 'cus.r.3n' },
      });
      assert.equal(calls3n.length, 1);
      assert.match(calls3n[0].payloadXml, /cus\.r\.3n/);
      assert.equal(calls3n[0].payload.localName, 'ScreenCustomerRequest');

      // WireMock's /requests/find query MUST NOT include bodyPatterns.
      assert.deepEqual(findQueries[0], { method: 'POST', urlPath: '/soap/screening' });

      const statusCalls = await stub.calls({
        operation: 'GetScreeningStatus',
        match: { 'GetScreeningStatusRequest/screeningId': 'scr-1' },
      });
      assert.equal(statusCalls.length, 1);
      assert.equal(statusCalls[0].payload.localName, 'GetScreeningStatusRequest');
    });
  });

  it('calls() throws StubViolation on XSD, namespace, SOAP version, Content-Type, SOAPAction or malformed XML errors', async () => {
    const cases: Array<[string, FakeJournalEntry, string, RegExp]> = [
      [
        'unknown extra element in request',
        {
          method: 'POST',
          url: '/soap/screening',
          headers: SOAP11_HEADERS,
          body: buildEnvelope('1.1', screenRequest('cus-bad-1', '<kyc:extra>nope</kyc:extra>')),
        },
        'cus-bad-1',
        /contract does not allow/,
      ],
      [
        'invalid imported type pattern (country)',
        {
          method: 'POST',
          url: '/soap/screening',
          headers: SOAP11_HEADERS,
          body: buildEnvelope('1.1', screenRequest('cus-bad-2', '', '12')),
        },
        'cus-bad-2',
        /contract does not allow/,
      ],
      [
        'wrong payload namespace',
        {
          method: 'POST',
          url: '/soap/screening',
          headers: SOAP11_HEADERS,
          body: buildEnvelope(
            '1.1',
            '<ScreenCustomerRequest xmlns="urn:wrong"><customerId>cus-bad-3</customerId><fullName>X</fullName><country>SG</country></ScreenCustomerRequest>',
          ),
        },
        'cus-bad-3',
        /does not match ScreenCustomer input element/,
      ],
      [
        'wrong SOAP version (1.2 sent to 1.1 operation)',
        {
          method: 'POST',
          url: '/soap/screening',
          headers: SOAP11_HEADERS,
          body: buildEnvelope('1.2', screenRequest('cus-bad-4')),
        },
        'cus-bad-4',
        /Expected SOAP 1\.1 envelope, got SOAP 1\.2/,
      ],
      [
        'wrong SOAPAction header',
        {
          method: 'POST',
          url: '/soap/screening',
          headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"urn:example:screening/WrongAction"' },
          body: buildEnvelope('1.1', screenRequest('cus-bad-5')),
        },
        'cus-bad-5',
        /SOAPAction header/,
      ],
      [
        'SOAP 1.1 wrong Content-Type application/json (probe p3 case A)',
        {
          method: 'POST',
          url: '/soap/screening',
          headers: { 'Content-Type': 'application/json', SOAPAction: '"urn:example:screening/ScreenCustomer"' },
          body: buildEnvelope('1.1', screenRequest('cus-bad-6')),
        },
        'cus-bad-6',
        /must be text\/xml/,
      ],
      [
        'malformed XML with unescaped ampersand containing match value',
        {
          method: 'POST',
          url: '/soap/screening',
          headers: SOAP11_HEADERS,
          body:
            '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>' +
            '<ScreenCustomerRequest xmlns="urn:example:screening"><customerId>cus-bad-amp</customerId><fullName>A & B</fullName><country>SG</country></ScreenCustomerRequest>' +
            '</soap:Body></soap:Envelope>',
        },
        'cus-bad-amp',
        /not well-formed XML/,
      ],
    ];

    for (const [label, entry, id, pattern] of cases) {
      await withFakeWireMock([entry], async ({ adminUrl }) => {
        const stub = SoapStub.forDependency('kyc', { kind: 'soap-stub', adminUrl, contract: SCREENING_WSDL });
        await assert.rejects(
          () => stub.calls({ operation: 'ScreenCustomer', match: { 'ScreenCustomerRequest/customerId': id } }),
          (err: unknown) => {
            assert.ok(err instanceof StubViolation, `${label}: expected StubViolation, got ${String(err)}`);
            assert.match(err.message, pattern);
            return true;
          },
        );
      });
    }
  });

  it('requires SOAPAction header to be present ("" or empty) when a SOAP 1.1 operation has soapAction=""', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-empty-action-'));
    temps.push(dir);
    const wsdlPath = join(dir, 'empty-action.wsdl');
    writeFileSync(
      wsdlPath,
      `<?xml version="1.0" encoding="UTF-8"?>
      <wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
        xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:tns="urn:example:empty" targetNamespace="urn:example:empty">
        <wsdl:types><xs:schema targetNamespace="urn:example:empty" elementFormDefault="qualified">
          <xs:element name="Req"><xs:complexType><xs:sequence><xs:element name="id" type="xs:string"/></xs:sequence></xs:complexType></xs:element>
          <xs:element name="Res"><xs:complexType><xs:sequence><xs:element name="ok" type="xs:boolean"/></xs:sequence></xs:complexType></xs:element>
        </xs:schema></wsdl:types>
        <wsdl:message name="In"><wsdl:part name="p" element="tns:Req"/></wsdl:message>
        <wsdl:message name="Out"><wsdl:part name="p" element="tns:Res"/></wsdl:message>
        <wsdl:portType name="PT"><wsdl:operation name="Do"><wsdl:input message="tns:In"/><wsdl:output message="tns:Out"/></wsdl:operation></wsdl:portType>
        <wsdl:binding name="B" type="tns:PT">
          <soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
          <wsdl:operation name="Do">
            <soap:operation soapAction=""/>
            <wsdl:input><soap:body use="literal"/></wsdl:input>
            <wsdl:output><soap:body use="literal"/></wsdl:output>
          </wsdl:operation>
        </wsdl:binding>
        <wsdl:service name="S"><wsdl:port name="P" binding="tns:B"><soap:address location="https://h/do"/></wsdl:port></wsdl:service>
      </wsdl:definitions>`,
    );

    const reqBody = (id: string) => buildEnvelope('1.1', `<Req xmlns="urn:example:empty"><id>${id}</id></Req>`);
    const journal: FakeJournalEntry[] = [
      {
        method: 'POST',
        url: '/do',
        headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '""' },
        body: reqBody('id-quoted'),
      },
      {
        method: 'POST',
        url: '/do',
        headers: { 'Content-Type': 'text/xml', SOAPAction: '' },
        body: reqBody('id-empty'),
      },
      { method: 'POST', url: '/do', headers: { 'Content-Type': 'text/xml' }, body: reqBody('id-missing') },
    ];
    await withFakeWireMock(journal, async ({ adminUrl }) => {
      const stub = SoapStub.forDependency('e', { kind: 'soap-stub', adminUrl, contract: wsdlPath });
      assert.equal((await stub.calls({ operation: 'Do', match: { 'Req/id': 'id-quoted' } })).length, 1);
      assert.equal((await stub.calls({ operation: 'Do', match: { 'Req/id': 'id-empty' } })).length, 1);
      await assert.rejects(
        () => stub.calls({ operation: 'Do', match: { 'Req/id': 'id-missing' } }),
        /SOAPAction header is missing/,
      );
    });
  });

  it('requires declared literal SOAP headers in calls()/cleanup() and validates them against XSD (probe p5)', async () => {
    const pingHeaders = { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"urn:example:ping/Ping"' };
    const journal: FakeJournalEntry[] = [
      {
        method: 'POST',
        url: '/ping',
        headers: pingHeaders,
        body: buildEnvelope('1.1', '<PingRequest xmlns="urn:example:ping"><id>p-no-hdr</id></PingRequest>'),
      },
      {
        method: 'POST',
        url: '/ping',
        headers: pingHeaders,
        body:
          '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' +
          '<soap:Header><Auth xmlns="urn:example:ping"><bogus/></Auth></soap:Header>' +
          '<soap:Body><PingRequest xmlns="urn:example:ping"><id>p-bad-hdr</id></PingRequest></soap:Body>' +
          '</soap:Envelope>',
      },
      {
        method: 'POST',
        url: '/ping',
        headers: pingHeaders,
        body: buildEnvelope('1.1', '<PingRequest xmlns="urn:example:ping"><id>p-ok</id></PingRequest>', [
          '<Auth xmlns="urn:example:ping"><token>tok-1</token></Auth>',
        ]),
      },
    ];

    await withFakeWireMock(journal, async ({ adminUrl, mappings }) => {
      const stub = SoapStub.forDependency('p', { kind: 'soap-stub', adminUrl, contract: HEADERS_WSDL });
      await assert.rejects(
        () => stub.calls({ operation: 'Ping', match: { 'PingRequest/id': 'p-no-hdr' } }),
        /missing required SOAP header \{urn:example:ping\}Auth/,
      );
      await assert.rejects(
        () => stub.calls({ operation: 'Ping', match: { 'PingRequest/id': 'p-bad-hdr' } }),
        /SOAP header \{urn:example:ping\}Auth/,
      );
      const ok = await stub.calls({ operation: 'Ping', match: { 'PingRequest/id': 'p-ok' } });
      assert.equal(ok.length, 1);
      assert.equal(ok[0].soapHeaders.length, 1);
      assert.equal(ok[0].soapHeaders[0].element.localName, 'Auth');

      // Output header embedded in WireMock stub response.
      await stub.stub({
        operation: 'PingWithTrace',
        match: { 'PingRequest/id': 'p-out' },
        body: '<PingResponse xmlns="urn:example:ping"><ok>true</ok></PingResponse>',
        headers: ['<Trace xmlns="urn:example:ping"><traceId>tr-9</traceId></Trace>'],
      });
      const respBody = (mappings[0].body.response as { body: string }).body;
      const parsedResp = parseEnvelope(respBody, '1.1');
      assert.equal(parsedResp.headers.length, 1);
      assert.equal(parsedResp.headers[0].element.localName, 'Trace');
      await stub.cleanup();
    });
  });

  it('calls() isolates parallel workers: another test sending an invalid or malformed request does not fail our match', async () => {
    const journal: FakeJournalEntry[] = [
      {
        method: 'POST',
        url: '/soap/screening',
        headers: SOAP11_HEADERS,
        body: buildEnvelope('1.1', screenRequest('cus-other', '<kyc:illegal/>')),
      },
      {
        method: 'POST',
        url: '/soap/screening',
        headers: SOAP11_HEADERS,
        body: '<broken & xml cus-other-2>',
      },
      {
        method: 'POST',
        url: '/soap/screening',
        headers: SOAP11_HEADERS,
        body: buildEnvelope('1.1', screenRequest('cus-mine')),
      },
    ];
    await withFakeWireMock(journal, async ({ adminUrl }) => {
      const stub = SoapStub.forDependency('kyc', { kind: 'soap-stub', adminUrl, contract: SCREENING_WSDL });
      const calls = await stub.calls({
        operation: 'ScreenCustomer',
        match: { 'ScreenCustomerRequest/customerId': 'cus-mine' },
      });
      assert.equal(calls.length, 1);
      assert.match(calls[0].payloadXml, /cus-mine/);
    });
  });

  it('refuses a stub without contacting WireMock or recording coverage when the contract rejects it', async () => {
    await withFakeWireMock([], async ({ adminUrl, mappings }) => {
      const records: StubRecord[] = [];
      const stub = SoapStub.forDependency('kyc', { kind: 'soap-stub', adminUrl, contract: SCREENING_WSDL }, (r) =>
        records.push(r),
      );
      await assert.rejects(
        () =>
          stub.stub({
            operation: 'ScreenCustomer',
            match: { 'ScreenCustomerRequest/customerId': 'cus-1' },
            fault: { name: 'UndocumentedFault', detail: VALID_FAULT_DETAIL },
          }),
        StubViolation,
      );
      assert.equal(mappings.length, 0);
      assert.equal(records.length, 0);
    });
  });

  it('handles SOAP 1.2 responses, Sender(400)/Receiver(500) faults and calls() validation', async () => {
    const journal: FakeJournalEntry[] = [
      {
        method: 'POST',
        url: '/soap12/screening',
        headers: {
          'Content-Type': 'application/soap+xml; charset=utf-8; action="urn:example:screening/ScreenCustomer"',
        },
        body: buildEnvelope('1.2', screenRequest('cus-12-a')),
      },
      {
        method: 'POST',
        url: '/soap12/screening',
        headers: {
          'content-type': 'application/soap+xml; action=urn:example:screening/ScreenCustomer; charset=utf-8',
        },
        body: buildEnvelope('1.2', screenRequest('cus-12-b')),
      },
    ];
    await withFakeWireMock(journal, async ({ adminUrl, mappings }) => {
      const stub = SoapStub.forDependency('kyc12', { kind: 'soap-stub', adminUrl, contract: SCREENING_12_WSDL });
      await stub.stub({
        operation: 'ScreenCustomer',
        match: { 'ScreenCustomerRequest/customerId': 'cus-12-a' },
        fault: { name: 'UnknownCustomer', detail: VALID_FAULT_DETAIL, code: 'soap:Sender' },
      });
      await stub.stub({
        operation: 'ScreenCustomer',
        match: { 'ScreenCustomerRequest/customerId': 'cus-12-b' },
        fault: { name: 'UnknownCustomer', detail: VALID_FAULT_DETAIL },
      });
      const respSender = mappings[0].body.response as { status: number; headers: Record<string, string>; body: string };
      assert.equal(respSender.status, 400);
      assert.equal(respSender.headers['Content-Type'], 'application/soap+xml; charset=utf-8');
      const parsedSender = parseEnvelope(respSender.body, '1.2');
      assert.equal(parsedSender.kind, 'fault');
      assert.equal(parsedSender.fault.code, 'soap:Sender');

      const respReceiver = mappings[1].body.response as { status: number };
      assert.equal(respReceiver.status, 500);

      assert.equal(
        (await stub.calls({ operation: 'ScreenCustomer', match: { 'ScreenCustomerRequest/customerId': 'cus-12-a' } }))
          .length,
        1,
      );
      assert.equal(
        (await stub.calls({ operation: 'ScreenCustomer', match: { 'ScreenCustomerRequest/customerId': 'cus-12-b' } }))
          .length,
        1,
      );
      await stub.cleanup();
    });

    // Wrong Content-Type (SOAP 1.1 text/xml) sent to a SOAP 1.2 operation is refused by calls().
    await withFakeWireMock(
      [
        {
          method: 'POST',
          url: '/soap12/screening',
          headers: { 'Content-Type': 'text/xml; charset=utf-8' },
          body: buildEnvelope('1.2', screenRequest('cus-12-bad')),
        },
      ],
      async ({ adminUrl }) => {
        const stub = SoapStub.forDependency('kyc12', { kind: 'soap-stub', adminUrl, contract: SCREENING_12_WSDL });
        await assert.rejects(
          () =>
            stub.calls({ operation: 'ScreenCustomer', match: { 'ScreenCustomerRequest/customerId': 'cus-12-bad' } }),
          /application\/soap\+xml/,
        );
      },
    );
  });

  it('soapCoverage returns one row per documented operation x answer and respects port: on dual-port WSDLs', () => {
    const dep: SoapStubDependency = { kind: 'soap-stub', adminUrl: 'http://127.0.0.1:8080', contract: SCREENING_WSDL };
    const rows = soapCoverage('kyc', dep, [
      { dependency: 'kyc', operation: 'ScreenCustomer', status: 'response' },
      { dependency: 'kyc', operation: 'ScreenCustomer', status: 'fault:UnknownCustomer' },
      { dependency: 'other', operation: 'ScreenCustomer', status: 'fault:InvalidDocument' },
    ]);
    assert.deepEqual(rows, [
      { dependency: 'kyc', operation: 'ScreenCustomer', status: 'response', stubbed: true },
      { dependency: 'kyc', operation: 'ScreenCustomer', status: 'fault:UnknownCustomer', stubbed: true },
      { dependency: 'kyc', operation: 'ScreenCustomer', status: 'fault:InvalidDocument', stubbed: false },
      { dependency: 'kyc', operation: 'GetScreeningStatus', status: 'response', stubbed: false },
      { dependency: 'kyc', operation: 'GetScreeningStatus', status: 'fault:UnknownCustomer', stubbed: false },
    ]);

    const dualDep: SoapStubDependency = {
      kind: 'soap-stub',
      adminUrl: 'http://127.0.0.1:8080',
      contract: DUAL_WSDL,
      port: 'ScreeningSoap12Port',
    };
    assert.equal(soapCoverage('kyc', dualDep, []).length, 5);
  });
});

async function waitForWireMock(adminUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${adminUrl}/__admin/health`);
      if (res.ok) return;
    } catch {
      // starting up
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`WireMock at ${adminUrl} did not become healthy within ${timeoutMs}ms`);
}

describe('SoapStub against real wiremock/wiremock:3.13.1 (Docker)', { skip: !RUN_DOCKER }, () => {
  it('enforces namespace-uri(), Content-Type, SOAPAction, comment-split string-value XPath, cleanup XSD check, and SOAP 1.2 Sender 400', async () => {
    const containerName = 'm6so-wiremock';
    spawnSync('docker', ['rm', '-f', containerName], { encoding: 'utf8' });

    const run = spawnSync(
      'docker',
      ['run', '-d', '--name', containerName, '-p', '127.0.0.1::8080', 'wiremock/wiremock:3.13.1'],
      { encoding: 'utf8' },
    );
    assert.equal(run.status, 0, `docker run failed: ${run.stderr}`);

    try {
      const portOut = spawnSync('docker', ['port', containerName, '8080/tcp'], { encoding: 'utf8' });
      assert.equal(portOut.status, 0, `docker port failed: ${portOut.stderr}`);
      const hostPort = portOut.stdout.trim().split('\n')[0].split(':').pop()!;
      const adminUrl = `http://127.0.0.1:${hostPort}`;
      await waitForWireMock(adminUrl);

      const stub = SoapStub.forDependency('kyc', { kind: 'soap-stub', adminUrl, contract: SCREENING_WSDL });
      await stub.stub({
        operation: 'ScreenCustomer',
        match: { 'ScreenCustomerRequest/customerId': 'cus-docker-1' },
        body: VALID_RESPONSE,
      });
      await stub.stub({
        operation: 'ScreenCustomer',
        match: { 'ScreenCustomerRequest/customerId': 'cmt-1' },
        body: VALID_RESPONSE,
      });

      const matchingBody = buildEnvelope('1.1', screenRequest('cus-docker-1'));

      // 1. Unquoted SOAPAction + text/xml matches -> 200.
      const resUnquoted = await fetch(`${adminUrl}/soap/screening`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: 'urn:example:screening/ScreenCustomer' },
        body: matchingBody,
      });
      const resUnquotedText = await resUnquoted.text();
      assert.equal(resUnquoted.status, 200, resUnquotedText);
      assert.match(resUnquoted.headers.get('content-type') ?? '', /^text\/xml/i);
      const parsed1 = parseEnvelope(resUnquotedText, '1.1');
      assert.equal(parsed1.kind, 'payload');
      assert.equal(parsed1.payload.localName, 'ScreenCustomerResponse');

      // 2. Quoted SOAPAction also matches -> 200.
      const resQuoted = await fetch(`${adminUrl}/soap/screening`, {
        method: 'POST',
        headers: SOAP11_HEADERS,
        body: matchingBody,
      });
      assert.equal(resQuoted.status, 200);

      // 3. Different customerId -> 404.
      const resOther = await fetch(`${adminUrl}/soap/screening`, {
        method: 'POST',
        headers: SOAP11_HEADERS,
        body: buildEnvelope('1.1', screenRequest('cus-docker-other')),
      });
      assert.equal(resOther.status, 404);

      // 4. Probe p4: wrong payload namespace, wrong SOAP version, and wrong Content-Type all get 404 from WireMock!
      const resWrongNs = await fetch(`${adminUrl}/soap/screening`, {
        method: 'POST',
        headers: SOAP11_HEADERS,
        body: buildEnvelope(
          '1.1',
          '<ScreenCustomerRequest xmlns="urn:wrong"><customerId>cus-docker-1</customerId><fullName>A</fullName><country>SG</country></ScreenCustomerRequest>',
        ),
      });
      assert.equal(resWrongNs.status, 404);

      const resWrongVersion = await fetch(`${adminUrl}/soap/screening`, {
        method: 'POST',
        headers: SOAP11_HEADERS,
        body: buildEnvelope('1.2', screenRequest('cus-docker-1')),
      });
      assert.equal(resWrongVersion.status, 404);

      const resWrongCt = await fetch(`${adminUrl}/soap/screening`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', SOAPAction: '"urn:example:screening/ScreenCustomer"' },
        body: matchingBody,
      });
      assert.equal(resWrongCt.status, 404);

      // 5. Probe p4: comment-split value matches BOTH WireMock (200) and calls() (1)!
      const resComment = await fetch(`${adminUrl}/soap/screening`, {
        method: 'POST',
        headers: SOAP11_HEADERS,
        body: buildEnvelope('1.1', screenRequest('cmt-<!---->1')),
      });
      assert.equal(resComment.status, 200);
      const commentCalls = await stub.calls({
        operation: 'ScreenCustomer',
        match: { 'ScreenCustomerRequest/customerId': 'cmt-1' },
      });
      assert.equal(commentCalls.length, 1);

      // Clean up this stub instance (note: cus-docker-1 saw bad requests above, so cleanup() catches them AND deletes mappings!).
      await assert.rejects(() => stub.cleanup(), StubViolation);
      const resAfterCleanup = await fetch(`${adminUrl}/soap/screening`, {
        method: 'POST',
        headers: SOAP11_HEADERS,
        body: matchingBody,
      });
      assert.equal(resAfterCleanup.status, 404);

      // 6. Clean stub instance with only valid calls passes cleanup() with zero errors and leaves zero mappings.
      const cleanStub = SoapStub.forDependency('kyc', { kind: 'soap-stub', adminUrl, contract: SCREENING_WSDL });
      const cleanHandle = await cleanStub.stub({
        operation: 'ScreenCustomer',
        match: { 'ScreenCustomerRequest/customerId': 'cus-clean-1' },
        body: VALID_RESPONSE,
      });
      const resClean = await fetch(`${adminUrl}/soap/screening`, {
        method: 'POST',
        headers: SOAP11_HEADERS,
        body: buildEnvelope('1.1', screenRequest('cus-clean-1')),
      });
      assert.equal(resClean.status, 200);
      assert.equal((await cleanHandle.calls()).length, 1);
      await cleanStub.cleanup();

      // 7. SOAP 1.2: Content-Type action regex + local-name() XPath + Sender fault HTTP 400 (and bad Content-Type -> 404).
      const stub12 = SoapStub.forDependency('kyc12', { kind: 'soap-stub', adminUrl, contract: SCREENING_12_WSDL });
      await stub12.stub({
        operation: 'ScreenCustomer',
        match: { 'ScreenCustomerRequest/customerId': 'cus-docker-12' },
        fault: { name: 'UnknownCustomer', detail: VALID_FAULT_DETAIL, code: 'soap:Sender' },
      });
      const res12 = await fetch(`${adminUrl}/soap12/screening`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/soap+xml; charset=utf-8; action="urn:example:screening/ScreenCustomer"',
        },
        body: buildEnvelope('1.2', screenRequest('cus-docker-12')),
      });
      assert.equal(res12.status, 400);
      assert.match(res12.headers.get('content-type') ?? '', /^application\/soap\+xml/i);
      const parsedFault12 = parseEnvelope(await res12.text(), '1.2');
      assert.equal(parsedFault12.kind, 'fault');
      assert.equal(parsedFault12.fault.code, 'soap:Sender');
      assert.equal(parsedFault12.fault.detail?.localName, 'UnknownCustomerFault');

      const res12BadAction = await fetch(`${adminUrl}/soap12/screening`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/soap+xml; charset=utf-8; action="urn:example:screening/Other"' },
        body: buildEnvelope('1.2', screenRequest('cus-docker-12-bad')),
      });
      assert.equal(res12BadAction.status, 404);
      await stub12.cleanup();

      const remaining = (await (await fetch(`${adminUrl}/__admin/mappings`)).json()) as { mappings: unknown[] };
      assert.equal(remaining.mappings.length, 0);
    } finally {
      spawnSync('docker', ['rm', '-f', containerName], { encoding: 'utf8' });
    }
  });
});
