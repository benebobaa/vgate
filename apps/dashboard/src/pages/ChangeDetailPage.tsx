/** One change, the whole story on one page: every run oldest first, how each ended, who signed off, what escaped. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { isApiError } from '../api/client.ts';
import { api, keys } from '../api/endpoints.ts';
import type { ChangeDetail, Incident, RunSummary } from '../api/types.ts';
import { can, useProjectContext } from '../auth.tsx';
import { ApprovalBadge, Chip, OriginBadge, OutcomeBadge, ToneBadge } from '../components/Badges.tsx';
import { Icon } from '../components/Icon.tsx';
import { Dialog } from '../components/Dialog.tsx';
import { useToast } from '../components/Toast.tsx';
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Mono,
  Notice,
  Section,
  Skeleton,
  Textarea,
  errorMessage,
} from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import { INTL_TAG } from '../i18n/locale.ts';
import { shortSha } from '../lib/format.ts';
import { usd } from '../lib/kpis.ts';
import { TONE_ICON } from '../lib/outcome.ts';
import { verifiable } from '../lib/agents.ts';
import { NewJobDialog } from './agents/NewJobDialog.tsx';
import { ChangeBadges, ChangeFacts } from './Changes.tsx';
import { ExternalLink, safeHttpUrl } from './run/RunHeader.tsx';
import { TrustReceiptSection } from './trust/Receipt.tsx';

const SEVERITY_TONE = { critical: 'failed', high: 'failed', medium: 'attention', low: 'neutral' } as const;

function TimelineItem({ run, slug }: { run: RunSummary; slug: string }) {
  const { t, fmt, locale } = useI18n();
  return (
    <li className={`timeline__item timeline__item--${run.outcome}`}>
      <span className="timeline__dot" aria-hidden="true">
        <Icon name={TONE_ICON[run.outcome]} size={14} />
      </span>
      <div className="timeline__body">
        <p className="timeline__when">
          <time dateTime={run.receivedAt}>{fmt.dateTime(run.receivedAt)}</time>
        </p>
        <div className="timeline__head">
          <OutcomeBadge outcome={run.outcome} size="sm" />
          <Chip>{t.kind[run.kind]}</Chip>
          {run.service && <Chip>{run.service}</Chip>}
          <Chip>{run.stage}</Chip>
        </div>
        <Link className="timeline__title" to={`/p/${slug}/runs/${run.id}`}>
          {run.title}
        </Link>
        {run.summary && <p className="timeline__summary">{run.summary}</p>}
        <div className="timeline__meta">
          <OriginBadge origin={run.origin} compact />
          {run.commit.sha && <Mono title={run.commit.sha}>{shortSha(run.commit.sha)}</Mono>}
          <ApprovalBadge approval={run.approval} />
          {run.cost?.usd !== undefined && <span className="muted">{usd(INTL_TAG[locale], run.cost.usd)}</span>}
        </div>
      </div>
    </li>
  );
}

function IncidentRow({ incident }: { incident: Incident }) {
  const { t, fmt } = useI18n();
  return (
    <li className="incident-mini">
      <ToneBadge tone={SEVERITY_TONE[incident.severity]} size="sm">
        {t.incidents.severities[incident.severity]}
      </ToneBadge>
      <span className="incident-mini__title">{incident.title}</span>
      <span className="muted">{t.incidents.detected(fmt.relative(incident.detectedAt))}</span>
      <span className="muted">{t.incidents.status[incident.status]}</span>
    </li>
  );
}

const GROUP_TONE = { clear: 'passed', waiting: 'attention', blocked: 'failed', missing: 'neutral' } as const;

/**
 * Where an acknowledgement of missing services goes: the head's latest decision, which is the most recently received
 * of the head groups' runs (the server answers 409 on any other).
 */
