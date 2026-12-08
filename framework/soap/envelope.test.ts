import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { validateXsd } from '../xml/xml.ts';
import {
  buildEnvelope,
  buildFaultEnvelope,
  isValidFaultCode,
  parseEnvelope,
  parseRequestEnvelope,
  parseSoap11ActionHeader,
  parseSoap12ContentType,
  SOAP_1_1_CONTENT_TYPE,
  SOAP_1_1_ENVELOPE_NS,
  SOAP_1_2_CONTENT_TYPE,
  SOAP_1_2_ENVELOPE_NS,
  soapContentType,
  soapRequestHeaders,
  soapResponseHeaders,
  soapResponseStatus,
} from './envelope.ts';
import { WsdlContract } from './wsdl.ts';

const SCREENING_WSDL = resolve(import.meta.dirname, 'testdata/screening.wsdl');

describe('SOAP 1.1 and 1.2 envelopes, headers and faults', () => {
  it('builds a SOAP 1.1 envelope (with and without Header) and parses it back', () => {
    const payload =
      '<ScreenCustomerResponse xmlns="urn:example:screening">' +
      '<screeningId>scr-1</screeningId><decision>CLEAR</decision>' +
      '</ScreenCustomerResponse>';
    const envelope = buildEnvelope('1.1', `<?xml version="1.0" encoding="UTF-8"?>${payload}`);
    const parsed = parseEnvelope(envelope, '1.1');
    assert.equal(parsed.version, '1.1');
    assert.equal(parsed.kind, 'payload');
    assert.deepEqual(parsed.headers, []);
    assert.equal(parsed.payload.localName, 'ScreenCustomerResponse');
    assert.equal(parsed.payload.namespaceURI, 'urn:example:screening');
    assert.match(parsed.payloadXml, /<ScreenCustomerResponse/);
    assert.match(parsed.payloadXml, /<decision>CLEAR<\/decision>/);

    const withHeader = buildEnvelope('1.1', payload, ['<Trace xmlns="urn:example:screening"><id>t-1</id></Trace>']);
    const parsedWithHeader = parseEnvelope(withHeader, '1.1');
    assert.equal(parsedWithHeader.kind, 'payload');
    assert.equal(parsedWithHeader.headers.length, 1);
    assert.equal(parsedWithHeader.headers[0].element.localName, 'Trace');
    assert.match(parsedWithHeader.headers[0].xml, /<id>t-1<\/id>/);
  });

  it('builds a SOAP 1.2 envelope and parses it back', () => {
    const payload =
      '<kyc:ScreenCustomerRequest xmlns:kyc="urn:example:screening">' +
      '<kyc:customerId>cus-42</kyc:customerId><kyc:fullName>Budi Santoso</kyc:fullName><kyc:country>ID</kyc:country>' +
      '</kyc:ScreenCustomerRequest>';
    const envelope = buildEnvelope('1.2', payload);
    const parsed = parseRequestEnvelope(envelope, '1.2');
    assert.equal(parsed.version, '1.2');
    assert.equal(parsed.payload.localName, 'ScreenCustomerRequest');
    assert.equal(parsed.payload.namespaceURI, 'urn:example:screening');
  });

  it('builds SOAP 1.1 and 1.2 Faults, validates fault codes per version, and maps 1.2 Sender to HTTP 400', () => {
    const detail =
      '<UnknownCustomerFault xmlns="urn:example:screening">' +
      '<customerId>cus-404</customerId><reason>not registered</reason>' +
      '</UnknownCustomerFault>';
    const fault11 = buildFaultEnvelope('1.1', {
      detailXml: detail,
      reason: 'Unknown & missing <customer>',
    });
    const parsed11 = parseEnvelope(fault11, '1.1');
    assert.equal(parsed11.kind, 'fault');
    assert.equal(parsed11.fault.code, 'soap:Server');
    assert.equal(parsed11.fault.reason, 'Unknown & missing <customer>');
    assert.equal(parsed11.fault.detail?.localName, 'UnknownCustomerFault');
    assert.match(parsed11.fault.detailXml ?? '', /<customerId>cus-404<\/customerId>/);

    const fault12 = buildFaultEnvelope('1.2', {
      detailXml: detail,
      code: 'soap:Sender',
      reason: 'UnknownCustomer',
    });
    const parsed12 = parseEnvelope(fault12, '1.2');
    assert.equal(parsed12.kind, 'fault');
    assert.equal(parsed12.fault.code, 'soap:Sender');
    assert.equal(parsed12.fault.reason, 'UnknownCustomer');
    assert.equal(parsed12.fault.detail?.localName, 'UnknownCustomerFault');

    assert.equal(isValidFaultCode('1.1', 'soap:Client'), true);
    assert.equal(isValidFaultCode('1.1', 'soap:Sender'), false);
    assert.equal(isValidFaultCode('1.2', 'soap:DataEncodingUnknown'), true);
    assert.equal(isValidFaultCode('1.2', 'soap:Client'), false);
    assert.throws(
      () => buildFaultEnvelope('1.2', { detailXml: detail, code: 'soap:Client' }),
      /Invalid SOAP 1\.2 fault code/,
    );
    assert.throws(
      () => buildFaultEnvelope('1.1', { detailXml: detail, code: 'tns:Whatever' }),
      /Invalid SOAP 1\.1 fault code/,
    );

    assert.equal(soapResponseStatus(false), 200);
    assert.equal(soapResponseStatus(true, '1.1', 'soap:Client'), 500);
    assert.equal(soapResponseStatus(true, '1.1', 'soap:Server'), 500);
    assert.equal(soapResponseStatus(true, '1.2', 'soap:Sender'), 400);
    assert.equal(soapResponseStatus(true, '1.2', 'soap:Receiver'), 500);
    assert.equal(soapResponseStatus(true, '1.2', 'soap:DataEncodingUnknown'), 500);
  });

  it('preserves ancestor xmlns:* and default xmlns declarations (including wrong default xmlns) when extracting payloadXml', async () => {
    const wsdl = WsdlContract.load(SCREENING_WSDL);
    const prefixedEnvelope = `<?xml version="1.0" encoding="UTF-8"?>
      <soap:Envelope
        xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"
        xmlns:kyc="urn:example:screening"
        xmlns:st="urn:example:screening:types"
      >
        <soap:Body>
          <kyc:ScreenCustomerRequest>
            <kyc:customerId>cus-999</kyc:customerId>
            <kyc:fullName>Siti Rahma</kyc:fullName>
            <kyc:country>MY</kyc:country>
          </kyc:ScreenCustomerRequest>
        </soap:Body>
      </soap:Envelope>`;
    const parsedPrefixed = parseRequestEnvelope(prefixedEnvelope, '1.1');
    assert.deepEqual(await validateXsd(parsedPrefixed.payloadXml, wsdl.schemas), []);

    // Probe p1: prefixed payload element whose unprefixed children inherit Envelope's default xmlns.
    const wrongDefaultNs =
      `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns="urn:wrong" xmlns:kyc="urn:example:screening">` +
      `<soap:Body><kyc:ScreenCustomerRequest><customerId>cus-1</customerId><fullName>A</fullName><country>SG</country></kyc:ScreenCustomerRequest></soap:Body></soap:Envelope>`;
    const parsedWrong = parseRequestEnvelope(wrongDefaultNs, '1.1');
    assert.match(parsedWrong.payloadXml, /xmlns="urn:wrong"/);
    assert.notDeepEqual(await validateXsd(parsedWrong.payloadXml, wsdl.schemas), []);

    const rightDefaultNs = wrongDefaultNs.replace('xmlns="urn:wrong"', 'xmlns="urn:example:screening"');
    const parsedRight = parseRequestEnvelope(rightDefaultNs, '1.1');
    assert.deepEqual(await validateXsd(parsedRight.payloadXml, wsdl.schemas), []);
  });

  it('enforces strict Envelope structure (optional Header first, then exactly one Body, nothing after) for both 1.1 and 1.2', () => {
    for (const [ver, ns] of [
      ['1.1', SOAP_1_1_ENVELOPE_NS],
      ['1.2', SOAP_1_2_ENVELOPE_NS],
    ] as const) {
      const ok1 = `<soap:Envelope xmlns:soap="${ns}"><soap:Body><Ping xmlns="urn:p"/></soap:Body></soap:Envelope>`;
      assert.equal(parseRequestEnvelope(ok1, ver).payload.localName, 'Ping');

      const ok2 = `<soap:Envelope xmlns:soap="${ns}"><soap:Header><H xmlns="urn:p"/></soap:Header><soap:Body><Ping xmlns="urn:p"/></soap:Body></soap:Envelope>`;
      assert.equal(parseRequestEnvelope(ok2, ver).headers.length, 1);

      const badStructures = [
        `<soap:Envelope xmlns:soap="${ns}"/>`,
        `<soap:Envelope xmlns:soap="${ns}"><soap:Header/></soap:Envelope>`,
        `<soap:Envelope xmlns:soap="${ns}"><soap:Body><Ping/></soap:Body><soap:Header/></soap:Envelope>`,
        `<soap:Envelope xmlns:soap="${ns}"><soap:Header/><soap:Header/><soap:Body><Ping/></soap:Body></soap:Envelope>`,
        `<soap:Envelope xmlns:soap="${ns}"><soap:Body><Ping/></soap:Body><soap:Body><Ping/></soap:Body></soap:Envelope>`,
        `<soap:Envelope xmlns:soap="${ns}"><soap:Body><Ping/></soap:Body><Extra xmlns="urn:p"/></soap:Envelope>`,
        `<soap:Envelope xmlns:soap="${ns}"><Extra xmlns="urn:p"/><soap:Body><Ping/></soap:Body></soap:Envelope>`,
        `<soap:Envelope xmlns:soap="${ns}"><Header xmlns="urn:wrong"/><soap:Body><Ping/></soap:Body></soap:Envelope>`,
      ];
      for (const bad of badStructures) {
        assert.throws(() => parseRequestEnvelope(bad, ver), /optional Header followed by exactly one Body/);
      }
    }

    const env11 = buildEnvelope('1.1', '<Ping xmlns="urn:example:ping"/>');
    assert.throws(() => parseRequestEnvelope(env11, '1.2'), /Expected SOAP 1\.2 envelope, got SOAP 1\.1/);
    assert.throws(() => parseRequestEnvelope('<NotEnvelope/>'), /Expected SOAP 1\.1 or 1\.2 Envelope/);
    assert.throws(
      () =>
        parseRequestEnvelope(
          '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body/></soap:Envelope>',
        ),
      /exactly one payload/,
    );
    assert.throws(
      () =>
        parseRequestEnvelope(
          '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><a/><b/></soap:Body></soap:Envelope>',
        ),
      /exactly one payload/,
    );
    const fault = buildFaultEnvelope('1.1', { detailXml: '<Err/>', reason: 'boom' });
    assert.throws(() => parseRequestEnvelope(fault, '1.1'), /contains a Fault/);
  });

  it('produces and parses SOAP 1.1 and 1.2 HTTP headers', () => {
    assert.equal(soapContentType('1.1'), SOAP_1_1_CONTENT_TYPE);
    assert.equal(soapContentType('1.2'), SOAP_1_2_CONTENT_TYPE);
    assert.equal(
      soapContentType('1.2', 'urn:example/Op'),
      'application/soap+xml; charset=utf-8; action="urn:example/Op"',
    );
    assert.deepEqual(soapRequestHeaders('1.1', 'urn:example/Op'), {
      'Content-Type': 'text/xml; charset=utf-8',
      SOAPAction: '"urn:example/Op"',
    });
    assert.deepEqual(soapRequestHeaders('1.2', 'urn:example/Op'), {
      'Content-Type': 'application/soap+xml; charset=utf-8; action="urn:example/Op"',
    });
    assert.deepEqual(soapResponseHeaders('1.1'), { 'Content-Type': 'text/xml; charset=utf-8' });
    assert.deepEqual(soapResponseHeaders('1.2'), { 'Content-Type': 'application/soap+xml; charset=utf-8' });

    assert.equal(parseSoap11ActionHeader('"urn:example/Op"'), 'urn:example/Op');
    assert.equal(parseSoap11ActionHeader('urn:example/Op'), 'urn:example/Op');
    assert.equal(parseSoap11ActionHeader('""'), '');
    assert.equal(parseSoap11ActionHeader(undefined), undefined);

    assert.deepEqual(parseSoap12ContentType('application/soap+xml; charset=utf-8; action="urn:example/Op"'), {
      mediaType: 'application/soap+xml',
      action: 'urn:example/Op',
    });
    assert.deepEqual(parseSoap12ContentType('APPLICATION/SOAP+XML; action=urn:example/Op'), {
      mediaType: 'application/soap+xml',
      action: 'urn:example/Op',
    });
  });
});
