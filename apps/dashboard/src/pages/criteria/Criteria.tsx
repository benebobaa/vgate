/**
 * Acceptance criteria of a project (docs/criteria.md): each service's stories and criteria from its newest completed
 * gate run on a branch, with the state the CLI judged, the tests behind it and the run that ran them. Nothing here
 * decides a state: a criterion is shown as proven only because the server says a test carrying its id passed in that
 * run, and an answer that contradicts itself is shown as such.
 */
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import type { ProjectCriteria } from '../../api/types.ts';
import { useProjectContext } from '../../auth.tsx';
import { Icon } from '../../components/Icon.tsx';
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Mono,
  Notice,
  PageHeader,
  Section,
  Select,
  SkeletonRows,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import {
  CRITERION_STATES,
  CRITERION_STATUSES,
  DEFAULT_BRANCH,
  activeFilters,
  criterionCount,
  filterStories,
  filtersFromSearch,
  headline,
  inconsistencies,
  storyIds,
  type CriteriaFilters,
} from '../../lib/criteria.ts';
import { SLUG_PATTERN } from '../../lib/manifest.ts';
import { RunFacts, ServiceBody, SummaryLine, UnknownIds } from './parts.tsx';

function Tile({
  label,
  value,
  hint,
  emphasis,
}: {
  label: string;
  value: string;
  hint: string;
  emphasis?: 'manual' | 'alert';
}) {
  return (
    <div className={`kpi${emphasis ? ` kpi--${emphasis}` : ''}`}>
      <dt className="kpi__label">{label}</dt>
      <dd className="kpi__value">{value}</dd>
      <dd className="kpi__hint">{hint}</dd>
    </div>
  );
}

export function Headline({ totals }: { totals: ProjectCriteria['totals'] }) {
  const { t, fmt } = useI18n();
  const h = headline(totals);
  return (
    <dl className="kpis kpis--changes crit-headline" aria-label={t.criteria.headline.label}>
      <Tile
        label={t.criteria.headline.accepted}
        value={fmt.number(h.accepted)}
        hint={t.criteria.headline.acceptedHint}
      />
      <Tile label={t.criteria.headline.proven} value={fmt.number(h.passed)} hint={t.criteria.headline.provenHint} />
      <Tile
        label={t.criteria.headline.manualShare}
        value={h.manualShare === null ? '—' : fmt.percent(h.manualShare)}
        hint={h.manualShare === null ? t.criteria.headline.manualShareNone : t.criteria.headline.manualShareHint}
        emphasis="manual"
      />
      <Tile
        label={t.criteria.headline.untested}
        value={fmt.number(h.untested)}
        hint={t.criteria.headline.untestedHint}
        emphasis={h.untested > 0 ? 'alert' : undefined}
      />
      <Tile
        label={t.criteria.headline.failed}
        value={fmt.number(h.failed)}
        hint={t.criteria.headline.failedHint}
        emphasis={h.failed > 0 ? 'alert' : undefined}
      />
    </dl>
  );
}

