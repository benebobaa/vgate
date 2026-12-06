/**
 * The printed acceptance report of a release: the document that replaces the hand-made "UAT report". Laid out for
 * paper (no navigation, print CSS), in the language its link names, with the release, commit, build digests, the time
 * it was generated, every criterion's state and the address of the evidence. Nothing is typed in by hand: it is the
 * server's stored evidence, rendered.
 */
import { useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router';
import { isApiError } from '../../api/client.ts';
import { api, keys } from '../../api/endpoints.ts';
import { Icon } from '../../components/Icon.tsx';
import { Button, ErrorState, Mono, Skeleton } from '../../components/ui.tsx';
import { LocaleOverride, useI18n } from '../../i18n/index.tsx';
import { isLocale, LOCALES, LOCALE_NAMES } from '../../i18n/locale.ts';
import type { Locale } from '../../api/types.ts';
import { STAGE_PATTERN } from '../../lib/manifest.ts';
import { Contradictions } from './Criteria.tsx';
import { StageCriteriaBlock, stageVerdict, printPath } from './ReleaseCriteria.tsx';

function Report({ slug, version, stage, lang }: { slug: string; version: string; stage: string; lang: Locale }) {
  const { t, fmt } = useI18n();
  const release = useQuery({ queryKey: keys.release(slug, version), queryFn: () => api.release(slug, version) });
  const criteria = useQuery({
    queryKey: keys.releaseCriteria(slug, version, stage),
    queryFn: () => api.releaseCriteria(slug, version, { stage: stage || undefined }),
  });
  const rel = release.data;
  const failed = release.isError ? release : criteria.isError ? criteria : null;
  const noLadder = failed?.error && isApiError(failed.error) && failed.error.status === 409;
  const stages = criteria.data?.stages ?? [];
  const generated = criteria.dataUpdatedAt ? new Date(criteria.dataUpdatedAt).toISOString() : null;

  return (
    <main className="paper" id="main">
      <div className="paper__bar no-print">
        <Link className="back-link" to={`/p/${slug}/releases/${encodeURIComponent(version)}`}>
          <Icon name="chevronLeft" size={16} />
          {t.report.back}
        </Link>
        <div className="paper__tools">
          <div className="segmented" role="group" aria-label={t.report.language}>
            {LOCALES.map((l) => (
              <Link
                key={l}
                to={printPath(slug, version, stage, l)}
                replace
                lang={l}
                aria-current={l === lang ? 'true' : undefined}
                className={`segmented__btn${l === lang ? ' segmented__btn--on' : ''}`}
              >
                {LOCALE_NAMES[l]}
              </Link>
            ))}
          </div>
          <Button variant="primary" icon="file" onClick={() => window.print()}>
            {t.report.print}
          </Button>
        </div>
      </div>
      {release.isPending || criteria.isPending ? (
        <Skeleton lines={8} />
      ) : failed ? (
        noLadder ? (
          <p>{t.releaseCriteria.conflict}</p>
        ) : (
          <ErrorState error={failed.error} onRetry={() => void failed.refetch()} />
        )
      ) : (
        rel && (
          <article className="paper__sheet">
            <header className="paper__head">
              <h1>{t.report.title}</h1>
              <dl className="paper__meta">
                <div>
                  <dt>{t.report.project}</dt>
                  <dd>{slug}</dd>
                </div>
                <div>
                  <dt>{t.report.release}</dt>
                  <dd>{rel.version}</dd>
                </div>
                <div>
                  <dt>{t.report.commit}</dt>
                  <dd>
                    <Mono>{rel.commitSha}</Mono>
                  </dd>
                </div>
                {rel.changeId && (
                  <div>
                    <dt>{t.report.change}</dt>
                    <dd>{rel.changeId}</dd>
                  </div>
                )}
                <div>
                  <dt>{t.report.stages}</dt>
                  <dd>{stage || t.report.allStages}</dd>
                </div>
                {generated && (
                  <div>
                    <dt>{t.report.generated}</dt>
                    <dd>
                      <time dateTime={generated}>{fmt.dateTime(generated)}</time>
                    </dd>
                  </div>
                )}
                <div className="paper__builds">
                  <dt>{t.report.builds}</dt>
                  <dd>
                    <ul>
                      {rel.builds.map((b) => (
                        <li key={b.service}>
                          {b.service} <Mono>{b.digest}</Mono>
                        </li>
                      ))}
                    </ul>
                  </dd>
                </div>
              </dl>
              <p className="paper__how">{t.report.howProven}</p>
            </header>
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
            {generated && <p className="paper__foot">{t.report.generatedBy(fmt.dateTime(generated))}</p>}
          </article>
        )
      )}
    </main>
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
