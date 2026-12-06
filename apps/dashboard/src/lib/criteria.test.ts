import { describe, expect, it } from 'vitest';
import type { CriteriaStory, Criterion, ServiceCriteria, StageCriteria } from '../api/types.ts';
import {
  MAX_MANUAL_CRITERIA,
  activeFilters,
  carriesId,
  criteriaCsv,
  csvCell,
  csvRow,
  filterStories,
  filtersFromSearch,
  headline,
  inconsistencies,
  isCriterionId,
  manifestCriteria,
  manualCriterionIds,
  matchesText,
  parseCriterionIds,
  safeFileName,
  stageGaps,
  stateBacked,
  storyIds,
  sumSummaries,
  summaryMatches,
} from './criteria.ts';

const crit = (id: string, over: Partial<Criterion> = {}): Criterion => ({
  id,
  status: 'accepted',
  verifiedBy: 'auto',
  reason: null,
  given: 'a customer with 2 items',
  when: 'the customer pays',
  then: 'an order is created',
  priority: null,
  state: 'passed',
  tests: [{ title: `[${id}] pays`, file: 'tests/a.spec.ts', outcome: 'passed' }],
  ...over,
});

const story = (name: string, criteria: Criterion[], over: Partial<CriteriaStory> = {}): CriteriaStory => ({
  story: name,
  title: `${name} story`,
  ticket: null,
  url: null,
  file: `criteria/${name}.yaml`,
  criteria,
  ...over,
});

const counts = (criteria: Criterion[]) => {
  const s = { accepted: 0, passed: 0, failed: 0, untested: 0, manual: 0, draft: 0, retired: 0 };
  for (const c of criteria) {
    s[c.state]++;
    if (c.status === 'accepted') s.accepted++;
  }
  return s;
};

const svc = (name: string, stories: CriteriaStory[], over: Partial<ServiceCriteria> = {}): ServiceCriteria => ({
  service: name,
  runId: '7a1e0c00-0000-4000-8000-000000000001',
  commitSha: 'c0ffee1',
  digest: `sha256:${'a'.repeat(64)}`,
  at: '2026-11-27T09:00:00Z',
  summary: counts(stories.flatMap((s) => s.criteria)),
  stories,
  unknown: [],
  ...over,
});

describe('headline numbers', () => {
  it('reads the server summary', () => {
    const h = headline({ accepted: 12, passed: 10, failed: 0, untested: 1, manual: 3, draft: 4, retired: 1 });
    expect(h).toEqual({ accepted: 12, passed: 10, failed: 0, untested: 1, manual: 3, manualShare: 0.25 });
  });

  it('has no manual share, not 0 % and not NaN, when nothing is accepted', () => {
    const h = headline({ accepted: 0, passed: 0, failed: 0, untested: 0, manual: 0, draft: 3, retired: 0 });
    expect(h.manualShare).toBeNull();
    expect(h.accepted).toBe(0);
    expect(Object.values(h).some((v) => typeof v === 'number' && Number.isNaN(v))).toBe(false);
  });

  it('never goes negative, past 100 % or non-numeric on a malformed summary', () => {
    const h = headline({ accepted: 2, passed: -1, failed: Number.NaN, untested: 0, manual: 9, draft: 0, retired: 0 });
    expect(h.passed).toBe(0);
    expect(h.failed).toBe(0);
    expect(h.manualShare).toBe(1);
  });
});

