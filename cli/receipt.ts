/**
 * `vgate receipt <change>` (docs/trust.md): the trust receipt of a change, as the server assembled it, in words.
 *
 * The receipt is the server's statement of facts it holds or checked. It is not a substitute for checking the evidence
 * yourself: every run in it can be re-checked with `vgate evidence verify <run>`, and its audit entries with
 * `vgate audit verify`. This command only reads, with a read token (VGATE_READ_TOKEN, role stakeholder or auditor).
 */
import { CHANGE_ID } from '../packages/schema/bundle.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import { printable } from './runner.ts';
import { jsonOf, NotReady, notReadyResult, reader, READ_TOKEN_PATTERN, type ServerOptions } from './trust-client.ts';

/** What a reader sees where the audit entries would be when the server withheld them (docs/trust.md). */
export const AUDIT_HIDDEN = 'The audit entries are shown to admins, QA leads and auditors.';

export interface ReceiptOptions extends ServerOptions {
  change?: string;
  project?: string;
  token?: string;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const p = (value: unknown): string =>
  printable(typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value));
const day = (iso: unknown) => (typeof iso === 'string' ? iso.slice(0, 10) : 'unknown date');

/** The parts of vgate.trust-receipt/1 this command prints; every field is optional because the server is not trusted to send them. */
interface Person {
  name?: string;
  role?: string;
}
export interface ReceiptView {
  schema?: string;
  project?: { name?: string; slug?: string };
  change?: { id?: string; headSha?: string | null };
  author?: {
    kind?: string;
    family?: string | null;
    harness?: string | null;
    model?: string | null;
    attested?: boolean;
  };
  summary?: {
    runners?: { name?: string }[];
    signatures?: { verified: number; total: number };
    overrides?: number;
    anchoredAt?: string | null;
  };
  guard?: {
    total: number;
    approved: number;
    approvers?: Person[];
    findings?: { rule?: string; file?: string; service?: string | null; status?: string; approvedBy?: Person[] }[];
  };
  runs?: {
    id?: string;
    kind?: string;
    service?: string | null;
    stage?: string;
    verdict?: string;
    outcome?: string;
    approval?: string;
    receivedAt?: string;
    vgateVersion?: string;
    origin?: { type?: string; user?: string; runner?: string; ciIdentity?: string; runnerRevoked?: boolean };
    agent?: { family?: string | null; model?: string | null } | null;
    signature?: {
      signed?: boolean;
      algorithm?: string;
      keyId?: string;
      verifiedAtUpload?: boolean;
      uploadSignatureStored?: boolean;
    };
  }[];
  approvals?: {
    decision?: string;
    user?: { name?: string };
    role?: string;
    runKind?: string;
    at?: string;
    overrulesAgent?: boolean;
    comment?: string | null;
  }[];
  releases?: {
    version?: string;
    commit?: string;
    signOffs?: { stage?: string; decision?: string; user?: { name?: string }; role?: string }[];
  }[];
  criteria?: {
    service?: string;
    summary?: { accepted?: number; passed?: number; failed?: number; untested?: number; manual?: number };
  }[];
  mutation?: { service?: string; state?: string | null; score?: number | null; threshold?: number | null }[];
  agentNotes?: { text?: string }[];
  audit?: {
    visible?: boolean;
    entries?: { seq?: number }[];
    anchoredEntries?: number;
    anchor?: { location?: string | null; anchoredAt?: string } | null;
  };
}

