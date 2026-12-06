import { describe, expect, it } from 'vitest';
import type { ReleaseStageStatus, Stage } from '../api/types.ts';
import {
  canPromoteRole,
  ciIdentityInput,
  ciIdentityProblems,
  pushStageOptions,
  draftsOf,
  eligibleStage,
  emptyCiDraft,
  ladderInput,
  ladderProblems,
  ladderStrip,
  moveStage,
  normalizeState,
  reachedStage,
  readTokenInput,
  readTokenProblems,
  readTokenState,
  shortDigest,
  signOffAccess,
  type CiDraft,
  type StageDraft,
} from './stages.ts';

const at = (stage: string, state: string): Pick<ReleaseStageStatus, 'stage' | 'state'> => ({
  stage,
  state: state as ReleaseStageStatus['state'],
});

describe('ladder strip', () => {
  it('maps every stage, in order, and marks the highest promoted one as current', () => {
    expect(ladderStrip([at('sit', 'promoted'), at('uat', 'promoted'), at('production', 'waiting')])).toEqual([
      { stage: 'sit', state: 'promoted', current: false },
      { stage: 'uat', state: 'promoted', current: true },
      { stage: 'production', state: 'waiting', current: false },
    ]);
  });

  it('keeps each of the five states', () => {
    const chips = ladderStrip([
      at('a', 'promoted'),
      at('b', 'eligible'),
      at('c', 'blocked'),
      at('d', 'waiting'),
      at('e', 'not-reached'),
    ]);
    expect(chips.map((c) => c.state)).toEqual(['promoted', 'eligible', 'blocked', 'waiting', 'not-reached']);
    expect(chips.filter((c) => c.current).map((c) => c.stage)).toEqual(['a']);
  });

  it('marks nothing current when nothing is promoted, and handles an empty ladder', () => {
    expect(ladderStrip([at('sit', 'waiting')]).some((c) => c.current)).toBe(false);
    expect(ladderStrip([])).toEqual([]);
  });

  it('reads a state it does not know as not reached, never as progress', () => {
    expect(normalizeState('rolled-back')).toBe('not-reached');
    expect(ladderStrip([at('sit', 'rolled-back')])[0]?.state).toBe('not-reached');
  });

  it('finds the reached stage and the stage that may be promoted to', () => {
    const ladder = [at('sit', 'promoted'), at('uat', 'eligible'), at('production', 'not-reached')];
    expect(reachedStage(ladder)).toBe('sit');
    expect(eligibleStage(ladder)).toBe('uat');
    expect(eligibleStage([at('sit', 'promoted'), at('uat', 'blocked')])).toBeNull();
    expect(reachedStage([])).toBeNull();
  });
});

describe('who may do what', () => {
  const policy: Pick<Stage, 'signOff'> = { signOff: { required: 1, roles: ['qa_lead', 'admin'] } };
  const reached = { state: 'promoted' as const };

  it('signs off only with a listed role, and only on a stage the release reached', () => {
    expect(signOffAccess('qa_lead', policy, reached)).toBe('yes');
    expect(signOffAccess('admin', policy, reached)).toBe('yes');
    expect(signOffAccess('stakeholder', policy, reached)).toBe('role');
    expect(signOffAccess('engineer', policy, reached)).toBe('role');
    expect(signOffAccess(null, policy, reached)).toBe('noRole');
    for (const state of ['eligible', 'blocked', 'waiting', 'not-reached'] as const)
      expect(signOffAccess('qa_lead', policy, { state })).toBe('notReached');
  });

  it('has no sign-off to give where the stage asks for none', () => {
    expect(signOffAccess('admin', { signOff: { required: 0, roles: [] } }, reached)).toBe('noSignOff');
    expect(signOffAccess('admin', undefined, reached)).toBe('noSignOff');
  });

  it('promotes by hand only as a QA lead or an admin', () => {
    expect(canPromoteRole('qa_lead')).toBe(true);
    expect(canPromoteRole('admin')).toBe(true);
    expect(canPromoteRole('stakeholder')).toBe(false);
    expect(canPromoteRole('engineer')).toBe(false);
    expect(canPromoteRole(null)).toBe(false);
  });
});

