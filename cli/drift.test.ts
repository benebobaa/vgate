import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parse } from 'yaml';
import { loadService } from '../framework/config.ts';
import { startMemorySftp, type MemorySftp } from '../framework/deps/sftp-memory-server.ts';
import { decode, encode, readFrames } from '../framework/iso8583/codec.ts';
import { parseSpec } from '../framework/iso8583/spec.ts';
import { readProject } from '../framework/project.ts';
import { startIso8583Simulator, type RunningSimulator } from '../framework/sim/server.ts';
import { buildEnvelope, buildFaultEnvelope } from '../framework/soap/envelope.ts';
import { checkSandbox, describe as explain, drift, redact, sandboxesOf } from './drift.ts';
import { EXIT, UsageError } from './output.ts';

// The provider's contract, inline: the self-tests also run inside users' projects, where no reference service exists.
const CONTRACT = `openapi: 3.1.0
info: { title: Payments provider, version: '1' }
paths:
  /charges:
    post:
      requestBody:
        required: true
        content: { application/json: { schema: { $ref: '#/components/schemas/ChargeRequest' } } }
      responses:
        '201':
          description: The charge succeeded
          content: { application/json: { schema: { $ref: '#/components/schemas/Charge' } } }
        '402':
          description: Declined
          content: { application/json: { schema: { $ref: '#/components/schemas/Decline' } } }
components:
  schemas:
    ChargeRequest:
      type: object
      additionalProperties: false
      required: [amount, currency, customer, reference]
      properties:
        amount: { type: integer, minimum: 1 }
        currency: { type: string, enum: [IDR, USD] }
        customer: { type: string, minLength: 1 }
        reference: { type: string, minLength: 1 }
    Charge:
      type: object
      required: [id, status, amount, currency]
      properties:
        id: { type: string }
        status: { type: string, enum: [succeeded] }
        amount: { type: integer }
        currency: { type: string, enum: [IDR, USD] }
    Decline:
      type: object
      required: [code, message]
      properties:
        code: { type: string }
        message: { type: string }
`;
const dirs: string[] = [];
const servers: Server[] = [];
const tcpServers: TcpServer[] = [];
const sims: RunningSimulator[] = [];
const sftps: MemorySftp[] = [];
after(async () => {
  for (const sftp of sftps) await sftp.close();
  for (const sim of sims) await sim.close();
  for (const tcp of tcpServers) await new Promise<void>((done) => tcp.close(() => done()));
  servers.forEach((server) => server.close());
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

/** A stand-in for the provider's sandbox: answers POST /charges (or `path`) with `charge`. */
async function provider(charge: Record<string, unknown>, status = 201, path = '/charges'): Promise<string> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== path || req.headers.authorization !== 'Bearer sandbox-key') {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(charge));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const CHARGE = { id: 'ch_test_1', status: 'succeeded', amount: 100, currency: 'IDR' };
const REQUEST = { amount: 100, currency: 'IDR', customer: 'c1', reference: 'drift-1' };

function serviceYaml(url: string, extra = ''): string {
  return [
    'name: orders',
    'environments:',
    '  local:',
    '    dependencies:',
    '      payments:',
    '        kind: http-stub',
    '        adminUrl: http://localhost:1',
    '        contract: deps/payments.openapi.yaml',
    '        sandbox:',
    `          url: ${url}`,
    "          headers: { Authorization: 'Bearer ${PAYMENTS_SANDBOX_KEY}' }",
    '          requests:',
    `            - { operation: 'POST /charges', body: ${JSON.stringify(REQUEST)} }`,
    extra,
  ].join('\n');
}

function project(url: string): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-drift-'));
  dirs.push(root);
  writeFileSync(join(root, 'vgate.yaml'), 'version: 0.4.0\nservicesDir: regression\n');
  mkdirSync(join(root, 'regression/orders/deps'), { recursive: true });
  writeFileSync(join(root, 'regression/orders/deps/payments.openapi.yaml'), CONTRACT);
  writeFileSync(join(root, 'regression/orders/service.yaml'), serviceYaml(url));
  return root;
}

