/**
 * Project settings → Integrations → GitHub: vgate sets the commit status `vgate/sign-off`, so a required check makes
 * the approval in vgate what lets a pull request merge. The token is write-only from here: never shown again.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { isApiError } from '../../api/client.ts';
import { api, keys } from '../../api/endpoints.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { ToneBadge } from '../../components/Badges.tsx';
import { ConfirmDialog } from '../../components/Dialog.tsx';
import { useToast } from '../../components/Toast.tsx';
import {
  Button,
  ErrorState,
  Field,
  Input,
  Mono,
  Notice,
  PageHeader,
  RelativeTime,
  Section,
  Skeleton,
  errorMessage,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';

export const GITHUB_REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export function Integrations() {
  const { t } = useI18n();
  const { slug, manage } = useProjectContext();
  const client = useQueryClient();
  const toast = useToast();
  const visible = can.manageRunners(manage);
  const admin = can.manageMembers(manage);
  const github = useQuery({ queryKey: keys.github(slug), queryFn: () => api.github(slug), enabled: visible });
  const [repo, setRepo] = useState('');
  const [token, setToken] = useState('');
  const [touched, setTouched] = useState(false);
  const [removing, setRemoving] = useState(false);
  const save = useMutation({
    mutationFn: () => api.configureGithub(slug, { repo: repo.trim(), token }),
    onSuccess: (state) => {
      client.setQueryData(keys.github(slug), state);
      setToken('');
      setTouched(false);
      toast(t.integrations.saved);
    },
  });
  const remove = useMutation({
    mutationFn: () => api.removeGithub(slug),
    onSuccess: () => {
      setRemoving(false);
      setRepo('');
      void client.invalidateQueries({ queryKey: keys.github(slug) });
      toast(t.integrations.removed);
    },
    onError: (error) => {
      setRemoving(false);
      toast(errorMessage(error, t), 'failed');
    },
  });

  if (!visible)
    return (
      <div className="page">
        <PageHeader title={t.integrations.title} />
        <Notice tone="info">{t.integrations.notAllowed}</Notice>
      </div>
    );

  const state = github.data;
  const repoValue = repo || state?.repo || '';
  const errors = {
    repo: !GITHUB_REPO.test(repoValue.trim()) ? t.integrations.repoInvalid : null,
    token: token.length < 20 ? t.integrations.tokenShort : null,
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!repo && state?.repo) setRepo(state.repo);
    if (errors.repo || errors.token) return;
    save.mutate();
  };
  const noSecretKey = save.isError && isApiError(save.error) && save.error.status === 503;

  return (
    <div className="page page--narrow">
      <PageHeader title={t.integrations.title} />
      <Section title={t.integrations.githubTitle} lead={t.integrations.githubLead}>
        {github.isPending ? (
          <Skeleton lines={3} />
        ) : github.isError ? (
          <ErrorState error={github.error} onRetry={() => void github.refetch()} />
        ) : (
          <div className="stack">
            <div className="integration-status">
              {state?.configured ? (
                <ToneBadge tone="passed" size="md">
                  {t.integrations.connected(state.repo ?? '')}
                </ToneBadge>
              ) : (
                <ToneBadge tone="neutral" size="md">
                  {t.integrations.notConnected}
                </ToneBadge>
              )}
              <dl className="facts facts--inline">
                <div>
                  <dt>{t.integrations.statusContext}</dt>
                  <dd>
                    <Mono>{state?.statusContext ?? 'vgate/sign-off'}</Mono>
                  </dd>
                </div>
                {state?.configured && (
                  <div>
                    <dt>{t.integrations.lastDelivered}</dt>
                    <dd>
                      {state.lastDeliveredAt ? (
                        <RelativeTime iso={state.lastDeliveredAt} />
                      ) : (
                        <span className="muted">{t.integrations.never}</span>
                      )}
                    </dd>
                  </div>
                )}
              </dl>
              {state?.lastError && (
                <Notice tone="failed" title={t.integrations.lastError}>
                  <p className="integration-error">{state.lastError}</p>
                </Notice>
              )}
            </div>
            <div>
              <h3 className="sub-title">{t.integrations.setup}</h3>
              <ol className="steps steps--compact">
                <li>
                  <p>{t.integrations.step1}</p>
                </li>
                <li>
                  <p>{t.integrations.step2}</p>
                </li>
                <li>
                  <p>{t.integrations.step3}</p>
                </li>
              </ol>
            </div>
            {admin && (
              <form className="stack integration-form" onSubmit={submit} noValidate>
                {noSecretKey ? (
                  <Notice tone="attention">{t.integrations.noSecretKey}</Notice>
                ) : (
                  save.isError && <Notice tone="failed">{errorMessage(save.error, t)}</Notice>
                )}
                <Field label={t.integrations.repo} hint={t.integrations.repoHint} error={touched ? errors.repo : null}>
                  {(props) => (
                    <Input
                      {...props}
                      value={repoValue}
                      spellCheck={false}
                      autoComplete="off"
                      placeholder="toko-kopi/shop"
                      onChange={(e) => setRepo(e.target.value)}
                    />
                  )}
                </Field>
                <Field
                  label={t.integrations.token}
                  hint={t.integrations.tokenHint}
                  error={touched ? errors.token : null}
                >
                  {(props) => (
                    <Input
                      {...props}
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                    />
                  )}
                </Field>
                <div className="form-actions form-actions--start">
                  <Button type="submit" variant="primary" icon="key" busy={save.isPending}>
                    {state?.configured ? t.integrations.replace : t.integrations.connect}
                  </Button>
                  {state?.configured && (
                    <Button variant="ghost" icon="trash" onClick={() => setRemoving(true)}>
                      {t.integrations.disconnect}
                    </Button>
                  )}
                </div>
              </form>
            )}
          </div>
        )}
      </Section>
      <ConfirmDialog
        open={removing}
        onClose={() => setRemoving(false)}
        onConfirm={() => remove.mutate()}
        title={t.integrations.disconnect}
        confirmLabel={t.integrations.disconnect}
        busy={remove.isPending}
      >
        <p>{t.integrations.disconnectConfirm}</p>
      </ConfirmDialog>
    </div>
  );
}
