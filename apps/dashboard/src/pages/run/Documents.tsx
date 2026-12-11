/**
 * Each vgate document rendered for people: a gate verdict, a merge decision, resource budgets, a guard report, a
 * mutation report; anything else as data. Every value is rendered as text. Every field is checked before use:
 * documents are untrusted JSON from any vgate version.
 */
import { checkVerdict } from '@vgate/schema/checks';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { fileUrl } from '../../api/client.ts';
import { ToneBadge } from '../../components/Badges.tsx';
import { Icon } from '../../components/Icon.tsx';
import { JsonViewer } from '../../components/JsonViewer.tsx';
import { ErrorState, Mono, Skeleton } from '../../components/ui.tsx';
import {
  checkTables,
  factKey,
  documentKind,
  list,
  MAX_DOCUMENT_RENDER,
  num,
  orderedDocuments,
  schemaOf,
  str,
  strings,
  survivors,
  truncatedDocuments,
  type CheckDocument,
  type CheckFinding,
  type Decision,
  type GateVerdict,
  type GuardReport,
  type MutationReport,
  type Reproduction,
  type ProfileEntry,
  type ProfileSection,
  type ResourcesReport,
  type TestFailure,
  type Verification,
  type AgentInfo,
  testFinding,
  gateVerdicts,
  isObject,
  own,
  elementText,
  mobileDeviceGroups,
  mobileFindings,
  mobileOf,
  mobileTone,
  type MobileFactsDoc,
} from '../../evidence/documents.ts';
import { useI18n } from '../../i18n/index.tsx';
import { shortSha } from '../../lib/format.ts';
import { INTL_TAG } from '../../i18n/locale.ts';
import { usd } from '../../lib/kpis.ts';
import { severityTone, verdictTone, type Tone } from '../../lib/outcome.ts';

