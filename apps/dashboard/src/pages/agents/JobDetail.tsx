/**
 * One agent job: what it was asked (its input, shown as plain text: it is untrusted), its budget and lease, what it
 * concluded, and the signed runs it produced. A queued or running job can be cancelled; the page refreshes itself
 * while the job is in flight.
 */
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { isApiError } from '../../api/client.ts';
import { api, keys } from '../../api/endpoints.ts';
import type { Job } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { Chip, OriginBadge, OutcomeBadge } from '../../components/Badges.tsx';
import { ConfirmDialog } from '../../components/Dialog.tsx';
import { Icon } from '../../components/Icon.tsx';
import { useToast } from '../../components/Toast.tsx';
import {
  Button,
  ErrorState,
  Mono,
  Notice,
  RelativeTime,
  Section,
  Skeleton,
  errorMessage,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { INTL_TAG } from '../../i18n/locale.ts';
import { agentLabel, elapsedMinutes, formatMinutes, isActive, jobTarget, unsandboxed } from '../../lib/agents.ts';
import { LIVE_MS } from './Agents.tsx';
import { JobStateBadge, ResultBadges, SpendBar, UnsandboxedBadge, jobTitle } from './parts.tsx';

function Fact({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className="facts__wrap">{children}</dd>
    </div>
  );
}

/** The job's input as the agent got it: every value as text, a long report in a scrollable block. */
function InputPanel({ job, slug }: { job: Job; slug: string }) {
  const { t } = useI18n();
  const target = jobTarget(job);
  const sha = (value: string | undefined, fallback: string) =>
    value ? <Mono title={value}>{value}</Mono> : <span className="muted">{fallback}</span>;
  return (
    <Section title={t.agents.input} lead={t.agents.inputLead}>
      {target.type === 'pr' ? (
        <dl className="input-facts">
          <Fact label={t.agents.pullRequest}>{target.number ? `#${target.number}` : '—'}</Fact>
          <Fact label={t.agents.headSha}>{sha(target.headSha, '—')}</Fact>
          <Fact label={t.agents.baseSha}>{sha(target.baseSha, t.agents.baseAuto)}</Fact>
          {target.focus && (
            <Fact label={t.agents.focus}>
              <pre className="untrusted">{target.focus}</pre>
            </Fact>
          )}
        </dl>
      ) : (
        <dl className="input-facts">
          <Fact label={t.agents.bugTitle}>{target.title ?? '—'}</Fact>
          {target.service && <Fact label={t.agents.service}>{target.service}</Fact>}
          <Fact label={t.agents.commit}>{sha(target.commitSha, t.agents.commitDefault)}</Fact>
          {target.incidentId && (
            <Fact label={t.agents.incident}>
              <Link className="link" to={`/p/${slug}/incidents`}>
                {t.agents.openIncidents}
              </Link>
            </Fact>
          )}
          {target.report && (
            <Fact label={t.agents.report}>
              <pre className="untrusted">{target.report}</pre>
            </Fact>
          )}
        </dl>
      )}
    </Section>
  );
}

/** The runs a job produced, each fetched for its title and outcome; a run that cannot be read is still linked. */
function ProducedRuns({ runIds, slug }: { runIds: string[]; slug: string }) {
  const { t } = useI18n();
  const runs = useQueries({
    queries: runIds.slice(0, 50).map((id) => ({
      queryKey: keys.run(id),
      queryFn: () => api.run(id),
      retry: false,
      staleTime: 60_000,
    })),
  });
  if (runIds.length === 0) return <p className="muted">{t.agents.noRuns}</p>;
  return (
    <ul className="job-runs">
      {runIds.slice(0, 50).map((id, i) => {
        const run = runs[i]?.data;
        return (
          <li key={id} className="job-run">
            {run ? <OutcomeBadge outcome={run.outcome} size="sm" /> : <Icon name="file" size={16} />}
            <Link className="link job-run__title" to={`/p/${slug}/runs/${id}`}>
              {run?.title ?? <Mono>{id}</Mono>}
            </Link>
            {run && (
              <>
                <Chip>{t.kind[run.kind]}</Chip>
                <OriginBadge origin={run.origin} compact />
                <RelativeTime iso={run.receivedAt} />
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function JobDetail() {
  const { t, fmt, locale } = useI18n();
  const tag = INTL_TAG[locale];
  const { slug, role, manage } = useProjectContext();
  const { jobId = '' } = useParams();
  const client = useQueryClient();
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const job = useQuery({
    queryKey: keys.job(jobId),
    queryFn: () => api.job(jobId),
    refetchInterval: (query) => (query.state.data && isActive(query.state.data) ? LIVE_MS : false),
  });
  const cancel = useMutation({
    mutationFn: () => api.cancelJob(jobId),
    onSuccess: (next) => {
      client.setQueryData(keys.job(jobId), next);
      void client.invalidateQueries({ queryKey: ['project', slug, 'jobs'] });
      setConfirming(false);
      toast(t.agents.cancelled);
    },
    onError: (error) => {
      setConfirming(false);
      if (isApiError(error) && error.status === 409) {
        toast(t.agents.cancelConflict, 'info');
        void job.refetch();
      } else toast(errorMessage(error, t), 'failed');
    },
  });

  const back = (
    <Link className="back-link" to={`/p/${slug}/agents`}>
      <Icon name="chevronLeft" size={16} />
      {t.agents.back}
    </Link>
  );
  if (job.isPending)
    return (
      <div className="page">
        {back}
        <Skeleton lines={6} />
      </div>
    );
  if (job.isError)
    return (
      <div className="page">
        {back}
        <ErrorState error={job.error} onRetry={() => void job.refetch()} />
      </div>
    );

  const j = job.data;
  const active = isActive(j);
  const elapsed = elapsedMinutes(j);
  const agent = agentLabel(j.runner);
  const spent = j.spentUsd ?? j.result?.costUsd;
  const canCancel = active && can.runAgents(role ?? manage);

  return (
    <div className="page">
      {back}
      <header
        className={`job-head job-head--${j.state === 'running' ? 'running' : j.state === 'failed' ? 'failed' : (j.result?.outcome ?? j.state)}`}
      >
        <div className="job-head__top">
          <div className="change__badges">
            <JobStateBadge job={j} size="md" />
            <Chip>{t.agents.kind[j.kind]}</Chip>
            {unsandboxed(j) && <UnsandboxedBadge size="md" />}
            {active && (
              <span className="live" role="status">
                <span className="pulse" aria-hidden="true" />
                {t.agents.live}
              </span>
            )}
          </div>
          {canCancel && (
            <Button variant="danger" icon="cross" onClick={() => setConfirming(true)}>
              {t.agents.cancel}
            </Button>
          )}
        </div>
        <h1>{jobTitle(j, t)}</h1>
        <dl className="facts facts--inline">
          <Fact label={t.agents.createdBy}>
            {j.createdBy.type === 'system' ? t.agents.system : (j.createdBy.name ?? t.app.unknown)}
          </Fact>
          <Fact label={t.agents.created}>{fmt.dateTime(j.createdAt)}</Fact>
          <Fact label={t.agents.started}>
            {j.startedAt ? fmt.dateTime(j.startedAt) : <span className="muted">{t.agents.notStarted}</span>}
          </Fact>
          {j.finishedAt && <Fact label={t.agents.finished}>{fmt.dateTime(j.finishedAt)}</Fact>}
          <Fact label={t.agents.runner}>{j.runner?.name ?? <span className="muted">{t.agents.noRunner}</span>}</Fact>
          {agent && <Fact label={t.agents.agent}>{agent}</Fact>}
          <Fact label={t.agents.attempts}>{fmt.number(j.attempts)}</Fact>
          {active && j.leaseUntil && (
            <Fact label={t.agents.lease}>{t.agents.leaseUntil(fmt.relative(j.leaseUntil))}</Fact>
          )}
        </dl>
      </header>
      {unsandboxed(j) && (
        <Notice tone="attention" title={t.agents.unsandboxed} icon="shieldOff">
          <p>{t.agents.unsandboxedHint}</p>
        </Notice>
      )}
      {j.error && (
        <Notice tone={j.state === 'cancelled' ? 'info' : 'failed'} title={t.agents.error}>
          <p className="integration-error">{j.error}</p>
        </Notice>
      )}
      <div className="job-layout">
        <div className="job-layout__main">
          <Section title={t.agents.result}>
            {j.result ? (
              <div className="stack">
                <div className="change__badges">
                  <OutcomeBadge outcome={j.result.outcome} size="md" />
                  <ResultBadges job={j} />
                </div>
                {j.result.summary && <p className="job-summary">{j.result.summary}</p>}
                {j.kind === 'verify-pr' && j.result.outcome === 'passed' && (
                  <p className="muted">{t.verification.passNote}</p>
                )}
              </div>
            ) : (
              <p className="muted">{t.agents.noResult}</p>
            )}
          </Section>
          <Section title={t.agents.runs} lead={t.agents.runsLead}>
            <ProducedRuns runIds={j.result?.runIds ?? []} slug={slug} />
          </Section>
          <InputPanel job={j} slug={slug} />
        </div>
        <div className="job-layout__aside">
          <Section title={t.agents.budget} lead={t.agents.budgetLead}>
            <div className="stack">
              <SpendBar spent={spent} limit={j.budget.maxUsd} label={t.agents.money} />
              <SpendBar
                spent={elapsed}
                limit={j.budget.maxMinutes}
                label={t.agents.time}
                format={(n) => formatMinutes(tag, n)}
              />
            </div>
          </Section>
        </div>
      </div>
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => cancel.mutate()}
        title={t.agents.cancelTitle}
        confirmLabel={t.agents.cancelConfirm}
        busy={cancel.isPending}
      >
        <p>{j.state === 'running' ? t.agents.cancelRunning : t.agents.cancelQueued}</p>
      </ConfirmDialog>
    </div>
  );
}