export function latestDecisionOnHead(change: ChangeDetail): RunSummary | undefined {
  const ids = new Set((change.head?.groups ?? []).map((g) => g.runId).filter((id): id is string => !!id));
  return change.timeline
    .filter((r) => ids.has(r.id))
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
    .at(-1);
}

/**
 * How each expected (service, stage) stands on the change's current commit, and, when only missing ones block, the
 * QA lead's or admin's way to say they will not decide again.
 */
function HeadPanel({ change, slug }: { change: ChangeDetail; slug: string }) {
  const { t } = useI18n();
  const { role } = useProjectContext();
  const client = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [comment, setComment] = useState('');
  const [touched, setTouched] = useState(false);
  const head = change.head;
  const target = latestDecisionOnHead(change);
  const acknowledge = useMutation({
    mutationFn: () =>
      api.approve(target?.id ?? '', { decision: 'approve', comment: comment.trim(), acknowledgeMissing: true }),
    onSuccess: () => {
      toast(t.changes.acknowledged);
      setOpen(false);
      setComment('');
      setTouched(false);
      void client.invalidateQueries({ queryKey: ['project', slug] });
      if (target) void client.invalidateQueries({ queryKey: keys.run(target.id) });
    },
  });
  if (!head)
    return (
      <Section title={t.changes.headTitle}>
        <p className="muted">{t.changes.noDecisionYet}</p>
      </Section>
    );
  const canAcknowledge = !!head.acknowledgeable && !!target && (role === 'qa_lead' || role === 'admin');
  return (
    <Section
      title={t.changes.headTitle}
      lead={t.changes.headLead}
      actions={
        canAcknowledge ? (
          <Button icon="check" onClick={() => setOpen(true)}>
            {t.changes.acknowledge}
          </Button>
        ) : undefined
      }
    >
      <p className="head__sha">
        {t.run.commit} <Mono title={head.sha}>{shortSha(head.sha)}</Mono>
      </p>
      <ul className="head-groups">
        {head.groups.map((g) => (
          <li
            key={`${g.kind}|${g.service ?? ''}|${g.stage}`}
            className={`head-group head-group--${g.state}${g.kind === 'verification' ? ' head-group--agent' : ''}`}
          >
            <ToneBadge tone={GROUP_TONE[g.state]} size="sm">
              {t.changes.groupState[g.state]}
            </ToneBadge>
            <span className="head-group__name">
              {g.kind === 'verification' && (
                <span className="chip chip--agent">
                  <Icon name="agent" size={13} />
                  {t.changes.agentVerification}
                </span>
              )}
              <Chip>{g.service ?? t.runs.projectWide}</Chip>
              <Chip>{g.stage}</Chip>
            </span>
            <span className="head-group__reason" title={g.reason}>
              {(g.kind === 'verification' ? t.changes.agentReason : t.changes.groupReason)[g.state](
                `${g.service ?? t.runs.projectWide} · ${g.stage}`,
              )}
            </span>
            {g.runId && (
              <Link className="link head-group__run" to={`/p/${slug}/runs/${g.runId}`}>
                {g.kind === 'verification' ? t.changes.openVerification : t.changes.openDecision}
                <span className="visually-hidden">
                  {' '}
                  {g.service ?? t.runs.projectWide} {g.stage}
                </span>
              </Link>
            )}
          </li>
        ))}
      </ul>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={t.changes.acknowledgeTitle}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>{t.app.cancel}</Button>
            <Button
              variant="primary"
              busy={acknowledge.isPending}
              onClick={() => {
                setTouched(true);
                if (comment.trim()) acknowledge.mutate();
              }}
            >
              {t.changes.acknowledgeConfirm}
            </Button>
          </>
        }
      >
        <div className="stack">
          <p>{t.changes.acknowledgeLead}</p>
          <ul className="lines">
            {head.groups
              .filter((g) => g.state === 'missing')
              .map((g) => (
                <li key={`${g.service ?? ''}|${g.stage}`}>
                  {g.service ?? t.runs.projectWide} · {g.stage}
                </li>
              ))}
          </ul>
          {acknowledge.isError && (
            <Notice tone="failed">
              {isApiError(acknowledge.error) && acknowledge.error.status === 409
                ? t.changes.acknowledgeConflict
                : errorMessage(acknowledge.error, t)}
            </Notice>
          )}
          <Field
            label={t.changes.acknowledgeComment}
            hint={t.changes.acknowledgeCommentHint}
            error={touched && !comment.trim() ? t.changes.acknowledgeCommentRequired : null}
          >
            {(props) => (
              <Textarea
                {...props}
                rows={3}
                maxLength={4000}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
              />
            )}
          </Field>
        </div>
      </Dialog>
    </Section>
  );
}

