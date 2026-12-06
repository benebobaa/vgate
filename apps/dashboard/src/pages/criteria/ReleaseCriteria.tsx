/**
 * A release's acceptance criteria, per stage it has reached (docs/criteria.md): for each service, the gate run on the
 * release's own build digest, its criteria with their tests, and for manual criteria the manual runs that evidence
 * them. `met` is the server's `requireCriteria` rule; this page never shows a green "met" over evidence with gaps.
 * The same blocks make the printed report (print view) and the CSV export.
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import type { ReleaseCriteria as ReleaseCriteriaAnswer, StageCriteria } from '../../api/types.ts';
import { Icon } from '../../components/Icon.tsx';
import { Button, EmptyState, ErrorState, Field, Notice, Section, Select, Skeleton } from '../../components/ui.tsx';
import { isApiError } from '../../api/client.ts';
import { useI18n } from '../../i18n/index.tsx';
import { criteriaCsv, inconsistencies, safeFileName, stageGaps, type StageGap } from '../../lib/criteria.ts';
import { downloadText } from '../../lib/download.ts';
import { Contradictions } from './Criteria.tsx';
import { RunFacts, ServiceBody, SummaryLine, UnknownIds } from './parts.tsx';

type Words = ReturnType<typeof useI18n>['t'];

/** A gap in the evidence in the language of the page (a state is named by its own word, lower-case). */
export function gapText(t: Words, gap: StageGap): string {
  const g = t.releaseCriteria.gap;
  const word = (state: string) =>
    (state in t.criteria.states ? t.criteria.states[state as keyof typeof t.criteria.states] : state).toLowerCase();
  switch (gap.kind) {
    case 'noService':
      return g.noService(gap.stage);
    case 'noRun':
      return g.noRun(gap.service);
    case 'noDigest':
      return g.noDigest(gap.service);
    case 'noCriteria':
      return g.noCriteria(gap.service);
    case 'summary':
      return g.summary(gap.service);
    case 'unbacked':
      return g.unbacked(gap.service, gap.id, word(gap.state));
    case 'manual':
      return g.manual(gap.service, gap.id);
    case 'state':
      return g.state(gap.service, gap.id, word(gap.state));
  }
}

/** Whether an error is the server's "this project has no stage ladder" (409): the only 409 the criteria view has. */
export function isNoLadder(error: unknown): boolean {
  return isApiError(error) && error.status === 409 && /no stage ladder/i.test(error.message);
}

/** What a stage's criteria rule stands at: the server's answer, held back when the evidence on screen disagrees. */
export function stageVerdict(stage: StageCriteria): { met: boolean; gaps: StageGap[] } {
  const gaps = stage.met ? stageGaps(stage) : [];
  return { met: stage.met && gaps.length === 0, gaps };
}

function MetBadge({ stage, gaps }: { stage: StageCriteria; gaps: StageGap[] }) {
  const { t } = useI18n();
  if (stage.met && gaps.length > 0)
    return (
      <span className="badge badge--failed badge--md" title={t.releaseCriteria.unconfirmedHint}>
        <Icon name="alert" size={14} />
        <span>{t.releaseCriteria.unconfirmed}</span>
      </span>
    );
  return (
    <span
      className={`badge badge--md ${stage.met ? 'badge--passed' : stage.required ? 'badge--failed' : 'badge--attention'}`}
    >
      <Icon name={stage.met ? 'check' : stage.required ? 'cross' : 'clock'} size={14} />
      <span>{stage.met ? t.releaseCriteria.met : t.releaseCriteria.notMet}</span>
    </span>
  );
}

export function StageCriteriaBlock({
  stage,
  slug,
  print,
  level = 3,
}: {
  stage: StageCriteria;
  slug: string;
  print?: boolean;
  level?: 2 | 3;
}) {
  const { t } = useI18n();
  const { gaps } = stageVerdict(stage);
  const H = level === 2 ? 'h2' : 'h3';
  const Sub = level === 2 ? 'h3' : 'h4';
  const deeper = (level + 2) as 4 | 5;
  return (
    <section className="crit-stage" aria-labelledby={`crit-stage-${stage.stage}`}>
      <header className="crit-stage__head">
        <H id={`crit-stage-${stage.stage}`} className="crit-stage__name">
          {print ? stage.stage : t.releaseCriteria.stageHeading(stage.stage)}
        </H>
        <span className="chip">{stage.required ? t.releaseCriteria.required : t.releaseCriteria.notRequired}</span>
        <MetBadge stage={stage} gaps={gaps} />
      </header>
      {!stage.met && stage.reasons.length > 0 && (
        <div className="crit-stage__reasons">
          <p className="crit__label">{t.releaseCriteria.reasons}</p>
          <ul className="lines">
            {stage.reasons.map((reason, i) => (
              <li key={i}>{reason}</li>
            ))}
          </ul>
        </div>
      )}
      {gaps.length > 0 && (
        <Notice tone="failed" title={t.releaseCriteria.unconfirmed}>
          <p>{t.releaseCriteria.unconfirmedHint}</p>
          <p className="crit__label">{t.releaseCriteria.gaps}</p>
          <ul className="lines">
            {gaps.map((gap, i) => (
              <li key={i}>{gapText(t, gap)}</li>
            ))}
          </ul>
        </Notice>
      )}
      {stage.services.map((svc) => (
        <div key={svc.service} className="crit-service">
          <Sub className="crit-service__name">{svc.service}</Sub>
          <RunFacts service={svc} slug={slug} plain={print} />
          <SummaryLine summary={svc.summary} />
          <UnknownIds items={svc.unknown} />
          <ServiceBody service={svc} stories={svc.stories} slug={slug} level={deeper} print={print} />
        </div>
      ))}
    </section>
  );
}

