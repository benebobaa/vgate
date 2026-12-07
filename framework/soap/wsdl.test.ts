import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { parseLegacyDependency } from '../deps/legacy-config.ts';
import { validateXsd } from '../xml/xml.ts';
import { loadWsdl, WsdlContract } from './wsdl.ts';

const SCREENING_WSDL = resolve(import.meta.dirname, 'testdata/screening.wsdl');
const SCREENING_12_WSDL = resolve(import.meta.dirname, 'testdata/screening-soap12.wsdl');
const DUAL_WSDL = resolve(import.meta.dirname, 'testdata/dual-screening.wsdl');
const HEADERS_WSDL = resolve(import.meta.dirname, 'testdata/ping-headers.wsdl');

const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-wsdl-'));
  temps.push(dir);
  return dir;
}

describe('WsdlContract.load: SOAP 1.1 and 1.2 screening WSDLs', () => {
  it('parses the SOAP 1.1 screening WSDL with operations, soapAction, endpoint path, faults and imported XSD', async () => {
    const wsdl = WsdlContract.load(SCREENING_WSDL);
    assert.equal(wsdl.service, 'ScreeningService');
    assert.equal(wsdl.targetNamespace, 'urn:example:screening');
    assert.deepEqual([...wsdl.operations.keys()], ['ScreenCustomer', 'GetScreeningStatus']);

    const screen = wsdl.operation('ScreenCustomer')!;
    assert.equal(screen.soapVersion, '1.1');
    assert.equal(screen.path, '/soap/screening');
    assert.equal(screen.soapAction, 'urn:example:screening/ScreenCustomer');
    assert.deepEqual(screen.input, { namespace: 'urn:example:screening', localName: 'ScreenCustomerRequest' });
    assert.deepEqual(screen.output, { namespace: 'urn:example:screening', localName: 'ScreenCustomerResponse' });
    assert.deepEqual([...screen.faults.keys()], ['UnknownCustomer', 'InvalidDocument']);
    assert.deepEqual(screen.faults.get('UnknownCustomer')?.detail, {
      namespace: 'urn:example:screening',
      localName: 'UnknownCustomerFault',
    });
    assert.deepEqual(screen.faults.get('InvalidDocument')?.detail, {
      namespace: 'urn:example:screening',
      localName: 'InvalidDocumentFault',
    });

    const status = wsdl.operation('GetScreeningStatus')!;
    assert.equal(status.soapAction, 'urn:example:screening/GetScreeningStatus');
    assert.deepEqual([...status.faults.keys()], ['UnknownCustomer']);

    // SchemaSet validates elements using types from the imported common/types.xsd.
    assert.deepEqual(
      await validateXsd(
        '<ScreenCustomerRequest xmlns="urn:example:screening">' +
          '<customerId>cus-001</customerId><fullName>Nadia Pratama</fullName><country>SG</country>' +
          '</ScreenCustomerRequest>',
        wsdl.schemas,
      ),
      [],
    );
    // Rejects a value violating the imported CountryCode pattern.
    const badCountry = await validateXsd(
      '<ScreenCustomerRequest xmlns="urn:example:screening">' +
        '<customerId>cus-001</customerId><fullName>Nadia Pratama</fullName><country>123</country>' +
        '</ScreenCustomerRequest>',
      wsdl.schemas,
    );
    assert.ok(badCountry.length > 0, 'expected country pattern violation');
  });

  it('parses the SOAP 1.2 screening WSDL with version 1.2 and soap12:address path', async () => {
    const wsdl = loadWsdl(SCREENING_12_WSDL);
    const op = wsdl.operation('ScreenCustomer')!;
    assert.equal(op.soapVersion, '1.2');
    assert.equal(op.path, '/soap12/screening');
    assert.equal(op.soapAction, 'urn:example:screening/ScreenCustomer');
    assert.deepEqual(
      await validateXsd(
        '<ScreenCustomerResponse xmlns="urn:example:screening">' +
          '<screeningId>scr-1</screeningId><decision>CLEAR</decision>' +
          '</ScreenCustomerResponse>',
        wsdl.schemas,
      ),
      [],
    );
  });
});