function DocCard({
  title,
  verdict,
  path,
  doc,
  children,
}: {
  title: ReactNode;
  verdict?: { word: string; label: string };
  path: string;
  doc: unknown;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [raw, setRaw] = useState(false);
  return (
    <article className="doc">
      <header className="doc__head">
        <div>
          <h3 className="doc__title">{title}</h3>
          <p className="doc__path">
            <Mono>{path}</Mono>
          </p>
        </div>
        {verdict && (
          <ToneBadge tone={verdictTone(verdict.word)} size="md">
            {verdict.label}
          </ToneBadge>
        )}
      </header>
      <div className="doc__body">{children}</div>
      <footer className="doc__foot">
        <button type="button" className="btn btn--ghost btn--sm" aria-expanded={raw} onClick={() => setRaw((v) => !v)}>
          {raw ? t.run.hideRaw : t.run.showRaw}
        </button>
        {raw && <JsonViewer value={doc} label={`${t.run.rawJson}: ${path}`} />}
      </footer>
    </article>
  );
}

function Block({ title, children, tone }: { title: ReactNode; children: ReactNode; tone?: 'failed' | 'attention' }) {
  return (
    <section className={`block${tone ? ` block--${tone}` : ''}`}>
      <h4 className="block__title">{title}</h4>
      {children}
    </section>
  );
}

function Lines({ items, mono }: { items: string[]; mono?: boolean }) {
  return (
    <ul className={`lines${mono ? ' lines--mono' : ''}`}>
      {items.map((item, i) => (
        <li key={`${i}-${item}`}>{item}</li>
      ))}
    </ul>
  );
}

function Failures({ failures }: { failures: TestFailure[] }) {
  return (
    <ul className="failures">
      {failures.map((f, i) => (
        <li key={i} className="failure">
          <p className="failure__title">
            {f.id && !str(f.title)?.includes(f.id) && <Mono>{f.id}</Mono>} {str(f.title)}
          </p>
          {f.message && <p className="failure__message">{f.message}</p>}
          {f.file && (
            <p className="failure__where">
              <Mono>
                {f.file}
                {num(f.line) !== undefined ? `:${f.line}` : ''}
              </Mono>
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

/** A word from a dictionary, or the value itself when a newer vgate wrote a word this dashboard has no label for. */
function word(dict: Record<string, string>, key: string | undefined): string {
  if (key === undefined) return '';
  return Object.hasOwn(dict, key) ? (dict[key] as string) : key;
}

/** Verdict.mobile (docs/mobile.md): the devices, each flow's result per device, crashes, ANRs, a11y, first findings. */
function MobileBlock({ mobile, verdict }: { mobile: MobileFactsDoc; verdict: string }) {
  const { t } = useI18n();
  const m = t.gate.mobile;
  const groups = mobileDeviceGroups(mobile);
  const findings = mobileFindings(mobile);
  const crashes = num(mobile.crashes) ?? 0;
  const anrs = num(mobile.anrs) ?? 0;
  const a11y = num(mobile.a11y) ?? 0;
  const flowCount = groups.reduce((n, g) => n + g.flows.length, 0);
  const total = crashes + anrs + a11y;
  return (
    <Block title={m.title} tone={mobileTone(mobile, verdict)}>
      <p className="block__line">{m.line(groups.length, flowCount)}</p>
      <ul className="mobile-counts">
        <li>
          <ToneBadge tone={crashes > 0 ? 'failed' : 'passed'} size="sm">
            {m.crashes(crashes)}
          </ToneBadge>
        </li>
        <li>
          <ToneBadge tone={anrs > 0 ? 'failed' : 'passed'} size="sm">
            {m.anrs(anrs)}
          </ToneBadge>
        </li>
        <li>
          <ToneBadge tone={a11y > 0 ? 'attention' : 'passed'} size="sm">
            {m.a11y(a11y)}
          </ToneBadge>
        </li>
      </ul>
      {groups.some((g) => g.device) && (
        <>
          <p className="block__sub">{m.devices}</p>
          <div className="table-wrap" tabIndex={0}>
            <table className="table table--compact">
              <caption className="visually-hidden">{m.devices}</caption>
              <thead>
                <tr>
                  <th scope="col">{m.device}</th>
                  <th scope="col">{m.platform}</th>
                  <th scope="col">{m.model}</th>
                  <th scope="col">{m.os}</th>
                  <th scope="col">{m.status}</th>
                </tr>
              </thead>
              <tbody>
                {groups
                  .filter((g) => g.device)
                  .map((g) => (
                    <tr key={g.key}>
                      <th scope="row">
                        <Mono>{g.name}</Mono>
                      </th>
                      <td>{g.platform}</td>
                      <td>
                        {str(g.device?.model) || m.noModel}
                        {g.device?.hardware === true && (
                          <>
                            {' '}
                            <ToneBadge tone="neutral" size="sm">
                              {m.hardware}
                            </ToneBadge>
                          </>
                        )}
                      </td>
                      <td>{str(g.device?.os) || m.noModel}</td>
                      <td>
                        {g.device?.ran === true ? (
                          <ToneBadge tone="passed" size="sm">
                            {m.ran}
                          </ToneBadge>
                        ) : g.device?.hardware === true && g.device?.skipped === true ? (
                          <ToneBadge tone="neutral" size="sm">
                            {m.notSelected}
                          </ToneBadge>
                        ) : (
                          <>
                            <ToneBadge tone="attention" size="sm">
                              {m.notRun}
                            </ToneBadge>
                            {str(g.device?.reason) && (
                              <p className="mobile-reason">{m.notRunWhy(str(g.device?.reason) as string)}</p>
                            )}
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {groups
        .filter((g) => g.flows.length > 0 || g.device?.ran === true)
        .map((g) => (
          <section key={g.key} className="mobile-flows" aria-label={m.flowsOn(g.platform, g.name)}>
            <p className="block__sub">{m.flowsOn(g.platform, g.name)}</p>
            {g.flows.length === 0 ? (
              <p className="muted">{m.noFlows}</p>
            ) : (
              <div className="table-wrap" tabIndex={0}>
                <table className="table table--compact">
                  <caption className="visually-hidden">{m.flowsOn(g.platform, g.name)}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{m.flow}</th>
                      <th scope="col">{m.result}</th>
                      <th scope="col" className="num">
                        {m.screenshots}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {g.flows.map((f, i) => (
                      <tr key={`${str(f.flow)}-${i}`}>
                        <th scope="row">
                          <Mono>{str(f.flow)}</Mono>
                        </th>
                        <td>
                          <ToneBadge tone={f.result === 'pass' ? 'passed' : 'failed'} size="sm">
                            {word(m.results, str(f.result))}
                          </ToneBadge>
                        </td>
                        <td className="num">{num(f.screenshots) ?? 0}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        ))}
      {findings.length > 0 && (
        <>
          <p className="block__sub">{m.findings}</p>
          <ul className="mobile-findings">
            {findings.map((f, i) => {
              const element = elementText(f.element);
              return (
                <li key={i} className="mobile-finding">
                  <p className="mobile-finding__head">
                    <ToneBadge tone={f.kind === 'a11y' ? 'attention' : 'failed'} size="sm">
                      {word(m.kinds, str(f.kind))}
                    </ToneBadge>
                    {str(f.rule) && <span className="mobile-finding__rule">{word(m.rules, str(f.rule))}</span>}
                  </p>
                  {str(f.message) && <p className="mobile-finding__message">{str(f.message)}</p>}
                  <p className="mobile-finding__where">
                    {m.findingWhere(str(f.flow) ?? '?', `${str(f.device) ?? '?'} (${str(f.platform) ?? '?'})`)}
                    {element && (
                      <>
                        {' · '}
                        <span className="visually-hidden">{m.element}: </span>
                        <Mono>{element}</Mono>
                      </>
                    )}
                  </p>
                </li>
              );
            })}
          </ul>
          {total > findings.length && <p className="muted">{m.findingsShown(findings.length, total)}</p>}
        </>
      )}
    </Block>
  );
}

export function GateView({ doc, path }: { doc: GateVerdict; path: string }) {
  const { t, fmt } = useI18n();
  const verdict = str(doc.verdict) ?? '';
  const steps = list(doc.steps);
  const failures = list(doc.tests?.failures);
  const known = list(doc.tests?.knownFailures);
  const cov = doc.coverage;
  const outbound = list(doc.sandbox?.outbound);
  const ui = doc.ui;
  const logs = doc.logs;
  const logFindings = list(logs?.first).map((f) => {
    const what = f.kind === 'contract' ? `${f.name ?? ''}: ${f.message ?? ''}` : `${f.detector ?? ''} ${f.name ?? ''}`;
    const tests = strings(f.tests).join(', ');
    return `line ${num(f.line) ?? '?'}: ${what}${tests ? ` [${tests}]` : ''}: ${str(f.masked) ?? ''}`;
  });
  const failedTails = steps.filter((s) => s.status === 'fail' && strings(s.tail).length > 0);
  return (
    <DocCard
      title={t.gate.title(str(doc.service) ?? '?', str(doc.environment) ?? '?')}
      verdict={
        verdict
          ? { word: verdict, label: verdict === 'pass' ? t.gate.pass : verdict === 'fail' ? t.gate.fail : verdict }
          : undefined
      }
      path={path}
      doc={doc}
    >
      {doc.complete === false && <p className="doc__warn">{t.gate.incomplete}</p>}
      {steps.length > 0 && (
        <Block title={t.gate.steps}>
          <div className="table-wrap" tabIndex={0}>
            <table className="table table--compact">
              <thead>
                <tr>
                  <th scope="col">{t.gate.step}</th>
                  <th scope="col">{t.gate.status}</th>
                  <th scope="col" className="num">
                    {t.gate.duration}
                  </th>
                </tr>
              </thead>
              <tbody>
                {steps.map((s, i) => (
                  <tr key={`${s.name}-${i}`}>
                    <th scope="row">{str(s.name)}</th>
                    <td>
                      <ToneBadge tone={verdictTone(str(s.status) ?? '')} size="sm">
                        {s.status === 'pass' ? t.gate.pass : s.status === 'fail' ? t.gate.fail : str(s.status)}
                      </ToneBadge>
                    </td>
                    <td className="num">
                      {num(s.durationMs) !== undefined ? fmt.duration(s.durationMs as number) : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Block>
      )}
      {doc.tests && (
        <Block title={t.gate.tests} tone={failures.length > 0 ? 'failed' : undefined}>
          <p className="block__line">
            {t.gate.testsLine(num(doc.tests.total) ?? 0, num(doc.tests.failed) ?? 0, num(doc.tests.skipped) ?? 0)}
          </p>
          {failures.length > 0 ? (
            <>
              <p className="block__sub">{t.gate.failures}</p>
              <Failures failures={failures} />
            </>
          ) : (
            <p className="muted">{t.gate.noFailures}</p>
          )}
          {known.length > 0 && (
            <>
              <p className="block__sub">{t.gate.knownFailures}</p>
              <p className="muted">{t.gate.knownFailuresLead}</p>
              <ul className="lines">
                {known.map((k, i) => (
                  <li key={i}>
                    <Mono>{str(k.ticket) ?? str(k.id)}</Mono> {str(k.title)}
                  </li>
                ))}
              </ul>
            </>
          )}
        </Block>
      )}
      {failedTails.map((s, i) => (
        <Block key={i} title={`${t.gate.logTail}: ${str(s.name)}`} tone="failed">
          <pre className="text-preview text-preview--short">{strings(s.tail).join('\n')}</pre>
        </Block>
      ))}
      {cov && (
        <Block title={t.gate.coverage} tone={strings(cov.gaps).length > 0 ? 'attention' : undefined}>
          {num(cov.covered) !== undefined && num(cov.demanded) !== undefined && (
            <div className="meter">
              <p className="block__line">
                {t.gate.coverageLine(cov.covered as number, cov.demanded as number)}
                {num(cov.percent) !== undefined && <strong> ({fmt.number(cov.percent as number, 1)}%)</strong>}
              </p>
              <span className="meter__track" aria-hidden="true">
                <span
                  className="meter__fill"
                  style={{
                    width: `${Math.min(100, ((cov.covered as number) / Math.max(1, cov.demanded as number)) * 100)}%`,
                  }}
                />
              </span>
            </div>
          )}
          {strings(cov.gaps).length > 0 && (
            <>
              <p className="block__sub">{t.gate.gaps}</p>
              <Lines items={strings(cov.gaps)} mono />
            </>
          )}
          {strings(cov.undocumented).length > 0 && (
            <>
              <p className="block__sub">{t.gate.undocumented}</p>
              <Lines items={strings(cov.undocumented)} mono />
            </>
          )}
          {strings(cov.untested).length > 0 && (
            <>
              <p className="block__sub">{t.gate.untested}</p>
              <Lines items={strings(cov.untested)} mono />
            </>
          )}
          {strings(cov.unguarded).length > 0 && (
            <>
              <p className="block__sub">{t.gate.unguarded}</p>
              <Lines items={strings(cov.unguarded)} />
            </>
          )}
          {strings(cov.uncomparedBaselines).length > 0 && (
            <>
              <p className="block__sub">{t.gate.uncompared}</p>
              <Lines items={strings(cov.uncomparedBaselines)} mono />
            </>
          )}
        </Block>
      )}
      {ui && (
        <Block
          title={t.gate.ui}
          tone={
            strings(ui.a11y).length + strings(ui.baselinesWritten).length + (num(ui.consoleErrors) ?? 0) > 0
              ? 'attention'
              : undefined
          }
        >
          <p className="block__line">
            {t.gate.uiLine(num(ui.tests) ?? 0, num(ui.pages) ?? 0, num(ui.consoleErrors) ?? 0)}
          </p>
          {strings(ui.a11y).length > 0 && (
            <>
              <p className="block__sub">{t.gate.a11y}</p>
              <Lines items={strings(ui.a11y)} mono />
            </>
          )}
          {strings(ui.budgetBreaches).length > 0 && (
            <>
              <p className="block__sub">{t.gate.budgetBreaches}</p>
              <Lines items={strings(ui.budgetBreaches)} />
            </>
          )}
          {strings(ui.baselinesWritten).length > 0 && (
            <>
              <p className="block__sub">{t.gate.baselinesWritten}</p>
              <Lines items={strings(ui.baselinesWritten)} mono />
            </>
          )}
          {strings(ui.outbound).length > 0 && (
            <>
              <p className="block__sub">{t.gate.uiOutbound}</p>
              <Lines items={strings(ui.outbound)} mono />
            </>
          )}
        </Block>
      )}
      {logs && (
        <Block
          title={t.gate.logs}
          tone={(num(logs.findings?.total) ?? 0) > 0 || str(logs.unmeasured) ? 'attention' : undefined}
        >
          <p className="block__line">
            {t.gate.logsLine(
              num(logs.captured) ?? 0,
              num(logs.findings?.sensitive) ?? 0,
              num(logs.findings?.contract) ?? 0,
            )}
          </p>
          {str(logs.unmeasured) && (
            <>
              <p className="block__sub">{t.gate.logsNotMeasured}</p>
              <p className="block__line">{str(logs.unmeasured)}</p>
            </>
          )}
          {logFindings.length > 0 && (
            <>
              <p className="block__sub">{t.gate.logsFindings}</p>
              <Lines items={logFindings} mono />
            </>
          )}
          {strings(logs.skippedKnown).length > 0 && (
            <>
              <p className="block__sub">{t.gate.logsNotSearched}</p>
              <Lines items={strings(logs.skippedKnown)} />
            </>
          )}
        </Block>
      )}
      {mobileOf(doc) && <MobileBlock mobile={mobileOf(doc) as MobileFactsDoc} verdict={verdict} />}
      {doc.sandbox && (
        <Block title={t.gate.sandbox} tone={outbound.some((o) => o.blocked) ? 'attention' : undefined}>
          <p className="block__line">
            {doc.sandbox.kind === 'script'
              ? t.gate.sandboxScript
              : doc.sandbox.sealed
                ? t.gate.sandboxSealed
                : t.gate.sandboxOpen}
          </p>
          {outbound.length === 0 ? (
            <p className="muted">{t.gate.noOutbound}</p>
          ) : (
            <div className="table-wrap" tabIndex={0}>
              <table className="table table--compact">
                <caption className="visually-hidden">{t.gate.outbound}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t.gate.outboundFrom}</th>
                    <th scope="col">{t.gate.outboundHost}</th>
                    <th scope="col">{t.gate.status}</th>
                  </tr>
                </thead>
                <tbody>
                  {outbound.map((o, i) => (
                    <tr key={i}>
                      <td>{str(o.from)}</td>
                      <td>
                        <Mono>
                          {str(o.host)}
                          {num(o.port) !== undefined ? `:${o.port}` : ''}
                        </Mono>
                      </td>
                      <td>
                        <ToneBadge tone={o.blocked ? 'attention' : 'neutral'} size="sm">
                          {o.blocked ? t.gate.blocked : t.gate.allowed}
                        </ToneBadge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Block>
      )}
      {doc.registry && (strings(doc.registry.expired).length > 0 || strings(doc.registry.stale).length > 0) && (
        <Block title={t.gate.registry} tone="attention">
          {strings(doc.registry.expired).length > 0 && (
            <>
              <p className="block__sub">{t.gate.expired}</p>
              <Lines items={strings(doc.registry.expired)} />
            </>
          )}
          {strings(doc.registry.stale).length > 0 && (
            <>
              <p className="block__sub">{t.gate.stale}</p>
              <Lines items={strings(doc.registry.stale)} />
            </>
          )}
        </Block>
      )}
    </DocCard>
  );
}

export function DecisionView({ doc, path }: { doc: Decision; path: string }) {
  const { t } = useI18n();
  const word = str(doc.decision) ?? '';
  const label = word === 'merge' || word === 'needs-approval' || word === 'blocked' ? t.decision[word] : word;
  const services = list(doc.services);
  const reasons = strings(doc.reasons);
  const word2 = (value: string | undefined) => {
    if (!value) return '';
    if (value === 'pass') return t.gate.pass;
    if (value === 'fail') return t.gate.fail;
    if (value === 'missing') return t.decision.missing;
    if (value === 'auto') return t.decision.auto;
    if (value === 'needs-human') return t.decision.needsHuman;
    return value;
  };
  const words = (names: Record<string, string>) => (state: string) => own(names, state) ?? word2(state);
  const extra: Array<{
    title: string;
    label: (state: string) => string;
    rows: Array<{ service?: string; state?: string; reasons?: string[] }>;
  }> = [
    {
      title: t.decision.migrations,
      label: words({ 'needs-approval': t.decision['needs-approval'], blocked: t.decision.blocked, safe: t.gate.pass }),
      rows: list(doc.migrations),
    },
    { title: t.decision.mutation, label: words(t.mutation.verdict), rows: list(doc.mutation) },
    { title: t.decision.resources, label: words(t.resources.verdict), rows: list(doc.resources) },
    { title: t.decision.load, label: words(t.checks.verdict), rows: list(doc.load) },
    { title: t.decision.dast, label: words(t.checks.verdict), rows: list(doc.dast) },
  ];
  return (
    <DocCard title={t.decision.title} verdict={word ? { word, label } : undefined} path={path} doc={doc}>
      {reasons.length > 0 && (
        <Block
          title={t.decision.reasons}
          tone={word === 'blocked' ? 'failed' : word === 'needs-approval' ? 'attention' : undefined}
        >
          <Lines items={reasons} />
        </Block>
      )}
      <dl className="facts facts--inline">
        {doc.base && (
          <div>
            <dt>{t.decision.base}</dt>
            <dd>
              <Mono>{doc.base}</Mono>
            </dd>
          </div>
        )}
        {doc.head && (
          <div>
            <dt>{t.decision.head}</dt>
            <dd>
              <Mono title={doc.head}>{shortSha(doc.head)}</Mono>
            </dd>
          </div>
        )}
        {num(doc.changedFiles) !== undefined && (
          <div>
            <dt>{t.decision.change}</dt>
            <dd>{t.decision.changedFiles(doc.changedFiles as number)}</dd>
          </div>
        )}
        {doc.author?.harness && (
          <div>
            <dt>{t.decision.author}</dt>
            <dd>
              {doc.author.harness}
              {doc.author.model ? ` (${doc.author.model})` : ''}
            </dd>
          </div>
        )}
      </dl>
      {services.length > 0 && (
        <Block title={t.decision.services}>
          <div className="table-wrap" tabIndex={0}>
            <table className="table table--compact">
              <thead>
                <tr>
                  <th scope="col">{t.decision.service}</th>
                  <th scope="col">{t.decision.change}</th>
                  <th scope="col">{t.decision.gate}</th>
                  <th scope="col">{t.decision.guard}</th>
                  <th scope="col" className="num">
                    {t.decision.tests}
                  </th>
                  <th scope="col" className="num">
                    {t.decision.coverage}
                  </th>
                </tr>
              </thead>
              <tbody>
                {services.map((s, i) => (
                  <tr key={`${s.name}-${i}`}>
                    <th scope="row">{str(s.name)}</th>
                    <td>{s.change === 'deleted' ? t.decision.deleted : t.decision.affected}</td>
                    <td>
                      {s.gate && (
                        <ToneBadge tone={verdictTone(s.gate)} size="sm" title={str(s.gateDetail)}>
                          {word2(s.gate)}
                        </ToneBadge>
                      )}
                    </td>
                    <td>
                      {s.guard && (
                        <ToneBadge tone={verdictTone(s.guard)} size="sm" title={str(s.guardDetail)}>
                          {word2(s.guard)}
                        </ToneBadge>
                      )}
                    </td>
                    <td className="num">
                      {s.tests
                        ? `${(num(s.tests.total) ?? 0) - (num(s.tests.failed) ?? 0)}/${num(s.tests.total) ?? 0}`
                        : ''}
                    </td>
                    <td className="num">
                      {s.coverage ? `${num(s.coverage.covered) ?? 0}/${num(s.coverage.demanded) ?? 0}` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {services.flatMap((s) => list(s.failures)).length > 0 && (
            <>
              <p className="block__sub">{t.gate.failures}</p>
              <Failures failures={services.flatMap((s) => list(s.failures))} />
            </>
          )}
          {services.flatMap((s) => list(s.guardFindings)).length > 0 && (
            <>
              <p className="block__sub">{t.guard.findings}</p>
              <ul className="lines">
                {services
                  .flatMap((s) => list(s.guardFindings))
                  .map((f, i) => (
                    <li key={i}>
                      <Mono>{str(f.rule)}</Mono> {str(f.file)}: {str(f.detail)}
                    </li>
                  ))}
              </ul>
            </>
          )}
        </Block>
      )}
      {extra
        .filter((e) => e.rows.length > 0)
        .map((e) => (
          <Block key={e.title} title={e.title}>
            <ul className="checks">
              {e.rows.map((row, i) => (
                <li key={i}>
                  <span className="checks__name">{str(row.service)}</span>
                  {row.state && (
                    <ToneBadge tone={verdictTone(row.state)} size="sm">
                      {e.label(row.state)}
                    </ToneBadge>
                  )}
                  {strings(row.reasons).length > 0 && <Lines items={strings(row.reasons)} />}
                </li>
              ))}
            </ul>
          </Block>
        ))}
    </DocCard>
  );
}

const SEVERITIES = ['block', 'approve', 'note'] as const;
function isSeverity(value: unknown): value is (typeof SEVERITIES)[number] {
  return (SEVERITIES as readonly unknown[]).includes(value);
}

export function ResourcesView({ doc, path }: { doc: ResourcesReport; path: string }) {
  const { t, fmt } = useI18n();
  const verdict = str(doc.verdict) ?? '';
  const names = t.resources.verdict as Record<string, string>;
  const findings = list(doc.findings);
  const value = (n: number | null | undefined) => (typeof n === 'number' ? fmt.number(n, 2) : '—');
  return (
    <DocCard
      title={t.resources.title(str(doc.service) ?? '?')}
      verdict={verdict ? { word: verdict, label: own(names, verdict) ?? verdict } : undefined}
      path={path}
      doc={doc}
    >
      {strings(doc.reasons).length > 0 && (
        <Block
          title={t.decision.reasons}
          tone={verdict === 'breach' ? 'failed' : verdict === 'pass' ? undefined : 'attention'}
        >
          <Lines items={strings(doc.reasons)} />
        </Block>
      )}
      <Block title={t.resources.findings}>
        {findings.length === 0 ? (
          <p className="muted">{t.resources.noFindings}</p>
        ) : (
          <div className="table-wrap" tabIndex={0}>
            <table className="table table--compact">
              <thead>
                <tr>
                  <th scope="col">{t.resources.severity}</th>
                  <th scope="col">{t.resources.signal}</th>
                  <th scope="col">{t.resources.detail}</th>
                  <th scope="col" className="num">
                    {t.resources.base}
                  </th>
                  <th scope="col" className="num">
                    {t.resources.head}
                  </th>
                  <th scope="col" className="num">
                    {t.resources.limit}
                  </th>
                </tr>
              </thead>
              <tbody>
                {findings.map((f, i) => {
                  const sev = isSeverity(f.severity) ? f.severity : 'note';
                  const signals = t.resources.signals as Record<string, string>;
                  return (
                    <tr key={i}>
                      <td>
                        <ToneBadge tone={severityTone(sev)} size="sm">
                          {t.resources.severityWord[sev]}
                        </ToneBadge>
                      </td>
                      <td>
                        {own(signals, str(f.signal)) ?? str(f.signal)}
                        {f.operation && (
                          <>
                            <br />
                            <Mono>{f.operation}</Mono>
                          </>
                        )}
                      </td>
                      <td className="wrap">
                        {str(f.detail)}
                        {strings(f.explainedBy).length > 0 && (
                          <>
                            <br />
                            <span className="muted">{t.resources.explainedBy}</span>
                            <Lines items={strings(f.explainedBy)} mono />
                          </>
                        )}
                      </td>
                      <td className="num">{value(f.base)}</td>
                      <td className="num">{value(f.head)}</td>
                      <td className="num">{value(f.limit)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Block>
      {doc.profile && <ProfileBlock profile={doc.profile} />}
      {doc.mergeBase && (
        <p className="doc__meta">
          {t.resources.mergeBase} <Mono title={doc.mergeBase}>{shortSha(doc.mergeBase)}</Mono>
        </p>
      )}
    </DocCard>
  );
}

/**
 * Where the change got more expensive: the top functions of the CPU and allocation profile diffs, as text. The flame
 * graphs are HTML files in the bundle: the dashboard never renders uploaded HTML or SVG (docs/push.md), they are
 * downloads from the run's files.
 */
function ProfileBlock({ profile }: { profile: ProfileSection }) {
  const { t } = useI18n();
  const line = (entry: ProfileEntry, kind: 'cpu' | 'alloc') => {
    const share =
      typeof entry.self?.sharePct === 'number'
        ? `${entry.self.sharePct >= 0 ? '+' : ''}${Math.round(entry.self.sharePct * 10) / 10}%`
        : '';
    const where = entry.file
      ? ` (${entry.file.slice(entry.file.lastIndexOf('/') + 1)}${entry.line ? `:${entry.line}` : ''})`
      : '';
    return `${share} ${kind === 'cpu' ? t.resources.cpuShare : t.resources.allocShare}: ${str(entry.fn) ?? '?'}${where}${entry.new ? ` (${t.resources.newFunction})` : ''}`.trim();
  };
  const kinds = [
    { kind: 'cpu' as const, entries: list(profile.cpu?.top) },
    { kind: 'alloc' as const, entries: list(profile.alloc?.top) },
  ];
  return (
    <Block title={t.resources.profile(str(profile.runtime) ?? '?')}>
      {kinds.map(({ kind, entries }) => {
        const shown = entries.filter((e) => e.significant === true).slice(0, 5);
        return shown.length > 0 ? <Lines key={kind} items={shown.map((e) => line(e, kind))} mono /> : null;
      })}
      {kinds.every(({ entries }) => entries.filter((e) => e.significant === true).length === 0) && (
        <p className="muted">{t.resources.profileNothing}</p>
      )}
      {strings(profile.notes).length > 0 && <Lines items={strings(profile.notes)} />}
      {strings(profile.files).length > 0 && (
        <p className="muted">{t.resources.profileFiles(strings(profile.files).join(', '))}</p>
      )}
    </Block>
  );
}

/**
 * A load test, security scan or invariants report (packages/schema/checks.ts): the verdict as the evidence stands for
 * it (checkVerdict is fail-closed: an unknown word or a dropped findings list is never a pass), what it found, and the
 * kind's own measurements as tables.
 */
export function CheckView({ doc, path }: { doc: CheckDocument; path: string }) {
  const { t, fmt } = useI18n();
  const verdict = checkVerdict(doc);
  const names = t.checks.verdict as Record<string, string>;
  // Not list(): a finding that is not an object still counts as a breach (checkVerdict), so it is shown, not dropped.
  const findings: unknown[] = Array.isArray(doc.findings) ? doc.findings : [];
  const { facts, tables } = checkTables(doc.details);
  const columns = t.checks.columns;
  const kind = doc.schema === 'vgate.load/1' ? 'load' : doc.schema === 'vgate.dast/1' ? 'dast' : 'invariants';
  return (
    <DocCard
      title={t.checks.title(kind, str(doc.service) ?? '?')}
      verdict={{ word: verdict, label: own(names, verdict) ?? verdict }}
      path={path}
      doc={doc}
    >
      {strings(doc.reasons).length > 0 && (
        <Block
          title={t.decision.reasons}
          tone={
            verdict === 'breach'
              ? 'failed'
              : verdict === 'pass' || verdict === 'not-applicable'
                ? undefined
                : 'attention'
          }
        >
          <Lines items={strings(doc.reasons)} />
        </Block>
      )}
      <Block title={t.checks.findings}>
        {findings.length === 0 ? (
          <p className="muted">{t.checks.noFindings}</p>
        ) : (
          <div className="table-wrap" tabIndex={0}>
            <table className="table table--compact">
              <thead>
                <tr>
                  <th scope="col">{t.checks.severity}</th>
                  <th scope="col">{t.checks.id}</th>
                  <th scope="col">{t.checks.detail}</th>
                </tr>
              </thead>
              <tbody>
                {findings.map((raw, i) => {
                  if (!isObject(raw))
                    return (
                      <tr key={i}>
                        <td>
                          <ToneBadge tone={severityTone('block')} size="sm">
                            {t.checks.severityWord.block}
                          </ToneBadge>
                        </td>
                        <td colSpan={2} className="wrap">
                          {t.checks.unreadableFinding}
                        </td>
                      </tr>
                    );
                  const f = raw as CheckFinding;
                  const sev = isSeverity(f.severity) ? f.severity : 'block';
                  return (
                    <tr key={i}>
                      <td>
                        <ToneBadge tone={severityTone(sev)} size="sm">
                          {t.checks.severityWord[sev]}
                        </ToneBadge>
                      </td>
                      <td>
                        <Mono>{str(f.id) ?? '?'}</Mono>
                      </td>
                      <td className="wrap">{str(f.detail)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Block>
      {(tables.length > 0 || facts.length > 0) && (
        <Block title={t.checks.details}>
          {facts.length > 0 && (
            <dl className="facts facts--inline">
              {facts.map(([key, value], i) => (
                <div key={factKey(i, key)}>
                  <dt>{key}</dt>
                  <dd className="wrap">{value}</dd>
                </div>
              ))}
            </dl>
          )}
          {tables.map((table) => (
            <div className="table-wrap" tabIndex={0} key={table.name}>
              <table className="table table--compact">
                <caption>{table.name}</caption>
                <thead>
                  <tr>
                    {table.columns.map((c) => (
                      <th scope="col" key={c}>
                        {own(columns, c) ?? c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {table.rows.map((row, i) => (
                    <tr key={i}>
                      {table.columns.map((c) => (
                        <td className="wrap" key={c}>
                          {row[c]}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {table.more > 0 && <p className="muted">{t.checks.more(table.more)}</p>}
            </div>
          ))}
        </Block>
      )}
      <p className="doc__meta">
        {t.checks.environment} <Mono>{str(doc.environment) ?? '?'}</Mono>:{' '}
        {doc.sealed === true ? t.checks.sealed : t.checks.shared}
        {num(doc.durationMs) !== undefined && (
          <>
            {' · '}
            {t.checks.duration} {fmt.number((doc.durationMs as number) / 1000, 1)} s
          </>
        )}
      </p>
    </DocCard>
  );
}

export function GuardView({ doc, path }: { doc: GuardReport; path: string }) {
  const { t } = useI18n();
  const decision = str(doc.decision) ?? '';
  const findings = list(doc.findings);
  const info = list(doc.info);
  const table = (rows: typeof findings, caption: string) => (
    <div className="table-wrap" tabIndex={0}>
      <table className="table table--compact">
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{t.guard.rule}</th>
            <th scope="col">{t.guard.file}</th>
            <th scope="col">{t.guard.detail}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((f, i) => (
            <tr key={i}>
              <td>
                <Mono>{str(f.rule)}</Mono>
              </td>
              <td>
                <Mono>{str(f.file)}</Mono>
              </td>
              <td className="wrap">{str(f.detail)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <DocCard
      title={t.guard.title(str(doc.service) ?? '?')}
      verdict={
        decision
          ? {
              word: decision,
              label: decision === 'auto' ? t.guard.auto : decision === 'needs-human' ? t.guard.needsHuman : decision,
            }
          : undefined
      }
      path={path}
      doc={doc}
    >
      <Block title={t.guard.findings} tone={findings.length > 0 ? 'attention' : undefined}>
        {findings.length === 0 ? <p className="muted">{t.guard.noFindings}</p> : table(findings, t.guard.findings)}
      </Block>
      {info.length > 0 && <Block title={t.guard.info}>{table(info, t.guard.info)}</Block>}
    </DocCard>
  );
}

export function MutationView({ doc, path }: { doc: MutationReport; path: string }) {
  const { t, fmt } = useI18n();
  const verdict = str(doc.verdict) ?? '';
  const names = t.mutation.verdict as Record<string, string>;
  const counts = doc.counts ?? {};
  const score = num(counts.score);
  const threshold = num(doc.threshold);
  const left = survivors(doc);
  const notJudged =
    (num(counts.timeout) ?? 0) + (num(counts.buildError) ?? 0) + (num(counts.notRun) ?? 0) + (num(counts.flaky) ?? 0);
  return (
    <DocCard
      title={t.mutation.title(str(doc.service) ?? '?')}
      verdict={verdict ? { word: verdict, label: own(names, verdict) ?? verdict } : undefined}
      path={path}
      doc={doc}
    >
      <div className="score">
        <p className="score__value">{score === undefined ? '—' : fmt.percent(score)}</p>
        <div className="score__text">
          <p className="score__label">{t.mutation.score}</p>
          <p className="muted">
            {threshold === undefined ? t.mutation.noThreshold : t.mutation.threshold(fmt.percent(threshold))}
          </p>
        </div>
        <dl className="score__counts">
          <div>
            <dt>{t.mutation.killed}</dt>
            <dd>{fmt.number(num(counts.killed) ?? 0)}</dd>
          </div>
          <div>
            <dt>{t.mutation.survived}</dt>
            <dd>{fmt.number(num(counts.survived) ?? 0)}</dd>
          </div>
          <div>
            <dt>{t.mutation.other}</dt>
            <dd>{fmt.number(notJudged)}</dd>
          </div>
        </dl>
      </div>
      {strings(doc.reasons).length > 0 && (
        <Block title={t.decision.reasons}>
          <Lines items={strings(doc.reasons)} />
        </Block>
      )}
      <Block title={t.mutation.survivors} tone={left.length > 0 ? 'attention' : undefined}>
        {left.length === 0 ? (
          <p className="muted">{t.mutation.noSurvivors}</p>
        ) : (
          <ul className="survivors">
            {left.map((m, i) => (
              <li key={m.id ?? i} className="survivor">
                <p className="survivor__where">
                  <Mono>
                    {str(m.file)}:{num(m.line) ?? '?'}
                  </Mono>
                </p>
                <div className="diff" aria-label={t.mutation.change}>
                  <code className="diff__line diff__line--del">− {str(m.before) ?? str(m.original)}</code>
                  <code className="diff__line diff__line--add">+ {str(m.after) ?? str(m.replacement)}</code>
                </div>
                {m.hint && (
                  <p className="survivor__hint">
                    <strong>{t.mutation.hint}:</strong> {m.hint}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </Block>
    </DocCard>
  );
}

function agentText(agent: AgentInfo | undefined): string | undefined {
  if (!agent) return undefined;
  const text = [str(agent.harness), str(agent.model)].filter(Boolean).join(' · ');
  const family = str(agent.family);
  if (family && !text.toLowerCase().includes(family.toLowerCase())) return text ? `${text} (${family})` : family;
  return text || undefined;
}

const FINDING_TONE: Record<ReturnType<typeof testFinding>, Tone> = {
  regression: 'failed',
  'pre-existing': 'attention',
  passing: 'neutral',
  unclear: 'attention',
};

function AgentFacts({ agent, costUsd, children }: { agent?: AgentInfo; costUsd?: number; children?: ReactNode }) {
  const { t, locale } = useI18n();
  const who = agentText(agent);
  const cost = num(costUsd);
  if (!who && cost === undefined && !children) return null;
  return (
    <dl className="facts facts--inline">
      {children}
      {who && (
        <div>
          <dt>{t.verification.agent}</dt>
          <dd className="facts__wrap">{who}</dd>
        </div>
      )}
      {cost !== undefined && (
        <div>
          <dt>{t.verification.cost}</dt>
          <dd>{usd(INTL_TAG[locale], cost)}</dd>
        </div>
      )}
    </dl>
  );
}

/** A verification's verdict as the page shows it: an unbacked FAIL is never a block (docs/agents.md rule 2). */
export function verificationWord(doc: Pick<Verification, 'verdict' | 'evidenceBacked'>): string {
  const raw = (str(doc.verdict) ?? '').toUpperCase();
  if (raw === 'FAIL') return doc.evidenceBacked === true ? 'fail' : 'attention';
  if (raw === 'PASS+NOTES') return 'attention';
  if (raw === 'PASS') return 'pass';
  return raw.toLowerCase();
}

/**
 * An agent's verification of a change. Only a test the runner re-ran that fails on the change and passes on the base
 * is a regression; a "fail" without such a test is shown as needing a person, never as failed.
 */
export function VerificationView({ doc, path }: { doc: Verification; path: string }) {
  const { t } = useI18n();
  const raw = (str(doc.verdict) ?? '').toUpperCase();
  const backed = doc.evidenceBacked === true;
  const word = verificationWord(doc);
  const names = t.verification.verdict as Record<string, string>;
  const results = t.verification.result as Record<string, string>;
  const tests = list(doc.tests);
  const notes = strings(doc.notes);
  const gates = gateVerdicts(doc.gate);
  const pr = typeof doc.pullRequest === 'number' ? doc.pullRequest : num(doc.pullRequest?.number);
  const head = str(doc.headSha);
  const base = str(doc.baseSha);
  const resultWord = (value: unknown) => {
    const v = str(value);
    return v ? (own(results, v) ?? v) : results.missing;
  };
  return (
    <DocCard
      title={t.verification.title(pr !== undefined ? t.verification.pr(pr) : t.verification.aChange)}
      verdict={word ? { word, label: own(names, word) ?? word } : undefined}
      path={path}
      doc={doc}
    >
      <div className="doc__badges">
        {backed ? (
          <span className="badge badge--sm badge--evidence" title={t.agents.evidenceBackedHint}>
            <Icon name="seal" size={14} />
            <span>{t.agents.evidenceBacked}</span>
          </span>
        ) : (
          raw === 'FAIL' && (
            <span className="badge badge--sm badge--note" title={t.agents.notEvidenceBackedHint}>
              <Icon name="info" size={14} />
              <span>{t.agents.notEvidenceBacked}</span>
            </span>
          )
        )}
      </div>
      {str(doc.summary) && <p className="block__line wrap">{str(doc.summary)}</p>}
      {raw === 'FAIL' && !backed && <p className="doc__warn">{t.verification.unbackedFail}</p>}
      {raw === 'PASS' && <p className="muted">{t.verification.passNote}</p>}
      <Block
        title={t.verification.tests}
        tone={tests.some((x) => testFinding(x) === 'regression') ? 'failed' : undefined}
      >
        {tests.length === 0 ? (
          <p className="muted">{t.verification.noTests}</p>
        ) : (
          <div className="table-wrap" tabIndex={0}>
            <table className="table table--compact verification-table">
              <caption className="visually-hidden">{t.verification.tests}</caption>
              <thead>
                <tr>
                  <th scope="col">{t.verification.test}</th>
                  <th scope="col">{t.verification.head}</th>
                  <th scope="col">{t.verification.base}</th>
                  <th scope="col">{t.verification.finding}</th>
                </tr>
              </thead>
              <tbody>
                {tests.map((test, i) => {
                  const finding = testFinding(test);
                  const baseWord = str(test.base);
                  return (
                    <tr key={`${i}-${str(test.title) ?? ''}`}>
                      <th scope="row" className="wrap">
                        <span className="verification-table__title">{str(test.title) ?? str(test.id) ?? '—'}</span>
                        {test.file && (
                          <span className="verification-table__file">
                            <Mono>{str(test.file)}</Mono>
                          </span>
                        )}
                        {test.message && <span className="verification-table__message">{str(test.message)}</span>}
                      </th>
                      <td data-label={t.verification.head}>
                        <ToneBadge tone={verdictTone(str(test.head) ?? 'neutral')} size="sm">
                          {resultWord(test.head)}
                        </ToneBadge>
                      </td>
                      <td data-label={t.verification.base}>
                        <ToneBadge tone={baseWord ? verdictTone(baseWord) : 'neutral'} size="sm">
                          {resultWord(test.base)}
                        </ToneBadge>
                      </td>
                      <td data-label={t.verification.finding}>
                        <ToneBadge tone={FINDING_TONE[finding]} size="sm">
                          {t.verification.findings[finding]}
                        </ToneBadge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Block>
      {notes.length > 0 && (
        <Block title={t.verification.notes} tone="attention">
          <Lines items={notes} />
        </Block>
      )}
      <AgentFacts agent={doc.agent} costUsd={doc.costUsd}>
        {(head || base) && (
          <div>
            <dt>{t.verification.commits}</dt>
            <dd>
              {head && <Mono title={head}>{shortSha(head)}</Mono>}
              {head && base && ' ← '}
              {base && <Mono title={base}>{shortSha(base)}</Mono>}
            </dd>
          </div>
        )}
        {gates.length > 0 && (
          <div>
            <dt>{t.verification.gate}</dt>
            <dd className="facts__wrap doc__gates">
              {gates.map((g, i) => (
                <ToneBadge key={`${g.service ?? ''}-${i}`} tone={verdictTone(g.verdict)} size="sm">
                  {g.service ? `${g.service}: ` : ''}
                  {g.verdict === 'pass' ? t.gate.pass : g.verdict === 'fail' ? t.gate.fail : g.verdict}
                </ToneBadge>
              ))}
            </dd>
          </div>
        )}
      </AgentFacts>
    </DocCard>
  );
}

/**
 * An agent's reproduction of a reported bug: reproduced only when the runner ran the agent's test and it failed. A
 * reproduction is a finding for a person, never a verdict on a change.
 */
export function ReproductionView({ doc, path }: { doc: Reproduction; path: string }) {
  const { t } = useI18n();
  const verdict = (str(doc.verdict) ?? '').toUpperCase();
  const reproduced = doc.reproduced === true || (doc.reproduced === undefined && verdict === 'REPRODUCED');
  const errored = !reproduced && verdict === 'ERROR';
  const known = typeof doc.reproduced === 'boolean' || verdict !== '';
  const results = t.verification.result as Record<string, string>;
  const result = str(doc.result);
  const notes = strings(doc.notes);
  const test = isObject(doc.test) ? doc.test : undefined;
  const testTitle = str(test?.title) ?? str(test?.id);
  const ran = list(doc.tests);
  const commit = str(doc.commitSha);
  return (
    <DocCard
      title={t.reproduction.title}
      verdict={
        known
          ? {
              word: reproduced || errored ? 'attention' : 'neutral',
              label: reproduced
                ? t.reproduction.reproduced
                : errored
                  ? t.reproduction.error
                  : t.reproduction.notReproduced,
            }
          : undefined
      }
      path={path}
      doc={doc}
    >
      {known && (
        <p className="block__line">
          {reproduced
            ? t.reproduction.reproducedLead
            : errored
              ? t.reproduction.errorLead
              : t.reproduction.notReproducedLead}
        </p>
      )}
      {str(doc.summary) && <p className="wrap">{str(doc.summary)}</p>}
      {(testTitle || test?.file) && (
        <Block title={t.reproduction.test} tone={reproduced ? 'attention' : undefined}>
          <ul className="failures">
            <li className="failure">
              <p className="failure__title">{testTitle}</p>
              {doc.message && <p className="failure__message">{str(doc.message)}</p>}
              {test?.file && (
                <p className="failure__where">
                  <Mono>{str(test.file)}</Mono>
                </p>
              )}
            </li>
          </ul>
        </Block>
      )}
      {ran.length > 1 && (
        <Block title={t.reproduction.ran}>
          <ul className="lines">
            {ran.map((r, i) => {
              const word = str(r.result) ?? str(r.head);
              return (
                <li key={i}>
                  {str(r.title) ?? str(r.file)}
                  {word && <span className="muted"> · {own(results, word) ?? word}</span>}
                </li>
              );
            })}
          </ul>
        </Block>
      )}
      {notes.length > 0 && (
        <Block title={t.reproduction.notes} tone="attention">
          <Lines items={notes} />
        </Block>
      )}
      <AgentFacts agent={doc.agent} costUsd={doc.costUsd}>
        {result && (
          <div>
            <dt>{t.reproduction.result}</dt>
            <dd>
              <ToneBadge tone={verdictTone(result)} size="sm">
                {own(results, result) ?? result}
              </ToneBadge>
            </dd>
          </div>
        )}
        {commit && (
          <div>
            <dt>{t.reproduction.commit}</dt>
            <dd>
              <Mono title={commit}>{shortSha(commit)}</Mono>
            </dd>
          </div>
        )}
      </AgentFacts>
    </DocCard>
  );
}

export function GenericView({ doc, path }: { doc: unknown; path: string }) {
  const { t } = useI18n();
  return (
    <article className="doc">
      <header className="doc__head">
        <div>
          <h3 className="doc__title">{schemaOf(doc)}</h3>
          <p className="doc__path">
            <Mono>{path}</Mono>
          </p>
        </div>
      </header>
      <div className="doc__body">
        <p className="muted">{t.run.unknownDocument(schemaOf(doc))}</p>
        <JsonViewer value={doc} label={path} />
      </div>
    </article>
  );
}

export function DocumentView({ doc, path }: { doc: unknown; path: string }) {
  switch (documentKind(doc)) {
    case 'verdict':
      return <GateView doc={doc as GateVerdict} path={path} />;
    case 'decision':
      return <DecisionView doc={doc as Decision} path={path} />;
    case 'resources':
      return <ResourcesView doc={doc as ResourcesReport} path={path} />;
    case 'check':
      return <CheckView doc={doc as CheckDocument} path={path} />;
    case 'guard':
      return <GuardView doc={doc as GuardReport} path={path} />;
    case 'mutation':
      return <MutationView doc={doc as MutationReport} path={path} />;
    case 'verification':
      return <VerificationView doc={doc as Verification} path={path} />;
    case 'reproduction':
      return <ReproductionView doc={doc as Reproduction} path={path} />;
    default:
      return <GenericView doc={doc} path={path} />;
  }
}

type Truncated = ReturnType<typeof truncatedDocuments>[number];

/**
 * A document the server did not inline (over 256 KiB). Up to MAX_DOCUMENT_RENDER it is fetched on demand (or at once
 * for the Summary) and rendered like any other; larger ones are offered as a download only.
 */
function TruncatedDocument({ runId, doc, mode }: { runId: string; doc: Truncated; mode: 'summary' | 'raw' }) {
  const { t, fmt } = useI18n();
  const renderable = !!doc.sha256 && (doc.size ?? Infinity) <= MAX_DOCUMENT_RENDER;
  const [open, setOpen] = useState(mode === 'summary');
  const parsed = useQuery({
    queryKey: ['document', runId, doc.sha256],
    queryFn: async () => {
      const response = await fetch(fileUrl(runId, doc.sha256 ?? ''), { credentials: 'same-origin' });
      if (!response.ok) throw new Error(`${response.status}`);
      return JSON.parse(await response.text()) as unknown;
    },
    enabled: renderable && open,
    staleTime: Infinity,
    retry: false,
  });
  if (mode === 'summary' && renderable && parsed.isSuccess) return <DocumentView doc={parsed.data} path={doc.path} />;
  return (
    <article className="doc">
      <header className="doc__head">
        <div>
          <h3 className="doc__title">{doc.schema ?? 'JSON'}</h3>
          <p className="doc__path">
            <Mono>{doc.path}</Mono>
          </p>
        </div>
        {doc.size !== undefined && <span className="chip">{fmt.bytes(doc.size)}</span>}
      </header>
      <div className="doc__body">
        <p className="muted">{renderable ? t.run.largeDocument : t.run.tooLargeDocument}</p>
        <div className="doc__actions">
          {renderable && mode === 'raw' && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              {open ? t.run.hideRaw : t.run.viewAsText}
            </button>
          )}
          {doc.sha256 && (
            <a className="btn btn--secondary btn--sm" href={fileUrl(runId, doc.sha256, true)} download>
              <Icon name="download" size={15} />
              {t.app.download}
              <span className="visually-hidden"> {doc.path}</span>
            </a>
          )}
        </div>
        {open && renderable && parsed.isPending && <Skeleton lines={4} />}
        {open && renderable && parsed.isError && (
          <ErrorState error={parsed.error} onRetry={() => void parsed.refetch()} />
        )}
        {open && mode === 'raw' && parsed.isSuccess && <JsonViewer value={parsed.data} label={doc.path} />}
      </div>
    </article>
  );
}

/** The Summary tab: every known document rendered; unknown ones are left to the Documents tab. */
export function SummaryDocuments({
  documents,
  truncated,
  runId,
}: {
  documents: Record<string, unknown>;
  truncated: Truncated[];
  runId: string;
}) {
  const ordered = orderedDocuments(documents);
  const known = ordered.filter((d) => d.kind !== 'unknown');
  return (
    <div className="docs">
      {known.map((d) => (
        <DocumentView key={d.path} doc={d.doc} path={d.path} />
      ))}
      {truncated
        .filter((d) => d.kind !== 'unknown')
        .map((d) => (
          <TruncatedDocument key={d.path} runId={runId} doc={d} mode="summary" />
        ))}
    </div>
  );
}

/** The Documents tab: every document as data. */
export function RawDocuments({
  documents,
  truncated,
  runId,
}: {
  documents: Record<string, unknown>;
  truncated: Truncated[];
  runId: string;
}) {
  const ordered = orderedDocuments(documents);
  return (
    <div className="docs">
      {ordered.map((d) => (
        <article className="doc" key={d.path}>
          <header className="doc__head">
            <div>
              <h3 className="doc__title">{schemaOf(d.doc)}</h3>
              <p className="doc__path">
                <Mono>{d.path}</Mono>
              </p>
            </div>
          </header>
          <div className="doc__body">
            <JsonViewer value={d.doc} label={d.path} />
          </div>
        </article>
      ))}
      {truncated.map((d) => (
        <TruncatedDocument key={d.path} runId={runId} doc={d} mode="raw" />
      ))}
    </div>
  );
}
