import type { RunDetail, RunOrigin } from '../../api/types.ts';
import { Chip, OriginBadge, ToneBadge } from '../../components/Badges.tsx';
import { Icon } from '../../components/Icon.tsx';
import { Mono, RelativeTime } from '../../components/ui.tsx';
import { Link } from 'react-router';
import { useI18n } from '../../i18n/index.tsx';
import { INTL_TAG } from '../../i18n/locale.ts';
import { usd } from '../../lib/kpis.ts';
import { shortSha } from '../../lib/format.ts';
import { TONE_ICON } from '../../lib/outcome.ts';

/**
 * When the CI job says which commit it checked out (`ci.sha`) and the evidence names another (`commit.sha`), the
 * evidence was not made by that run: say so. Either may be abbreviated, so a prefix match is a match.
 */
export function commitMismatch(run: Pick<RunDetail, 'commit' | 'ci'>): { evidence: string; ci: string } | null {
  const ciSha = run.ci?.sha;
  const sha = run.commit.sha;
  if (!ciSha || !sha) return null;
  const a = sha.toLowerCase();
  const b = ciSha.toLowerCase();
  if (a.startsWith(b) || b.startsWith(a)) return null;
  return { evidence: shortSha(sha), ci: shortSha(ciSha) };
}

/** Verdict words the outcome badge already says. */
const PLAIN_VERDICTS = ['pass', 'passed', 'fail', 'failed'];

export function safeHttpUrl(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A link taken from the manifest (pull request, CI run). Whoever pushed the evidence chose it, so the destination's
 * host is always shown next to the text: a person sees where it goes before following it.
 */
export function ExternalLink({ href, children }: { href: string | undefined; children: React.ReactNode }) {
  const { t } = useI18n();
  if (!href) return <>{children}</>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      referrerPolicy="no-referrer"
      className="link link--ext"
    >
      <span className="link__text">
        {children}
        <Icon name="external" size={13} label={t.app.openExternal} />
      </span>
      <span className="link__host">{new URL(href).host}</span>
    </a>
  );
}

/**
 * The CI job behind a run pushed with a CI credential: the identity vouching for it and the OIDC claims of the job.
 * The claims are verified by the server but come from the CI system: shown as text, never as links.
 */
export function CiOrigin({ origin }: { origin: RunOrigin }) {
  const { t } = useI18n();
  const ci = origin.ci;
  if (origin.type !== 'ci' || !ci) return null;
  const rows: Array<[string, string | undefined, boolean]> = [
    [t.origin.ciIdentity, ci.identity.name, false],
    [t.origin.ciRepository, ci.claims.repository, true],
    [t.origin.ciRef, ci.claims.ref, true],
    [t.origin.ciWorkflow, ci.claims.workflow, true],
    [t.origin.ciRun, ci.claims.runId, true],
    [t.origin.ciActor, ci.claims.actor, false],
    [t.origin.ciSha, ci.claims.sha ? shortSha(ci.claims.sha) : undefined, true],
  ];
  return (
    <section className="ci-origin" aria-label={t.origin.ciTitle}>
      <p className="ci-origin__title">
        <Icon name="terminal" size={14} />
        {t.origin.ciTitle}
      </p>
      <dl className="ci-origin__facts">
        {rows
          .filter(([, value]) => value)
          .map(([label, value, mono]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{mono ? <Mono title={value}>{value}</Mono> : value}</dd>
            </div>
          ))}
      </dl>
    </section>
  );
}

/**
 * The run's identity: the outcome as a stamp, what was tested, the summary, where it ran, and who vouches for it
 * (a signing runner, a revoked one, or a person by hand).
 */
