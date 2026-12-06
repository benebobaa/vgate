/**
 * The printed journey report of a release: laid out for paper (no navigation, print CSS), in the language its link
 * names, with the release, commit, build digests, the time it was generated, every journey's verdict, members with
 * their whole digests, wiring and the tests not run. Nothing is typed in by hand: it is the server's stored evidence,
 * rendered, and a stage is never printed as met over evidence with gaps.
 */
import { useQuery } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import type { Locale, StageJourneys } from '../../api/types.ts';
import { LocaleOverride, useI18n } from '../../i18n/index.tsx';
import { isLocale } from '../../i18n/locale.ts';
import { stageState, type ReleaseContext } from '../../lib/journeys.ts';
import { STAGE_PATTERN } from '../../lib/manifest.ts';
import { PaperReport } from '../criteria/Paper.tsx';
import { StageJourneysBlock, contextOf, journeysPrintPath } from './ReleaseJourneys.tsx';

/** The state of a stage as the summary words it; a stage that requires nothing has no state to report. */
function stateWord(t: ReturnType<typeof useI18n>['t'], stage: StageJourneys, release?: ReleaseContext): string {
  const { state } = stageState(stage, release);
  return state === 'met' && stage.required.length === 0 ? '' : t.releaseJourneys.state[state];
}

function Report({ slug, version, stage, lang }: { slug: string; version: string; stage: string; lang: Locale }) {
  const { t } = useI18n();
  const release = useQuery({ queryKey: keys.release(slug, version), queryFn: () => api.release(slug, version) });
  const journeys = useQuery({
    queryKey: keys.releaseJourneys(slug, version, stage),
    queryFn: () => api.releaseJourneys(slug, version, { stage: stage || undefined }),
  });
  const stages = journeys.data?.stages ?? [];
  const context = contextOf(release.data);

  return (
    <PaperReport
      slug={slug}
      version={version}
      stage={stage}
      lang={lang}
      title={t.journeyReport.title}
      howProven={t.journeyReport.howProven}
      conflict={t.releaseJourneys.conflict}
      answer={journeys}
      pathFor={(s, l) => journeysPrintPath(slug, version, s, l)}
    >
      {stages.length === 0 ? (
        <p>{t.journeyReport.noStages}</p>
      ) : release.isPending ? (
        // The release's commit and digests are what a run is checked against: nothing is judged before they are here.
        <p role="status">{t.app.loading}</p>
      ) : (
        <>
          <ul className="paper__stages" aria-label={t.report.stages}>
            {stages.map((s) => (
              <li key={s.stage}>{t.journeyReport.stageStatus(s.stage, s.required.length, stateWord(t, s, context))}</li>
            ))}
          </ul>
          {stages.map((s) => (
            <StageJourneysBlock key={s.stage} stage={s} slug={slug} release={context} print level={2} />
          ))}
        </>
      )}
    </PaperReport>
  );
}

export function ReleaseJourneysPrint() {
  const { slug = '', version = '' } = useParams();
  const { locale } = useI18n();
  const [params] = useSearchParams();
  const asked = params.get('lang');
  const lang: Locale = isLocale(asked) ? asked : locale;
  const rawStage = params.get('stage')?.trim() ?? '';
  const stage = STAGE_PATTERN.test(rawStage) ? rawStage : '';
  return (
    <LocaleOverride locale={lang}>
      <Report slug={slug} version={version} stage={stage} lang={lang} />
    </LocaleOverride>
  );
}