describe('digests', () => {
  it('shortens to 12 characters without the algorithm prefix', () => {
    expect(shortDigest(`sha256:${'ab12'.repeat(16)}`)).toBe('ab12ab12ab12');
  });
});

describe('ladder editor', () => {
  let n = 0;
  const key = () => `k${++n}`;
  const row = (
    name: string,
    required = 0,
    roles: StageDraft['roles'] = [],
    requireCriteria = false,
    requireJourneys: string[] = [],
  ): StageDraft => ({
    key: key(),
    name,
    required,
    roles,
    requireCriteria,
    requireJourneys,
  });

  it('starts from the ladder as the server has it, roles in a fixed order', () => {
    const drafts = draftsOf(
      [
        {
          name: 'sit',
          signOff: { required: 1, roles: ['admin', 'qa_lead'] },
          requireCriteria: false,
          requireJourneys: [],
        },
        { name: 'uat', signOff: { required: 0, roles: [] }, requireCriteria: true, requireJourneys: ['checkout'] },
      ],
      key,
    );
    expect(drafts.map((d) => [d.name, d.required, d.roles, d.requireCriteria, d.requireJourneys])).toEqual([
      ['sit', 1, ['qa_lead', 'admin'], false, []],
      ['uat', 0, [], true, ['checkout']],
    ]);
    expect(new Set(drafts.map((d) => d.key)).size).toBe(2);
  });

  it('accepts a valid ladder and builds exactly the contract body', () => {
    const drafts = [
      row('sit', 1, ['admin', 'qa_lead']),
      row(' uat ', 1, ['stakeholder'], true, ['checkout']),
      row('production'),
    ];
    expect(ladderProblems(drafts).ok).toBe(true);
    expect(ladderInput(drafts)).toEqual({
      stages: [
        {
          name: 'sit',
          signOff: { required: 1, roles: ['qa_lead', 'admin'] },
          requireCriteria: false,
          requireJourneys: [],
        },
        {
          name: 'uat',
          signOff: { required: 1, roles: ['stakeholder'] },
          requireCriteria: true,
          requireJourneys: ['checkout'],
        },
        { name: 'production', signOff: { required: 0, roles: [] }, requireCriteria: false, requireJourneys: [] },
      ],
    });
  });

  it('keeps requireCriteria through a save: on stays on, and a stage from a server without it stays off', () => {
    const fromServer: Stage[] = [
      { name: 'uat', signOff: { required: 0, roles: [] }, requireCriteria: true, requireJourneys: [] },
      { name: 'old', signOff: { required: 0, roles: [] } } as unknown as Stage,
    ];
    const sent = ladderInput(draftsOf(fromServer, key)).stages.map((s) => s.requireCriteria);
    expect(sent).toEqual([true, false]);
  });

  it('keeps requireJourneys through a save, and a stage from a server without it sends an empty list', () => {
    const fromServer: Stage[] = [
      {
        name: 'sit',
        signOff: { required: 0, roles: [] },
        requireCriteria: false,
        requireJourneys: ['checkout', 'refund'],
      },
      { name: 'old', signOff: { required: 0, roles: [] }, requireCriteria: false } as unknown as Stage,
    ];
    const sent = ladderInput(draftsOf(fromServer, key)).stages.map((s) => s.requireJourneys);
    expect(sent).toEqual([['checkout', 'refund'], []]);
  });

  it('checks the required journeys: names, unique, at most 50', () => {
    expect(ladderProblems([row('sit', 0, [], false, ['checkout', 'refund-2'])]).ok).toBe(true);
    const bad = ladderProblems([row('sit', 0, [], false, ['Checkout', 'a b', 'refund', 'refund'])]);
    expect(bad.ok).toBe(false);
    expect(bad.stages[0]?.journeys).toEqual({ invalid: ['Checkout', 'a b'], duplicates: ['refund'], tooMany: false });
    const fifty = Array.from({ length: 50 }, (_, i) => `j${i}`);
    expect(ladderProblems([row('sit', 0, [], false, fifty)]).ok).toBe(true);
    const many = ladderProblems([row('sit', 0, [], false, [...fifty, 'j50'])]);
    expect(many.ok).toBe(false);
    expect(many.stages[0]?.journeys?.tooMany).toBe(true);
  });

  it('refuses an empty ladder and more than 10 stages', () => {
    expect(ladderProblems([]).ladder).toBe('empty');
    expect(ladderProblems([]).ok).toBe(false);
    const many = Array.from({ length: 11 }, (_, i) => row(`s${i}`));
    expect(ladderProblems(many).ladder).toBe('tooMany');
    expect(ladderProblems(many.slice(0, 10)).ok).toBe(true);
  });

  it('checks names against the bundle stage pattern and for duplicates', () => {
    const checks = ladderProblems([
      row('sit'),
      row(''),
      row('UAT'),
      row('-uat'),
      row('has space'),
      row('a'.repeat(33)),
      row('a'.repeat(32)),
      row('sit'),
    ]);
    expect(checks.stages.map((s) => s.name)).toEqual([
      null,
      'required',
      'invalid',
      'invalid',
      'invalid',
      'invalid',
      null,
      'duplicate',
    ]);
    expect(checks.ok).toBe(false);
  });

  it('keeps sign-offs between 0 and 5 and wants a role whenever someone must approve', () => {
    const checks = ladderProblems([
      row('a', 0),
      row('b', 5, ['admin']),
      row('c', 6, ['admin']),
      row('d', -1),
      row('e', 1.5, ['admin']),
      row('f', 1, []),
    ]);
    expect(checks.stages.map((s) => s.required)).toEqual([null, null, 'range', 'range', 'range', null]);
    expect(checks.stages.map((s) => s.roles)).toEqual([null, null, null, null, null, 'needed']);
  });

  it('moves rows one place and stays put at the ends', () => {
    expect(moveStage(['a', 'b', 'c'], 1, -1)).toEqual(['b', 'a', 'c']);
    expect(moveStage(['a', 'b', 'c'], 1, 1)).toEqual(['a', 'c', 'b']);
    expect(moveStage(['a', 'b', 'c'], 0, -1)).toEqual(['a', 'b', 'c']);
    expect(moveStage(['a', 'b', 'c'], 2, 1)).toEqual(['a', 'b', 'c']);
  });
});