describe('a state must be backed by its tests', () => {
  it('accepts the states the shared rule implies', () => {
    expect(stateBacked(crit('A-AC1'))).toBe(true);
    expect(stateBacked(crit('A-AC1', { state: 'untested', tests: [] }))).toBe(true);
    expect(
      stateBacked(
        crit('A-AC1', {
          state: 'untested',
          tests: [{ title: '[A-AC1] x', file: null, outcome: 'skipped' }],
        }),
      ),
    ).toBe(true);
    expect(
      stateBacked(
        crit('A-AC1', {
          state: 'failed',
          tests: [
            { title: '[A-AC1] x', file: null, outcome: 'passed' },
            { title: '[A-AC1] y', file: null, outcome: 'failed' },
          ],
        }),
      ),
    ).toBe(true);
    expect(stateBacked(crit('A-AC2', { verifiedBy: 'manual', state: 'manual', tests: [] }))).toBe(true);
    expect(stateBacked(crit('A-AC3', { status: 'draft', state: 'draft', tests: [] }))).toBe(true);
  });

  it('rejects passed with no test, with only skipped tests, or after a failure', () => {
    expect(stateBacked(crit('A-AC1', { tests: [] }))).toBe(false);
    expect(stateBacked(crit('A-AC1', { tests: [{ title: '[A-AC1] x', file: null, outcome: 'skipped' }] }))).toBe(false);
    expect(stateBacked(crit('A-AC1', { tests: [{ title: '[A-AC1] x', file: null, outcome: 'failed' }] }))).toBe(false);
  });

  it('rejects a pass that rests on a test carrying another id (a mismatched or mistyped tag)', () => {
    const other = crit('A-AC1', { tests: [{ title: '[A-AC2] pays', file: null, outcome: 'passed' }] });
    expect(stateBacked(other)).toBe(false);
    const prefix = crit('A-AC1', { tests: [{ title: '[A-AC10] pays', file: null, outcome: 'passed' }] });
    expect(stateBacked(prefix)).toBe(false);
    expect(carriesId({ title: '[A-AC10] pays' }, 'A-AC1')).toBe(false);
    expect(carriesId({ title: 'A-AC1 pays' }, 'A-AC1')).toBe(false);
    expect(carriesId({ title: '[A-AC1] [A-AC4] pays' }, 'A-AC4')).toBe(true);
  });

  it('rejects a state this build does not know', () => {
    expect(stateBacked(crit('A-AC1', { state: 'verified' as never }))).toBe(false);
  });

  it('lists every criterion and summary that contradicts itself', () => {
    const lie = crit('A-AC1', { tests: [] });
    const good = svc('orders', [story('A', [crit('A-AC2')])]);
    const bad = svc('payments', [story('B', [lie])], { summary: counts([crit('B-AC1')]) });
    expect(inconsistencies([good])).toEqual([]);
    expect(inconsistencies([bad])).toEqual([{ service: 'payments', id: 'A-AC1', reason: 'state' }]);
    const wrongSummary = svc('orders', [story('A', [crit('A-AC2')])], {
      summary: { ...counts([crit('A-AC2')]), passed: 5 },
    });
    expect(inconsistencies([wrongSummary])).toEqual([{ service: 'orders', id: '', reason: 'summary' }]);
  });

  it('flags numbers over no criteria at all: a summary of 5 proven with no stories is a contradiction', () => {
    const empty = svc('orders', [], { summary: { ...counts([]), accepted: 5, passed: 5 } });
    expect(summaryMatches(empty)).toBe(false);
    expect(inconsistencies([empty])).toEqual([{ service: 'orders', id: '', reason: 'summary' }]);
    // A service with nothing and an all-zero summary is not a contradiction.
    expect(inconsistencies([svc('storefront', [])])).toEqual([]);
  });

  it('flags totals that are not the sum of the services’ summaries', () => {
    const a = svc('orders', [story('A', [crit('A-AC1')])]);
    const b = svc('payments', [story('B', [crit('B-AC1', { state: 'untested', tests: [] })])]);
    const honest = sumSummaries([a.summary, b.summary]);
    expect(honest).toEqual({ accepted: 2, passed: 1, failed: 0, untested: 1, manual: 0, draft: 0, retired: 0 });
    expect(inconsistencies([a, b], honest)).toEqual([]);
    expect(inconsistencies([a, b], { ...honest, passed: 2, untested: 0 })).toEqual([
      { service: '', id: '', reason: 'totals' },
    ]);
    // Totals of 5 proven over no services at all.
    expect(inconsistencies([], { ...honest, accepted: 5, passed: 5 })).toEqual([
      { service: '', id: '', reason: 'totals' },
    ]);
    expect(inconsistencies([], sumSummaries([]))).toEqual([]);
  });
});

