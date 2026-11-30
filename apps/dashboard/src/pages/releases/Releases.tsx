/**
 * Releases: what CI built, newest first, each with its ladder strip (docs/stages.md). The strip shows where the
 * release stands on every stage of the project's ladder; the release's own page has the evidence.
 */
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { isApiError } from '../../api/client.ts';
import { api, keys } from '../../api/endpoints.ts';
import type { Release } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { Chip } from '../../components/Badges.tsx';
import { Icon } from '../../components/Icon.tsx';
import { Button, EmptyState, ErrorState, Mono, PageHeader, RelativeTime, SkeletonRows } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { shortSha } from '../../lib/format.ts';
import { uniqueById } from '../../lib/kpis.ts';
import { ActorName, LadderStrip } from './parts.tsx';

function ReleaseRow({ release, slug }: { release: Release; slug: string }) {
  return (
    <li className="release">
      <div className="release__main">
        <Link className="release__version" to={`/p/${slug}/releases/${encodeURIComponent(release.version)}`}>
          {release.version}
        </Link>
        <div className="release__chips">
          <Chip mono title={release.commitSha}>
            {shortSha(release.commitSha)}
          </Chip>
          {release.changeId && <Chip>{release.changeId}</Chip>}
          {release.builds.map((b) => (
            <Chip key={b.service}>{b.service}</Chip>
          ))}
        </div>
      </div>
      <div className="release__ladder">
        <LadderStrip ladder={release.ladder} version={release.version} />
      </div>
      <p className="release__who">
        <Icon name="user" size={13} />
        <span>
          <ActorName actor={release.createdBy} /> · <RelativeTime iso={release.createdAt} />
        </span>
      </p>
    </li>
  );
}

export function Releases() {
  const { t } = useI18n();
  const { slug, manage } = useProjectContext();
  const releases = useInfiniteQuery({
    queryKey: keys.releases(slug),
    queryFn: ({ pageParam }) => api.releases(slug, { cursor: pageParam, limit: 50 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = uniqueById(releases.data?.pages.flatMap((p) => p.items) ?? []);
  // 409 is the contract's answer for a project with no ladder: not an error, a next step.
  const noLadder = releases.isError && isApiError(releases.error) && releases.error.status === 409;

  return (
    <div className="page">
      <PageHeader title={t.releases.title} lead={t.releases.lead} />
      <p className="visually-hidden" aria-live="polite">
        {releases.isSuccess ? t.releases.count(items.length) : ''}
      </p>
      {releases.isPending ? (
        <div className="panel panel--flush">
          <SkeletonRows rows={4} />
        </div>
      ) : noLadder ? (
        <EmptyState
          icon="layers"
          title={t.releases.noLadder}
          action={
            can.manageStages(manage) ? (
              <Link className="btn btn--primary btn--md" to={`/p/${slug}/settings/stages`}>
                {t.releases.noLadderLink}
              </Link>
            ) : undefined
          }
        >
          <p>{t.releases.noLadderHint}</p>
        </EmptyState>
      ) : releases.isError ? (
        <ErrorState error={releases.error} onRetry={() => void releases.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState icon="layers" title={t.releases.empty}>
          <p>{t.releases.emptyHint.split('`').map((part, i) => (i % 2 ? <Mono key={i}>{part}</Mono> : part))}</p>
        </EmptyState>
      ) : (
        <div className="panel panel--flush">
          <ul className="release-list" aria-label={t.releases.title}>
            {items.map((release) => (
              <ReleaseRow key={release.id} release={release} slug={slug} />
            ))}
          </ul>
          <div className="list-foot">
            {releases.hasNextPage ? (
              <Button onClick={() => void releases.fetchNextPage()} busy={releases.isFetchingNextPage}>
                {t.app.loadMore}
              </Button>
            ) : (
              <span className="muted">{t.app.endOfList}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
