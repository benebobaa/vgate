import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { readProject } from '../framework/project.ts';
import { checkKindOf, checkVerdict, type CheckReport } from '../packages/schema/checks.ts';
import {
  applicability,
  baselineTarget,
  dast,
  dropNonFiles,
  refusal,
  renderMarkdown,
  scanUsers,
  scrubDir,
  slug,
  type DastDetails,
} from './dast.ts';
import { EXIT, UsageError } from './output.ts';
import type { Runtime } from './runtime.ts';

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

interface Fixture {
  spec?: boolean;
  ui?: boolean;
  environment?: boolean;
  disposable?: boolean;
  sealed?: boolean;
  users?: Record<string, unknown>;
  dast?: string;
}

function project(fixture: Fixture = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vgate-dast-test-'));
  temps.push(root);
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write('vgate.yaml', 'servicesDir: services\n');
  const service = {
    name: 'shop',
    spec: 'openapi.yaml',
    ...(fixture.ui ? { ui: {} } : {}),
    ...(fixture.environment
      ? {
          environment: {
            ...(fixture.sealed === false ? { sealed: false } : {}),
            app: { build: { context: 'services/shop/app' }, port: 8080, health: '/health' },
            dependencies: {},
          },
        }
      : {}),
    environments: {
      local: {
        disposable: fixture.disposable !== false,
        baseUrl: 'http://127.0.0.1:1',
        users: fixture.users ?? { buyer: { token: 'buyer-key-1234' } },
      },
    },
  };
  write('services/shop/service.yaml', stringify(service));
  if (fixture.spec !== false)
    write('services/shop/openapi.yaml', 'openapi: 3.1.0\ninfo: { title: t, version: "1" }\npaths: {}\n');
  if (fixture.dast !== undefined) write('services/shop/dast.yaml', fixture.dast);
  return readProject(root);
}

const run = (fixture: Fixture) => dast(project(fixture), {} as Runtime, { service: 'shop', env: 'local', live: false });

describe('vgate dast: what it refuses and what is not applicable', () => {
  it('a service with no contract and no ui block is not-applicable, and says so in a report', async () => {
    const p = project({ spec: false, environment: true });
    const result = await dast(p, {} as Runtime, { service: 'shop', env: 'local', live: false });
    assert.equal(result.exitCode, EXIT.ok);
    const report = JSON.parse(readFileSync(join(p.reportsDir, 'dast.json'), 'utf8')) as CheckReport<DastDetails>;
    assert.equal(report.kind, 'dast');
    assert.equal(report.schema, 'vgate.dast/1');
    assert.equal(checkKindOf(report.schema), 'dast');
    assert.equal(report.verdict, 'not-applicable');
    assert.equal(report.sealed, true);
    assert.match(report.reasons[0] ?? '', /no OpenAPI contract and no ui: block/);
    assert.deepEqual(report.details.alerts, []);
    assert.ok(existsSync(join(p.reportsDir, 'dast.md')));
  });

  it('a not-applicable report says it ran in a sealed environment only when the service has one', async () => {
    const sealed = project({ spec: false, environment: true });
    await dast(sealed, {} as Runtime, { service: 'shop', env: 'local', live: false });
    const read = (p: typeof sealed) =>
      JSON.parse(readFileSync(join(p.reportsDir, 'dast.json'), 'utf8')) as CheckReport<DastDetails>;
    assert.equal(read(sealed).sealed, true);
    for (const fixture of [
      { spec: false },
      { spec: false, environment: true, sealed: false },
      { spec: false, environment: true, disposable: false },
    ]) {
      const p = project(fixture);
      const result = await dast(p, {} as Runtime, { service: 'shop', env: 'local', live: false });
      assert.equal(result.exitCode, EXIT.ok);
      assert.equal(read(p).verdict, 'not-applicable');
      assert.equal(read(p).sealed, false, JSON.stringify(fixture));
    }
  });

  it('refuses a shared environment: it is never attacked, and nothing offers a way round', async () => {
    await assert.rejects(run({ environment: true, disposable: false }), (error) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, /not disposable, and no option changes that/);
      return true;
    });
  });

  it('refuses a service without a declared environment (a stack.sh service is never attacked)', async () => {
    await assert.rejects(run({}), /declares no environment/);
  });

  it('refuses an environment that is not sealed', async () => {
    await assert.rejects(run({ environment: true, sealed: false }), /not sealed/);
  });

  it('a refused run leaves no report that decide could read as this run', async () => {
    const p = project({ environment: true, disposable: false });
    mkdirSync(p.reportsDir, { recursive: true });
    writeFileSync(join(p.reportsDir, 'dast.json'), '{"verdict":"pass"}');
    await assert.rejects(dast(p, {} as Runtime, { service: 'shop', env: 'local', live: false }));
    assert.equal(existsSync(join(p.reportsDir, 'dast.json')), false);
  });

  it('a dast.yaml that does not parse is not ready, not a pass', async () => {
    const result = await run({ environment: true, dast: 'maxMinutes: 500\n' });
    assert.equal(result.exitCode, EXIT.notReady);
    assert.match(result.summary, /maxMinutes/);
  });
});

