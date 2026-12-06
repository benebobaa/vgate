/**
 * Cross-service journeys of a project (docs/journeys.md): each journey's newest completed run on a branch, with the
 * verdict the CLI judged, the members it ran with, the wiring between them and the tests a shared environment did not
 * run. Nothing here decides a verdict: a journey is shown as passed only when the server says so AND nothing in its
 * own evidence says otherwise (a partial run, an edge that is breaking, unknown or UNEXERCISED).
 */
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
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
  DEFAULT_BRANCH,
  duplicates,
  filterRuns,
  headline,
  journeyFromSearch,
  journeyStatus,
} from '../../lib/journeys.ts';
import { useProjectContext } from '../../auth.tsx';
import { JourneyEvidence, StatusBadge } from './parts.tsx';

function Tile({ label, value, hint, emphasis }: { label: string; value: string; hint: string; emphasis?: 'alert' }) {
  return (
    <div className={`kpi${emphasis ? ` kpi--${emphasis}` : ''}`}>
      <dt className="kpi__label">{label}</dt>
      <dd className="kpi__value">{value}</dd>
      <dd className="kpi__hint">{hint}</dd>
    </div>
  );
}

export function Journeys() {
  const { t, fmt } = useI18n();
  const { slug } = useProjectContext();
  const [params, setParams] = useSearchParams();
  const branch = params.get('branch')?.trim().slice(0, 255) || DEFAULT_BRANCH;
  const journey = journeyFromSearch(params.get('journey'));
  const [branchDraft, setBranchDraft] = useState(branch);
  // The branch in the box follows the URL (Back, a sidebar link) instead of keeping what was typed before.
  const [seenBranch, setSeenBranch] = useState(branch);
  if (seenBranch !== branch) {
    setSeenBranch(branch);
    setBranchDraft(branch);
  }

  const answer = useQuery({
    queryKey: keys.journeys(slug, branch),
    queryFn: () => api.journeys(slug, { branch }),
  });

  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const submitBranch = (event: FormEvent) => {
    event.preventDefault();
    const value = branchDraft.trim().slice(0, 255);
    setParam('branch', value && value !== DEFAULT_BRANCH ? value : '');
    if (!value) setBranchDraft(DEFAULT_BRANCH);
  };

  const runs = answer.data?.journeys ?? [];
  // The chosen journey is always an option, so the box never says "all" while a filter is on.
  const names = [...new Set([...runs.map((r) => r.journey), ...(journey ? [journey] : [])])].sort();
  const shown = filterRuns(runs, journey);
  const h = headline(runs);
  const twice = duplicates(runs);

  return (
    <div className="page">
      <PageHeader title={t.journeys.title} lead={t.journeys.lead} />
      <Section title={t.journeys.filters}>
        <div className="crit-filters">
          <form className="crit-filters__branch" onSubmit={submitBranch} noValidate>
            <Field label={t.journeys.branch} hint={t.journeys.branchHint}>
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
              {t.journeys.show}
            </Button>
          </form>
          <div className="jr-filter">
            <Field label={t.journeys.journey}>
              {(props) => (
                <Select {...props} value={journey} onChange={(e) => setParam('journey', e.target.value)}>
                  <option value="">{t.journeys.allJourneys}</option>
                  {names.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            {journey && (
              <Button size="sm" variant="ghost" icon="cross" onClick={() => setParam('journey', '')}>
                {t.journeys.clear}
              </Button>
            )}
          </div>
        </div>
      </Section>

      {answer.isPending ? (
        <SkeletonRows rows={4} />
      ) : answer.isError ? (
        <ErrorState error={answer.error} onRetry={() => void answer.refetch()} />
      ) : (
        <>
          <dl className="kpis kpis--changes jr-headline" aria-label={t.journeys.headline.label}>
            <Tile label={t.journeys.headline.total} value={fmt.number(h.total)} hint={t.journeys.headline.totalHint} />
            <Tile
              label={t.journeys.headline.passed}
              value={fmt.number(h.passed)}
              hint={t.journeys.headline.passedHint}
            />
            <Tile
              label={t.journeys.headline.unconfirmed}
              value={fmt.number(h.unconfirmed)}
              hint={t.journeys.headline.unconfirmedHint}
              emphasis={h.unconfirmed > 0 ? 'alert' : undefined}
            />
            <Tile
              label={t.journeys.headline.failed}
              value={fmt.number(h.failed)}
              hint={t.journeys.headline.failedHint}
              emphasis={h.failed > 0 ? 'alert' : undefined}
            />
            <Tile
              label={t.journeys.headline.other}
              value={fmt.number(h.other)}
              hint={t.journeys.headline.otherHint}
              emphasis={h.other > 0 ? 'alert' : undefined}
            />
          </dl>
          <p className="visually-hidden" aria-live="polite">
            {t.journeys.count(shown.length)}
          </p>
          {twice.length > 0 && (
            <Notice tone="failed" title={t.journeys.inconsistentTitle}>
              <ul className="lines">
                {twice.map((name) => (
                  <li key={name}>{t.journeys.inconsistentDuplicate(name)}</li>
                ))}
              </ul>
            </Notice>
          )}
          {runs.length === 0 ? (
            <EmptyState icon="layers" title={t.journeys.empty}>
              <p>{t.journeys.emptyFor(branch)}</p>
              <p>
                {t.journeys.emptyHint} <Mono>{t.journeys.docsPath}</Mono>.
              </p>
            </EmptyState>
          ) : (
            <>
              <p className="crit-count muted">
                <Icon name="filter" size={14} /> {t.journeys.showing(shown.length, runs.length)}
              </p>
              {shown.length === 0 && (
                <EmptyState icon="search" title={t.journeys.noMatches}>
                  <Button size="sm" onClick={() => setParam('journey', '')}>
                    {t.journeys.clear}
                  </Button>
                </EmptyState>
              )}
              {shown.map((run) => (
                <Section
                  key={run.journey}
                  title={run.journey}
                  lead={<StatusBadge status={journeyStatus(run).status} />}
                >
                  <JourneyEvidence run={run} slug={slug} level={3} />
                </Section>
              ))}
            </>
          )}
        </>
      )}
    </div>
  );
}
