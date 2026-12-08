import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { guard, invariantsRule, type GuardReport } from './guard.ts';
import { EXIT } from './output.ts';

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const FILE = 'services/ledger/invariants.yaml';
const entry = (id: string, extra = '') => `  - id: ${id}
    dependency: postgres
    description: rule of ${id}
    query: SELECT 1 FROM t WHERE bad
${extra}`;
const doc = (...entries: string[]) => `invariants:\n${entries.join('')}`;
const details = (o: ReturnType<typeof invariantsRule>) => o.findings.map((f) => f.detail);

const A = entry('LEDGER-A');
const B = entry('LEDGER-B');

describe('invariantsRule (invariants-changed)', () => {
  it('lets an agent add invariants: info only', () => {
    const added = invariantsRule(FILE, doc(A), doc(A, B));
    assert.deepEqual(added.findings, []);
    assert.deepEqual(
      added.info.map((i) => i.detail),
      ['invariant LEDGER-B added'],
    );
    assert.deepEqual(invariantsRule(FILE, undefined, doc(A)).findings, []);
  });

  it('needs a human when an invariant is removed', () => {
    assert.deepEqual(details(invariantsRule(FILE, doc(A, B), doc(A))), ['invariant LEDGER-B removed']);
  });

  it('needs a human when the file is deleted: it removes every invariant', () => {
    const out = invariantsRule(FILE, doc(A, B), undefined);
    assert.equal(out.findings.length, 1);
    assert.match(out.findings[0].detail, /deleted: 2 invariants removed \(LEDGER-A, LEDGER-B\)/);
    assert.equal(out.findings[0].rule, 'invariants-changed');
  });

  it('needs a human when the dependency, the query or the timeout of an existing invariant changes', () => {
    assert.match(
      details(invariantsRule(FILE, doc(A), doc(A.replace('postgres', 'other'))))[0],
      /dependency changed postgres -> other/,
    );
    assert.match(details(invariantsRule(FILE, doc(A), doc(A.replace('WHERE bad', 'WHERE false'))))[0], /query changed/);
    assert.match(
      details(invariantsRule(FILE, doc(A), doc(entry('LEDGER-A', '    timeoutMs: 500\n'))))[0],
      /timeoutMs changed 10000 -> 500/,
    );
    assert.match(
      details(invariantsRule(FILE, doc(entry('LEDGER-A', '    timeoutMs: 500\n')), doc(A)))[0],
      /timeoutMs changed 500 -> 10000/,
    );
  });

  it('needs a human for a timeout written out as the default only when the value differs', () => {
    assert.deepEqual(invariantsRule(FILE, doc(A), doc(entry('LEDGER-A', '    timeoutMs: 10000\n'))).findings, []);
  });

  it('treats a description edit as info, and a line-ending change as no change', () => {
    const edited = invariantsRule(FILE, doc(A), doc(A.replace('rule of LEDGER-A', 'a clearer rule')));
    assert.deepEqual(edited.findings, []);
    assert.equal(edited.info.length, 1);
    assert.deepEqual(invariantsRule(FILE, doc(A), doc(A).replace(/\n/g, '\r\n')).findings, []);
  });

  it('needs a human when the head file no longer parses or validates', () => {
    for (const head of [
      'invariants: []\n',
      'invariants: [unclosed',
      doc(A.replace('SELECT 1 FROM t WHERE bad', 'DELETE FROM t')),
      `${doc(A)}extra: 1\n`,
    ]) {
      const out = invariantsRule(FILE, doc(A), head);
      assert.equal(out.findings.length, 1, head);
      assert.match(out.findings[0].detail, /no longer parses or validates/);
    }
  });

  it('says nothing when neither side has a file, and only info when the base was unreadable but the head is valid', () => {
    const none = invariantsRule(FILE, undefined, undefined);
    assert.deepEqual([none.findings, none.info], [[], []]);
    const fixed = invariantsRule(FILE, 'invariants: []\n', doc(A));
    assert.deepEqual(fixed.findings, []);
    assert.equal(fixed.info.length, 1);
    assert.equal(invariantsRule(FILE, 'invariants: []\n', undefined).findings.length, 1);
  });
});

const SEALED_ONLY = `name: ledger
environment:
  app: { image: ledger:1, port: 8080, health: /health, env: { LEDGER_DB_URL: '{postgres.url}' } }
  dependencies:
    postgres: { kind: postgres, options: { database: ledger } }
environments:
  local:
    disposable: true
    baseUrl: '{app.url}'
    db: { url: '{postgres.url}' }
`;
const WITH_PROD = `${SEALED_ONLY}  production:
    baseUrl: https://ledger.example.test
    db: { url: '\${LEDGER_RO_URL}', schema: ledger }
`;
const info = (o: ReturnType<typeof invariantsRule>) => o.info.map((f) => f.detail);

