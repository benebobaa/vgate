/**
 * Shared by the Criteria page, a release's criteria section and the printed report: a criterion with its state, its
 * Given / When / Then as plain text, its tests and the run that tested it. Every word comes from the server's answer
 * and is rendered as text, never as HTML. A state always carries an icon and a word, never colour alone.
 */
import { createElement, type ReactNode } from 'react';
import { Link } from 'react-router';
import type {
  CriteriaStory,
  Criterion,
  CriterionState,
  CriterionTest,
  ManualEvidence,
  ServiceCriteria,
} from '../../api/types.ts';
import { Icon, type IconKey } from '../../components/Icon.tsx';
import { Mono, RelativeTime } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { shortSha } from '../../lib/format.ts';
import { stateBacked } from '../../lib/criteria.ts';
import { shortDigest } from '../../lib/stages.ts';
import { ExternalLink, safeHttpUrl } from '../run/RunHeader.tsx';

const STATE_TONE: Record<CriterionState, string> = {
  passed: 'passed',
  failed: 'failed',
  untested: 'attention',
  manual: 'manual',
  draft: 'pending',
  retired: 'neutral',
};
const STATE_ICON: Record<CriterionState, IconKey> = {
  passed: 'check',
  failed: 'cross',
  untested: 'alert',
  manual: 'hand',
  draft: 'dash',
  retired: 'dash',
};

/**
 * A criterion's state as a word with its own icon. A state this build does not know reads as untested. `unbacked`: the
 * tests listed do not back the state, so it is drawn as a warning (never the green of a proof), still with its word.
 */
export function StateBadge({
  state,
  size = 'sm',
  unbacked,
}: {
  state: string;
  size?: 'sm' | 'md';
  unbacked?: boolean;
}) {
  const { t } = useI18n();
  const known = Object.hasOwn(STATE_TONE, state) ? (state as CriterionState) : 'untested';
  return (
    <span
      className={`badge badge--${unbacked ? 'failed' : STATE_TONE[known]} badge--${size} crit-state crit-state--${unbacked ? 'unbacked' : known}`}
      title={unbacked ? t.criteria.unbackedHint : t.criteria.stateHints[known]}
    >
      <Icon name={unbacked ? 'alert' : STATE_ICON[known]} size={14} />
      <span>{t.criteria.states[known]}</span>
    </span>
  );
}

export function OutcomeWord({ outcome }: { outcome: CriterionTest['outcome'] }) {
  const { t } = useI18n();
  const tone = outcome === 'passed' ? 'passed' : outcome === 'failed' ? 'failed' : 'neutral';
  const icon: IconKey = outcome === 'passed' ? 'check' : outcome === 'failed' ? 'cross' : 'dash';
  return (
    <span className={`badge badge--${tone} badge--sm`}>
      <Icon name={icon} size={14} />
      <span>{t.criteria.outcome[outcome]}</span>
    </span>
  );
}

/** A ticket reference: a link only when the story's `url` is http(s); otherwise the bare text. */
export function TicketLink({ story, plain }: { story: Pick<CriteriaStory, 'ticket' | 'url'>; plain?: boolean }) {
  const { t } = useI18n();
  const href = safeHttpUrl(story.url);
  // An unsafe url with no ticket text has nothing to show: no dangling "Ticket:" label.
  if (!story.ticket && !href) return null;
  const label = story.ticket ?? href ?? '';
  return (
    <span className="crit-ticket">
      <span className="crit-ticket__label">{t.criteria.ticket}:</span>{' '}
      {href ? (
        plain ? (
          <>
            <a href={href} target="_blank" rel="noopener noreferrer nofollow" referrerPolicy="no-referrer">
              {label}
            </a>{' '}
            <Mono>({href})</Mono>
          </>
        ) : (
          <ExternalLink href={href}>{label}</ExternalLink>
        )
      ) : (
        <span>{label}</span>
      )}
    </span>
  );
}

/**
 * A link to a run. On screen it is a router link with a short label; on paper (`print`) the whole address is the
 * text, so a printed report still says where the evidence lives.
 */
export function RunLink({
  slug,
  runId,
  print,
  label,
  hidden,
}: {
  slug: string;
  runId: string;
  print?: boolean;
  label: string;
  /** Extra words for a screen reader, after the visible label. */
  hidden: string;
}) {
  const path = `/p/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runId)}`;
  if (print) {
    const href = `${window.location.origin}${path}`;
    return (
      <a className="crit-url" href={href}>
        <Mono>{href}</Mono>
      </a>
    );
  }
  return (
    <Link className="link" to={path}>
      {label}
      <span className="visually-hidden"> — {hidden}</span>
    </Link>
  );
}

