/**
 * The printed trust receipt of a change, laid out for paper in the language its link names (docs/trust.md). The sheet
 * for the person who has to sign something, or hand a client one page that shows who wrote the change, who checked it
 * and what was recorded. Nothing is typed in by hand: it is the server's receipt, rendered.
 */
import { useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import type { Locale, TrustReceipt } from '../../api/types.ts';
import { Icon } from '../../components/Icon.tsx';
import { Button, ErrorState, Mono, Skeleton } from '../../components/ui.tsx';
import { LocaleOverride, useI18n } from '../../i18n/index.tsx';
import { isLocale, LOCALES, LOCALE_NAMES } from '../../i18n/locale.ts';
import { ReceiptBody } from './Receipt.tsx';
import { receiptPrintPath } from './paths.ts';

/** The sheet itself, for a receipt already loaded (the page below and the tests render it). */
export function ReceiptSheet({
  receipt,
  slug,
  generated,
}: {
  receipt: TrustReceipt;
  slug: string;
  generated?: string;
}) {
  const { t, fmt } = useI18n();
  return (
    <article className="paper__sheet">
      <header className="paper__head">
        <h1>{t.trust.title}</h1>
        <dl className="paper__meta">
          <div>
            <dt>{t.report.project}</dt>
            <dd>{receipt.project.name}</dd>
          </div>
          <div>
            <dt>{t.report.change}</dt>
            <dd>
              {receipt.change.title ?? receipt.change.id} <Mono>{receipt.change.id}</Mono>
            </dd>
          </div>
          {receipt.change.headSha && (
            <div>
              <dt>{t.report.commit}</dt>
              <dd>
                <Mono>{receipt.change.headSha}</Mono>
              </dd>
            </div>
          )}
        </dl>
        <p className="paper__how">{t.trust.lead}</p>
      </header>
      <ReceiptBody receipt={receipt} slug={slug} />
      {generated && <p className="paper__foot">{t.trust.generatedBy(fmt.dateTime(generated))}</p>}
    </article>
  );
}

function Report({ slug, changeId, lang }: { slug: string; changeId: string; lang: Locale }) {
  const { t } = useI18n();
  const receipt = useQuery({ queryKey: keys.receipt(slug, changeId), queryFn: () => api.receipt(slug, changeId) });
  return (
    <main className="paper" id="main">
      <div className="paper__bar no-print">
        <Link className="back-link" to={`/p/${slug}/changes/${encodeURIComponent(changeId)}`}>
          <Icon name="chevronLeft" size={16} />
          {t.trust.back}
        </Link>
        <div className="paper__tools">
          <div className="segmented" role="group" aria-label={t.trust.language}>
            {LOCALES.map((l) => (
              <Link
                key={l}
                to={receiptPrintPath(slug, changeId, l)}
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
            {t.trust.print}
          </Button>
        </div>
      </div>
      {receipt.isPending ? (
        <Skeleton lines={8} />
      ) : receipt.isError ? (
        <ErrorState error={receipt.error} onRetry={() => void receipt.refetch()} />
      ) : (
        <ReceiptSheet receipt={receipt.data} slug={slug} generated={receipt.data.generatedAt} />
      )}
    </main>
  );
}

export function ReceiptPrint() {
  const { slug = '', changeId = '' } = useParams();
  const { locale } = useI18n();
  const [params] = useSearchParams();
  const asked = params.get('lang');
  const lang: Locale = isLocale(asked) ? asked : locale;
  return (
    <LocaleOverride locale={lang}>
      <Report slug={slug} changeId={changeId} lang={lang} />
    </LocaleOverride>
  );
}