describe('drift: reading the sandboxes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-drift-contract-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'deps'));
  writeFileSync(join(dir, 'deps/payments.openapi.yaml'), CONTRACT);
  const env = { PAYMENTS_SANDBOX_KEY: 'sandbox-key' };

  it('reads the sandbox, its secret and its requests, checked against the provider contract', () => {
    const [sandbox] = sandboxesOf(
      parse(serviceYaml('https://sandbox.example')),
      'orders',
      'local',
      dir,
      undefined,
      env,
    );
    assert.equal(sandbox.kind, 'http-stub');
    assert.equal(sandbox.headers.Authorization, 'Bearer sandbox-key');
    assert.deepEqual(
      sandbox.requests.map((r) => r.operation),
      ['POST /charges'],
    );
  });

  it('names a missing secret instead of sending a request without it', () => {
    assert.throws(
      () => sandboxesOf(parse(serviceYaml('https://sandbox.example')), 'orders', 'local', dir, undefined, {}),
      /PAYMENTS_SANDBOX_KEY is required/,
    );
  });

  it('refuses requests the contract does not document, or bodies it would refuse', () => {
    const unknown = serviceYaml('https://s.example').replace("'POST /charges'", "'DELETE /charges'");
    assert.throws(() => sandboxesOf(parse(unknown), 'orders', 'local', dir, undefined, env), UsageError);
    const badBody = serviceYaml('https://s.example').replace('"currency":"IDR"', '"currency":"EUR"');
    assert.throws(() => sandboxesOf(parse(badBody), 'orders', 'local', dir, undefined, env), /request schema/);
  });

  it('says a missing field plus a new one looks like a rename', () => {
    assert.match(
      explain(["/ must have required property 'id'", '/ must NOT have unevaluated properties "chargeId"']).at(-1) ?? '',
      /looks renamed: "id" missing, "chargeId" new/,
    );
  });
});

describe('a sandbox and the gate', () => {
  it("never needs the sandbox's secret to load the service for a gate", () => {
    const root = project('https://sandbox.example');
    writeFileSync(
      join(root, 'regression/orders/service.yaml'),
      `spec: openapi.yaml\n${serviceYaml('https://sandbox.example')}`.replace(
        '    dependencies:',
        '    disposable: true\n    baseUrl: http://localhost:1\n    users: {}\n    dependencies:',
      ),
    );
    delete process.env.PAYMENTS_SANDBOX_KEY;
    const svc = loadService('orders', 'local', root);
    assert.equal(svc.env.dependencies?.payments?.kind, 'http-stub');
  });
});

