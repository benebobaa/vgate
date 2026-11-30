/**
 * Project settings → Read tokens (docs/stages.md): for scripts and CD pipelines that only look. A project admin
 * creates one, scoped to this project, read-only, expiring in at most 365 days. The token is shown once, here; only
 * a hash is stored, so the list never has it.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, keys } from '../../api/endpoints.ts';
import type { ReadToken, ReadTokenCreated } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { ToneBadge } from '../../components/Badges.tsx';
import { CopyField } from '../../components/CopyField.tsx';
import { ConfirmDialog, Dialog } from '../../components/Dialog.tsx';
import { useToast } from '../../components/Toast.tsx';
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Notice,
  PageHeader,
  RelativeTime,
  Section,
  SkeletonRows,
  errorMessage,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import type { Tone } from '../../lib/outcome.ts';
import {
  READ_TOKEN_LIMITS,
  readTokenInput,
  readTokenProblems,
  readTokenState,
  type ReadTokenProblem,
  type ReadTokenState,
} from '../../lib/stages.ts';

const STATE_TONE: Record<ReadTokenState, Tone> = { active: 'passed', expired: 'neutral', revoked: 'neutral' };

function NewToken({
  slug,
  onCreated,
  onCancel,
}: {
  slug: string;
  onCreated: (token: ReadTokenCreated) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [draft, setDraft] = useState({ name: '', expiresInDays: String(READ_TOKEN_LIMITS.defaultDays) });
  const [touched, setTouched] = useState(false);
  const checks = readTokenProblems(draft);
  const create = useMutation({
    mutationFn: () => api.createReadToken(slug, readTokenInput(draft)),
    onSuccess: (token) => {
      void client.invalidateQueries({ queryKey: keys.readTokens(slug) });
      onCreated(token);
    },
  });
  const message = (p: ReadTokenProblem | null) => (touched && p ? t.readTokens.problem[p] : null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (checks.ok) create.mutate();
  };
  return (
    <form className="stack" onSubmit={submit} noValidate>
      {create.isError && <Notice tone="failed">{errorMessage(create.error, t)}</Notice>}
      <Field label={t.readTokens.name} hint={t.readTokens.nameHint} error={message(checks.name)}>
        {(props) => (
          <Input
            {...props}
            value={draft.name}
            autoComplete="off"
            maxLength={120}
            onChange={(e) => {
              setTouched(true);
              setDraft({ ...draft, name: e.target.value });
            }}
          />
        )}
      </Field>
      <Field
        label={t.readTokens.expiresInDays}
        hint={t.readTokens.expiresInDaysHint}
        error={message(checks.expiresInDays)}
        className="form-narrow"
      >
        {(props) => (
          <Input
            {...props}
            value={draft.expiresInDays}
            inputMode="numeric"
            autoComplete="off"
            onChange={(e) => {
              setTouched(true);
              setDraft({ ...draft, expiresInDays: e.target.value });
            }}
          />
        )}
      </Field>
      <div className="form-actions">
        <Button onClick={onCancel}>{t.app.cancel}</Button>
        <Button type="submit" variant="primary" icon="key" busy={create.isPending}>
          {t.readTokens.create}
        </Button>
      </div>
    </form>
  );
}

export function ReadTokens() {
  const { t, fmt } = useI18n();
  const { slug, manage } = useProjectContext();
  const client = useQueryClient();
  const toast = useToast();
  const allowed = can.manageReadTokens(manage);
  const [creating, setCreating] = useState(false);
  /** The token just created: held only while its dialog is open, never in a query cache or the list. */
  const [shown, setShown] = useState<ReadTokenCreated | null>(null);
  const [revoking, setRevoking] = useState<ReadToken | null>(null);
  const tokens = useQuery({ queryKey: keys.readTokens(slug), queryFn: () => api.readTokens(slug), enabled: allowed });
  const revoke = useMutation({
    mutationFn: (token: ReadToken) => api.revokeReadToken(slug, token.id),
    onSuccess: (_, token) => {
      toast(t.readTokens.revoked(token.name));
      setRevoking(null);
      void client.invalidateQueries({ queryKey: keys.readTokens(slug) });
    },
    onError: (error) => {
      setRevoking(null);
      toast(errorMessage(error, t), 'failed');
    },
  });
  const add = allowed ? (
    <Button variant="primary" icon="key" onClick={() => setCreating(true)}>
      {t.readTokens.new}
    </Button>
  ) : undefined;

  return (
    <div className="page">
      <PageHeader title={t.readTokens.title} lead={t.readTokens.lead} actions={add} />
      {!allowed && <Notice tone="info">{t.readTokens.notAllowed}</Notice>}
      {allowed && (
        <Section flush>
          {tokens.isPending ? (
            <SkeletonRows rows={3} />
          ) : tokens.isError ? (
            <ErrorState error={tokens.error} onRetry={() => void tokens.refetch()} />
          ) : tokens.data.length === 0 ? (
            <EmptyState icon="key" title={t.readTokens.empty} action={add}>
              <p>{t.readTokens.emptyHint}</p>
            </EmptyState>
          ) : (
            <div className="table-wrap" tabIndex={0}>
              <table className="table">
                <caption className="visually-hidden">{t.readTokens.title}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t.readTokens.colName}</th>
                    <th scope="col">{t.readTokens.colCreated}</th>
                    <th scope="col">{t.readTokens.colCreatedBy}</th>
                    <th scope="col">{t.readTokens.colExpires}</th>
                    <th scope="col">{t.readTokens.colLastUsed}</th>
                    <th scope="col">{t.readTokens.colState}</th>
                    <th scope="col">
                      <span className="visually-hidden">{t.readTokens.revoke}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.data.map((token) => {
                    const state = readTokenState(token);
                    return (
                      <tr key={token.id} className={state === 'active' ? undefined : 'row--muted'}>
                        <th scope="row">{token.name}</th>
                        <td>
                          <RelativeTime iso={token.createdAt} />
                        </td>
                        <td>{token.createdBy}</td>
                        <td>{fmt.dateTime(token.expiresAt)}</td>
                        <td>
                          {token.lastUsedAt ? (
                            <RelativeTime iso={token.lastUsedAt} />
                          ) : (
                            <span className="muted">{t.readTokens.never}</span>
                          )}
                        </td>
                        <td>
                          <ToneBadge tone={STATE_TONE[state]} size="sm">
                            {t.readTokens.state[state]}
                          </ToneBadge>
                        </td>
                        <td className="cell-actions">
                          {state !== 'revoked' && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setRevoking(token)}
                              aria-label={t.readTokens.revokeLabel(token.name)}
                            >
                              {t.readTokens.revoke}
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Section>
      )}
      <Dialog open={creating} onClose={() => setCreating(false)} title={t.readTokens.newTitle}>
        <NewToken
          slug={slug}
          onCancel={() => setCreating(false)}
          onCreated={(token) => {
            setCreating(false);
            setShown(token);
          }}
        />
      </Dialog>
      <Dialog
        open={!!shown}
        onClose={() => setShown(null)}
        title={t.readTokens.shownTitle}
        size="lg"
        footer={
          <Button variant="primary" onClick={() => setShown(null)}>
            {t.readTokens.done}
          </Button>
        }
      >
        {shown && (
          <div className="stack">
            <Notice tone="attention" icon="key">
              {t.readTokens.shownOnce} {t.readTokens.expiresOn(fmt.dateTime(shown.expiresAt))}
            </Notice>
            <CopyField value={shown.token} label={t.readTokens.tokenLabel} secret />
            <p className="field__hint">{t.readTokens.shownUse}</p>
          </div>
        )}
      </Dialog>
      <ConfirmDialog
        open={!!revoking}
        onClose={() => setRevoking(null)}
        onConfirm={() => revoking && revoke.mutate(revoking)}
        title={t.readTokens.revokeTitle}
        confirmLabel={t.readTokens.revoke}
        busy={revoke.isPending}
      >
        <p>{revoking && t.readTokens.revokeConfirm(revoking.name)}</p>
      </ConfirmDialog>
    </div>
  );
}
