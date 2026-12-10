import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { Locale, TrustReceipt } from '../../api/types.ts';
import { I18nProvider, LocaleOverride } from '../../i18n/index.tsx';
import { DICTS } from '../../i18n/locale.ts';
import { summarize } from '../../lib/trust.ts';
import { ReceiptSheet } from './ReceiptPrint.tsx';
import { receiptPrintPath } from './paths.ts';

const RUN = '11111111-1111-4111-8111-111111111111';
const MANUAL = '22222222-2222-4222-8222-222222222222';

/** A receipt of the shape the server answers (apps/server/openapi.yaml, TrustReceipt). */
const receipt = (over: Partial<TrustReceipt> = {}): TrustReceipt =>
  ({
    schema: 'vgate.trust-receipt/1',
    generatedAt: '2026-12-10T12:00:00.000Z',
    project: { slug: 'shop', name: 'Example Shop' },
    change: { id: 'pr-77', title: 'Refund twice fix', headSha: 'b'.repeat(40), headline: undefined },
    author: {
      kind: 'agent',
      family: 'anthropic',
      harness: 'claude-code',
      model: 'claude-example-1',
      sessionId: null,
      source: 'decision',
      attested: true,
      runId: RUN,
    },
    runs: [
      {
        id: RUN,
        kind: 'verification',
        title: 'agent verification by codex',
        service: 'orders',
        stage: 'pr',
        outcome: 'failed',
        verdict: 'FAIL',
        commit: 'b'.repeat(40),
        receivedAt: '2026-12-10T10:00:00.000Z',
        vgateVersion: '1.9.0',
        origin: { type: 'runner', runner: 'github-actions' },
        agent: { family: 'openai', harness: 'codex', model: 'gpt-example' },
        signature: {
          signed: true,
          algorithm: 'ed25519',
          keyId: 'ed25519:abc',
          verifiedAtUpload: true,
          uploadSignatureStored: true,
        },
        approval: 'approved',
        transcript: null,
        evidence: { documents: [], files: 3 },
      },
      {
        id: MANUAL,
        kind: 'manual',
        title: 'manual refund check',
        service: null,
        stage: 'pr',
        outcome: 'passed',
        verdict: 'passed',
        commit: null,
        receivedAt: '2026-12-10T11:00:00.000Z',
        vgateVersion: '1.9.0',
        origin: { type: 'manual', user: 'Dewi' },
        agent: null,
        signature: { signed: false },
        approval: 'none',
        transcript: null,
        evidence: { documents: [], files: 0 },
      },
    ],
    guard: {
      total: 2,
      approved: 2,
      approvers: [{ name: 'Sari', role: 'qa_lead' }],
      findings: [
        {
          runId: RUN,
          runKind: 'decision',
          service: 'orders',
          rule: 'test-deleted',
          file: 'services/orders/tests/a.spec.ts',
          detail: 'removed',
          status: 'approved',
          approvedBy: [{ name: 'Sari', role: 'qa_lead', at: '2026-12-10T10:30:00.000Z' }],
        },
      ],
    },
    approvals: [
      {
        runId: RUN,
        runKind: 'verification',
        decision: 'approve',
        role: 'qa_lead',
        by: 'human',
        user: { id: 'u1', name: 'Sari' },
        comment: 'Flaky; I checked it by hand.',
        at: '2026-12-10T10:30:00.000Z',
        acknowledgesMissing: false,
        overrulesAgent: true,
      },
    ],
    overrides: [],
    releases: [],
    criteria: [
      {
        service: 'orders',
        runId: RUN,
        summary: { accepted: 3, passed: 3, failed: 0, untested: 0, manual: 0, draft: 0, retired: 0 },
      },
    ],
    mutation: [{ service: 'orders', runId: RUN, state: 'pass', score: 0.82, threshold: 0.7 }],
    agentNotes: [{ by: 'agent', runId: RUN, text: 'the refund path looks racy to me' }],
    audit: {
      visible: true,
      entries: [
        {
          seq: 40,
          at: '2026-12-10T09:00:00.000Z',
          action: 'run.created',
          actor: { type: 'runner' },
          target: 'run:1',
          hash: 'a'.repeat(64),
        },
        {
          seq: 52,
          at: '2026-12-10T10:30:00.000Z',
          action: 'approval.recorded',
          actor: { type: 'user', name: 'Sari' },
          target: 'run:1',
          hash: 'c'.repeat(64),
        },
      ],
      anchoredEntries: 2,
      anchor: {
        id: 'a1',
        seq: 60,
        hash: 'd'.repeat(64),
        anchoredAt: '2026-12-10T12:00:00.000Z',
        reportedAt: '2026-12-10T12:01:00.000Z',
        location: 'git: acme/anchors',
        tsa: null,
        reportedBy: { type: 'audit_token', name: 'anchor job' },
      },
      firstAnchor: null,
    },
    summary: {
      author: { kind: 'agent', family: 'anthropic', model: 'claude-example-1', attested: true },
      runners: [{ name: 'github-actions', agentFamily: null }],
      signatures: { verified: 1, total: 2 },
      guardFindings: { total: 2, approved: 2, approvers: [{ name: 'Sari', role: 'qa_lead' }] },
      overrides: 1,
      anchoredAt: '2026-12-10T12:00:00.000Z',
    },
    ...over,
  }) as unknown as TrustReceipt;

