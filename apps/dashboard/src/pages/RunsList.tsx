import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { BUNDLE_KINDS, OUTCOMES } from '@vgate/schema';
import { api, keys } from '../api/endpoints.ts';
import { useProjectContext } from '../auth.tsx';
import { Icon } from '../components/Icon.tsx';
import { RunRow } from '../components/RunRow.tsx';
import { Button, EmptyState, ErrorState, Input, PageHeader, Select, SkeletonRows } from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import {
  APPROVALS,
  ORIGINS,
  activeCount,
  filtersFromSearch,
  searchFromFilters,
  type Filters,
  type FilterKey,
} from '../lib/filters.ts';
import { GettingStarted } from './ProjectOverview.tsx';

const PAGE = 50;
type TextKey = Extract<FilterKey, 'service' | 'stage' | 'branch' | 'commit'>;
const TEXT_KEYS: TextKey[] = ['service', 'stage', 'branch', 'commit'];

export function RunsList() {
  const { t } = useI18n();
  const { slug } = useProjectContext();
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => filtersFromSearch(params), [params]);
  const [draft, setDraft] = useState<Record<TextKey, string>>(() => textDraft(filters));
  const [open, setOpen] = useState(false);

  // Keep the text boxes in step when the URL changes from elsewhere (back button, a shared link, "clear").
  const [synced, setSynced] = useState(filters);
  if (synced !== filters) {
    setSynced(filters);
    setDraft(textDraft(filters));
  }

  const apply = (next: Filters) => setParams(searchFromFilters(next), { replace: false });

  // Text filters apply after a short pause in typing; an invalid commit prefix waits until it is valid.
  useEffect(() => {
    const handle = window.setTimeout(() => {
      const next: Filters = { ...filters };
      let changed = false;
      for (const key of TEXT_KEYS) {
        const value = draft[key].trim() || undefined;
        if (key === 'commit' && value && !/^[0-9a-f]{7,64}$/i.test(value)) continue;
        if ((next[key] ?? undefined) !== (key === 'commit' ? value?.toLowerCase() : value)) {
          next[key] = key === 'commit' ? value?.toLowerCase() : value;
          changed = true;
        }
      }
      if (changed) apply(next);
    }, 450);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  const facets = useQuery({
    queryKey: keys.facets(slug),
    queryFn: () => api.facets(slug),
    retry: false,
    staleTime: 60_000,
  });
  const runs = useInfiniteQuery({
    queryKey: keys.runs(slug, filters),
    queryFn: ({ pageParam }) => api.runs(slug, { ...filters, limit: PAGE, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  const items = runs.data?.pages.flatMap((page) => page.items) ?? [];
  const count = activeCount(filters);
  // Suggestions for the text filters: the project's facets, plus whatever the loaded runs show.
  const facetKey = { service: 'services', stage: 'stages', branch: 'branches' } as const;
  const known = (key: 'service' | 'stage' | 'branch') =>
    [
      ...new Set([
        ...(facets.data?.[facetKey[key]] ?? []),
        ...items.map((run) => (key === 'branch' ? run.commit.branch : run[key])),
      ]),
    ].filter((v): v is string => !!v);
  const commitInvalid = draft.commit.trim() !== '' && !/^[0-9a-f]{7,64}$/i.test(draft.commit.trim());

  const select = (
    key: 'kind' | 'outcome' | 'origin' | 'approval',
    options: readonly string[],
    label: string,
    names: Record<string, string>,
  ) => (
    <label className="filter">
      <span className="filter__label">{label}</span>
      <Select value={filters[key] ?? ''} onChange={(e) => apply({ ...filters, [key]: e.target.value || undefined })}>
        <option value="">{t.runs.any}</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {names[o] ?? o}
          </option>
        ))}
      </Select>
    </label>
  );

  const text = (key: TextKey, label: string, list?: string[]) => (
    <label className="filter">
      <span className="filter__label">{label}</span>
      <Input
        value={draft[key]}
        onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
        list={list ? `known-${key}` : undefined}
        spellCheck={false}
        autoComplete="off"
        inputMode={key === 'commit' ? 'text' : undefined}
        placeholder={key === 'commit' ? t.runs.commitHint : undefined}
        aria-invalid={key === 'commit' && commitInvalid ? true : undefined}
        className={key === 'commit' ? 'mono-input' : undefined}
      />
      {list && (
        <datalist id={`known-${key}`}>
          {list.map((v) => (
            <option key={v} value={v} />
          ))}
        </datalist>
      )}
    </label>
  );

  return (
    <div className="page">
      <PageHeader title={t.runs.title} lead={t.runs.lead} />
      <section className="filters" aria-label={t.runs.filters}>
        <button
          type="button"
          className="filters__toggle"
          aria-expanded={open}
          aria-controls="run-filters"
          onClick={() => setOpen((v) => !v)}
        >
          <Icon name="filter" size={15} />
          {t.runs.filters}
          {count > 0 && <span className="count">{count}</span>}
          <Icon name="chevronDown" size={14} />
        </button>
        <div id="run-filters" className={`filters__grid${open ? ' filters__grid--open' : ''}`}>
          {select('outcome', OUTCOMES, t.runs.outcome, t.outcome)}
          {select('approval', APPROVALS, t.runs.approval, t.approval)}
          {select('origin', ORIGINS, t.runs.origin, { runner: t.runs.originRunner, manual: t.runs.originManual })}
          {select('kind', BUNDLE_KINDS, t.runs.kind, t.kind)}
          {text('service', t.runs.service, known('service'))}
          {text('stage', t.runs.stage, known('stage'))}
          {text('branch', t.runs.branch, known('branch'))}
          {text('commit', t.runs.commit)}
          {count > 0 && (
            <div className="filters__clear">
              <Button size="sm" variant="ghost" icon="cross" onClick={() => apply({})}>
                {t.runs.clear}
              </Button>
            </div>
          )}
        </div>
      </section>
      <p className="visually-hidden" aria-live="polite">
        {runs.isSuccess ? `${t.runs.count(items.length)}${count ? `, ${t.runs.activeFilters(count)}` : ''}` : ''}
      </p>
      {runs.isPending ? (
        <div className="panel panel--flush">
          <SkeletonRows rows={8} />
        </div>
      ) : runs.isError ? (
        <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />
      ) : items.length === 0 ? (
        count > 0 ? (
          <EmptyState
            icon="filter"
            title={t.runs.empty}
            action={
              <Button onClick={() => apply({})} icon="cross">
                {t.runs.clear}
              </Button>
            }
          >
            <p>{t.runs.emptyHint}</p>
          </EmptyState>
        ) : (
          <GettingStarted slug={slug} />
        )
      ) : (
        <div className="panel panel--flush">
          <ul className="run-list" aria-label={t.runs.title}>
            {items.map((run) => (
              <RunRow key={run.id} run={run} slug={slug} />
            ))}
          </ul>
          <div className="list-foot">
            {runs.hasNextPage ? (
              <Button onClick={() => void runs.fetchNextPage()} busy={runs.isFetchingNextPage}>
                {runs.isFetchingNextPage ? t.app.loadingMore : t.app.loadMore}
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

function textDraft(filters: Filters): Record<TextKey, string> {
  return {
    service: filters.service ?? '',
    stage: filters.stage ?? '',
    branch: filters.branch ?? '',
    commit: filters.commit ?? '',
  };
}