describe('filters', () => {
  const orders = [
    story(
      'CHECKOUT',
      [
        crit('CHECKOUT-AC1', { given: 'A Customer with a Coupon' }),
        crit('CHECKOUT-AC2', {
          verifiedBy: 'manual',
          state: 'manual',
          tests: [],
          reason: 'needs a 3-D Secure device',
        }),
        crit('CHECKOUT-AC3', {
          state: 'failed',
          tests: [{ title: '[CHECKOUT-AC3] x', file: null, outcome: 'failed' }],
        }),
        crit('CHECKOUT-AC4', { status: 'draft', state: 'draft', tests: [] }),
      ],
      { ticket: 'SHOP-412' },
    ),
    story('REFUND', [crit('REFUND-AC1', { then: 'the money comes back' })], { ticket: 'SHOP-455' }),
  ];
  const ids = (stories: CriteriaStory[]) => stories.flatMap((s) => s.criteria.map((c) => c.id));

  it('filters by state and by status', () => {
    expect(ids(filterStories(orders, { state: 'failed' }))).toEqual(['CHECKOUT-AC3']);
    expect(ids(filterStories(orders, { state: 'manual' }))).toEqual(['CHECKOUT-AC2']);
    expect(ids(filterStories(orders, { status: 'draft' }))).toEqual(['CHECKOUT-AC4']);
    expect(ids(filterStories(orders, { status: 'accepted' }))).toEqual([
      'CHECKOUT-AC1',
      'CHECKOUT-AC2',
      'CHECKOUT-AC3',
      'REFUND-AC1',
    ]);
  });

  it('filters by story and drops a story with nothing left', () => {
    const only = filterStories(orders, { story: 'REFUND' });
    expect(only.map((s) => s.story)).toEqual(['REFUND']);
    expect(filterStories(orders, { story: 'REFUND', state: 'failed' })).toEqual([]);
    expect(filterStories(orders, { story: 'NOPE' })).toEqual([]);
  });

  it('searches the id, the text, the reason and the ticket, ignoring case', () => {
    expect(ids(filterStories(orders, { q: 'checkout-ac2' }))).toEqual(['CHECKOUT-AC2']);
    expect(ids(filterStories(orders, { q: 'coupon' }))).toEqual(['CHECKOUT-AC1']);
    expect(ids(filterStories(orders, { q: 'MONEY COMES' }))).toEqual(['REFUND-AC1']);
    expect(ids(filterStories(orders, { q: '3-d secure' }))).toEqual(['CHECKOUT-AC2']);
    expect(ids(filterStories(orders, { q: 'shop-455' }))).toEqual(['REFUND-AC1']);
    expect(ids(filterStories(orders, { q: 'shop-412' }))).toEqual([
      'CHECKOUT-AC1',
      'CHECKOUT-AC2',
      'CHECKOUT-AC3',
      'CHECKOUT-AC4',
    ]);
    expect(ids(filterStories(orders, { q: 'zzz' }))).toEqual([]);
  });

  it('combines filters with AND, and an empty filter keeps everything', () => {
    expect(ids(filterStories(orders, { status: 'accepted', q: 'customer' }))).toEqual(
      ['CHECKOUT-AC1', 'CHECKOUT-AC2', 'CHECKOUT-AC3', 'REFUND-AC1'].filter((id) =>
        ids(filterStories(orders, { q: 'customer' })).includes(id),
      ),
    );
    expect(ids(filterStories(orders, {}))).toHaveLength(5);
    expect(ids(filterStories(orders, { q: '   ' }))).toHaveLength(5);
    expect(matchesText(orders[0] as CriteriaStory, crit('X-AC1'), '')).toBe(true);
  });

  it('does not change the stories it is given', () => {
    const before = JSON.stringify(orders);
    filterStories(orders, { state: 'failed' });
    expect(JSON.stringify(orders)).toBe(before);
  });

  it('reads filters from the URL, dropping unknown keys and invalid values', () => {
    const filters = filtersFromSearch(
      new URLSearchParams('state=failed&status=weird&story= CHECKOUT &q=%20coupon%20&evil=1'),
    );
    // The search text keeps its spaces (they are typed between words); matching trims it.
    expect(filters).toEqual({ state: 'failed', story: 'CHECKOUT', q: ' coupon ' });
    expect(filtersFromSearch(new URLSearchParams('state=<script>'))).toEqual({});
    expect(activeFilters(filters)).toBe(3);
    expect(activeFilters({})).toBe(0);
    expect(filtersFromSearch(new URLSearchParams('q=paid+'))).toEqual({ q: 'paid ' });
    expect(filtersFromSearch(new URLSearchParams('q=%20%20'))).toEqual({});
    expect(activeFilters({ q: '  ' })).toBe(0);
  });

  it('lists story ids across services', () => {
    expect(storyIds([svc('a', orders), svc('b', [story('PAYMENT', [crit('PAYMENT-AC1')])])])).toEqual([
      'CHECKOUT',
      'PAYMENT',
      'REFUND',
    ]);
  });
});

