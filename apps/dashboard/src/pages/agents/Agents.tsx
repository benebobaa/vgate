/**
 * Agents: the project's agent jobs, newest first, filtered by state and kind in the URL. While any job is queued or
 * running the list refreshes itself, so a person watching sees it move without reloading.
 */
import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import type { Job, JobKind, JobState } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { Chip, OutcomeBadge } from '../../components/Badges.tsx';
import { Icon } from '../../components/Icon.tsx';
import {
  Button,
  EmptyState,
  ErrorState,
  Notice,
  PageHeader,
  RelativeTime,
  Select,
  SkeletonRows,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { JOB_KINDS, JOB_STATES, agentLabel, isActive, isJobKind, isJobState, unsandboxed } from '../../lib/agents.ts';
import { uniqueById } from '../../lib/kpis.ts';
import { NewJobDialog } from './NewJobDialog.tsx';
import {
  JobStateBadge,
  PolicyBanner,
  ResultBadges,
  SpendBar,
  UnsandboxedBadge,
  jobTitle,
  useAgentPolicy,
} from './parts.tsx';

/** How often a list or a job with work in flight asks again. */
export const LIVE_MS = 5000;

function JobRow({ job, slug }: { job: Job; slug: string }) {
  const { t } = useI18n();
  const agent = agentLabel(job.runner);
  return (
    <li className={`job job--${job.state}`}>
      <div className="job__state">
        <JobStateBadge job={job} />
      </div>
      <div className="job__main">
        <div className="job__chips">
          <Chip>{t.agents.kindShort[job.kind]}</Chip>
          {job.result && <OutcomeBadge outcome={job.result.outcome} size="sm" />}
          <ResultBadges job={job} />
          {unsandboxed(job) && <UnsandboxedBadge />}
        </div>
        <Link className="job__title" to={`/p/${slug}/agents/${job.id}`}>
          {jobTitle(job, t)}
        </Link>
        <p className="job__who">
          <Icon name="agent" size={13} />
          {job.runner?.name ? (
            agent ? (
              t.agents.runnerAgent(job.runner.name, agent)
            ) : (
              job.runner.name
            )
          ) : (
            <span className="muted">{t.agents.noRunner}</span>
          )}
        </p>
      </div>
      <div className="job__spend">
        <SpendBar spent={job.spentUsd ?? job.result?.costUsd} limit={job.budget.maxUsd} compact />
      </div>
      <div className="job__time">
        {job.finishedAt ? (
          <span>
            {t.agents.finished} <RelativeTime iso={job.finishedAt} />
          </span>
        ) : job.startedAt ? (
          <span>
            {t.agents.started} <RelativeTime iso={job.startedAt} />
          </span>
        ) : (
          <span>
            {t.agents.created} <RelativeTime iso={job.createdAt} />
          </span>
        )}
      </div>
    </li>
  );
}

export function Agents() {
  const { t } = useI18n();
  const { slug, role, manage } = useProjectContext();
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(false);
  const rawState = params.get('state');
  const rawKind = params.get('kind');
  const state = isJobState(rawState) ? rawState : undefined;
  const kind = isJobKind(rawKind) ? rawKind : undefined;
  const policy = useAgentPolicy(slug);
  const jobs = useInfiniteQuery({
    queryKey: keys.jobs(slug, { state, kind }),
    queryFn: ({ pageParam }) => api.jobs(slug, { state, kind, cursor: pageParam, limit: 50 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: (query) => (query.state.data?.pages.some((p) => p.items.some(isActive)) ? LIVE_MS : false),
  });
  const items = uniqueById(jobs.data?.pages.flatMap((p) => p.items) ?? []);
  const live = items.some(isActive);
  const canRun = can.runAgents(role ?? manage);
  /** Changes one filter on top of the URL as it is now (not as this render saw it: two quick changes both count). */
  const set = (next: { state?: JobState | null; kind?: JobKind | null }) =>
    setParams((current) => {
      const search = new URLSearchParams();
      const nextState = next.state === undefined ? current.get('state') : next.state;
      const nextKind = next.kind === undefined ? current.get('kind') : next.kind;
      if (nextState) search.set('state', nextState);
      if (nextKind) search.set('kind', nextKind);
      return search;
    });
  const filtered = !!state || !!kind;
  const action = canRun ? (
    <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
      {t.agents.newJob}
    </Button>
  ) : undefined;
  const p = policy.data;

  return (
    <div className="page">
      <PageHeader title={t.agents.title} lead={t.agents.lead} actions={action} />
      {p && (
        <PolicyBanner policy={p} slug={slug} settingsLink={can.stopAgents(manage) || can.manageAgentPolicy(manage)} />
      )}
      {p?.enabled && (
        <div className="spend-today">
          <SpendBar spent={p.spentTodayUsd} limit={p.dailyUsdCap} label={t.agents.spendToday} />
          {p.dailyUsdCap === 0 && <span className="muted">({t.agents.noCap})</span>}
        </div>
      )}
      {!canRun && <Notice tone="info">{t.agents.notAllowedCreate}</Notice>}
      <section className="job-filters" aria-label={t.agents.filters}>
        <div className="segmented segmented--wide" role="group" aria-label={t.agents.stateFilter}>
          <button type="button" className="segmented__btn" aria-pressed={!state} onClick={() => set({ state: null })}>
            {t.agents.all}
          </button>
          {JOB_STATES.map((s) => (
            <button
              key={s}
              type="button"
              className="segmented__btn"
              aria-pressed={state === s}
              onClick={() => set({ state: s })}
            >
              {t.agents.state[s]}
            </button>
          ))}
        </div>
        <label className="inline-select">
          <span className="visually-hidden">{t.agents.kindFilter}</span>
          <Select
            value={kind ?? ''}
            aria-label={t.agents.kindFilter}
            onChange={(e) => set({ kind: isJobKind(e.target.value) ? e.target.value : null })}
          >
            <option value="">{t.agents.anyKind}</option>
            {JOB_KINDS.map((k) => (
              <option key={k} value={k}>
                {t.agents.kind[k]}
              </option>
            ))}
          </Select>
        </label>
        {live && (
          <span className="live" role="status">
            <span className="pulse" aria-hidden="true" />
            {t.agents.live}
          </span>
        )}
      </section>
      <p className="visually-hidden" aria-live="polite">
        {jobs.isSuccess ? t.agents.count(items.length) : ''}
      </p>
      {jobs.isPending ? (
        <div className="panel panel--flush">
          <SkeletonRows rows={5} />
        </div>
      ) : jobs.isError ? (
        <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState
          icon="agent"
          title={filtered ? t.agents.emptyFiltered : t.agents.empty}
          action={
            filtered ? (
              <Button icon="cross" onClick={() => set({ state: null, kind: null })}>
                {t.agents.clearFilters}
              </Button>
            ) : (
              action
            )
          }
        >
          {!filtered && <p>{t.agents.emptyHint}</p>}
        </EmptyState>
      ) : (
        <div className="panel panel--flush">
          <ul className="job-list" aria-label={t.agents.title}>
            {items.map((job) => (
              <JobRow key={job.id} job={job} slug={slug} />
            ))}
          </ul>
          <div className="list-foot">
            {jobs.hasNextPage ? (
              <Button onClick={() => void jobs.fetchNextPage()} busy={jobs.isFetchingNextPage}>
                {t.app.loadMore}
              </Button>
            ) : (
              <span className="muted">{t.app.endOfList}</span>
            )}
          </div>
        </div>
      )}
      <NewJobDialog slug={slug} open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}
