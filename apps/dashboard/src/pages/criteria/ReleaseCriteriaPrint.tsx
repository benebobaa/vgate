/**
 * The printed acceptance report of a release: the document that replaces the hand-made "UAT report". Laid out for
 * paper (no navigation, print CSS), in the language its link names, with the release, commit, build digests, the time
 * it was generated, every criterion's state and the address of the evidence. Nothing is typed in by hand: it is the
 * server's stored evidence, rendered.
 */
import { useQuery } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import type { Locale } from '../../api/types.ts';
import { LocaleOverride, useI18n } from '../../i18n/index.tsx';
import { isLocale } from '../../i18n/locale.ts';
import { STAGE_PATTERN } from '../../lib/manifest.ts';
import { Contradictions } from './Criteria.tsx';
import { PaperReport } from './Paper.tsx';
import { StageCriteriaBlock, printPath, stageVerdict } from './ReleaseCriteria.tsx';

function Report({ slug, version, stage, lang }: { slug: string; version: string; stage: string; lang: Locale }) {
  const { t } = useI18n();
  const criteria = useQuery({
    queryKey: keys.releaseCriteria(slug, version, stage),
    queryFn: () => api.releaseCriteria(slug, version, { stage: stage || undefined }),
  });
  const stages = criteria.data?.stages ?? [];

  return (
    <PaperReport
      slug={slug}
      version={version}
      stage={stage}
      lang={lang}
      title={t.report.title}
      howProven={t.report.howProven}
      conflict={t.releaseCriteria.conflict}
      answer={criteria}
      pathFor={(s, l) => printPath(slug, version, s, l)}
    >
      {stages.length === 0 ? (
        <p>{t.report.noStages}</p>
      ) : (
        <>
          <ul className="paper__stages" aria-label={t.report.stages}>
            {stages.map((s) => (
              <li key={s.stage}>{t.report.stageStatus(s.stage, s.required, stageVerdict(s).met)}</li>
            ))}
          </ul>
          <Contradictions services={stages.flatMap((s) => s.services)} />
          {stages.map((s) => (
            <StageCriteriaBlock key={s.stage} stage={s} slug={slug} print level={2} />
          ))}
        </>
      )}
    </PaperReport>
  );
}

export function ReleaseCriteriaPrint() {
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