function minimalWsdl(overrides: {
  bindingStyle?: string;
  opStyle?: string;
  inputUse?: string;
  outputUse?: string;
  faultUse?: string;
  parts?: string;
  services?: string;
  schemaExtra?: string;
  typesXml?: string;
  wsdlImports?: string;
}): string {
  const bindingStyle =
    overrides.bindingStyle !== undefined ? ` style="${overrides.bindingStyle}"` : ' style="document"';
  const opStyle = overrides.opStyle !== undefined ? ` style="${overrides.opStyle}"` : '';
  const inputUse = overrides.inputUse ?? 'literal';
  const outputUse = overrides.outputUse ?? 'literal';
  const faultUse = overrides.faultUse ?? 'literal';
  const parts = overrides.parts ?? '<wsdl:part name="parameters" element="tns:PingRequest"/>';
  const services =
    overrides.services ??
    `<wsdl:service name="PingService">
      <wsdl:port name="PingPort" binding="tns:PingBinding">
        <soap:address location="https://ping.example.test/soap/ping"/>
      </wsdl:port>
    </wsdl:service>`;
  const typesXml =
    overrides.typesXml ??
    `<wsdl:types>
      <xs:schema targetNamespace="urn:example:ping" elementFormDefault="qualified">
        ${overrides.schemaExtra ?? ''}
        <xs:element name="PingRequest"><xs:complexType><xs:sequence><xs:element name="id" type="xs:string"/></xs:sequence></xs:complexType></xs:element>
        <xs:element name="PingResponse"><xs:complexType><xs:sequence><xs:element name="ok" type="xs:boolean"/></xs:sequence></xs:complexType></xs:element>
        <xs:element name="PingFault"><xs:complexType><xs:sequence><xs:element name="code" type="xs:string"/></xs:sequence></xs:complexType></xs:element>
      </xs:schema>
    </wsdl:types>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions
  xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
  xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
  xmlns:xs="http://www.w3.org/2001/XMLSchema"
  xmlns:tns="urn:example:ping"
  targetNamespace="urn:example:ping"
>
  ${overrides.wsdlImports ?? ''}
  ${typesXml}
  <wsdl:message name="PingIn">${parts}</wsdl:message>
  <wsdl:message name="PingOut"><wsdl:part name="parameters" element="tns:PingResponse"/></wsdl:message>
  <wsdl:message name="PingFaultMsg"><wsdl:part name="fault" element="tns:PingFault"/></wsdl:message>
  <wsdl:portType name="PingPortType">
    <wsdl:operation name="Ping">
      <wsdl:input message="tns:PingIn"/>
      <wsdl:output message="tns:PingOut"/>
      <wsdl:fault name="PingFailed" message="tns:PingFaultMsg"/>
    </wsdl:operation>
  </wsdl:portType>
  <wsdl:binding name="PingBinding" type="tns:PingPortType">
    <soap:binding${bindingStyle} transport="http://schemas.xmlsoap.org/soap/http"/>
    <wsdl:operation name="Ping">
      <soap:operation soapAction="urn:example:ping/Ping"${opStyle}/>
      <wsdl:input><soap:body use="${inputUse}"/></wsdl:input>
      <wsdl:output><soap:body use="${outputUse}"/></wsdl:output>
      <wsdl:fault name="PingFailed"><soap:fault name="PingFailed" use="${faultUse}"/></wsdl:fault>
    </wsdl:operation>
  </wsdl:binding>
  ${services}
</wsdl:definitions>`;
}

