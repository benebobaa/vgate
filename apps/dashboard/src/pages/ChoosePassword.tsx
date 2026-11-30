/** First sign-in with a password an admin set: the person chooses their own before anything else. */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { isApiError } from '../api/client.ts';
import { api, keys } from '../api/endpoints.ts';
import { Button, Field, Input, Notice, errorMessage } from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import { useSignOut } from '../layout/useSignOut.ts';
import { AuthLayout } from './Login.tsx';

export function ChoosePassword() {
  const { t } = useI18n();
  const client = useQueryClient();
  const signOut = useSignOut();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [touched, setTouched] = useState(false);
  const change = useMutation({
    mutationFn: () => api.changePassword({ currentPassword: current, newPassword: next }),
    onSuccess: () => void client.invalidateQueries({ queryKey: keys.me }),
  });
  const errors = {
    current: !current ? t.upload.required : null,
    next: next.length < 12 ? t.auth.passwordTooShort : next === current ? t.auth.samePassword : null,
    repeat: repeat !== next ? t.account.mismatch : null,
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (errors.current || errors.next || errors.repeat) return;
    change.mutate();
  };
  return (
    <AuthLayout title={t.auth.choosePasswordTitle} lead={t.auth.choosePasswordLead}>
      <form className="stack" onSubmit={submit} noValidate>
        {change.isError && (
          <Notice tone="failed">
            {isApiError(change.error) && change.error.status === 401
              ? t.account.wrongPassword
              : errorMessage(change.error, t)}
          </Notice>
        )}
        <Field label={t.auth.temporaryPassword} error={touched ? errors.current : null}>
          {(props) => (
            <Input
              {...props}
              type="password"
              autoComplete="current-password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              autoFocus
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
        <Button type="submit" variant="primary" className="btn--block" busy={change.isPending}>
          {t.auth.choosePasswordSubmit}
        </Button>
        <Button variant="ghost" className="btn--block" onClick={signOut}>
          {t.nav.signOut}
        </Button>
      </form>
    </AuthLayout>
  );
}
