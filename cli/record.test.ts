import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parse } from 'yaml';
import { startMemorySftp, type MemorySftp } from '../framework/deps/sftp-memory-server.ts';
import {
  isLuhnValid,
  type HttpRecording,
  type Iso8583Recording,
  type SftpRecording,
  type SoapRecording,
} from '../framework/deps/recordings.ts';
import { parseSpec } from '../framework/iso8583/spec.ts';
import { Iso8583Client } from '../framework/iso8583/client.ts';
import { Iso8583Stub } from '../framework/iso8583/stub.ts';
import { readProject } from '../framework/project.ts';
import { startIso8583Simulator, type RunningSimulator } from '../framework/sim/server.ts';
import { buildEnvelope, buildFaultEnvelope } from '../framework/soap/envelope.ts';
import { EXIT, UsageError } from './output.ts';
import { record } from './record.ts';

const dirs: string[] = [];
const servers: Server[] = [];
const sims: RunningSimulator[] = [];
const sftps: MemorySftp[] = [];

after(async () => {
  for (const sftp of sftps) await sftp.close();
  for (const sim of sims) await sim.close();
  for (const s of servers) s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempProject(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(root);
  writeFileSync(join(root, 'vgate.yaml'), 'version: 0.4.0\nservicesDir: services\n');
  mkdirSync(join(root, 'services/remit/deps'), { recursive: true });
  return root;
}

const HTTP_CONTRACT = `openapi: 3.1.0
info: { title: Payouts, version: '1' }
paths:
  /payouts:
    post:
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [reference, amount]
              properties:
                reference: { type: string }
                amount: { type: integer }
                note: { type: string }
      responses:
        '201':
          description: accepted
          content:
            application/json:
              schema:
                type: object
                required: [id, status, amount]
                properties:
                  id: { type: string }
                  status: { type: string, enum: [accepted] }
                  amount: { type: integer }
                  accountToken: { type: string }
`;

const SOAP_WSDL = `<?xml version="1.0" encoding="UTF-8"?>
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
          <xs:element name="score" type="xs:integer"/>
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
  <wsdl:message name="UnknownMsg"><wsdl:part name="detail" element="tns:UnknownCustomerFault"/></wsdl:message>
  <wsdl:portType name="KycPort">
    <wsdl:operation name="ScreenCustomer">
      <wsdl:input message="tns:ScreenIn"/>
      <wsdl:output message="tns:ScreenOut"/>
      <wsdl:fault name="UnknownCustomer" message="tns:UnknownMsg"/>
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

const ISO_SPEC = `iso8583: 1987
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
  '0200': { name: Debit, required: [2, 3, 4, 7, 11, 37, 41], optional: [48, 52], answer: '0210' }
  '0210': { name: DebitResp, required: [3, 4, 7, 11, 37, 39, 41], optional: [48], responseCodes: ['00', '51', '91'] }
echo: [11, 37, 41]
`;

const CSV_FORMAT = `format: csv
encoding: utf-8
lineEnding: lf
columns:
  - { name: transferId, type: text }
  - { name: account, type: text }
  - { name: status, type: code, enum: [SETTLED, REJECTED] }
`;

async function startHttpSandbox(
  handler: (body: Record<string, unknown>) => { status: number; headers?: Record<string, string>; body: unknown },
): Promise<string> {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const reply = handler(parsed);
      res
        .writeHead(reply.status, {
          'content-type': 'application/json',
          'set-cookie': 'session=top-secret',
          'x-custom-secret': 'drop-me',
          ...reply.headers,
        })
        .end(JSON.stringify(reply.body));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('vgate record: http-stub', () => {
  it('refuses a dependency name that is not a plain label (e.g. ../../x) before touching any path', async () => {
    const root = tempProject('vgate-record-baddep-');
    for (const bad of ['../../x', 'a..b', '../remit', 'dep/sub']) {
      await assert.rejects(record(readProject(root), { env: 'local', service: 'remit', dependency: bad }), UsageError);
    }
  });

  it('requires unique valid recording names on every request', async () => {
    const root = tempProject('vgate-record-names-');
    writeFileSync(join(root, 'services/remit/deps/payouts.openapi.yaml'), HTTP_CONTRACT);
    writeFileSync(
      join(root, 'services/remit/service.yaml'),
      [
        'name: remit',
        'environments:',
        '  local:',
        '    dependencies:',
        '      payouts:',
        '        kind: http-stub',
        '        adminUrl: http://127.0.0.1:1',
        '        contract: deps/payouts.openapi.yaml',
        '        sandbox:',
        '          url: http://127.0.0.1:1',
        '          requests:',
        "            - { operation: 'POST /payouts', body: { reference: 'r1', amount: 100 } }",
      ].join('\n'),
    );
    await assert.rejects(
      record(readProject(root), { env: 'local', service: 'remit', dependency: 'payouts' }),
      UsageError,
    );

    // Duplicate names are also a UsageError
    writeFileSync(
      join(root, 'services/remit/service.yaml'),
      [
        'name: remit',
        'environments:',
        '  local:',
        '    dependencies:',
        '      payouts:',
        '        kind: http-stub',
        '        adminUrl: http://127.0.0.1:1',
        '        contract: deps/payouts.openapi.yaml',
        '        sandbox:',
        '          url: http://127.0.0.1:1',
        '          requests:',
        "            - { name: same-name, operation: 'POST /payouts', body: { reference: 'r1', amount: 100 } }",
        "            - { name: same-name, operation: 'POST /payouts', body: { reference: 'r2', amount: 200 } }",
      ].join('\n'),
    );
    await assert.rejects(
      record(readProject(root), { env: 'local', service: 'remit', dependency: 'payouts' }),
      /duplicate recording name/,
    );
  });

  it('writes redacted HTTP recording (dropping auth/cookie headers), writes proposal on undocumented answer, and refuses leaked secrets or broken redaction', async () => {
    process.env.PAYOUTS_KEY = 'live-sandbox-secret-xyz';
    try {
      const url = await startHttpSandbox((req) => {
        if (req.reference === 'ok-1') {
          return {
            status: 201,
            body: { id: 'p_1', status: 'accepted', amount: 100, accountToken: 'tok_secret_value' },
          };
        }
        if (req.reference === 'drift-1') {
          return {
            status: 201,
            body: { id: 'p_2', status: 'accepted', amount: 100, undocumentedField: 'surprise' },
          };
        }
        if (req.reference === 'leak-jwt') {
          return {
            status: 201,
            body: { id: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.signature', status: 'accepted', amount: 100 },
          };
        }
        return { status: 503, body: { error: 'busy' } };
      });

      // 1. Clean recording with redact: ['$.accountToken']
      const rootOk = tempProject('vgate-record-http-ok-');
      writeFileSync(join(rootOk, 'services/remit/deps/payouts.openapi.yaml'), HTTP_CONTRACT);
      writeFileSync(
        join(rootOk, 'services/remit/service.yaml'),
        [
          'name: remit',
          'environments:',
          '  local:',
          '    dependencies:',
          '      payouts:',
          '        kind: http-stub',
          '        adminUrl: http://127.0.0.1:1',
          '        contract: deps/payouts.openapi.yaml',
          '        sandbox:',
          `          url: ${url}`,
          "          headers: { Authorization: 'Bearer ${PAYOUTS_KEY}', 'X-Custom-Secret': 'x' }",
          '          redact: [$.accountToken]',
          '          requests:',
          "            - { name: payout-ok, operation: 'POST /payouts', body: { reference: 'ok-1', amount: 100 } }",
        ].join('\n'),
      );
      const resOk = await record(readProject(rootOk), { env: 'local', service: 'remit', dependency: 'payouts' });
      assert.equal(resOk.exitCode, EXIT.ok, resOk.summary);
      const recFile = join(rootOk, 'services/remit/deps/recordings/payouts/payout-ok.json');
      assert.ok(existsSync(recFile));
      const saved = JSON.parse(readFileSync(recFile, 'utf8')) as HttpRecording;
      assert.equal(saved.schema, 'vgate.recording/1');
      assert.equal(saved.dependency, 'payouts');
      assert.equal(saved.kind, 'http-stub');
      assert.equal(saved.name, 'payout-ok');
      assert.equal(saved.contract, 'services/remit/deps/payouts.openapi.yaml');
      assert.deepEqual(saved.answer.headers, { 'content-type': 'application/json' });
      assert.equal((saved.answer.body as Record<string, unknown>).accountToken, '<redacted>');

      // 2. Undocumented answer -> NOT saved, writes reports/record/payouts.md, exits 1
      const rootDrift = tempProject('vgate-record-http-drift-');
      writeFileSync(join(rootDrift, 'services/remit/deps/payouts.openapi.yaml'), HTTP_CONTRACT);
      writeFileSync(
        join(rootDrift, 'services/remit/service.yaml'),
        [
          'name: remit',
          'environments:',
          '  local:',
          '    dependencies:',
          '      payouts:',
          '        kind: http-stub',
          '        adminUrl: http://127.0.0.1:1',
          '        contract: deps/payouts.openapi.yaml',
          '        sandbox:',
          `          url: ${url}`,
          '          requests:',
          "            - { name: payout-drift, operation: 'POST /payouts', body: { reference: 'drift-1', amount: 100 } }",
        ].join('\n'),
      );
      const resDrift = await record(readProject(rootDrift), { env: 'local', service: 'remit', dependency: 'payouts' });
      assert.equal(resDrift.exitCode, EXIT.failed);
      assert.ok(!existsSync(join(rootDrift, 'services/remit/deps/recordings/payouts/payout-drift.json')));
      const proposal = join(rootDrift, 'reports/record/payouts.md');
      assert.ok(existsSync(proposal));
      assert.match(readFileSync(proposal, 'utf8'), /undocumentedField/);

      // 3. Secret scan (JWT in second request) -> writes NOTHING for the whole dependency, exits 1
      const rootLeak = tempProject('vgate-record-http-leak-');
      writeFileSync(join(rootLeak, 'services/remit/deps/payouts.openapi.yaml'), HTTP_CONTRACT);
      writeFileSync(
        join(rootLeak, 'services/remit/service.yaml'),
        [
          'name: remit',
          'environments:',
          '  local:',
          '    dependencies:',
          '      payouts:',
          '        kind: http-stub',
          '        adminUrl: http://127.0.0.1:1',
          '        contract: deps/payouts.openapi.yaml',
          '        sandbox:',
          `          url: ${url}`,
          '          requests:',
          "            - { name: payout-clean, operation: 'POST /payouts', body: { reference: 'ok-1', amount: 100 } }",
          "            - { name: payout-leak, operation: 'POST /payouts', body: { reference: 'leak-jwt', amount: 100 } }",
        ].join('\n'),
      );
      const resLeak = await record(readProject(rootLeak), { env: 'local', service: 'remit', dependency: 'payouts' });
      assert.equal(resLeak.exitCode, EXIT.failed);
      assert.match((resLeak.text ?? []).join('\n'), /secret scan.*JWT/s);
      assert.ok(!existsSync(join(rootLeak, 'services/remit/deps/recordings/payouts/payout-clean.json')));
      assert.ok(!existsSync(join(rootLeak, 'services/remit/deps/recordings/payouts/payout-leak.json')));

      // 4. Redaction breaks schema (redacting integer $.amount -> '<redacted>') -> refused naming field, writes nothing
      const rootBadRedact = tempProject('vgate-record-http-badredact-');
      writeFileSync(join(rootBadRedact, 'services/remit/deps/payouts.openapi.yaml'), HTTP_CONTRACT);
      writeFileSync(
        join(rootBadRedact, 'services/remit/service.yaml'),
        [
          'name: remit',
          'environments:',
          '  local:',
          '    dependencies:',
          '      payouts:',
          '        kind: http-stub',
          '        adminUrl: http://127.0.0.1:1',
          '        contract: deps/payouts.openapi.yaml',
          '        sandbox:',
          `          url: ${url}`,
          '          redact: [$.amount]',
          '          requests:',
          "            - { name: payout-ok, operation: 'POST /payouts', body: { reference: 'ok-1', amount: 100 } }",
        ].join('\n'),
      );
      const resBad = await record(readProject(rootBadRedact), {
        env: 'local',
        service: 'remit',
        dependency: 'payouts',
      });
      assert.equal(resBad.exitCode, EXIT.failed);
      assert.match((resBad.text ?? []).join('\n'), /broke the OpenAPI contract.*\$\.amount/s);
      assert.ok(!existsSync(join(rootBadRedact, 'services/remit/deps/recordings/payouts/payout-ok.json')));
    } finally {
      delete process.env.PAYOUTS_KEY;
    }
  });
});

describe('vgate record: soap-stub, iso8583-stub and sftp', () => {
  it('records SOAP response and documented fault with XML redaction, and refuses redaction that breaks XSD', async () => {
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        if (raw.includes('missing-cust')) {
          res.writeHead(500, { 'content-type': 'text/xml; charset=utf-8' }).end(
            buildFaultEnvelope('1.1', {
              code: 'soap:Client',
              reason: 'unknown customer',
              detailXml:
                '<UnknownCustomerFault xmlns="urn:example:kyc"><customerId>missing-cust</customerId></UnknownCustomerFault>',
            }),
          );
          return;
        }
        res
          .writeHead(200, { 'content-type': 'text/xml; charset=utf-8' })
          .end(
            buildEnvelope(
              '1.1',
              '<ScreenResponse xmlns="urn:example:kyc"><decision>CLEAR</decision><score>10</score><taxId>TIN-999</taxId></ScreenResponse>',
            ),
          );
      });
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/soap/kyc`;

    const root = tempProject('vgate-record-soap-');
    mkdirSync(join(root, 'services/remit/deps/kyc'), { recursive: true });
    writeFileSync(join(root, 'services/remit/deps/kyc/screening.wsdl'), SOAP_WSDL);
    const makeYaml = (redactLine: string) =>
      [
        'name: remit',
        'environments:',
        '  local:',
        '    dependencies:',
        '      kyc:',
        '        kind: soap-stub',
        '        adminUrl: http://127.0.0.1:1',
        '        contract: deps/kyc/screening.wsdl',
        '        sandbox:',
        `          url: ${url}`,
        `          redact: [${redactLine}]`,
        '          requests:',
        '            - name: screen-clear',
        '              operation: ScreenCustomer',
        '              body: \'<ScreenRequest xmlns="urn:example:kyc"><customerId>c1</customerId></ScreenRequest>\'',
        '            - name: screen-unknown',
        '              operation: ScreenCustomer',
        '              body: \'<ScreenRequest xmlns="urn:example:kyc"><customerId>missing-cust</customerId></ScreenRequest>\'',
        '              fault: UnknownCustomer',
      ].join('\n');

    writeFileSync(join(root, 'services/remit/service.yaml'), makeYaml('ScreenResponse/taxId'));
    const res = await record(readProject(root), { env: 'local', service: 'remit', dependency: 'kyc' });
    assert.equal(res.exitCode, EXIT.ok, res.summary);
    const clearRec = JSON.parse(
      readFileSync(join(root, 'services/remit/deps/recordings/kyc/screen-clear.json'), 'utf8'),
    ) as SoapRecording;
    assert.equal(clearRec.answer.kind, 'response');
    assert.match(clearRec.answer.body, /&lt;redacted&gt;/);
    const faultRec = JSON.parse(
      readFileSync(join(root, 'services/remit/deps/recordings/kyc/screen-unknown.json'), 'utf8'),
    ) as SoapRecording;
    assert.equal(faultRec.answer.kind, 'fault');
    assert.equal(faultRec.answer.name, 'UnknownCustomer');

    // Redacting integer element ScreenResponse/score breaks XSD -> refused
    const rootBad = tempProject('vgate-record-soap-bad-');
    mkdirSync(join(rootBad, 'services/remit/deps/kyc'), { recursive: true });
    writeFileSync(join(rootBad, 'services/remit/deps/kyc/screening.wsdl'), SOAP_WSDL);
    writeFileSync(join(rootBad, 'services/remit/service.yaml'), makeYaml('ScreenResponse/score'));
    const resBad = await record(readProject(rootBad), { env: 'local', service: 'remit', dependency: 'kyc' });
    assert.equal(resBad.exitCode, EXIT.failed);
    assert.match((resBad.text ?? []).join('\n'), /broke the WSDL XSD.*ScreenResponse\/score/s);
    assert.ok(!existsSync(join(rootBad, 'services/remit/deps/recordings/kyc/screen-clear.json')));

    // Item 2 & 3 (reviewer soap-probe / soap-probe2): record refuses HTTP 200 text/html fault with extra detail child,
    // and masks PANs quoted by libxml2 in reports/record/kyc.md and stdout.
    const probeServer = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        if (raw.includes('extra-fault')) {
          res
            .writeHead(200, { 'content-type': 'text/html' })
            .end(
              `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>` +
                `<soap:Fault><faultcode>soap:Client</faultcode><faultstring>nf</faultstring><detail>` +
                `<UnknownCustomerFault xmlns="urn:example:kyc"><customerId>c</customerId></UnknownCustomerFault>` +
                `<NewUndocumentedThing xmlns="urn:example:kyc:v2"><cardNumber>4111111111111111</cardNumber></NewUndocumentedThing>` +
                `</detail></soap:Fault></soap:Body></soap:Envelope>`,
            );
          return;
        }
        res
          .writeHead(200, { 'content-type': 'text/xml; charset=utf-8' })
          .end(
            buildEnvelope(
              '1.1',
              '<ScreenResponse xmlns="urn:example:kyc"><decision>CLEAR</decision><score>4111111111111111</score></ScreenResponse>',
            ),
          );
      });
    });
    servers.push(probeServer);
    await new Promise<void>((done) => probeServer.listen(0, '127.0.0.1', done));
    const probeUrl = `http://127.0.0.1:${(probeServer.address() as AddressInfo).port}/soap/kyc`;

    const rootProbe = tempProject('vgate-record-soap-probe-');
    mkdirSync(join(rootProbe, 'services/remit/deps/kyc'), { recursive: true });
    writeFileSync(
      join(rootProbe, 'services/remit/deps/kyc/screening.wsdl'),
      SOAP_WSDL.replace('name="score" type="xs:integer"', 'name="score" type="xs:int"'),
    );
    writeFileSync(
      join(rootProbe, 'services/remit/service.yaml'),
      [
        'name: remit',
        'environments:',
        '  local:',
        '    dependencies:',
        '      kyc:',
        '        kind: soap-stub',
        '        adminUrl: http://127.0.0.1:1',
        '        contract: deps/kyc/screening.wsdl',
        '        sandbox:',
        `          url: ${probeUrl}`,
        '          requests:',
        '            - name: bad-fault',
        '              operation: ScreenCustomer',
        '              body: \'<ScreenRequest xmlns="urn:example:kyc"><customerId>extra-fault</customerId></ScreenRequest>\'',
        '              fault: UnknownCustomer',
        '            - name: bad-int',
        '              operation: ScreenCustomer',
        '              body: \'<ScreenRequest xmlns="urn:example:kyc"><customerId>c2</customerId></ScreenRequest>\'',
      ].join('\n'),
    );
    const probeRes = await record(readProject(rootProbe), { env: 'local', service: 'remit', dependency: 'kyc' });
    assert.equal(probeRes.exitCode, EXIT.failed);
    assert.ok(!existsSync(join(rootProbe, 'services/remit/deps/recordings/kyc/bad-fault.json')));
    assert.ok(!existsSync(join(rootProbe, 'services/remit/deps/recordings/kyc/bad-int.json')));
    const proposalMd = readFileSync(join(rootProbe, 'reports/record/kyc.md'), 'utf8');
    const combinedOut = [proposalMd, probeRes.summary, ...(probeRes.text ?? [])].join('\n');
    assert.match(proposalMd, /only the documented detail element/);
    assert.ok(!combinedOut.includes('4111111111111111'), `clear PAN leaked in record output: ${combinedOut}`);
    assert.ok(combinedOut.includes('411111******1111'));

    // Item 5: XML-escaped sandbox secret (p4ss>word99 -> p4ss&gt;word99 after redactXml) is caught by secret scan
    process.env.KYC_XML_SECRET = 'p4ss>word99';
    try {
      const secretServer = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res
            .writeHead(200, { 'content-type': 'text/xml; charset=utf-8' })
            .end(
              buildEnvelope(
                '1.1',
                '<ScreenResponse xmlns="urn:example:kyc"><decision>p4ss&gt;word99</decision><score>1</score><taxId>t</taxId></ScreenResponse>',
              ),
            );
        });
      });
      servers.push(secretServer);
      await new Promise<void>((done) => secretServer.listen(0, '127.0.0.1', done));
      const secUrl = `http://127.0.0.1:${(secretServer.address() as AddressInfo).port}/soap/kyc`;
      const rootSec = tempProject('vgate-record-soap-sec-');
      mkdirSync(join(rootSec, 'services/remit/deps/kyc'), { recursive: true });
      writeFileSync(join(rootSec, 'services/remit/deps/kyc/screening.wsdl'), SOAP_WSDL);
      writeFileSync(
        join(rootSec, 'services/remit/service.yaml'),
        [
          'name: remit',
          'environments:',
          '  local:',
          '    dependencies:',
          '      kyc:',
          '        kind: soap-stub',
          '        adminUrl: http://127.0.0.1:1',
          '        contract: deps/kyc/screening.wsdl',
          '        sandbox:',
          `          url: ${secUrl}`,
          "          headers: { 'X-Api-Key': '${KYC_XML_SECRET}' }",
          '          redact: [ScreenResponse/taxId]',
          '          requests:',
          '            - name: screen-leak',
          '              operation: ScreenCustomer',
          '              body: \'<ScreenRequest xmlns="urn:example:kyc"><customerId>c1</customerId></ScreenRequest>\'',
        ].join('\n'),
      );
      const secRes = await record(readProject(rootSec), { env: 'local', service: 'remit', dependency: 'kyc' });
      assert.equal(secRes.exitCode, EXIT.failed);
      assert.match((secRes.text ?? []).join('\n'), /secret scan.*sandbox secret/);
      assert.ok(!existsSync(join(rootSec, 'services/remit/deps/recordings/kyc/screen-leak.json')));
    } finally {
      delete process.env.KYC_XML_SECRET;
    }
  });

  it('records ISO 8583 from simulator with sensitive masking + field redaction, and replays the recording live', async () => {
    const spec = parseSpec(parse(ISO_SPEC));
    const sim = await startIso8583Simulator({ spec });
    sims.push(sim);

    await fetch(`${sim.adminUrl}/__admin/stubs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mti: '0200',
        match: { 11: '000010' },
        answer: { fields: { 3: '000000', 4: '000000010000', 7: '1207120000', 39: '00', 48: 'cust-secret' } },
      }),
    });

    const root = tempProject('vgate-record-iso-');
    const specPath = join(root, 'services/remit/deps/corebank.iso8583.yaml');
    writeFileSync(specPath, ISO_SPEC);
    writeFileSync(
      join(root, 'services/remit/service.yaml'),
      [
        'name: remit',
        'environments:',
        '  local:',
        '    dependencies:',
        '      corebank:',
        '        kind: iso8583-stub',
        `        adminUrl: ${sim.adminUrl}`,
        '        spec: deps/corebank.iso8583.yaml',
        '        sandbox:',
        `          host: ${sim.host}`,
        `          port: ${sim.tcpPort}`,
        '          redact: [48]',
        '          messages:',
        '            - name: debit-approved',
        "              mti: '0200'",
        '              pad: true',
        '              fields:',
        "                2: '4000001234560001'",
        "                3: '000000'",
        "                4: '10000'",
        "                7: '1207120000'",
        "                11: '000010'",
        "                37: 'ORIGRRN00010'",
        "                41: 'ORIGTERM'",
        "                52: '0123456789ABCDEF'",
      ].join('\n'),
    );

    const res = await record(readProject(root), { env: 'local', service: 'remit', dependency: 'corebank' });
    assert.equal(res.exitCode, EXIT.ok, res.summary);

    const recFile = join(root, 'services/remit/deps/recordings/corebank/debit-approved.json');
    const saved = JSON.parse(readFileSync(recFile, 'utf8')) as Iso8583Recording;
    assert.match(saved.request.fields['2'], /^40000000000[01]0001$/);
    assert.equal(isLuhnValid(saved.request.fields['2']), false);
    assert.equal(saved.request.fields['52'], '0000000000000000');
    assert.equal(saved.answer.fields['48'], 'XXXXXXXXXXX');
    assert.equal(saved.answer.fields['39'], '00');

    // Replay the exact recorded file on Iso8583Stub and confirm live echo fields work!
    const stub = Iso8583Stub.forDependency('corebank', {
      kind: 'iso8583-stub',
      adminUrl: sim.adminUrl,
      spec: specPath,
      recordings: join(root, 'services/remit/deps/recordings/corebank'),
    });
    await stub.stub({ mti: '0200', match: { 11: '999888' }, recording: 'debit-approved' });
    const client = new Iso8583Client(sim.host, sim.tcpPort, spec);
    try {
      const liveAns = await client.send({
        mti: '0200',
        fields: {
          2: '4000001234560001',
          3: '000000',
          4: '000000010000',
          7: '1207120000',
          11: '999888',
          37: 'LIVERRN99888',
          41: 'LIVETERM',
        },
      });
      assert.equal(liveAns.fields[39], '00');
      assert.equal(liveAns.fields[48], 'XXXXXXXXXXX');
      assert.equal(liveAns.fields[11], '999888');
      assert.equal(liveAns.fields[37], 'LIVERRN99888');
    } finally {
      await client.close();
      await stub.cleanup();
    }

    // Item 6 (reviewer echo: [2, 11] case): recording an answer that echoes a sensitive PAN validates and replays live
    const echoSpecYaml = ISO_SPEC.replace(
      "'0210': { name: DebitResp, required: [3, 4, 7, 11, 37, 39, 41], optional: [48], responseCodes: ['00', '51', '91'] }",
      "'0210': { name: DebitResp, required: [2, 3, 4, 7, 11, 37, 39, 41], responseCodes: ['00', '51', '91'] }",
    ).replace('echo: [11, 37, 41]', 'echo: [2, 11, 37, 41]');
    const echoSpec = parseSpec(parse(echoSpecYaml));
    const echoSim = await startIso8583Simulator({ spec: echoSpec });
    sims.push(echoSim);
    await fetch(`${echoSim.adminUrl}/__admin/stubs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mti: '0200',
        match: { 11: '000077' },
        answer: { fields: { 3: '000000', 4: '000000010000', 7: '1207120000', 39: '00' } },
      }),
    });
    const echoRoot = tempProject('vgate-record-iso-echo-');
    const echoSpecPath = join(echoRoot, 'services/remit/deps/corebank.iso8583.yaml');
    writeFileSync(echoSpecPath, echoSpecYaml);
    writeFileSync(
      join(echoRoot, 'services/remit/service.yaml'),
      [
        'name: remit',
        'environments:',
        '  local:',
        '    dependencies:',
        '      corebank:',
        '        kind: iso8583-stub',
        `        adminUrl: ${echoSim.adminUrl}`,
        '        spec: deps/corebank.iso8583.yaml',
        '        sandbox:',
        `          host: ${echoSim.host}`,
        `          port: ${echoSim.tcpPort}`,
        '          messages:',
        '            - name: debit-echo-pan',
        "              mti: '0200'",
        '              pad: true',
        '              fields:',
        "                2: '4111111111111111'",
        "                3: '000000'",
        "                4: '10000'",
        "                7: '1207120000'",
        "                11: '000077'",
        "                37: 'ORIGRRN00077'",
        "                41: 'ORIGTERM'",
        "                52: 'AABBCCDDEEFF0011'",
      ].join('\n'),
    );
    const echoRes = await record(readProject(echoRoot), { env: 'local', service: 'remit', dependency: 'corebank' });
    assert.equal(echoRes.exitCode, EXIT.ok, echoRes.summary);
    const echoSaved = JSON.parse(
      readFileSync(join(echoRoot, 'services/remit/deps/recordings/corebank/debit-echo-pan.json'), 'utf8'),
    ) as Iso8583Recording;
    assert.equal(echoSaved.request.fields['2'], echoSaved.answer.fields['2']);
    assert.equal(isLuhnValid(echoSaved.answer.fields['2']), false);
    assert.equal(echoSaved.request.fields['52'], '0000000000000000');

    const echoStub = Iso8583Stub.forDependency('corebank', {
      kind: 'iso8583-stub',
      adminUrl: echoSim.adminUrl,
      spec: echoSpecPath,
      recordings: join(echoRoot, 'services/remit/deps/recordings/corebank'),
    });
    await echoStub.stub({ mti: '0200', match: { 11: '777888' }, recording: 'debit-echo-pan' });
    const echoClient = new Iso8583Client(echoSim.host, echoSim.tcpPort, echoSpec);
    try {
      const liveEcho = await echoClient.send({
        mti: '0200',
        fields: {
          2: '4000001234560001',
          3: '000000',
          4: '000000010000',
          7: '1207120000',
          11: '777888',
          37: 'LIVERRN77888',
          41: 'LIVETERM',
        },
      });
      // Echoed PAN and STAN come from the live request, never the recorded redacted values.
      assert.equal(liveEcho.fields[2], '4000001234560001');
      assert.equal(liveEcho.fields[11], '777888');
    } finally {
      await echoClient.close();
      await echoStub.cleanup();
    }
  });

  it('records newest matching SFTP file with column redaction and refuses if redaction breaks format', async () => {
    const server = await startMemorySftp({ folders: ['inbound'] });
    sftps.push(server);
    server.files.set('inbound/recon-20261207.csv', {
      data: Buffer.from('transferId,account,status\nTX-1,ACCT-SECRET-1,SETTLED\n'),
      mtime: 2000,
    });

    const root = tempProject('vgate-record-files-');
    mkdirSync(join(root, 'services/remit/deps/files'), { recursive: true });
    writeFileSync(join(root, 'services/remit/deps/files/recon.format.yaml'), CSV_FORMAT);
    const makeYaml = (redactCol: string) =>
      [
        'name: remit',
        'environments:',
        '  local:',
        '    dependencies:',
        '      drop:',
        '        kind: sftp',
        `        url: '${server.url}'`,
        '        folders:',
        '          inbound: { format: deps/files/recon.format.yaml }',
        '        sandbox:',
        '          name: recon-latest',
        `          url: '${server.url}'`,
        `          hostKey: '${server.hostKey}'`,
        '          folder: inbound',
        "          files: 'recon-*.csv'",
        `          redact: [${redactCol}]`,
      ].join('\n');

    writeFileSync(join(root, 'services/remit/service.yaml'), makeYaml('account'));
    const res = await record(readProject(root), { env: 'local', service: 'remit', dependency: 'drop' });
    assert.equal(res.exitCode, EXIT.ok, res.summary);
    const saved = JSON.parse(
      readFileSync(join(root, 'services/remit/deps/recordings/drop/recon-latest.json'), 'utf8'),
    ) as SftpRecording;
    assert.equal(saved.request.folder, 'inbound');
    assert.equal(saved.request.file, 'recon-20261207.csv');
    assert.equal(saved.answer.encoding, 'utf-8');
    assert.equal(saved.answer.content, 'transferId,account,status\nTX-1,<redacted>,SETTLED\n');

    // Redacting enum column status breaks format -> refused, writes nothing
    const rootBad = tempProject('vgate-record-files-bad-');
    mkdirSync(join(rootBad, 'services/remit/deps/files'), { recursive: true });
    writeFileSync(join(rootBad, 'services/remit/deps/files/recon.format.yaml'), CSV_FORMAT);
    writeFileSync(join(rootBad, 'services/remit/service.yaml'), makeYaml('status'));
    const resBad = await record(readProject(rootBad), { env: 'local', service: 'remit', dependency: 'drop' });
    assert.equal(resBad.exitCode, EXIT.failed);
    assert.match((resBad.text ?? []).join('\n'), /Redaction broke CSV format.*status/);
    assert.ok(!existsSync(join(rootBad, 'services/remit/deps/recordings/drop/recon-latest.json')));
  });
});
