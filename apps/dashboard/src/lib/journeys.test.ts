import { describe, expect, it } from 'vitest';
import type { JourneyEdge, JourneyMember, JourneyRun, StageJourney, StageJourneys } from '../api/types.ts';
import {
  absentRequired,
  duplicates,
  edgeCell,
  edgeIssues,
  entryState,
  entryStatus,
  filterRuns,
  headline,
  journeyFromSearch,
  journeyListChecks,
  journeyStatus,
  journeysCsv,
  layoutGraph,
  mainIssue,
  memberCell,
  normalizeOutcome,
  orderedEntries,
  parseJourneyNames,
  runProblems,
  stageGaps,
  stageState,
  suggestions,
  type ReleaseContext,
} from './journeys.ts';

const D = (c: string) => `sha256:${c.repeat(64)}`;
const SHA = 'a'.repeat(40);

const edge = (
  from: string,
  to: string,
  contract: JourneyEdge['contract'] = 'compatible',
  bytes: number | null = null,
  dependency = to,
): JourneyEdge => ({ from, to, dependency, contract, bytes });

/** A clean shared-environment run of the invented checkout journey: nothing in it is against it. */
function run(over: Partial<JourneyRun> = {}): JourneyRun {
  const sealed = over.sealed ?? false;
  const members: JourneyMember[] = sealed
    ? [
        { name: 'orders', service: 'orders', image: 'vgate/orders-app:3f9a1c', digest: null },
        { name: 'payments', service: 'payments', image: 'vgate/payments-app:77b2e0', digest: null },
      ]
    : [
        { name: 'orders', service: 'orders', image: null, digest: D('1') },
        { name: 'payments', service: 'payments', image: null, digest: D('2') },
      ];
  return {
    journey: 'checkout',
    runId: '9b1e0c00-0000-4000-8000-000000000001',
    commitSha: SHA,
    env: sealed ? 'local' : 'sit',
    sealed,
    verdict: 'pass',
    outcome: 'passed',
    partial: false,
    at: '2026-11-27T09:00:00.000Z',
    members,
    edges: [edge('orders', 'payments', 'compatible', sealed ? 18234 : null)],
    notRun: [],
    ...over,
  };
}

const entry = (over: Partial<StageJourney> = {}): StageJourney => ({
  journey: 'checkout',
  required: true,
  run: run(),
  reasons: [],
  ...over,
});
const stage = (over: Partial<StageJourneys> = {}): StageJourneys => ({
  stage: 'sit',
  required: ['checkout'],
  met: true,
  journeys: [entry()],
  reasons: [],
  ...over,
});
const release: ReleaseContext = {
  commitSha: SHA,
  builds: [
    { service: 'orders', digest: D('1') },
    { service: 'payments', digest: D('2') },
  ],
};

describe('edgeIssues', () => {
  it('has none for a compatible edge that carried traffic, or one a shared environment did not measure', () => {
    expect(edgeIssues({ contract: 'compatible', bytes: 18234 }, true)).toEqual([]);
    expect(edgeIssues({ contract: 'compatible', bytes: null }, false)).toEqual([]);
  });
  it('flags breaking and unknown contracts, and a state this build does not know as unknown', () => {
    expect(edgeIssues({ contract: 'breaking', bytes: 5 }, true)).toEqual(['breaking']);
    expect(edgeIssues({ contract: 'unknown', bytes: 5 }, true)).toEqual(['unknown']);
    expect(edgeIssues({ contract: 'invented' as JourneyEdge['contract'], bytes: 5 }, true)).toEqual(['unknown']);
  });
  it('flags 0 bytes as UNEXERCISED, on a sealed run also a missing counter', () => {
    expect(edgeIssues({ contract: 'compatible', bytes: 0 }, true)).toEqual(['unexercised']);
    expect(edgeIssues({ contract: 'compatible', bytes: 0 }, false)).toEqual(['unexercised']);
    expect(edgeIssues({ contract: 'compatible', bytes: null }, true)).toEqual(['unexercised']);
  });
  it('lists every issue, and draws the contract before the traffic', () => {
    const issues = edgeIssues({ contract: 'breaking', bytes: 0 }, true);
    expect(issues).toEqual(['breaking', 'unexercised']);
    expect(mainIssue(issues)).toBe('breaking');
    expect(mainIssue(['unexercised'])).toBe('unexercised');
    expect(mainIssue([])).toBeNull();
  });
});

