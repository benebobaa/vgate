import { RUN_IDS } from './support/fixtures.ts';
import { expect, expectAccessible, prefer, test } from './support/test.ts';

test('a stakeholder approves from a phone', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await prefer(page, { locale: 'id' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.getByRole('navigation', { name: 'Navigasi utama' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Ganti proyek' }).selectOption('toko-kopi');
  await expect(page.getByRole('heading', { name: 'Toko Kopi', level: 1 })).toBeVisible();
  await page.goto(`/p/toko-kopi/runs/${RUN_IDS.decision}`);
  // On a phone the sign-off panel comes before the long evidence.
  const signoff = page.getByRole('heading', { name: 'Persetujuan', level: 2 });
  await expect(signoff).toBeInViewport();
  await page.getByRole('radio', { name: 'Setujui' }).click();
  await page.getByRole('button', { name: 'Setujui hasil uji ini' }).click();
  await expect(page.locator('.history')).toContainText('Budi Santoso menyetujui');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

for (const path of [
  '/p/toko-kopi/changes',
  '/p/toko-kopi/changes/pr-318',
  '/p/toko-kopi/incidents',
  '/p/toko-kopi/settings/integrations',
  '/p/toko-kopi',
  '/p/toko-kopi/runs',
  `/p/toko-kopi/runs/${RUN_IDS.storefront}`,
  '/p/toko-kopi/upload',
  '/login',
]) {
  test(`no sideways scroll and no axe violations on ${path}`, async ({ page, api }) => {
    if (path !== '/login') api.signInAs('dewi@tokokopi.example');
    await prefer(page, { locale: 'id' });
    await page.goto(path);
    await page.locator('h1').first().waitFor();
    await page.waitForLoadState('networkidle');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await expectAccessible(page);
  });
}