const html = (lang: Locale, r: TrustReceipt = receipt()) =>
  renderToStaticMarkup(
    <I18nProvider>
      <LocaleOverride locale={lang}>
        <MemoryRouter>
          <ReceiptSheet receipt={r} slug="shop" generated={r.generatedAt} />
        </MemoryRouter>
      </LocaleOverride>
    </I18nProvider>,
  );

const fmt = { dateTime: (iso: string | null | undefined) => iso ?? '' };

describe('trust receipt summary', () => {
  it('in English: author, runner, signatures, guard approvals, overrides, anchor', () => {
    expect(summarize(DICTS.en, fmt, receipt())).toEqual([
      'Written by an agent (anthropic, claude-code, claude-example-1), attested by vgate decide.',
      'Re-run and signed by github-actions.',
      '1 of 2 runs carry a signature that was verified when the evidence arrived.',
      '2 guard findings, 2 approved by Sari (QA lead).',
      '1 failed agent verification was overruled by a person.',
      'Audit entries anchored outside the server at 2026-12-10T12:00:00.000Z.',
    ]);
  });

  it('in Bahasa Indonesia, with the same facts', () => {
    expect(summarize(DICTS.id, fmt, receipt())).toEqual([
      'Ditulis oleh agen (anthropic, claude-code, claude-example-1), diatestasi oleh vgate decide.',
      'Dijalankan ulang dan ditandatangani oleh github-actions.',
      '1 dari 2 run membawa tanda tangan yang terverifikasi saat bukti diterima.',
      '2 temuan guard, 2 disetujui oleh Sari (QA lead).',
      '1 verifikasi agen yang gagal dibatalkan oleh seseorang.',
      'Entri log audit di-anchor di luar server pada 2026-12-10T12:00:00.000Z.',
    ]);
  });

  it('never calls an unknown or unattested author an agent’s fact, and says when nothing is anchored', () => {
    const bare = receipt({
      author: {
        kind: 'unknown',
        family: null,
        harness: null,
        model: null,
        sessionId: null,
        source: 'none',
        attested: false,
        runId: null,
      },
      summary: {
        author: { kind: 'unknown', family: null, model: null, attested: false },
        runners: [],
        signatures: { verified: 0, total: 0 },
        guardFindings: { total: 0, approved: 0, approvers: [] },
        overrides: 0,
        anchoredAt: null,
      },
    });
    const en = summarize(DICTS.en, fmt, bare);
    expect(en).toEqual([
      'Author unknown: no claim came with the evidence.',
      'No runner signed evidence for this change.',
      'No guard findings.',
      'No failed agent verification was overruled.',
      'The newest audit entries are not anchored outside the server yet.',
    ]);
    expect(summarize(DICTS.id, fmt, bare)[0]).toBe(
      'Penulis tidak diketahui: tidak ada pengakuan yang menyertai bukti.',
    );
    const claimed = receipt({ author: { ...receipt().author, attested: false } });
    expect(summarize(DICTS.en, fmt, claimed)[0]).toContain('as the agent itself claimed');
    const all = receipt({ summary: { ...receipt().summary, signatures: { verified: 3, total: 3 } } });
    expect(summarize(DICTS.en, fmt, all)[2]).toBe('All 3 signatures were verified when the evidence arrived.');
  });
});

