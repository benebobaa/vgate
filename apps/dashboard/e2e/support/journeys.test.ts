/** The mock's copy of the journey rules (docs/journeys.md) behaves as the contract says. */
import { describe, expect, it } from 'vitest';
import { validateJourneyBlock } from '../../../../packages/schema/journey.ts';
import { releasesFixture, STAGES, type ReleaseRecord } from './fixtures.ts';
import {
  countingRun,
  journeyRule,
  journeyRunsFixture,
  projectJourneys,
  releaseJourneyFixture,
  releaseJourneysAnswer,
} from './journeys.ts';
import { checkPromotion, releaseOf } from './releases.ts';

const releases = () => structuredClone(releasesFixture());
const rec = (version: string) => releases().find((r) => r.version === version) as ReleaseRecord;
const data = () => releaseJourneyFixture(releases());
const stages = (...required: string[][]) => STAGES.map((s, i) => ({ ...s, requireJourneys: required[i] ?? [] }));

describe('project journeys', () => {
  it('lists the newest run of each journey on a branch, by name, and filters by journey', () => {
    const runs = journeyRunsFixture();
    expect(projectJourneys(runs, 'main').journeys.map((j) => j.journey)).toEqual(['checkout', 'loyalty', 'refund']);
    expect(projectJourneys(runs, 'main', 'refund').journeys.map((j) => j.journey)).toEqual(['refund']);
    expect(projectJourneys(runs, 'develop')).toEqual({ branch: 'develop', journeys: [] });
  });

  it('is made of valid journey blocks: the blocks the CLI would have signed', () => {
    for (const runs of Object.values(journeyRunsFixture()))
      for (const r of runs)
        expect(
          validateJourneyBlock({
            name: r.journey,
            env: r.env,
            sealed: r.sealed,
            members: r.members,
            edges: r.edges,
            notRun: r.notRun,
          }),
          r.journey,
        ).toEqual([]);
    for (const byStage of Object.values(data()))
      for (const runs of Object.values(byStage))
        for (const r of runs)
          expect(
            validateJourneyBlock({
              name: r.journey,
              env: r.env,
              sealed: r.sealed,
              members: r.members,
              edges: r.edges,
              notRun: r.notRun,
            }),
            r.journey,
          ).toEqual([]);
  });

  it('has a passed, a shared-environment and a failed journey on main, and a failed one has its edge breaking', () => {
    const main = projectJourneys(journeyRunsFixture(), 'main').journeys;
    expect(main.map((j) => [j.journey, j.outcome, j.sealed])).toEqual([
      ['checkout', 'passed', true],
      ['loyalty', 'failed', true],
      ['refund', 'passed', false],
    ]);
    expect(main.find((j) => j.journey === 'refund')?.notRun).toHaveLength(2);
    expect(main.find((j) => j.journey === 'loyalty')?.edges[0]).toMatchObject({ contract: 'breaking', bytes: 0 });
  });
});

describe('the run that counts for a release', () => {
  it('is the newest run of the release commit on the release’s digests', () => {
    const r = rec('1.4.0');
    expect(countingRun(data()['1.4.0']?.sit, 'checkout', r, 'sit').run?.runId).toBeTruthy();
  });

  it('is none, and says so, when there is no run of the release commit', () => {
    expect(countingRun([], 'checkout', rec('1.4.0'), 'sit')).toEqual({
      run: null,
      reasons: ['checkout has no journey run of the release commit at sit'],
    });
    const other = { ...rec('1.4.0'), commitSha: 'f'.repeat(40) };
    expect(countingRun(data()['1.4.0']?.sit, 'checkout', other, 'sit').run).toBeNull();
  });

  it('is none when a member is on another digest than the release’s, or has no digest', () => {
    const moved = countingRun(data()['1.4.2']?.sit, 'checkout', rec('1.4.2'), 'sit');
    expect(moved.run).toBeNull();
    expect(moved.reasons[0]).toContain('member payments is on sha256:');
    const partial = countingRun(data()['1.5.0-rc2']?.sit, 'checkout', rec('1.5.0-rc2'), 'sit');
    expect(partial.run).toBeNull();
    expect(partial.reasons[0]).toContain('member fraud has no digest');
  });
});

