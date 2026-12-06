import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { judgeCriteria, parseStory } from '../framework/criteria.ts';
import { readProject } from '../framework/project.ts';
import { CRITERIA_SCHEMA, type CriteriaDocument } from '../packages/schema/criteria.ts';
import { criteriaCheck, criteriaList, criteriaReport } from './criteria.ts';
import { EXIT, UsageError } from './output.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSX_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const CHECKOUT_YAML = `story: CHECKOUT
title: Customers can pay for their cart
ticket: SHOP-412
criteria:
  - id: CHECKOUT-AC1
    status: accepted
    given: a signed-in customer with 2 items in the cart
    when: the customer pays with a valid card
    then: an order is created with status paid
    priority: high
  - id: CHECKOUT-AC2
    status: draft
    given: a cart with a promo code
    when: the customer applies an expired code
    then: the discount is rejected
`;

function makeProject(withYaml = true): string {
  const root = mkdtempSync(join(tmpdir(), 'vgate-criteria-cmd-'));
  dirs.push(root);
  writeFileSync(join(root, 'vgate.yaml'), 'version: 0.4.0\nservicesDir: regression\n');
  mkdirSync(join(root, 'regression/orders'), { recursive: true });
  writeFileSync(join(root, 'regression/orders/service.yaml'), 'name: orders\n');
  if (withYaml) {
    mkdirSync(join(root, 'regression/orders/criteria'), { recursive: true });
    writeFileSync(join(root, 'regression/orders/criteria/CHECKOUT.yaml'), CHECKOUT_YAML);
  }
  return root;
}

function buildValidReport(
  service = 'orders',
  yamlText = CHECKOUT_YAML,
  tests: Array<{ title: string; file: string | null; outcome: 'passed' | 'failed' | 'skipped' }> = [
    { title: '[CHECKOUT-AC1] paying a cart creates an order', file: 'checkout.spec.ts', outcome: 'passed' },
  ],
): CriteriaDocument {
  const parsed = parseStory(yamlText, 'criteria/CHECKOUT.yaml');
  assert.deepEqual(parsed.problems, []);
  const judged = judgeCriteria([parsed.story!], tests, `regression/${service}`);
  return {
    schema: CRITERIA_SCHEMA,
    service,
    commit: 'a'.repeat(40),
    startedAt: '2026-12-06T08:00:00.000Z',
    summary: judged.summary,
    stories: judged.stories,
    unknown: judged.unknown,
  };
}

function writeReport(root: string, content: string): string {
  const dir = join(root, 'reports', 'coverage');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'criteria.json');
  writeFileSync(file, content);
  return file;
}

/** Writes criteria.json and the verdict.json that binds it, as a gate run of `service` does. */
function writeBoundReport(root: string, content: string, service = 'orders'): void {
  writeReport(root, content);
  const sha256 = createHash('sha256').update(content).digest('hex');
  writeFileSync(
    join(root, 'reports/verdict.json'),
    JSON.stringify({ schema: 'vgate.verdict/1', service, criteria: { sha256 } }),
  );
}

describe('vgate criteria check', () => {
  it('exits 0 on valid criteria files and 1 on invalid files or stray files', () => {
    const root = makeProject();
    const ok = criteriaCheck(readProject(root), 'orders');
    assert.equal(ok.exitCode, EXIT.ok);
    assert.equal(ok.ok, true);
    assert.match(ok.summary, /1 story, 2 criteria/);

    writeFileSync(
      join(root, 'regression/orders/criteria/BROKEN.yaml'),
      'story: WRONG\ntitle: broken\ncriteria:\n  - id: BROKEN-AC1\n    status: accepted\n    given: g\n    when: w\n',
    );
    writeFileSync(join(root, 'regression/orders/criteria/notes.txt'), 'stray');
    const bad = criteriaCheck(readProject(root), 'orders');
    assert.equal(bad.exitCode, EXIT.failed);
    assert.equal(bad.ok, false);
    const problems = (bad.data as { problems: string[] }).problems.join('\n');
    assert.match(problems, /story must be BROKEN/);
    assert.match(problems, /then is required/);
    assert.match(problems, /only <STORY>\.yaml files/);
  });
});

describe('vgate criteria list', () => {
  it('lists criteria with status, filters by --status, and attaches state from a valid matching criteria.json', () => {
    const root = makeProject();
    const doc = buildValidReport('orders');
    writeReport(root, JSON.stringify(doc, null, 2));
    // Unbound (no verdict.json): never shows a state.
    const unbound = criteriaList(readProject(root), { service: 'orders' }).data as { report: { status: string } };
    assert.equal(unbound.report.status, 'stale');
    writeBoundReport(root, JSON.stringify(doc, null, 2));

    const all = criteriaList(readProject(root), { service: 'orders' });
    assert.equal(all.exitCode, EXIT.ok);
    const data = all.data as {
      report: { status: string };
      stories: Array<{ criteria: Array<{ id: string; status: string; state: string | null }> }>;
    };
    assert.equal(data.report.status, 'valid');
    assert.deepEqual(
      data.stories[0].criteria.map((c) => [c.id, c.status, c.state]),
      [
        ['CHECKOUT-AC1', 'accepted', 'passed'],
        ['CHECKOUT-AC2', 'draft', 'draft'],
      ],
    );

    const onlyDraft = criteriaList(readProject(root), { service: 'orders', status: 'draft' });
    const draftIds = (
      onlyDraft.data as { stories: Array<{ criteria: Array<{ id: string }> }> }
    ).stories[0].criteria.map((c) => c.id);
    assert.deepEqual(draftIds, ['CHECKOUT-AC2']);

    assert.throws(() => criteriaList(readProject(root), { service: 'orders', status: 'bogus' }), UsageError);
  });

  it('never shows state from forged, wrong-service, edited-on-disk, or verdict-mismatched criteria.json', () => {
    // 1. Forged criteria.json (claims passed with skipped test).
    const root1 = makeProject();
    const forged = buildValidReport('orders');
    forged.stories[0].criteria[0].tests[0].outcome = 'skipped';
    writeReport(root1, JSON.stringify(forged));
    const res1 = criteriaList(readProject(root1), { service: 'orders' });
    assert.equal(res1.exitCode, EXIT.ok);
    const d1 = res1.data as {
      report: { status: string };
      stories: Array<{ criteria: Array<{ state: string | null }> }>;
    };
    assert.equal(d1.report.status, 'invalid');
    assert.ok(d1.stories[0].criteria.every((c) => c.state === null));

    // 2. Wrong service (payments report when listing orders).
    const root2 = makeProject();
    writeReport(root2, JSON.stringify(buildValidReport('payments')));
    const res2 = criteriaList(readProject(root2), { service: 'orders' });
    const d2 = res2.data as {
      report: { status: string };
      stories: Array<{ criteria: Array<{ state: string | null }> }>;
    };
    assert.equal(d2.report.status, 'other-service');
    assert.ok(d2.stories[0].criteria.every((c) => c.state === null));

    // 3. Stale: criteria YAML changed on disk after criteria.json was generated.
    const root3 = makeProject();
    writeReport(root3, JSON.stringify(buildValidReport('orders')));
    writeFileSync(
      join(root3, 'regression/orders/criteria/CHECKOUT.yaml'),
      CHECKOUT_YAML.replace('status paid', 'status paid and email sent'),
    );
    const res3 = criteriaList(readProject(root3), { service: 'orders' });
    const d3 = res3.data as {
      report: { status: string };
      stories: Array<{ criteria: Array<{ state: string | null }> }>;
    };
    assert.equal(d3.report.status, 'stale');
    assert.ok(d3.stories[0].criteria.every((c) => c.state === null));

    // 4. Stale: verdict.json binds a different SHA-256 for criteria.json.
    const root4 = makeProject();
    const reportBytes = JSON.stringify(buildValidReport('orders'));
    writeReport(root4, reportBytes);
    writeFileSync(
      join(root4, 'reports/verdict.json'),
      JSON.stringify({
        schema: 'vgate.verdict/1',
        service: 'orders',
        criteria: { sha256: '0'.repeat(64) },
      }),
    );
    const res4 = criteriaList(readProject(root4), { service: 'orders' });
    const d4 = res4.data as {
      report: { status: string };
      stories: Array<{ criteria: Array<{ state: string | null }> }>;
    };
    assert.equal(d4.report.status, 'stale');
    assert.ok(d4.stories[0].criteria.every((c) => c.state === null));
  });

  it('fails closed (exit 1) when criteria YAML files have errors', () => {
    const root = makeProject();
    writeFileSync(join(root, 'regression/orders/criteria/CHECKOUT.yaml'), 'story: [');
    const res = criteriaList(readProject(root), { service: 'orders' });
    assert.equal(res.exitCode, EXIT.failed);
    assert.equal(res.ok, false);
  });
});

describe('vgate criteria report', () => {
  it('exits 3 when criteria.json is missing, invalid, for another service, or mismatched with verdict.json', () => {
    const root = makeProject();
    assert.equal(criteriaReport(readProject(root), { service: 'orders' }).exitCode, EXIT.notReady);

    writeReport(root, '{not json');
    assert.equal(criteriaReport(readProject(root), { service: 'orders' }).exitCode, EXIT.notReady);

    const forged = buildValidReport('orders');
    forged.stories[0].criteria[0].tests = [];
    writeReport(root, JSON.stringify(forged));
    assert.equal(criteriaReport(readProject(root), { service: 'orders' }).exitCode, EXIT.notReady);

    writeReport(root, JSON.stringify(buildValidReport('payments')));
    assert.equal(criteriaReport(readProject(root), { service: 'orders' }).exitCode, EXIT.notReady);

    const goodBytes = JSON.stringify(buildValidReport('orders'));
    writeReport(root, goodBytes);
    // A valid criteria.json no verdict.json binds is not reported.
    assert.equal(criteriaReport(readProject(root), { service: 'orders' }).exitCode, EXIT.notReady);
    writeFileSync(
      join(root, 'reports/verdict.json'),
      JSON.stringify({ schema: 'vgate.verdict/1', service: 'orders', criteria: { sha256: 'f'.repeat(64) } }),
    );
    assert.equal(criteriaReport(readProject(root), { service: 'orders' }).exitCode, EXIT.notReady);

    // Matching sha256 succeeds.
    const realSha = createHash('sha256').update(goodBytes).digest('hex');
    writeFileSync(
      join(root, 'reports/verdict.json'),
      JSON.stringify({ schema: 'vgate.verdict/1', service: 'orders', criteria: { sha256: realSha } }),
    );
    assert.equal(criteriaReport(readProject(root), { service: 'orders' }).exitCode, EXIT.ok);
    assert.throws(() => criteriaReport(readProject(root), { service: 'orders', format: 'xml' }), UsageError);
  });

  it('renders md, json, and formula-injection-safe csv reports', () => {
    const root = makeProject();
    const hostileYaml = `story: CHECKOUT