describe('vgate drift against a sandbox', () => {
  let compliant = '';
  let renamed = '';
  let undocumented = '';
  before(async () => {
    process.env.PAYMENTS_SANDBOX_KEY = 'sandbox-key';
    compliant = await provider(CHARGE);
    const { id, ...rest } = CHARGE;
    renamed = await provider({ ...rest, chargeId: id });
    undocumented = await provider({ code: 'gone', message: 'moved' }, 410);
  });

  it('passes when the sandbox answers as the vendored contract says', async () => {
    const result = await drift(readProject(project(compliant)), { env: 'local' });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
  });

  it('fails on a renamed field, naming the operation and the fields', async () => {
    const result = await drift(readProject(project(renamed)), { env: 'local' });
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(result.summary, /DRIFT: 1 of 1 .*payments POST \/charges/);
    assert.ok((result.text ?? []).some((line) => /looks renamed: "id" missing, "chargeId" new/.test(line)));
  });

  it('fails on a status the contract does not document', async () => {
    const [sandbox] = sandboxesOf(
      parse(serviceYaml(undocumented)),
      'orders',
      'local',
      join(project(undocumented), 'regression/orders'),
    );
    const [check] = await checkSandbox(sandbox);
    assert.equal(check.state, 'drift');
    assert.match(check.problems[0], /status 410 is not documented/);
  });

  it('never passes on a documented refusal: the call compared nothing (an expired key, a declined test card)', async () => {
    const declined = await provider({ code: 'card_declined', message: 'declined' }, 402);
    const result = await drift(readProject(project(declined)), { env: 'local' });
    assert.equal(result.exitCode, EXIT.notReady, result.summary);
    assert.match(result.summary, /NOT CHECKED: 1 of 1 .*payments POST \/charges -> 402/);
    assert.ok((result.text ?? []).some((line) => /answered 402, not the 2xx the call asks for/.test(line)));
  });

  it('compares an error answer the request names on purpose', async () => {
    const declined = await provider({ code: 'card_declined', message: 'declined' }, 402);
    const root = project(declined);
    const file = join(root, 'regression/orders/service.yaml');
    writeFileSync(
      file,
      serviceYaml(declined).replace(
        `body: ${JSON.stringify(REQUEST)} }`,
        `body: ${JSON.stringify(REQUEST)}, status: 402 }`,
      ),
    );
    const result = await drift(readProject(root), { env: 'local' });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
  });

  it('masks the sandbox secrets it prints, and keeps a provider field name on one line', async () => {
    process.env.PAYMENTS_ACCOUNT = 'acct-secret-9f2';
    try {
      const url = await provider({ ...CHARGE, 'x\n```\n@someone': 1 }, 201, '/acct-secret-9f2/charges');
      const root = project(url);
      const file = join(root, 'regression/orders/service.yaml');
      writeFileSync(
        file,
        serviceYaml(url).replace(
          `body: ${JSON.stringify(REQUEST)} }`,
          `body: ${JSON.stringify(REQUEST)}, path: '/\${PAYMENTS_ACCOUNT}/charges' }`,
        ),
      );
      const result = await drift(readProject(root), { env: 'local' });
      assert.equal(result.exitCode, EXIT.failed, result.summary);
      const printed = [...(result.text ?? []), JSON.stringify(result.data)].join('\n');
      assert.ok(!printed.includes('acct-secret-9f2'), printed);
      assert.match(printed, /\/\*\*\*\/charges/);
      assert.ok(
        (result.text ?? []).every((line) => !line.includes('\n')),
        'every printed line is one line',
      );
    } finally {
      delete process.env.PAYMENTS_ACCOUNT;
    }
  });

  it('never passes when the sandbox cannot be reached', async () => {
    const result = await drift(readProject(project('http://127.0.0.1:9')), { env: 'local' });
    assert.equal(result.exitCode, EXIT.notReady);
    assert.match(result.summary, /NOT CHECKED/);
  });

  it('refuses a run with nothing to compare', async () => {
    const root = project(compliant);
    writeFileSync(join(root, 'regression/orders/service.yaml'), 'name: orders\nenvironments:\n  local: {}\n');
    await assert.rejects(drift(readProject(root), { env: 'local' }), /declares a sandbox/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// M6 legacy kinds: SOAP, ISO 8583, SFTP

const KYC_WSDL = `<?xml version="1.0" encoding="UTF-8"?>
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
        <xs:complexType><xs:sequence><xs:element name="decision" type="xs:string"/></xs:sequence></xs:complexType>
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

const COREBANK_SPEC = `iso8583: 1987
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
messages:
  '0200': { name: Debit, required: [2, 3, 4, 7, 11, 37, 41], answer: '0210' }
  '0210': { name: DebitResp, required: [3, 4, 7, 11, 37, 39, 41], responseCodes: ['00', '51', '91', '96'] }
echo: [11, 37, 41]
`;

const RECON_FORMAT = `format: csv
encoding: utf-8
lineEnding: lf
columns:
  - { name: transferId, type: text }
  - { name: status, type: code, enum: [SETTLED, REJECTED] }
`;

async function startSoapServer(handler: (body: string) => { status: number; xml: string }): Promise<string> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const reply = handler(body);
      res.writeHead(reply.status, { 'content-type': 'text/xml; charset=utf-8' }).end(reply.xml);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/soap/kyc`;
}

describe('drift: soap-stub sandbox', () => {
  function soapProject(url: string, faultLine = ''): string {
    const root = mkdtempSync(join(tmpdir(), 'vgate-drift-soap-'));
    dirs.push(root);
    writeFileSync(join(root, 'vgate.yaml'), 'version: 0.4.0\nservicesDir: services\n');
    mkdirSync(join(root, 'services/remit/deps/kyc'), { recursive: true });
    writeFileSync(join(root, 'services/remit/deps/kyc/screening.wsdl'), KYC_WSDL);
    writeFileSync(
      join(root, 'services/remit/service.yaml'),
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
        "          headers: { Authorization: 'Bearer ${KYC_SANDBOX_KEY:-secret-soap-key}' }",
        '          requests:',
        '            - operation: ScreenCustomer',
        '              body: \'<ScreenRequest xmlns="urn:example:kyc"><customerId>cust-1</customerId></ScreenRequest>\'',
        faultLine,
      ].join('\n'),
    );
    return root;
  }

  it('passes on a valid SOAP response and on an expected documented fault', async () => {
    const okUrl = await startSoapServer(() => ({
      status: 200,
      xml: buildEnvelope('1.1', '<ScreenResponse xmlns="urn:example:kyc"><decision>CLEAR</decision></ScreenResponse>'),
    }));
    const okRes = await drift(readProject(soapProject(okUrl)), { env: 'local' });
    assert.equal(okRes.exitCode, EXIT.ok, okRes.summary);

    const faultUrl = await startSoapServer(() => ({
      status: 500,
      xml: buildFaultEnvelope('1.1', {
        code: 'soap:Client',
        reason: 'not found',
        detailXml:
          '<UnknownCustomerFault xmlns="urn:example:kyc"><customerId>cust-1</customerId></UnknownCustomerFault>',
      }),
    }));
    const faultRes = await drift(readProject(soapProject(faultUrl, '              fault: UnknownCustomer')), {
      env: 'local',
    });
    assert.equal(faultRes.exitCode, EXIT.ok, faultRes.summary);
  });

  it('reports refused (exit 3) on an unrequested SOAP fault and drift (exit 1) on an XSD violation or undocumented fault', async () => {
    const unrequestedFaultUrl = await startSoapServer(() => ({
      status: 500,
      xml: buildFaultEnvelope('1.1', {
        code: 'soap:Client',
        reason: 'not found',
        detailXml:
          '<UnknownCustomerFault xmlns="urn:example:kyc"><customerId>cust-1</customerId></UnknownCustomerFault>',
      }),
    }));
    const refused = await drift(readProject(soapProject(unrequestedFaultUrl)), { env: 'local' });
    assert.equal(refused.exitCode, EXIT.notReady, refused.summary);
    assert.match((refused.text ?? []).join('\n'), /refused.*UnknownCustomer/s);

    const badXsdUrl = await startSoapServer(() => ({
      status: 200,
      xml: buildEnvelope(
        '1.1',
        '<ScreenResponse xmlns="urn:example:kyc"><decision>CLEAR</decision><unexpected>1</unexpected></ScreenResponse>',
      ),
    }));
    const drifted = await drift(readProject(soapProject(badXsdUrl)), { env: 'local' });
    assert.equal(drifted.exitCode, EXIT.failed, drifted.summary);

    const undocFaultUrl = await startSoapServer(() => ({
      status: 500,
      xml: buildFaultEnvelope('1.1', {
        code: 'soap:Server',
        reason: 'boom',
        detailXml: '<NewUndocumentedFault xmlns="urn:example:kyc"/>',
      }),
    }));
    const undoc = await drift(readProject(soapProject(undocFaultUrl)), { env: 'local' });
    assert.equal(undoc.exitCode, EXIT.failed, undoc.summary);
    assert.match((undoc.text ?? []).join('\n'), /undocumented SOAP fault detail/);
  });

  it('flags SOAP fault drift on HTTP 200, wrong media type, extra detail element, and undocumented response headers (reviewer soap-probe)', async () => {
    const startRawSoap = async (status: number, contentType: string, xml: string): Promise<string> => {
      const s = createServer((req, res) => {
        req.resume();
        req.on('end', () => res.writeHead(status, { 'content-type': contentType }).end(xml));
      });
      servers.push(s);
      await new Promise<void>((done) => s.listen(0, '127.0.0.1', done));
      return `http://127.0.0.1:${(s.address() as AddressInfo).port}/soap/kyc`;
    };

    // Reviewer probe: documented fault + extra undocumented detail element, HTTP 200, text/html
    const probeFaultXml =
      `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>` +
      `<soap:Fault><faultcode>soap:Client</faultcode><faultstring>nf</faultstring><detail>` +
      `<UnknownCustomerFault xmlns="urn:example:kyc"><customerId>c</customerId></UnknownCustomerFault>` +
      `<NewUndocumentedThing xmlns="urn:example:kyc:v2"><cardNumber>4111111111111111</cardNumber></NewUndocumentedThing>` +
      `</detail></soap:Fault></soap:Body></soap:Envelope>`;
    const badFaultUrl = await startRawSoap(200, 'text/html', probeFaultXml);
    const badFaultRes = await drift(readProject(soapProject(badFaultUrl, '              fault: UnknownCustomer')), {
      env: 'local',
    });
    assert.equal(badFaultRes.exitCode, EXIT.failed, badFaultRes.summary);
    const badText = (badFaultRes.text ?? []).join('\n');
    assert.match(badText, /HTTP 200 \(expected 500\)/);
    assert.match(badText, /Content-Type "text\/html"/);
    assert.match(badText, /only the documented detail element/);

    // Undocumented SOAP header element on an otherwise valid normal response -> drift
    const headerRespXml = buildEnvelope(
      '1.1',
      '<ScreenResponse xmlns="urn:example:kyc"><decision>CLEAR</decision></ScreenResponse>',
      ['<ExtraTrace xmlns="urn:example:kyc"><id>t1</id></ExtraTrace>'],
    );
    const extraHeaderUrl = await startRawSoap(200, 'text/xml; charset=utf-8', headerRespXml);
    const extraHeaderRes = await drift(readProject(soapProject(extraHeaderUrl)), { env: 'local' });
    assert.equal(extraHeaderRes.exitCode, EXIT.failed, extraHeaderRes.summary);
    assert.match((extraHeaderRes.text ?? []).join('\n'), /undocumented output SOAP header/);
  });

  it('masks PANs quoted by xs:int validator, spaced Amex numbers, and JWTs in drift.json and stdout', async () => {
    // Reviewer soap-probe2: xs:int element quoting a 16-digit PAN in libxml2's error message
    const intWsdl = KYC_WSDL.replace('name="decision" type="xs:string"', 'name="decision" type="xs:int"');
    const url = await startSoapServer(() => ({
      status: 200,
      xml: buildEnvelope(
        '1.1',
        '<ScreenResponse xmlns="urn:example:kyc"><decision>4111111111111111</decision></ScreenResponse>',
      ),
    }));
    const root = soapProject(url);
    writeFileSync(join(root, 'services/remit/deps/kyc/screening.wsdl'), intWsdl);
    const res = await drift(readProject(root), { env: 'local' });
    assert.equal(res.exitCode, EXIT.failed);
    const reportText = readFileSync(join(root, 'reports/drift.json'), 'utf8');
    const stdoutText = [res.summary, ...(res.text ?? [])].join('\n');
    for (const output of [reportText, stdoutText]) {
      assert.ok(!output.includes('4111111111111111'), `clear PAN leaked in output: ${output}`);
      assert.ok(output.includes('411111******1111'), `expected masked PAN in output: ${output}`);
    }

    // Spaced Amex 4-6-5 PAN and JWT in a SOAP fault string
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.signature';
    const jwtFaultUrl = await startSoapServer(() => ({
      status: 500,
      xml: buildFaultEnvelope('1.1', {
        code: 'soap:Client',
        reason: `bad token ${jwt} for card 3782 822463 10005`,
        detailXml: '<UnknownCustomerFault xmlns="urn:example:kyc"><customerId>c</customerId></UnknownCustomerFault>',
      }).replace(/<detail>[\s\S]*?<\/detail>/, ''),
    }));
    const jwtRes = await drift(readProject(soapProject(jwtFaultUrl)), { env: 'local' });
    assert.equal(jwtRes.exitCode, EXIT.notReady);
    const jwtOut = [
      jwtRes.summary,
      ...(jwtRes.text ?? []),
      readFileSync(join(root, 'reports/drift.json'), 'utf8'),
    ].join('\n');
    assert.ok(!jwtOut.includes(jwt), 'JWT leaked in fault string');
    assert.ok(!jwtOut.includes('3782 822463 10005'), 'spaced Amex PAN leaked in fault string');
    assert.ok(jwtOut.includes('378282*****0005'));
    assert.ok(jwtOut.includes('<redacted>'));
    assert.equal(redact(`card 3782 822463 10005 token ${jwt}`, []), 'card 378282*****0005 token <redacted>');
  });
});

describe('drift: iso8583-stub sandbox', () => {
  const spec = parseSpec(parse(COREBANK_SPEC));

  function isoProject(host: string, port: number, extraMsg = ''): string {
    const root = mkdtempSync(join(tmpdir(), 'vgate-drift-iso-'));
    dirs.push(root);
    writeFileSync(join(root, 'vgate.yaml'), 'version: 0.4.0\nservicesDir: services\n');
    mkdirSync(join(root, 'services/remit/deps'), { recursive: true });
    writeFileSync(join(root, 'services/remit/deps/corebank.iso8583.yaml'), COREBANK_SPEC);
    writeFileSync(
      join(root, 'services/remit/service.yaml'),
      [
        'name: remit',
        'environments:',
        '  local:',
        '    dependencies:',
        '      corebank:',
        '        kind: iso8583-stub',
        '        adminUrl: http://127.0.0.1:1',
        '        spec: deps/corebank.iso8583.yaml',
        '        sandbox:',
        `          host: ${host}`,
        `          port: ${port}`,
        '          timeoutMs: 3000',
        '          messages:',
        "            - mti: '0200'",
        '              pad: true',
        '              fields:',
        "                2: '4000001234560001'",
        "                3: '000000'",
        "                4: '10000'",
        "                7: '1207120000'",
        "                11: '000042'",
        "                37: 'REF000000042'",
        "                41: 'TERM0001'",
        extraMsg,
      ].join('\n'),
    );
    return root;
  }

  it('passes on a compliant answer, returns refused (exit 3) on host-refusal code 91 unless named, and fails (exit 1) on undocumented answer drift', async () => {
    const sim = await startIso8583Simulator({ spec });
    sims.push(sim);

    // 1. Register compliant 00 answer -> ok
    const stubResp = await fetch(`${sim.adminUrl}/__admin/stubs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mti: '0200',
        match: { 11: '000042' },
        answer: { fields: { 3: '000000', 4: '000000010000', 7: '1207120000', 39: '00' } },
      }),
    });
    assert.equal(stubResp.status, 201);
    const { id: okId } = (await stubResp.json()) as { id: string };
    const okRes = await drift(readProject(isoProject(sim.host, sim.tcpPort)), { env: 'local' });
    assert.equal(okRes.exitCode, EXIT.ok, okRes.summary);
    await fetch(`${sim.adminUrl}/__admin/stubs/${okId}`, { method: 'DELETE' });

    // 2. Register host-refusal code 91 -> refused (exit 3) when message did not name responseCode: '91'
    await fetch(`${sim.adminUrl}/__admin/stubs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mti: '0200',
        match: { 11: '000042' },
        answer: { fields: { 3: '000000', 4: '000000010000', 7: '1207120000', 39: '91' } },
      }),
    });
    const refusedRes = await drift(readProject(isoProject(sim.host, sim.tcpPort)), { env: 'local' });
    assert.equal(refusedRes.exitCode, EXIT.notReady, refusedRes.summary);
    assert.match((refusedRes.text ?? []).join('\n'), /refusal response code "91"/);

    // Explicitly naming responseCode: '91' compares it -> ok
    const namedRes = await drift(readProject(isoProject(sim.host, sim.tcpPort, "              responseCode: '91'")), {
      env: 'local',
    });
    assert.equal(namedRes.exitCode, EXIT.ok, namedRes.summary);

    // 3. Raw TCP host sending undocumented response code 88 -> drift (exit 1)
    const driftSpec = parseSpec(parse(COREBANK_SPEC.replace("'96']", "'96', '88']")));
    const rawHost = createTcpServer((socket) => {
      void (async () => {
        for await (const frame of readFrames(spec, socket)) {
          const req = decode(spec, frame);
          const wire = encode(driftSpec, {
            mti: '0210',
            fields: {
              3: req.fields[3],
              4: req.fields[4],
              7: req.fields[7],
              11: req.fields[11],
              37: req.fields[37],
              39: '88',
              41: req.fields[41],
            },
          });
          socket.write(wire);
        }
      })();
    });
    tcpServers.push(rawHost);
    await new Promise<void>((done) => rawHost.listen(0, '127.0.0.1', done));
    const badPort = (rawHost.address() as AddressInfo).port;
    const drifted = await drift(readProject(isoProject('127.0.0.1', badPort)), { env: 'local' });
    assert.equal(drifted.exitCode, EXIT.failed, drifted.summary);
    assert.match((drifted.text ?? []).join('\n'), /response code "88" is not documented/);
  });
});

