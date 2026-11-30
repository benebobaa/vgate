import { Link } from 'react-router';
import type { RunSummary } from '../api/types.ts';
import { useI18n } from '../i18n/index.tsx';
import { shortSha } from '../lib/format.ts';
import { ApprovalBadge, Chip, OriginBadge, OutcomeBadge } from './Badges.tsx';
import { Icon } from './Icon.tsx';
import { RelativeTime } from './ui.tsx';

/** One run in a list: everything a person scans for, in a fixed order, the title as the link. */
export function RunRow({ run, slug }: { run: RunSummary; slug: string }) {
  const { t } = useI18n();
  return (
    <li className={`run-row run-row--${run.outcome}${run.origin.type === 'manual' ? ' run-row--manual' : ''}`}>
      <div className="run-row__outcome">
        <OutcomeBadge outcome={run.outcome} size="sm" />
      </div>
      <div className="run-row__main">
        <Link to={`/p/${slug}/runs/${run.id}`} className="run-row__title">
          {run.title}
        </Link>
        <div className="run-row__chips">
          <Chip>{run.service ?? t.runs.projectWide}</Chip>
          <Chip>{run.stage}</Chip>
          <Chip>{t.kind[run.kind]}</Chip>
          {run.change?.revert && <Chip>{t.changes.revert}</Chip>}
          {run.screenshots ? (
            <span className="run-row__shots">
              <Icon name="image" size={13} />
              {t.runs.screenshots(run.screenshots)}
            </span>
          ) : null}
        </div>
      </div>
      <div className="run-row__source">
        {run.commit.sha ? (
          <span className="run-row__commit">
            <Icon name="commit" size={14} />
            <code className="mono" title={run.commit.sha}>
              {shortSha(run.commit.sha)}
            </code>
            {run.commit.branch && <span className="run-row__branch">{run.commit.branch}</span>}
          </span>
        ) : (
          <span className="muted">{t.runs.noCommit}</span>
        )}
        {run.pullRequest?.number ? <span className="run-row__pr">{t.runs.pr(run.pullRequest.number)}</span> : null}
      </div>
      <div className="run-row__origin">
        <OriginBadge origin={run.origin} compact />
      </div>
      <div className="run-row__approval">
        <ApprovalBadge approval={run.approval} />
      </div>
      <div className="run-row__time">
        <RelativeTime iso={run.receivedAt} />
      </div>
    </li>
  );
}
