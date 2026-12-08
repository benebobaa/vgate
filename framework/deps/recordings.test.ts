import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parse } from 'yaml';
import { loadFormat, validateFile } from '../batch/file.ts';
import { Iso8583Client } from '../iso8583/client.ts';
import { answerViolations } from '../iso8583/rules.ts';
import { parseSpec } from '../iso8583/spec.ts';
import { Iso8583Stub } from '../iso8583/stub.ts';
import { startIso8583Simulator, type RunningSimulator } from '../sim/server.ts';
import { parseEnvelope } from '../soap/envelope.ts';
import { SoapStub } from '../soap/soap-stub.ts';
import { parseDependencies } from './config.ts';
import { parseLegacyDependency } from './legacy-config.ts';
import {
  dropSensitiveHeaders,
  isLuhnValid,
  loadRecording,
  maskSensitiveText,
  RECORDING_SCHEMA,
  recordingHttpHeaders,
  redactBatchFile,
  redactIso8583,
  redactJson,
  redactXml,
  scanRecordingObject,
  scanRecordingSecrets,
  type HttpRecording,
  type Iso8583Recording,
  type SoapRecording,
} from './recordings.ts';
import { HttpStub, StubViolation, type StubRecord } from './stubs.ts';
import { OpenApiContract } from '../http/openapi.ts';

const dirs: string[] = [];
const servers: Server[] = [];
const sims: RunningSimulator[] = [];

after(async () => {
  for (const sim of sims) await sim.close();
  for (const s of servers) s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const ISO_SPEC_YAML = `iso8583: 1987
frame: { prefix: 2, encoding: binary }
mti: { encoding: ascii }
bitmap: { encoding: binary }
fields:
  2: { name: pan, type: n, length: 19, variable: LL, sensitive: pan }
  3: { name: processingCode, type: n, length: 6 }
  4: { name: amount, type: n, length: 12 }
  7: { name: transmissionDateTime, type: n, length: 10, format: MMDDhhmmss }
  11: { name: stan, type: n, length: 6 }
  37: { name: rrn, type: an, length: 12 }
  39: { name: responseCode, type: an, length: 2 }
  41: { name: terminalId, type: ans, length: 8 }
  48: { name: memo, type: ans, length: 40, variable: LLL }
  52: { name: pinBlock, type: b, length: 8, sensitive: secret }
messages:
  '0200': { name: Financial request, required: [2, 3, 4, 7, 11, 37, 41], optional: [48, 52], answer: '0210' }
  '0210': { name: Financial response, required: [3, 4, 7, 11, 37, 39, 41], optional: [48], responseCodes: ['00', '51', '91'] }
echo: [11, 37, 41]
`;

const OPENAPI_YAML = `openapi: 3.1.0
info: { title: Payouts, version: '1' }
paths:
  /payouts:
    post:
      requestBody:
        required: true
        content: { application/json: { schema: { type: object, required: [ref], properties: { ref: { type: string } } } } }
      responses:
        '201':
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: [id, status]
                properties:
                  id: { type: string }
                  status: { type: string, enum: [accepted] }
                  token: { type: string }
`;

const SCREENING_WSDL = `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions
  xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
  xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
  xmlns:xs="http://www.w3.org/2001/XMLSchema"
  xmlns:tns="urn:example:kyc"
  targetNamespace="urn:example:kyc">
  <wsdl:types>
    <xs:schema targetNamespace="urn:example:kyc" elementFormDefault="qualified">
      <xs:element name="ScreenRequest">
        <xs:complexType><xs:sequence><xs:element name="customerId" type="xs:string"/></xs:sequence></xs:complexType>
      </xs:element>
      <xs:element name="ScreenResponse">
        <xs:complexType><xs:sequence>
          <xs:element name="decision" type="xs:string"/>
          <xs:element name="taxId" type="xs:string" minOccurs="0"/>
        </xs:sequence></xs:complexType>
      </xs:element>
      <xs:element name="UnknownCustomerFault">
        <xs:complexType><xs:sequence><xs:element name="customerId" type="xs:string"/></xs:sequence></xs:complexType>
      </xs:element>
    </xs:schema>
  </wsdl:types>
  <wsdl:message name="ScreenIn"><wsdl:part name="body" element="tns:ScreenRequest"/></wsdl:message>
  <wsdl:message name="ScreenOut"><wsdl:part name="body" element="tns:ScreenResponse"/></wsdl:message>
  <wsdl:message name="UnknownCustomerMsg"><wsdl:part name="detail" element="tns:UnknownCustomerFault"/></wsdl:message>
  <wsdl:portType name="KycPort">
    <wsdl:operation name="ScreenCustomer">
      <wsdl:input message="tns:ScreenIn"/>
      <wsdl:output message="tns:ScreenOut"/>
      <wsdl:fault name="UnknownCustomer" message="tns:UnknownCustomerMsg"/>
    </wsdl:operation>
  </wsdl:portType>
  <wsdl:binding name="KycSoap" type="tns:KycPort">
    <soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
    <wsdl:operation name="ScreenCustomer">
      <soap:operation soapAction="urn:example:kyc/ScreenCustomer"/>
      <wsdl:input><soap:body use="literal"/></wsdl:input>
      <wsdl:output><soap:body use="literal"/></wsdl:output>
      <wsdl:fault name="UnknownCustomer"><soap:fault name="UnknownCustomer" use="literal"/></wsdl:fault>
    </wsdl:operation>
  </wsdl:binding>
  <wsdl:service name="KycService">
    <wsdl:port name="KycSoapPort" binding="tns:KycSoap">
      <soap:address location="http://127.0.0.1/soap/kyc"/>
    </wsdl:port>
  </wsdl:service>
</wsdl:definitions>
`;

/** Minimal WireMock admin stand-in that stores posted mappings so replay tests inspect what stubs posted. */
async function startFakeWireMock(): Promise<{ url: string; mappings: Array<Record<string, unknown>> }> {
  const mappings: Array<Record<string, unknown>> = [];
  let seq = 1;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/__admin/mappings') {
        const body = JSON.parse(raw) as Record<string, unknown>;
        const id = `m-${seq++}`;
        mappings.push({ id, ...body });
        res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id }));
        return;
      }
      if (req.method === 'DELETE' && req.url?.startsWith('/__admin/mappings/')) {
        res.writeHead(200).end();
        return;
      }
      if (req.method === 'POST' && req.url === '/__admin/requests/find') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ requests: [] }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, mappings };
}

