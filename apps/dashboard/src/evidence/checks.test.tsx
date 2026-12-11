import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DocumentView } from '../pages/run/Documents.tsx';
import { I18nProvider } from '../i18n/index.tsx';
import { checkCell, checkTables, documentKind, orderedDocuments, own, factKey } from './documents.ts';

const load = (over: Record<string, unknown> = {}) => ({
  schema: 'vgate.load/1',
  kind: 'load',
  service: 'orders',
  environment: 'local',
  sealed: true,
  durationMs: 90_000,
  verdict: 'breach',
  reasons: ['checkout p95 412 ms > 300 ms'],
  findings: [
    { severity: 'block', id: 'checkout.p95', detail: 'checkout p95 412 ms > 300 ms' },
    { severity: 'note', id: 'checkout.p50', detail: 'checkout p50 41 ms' },
  ],
  details: {
    targetRate: 50,
    scenarios: [
      { name: 'checkout', p50: 41, p95: 412.345, p99: 800, errorRate: 0.002, rate: 49.5, budget: { p95: 300 } },
      { name: 'browse', p50: 12, p95: 40, p99: 90, errorRate: 0, rate: 50, budget: { p95: 100 } },
    ],
  },
  ...over,
});

const html = (doc: unknown) =>
  renderToStaticMarkup(
    <I18nProvider>
      <DocumentView doc={doc} path="load.json" />
    </I18nProvider>,
  );

describe('quality check documents', () => {
  it('are recognised by schema, and ordered with the resources', () => {
    for (const kind of ['load', 'dast', 'invariants'])
      expect(documentKind({ schema: `vgate.${kind}/1` })).toBe('check');
    const order = orderedDocuments({
      'x.json': { schema: 'vgate.smoke/1' },
      'dast.json': { schema: 'vgate.dast/1' },
      'decision.json': { schema: 'vgate.decision/1' },
      'guard.json': { schema: 'vgate.guard/1' },
    }).map((d) => d.path);
    expect(order).toEqual(['decision.json', 'dast.json', 'guard.json', 'x.json']);
  });

  it('turns details into facts and tables without trusting their shape', () => {
    const { facts, tables } = checkTables(load().details);
    expect(facts).toEqual([['targetRate', '50']]);
    expect(tables).toHaveLength(1);
    expect(tables[0]?.columns.slice(0, 5)).toEqual(['name', 'p50', 'p95', 'p99', 'errorRate']);
    expect(tables[0]?.rows[0]).toMatchObject({ name: 'checkout', p95: '412.35', budget: '{"p95":300}' });
    expect(checkTables(null)).toEqual({ facts: [], tables: [] });
    expect(checkTables('x')).toEqual({ facts: [], tables: [] });
    expect(checkTables({ alerts: [1, 'x'], ok: { a: 1 } }).facts).toEqual([
      ['alerts', '[1,"x"]'],
      ['ok.a', '1'],
    ]);
    const many = checkTables({ rows: Array.from({ length: 250 }, (_, i) => ({ id: i })) }).tables[0];
    expect([many?.rows.length, many?.more]).toEqual([200, 50]);
    expect(checkCell(Number.NaN)).toBe('—');
    expect(checkCell('x'.repeat(300)).length).toBe(201);
  });

  it('shows a load report: verdict, findings with severity, scenarios as a table', () => {
    const out = html(load());
    expect(out).toContain('Load test of orders');
    expect(out).toContain('Breach');
    expect(out).toContain('checkout.p95');
    expect(out).toContain('Blocks');
    expect(out).toContain('p95 (ms)');
    expect(out).toContain('412.35');
    expect(out).toContain('Sealed, disposable');
  });

  it('shows dast alerts and invariants with their own columns, and marks a shared environment', () => {
    const dast = html({
      schema: 'vgate.dast/1',
      service: 'orders',
      environment: 'staging',
      sealed: false,
      verdict: 'needs-review',
      reasons: [],
      findings: [{ severity: 'approve', id: '10202:/login', detail: 'an accepted alert expired' }],
      details: { alerts: [{ id: '10202', risk: 'Medium', confidence: 'High', url: '/login', accepted: true }] },
    });
    expect(dast).toContain('Security scan of orders');
    expect(dast).toContain('Needs a person');
    expect(dast).toContain('Confidence');
    expect(dast).toContain('Shared environment');
    const inv = html({
      schema: 'vgate.invariants/1',
      service: 'ledger',
      environment: 'production',
      sealed: false,
      verdict: 'pass',
      reasons: [],
      findings: [],
      details: { invariants: [{ id: 'ledger.balanced', state: 'held', violations: 0, sample: [] }] },
    });
    expect(inv).toContain('Invariants of ledger');
    expect(inv).toContain('ledger.balanced');
    expect(inv).toContain('Violations');
  });

  it('is fail-closed: an unknown verdict, dropped findings or a block finding never shows as a pass', () => {
    expect(html(load({ verdict: 'great', findings: [] }))).toContain('Inconclusive');
    expect(html(load({ verdict: 'pass', findings: undefined }))).toContain('Inconclusive');
    const forged = html(load({ verdict: 'pass', findings: [{ severity: 'block', id: 'x', detail: 'y' }] }));
    expect(forged).toContain('Breach');
    expect(forged).not.toContain('>Passed<');
    expect(html(load({ verdict: 'pass', findings: [] }))).toContain('Passed');
  });

  it('survives a document of any shape, and renders text only', () => {
    expect(() => html({ schema: 'vgate.load/1' })).not.toThrow();
    expect(() => html({ schema: 'vgate.dast/1', findings: 'x', details: [1], reasons: 3 })).not.toThrow();
    const out = html(load({ service: '<script>alert(1)</script>', details: { x: '<img src=x onerror=alert(1)>' } }));
    expect(out).not.toContain('<script>');
    expect(out).not.toContain('<img');
  });
});

