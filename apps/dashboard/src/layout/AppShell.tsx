/** The frame around every signed-in page: sidebar (a drawer on phones), skip link, and the content sheet. */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, useMatch, useNavigate } from 'react-router';
import { api, keys } from '../api/endpoints.ts';
import type { Me } from '../api/types.ts';
import { can, isInstanceAdmin, projectRole, useSetLocale } from '../auth.tsx';
import { Icon, type IconKey } from '../components/Icon.tsx';
import { useI18n } from '../i18n/index.tsx';
import { LOCALES } from '../i18n/locale.ts';
import { useTheme, type ThemeChoice } from '../lib/theme.tsx';
import { useSignOut } from './useSignOut.ts';

function Item({ to, icon, children, end }: { to: string; icon: IconKey; children: ReactNode; end?: boolean }) {
  return (
    <li>
      <NavLink to={to} end={end} className={({ isActive }) => `nav__link${isActive ? ' nav__link--active' : ''}`}>
        <Icon name={icon} size={16} />
        <span>{children}</span>
      </NavLink>
    </li>
  );
}

export function Brand() {
  return (
    <span className="brand">
      <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" className="brand__mark">
        <path
          d="M12 2.2l2.3 1.7 2.8-.2 1 2.7 2.5 1.3-.6 2.8 1.2 2.6-2 1.9-.4 2.8-2.8.7-1.7 2.3-2.6-1.1-2.6 1.1-1.7-2.3-2.8-.7-.4-2.8-2-1.9 1.2-2.6-.6-2.8 2.5-1.3 1-2.7 2.8.2L12 2.2z"
          fill="var(--accent)"
        />
        <path
          d="M8.4 12.3l2.4 2.4 4.8-5"
          fill="none"
          stroke="var(--surface)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <span className="brand__word">vgate</span>
    </span>
  );
}

export function Preferences({ compact }: { compact?: boolean }) {
  const { t, locale } = useI18n();
  const setLocale = useSetLocale();
  const { theme, setTheme } = useTheme();
  const order: ThemeChoice[] = ['system', 'light', 'dark'];
  const icon: Record<ThemeChoice, IconKey> = { system: 'monitor', light: 'sun', dark: 'moon' };
  const label: Record<ThemeChoice, string> = {
    system: t.prefs.themeSystem,
    light: t.prefs.themeLight,
    dark: t.prefs.themeDark,
  };
  return (
    <div className={`prefs${compact ? ' prefs--compact' : ''}`}>
      <div className="segmented" role="group" aria-label={t.prefs.language}>
        {LOCALES.map((l) => (
          <button
            key={l}
            type="button"
            aria-pressed={locale === l}
            onClick={() => setLocale(l)}
            lang={l}
            className="segmented__btn"
          >
            {l.toUpperCase()}
          </button>
        ))}
      </div>
      <div className="segmented" role="group" aria-label={t.prefs.theme}>
        {order.map((choice) => (
          <button
            key={choice}
            type="button"
            aria-pressed={theme === choice}
            onClick={() => setTheme(choice)}
            className="segmented__btn"
            title={label[choice]}
            aria-label={label[choice]}
          >
            <Icon name={icon[choice]} size={15} />
          </button>
        ))}
      </div>
    </div>
  );
}