describe('drift: sftp sandbox', () => {
  function sftpProject(url: string, hostKey?: string, glob = 'recon-*.csv'): string {
    const root = mkdtempSync(join(tmpdir(), 'vgate-drift-files-'));
    dirs.push(root);
    writeFileSync(join(root, 'vgate.yaml'), 'version: 0.4.0\nservicesDir: services\n');
    mkdirSync(join(root, 'services/remit/deps/files'), { recursive: true });
    writeFileSync(join(root, 'services/remit/deps/files/recon.format.yaml'), RECON_FORMAT);
    writeFileSync(
      join(root, 'services/remit/service.yaml'),
      [
        'name: remit',
        'environments:',
        '  local:',
        '    dependencies:',
        '      drop:',
        '        kind: sftp',
        `        url: '${url}'`,
        '        folders:',
        '          inbound: { format: deps/files/recon.format.yaml }',
        '        sandbox:',
        `          url: '${url}'`,
        ...(hostKey !== undefined ? [`          hostKey: '${hostKey}'`] : []),
        '          folder: inbound',
        `          files: '${glob}'`,
      ].join('\n'),
    );
    return root;
  }

  it('refuses SFTP drift without a pinned hostKey (UsageError)', async () => {
    const server = await startMemorySftp({ folders: ['inbound'], password: 'sftp-secret-password' });
    sftps.push(server);
    await assert.rejects(drift(readProject(sftpProject(server.url, undefined)), { env: 'local' }), UsageError);
  });

  it('checks the newest matching file against the format, refuses when none match, and masks password on hostKey mismatch', async () => {
    const server = await startMemorySftp({ folders: ['inbound'], password: 'sftp-secret-password' });
    sftps.push(server);

    // 1. No matching file -> refused (exit 3)
    const emptyRes = await drift(readProject(sftpProject(server.url, server.hostKey)), { env: 'local' });
    assert.equal(emptyRes.exitCode, EXIT.notReady, emptyRes.summary);
    assert.match((emptyRes.text ?? []).join('\n'), /refused.*no file matching/s);

    // 2. Older broken file + newer valid file -> picks newest -> ok (exit 0)
    server.files.set('inbound/recon-20261206.csv', {
      data: Buffer.from('transferId,status\nT1,UNKNOWN_STATUS\n'),
      mtime: 1000,
    });
    server.files.set('inbound/recon-20261207.csv', {
      data: Buffer.from('transferId,status\nT2,SETTLED\n'),
      mtime: 2000,
    });
    const okRes = await drift(readProject(sftpProject(server.url, server.hostKey)), { env: 'local' });
    assert.equal(okRes.exitCode, EXIT.ok, okRes.summary);
    assert.match((okRes.text ?? []).join('\n'), /inbound\/recon-20261207\.csv/);

    // 3. Newer file breaks format -> drift (exit 1)
    server.files.set('inbound/recon-20261208.csv', {
      data: Buffer.from('transferId,status\nT3,BROKEN\n'),
      mtime: 3000,
    });
    const driftRes = await drift(readProject(sftpProject(server.url, server.hostKey)), { env: 'local' });
    assert.equal(driftRes.exitCode, EXIT.failed, driftRes.summary);

    // 4. Wrong host key -> unreachable (exit 3), password never leaked
    const wrongKey = `SHA256:${'A'.repeat(43)}`;
    const mismatchRes = await drift(readProject(sftpProject(server.url, wrongKey)), { env: 'local' });
    assert.equal(mismatchRes.exitCode, EXIT.notReady, mismatchRes.summary);
    const output = [...(mismatchRes.text ?? []), JSON.stringify(mismatchRes.data)].join('\n');
    assert.ok(!output.includes('sftp-secret-password'), 'SFTP password must never appear in drift output');
  });
});
