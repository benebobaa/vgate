import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stringify } from 'yaml';
import { providerContractFiles, providerContractsRule } from './guard.ts';

const SVC_DIR = 'services/remit';
const FORMAT = `format: csv
encoding: utf-8
header: true
columns:
  - { name: transfer_id, type: text, required: true }
`;
const SERVICE_YAML = stringify({
  name: 'remit',
  environments: {
    local: {
      disposable: true,
      dependencies: {
        legacy: {
          kind: 'ftp',
          url: 'ftp://remit:pw@localhost:2121',
          folders: { outbound: { format: 'deps/files/settlement.format.yaml' } },
        },
      },
    },
  },
});

describe('provider-contract-changed on an ftp dependency', () => {
  it('holds an ftp folder format to the same rule as an sftp one: a changed format is a finding', () => {
    const base = new Map([[`${SVC_DIR}/deps/files/settlement.format.yaml`, FORMAT]]);
    const head = new Map([
      [`${SVC_DIR}/deps/files/settlement.format.yaml`, FORMAT.replace('required: true', 'required: false')],
    ]);
    assert.deepEqual(
      [...providerContractFiles(SERVICE_YAML, SVC_DIR, (p) => base.get(p))],
      [`${SVC_DIR}/deps/files/settlement.format.yaml`],
    );
    const outcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: SERVICE_YAML,
      headServiceYaml: SERVICE_YAML,
      readBase: (p) => base.get(p),
      readHead: (p) => head.get(p),
    });
    assert.equal(outcome.findings.length, 1);
    assert.equal(outcome.findings[0].file, `${SVC_DIR}/deps/files/settlement.format.yaml`);
    assert.match(outcome.findings[0].detail, /legacy \(ftp\)/);
  });

  it('an unchanged format is no finding, and an ftp dependency without folders is an error, never skipped', () => {
    const same = new Map([[`${SVC_DIR}/deps/files/settlement.format.yaml`, FORMAT]]);
    const unchanged = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: SERVICE_YAML,
      headServiceYaml: SERVICE_YAML,
      readBase: (p) => same.get(p),
      readHead: (p) => same.get(p),
    });
    assert.deepEqual(unchanged.findings, []);
    const noFolders = stringify({
      name: 'remit',
      environments: { local: { dependencies: { legacy: { kind: 'ftp', url: 'ftp://u:p@localhost:2121' } } } },
    });
    const outcome = providerContractsRule({
      serviceDir: SVC_DIR,
      baseServiceYaml: noFolders,
      headServiceYaml: noFolders,
      readBase: () => undefined,
      readHead: () => undefined,
    });
    assert.ok(outcome.findings.length > 0, 'a dependency the guard cannot read is a finding');
    for (const finding of outcome.findings) assert.match(finding.detail, /folders is missing/);
  });
});
