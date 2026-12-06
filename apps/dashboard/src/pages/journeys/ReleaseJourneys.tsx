/**
 * A release's journeys, per stage it has reached (docs/journeys.md): the journeys the stage requires and the others that
 * ran there, each with the newest run on the release's own commit and digests, or the server's reasons why none
 * counts. `met` is the server's `requireJourneys` rule; this page never shows it green over evidence with gaps. The same
 * blocks make the printed report (print view) and the CSV export.
 */
import { useQuery } from '@tanstack/react-query';
import { createElement, useState } from 'react';
import { Link } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import type {
  Locale,
  Release,
  ReleaseJourneys as ReleaseJourneysAnswer,
  StageJourney,
  StageJourneys,
} from '../../api/types.ts';
import { Icon, type IconKey } from '../../components/Icon.tsx';
import { Button, EmptyState, ErrorState, Field, Notice, Section, Select, Skeleton } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { safeFileName } from '../../lib/criteria.ts';
import { downloadText } from '../../lib/download.ts';
import {
  absentRequired,
  entryStatus,
  journeysCsv,
  orderedEntries,
  stageState,
  type ReleaseContext,
  type StageGap,
  type StageState,
} from '../../lib/journeys.ts';
import { isNoLadder } from '../criteria/ReleaseCriteria.tsx';
import { JourneyEvidence, StatusBadge, problemText } from './parts.tsx';

type Words = ReturnType<typeof useI18n>['t'];

/** A gap in the evidence in the language of the page. */
export function gapText(t: Words, gap: StageGap): string {
  const g = t.releaseJourneys.gap;
  switch (gap.kind) {
    case 'absent':
      return g.absent(gap.journey);
    case 'noRun':
      return g.noRun(gap.journey);
    case 'outcome':
      return g.outcome(gap.journey, t.journeys.status[gap.outcome].toLowerCase());
    case 'problem':
      return `${gap.journey}: ${problemText(t, gap.problem)}`;
    case 'sealed':
      return g.sealed(gap.journey);
    case 'commit':
      return g.commit(gap.journey);
    case 'digest':
      return g.digest(gap.journey, gap.member, gap.service);
    case 'flag':
      return g.flag(gap.journey, gap.required);
    case 'runOf':
      return g.runOf(gap.journey, gap.of);
    case 'duplicate':
      return g.duplicate(gap.journey);
    case 'reason':
      return g.reason(gap.journey, gap.reason);
  }
}

/** The release as the checks need it: its commit and the digest of each build. */
export function contextOf(release: Pick<Release, 'commitSha' | 'builds'> | undefined): ReleaseContext | undefined {
  return release ? { commitSha: release.commitSha, builds: release.builds } : undefined;
}

const STATE_TONE: Record<StageState, string> = {
  met: 'passed',
  unconfirmed: 'failed',
  blocked: 'failed',
  waiting: 'attention',
};
const STATE_ICON: Record<StageState, IconKey> = {
  met: 'check',
  unconfirmed: 'alert',
  blocked: 'cross',
  waiting: 'clock',
};

/** Where the stage stands, in a word and an icon. A stage that requires nothing is not drawn as a green "met". */
function StateBadge({ state, nothingRequired }: { state: StageState; nothingRequired: boolean }) {
  const { t } = useI18n();
  if (state === 'met' && nothingRequired)
    return (
      <span className="badge badge--neutral badge--md jr-stage-state jr-stage-state--nothing">
        <Icon name="dash" size={14} />
        <span>{t.releaseJourneys.nothingRequired}</span>
      </span>
    );
  return (
    <span
      className={`badge badge--${STATE_TONE[state]} badge--md jr-stage-state jr-stage-state--${state}`}
      title={state === 'unconfirmed' ? t.releaseJourneys.unconfirmedHint : undefined}
    >
      <Icon name={STATE_ICON[state]} size={14} />
      <span>{t.releaseJourneys.state[state]}</span>
    </span>
  );
}

