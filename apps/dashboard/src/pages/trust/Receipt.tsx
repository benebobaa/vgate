/**
 * The body of a trust receipt (docs/trust.md): the plain-language summary, then the facts behind it. Shown on the change
 * page and, the same, on the print view. Words people and agents wrote are labelled as theirs and never styled as facts.
 */
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import type { TrustReceipt } from '../../api/types.ts';
import { Chip, ToneBadge } from '../../components/Badges.tsx';
import { Icon } from '../../components/Icon.tsx';
import { ErrorState, Mono, Section, Skeleton } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { shortSha } from '../../lib/format.ts';
import { roleName, summarize } from '../../lib/trust.ts';
import { receiptPrintPath } from './paths.ts';

const FINDING_TONE = { approved: 'passed', rejected: 'failed', unreviewed: 'attention' } as const;

export function ReceiptSummary({ receipt }: { receipt: TrustReceipt }) {
  const { t, fmt } = useI18n();
  return (
    <div className="trust-summary">
      <h3 className="trust-h">{t.trust.summaryTitle}</h3>
      <ul className="trust-summary__list">
        {summarize(t, fmt, receipt).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

function Runs({ receipt, slug }: { receipt: TrustReceipt; slug: string }) {
  const { t, fmt } = useI18n();
  return (
    <div className="table-wrap" tabIndex={0}>
      <table className="table table--compact trust-table">
        <thead>
          <tr>
            <th>{t.trust.colRun}</th>
            <th>{t.trust.colRunner}</th>
            <th>{t.trust.colAgent}</th>
            <th>{t.trust.colVersion}</th>
            <th>{t.trust.colSignature}</th>
            <th>{t.trust.colVerdict}</th>
          </tr>
        </thead>
        <tbody>
          {receipt.runs.map((run) => (
            <tr key={run.id}>
              <td>
                <Chip>{t.kind[run.kind]}</Chip> {run.service && <Chip>{run.service}</Chip>}
                <div className="muted">{fmt.dateTime(run.receivedAt)}</div>
              </td>
              <td>
                {run.origin.type === 'manual'
                  ? t.trust.byPerson(run.origin.user ?? '')
                  : (run.origin.runner ?? run.origin.ciIdentity)}
                {run.origin.runnerRevoked && <div className="muted">{t.trust.revokedRunner}</div>}
              </td>
              <td>{run.agent?.family ? [run.agent.family, run.agent.model].filter(Boolean).join(' / ') : '-'}</td>
              <td>
                <Mono>{run.vgateVersion}</Mono>
              </td>
              <td>
                {run.signature.signed ? (
                  <>
                    {t.trust.signedWith(run.signature.algorithm ?? '?', run.signature.keyId ?? '?')}
                    <div className="muted">
                      {run.signature.verifiedAtUpload ? t.trust.verifiedAtUpload : t.trust.notVerifiedAtUpload}
                      {run.signature.uploadSignatureStored ? `; ${t.trust.uploadKept}` : ''}
                    </div>
                  </>
                ) : (
                  <span className="muted">{t.trust.unsigned}</span>
                )}
              </td>
              <td>
                <ToneBadge tone={run.outcome} size="sm">
                  {run.verdict}
                </ToneBadge>
                <div className="muted">{t.trust.approval[run.approval]}</div>
                <Link className="link trust-open no-print" to={`/p/${slug}/runs/${run.id}`}>
                  {t.trust.openRun}
                </Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ReceiptBody({ receipt, slug }: { receipt: TrustReceipt; slug: string }) {
  const { t, fmt } = useI18n();
  const audit = receipt.audit;
  const anchorWhere = audit.anchor?.location ?? '';
  const sample = receipt.runs.find((run) => run.signature.signed) ?? receipt.runs[0];
  return (
    <div className="trust">
      <ReceiptSummary receipt={receipt} />
      <h3 className="trust-h">{t.trust.runsTitle}</h3>
      <Runs receipt={receipt} slug={slug} />

      <h3 className="trust-h">{t.trust.guardTitle}</h3>
      <p className="muted">{t.trust.guardLead}</p>
      {receipt.guard.findings.length === 0 ? (
        <p>{t.trust.guardNone}</p>
      ) : (
        <ul className="trust-list">
          {receipt.guard.findings.map((f) => (
            <li key={`${f.runId}|${f.rule}|${f.file}`}>
              <ToneBadge tone={FINDING_TONE[f.status]} size="sm">
                {t.trust.findingStatus[f.status]}
              </ToneBadge>{' '}
              <Mono>{f.rule}</Mono> {f.file}
              {f.approvedBy.length > 0 && (
                <span className="muted">
                  {' '}
                  {t.trust.approvedBy} {f.approvedBy.map((a) => `${a.name} (${roleName(t, a.role)})`).join(', ')}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      <h3 className="trust-h">{t.trust.signoffsTitle}</h3>
      <p className="muted">{t.trust.signoffsLead}</p>
      {receipt.approvals.length === 0 && receipt.releases.length === 0 ? (
        <p>{t.trust.none}</p>
      ) : (
        <ul className="trust-list">
          {receipt.approvals.map((a) => (
            <li key={`${a.runId}|${a.user.id}|${a.at}`}>
              <strong>{t.trust.decision[a.decision]}</strong> {a.user.name} ({roleName(t, a.role)}){' '}
              {t.trust.onRun(t.kind[a.runKind as keyof typeof t.kind] ?? a.runKind)}, {fmt.dateTime(a.at)}
              {a.overrulesAgent && (
                <>
                  {' '}
                  <ToneBadge tone="attention" size="sm">
                    {t.trust.overrules}
                  </ToneBadge>
                </>
              )}
              {a.comment && <blockquote className="trust-quote">{a.comment}</blockquote>}
            </li>
          ))}
          {receipt.releases.flatMap((rel) =>
            rel.signOffs.map((s) => (
              <li key={`${rel.version}|${s.stage}|${s.user.name}|${s.at}`}>
                <strong>{t.trust.decision[s.decision]}</strong> {s.user.name} ({roleName(t, s.role)}) ·{' '}
                {t.trust.releasesTitle} {rel.version} · {s.stage}, {fmt.dateTime(s.at)}
                {s.comment && <blockquote className="trust-quote">{s.comment}</blockquote>}
              </li>
            )),
          )}
        </ul>
      )}

      {receipt.criteria.length > 0 && (
        <>
          <h3 className="trust-h">{t.trust.criteriaTitle}</h3>
          <ul className="trust-list">
            {receipt.criteria.map((c) => (
              <li key={c.service}>
                {t.trust.criteriaLine(
                  c.service,
                  c.summary.accepted,
                  c.summary.passed,
                  c.summary.failed,
                  c.summary.untested,
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {receipt.mutation.length > 0 && (
        <>
          <h3 className="trust-h">{t.trust.mutationTitle}</h3>
          <ul className="trust-list">
            {receipt.mutation.map((m) => (
              <li key={m.service}>
                {t.trust.mutationLine(
                  m.service,
                  m.state ?? '-',
                  m.score === null ? '' : String(m.score),
                  m.threshold === null ? '' : String(m.threshold),
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {receipt.agentNotes.length > 0 && (
        <>
          <h3 className="trust-h">{t.trust.notesTitle}</h3>
          <p className="muted">{t.trust.notesLead}</p>
          <ul className="trust-list">
            {receipt.agentNotes.map((n) => (
              <li key={`${n.runId}|${n.text}`}>
                <span className="muted">{t.trust.agentSays}:</span> <q>{n.text}</q>
              </li>
            ))}
          </ul>
        </>
      )}

      <h3 className="trust-h">{t.trust.auditTitle}</h3>
      {audit.visible ? (
        <>
          <p className="muted">{t.trust.auditLead(audit.entries.length, audit.anchoredEntries)}</p>
          <p>
            {audit.anchor ? t.trust.anchorLine(fmt.dateTime(audit.anchor.anchoredAt), anchorWhere) : t.trust.noAnchor}
          </p>
          <div className="table-wrap" tabIndex={0}>
            <table className="table table--compact trust-table">
              <thead>
                <tr>
                  <th>{t.trust.colSeq}</th>
                  <th>{t.trust.colWhen}</th>
                  <th>{t.trust.colAction}</th>
                  <th>{t.trust.colHash}</th>
                </tr>
              </thead>
              <tbody>
                {audit.entries.map((e) => (
                  <tr key={e.seq}>
                    <td>{e.seq}</td>
                    <td>{fmt.dateTime(e.at)}</td>
                    <td>{(t.audit.actions as Record<string, string>)[e.action] ?? e.action}</td>
                    <td>
                      <Mono title={e.hash}>{shortSha(e.hash)}</Mono>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="muted">{t.trust.auditHidden}</p>
      )}

      <h3 className="trust-h">{t.trust.checkTitle}</h3>
      <p className="muted">{t.trust.checkLead}</p>
      <pre className="trust-cmd">
        {sample ? `vgate evidence verify ${sample.id} --keys <keys.json>\n` : ''}
        {audit.visible ? 'vgate audit verify --server <url> --anchors <dir>' : ''}
      </pre>
    </div>
  );
}

/** The section of the change page: loads the receipt and links to the print view. */
export function TrustReceiptSection({ slug, changeId }: { slug: string; changeId: string }) {
  const { t } = useI18n();
  const receipt = useQuery({ queryKey: keys.receipt(slug, changeId), queryFn: () => api.receipt(slug, changeId) });
  return (
    <Section
      title={t.trust.title}
      lead={t.trust.lead}
      id="trust-receipt"
      actions={
        <Link className="btn btn--secondary btn--md" to={receiptPrintPath(slug, changeId)}>
          <Icon name="file" size={16} />
          {t.trust.printView}
        </Link>
      }
    >
      {receipt.isPending ? (
        <Skeleton lines={5} />
      ) : receipt.isError ? (
        <ErrorState error={receipt.error} onRetry={() => void receipt.refetch()} />
      ) : (
        <ReceiptBody receipt={receipt.data} slug={slug} />
      )}
    </Section>
  );
}