describe('untrusted words are never looked up on the prototype', () => {
  const words = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
  it('own answers only a map’s own entries', () => {
    const map = { a: 'x' };
    expect([own(map, 'a'), own(map, undefined)]).toEqual(['x', undefined]);
    for (const word of words) expect(own(map, word)).toBeUndefined();
  });
  it('documentKind does not take a prototype member for a kind', () => {
    for (const word of words) expect(documentKind({ schema: word })).toBe('unknown');
  });
  it('a check page renders with such column names, verdict words and severities, showing the raw word', () => {
    for (const word of words) {
      const details = JSON.parse(`{"rows":[{"${word}":"cell ${word}","name":"n"}],"${word}":"fact ${word}"}`) as Record<
        string,
        unknown
      >;
      const out = html(
        load({
          verdict: word,
          findings: [{ severity: word, id: word, detail: `detail ${word}` }],
          details,
        }),
      );
      expect(out).toContain(`cell ${word}`);
      expect(out).toContain(`fact ${word}`);
      expect(out).toContain(`detail ${word}`);
      // An unknown severity counts as a block (so the report is a breach): never a prototype's function.
      expect(out).toContain('Breach');
      expect(html(load({ verdict: word, findings: [] }))).toContain('Inconclusive');
      expect(out).toContain('Blocks');
      expect(out).not.toContain('function');
      expect(out).not.toContain('[object Object]');
    }
  });
  it('a decision, a resources report and a mutation report render with such words', () => {
    for (const word of words) {
      const decision = html({
        schema: 'vgate.decision/1',
        decision: word,
        reasons: ['x'],
        services: [{ name: 'notes', gate: word, guard: word }],
        load: [{ service: 'notes', state: word, reasons: [] }],
        dast: [{ service: 'notes', state: word, reasons: [] }],
        resources: [{ service: 'notes', state: word, reasons: [] }],
      });
      expect(decision).not.toContain('function');
      const resources = html({
        schema: 'vgate.resources/1',
        service: 'notes',
        verdict: word,
        findings: [{ severity: word, signal: word, detail: 'd' }],
      });
      expect(resources).not.toContain('function');
      expect(resources).toContain(word);
      expect(html({ schema: 'vgate.mutation/1', service: 'notes', verdict: word })).not.toContain('function');
      expect(
        html({ schema: 'vgate.verification/1', verdict: word, tests: [{ title: 't', result: word }] }),
      ).not.toContain('function');
    }
  });
});

