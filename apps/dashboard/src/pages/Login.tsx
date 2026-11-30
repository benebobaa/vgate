import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import { API_BASE, isApiError } from '../api/client.ts';
import { api, keys } from '../api/endpoints.ts';
import { safeReturnTo, useAcceptMe } from '../auth.tsx';
import { Icon } from '../components/Icon.tsx';
import { Button, Field, Input, Notice, errorMessage } from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import { Brand, Preferences } from '../layout/AppShell.tsx';

export function AuthLayout({ title, lead, children }: { title: string; lead?: string; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="auth-page">
      <header className="auth-page__bar">
        <Brand />
        <Preferences compact />
      </header>
      <main className="auth-page__main" id="main">
        <div className="auth-card">
          <h1>{title}</h1>
          {lead && <p className="lead">{lead}</p>}
          {children}
        </div>
        <p className="auth-page__foot">{t.app.tagline}</p>
      </main>
    </div>
  );
}

export function Login() {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const accept = useAcceptMe();
  const returnTo = safeReturnTo(params.get('returnTo'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const oidc = useQuery({ queryKey: keys.oidc, queryFn: api.oidc, retry: false, staleTime: Infinity });
  const setup = useQuery({ queryKey: keys.setup, queryFn: api.setupState, retry: false });
  const login = useMutation({
    mutationFn: () => api.login({ email: email.trim(), password }),
    onSuccess: (me) => {
      accept(me);
      void navigate(returnTo, { replace: true });
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    login.mutate();
  };

  let failure: string | null = null;
  if (login.isError) {
    const error = login.error;
    if (isApiError(error) && error.status === 401) failure = t.auth.badCredentials;
    else if (isApiError(error) && error.status === 429) failure = t.auth.rateLimited;
    else failure = errorMessage(error, t);
  }

  // A server without any user yet: the first-run setup is the only way in.
  if (setup.data?.needed) return <Navigate to="/setup" replace />;

  return (
    <AuthLayout title={t.auth.signInTitle} lead={t.auth.signInLead}>
      {params.get('expired') && !login.isError && <Notice tone="info">{t.auth.sessionExpired}</Notice>}
      {failure && <Notice tone="failed">{failure}</Notice>}
      {oidc.data?.enabled && (
        <>
          <a
            className="btn btn--secondary btn--md btn--block"
            href={`${API_BASE}/auth/oidc/start?returnTo=${encodeURIComponent(returnTo)}`}
          >
            <Icon name="key" size={16} />
            {t.auth.sso(oidc.data.label || t.auth.ssoDefault)}
          </a>
          <p className="divider">
            <span>{t.auth.or}</span>
          </p>
        </>
      )}
      <form onSubmit={submit} className="stack" noValidate>
        <Field label={t.auth.email}>
          {(props) => (
            <Input
              {...props}
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoFocus
            />
          )}
        </Field>
        <Field label={t.auth.password}>
          {(props) => (
            <Input
              {...props}
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
        <Button
          type="submit"
          variant="primary"
          className="btn--block"
          busy={login.isPending}
          disabled={!email || !password}
        >
          {login.isPending ? t.auth.signingIn : t.auth.signIn}
        </Button>
      </form>
      {setup.isError && (
        // An older server cannot say whether it is set up: offer the way in, the server answers 409 if it is.
        <p className="auth-card__aside">
          {t.auth.firstRun} <Link to="/setup">{t.auth.firstRunLink}</Link>
        </p>
      )}
    </AuthLayout>
  );
}