describe('journeyStatus', () => {
  it('is passed only for a passed verdict with nothing in the evidence against it', () => {
    expect(journeyStatus(run())).toEqual({ status: 'passed', problems: [] });
    expect(journeyStatus(run({ sealed: true })).status).toBe('passed');
  });

  it('never calls a partial run passed', () => {
    const { status, problems } = journeyStatus(run({ partial: true }));
    expect(status).toBe('unconfirmed');
    expect(problems).toContainEqual({ kind: 'partial' });
  });

  it('finds a member with no digest on a shared environment even when the server did not say partial', () => {
    const members = run().members.map((m) => (m.name === 'payments' ? { ...m, digest: null } : m));
    const { status, problems } = journeyStatus(run({ members, partial: false }));
    expect(status).toBe('unconfirmed');
    expect(problems).toContainEqual({ kind: 'partial' });
    expect(problems).toContainEqual({ kind: 'memberDigest', member: 'payments', external: false });
  });

  it('never calls a run passed over an edge that is breaking, unknown or UNEXERCISED', () => {
    for (const [bad, issue] of [
      [edge('orders', 'payments', 'breaking', 10), 'breaking'],
      [edge('orders', 'payments', 'unknown', 10), 'unknown'],
      [edge('orders', 'payments', 'compatible', 0), 'unexercised'],
    ] as const) {
      const r = journeyStatus(run({ sealed: true, edges: [bad] }));
      expect(r.status, issue).toBe('unconfirmed');
      expect(r.problems).toContainEqual({
        kind: 'edge',
        from: 'orders',
        to: 'payments',
        dependency: 'payments',
        issue,
      });
    }
  });

  it('never calls a sealed run passed when an edge has no counter', () => {
    const r = journeyStatus(run({ sealed: true, edges: [edge('orders', 'payments', 'compatible', null)] }));
    expect(r.status).toBe('unconfirmed');
  });

  it('finds a sealed run that skipped tests: a sealed environment runs every test', () => {
    const r = journeyStatus(run({ sealed: true, notRun: ['refund after a cut connection @sealed'] }));
    expect(r.status).toBe('unconfirmed');
    expect(r.problems.some((p) => p.kind === 'invalid')).toBe(true);
  });

  it('keeps the tests a shared environment did not run out of the problems: they are shown as not run', () => {
    expect(journeyStatus(run({ notRun: ['refund after a cut connection @sealed'] })).status).toBe('passed');
  });

  it('finds a verdict word that disagrees with the outcome', () => {
    const r = journeyStatus(run({ verdict: 'fail', outcome: 'passed' }));
    expect(r.status).toBe('unconfirmed');
    expect(r.problems).toContainEqual({ kind: 'verdict', verdict: 'fail', outcome: 'passed' });
  });

  it('finds an edge that names a member the run does not list', () => {
    const r = journeyStatus(run({ edges: [edge('orders', 'ghost')] }));
    expect(r.status).toBe('unconfirmed');
  });

  it('keeps failed, attention and neutral as the CLI judged them, problems or not', () => {
    expect(journeyStatus(run({ verdict: 'fail', outcome: 'failed' })).status).toBe('failed');
    expect(journeyStatus(run({ verdict: 'review', outcome: 'attention' })).status).toBe('attention');
    expect(journeyStatus(run({ verdict: 'skipped', outcome: 'neutral' })).status).toBe('neutral');
    expect(journeyStatus(run({ verdict: 'fail', outcome: 'failed', partial: true })).status).toBe('failed');
  });

  it('reads an outcome this build does not know as needing a person', () => {
    expect(normalizeOutcome('green')).toBe('attention');
    expect(journeyStatus(run({ outcome: 'green' as JourneyRun['outcome'], verdict: 'green' })).status).toBe(
      'attention',
    );
  });

  it('lists nothing for a clean run', () => {
    expect(runProblems(run())).toEqual([]);
  });

  it('flags an external member without a digest even on a sealed run, but not a local build', () => {
    const external = { name: 'fraud', service: null, image: 'registry.example/fraud@x', digest: null };
    const sealed = run({ sealed: true });
    expect(runProblems(sealed)).toEqual([]);
    expect(runProblems({ ...sealed, members: [...sealed.members, external] })).toContainEqual({
      kind: 'memberDigest',
      member: 'fraud',
      external: true,
    });
    expect(journeyStatus({ ...sealed, members: [...sealed.members, external] }).status).toBe('unconfirmed');
  });
});