function Sidebar({ me, onNavigate }: { me: Me; onNavigate?: () => void }) {
  const { t } = useI18n();
  const slug = useMatch('/p/:slug/*')?.params.slug;
  const navigate = useNavigate();
  const signOut = useSignOut();
  const projects = useQuery({ queryKey: keys.projects, queryFn: api.projects, staleTime: 60_000 });
  const current = projects.data?.items.find((p) => p.slug === slug);
  const role = slug ? projectRole(me, slug, current) : null;
  const admin = isInstanceAdmin(me);
  const manage = role ?? (admin ? 'admin' : null);

  return (
    <div className="sidebar__inner" onClick={(e) => (e.target as HTMLElement).closest('a') && onNavigate?.()}>
      <div className="sidebar__top">
        <NavLink to="/" className="sidebar__brand" aria-label={`vgate — ${t.nav.projects}`}>
          <Brand />
        </NavLink>
      </div>
      {projects.data && projects.data.items.length > 0 && (
        <div className="sidebar__project">
          <label htmlFor="project-switch" className="visually-hidden">
            {t.nav.switchProject}
          </label>
          <span className="select select--sidebar">
            <select
              id="project-switch"
              className="select__control"
              value={slug ?? ''}
              onChange={(event) => {
                onNavigate?.();
                void navigate(event.target.value ? `/p/${event.target.value}` : '/');
              }}
            >
              {!slug && <option value="">{t.nav.switchProject}</option>}
              {projects.data.items.map((p) => (
                <option key={p.slug} value={p.slug}>
                  {p.name}
                </option>
              ))}
            </select>
            <Icon name="chevronDown" size={14} />
          </span>
        </div>
      )}
      <nav aria-label={t.nav.main} className="nav">
        {slug ? (
          <>
            <ul>
              <Item to={`/p/${slug}`} icon="chart" end>
                {t.nav.overview}
              </Item>
              <Item to={`/p/${slug}/changes`} icon="pr">
                {t.nav.changes}
              </Item>
              <Item to={`/p/${slug}/releases`} icon="layers">
                {t.nav.releases}
              </Item>
              <Item to={`/p/${slug}/criteria`} icon="check">
                {t.nav.criteria}
              </Item>
              <Item to={`/p/${slug}/journeys`} icon="branch">
                {t.nav.journeys}
              </Item>
              <Item to={`/p/${slug}/runs`} icon="list">
                {t.nav.runs}
              </Item>
              <Item to={`/p/${slug}/incidents`} icon="alert">
                {t.nav.incidents}
              </Item>
              <Item to={`/p/${slug}/agents`} icon="agent">
                {t.nav.agents}
              </Item>
              {can.upload(role) && (
                <Item to={`/p/${slug}/upload`} icon="upload">
                  {t.nav.upload}
                </Item>
              )}
            </ul>
            {(can.manageMembers(manage) || can.manageRunners(manage) || can.readAudit(manage)) && (
              <>
                <p className="nav__group">{t.nav.settings}</p>
                <ul>
                  <Item to={`/p/${slug}/settings/members`} icon="users">
                    {t.nav.members}
                  </Item>
                  {can.manageRunners(manage) && (
                    <Item to={`/p/${slug}/settings/runners`} icon="server">
                      {t.nav.runners}
                    </Item>
                  )}
                  {can.stopAgents(manage) && (
                    <Item to={`/p/${slug}/settings/agents`} icon="stop">
                      {t.nav.agentSettings}
                    </Item>
                  )}
                  {can.manageRunners(manage) && (
                    <Item to={`/p/${slug}/settings/integrations`} icon="external">
                      {t.nav.integrations}
                    </Item>
                  )}
                  {can.manageStages(role) && (
                    <Item to={`/p/${slug}/settings/stages`} icon="layers">
                      {t.nav.stages}
                    </Item>
                  )}
                  {can.manageCi(manage) && (
                    <Item to={`/p/${slug}/settings/ci`} icon="terminal">
                      {t.nav.ciIdentities}
                    </Item>
                  )}
                  {can.manageReadTokens(manage) && (
                    <Item to={`/p/${slug}/settings/tokens`} icon="key">
                      {t.nav.readTokens}
                    </Item>
                  )}
                  {can.manageNotifications(manage) && (
                    <Item to={`/p/${slug}/settings/notifications`} icon="bell">
                      {t.nav.notifications}
                    </Item>
                  )}
                  {can.readAudit(manage) && (
                    <Item to={`/p/${slug}/settings/audit`} icon="log">
                      {t.nav.audit}
                    </Item>
                  )}
                </ul>
              </>
            )}
          </>
        ) : (
          <ul>
            <Item to="/" icon="grid" end>
              {t.nav.projects}
            </Item>
          </ul>
        )}
        {admin && (
          <>
            <p className="nav__group">{t.nav.admin}</p>
            <ul>
              <Item to="/admin/users" icon="users">
                {t.nav.users}
              </Item>
              <Item to="/admin/audit" icon="lock">
                {t.nav.auditVerify}
              </Item>
            </ul>
          </>
        )}
      </nav>
      <div className="sidebar__foot">
        <Preferences compact />
        <div className="sidebar__me">
          <NavLink to="/account" className={({ isActive }) => `me${isActive ? ' me--active' : ''}`}>
            <span className="me__avatar" aria-hidden="true">
              {initials(me.user.name)}
            </span>
            <span className="me__text">
              <span className="me__name">{me.user.name}</span>
              <span className="me__email">{me.user.email}</span>
            </span>
          </NavLink>
          <button type="button" className="icon-btn" onClick={signOut} aria-label={t.nav.signOut} title={t.nav.signOut}>
            <Icon name="logout" size={17} />
          </button>
        </div>
      </div>
    </div>
  );
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : '')).toUpperCase();
}

export function AppShell({ me, children }: { me: Me; children: ReactNode }) {
  const { t } = useI18n();
  const [drawer, setDrawer] = useState(false);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setDrawer(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer]);

  return (
    <div className="shell">
      <a href="#main" className="skip-link">
        {t.app.skip}
      </a>
      <header className="topbar">
        <button
          type="button"
          className="icon-btn"
          aria-label={t.nav.menu}
          aria-expanded={drawer}
          aria-controls="sidebar"
          onClick={() => setDrawer(true)}
        >
          <Icon name="menu" size={20} />
        </button>
        <NavLink to="/" aria-label={`vgate — ${t.nav.projects}`}>
          <Brand />
        </NavLink>
        <span className="topbar__spacer" />
      </header>
      <aside id="sidebar" className={`sidebar${drawer ? ' sidebar--open' : ''}`} aria-label={t.nav.main}>
        <Sidebar me={me} onNavigate={() => setDrawer(false)} />
      </aside>
      {drawer && <div className="scrim" onClick={() => setDrawer(false)} aria-hidden="true" />}
      <main id="main" className="main" tabIndex={-1}>
        <div className="sheet">{children}</div>
      </main>
    </div>
  );
}
