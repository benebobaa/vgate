import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { catalogKinds, kindOf } from '../framework/env/catalog/index.ts';
import { guard, providerContractFiles, providerContractsRule, type GuardReport } from './guard.ts';
import { EXIT } from './output.ts';
import { CONTAINER_CONTRACT_OPTIONS, NON_CONTRACT_PATH_OPTIONS } from './provider-contracts.ts';

const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const SVC_DIR = 'services/remit';

const BASE_OPENAPI = `openapi: 3.1.0
info: { title: Payouts, version: '1' }
paths:
  /payouts:
    post:
      responses:
        '201': { description: created }
`;

const BASE_KAFKA_SCHEMA = JSON.stringify(
  { type: 'object', required: ['transferId'], properties: { transferId: { type: 'string' } } },
  null,
  2,
);

const BASE_WSDL = `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions
  xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
  xmlns:xs="http://www.w3.org/2001/XMLSchema"
  targetNamespace="urn:example:kyc">
  <wsdl:import namespace="urn:example:kyc:types" location="types-port.wsdl"/>
  <wsdl:types>
    <xs:schema targetNamespace="urn:example:kyc">
      <xs:import namespace="urn:example:kyc:common" schemaLocation="common.xsd"/>
    </xs:schema>
  </wsdl:types>
</wsdl:definitions>
`;

const BASE_PORT_WSDL = `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions
  xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
  targetNamespace="urn:example:kyc:types"/>
`;

const BASE_COMMON_XSD = `<?xml version="1.0" encoding="UTF-8"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:example:kyc:common">
  <xs:include schemaLocation="sub/detail.xsd"/>
  <xs:element name="Check" type="xs:string"/>
</xs:schema>
`;

const BASE_DETAIL_XSD = `<?xml version="1.0" encoding="UTF-8"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:example:kyc:common">
  <xs:element name="Detail" type="xs:string"/>
</xs:schema>
`;

const BASE_ISO_SPEC = `iso8583: 1987
frame: { prefix: 2, encoding: binary }
mti: { encoding: ascii }
bitmap: { encoding: binary }
fields:
  39: { name: responseCode, type: an, length: 2 }
messages:
  '0200': { name: Debit, required: [], answer: '0210' }
  '0210': { name: DebitResp, required: [39], responseCodes: ['00'] }
`;

const BASE_MQ_XSD = `<?xml version="1.0" encoding="UTF-8"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:example:clearing">
  <xs:import namespace="urn:example:clearing:amt" schemaLocation="amount.xsd"/>
  <xs:element name="Transfer" type="xs:string"/>
</xs:schema>
`;

const BASE_MQ_AMT_XSD = `<?xml version="1.0" encoding="UTF-8"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:example:clearing:amt">
  <xs:element name="Amount" type="xs:decimal"/>
</xs:schema>
`;

const BASE_SFTP_XML_FORMAT = `format: xml
encoding: utf-8
schema: schemas/batch.xsd
`;

const BASE_SFTP_BATCH_XSD = `<?xml version="1.0" encoding="UTF-8"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:example:batch">
  <xs:include schemaLocation="item.xsd"/>
</xs:schema>
`;

const BASE_SFTP_ITEM_XSD = `<?xml version="1.0" encoding="UTF-8"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:example:batch">
  <xs:element name="Item" type="xs:string"/>
</xs:schema>
`;

const BASE_SFTP_CSV_FORMAT = `format: csv
encoding: utf-8
lineEnding: lf
columns:
  - { name: ref, type: text }
`;

