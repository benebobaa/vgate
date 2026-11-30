import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, keys } from '../api/endpoints.ts';
import type { Kpis, RunSummary, Stats } from '../api/types.ts';
import { can, useProjectContext } from '../auth.tsx';
import { CopyField } from '../components/CopyField.tsx';
import { DailyChart } from '../components/DailyChart.tsx';
import { RunRow } from '../components/RunRow.tsx';
import { EmptyState, ErrorState, PageHeader, Section, Select, Skeleton, SkeletonRows } from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import { INTL_TAG } from '../i18n/locale.ts';
import { costView, duration, hasActivity, ratio, usd } from '../lib/kpis.ts';
import { TrendChart } from '../components/TrendChart.tsx';
import { Icon } from '../components/Icon.tsx';
import { SpendBar, useAgentPolicy } from './agents/parts.tsx';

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
  emphasis?: 'manual' | 'alert' | 'muted';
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

/** The five change-level KPIs, each with a sentence a manager can read without knowing vgate. */
function ChangeKpis({ kpis }: { kpis: Kpis }) {
  const { t, fmt, locale } = useI18n();
  const tag = INTL_TAG[locale];
  const cost = costView(kpis.cost);
  const reviewKnown = kpis.humanReview.medianHours !== null;
  return (
    <dl className="kpis kpis--changes">
      <Kpi
        label={t.kpi.accepted}
        value={fmt.number(kpis.accepted)}
        hint={t.kpi.acceptedHint(kpis.accepted, kpis.changes, ratio(tag, kpis.acceptanceRate))}
      />
      <Kpi
        label={t.kpi.review}
        value={duration(tag, kpis.humanReview.medianHours)}
        hint={reviewKnown ? t.kpi.reviewHint(ratio(tag, kpis.humanReview.unattendedShare)) : t.kpi.reviewNone}
      />
      <Kpi label={t.kpi.rework} value={ratio(tag, kpis.reworkRate)} hint={t.kpi.reworkHint} />
      <Kpi
        label={t.kpi.reverts}
        value={t.kpi.revertsValue(kpis.reverts, kpis.escapedDefects)}
        hint={t.kpi.revertsHint(kpis.reverts, kpis.escapedDefects)}
        emphasis={kpis.escapedDefects > 0 ? 'alert' : undefined}
      />
      <Kpi
        label={t.kpi.cost}
        value={cost.kind === 'measured' ? usd(tag, cost.perChangeUsd) : t.kpi.costNotMeasured}
        hint={
          cost.kind === 'measured'
            ? t.kpi.costHint(cost.measured, usd(tag, cost.totalUsd))
            : cost.kind === 'no-accepted'
              ? t.kpi.costNoAccepted
              : t.kpi.costNotMeasuredHint
        }
        emphasis={cost.kind === 'measured' ? undefined : 'muted'}
      />
    </dl>
  );
}

const TREND: Array<{ key: 'accepted' | 'reworked' | 'reverts' | 'escapedDefects'; color: string; dash?: string }> = [
  { key: 'accepted', color: 'var(--chart-passed)' },
  { key: 'reworked', color: 'var(--chart-attention)', dash: '6 4' },
  { key: 'reverts', color: 'var(--accent)', dash: '2 3' },
  { key: 'escapedDefects', color: 'var(--chart-failed)', dash: '10 3 2 3' },
];

function ChangeTrends({ kpis }: { kpis: Kpis }) {
  const { t, fmt, locale } = useI18n();
  const tag = INTL_TAG[locale];
  const rows = kpis.weekly.map((w) => ({
    x: w.weekStart,
    label: fmt.date(w.weekStart),
    values: {
      accepted: w.accepted,
      reworked: w.reworked,
      reverts: w.reverts,
      escapedDefects: w.escapedDefects,
      costUsd: w.costUsd,
    },
  }));
  const measured = kpis.cost.measuredChanges > 0;
  return (
    <>
      <Section title={t.kpi.trendTitle}>
        <TrendChart
          rows={rows}
          series={TREND.map((s) => ({ ...s, label: t.kpi.series[s.key] }))}
          title={t.kpi.trendTitle}
          desc={t.kpi.trendDesc}
          format={(n) => fmt.number(n)}
          xHeader={t.kpi.week}
        />
      </Section>
      {measured && (
        <Section title={t.kpi.costTrendTitle}>
          <TrendChart
            kind="bar"
            rows={rows}
            series={[{ key: 'costUsd', label: t.kpi.series.costUsd, color: 'var(--chart-neutral)' }]}
            title={t.kpi.costTrendTitle}
            desc={t.kpi.costTrendDesc}
            format={(n) => usd(tag, n)}
            xHeader={t.kpi.week}
          />
        </Section>
      )}
    </>
  );
}

/** Today's agent spend against the daily cap, beside the cost KPI: only when the project lets agents work. */
function AgentSpend({ slug }: { slug: string }) {
  const { t } = useI18n();
  const policy = useAgentPolicy(slug);
  const p = policy.data;
  if (!p?.enabled) return null;
  return (
    <div className={`agent-spend${p.stopped ? ' agent-spend--stopped' : ''}`}>
      <span className="agent-spend__label">
        <Icon name="agent" size={15} />
        {t.overview.agentSpend}
      </span>
      <SpendBar spent={p.spentTodayUsd} limit={p.dailyUsdCap} compact />
      {p.stopped && (
        <span className="agent-spend__stopped">
          <Icon name="stop" size={14} />
          {t.overview.agentSpendStopped}
        </span>
      )}
      <Link className="link agent-spend__link" to={`/p/${slug}/agents`}>
        {t.overview.agentSpendOpen}
      </Link>
    </div>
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
  const kpis = useQuery({ queryKey: keys.kpis(slug, days), queryFn: () => api.kpis(slug, days) });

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
          <section className="overview-block" aria-labelledby="kpi-title">
            <div className="overview-block__head">
              <h2 id="kpi-title">{t.kpi.title}</h2>
              <p className="panel__lead">{t.kpi.lead}</p>
            </div>
            {kpis.isPending ? (
              <div className="kpis kpis--loading">
                <Skeleton lines={2} />
              </div>
            ) : kpis.isError ? (
              <ErrorState error={kpis.error} onRetry={() => void kpis.refetch()} />
            ) : (
              <ChangeKpis kpis={kpis.data} />
            )}
            <AgentSpend slug={slug} />
          </section>
          {kpis.isSuccess && hasActivity(kpis.data.weekly) && <ChangeTrends kpis={kpis.data} />}
          <section className="overview-block" aria-labelledby="evidence-title">
            <div className="overview-block__head">
              <h2 id="evidence-title">{t.kpi.evidenceTitle}</h2>
              <p className="panel__lead">{t.kpi.evidenceLead}</p>
            </div>
            <KpiTiles stats={stats.data} />
          </section>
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
