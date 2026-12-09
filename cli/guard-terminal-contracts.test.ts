import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { guard, terminalContractsRule, type GuardReport } from './guard.ts';
import { EXIT } from './output.ts';
import { terminalSpecFiles } from './terminal-contracts.ts';

const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const DIR = 'services/atm';
const SPEC = `${DIR}/terminals/acquirer.iso8583.yaml`;
const BASE_SPEC = 'name: acquirer\nversion: 1\nmessages: {}\n';

const serviceYaml = (terminal: string, extra = '') => `name: atm
environments:
  local:
    disposable: true
    terminals:
${terminal}${extra}
`;
const TERMINAL = `      edc1:
        spec: terminals/acquirer.iso8583.yaml
        target: '{app.iso8583}'
        type: pos
        terminalId: TERM0001
        timeoutMs: 2000`;
const BASE_SERVICE = serviceYaml(TERMINAL);

function run(opts: {
  baseService?: string | undefined;
  headService?: string | undefined;
  base?: Record<string, string>;
  head?: Record<string, string>;
}) {
  const base: Record<string, string> = { [SPEC]: BASE_SPEC, ...opts.base };
  const head: Record<string, string> = { [SPEC]: BASE_SPEC, ...opts.head };
  return terminalContractsRule({
    serviceDir: DIR,
    baseServiceYaml: 'baseService' in opts ? opts.baseService : BASE_SERVICE,
    headServiceYaml: 'headService' in opts ? opts.headService : BASE_SERVICE,
    readBase: (p) => base[p],
    readHead: (p) => head[p],
  });
}