describe('headline and filter', () => {
  const runs = [
    run({ journey: 'a' }),
    run({ journey: 'b', partial: true }),
    run({ journey: 'c', verdict: 'fail', outcome: 'failed' }),
    run({ journey: 'd', verdict: 'review', outcome: 'attention' }),
    run({ journey: 'e', sealed: true, edges: [edge('orders', 'payments', 'compatible', 0)] }),
  ];

  it('counts a journey as passed only when nothing is against it', () => {
    expect(headline(runs)).toEqual({ total: 5, passed: 1, unconfirmed: 2, failed: 1, other: 1 });
    expect(headline([])).toEqual({ total: 0, passed: 0, unconfirmed: 0, failed: 0, other: 0 });
  });

  it('notices a journey listed twice', () => {
    expect(duplicates([run({ journey: 'a' }), run({ journey: 'b' }), run({ journey: 'a' })])).toEqual(['a']);
    expect(duplicates(runs)).toEqual([]);
  });

  it('filters by journey name, and reads only a valid name from the address', () => {
    expect(filterRuns(runs, 'c').map((r) => r.journey)).toEqual(['c']);
    expect(filterRuns(runs, '')).toHaveLength(5);
    expect(journeyFromSearch('checkout')).toBe('checkout');
    expect(journeyFromSearch(' checkout ')).toBe('checkout');
    expect(journeyFromSearch('Checkout!')).toBe('');
    expect(journeyFromSearch(null)).toBe('');
  });
});