describe('the requireJourneys rule', () => {
  it('is met when each required journey has a counting run that passed', () => {
    expect(journeyRule('sit', ['checkout'], rec('1.4.0'), data()['1.4.0']?.sit)).toEqual({ blocked: [], waiting: [] });
  });

  it('is met when nothing is required, whatever ran', () => {
    expect(journeyRule('sit', [], rec('1.4.1'), data()['1.4.1']?.sit)).toEqual({ blocked: [], waiting: [] });
  });

  it('blocks on a failed journey and waits on missing evidence', () => {
    expect(journeyRule('sit', ['checkout'], rec('1.4.1'), data()['1.4.1']?.sit)).toEqual({
      blocked: ['checkout failed at sit'],
      waiting: [],
    });
    expect(journeyRule('sit', ['checkout'], rec('1.5.0-rc1'), undefined).waiting).toEqual([
      'checkout has no journey run of the release commit at sit',
    ]);
    expect(journeyRule('sit', ['checkout'], rec('1.4.2'), data()['1.4.2']?.sit).waiting).toHaveLength(1);
  });

  it('waits for a run that counts but is partial, or whose verdict needs a person', () => {
    const r = rec('1.4.0');
    const runs = (patch: object) => (data()['1.4.0']?.sit ?? []).map((x) => ({ ...x, ...patch }));
    expect(journeyRule('sit', ['checkout'], r, runs({ partial: true })).waiting).toEqual([
      'checkout run at sit is partial',
    ]);
    expect(journeyRule('sit', ['checkout'], r, runs({ outcome: 'attention', verdict: 'review' })).waiting).toEqual([
      'checkout has no passing verdict at sit',
    ]);
  });
});

describe('a release’s journeys answer', () => {
  const answer = (version: string, required: string[][], only?: string) => {
    const r = rec(version);
    const ladder = releaseOf(r, stages(...required), undefined, data()[version]).ladder;
    return releaseJourneysAnswer(r, stages(...required), ladder, data(), only);
  };

  it('lists every stage the release reached, with the journeys that ran there though none is required', () => {
    const a = answer('1.4.0', []);
    expect(a.stages.map((s) => [s.stage, s.required, s.met])).toEqual([
      ['sit', [], true],
      ['uat', [], true],
    ]);
    expect(a.stages[0]?.journeys.map((j) => [j.journey, j.required, j.run !== null])).toEqual([
      ['checkout', false, true],
    ]);
  });

  it('marks the required journeys, and says why a stage is not met', () => {
    const a = answer('1.4.2', [['checkout', 'refund']], 'sit');
    expect(a.stages).toHaveLength(1);
    const sit = a.stages[0]!;
    expect(sit.met).toBe(false);
    expect(sit.journeys.map((j) => [j.journey, j.required, j.run])).toEqual([
      ['checkout', true, null],
      ['refund', true, null],
    ]);
    expect(sit.reasons).toHaveLength(2);
    expect(sit.reasons[1]).toBe('refund has no journey run of the release commit at sit');
  });

  it('answers a stage the release has not reached when asked for it by name', () => {
    expect(answer('1.4.2', [], 'production').stages.map((s) => s.stage)).toEqual(['production']);
  });
});

describe('the ladder with requireJourneys', () => {
  it('holds a release back at the next stage: blocked by a failed journey, waiting without evidence', () => {
    const blocked = releaseOf(rec('1.4.1'), stages(['checkout']), undefined, data()['1.4.1']).ladder[1];
    expect(blocked?.state).toBe('blocked');
    expect(blocked?.reasons).toContain('checkout failed at sit');
    // 1.4.0 is on uat; with no journey run at uat, production waits for it.
    const waiting = releaseOf(rec('1.4.0'), stages([], ['checkout']), undefined, undefined).ladder[2];
    expect(waiting?.state).toBe('waiting');
    expect(waiting?.reasons).toContain('checkout has no journey run of the release commit at uat');
  });

  it('lets a release with a passing journey through, and refuses a promotion without one', () => {
    expect(releaseOf(rec('1.4.2'), stages([]), undefined, data()['1.4.2']).ladder[1]?.state).toBe('eligible');
    const refused = checkPromotion(rec('1.4.2'), stages(['checkout']), 'uat', undefined, data()['1.4.2']);
    expect(refused.kind).toBe('refused');
    const ok = checkPromotion(rec('1.4.2'), stages([]), 'uat', undefined, data()['1.4.2']);
    expect(ok.kind).toBe('ok');
  });
});