title: "=IMPORTXML('http://evil.example','//a')"
ticket: "+1+1"
criteria:
  - id: CHECKOUT-AC1
    status: accepted
    given: "@SUM(1,2)"
    when: "-2+3"
    then: "=HYPERLINK(\\"http://evil.example\\",\\"click\\")"
  - id: CHECKOUT-AC2
    status: accepted
    verifiedBy: manual
    reason: "\\t=cmd"
    given: "normal"
    when: "action"
    then: "result"
`;
    const doc = buildValidReport('orders', hostileYaml, [
      { title: '[CHECKOUT-AC1] pays', file: 'checkout.spec.ts', outcome: 'passed' },
    ]);
    // parseStory trims YAML values; set a leading tab directly on the validated document to exercise tab neutralisation.
    doc.stories[0].criteria[1].reason = '\t=cmd';
    writeBoundReport(root, JSON.stringify(doc, null, 2));

    const md = criteriaReport(readProject(root), { service: 'orders', format: 'md' });
    assert.equal(md.exitCode, EXIT.ok);
    assert.match((md.data as { report: string }).report, /\| CHECKOUT-AC1 \| CHECKOUT \| accepted \| passed \|/);

    const json = criteriaReport(readProject(root), { service: 'orders', format: 'json' });
    assert.equal(json.exitCode, EXIT.ok);
    const parsedJson = JSON.parse((json.data as { report: string }).report) as CriteriaDocument;
    assert.equal(parsedJson.schema, CRITERIA_SCHEMA);

    const csv = criteriaReport(readProject(root), { service: 'orders', format: 'csv' });
    assert.equal(csv.exitCode, EXIT.ok);
    const csvText = (csv.data as { report: string }).report;
    // Every formula-triggering cell starts with a leading single quote (inside quotes when needed).
    assert.ok(csvText.includes("'=IMPORTXML("), 'expected leading quote on = title');
    assert.ok(csvText.includes("'+1+1"), 'expected leading quote on + ticket');
    assert.ok(csvText.includes("'@SUM(1,2)"), 'expected leading quote on @ given');
    assert.ok(csvText.includes("'-2+3"), 'expected leading quote on - when');
    assert.ok(csvText.includes("'=HYPERLINK("), 'expected leading quote on = then');
    assert.ok(csvText.includes("'\t=cmd"), 'expected leading quote on tab reason');
  });
});

describe('CLI wiring (cli/main.ts)', () => {
  it('routes vgate criteria check/list/report with proper exit codes and --json envelope', () => {
    const root = makeProject();
    const run = (args: string[]) =>
      spawnSync(TSX_BIN, [join(REPO_ROOT, 'cli/main.ts'), ...args, '--root', root, '--json'], {
        encoding: 'utf8',
      });

    const check = run(['criteria', 'check', '--service', 'orders']);
    assert.equal(check.status, EXIT.ok, check.stderr);
    const checkJson = JSON.parse(check.stdout) as { command: string; ok: boolean; exitCode: number };
    assert.equal(checkJson.command, 'criteria check');
    assert.equal(checkJson.ok, true);

    // No criteria.json -> report exits 3.
    const reportMissing = run(['criteria', 'report', '--service', 'orders']);
    assert.equal(reportMissing.status, EXIT.notReady);

    // Bad subcommand -> exits 2.
    const badSub = run(['criteria', 'nope']);
    assert.equal(badSub.status, EXIT.usage);
  });
});