describe('invariantsRule: where the invariants run (shared data and what a dependency points at)', () => {
  it('keeps adding automatic in a service whose environments are all disposable', () => {
    const out = invariantsRule(FILE, doc(A), doc(A, B), SEALED_ONLY, SEALED_ONLY);
    assert.deepEqual(out.findings, []);
    assert.deepEqual(info(out), ['invariant LEDGER-B added']);
    assert.deepEqual(invariantsRule(FILE, undefined, doc(A), undefined, SEALED_ONLY).findings, []);
  });

  it('needs a human to ADD an invariant whose dependency resolves in a non-disposable environment', () => {
    const out = invariantsRule(FILE, doc(A), doc(A, B), WITH_PROD, WITH_PROD);
    assert.equal(out.findings.length, 1);
    assert.match(out.findings[0].detail, /LEDGER-B added.*resolves in production.*shared data/);
    // A new file of invariants, too.
    const fresh = invariantsRule(FILE, undefined, doc(A, B), WITH_PROD, WITH_PROD);
    assert.equal(fresh.findings.length, 2);
    // Not when the dependency does not exist in that environment (it cannot run there).
    const other = entry('LEDGER-C').replace('postgres', 'elsewhere');
    assert.deepEqual(invariantsRule(FILE, doc(A), doc(A, other), WITH_PROD, WITH_PROD).findings, []);
  });

  it('needs a human to add an invariant when service.yaml does not parse: shared data cannot be ruled out', () => {
    const out = invariantsRule(FILE, doc(A), doc(A, B), SEALED_ONLY, 'name: [unclosed');
    assert.match(out.findings[0].detail, /cannot be told whether it would run against shared data/);
  });

  it('needs a human when a non-disposable environment is added next to existing invariants', () => {
    const out = invariantsRule(FILE, doc(A), doc(A), SEALED_ONLY, WITH_PROD);
    assert.match(details(out)[0], /environment production: what dependency postgres resolves to changed/);
  });

  it('needs a human when an environment re-points the database, changes its schema, or the declared dependency', () => {
    const run = (head: string) => invariantsRule(FILE, doc(A), doc(A), WITH_PROD, head);
    assert.deepEqual(run(WITH_PROD).findings, []);
    assert.match(details(run(WITH_PROD.replace('LEDGER_RO_URL', 'OTHER_URL')))[0], /environment production/);
    assert.match(details(run(WITH_PROD.replace('schema: ledger', 'schema: archive')))[0], /environment production/);
    assert.match(
      details(run(WITH_PROD.replace('database: ledger', 'database: scratch')))[0],
      /environment (local|production)/,
    );
    assert.match(
      details(run(WITH_PROD.replace("db: { url: '{postgres.url}' }", "db: { url: 'postgres://u:p@h/other' }")))[0],
      /environment local/,
    );
  });

  it("needs a human when the app's variable that maps to the database is re-pointed", () => {
    const head = SEALED_ONLY.replace("LEDGER_DB_URL: '{postgres.url}'", "LEDGER_DB_URL: 'postgres://u:p@h/elsewhere'");
    const out = invariantsRule(FILE, doc(A), doc(A), SEALED_ONLY, head);
    assert.match(details(out)[0], /app's variable that maps to it/);
  });

  it('says nothing when only unrelated parts of service.yaml change', () => {
    const head = `${SEALED_ONLY}rules: { strictResponseProperties: true }\n`;
    assert.deepEqual(invariantsRule(FILE, doc(A), doc(A), SEALED_ONLY, head).findings, []);
  });
});

describe('guard() with invariants.yaml', () => {
  it('lets an added invariant through and sends a deleted file, a removed invariant and a changed query to a human', () => {
    const root = mkdtempSync(join(tmpdir(), 'vgate-guard-inv-'));
    temps.push(root);
    const write = (rel: string, text: string) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
      assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    };
    const run = () => guard(root, { service: 'ledger', base: 'main' });
    write('vgate.yaml', 'servicesDir: services\n');
    write('services/ledger/service.yaml', 'name: ledger\nspec: openapi.yaml\nenvironments: {}\n');
    write('services/ledger/openapi.yaml', 'openapi: 3.1.0\ninfo: { title: t, version: "1" }\npaths: {}\n');
    write('services/ledger/invariants.yaml', doc(A, B));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Test');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');

    write('services/ledger/invariants.yaml', doc(A, B, entry('LEDGER-C')));
    const added = run();
    assert.equal(added.exitCode, EXIT.ok, added.summary);

    write('services/ledger/invariants.yaml', doc(A));
    const removed = run();
    assert.equal(removed.exitCode, EXIT.failed);
    assert.ok(
      (removed.data as GuardReport).findings.some(
        (f) => f.rule === 'invariants-changed' && /LEDGER-B removed/.test(f.detail),
      ),
    );

    write('services/ledger/invariants.yaml', doc(A, B.replace('WHERE bad', 'WHERE false')));
    assert.equal(run().exitCode, EXIT.failed);

    rmSync(join(root, 'services/ledger/invariants.yaml'));
    const deleted = run();
    assert.equal(deleted.exitCode, EXIT.failed);
    assert.ok(
      (deleted.data as GuardReport).findings.some((f) => f.rule === 'invariants-changed' && /deleted/.test(f.detail)),
    );
  });
});