describe('CI identity form', () => {
  const draft = (over: Partial<CiDraft> = {}): CiDraft => ({
    ...emptyCiDraft,
    name: 'orders deploy pipeline',
    repository: 'acme/orders',
    ...over,
  });
  const ladder = ['sit', 'uat', 'production'];

  it('accepts a name, an https issuer and a repository; optional claims may stay empty', () => {
    expect(ciIdentityProblems(draft(), ladder).ok).toBe(true);
  });

  it('pushes to pr or any stage; promotes only to stages of the ladder', () => {
    expect(pushStageOptions(ladder)).toEqual(['pr', 'sit', 'uat', 'production']);
    expect(ciIdentityProblems(draft({ pushStages: ['pr'] }), ladder).pushStages).toBeNull();
    expect(ciIdentityProblems(draft({ canPromote: ['pr'] }), ladder).canPromote).toBe('unknownStage');
  });

  it('wants a name, an https issuer and a repository', () => {
    const checks = ciIdentityProblems(
      draft({ name: ' ', issuer: 'http://gitlab.example.com', repository: '' }),
      ladder,
    );
    expect([checks.name, checks.issuer, checks.repository]).toEqual(['required', 'notHttps', 'required']);
    expect(ciIdentityProblems(draft({ issuer: 'not a url' }), ladder).issuer).toBe('notHttps');
    expect(ciIdentityProblems(draft({ issuer: '' }), ladder).issuer).toBe('required');
  });

  it('keeps every claim within its length', () => {
    const checks = ciIdentityProblems(
      draft({
        name: 'n'.repeat(101),
        repository: 'r'.repeat(201),
        ref: 'x'.repeat(256),
        workflowRef: 'w'.repeat(401),
        environment: 'e'.repeat(101),
      }),
      ladder,
    );
    expect([checks.name, checks.repository, checks.ref, checks.workflowRef, checks.environment]).toEqual(
      Array(5).fill('tooLong'),
    );
    expect(ciIdentityProblems(draft({ ref: 'x'.repeat(255), workflowRef: 'w'.repeat(400) }), ladder).ok).toBe(true);
  });

  it('refuses promotions to stages that are not on the ladder, and push stages that are not stage names', () => {
    const checks = ciIdentityProblems(
      draft({ pushStages: ['sit', 'Qa!'], canPromote: ['production', 'gone'] }),
      ladder,
    );
    expect([checks.pushStages, checks.canPromote]).toEqual(['unknownStage', 'unknownStage']);
    expect(ciIdentityProblems(draft({ pushStages: ['sit'], canPromote: ['uat'] }), ladder).ok).toBe(true);
  });

  it('leaves omitted claims out of the body, trimmed', () => {
    expect(ciIdentityInput(draft({ name: ' orders ', ref: ' refs/heads/main ', workflowRef: '   ' }))).toEqual({
      name: 'orders',
      issuer: 'https://token.actions.githubusercontent.com',
      claims: { repository: 'acme/orders', ref: 'refs/heads/main' },
      pushStages: [],
      canCreateReleases: false,
      canPromote: [],
    });
  });
});

