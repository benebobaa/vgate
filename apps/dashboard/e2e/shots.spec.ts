/**
 * Screenshots of the main screens for design review (not assertions): light and dark, desktop and phone.
 * Run with `bun run shots`; files go to SHOTS_DIR (default test-results/shots).
 */
import { AGENT_RUN_IDS, JOB_IDS, NOW, RUN_IDS } from './support/fixtures.ts';
import type { MockApi } from './support/mock-api.ts';
import { prefer, test } from './support/test.ts';

const DIR = process.env.SHOTS_DIR ?? 'test-results/shots';

const screens: Array<{
  temporary?: boolean;
  name: string;
  path: string;
  as?: string;
  wait?: string;
  fresh?: boolean;
  signedOut?: boolean;
  after?: string;
  /** A button to press before the picture (a dialog), by its accessible name. */
  click?: RegExp;
  setup?: (api: MockApi) => void;
}> = [
  { name: 'login', path: '/login', signedOut: true, wait: 'form' },
  { name: 'setup', path: '/setup', signedOut: true, fresh: true, wait: 'form' },
  { name: 'projects', path: '/', wait: '.project-list' },
  { name: 'overview', path: '/p/toko-kopi', wait: '.kpis--changes' },
  { name: 'runs', path: '/p/toko-kopi/runs', wait: '.run-list' },
  { name: 'changes', path: '/p/toko-kopi/changes', wait: '.change-list' },
  { name: 'change-detail', path: '/p/toko-kopi/changes/pr-318', wait: '.timeline' },
  { name: 'change-head', path: '/p/toko-kopi/changes/pr-330', as: 'dewi@tokokopi.example', wait: '.head-groups' },
  { name: 'incidents', path: '/p/toko-kopi/incidents', wait: '.incidents' },
  { name: 'integrations', path: '/p/toko-kopi/settings/integrations', wait: '.integration-status' },
  { name: 'runs-filtered', path: '/p/toko-kopi/runs?outcome=failed&origin=runner', wait: '.run-list' },
  { name: 'run-gate', path: `/p/toko-kopi/runs/${RUN_IDS.storefront}`, wait: '.doc' },
  { name: 'run-evidence', path: `/p/toko-kopi/runs/${RUN_IDS.storefront}?tab=evidence`, wait: '.shots' },
  { name: 'run-manual', path: `/p/toko-kopi/runs/${RUN_IDS.manual}`, wait: '.shots' },
  { name: 'run-decision', path: `/p/toko-kopi/runs/${RUN_IDS.decision}`, wait: '.doc' },
  { name: 'run-resources', path: `/p/toko-kopi/runs/${RUN_IDS.resources}`, wait: '.doc' },
  { name: 'run-mutation', path: `/p/toko-kopi/runs/${RUN_IDS.mutation}`, wait: '.doc' },
  { name: 'run-inconsistent', path: `/p/toko-kopi/runs/${RUN_IDS.inconsistent}`, wait: '.doc' },
  { name: 'upload', path: '/p/toko-kopi/upload', as: 'dewi@tokokopi.example', wait: '.dropzone' },
  { name: 'members', path: '/p/toko-kopi/settings/members', wait: '.people' },
  { name: 'runners', path: '/p/toko-kopi/settings/runners', wait: 'table' },
  { name: 'notifications', path: '/p/toko-kopi/settings/notifications', wait: '.rules' },
  { name: 'audit', path: '/p/toko-kopi/settings/audit', wait: '.audit' },
  { name: 'admin-users', path: '/admin/users', wait: '.people' },
  { name: 'admin-audit', path: '/admin/audit', wait: '.copy' },
  { name: 'choose-password', path: '/', as: 'agus@tokokopi.example', temporary: true, wait: 'form' },
  { name: 'run-documents', path: `/p/toko-kopi/runs/${RUN_IDS.decision}?tab=documents`, wait: '.doc' },
  { name: 'account', path: '/account', wait: 'form' },
  { name: 'agents', path: '/p/toko-kopi/agents', wait: '.job-list' },
  { name: 'agents-empty', path: '/p/toko-kopi/agents', wait: '.empty', setup: (api) => void (api.jobs = []) },
  { name: 'job-running', path: `/p/toko-kopi/agents/${JOB_IDS.running330}`, wait: '.job-head' },
  { name: 'job-queued', path: `/p/toko-kopi/agents/${JOB_IDS.queuedBulk}`, wait: '.untrusted' },
  { name: 'job-verified', path: `/p/toko-kopi/agents/${JOB_IDS.verified318}`, wait: '.job-run' },
  {
    name: 'job-unsandboxed',
    path: `/p/toko-kopi/agents/${JOB_IDS.verified318}`,
    wait: '.badge--unsandboxed',
    setup: (api) => {
      const job = api.jobs.find((j) => j.id === JOB_IDS.verified318);
      if (job?.runner) job.runner = { ...job.runner, sandbox: 'unsafe-worktree' };
    },
  },
  { name: 'job-failed', path: `/p/toko-kopi/agents/${JOB_IDS.budget321}`, wait: '.job-head' },
  { name: 'agents-new', path: '/p/toko-kopi/agents', wait: '.job-list', click: /^(New job|Pekerjaan baru)$/ },
  {
    name: 'change-verify',
    path: '/p/toko-kopi/changes/pr-330',
    wait: '.timeline',
    click: /^(Verify this pull request with an agent|Verifikasi pull request ini dengan agen)$/,
  },
  {
    name: 'incident-reproduce',
    path: '/p/toko-kopi/incidents',
    wait: '.incidents',
    click: /^(Reproduce with an agent|Reproduksi dengan agen) Bulk/,
  },
  { name: 'agent-settings', path: '/p/toko-kopi/settings/agents', wait: '.stop-switch' },
  {
    name: 'agent-settings-stopped',
    path: '/p/toko-kopi/settings/agents',
    wait: '.stop-switch--stopped',
    setup: (api) => {
      if (api.agentPolicy)
        Object.assign(api.agentPolicy, {
          stopped: true,
          stoppedBy: 'Dewi Lestari',
          stoppedReason: 'An agent pushed 40 runs in ten minutes; looking into it.',
        });
    },
  },
  {
    name: 'agents-stopped',
    path: '/p/toko-kopi/agents',
    wait: '.stop-banner',
    setup: (api) => {
      if (api.agentPolicy)
        Object.assign(api.agentPolicy, { stopped: true, stoppedBy: 'Dewi Lestari', stoppedReason: 'Runaway spend.' });
    },
  },
  { name: 'run-verification', path: `/p/toko-kopi/runs/${AGENT_RUN_IDS.verification}`, wait: '.verification-table' },
  { name: 'run-reproduction', path: `/p/toko-kopi/runs/${AGENT_RUN_IDS.reproduction}`, wait: '.doc' },
];