describe('csv', () => {
  it('prefixes a formula start with an apostrophe: = + - @ tab CR (and LF)', () => {
    for (const start of ['=', '+', '-', '@', '\t', '\r', '\n'])
      expect(csvCell(`${start}SUM(A1)`).replace(/^"/, '')).toMatch(/^'/);
    expect(csvCell('=HYPERLINK("http://evil","x")')).toBe(`"'=HYPERLINK(""http://evil"",""x"")"`);
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('@SUM(1)')).toBe("'@SUM(1)");
  });

  it('leaves ordinary text alone, and only escapes in the middle', () => {
    expect(csvCell('an order is created')).toBe('an order is created');
    expect(csvCell('a=b')).toBe('a=b');
    expect(csvCell('x-ray')).toBe('x-ray');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(7)).toBe('7');
    expect(csvCell(false)).toBe('false');
  });

  it('quotes commas, quotes and line breaks (RFC 4180)', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line one\nline two')).toBe('"line one\nline two"');
    expect(csvRow(['a', 'b,c', ''])).toBe('a,"b,c",');
  });

  const labels = {
    header: [
      'Stage',
      'Service',
      'Story',
      'Ticket',
      'Criterion',
      'Status',
      'By',
      'Priority',
      'State',
      'Given',
      'When',
      'Then',
      'Tests',
      'Manual',
      'Run',
      'Commit',
      'Digest',
    ],
    yes: 'yes',
    no: 'no',
  };

  it('writes a header and a row per criterion, with CRLF line ends, from the whole answer', () => {
    const hostile = crit('A-AC1', { given: "=cmd|' /C calc'!A0", then: 'line1\nline2' });
    const manual = crit('A-AC2', {
      verifiedBy: 'manual',
      state: 'manual',
      tests: [],
      manualEvidence: [
        { runId: 'r1', uploadedBy: 'Agus', approved: true, approvedBy: 'Dewi', at: '2026-11-27T09:00:00Z' },
      ],
    });
    const csv = criteriaCsv(
      [{ stage: 'uat', service: svc('orders', [story('A', [hostile, manual], { ticket: '+SHOP-1' })]) }],
      labels,
    );
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(labels.header.join(','));
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv).toContain("'=cmd|' /C calc'!A0");
    expect(csv).toContain("'+SHOP-1");
    expect(csv).toContain('"line1\nline2"');
    expect(csv).toContain('Agus, yes, Dewi');
    // the header, one row per criterion, and the empty piece after the last CRLF
    expect(lines).toHaveLength(4);
  });

  it('writes a row for a service with no gate run or no criteria, so the sheet shows the gap', () => {
    const none = svc('payments', [], { runId: null, commitSha: null, at: null });
    const bare = svc('storefront', []);
    const csv = criteriaCsv(
      [
        { stage: 'uat', service: none },
        { stage: 'uat', service: bare },
      ],
      labels,
    );
    const rows = csv.split('\r\n').slice(1, -1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('uat,payments,');
    expect(rows[0]).toContain(',no-gate-run,');
    expect(rows[1]).toContain('uat,storefront,');
    expect(rows[1]).toContain(',no-criteria,');
    expect(rows[1]).toContain('7a1e0c00-0000-4000-8000-000000000001');
  });

  it('writes the ids no criteria file declares, and never writes an unbacked state as the bare state', () => {
    const liar = crit('A-AC1', { tests: [] });
    const csv = criteriaCsv(
      [
        {
          service: svc('orders', [story('A', [liar, crit('A-AC2')])], {
            unknown: [{ id: 'A-AC9', test: '[A-AC9] a typo in a tag' }],
          }),
        },
      ],
      labels,
    );
    const rows = csv.split('\r\n').slice(1, -1);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain(',unbacked:passed,');
    expect(rows[0]).not.toContain(',passed,');
    expect(rows[1]).toContain(',passed,');
    expect(rows[2]).toContain('A-AC9');
    expect(rows[2]).toContain(',unknown-id,');
    expect(rows[2]).toContain('a typo in a tag');
  });

  it('names an approver only for approved evidence', () => {
    const manual = crit('A-AC2', {
      verifiedBy: 'manual',
      state: 'manual',
      tests: [],
      manualEvidence: [
        { runId: 'r1', uploadedBy: 'Agus', approved: false, approvedBy: 'Dewi', at: '2026-11-27T09:00:00Z' },
      ],
    });
    const csv = criteriaCsv([{ service: svc('orders', [story('A', [manual])]) }], labels);
    expect(csv).toContain('Agus, no');
    expect(csv).not.toContain('Dewi');
  });

  it('makes a file name of letters, digits, dot, dash and underscore', () => {
    expect(safeFileName('kriteria penerimaan', 'toko-kopi', '1.4.0/rc1', '')).toBe(
      'kriteria-penerimaan-toko-kopi-1.4.0-rc1',
    );
    expect(safeFileName('../../x')).toBe('x');
    expect(safeFileName('a b')).not.toMatch(/[^A-Za-z0-9._-]/);
  });
});

