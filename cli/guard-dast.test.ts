/**
 * Guard rule `dast-acceptance-changed` (framework/dast/guard.ts, cli/guard.ts, docs/dast.md): what a change may not do
 * to a service's dast.yaml without a person, rule by rule and end to end through guard().
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { dastRule, guard, type GuardReport } from './guard.ts';
import { EXIT } from './output.ts';

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const FILE = 'services/orders/dast.yaml';
const entry = (over: Record<string, unknown> = {}) => ({
  alert: 10038,
  path: '^/docs',
  reason: 'CSP is not applicable to the JSON API',
  until: '2027-03-01',
  ...over,
});
const file = (doc: Record<string, unknown>) => stringify(doc);
const needs = (base: string | undefined, head: string | undefined) =>
  dastRule(FILE, base, head).findings.map((f) => f.detail);
const BASE = file({ users: ['buyer', 'admin'], maxMinutes: 10, accepted: [entry()] });

describe('dast-acceptance-changed', () => {
  it('does nothing when nothing changed, or neither file exists', () => {
    assert.deepEqual(needs(BASE, BASE), []);
    assert.deepEqual(needs(undefined, undefined), []);
  });

  it('a new accepted alert needs a human', () => {
    const head = file({ users: ['buyer', 'admin'], accepted: [entry(), entry({ alert: 10202, path: '^/health$' })] });
    assert.deepEqual(needs(BASE, head), [
      'accepted alert 10202 (path ^/health$) until 2027-03-01: a new accepted alert',
    ]);
  });

  it('the first accepted entry of a new file needs a human', () => {
    assert.equal(needs(undefined, file({ accepted: [entry()] })).length, 1);
  });

  it('a broader, different or removed path pattern needs a human', () => {
    for (const path of ['^/', '^/docs|^/charges', undefined, '.*', '.+', '^(/docs)?']) {
      const head = file({
        users: ['buyer', 'admin'],
        accepted: [entry(path === undefined ? { path: undefined } : { path })],
      });
      assert.equal(needs(BASE, head).length, 1, `path ${String(path)}`);
    }
  });

  it('a later until needs a human, an earlier one is automatic', () => {
    assert.match(
      needs(BASE, file({ users: ['buyer', 'admin'], accepted: [entry({ until: '2027-06-01' })] }))[0] ?? '',
      /a later until/,
    );
    const early = dastRule(FILE, BASE, file({ users: ['buyer', 'admin'], accepted: [entry({ until: '2027-01-01' })] }));
    assert.deepEqual(early.findings, []);
  });

  it('removing or narrowing an accepted entry is automatic and listed as info', () => {
    const removed = dastRule(FILE, BASE, file({ users: ['buyer', 'admin'] }));
    assert.deepEqual(removed.findings, []);
    assert.match(removed.info[0]?.detail ?? '', /removed/);
    const everywhere = file({ users: ['buyer'], accepted: [entry({ path: undefined })] });
    const narrowed = dastRule(FILE, everywhere, file({ users: ['buyer'], accepted: [entry({ path: '^/docs$' })] }));
    assert.deepEqual(narrowed.findings, []);
  });

  it('changing the reason alone is not a loosening', () => {
    assert.deepEqual(
      needs(BASE, file({ users: ['buyer', 'admin'], accepted: [entry({ reason: 'a new explanation here' })] })),
      [],
    );
  });

  it('a user removed, or the list dropped, needs a human; more users are automatic', () => {
    assert.deepEqual(needs(BASE, file({ users: ['buyer'], accepted: [entry()] })), ['scan no longer runs as admin']);
    assert.match(needs(BASE, file({ accepted: [entry()] }))[0] ?? '', /users removed/);
    assert.deepEqual(needs(BASE, file({ users: ['buyer', 'admin', 'auditor'], accepted: [entry()] })), []);
  });

  it('naming users where the default applied replaces the first seeded user: needs a human', () => {
    assert.match(
      needs(file({ maxMinutes: 10 }), file({ users: ['guest'], maxMinutes: 10 }))[0] ?? '',
      /replaces the default/,
    );
  });

  it('a raised maxMinutes needs a human (an absent value is the default 10), a lowered one is automatic', () => {
    assert.match(
      needs(BASE, file({ users: ['buyer', 'admin'], maxMinutes: 30, accepted: [entry()] }))[0] ?? '',
      /raised from 10 to 30/,
    );
    assert.match(needs(file({ maxMinutes: 3 }), file({}))[0] ?? '', /raised from 3 to 10/);
    assert.deepEqual(needs(BASE, file({ users: ['buyer', 'admin'], maxMinutes: 5, accepted: [entry()] })), []);
  });

  it('deleting dast.yaml needs a human when it held accepted entries or users', () => {
    assert.match(
      needs(BASE, undefined)[0] ?? '',
      /dast\.yaml deleted: it accepted 1 alert and scanned as buyer, admin/,
    );
    assert.equal(needs(file({ users: ['buyer'] }), undefined).length, 1);
    assert.deepEqual(needs(file({ maxMinutes: 10 }), undefined), []);
    assert.equal(needs(file({ maxMinutes: 5 }), undefined).length, 1);
  });

  it('a head file that no longer parses needs a human', () => {
    assert.match(needs(BASE, 'users: [buyer\n  accepted: ?')[0] ?? '', /no longer parses/);
    assert.match(needs(BASE, '- just\n- a list\n')[0] ?? '', /no longer parses/);
  });

  it('an entry whose fields cannot be read counts as wide: a far date and every path', () => {
    const head = 'accepted:\n  - { alert: 10038 }\n';
    assert.equal(needs(BASE, head).length > 0, true);
  });
});

describe('dast-acceptance-changed: what the rule must not be talked out of', () => {
  it('only an absent base path means every path: a pattern is compared as text, however wide it happens to be', () => {
    // The base pattern matches every sample path, so a probing rule once treated it as "every path" and let `.*` through.
    const wide = '^/[a-z0-9/]*$';
    const base = file({ users: ['buyer'], accepted: [entry({ path: wide })] });
    assert.equal(needs(base, file({ users: ['buyer'], accepted: [entry({ path: '.*' })] })).length, 1);
    assert.equal(needs(base, file({ users: ['buyer'], accepted: [entry({ path: undefined })] })).length, 1);
    assert.equal(needs(base, file({ users: ['buyer'], accepted: [entry({ path: wide })] })).length, 0);
    // Probing only adds a remark: a head pattern that matches everything says so.
    const head = needs(
      file({ users: ['buyer'], accepted: [entry({ path: '^/docs' })] }),
      file({ users: ['buyer'], accepted: [entry({ path: '.*' })] }),
    );
    assert.match(head[0] ?? '', /which matches every path/);
    // A base with no path really did accept every path: a narrower head stays automatic.
    assert.deepEqual(
      needs(
        file({ users: ['buyer'], accepted: [entry({ path: undefined })] }),
        file({ users: ['buyer'], accepted: [entry({ path: '.*' })] }),
      ),
      [],
    );
  });

  it('a higher, or removed, risk pin needs a human; a lower one is automatic', () => {
    const pinned = (risk: string | undefined) => file({ users: ['buyer'], accepted: [entry({ risk })] });
    assert.match(needs(pinned('Medium'), pinned('High'))[0] ?? '', /a higher or removed risk limit/);
    assert.match(needs(pinned('Medium'), pinned(undefined))[0] ?? '', /a higher or removed risk limit/);
    assert.deepEqual(needs(pinned(undefined), pinned('Medium')), []);
    assert.deepEqual(needs(pinned('High'), pinned('Medium')), []);
  });
});

describe('dast-acceptance-changed: service.yaml', () => {
  const service = (over: { users?: Record<string, unknown>; ui?: boolean; mobile?: boolean }) =>
    stringify({
      name: 'orders',
      ...(over.ui ? { ui: {} } : {}),
      ...(over.mobile ? { mobile: {} } : {}),
      environments: {
        local: { baseUrl: 'http://x', users: over.users ?? { buyer: { token: 'a' }, admin: { token: 'b' } } },
      },
    });
  const rule = (baseService: string, headService: string, headDast = BASE) =>
    dastRule(FILE, BASE, headDast, baseService, headService).findings.map((f) => f.detail);

  it('a named scan user whose definition changed needs a human', () => {
    const base = service({});
    assert.match(
      rule(base, service({ users: { buyer: { token: 'a' }, admin: { token: 'other' } } }))[0] ?? '',
      /scan identity admin .* was redefined/,
    );
    assert.match(
      rule(base, service({ users: { buyer: { token: 'a' }, admin: { role: 'viewer', token: 'b' } } }))[0] ?? '',
      /scan identity admin/,
    );
    assert.deepEqual(rule(base, service({})), []);
    // A user the scan does not use may change freely.
    assert.deepEqual(
      rule(base, service({ users: { buyer: { token: 'a' }, admin: { token: 'b' }, other: { token: 'c' } } })),
      [],
    );
  });

  it('with no users named, the first seeded user is the identity that counts', () => {
    const only = file({ maxMinutes: 10 });
    const first = (token: string) => service({ users: { guest: { token }, boss: { token: 'z' } } });
    const found = dastRule(FILE, only, only, first('a'), first('b')).findings.map((f) => f.detail);
    assert.match(found[0] ?? '', /scan identity guest/);
    const second = (token: string) => service({ users: { guest: { token: 'a' }, boss: { token } } });
    assert.deepEqual(dastRule(FILE, only, only, second('a'), second('b')).findings, []);
  });

  it('removing ui: or adding mobile: needs a human while a dast.yaml exists', () => {
    assert.match(rule(service({ ui: true }), service({}))[0] ?? '', /ui: removed/);
    assert.match(rule(service({}), service({ mobile: true }))[0] ?? '', /mobile: added/);
    assert.deepEqual(rule(service({}), service({ ui: true })), []);
    // No dast.yaml on either side: the rule has nothing to say.
    assert.deepEqual(dastRule(FILE, undefined, undefined, service({ ui: true }), service({})).findings, []);
  });
});

describe('guard() end to end', () => {
  it('reads dast.yaml from the base ref and the working tree, untracked included', () => {
    const root = mkdtempSync(join(tmpdir(), 'vgate-guard-dast-'));
    temps.push(root);
    const write = (rel: string, text: string) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
      assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    };
    write('vgate.yaml', 'servicesDir: services\n');
    write('services/orders/service.yaml', 'name: orders\nspec: openapi.yaml\nenvironments: {}\n');
    write(
      'services/orders/openapi.yaml',
      stringify({ openapi: '3.1.0', info: { title: 't', version: '1' }, paths: {} }),
    );
    write(FILE, file({ users: ['buyer'], accepted: [entry()] }));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Test');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');

    write(FILE, file({ users: ['buyer'], accepted: [] }));
    const auto = guard(root, { service: 'orders', base: 'main' });
    assert.equal(auto.exitCode, EXIT.ok, auto.summary);

    write(FILE, file({ users: ['buyer'], accepted: [entry(), entry({ alert: 40018, path: '^/charges' })] }));
    const human = guard(root, { service: 'orders', base: 'main' });
    assert.equal(human.exitCode, EXIT.failed, human.summary);
    const report = human.data as GuardReport;
    assert.ok(report.findings.some((f) => f.rule === 'dast-acceptance-changed' && f.file === FILE));
  });
});