export function ChangeDetailPage() {
  const { t, fmt } = useI18n();
  const { slug, role, manage } = useProjectContext();
  const [verifying, setVerifying] = useState(false);
  const { changeId = '' } = useParams();
  const change = useQuery({ queryKey: keys.change(slug, changeId), queryFn: () => api.change(slug, changeId) });

  const back = (
    <Link className="back-link" to={`/p/${slug}/changes`}>
      <Icon name="chevronLeft" size={16} />
      {t.changes.back}
    </Link>
  );
  if (change.isPending)
    return (
      <div className="page">
        {back}
        <Skeleton lines={6} />
      </div>
    );
  if (change.isError)
    return (
      <div className="page">
        {back}
        <ErrorState error={change.error} onRetry={() => void change.refetch()} />
      </div>
    );
  const c = change.data;
  const prUrl = safeHttpUrl(c.pullRequest?.url);
  const incidents = c.incidents ?? [];
  const target = can.runAgents(role ?? manage) ? verifiable(c) : null;
  return (
    <div className="page">
      {back}
      <header className={`change-head change-head--${c.state}`}>
        <div className="change__badges">
          <ChangeBadges change={c} />
        </div>
        <h1>{c.title}</h1>
        <div className="change__facts">
          <ChangeFacts change={c} />
        </div>
        <dl className="facts facts--inline">
          {c.pullRequest?.number ? (
            <div>
              <dt>{t.run.pullRequest}</dt>
              <dd className="facts__wrap">
                <ExternalLink href={prUrl}>#{c.pullRequest.number}</ExternalLink>
              </dd>
            </div>
          ) : null}
          {c.branch && (
            <div>
              <dt>{t.run.branch}</dt>
              <dd className="facts__wrap">{c.branch}</dd>
            </div>
          )}
          <div>
            <dt>{t.changes.firstRun}</dt>
            <dd>{fmt.dateTime(c.firstRunAt)}</dd>
          </div>
          {c.acceptedAt && (
            <div>
              <dt>{t.changes.acceptedAt}</dt>
              <dd>{fmt.dateTime(c.acceptedAt)}</dd>
            </div>
          )}
        </dl>
        {target && (
          <div className="change-head__actions">
            <Button icon="agent" onClick={() => setVerifying(true)}>
              {t.agents.verifyTitle}
            </Button>
          </div>
        )}
      </header>
      {target && (
        <NewJobDialog
          slug={slug}
          open={verifying}
          onClose={() => setVerifying(false)}
          preset={{ kind: 'verify-pr', ...target }}
          lockKind
        />
      )}
      <HeadPanel change={c} slug={slug} />
      <Section title={t.changes.timeline} lead={t.changes.timelineLead}>
        <ol className="timeline">
          {c.timeline.map((run) => (
            <TimelineItem key={run.id} run={run} slug={slug} />
          ))}
        </ol>
      </Section>
      <TrustReceiptSection slug={slug} changeId={c.id} />
      <Section title={t.changes.incidents}>
        {incidents.length === 0 ? (
          <EmptyState icon="check" title={t.changes.noIncidents} />
        ) : (
          <ul className="incident-minis">
            {incidents.map((incident) => (
              <IncidentRow key={incident.id} incident={incident} />
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