describe('WsdlContract.load: fail-closed validation and edge cases', () => {
  it('refuses rpc style (at binding or operation level) and encoded use (input, output or fault), naming the operation', () => {
    const dir = tempDir();
    const cases: Array<[string, string, RegExp]> = [
      ['rpc-binding.wsdl', minimalWsdl({ bindingStyle: 'rpc' }), /operation "Ping".*style="rpc"/],
      ['rpc-op.wsdl', minimalWsdl({ opStyle: 'rpc' }), /operation "Ping".*style="rpc"/],
      ['encoded-in.wsdl', minimalWsdl({ inputUse: 'encoded' }), /operation "Ping" input.*use="encoded"/],
      ['encoded-out.wsdl', minimalWsdl({ outputUse: 'encoded' }), /operation "Ping" output.*use="encoded"/],
      [
        'encoded-fault.wsdl',
        minimalWsdl({ faultUse: 'encoded' }),
        /operation "Ping" fault "PingFailed".*use="encoded"/,
      ],
    ];
    for (const [file, xml, pattern] of cases) {
      const p = join(dir, file);
      writeFileSync(p, xml);
      assert.throws(() => WsdlContract.load(p), pattern);
    }
  });

  it('refuses messages that do not have a single part with element=', () => {
    const dir = tempDir();
    const multiPart = join(dir, 'multi-part.wsdl');
    writeFileSync(
      multiPart,
      minimalWsdl({
        parts: '<wsdl:part name="a" element="tns:PingRequest"/><wsdl:part name="b" element="tns:PingRequest"/>',
      }),
    );
    assert.throws(() => WsdlContract.load(multiPart), /has 2 parts/);

    const zeroPart = join(dir, 'zero-part.wsdl');
    writeFileSync(zeroPart, minimalWsdl({ parts: '' }));
    assert.throws(() => WsdlContract.load(zeroPart), /has 0 parts/);

    const typePart = join(dir, 'type-part.wsdl');
    writeFileSync(typePart, minimalWsdl({ parts: '<wsdl:part name="a" type="xs:string"/>' }));
    assert.throws(() => WsdlContract.load(typePart), /uses type=.*requires element=/);
  });

  it('selects the named service when several exist, and refuses ambiguity or an unknown service name', () => {
    const dir = tempDir();
    const multi = join(dir, 'multi-service.wsdl');
    writeFileSync(
      multi,
      minimalWsdl({
        services: `
          <wsdl:service name="AlphaService">
            <wsdl:port name="AlphaPort" binding="tns:PingBinding">
              <soap:address location="https://alpha.example.test/alpha"/>
            </wsdl:port>
          </wsdl:service>
          <wsdl:service name="BetaService">
            <wsdl:port name="BetaPort" binding="tns:PingBinding">
              <soap:address location="https://beta.example.test/beta"/>
            </wsdl:port>
          </wsdl:service>`,
      }),
    );
    assert.throws(() => WsdlContract.load(multi), /multiple services \(AlphaService, BetaService\)/);
    assert.throws(
      () => WsdlContract.load(multi, 'GammaService'),
      /no service "GammaService".*AlphaService, BetaService/,
    );
    const beta = WsdlContract.load(multi, 'BetaService');
    assert.equal(beta.service, 'BetaService');
    assert.equal(beta.operation('Ping')?.path, '/beta');
  });

  it('refuses URL schemaLocations and paths escaping the WSDL directory', () => {
    const dir = tempDir();
    const sub = join(dir, 'svc');
    mkdirSync(sub);
    writeFileSync(
      join(dir, 'outside.xsd'),
      '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:outside"/>',
    );

    const urlSchema = join(sub, 'url.wsdl');
    writeFileSync(
      urlSchema,
      minimalWsdl({
        schemaExtra: '<xs:import namespace="urn:remote" schemaLocation="https://schemas.example.test/r.xsd"/>',
      }),
    );
    assert.throws(() => WsdlContract.load(urlSchema), /is a URL/);

    const escapeSchema = join(sub, 'escape.wsdl');
    writeFileSync(
      escapeSchema,
      minimalWsdl({
        schemaExtra: '<xs:import namespace="urn:outside" schemaLocation="../outside.xsd"/>',
      }),
    );
    assert.throws(() => WsdlContract.load(escapeSchema), /outside/);

    const urlWsdlImport = join(sub, 'url-import.wsdl');
    writeFileSync(
      urlWsdlImport,
      minimalWsdl({
        wsdlImports: '<wsdl:import namespace="urn:remote" location="https://schemas.example.test/r.wsdl"/>',
      }),
    );
    assert.throws(() => WsdlContract.load(urlWsdlImport), /is a URL/);
  });

  it('supports multiple inline schemas across different namespaces and schemalocation-less cross-imports', async () => {
    const dir = tempDir();
    const p = join(dir, 'multi-inline.wsdl');
    writeFileSync(
      p,
      minimalWsdl({
        typesXml: `<wsdl:types>
          <xs:schema targetNamespace="urn:example:shared" elementFormDefault="qualified">
            <xs:simpleType name="NonEmptyId">
              <xs:restriction base="xs:string"><xs:minLength value="3"/></xs:restriction>
            </xs:simpleType>
          </xs:schema>
          <xs:schema targetNamespace="urn:example:ping" xmlns:sh="urn:example:shared" elementFormDefault="qualified">
            <xs:import namespace="urn:example:shared"/>
            <xs:element name="PingRequest"><xs:complexType><xs:sequence><xs:element name="id" type="sh:NonEmptyId"/></xs:sequence></xs:complexType></xs:element>
            <xs:element name="PingResponse"><xs:complexType><xs:sequence><xs:element name="ok" type="xs:boolean"/></xs:sequence></xs:complexType></xs:element>
            <xs:element name="PingFault"><xs:complexType><xs:sequence><xs:element name="code" type="xs:string"/></xs:sequence></xs:complexType></xs:element>
          </xs:schema>
        </wsdl:types>`,
      }),
    );
    const wsdl = WsdlContract.load(p);
    assert.deepEqual(
      await validateXsd('<PingRequest xmlns="urn:example:ping"><id>abc</id></PingRequest>', wsdl.schemas),
      [],
    );
    assert.notDeepEqual(
      await validateXsd('<PingRequest xmlns="urn:example:ping"><id>a</id></PingRequest>', wsdl.schemas),
      [],
    );
  });

  it('supports two inline schemas sharing the same targetNamespace and wsdl:import of an external XSD', async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'faults.xsd'),
      `<?xml version="1.0" encoding="UTF-8"?>
      <xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:example:ping" elementFormDefault="qualified">
        <xs:element name="PingFault"><xs:complexType><xs:sequence><xs:element name="code" type="xs:string"/></xs:sequence></xs:complexType></xs:element>
      </xs:schema>`,
    );
    const p = join(dir, 'same-ns.wsdl');
    writeFileSync(
      p,
      minimalWsdl({
        wsdlImports: '<wsdl:import namespace="urn:example:ping" location="faults.xsd"/>',
        typesXml: `<wsdl:types>
          <xs:schema targetNamespace="urn:example:ping" elementFormDefault="qualified">
            <xs:element name="PingRequest"><xs:complexType><xs:sequence><xs:element name="id" type="xs:string"/></xs:sequence></xs:complexType></xs:element>
          </xs:schema>
          <xs:schema targetNamespace="urn:example:ping" elementFormDefault="qualified">
            <xs:element name="PingResponse"><xs:complexType><xs:sequence><xs:element name="ok" type="xs:boolean"/></xs:sequence></xs:complexType></xs:element>
          </xs:schema>
        </wsdl:types>`,
      }),
    );
    const wsdl = WsdlContract.load(p);
    assert.deepEqual(
      await validateXsd('<PingRequest xmlns="urn:example:ping"><id>1</id></PingRequest>', wsdl.schemas),
      [],
    );
    assert.deepEqual(
      await validateXsd('<PingResponse xmlns="urn:example:ping"><ok>true</ok></PingResponse>', wsdl.schemas),
      [],
    );
    assert.deepEqual(
      await validateXsd('<PingFault xmlns="urn:example:ping"><code>E1</code></PingFault>', wsdl.schemas),
      [],
    );
  });

  it('fails closed when a WSDL references an undeclared element or a schema fails to compile', async () => {
    const dir = tempDir();
    const missingEl = join(dir, 'missing-el.wsdl');
    writeFileSync(
      missingEl,
      minimalWsdl({
        parts: '<wsdl:part name="parameters" element="tns:DoesNotExist"/>',
      }),
    );
    assert.throws(() => WsdlContract.load(missingEl), /not declared in the WSDL's schemas/);

    const brokenXsd = join(dir, 'broken-xsd.wsdl');
    writeFileSync(
      brokenXsd,
      minimalWsdl({
        typesXml: `<wsdl:types>
          <xs:schema targetNamespace="urn:example:ping" elementFormDefault="qualified">
            <xs:element name="PingRequest"><xs:complexType><xs:sequence><xs:element name="id" type="tns:UndefinedType"/></xs:sequence></xs:complexType></xs:element>
            <xs:element name="PingResponse"><xs:complexType><xs:sequence><xs:element name="ok" type="xs:boolean"/></xs:sequence></xs:complexType></xs:element>
            <xs:element name="PingFault"><xs:complexType><xs:sequence><xs:element name="code" type="xs:string"/></xs:sequence></xs:complexType></xs:element>
          </xs:schema>
        </wsdl:types>`,
      }),
    );
    const wsdl = WsdlContract.load(brokenXsd);
    // A schema that fails to compile in libxml2 must NEVER be treated as "no errors".
    await assert.rejects(
      () => validateXsd('<PingRequest xmlns="urn:example:ping"><id>1</id></PingRequest>', wsdl.schemas),
      /failed to compile|UndefinedType/,
    );
  });

  it('supports wsdl:import of another WSDL file and refuses mismatched import namespaces', async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'abstract.wsdl'),
      `<?xml version="1.0" encoding="UTF-8"?>
      <wsdl:definitions
        xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
        xmlns:xs="http://www.w3.org/2001/XMLSchema"
        xmlns:tns="urn:example:split"
        targetNamespace="urn:example:split"
      >
        <wsdl:types>
          <xs:schema targetNamespace="urn:example:split" elementFormDefault="qualified">
            <xs:element name="CheckReq"><xs:complexType><xs:sequence><xs:element name="ref" type="xs:string"/></xs:sequence></xs:complexType></xs:element>
            <xs:element name="CheckRes"><xs:complexType><xs:sequence><xs:element name="ok" type="xs:boolean"/></xs:sequence></xs:complexType></xs:element>
          </xs:schema>
        </wsdl:types>
        <wsdl:message name="CheckIn"><wsdl:part name="p" element="tns:CheckReq"/></wsdl:message>
        <wsdl:message name="CheckOut"><wsdl:part name="p" element="tns:CheckRes"/></wsdl:message>
        <wsdl:portType name="CheckPortType">
          <wsdl:operation name="Check">
            <wsdl:input message="tns:CheckIn"/>
            <wsdl:output message="tns:CheckOut"/>
          </wsdl:operation>
        </wsdl:portType>
      </wsdl:definitions>`,
    );
    const mainWsdl = join(dir, 'service.wsdl');
    writeFileSync(
      mainWsdl,
      `<?xml version="1.0" encoding="UTF-8"?>
      <wsdl:definitions
        xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
        xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
        xmlns:tns="urn:example:split"
        targetNamespace="urn:example:split"
      >
        <wsdl:import namespace="urn:example:split" location="abstract.wsdl"/>
        <wsdl:binding name="CheckBinding" type="tns:CheckPortType">
          <soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
          <wsdl:operation name="Check">
            <soap:operation soapAction=""/>
            <wsdl:input><soap:body use="literal"/></wsdl:input>
            <wsdl:output><soap:body use="literal"/></wsdl:output>
          </wsdl:operation>
        </wsdl:binding>
        <wsdl:service name="CheckService">
          <wsdl:port name="CheckPort" binding="tns:CheckBinding">
            <soap:address location="https://split.example.test/soap/check"/>
          </wsdl:port>
        </wsdl:service>
      </wsdl:definitions>`,
    );
    const loaded = WsdlContract.load(mainWsdl);
    assert.equal(loaded.operation('Check')?.soapAction, '');
    assert.equal(loaded.operation('Check')?.path, '/soap/check');
    assert.deepEqual(
      await validateXsd('<CheckReq xmlns="urn:example:split"><ref>r-1</ref></CheckReq>', loaded.schemas),
      [],
    );

    const mismatched = join(dir, 'bad-ns.wsdl');
    writeFileSync(
      mismatched,
      `<?xml version="1.0" encoding="UTF-8"?>
      <wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/" targetNamespace="urn:other">
        <wsdl:import namespace="urn:wrong" location="abstract.wsdl"/>
      </wsdl:definitions>`,
    );
    assert.throws(() => WsdlContract.load(mismatched), /does not match/);
  });

  it('supports inline schemas without a targetNamespace', async () => {
    const dir = tempDir();
    const p = join(dir, 'no-ns.wsdl');
    writeFileSync(
      p,
      `<?xml version="1.0" encoding="UTF-8"?>
      <wsdl:definitions
        xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
        xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
        xmlns:xs="http://www.w3.org/2001/XMLSchema"
        xmlns:tns="urn:example:nons"
        targetNamespace="urn:example:nons"
      >
        <wsdl:types>
          <xs:schema>
            <xs:element name="PlainReq"><xs:complexType><xs:sequence><xs:element name="id" type="xs:string"/></xs:sequence></xs:complexType></xs:element>
            <xs:element name="PlainRes"><xs:complexType><xs:sequence><xs:element name="ok" type="xs:boolean"/></xs:sequence></xs:complexType></xs:element>
          </xs:schema>
        </wsdl:types>
        <wsdl:message name="In"><wsdl:part name="p" element="PlainReq"/></wsdl:message>
        <wsdl:message name="Out"><wsdl:part name="p" element="PlainRes"/></wsdl:message>
        <wsdl:portType name="PT">
          <wsdl:operation name="Plain"><wsdl:input message="tns:In"/><wsdl:output message="tns:Out"/></wsdl:operation>
        </wsdl:portType>
        <wsdl:binding name="B" type="tns:PT">
          <soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
          <wsdl:operation name="Plain">
            <soap:operation soapAction="urn:plain"/>
            <wsdl:input><soap:body use="literal"/></wsdl:input>
            <wsdl:output><soap:body use="literal"/></wsdl:output>
          </wsdl:operation>
        </wsdl:binding>
        <wsdl:service name="S">
          <wsdl:port name="P" binding="tns:B"><soap:address location="https://plain.example.test/plain"/></wsdl:port>
        </wsdl:service>
      </wsdl:definitions>`,
    );
    const wsdl = WsdlContract.load(p);
    assert.deepEqual(wsdl.operation('Plain')?.input, { namespace: '', localName: 'PlainReq' });
    assert.deepEqual(await validateXsd('<PlainReq><id>1</id></PlainReq>', wsdl.schemas), []);
    assert.notDeepEqual(await validateXsd('<PlainReq><extra>1</extra></PlainReq>', wsdl.schemas), []);
  });

  it('requires port: when a service declares multiple SOAP ports (1.1 and 1.2) and selects the chosen port', () => {
    assert.throws(
      () => WsdlContract.load(DUAL_WSDL),
      /multiple SOAP ports \(ScreeningSoap11Port \(SOAP 1\.1\), ScreeningSoap12Port \(SOAP 1\.2\)\)/,
    );
    assert.throws(
      () => WsdlContract.load(DUAL_WSDL, undefined, 'MissingPort'),
      /no SOAP port "MissingPort".*ScreeningSoap11Port \(SOAP 1\.1\), ScreeningSoap12Port \(SOAP 1\.2\)/,
    );

    const v11 = WsdlContract.load(DUAL_WSDL, 'ScreeningService', 'ScreeningSoap11Port');
    assert.equal(v11.port, 'ScreeningSoap11Port');
    assert.equal(v11.operation('ScreenCustomer')?.soapVersion, '1.1');
    assert.equal(v11.operation('ScreenCustomer')?.path, '/soap/screening');

    const v12 = WsdlContract.load(DUAL_WSDL, 'ScreeningService', 'ScreeningSoap12Port');
    assert.equal(v12.port, 'ScreeningSoap12Port');
    assert.equal(v12.operation('ScreenCustomer')?.soapVersion, '1.2');
    assert.equal(v12.operation('ScreenCustomer')?.path, '/soap12/screening');

    const parsedDep = parseLegacyDependency(
      'soap-stub',
      {
        adminUrl: 'http://127.0.0.1:8080',
        contract: 'deps/dual.wsdl',
        service: 'ScreeningService',
        port: 'ScreeningSoap12Port',
      },
      'deps.kyc',
      '/svc',
    );
    assert.deepEqual(parsedDep, {
      kind: 'soap-stub',
      adminUrl: 'http://127.0.0.1:8080',
      contract: '/svc/deps/dual.wsdl',
      service: 'ScreeningService',
      port: 'ScreeningSoap12Port',
      proxy: undefined,
      recordings: '/svc/deps/recordings/kyc',
    });
    assert.throws(
      () =>
        parseLegacyDependency(
          'soap-stub',
          { adminUrl: 'http://127.0.0.1:8080', contract: 'deps/dual.wsdl', port: '' },
          'deps.kyc',
          '/svc',
        ),
      /port must be a non-empty string/,
    );
  });

  it('records declared literal input and output soap:headers and refuses encoded or invalid headers', () => {
    const wsdl = WsdlContract.load(HEADERS_WSDL);
    assert.deepEqual(wsdl.operation('Ping')?.inputHeaders, [{ namespace: 'urn:example:ping', localName: 'Auth' }]);
    assert.deepEqual(wsdl.operation('Ping')?.outputHeaders, []);
    assert.deepEqual(wsdl.operation('PingWithTrace')?.inputHeaders, [
      { namespace: 'urn:example:ping', localName: 'Auth' },
    ]);
    assert.deepEqual(wsdl.operation('PingWithTrace')?.outputHeaders, [
      { namespace: 'urn:example:ping', localName: 'Trace' },
    ]);

    const dir = tempDir();
    const encodedHdr = join(dir, 'enc-hdr.wsdl');
    writeFileSync(
      encodedHdr,
      `<?xml version="1.0" encoding="UTF-8"?>
      <wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
        xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:tns="urn:example:ping" targetNamespace="urn:example:ping">
        <wsdl:types><xs:schema targetNamespace="urn:example:ping">
          <xs:element name="Auth" type="xs:string"/><xs:element name="Req" type="xs:string"/><xs:element name="Res" type="xs:string"/>
        </xs:schema></wsdl:types>
        <wsdl:message name="H"><wsdl:part name="auth" element="tns:Auth"/></wsdl:message>
        <wsdl:message name="In"><wsdl:part name="p" element="tns:Req"/></wsdl:message>
        <wsdl:message name="Out"><wsdl:part name="p" element="tns:Res"/></wsdl:message>
        <wsdl:portType name="PT"><wsdl:operation name="Op"><wsdl:input message="tns:In"/><wsdl:output message="tns:Out"/></wsdl:operation></wsdl:portType>
        <wsdl:binding name="B" type="tns:PT">
          <soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
          <wsdl:operation name="Op">
            <soap:operation soapAction="urn:op"/>
            <wsdl:input><soap:header message="tns:H" part="auth" use="encoded"/><soap:body use="literal"/></wsdl:input>
            <wsdl:output><soap:body use="literal"/></wsdl:output>
          </wsdl:operation>
        </wsdl:binding>
        <wsdl:service name="S"><wsdl:port name="P" binding="tns:B"><soap:address location="https://h/op"/></wsdl:port></wsdl:service>
      </wsdl:definitions>`,
    );
    assert.throws(() => WsdlContract.load(encodedHdr), /<soap:header> has use="encoded"/);
  });
});