export function RunHeader({
  run,
  jobId,
  unsandboxed,
}: {
  run: RunDetail;
  jobId?: string | null;
  /** The agent job behind it ran outside a container (docs/agents.md). */
  unsandboxed?: boolean;
}) {
  const { t, fmt, locale } = useI18n();
  const mismatch = commitMismatch(run);
  const tone = run.outcome;
  const duration = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime();
  const manual = run.origin.type === 'manual';
  return (
    <header className={`run-head run-head--${tone}${manual ? ' run-head--manual' : ''}`}>
      <div className="run-head__stamp" aria-hidden="true">
        <Icon name={TONE_ICON[tone]} size={26} />
      </div>
      <div className="run-head__body">
        <div className="run-head__badges">
          <ToneBadge tone={tone} size="lg">
            {t.outcome[tone]}
          </ToneBadge>
          {run.verdict && !PLAIN_VERDICTS.includes(run.verdict.toLowerCase()) && (
            <span className="chip chip--mono" title={t.run.verdict}>
              <span className="visually-hidden">{t.run.verdict}: </span>
              {run.verdict}
            </span>
          )}
          <Chip>{t.kind[run.kind]}</Chip>
          {unsandboxed && (
            <span className="badge badge--sm badge--unsandboxed" title={t.agents.unsandboxedHint}>
              <Icon name="shieldOff" size={14} />
              <span>{t.agents.unsandboxed}</span>
            </span>
          )}
          {mismatch && (
            <ToneBadge tone="attention" size="sm" title={t.run.commitMismatch(mismatch.evidence, mismatch.ci)}>
              {t.run.commitMismatch(mismatch.evidence, mismatch.ci)}
            </ToneBadge>
          )}
        </div>
        <h1 className="run-head__title">{run.title}</h1>
        {run.summary && <p className="run-head__summary">{run.summary}</p>}
        <div className="run-head__origin">
          <OriginBadge origin={run.origin} />
          {!manual && run.signature.verified && run.signature.keyId && (
            <span className="run-head__key">
              {t.run.keyId} <Mono>{run.signature.keyId}</Mono>
              {run.signature.signedAt && (
                <>
                  {' '}
                  <RelativeTime iso={run.signature.signedAt} />
                </>
              )}
            </span>
          )}
          {manual && run.origin.user && <span className="run-head__key">{t.origin.manualBy(run.origin.user)}</span>}
          {!manual && !run.signature.verified && (
            <ToneBadge tone="attention" size="sm">
              {t.origin.unsigned}
            </ToneBadge>
          )}
        </div>
        <CiOrigin origin={run.origin} />
      </div>
      <dl className="facts">
        <div>
          <dt>{t.run.service}</dt>
          <dd>{run.service ?? t.runs.projectWide}</dd>
        </div>
        <div>
          <dt>{t.run.stage}</dt>
          <dd>{run.stage}</dd>
        </div>
        <div>
          <dt>{t.run.commit}</dt>
          <dd>
            {run.commit.sha ? (
              <>
                <Mono title={run.commit.sha}>{shortSha(run.commit.sha)}</Mono>
                {run.commit.dirty && <span className="muted"> ({t.runs.dirty})</span>}
              </>
            ) : (
              <span className="muted">{t.runs.noCommit}</span>
            )}
          </dd>
        </div>
        {run.commit.branch && (
          <div>
            <dt>{t.run.branch}</dt>
            <dd className="facts__wrap">{run.commit.branch}</dd>
          </div>
        )}
        {run.pullRequest?.number ? (
          <div>
            <dt>{t.run.pullRequest}</dt>
            <dd className="facts__wrap">
              <ExternalLink href={safeHttpUrl(run.pullRequest.url)}>#{run.pullRequest.number}</ExternalLink>
            </dd>
          </div>
        ) : null}
        {run.ci?.provider && (
          <div>
            <dt>{t.run.ci}</dt>
            <dd className="facts__wrap">
              <ExternalLink href={safeHttpUrl(run.ci.runUrl)}>
                {run.ci.provider}
                {run.ci.job ? ` / ${run.ci.job}` : ''}
              </ExternalLink>
            </dd>
          </div>
        )}
        <div>
          <dt>{t.run.received}</dt>
          <dd>
            <RelativeTime iso={run.receivedAt} />
          </dd>
        </div>
        {duration > 0 && (
          <div>
            <dt>{t.run.duration}</dt>
            <dd>{fmt.duration(duration)}</dd>
          </div>
        )}
        {run.change?.id && (
          <div>
            <dt>{t.run.change}</dt>
            <dd className="facts__wrap">
              <Link className="link" to={`/p/${run.project}/changes/${encodeURIComponent(run.change.id)}`}>
                {run.change.id}
              </Link>
              {run.change.revert && <span className="muted"> ({t.changes.revert})</span>}
            </dd>
          </div>
        )}
        {jobId && (
          <div>
            <dt>{t.run.job}</dt>
            <dd className="facts__wrap">
              <Link className="link" to={`/p/${run.project}/agents/${jobId}`}>
                <Icon name="agent" size={13} />
                {t.run.openJob}
              </Link>
            </dd>
          </div>
        )}
        {run.cost && (run.cost.usd !== undefined || run.cost.inputTokens !== undefined) && (
          <div>
            <dt>{t.run.cost}</dt>
            <dd className="facts__wrap">
              {run.cost.usd !== undefined && usd(INTL_TAG[locale], run.cost.usd)}
              {run.cost.inputTokens !== undefined && (
                <span className="facts__sub">
                  {t.run.tokens(fmt.number(run.cost.inputTokens), fmt.number(run.cost.outputTokens ?? 0))}
                </span>
              )}
              {run.cost.agent && <span className="facts__sub">{t.run.costBy(run.cost.agent)}</span>}
            </dd>
          </div>
        )}
        {run.build?.digest && (
          <div>
            <dt>{t.run.build}</dt>
            <dd>
              <Mono title={run.build.digest}>{run.build.digest.replace(/^sha256:/, '').slice(0, 12)}</Mono>
            </dd>
          </div>
        )}
        <div>
          <dt>{t.run.vgateVersion}</dt>
          <dd>{run.vgateVersion}</dd>
        </div>
      </dl>
    </header>
  );
}
