import { expect, prefer, test } from './support/test.ts';

test.beforeEach(async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await prefer(page, { locale: 'en' });
});

test('filters sync with the URL and survive a reload', async ({ page }) => {
  await page.goto('/p/toko-kopi/runs');
  const rows = page.locator('.run-list > li');
  await expect(rows.first()).toBeVisible();

  await page.getByLabel('Outcome').selectOption('failed');
  await expect(page).toHaveURL(/outcome=failed/);
  await expect(rows.first()).toBeVisible();
  for (const badge of await rows.locator('.run-row__outcome').allTextContents()) expect(badge).toContain('Failed');

  await page.getByLabel('Origin').selectOption('manual');
  await expect(page).toHaveURL(/outcome=failed&origin=manual/);
  for (const origin of await rows.locator('.run-row__origin').allTextContents()) expect(origin).toContain('Manual');

  await page.reload();
  await expect(page.getByLabel('Outcome')).toHaveValue('failed');
  await expect(page.getByLabel('Origin')).toHaveValue('manual');

  await page.getByLabel('Service').fill('orders');
  await expect(page).toHaveURL(/service=orders/);
  for (const chips of await rows.locator('.run-row__chips').allTextContents()) expect(chips).toContain('orders');

  await page.getByRole('button', { name: 'Clear filters' }).first().click();
  await expect(page).toHaveURL(/\/runs$/);
  await expect(page.getByLabel('Outcome')).toHaveValue('');
});

test('a shared filtered link opens filtered; junk in it is ignored', async ({ page }) => {
  await page.goto('/p/toko-kopi/runs?approval=rejected&kind=nonsense');
  await expect(page.getByLabel('Sign-off')).toHaveValue('rejected');
  await expect(page.getByLabel('Kind')).toHaveValue('');
  for (const a of await page.locator('.run-row__approval').allTextContents()) expect(a).toContain('Rejected');
});

test('a commit prefix filters once it is long enough', async ({ page, api }) => {
  await page.goto('/p/toko-kopi/runs');
  await page.getByLabel('Commit').fill('3f9c');
  await page.waitForTimeout(600);
  expect(page.url()).not.toContain('commit=');
  await page.getByLabel('Commit').fill('3f9c2b1');
  await expect(page).toHaveURL(/commit=3f9c2b1/);
  await expect(page.locator('.run-list > li')).toHaveCount(
    api.runs.filter((r) => r.commit.sha?.startsWith('3f9c2b1')).length,
  );
});

test('cursor pagination loads more', async ({ page }) => {
  await page.goto('/p/toko-kopi/runs');
  await expect(page.locator('.run-list > li')).toHaveCount(50);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.locator('.run-list > li')).toHaveCount(56);
  await expect(page.getByText('That is everything.')).toBeVisible();
});

test('empty filter result teaches how to widen it', async ({ page }) => {
  await page.goto('/p/toko-kopi/runs?service=nothing-here');
  await expect(page.getByText('No runs match these filters.')).toBeVisible();
  await page.getByRole('main').getByRole('button', { name: 'Clear filters' }).last().click();
  await expect(page).toHaveURL(/\/runs$/);
});