describe('terminalContractsRule', () => {
  it('has no finding when nothing changed or only line endings differ', () => {
    const outcome = run({ head: { [SPEC]: BASE_SPEC.replace(/\n/g, '\r\n') } });
    assert.deepEqual(outcome.findings, []);
    assert.deepEqual(outcome.info, []);
  });

  it('has nothing to say about a service without terminals', () => {
    const none = 'name: atm\nenvironments:\n  local: { disposable: true }\n';
    const outcome = run({ baseService: none, headService: none });
    assert.deepEqual(outcome.findings, []);
  });

  it('flags a changed specification file, even a loosening one', () => {
    const outcome = run({ head: { [SPEC]: `${BASE_SPEC}extra: allowed\n` } });
    assert.equal(outcome.findings.length, 1);
    assert.equal(outcome.findings[0].rule, 'terminal-contract-changed');
    assert.equal(outcome.findings[0].file, SPEC);
    assert.match(outcome.findings[0].detail, /local\.edc1/);
    assert.match(outcome.findings[0].detail, /\+1\/-0 lines/);
  });

  it('flags a removed specification file', () => {
    const files: Record<string, string> = { [SPEC]: BASE_SPEC };
    const outcome = terminalContractsRule({
      serviceDir: DIR,
      baseServiceYaml: BASE_SERVICE,
      headServiceYaml: BASE_SERVICE,
      readBase: (p) => files[p],
      readHead: () => undefined,
    });
    assert.equal(outcome.findings.length, 1);
    assert.match(outcome.findings[0].detail, /missing or unreadable at head/);
  });

  it('flags a terminal repointed to another file, even a byte-identical one', () => {
    const other = `${DIR}/terminals/other.iso8583.yaml`;
    const head = BASE_SERVICE.replace('terminals/acquirer.iso8583.yaml', 'terminals/other.iso8583.yaml');
    const outcome = run({ headService: head, head: { [other]: BASE_SPEC } });
    assert.ok(outcome.findings.some((f) => f.file === other && /now points at/.test(f.detail)));
  });

  it('flags a terminal entry removed from service.yaml', () => {
    const outcome = run({
      headService: serviceYaml('      other: { spec: x.yaml }').replace(/x\.yaml/, 'terminals/acquirer.iso8583.yaml'),
    });
    assert.ok(outcome.findings.some((f) => /terminal local\.edc1 removed/.test(f.detail)));
  });

  it('flags a removed terminals block', () => {
    const outcome = run({ headService: 'name: atm\nenvironments:\n  local: { disposable: true }\n' });
    assert.ok(outcome.findings.some((f) => /removed from service\.yaml/.test(f.detail)));
  });

  for (const [field, from, to] of [
    ['type', 'type: pos', 'type: atm'],
    ['terminalId', 'terminalId: TERM0001', 'terminalId: TERM0002'],
    ['target', "target: '{app.iso8583}'", "target: '{app.other}'"],
  ] as const) {
    it(`flags a changed ${field}`, () => {
      const outcome = run({ headService: BASE_SERVICE.replace(from, to) });
      assert.equal(outcome.findings.length, 1);
      assert.match(outcome.findings[0].detail, new RegExp(`${field} changed`));
    });
  }

  it('lists a timeout change as info, not a finding', () => {
    const outcome = run({ headService: BASE_SERVICE.replace('timeoutMs: 2000', 'timeoutMs: 5000') });
    assert.deepEqual(outcome.findings, []);
    assert.equal(outcome.info.length, 1);
    assert.match(outcome.info[0].detail, /timeoutMs changed/);
  });

  it('judges a new terminal on the already guarded specification as info, a new specification as a finding', () => {
    const second = `${TERMINAL}
      edc2:
        spec: terminals/acquirer.iso8583.yaml
        target: '{app.iso8583}'
        type: pos
        terminalId: TERM0002`;
    const same = run({ headService: serviceYaml(second) });
    assert.deepEqual(same.findings, []);
    assert.equal(same.info.length, 1);

    const fresh = `${TERMINAL}
      edc2:
        spec: terminals/new.iso8583.yaml
        target: '{app.iso8583}'
        type: pos
        terminalId: TERM0002`;
    const added = `${DIR}/terminals/new.iso8583.yaml`;
    const outcome = run({ headService: serviceYaml(fresh), head: { [added]: BASE_SPEC } });
    assert.ok(outcome.findings.some((f) => f.file === added));
  });

  it('flags a new terminal in a service that had none, with its specification', () => {
    const none = 'name: atm\nenvironments:\n  local: { disposable: true }\n';
    const outcome = run({ baseService: none });
    assert.ok(outcome.findings.some((f) => f.file === SPEC));
  });

  it('flags a specification outside the service directory or a URL, never skipping it', () => {
    for (const spec of ['../other/x.yaml', '/etc/x.yaml', 'https://example.test/x.yaml']) {
      const outcome = run({ headService: BASE_SERVICE.replace('terminals/acquirer.iso8583.yaml', spec) });
      assert.ok(
        outcome.findings.some((f) => /not a file inside the service directory/.test(f.detail)),
        spec,
      );
    }
  });

  it('flags a service.yaml that does not parse at head or at base', () => {
    const broken = 'name: [unclosed\n';
    assert.match(run({ headService: broken }).findings[0].detail, /does not parse at head/);
    assert.match(run({ baseService: broken }).findings[0].detail, /did not parse at base/);
  });

  it('lists the specification files a service.yaml names', () => {
    assert.deepEqual(terminalSpecFiles(DIR, BASE_SERVICE), [SPEC]);
    assert.deepEqual(terminalSpecFiles(DIR, undefined), []);
  });
});

describe('guard() with terminals', () => {
  it('sends a spec edit to a person and a clean tree to auto', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-guard-terminal-'));
    temps.push(dir);
    const write = (rel: string, content: string) => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), content);
    };
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    write('vgate.yaml', 'servicesDir: services\n');
    write(`${DIR}/service.yaml`, BASE_SERVICE);
    write(`${DIR}/openapi.yaml`, 'openapi: 3.1.0\ninfo: { title: atm, version: "1" }\npaths: {}\n');
    write(`${DIR}/inventory.yaml`, 'operations: []\n');
    write(SPEC, BASE_SPEC);
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Test');
    git('add', '.');
    git('commit', '-m', 'base');

    assert.equal(guard(dir, { service: 'atm', base: 'main' }).exitCode, EXIT.ok);

    write(SPEC, `${BASE_SPEC}extra: allowed\n`);
    const result = guard(dir, { service: 'atm', base: 'main' });
    assert.equal(result.exitCode, EXIT.failed);
    const report = result.data as GuardReport;
    assert.ok(report.findings.some((f) => f.rule === 'terminal-contract-changed' && f.file === SPEC));
  });
});