describe('recordings: redaction & secret scanning', () => {
  it('drops auth, cookie and sandbox headers and keeps only content-type for HTTP answers', () => {
    const kept = dropSensitiveHeaders(
      {
        Authorization: 'Bearer secret',
        Cookie: 'sid=abc',
        'Set-Cookie': 'sid=xyz',
        'Proxy-Authorization': 'Basic aaa',
        'X-Custom-Key': 'sandbox-token',
        'Content-Type': 'application/json',
        'X-Trace': 'ok',
      },
      { 'x-custom-key': 'sandbox-token' },
    );
    assert.deepEqual(kept, { 'Content-Type': 'application/json', 'X-Trace': 'ok' });

    const httpOnly = recordingHttpHeaders(
      { Authorization: 'Bearer s', 'Content-Type': 'application/json; charset=utf-8', Server: 'nginx' },
      {},
    );
    assert.deepEqual(httpOnly, { 'content-type': 'application/json; charset=utf-8' });
  });

  it('redacts JSON paths (including nested arrays and wildcards) and refuses invalid paths', () => {
    const body = { id: 'p1', token: 'sec', items: [{ secret: 'a' }, { secret: 'b' }] };
    const out = redactJson(body, ['$.token', '$.items[*].secret']) as Record<string, unknown>;
    assert.equal(out.token, '<redacted>');
    assert.deepEqual(out.items, [{ secret: '<redacted>' }, { secret: '<redacted>' }]);
    assert.equal(body.token, 'sec', 'original object is not mutated');
    assert.throws(() => redactJson(body, ['token']), /Invalid redact JSONPath/);
  });

  it('redacts XML elements by local-name path while keeping namespaces intact', () => {
    const xml =
      '<ns:ScreenResponse xmlns:ns="urn:example:kyc"><ns:decision>CLEAR</ns:decision><ns:taxId>123-45</ns:taxId></ns:ScreenResponse>';
    const redacted = redactXml(xml, ['ScreenResponse/taxId']);
    assert.match(redacted, /<ns:taxId>&lt;redacted&gt;<\/ns:taxId>/);
    assert.match(redacted, /<ns:decision>CLEAR<\/ns:decision>/);
  });

  it('masks ISO 8583 sensitive fields via rules.ts mask and preserves length/charset for redact fields', () => {
    const spec = parseSpec(parse(ISO_SPEC_YAML));
    const req = {
      mti: '0200',
      fields: {
        2: '4000001234560002',
        3: '000000',
        4: '000000010000',
        7: '1207120000',
        11: '000001',
        37: 'REF000000001',
        41: 'TERM0001',
        48: 'customer-note',
        52: '0123456789ABCDEF',
      },
    };
    const ans = {
      mti: '0210',
      fields: {
        3: '000000',
        4: '000000010000',
        7: '1207120000',
        11: '000001',
        37: 'REF000000001',
        39: '00',
        41: 'TERM0001',
        48: 'holder-secret',
      },
    };
    const redactedReq = redactIso8583(spec, req, [4, 7, 48]);
    const redactedAns = redactIso8583(spec, ans, [4, 7, 48]);
    // sensitive: pan keeps first 6 and last 4 with zeros between (adjusted to be Luhn-invalid) and stays type-valid
    assert.match(redactedReq.fields[2], /^40000000000[01]0002$/);
    assert.equal(isLuhnValid(redactedReq.fields[2]), false);
    assert.equal(redactedReq.fields[52], '0000000000000000');
    assert.equal(redactedAns.fields[4], '000000000000');
    assert.equal(redactedAns.fields[7], '0101000000');
    assert.equal(redactedAns.fields[48], 'XXXXXXXXXXXXX');
    assert.deepEqual(answerViolations(spec, redactedReq, redactedAns), []);
    assert.deepEqual(
      scanRecordingObject({ request: redactedReq, answer: redactedAns }, JSON.stringify({ redactedReq, redactedAns })),
      [],
    );

    // Reviewer case (Item 6): echoed sensitive PAN (echo: [2, 11]) + field 52 pin block must validate and pass secret scan
    const echoPanSpec = parseSpec({
      iso8583: 1987,
      frame: { prefix: 2, encoding: 'binary' },
      mti: { encoding: 'ascii' },
      bitmap: { encoding: 'binary' },
      fields: {
        2: { name: 'pan', type: 'n', length: 19, variable: 'LL', sensitive: 'pan' },
        11: { name: 'stan', type: 'n', length: 6 },
        39: { name: 'responseCode', type: 'an', length: 2 },
        52: { name: 'pinBlock', type: 'b', length: 8, sensitive: 'secret' },
      },
      messages: {
        '0200': { name: 'Req', required: [2, 11], optional: [52], answer: '0210' },
        '0210': { name: 'Resp', required: [2, 11, 39], responseCodes: ['00'] },
      },
      echo: [2, 11],
    });
    const echoReq = { mti: '0200', fields: { 2: '4111111111111111', 11: '000001', 52: 'AABBCCDDEEFF0011' } };
    const echoAns = { mti: '0210', fields: { 2: '4111111111111111', 11: '000001', 39: '00' } };
    const redEchoReq = redactIso8583(echoPanSpec, echoReq, []);
    const redEchoAns = redactIso8583(echoPanSpec, echoAns, []);
    assert.equal(redEchoReq.fields[2], redEchoAns.fields[2]);
    assert.equal(isLuhnValid(redEchoReq.fields[2]), false);
    assert.equal(redEchoReq.fields[52], '0000000000000000');
    assert.deepEqual(answerViolations(echoPanSpec, redEchoReq, redEchoAns), []);
    assert.deepEqual(
      scanRecordingObject(
        { request: redEchoReq, answer: redEchoAns },
        JSON.stringify({ request: redEchoReq, answer: redEchoAns }),
      ),
      [],
    );
  });

  it('redacts CSV and fixed-width files while keeping them valid, and refuses when redaction breaks the format', async () => {
    const dir = tempDir('vgate-rec-batch-');
    const csvPath = join(dir, 'recon.format.yaml');
    writeFileSync(
      csvPath,
      [
        'format: csv',
        'encoding: utf-8',
        'lineEnding: lf',
        'columns:',
        '  - { name: ref, type: text }',
        '  - { name: account, type: text }',
        '  - { name: status, type: code, enum: [OK, FAIL] }',
      ].join('\n'),
    );
    const csvFormat = loadFormat(csvPath);
    const csvBytes = Buffer.from('ref,account,status\nR1,ACC-999,OK\n');
    const redactedCsv = await redactBatchFile(csvFormat, csvBytes, ['account']);
    assert.match(redactedCsv.content, /R1,<redacted>,OK/);
    assert.deepEqual(await validateFile(csvFormat, redactedCsv.bytes), []);

    await assert.rejects(() => redactBatchFile(csvFormat, csvBytes, ['status']), /Redaction broke CSV format.*status/);

    const fwPath = join(dir, 'settle.format.yaml');
    writeFileSync(
      fwPath,
      [
        'format: fixed-width',
        'encoding: ascii',
        'lineEnding: lf',
        'records:',
        '  - type: detail',
        '    when: { at: 1, value: D }',
        '    fields:',
        '      - { name: tag, at: 1, length: 1, value: D }',
        '      - { name: acct, at: 2, length: 6, type: text }',
        '      - { name: amount, at: 8, length: 6, type: number, scale: 2 }',
      ].join('\n'),
    );
    const fwFormat = loadFormat(fwPath);
    const fwBytes = Buffer.from('DAC1234000100\n');
    const redactedFw = await redactBatchFile(fwFormat, fwBytes, ['acct']);
    assert.equal(redactedFw.content, 'DXXXXXX000100\n');
    assert.deepEqual(await validateFile(fwFormat, redactedFw.bytes), []);
  });

  it('detects sandbox secrets, AWS/GitHub/Slack/PEM/JWT tokens and unmasked Luhn-valid PANs, without false positives on masked PANs or zeros', () => {
    assert.equal(isLuhnValid('4000001234560001'), true);
    assert.equal(isLuhnValid('0000000000000000'), false);
    assert.equal(isLuhnValid('4000001234560003'), false);

    assert.ok(scanRecordingSecrets('{"x":"my-live-token-99"}', ['my-live-token-99']).length > 0);
    assert.ok(scanRecordingSecrets('{"k":"AKIAIOSFODNN7EXAMPLE"}').some((s) => /AWS/.test(s)));
    assert.ok(scanRecordingSecrets(`{"k":"ghp_${'a'.repeat(36)}"}`).some((s) => /GitHub/.test(s)));
    assert.ok(scanRecordingSecrets(`{"k":"github_pat_${'A'.repeat(24)}"}`).some((s) => /GitHub/.test(s)));
    assert.ok(scanRecordingSecrets('{"k":"xoxb-1234567890-abcdef"}').some((s) => /Slack/.test(s)));
    assert.ok(scanRecordingSecrets('-----BEGIN RSA PRIVATE KEY-----\nabc').some((s) => /PEM/.test(s)));
    assert.ok(scanRecordingSecrets('{"t":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig"}').some((s) => /JWT/.test(s)));
    assert.ok(scanRecordingSecrets('{"pan":"4000001234560001"}').some((s) => /Luhn-valid PAN/.test(s)));
    assert.ok(scanRecordingSecrets('{"pan":"4000-0012-3456-0001"}').some((s) => /Luhn-valid PAN/.test(s)));

    // Clean masked PAN and redacted zeros must pass cleanly.
    assert.deepEqual(
      scanRecordingSecrets('{"pan":"400000******0002","zero":"0000000000000000","id":"123456789012345"}'),
      [],
    );

    // Item 5: JSON-escaped, XML-escaped (named & numeric refs), percent-encoded and base64 secrets are all caught.
    const quotedSecret = 'Tok"en-12345';
    const recQuoted = { request: { body: { echo: quotedSecret } } };
    const serQuoted = JSON.stringify(recQuoted, null, 2);
    assert.ok(scanRecordingSecrets(serQuoted, [quotedSecret]).some((s) => /sandbox secret/.test(s)));
    assert.ok(scanRecordingObject(recQuoted, serQuoted, [quotedSecret]).some((s) => /sandbox secret/.test(s)));

    const xmlSecret = 'p4ss>word99';
    const redactedXml = redactXml(`<Auth xmlns="urn:x"><Password>${xmlSecret}</Password><Other>1</Other></Auth>`, [
      'Other',
    ]);
    assert.match(redactedXml, /p4ss&gt;word99/);
    const xmlObj = { body: redactedXml };
    const xmlSer = JSON.stringify(xmlObj);
    assert.ok(scanRecordingSecrets(xmlSer, [xmlSecret]).some((s) => /sandbox secret/.test(s)));
    assert.ok(scanRecordingObject(xmlObj, xmlSer, [xmlSecret]).some((s) => /sandbox secret/.test(s)));

    // Numeric character references, percent-encoding, and base64 forms
    assert.ok(scanRecordingSecrets('{"body":"p4ss&#62;word99"}', [xmlSecret]).some((s) => /sandbox secret/.test(s)));
    assert.ok(scanRecordingSecrets('{"body":"p4ss&#x3e;word99"}', [xmlSecret]).some((s) => /sandbox secret/.test(s)));
    assert.ok(scanRecordingSecrets('{"url":"/a/p4ss%3Eword99"}', [xmlSecret]).some((s) => /sandbox secret/.test(s)));
    assert.ok(
      scanRecordingSecrets(`{"b64":"${Buffer.from(xmlSecret).toString('base64')}"}`, [xmlSecret]).some((s) =>
        /sandbox secret/.test(s),
      ),
    );

    // Item 3: maskSensitiveText masks contiguous, hyphenated, and spaced Amex-shaped PANs plus JWTs
    assert.equal(maskSensitiveText('card 3782 822463 10005 declined'), 'card 378282*****0005 declined');
    assert.equal(maskSensitiveText('card 4111-1111-1111-1111 ok'), 'card 411111******1111 ok');
    assert.equal(maskSensitiveText('fault eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig'), 'fault <redacted>');
  });
});

