/** The mock's copy of the acceptance criteria rules (docs/criteria.md) behaves as the contract says. */
import { validateCriteriaDocument } from '../../../../packages/schema/criteria.ts';
import { describe, expect, it } from 'vitest';
import { releasesFixture, STAGES, type ReleaseRecord } from './fixtures.ts';
import { criteriaRule, projectCriteria, releaseCriteriaAnswer, releaseCriteriaFixture, sum } from './criteria.ts';
import { releaseOf } from './releases.ts';

const releases = () => structuredClone(releasesFixture());
const rec = (version: string) => releases().find((r) => r.version === version) as ReleaseRecord;
const data = () => releaseCriteriaFixture(releases());

describe('project criteria', () => {
  it('has a failing, an untested, a manual and a draft criterion, and totals that add up', () => {
    const answer = projectCriteria('main');
    expect(answer.services.map((s) => s.service)).toEqual(['orders', 'payments', 'storefront']);
    expect(answer.totals).toEqual({ accepted: 6, passed: 2, failed: 1, untested: 1, manual: 2, draft: 1, retired: 1 });
    expect(answer.totals).toEqual(sum(answer.services));
    expect(answer.services[2]).toMatchObject({ stories: [], summary: { accepted: 0 } });
  });

  it('has no services on a branch without a gate run, and filters by service', () => {
    expect(projectCriteria('develop').services).toEqual([]);
    expect(projectCriteria('main', 'payments').services.map((s) => s.service)).toEqual(['payments']);
  });

  it('is a valid criteria document per service, as the CLI would have written it', () => {
    for (const svc of projectCriteria('main').services.filter((s) => s.stories.length > 0)) {
      const doc = {
        schema: 'vgate.criteria/1',
        service: svc.service,
        commit: svc.commitSha?.padEnd(40, '0') ?? null,
        startedAt: svc.at,
        summary: svc.summary,
        stories: svc.stories.map((s) => ({ ...s, file: s.file ?? '', ticket: s.ticket ?? null, url: s.url ?? null })),
        unknown: svc.unknown,
      };
      // the hostile ticket link is on purpose: everything else must validate
      expect(validateCriteriaDocument(doc).filter((p) => !p.includes('.url'))).toEqual([]);
    }
  });
});

describe('the requireCriteria rule', () => {
  const builds = rec('1.4.0').builds;
  const at = (version: string, stage: string) => data()[version]?.[stage];

  it('is met when every accepted criterion is passed, or manual with approved evidence', () => {
    expect(criteriaRule('sit', builds, at('1.4.0', 'sit'))).toEqual({ blocked: [], waiting: [] });
  });

  it('waits for a manual criterion whose evidence nobody else approved', () => {
    expect(criteriaRule('uat', builds, at('1.4.0', 'uat'))).toEqual({
      blocked: [],
      waiting: ['payments PAYMENT-AC2 (manual) has no approved manual evidence at uat'],
    });
  });

  it('blocks on a failed criterion and waits on an untested one', () => {
    const rule = criteriaRule('sit', rec('1.4.2').builds, at('1.4.2', 'sit'));
    expect(rule.blocked).toEqual(['orders REFUND-AC1 failed at sit']);
    expect(rule.waiting).toEqual([
      'orders CHECKOUT-AC2 (manual) has no approved manual evidence at sit',
      'orders CHECKOUT-AC3 is untested at sit',
    ]);
  });

  it('never counts a missing gate run, missing criteria or a digest that is not the release one as met', () => {
    expect(criteriaRule('sit', builds, undefined).waiting).toHaveLength(2);
    const records = structuredClone(at('1.4.0', 'sit')) ?? {};
    const orders = records.orders;
    if (orders) orders.stories = [];
    expect(criteriaRule('sit', builds, records).waiting).toEqual([
      'orders gate run at sit has no acceptance criteria document',
    ]);
    const other = structuredClone(at('1.4.0', 'sit')) ?? {};
    if (other.payments) other.payments.digest = `sha256:${'0'.repeat(64)}`;
    expect(criteriaRule('sit', builds, other).waiting).toEqual([
      `payments has no gate run of the release commit on ${builds[1]?.digest} at sit`,
    ]);
    // A gate run of another commit on the release's own digest is not evidence for the release either.
    const sameDigest = at('1.4.0', 'sit') ?? {};
    expect(criteriaRule('sit', builds, sameDigest, rec('1.4.0').commitSha)).toEqual({ blocked: [], waiting: [] });
    expect(criteriaRule('sit', builds, sameDigest, 'f'.repeat(40)).waiting).toEqual(
      builds.map((b) => `${b.service} has no gate run of the release commit on ${b.digest} at sit`),
    );
  });

  it('only matters to the ladder when the stage requires it, and then it holds the next stage back', () => {
    const r = rec('1.4.2');
    const crit = data()['1.4.2'];
    expect(releaseOf(r, STAGES, crit).ladder[1]?.state).toBe('eligible');
    const strict = STAGES.map((s) => (s.name === 'sit' ? { ...s, requireCriteria: true } : s));
    const uat = releaseOf(r, strict, crit).ladder[1];
    expect(uat?.state).toBe('blocked');
    expect(uat?.reasons.join('\n')).toContain('orders REFUND-AC1 failed at sit');
    // a release with no criteria evidence at all waits instead of passing
    const bare = releaseOf(rec('1.5.0-rc2'), strict, {}).ladder[1];
    expect(bare?.state).toBe('waiting');
  });
});

