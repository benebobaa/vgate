/** The mock's copy of the journey rules (docs/journeys.md) behaves as the contract says. */
import { describe, expect, it } from 'vitest';
import { validateJourneyBlock } from '../../../../packages/schema/journey.ts';
import { releasesFixture, STAGES, type ReleaseRecord } from './fixtures.ts';
import type { JourneyRun } from '../../src/api/types.ts';
import {
  candidatesOf,
  countingRun,
  evaluateStageJourneys,
  journeyRule,
  journeyRunsFixture,
  projectJourneys,
  releaseJourneyFixture,
  releaseJourneysAnswer,
  whyNotCounted,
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

  it('is none when a member is on another digest than the release’s, worded as the server words it', () => {
    const r = rec('1.4.2');
    const moved = countingRun(data()['1.4.2']?.sit, 'checkout', r, 'sit');
    expect(moved.run).toBeNull();
    const released = r.builds.find((b) => b.service === 'payments')?.digest;
    expect(moved.reasons).toHaveLength(1);
    expect(moved.reasons[0]).toMatch(
      new RegExp(`^checkout at sit ran payments on sha256:[0-9a-f]{64} not the release's ${released}$`),
    );
  });

  it('is none for a partial run, with the server’s reason naming the members without a digest', () => {
    const partial = countingRun(data()['1.5.0-rc2']?.sit, 'checkout', rec('1.5.0-rc2'), 'sit');
    expect(partial.run).toBeNull();
    expect(partial.reasons).toEqual([
      'checkout at sit is partial: fraud ran without a build digest, and a partial run never counts',
    ]);
  });
});

describe('whyNotCounted, as the server words it', () => {
  const r = rec('1.4.0');
  const clean = (data()['1.4.0']?.sit ?? [])[0] as JourneyRun;
  const member = (name: string, service: string | null, digest: string | null) => ({
    name,
    service,
    image: null,
    digest,
  });

  it('is empty for a run on the release’s digests with a digest on every other member', () => {
    expect(whyNotCounted(clean, 'sit', r.builds)).toEqual([]);
  });

  it('says a partial run without bare members left gate steps out', () => {
    expect(whyNotCounted({ ...clean, partial: true }, 'sit', r.builds)).toEqual([
      'checkout at sit is partial: it left gate steps out, and a partial run never counts',
    ]);
  });

  it('lists every member that is wrong, not the first', () => {
    const orders = r.builds.find((b) => b.service === 'orders')?.digest;
    const run = {
      ...clean,
      members: [
        member('orders', 'orders', null),
        member('payments', 'payments', 'sha256:' + '9'.repeat(64)),
        member('fraud', null, null),
        member('ledger', 'ledger', null),
      ],
    };
    const payments = r.builds.find((b) => b.service === 'payments')?.digest;
    expect(whyNotCounted(run, 'uat', r.builds)).toEqual([
      `checkout at uat ran orders without a build digest, not the release's ${orders}`,
      `checkout at uat ran payments on sha256:${'9'.repeat(64)} not the release's ${payments}`,
      'checkout at uat ran fraud without a build digest',
      // ledger is no build of this release: a digest-less member is named by the generic reason
      'checkout at uat ran ledger without a build digest',
    ]);
  });

  it('does not repeat a bare member as its own reason on a partial run', () => {
    const run = { ...clean, partial: true, members: [member('fraud', null, null)] };
    expect(whyNotCounted(run, 'sit', r.builds)).toEqual([
      'checkout at sit is partial: fraud ran without a build digest, and a partial run never counts',
    ]);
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

  it('waits for a run whose verdict needs a person, or judged nothing, worded as the server words it', () => {
    const r = rec('1.4.0');
    const runs = (patch: object) => (data()['1.4.0']?.sit ?? []).map((x) => ({ ...x, ...patch }));
    expect(journeyRule('sit', ['checkout'], r, runs({ outcome: 'attention', verdict: 'review' })).waiting).toEqual([
      'checkout at sit needs attention (review); it has not passed',
    ]);
    expect(journeyRule('sit', ['checkout'], r, runs({ outcome: 'neutral', verdict: 'skipped' })).waiting).toEqual([
      'checkout at sit judged nothing (skipped); it has not passed',
    ]);
  });

  it('never counts a partial run: it only waits, and a failed partial run does not block', () => {
    const r = rec('1.4.1');
    const failedPartial = (data()['1.4.1']?.sit ?? []).map((x) => ({ ...x, partial: true }));
    const rule = journeyRule('sit', ['checkout'], r, failedPartial);
    expect(rule.blocked).toEqual([]);
    expect(rule.waiting).toHaveLength(1);
    expect(rule.waiting[0]).toContain('checkout at sit is partial');
  });

  it('falls back to an older run that counts when the newest one is partial', () => {
    const r = rec('1.4.0');
    const [older] = data()['1.4.0']?.sit ?? [];
    const newest = {
      ...(older as JourneyRun),
      runId: '9b1e0c00-0000-4000-8000-0000000009aa',
      partial: true,
      at: '2026-11-27T10:00:00.000Z',
    };
    const answer = evaluateStageJourneys('sit', ['checkout'], r.builds, candidatesOf([newest, older as JourneyRun], r));
    expect(answer.met).toBe(true);
    expect(answer.journeys[0]?.run?.runId).toBe(older?.runId);
    expect(answer.journeys[0]?.reasons).toEqual([]);
  });
});

describe('the candidates of a stage', () => {
  it('are the runs of the release commit only, for journeys that are not required too, newest first', () => {
    const r = rec('1.4.0');
    const [base] = data()['1.4.0']?.sit ?? [];
    const run = (journey: string, runId: string, at: string, commitSha = r.commitSha) => ({
      ...(base as JourneyRun),
      journey,
      runId,
      at,
      commitSha,
    });
    const candidates = candidatesOf(
      [
        run('zeta', 'a1', '2026-11-27T08:00:00.000Z'),
        run('zeta', 'a2', '2026-11-27T09:00:00.000Z'),
        run('alpha', 'a3', '2026-11-27T09:00:00.000Z'),
        run('elsewhere', 'a4', '2026-11-27T09:00:00.000Z', 'f'.repeat(40)),
      ],
      r,
    );
    expect([...candidates.keys()].sort()).toEqual(['alpha', 'zeta']);
    expect(candidates.get('zeta')?.map((x) => x.runId)).toEqual(['a2', 'a1']);
  });

  it('keep the required journeys in the stage’s order, then the others sorted', () => {
    const r = rec('1.4.0');
    const [base] = data()['1.4.0']?.sit ?? [];
    const run = (journey: string) => ({ ...(base as JourneyRun), journey, runId: `id-${journey}` });
    const answer = evaluateStageJourneys(
      'sit',
      ['refund', 'checkout'],
      r.builds,
      candidatesOf([run('zeta'), run('checkout'), run('alpha')], r),
    );
    expect(answer.journeys.map((j) => [j.journey, j.required])).toEqual([
      ['refund', true],
      ['checkout', true],
      ['alpha', false],
      ['zeta', false],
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
