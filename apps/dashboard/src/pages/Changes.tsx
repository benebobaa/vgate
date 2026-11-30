/** Changes: the pull requests and branches whose evidence reached vgate, and how each ended. The manager's view. */
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import { api, keys } from '../api/endpoints.ts';
import type { ChangeState, ChangeSummary } from '../api/types.ts';
import { useProjectContext } from '../auth.tsx';
import { ToneBadge } from '../components/Badges.tsx';
import { Icon } from '../components/Icon.tsx';
import { Button, EmptyState, ErrorState, PageHeader, RelativeTime, SkeletonRows } from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import { INTL_TAG } from '../i18n/locale.ts';
import { changeCost, duration, uniqueById } from '../lib/kpis.ts';
import type { Tone } from '../lib/outcome.ts';

export const STATES: readonly ChangeState[] = ['open', 'accepted', 'rejected'];
export const STATE_TONE: Record<ChangeState, Tone> = { open: 'neutral', accepted: 'passed', rejected: 'failed' };

export function isChangeState(value: string | null): value is ChangeState {
  return value !== null && (STATES as readonly string[]).includes(value);
}

/** The small facts of a change, shared by the list and the detail page. */
export function ChangeFacts({ change }: { change: ChangeSummary }) {
  const { t, fmt, locale } = useI18n();
  const cost = changeCost(INTL_TAG[locale], change.costUsd);
  return (
    <>
      {change.pullRequest?.number ? (
        <span className="change__ref">
          <Icon name="pr" size={13} />
          {t.runs.pr(change.pullRequest.number)}
        </span>
      ) : change.branch ? (
        <span className="change__ref">
          <Icon name="branch" size={13} />
          {change.branch}
        </span>
      ) : null}
      <span className="change__fact">{t.changes.runs(change.runs)}</span>
      {change.humanReviewHours !== null && change.humanReviewHours !== undefined && (
        <span className="change__fact">
          <Icon name="user" size={13} />
          {change.humanReviewHours === 0
            ? t.changes.reviewNobody
            : t.changes.reviewHours(duration(INTL_TAG[locale], change.humanReviewHours))}
        </span>
      )}
      <span className="change__fact" title={t.changes.cost}>
        {cost ?? <span className="muted">{t.changes.notMeasured}</span>}
      </span>
      <span className="change__fact muted">
        {t.changes.lastRun} <RelativeTime iso={change.lastRunAt} />
      </span>
      <span className="visually-hidden">{fmt.dateTime(change.lastRunAt)}</span>
    </>
  );
}

export function ChangeBadges({ change }: { change: ChangeSummary }) {
  const { t } = useI18n();
  return (
    <>
      <ToneBadge tone={STATE_TONE[change.state]} size="sm">
        {t.changes.state[change.state]}
      </ToneBadge>
      {change.reworked && (
        <ToneBadge tone="attention" size="sm" title={t.changes.reworkedHint}>
          {t.changes.reworked}
        </ToneBadge>
      )}
      {change.manualOnly && (
        <span className="badge badge--sm badge--manual-only" title={t.changes.manualOnlyHint}>
          <Icon name="hand" size={14} />
          {t.changes.manualOnly}
        </span>
      )}
      {change.revert && (
        <span className="badge badge--sm badge--revert" title={t.changes.revertHint}>
          <Icon name="chevronLeft" size={14} />
          {t.changes.revert}
        </span>
      )}
    </>
  );
}

export function Changes() {
  const { t } = useI18n();
  const { slug } = useProjectContext();
  const [params, setParams] = useSearchParams();
  const raw = params.get('state');
  const state = isChangeState(raw) ? raw : undefined;
  const changes = useInfiniteQuery({
    queryKey: keys.changes(slug, state),
    queryFn: ({ pageParam }) => api.changes(slug, { state, cursor: pageParam, limit: 50 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = uniqueById(changes.data?.pages.flatMap((p) => p.items) ?? []);
  const setState = (next: ChangeState | undefined) => setParams(next ? { state: next } : {}, { replace: false });

  return (
    <div className="page">
      <PageHeader title={t.changes.title} lead={t.changes.lead} />
      <p className="changes__rule muted">{t.changes.stateHint}</p>
      <div className="segmented segmented--wide" role="group" aria-label={t.changes.filter}>
        <button type="button" className="segmented__btn" aria-pressed={!state} onClick={() => setState(undefined)}>
          {t.changes.all}
        </button>
        {STATES.map((s) => (
          <button
            key={s}
            type="button"
            className="segmented__btn"
            aria-pressed={state === s}
            onClick={() => setState(s)}
          >
            {t.changes.state[s]}
          </button>
        ))}
      </div>
      {changes.isPending ? (
        <div className="panel panel--flush">
          <SkeletonRows rows={6} />
        </div>
      ) : changes.isError ? (
        <ErrorState error={changes.error} onRetry={() => void changes.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState icon="pr" title={state ? t.changes.emptyFiltered : t.changes.empty}>
          <p>{t.changes.emptyHint}</p>
        </EmptyState>
      ) : (
        <div className="panel panel--flush">
          <ul className="change-list" aria-label={t.changes.title}>
            {items.map((change) => (
              <li key={change.id} className={`change change--${change.state}`}>
                <div className="change__badges">
                  <ChangeBadges change={change} />
                </div>
                <Link className="change__title" to={`/p/${slug}/changes/${encodeURIComponent(change.id)}`}>
                  {change.title}
                </Link>
                <div className="change__facts">
                  <ChangeFacts change={change} />
                </div>
              </li>
            ))}
          </ul>
          <div className="list-foot">
            {changes.hasNextPage ? (
              <Button onClick={() => void changes.fetchNextPage()} busy={changes.isFetchingNextPage}>
                {t.app.loadMore}
              </Button>
            ) : (
              <span className="muted">{t.app.endOfList}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
