import type { ReactNode } from 'react';
import type { BundleKind, Outcome, RunOrigin } from '../api/types.ts';
import { useI18n } from '../i18n/index.tsx';
import { TONE_ICON, approvalTone, type Tone } from '../lib/outcome.ts';
import { Icon } from './Icon.tsx';

/** A word with its tone's icon and colour. Size `lg` is the run header's verdict stamp. */
export function ToneBadge({
  tone,
  children,
  size = 'md',
  title,
}: {
  tone: Tone;
  children: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  title?: string;
}) {
  return (
    <span className={`badge badge--${tone} badge--${size}`} title={title}>
      <Icon name={TONE_ICON[tone]} size={size === 'lg' ? 18 : 14} />
      <span>{children}</span>
    </span>
  );
}

export function OutcomeBadge({ outcome, size }: { outcome: Outcome; size?: 'sm' | 'md' | 'lg' }) {
  const { t } = useI18n();
  return (
    <ToneBadge tone={outcome} size={size}>
      {t.outcome[outcome]}
    </ToneBadge>
  );
}

export function ApprovalBadge({ approval }: { approval: 'none' | 'approved' | 'rejected' }) {
  const { t } = useI18n();
  const tone = approvalTone(approval);
  if (approval === 'none')
    return (
      <span className="badge badge--pending badge--sm">
        <Icon name="clock" size={14} />
        <span>{t.approval.none}</span>
      </span>
    );
  return (
    <ToneBadge tone={tone} size="sm">
      {t.approval[approval]}
    </ToneBadge>
  );
}

/**
 * Where a run came from: a signing runner (solid seal), a CI identity (its OIDC token), a person (hatched "Manual"),
 * or a since-revoked runner.
 */
export function OriginBadge({ origin, compact = false }: { origin: RunOrigin; compact?: boolean }) {
  const { t } = useI18n();
  if (origin.type === 'manual')
    return (
      <span className="origin origin--manual" title={t.origin.manualLong}>
        <Icon name="hand" size={14} />
        <span>{compact ? t.origin.manual : t.origin.manualLong}</span>
      </span>
    );
  const name = origin.runner ?? t.app.unknown;
  if (origin.type === 'ci' && !origin.runnerRevoked) {
    // A CI job proved who it is with its OIDC token (docs/stages.md): the identity vouches, not a named machine.
    const identity = origin.ci?.identity.name ?? name;
    return (
      <span className="origin origin--ci" title={t.origin.ciBy(identity)}>
        <Icon name="terminal" size={14} />
        <span>{compact ? `${t.origin.ci}: ${identity}` : t.origin.ciBy(identity)}</span>
      </span>
    );
  }
  if (origin.runnerRevoked)
    return (
      <span className="origin origin--revoked" title={t.origin.revokedLong(name)}>
        <Icon name="shieldOff" size={14} />
        <span>{compact ? name : `${t.origin.revoked}: ${name}`}</span>
      </span>
    );
  return (
    <span className="origin origin--runner" title={t.origin.signedBy(name)}>
      <Icon name="seal" size={14} />
      <span>{compact ? name : t.origin.signedBy(name)}</span>
    </span>
  );
}

export function Chip({ children, title, mono }: { children: ReactNode; title?: string; mono?: boolean }) {
  return (
    <span className={mono ? 'chip chip--mono' : 'chip'} title={title}>
      {children}
    </span>
  );
}

export function KindChip({ kind }: { kind: BundleKind }) {
  const { t } = useI18n();
  return <Chip>{t.kind[kind]}</Chip>;
}