describe('stageGaps and stageState', () => {
  it('has no gap, and is met, for a required journey that passed on the release', () => {
    expect(stageGaps(stage(), release)).toEqual([]);
    expect(stageState(stage(), release)).toEqual({ state: 'met', gaps: [] });
  });

  it('holds back a met stage when a required journey is absent from the answer', () => {
    const s = stage({ journeys: [] });
    expect(stageGaps(s)).toEqual([{ kind: 'absent', journey: 'checkout' }]);
    expect(stageState(s).state).toBe('unconfirmed');
    expect(absentRequired(s)).toEqual(['checkout']);
  });

  it('holds back a met stage when no run counts', () => {
    const s = stage({
      journeys: [entry({ run: null, reasons: ['checkout has no journey run of the release commit at sit'] })],
    });
    // The met stage still lists the server's reason for the journey: a gap of its own.
    expect(stageGaps(s)).toEqual([
      { kind: 'noRun', journey: 'checkout' },
      { kind: 'reason', journey: 'checkout', reason: 'checkout has no journey run of the release commit at sit' },
    ]);
    expect(stageState(s).state).toBe('unconfirmed');
  });

  it('holds back a met stage when the run is partial, failed, or has a breaking, unknown or UNEXERCISED edge', () => {
    const cases: Array<[Partial<JourneyRun>, string]> = [
      [{ partial: true }, 'problem'],
      [{ verdict: 'fail', outcome: 'failed' }, 'outcome'],
      [{ edges: [edge('orders', 'payments', 'breaking')] }, 'problem'],
      [{ edges: [edge('orders', 'payments', 'unknown')] }, 'problem'],
      [{ edges: [edge('orders', 'payments', 'compatible', 0)] }, 'problem'],
    ];
    for (const [over, kind] of cases) {
      const s = stage({ journeys: [entry({ run: run(over) })] });
      expect(
        stageGaps(s, release).map((g) => g.kind),
        JSON.stringify(over),
      ).toContain(kind);
      expect(stageState(s, release).state, JSON.stringify(over)).toBe('unconfirmed');
    }
  });

  it('holds back a met stage when the run is of another commit or a member is on another digest', () => {
    const other = stage({ journeys: [entry({ run: run({ commitSha: 'b'.repeat(40) }) })] });
    expect(stageGaps(other, release)).toContainEqual({ kind: 'commit', journey: 'checkout' });
    // Without the release to compare with, nothing says the commit differs.
    expect(stageGaps(other)).toEqual([]);
    const members = run().members.map((m) => (m.name === 'payments' ? { ...m, digest: D('9') } : m));
    const moved = stage({ journeys: [entry({ run: run({ members }) })] });
    expect(stageGaps(moved, release)).toContainEqual({
      kind: 'digest',
      journey: 'checkout',
      member: 'payments',
      service: 'payments',
    });
    expect(stageState(moved, release).state).toBe('unconfirmed');
  });

  it('holds back a met stage when the run is sealed: it never met the stage’s environment', () => {
    const s = stage({ journeys: [entry({ run: run({ sealed: true }) })] });
    expect(stageGaps(s, release).map((g) => g.kind)).toContain('sealed');
  });

  it('finds a journey marked required that the stage’s list does not name, and the other way round', () => {
    const wrong = stage({ journeys: [entry({ required: false })] });
    expect(stageGaps(wrong, release)).toContainEqual({ kind: 'flag', journey: 'checkout', required: true });
    const extra = stage({
      required: [],
      journeys: [entry({ required: true })],
    });
    expect(stageGaps(extra, release)).toContainEqual({ kind: 'flag', journey: 'checkout', required: false });
  });

  it('finds a run that belongs to another journey', () => {
    const s = stage({ journeys: [entry({ run: run({ journey: 'refund' }) })] });
    expect(stageGaps(s, release)).toContainEqual({ kind: 'runOf', journey: 'checkout', of: 'refund' });
  });

  it('flags a required journey listed twice and checks every entry, not the first', () => {
    const s = stage({ journeys: [entry(), entry({ run: null, reasons: ['checkout has no journey run'] })] });
    const kinds = stageGaps(s, release).map((g) => g.kind);
    expect(kinds).toContain('duplicate');
    expect(kinds).toContain('noRun');
    expect(stageState(s, release).state).toBe('unconfirmed');
    // A failing second entry is found as well, under a first one that passed.
    const failing = stage({
      journeys: [entry(), entry({ run: run({ verdict: 'fail', outcome: 'failed' }) })],
    });
    expect(stageGaps(failing, release).map((g) => g.kind)).toEqual(expect.arrayContaining(['duplicate', 'outcome']));
    expect(stageState(failing, release).state).toBe('unconfirmed');
  });

  it('does not call a met stage met while it still lists a reason of its own or of a required journey', () => {
    const own = stage({ reasons: ['checkout failed at sit'] });
    expect(stageGaps(own, release)).toEqual([{ kind: 'reason', journey: '', reason: 'checkout failed at sit' }]);
    expect(stageState(own, release).state).toBe('unconfirmed');
    const journey = stage({ journeys: [entry({ reasons: ['checkout at sit needs attention (review)'] })] });
    expect(stageGaps(journey, release)).toEqual([
      { kind: 'reason', journey: 'checkout', reason: 'checkout at sit needs attention (review)' },
    ]);
    expect(stageState(journey, release).state).toBe('unconfirmed');
    // The reasons of a journey the stage does not require, and of a stage that is not met, are not gaps.
    const optional = stage({
      required: [],
      journeys: [
        entry({
          required: false,
          reasons: ['checkout failed at sit'],
          run: run({ outcome: 'failed', verdict: 'fail' }),
        }),
      ],
    });
    expect(stageGaps(optional, release)).toEqual([]);
    expect(stageGaps({ ...own, met: false }, release)).toEqual([]);
  });

  it('judges an entry on its own: a clean run of another commit is not passed, required or not, met or not', () => {
    const other = run({ commitSha: 'b'.repeat(40) });
    for (const s of [
      stage({ journeys: [entry({ run: other })] }),
      stage({ met: false, journeys: [entry({ run: other })] }),
      stage({ required: [], journeys: [entry({ required: false, run: other })] }),
    ])
      expect(entryStatus(s.journeys[0] as StageJourney, s, release)?.status).toBe('unconfirmed');
    const clean = stage();
    expect(entryStatus(clean.journeys[0] as StageJourney, clean, release)).toEqual({ status: 'passed', gaps: [] });
    expect(entryStatus(entry({ run: null }), clean, release)).toBeNull();
    const failed = stage({ journeys: [entry({ run: run({ verdict: 'fail', outcome: 'failed' }) })] });
    expect(entryStatus(failed.journeys[0] as StageJourney, failed, release)?.status).toBe('failed');
  });

  it('does not hold a stage that requires nothing to the evidence of the journeys that ran there', () => {
    const s = stage({ required: [], journeys: [entry({ required: false, run: run({ partial: true }) })] });
    expect(stageState(s, release)).toEqual({ state: 'met', gaps: [] });
  });

  it('lets the server’s not met stand: blocked by a failed counting run, otherwise waiting', () => {
    const failed = stage({
      met: false,
      journeys: [entry({ run: run({ verdict: 'fail', outcome: 'failed' }), reasons: ['checkout failed at sit'] })],
    });
    expect(stageState(failed, release).state).toBe('blocked');
    const missing = stage({ met: false, journeys: [entry({ run: null })] });
    expect(stageState(missing, release).state).toBe('waiting');
    const partial = stage({ met: false, journeys: [entry({ run: run({ partial: true }) })] });
    expect(stageState(partial, release).state).toBe('waiting');
    // A failed journey the stage does not require does not block it.
    const optional = stage({
      met: false,
      required: [],
      journeys: [entry({ required: false, run: run({ verdict: 'fail', outcome: 'failed' }) })],
    });
    expect(stageState(optional, release).state).toBe('waiting');
  });

  it('never turns a not met into met, whatever the evidence looks like', () => {
    expect(stageState(stage({ met: false }), release).state).not.toBe('met');
  });

  it('lists the required journeys first, then the others, each by name', () => {
    const s = stage({
      required: ['refund'],
      journeys: [
        entry({ journey: 'zeta', required: false }),
        entry({ journey: 'refund' }),
        entry({ journey: 'alpha', required: false }),
      ],
    });
    expect(orderedEntries(s).map((e) => e.journey)).toEqual(['refund', 'alpha', 'zeta']);
  });
});