describe('trust receipt print view', () => {
  it('prints in English: the facts, the people’s words and the agent’s own words, each labelled', () => {
    const page = html('en');
    expect(page).toContain('Trust receipt');
    expect(page).toContain('Example Shop');
    expect(page).toContain('Re-run and signed by github-actions.');
    expect(page).toContain('Overrules an agent’s FAIL');
    expect(page).toContain('Flaky; I checked it by hand.');
    expect(page).toContain('In the agent’s own words');
    expect(page).toContain('The agent says');
    expect(page).toContain('the refund path looks racy to me');
    expect(page).toContain('Not signed: a person’s own result');
    expect(page).toContain('Dewi (a person)');
    expect(page).toContain('verified when it arrived');
    expect(page).toContain('git: acme/anchors');
    expect(page).toContain('vgate evidence verify ' + RUN);
    expect(page).toContain('Result received');
  });

  it('prints in Bahasa Indonesia', () => {
    const page = html('id');
    expect(page).toContain('Tanda terima kepercayaan');
    expect(page).toContain('Dijalankan ulang dan ditandatangani oleh github-actions.');
    expect(page).toContain('Membatalkan FAIL dari agen');
    expect(page).toContain('Dengan kata-kata agen sendiri');
    expect(page).toContain('Kata agen');
    expect(page).toContain('Tidak ditandatangani: hasil seseorang sendiri');
    expect(page).toContain('Periksa sendiri');
    expect(page).not.toContain('Trust receipt');
    expect(page).not.toContain('The agent says');
  });

  it('shows words from the agent and from people as text, never as markup', () => {
    const page = html(
      'en',
      receipt({
        agentNotes: [{ by: 'agent', runId: RUN, text: '<img src=x onerror=alert(1)>' }],
      }),
    );
    expect(page).not.toContain('<img src=x');
    expect(page).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('hides the audit log from a reader who may not read it: one sentence, no table, in both languages', () => {
    const hidden = receipt({
      audit: { visible: false, entries: [], anchoredEntries: 0, anchor: null, firstAnchor: null },
      summary: { ...receipt().summary, anchoredAt: null },
    });
    const en = html('en', hidden);
    expect(en).toContain('The audit entries are shown to admins, QA leads and auditors.');
    expect(en).not.toContain('Audit entries anchored');
    expect(en).not.toContain('not anchored outside the server yet');
    expect(en).not.toContain('vgate audit verify');
    expect(en).not.toContain('git: acme/anchors');
    expect(en).not.toContain('Hash</th>');
    expect(en).not.toContain('Result received');
    expect(en).toContain('Re-run and signed by github-actions.');
    const id = html('id', hidden);
    expect(id).toContain('Entri audit ditampilkan kepada admin, QA lead, dan auditor.');
    expect(id).not.toContain('Hash</th>');
    expect(id).not.toContain('The audit entries are shown');
    // The summary says nothing of anchoring when the log is not shown: not "not anchored" either.
    expect(summarize(DICTS.en, fmt, hidden)).toHaveLength(5);
    expect(html('en')).not.toContain('The audit entries are shown to admins');
    expect(html('en')).toContain('Hash</th>');
  });

  it('builds the print path with its language, and encodes what it was given', () => {
    expect(receiptPrintPath('shop', 'pr-77')).toBe('/p/shop/changes/pr-77/receipt/print');
    expect(receiptPrintPath('shop', 'pr-77', 'id')).toBe('/p/shop/changes/pr-77/receipt/print?lang=id');
    expect(receiptPrintPath('a/b', 'x y')).toBe('/p/a%2Fb/changes/x%20y/receipt/print');
  });
});
