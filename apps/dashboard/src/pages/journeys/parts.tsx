/**
 * Shared by the Journeys page, a release's journeys section and the printed report: a journey run with its verdict,
 * its members, its wiring and the tests that were not run. Every word comes from the server's answer and is rendered
 * as text, never as HTML. A state always carries an icon and a word, never colour alone: an edge that is breaking,
 * unknown or UNEXERCISED is drawn with its own line style and marker, and listed in words next to the picture.
 */
import { createElement, useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { JourneyEdge, JourneyMember, JourneyRun } from '../../api/types.ts';
import { copyText } from '../../components/CopyField.tsx';
import { Icon, type IconKey } from '../../components/Icon.tsx';
import { Mono, Notice, RelativeTime } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import {
  NODE,
  edgeIssues,
  journeyStatus,
  layoutGraph,
  mainIssue,
  type EdgeIssue,
  type JourneyStatus,
  type RunProblem,
} from '../../lib/journeys.ts';
import { shortSha } from '../../lib/format.ts';
import { shortDigest } from '../../lib/stages.ts';
import { RunLink } from '../criteria/parts.tsx';

type Words = ReturnType<typeof useI18n>['t'];

const STATUS_TONE: Record<JourneyStatus, string> = {
  passed: 'passed',
  unconfirmed: 'failed',
  failed: 'failed',
  attention: 'attention',
  neutral: 'neutral',
};
const STATUS_ICON: Record<JourneyStatus, IconKey> = {
  passed: 'check',
  unconfirmed: 'alert',
  failed: 'cross',
  attention: 'alert',
  neutral: 'dash',
};

/** A journey's status as a word with its own icon. `passed` is only ever drawn for a run with nothing against it. */
export function StatusBadge({ status, size = 'md' }: { status: JourneyStatus; size?: 'sm' | 'md' }) {
  const { t } = useI18n();
  return (
    <span
      className={`badge badge--${STATUS_TONE[status]} badge--${size} jr-status jr-status--${status}`}
      title={t.journeys.statusHints[status]}
    >
      <Icon name={STATUS_ICON[status]} size={14} />
      <span>{t.journeys.status[status]}</span>
    </span>
  );
}

/** A problem in a run's evidence, in the language of the page. */
export function problemText(t: Words, problem: RunProblem): string {
  const p = t.journeys.problem;
  switch (problem.kind) {
    case 'verdict':
      return p.verdict(problem.verdict, problem.outcome);
    case 'partial':
      return p.partial;
    case 'memberDigest':
      return problem.external ? p.memberDigestExternal(problem.member) : p.memberDigest(problem.member);
    case 'edge':
      return p[problem.issue](problem.from, problem.to, problem.dependency);
    case 'invalid':
      return p.invalid(problem.problems.join('; '));
  }
}

// ----------------------------------------------------------------------------------------------- facts

/** Where a journey's evidence came from: the run, its environment, whether it is partial, its commit and time. */
export function RunFacts({ run, slug, plain }: { run: JourneyRun; slug: string; plain?: boolean }) {
  const { t, fmt } = useI18n();
  return (
    <dl className="facts facts--inline jr-facts">
      <div>
        <dt>{t.journeys.verdict}</dt>
        <dd>
          <Mono>{run.verdict}</Mono>
        </dd>
      </div>
      <div>
        <dt>{t.journeys.environment}</dt>
        <dd>
          {run.sealed ? (
            <span className="badge badge--info badge--sm" title={t.journeys.sealedHint}>
              <Icon name="lock" size={14} />
              <span>{t.journeys.sealed}</span>
            </span>
          ) : (
            <span className="badge badge--neutral badge--sm" title={t.journeys.sharedHint}>
              <Icon name="server" size={14} />
              <span>{t.journeys.shared(run.env)}</span>
            </span>
          )}
        </dd>
      </div>
      {run.partial && (
        <div>
          <dt className="visually-hidden">{t.journeys.partial}</dt>
          <dd>
            <span className="badge badge--failed badge--sm jr-partial" title={t.journeys.partialHint}>
              <Icon name="alert" size={14} />
              <span>{t.journeys.partial}</span>
            </span>
          </dd>
        </div>
      )}
      <div>
        <dt>{t.journeys.run}</dt>
        <dd className="facts__wrap">
          {plain ? (
            <RunLink slug={slug} runId={run.runId} print label="" hidden="" />
          ) : (
            <Link className="link" to={`/p/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.runId)}`}>
              <Mono>{run.runId.slice(0, 8)}</Mono>
              <span className="visually-hidden"> — {t.journeys.runLabel(run.journey)}</span>
            </Link>
          )}
        </dd>
      </div>
      {run.commitSha && (
        <div>
          <dt>{t.journeys.commit}</dt>
          <dd>
            <Mono title={run.commitSha}>{plain ? run.commitSha : shortSha(run.commitSha)}</Mono>
          </dd>
        </div>
      )}
      <div>
        <dt>{t.journeys.at}</dt>
        <dd>{plain ? fmt.dateTime(run.at) : <RelativeTime iso={run.at} />}</dd>
      </div>
    </dl>
  );
}

// ----------------------------------------------------------------------------------------------- members

/** A digest shortened to what a person can compare by eye, with the whole value on hover and a button that copies it. */
export function DigestValue({ digest, member, plain }: { digest: string; member: string; plain?: boolean }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  if (plain) return <Mono>{digest}</Mono>;
  return (
    <span className="jr-digest">
      <Mono title={digest}>{shortDigest(digest)}</Mono>
      <button
        type="button"
        className="jr-digest__copy"
        aria-label={t.journeys.members.copy(member)}
        onClick={() => {
          void copyText(digest).then((ok) => {
            if (!ok) return;
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1800);
          });
        }}
      >
        <Icon name={copied ? 'check' : 'copy'} size={14} />
        <span className="visually-hidden" aria-live="polite">
          {copied ? t.app.copied : ''}
        </span>
      </button>
    </span>
  );
}