function ManualEvidenceList({ items, slug, print }: { items: ManualEvidence[]; slug: string; print?: boolean }) {
  const { t, fmt } = useI18n();
  return (
    <div className="crit__manual">
      <p className="crit__label">{t.releaseCriteria.manualEvidence}</p>
      {items.length === 0 ? (
        <p className="crit__missing">
          <Icon name="alert" size={14} />
          <span>{t.releaseCriteria.noManualEvidence}</span>
        </p>
      ) : (
        <ul className="crit__evidence">
          {items.map((e) => (
            <li key={e.runId}>
              <span>{t.releaseCriteria.uploadedBy(e.uploadedBy)}</span>
              <span className={`badge badge--sm badge--${e.approved ? 'passed' : 'attention'}`}>
                <Icon name={e.approved ? 'check' : 'clock'} size={14} />
                <span>{e.approved ? t.releaseCriteria.approvedYes : t.releaseCriteria.approvedNo}</span>
              </span>
              {e.approved && e.approvedBy && <span>{t.releaseCriteria.approvedBy(e.approvedBy)}</span>}
              {print ? <span>{fmt.dateTime(e.at)}</span> : <RelativeTime iso={e.at} />}
              <RunLink
                slug={slug}
                runId={e.runId}
                print={print}
                label={t.releaseCriteria.openManualRun}
                hidden={e.uploadedBy}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The Given / When / Then of a criterion, as text with its line breaks kept. */
export function Clauses({ criterion }: { criterion: Pick<Criterion, 'given' | 'when' | 'then'> }) {
  const { t } = useI18n();
  return (
    <dl className="crit__gwt">
      <div>
        <dt>{t.criteria.given}</dt>
        <dd>{criterion.given}</dd>
      </div>
      <div>
        <dt>{t.criteria.when}</dt>
        <dd>{criterion.when}</dd>
      </div>
      <div>
        <dt>{t.criteria.then}</dt>
        <dd>{criterion.then}</dd>
      </div>
    </dl>
  );
}

export function CriterionCard({
  criterion: c,
  runId,
  slug,
  print,
}: {
  criterion: Criterion;
  /** The gate run that produced it, for the link to the tests. */
  runId: string | null;
  slug: string;
  print?: boolean;
}) {
  const { t } = useI18n();
  const backed = stateBacked(c);
  return (
    <li className={`crit crit--${backed ? c.state : 'unbacked'}`}>
      <div className="crit__head">
        <code className="crit__id">{c.id}</code>
        <StateBadge state={c.state} unbacked={!backed} />
        <span className="chip" title={t.criteria.statusLabel(t.criteria.statuses[c.status])}>
          {t.criteria.statuses[c.status]}
        </span>
        {c.priority && (
          <span className="chip" title={t.criteria.priorityLabel(t.criteria.priorities[c.priority])}>
            <span className="visually-hidden">{t.criteria.priorityLabel('')}</span>
            {t.criteria.priorities[c.priority]}
          </span>
        )}
        {!backed && (
          <span className="badge badge--failed badge--sm" title={t.criteria.unbackedHint}>
            <Icon name="alert" size={14} />
            <span>{t.criteria.unbacked}</span>
          </span>
        )}
      </div>
      <Clauses criterion={c} />
      {c.verifiedBy === 'manual' && c.reason && (
        <p className="crit__reason">
          <span className="crit__label">{t.criteria.whyManual}: </span>
          {c.reason}
        </p>
      )}
      <div className="crit__tests">
        <p className="crit__label">{t.criteria.tests}</p>
        {c.tests.length === 0 ? (
          <p className="muted">{t.criteria.noTests}</p>
        ) : (
          <ul className="crit__list">
            {c.tests.map((test, i) => (
              <li key={`${test.title}-${i}`}>
                <span className="crit__test-title">{test.title}</span>
                {test.file && <Mono>{test.file}</Mono>}
                <OutcomeWord outcome={test.outcome} />
              </li>
            ))}
          </ul>
        )}
        {runId && (
          <RunLink
            slug={slug}
            runId={runId}
            print={print}
            label={t.criteria.openRun}
            hidden={t.criteria.openRunFor(c.id)}
          />
        )}
      </div>
      {c.manualEvidence !== undefined && <ManualEvidenceList items={c.manualEvidence} slug={slug} print={print} />}
    </li>
  );
}

/** A story: its title, its ticket, and its criteria. `level` is the heading level under the section it sits in. */
export function StoryBlock({
  story,
  runId,
  slug,
  level,
  print,
}: {
  story: CriteriaStory;
  runId: string | null;
  slug: string;
  level: 3 | 4 | 5;
  print?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="crit-story">
      {createElement(
        `h${level}`,
        { className: 'crit-story__title' },
        t.criteria.storyHeading(story.story, story.title),
      )}
      <p className="crit-story__meta">
        <TicketLink story={story} plain={print} />
        {story.file && (
          <span>
            {t.criteria.storyFile}: <Mono>{story.file}</Mono>
          </span>
        )}
      </p>
      <ul className="crit-list" aria-label={t.criteria.storyHeading(story.story, story.title)}>
        {story.criteria.map((c) => (
          <CriterionCard key={c.id} criterion={c} runId={runId} slug={slug} print={print} />
        ))}
      </ul>
    </div>
  );
}

/** Tests that carry an id no criteria file declares: a typo must never look like proof. */
export function UnknownIds({ items }: { items: ServiceCriteria['unknown'] }) {
  const { t } = useI18n();
  if (items.length === 0) return null;
  return (
    <div className="notice notice--attention" role="alert">
      <Icon name="alert" size={18} />
      <div className="notice__text">
        <p className="notice__title">{t.criteria.unknownTitle}</p>
        <div className="notice__body">
          <p>{t.criteria.unknownHint}</p>
          <ul className="lines">
            {items.map((u, i) => (
              <li key={`${u.id}-${i}`}>{t.criteria.unknownItem(u.id, u.test)}</li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

/** Where a service's criteria came from: the gate run, its commit, build digest and time. */
export function RunFacts({ service, slug, plain }: { service: ServiceCriteria; slug: string; plain?: boolean }) {
  const { t, fmt } = useI18n();
  const runUrl = service.runId ? `/p/${encodeURIComponent(slug)}/runs/${encodeURIComponent(service.runId)}` : null;
  return (
    <dl className="facts facts--inline crit-facts">
      {service.runId && runUrl && (
        <div>
          <dt>{t.criteria.run}</dt>
          <dd className="facts__wrap">
            {plain ? (
              <RunLink slug={slug} runId={service.runId} print label="" hidden="" />
            ) : (
              <Link className="link" to={runUrl}>
                <Mono>{service.runId.slice(0, 8)}</Mono>
                <span className="visually-hidden"> — {service.service}</span>
              </Link>
            )}
          </dd>
        </div>
      )}
      {service.commitSha && (
        <div>
          <dt>{t.criteria.commit}</dt>
          <dd>
            <Mono title={service.commitSha}>{plain ? service.commitSha : shortSha(service.commitSha)}</Mono>
          </dd>
        </div>
      )}
      {service.digest && (
        <div>
          <dt>{t.criteria.digest}</dt>
          <dd className="facts__wrap">
            <Mono title={service.digest}>{plain ? service.digest : shortDigest(service.digest)}</Mono>
          </dd>
        </div>
      )}
      {service.at && (
        <div>
          <dt>{t.criteria.at}</dt>
          <dd>{fmt.dateTime(service.at)}</dd>
        </div>
      )}
    </dl>
  );
}

export function SummaryLine({ summary }: { summary: ServiceCriteria['summary'] }) {
  const { t } = useI18n();
  return (
    <span className="crit-summary">
      {t.criteria.summaryOf(summary.accepted, summary.passed, summary.manual, summary.untested, summary.failed)}
    </span>
  );
}

/** The service's criteria with the empty cases said in words. */
export function ServiceBody({
  service,
  stories,
  slug,
  level,
  print,
}: {
  service: ServiceCriteria;
  /** The stories to list (the page may have filtered them). */
  stories: CriteriaStory[];
  slug: string;
  level: 3 | 4 | 5;
  print?: boolean;
}): ReactNode {
  const { t } = useI18n();
  if (!service.runId) return <p className="crit-empty">{t.releaseCriteria.noGateRun}</p>;
  if (service.stories.length === 0) return <p className="crit-empty">{t.releaseCriteria.noCriteria}</p>;
  if (stories.length === 0) return <p className="muted">{t.criteria.noMatches}</p>;
  return stories.map((story) => (
    <StoryBlock key={story.story} story={story} runId={service.runId} slug={slug} level={level} print={print} />
  ));
}