/** The receipt as plain lines: a summary a person can read in ten seconds, then the facts behind it. */
export function renderReceipt(r: ReceiptView): string[] {
  const lines: string[] = [];
  // A reader who may not read the audit log gets none of it (`audit.visible: false`), and no claim about its anchoring.
  const auditHidden = r.audit?.visible === false;
  const author = r.author ?? {};
  const who =
    author.kind === 'agent'
      ? `Written by an agent (${[author.family, author.harness, author.model].filter(Boolean).map(p).join(', ') || 'details not recorded'})${author.attested ? ', the claim attested by vgate decide' : ', as claimed (the server could not check the claim)'}`
      : author.kind === 'human'
        ? 'Written with no coding agent detected (a claim, not a proof)'
        : 'Author unknown: no claim travelled with the evidence';
  const runners = (r.summary?.runners ?? []).map((x) => p(x.name));
  const sig = r.summary?.signatures ?? { verified: 0, total: 0 };
  const guard = r.guard ?? { total: 0, approved: 0, approvers: [] };
  const approvers = (guard.approvers ?? []).map((a) => `${p(a.name)} (${p(a.role)})`).join(', ');
  lines.push(
    `Trust receipt: ${p(r.project?.name ?? r.project?.slug)} / ${p(r.change?.id)}${r.change?.headSha ? ` at ${p(r.change.headSha).slice(0, 12)}` : ''}`,
    '',
    `  ${who}.`,
    `  ${runners.length > 0 ? `Re-run and signed by ${runners.join(', ')}` : 'No runner signed evidence for it'}. Signatures checked when the evidence arrived: ${sig.verified} of ${sig.total}.`,
    `  ${guard.total === 0 ? 'No guard findings' : `${guard.total} guard finding${guard.total === 1 ? '' : 's'}, ${guard.approved} approved${approvers ? ` by ${approvers}` : ''}`}.`,
    `  ${r.summary?.overrides ? `${r.summary.overrides} failed agent verification${r.summary.overrides === 1 ? '' : 's'} overruled by a person.` : 'No agent verification was overruled.'}`,
    ...(auditHidden
      ? []
      : [
          `  ${r.summary?.anchoredAt ? `Audit entries anchored outside the server at ${p(r.summary.anchoredAt)}.` : 'Its newest audit entries are not anchored outside the server yet.'}`,
        ]),
    '',
  );
  lines.push('Runs that judged it');
  for (const run of r.runs ?? []) {
    const s = run.signature ?? {};
    lines.push(
      `  - ${p(run.kind)}${run.service ? ` of ${p(run.service)}` : ''} at ${p(run.stage)}: ${p(run.verdict)} (${p(run.outcome)}), ${run.approval && run.approval !== 'none' ? `${p(run.approval)}, ` : ''}${p(run.receivedAt).slice(0, 19)}`,
      `      by ${run.origin?.type === 'manual' ? `a person (${p(run.origin?.user)}), no signature` : `runner ${p(run.origin?.runner ?? run.origin?.ciIdentity)}${run.origin?.runnerRevoked ? ' (since revoked)' : ''}`}${run.agent?.family ? `; agent family ${p(run.agent.family)}${run.agent.model ? ` (${p(run.agent.model)})` : ''}` : ''}; vgate ${p(run.vgateVersion)}; ${s.signed ? `${p(s.algorithm)} key ${p(s.keyId)}, ${s.verifiedAtUpload ? 'verified at upload' : 'NOT verified at upload'}${s.uploadSignatureStored ? ', upload signature kept' : ''}` : 'unsigned'}`,
      `      check it yourself: ${CLI} evidence verify ${p(run.id)}`,
    );
  }
  if ((guard.findings ?? []).length > 0) {
    lines.push('', 'Guard findings');
    for (const f of guard.findings ?? [])
      lines.push(
        `  - ${p(f.rule)} in ${p(f.file)} (${p(f.service ?? 'repo')}): ${p(f.status)}${(f.approvedBy ?? []).length > 0 ? ` by ${(f.approvedBy ?? []).map((a) => `${p(a.name)} (${p(a.role)})`).join(', ')}` : ''}`,
      );
  }
  if ((r.approvals ?? []).length > 0) {
    lines.push('', "Sign-offs (a person's words)");
    for (const a of r.approvals ?? [])
      lines.push(
        `  - ${p(a.decision)} by ${p(a.user?.name)} (${p(a.role)}) on the ${p(a.runKind)} run, ${day(a.at)}${a.overrulesAgent ? ', OVERRULING an agent FAIL' : ''}${a.comment ? `: "${p(a.comment)}"` : ''}`,
      );
  }
  for (const rel of r.releases ?? [])
    lines.push(
      '',
      `Release ${p(rel.version)} (${p(rel.commit).slice(0, 12)}): ${(rel.signOffs ?? []).map((s) => `${p(s.stage)} ${p(s.decision)} by ${p(s.user?.name)} (${p(s.role)})`).join('; ') || 'no sign-offs'}`,
    );
  if ((r.criteria ?? []).length > 0) {
    lines.push('', 'Acceptance criteria');
    for (const c of r.criteria ?? []) {
      const s = c.summary ?? {};
      lines.push(
        `  - ${p(c.service)}: ${s.accepted ?? 0} accepted, ${s.passed ?? 0} passed, ${s.failed ?? 0} failed, ${s.untested ?? 0} untested, ${s.manual ?? 0} manual`,
      );
    }
  }
  if ((r.mutation ?? []).length > 0) {
    lines.push('', 'Mutation testing');
    for (const m of r.mutation ?? [])
      lines.push(
        `  - ${p(m.service)}: ${p(m.state)}${m.score != null ? ` score ${m.score}` : ''}${m.threshold != null ? ` (threshold ${m.threshold})` : ''}`,
      );
  }
  if ((r.agentNotes ?? []).length > 0) {
    lines.push('', "Notes in the agent's own words (not facts)");
    for (const n of r.agentNotes ?? []) lines.push(`  - agent: ${p(n.text)}`);
  }
  const audit = r.audit ?? { entries: [], anchoredEntries: 0 };
  if (auditHidden) lines.push('', AUDIT_HIDDEN);
  else
    lines.push(
      '',
      `Audit log: ${audit.entries?.length ?? 0} entries about this change (entries ${audit.entries?.[0]?.seq ?? '-'} to ${audit.entries?.at(-1)?.seq ?? '-'}), ${audit.anchoredEntries ?? 0} covered by an anchor${audit.anchor ? ` (${p(audit.anchor.location ?? 'location not named')}, ${p(audit.anchor.anchoredAt)})` : ''}`,
      `  the hashes are in --json; recompute the chain with ${CLI} audit verify`,
    );
  return lines;
}