const FULL_SERVICE_YAML = stringify({
  name: 'remit',
  spec: 'openapi.yaml',
  environments: {
    local: {
      disposable: true,
      dependencies: {
        payouts: { kind: 'http-stub', adminUrl: 'http://localhost:8080', contract: 'deps/payouts.openapi.yaml' },
        events: {
          kind: 'kafka',
          brokers: ['localhost:9092'],
          topics: { 'remit.sent': { schema: 'deps/events/sent.json' } },
        },
        kyc: { kind: 'soap-stub', adminUrl: 'http://localhost:8081', contract: 'deps/kyc/screening.wsdl' },
        corebank: { kind: 'iso8583-stub', adminUrl: 'http://localhost:8082', spec: 'deps/corebank.iso8583.yaml' },
        clearing: {
          kind: 'ibmmq',
          restUrl: 'https://localhost:9443',
          queueManager: 'QM1',
          user: 'app',
          password: 'pw',
          queues: { 'CLEARING.OUT': { schema: 'deps/clearing/pacs.xsd' } },
        },
        drop: {
          kind: 'sftp',
          url: 'sftp://remit:pw@localhost:2222',
          folders: {
            outbound: { format: 'deps/files/batch.format.yaml' },
            inbound: { format: 'deps/files/recon.format.yaml' },
          },
        },
      },
    },
    staging: {
      disposable: false,
      dependencies: {
        audit: {
          kind: 'kafka',
          brokers: ['kafka.staging:9092'],
          topics: { 'remit.audit': { schema: 'deps/events/audit.json' } },
        },
      },
    },
  },
});

function baseFileMap(): Map<string, string> {
  return new Map([
    [`${SVC_DIR}/deps/payouts.openapi.yaml`, BASE_OPENAPI],
    [`${SVC_DIR}/deps/events/sent.json`, BASE_KAFKA_SCHEMA],
    [`${SVC_DIR}/deps/events/audit.json`, BASE_KAFKA_SCHEMA],
    [`${SVC_DIR}/deps/kyc/screening.wsdl`, BASE_WSDL],
    [`${SVC_DIR}/deps/kyc/types-port.wsdl`, BASE_PORT_WSDL],
    [`${SVC_DIR}/deps/kyc/common.xsd`, BASE_COMMON_XSD],
    [`${SVC_DIR}/deps/kyc/sub/detail.xsd`, BASE_DETAIL_XSD],
    [`${SVC_DIR}/deps/corebank.iso8583.yaml`, BASE_ISO_SPEC],
    [`${SVC_DIR}/deps/clearing/pacs.xsd`, BASE_MQ_XSD],
    [`${SVC_DIR}/deps/clearing/amount.xsd`, BASE_MQ_AMT_XSD],
    [`${SVC_DIR}/deps/files/batch.format.yaml`, BASE_SFTP_XML_FORMAT],
    [`${SVC_DIR}/deps/files/schemas/batch.xsd`, BASE_SFTP_BATCH_XSD],
    [`${SVC_DIR}/deps/files/schemas/item.xsd`, BASE_SFTP_ITEM_XSD],
    [`${SVC_DIR}/deps/files/recon.format.yaml`, BASE_SFTP_CSV_FORMAT],
  ]);
}

describe('providerContractFiles', () => {
  it('collects every contract file across every environment and walks WSDL, XSD, and XML format imports', () => {
    const files = baseFileMap();
    const collected = providerContractFiles(FULL_SERVICE_YAML, SVC_DIR, (p) => files.get(p));
    assert.deepEqual([...collected].sort(), [...files.keys()].sort());
  });
});