describe('read token form', () => {
  it('wants a name of at most 100 characters and 1 to 365 whole days', () => {
    expect(readTokenProblems({ name: 'deploy pipeline', expiresInDays: '90' }).ok).toBe(true);
    expect(readTokenProblems({ name: '', expiresInDays: '90' }).name).toBe('required');
    expect(readTokenProblems({ name: 'n'.repeat(101), expiresInDays: '90' }).name).toBe('tooLong');
    expect(readTokenProblems({ name: 'a', expiresInDays: '' }).expiresInDays).toBe('required');
    expect(readTokenProblems({ name: 'a', expiresInDays: '1.5' }).expiresInDays).toBe('notWhole');
    expect(readTokenProblems({ name: 'a', expiresInDays: '-3' }).expiresInDays).toBe('notWhole');
    expect(readTokenProblems({ name: 'a', expiresInDays: '0' }).expiresInDays).toBe('range');
    expect(readTokenProblems({ name: 'a', expiresInDays: '366' }).expiresInDays).toBe('range');
    expect(readTokenProblems({ name: 'a', expiresInDays: '365' }).ok).toBe(true);
    expect(readTokenProblems({ name: 'a', expiresInDays: '1' }).ok).toBe(true);
  });

  it('builds the contract body', () => {
    expect(readTokenInput({ name: ' deploy ', expiresInDays: ' 30 ' })).toEqual({ name: 'deploy', expiresInDays: 30 });
  });

  it('is revoked, expired or active, revoked first', () => {
    const now = Date.parse('2026-12-01T00:00:00Z');
    expect(readTokenState({ revokedAt: null, expiresAt: '2027-01-01T00:00:00Z' }, now)).toBe('active');
    expect(readTokenState({ revokedAt: null, expiresAt: '2026-11-30T00:00:00Z' }, now)).toBe('expired');
    expect(readTokenState({ revokedAt: null, expiresAt: '2026-12-01T00:00:00Z' }, now)).toBe('expired');
    expect(readTokenState({ revokedAt: '2026-11-01T00:00:00Z', expiresAt: '2026-11-30T00:00:00Z' }, now)).toBe(
      'revoked',
    );
  });
});