/** Warnings for an answer that contradicts itself: a state its tests do not back, a summary that is not the count. */
export function Contradictions({
  services,
  totals,
}: {
  services: ProjectCriteria['services'];
  totals?: ProjectCriteria['totals'];
}) {
  const { t } = useI18n();
  const found = inconsistencies(services, totals);
  if (found.length === 0) return null;
  return (
    <Notice tone="failed" title={t.criteria.inconsistentTitle}>
      <ul className="lines">
        {found.map((f, i) => (
          <li key={`${f.service}-${f.id}-${i}`}>
            {f.reason === 'state'
              ? t.criteria.inconsistentState(f.service, f.id)
              : f.reason === 'summary'
                ? t.criteria.inconsistentSummary(f.service)
                : t.criteria.inconsistentTotals}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

export function Criteria() {
  const { t } = useI18n();
  const { slug } = useProjectContext();
  const [params, setParams] = useSearchParams();
  const branch = params.get('branch')?.trim().slice(0, 255) || DEFAULT_BRANCH;
  const rawService = params.get('service')?.trim() ?? '';
  const service = SLUG_PATTERN.test(rawService) ? rawService : '';
  // The search box keeps its own text and mirrors it into the URL: the router answers a keystroke a moment later,
  // and a box that shows what the URL holds would lose the letters typed meanwhile. An address the box did not write
  // itself (Back, a link) replaces the text.
  const urlQ = params.get('q')?.slice(0, 200) ?? '';
  const [qDraft, setQDraft] = useState(urlQ);
  const [seenQ, setSeenQ] = useState(urlQ);
  const [written, setWritten] = useState<ReadonlySet<string>>(new Set());
  if (seenQ !== urlQ) {
    setSeenQ(urlQ);
    if (!written.has(urlQ)) {
      setQDraft(urlQ);
      setWritten(new Set());
    }
  }
  const filters = filtersFromSearch(params);
  if (qDraft.trim()) filters.q = qDraft;
  else delete filters.q;
  const [branchDraft, setBranchDraft] = useState(branch);
  // The branch in the box follows the URL (Back, a sidebar link) instead of keeping what was typed before.
  const [seenBranch, setSeenBranch] = useState(branch);
  if (seenBranch !== branch) {
    setSeenBranch(branch);
    setBranchDraft(branch);
  }

  const answer = useQuery({
    queryKey: keys.criteria(slug, branch, service),
    queryFn: () => api.criteria(slug, { branch, service: service || undefined }),
  });
  const facets = useQuery({ queryKey: keys.facets(slug), queryFn: () => api.facets(slug), retry: false });

  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const setFilter = (key: keyof CriteriaFilters, value: string) => setParam(key, value);
  const typeQ = (value: string) => {
    setQDraft(value);
    setWritten(new Set(written).add(value));
    setParam('q', value);
  };
  // Another service has other stories: a story chosen for the old one must not keep filtering the new one unseen.
  const changeService = (value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set('service', value);
    else next.delete('service');
    next.delete('story');
    setParams(next, { replace: true });
  };
  const clear = () => {
    const next = new URLSearchParams(params);
    for (const key of ['state', 'status', 'story', 'q']) next.delete(key);
    setQDraft('');
    setWritten(new Set());
    setParams(next, { replace: true });
  };
  const submitBranch = (event: FormEvent) => {
    event.preventDefault();
    const value = branchDraft.trim().slice(0, 255);
    setParam('branch', value && value !== DEFAULT_BRANCH ? value : '');
    if (!value) setBranchDraft(DEFAULT_BRANCH);
  };

  const services = answer.data?.services ?? [];
  // The chosen service and story are always options, so the boxes never say "all" while a filter is on.
  const serviceNames = [
    ...new Set([...(facets.data?.services ?? []), ...services.map((s) => s.service), ...(service ? [service] : [])]),
  ].sort();
  const stories = [...new Set([...storyIds(services), ...(filters.story ? [filters.story] : [])])].sort();
  const total = services.reduce((n, s) => n + criterionCount(s.stories), 0);
  const filtered = services.map((s) => ({ service: s, stories: filterStories(s.stories, filters) }));
  const shown = filtered.reduce((n, f) => n + criterionCount(f.stories), 0);
  const active = activeFilters(filters);

  return (
    <div className="page">
      <PageHeader title={t.criteria.title} lead={t.criteria.lead} />
      <Section title={t.criteria.filters}>
        <div className="crit-filters">
          <form className="crit-filters__branch" onSubmit={submitBranch} noValidate>
            <Field label={t.criteria.branch} hint={t.criteria.branchHint}>
              {(props) => (
                <Input
                  {...props}
                  value={branchDraft}
                  maxLength={255}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setBranchDraft(e.target.value)}
                />
              )}
            </Field>
            <Button type="submit" icon="chevronRight">
              {t.criteria.show}
            </Button>
          </form>
          <div className="crit-filters__grid">
            <Field label={t.criteria.service}>
              {(props) => (
                <Select {...props} value={service} onChange={(e) => changeService(e.target.value)}>
                  <option value="">{t.criteria.allServices}</option>
                  {serviceNames.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label={t.criteria.state}>
              {(props) => (
                <Select {...props} value={filters.state ?? ''} onChange={(e) => setFilter('state', e.target.value)}>
                  <option value="">{t.criteria.allStates}</option>
                  {CRITERION_STATES.map((state) => (
                    <option key={state} value={state}>
                      {t.criteria.states[state]}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label={t.criteria.status}>
              {(props) => (
                <Select {...props} value={filters.status ?? ''} onChange={(e) => setFilter('status', e.target.value)}>
                  <option value="">{t.criteria.allStatuses}</option>
                  {CRITERION_STATUSES.map((status) => (
                    <option key={status} value={status}>
                      {t.criteria.statuses[status]}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label={t.criteria.story}>
              {(props) => (
                <Select {...props} value={filters.story ?? ''} onChange={(e) => setFilter('story', e.target.value)}>
                  <option value="">{t.criteria.allStories}</option>
                  {stories.map((story) => (
                    <option key={story} value={story}>
                      {story}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label={t.criteria.search} hint={t.criteria.searchHint} className="crit-filters__search">
              {(props) => (
                <Input
                  {...props}
                  type="search"
                  value={qDraft}
                  maxLength={200}
                  autoComplete="off"
                  onChange={(e) => typeQ(e.target.value)}
                />
              )}
            </Field>
          </div>
          {active > 0 && (
            <div>
              <Button size="sm" variant="ghost" icon="cross" onClick={clear}>
                {t.criteria.clear}
              </Button>
            </div>
          )}
        </div>
      </Section>

      {answer.isPending ? (
        <SkeletonRows rows={4} />
      ) : answer.isError ? (
        <ErrorState error={answer.error} onRetry={() => void answer.refetch()} />
      ) : (
        <>
          <Headline totals={answer.data.totals} />
          <p className="visually-hidden" aria-live="polite">
            {t.criteria.count(shown)}
          </p>
          <Contradictions services={services} totals={answer.data.totals} />
          {services.length === 0 ? (
            <EmptyState icon="list" title={t.criteria.empty}>
              <p>{t.criteria.emptyFor(branch)}</p>
              <p>
                {t.criteria.emptyHint} <Mono>{t.criteria.docsPath}</Mono>.
              </p>
            </EmptyState>
          ) : (
            <>
              <p className="crit-count muted">
                <Icon name="filter" size={14} /> {t.criteria.showing(shown, total)}
              </p>
              {active > 0 && shown === 0 && (
                <EmptyState icon="search" title={t.criteria.noMatches}>
                  <Button size="sm" onClick={clear}>
                    {t.criteria.clear}
                  </Button>
                </EmptyState>
              )}
              {filtered.map(({ service: svc, stories: shownStories }) => {
                // While filtering, a service with nothing left is left out; without filters it always shows, even
                // when its newest gate run carries no criteria (that is something to say, not to hide).
                if (active > 0 && shownStories.length === 0) return null;
                return (
                  <Section key={svc.service} title={svc.service} lead={<SummaryLine summary={svc.summary} />}>
                    <div className="stack">
                      <RunFacts service={svc} slug={slug} />
                      <UnknownIds items={svc.unknown} />
                      {svc.stories.length === 0 && svc.runId ? (
                        <p className="crit-empty">{t.criteria.noCriteriaForService}</p>
                      ) : (
                        <ServiceBody service={svc} stories={shownStories} slug={slug} level={3} />
                      )}
                    </div>
                  </Section>
                );
              })}
            </>
          )}
        </>
      )}
    </div>
  );
}
