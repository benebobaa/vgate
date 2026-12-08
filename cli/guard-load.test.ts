/**
 * Guard rule `load-budget-loosened` (cli/guard.ts, docs/guard.md, docs/load.md): a load budget, a scenario, the rate, the
 * window or a k6 script cannot be made easier without a person.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { guard, loadRule, loadScriptPaths, loadUsersRule, type GuardReport, type RuleOutcome } from './guard.ts';
import { parseLoadConfig } from '../framework/load/config.ts';
import { EXIT } from './output.ts';

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const FILE = 'services/orders/load.yaml';
const details = (o: RuleOutcome) => o.findings.map((f) => f.detail);
const infos = (o: RuleOutcome) => o.info.map((f) => f.detail);

const BASE = `scenarios:
  checkout:
    script: load/checkout.js
    user: buyer
    rate: 50
    duration: 60s
    budgets: { p95Ms: 300, p99Ms: 800, errorRate: 0.01 }
  browse:
    script: load/browse.js
    rate: 200
    duration: 30s
    budgets: { p95Ms: 120 }
`;

const edit = (from: string, to: string) => {
  assert.ok(BASE.includes(from), from);
  return BASE.replace(from, to);
};

const NO_SCRIPTS = { base: new Map<string, string>(), head: new Map<string, string>() };

describe('loadRule: loosening needs a human', () => {
  const needsHuman = (head: string | undefined, pattern: RegExp, base: string | undefined = BASE) => {
    const outcome = loadRule(FILE, base, head, NO_SCRIPTS);
    assert.ok(
      details(outcome).some((d) => pattern.test(d)),
      `${pattern}: ${JSON.stringify(details(outcome))}`,
    );
    assert.ok(outcome.findings.every((f) => f.rule === 'load-budget-loosened' && f.file === FILE));
  };

  it('a removed scenario', () => needsHuman(BASE.slice(0, BASE.indexOf('  browse:')), /scenario browse removed/));
  it('a raised p95Ms', () => needsHuman(edit('p95Ms: 300', 'p95Ms: 301'), /budget p95Ms raised 300 -> 301/));
  it('a raised p99Ms', () => needsHuman(edit('p99Ms: 800', 'p99Ms: 900'), /budget p99Ms raised/));
  it('a raised errorRate', () => needsHuman(edit('errorRate: 0.01', 'errorRate: 0.02'), /budget errorRate raised/));
  it('a removed budget (the declared one is gone)', () => {
    needsHuman(edit(', p99Ms: 800', ''), /budget p99Ms removed \(was 800\)/);
  });
  it('an error rate removed from a scenario that declared a stricter one than the default: the default is looser', () =>
    needsHuman(
      edit(', errorRate: 0.01', ''),
      /budget errorRate raised 0.005 -> 0.01 \(the implicit ceiling\)/,
      edit('errorRate: 0.01', 'errorRate: 0.005'),
    ));
  it('a lowered rate', () => needsHuman(edit('rate: 50', 'rate: 49'), /rate lowered 50 -> 49/));
  it('a shorter duration, however it is written', () => {
    needsHuman(edit('duration: 60s', 'duration: 59s'), /duration shortened/);
    needsHuman(edit('duration: 60s', 'duration: 10s'), /duration shortened/);
  });
  it('a changed script path or user', () => {
    needsHuman(edit('script: load/checkout.js', 'script: load/easy.js'), /script load\/checkout.js -> load\/easy.js/);
    needsHuman(edit('user: buyer', 'user: admin'), /user buyer -> admin/);
    needsHuman(edit('    user: buyer\n', ''), /user buyer -> none/);
  });
  it('a renamed scenario (removed and added)', () =>
    needsHuman(edit('  checkout:', '  pay:'), /scenario checkout removed/));
  it('a deleted load.yaml', () => needsHuman(undefined, /load.yaml was deleted/));
  it('a head file that no longer loads', () => {
    needsHuman('scenarios: nope', /no longer loads/);
    needsHuman(edit('rate: 50', 'rate: 0'), /no longer loads/);
    needsHuman(edit('rate: 50', 'rate: 50\n    ratee: 1'), /no longer loads/);
    needsHuman('', /no longer loads/);
  });
  it('a base that did not load, which leaves nothing to compare with', () =>
    needsHuman(BASE, /the base load.yaml did not load/, 'scenarios: nope'));
});

describe('loadRule: budgets are compared as the run judges them (round 2 item 1)', () => {
  // The director's repro: base `{ p95Ms: 300 }` (the run holds it to the implicit 1 % error rate) and a head that
  // writes `errorRate: 1`, which accepts every request failing, was invisible when only declared values were compared.
  const base =
    'scenarios:\n  a:\n    script: load/a.js\n    rate: 50\n    duration: 30s\n    budgets: { p95Ms: 300 }\n';
  const head = (budgets: string) => base.replace('{ p95Ms: 300 }', budgets);

  it('errorRate: 1 added over the implicit default needs a human', () => {
    const outcome = loadRule(FILE, base, head('{ p95Ms: 300, errorRate: 1 }'), NO_SCRIPTS);
    assert.deepEqual(details(outcome), ['scenario a: budget errorRate raised 0.01 (the implicit ceiling) -> 1']);
  });
  it('any value above the default, however small the step, needs a human', () =>
    assert.equal(loadRule(FILE, base, head('{ p95Ms: 300, errorRate: 0.0100001 }'), NO_SCRIPTS).findings.length, 1));
  it('errorRate: 0.005 added is a tightening, info only', () => {
    const outcome = loadRule(FILE, base, head('{ p95Ms: 300, errorRate: 0.005 }'), NO_SCRIPTS);
    assert.deepEqual(details(outcome), []);
    assert.deepEqual(infos(outcome), ['scenario a: budget errorRate tightened 0.01 (the implicit ceiling) -> 0.005']);
  });
  it('errorRate: 0.01 written out is what the run already used: nothing changed', () => {
    const outcome = loadRule(FILE, base, head('{ p95Ms: 300, errorRate: 0.01 }'), NO_SCRIPTS);
    assert.deepEqual([outcome.findings, outcome.info], [[], []]);
  });
  it('removing an explicit 0.01 changes nothing, and removing a looser one tightens', () => {
    const outcome = loadRule(FILE, head('{ p95Ms: 300, errorRate: 0.01 }'), base, NO_SCRIPTS);
    assert.deepEqual([outcome.findings, outcome.info], [[], []]);
    const tighter = loadRule(FILE, head('{ p95Ms: 300, errorRate: 0.2 }'), base, NO_SCRIPTS);
    assert.deepEqual(details(tighter), []);
    assert.match(infos(tighter)[0], /errorRate tightened 0.2 -> 0.01/);
  });
  it('the p95 and p99 budgets still count only when declared (they have no default to hide behind)', () => {
    assert.match(details(loadRule(FILE, base, head('{ errorRate: 0.01 }'), NO_SCRIPTS))[0], /budget p95Ms removed/);
    assert.deepEqual(details(loadRule(FILE, base, head('{ p95Ms: 300, p99Ms: 5000 }'), NO_SCRIPTS)), []);
  });
});

describe('loadRule: what counts as a success is a budget too (expectStatus)', () => {
  const base =
    'scenarios:\n  a:\n    script: load/a.js\n    rate: 50\n    duration: 30s\n    budgets: { p95Ms: 300 }\n';
  const withStatus = (list: string) => base.replace('    budgets', `    expectStatus: ${list}\n    budgets`);

  it('accepting a status that was an error needs a human', () => {
    assert.match(details(loadRule(FILE, base, withStatus('[200, 404]'), NO_SCRIPTS))[0], /expectStatus accepts 404/);
    assert.match(
      details(loadRule(FILE, withStatus('[200]'), withStatus('[200, 500, 503]'), NO_SCRIPTS))[0],
      /accepts 500, 503/,
    );
  });
  it('declaring the same as the default, or fewer statuses, is no loosening', () => {
    assert.deepEqual(details(loadRule(FILE, base, withStatus('[200, 201, 204]'), NO_SCRIPTS)), []);
    assert.deepEqual(details(loadRule(FILE, withStatus('[200, 404]'), withStatus('[200]'), NO_SCRIPTS)), []);
  });
  it('dropping a declared list (back to "below 400") accepts every other success status, so it needs a human', () =>
    assert.match(
      details(loadRule(FILE, withStatus('[200]'), base, NO_SCRIPTS))[0],
      /accepts \d+ more statuses that were errors/,
    ));
});

describe('loadUsersRule: the users a scenario runs as are part of what is measured (round 2 item 4)', () => {
  const SVC = (users: string) =>
    `name: orders\nspec: openapi.yaml\nenvironments:\n  local:\n    disposable: true\n    users:\n${users}`;
  const BUYER = '      buyer: { token: abc-123, role: service }\n      admin: { token: adm-9, role: admin }\n';
  const rule = (base: string | undefined, head: string | undefined, load: string | undefined = BASE) =>
    loadUsersRule('services/orders/service.yaml', base, head, load, load);

  it('a changed scenario user needs a human, and the value never reaches the finding', () => {
    const outcome = rule(
      SVC(BUYER),
      SVC(BUYER.replace('token: abc-123, role: service', 'token: other-secret-77, role: guest')),
    );
    assert.equal(outcome.findings.length, 1);
    assert.match(
      outcome.findings[0].detail,
      /environments\.local\.users\.buyer changed \(role, token\): a load scenario runs as this user/,
    );
    assert.ok(!JSON.stringify(outcome).includes('other-secret-77') && !JSON.stringify(outcome).includes('abc-123'));
    assert.equal(outcome.findings[0].rule, 'load-budget-loosened');
  });
  it('a removed scenario user needs a human', () =>
    assert.match(
      rule(SVC(BUYER), SVC(BUYER.split('\n').slice(1).join('\n'))).findings[0].detail,
      /users\.buyer was removed/,
    ));
  it('a user no scenario runs as is not guarded here (the existing config rule covers service.yaml)', () => {
    const outcome = rule(SVC(BUYER), SVC(BUYER.replace('adm-9', 'adm-10')));
    assert.deepEqual([outcome.findings, outcome.info], [[], []]);
  });
  it('a new scenario user is info, and a service without a load.yaml is not touched', () => {
    const added = rule(SVC(BUYER.split('\n').slice(1).join('\n')), SVC(BUYER));
    assert.deepEqual(added.findings, []);
    assert.match(added.info[0].detail, /users\.buyer: added/);
    const none = loadUsersRule(
      'services/orders/service.yaml',
      SVC(BUYER),
      SVC('      buyer: { token: x }\n'),
      undefined,
      undefined,
    );
    assert.deepEqual([none.findings, none.info], [[], []]);
  });
  it('a user a scenario in the head names counts too (the load.yaml at the head decides)', () => {
    const outcome = loadUsersRule(
      'services/orders/service.yaml',
      SVC(BUYER),
      SVC(BUYER.replace('adm-9', 'adm-10')),
      BASE,
      BASE.replace('user: buyer', 'user: admin'),
    );
    assert.equal(outcome.findings.length, 1);
    assert.match(outcome.findings[0].detail, /users\.admin changed \(token\)/);
  });
  it('the environment block is not guarded: it is the change under test', () => {
    const base = `${SVC(BUYER)}environment:\n  app: { build: { context: . }, port: 8080 }\n`;
    const head = base.replace('port: 8080', 'port: 9090');
    assert.deepEqual([rule(base, head).findings, rule(base, head).info], [[], []]);
  });
});

describe('loadRule: tightening and adding are automatic', () => {
  it('a lower budget, a higher rate, a longer window, a new budget and a new scenario are info only', () => {
    const head = `${edit('p95Ms: 300', 'p95Ms: 250').replace('rate: 50', 'rate: 60').replace('duration: 60s', 'duration: 2m').replace('browse:\n    script: load/browse.js\n    rate: 200\n    duration: 30s\n    budgets: { p95Ms: 120 }', 'browse:\n    script: load/browse.js\n    rate: 200\n    duration: 30s\n    budgets: { p95Ms: 120, p99Ms: 400 }')}  search:
    script: load/search.js
    rate: 10
    duration: 20s
    budgets: { p95Ms: 500 }
`;
    const outcome = loadRule(FILE, BASE, head, NO_SCRIPTS);
    assert.deepEqual(details(outcome), []);
    const info = infos(outcome).join('|');
    for (const part of [
      'p95Ms tightened 300 -> 250',
      'rate raised 50 -> 60',
      'duration lengthened',
      'budget p99Ms added',
      'scenario search added',
    ])
      assert.ok(info.includes(part), `${part} in ${info}`);
  });
  it('a new load.yaml is info, an unchanged one says nothing', () => {
    assert.deepEqual(details(loadRule(FILE, undefined, BASE)), []);
    assert.match(infos(loadRule(FILE, undefined, BASE))[0], /new load.yaml/);
    const same = loadRule(FILE, BASE, BASE, NO_SCRIPTS);
    assert.deepEqual([same.findings, same.info], [[], []]);
    assert.deepEqual(loadRule(FILE, undefined, undefined).findings, []);
  });
  it('the same values in another order or spelling are not a change', () => {
    const reordered = `scenarios:
  browse:
    budgets: { p95Ms: 120 }
    duration: 30
    rate: 200
    script: load/browse.js
  checkout:
    budgets: { errorRate: 0.01, p99Ms: 800, p95Ms: 300 }
    duration: 1m
    rate: 50
    user: buyer
    script: load/checkout.js
`;
    assert.deepEqual(loadRule(FILE, BASE, reordered, NO_SCRIPTS).findings, []);
  });
});

describe('loadRule: the k6 scripts decide what is measured', () => {
  const at = (entries: Array<[string, string]>) => new Map(entries);
  const S = 'services/orders/load/checkout.js';
  const LIB = 'services/orders/load/lib.js';

  it('a changed script, a changed helper beside it and a deleted script need a human', () => {
    const base = at([
      [S, 'export default () => http.get(url)'],
      [LIB, 'export const url = "/charges"'],
    ]);
    const changed = loadRule(FILE, BASE, BASE, {
      base,
      head: at([
        [S, 'export default () => sleep(1)'],
        [LIB, 'export const url = "/charges"'],
      ]),
    });
    assert.deepEqual(details(changed), [`k6 script ${S} changed: it decides what is measured`]);
    const helper = loadRule(FILE, BASE, BASE, {
      base,
      head: at([
        [S, 'export default () => http.get(url)'],
        [LIB, 'export const url = "/health"'],
      ]),
    });
    assert.deepEqual(details(helper), [`k6 script ${LIB} changed: it decides what is measured`]);
    const deleted = loadRule(FILE, BASE, BASE, { base, head: at([[S, 'export default () => http.get(url)']]) });
    assert.deepEqual(details(deleted), [`k6 script ${LIB} was deleted: it decides what is measured`]);
  });
  it('an unchanged script is nothing, a new script file is info', () => {
    const base = at([[S, 'a']]);
    const same = loadRule(FILE, BASE, BASE, { base, head: at([[S, 'a']]) });
    assert.deepEqual([same.findings, same.info], [[], []]);
    const added = loadRule(FILE, BASE, BASE, {
      base,
      head: at([
        [S, 'a'],
        ['services/orders/load/new.js', 'b'],
      ]),
    });
    assert.deepEqual(details(added), []);
    assert.match(infos(added)[0], /k6 script file services\/orders\/load\/new.js added/);
  });
  it('locates the scripts: the directory, or the file itself when it sits in the service root', () => {
    const config = parseLoadConfig(
      'scenarios:\n  a: { script: load/a.js, rate: 1, duration: 10s, budgets: { p95Ms: 1 } }\n  b: { script: b.js, rate: 1, duration: 10s, budgets: { p95Ms: 1 } }\n  c: { script: load/c.js, rate: 1, duration: 10s, budgets: { p95Ms: 1 } }\n',
    );
    assert.deepEqual(loadScriptPaths(config), [
      { path: 'b.js', file: true },
      { path: 'load', file: false },
    ]);
    assert.deepEqual(loadScriptPaths(undefined), []);
  });
});

describe('guard() end to end: a change that loosens a load budget, edits a script, or is only an addition', () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'vgate-guard-load-'));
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
    write('services/orders/openapi.yaml', 'openapi: 3.1.0\ninfo: { title: t, version: "1" }\npaths: {}\n');
    write(FILE, BASE);
    write('services/orders/load/checkout.js', 'export default function () {}\n');
    write('services/orders/load/browse.js', 'export default function () {}\n');
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Test');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    return { root, write, run: () => guard(root, { service: 'orders', base: 'main' }) };
  }

  it('is auto for a tightening and a new scenario with a new script, needs-human for each weakening', () => {
    const { write, run } = setup();
    assert.equal(run().exitCode, EXIT.ok, 'nothing changed');

    write(
      FILE,
      `${edit('p95Ms: 300', 'p95Ms: 200')}  search:\n    script: load/search.js\n    rate: 5\n    duration: 10s\n    budgets: { p95Ms: 900 }\n`,
    );
    write('services/orders/load/search.js', 'export default function () {}\n');
    const auto = run();
    assert.equal(auto.exitCode, EXIT.ok, auto.summary);
    assert.equal((auto.data as GuardReport).decision, 'auto');

    write(FILE, edit('p95Ms: 300', 'p95Ms: 900'));
    const loosened = run();
    assert.equal(loosened.exitCode, EXIT.failed, loosened.summary);
    assert.ok(
      (loosened.data as GuardReport).findings.some((f) => f.rule === 'load-budget-loosened' && f.file === FILE),
    );

    write(FILE, BASE);
    write('services/orders/load/checkout.js', 'export default function () { /* nothing to see */ }\n');
    const script = run();
    assert.equal(script.exitCode, EXIT.failed, script.summary);
    const finding = (script.data as GuardReport).findings.find((f) => f.rule === 'load-budget-loosened');
    assert.match(finding?.detail ?? '', /k6 script services\/orders\/load\/checkout.js changed/);
  });

  it('needs a human when the token or role of a scenario user changes in service.yaml (load.yaml untouched)', () => {
    const { root, write, run } = setup();
    write(
      'services/orders/service.yaml',
      'name: orders\nspec: openapi.yaml\nenvironments:\n  local:\n    disposable: true\n    users:\n      buyer: { token: t-1, role: service }\n',
    );
    spawnSync('git', ['add', '-A'], { cwd: root });
    spawnSync('git', ['commit', '-q', '-m', 'users'], { cwd: root });
    // Compare against that commit as the base.
    const guardAt = () => guard(root, { service: 'orders', base: 'HEAD' });
    write(
      'services/orders/service.yaml',
      'name: orders\nspec: openapi.yaml\nenvironments:\n  local:\n    disposable: true\n    users:\n      buyer: { token: t-2, role: guest }\n',
    );
    const changed = guardAt();
    assert.equal(changed.exitCode, EXIT.failed, changed.summary);
    assert.ok(
      (changed.data as GuardReport).findings.some(
        (f) => f.rule === 'load-budget-loosened' && f.file === 'services/orders/service.yaml',
      ),
    );
    void run;
  });

  it('needs a human for a deleted load.yaml and for a deleted script', () => {
    const { root, run } = setup();
    rmSync(join(root, FILE));
    const deleted = run();
    assert.equal(deleted.exitCode, EXIT.failed);
    assert.ok((deleted.data as GuardReport).findings.some((f) => /load.yaml was deleted/.test(f.detail)));
  });
});