export async function receipt(options: ReceiptOptions): Promise<Result> {
  const command = 'receipt';
  const env = options.env ?? process.env;
  if (options.change === undefined || options.change === '')
    throw new UsageError(`Pass the change: ${CLI} receipt <pr-123 | mr-45 | branch-...> [--project <slug>] [--json]`);
  if (!CHANGE_ID.test(options.change))
    throw new UsageError(
      `${JSON.stringify(options.change)} is not a change id (pr-<n>, mr-<n> or branch-<slug>-<8 hex>)`,
    );
  if (options.project === '') throw new UsageError('--project needs a value');
  const project = options.project ?? (env.VGATE_PROJECT_SLUG || undefined);
  if (project === undefined) throw new UsageError('Pass --project <slug> or set VGATE_PROJECT_SLUG');
  if (!SLUG.test(project)) throw new UsageError(`--project must be the project's slug, not ${JSON.stringify(project)}`);
  try {
    const token = options.token ?? env.VGATE_READ_TOKEN;
    if (!token)
      throw new NotReady(
        'Nothing was read: no read token. Set VGATE_READ_TOKEN (a project admin creates one in Settings, Read tokens)',
      );
    const r = reader(options, token, 'VGATE_READ_TOKEN', READ_TOKEN_PATTERN);
    const body = jsonOf<ReceiptView>(
      await r.get(`/projects/${project}/changes/${options.change}/receipt`),
      `the receipt of ${options.change}`,
      r.secrets,
    );
    if (body?.schema !== 'vgate.trust-receipt/1')
      throw new NotReady(
        `The server at ${r.server} did not answer with a vgate.trust-receipt/1: is it a vgate server?`,
      );
    return {
      command,
      ok: true,
      exitCode: EXIT.ok,
      summary: `Trust receipt of ${options.change} in ${project}: ${body.runs?.length ?? 0} runs, ${body.guard?.total ?? 0} guard findings, ${body.summary?.overrides ?? 0} overrides${body.audit?.visible === false ? '' : body.summary?.anchoredAt ? `, anchored ${body.summary.anchoredAt}` : ', not anchored'}`,
      data: body,
      next: (body.runs ?? []).slice(0, 3).map((run) => `${CLI} evidence verify ${run.id}`),
      text: renderReceipt(body),
    };
  } catch (error) {
    if (error instanceof NotReady) return notReadyResult(command, error);
    throw error;
  }
}