describe('criterion ids', () => {
  it('accepts the grammar and nothing else', () => {
    for (const ok of ['CHECKOUT-AC1', 'SHOP-412-AC12', 'A-AC9999', 'A1-B2-AC3'])
      expect(isCriterionId(ok), ok).toBe(true);
    for (const bad of [
      'checkout-ac1',
      'CHECKOUT-AC0',
      'CHECKOUT-AC10000',
      'CHECKOUT-AC',
      'CHECKOUT-AC01',
      'AC1',
      '-AC1',
      'CHECKOUT_AC1',
      'CHECKOUT-AC1 ',
      '[CHECKOUT-AC1]',
      '',
    ])
      expect(isCriterionId(bad), bad).toBe(false);
  });

  it('parses a pasted list: separators, duplicates, invalid entries kept as typed', () => {
    const parsed = parseCriterionIds('CHECKOUT-AC2, PAYMENT-AC2;\nCHECKOUT-AC2\tbogus  checkout-ac3 REFUND-AC1');
    expect(parsed.ids).toEqual(['CHECKOUT-AC2', 'PAYMENT-AC2', 'REFUND-AC1']);
    expect(parsed.invalid).toEqual(['bogus', 'checkout-ac3']);
    expect(parsed.tooMany).toBe(false);
    expect(parseCriterionIds('')).toEqual({ ids: [], invalid: [], tooMany: false });
    expect(parseCriterionIds(' , ; ')).toEqual({ ids: [], invalid: [], tooMany: false });
  });

  it('flags more than 200 ids', () => {
    const many = Array.from({ length: MAX_MANUAL_CRITERIA + 1 }, (_, i) => `S-AC${i + 1}`).join(' ');
    expect(parseCriterionIds(many).tooMany).toBe(true);
    expect(parseCriterionIds(many.split(' ').slice(0, MAX_MANUAL_CRITERIA).join(' ')).tooMany).toBe(false);
  });

  it('lists the accepted manual criteria to tick from, and never a draft or automated one', () => {
    const list = [
      svc('orders', [
        story('CHECKOUT', [
          crit('CHECKOUT-AC2', { verifiedBy: 'manual', state: 'manual', tests: [] }),
          crit('CHECKOUT-AC1'),
          crit('CHECKOUT-AC5', { verifiedBy: 'manual', status: 'draft', state: 'draft', tests: [] }),
          crit('CHECKOUT-AC6', { verifiedBy: 'manual', status: 'retired', state: 'retired', tests: [] }),
        ]),
      ]),
      svc('payments', [story('PAYMENT', [crit('PAYMENT-AC2', { verifiedBy: 'manual', state: 'manual', tests: [] })])]),
    ];
    expect(manualCriterionIds(list)).toEqual(['CHECKOUT-AC2', 'PAYMENT-AC2']);
    // Evidence counts for the service it names: another service's criterion is never offered.
    expect(manualCriterionIds(list, 'orders')).toEqual(['CHECKOUT-AC2']);
    expect(manualCriterionIds(list, 'payments')).toEqual(['PAYMENT-AC2']);
    expect(manualCriterionIds(list, 'nobody')).toEqual([]);
    expect(manualCriterionIds([])).toEqual([]);
  });

  it('sends picked and typed ids together, unique, and omits the field when empty', () => {
    expect(manifestCriteria(['A-AC1'], ['B-AC2', 'A-AC1'])).toEqual(['A-AC1', 'B-AC2']);
    expect(manifestCriteria([], [])).toBeUndefined();
  });
});

