import { RUN_IDS } from './support/fixtures.ts';
import { expectAccessible, prefer, test } from './support/test.ts';

const screens = [
  { name: 'projects', path: '/', ready: '.project-list' },
  { name: 'overview', path: '/p/toko-kopi', ready: '.kpis--changes' },
  { name: 'runs', path: '/p/toko-kopi/runs', ready: '.run-list' },
  { name: 'changes', path: '/p/toko-kopi/changes', ready: '.change-list' },
  { name: 'change detail', path: '/p/toko-kopi/changes/pr-318', ready: '.timeline' },
  { name: 'incidents', path: '/p/toko-kopi/incidents', ready: '.incidents' },
  { name: 'integrations', path: '/p/toko-kopi/settings/integrations', ready: '.integration-status' },
  { name: 'run detail', path: `/p/toko-kopi/runs/${RUN_IDS.storefront}`, ready: '.doc' },
  { name: 'run evidence', path: `/p/toko-kopi/runs/${RUN_IDS.storefront}?tab=evidence`, ready: '.files' },
  { name: 'run decision', path: `/p/toko-kopi/runs/${RUN_IDS.decision}`, ready: '.doc' },
  { name: 'run resources', path: `/p/toko-kopi/runs/${RUN_IDS.resources}`, ready: '.doc' },
  { name: 'run manual', path: `/p/toko-kopi/runs/${RUN_IDS.manual}`, ready: '.shots' },
  { name: 'upload', path: '/p/toko-kopi/upload', ready: '.dropzone' },
  { name: 'members', path: '/p/toko-kopi/settings/members', ready: '.people' },
  { name: 'runners', path: '/p/toko-kopi/settings/runners', ready: 'table' },
  { name: 'notifications', path: '/p/toko-kopi/settings/notifications', ready: '.rules' },
  { name: 'audit', path: '/p/toko-kopi/settings/audit', ready: '.audit' },
  { name: 'admin users', path: '/admin/users', ready: '.people' },
  { name: 'admin audit', path: '/admin/audit', ready: '.copy' },
  { name: 'account', path: '/account', ready: 'form' },
];

for (const theme of ['light', 'dark'] as const) {
  test.describe(`axe, ${theme}`, () => {
    test('login', async ({ page }) => {
      await prefer(page, { theme, locale: 'en' });
      await page.goto('/login');
      await page.locator('form').waitFor();
      await expectAccessible(page);
    });
    for (const s of screens) {
      test(s.name, async ({ page, api }) => {
        api.signInAs('rina@tokokopi.example');
        await prefer(page, { theme, locale: 'id' });
        await page.goto(s.path);
        await page.locator(s.ready).first().waitFor();
        await expectAccessible(page);
      });
    }
  });
}