describe('pure parts', () => {
  const svc = (users: Record<string, unknown>) => ({ env: { name: 'local', users } }) as never;

  it('applicability: the API scan needs the contract, the baseline scan a ui block', () => {
    assert.deepEqual(applicability({}, true), { api: true, baseline: false });
    assert.deepEqual(applicability({ ui: {} as never }, true), { api: true, baseline: true });
    assert.deepEqual(applicability({ ui: {} as never }, false), { api: false, baseline: true });
    assert.deepEqual(applicability({}, false), { api: false, baseline: false });
    assert.deepEqual(applicability({ mobile: {} as never }, true), { api: false, baseline: false });
  });

  it('refusal names the reason in order: disposable, declared, sealed', () => {
    assert.match(
      refusal({ env: { disposable: false }, environment: undefined } as never, 's', 'prod') ?? '',
      /not disposable/,
    );
    assert.match(
      refusal({ env: { disposable: true }, environment: undefined } as never, 's', 'local') ?? '',
      /no environment/,
    );
    assert.equal(
      refusal({ env: { disposable: true }, environment: { sealed: true } } as never, 's', 'local'),
      undefined,
    );
  });

  it('scans as the users of dast.yaml, or the first seeded user that has a credential', () => {
    const seeded = svc({ guest: { role: 'anonymous' }, buyer: { token: 'k' }, admin: { password: 'p' } });
    assert.deepEqual(scanUsers({ maxMinutes: 10, accepted: [] }, seeded), ['buyer']);
    assert.deepEqual(scanUsers({ users: ['admin', 'buyer'], maxMinutes: 10, accepted: [] }, seeded), [
      'admin',
      'buyer',
    ]);
    assert.deepEqual(scanUsers({ maxMinutes: 10, accepted: [] }, svc({})), []);
    assert.throws(() => scanUsers({ users: ['nobody'], maxMinutes: 10, accepted: [] }, seeded), /does not have/);
    assert.throws(() => scanUsers({ users: ['guest'], maxMinutes: 10, accepted: [] }, seeded), /no token or password/);
  });

  it('refuses a user named anonymous: it would share its name and output directory with the scan of no identity', () => {
    assert.throws(
      () => scanUsers({ users: ['Anonymous'], maxMinutes: 10, accepted: [] }, svc({ Anonymous: { token: 'k' } })),
      /scan with no identity/,
    );
    assert.throws(
      () => scanUsers({ maxMinutes: 10, accepted: [] }, svc({ anonymous: { token: 'k' }, buyer: { token: 'j' } })),
      /name the users to scan in dast\.yaml/,
    );
  });

  it('the baseline scan starts under the path of ui.baseUrl and refuses another host', () => {
    const svcOf = (uiBase: string | undefined) =>
      ({ ui: uiBase === undefined ? {} : { baseUrl: uiBase }, env: { baseUrl: 'http://localhost:8094' } }) as never;
    const target = 'http://10.64.3.4:8094';
    assert.deepEqual(baselineTarget(svcOf(undefined), target), { url: `${target}/` });
    assert.deepEqual(baselineTarget(svcOf('http://localhost:8094'), target), { url: `${target}/` });
    assert.deepEqual(baselineTarget(svcOf('http://localhost:8094/app/'), target), { url: `${target}/app/` });
    assert.match(
      (baselineTarget(svcOf('https://www.shop.example.test/app'), target) as { refused: string }).refused,
      /not the app's own address/,
    );
    assert.match((baselineTarget(svcOf('not a url'), target) as { refused: string }).refused, /not a URL/);
  });

  it('slug makes a path and container name safe', () => {
    assert.equal(slug('buyer@shop.test/../x'), 'buyer-shop.test-..-x');
    assert.equal(slug('--'), 'x');
  });

  it('the markdown carries the headline, scans, findings and alerts, and escapes table pipes', () => {
    const report: CheckReport<DastDetails> = {
      schema: 'vgate.dast/1',
      kind: 'dast',
      service: 'shop',
      environment: 'local',
      sealed: true,
      startedAt: '2026-12-08T10:00:00.000Z',
      durationMs: 91_000,
      commit: { sha: null, dirty: false, fingerprint: null },
      verdict: 'breach',
      reasons: ['1 unaccepted High or Medium alert (1 High): SQL Injection on GET /charges (risk High)'],
      findings: [{ severity: 'block', id: '40018:/charges', detail: 'SQL Injection on GET /charges (risk High)' }],
      details: {
        zap: '2.17.0',
        scans: [
          {
            kind: 'api',
            as: 'anonymous',
            urls: 4,
            requests: 310,
            durationS: 80,
            rejectedShare: 0.04,
            notFoundShare: 0.1,
          },
        ],
        alerts: [
          {
            pluginId: '40018',
            name: 'SQL | Injection',
            risk: 'High',
            confidence: 'Medium',
            method: 'GET',
            path: '/charges',
            param: 'customer',
            evidence: '',
            accepted: false,
          },
        ],
      },
    };
    const text = renderMarkdown(report);
    assert.match(text, /^# DAST BREACH shop: 1 unaccepted High or Medium alert/);
    assert.match(text, /\| api \| anonymous \| 4 \| 310 \| 4 % \| 10 % \| 80 \|/);
    assert.match(text, /\*\*block\*\* `40018:\/charges`/);
    assert.match(text, /SQL \\\| Injection/);
    assert.equal(checkVerdict(report), 'breach');
  });
});

describe('what a container leaves in its output directory', () => {
  const dir = () => {
    const d = mkdtempSync(join(tmpdir(), 'vgate-dast-out-'));
    temps.push(d);
    return d;
  };

  it('a link or a directory is removed before anything is read or written there', () => {
    const out = dir();
    const outside = join(dir(), 'host-file.txt');
    writeFileSync(outside, 'host file, not ZAP output');
    symlinkSync(outside, join(out, 'zap.log'));
    mkdirSync(join(out, 'sub'));
    writeFileSync(join(out, 'zap.json'), '{}');
    assert.deepEqual(dropNonFiles(out).sort(), ['sub', 'zap.log']);
    assert.deepEqual(readdirSync(out), ['zap.json']);
    assert.equal(readFileSync(outside, 'utf8'), 'host file, not ZAP output');
  });

  it('a file is cleaned through a temporary file and a rename: the original is replaced, not rewritten', () => {
    const out = dir();
    const file = join(out, 'zap.html');
    writeFileSync(file, '<p>key tok-abcdefgh1234 here</p>');
    const inode = statSync(file).ino;
    assert.deepEqual(scrubDir(out, ['tok-abcdefgh1234']), []);
    assert.equal(readFileSync(file, 'utf8'), '<p>key <redacted> here</p>');
    assert.notEqual(statSync(file).ino, inode);
    assert.deepEqual(readdirSync(out), ['zap.html']);
    assert.equal(statSync(out).mode & 0o777, 0o700);
    // A file with nothing to clean is left as it is.
    const clean = join(out, 'zap.md');
    writeFileSync(clean, 'nothing here');
    const same = statSync(clean).ino;
    scrubDir(out, ['tok-abcdefgh1234']);
    assert.equal(statSync(clean).ino, same);
  });

  it('a file that cannot be read is deleted and named, never left behind', { skip: process.getuid?.() === 0 }, () => {
    const out = dir();
    writeFileSync(join(out, 'ok.txt'), 'fine');
    writeFileSync(join(out, 'locked.html'), 'may hold tok-abcdefgh1234');
    chmodSync(join(out, 'locked.html'), 0);
    assert.deepEqual(scrubDir(out, ['tok-abcdefgh1234']), ['locked.html']);
    assert.deepEqual(readdirSync(out), ['ok.txt']);
  });
});
