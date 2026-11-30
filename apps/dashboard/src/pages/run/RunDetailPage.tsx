import { useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import { useProjectContext } from '../../auth.tsx';
import { Icon } from '../../components/Icon.tsx';
import { Tabs } from '../../components/Tabs.tsx';
import { ErrorState, Notice, Skeleton } from '../../components/ui.tsx';
import { gallery } from '../../evidence/files.ts';
import { orderedDocuments, truncatedDocuments } from '../../evidence/documents.ts';
import { useI18n } from '../../i18n/index.tsx';
import { runJobId, unsandboxed } from '../../lib/agents.ts';
import { RawDocuments, SummaryDocuments } from './Documents.tsx';
import { Evidence } from './Evidence.tsx';
import { RunHeader } from './RunHeader.tsx';
import { SignOff } from './SignOff.tsx';

const TABS = ['summary', 'evidence', 'documents'] as const;
type Tab = (typeof TABS)[number];

export function RunDetailPage() {
  const { t } = useI18n();
  const { runId = '' } = useParams();
  const { slug, me, role } = useProjectContext();
  const [params, setParams] = useSearchParams();
  const tab: Tab = (TABS as readonly string[]).includes(params.get('tab') ?? '')
    ? (params.get('tab') as Tab)
    : 'summary';
  const run = useQuery({ queryKey: keys.run(runId), queryFn: () => api.run(runId) });
  // The agent job this evidence answers, as the server recorded it.
  const jobId = run.data ? runJobId(run.data) : null;
  const job = useQuery({
    queryKey: keys.job(jobId ?? ''),
    queryFn: () => api.job(jobId ?? ''),
    enabled: !!jobId,
    retry: false,
  });

  const back = (
    <Link className="back-link" to={`/p/${slug}/runs`}>
      <Icon name="chevronLeft" size={16} />
      {t.run.back}
    </Link>
  );

  if (run.isPending)
    return (
      <div className="page">
        {back}
        <div className="run-head run-head--loading">
          <Skeleton lines={4} height={18} />
        </div>
        <Skeleton lines={8} />
      </div>
    );
  if (run.isError)
    return (
      <div className="page">
        {back}
        <ErrorState error={run.error} onRetry={() => void run.refetch()} />
      </div>
    );

  const data = run.data;
  const docs = (data.documents ?? {}) as Record<string, unknown>;
  const ordered = orderedDocuments(docs);
  const truncated = truncatedDocuments(data.documentsTruncated, data.files);
  const known =
    ordered.filter((d) => d.kind !== 'unknown').length + truncated.filter((d) => d.kind !== 'unknown').length;
  const documentCount = ordered.length + truncated.length;
  const g = gallery(data.files);
  const evidenceCount = g.images.length + g.videos.length + g.others.length;
  const consistency = data.consistency ?? [];
  const manual = data.origin.type === 'manual';

  return (
    <div className="page page--run">
      {back}
      <RunHeader run={data} jobId={jobId} unsandboxed={unsandboxed(job.data)} />
      {consistency.length > 0 && (
        <Notice tone="failed" title={t.run.consistencyTitle}>
          <p>{t.run.consistencyLead}</p>
          <ul className="lines">
            {consistency.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </Notice>
      )}
      {data.origin.runnerRevoked && (
        <Notice tone="attention" title={t.origin.revoked}>
          {t.origin.revokedLong(data.origin.runner ?? t.app.unknown)}
        </Notice>
      )}
      <div className="run-layout">
        <div className="run-layout__aside">
          <SignOff run={data} me={me} role={role} />
        </div>
        <div className="run-layout__main">
          <Tabs
            label={t.run.details}
            selected={tab}
            onSelect={(id) => {
              const next = new URLSearchParams(params);
              if (id === 'summary') next.delete('tab');
              else next.set('tab', id);
              setParams(next, { replace: true });
            }}
            tabs={[
              { id: 'summary', label: t.run.tabSummary },
              { id: 'evidence', label: t.run.tabEvidence(evidenceCount) },
              { id: 'documents', label: t.run.tabDocuments(documentCount) },
            ]}
          >
            {tab === 'summary' && (
              <div className="stack-lg">
                {known > 0 ? (
                  <SummaryDocuments documents={docs} truncated={truncated} runId={data.id} />
                ) : (
                  <p className="muted">{manual ? t.run.manualNoDocuments : t.run.noDocuments}</p>
                )}
                {g.images.length > 0 && (
                  <section>
                    <Evidence runId={data.id} files={data.files.filter((f) => g.images.includes(f))} />
                  </section>
                )}
              </div>
            )}
            {tab === 'evidence' && <Evidence runId={data.id} files={data.files} />}
            {tab === 'documents' &&
              (documentCount > 0 ? (
                <RawDocuments documents={docs} truncated={truncated} runId={data.id} />
              ) : (
                <p className="muted">{t.run.noDocuments}</p>
              ))}
          </Tabs>
        </div>
      </div>
    </div>
  );
}