describe('recordings: config parsing & replay on HTTP, SOAP and ISO 8583 stubs', () => {
  it('sets recordings directory on parsed http-stub, soap-stub and iso8583-stub dependencies', () => {
    const parsed = parseDependencies(
      {
        payouts: { kind: 'http-stub', adminUrl: 'http://127.0.0.1:8080', contract: 'deps/payouts.openapi.yaml' },
        kyc: { kind: 'soap-stub', adminUrl: 'http://127.0.0.1:8081', contract: 'deps/kyc.wsdl' },
        corebank: { kind: 'iso8583-stub', adminUrl: 'http://127.0.0.1:8082', spec: 'deps/corebank.iso8583.yaml' },
      },
      '/svc',
      true,
    );
    assert.equal((parsed.payouts as { recordings?: string }).recordings, '/svc/deps/recordings/payouts');
    assert.equal((parsed.kyc as { recordings?: string }).recordings, '/svc/deps/recordings/kyc');
    assert.equal((parsed.corebank as { recordings?: string }).recordings, '/svc/deps/recordings/corebank');

    const soapDep = parseLegacyDependency(
      'soap-stub',
      { adminUrl: 'http://127.0.0.1:8081', contract: 'deps/kyc.wsdl' },
      'dependencies.kyc',
      '/svc',
    );
    assert.equal((soapDep as { recordings?: string }).recordings, '/svc/deps/recordings/kyc');
  });

  it('replays a valid HTTP recording, records coverage, refuses stale/missing recordings and conflicting options', async () => {
    const dir = tempDir('vgate-replay-http-');
    const contractPath = join(dir, 'payouts.openapi.yaml');
    const recDir = join(dir, 'deps/recordings/payouts');
    mkdirSync(recDir, { recursive: true });
    writeFileSync(contractPath, OPENAPI_YAML);

    const validRec: HttpRecording = {
      schema: RECORDING_SCHEMA,
      dependency: 'payouts',
      kind: 'http-stub',
      name: 'payout-ok',
      recordedAt: '2026-12-07T00:00:00.000Z',
      contract: 'services/remit/deps/payouts.openapi.yaml',
      request: { operation: 'POST /payouts', path: '/payouts', body: { ref: 'r1' } },
      answer: {
        status: 201,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: { id: 'p_1', status: 'accepted' },
      },
    };
    writeFileSync(join(recDir, 'payout-ok.json'), JSON.stringify(validRec, null, 2));

    const staleRec: HttpRecording = {
      ...validRec,
      name: 'payout-stale',
      answer: { status: 201, headers: {}, body: { id: 'p_1', status: 'accepted', extraField: true } },
    };
    writeFileSync(join(recDir, 'payout-stale.json'), JSON.stringify(staleRec, null, 2));

    const wm = await startFakeWireMock();
    const coverage: StubRecord[] = [];
    const stub = new HttpStub(
      'payouts',
      { kind: 'http-stub', adminUrl: wm.url, contract: contractPath, recordings: recDir },
      OpenApiContract.load(contractPath, { strictResponseProperties: true }),
      (r) => coverage.push(r),
    );

    await stub.stub({ operation: 'POST /payouts', match: { '$.ref': 'tx-1' }, recording: 'payout-ok', delayMs: 50 });
    assert.equal(wm.mappings.length, 1);
    const respHeaders = (wm.mappings[0].response as { headers: Record<string, string> }).headers;
    assert.equal(
      Object.keys(respHeaders).filter((k) => k.toLowerCase() === 'content-type').length,
      1,
      `expected exactly one Content-Type header, got: ${JSON.stringify(respHeaders)}`,
    );
    assert.deepEqual(wm.mappings[0].response, {
      status: 201,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      jsonBody: { id: 'p_1', status: 'accepted' },
      fixedDelayMilliseconds: 50,
    });
    assert.deepEqual(coverage, [{ dependency: 'payouts', operation: 'POST /payouts', status: 201 }]);

    // Stale recording breaks current contract -> StubViolation telling user to re-record
    await assert.rejects(
      () => stub.stub({ operation: 'POST /payouts', match: { '$.ref': 'tx-2' }, recording: 'payout-stale' }),
      (err: unknown) => err instanceof StubViolation && /no longer matches.*re-record/s.test(err.message),
    );

    // Missing recording names expected path
    await assert.rejects(
      () => stub.stub({ operation: 'POST /payouts', match: { '$.ref': 'tx-3' }, recording: 'does-not-exist' }),
      (err: unknown) => err instanceof Error && err.message.includes(join(recDir, 'does-not-exist.json')),
    );

    // Explicitly passing body or status together with recording is a usage error
    await assert.rejects(
      () =>
        stub.stub({
          operation: 'POST /payouts',
          match: { '$.ref': 'tx-4' },
          recording: 'payout-ok',
          status: 201,
        } as unknown as Parameters<HttpStub['stub']>[0]),
      /cannot specify status or body together with recording/,
    );

    // Wrong dependency or path traversal refused by loadRecording
    assert.throws(() => loadRecording(recDir, 'other-dep', 'http-stub', 'payout-ok'), /is for dependency "payouts"/);
    assert.throws(() => loadRecording(recDir, 'payouts', 'http-stub', '../escape'), /Invalid recording name/);
  });

  it('replays SOAP response and fault recordings, refuses stale/missing recordings and conflicting options', async () => {
    const dir = tempDir('vgate-replay-soap-');
    const wsdlPath = join(dir, 'screening.wsdl');
    const recDir = join(dir, 'deps/recordings/kyc');
    mkdirSync(recDir, { recursive: true });
    writeFileSync(wsdlPath, SCREENING_WSDL);

    const okRec: SoapRecording = {
      schema: RECORDING_SCHEMA,
      dependency: 'kyc',
      kind: 'soap-stub',
      name: 'screen-clear',
      recordedAt: '2026-12-07T00:00:00.000Z',
      contract: 'services/remit/deps/kyc/screening.wsdl',
      request: {
        operation: 'ScreenCustomer',
        body: '<ScreenRequest xmlns="urn:example:kyc"><customerId>c1</customerId></ScreenRequest>',
      },
      answer: {
        kind: 'response',
        body: '<ScreenResponse xmlns="urn:example:kyc"><decision>CLEAR</decision><taxId>&lt;redacted&gt;</taxId></ScreenResponse>',
      },
    };
    const faultRec: SoapRecording = {
      ...okRec,
      name: 'screen-unknown',
      answer: {
        kind: 'fault',
        name: 'UnknownCustomer',
        code: 'soap:Client',
        reason: 'not found',
        body: '<UnknownCustomerFault xmlns="urn:example:kyc"><customerId>missing</customerId></UnknownCustomerFault>',
      },
    };
    const staleRec: SoapRecording = {
      ...okRec,
      name: 'screen-stale',
      answer: {
        kind: 'response',
        body: '<ScreenResponse xmlns="urn:example:kyc"><decision>CLEAR</decision><undeclared>bad</undeclared></ScreenResponse>',
      },
    };
    writeFileSync(join(recDir, 'screen-clear.json'), JSON.stringify(okRec));
    writeFileSync(join(recDir, 'screen-unknown.json'), JSON.stringify(faultRec));
    writeFileSync(join(recDir, 'screen-stale.json'), JSON.stringify(staleRec));

    const wm = await startFakeWireMock();
    const coverage: StubRecord[] = [];
    const soap = SoapStub.forDependency(
      'kyc',
      { kind: 'soap-stub', adminUrl: wm.url, contract: wsdlPath, recordings: recDir },
      (r) => coverage.push(r),
    );

    await soap.stub({
      operation: 'ScreenCustomer',
      match: { 'ScreenRequest/customerId': 'c-1' },
      recording: 'screen-clear',
    });
    await soap.stub({
      operation: 'ScreenCustomer',
      match: { 'ScreenRequest/customerId': 'c-2' },
      recording: 'screen-unknown',
    });
    assert.equal(wm.mappings.length, 2);
    const respEnv = parseEnvelope((wm.mappings[0].response as { body: string }).body, '1.1');
    assert.equal(respEnv.kind, 'payload');
    const faultEnv = parseEnvelope((wm.mappings[1].response as { body: string }).body, '1.1');
    assert.equal(faultEnv.kind, 'fault');
    assert.deepEqual(coverage, [
      { dependency: 'kyc', operation: 'ScreenCustomer', status: 'response' },
      { dependency: 'kyc', operation: 'ScreenCustomer', status: 'fault:UnknownCustomer' },
    ]);

    await assert.rejects(
      () =>
        soap.stub({
          operation: 'ScreenCustomer',
          match: { 'ScreenRequest/customerId': 'c-3' },
          recording: 'screen-stale',
        }),
      (err: unknown) => err instanceof StubViolation && /no longer matches.*re-record/s.test(err.message),
    );
    await assert.rejects(
      () =>
        soap.stub({
          operation: 'ScreenCustomer',
          match: { 'ScreenRequest/customerId': 'c-4' },
          recording: 'missing-rec',
        }),
      (err: unknown) => err instanceof Error && err.message.includes(join(recDir, 'missing-rec.json')),
    );
    await assert.rejects(
      () =>
        soap.stub({
          operation: 'ScreenCustomer',
          match: { 'ScreenRequest/customerId': 'c-5' },
          recording: 'screen-clear',
          body: '<ScreenResponse xmlns="urn:example:kyc"><decision>CLEAR</decision></ScreenResponse>',
        } as unknown as Parameters<SoapStub['stub']>[0]),
      /cannot specify body, fault or headers together with recording/,
    );
  });

  it('replays ISO 8583 recording with live echo fields, refuses stale/missing recordings and conflicting options', async () => {
    const dir = tempDir('vgate-replay-iso-');
    const specPath = join(dir, 'corebank.iso8583.yaml');
    const recDir = join(dir, 'deps/recordings/corebank');
    mkdirSync(recDir, { recursive: true });
    writeFileSync(specPath, ISO_SPEC_YAML);
    const spec = parseSpec(parse(ISO_SPEC_YAML));

    const okRec: Iso8583Recording = {
      schema: RECORDING_SCHEMA,
      dependency: 'corebank',
      kind: 'iso8583-stub',
      name: 'debit-ok',
      recordedAt: '2026-12-07T00:00:00.000Z',
      contract: 'services/remit/deps/corebank.iso8583.yaml',
      request: {
        mti: '0200',
        fields: {
          2: '400000******0002',
          3: '000000',
          4: '000000010000',
          7: '1207120000',
          11: '000001',
          37: 'ORIGRRN00001',
          41: 'ORIGTERM',
        },
      },
      answer: {
        mti: '0210',
        fields: {
          3: '000000',
          4: '000000010000',
          7: '1207120000',
          11: '000001',
          37: 'ORIGRRN00001',
          39: '00',
          41: 'ORIGTERM',
        },
      },
    };
    const staleRec: Iso8583Recording = {
      ...okRec,
      name: 'debit-stale',
      answer: { mti: '0210', fields: { ...okRec.answer.fields, 39: '88' } }, // undocumented response code
    };
    writeFileSync(join(recDir, 'debit-ok.json'), JSON.stringify(okRec));
    writeFileSync(join(recDir, 'debit-stale.json'), JSON.stringify(staleRec));

    const sim = await startIso8583Simulator({ spec });
    sims.push(sim);

    const coverage: StubRecord[] = [];
    const stub = Iso8583Stub.forDependency(
      'corebank',
      { kind: 'iso8583-stub', adminUrl: sim.adminUrl, spec: specPath, recordings: recDir },
      (r) => coverage.push(r),
    );

    await stub.stub({ mti: '0200', match: { 11: '654321' }, recording: 'debit-ok' });
    assert.deepEqual(coverage, [{ dependency: 'corebank', operation: '0200', status: '00' }]);

    const client = new Iso8583Client(sim.host, sim.tcpPort, spec);
    try {
      const answer = await client.send({
        mti: '0200',
        fields: {
          2: '4000001234560002',
          3: '000000',
          4: '000000010000',
          7: '1207120000',
          11: '654321',
          37: 'LIVERRN00099',
          41: 'LIVETERM',
        },
      });
      assert.equal(answer.mti, '0210');
      assert.equal(answer.fields[39], '00');
      // Echo fields MUST come from the live request, never the recorded one!
      assert.equal(answer.fields[11], '654321');
      assert.equal(answer.fields[37], 'LIVERRN00099');
      assert.equal(answer.fields[41], 'LIVETERM');
    } finally {
      await client.close();
      await stub.cleanup();
    }

    await assert.rejects(
      () => stub.stub({ mti: '0200', match: { 11: '111111' }, recording: 'debit-stale' }),
      (err: unknown) => err instanceof StubViolation && /no longer matches.*re-record/s.test(err.message),
    );
    await assert.rejects(
      () => stub.stub({ mti: '0200', match: { 11: '111112' }, recording: 'missing-iso' }),
      (err: unknown) => err instanceof Error && err.message.includes(join(recDir, 'missing-iso.json')),
    );
    await assert.rejects(
      () =>
        stub.stub({
          mti: '0200',
          match: { 11: '111113' },
          recording: 'debit-ok',
          answer: { fields: { 39: '00' } },
        } as unknown as Parameters<Iso8583Stub['stub']>[0]),
      /cannot specify answer or noAnswer together with recording/,
    );
  });
});