describe('layoutGraph', () => {
  const names = (...n: string[]) => n.map((name) => ({ name }));

  it('puts the consumer left of the services it calls, in columns by the longest chain', () => {
    const g = layoutGraph(
      names('orders', 'payments', 'fraud', 'ledger'),
      [edge('orders', 'payments'), edge('payments', 'fraud'), edge('orders', 'ledger')],
      true,
    );
    const level = Object.fromEntries(g.nodes.map((n) => [n.name, n.level]));
    expect(level).toEqual({ orders: 0, payments: 1, ledger: 1, fraud: 2 });
    expect(g.edges).toHaveLength(3);
    for (const n of g.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.y).toBeGreaterThanOrEqual(0);
    }
    expect(g.width).toBeGreaterThan(0);
    expect(g.height).toBeGreaterThan(0);
  });

  it('carries the edge issues, so the picture draws what the list says', () => {
    const g = layoutGraph(names('a', 'b'), [edge('a', 'b', 'breaking', 0)], true);
    expect(g.edges[0]?.issues).toEqual(['breaking', 'unexercised']);
    expect(g.edges[0]?.path).toMatch(/^M [\d.]+ [\d.]+ C/);
  });

  it('survives a cycle and a call to itself, drawing them as loops', () => {
    const g = layoutGraph(names('a', 'b'), [edge('a', 'b'), edge('b', 'a'), edge('a', 'a')], false);
    expect(g.nodes).toHaveLength(2);
    expect(g.edges).toHaveLength(3);
    for (const n of g.nodes) expect(Number.isFinite(n.level)).toBe(true);
    for (const e of g.edges) expect(e.path).not.toContain('NaN');
  });

  it('leaves out an edge that names a member the run does not list, and a lone member has no edges', () => {
    expect(layoutGraph(names('a', 'b'), [edge('a', 'ghost')], false).edges).toEqual([]);
    const lone = layoutGraph(names('a'), [], false);
    expect(lone.nodes).toHaveLength(1);
    expect(lone.width).toBeGreaterThan(0);
  });

  it('gives two edges between the same members their own lines', () => {
    const g = layoutGraph(
      names('a', 'b'),
      [edge('a', 'b', 'compatible', 1, 'api'), edge('a', 'b', 'compatible', 1, 'events')],
      true,
    );
    expect(g.edges[0]?.path).not.toBe(g.edges[1]?.path);
  });
});