describe('release criteria answer', () => {
  const r = rec('1.4.0');
  const ladder = releaseOf(r, STAGES, data()['1.4.0']).ladder;

  it('covers every stage reached, with `met` per the rule whether or not the stage requires it', () => {
    const answer = releaseCriteriaAnswer(r, STAGES, ladder, data());
    expect(answer.stages.map((s) => [s.stage, s.required, s.met])).toEqual([
      ['sit', false, true],
      ['uat', false, false],
    ]);
    expect(answer.stages[1]?.reasons).toEqual(['payments PAYMENT-AC2 (manual) has no approved manual evidence at uat']);
  });

  it('lists a service without a gate run as having none, never as having no criteria to prove', () => {
    const none = rec('1.5.0-rc2');
    const l = releaseOf(none, STAGES, {}).ladder;
    const answer = releaseCriteriaAnswer(none, STAGES, l, {});
    expect(answer.stages).toHaveLength(1);
    expect(answer.stages[0]?.met).toBe(false);
    expect(answer.stages[0]?.services.every((s) => s.runId === null && s.stories.length === 0)).toBe(true);
  });

  it('answers one stage when asked', () => {
    expect(releaseCriteriaAnswer(r, STAGES, ladder, data(), 'uat').stages.map((s) => s.stage)).toEqual(['uat']);
  });
});

describe('the reasons are the server’s own words (apps/server/src/criteria.ts evaluateStageCriteria)', () => {
  it('words a missing gate run, a missing document, an untested, a failed and a manual criterion as the server does', () => {
    const r = rec('1.4.2');
    const answer = releaseCriteriaAnswer(r, STAGES, releaseOf(r, STAGES, data()['1.4.2']).ladder, data());
    expect(answer.stages[0]?.reasons).toEqual([
      'orders REFUND-AC1 failed at sit',
      'orders CHECKOUT-AC2 (manual) has no approved manual evidence at sit',
      'orders CHECKOUT-AC3 is untested at sit',
    ]);
    const none = rec('1.5.0-rc2');
    const bare = releaseCriteriaAnswer(none, STAGES, releaseOf(none, STAGES, {}).ladder, {});
    expect(bare.stages[0]?.reasons).toEqual(
      none.builds.map((b) => `${b.service} has no gate run of the release commit on ${b.digest} at sit`),
    );
  });
});
