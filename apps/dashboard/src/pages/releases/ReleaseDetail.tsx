/**
 * One release: the ladder, then each stage with the evidence it takes to leave it. The server computes every state
 * from signed evidence (docs/stages.md); this page shows it, offers a sign-off to people whose role the stage lists,
 * and a promotion to QA leads and admins when the release is eligible. A refusal is shown with the server's reasons.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { isApiError } from '../../api/client.ts';
import { api, keys } from '../../api/endpoints.ts';
import type { ProjectRole, Release, ReleaseServiceStatus, ReleaseStageStatus, Stage } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { Chip } from '../../components/Badges.tsx';
import { ConfirmDialog } from '../../components/Dialog.tsx';
import { Icon } from '../../components/Icon.tsx';
import { useToast } from '../../components/Toast.tsx';
import {
  Button,
  EmptyState,
  ErrorState,
  Mono,
  Notice,
  RelativeTime,
  Section,
  Skeleton,
  Textarea,
  Field,
  errorMessage,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { shortSha } from '../../lib/format.ts';
import { normalizeState, shortDigest, signOffAccess } from '../../lib/stages.ts';
import { ReleaseCriteriaSection } from '../criteria/ReleaseCriteria.tsx';
import { ReleaseJourneysSection } from '../journeys/ReleaseJourneys.tsx';
import { ActorName, LadderStrip, StageStateBadge } from './parts.tsx';

type Decision = 'approve' | 'reject';

const SERVICE_TONE = { success: 'passed', failure: 'failed', pending: 'attention' } as const;
const SERVICE_ICON = { success: 'check', failure: 'cross', pending: 'clock' } as const;

function ServiceStateBadge({ state }: { state: ReleaseServiceStatus['state'] }) {
  const { t } = useI18n();
  return (
    <span className={`badge badge--${SERVICE_TONE[state]} badge--sm`}>
      <Icon name={SERVICE_ICON[state]} size={14} />
      <span>{t.releases.serviceState[state]}</span>
    </span>
  );
}

function ServicesTable({ stage, services, slug }: { stage: string; services: ReleaseServiceStatus[]; slug: string }) {
  const { t } = useI18n();
  return (
    <div className="table-wrap" tabIndex={0}>
      <table className="table table--compact">
        <caption className="visually-hidden">
          {t.releases.services} — {stage}
        </caption>
        <thead>
          <tr>
            <th scope="col">{t.releases.service}</th>
            <th scope="col">{t.releases.digest}</th>
            <th scope="col">{t.releases.status}</th>
            <th scope="col">{t.releases.reason}</th>
            <th scope="col">{t.releases.lastRun}</th>
          </tr>
        </thead>
        <tbody>
          {services.map((s) => (
            <tr key={s.service}>
              <th scope="row">{s.service}</th>
              <td>
                <Mono title={s.digest}>{shortDigest(s.digest)}</Mono>
              </td>
              <td>
                <ServiceStateBadge state={s.state} />
              </td>
              <td className="wrap">{s.reason}</td>
              <td>
                {s.lastRunId ? (
                  <Link className="link" to={`/p/${slug}/runs/${s.lastRunId}`}>
                    {t.releases.openRun}
                    <span className="visually-hidden">
                      {' '}
                      — {s.service}, {stage}
                    </span>
                  </Link>
                ) : (
                  <span className="muted">{t.releases.noRun}</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SignOffs({ status }: { status: ReleaseStageStatus }) {
  const { t } = useI18n();
  const approved = status.signOffs.filter((s) => s.decision === 'approve').length;
  return (
    <div className="stack">
      <p className="stage-signoff__summary">
        {status.signOffRequired === 0 ? (
          t.releases.signOffNone
        ) : (
          <>
            <span>{t.releases.signOffNeeded(status.signOffRequired)}</span>
            <span className={`badge badge--sm ${status.signOffMet ? 'badge--passed' : 'badge--attention'}`}>
              <Icon name={status.signOffMet ? 'check' : 'clock'} size={14} />
              <span>{status.signOffMet ? t.releases.signOffMet : t.releases.signOffNotMet}</span>
            </span>
            <span className="muted">{t.releases.signOffApproved(approved)}</span>
          </>
        )}
      </p>
      {status.signOffs.length === 0 ? (
        status.signOffRequired > 0 && <p className="muted">{t.releases.noSignOffs}</p>
      ) : (
        <div className="table-wrap" tabIndex={0}>
          <table className="table table--compact">
            <caption className="visually-hidden">
              {t.releases.signOffs} — {status.stage}
            </caption>
            <thead>
              <tr>
                <th scope="col">{t.releases.who}</th>
                <th scope="col">{t.releases.role}</th>
                <th scope="col">{t.releases.decision}</th>
                <th scope="col">{t.releases.comment}</th>
                <th scope="col">{t.releases.when}</th>
              </tr>
            </thead>
            <tbody>
              {status.signOffs.map((s) => (
                <tr key={s.id}>
                  <th scope="row">{s.user}</th>
                  <td>{t.roles[s.role]}</td>
                  <td>
                    <span className={`badge badge--sm ${s.decision === 'approve' ? 'badge--passed' : 'badge--failed'}`}>
                      <Icon name={s.decision === 'approve' ? 'check' : 'cross'} size={14} />
                      <span>{t.releases.decisionWord[s.decision]}</span>
                    </span>
                  </td>
                  <td className="wrap">{s.comment ?? <span className="muted">—</span>}</td>
                  <td>
                    <RelativeTime iso={s.at} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function SignOffForm({ slug, version, stage }: { slug: string; version: string; stage: string }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const [decision, setDecision] = useState<Decision | null>(null);
  const [comment, setComment] = useState('');
  const [touched, setTouched] = useState(false);
  const record = useMutation({
    mutationFn: (d: Decision) =>
      api.signOffRelease(slug, version, { stage, decision: d, ...(comment.trim() ? { comment: comment.trim() } : {}) }),
    onSuccess: (signOff) => {
      toast(t.releases.signOffRecorded[signOff.decision], signOff.decision === 'approve' ? 'passed' : 'failed');
      setDecision(null);
      setComment('');
      setTouched(false);
      void client.invalidateQueries({ queryKey: keys.release(slug, version) });
      void client.invalidateQueries({ queryKey: keys.releases(slug) });
    },
    onError: () => {
      // The ladder may have moved under this person (a promotion, a rejection): look again.
      void client.invalidateQueries({ queryKey: keys.release(slug, version) });
    },
  });
  const needComment = decision === 'reject' && !comment.trim();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!decision || needComment) return;
    record.mutate(decision);
  };
  return (
    <form className="stack stage-signoff" onSubmit={submit} noValidate aria-label={t.releases.signOffTitle(stage)}>
      <h4 className="sub-title">{t.releases.signOffTitle(stage)}</h4>
      <p className="field__hint">{t.releases.signOffLead}</p>
      <div className="decide" role="radiogroup" aria-label={t.releases.signOffTitle(stage)}>
        <button
          type="button"
          role="radio"
          aria-checked={decision === 'approve'}
          className="decide__opt decide__opt--approve"
          onClick={() => setDecision('approve')}
        >
          <Icon name="check" size={18} />
          {t.signoff.approve}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={decision === 'reject'}
          className="decide__opt decide__opt--reject"
          onClick={() => setDecision('reject')}
        >
          <Icon name="cross" size={18} />
          {t.signoff.reject}
        </button>
      </div>
      {decision && (
        <>
          <Field
            label={t.signoff.comment}
            hint={t.signoff.commentHint}
            optional={decision === 'approve'}
            error={touched && needComment ? t.signoff.commentRequired : null}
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
          {record.isError && <Notice tone="failed">{errorMessage(record.error, t)}</Notice>}
          <Button
            type="submit"
            variant={decision === 'approve' ? 'approve' : 'danger'}
            busy={record.isPending}
            className="btn--block"
          >
            {decision === 'approve' ? t.releases.submitApprove : t.releases.submitReject}
          </Button>
        </>
      )}
    </form>
  );
}

function StageCard({
  status,
  index,
  total,
  policy,
  release,
  slug,
  role,
  mayPromote,
  onPromote,
}: {
  status: ReleaseStageStatus;
  index: number;
  total: number;
  policy: Stage | undefined;
  release: Release;
  slug: string;
  role: ProjectRole | null;
  mayPromote: boolean;
  onPromote: (stage: string) => void;
}) {
  const { t, fmt } = useI18n();
  const headingId = useId();
  const state = normalizeState(status.state);
  const access = signOffAccess(role, policy, status);
  const listed = !!role && !!policy && (policy.signOff.roles as readonly string[]).includes(role);
  const allowed = policy?.signOff.roles.map((r) => t.roles[r]).join(', ') ?? '';
  const entry =
    state === 'promoted'
      ? status.promotedAt && status.promotedBy
        ? t.releases.promotedAt(
            fmt.dateTime(status.promotedAt),
            t.releases.by(status.promotedBy.name, t.releases.actor[status.promotedBy.type]),
          )
        : index === 0
          ? t.releases.promotedAtOnCreate(fmt.dateTime(release.createdAt))
          : t.releases.stateHint.promoted
      : t.releases.stateHint[state];

  return (
    <section className={`stage-card stage-card--${state}`} aria-labelledby={headingId}>
      <header className="stage-card__head">
        <h2 id={headingId} className="stage-card__name">
          {status.stage}
        </h2>
        <StageStateBadge state={state} size="md" />
        <span className="muted stage-card__pos">{t.stages.position(index + 1, total)}</span>
      </header>
      <p className="stage-card__entry">{entry}</p>
      {status.reasons.length > 0 && (
        <div className="stage-card__reasons">
          <h3 className="sub-title">{t.releases.whyNot}</h3>
          <ul className="lines">
            {status.reasons.map((reason, i) => (
              <li key={i}>{reason}</li>
            ))}
          </ul>
        </div>
      )}
      {state === 'eligible' &&
        (mayPromote ? (
          <div className="stage-card__action">
            <Button variant="primary" icon="chevronRight" onClick={() => onPromote(status.stage)}>
              {t.releases.promote(status.stage)}
            </Button>
          </div>
        ) : (
          <p className="muted">{t.releases.promoteRole}</p>
        ))}
      <div className="stage-card__evidence">
        <h3 className="sub-title">{t.releases.evidence(status.stage)}</h3>
        <p className="field__hint">{t.releases.evidenceLead}</p>
        <ServicesTable stage={status.stage} services={status.services} slug={slug} />
        <SignOffs status={status} />
        {access === 'yes' && <SignOffForm slug={slug} version={release.version} stage={status.stage} />}
        {access === 'notReached' && listed && policy && policy.signOff.required > 0 && (
          <p className="stage-card__note">
            <Icon name="lock" size={15} />
            <span>{t.releases.access.notReached(status.stage)}</span>
          </p>
        )}
        {access === 'role' && (
          <p className="stage-card__note">
            <Icon name="lock" size={15} />
            <span>{t.releases.access.role(role ? t.roles[role] : '', allowed)}</span>
          </p>
        )}
        {access === 'noRole' && (
          <p className="stage-card__note">
            <Icon name="lock" size={15} />
            <span>{t.releases.access.noRole}</span>
          </p>
        )}
      </div>
    </section>
  );
}

export function ReleaseDetail() {
  const { t, fmt } = useI18n();
  const { slug, role, manage } = useProjectContext();
  const { version = '' } = useParams();
  const client = useQueryClient();
  const toast = useToast();
  const [promoting, setPromoting] = useState<string | null>(null);
  const release = useQuery({ queryKey: keys.release(slug, version), queryFn: () => api.release(slug, version) });
  const ladder = useQuery({ queryKey: keys.stages(slug), queryFn: () => api.stages(slug) });
  const promote = useMutation({
    mutationFn: (to: string) => api.promoteRelease(slug, version, to),
    onSuccess: (_, to) => {
      toast(t.releases.promoted(to), 'passed');
      setPromoting(null);
      void client.invalidateQueries({ queryKey: keys.release(slug, version) });
      void client.invalidateQueries({ queryKey: keys.releases(slug) });
    },
    onError: () => {
      // A refusal means the evidence moved: show the reasons and the page as it is now.
      void client.invalidateQueries({ queryKey: keys.release(slug, version) });
    },
  });
  const closePromote = () => {
    setPromoting(null);
    promote.reset();
  };
  const back = (
    <Link className="back-link" to={`/p/${slug}/releases`}>
      <Icon name="chevronLeft" size={16} />
      {t.releases.back}
    </Link>
  );

  if (release.isPending)
    return (
      <div className="page">
        {back}
        <Skeleton lines={6} />
      </div>
    );
  if (release.isError) {
    const noLadder = isApiError(release.error) && release.error.status === 409;
    return (
      <div className="page">
        {back}
        {noLadder ? (
          <EmptyState icon="layers" title={t.releases.noLadder}>
            <p>{t.releases.noLadderHint}</p>
          </EmptyState>
        ) : (
          <ErrorState error={release.error} onRetry={() => void release.refetch()} />
        )}
      </div>
    );
  }

  const data = release.data;
  const policies = ladder.data?.stages ?? [];
  const refusal = promote.isError && isApiError(promote.error) ? promote.error : null;

  return (
    <div className="page">
      {back}
      <header className="release-head">
        <div className="release-head__top">
          <h1 className="release-head__version">{data.version}</h1>
          <p className="muted">
            <ActorName actor={data.createdBy} /> · <RelativeTime iso={data.createdAt} />
          </p>
        </div>
        <LadderStrip ladder={data.ladder} version={data.version} />
        <dl className="facts facts--inline">
          <div>
            <dt>{t.releases.commit}</dt>
            <dd>
              <Mono title={data.commitSha}>{shortSha(data.commitSha)}</Mono>
            </dd>
          </div>
          {data.changeId && (
            <div>
              <dt>{t.releases.change}</dt>
              <dd className="facts__wrap">
                <Link className="link" to={`/p/${slug}/changes/${encodeURIComponent(data.changeId)}`}>
                  {data.changeId}
                </Link>
              </dd>
            </div>
          )}
          <div>
            <dt>{t.releases.created}</dt>
            <dd>{fmt.dateTime(data.createdAt)}</dd>
          </div>
        </dl>
      </header>
      <Section title={t.releases.builds} lead={t.releases.buildsLead} flush>
        <div className="table-wrap" tabIndex={0}>
          <table className="table table--compact">
            <caption className="visually-hidden">{t.releases.builds}</caption>
            <thead>
              <tr>
                <th scope="col">{t.releases.service}</th>
                <th scope="col">{t.releases.digest}</th>
              </tr>
            </thead>
            <tbody>
              {data.builds.map((b) => (
                <tr key={b.service}>
                  <th scope="row">
                    <Chip>{b.service}</Chip>
                  </th>
                  <td className="wrap">
                    <Mono title={b.digest}>{b.digest}</Mono>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
      <div className="stage-list">
        {data.ladder.map((status, index) => (
          <StageCard
            key={status.stage}
            status={status}
            index={index}
            total={data.ladder.length}
            policy={policies.find((p) => p.name === status.stage)}
            release={data}
            slug={slug}
            role={role}
            mayPromote={can.promoteReleases(role ?? manage)}
            onPromote={setPromoting}
          />
        ))}
      </div>
      <ReleaseCriteriaSection key={data.version} slug={slug} version={data.version} />
      <ReleaseJourneysSection key={`journeys-${data.version}`} slug={slug} version={data.version} release={data} />
      <ConfirmDialog
        open={promoting !== null}
        onClose={closePromote}
        onConfirm={() => promoting && promote.mutate(promoting)}
        title={t.releases.promoteTitle(data.version, promoting ?? '')}
        confirmLabel={t.releases.promoteConfirm}
        busy={promote.isPending}
        danger={false}
      >
        <div className="stack">
          <p>{t.releases.promoteBody(promoting ?? '')}</p>
          {promote.isError && (
            <Notice
              tone="failed"
              title={refusal && refusal.status === 409 ? t.releases.promoteRefused(promoting ?? '') : undefined}
            >
              {refusal && refusal.reasons.length > 0 ? (
                <ul className="lines">
                  {refusal.reasons.map((reason, i) => (
                    <li key={i}>{reason}</li>
                  ))}
                </ul>
              ) : (
                errorMessage(promote.error, t)
              )}
            </Notice>
          )}
        </div>
      </ConfirmDialog>
    </div>
  );
}