/** The CSV of the stages shown: every criterion, in full, with its state and evidence. */
export function csvOf(stages: readonly StageCriteria[], t: ReturnType<typeof useI18n>['t']): string {
  const h = t.releaseCriteria.csvHeader;
  return criteriaCsv(
    stages.flatMap((s) => s.services.map((service) => ({ stage: s.stage, service }))),
    {
      header: [
        h.stage,
        h.service,
        h.story,
        h.ticket,
        h.id,
        h.status,
        h.verifiedBy,
        h.priority,
        h.state,
        h.given,
        h.when,
        h.then,
        h.tests,
        h.manualEvidence,
        h.run,
        h.commit,
        h.digest,
      ],
      yes: t.releaseCriteria.approvedYes,
      no: t.releaseCriteria.approvedNo,
    },
  );
}

export function printPath(slug: string, version: string, stage: string, lang: string): string {
  const query = new URLSearchParams();
  if (stage) query.set('stage', stage);
  query.set('lang', lang);
  return `/p/${encodeURIComponent(slug)}/releases/${encodeURIComponent(version)}/criteria/print?${query.toString()}`;
}

export function ReleaseCriteriaSection({ slug, version }: { slug: string; version: string }) {
  const { t, locale } = useI18n();
  const [stage, setStage] = useState('');
  const answer = useQuery({
    queryKey: keys.releaseCriteria(slug, version, ''),
    queryFn: () => api.releaseCriteria(slug, version),
  });
  const noLadder = answer.isError && isNoLadder(answer.error);
  const data: ReleaseCriteriaAnswer | undefined = answer.data;
  // A stage chosen on another release may not exist here: then every stage shows, as the box says.
  const chosen = data?.stages.some((s) => s.stage === stage) ? stage : '';
  const shown = data ? data.stages.filter((s) => !chosen || s.stage === chosen) : [];
  const services = shown.flatMap((s) => s.services);

  const download = () => {
    if (!data) return;
    downloadText(
      `${safeFileName(t.releaseCriteria.csvFile, slug, version, chosen || t.releaseCriteria.allStagesFile)}.csv`,
      csvOf(shown, t),
    );
  };

  return (
    <Section
      id="criteria"
      title={t.releaseCriteria.title}
      lead={t.releaseCriteria.lead}
      actions={
        data && data.stages.length > 0 ? (
          <>
            <Button icon="download" onClick={download}>
              {t.releaseCriteria.csv}
            </Button>
            <Link className="btn btn--secondary btn--md" to={printPath(slug, version, chosen, locale)}>
              <Icon name="file" size={16} />
              {t.releaseCriteria.printView}
            </Link>
          </>
        ) : undefined
      }
    >
      {answer.isPending ? (
        <Skeleton lines={4} />
      ) : noLadder ? (
        <EmptyState icon="layers" title={t.releaseCriteria.conflict} />
      ) : answer.isError ? (
        <ErrorState error={answer.error} onRetry={() => void answer.refetch()} />
      ) : data && data.stages.length === 0 ? (
        <EmptyState icon="layers" title={t.releaseCriteria.noStages} />
      ) : (
        data && (
          <div className="stack-lg">
            <Field label={t.releaseCriteria.stage} className="crit-stage-pick">
              {(props) => (
                <Select {...props} value={chosen} onChange={(e) => setStage(e.target.value)}>
                  <option value="">{t.releaseCriteria.allStages}</option>
                  {data.stages.map((s) => (
                    <option key={s.stage} value={s.stage}>
                      {s.stage}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            {inconsistencies(services).length > 0 && <Contradictions services={services} />}
            {shown.map((s) => (
              <StageCriteriaBlock key={s.stage} stage={s} slug={slug} />
            ))}
          </div>
        )
      )}
    </Section>
  );
}
