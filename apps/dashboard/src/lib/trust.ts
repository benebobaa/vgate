/**
 * The plain-language summary at the top of a trust receipt (docs/trust.md), in the language of the dictionary it is given:
 * who wrote the change, who re-ran and signed it, what the guard found and who accepted it, whether the signatures
 * checked out when the evidence arrived, whether anyone overruled an agent, and whether the audit log is anchored.
 * Every sentence states a count or a name the server holds; nothing the agent wrote is turned into a fact.
 */
import type { TrustReceipt } from '../api/types.ts';
import type { Dict } from '../i18n/en.ts';

type Fmt = { dateTime: (iso: string | null | undefined) => string };

/** A role's name when the dictionary has it, else the raw word the server sent. */
export const roleName = (t: Dict, role: string): string => (t.roles as Record<string, string>)[role] ?? role;

export function summarize(t: Dict, fmt: Fmt, r: TrustReceipt): string[] {
  const a = r.author;
  const who = [a.family, a.harness, a.model].filter((x): x is string => !!x).join(', ') || t.trust.agentDetails;
  const lines: string[] = [];
  lines.push(
    a.kind === 'agent'
      ? t.trust.authorAgent(who, a.attested)
      : a.kind === 'human'
        ? t.trust.authorHuman
        : t.trust.authorUnknown,
  );
  const names = r.summary.runners.map((x) => x.name);
  lines.push(names.length > 0 ? t.trust.runners(names.join(', ')) : t.trust.noRunners);
  const { verified, total } = r.summary.signatures;
  if (total > 0)
    lines.push(verified === total ? t.trust.signaturesAll(total) : t.trust.signaturesSome(verified, total));
  const g = r.summary.guardFindings;
  lines.push(
    g.total === 0
      ? t.trust.guardNone
      : t.trust.guardSome(g.total, g.approved, g.approvers.map((x) => `${x.name} (${roleName(t, x.role)})`).join(', ')),
  );
  lines.push(r.summary.overrides > 0 ? t.trust.overrides(r.summary.overrides) : t.trust.overridesNone);
  // For a reader who may not see the audit log nothing is known of it here: say nothing rather than "not anchored".
  if (r.audit.visible)
    lines.push(r.summary.anchoredAt ? t.trust.anchored(fmt.dateTime(r.summary.anchoredAt)) : t.trust.notAnchored);
  return lines;
}