const variants = [
  { tag: 'desktop-light', theme: 'light' as const, viewport: { width: 1440, height: 900 }, mobile: false },
  { tag: 'desktop-dark', theme: 'dark' as const, viewport: { width: 1440, height: 900 }, mobile: false },
  { tag: 'phone-light', theme: 'light' as const, viewport: { width: 390, height: 844 }, mobile: true },
  { tag: 'phone-dark', theme: 'dark' as const, viewport: { width: 390, height: 844 }, mobile: true },
];

const only = process.env.SHOTS_ONLY?.split(',');

for (const v of variants) {
  for (const s of screens) {
    if (only && !only.includes(s.name)) continue;
    test(`${s.name} ${v.tag}`, async ({ page, api }) => {
      await page.setViewportSize(v.viewport);
      await page.clock.setFixedTime(NOW);
      await prefer(page, { theme: v.theme, locale: process.env.SHOTS_LOCALE === 'id' ? 'id' : 'en' });
      if (s.fresh) {
        api.fresh = true;
        api.users = [];
      }
      if (!s.signedOut) api.signInAs(s.as ?? 'rina@tokokopi.example');
      if (s.temporary && api.current) api.current.mustChangePassword = true;
      s.setup?.(api);
      await page.goto(s.path);
      if (s.wait) await page.locator(s.wait).first().waitFor();
      if (s.click) {
        await page.getByRole('button', { name: s.click }).first().click();
        await page.locator('dialog[open] form').waitFor();
      }
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(150);
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      const max = v.mobile ? 2000 : 2400;
      // A dialog is fixed to the viewport: picture the viewport, not the page behind it.
      await page.screenshot(
        s.click
          ? { path: `${DIR}/${s.name}-${v.tag}.png` }
          : {
              path: `${DIR}/${s.name}-${v.tag}.png`,
              fullPage: true,
              clip: { x: 0, y: 0, width: v.viewport.width, height: Math.min(height, max) },
            },
      );
    });
  }
}
