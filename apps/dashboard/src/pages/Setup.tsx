import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { isApiError } from '../api/client.ts';
import { api, keys } from '../api/endpoints.ts';
import { useAcceptMe } from '../auth.tsx';
import { Button, Field, Input, Notice, errorMessage } from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import { AuthLayout } from './Login.tsx';

export function Setup() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const accept = useAcceptMe();
  const client = useQueryClient();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [touched, setTouched] = useState(false);
  const setup = useMutation({
    mutationFn: () => api.setup({ name: name.trim(), email: email.trim(), password }),
    onSuccess: (me) => {
      accept(me);
      client.setQueryData(keys.setup, { needed: false });
      void navigate('/', { replace: true });
    },
  });
  const state = useQuery({ queryKey: keys.setup, queryFn: api.setupState, retry: false });
  const tooShort = password.length > 0 && password.length < 12;
  const conflict =
    state.data?.needed === false || (setup.isError && isApiError(setup.error) && setup.error.status === 409);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!name.trim() || !email.trim() || password.length < 12) return;
    setup.mutate();
  };

  return (
    <AuthLayout title={t.auth.setupTitle} lead={t.auth.setupLead}>
      {conflict ? (
        <div className="stack">
          <Notice tone="info">{t.auth.alreadySetUp}</Notice>
          <Link className="btn btn--primary btn--md btn--block" to="/login">
            {t.auth.goToSignIn}
          </Link>
        </div>
      ) : (
        <form onSubmit={submit} className="stack" noValidate>
          {setup.isError && <Notice tone="failed">{errorMessage(setup.error, t)}</Notice>}
          <Field label={t.auth.name} error={touched && !name.trim() ? t.upload.required : null}>
            {(props) => (
              <Input {...props} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            )}
          </Field>
          <Field label={t.auth.email} error={touched && !email.trim() ? t.upload.required : null}>
            {(props) => (
              <Input
                {...props}
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            )}
          </Field>
          <Field
            label={t.auth.password}
            hint={t.auth.passwordHint}
            error={(touched || tooShort) && password.length < 12 ? t.auth.passwordTooShort : null}
          >
            {(props) => (
              <Input
                {...props}
                type="password"
                autoComplete="new-password"
                minLength={12}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
          <Button type="submit" variant="primary" className="btn--block" busy={setup.isPending}>
            {setup.isPending ? t.auth.creating : t.auth.createAdmin}
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}
