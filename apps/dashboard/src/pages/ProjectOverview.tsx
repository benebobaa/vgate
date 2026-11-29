import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, keys } from '../api/endpoints.ts';
import type { RunSummary, Stats } from '../api/types.ts';
import { can, useProjectContext } from '../auth.tsx';
import { CopyField } from '../components/CopyField.tsx';
import { DailyChart } from '../components/DailyChart.tsx';
import { RunRow } from '../components/RunRow.tsx';
import { EmptyState, ErrorState, PageHeader, Section, Select, Skeleton, SkeletonRows } from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';

const WINDOWS = [7, 30, 90] as const;

function Kpi({
  label,
  value,
  hint,
  emphasis,
  title,
}: {
  label: string;
  value: string;
  hint: string;
  emphasis?: 'manual';
  title?: string;
}) {
  return (
    <div className={`kpi${emphasis ? ` kpi--${emphasis}` : ''}`} title={title}>
      <dt className="kpi__label">{label}</dt>
      <dd className="kpi__value">{value}</dd>
      <dd className="kpi__hint">{hint}</dd>
    </div>
  );
}

function KpiTiles({ stats }: { stats: Stats }) {
  const { t, fmt } = useI18n();
  const tenths = fmt.number(Math.round(stats.manualShare * 10));
  const { passed, failed, attention } = stats.byOutcome;
  return (
    <dl className="kpis">
      <Kpi
        label={t.overview.runs}
        value={fmt.number(stats.runs)}
        hint={t.overview.runsHint(passed, failed, attention)}
      />
      <Kpi
        label={t.overview.passRate}
        value={stats.passRate === null ? '—' : fmt.percent(stats.passRate)}
        hint={stats.passRate === null ? t.overview.noValue : t.overview.passRateHint}
      />
      <Kpi
        label={t.overview.manualShare}
        value={stats.runs === 0 ? '—' : fmt.percent(stats.manualShare)}
        hint={stats.runs === 0 ? t.overview.manualShareHint : t.overview.manualShareGoal(tenths)}
        title={t.overview.manualShareHint}
        emphasis="manual"
      />
      <Kpi
        label={t.overview.pending}
        value={fmt.number(stats.signOff.pending)}
        hint={t.overview.pendingHint(stats.signOff.approved, stats.signOff.rejected)}
      />
      <Kpi
        label={t.overview.median}
        value={stats.signOff.medianHours === null ? '—' : t.overview.hours(fmt.number(stats.signOff.medianHours, 1))}
        hint={stats.signOff.medianHours === null ? t.overview.noValue : t.overview.medianHint}
      />
    </dl>
  );
}

function newestFirst(a: RunSummary, b: RunSummary) {
  return b.receivedAt.localeCompare(a.receivedAt);
}

function NeedsAttention({ slug }: { slug: string }) {
  const { t } = useI18n();
  const failed = useQuery({
    queryKey: keys.runs(slug, { outcome: 'failed', limit: 5 }),
    queryFn: () => api.runs(slug, { outcome: 'failed', limit: 5 }),
  });
  const attention = useQuery({
    queryKey: keys.runs(slug, { outcome: 'attention', limit: 5 }),
    queryFn: () => api.runs(slug, { outcome: 'attention', limit: 5 }),
  });
  if (failed.isPending || attention.isPending) return <SkeletonRows rows={4} />;
  if (failed.isError || attention.isError)
    return (
      <ErrorState
        error={failed.error ?? attention.error}
        onRetry={() => {
          void failed.refetch();
          void attention.refetch();
        }}
      />
    );
  const runs = [...failed.data.items, ...attention.data.items].sort(newestFirst).slice(0, 8);
  if (runs.length === 0) return <EmptyState icon="check" title={t.overview.attentionEmpty} />;
  return (
    <ul className="run-list">
      {runs.map((run) => (
        <RunRow key={run.id} run={run} slug={slug} />
      ))}
    </ul>
  );
}

export function GettingStarted({ slug }: { slug: string }) {
  const { t } = useI18n();
  const { manage, role } = useProjectContext();
  const origin = window.location.origin;
  return (
    <Section title={t.overview.gettingStarted} lead={t.overview.gettingStartedLead}>
      <ol className="steps">
        <li>
          <p>{t.overview.step1}</p>
          <CopyField value={`vgate runner enroll --server ${origin} --token <token>`} />
        </li>
        <li>
          <p>{t.overview.step2}</p>
          <CopyField value="vgate gate --service orders" />
        </li>
        <li>
          <p>{t.overview.step3}</p>
          <CopyField value="vgate push" />
        </li>
      </ol>
      <div className="steps__actions">
        {can.manageRunners(manage) && (
          <Link className="btn btn--primary btn--md" to={`/p/${slug}/settings/runners`}>
            {t.overview.issueToken}
          </Link>
        )}
        {can.upload(role) && (
          <Link className="link" to={`/p/${slug}/upload`}>
            {t.overview.orUpload}
          </Link>
        )}
      </div>
    </Section>
  );
}

export function ProjectOverview() {
  const { t } = useI18n();
  const { slug, project } = useProjectContext();
  const [days, setDays] = useState<number>(30);
  const stats = useQuery({ queryKey: keys.stats(slug, days), queryFn: () => api.stats(slug, days) });

  if (project.isError)
    return (
      <div className="page">
        <ErrorState error={project.error} onRetry={() => void project.refetch()} />
      </div>
    );

  return (
    <div className="page">
      <PageHeader
        title={project.data?.name ?? t.overview.title}
        lead={project.data?.repoUrl ?? undefined}
        actions={
          <label className="inline-select">
            <span className="visually-hidden">{t.overview.windowLabel}</span>
            <Select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label={t.overview.windowLabel}>
              {WINDOWS.map((d) => (
                <option key={d} value={d}>
                  {t.overview.window(d)}
                </option>
              ))}
            </Select>
          </label>
        }
      />
      {stats.isPending ? (
        <>
          <div className="kpis kpis--loading">
            <Skeleton lines={2} />
          </div>
          <Skeleton lines={6} height={20} />
        </>
      ) : stats.isError ? (
        <ErrorState error={stats.error} onRetry={() => void stats.refetch()} />
      ) : stats.data.runs === 0 && days === 30 ? (
        <GettingStarted slug={slug} />
      ) : (
        <>
          <KpiTiles stats={stats.data} />
          <Section title={t.overview.chartTitle}>
            <DailyChart daily={stats.data.daily} days={stats.data.days} />
          </Section>
        </>
      )}
      <Section
        title={t.overview.attentionTitle}
        lead={t.overview.attentionLead}
        actions={
          <Link className="link" to={`/p/${slug}/runs`}>
            {t.overview.viewAll}
          </Link>
        }
        flush
      >
        <NeedsAttention slug={slug} />
      </Section>
    </div>
  );
}