function MemberDigest({ run, member, plain }: { run: JourneyRun; member: JourneyMember; plain?: boolean }) {
  const { t } = useI18n();
  if (member.digest) return <DigestValue digest={member.digest} member={member.name} plain={plain} />;
  // A sealed run builds in-project members locally: no digest is expected. Anywhere else it is a gap.
  if (run.sealed && member.service !== null)
    return (
      <span className="chip" title={t.journeys.members.localBuildHint}>
        {t.journeys.members.localBuild}
      </span>
    );
  return (
    <span className="badge badge--failed badge--sm jr-nodigest" title={t.journeys.members.noDigestHint}>
      <Icon name="alert" size={14} />
      <span>{t.journeys.members.noDigest}</span>
    </span>
  );
}

export function MembersTable({ run, plain }: { run: JourneyRun; plain?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="table-wrap" tabIndex={0}>
      <table className="table table--compact jr-members">
        <caption className="visually-hidden">{t.journeys.members.list(run.journey)}</caption>
        <thead>
          <tr>
            <th scope="col">{t.journeys.members.name}</th>
            <th scope="col">{t.journeys.members.kind}</th>
            <th scope="col">{t.journeys.members.image}</th>
            <th scope="col">{t.journeys.members.digest}</th>
          </tr>
        </thead>
        <tbody>
          {run.members.map((m) => (
            <tr key={m.name}>
              <th scope="row" className="wrap">
                {m.name}
              </th>
              <td className="wrap">
                {m.service === null ? (
                  <span className="chip" title={t.journeys.members.externalHint}>
                    {t.journeys.members.external}
                  </span>
                ) : (
                  t.journeys.members.service(m.service)
                )}
              </td>
              <td className="wrap">
                {m.image ? <Mono>{m.image}</Mono> : <span className="muted">{t.journeys.members.noImage}</span>}
              </td>
              <td className="wrap">
                <MemberDigest run={run} member={m} plain={plain} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ----------------------------------------------------------------------------------------------- wiring

const CONTRACT_TONE = { compatible: 'passed', breaking: 'failed', unknown: 'attention' } as const;
const CONTRACT_ICON = { compatible: 'check', breaking: 'cross', unknown: 'alert' } as const;

/** An edge's contract state: a word with an icon, an unknown state this build lacks reads as unknown. */
export function ContractBadge({ contract }: { contract: string }) {
  const { t } = useI18n();
  const known = Object.hasOwn(CONTRACT_TONE, contract) ? (contract as keyof typeof CONTRACT_TONE) : 'unknown';
  return (
    <span
      className={`badge badge--${CONTRACT_TONE[known]} badge--sm jr-contract jr-contract--${known}`}
      title={t.journeys.wiring.contractHints[known]}
    >
      <Icon name={CONTRACT_ICON[known]} size={14} />
      <span>{t.journeys.wiring.contractStates[known]}</span>
    </span>
  );
}

function EdgeTraffic({ edge, issues }: { edge: JourneyEdge; issues: EdgeIssue[] }) {
  const { t, fmt } = useI18n();
  if (issues.includes('unexercised'))
    return (
      <span className="badge badge--failed badge--sm jr-unexercised" title={t.journeys.wiring.unexercisedHint}>
        <Icon name="alert" size={14} />
        <span>
          {t.journeys.wiring.unexercised}
          {edge.bytes === 0 && <span className="jr-bytes"> · {t.journeys.wiring.bytes(`${fmt.number(0)} B`)}</span>}
        </span>
      </span>
    );
  if (edge.bytes === null) return <span className="muted">{t.journeys.wiring.notMeasured}</span>;
  return <span className="jr-bytes">{t.journeys.wiring.bytes(`${fmt.number(edge.bytes)} B`)}</span>;
}

/** Every edge in words: who calls whom through which dependency, the contract, the traffic. */
export function EdgeList({ run }: { run: JourneyRun }) {
  const { t } = useI18n();
  if (run.edges.length === 0) return <p className="muted">{t.journeys.wiring.none}</p>;
  return (
    <ul className="jr-edges" aria-label={t.journeys.wiring.list(run.journey)}>
      {run.edges.map((e, i) => {
        const issues = edgeIssues(e, run.sealed);
        return (
          <li
            key={`${e.from}-${e.dependency}-${e.to}-${i}`}
            className={`jr-edge${issues.length ? ' jr-edge--bad' : ''}`}
          >
            <span className="jr-edge__what">{t.journeys.wiring.edge(e.from, e.to, e.dependency)}</span>
            <ContractBadge contract={e.contract} />
            <EdgeTraffic edge={e} issues={issues} />
          </li>
        );
      })}
    </ul>
  );
}

const MARK: Record<EdgeIssue, string> = { breaking: '×', unknown: '?', unexercised: '0' };

/**
 * The wiring as a small picture. It repeats what the list says and never says more: it is hidden from assistive
 * technology, and every state is also a line style and a marker (dotted ?, dashed ×, dashed 0), not a colour alone.
 */
export function WiringGraph({ run }: { run: JourneyRun }) {
  const { t } = useI18n();
  const arrow = `${useId()}-arrow`;
  const graph = layoutGraph(run.members, run.edges, run.sealed);
  if (graph.nodes.length === 0 || graph.edges.length === 0) return null;
  return (
    <figure className="jr-graph">
      <svg
        viewBox={`0 0 ${graph.width} ${graph.height}`}
        width={graph.width}
        className="jr-graph__svg"
        style={{ maxWidth: graph.width }}
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <marker id={arrow} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M 0 0 L 10 5 L 0 10 z" className="jr-arrow" />
          </marker>
        </defs>
        {graph.edges.map((e, i) => {
          const issue = mainIssue(e.issues);
          return (
            <g key={`${e.from}-${e.to}-${e.dependency}-${i}`} className={`jr-gedge jr-gedge--${issue ?? 'ok'}`}>
              <path d={e.path} fill="none" markerEnd={`url(#${arrow})`} />
              {issue && (
                <>
                  <circle cx={e.mid.x} cy={e.mid.y} r="9" className="jr-gedge__dot" />
                  <text x={e.mid.x} y={e.mid.y + 4} textAnchor="middle" className="jr-gedge__mark">
                    {MARK[issue]}
                  </text>
                </>
              )}
            </g>
          );
        })}
        {graph.nodes.map((n) => (
          <g key={n.name} className="jr-gnode">
            <rect x={n.x} y={n.y} width={NODE.width} height={NODE.height} rx="8" />
            <text x={n.x + NODE.width / 2} y={n.y + NODE.height / 2 + 4} textAnchor="middle">
              {n.name.length > 20 ? `${n.name.slice(0, 19)}…` : n.name}
            </text>
          </g>
        ))}
      </svg>
      <figcaption className="muted jr-graph__legend">{t.journeys.wiring.legend}</figcaption>
    </figure>
  );
}

// ----------------------------------------------------------------------------------------------- tests not run

/** The tests a shared environment skipped: visible, and never counted as passed. */
export function NotRunList({ run }: { run: JourneyRun }) {
  const { t } = useI18n();
  if (run.notRun.length === 0) return <p className="muted">{t.journeys.notRun.none}</p>;
  return (
    <div className="stack">
      <p className="muted">{t.journeys.notRun.lead}</p>
      <p className="jr-notrun__count">{t.journeys.notRun.count(run.notRun.length)}</p>
      <ul className="jr-notrun" aria-label={t.journeys.notRun.list(run.journey)}>
        {run.notRun.map((title, i) => (
          <li key={`${title}-${i}`}>
            <span className="badge badge--neutral badge--sm">
              <Icon name="dash" size={14} />
              <span>{t.journeys.notRun.badge}</span>
            </span>
            <span className="jr-notrun__title">{title}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ----------------------------------------------------------------------------------------------- the whole run

function Heading({ level, children }: { level: 3 | 4 | 5; children: ReactNode }) {
  return createElement(`h${level}`, { className: 'jr-part__title' }, children);
}

/** Why a run is not shown as passed: every problem its own evidence has. */
export function Problems({ run }: { run: JourneyRun }) {
  const { t } = useI18n();
  const { problems } = journeyStatus(run);
  if (problems.length === 0) return null;
  return (
    <Notice tone="failed" title={t.journeys.why}>
      <p>{t.journeys.whyHint}</p>
      <ul className="lines">
        {problems.map((p, i) => (
          <li key={i}>{problemText(t, p)}</li>
        ))}
      </ul>
    </Notice>
  );
}

/**
 * One journey run: its facts, what is wrong with its evidence, its members, its wiring and the tests not run.
 * `level` is the heading level of the parts under whatever heading the caller drew for the journey.
 */
export function JourneyEvidence({
  run,
  slug,
  level,
  plain,
}: {
  run: JourneyRun;
  slug: string;
  level: 3 | 4 | 5;
  plain?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="jr-run stack">
      <RunFacts run={run} slug={slug} plain={plain} />
      <Problems run={run} />
      <div className="jr-part">
        <Heading level={level}>{t.journeys.members.title}</Heading>
        <MembersTable run={run} plain={plain} />
      </div>
      <div className="jr-part">
        <Heading level={level}>{t.journeys.wiring.title}</Heading>
        <p className="muted">{t.journeys.wiring.lead}</p>
        {!plain && <WiringGraph run={run} />}
        <EdgeList run={run} />
      </div>
      <div className="jr-part">
        <Heading level={level}>{t.journeys.notRun.title}</Heading>
        <NotRunList run={run} />
      </div>
    </div>
  );
}
