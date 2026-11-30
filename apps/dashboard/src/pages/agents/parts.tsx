/** Small pieces shared by the agent pages: state badge, spend bar, a job's title, result badges, the policy banner. */
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import type { AgentPolicy, Job } from '../../api/types.ts';
import { ToneBadge } from '../../components/Badges.tsx';
import { Icon } from '../../components/Icon.tsx';
import { Notice } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { INTL_TAG } from '../../i18n/locale.ts';
import { JOB_STATE_TONE, blockedReason, jobTarget, spendRatio, spendTone } from '../../lib/agents.ts';
import { usd } from '../../lib/kpis.ts';

export function JobStateBadge({ job, size = 'sm' }: { job: Pick<Job, 'state'>; size?: 'sm' | 'md' | 'lg' }) {
  const { t } = useI18n();
  if (job.state === 'running')
    return (
      <span className={`badge badge--running badge--${size}`}>
        <span className="pulse" aria-hidden="true" />
        <span>{t.agents.state.running}</span>
      </span>
    );
  if (job.state === 'succeeded')
    return (
      <span className={`badge badge--done badge--${size}`}>
        <Icon name="check" size={14} />
        <span>{t.agents.state.succeeded}</span>
      </span>
    );
  if (job.state === 'queued')
    return (
      <span className={`badge badge--pending badge--${size}`}>
        <Icon name="clock" size={14} />
        <span>{t.agents.state.queued}</span>
      </span>
    );
  return (
    <ToneBadge tone={JOB_STATE_TONE[job.state]} size={size}>
      {t.agents.state[job.state]}
    </ToneBadge>
  );
}

/** What the job works on, as one line of plain text (the input is untrusted: never markup). */
export function jobTitle(job: Pick<Job, 'kind' | 'input'>, t: ReturnType<typeof useI18n>['t']): string {
  const target = jobTarget(job);
  if (target.type === 'pr') return target.number ? t.agents.prTarget(target.number) : t.agents.prUnknown;
  return target.title?.trim() || t.agents.bugUnknown;
}

/**
 * Spent against a limit, as a bar and the words beside it. The bar is decoration (aria-hidden); the words carry the
 * numbers. Unknown spend is said, never drawn as an empty bar.
 */
export function SpendBar({
  spent,
  limit,
  label,
  format,
  compact,
}: {
  spent: number | null | undefined;
  limit: number;
  label?: string;
  format?: (n: number) => string;
  compact?: boolean;
}) {
  const { t, locale } = useI18n();
  const money = format ?? ((n: number) => usd(INTL_TAG[locale], n));
  const ratio = spendRatio(spent, limit);
  const tone = spendTone(ratio);
  return (
    <span className={`spend spend--${tone}${compact ? ' spend--compact' : ''}`}>
      {label && <span className="spend__label">{label}</span>}
      <span className="spend__track" aria-hidden="true">
        {ratio !== null && <span className="spend__fill" style={{ width: `${Math.max(ratio * 100, 2)}%` }} />}
      </span>
      <span className="spend__text">
        {spent === null || spent === undefined ? (
          <>
            <span className="muted">{t.agents.notMeasured}</span> / {money(limit)}
          </>
        ) : (
          t.agents.spentOf(money(spent), money(limit))
        )}
      </span>
    </span>
  );
}

/** The runner ran the agent outside a container: its evidence deserves care (docs/agents.md). */
export function UnsandboxedBadge({ size = 'sm' }: { size?: 'sm' | 'md' }) {
  const { t } = useI18n();
  return (
    <span className={`badge badge--${size} badge--unsandboxed`} title={t.agents.unsandboxedHint}>
      <Icon name="shieldOff" size={14} />
      <span>{t.agents.unsandboxed}</span>
      <span className="visually-hidden">: {t.agents.unsandboxedHint}</span>
    </span>
  );
}

/** Evidence-backed (verify-pr) or reproduced (reproduce-bug): only when the runner said so, never guessed. */
export function ResultBadges({ job }: { job: Job }) {
  const { t } = useI18n();
  const result = job.result;
  if (!result) return null;
  return (
    <>
      {job.kind === 'verify-pr' &&
        typeof result.evidenceBacked === 'boolean' &&
        (result.evidenceBacked ? (
          <span className="badge badge--sm badge--evidence" title={t.agents.evidenceBackedHint}>
            <Icon name="seal" size={14} />
            <span>{t.agents.evidenceBacked}</span>
          </span>
        ) : (
          <span className="badge badge--sm badge--note" title={t.agents.notEvidenceBackedHint}>
            <Icon name="info" size={14} />
            <span>{t.agents.notEvidenceBacked}</span>
          </span>
        ))}
      {job.kind === 'reproduce-bug' &&
        typeof result.reproduced === 'boolean' &&
        (result.reproduced ? (
          <ToneBadge tone="failed" size="sm" title={t.agents.reproducedHint}>
            {t.agents.reproduced}
          </ToneBadge>
        ) : (
          <ToneBadge tone="neutral" size="sm" title={t.agents.notReproducedHint}>
            {t.agents.notReproduced}
          </ToneBadge>
        ))}
    </>
  );
}

/** The project's agent policy: members may read it. A server without agent support (404) reads as "no policy". */
export function useAgentPolicy(slug: string, enabled = true) {
  return useQuery({
    queryKey: keys.agentPolicy(slug),
    queryFn: () => api.agentPolicy(slug),
    enabled: enabled && !!slug,
    retry: false,
    staleTime: 15_000,
  });
}

/** Why no job will start right now (stopped, off, over the cap), with the way to the settings; nothing otherwise. */
export function PolicyBanner({
  policy,
  slug,
  settingsLink,
}: {
  policy: AgentPolicy;
  slug: string;
  settingsLink: boolean;
}) {
  const { t, locale } = useI18n();
  const reason = blockedReason(policy);
  if (!reason) return null;
  const link = settingsLink ? (
    <Link className="link" to={`/p/${slug}/settings/agents`}>
      {t.agents.toSettings}
    </Link>
  ) : null;
  if (reason === 'stopped')
    return (
      <div className="stop-banner" role="alert">
        <span className="stop-banner__icon" aria-hidden="true">
          <Icon name="stop" size={20} />
        </span>
        <div className="stop-banner__text">
          <p className="stop-banner__title">{t.agents.stoppedBanner}</p>
          {policy.stoppedReason && (
            <p className="stop-banner__body">
              {policy.stoppedBy
                ? t.agents.stoppedBy(policy.stoppedBy, policy.stoppedReason)
                : t.agents.stoppedNoName(policy.stoppedReason)}
            </p>
          )}
        </div>
        {link}
      </div>
    );
  return (
    <Notice tone={reason === 'cap' ? 'attention' : 'info'}>
      <p>
        {reason === 'cap'
          ? `${t.agents.capBanner} ${t.agents.spendTodayOf(usd(INTL_TAG[locale], policy.spentTodayUsd), usd(INTL_TAG[locale], policy.dailyUsdCap))}.`
          : t.agents.disabledBanner}{' '}
        {link}
      </p>
    </Notice>
  );
}
