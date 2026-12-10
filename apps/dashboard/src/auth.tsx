/** The signed-in person: `GET /auth/me` through react-query, the CSRF token, and role checks. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { Navigate, useLocation, useOutletContext, useParams } from 'react-router';
import { isApiError, setCsrfToken } from './api/client.ts';
import { api, keys } from './api/endpoints.ts';
import type { Locale, Me, Project, ProjectRole } from './api/types.ts';
import { useI18n } from './i18n/index.tsx';
import { ChoosePassword } from './pages/ChoosePassword.tsx';

export function useMe() {
  const { adoptUserLocale } = useI18n();
  const query = useQuery({
    queryKey: keys.me,
    queryFn: async () => {
      const me = await api.me();
      setCsrfToken(me.csrfToken);
      return me;
    },
    retry: (count, error) => !(isApiError(error) && (error.status === 401 || error.status === 403)) && count < 2,
    staleTime: 60_000,
  });
  const locale = query.data?.user.locale;
  useEffect(() => {
    if (query.data) adoptUserLocale(locale);
  }, [query.data, locale, adoptUserLocale]);
  return query;
}

/**
 * Switch the language: at once on this device, and for a signed-in person also on their account
 * (`PATCH /auth/profile`), so it follows them after a reload and to other devices.
 */
export function useSetLocale() {
  const { setLocale } = useI18n();
  const client = useQueryClient();
  return (locale: Locale) => {
    setLocale(locale);
    const me = client.getQueryData<Me>(keys.me);
    if (!me || me.user.locale === locale) return;
    void api
      .updateProfile({ locale })
      .then((next) => {
        setCsrfToken(next.csrfToken);
        client.setQueryData(keys.me, next);
      })
      .catch(() => undefined);
  };
}

/** After login or setup: the answer is the same `Me`; store it so the app does not ask again. */
export function useAcceptMe() {
  const client = useQueryClient();
  return (me: Me) => {
    setCsrfToken(me.csrfToken);
    client.setQueryData(keys.me, me);
  };
}

/**
 * A safe in-app path to return to after sign-in, by the server's own rule (apps/server/src/oidc.ts safeReturnTo): a
 * single leading `/`, no `//` or `/\\`, no backslash or control character anywhere, at most 1000 characters. The sign-in
 * and setup pages themselves are never a destination.
 */
export function safeReturnTo(value: string | null | undefined): string {
  if (!value || value.length > 1000) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return '/';
  if (/^\/(login|setup)(\/|\?|#|$)/.test(value)) return '/';
  return value;
}

export function loginPath(returnTo: string): string {
  return `/login?returnTo=${encodeURIComponent(returnTo)}`;
}

export function RequireAuth({ children }: { children: (me: Me) => React.ReactNode }) {
  const me = useMe();
  const location = useLocation();
  if (me.isPending) return <div className="boot" aria-busy="true" />;
  if (me.isError) {
    if (isApiError(me.error) && me.error.status === 401)
      return <Navigate to={loginPath(location.pathname + location.search)} replace />;
    return <BootError error={me.error} retry={() => void me.refetch()} />;
  }
  // An account an admin created with a temporary password: the server answers 403 to everything else until the
  // person chooses their own, so that comes first.
  if (mustChangePassword(me.data)) return <ChoosePassword />;
  return <>{children(me.data)}</>;
}

/** Whether the server requires the person to replace an admin-set password first. */
export function mustChangePassword(me: Me): boolean {
  return me.user.mustChangePassword;
}

function BootError({ error, retry }: { error: unknown; retry: () => void }) {
  const { t } = useI18n();
  return (
    <main className="auth-page">
      <div className="auth-card" role="alert">
        <h1>{t.app.errorTitle}</h1>
        <p className="lead">
          {isApiError(error) && error.status === 0 ? t.app.networkError : String((error as Error).message)}
        </p>
        <button type="button" className="btn btn--primary btn--md" onClick={retry}>
          {t.app.retry}
        </button>
      </div>
    </main>
  );
}

export function projectRole(me: Me, slug: string, project?: Project): ProjectRole | null {
  if (project?.myRole) return project.myRole;
  return me.memberships.find((m) => m.project === slug)?.role ?? null;
}

export function isInstanceAdmin(me: Me): boolean {
  return me.user.role === 'admin';
}

export const can = {
  signOff: (role: ProjectRole | null) => role === 'stakeholder' || role === 'qa_lead' || role === 'admin',
  upload: (role: ProjectRole | null) => role === 'engineer' || role === 'qa_lead' || role === 'admin',
  manageRunners: (role: ProjectRole | null) => role === 'admin' || role === 'qa_lead',
  manageMembers: (role: ProjectRole | null) => role === 'admin',
  manageNotifications: (role: ProjectRole | null) => role === 'admin',
  readAudit: (role: ProjectRole | null) => role === 'admin' || role === 'qa_lead' || role === 'auditor',
  /** Queue and cancel agent jobs (docs/agents.md). */
  runAgents: (role: ProjectRole | null) => role === 'engineer' || role === 'qa_lead' || role === 'admin',
  /** The stop switch: stop or resume all agent work. */
  stopAgents: (role: ProjectRole | null) => role === 'qa_lead' || role === 'admin',
  /** The agent policy: enabled, daily cap, default budgets, automatic jobs. */
  manageAgentPolicy: (role: ProjectRole | null) => role === 'admin',
  /** The stage ladder, CI identities and read tokens (docs/stages.md): project admins. */
  manageStages: (role: ProjectRole | null) => role === 'admin',
  manageCi: (role: ProjectRole | null) => role === 'admin',
  manageReadTokens: (role: ProjectRole | null) => role === 'admin',
  /** Record a release's promotion by hand: a QA lead or an admin. */
  promoteReleases: (role: ProjectRole | null) => role === 'qa_lead' || role === 'admin',
};

/** The signed-in person inside the app shell (the router passes `Me` down as outlet context). */
export function useSignedIn(): Me {
  return useOutletContext<Me>();
}

/** The project in the URL and the caller's role in it; `manage` also lets an instance admin manage it. */
export function useProjectContext() {
  const me = useSignedIn();
  const { slug = '' } = useParams();
  const project = useQuery({ queryKey: keys.project(slug), queryFn: () => api.project(slug), enabled: !!slug });
  const role = projectRole(me, slug, project.data);
  const manage: ProjectRole | null = role ?? (isInstanceAdmin(me) ? 'admin' : null);
  return { me, slug, project, role, manage };
}
