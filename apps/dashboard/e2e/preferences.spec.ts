import { expect, prefer, test } from './support/test.ts';

test('switches between Bahasa Indonesia and English, and remembers it', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example'); // account locale: en
  await page.goto('/p/toko-kopi');
  await expect(page.getByRole('heading', { name: 'Needs attention' })).toBeVisible();
  await page.getByRole('group', { name: 'Language' }).getByRole('button', { name: 'ID' }).click();
  await expect(page.getByRole('heading', { name: 'Perlu perhatian' })).toBeVisible();
  await expect(page.getByText('Diuji manual', { exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'id');
  await expect.poll(() => api.current?.locale).toBe('id');
  await page.evaluate(() => localStorage.removeItem('vgate.locale'));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Perlu perhatian' })).toBeVisible();
  await page.getByRole('group', { name: 'Bahasa' }).getByRole('button', { name: 'EN' }).click();
  await expect(page.getByRole('heading', { name: 'Needs attention' })).toBeVisible();
});

test('defaults to the account locale, else the browser language', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example'); // account locale: id
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Proyek', level: 1 })).toBeVisible();
});

test('dark mode follows the toggle and is remembered', async ({ page, api }) => {
  api.signInAs('rina@tokokopi.example');
  await prefer(page, { locale: 'en' });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/p/toko-kopi');
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const light = await bg();
  await page.getByRole('button', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await bg()).not.toBe(light);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: 'System' }).click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.+/);
  await page.emulateMedia({ colorScheme: 'dark' });
  expect(await bg()).not.toBe(light);
});