function Entry({
  entry,
  stage,
  release,
  slug,
  print,
  level,
}: {
  entry: StageJourney;
  stage: StageJourneys;
  release?: ReleaseContext;
  slug: string;
  print?: boolean;
  level: 3 | 4 | 5;
}) {
  const { t } = useI18n();
  const evaluated = entryStatus(entry, stage, release);
  const status = evaluated?.status ?? null;
  // The problems of the run itself and its verdict are shown by the evidence and the badge; what is left is what the
  // release or the stage's list holds against this run.
  const held = (evaluated?.gaps ?? []).filter((g) => g.kind !== 'problem' && g.kind !== 'outcome');
  const parts = Math.min(level + 1, 5) as 3 | 4 | 5;
  return (
    <div className="jr-entry" data-journey={entry.journey}>
      <div className="jr-entry__head">
        {createElement(`h${level}`, { className: 'jr-entry__name' }, entry.journey)}
        <span className="chip">{entry.required ? t.releaseJourneys.required : t.releaseJourneys.notRequired}</span>
        {status && <StatusBadge status={status} size="sm" />}
      </div>
      {held.length > 0 && (
        <Notice tone="failed" title={t.releaseJourneys.entryGaps}>
          <ul className="lines">
            {held.map((gap, i) => (
              <li key={i}>{gapText(t, gap)}</li>
            ))}
          </ul>
        </Notice>
      )}
      {entry.run ? (
        <JourneyEvidence run={entry.run} slug={slug} level={parts} plain={print} />
      ) : (
        <div className="jr-norun">
          <p className="crit-empty">{t.releaseJourneys.noRun}</p>
          {entry.reasons.length > 0 && (
            <>
              <p className="crit__label">{t.releaseJourneys.reasonsForJourney}</p>
              <ul className="lines">
                {entry.reasons.map((reason, i) => (
                  <li key={i}>{reason}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {entry.run && entry.reasons.length > 0 && (
        <>
          <p className="crit__label">{t.releaseJourneys.reasons}</p>
          <ul className="lines">
            {entry.reasons.map((reason, i) => (
              <li key={i}>{reason}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function StageJourneysBlock({
  stage,
  slug,
  release,
  print,
  level = 3,
}: {
  stage: StageJourneys;
  slug: string;
  release?: ReleaseContext;
  print?: boolean;
  level?: 2 | 3;
}) {
  const { t } = useI18n();
  const { state, gaps } = stageState(stage, release);
  const H = level === 2 ? 'h2' : 'h3';
  const entryLevel = (level + 1) as 3 | 4;
  const absent = absentRequired(stage);
  return (
    <section className="crit-stage jr-stage" aria-labelledby={`jr-stage-${stage.stage}`}>
      <header className="crit-stage__head">
        <H id={`jr-stage-${stage.stage}`} className="crit-stage__name">
          {print ? stage.stage : t.releaseJourneys.stageHeading(stage.stage)}
        </H>
        <span className="chip">{t.releaseJourneys.requiredCount(stage.required.length)}</span>
        <StateBadge state={state} nothingRequired={stage.required.length === 0} />
      </header>
      {stage.reasons.length > 0 && (
        <div className="crit-stage__reasons">
          <p className="crit__label">{t.releaseJourneys.reasons}</p>
          <ul className="lines">
            {stage.reasons.map((reason, i) => (
              <li key={i}>{reason}</li>
            ))}
          </ul>
        </div>
      )}
      {gaps.length > 0 && (
        <Notice tone="failed" title={t.releaseJourneys.state.unconfirmed}>
          <p>{t.releaseJourneys.unconfirmedHint}</p>
          <p className="crit__label">{t.releaseJourneys.gaps}</p>
          <ul className="lines">
            {gaps.map((gap, i) => (
              <li key={i}>{gapText(t, gap)}</li>
            ))}
          </ul>
        </Notice>
      )}
      {stage.journeys.length === 0 && absent.length === 0 && (
        <p className="crit-empty">{t.releaseJourneys.noJourneys}</p>
      )}
      {orderedEntries(stage).map((entry, i) => (
        <Entry
          key={`${i}:${entry.journey}:${entry.run?.runId ?? ''}`}
          entry={entry}
          stage={stage}
          release={release}
          slug={slug}
          print={print}
          level={entryLevel}
        />
      ))}
      {absent.map((name) => (
        <div key={name} className="jr-entry" data-journey={name}>
          <div className="jr-entry__head">
            {createElement(`h${entryLevel}`, { className: 'jr-entry__name' }, name)}
            <span className="chip">{t.releaseJourneys.required}</span>
          </div>
          <p className="crit-empty">{t.releaseJourneys.absent}</p>
        </div>
      ))}
    </section>
  );
}

/** The CSV of the stages shown: every journey, in full, with its state, members, wiring and evidence. */
export function csvOf(stages: readonly StageJourneys[], t: Words, release?: ReleaseContext): string {
  const h = t.releaseJourneys.csvHeader;
  return journeysCsv(
    stages,
    {
      header: [
        h.stage,
        h.journey,
        h.required,
        h.state,
        h.outcome,
        h.verdict,
        h.partial,
        h.environment,
        h.sealed,
        h.run,
        h.commit,
        h.at,
        h.members,
        h.edges,
        h.notRun,
        h.reasons,
      ],
    },
    release,
  );
}

export function journeysPrintPath(slug: string, version: string, stage: string, lang: Locale): string {
  const query = new URLSearchParams();
  if (stage) query.set('stage', stage);
  query.set('lang', lang);
  return `/p/${encodeURIComponent(slug)}/releases/${encodeURIComponent(version)}/journeys/print?${query.toString()}`;
}

export function ReleaseJourneysSection({
  slug,
  version,
  release,
}: {
  slug: string;
  version: string;
  release?: Pick<Release, 'commitSha' | 'builds'>;
}) {
  const { t, locale } = useI18n();
  const [stage, setStage] = useState('');
  const answer = useQuery({
    queryKey: keys.releaseJourneys(slug, version, ''),
    queryFn: () => api.releaseJourneys(slug, version),
  });
  const noLadder = answer.isError && isNoLadder(answer.error);
  const data: ReleaseJourneysAnswer | undefined = answer.data;
  // A stage chosen on another release may not exist here: then every stage shows, as the box says.
  const chosen = data?.stages.some((s) => s.stage === stage) ? stage : '';
  const shown = data ? data.stages.filter((s) => !chosen || s.stage === chosen) : [];
  const context = contextOf(release);

  const download = () => {
    if (!data) return;
    downloadText(
      `${safeFileName(t.releaseJourneys.csvFile, slug, version, chosen || t.releaseJourneys.allStagesFile)}.csv`,
      csvOf(shown, t, context),
    );
  };

  return (
    <Section
      id="journeys"
      title={t.releaseJourneys.title}
      lead={t.releaseJourneys.lead}
      actions={
        data && data.stages.length > 0 ? (
          <>
            <Button icon="download" onClick={download}>
              {t.releaseJourneys.csv}
            </Button>
            <Link className="btn btn--secondary btn--md" to={journeysPrintPath(slug, version, chosen, locale)}>
              <Icon name="file" size={16} />
              {t.releaseJourneys.printView}
            </Link>
          </>
        ) : undefined
      }
    >
      {answer.isPending ? (
        <Skeleton lines={4} />
      ) : noLadder ? (
        <EmptyState icon="layers" title={t.releaseJourneys.conflict} />
      ) : answer.isError ? (
        <ErrorState error={answer.error} onRetry={() => void answer.refetch()} />
      ) : data && data.stages.length === 0 ? (
        <EmptyState icon="layers" title={t.releaseJourneys.noStages} />
      ) : (
        data && (
          <div className="stack-lg">
            <Field label={t.releaseJourneys.stage} className="crit-stage-pick">
              {(props) => (
                <Select {...props} value={chosen} onChange={(e) => setStage(e.target.value)}>
                  <option value="">{t.releaseJourneys.allStages}</option>
                  {data.stages.map((s) => (
                    <option key={s.stage} value={s.stage}>
                      {s.stage}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            {shown.map((s) => (
              <StageJourneysBlock key={s.stage} stage={s} slug={slug} release={context} />
            ))}
          </div>
        )
      )}
    </Section>
  );
}
