/** The mock's copy of the stage ladder rules (docs/stages.md) behaves as the contract says. */
import { describe, expect, it } from 'vitest';
import { releasesFixture, STAGES, type ReleaseRecord } from './fixtures.ts';
import { checkPromotion, releaseOf } from './releases.ts';

const fixture = (version: string): ReleaseRecord =>
  structuredClone(releasesFixture().find((r) => r.version === version) as ReleaseRecord);
const states = (rec: ReleaseRecord) => releaseOf(rec, STAGES).ladder.map((s) => `${s.stage}:${s.state}`);

describe('ladder status of the fixture releases', () => {
  it('has a release in each situation', () => {
    expect(states(fixture('1.3.2'))).toEqual(['sit:promoted', 'uat:promoted', 'production:promoted']);
    expect(states(fixture('1.4.0'))).toEqual(['sit:promoted', 'uat:promoted', 'production:waiting']);
    expect(states(fixture('1.4.1'))).toEqual(['sit:promoted', 'uat:blocked', 'production:not-reached']);
    expect(states(fixture('1.4.2'))).toEqual(['sit:promoted', 'uat:eligible', 'production:not-reached']);
    expect(states(fixture('1.5.0-rc1'))).toEqual(['sit:promoted', 'uat:blocked', 'production:not-reached']);
    expect(states(fixture('1.5.0-rc2'))).toEqual(['sit:promoted', 'uat:waiting', 'production:not-reached']);
  });

  it('is on the first stage from creation, by whoever created it', () => {
    const sit = releaseOf(fixture('1.5.0-rc2'), STAGES).ladder[0];
    expect(sit?.promotedAt).toBe(fixture('1.5.0-rc2').createdAt);
    expect(sit?.promotedBy).toEqual(fixture('1.5.0-rc2').createdBy);
  });
});

describe('sign-offs', () => {
  it('counts each person once, by their latest sign-off', () => {
    const rec = fixture('1.4.2');
    const [first] = rec.signOffs;
    rec.signOffs.push({
      ...(first as NonNullable<typeof first>),
      id: 'x',
      at: new Date().toISOString(),
      decision: 'reject',
      comment: 'wait',
    });
    expect(states(rec)[1]).toBe('uat:blocked');
    rec.signOffs.push({
      ...(first as NonNullable<typeof first>),
      id: 'y',
      at: new Date(Date.now() + 1000).toISOString(),
    });
    expect(states(rec)[1]).toBe('uat:eligible');
  });

  it('needs distinct people up to the required number', () => {
    const rec = fixture('1.4.0');
    const uat = STAGES[1];
    expect(uat?.signOff.required).toBe(1);
    const production = releaseOf(rec, STAGES).ladder[2];
    expect(production?.state).toBe('waiting');
    expect(production?.reasons.join(' ')).toContain('uat needs 1 sign-off(s)');
    expect(releaseOf(rec, STAGES).ladder[1]?.signOffMet).toBe(false);
  });

  it('ignores a sign-off from a role the stage does not list', () => {
    const rec = fixture('1.4.0');
    rec.signOffs.push({
      id: 'z',
      stage: 'uat',
      user: 'Rina Wijaya',
      role: 'admin',
      decision: 'approve',
      comment: null,
      at: new Date().toISOString(),
    });
    expect(states(rec)[2]).toBe('production:waiting');
  });

  it('blocks on a failed service even when everyone approved', () => {
    const rec = fixture('1.4.2');
    (rec.evidence.sit as Record<string, unknown>).orders = { state: 'failure', lastRunId: null, reason: 'failed' };
    expect(states(rec)[1]).toBe('uat:blocked');
  });
});

describe('ladder changes', () => {
  it('ignores a promotion to a stage no longer on the ladder', () => {
    const rec = fixture('1.4.0');
    const short = STAGES.filter((s) => s.name !== 'uat');
    expect(releaseOf(rec, short).ladder.map((s) => `${s.stage}:${s.state}`)).toEqual([
      'sit:promoted',
      'production:eligible',
    ]);
  });
});

describe('promotion', () => {
  it('is allowed only to the next stage and only when eligible', () => {
    expect(checkPromotion(fixture('1.4.2'), STAGES, 'uat').kind).toBe('ok');
    const waiting = checkPromotion(fixture('1.5.0-rc2'), STAGES, 'uat');
    expect(waiting.kind).toBe('refused');
    expect(waiting.kind === 'refused' && waiting.reasons.join(' ')).toContain('payments');
    const skip = checkPromotion(fixture('1.4.2'), STAGES, 'production');
    expect(skip.kind === 'refused' && skip.reasons[0]).toContain('not the next stage');
  });

  it('is idempotent for a stage already reached', () => {
    expect(checkPromotion(fixture('1.4.0'), STAGES, 'uat')).toEqual({ kind: 'already', stage: 'uat' });
    expect(checkPromotion(fixture('1.4.0'), STAGES, 'sit')).toEqual({ kind: 'already', stage: 'sit' });
  });

  it('names an unknown stage', () => {
    expect(checkPromotion(fixture('1.4.2'), STAGES, 'qa').kind).toBe('unknown');
  });

  it('freezes the evidence that made it eligible', () => {
    const ok = checkPromotion(fixture('1.4.2'), STAGES, 'uat');
    expect(ok.kind === 'ok' && ok.signOffIds).toHaveLength(1);
    expect(ok.kind === 'ok' && ok.runIds.length).toBeGreaterThan(0);
  });
});