describe('what the stage evidence says (independent of the server)', () => {
  const stage = (services: ServiceCriteria[]): Pick<StageCriteria, 'stage' | 'services'> => ({
    stage: 'uat',
    services,
  });
  const manual = (evidence: Criterion['manualEvidence']) =>
    crit('CHECKOUT-AC2', { verifiedBy: 'manual', state: 'manual', tests: [], manualEvidence: evidence });
  const approved = { runId: 'r', uploadedBy: 'Agus', approved: true, approvedBy: 'Dewi', at: '2026-11-27T09:00:00Z' };

  it('has no gaps when every accepted criterion is passed, or manual with approved evidence', () => {
    expect(stageGaps(stage([svc('orders', [story('CHECKOUT', [crit('CHECKOUT-AC1'), manual([approved])])])]))).toEqual(
      [],
    );
  });

  it('is a gap when there are no services, no gate run, no digest or no criteria', () => {
    expect(stageGaps(stage([]))).toEqual([{ kind: 'noService', stage: 'uat' }]);
    expect(stageGaps(stage([svc('orders', [], { runId: null })]))).toEqual([{ kind: 'noRun', service: 'orders' }]);
    expect(stageGaps(stage([svc('orders', [story('A', [crit('A-AC1')])], { digest: undefined })]))).toEqual([
      { kind: 'noDigest', service: 'orders' },
    ]);
    expect(stageGaps(stage([svc('orders', [])]))).toEqual([{ kind: 'noCriteria', service: 'orders' }]);
  });

  it('is a gap when a service’s summary contradicts its criteria, even over no criteria at all', () => {
    // met by the server, stories all passed, but the summary says one failed
    const liar = svc('orders', [story('A', [crit('A-AC1')])], { summary: { ...counts([crit('A-AC1')]), failed: 1 } });
    expect(stageGaps(stage([liar]))).toEqual([{ kind: 'summary', service: 'orders' }]);
    // five proven and no criteria listed
    const empty = svc('orders', [], { summary: { ...counts([]), accepted: 5, passed: 5 } });
    expect(stageGaps(stage([empty]))).toEqual([
      { kind: 'summary', service: 'orders' },
      { kind: 'noCriteria', service: 'orders' },
    ]);
  });

  it('is a gap for untested, failed, unbacked and unapproved manual criteria', () => {
    const untested = crit('A-AC1', { state: 'untested', tests: [] });
    const failed = crit('A-AC2', { state: 'failed', tests: [{ title: '[A-AC2] x', file: null, outcome: 'failed' }] });
    const liar = crit('A-AC3', { tests: [] });
    const gaps = stageGaps(
      stage([
        svc('orders', [story('A', [untested, failed, liar])]),
        svc('payments', [
          story('B', [manual([]), crit('B-AC2', { ...manual([{ ...approved, approved: false }]), id: 'B-AC2' })]),
        ]),
      ]),
    );
    expect(gaps).toEqual([
      { kind: 'state', service: 'orders', id: 'A-AC1', state: 'untested' },
      { kind: 'state', service: 'orders', id: 'A-AC2', state: 'failed' },
      { kind: 'unbacked', service: 'orders', id: 'A-AC3', state: 'passed' },
      { kind: 'manual', service: 'payments', id: 'CHECKOUT-AC2' },
      { kind: 'manual', service: 'payments', id: 'B-AC2' },
    ]);
  });

  it('ignores draft and retired criteria, which are never enforced', () => {
    const draft = crit('A-AC1', { status: 'draft', state: 'draft', tests: [] });
    const retired = crit('A-AC2', { status: 'retired', state: 'retired', tests: [] });
    expect(stageGaps(stage([svc('orders', [story('A', [draft, retired, crit('A-AC3')])])]))).toEqual([]);
  });
});
