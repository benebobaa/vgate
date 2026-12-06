/**
 * Guard rule `criteria-changed` (cli/criteria-guard.ts, cli/guard.ts, docs/criteria.md): tests every row of the
 * guard table plus tests-weakened removal of criterion tags and end-to-end git guard execution.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { criteriaRule, guard, testsRule, type GuardReport, type RuleOutcome } from './guard.ts';
import { EXIT } from './output.ts';

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const details = (o: RuleOutcome) => o.findings.map((f) => f.detail);
const infos = (o: RuleOutcome) => o.info.map((f) => f.detail);

const FILE = 'services/orders/criteria/CHECKOUT.yaml';
const OTHER = 'services/orders/criteria/REFUND.yaml';

function story(criteria: Array<Record<string, unknown>>, meta: Record<string, unknown> = {}): string {
  return stringify({
    story: 'CHECKOUT',
    title: 'Customers can pay for their cart',
    ticket: 'SHOP-412',
    url: 'https://tracker.example/browse/SHOP-412',
    ...meta,
    criteria,
  });
}

const AC1_ACCEPTED = {
  id: 'CHECKOUT-AC1',
  status: 'accepted',
  priority: 'high',
  given: 'a signed-in customer with 2 items in the cart',
  when: 'the customer pays with a valid card',
  then: 'an order is created with status paid',
};

const AC2_MANUAL = {
  id: 'CHECKOUT-AC2',
  status: 'accepted',
  verifiedBy: 'manual',
  reason: 'needs a physical 3DS device',
  given: 'a card asking for 3DS',
  when: 'the customer approves',
  then: 'the order is paid',
};

const AC3_DRAFT = {
  id: 'CHECKOUT-AC3',
  status: 'draft',
  given: 'an empty cart',
  when: 'the customer clicks pay',
  then: 'checkout refuses with an error',
};

const AC4_RETIRED = {
  id: 'CHECKOUT-AC4',
  status: 'retired',
  given: 'a paper coupon',
  when: 'submitted',
  then: 'discount applies',
};

const map = (entries: Array<[string, string]>) => new Map<string, string>(entries);

describe('criteriaRule (criteria-changed)', () => {
  it('allows draft-only changes as info: new draft file, new draft, edited draft, deleted draft', () => {
    // New file holding only drafts
    const newDraftFile = criteriaRule(map([]), map([[FILE, story([AC3_DRAFT])]]));
    assert.deepEqual(newDraftFile.findings, []);
    assert.ok(infos(newDraftFile).some((d) => /new criteria file.*1 draft/.test(d)));

    // New draft criterion in existing file
    const addedDraft = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED])]]),
      map([[FILE, story([AC1_ACCEPTED, AC3_DRAFT])]]),
    );
    assert.deepEqual(addedDraft.findings, []);
    assert.ok(infos(addedDraft).some((d) => d.includes('CHECKOUT-AC3')));

    // Draft text edited
    const editedDraft = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED, AC3_DRAFT])]]),
      map([[FILE, story([AC1_ACCEPTED, { ...AC3_DRAFT, then: 'shows empty cart message' }])]]),
    );
    assert.deepEqual(editedDraft.findings, []);
    assert.ok(infos(editedDraft).some((d) => /draft criterion CHECKOUT-AC3 updated/.test(d)));

    // Draft deleted
    const deletedDraft = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED, AC3_DRAFT])]]),
      map([[FILE, story([AC1_ACCEPTED])]]),
    );
    assert.deepEqual(deletedDraft.findings, []);
    assert.ok(infos(deletedDraft).some((d) => /draft criterion CHECKOUT-AC3 deleted/.test(d)));

    // File holding only drafts deleted
    const deletedDraftFile = criteriaRule(map([[FILE, story([AC3_DRAFT])]]), map([]));
    assert.deepEqual(deletedDraftFile.findings, []);
    assert.ok(infos(deletedDraftFile).some((d) => /draft criterion CHECKOUT-AC3 deleted/.test(d)));
  });

  it('allows metadata changes (title, ticket, url, priority) and whitespace-only trim changes as info/no-op', () => {
    const metaChanged = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED])]]),
      map([
        [
          FILE,
          story([{ ...AC1_ACCEPTED, priority: 'low', given: `  ${AC1_ACCEPTED.given}  ` }], {
            title: 'Checkout payment flow',
            ticket: 'SHOP-999',
            url: 'https://tracker.example/browse/SHOP-999',
          }),
        ],
      ]),
    );
    assert.deepEqual(metaChanged.findings, []);
    assert.ok(infos(metaChanged).some((d) => d.includes('title changed')));
    assert.ok(infos(metaChanged).some((d) => d.includes('ticket changed')));
    assert.ok(infos(metaChanged).some((d) => d.includes('url changed')));
    assert.ok(infos(metaChanged).some((d) => d.includes('priority changed')));
  });

  it('flags a new accepted criterion (new file or existing file) and accepting a draft', () => {
    const newAcceptedFile = criteriaRule(map([]), map([[FILE, story([AC1_ACCEPTED])]]));
    assert.equal(newAcceptedFile.findings.length, 1);
    assert.equal(newAcceptedFile.findings[0].rule, 'criteria-changed');
    assert.match(newAcceptedFile.findings[0].detail, /CHECKOUT-AC1 added as accepted/);

    const acceptedDraft = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED, AC3_DRAFT])]]),
      map([[FILE, story([AC1_ACCEPTED, { ...AC3_DRAFT, status: 'accepted' }])]]),
    );
    assert.equal(acceptedDraft.findings.length, 1);
    assert.match(acceptedDraft.findings[0].detail, /CHECKOUT-AC3 became accepted \(was draft\)/);
  });

  it('flags reworded given/when/then on an accepted criterion with truncated old -> new text', () => {
    const longOld = 'a '.repeat(60).trim();
    const longNew = 'b '.repeat(60).trim();
    const reworded = criteriaRule(
      map([[FILE, story([{ ...AC1_ACCEPTED, given: longOld }])]]),
      map([
        [
          FILE,
          story([
            {
              ...AC1_ACCEPTED,
              given: longNew,
              when: 'the customer taps pay now',
              then: 'the cart is cleared',
            },
          ]),
        ],
      ]),
    );
    assert.equal(reworded.findings.length, 3);
    assert.match(details(reworded)[0], /CHECKOUT-AC1 given changed: ".*…" -> ".*…"/);
    assert.match(
      details(reworded)[1],
      /CHECKOUT-AC1 when changed: "the customer pays with a valid card" -> "the customer taps pay now"/,
    );
    assert.match(
      details(reworded)[2],
      /CHECKOUT-AC1 then changed: "an order is created with status paid" -> "the cart is cleared"/,
    );
  });

  it('flags verifiedBy flip (auto <-> manual) and gaining or changing a reason', () => {
    const toManual = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED])]]),
      map([[FILE, story([{ ...AC1_ACCEPTED, verifiedBy: 'manual', reason: 'needs device' }])]]),
    );
    assert.equal(toManual.findings.length, 1);
    assert.match(toManual.findings[0].detail, /CHECKOUT-AC1 verifiedBy changed: auto -> manual/);

    const toAuto = criteriaRule(
      map([[FILE, story([AC2_MANUAL])]]),
      map([[FILE, story([{ ...AC2_MANUAL, verifiedBy: 'auto', reason: undefined }])]]),
    );
    assert.equal(toAuto.findings.length, 1);
    assert.match(toAuto.findings[0].detail, /CHECKOUT-AC2 verifiedBy changed: manual -> auto/);

    const gainedReason = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED])]]),
      map([[FILE, story([{ ...AC1_ACCEPTED, reason: 'some note' }])]]),
    );
    assert.equal(gainedReason.findings.length, 1);
    assert.match(gainedReason.findings[0].detail, /CHECKOUT-AC1 gained reason/);

    const changedReason = criteriaRule(
      map([[FILE, story([AC2_MANUAL])]]),
      map([[FILE, story([{ ...AC2_MANUAL, reason: 'too slow to run' }])]]),
    );
    assert.equal(changedReason.findings.length, 1);
    assert.match(changedReason.findings[0].detail, /CHECKOUT-AC2 reason changed/);
  });

  it('flags demoting, retiring, or deleting an accepted criterion, deleting a retired criterion, and deleting a file with accepted criteria', () => {
    const toDraft = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED])]]),
      map([[FILE, story([{ ...AC1_ACCEPTED, status: 'draft' }])]]),
    );
    assert.deepEqual(details(toDraft), ['criterion CHECKOUT-AC1 status changed: accepted -> draft']);

    const toRetired = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED])]]),
      map([[FILE, story([{ ...AC1_ACCEPTED, status: 'retired' }])]]),
    );
    assert.deepEqual(details(toRetired), ['criterion CHECKOUT-AC1 status changed: accepted -> retired']);

    const deletedOne = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED, AC2_MANUAL])]]),
      map([[FILE, story([AC2_MANUAL])]]),
    );
    assert.deepEqual(details(deletedOne), ['criterion CHECKOUT-AC1 deleted']);

    const deletedRetired = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED, AC4_RETIRED])]]),
      map([[FILE, story([AC1_ACCEPTED])]]),
    );
    assert.equal(deletedRetired.findings.length, 1);
    assert.match(deletedRetired.findings[0].detail, /retired criterion CHECKOUT-AC4 deleted/);

    // Deleting a file whose base held 2 accepted criteria and 1 draft -> 1 finding per accepted criterion, info for draft
    const deletedFile = criteriaRule(map([[FILE, story([AC1_ACCEPTED, AC2_MANUAL, AC3_DRAFT])]]), map([]));
    assert.deepEqual(details(deletedFile), [
      'criterion CHECKOUT-AC1 deleted (file deleted)',
      'criterion CHECKOUT-AC2 deleted (file deleted)',
    ]);
    assert.deepEqual(infos(deletedFile), ['draft criterion CHECKOUT-AC3 deleted (file deleted)']);
  });

  it('flags head files that fail parseStory or validation, and cross-file duplicate ids', () => {
    // Unparseable head with accepted criteria at base
    const brokenYaml = criteriaRule(map([[FILE, story([AC1_ACCEPTED, AC2_MANUAL])]]), map([[FILE, 'story: [']]));
    assert.ok(brokenYaml.findings.some((f) => /not valid YAML/.test(f.detail)));
    assert.ok(brokenYaml.findings.some((f) => /CHECKOUT-AC1 cannot be verified/.test(f.detail)));
    assert.ok(brokenYaml.findings.some((f) => /CHECKOUT-AC2 cannot be verified/.test(f.detail)));

    // Validation problem in head (manual without reason, unknown field)
    const invalidHead = criteriaRule(
      map([[FILE, story([AC1_ACCEPTED])]]),
      map([
        [
          FILE,
          story([
            { ...AC1_ACCEPTED, extraField: true },
            { id: 'CHECKOUT-AC2', status: 'draft', verifiedBy: 'manual', given: 'g', when: 'w', then: 't' },
          ]),
        ],
      ]),
    );
    assert.ok(invalidHead.findings.some((f) => /unknown field extraField/.test(f.detail)));
    assert.ok(invalidHead.findings.some((f) => /needs a reason/.test(f.detail)));

    // Cross-file duplicate id in head
    const dupHead = criteriaRule(
      map([]),
      map([
        [FILE, story([AC3_DRAFT])],
        [OTHER, story([{ ...AC3_DRAFT, id: 'CHECKOUT-AC3' }], { story: 'REFUND' })],
      ]),
    );
    assert.ok(dupHead.findings.some((f) => /CHECKOUT-AC3 is also declared in/.test(f.detail)));
  });

  it('tests-weakened catches a removed [CHECKOUT-AC1] or [SHOP-412-AC1] criterion tag', () => {
    const baseTests = map([
      [
        'services/orders/tests/checkout.spec.ts',
        `test('[CHECKOUT-AC1] [SHOP-412-AC1] pays for a cart', () => { expect(1).toBe(1); });\n`,
      ],
    ]);
    const headTests = map([
      ['services/orders/tests/checkout.spec.ts', `test('pays for a cart', () => { expect(1).toBe(1); });\n`],
    ]);
    const outcome = testsRule(baseTests, headTests);
    assert.deepEqual(outcome.findings.map((f) => f.detail).sort(), [
      'scenario CHECKOUT-AC1 no longer in any test source',
      'scenario SHOP-412-AC1 no longer in any test source',
    ]);
  });

  it('runs end-to-end via guard() comparing base git ref with working tree including untracked criteria files', () => {
    const root = mkdtempSync(join(tmpdir(), 'vgate-guard-criteria-'));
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
    write(FILE, story([AC1_ACCEPTED]));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Test');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');

    // Untracked new draft file -> auto (exit 0)
    write(OTHER, story([{ ...AC3_DRAFT, id: 'REFUND-AC1' }], { story: 'REFUND' }));
    const autoRun = guard(root, { service: 'orders', base: 'main' });
    assert.equal(autoRun.exitCode, EXIT.ok, autoRun.summary);
    assert.equal((autoRun.data as GuardReport).decision, 'auto');

    // Untracked file with an accepted criterion -> needs-human (exit 1)
    write(OTHER, story([{ ...AC1_ACCEPTED, id: 'REFUND-AC1' }], { story: 'REFUND' }));
    const humanRun = guard(root, { service: 'orders', base: 'main' });
    assert.equal(humanRun.exitCode, EXIT.failed, humanRun.summary);
    const report = humanRun.data as GuardReport;
    assert.equal(report.decision, 'needs-human');
    assert.ok(report.findings.some((f) => f.rule === 'criteria-changed' && f.file === OTHER));
  });
});
