import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createBrowserRouter, Navigate, Outlet, RouterProvider, useLocation, useParams } from 'react-router';
import { isApiError } from './api/client.ts';
import { loginPath, RequireAuth } from './auth.tsx';
import { ToastProvider } from './components/Toast.tsx';
import { I18nProvider } from './i18n/index.tsx';
import { AppShell } from './layout/AppShell.tsx';
import { ThemeProvider } from './lib/theme.tsx';
import { Login } from './pages/Login.tsx';
import { NotFound } from './pages/NotFound.tsx';
import { Projects } from './pages/Projects.tsx';
import { Setup } from './pages/Setup.tsx';

/**
 * The links the server and the CLI build (notifications, the GitHub status's target_url, `vgate push` output) are
 * `/projects/<slug>/runs/<id>`: the same pages as `/p/<slug>/...`.
 */
function ProjectLinkRedirect() {
  const { slug = '', '*': rest = '' } = useParams();
  const { search, hash } = useLocation();
  return <Navigate to={`/p/${encodeURIComponent(slug)}${rest ? `/${rest}` : ''}${search}${hash}`} replace />;
}

function Signed() {
  return (
    <RequireAuth>
      {(me) => (
        <AppShell me={me}>
          <Outlet context={me} />
        </AppShell>
      )}
    </RequireAuth>
  );
}

/** Signed in, but no navigation around it: the page is laid out for paper. */
function SignedBare() {
  return <RequireAuth>{() => <Outlet />}</RequireAuth>;
}

const router = createBrowserRouter([
  { path: '/login', element: <Login /> },
  { path: '/setup', element: <Setup /> },
  {
    element: <SignedBare />,
    children: [
      {
        path: 'p/:slug/releases/:version/criteria/print',
        lazy: () =>
          import('./pages/criteria/ReleaseCriteriaPrint.tsx').then((m) => ({ Component: m.ReleaseCriteriaPrint })),
      },
      {
        path: 'p/:slug/changes/:changeId/receipt/print',
        lazy: () => import('./pages/trust/ReceiptPrint.tsx').then((m) => ({ Component: m.ReceiptPrint })),
      },
      {
        path: 'p/:slug/releases/:version/journeys/print',
        lazy: () =>
          import('./pages/journeys/ReleaseJourneysPrint.tsx').then((m) => ({ Component: m.ReleaseJourneysPrint })),
      },
    ],
  },
  {
    element: <Signed />,
    children: [
      { index: true, element: <Projects /> },
      {
        path: 'p/:slug',
        lazy: () => import('./pages/ProjectOverview.tsx').then((m) => ({ Component: m.ProjectOverview })),
      },
      {
        path: 'p/:slug/changes',
        lazy: () => import('./pages/Changes.tsx').then((m) => ({ Component: m.Changes })),
      },
      {
        path: 'p/:slug/changes/:changeId',
        lazy: () => import('./pages/ChangeDetailPage.tsx').then((m) => ({ Component: m.ChangeDetailPage })),
      },
      {
        path: 'p/:slug/incidents',
        lazy: () => import('./pages/Incidents.tsx').then((m) => ({ Component: m.Incidents })),
      },
      {
        path: 'p/:slug/criteria',
        lazy: () => import('./pages/criteria/Criteria.tsx').then((m) => ({ Component: m.Criteria })),
      },
      {
        path: 'p/:slug/journeys',
        lazy: () => import('./pages/journeys/Journeys.tsx').then((m) => ({ Component: m.Journeys })),
      },
      {
        path: 'p/:slug/agents',
        lazy: () => import('./pages/agents/Agents.tsx').then((m) => ({ Component: m.Agents })),
      },
      {
        path: 'p/:slug/agents/:jobId',
        lazy: () => import('./pages/agents/JobDetail.tsx').then((m) => ({ Component: m.JobDetail })),
      },
      {
        path: 'p/:slug/settings/agents',
        lazy: () => import('./pages/settings/AgentSettings.tsx').then((m) => ({ Component: m.AgentSettings })),
      },
      {
        path: 'p/:slug/settings/integrations',
        lazy: () => import('./pages/settings/Integrations.tsx').then((m) => ({ Component: m.Integrations })),
      },
      {
        path: 'p/:slug/releases',
        lazy: () => import('./pages/releases/Releases.tsx').then((m) => ({ Component: m.Releases })),
      },
      {
        path: 'p/:slug/releases/:version',
        lazy: () => import('./pages/releases/ReleaseDetail.tsx').then((m) => ({ Component: m.ReleaseDetail })),
      },
      {
        path: 'p/:slug/settings/stages',
        lazy: () => import('./pages/settings/Stages.tsx').then((m) => ({ Component: m.Stages })),
      },
      {
        path: 'p/:slug/settings/ci',
        lazy: () => import('./pages/settings/CiIdentities.tsx').then((m) => ({ Component: m.CiIdentities })),
      },
      {
        path: 'p/:slug/settings/tokens',
        lazy: () => import('./pages/settings/ReadTokens.tsx').then((m) => ({ Component: m.ReadTokens })),
      },
      { path: 'p/:slug/runs', lazy: () => import('./pages/RunsList.tsx').then((m) => ({ Component: m.RunsList })) },
      {
        path: 'p/:slug/runs/:runId',
        lazy: () => import('./pages/run/RunDetailPage.tsx').then((m) => ({ Component: m.RunDetailPage })),
      },
      {
        path: 'p/:slug/upload',
        lazy: () => import('./pages/ManualUpload.tsx').then((m) => ({ Component: m.ManualUpload })),
      },
      {
        path: 'p/:slug/settings/members',
        lazy: () => import('./pages/settings/Members.tsx').then((m) => ({ Component: m.Members })),
      },
      {
        path: 'p/:slug/settings/runners',
        lazy: () => import('./pages/settings/Runners.tsx').then((m) => ({ Component: m.Runners })),
      },
      {
        path: 'p/:slug/settings/notifications',
        lazy: () => import('./pages/settings/Notifications.tsx').then((m) => ({ Component: m.Notifications })),
      },
      {
        path: 'p/:slug/settings/audit',
        lazy: () => import('./pages/settings/AuditLog.tsx').then((m) => ({ Component: m.AuditLog })),
      },
      {
        path: 'admin/users',
        lazy: () => import('./pages/admin/AdminUsers.tsx').then((m) => ({ Component: m.AdminUsers })),
      },
      {
        path: 'admin/audit',
        lazy: () => import('./pages/admin/AdminAudit.tsx').then((m) => ({ Component: m.AdminAudit })),
      },
      { path: 'account', lazy: () => import('./pages/Account.tsx').then((m) => ({ Component: m.Account })) },
      { path: 'projects/:slug/*', element: <ProjectLinkRedirect /> },
      { path: '*', element: <NotFound /> },
    ],
  },
]);

/** A 401 anywhere means the session ended: back to sign-in, then back here. */
function onAuthError(error: unknown) {
  if (!isApiError(error) || error.status !== 401) return;
  const { pathname, search } = window.location;
  if (pathname.startsWith('/login') || pathname.startsWith('/setup')) return;
  void router.navigate(`${loginPath(pathname + search)}&expired=1`, { replace: true });
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: onAuthError }),
  mutationCache: new MutationCache({ onError: onAuthError }),
  defaultOptions: {
    queries: {
      retry: (count, error) => !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 2,
      refetchOnWindowFocus: false,
    },
  },
});

export function App() {
  return (
    <ThemeProvider>
      <I18nProvider>
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <RouterProvider router={router} />
          </ToastProvider>
        </QueryClientProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}
