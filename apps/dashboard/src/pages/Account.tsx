import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { isApiError, setCsrfToken } from '../api/client.ts';
import { api, keys } from '../api/endpoints.ts';
import { useSignedIn } from '../auth.tsx';
import { useToast } from '../components/Toast.tsx';
import { Button, Field, Input, Notice, PageHeader, Section, errorMessage } from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import { Preferences, initials } from '../layout/AppShell.tsx';
import { useSignOut } from '../layout/useSignOut.ts';

function ProfileName({ name }: { name: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const client = useQueryClient();
  const [value, setValue] = useState(name);
  const save = useMutation({
    mutationFn: () => api.updateProfile({ name: value.trim() }),
    onSuccess: (me) => {
      setCsrfToken(me.csrfToken);
      client.setQueryData(keys.me, me);
      toast(t.account.nameSaved);
    },
  });
  return (
    <form
      className="inline-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim() && value.trim() !== name) save.mutate();
      }}
    >
      <Field label={t.auth.name} className="grow" error={save.isError ? errorMessage(save.error, t) : null}>
        {(props) => (
          <Input
            {...props}
            value={value}
            maxLength={200}
            autoComplete="name"
            onChange={(e) => setValue(e.target.value)}
          />
        )}
      </Field>
      <Button type="submit" busy={save.isPending} disabled={!value.trim() || value.trim() === name}>
        {t.app.save}
      </Button>
    </form>
  );
}

export function Account() {
  const { t } = useI18n();
  const me = useSignedIn();
  const toast = useToast();
  const signOut = useSignOut();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [touched, setTouched] = useState(false);
  const change = useMutation({
    mutationFn: () => api.changePassword({ currentPassword: current, newPassword: next }),
    onSuccess: () => {
      toast(t.account.changed);
      setCurrent('');
      setNext('');
      setRepeat('');
      setTouched(false);
    },
  });
  const errors = {
    next: next.length < 12 ? t.auth.passwordTooShort : null,
    repeat: repeat !== next ? t.account.mismatch : null,
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!current || errors.next || errors.repeat) return;
    change.mutate();
  };
  return (
    <div className="page page--narrow">
      <PageHeader title={t.account.title} />
      <Section title={t.account.profile}>
        <div className="found">
          <span className="me__avatar me__avatar--lg" aria-hidden="true">
            {initials(me.user.name)}
          </span>
          <div className="found__text">
            <p className="found__name">{me.user.name}</p>
            <p className="muted">{me.user.email}</p>
            <p className="muted">{me.user.role === 'admin' ? t.roles.instanceAdmin : t.roles.member}</p>
          </div>
        </div>
        <ProfileName name={me.user.name} />
      </Section>
      <Section title={t.account.preferences}>
        <div className="prefs-row">
          <Preferences />
        </div>
      </Section>
      <Section title={t.account.password}>
        {me.user.hasPassword ? (
          <form className="stack form-narrow" onSubmit={submit} noValidate>
            {change.isError && (
              <Notice tone="failed">
                {isApiError(change.error) && change.error.status === 401
                  ? t.account.wrongPassword
                  : errorMessage(change.error, t)}
              </Notice>
            )}
            <Field label={t.account.currentPassword} error={touched && !current ? t.upload.required : null}>
              {(props) => (
                <Input
                  {...props}
                  type="password"
                  autoComplete="current-password"
                  value={current}
                  onChange={(e) => setCurrent(e.target.value)}
                />
              )}
            </Field>
            <Field label={t.account.newPassword} hint={t.auth.passwordHint} error={touched ? errors.next : null}>
              {(props) => (
                <Input
                  {...props}
                  type="password"
                  autoComplete="new-password"
                  value={next}
                  onChange={(e) => setNext(e.target.value)}
                />
              )}
            </Field>
            <Field label={t.account.confirmPassword} error={touched ? errors.repeat : null}>
              {(props) => (
                <Input
                  {...props}
                  type="password"
                  autoComplete="new-password"
                  value={repeat}
                  onChange={(e) => setRepeat(e.target.value)}
                />
              )}
            </Field>
            <div>
              <Button type="submit" variant="primary" busy={change.isPending}>
                {t.account.change}
              </Button>
            </div>
          </form>
        ) : (
          <p className="muted">{t.account.ssoOnly}</p>
        )}
      </Section>
      <Section title={t.nav.signOut} lead={t.account.signOutLead}>
        <Button icon="logout" onClick={signOut}>
          {t.nav.signOut}
        </Button>
      </Section>
    </div>
  );
}
