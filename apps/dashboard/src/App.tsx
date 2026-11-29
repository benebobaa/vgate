import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createBrowserRouter, Outlet, RouterProvider } from 'react-router';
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

const router = createBrowserRouter([
  { path: '/login', element: <Login /> },
  { path: '/setup', element: <Setup /> },
  {
    element: <Signed />,
    children: [
      { index: true, element: <Projects /> },
      {
        path: 'p/:slug',
        lazy: () => import('./pages/ProjectOverview.tsx').then((m) => ({ Component: m.ProjectOverview })),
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