describe('required journeys', () => {
  it('checks names, uniqueness and the count the contract allows', () => {
    expect(journeyListChecks(['checkout', 'refund-2'])).toEqual({
      invalid: [],
      duplicates: [],
      tooMany: false,
      ok: true,
    });
    expect(journeyListChecks([])).toMatchObject({ ok: true });
    expect(journeyListChecks(['Checkout', 'a b', '-x', 'refund', 'refund'])).toMatchObject({
      invalid: ['Checkout', 'a b', '-x'],
      duplicates: ['refund'],
      ok: false,
    });
    expect(journeyListChecks(Array.from({ length: 50 }, (_, i) => `j${i}`)).ok).toBe(true);
    expect(journeyListChecks(Array.from({ length: 51 }, (_, i) => `j${i}`))).toMatchObject({
      tooMany: true,
      ok: false,
    });
    expect(journeyListChecks(['a'.repeat(63)]).ok).toBe(true);
    expect(journeyListChecks(['a'.repeat(64)]).ok).toBe(false);
  });

  it('parses names typed or pasted, once each, telling the new from the known and the wrong', () => {
    expect(parseJourneyNames('checkout, refund;loyalty\nchecko', [])).toEqual({
      names: ['checkout', 'refund', 'loyalty', 'checko'],
      invalid: [],
      already: [],
    });
    expect(parseJourneyNames('checkout Refund checkout refund', ['refund'])).toEqual({
      names: ['checkout'],
      invalid: ['Refund'],
      already: ['refund'],
    });
    expect(parseJourneyNames('  , ;', [])).toEqual({ names: [], invalid: [], already: [] });
  });

  it('offers the known journeys the stage does not require yet, sorted, once', () => {
    expect(suggestions(['refund', 'checkout', 'refund', 'Bad Name'], ['loyalty'])).toEqual(['checkout', 'refund']);
    expect(suggestions(['checkout'], ['checkout'])).toEqual([]);
  });
});

