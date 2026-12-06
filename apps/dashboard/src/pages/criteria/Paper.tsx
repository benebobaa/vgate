/**
 * The paper of a printed release report (criteria, journeys): the bar with the language switch and the print button,
 * the sheet's head (project, release, commit, change, stages, time, build digests, how evidence is proven) and its
 * foot. The body between them is the caller's. Laid out for paper (no navigation, print CSS), in the language its
 * link names; nothing is typed in by hand: it is the server's stored evidence, rendered.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import type { Locale } from '../../api/types.ts';
import { Icon } from '../../components/Icon.tsx';
import { Button, ErrorState, Mono, Skeleton } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { LOCALES, LOCALE_NAMES } from '../../i18n/locale.ts';
import { isNoLadder } from './ReleaseCriteria.tsx';

export function PaperReport({
  slug,
  version,
  stage,
  lang,
  title,
  howProven,
  conflict,
  answer,
  pathFor,
  children,
}: {
  slug: string;
  version: string;
  stage: string;
  lang: Locale;
  title: string;
  howProven: string;
  /** What the sheet says when the project has no stage ladder. */
  conflict: string;
  /** The query of the evidence being reported: its time stamps the sheet, its failure replaces the body. */
  answer: Pick<UseQueryResult, 'isPending' | 'isError' | 'error' | 'refetch' | 'dataUpdatedAt'>;
  /** The address of this same report for another stage and language. */
  pathFor: (stage: string, lang: Locale) => string;
  /** The body, shown once the release and the evidence have loaded. */
  children: ReactNode;
}) {
  const { t, fmt } = useI18n();
  const release = useQuery({ queryKey: keys.release(slug, version), queryFn: () => api.release(slug, version) });
  const rel = release.data;
  const failed = release.isError ? release : answer.isError ? answer : null;
  const noLadder = !!failed && isNoLadder(failed.error);
  const generated = answer.dataUpdatedAt ? new Date(answer.dataUpdatedAt).toISOString() : null;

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
                to={pathFor(stage, l)}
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
      {release.isPending || answer.isPending ? (
        <Skeleton lines={8} />
      ) : failed ? (
        noLadder ? (
          <p>{conflict}</p>
        ) : (
          <ErrorState error={failed.error} onRetry={() => void failed.refetch()} />
        )
      ) : (
        rel && (
          <article className="paper__sheet">
            <header className="paper__head">
              <h1>{title}</h1>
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
              <p className="paper__how">{howProven}</p>
            </header>
            {children}
            {generated && <p className="paper__foot">{t.report.generatedBy(fmt.dateTime(generated))}</p>}
          </article>
        )
      )}
    </main>
  );
}
