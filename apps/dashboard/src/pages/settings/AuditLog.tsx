import { useInfiniteQuery } from '@tanstack/react-query';
import { api, keys } from '../../api/endpoints.ts';
import type { AuditEntry } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { Icon } from '../../components/Icon.tsx';
import {
  Button,
  EmptyState,
  ErrorState,
  Mono,
  Notice,
  PageHeader,
  Section,
  SkeletonRows,
} from '../../components/ui.tsx';
import type { Dict } from '../../i18n/en.ts';
import { useI18n } from '../../i18n/index.tsx';

/** A readable label for an audit action in the active language; unknown actions show as they are. */
export function actionLabel(t: Dict, action: string): string {
  return t.audit.actions[action] ?? action;
}

function Details({ details }: { details: AuditEntry['details'] }) {
  if (!details) return null;
  const entries = Object.entries(details).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object');
  if (entries.length === 0) return null;
  return (
    <ul className="audit__details">
      {entries.slice(0, 6).map(([k, v]) => (
        <li key={k}>
          <span className="muted">{k}</span> {String(v)}
        </li>
      ))}
    </ul>
  );
}

export function AuditLog() {
  const { t, fmt } = useI18n();
  const { slug, manage } = useProjectContext();
  const allowed = can.readAudit(manage);
  const audit = useInfiniteQuery({
    queryKey: keys.audit(slug),
    queryFn: ({ pageParam }) => api.audit(slug, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: allowed,
  });
  if (!allowed)
    return (
      <div className="page">
        <PageHeader title={t.audit.title} />
        <Notice tone="info">{t.audit.notAllowed}</Notice>
      </div>
    );
  const items = audit.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <div className="page">
      <PageHeader title={t.audit.title} lead={t.audit.lead} />
      <Section flush>
        {audit.isPending ? (
          <SkeletonRows rows={6} />
        ) : audit.isError ? (
          <ErrorState error={audit.error} onRetry={() => void audit.refetch()} />
        ) : items.length === 0 ? (
          <EmptyState icon="log" title={t.audit.empty} />
        ) : (
          <>
            <ol className="audit">
              {items.map((e) => (
                <li key={e.seq} className="audit__item">
                  <span className="audit__seq" aria-label={t.audit.entry(e.seq)}>
                    {e.seq}
                  </span>
                  <div className="audit__main">
                    <p className="audit__what">
                      <strong>{actionLabel(t, e.action)}</strong> <span className="audit__target">{e.target}</span>
                    </p>
                    <p className="audit__who">
                      <Icon
                        name={e.actor.type === 'runner' ? 'seal' : e.actor.type === 'system' ? 'settings' : 'user'}
                        size={13}
                      />
                      {e.actor.name ?? t.audit.actorKind[e.actor.type]}
                      <span className="muted"> ({t.audit.actorKind[e.actor.type]})</span>
                    </p>
                    <Details details={e.details} />
                  </div>
                  <div className="audit__when">
                    <time dateTime={e.at}>{fmt.dateTime(e.at)}</time>
                    <Mono title={e.hash}>{e.hash.slice(0, 10)}</Mono>
                  </div>
                </li>
              ))}
            </ol>
            <div className="list-foot">
              {audit.hasNextPage ? (
                <Button onClick={() => void audit.fetchNextPage()} busy={audit.isFetchingNextPage}>
                  {t.app.loadMore}
                </Button>
              ) : (
                <span className="muted">{t.app.endOfList}</span>
              )}
            </div>
          </>
        )}
      </Section>
    </div>
  );
}