describe('providerContractsRule', () => {
  it('produces no findings when nothing changed or only line endings differ', () => {
    const base = baseFileMap();
    const head = new Map(base);
    head.set(`${SVC_DIR}/deps/payouts.openapi.yaml`, BASE_OPENAPI.replace(/\n/g, '\r\n'));

    const outcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: FULL_SERVICE_YAML,
      headServiceYaml: FULL_SERVICE_YAML,
      readBase: (p) => base.get(p),
      readHead: (p) => head.get(p),
    });
    assert.deepEqual(outcome.findings, []);
    assert.deepEqual(outcome.info, []);
  });

  it('flags an http-stub OpenAPI edit with dependency, kind, and line counts (closing the old unguarded gap)', () => {
    const base = baseFileMap();
    const head = new Map(base);
    head.set(`${SVC_DIR}/deps/payouts.openapi.yaml`, `${BASE_OPENAPI}        '418': { description: teapot }\n`);

    const outcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: FULL_SERVICE_YAML,
      headServiceYaml: FULL_SERVICE_YAML,
      readBase: (p) => base.get(p),
      readHead: (p) => head.get(p),
    });
    assert.equal(outcome.findings.length, 1);
    assert.equal(outcome.findings[0].rule, 'provider-contract-changed');
    assert.equal(outcome.findings[0].file, `${SVC_DIR}/deps/payouts.openapi.yaml`);
    assert.match(outcome.findings[0].detail, /payouts \(http-stub\)/);
    assert.match(outcome.findings[0].detail, /\+1\/-0 lines/);
  });

  it('flags an XSD transitively imported by a WSDL when changed', () => {
    const base = baseFileMap();
    const head = new Map(base);
    head.set(`${SVC_DIR}/deps/kyc/sub/detail.xsd`, BASE_DETAIL_XSD.replace('type="xs:string"', 'type="xs:integer"'));

    const outcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: FULL_SERVICE_YAML,
      headServiceYaml: FULL_SERVICE_YAML,
      readBase: (p) => base.get(p),
      readHead: (p) => head.get(p),
    });
    assert.equal(outcome.findings.length, 1);
    assert.equal(outcome.findings[0].file, `${SVC_DIR}/deps/kyc/sub/detail.xsd`);
    assert.match(outcome.findings[0].detail, /kyc \(soap-stub\)/);
    assert.match(outcome.findings[0].detail, /\+1\/-1 lines/);
  });

  it('flags an XML file format schema or its included XSD when changed', () => {
    const base = baseFileMap();
    const head = new Map(base);
    head.set(
      `${SVC_DIR}/deps/files/schemas/item.xsd`,
      BASE_SFTP_ITEM_XSD.replace('type="xs:string"', 'type="xs:token"'),
    );

    const outcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: FULL_SERVICE_YAML,
      headServiceYaml: FULL_SERVICE_YAML,
      readBase: (p) => base.get(p),
      readHead: (p) => head.get(p),
    });
    assert.equal(outcome.findings.length, 1);
    assert.equal(outcome.findings[0].file, `${SVC_DIR}/deps/files/schemas/item.xsd`);
    assert.match(outcome.findings[0].detail, /drop \(sftp\)/);
  });

  it('flags a dependency contract path repoint even when the new file is byte-identical to the old', () => {
    const base = baseFileMap();
    const head = new Map(base);
    head.set(`${SVC_DIR}/deps/payouts-v2.openapi.yaml`, BASE_OPENAPI);
    const headYaml = FULL_SERVICE_YAML.replace('deps/payouts.openapi.yaml', 'deps/payouts-v2.openapi.yaml');

    const outcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: FULL_SERVICE_YAML,
      headServiceYaml: headYaml,
      readBase: (p) => base.get(p),
      readHead: (p) => head.get(p),
    });
    assert.ok(
      outcome.findings.some(
        (f) => f.file === `${SVC_DIR}/service.yaml` && /payouts \(http-stub\).*path changed/.test(f.detail),
      ),
      `expected path-changed finding, got: ${JSON.stringify(outcome.findings)}`,
    );
    assert.ok(
      outcome.findings.some((f) => f.file === `${SVC_DIR}/deps/payouts-v2.openapi.yaml` && /added/.test(f.detail)),
    );
    assert.ok(
      outcome.findings.some((f) => f.file === `${SVC_DIR}/deps/payouts.openapi.yaml` && /removed/.test(f.detail)),
    );

    // Even if both files already existed in base (e.g. repointing one dep to another dep's existing contract),
    // the path repoint itself is still flagged.
    const baseShared = baseFileMap();
    const headShared = baseFileMap();
    const repointExisting = FULL_SERVICE_YAML.replace('deps/events/audit.json', 'deps/events/sent.json');
    const sharedOutcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: FULL_SERVICE_YAML,
      headServiceYaml: repointExisting,
      readBase: (p) => baseShared.get(p),
      readHead: (p) => headShared.get(p),
    });
    assert.ok(
      sharedOutcome.findings.some(
        (f) => f.file === `${SVC_DIR}/service.yaml` && /audit \(kafka\).*path changed/.test(f.detail),
      ),
    );
  });

  it('flags an unreadable or unparseable contract file and never skips it', () => {
    const base = baseFileMap();
    const headMissing = new Map(base);
    headMissing.delete(`${SVC_DIR}/deps/kyc/sub/detail.xsd`);
    const missingOutcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: FULL_SERVICE_YAML,
      headServiceYaml: FULL_SERVICE_YAML,
      readBase: (p) => base.get(p),
      readHead: (p) => headMissing.get(p),
    });
    assert.ok(
      missingOutcome.findings.some(
        (f) => f.file === `${SVC_DIR}/deps/kyc/sub/detail.xsd` && /cannot be read/.test(f.detail),
      ),
    );

    const headBrokenXml = new Map(base);
    headBrokenXml.set(`${SVC_DIR}/deps/clearing/pacs.xsd`, '<xs:schema><unclosed>');
    const xmlOutcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: FULL_SERVICE_YAML,
      headServiceYaml: FULL_SERVICE_YAML,
      readBase: (p) => base.get(p),
      readHead: (p) => headBrokenXml.get(p),
    });
    assert.ok(
      xmlOutcome.findings.some(
        (f) => f.file === `${SVC_DIR}/deps/clearing/pacs.xsd` && /failed to parse XML/.test(f.detail),
      ),
    );
  });

  it('flags a head service.yaml that fails to parse while base had provider contracts', () => {
    const base = baseFileMap();
    const outcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: FULL_SERVICE_YAML,
      headServiceYaml: 'environments: [unclosed',
      readBase: (p) => base.get(p),
      readHead: (p) => base.get(p),
    });
    assert.ok(outcome.findings.some((f) => f.file === `${SVC_DIR}/service.yaml` && /failed to parse/.test(f.detail)));
  });

  it('lists recordings under deps/recordings/** as info and never as findings', () => {
    const base = baseFileMap();
    const outcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: FULL_SERVICE_YAML,
      headServiceYaml: FULL_SERVICE_YAML,
      readBase: (p) => base.get(p),
      readHead: (p) => base.get(p),
      baseRecordings: new Map([
        [`${SVC_DIR}/deps/recordings/payouts/existing.json`, '{"schema":"vgate.recording/1","a":1}'],
        [`${SVC_DIR}/deps/recordings/payouts/old.json`, '{"schema":"vgate.recording/1"}'],
      ]),
      headRecordings: new Map([
        [`${SVC_DIR}/deps/recordings/payouts/existing.json`, '{"schema":"vgate.recording/1","a":2}'],
        [`${SVC_DIR}/deps/recordings/payouts/fresh.json`, '{"schema":"vgate.recording/1"}'],
      ]),
    });
    assert.deepEqual(outcome.findings, []);
    assert.equal(outcome.info.length, 3);
    assert.ok(outcome.info.some((i) => i.file.endsWith('/fresh.json') && /added/.test(i.detail)));
    assert.ok(outcome.info.some((i) => i.file.endsWith('/existing.json') && /updated/.test(i.detail)));
    assert.ok(outcome.info.some((i) => i.file.endsWith('/old.json') && /removed/.test(i.detail)));
  });

  it('end-to-end guard() catches provider contract edits and treats new recordings as auto/info', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-guard-provider-'));
    temps.push(dir);
    const write = (rel: string, content: string) => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), content);
    };
    const runGit = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };

    write('vgate.yaml', 'servicesDir: services\n');
    write(`${SVC_DIR}/service.yaml`, FULL_SERVICE_YAML);
    write(`${SVC_DIR}/openapi.yaml`, 'openapi: 3.1.0\ninfo: { title: remit, version: "1" }\npaths: {}\n');
    write(`${SVC_DIR}/inventory.yaml`, 'operations: []\n');
    for (const [rel, content] of baseFileMap()) write(rel, content);

    runGit('init', '-b', 'main');
    runGit('config', 'user.email', 'test@example.test');
    runGit('config', 'user.name', 'Test');
    runGit('add', '.');
    runGit('commit', '-m', 'base');

    // Clean tree -> auto
    assert.equal(guard(dir, { service: 'remit', base: 'main' }).exitCode, EXIT.ok);

    // Adding a recording -> auto with info
    write(
      `${SVC_DIR}/deps/recordings/payouts/ok.json`,
      JSON.stringify({ schema: 'vgate.recording/1', dependency: 'payouts', kind: 'http-stub', name: 'ok' }),
    );
    const recRes = guard(dir, { service: 'remit', base: 'main' });
    assert.equal(recRes.exitCode, EXIT.ok, recRes.summary);
    const recReport = recRes.data as GuardReport;
    assert.ok(
      recReport.info.some(
        (i) => i.rule === 'provider-contract-changed' && i.file === `${SVC_DIR}/deps/recordings/payouts/ok.json`,
      ),
    );

    // Editing a WSDL-imported XSD -> needs-human
    write(`${SVC_DIR}/deps/kyc/sub/detail.xsd`, BASE_DETAIL_XSD.replace('type="xs:string"', 'type="xs:int"'));
    const xsdRes = guard(dir, { service: 'remit', base: 'main' });
    assert.equal(xsdRes.exitCode, EXIT.failed);
    const xsdReport = xsdRes.data as GuardReport;
    assert.ok(
      xsdReport.findings.some(
        (f) => f.rule === 'provider-contract-changed' && f.file === `${SVC_DIR}/deps/kyc/sub/detail.xsd`,
      ),
    );
  });

  it('guards container-side iso8583-sim spec repoint, edit, and simulator/stub spec mismatch', () => {
    const simSpecYaml = (simSpec: string, stubAdmin = '{corebank.adminUrl}', stubSpec = 'deps/corebank.iso8583.yaml') =>
      [
        'name: remit',
        'environment:',
        '  dependencies:',
        `    corebank: { kind: iso8583-sim, spec: ${simSpec} }`,
        'environments:',
        '  local:',
        '    dependencies:',
        `      corebank: { kind: iso8583-stub, adminUrl: '${stubAdmin}', spec: ${stubSpec} }`,
      ].join('\n');
    const looseSpec = `${BASE_ISO_SPEC}# loosened\n`;
    const baseFiles = new Map([
      [`${SVC_DIR}/deps/corebank.iso8583.yaml`, BASE_ISO_SPEC],
      [`${SVC_DIR}/deps/loose.iso8583.yaml`, looseSpec],
    ]);

    // 1. Repointing the simulator's spec (even while the test-side stub spec stays unchanged) is flagged.
    const repoint = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: simSpecYaml('deps/corebank.iso8583.yaml', 'http://127.0.0.1:8082'),
      headServiceYaml: simSpecYaml('deps/loose.iso8583.yaml', 'http://127.0.0.1:8082'),
      readBase: (p) => baseFiles.get(p),
      readHead: (p) => baseFiles.get(p),
    });
    assert.ok(
      repoint.findings.some(
        (f) => f.file === `${SVC_DIR}/service.yaml` && /corebank \(iso8583-sim\) spec path changed/.test(f.detail),
      ),
      `expected iso8583-sim spec path change finding, got: ${JSON.stringify(repoint.findings)}`,
    );
    assert.ok(
      repoint.findings.some(
        (f) => f.file === `${SVC_DIR}/deps/loose.iso8583.yaml` && /iso8583-sim.*added/.test(f.detail),
      ),
    );

    // 2. Editing a separate simulator spec file is flagged.
    const simSeparateBase = new Map([
      [`${SVC_DIR}/deps/corebank.iso8583.yaml`, BASE_ISO_SPEC],
      [`${SVC_DIR}/deps/sim.iso8583.yaml`, BASE_ISO_SPEC],
    ]);
    const simSeparateHead = new Map([
      [`${SVC_DIR}/deps/corebank.iso8583.yaml`, BASE_ISO_SPEC],
      [`${SVC_DIR}/deps/sim.iso8583.yaml`, looseSpec],
    ]);
    const editedSim = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: simSpecYaml('deps/sim.iso8583.yaml', 'http://127.0.0.1:8082'),
      headServiceYaml: simSpecYaml('deps/sim.iso8583.yaml', 'http://127.0.0.1:8082'),
      readBase: (p) => simSeparateBase.get(p),
      readHead: (p) => simSeparateHead.get(p),
    });
    assert.ok(
      editedSim.findings.some(
        (f) => f.file === `${SVC_DIR}/deps/sim.iso8583.yaml` && /iso8583-sim.*changed/.test(f.detail),
      ),
      `expected iso8583-sim spec edit finding, got: ${JSON.stringify(editedSim.findings)}`,
    );

    // 3. Mismatch when iso8583-stub adminUrl references {corebank.adminUrl} and sim/stub specs differ.
    const mismatch = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: simSpecYaml('deps/sim.iso8583.yaml', '{corebank.adminUrl}', 'deps/corebank.iso8583.yaml'),
      headServiceYaml: simSpecYaml('deps/sim.iso8583.yaml', '{corebank.adminUrl}', 'deps/corebank.iso8583.yaml'),
      readBase: (p) => simSeparateBase.get(p),
      readHead: (p) => simSeparateBase.get(p),
    });
    assert.ok(
      mismatch.findings.some(
        (f) =>
          f.file === `${SVC_DIR}/service.yaml` &&
          /the simulator and the tests read different specifications/.test(f.detail),
      ),
      `expected mismatch finding, got: ${JSON.stringify(mismatch.findings)}`,
    );
  });

  it('accounts for every catalog kind pathOption in CONTAINER_CONTRACT_OPTIONS or NON_CONTRACT_PATH_OPTIONS', () => {
    const contractLike = /spec|contract|schema|format|wsdl/i;
    for (const kindName of catalogKinds()) {
      const kind = kindOf(kindName)!;
      const guarded = new Set(CONTAINER_CONTRACT_OPTIONS[kindName] ?? []);
      for (const opt of kind.pathOptions ?? []) {
        assert.ok(
          guarded.has(opt) || NON_CONTRACT_PATH_OPTIONS.has(opt),
          `catalog kind "${kindName}" pathOption "${opt}" must be listed in CONTAINER_CONTRACT_OPTIONS or NON_CONTRACT_PATH_OPTIONS`,
        );
        if (contractLike.test(opt)) {
          assert.ok(
            guarded.has(opt),
            `catalog kind "${kindName}" contract-like pathOption "${opt}" must be in CONTAINER_CONTRACT_OPTIONS`,
          );
        }
      }
    }
  });

  it('flags any provider contract whose resolved path is outside the service directory', () => {
    const outsideYaml = stringify({
      name: 'remit',
      environments: {
        local: {
          dependencies: {
            payouts: {
              kind: 'http-stub',
              adminUrl: 'http://127.0.0.1:8080',
              contract: '../common/payouts.openapi.yaml',
            },
          },
        },
      },
    });
    const files = new Map([['services/common/payouts.openapi.yaml', BASE_OPENAPI]]);
    const outcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: outsideYaml,
      headServiceYaml: outsideYaml,
      readBase: (p) => files.get(p),
      readHead: (p) => files.get(p),
    });
    assert.ok(
      outcome.findings.some(
        (f) =>
          f.file === 'services/common/payouts.openapi.yaml' &&
          f.detail ===
            `provider contract services/common/payouts.openapi.yaml is outside ${SVC_DIR}/: vendor it under the service so the guard sees every change`,
      ),
      `expected outside-service finding, got: ${JSON.stringify(outcome.findings)}`,
    );
  });

  it('guards grpc-stub .proto contracts and every transitively imported .proto file', () => {
    const grpcYaml = stringify({
      name: 'payments',
      environments: {
        local: {
          disposable: true,
          dependencies: {
            ledger: { kind: 'grpc-stub', contract: 'deps/ledger/ledger.proto' },
          },
        },
      },
    });

    const ledgerProto = [
      'syntax = "proto3";',
      'package acme.ledger.v1;',
      'import "google/protobuf/timestamp.proto";',
      'import "common/money.proto";',
      'message DebitRequest { string id = 1; acme.common.v1.Money amount = 2; }',
      'message DebitResponse { string entry_id = 1; }',
      'service Ledger { rpc Debit (DebitRequest) returns (DebitResponse); }',
      '',
    ].join('\n');

    const moneyProto = [
      'syntax = "proto3";',
      'package acme.common.v1;',
      'import "common/currency.proto";',
      'message Money { Currency currency = 1; int64 units = 2; }',
      '',
    ].join('\n');

    const currencyProto = [
      'syntax = "proto3";',
      'package acme.common.v1;',
      'enum Currency { CURRENCY_UNSPECIFIED = 0; USD = 1; }',
      '',
    ].join('\n');

    const baseFiles = new Map<string, string>([
      [`${SVC_DIR}/deps/ledger/ledger.proto`, ledgerProto],
      [`${SVC_DIR}/deps/common/money.proto`, moneyProto],
      [`${SVC_DIR}/deps/common/currency.proto`, currencyProto],
    ]);

    // 1. Collects the entry .proto and transitive imports (well-known google/protobuf/* allowed without local file).
    const collected = providerContractFiles(grpcYaml, SVC_DIR, (p) => baseFiles.get(p));
    assert.deepEqual([...collected].sort(), [
      `${SVC_DIR}/deps/common/currency.proto`,
      `${SVC_DIR}/deps/common/money.proto`,
      `${SVC_DIR}/deps/ledger/ledger.proto`,
    ]);

    // 2. Unchanged .proto + imports -> zero findings.
    const clean = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: grpcYaml,
      headServiceYaml: grpcYaml,
      readBase: (p) => baseFiles.get(p),
      readHead: (p) => baseFiles.get(p),
    });
    assert.deepEqual(clean.findings, []);

    // 3. Edit to root .proto -> provider-contract-changed finding.
    const headRootChanged = new Map(baseFiles);
    headRootChanged.set(`${SVC_DIR}/deps/ledger/ledger.proto`, `${ledgerProto}// extra comment\n`);
    const rootOutcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: grpcYaml,
      headServiceYaml: grpcYaml,
      readBase: (p) => baseFiles.get(p),
      readHead: (p) => headRootChanged.get(p),
    });
    assert.equal(rootOutcome.findings.length, 1);
    assert.equal(rootOutcome.findings[0].file, `${SVC_DIR}/deps/ledger/ledger.proto`);
    assert.match(rootOutcome.findings[0].detail, /ledger \(grpc-stub\): provider contract changed/);

    // 4. Edit to transitively imported .proto -> provider-contract-changed finding on the imported file.
    const headImportChanged = new Map(baseFiles);
    headImportChanged.set(
      `${SVC_DIR}/deps/common/currency.proto`,
      currencyProto.replace('USD = 1;', 'USD = 1; EUR = 2;'),
    );
    const importOutcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: grpcYaml,
      headServiceYaml: grpcYaml,
      readBase: (p) => baseFiles.get(p),
      readHead: (p) => headImportChanged.get(p),
    });
    assert.equal(importOutcome.findings.length, 1);
    assert.equal(importOutcome.findings[0].file, `${SVC_DIR}/deps/common/currency.proto`);
    assert.match(importOutcome.findings[0].detail, /ledger \(grpc-stub\): provider contract changed/);

    // 5. URL import, escaping import, and syntax errors are findings (fail-closed).
    const headBadImport = new Map(baseFiles);
    headBadImport.set(
      `${SVC_DIR}/deps/ledger/ledger.proto`,
      'syntax = "proto3";\nimport "https://example.com/a.proto";\nimport "../../escape.proto";\n',
    );
    const badOutcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: grpcYaml,
      headServiceYaml: grpcYaml,
      readBase: (p) => baseFiles.get(p),
      readHead: (p) => headBadImport.get(p),
    });
    assert.ok(badOutcome.findings.some((f) => /is a URL/.test(f.detail)));
    assert.ok(badOutcome.findings.some((f) => /escapes deps directory/.test(f.detail)));
  });
  it('guards the container-side grpc-sim contract (and its imports) and a simulator/stub contract mismatch', () => {
    const simYaml = (simProto: string, stubAdmin = '{ledger.adminUrl}', stubProto = 'deps/ledger/ledger.proto') =>
      [
        'name: payments',
        'environment:',
        '  dependencies:',
        `    ledger: { kind: grpc-sim, contract: ${simProto} }`,
        'environments:',
        '  local:',
        '    dependencies:',
        `      ledger: { kind: grpc-stub, adminUrl: '${stubAdmin}', contract: ${stubProto} }`,
      ].join('\n');
    const ledger = [
      'syntax = "proto3";',
      'package acme.ledger.v1;',
      'import "common/money.proto";',
      'message DebitRequest { string id = 1; acme.common.v1.Money amount = 2; }',
      'message DebitResponse { string entry_id = 1; }',
      'service Ledger { rpc Debit (DebitRequest) returns (DebitResponse); }',
      '',
    ].join('\n');
    const money = ['syntax = "proto3";', 'package acme.common.v1;', 'message Money { int64 units = 1; }', ''].join(
      '\n',
    );
    const baseFiles = new Map([
      [`${SVC_DIR}/deps/ledger/ledger.proto`, ledger],
      [`${SVC_DIR}/deps/ledger/loose.proto`, ledger],
      [`${SVC_DIR}/deps/common/money.proto`, money],
    ]);
    const yaml = simYaml('deps/ledger/ledger.proto');

    // 1. The simulator's contract and the file it imports are provider contracts, like the test side's.
    const collected = providerContractFiles(yaml, SVC_DIR, (p) => baseFiles.get(p));
    assert.deepEqual([...collected].sort(), [
      `${SVC_DIR}/deps/common/money.proto`,
      `${SVC_DIR}/deps/ledger/ledger.proto`,
    ]);

    // 2. An edit to an import of the simulator's contract is flagged.
    const headMoney = new Map(baseFiles);
    headMoney.set(
      `${SVC_DIR}/deps/common/money.proto`,
      money.replace('int64 units = 1;', 'int64 units = 1; int32 nanos = 2;'),
    );
    const edited = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: yaml,
      headServiceYaml: yaml,
      readBase: (p) => baseFiles.get(p),
      readHead: (p) => headMoney.get(p),
    });
    assert.ok(
      edited.findings.some(
        (f) => f.file === `${SVC_DIR}/deps/common/money.proto` && /provider contract changed/.test(f.detail),
      ),
      `expected an import change finding, got: ${JSON.stringify(edited.findings)}`,
    );

    // 3. Repointing the simulator to another .proto is flagged even while the contents stay identical.
    const repoint = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: yaml,
      headServiceYaml: simYaml('deps/ledger/loose.proto'),
      readBase: (p) => baseFiles.get(p),
      readHead: (p) => baseFiles.get(p),
    });
    assert.ok(
      repoint.findings.some(
        (f) => f.file === `${SVC_DIR}/service.yaml` && /ledger \(grpc-sim\) contract path changed/.test(f.detail),
      ),
      `expected a repoint finding, got: ${JSON.stringify(repoint.findings)}`,
    );

    // 4. The simulator and the tests must read the same .proto.
    const mismatch = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: simYaml('deps/ledger/loose.proto'),
      headServiceYaml: simYaml('deps/ledger/loose.proto'),
      readBase: (p) => baseFiles.get(p),
      readHead: (p) => baseFiles.get(p),
    });
    assert.ok(
      mismatch.findings.some(
        (f) =>
          f.file === `${SVC_DIR}/service.yaml` &&
          /ledger \(grpc-stub\) \/ ledger \(grpc-sim\): the simulator and the tests read different contracts/.test(
            f.detail,
          ),
      ),
      `expected a mismatch finding, got: ${JSON.stringify(mismatch.findings)}`,
    );

    // 5. Same file on both sides: nothing to report.
    const clean = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: yaml,
      headServiceYaml: yaml,
      readBase: (p) => baseFiles.get(p),
      readHead: (p) => baseFiles.get(p),
    });
    assert.deepEqual(clean.findings, []);
  });
});