describe('CSV', () => {
  const header = Array.from({ length: 16 }, (_, i) => `c${i}`);
  const rowsOf = (stages: StageJourneys[]) =>
    journeysCsv(stages, { header })
      .trimEnd()
      .split('\r\n')
      .map((l) => l);

  it('writes member and edge cells in machine words', () => {
    expect(memberCell({ name: 'orders', service: 'orders', image: null, digest: D('1') })).toBe(
      `orders [orders] ${D('1')}`,
    );
    expect(memberCell({ name: 'fraud', service: null, image: 'x', digest: null })).toBe('fraud [external] no-digest');
    expect(edgeCell(edge('orders', 'payments', 'compatible', 18234, 'payments'), true)).toBe(
      'orders->payments via payments: compatible, 18234 bytes',
    );
    expect(edgeCell(edge('orders', 'loyalty', 'breaking', 0, 'loyalty'), true)).toBe(
      'orders->loyalty via loyalty: breaking, 0 bytes, UNEXERCISED',
    );
    expect(edgeCell(edge('orders', 'payments', 'unknown', null, 'payments'), false)).toBe(
      'orders->payments via payments: unknown, bytes n/a',
    );
  });

  it('names the state of every row the same in every language', () => {
    const state = (over: Partial<StageJourney>, s = stage(), r: ReleaseContext | undefined = release) =>
      entryState(entry(over), { ...s, journeys: [entry(over)] }, r);
    expect(state({ run: null })).toBe('no-run');
    expect(state({ run: run() })).toBe('passed');
    expect(state({ run: run({ verdict: 'fail', outcome: 'failed' }) })).toBe('failed');
    expect(state({ run: run({ partial: true }) })).toBe('unconfirmed:partial');
    expect(state({ run: run({ sealed: true, edges: [edge('orders', 'payments', 'breaking', 0)] }) })).toBe(
      'unconfirmed:edge-breaking+edge-unexercised+sealed',
    );
  });

  it('names what the release or the stage holds against a clean run, never writing it as passed', () => {
    const state = (over: Partial<StageJourney>, s: Partial<StageJourneys> = {}, r = release) =>
      entryState(entry(over), stage({ ...s, journeys: [entry(over)] }), r);
    expect(state({ run: run({ commitSha: 'b'.repeat(40) }) })).toBe('unconfirmed:commit');
    const moved = run().members.map((m) => (m.name === 'payments' ? { ...m, digest: D('9') } : m));
    expect(state({ run: run({ members: moved }) })).toBe('unconfirmed:digest');
    expect(state({ run: run({ journey: 'refund' }) })).toBe('unconfirmed:runOf');
    expect(state({ run: run({ sealed: true, edges: [edge('orders', 'payments', 'compatible', 5)] }) })).toBe(
      'unconfirmed:sealed',
    );
    expect(state({ required: false })).toBe('unconfirmed:flag');
    expect(state({ required: false }, { required: [] })).toBe('passed');
    // Without the release only the evidence of the run itself is judged.
    expect(entryState(entry({ run: run({ commitSha: 'b'.repeat(40) }) }), stage())).toBe('passed');
  });

  it('writes both rows of a journey listed twice as unconfirmed', () => {
    const twice = stage({ journeys: [entry(), entry()] });
    expect(twice.journeys.map((j) => entryState(j, twice, release))).toEqual([
      'unconfirmed:duplicate',
      'unconfirmed:duplicate',
    ]);
  });

  it('writes a row per journey with its run, and every row has the header’s width', () => {
    const lines = rowsOf([
      stage({ journeys: [entry({ run: run({ notRun: ['refund after a cut connection @sealed'] }) })] }),
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('sit,checkout,true,passed,passed,pass,false,sit,false,');
    expect(lines[1]).toContain('refund after a cut connection @sealed');
  });

  it('still writes a row for a journey with no run that counts, with the server’s reasons', () => {
    const lines = rowsOf([
      stage({
        met: false,
        journeys: [entry({ run: null, reasons: ['checkout has no journey run of the release commit at sit'] })],
      }),
    ]);
    expect(lines[1]).toBe(
      'sit,checkout,true,no-run,,,,,,,,,,,,checkout has no journey run of the release commit at sit',
    );
    expect(lines[1]?.split(',').length).toBe(16);
  });

  it('writes a row for a partial run, saying so', () => {
    const lines = rowsOf([stage({ journeys: [entry({ run: run({ partial: true }) })] })]);
    expect(lines[1]).toContain(',unconfirmed:partial,passed,pass,true,');
  });

  it('writes the gaps the release finds in a clean run into its State, so it is never exported as passed', () => {
    const members = run().members.map((m) => (m.name === 'payments' ? { ...m, digest: D('9') } : m));
    const cases: Array<[string, StageJourneys, string]> = [
      ['commit', stage({ journeys: [entry({ run: run({ commitSha: 'b'.repeat(40) }) })] }), 'unconfirmed:commit'],
      ['digest', stage({ journeys: [entry({ run: run({ members }) })] }), 'unconfirmed:digest'],
      [
        'sealed',
        stage({
          journeys: [entry({ run: run({ sealed: true, edges: [edge('orders', 'payments', 'compatible', 4)] }) })],
        }),
        'unconfirmed:sealed',
      ],
      ['runOf', stage({ journeys: [entry({ run: run({ journey: 'refund' }) })] }), 'unconfirmed:runOf'],
      ['flag', stage({ required: [], journeys: [entry({ required: true })] }), 'unconfirmed:flag'],
    ];
    for (const [name, s, state] of cases) {
      const lines = journeysCsv([s], { header }, release).trimEnd().split('\r\n');
      expect(lines[1]?.split(',')[3], name).toBe(state);
    }
    // The same clean run is passed without the release to hold it to.
    expect(rowsOf([cases[0]![1]])[1]?.split(',')[3]).toBe('passed');
  });

  it('writes a row for a required journey the answer does not list, and for a stage with no journeys', () => {
    const lines = rowsOf([stage({ journeys: [] }), stage({ stage: 'uat', required: [], journeys: [] })]);
    expect(lines[1]).toBe('sit,checkout,true,absent,,,,,,,,,,,,');
    expect(lines[2]).toBe('uat,,,no-journeys,,,,,,,,,,,,');
    expect(lines.every((l) => l.split(',').length === 16)).toBe(true);
  });

  it('writes the edges with their contract state and bytes, and the members with their digests', () => {
    const r = run({
      sealed: true,
      edges: [edge('orders', 'payments', 'breaking', 0, 'payments')],
    });
    const lines = rowsOf([stage({ journeys: [entry({ run: r })] })]);
    expect(lines[1]).toContain('orders->payments via payments: breaking, 0 bytes, UNEXERCISED');
    expect(lines[1]).toContain('orders [orders] no-digest');
  });

  it('puts an apostrophe before a cell a spreadsheet would run as a formula', () => {
    const r = run({ notRun: ['=HYPERLINK("http://x.example") @sealed'] });
    const text = journeysCsv([stage({ journeys: [entry({ run: r })] })], { header });
    expect(text).toContain(`"'=HYPERLINK(""http://x.example"") @sealed"`);
  });

  it('starts with the header and ends each line with CRLF', () => {
    const text = journeysCsv([], { header });
    expect(text).toBe(`${header.join(',')}\r\n`);
  });
});
