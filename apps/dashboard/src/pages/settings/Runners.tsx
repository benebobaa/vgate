import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, keys } from '../../api/endpoints.ts';
import type { EnrollmentToken, IssuedToken, Runner } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { ToneBadge } from '../../components/Badges.tsx';
import { CopyField } from '../../components/CopyField.tsx';
import { ConfirmDialog, Dialog } from '../../components/Dialog.tsx';
import { Icon } from '../../components/Icon.tsx';
import { useToast } from '../../components/Toast.tsx';
import {
  Button,
  EmptyState,
  ErrorState,
  Mono,
  Notice,
  PageHeader,
  RelativeTime,
  Section,
  Select,
  SkeletonRows,
  errorMessage,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import type { Tone } from '../../lib/outcome.ts';

const EXPIRY = [15, 60, 24 * 60, 7 * 24 * 60] as const;

/** The commands a person pastes on the runner: one for a machine, one that prints CI variables. */
export function enrollCommands(origin: string, token: string): { machine: string; ci: string } {
  const base = `vgate runner enroll --server ${origin} --token ${token}`;
  return { machine: base, ci: `${base} --print-env` };
}

function TokenDialog({ token, onClose }: { token: IssuedToken | null; onClose: () => void }) {
  const { t, fmt } = useI18n();
  const commands = token ? enrollCommands(window.location.origin, token.token) : null;
  return (
    <Dialog
      open={!!token}
      onClose={onClose}
      title={t.runners.tokenTitle}
      size="lg"
      footer={
        <Button variant="primary" onClick={onClose}>
          {t.runners.done}
        </Button>
      }
    >
      {token && commands && (
        <div className="stack">
          <Notice tone="attention" icon="key">
            {t.runners.tokenOnce} {t.runners.tokenExpires(fmt.dateTime(token.expiresAt))}
          </Notice>
          <CopyField value={commands.machine} label={t.runners.onMachine} secret />
          <CopyField value={commands.ci} label={t.runners.inCi} secret />
        </div>
      )}
    </Dialog>
  );
}

const TOKEN_TONE: Record<EnrollmentToken['state'], Tone> = {
  active: 'attention',
  used: 'passed',
  revoked: 'neutral',
  expired: 'neutral',
};

/** The project's enrolment tokens: who issued them, until when, and whether they were used. Never their values. */
function Tokens({ slug, allowed }: { slug: string; allowed: boolean }) {
  const { t, fmt } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const [revoking, setRevoking] = useState<EnrollmentToken | null>(null);
  const tokens = useQuery({ queryKey: keys.tokens(slug), queryFn: () => api.enrollmentTokens(slug), enabled: allowed });
  const revoke = useMutation({
    mutationFn: (token: EnrollmentToken) => api.revokeEnrollmentToken(slug, token.id),
    onSuccess: () => {
      toast(t.runners.tokenRevoked);
      setRevoking(null);
      void client.invalidateQueries({ queryKey: keys.tokens(slug) });
    },
    onError: (error) => {
      setRevoking(null);
      toast(errorMessage(error, t), 'failed');
    },
  });
  if (!allowed) return null;
  return (
    <Section title={t.runners.tokensTitle} lead={t.runners.tokensLead} flush>
      {tokens.isPending ? (
        <SkeletonRows rows={2} />
      ) : tokens.isError ? (
        <ErrorState error={tokens.error} onRetry={() => void tokens.refetch()} />
      ) : tokens.data.items.length === 0 ? (
        <p className="panel-empty muted">{t.runners.noTokens}</p>
      ) : (
        <div className="table-wrap" tabIndex={0}>
          <table className="table">
            <caption className="visually-hidden">{t.runners.tokensTitle}</caption>
            <thead>
              <tr>
                <th scope="col">{t.runners.tokenIssued}</th>
                <th scope="col">{t.runners.enrolledBy}</th>
                <th scope="col">{t.runners.tokenExpiresCol}</th>
                <th scope="col">{t.runners.state}</th>
                <th scope="col">
                  <span className="visually-hidden">{t.runners.revoke}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {tokens.data.items.map((token) => (
                <tr key={token.id} className={token.state === 'active' ? undefined : 'row--muted'}>
                  <td>
                    <RelativeTime iso={token.createdAt} />
                  </td>
                  <td>{token.issuedBy.name}</td>
                  <td>{fmt.dateTime(token.expiresAt)}</td>
                  <td>
                    <ToneBadge tone={TOKEN_TONE[token.state]} size="sm">
                      {t.runners.tokenState[token.state]}
                      {token.state === 'used' && token.usedAt ? ` ${fmt.relative(token.usedAt)}` : ''}
                    </ToneBadge>
                  </td>
                  <td className="cell-actions">
                    {token.state === 'active' && (
                      <Button size="sm" variant="ghost" onClick={() => setRevoking(token)}>
                        {t.runners.revoke}
                        <span className="visually-hidden">
                          {' '}
                          {t.runners.tokenIssued} {fmt.dateTime(token.createdAt)}
                        </span>
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ConfirmDialog
        open={!!revoking}
        onClose={() => setRevoking(null)}
        onConfirm={() => revoking && revoke.mutate(revoking)}
        title={t.runners.tokenRevokeTitle}
        confirmLabel={t.runners.revoke}
        busy={revoke.isPending}
      >
        <p>{t.runners.tokenRevokeConfirm}</p>
      </ConfirmDialog>
    </Section>
  );
}

export function Runners() {
  const { t, fmt } = useI18n();
  const { slug, manage } = useProjectContext();
  const client = useQueryClient();
  const toast = useToast();
  const [expiry, setExpiry] = useState<number>(60);
  const [token, setToken] = useState<IssuedToken | null>(null);
  const [revoking, setRevoking] = useState<Runner | null>(null);
  const allowed = can.manageRunners(manage);
  const runners = useQuery({ queryKey: keys.runners(slug), queryFn: () => api.runners(slug) });
  const issue = useMutation({
    mutationFn: () => api.issueToken(slug, expiry),
    onSuccess: (issued) => {
      setToken(issued);
      void client.invalidateQueries({ queryKey: keys.tokens(slug) });
    },
  });
  const revoke = useMutation({
    mutationFn: (runner: Runner) => api.revokeRunner(slug, runner.id),
    onSuccess: (_, runner) => {
      toast(t.runners.revokedDone(runner.name));
      setRevoking(null);
      void client.invalidateQueries({ queryKey: keys.runners(slug) });
    },
    onError: (error) => {
      setRevoking(null);
      toast(errorMessage(error, t), 'failed');
    },
  });

  const expiryLabel = (m: number) =>
    m < 60 ? t.runners.minutes(m) : m < 1440 ? t.runners.hoursN(m / 60) : t.runners.daysN(m / 1440);

  const issueControls = (
    <div className="inline-form inline-form--end">
      <label className="filter">
        <span className="filter__label">{t.runners.expires}</span>
        <Select value={expiry} onChange={(e) => setExpiry(Number(e.target.value))}>
          {EXPIRY.map((m) => (
            <option key={m} value={m}>
              {expiryLabel(m)}
            </option>
          ))}
        </Select>
      </label>
      <Button variant="primary" icon="key" busy={issue.isPending} onClick={() => issue.mutate()}>
        {issue.isPending ? t.runners.issuing : t.runners.issue}
      </Button>
    </div>
  );

  return (
    <div className="page">
      <PageHeader
        title={t.runners.title}
        lead={t.runners.lead}
        actions={allowed && runners.data && runners.data.items.length > 0 ? issueControls : undefined}
      />
      {!allowed && <Notice tone="info">{t.runners.notAllowed}</Notice>}
      {issue.isError && <Notice tone="failed">{errorMessage(issue.error, t)}</Notice>}
      <Section flush>
        {runners.isPending ? (
          <SkeletonRows rows={3} />
        ) : runners.isError ? (
          <ErrorState error={runners.error} onRetry={() => void runners.refetch()} />
        ) : runners.data.items.length === 0 ? (
          <EmptyState icon="server" title={t.runners.empty} action={allowed ? issueControls : undefined}>
            <p>{t.runners.emptyHint}</p>
          </EmptyState>
        ) : (
          <div className="table-wrap" tabIndex={0}>
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">{t.runners.name}</th>
                  <th scope="col">{t.runners.state}</th>
                  <th scope="col">{t.runners.lastSeen}</th>
                  <th scope="col">{t.runners.enrolled}</th>
                  <th scope="col">{t.runners.key}</th>
                  {allowed && (
                    <th scope="col">
                      <span className="visually-hidden">{t.runners.revoke}</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {runners.data.items.map((r) => (
                  <tr key={r.id} className={r.revoked ? 'row--muted' : undefined}>
                    <th scope="row">
                      <span className="runner-name">
                        <Icon name={r.revoked ? 'shieldOff' : 'seal'} size={15} />
                        {r.name}
                      </span>
                    </th>
                    <td>
                      {r.revoked ? (
                        <span className="badge badge--failed badge--sm">
                          <Icon name="cross" size={14} />
                          {t.runners.revoked}
                        </span>
                      ) : (
                        <span className="badge badge--passed badge--sm">
                          <Icon name="check" size={14} />
                          {t.runners.active}
                        </span>
                      )}
                    </td>
                    <td>
                      {r.lastSeenAt ? (
                        <RelativeTime iso={r.lastSeenAt} />
                      ) : (
                        <span className="muted">{t.runners.never}</span>
                      )}
                    </td>
                    <td>
                      {fmt.date(r.enrolledAt)}
                      {r.enrolledBy && <span className="muted"> ({r.enrolledBy})</span>}
                    </td>
                    <td>
                      <Mono title={r.keyId}>{r.keyId.length > 16 ? `${r.keyId.slice(0, 16)}…` : r.keyId}</Mono>
                    </td>
                    {allowed && (
                      <td className="cell-actions">
                        {!r.revoked && (
                          <Button size="sm" variant="ghost" onClick={() => setRevoking(r)}>
                            {t.runners.revoke}
                            <span className="visually-hidden"> {r.name}</span>
                          </Button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <Tokens slug={slug} allowed={allowed} />
      <TokenDialog token={token} onClose={() => setToken(null)} />
      <ConfirmDialog
        open={!!revoking}
        onClose={() => setRevoking(null)}
        onConfirm={() => revoking && revoke.mutate(revoking)}
        title={t.runners.revoke}
        confirmLabel={t.runners.revoke}
        busy={revoke.isPending}
      >
        <p>{revoking && t.runners.revokeConfirm(revoking.name)}</p>
      </ConfirmDialog>
    </div>
  );
}