describe('resources profile', () => {
  const profiled = (over: Record<string, unknown> = {}) => ({
    schema: 'vgate.resources/1',
    service: 'orders',
    verdict: 'regressed',
    findings: [
      {
        severity: 'approve',
        signal: 'cpu',
        kind: 'regression',
        detail: 'CPU rose 40%',
        explainedBy: ['+28% CPU share: OrderMapper.toDto (OrderMapper.java:41)'],
      },
    ],
    profile: {
      runtime: 'jvm',
      status: 'compared',
      cpu: {
        top: [
          {
            fn: 'shop.OrderMapper.toDto',
            file: 'OrderMapper.java',
            line: 41,
            significant: true,
            self: { sharePct: 28 },
          },
          { fn: 'tiny', significant: false, self: { sharePct: 0.2 } },
        ],
      },
      notes: ['profiles sample: a small difference is noise'],
      files: ['resources/profile-diff.json', 'resources/flame-cpu.html'],
    },
    ...over,
  });
  it('shows the functions a finding is explained by, and the profile block, as text', () => {
    const out = html(profiled());
    expect(out).toContain('Where the profile points:');
    expect(out).toContain('OrderMapper.toDto (OrderMapper.java:41)');
    expect(out).toContain('Where it got more expensive (jvm profile)');
    expect(out).toContain('+28% CPU share: shop.OrderMapper.toDto (OrderMapper.java:41)');
    expect(out).not.toContain('tiny');
    expect(out).toContain('resources/flame-cpu.html');
    expect(out).not.toContain('[object Object]');
  });
  it('renders without a profile, and with a damaged one', () => {
    expect(html(profiled({ profile: undefined }))).not.toContain('Where it got more expensive');
    for (const bad of [null, 'x', 3, { cpu: 'x', notes: 4, files: {} }])
      expect(html(profiled({ profile: bad }))).not.toContain('[object Object]');
  });
});

describe('check findings and facts', () => {
  it('shows a finding that is not an object as an unreadable finding that counts as a breach', () => {
    for (const bad of [null, 'text', 3, [1]]) {
      const out = html(load({ verdict: 'pass', findings: [bad, { severity: 'note', id: 'ok', detail: 'fine' }] }));
      expect(out).toContain('Unreadable finding (counts as a breach)');
      expect(out).toContain('Breach');
      expect(out).toContain('fine');
    }
  });
  it('has the same words in Indonesian', async () => {
    const { id } = await import('../i18n/id.ts');
    const { en } = await import('../i18n/en.ts');
    expect(id.checks.unreadableFinding).toBe('Temuan tidak terbaca (dihitung sebagai pelanggaran)');
    expect(id.checks.unreadableFinding).not.toBe(en.checks.unreadableFinding);
  });
  it('keys two facts whose names collide differently', () => {
    const { facts } = checkTables({ 'a.b': 'first', a: { b: 'second' } });
    expect(facts.map(([name]) => name)).toEqual(['a.b', 'a.b']);
    const keys = facts.map(([name], i) => factKey(i, name));
    expect(new Set(keys).size).toBe(2);
  });
  it('renders two facts whose names collide without a duplicate React key', () => {
    const errors: unknown[][] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => void errors.push(args));
    try {
      const out = html(load({ details: { 'a.b': 'first', a: { b: 'second' } } }));
      expect(out).toContain('first');
      expect(out).toContain('second');
      expect(errors.filter((e) => String(e[0]).includes('same key'))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});
