import { PASSWORD } from './support/fixtures.ts';
import { MockApi } from './support/mock-api.ts';
import { expect, mockOnly, prefer, test } from './support/test.ts';

test.describe('first-run setup', () => {
  test('creates the first administrator and lands on the projects page', async ({ page }) => {
    mockOnly();
    const api = MockApi.fresh();
    await api.install(page);
    await prefer(page, { locale: 'en' });
    await page.goto('/setup');
    await page.getByLabel('Full name').fill('Rina Wijaya');
    await page.getByLabel('Email').fill('rina@tokokopi.example');
    await page.getByLabel('Password').fill('short');
    await page.getByRole('button', { name: 'Create administrator' }).click();
    await expect(page.getByText('Use at least 12 characters.')).toBeVisible();
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Create administrator' }).click();
    await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
    await expect(page.getByText('Create the first project')).toBeVisible();
    expect(api.users).toHaveLength(1);
  });

  test('a fresh server sends the sign-in page to setup; a set-up one never offers it', async ({ page }) => {
    mockOnly();
    const api = MockApi.fresh();
    await api.install(page);
    await prefer(page, { locale: 'en' });
    await page.goto('/login');
    await expect(page).toHaveURL(/\/setup$/);
    await expect(page.getByRole('heading', { name: 'Set up this vgate server' })).toBeVisible();
  });

  test('says so when the server is already set up', async ({ page }) => {
    mockOnly();
    await prefer(page, { locale: 'en' });
    await page.goto('/setup');
    await expect(page.getByText('This server already has an administrator. Sign in instead.')).toBeVisible();
    await expect(page.getByLabel('Password')).toHaveCount(0);
    await page.getByRole('link', { name: 'Go to sign in' }).click();
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByText('Setting up a new server?')).toHaveCount(0);
  });
});

test.describe('sign in', () => {
  test('rejects a wrong password, then signs in and returns to the page asked for', async ({ page, api }) => {
    await prefer(page, { locale: 'en' });
    await page.goto('/p/toko-kopi/runs?outcome=failed');
    await expect(page).toHaveURL(/\/login\?returnTo=/);
    await expect(page.getByRole('link', { name: /Continue with Google Workspace/ })).toHaveAttribute(
      'href',
      '/api/v1/auth/oidc/start?returnTo=%2Fp%2Ftoko-kopi%2Fruns%3Foutcome%3Dfailed',
    );
    await page.getByLabel('Email').fill('budi@tokokopi.example');
    await page.getByLabel('Password').fill('wrong password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('That email and password do not match an account.')).toBeVisible();
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/p\/toko-kopi\/runs\?outcome=failed$/);
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    expect(api.current?.name).toBe('Budi Santoso');
  });

  test('never follows a returnTo off this origin', async ({ page }) => {
    await prefer(page, { locale: 'en' });
    await page.goto('/login?returnTo=//evil.example/steal');
    await page.getByLabel('Email').fill('budi@tokokopi.example');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
    expect(new URL(page.url()).host).toMatch(/localhost/);
  });

  test('signs out', async ({ page, api }) => {
    api.signInAs('budi@tokokopi.example');
    await prefer(page, { locale: 'en' });
    await page.goto('/account');
    await page.getByRole('main').getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
    expect(api.current).toBeNull();
  });
});

test('someone whose account an admin created chooses their own password before anything else', async ({
  page,
  api,
}) => {
  api.users.push({
    id: '0b7a6a3e-1111-4c8f-9a51-000000000010',
    email: 'wayan@tokokopi.example',
    name: 'Wayan Putra',
    role: 'member',
    disabled: false,
    hasPassword: true,
    createdAt: '2026-11-27T00:00:00Z',
    mustChangePassword: true,
  });
  api.passwords.set('wayan@tokokopi.example', 'temporary-pass-123');
  await prefer(page, { locale: 'en' });
  await page.goto('/login');
  await page.getByLabel('Email').fill('wayan@tokokopi.example');
  await page.getByLabel('Password').fill('temporary-pass-123');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Choose your own password' })).toBeVisible();
  await page.getByLabel('Temporary password').fill('temporary-pass-123');
  await page.getByLabel('New password', { exact: true }).fill('temporary-pass-123');
  await page.getByLabel('Repeat the new password').fill('temporary-pass-123');
  await page.getByRole('button', { name: 'Save and continue' }).click();
  await expect(page.getByText('Choose a password different from the temporary one.')).toBeVisible();
  await page.getByLabel('New password', { exact: true }).fill('my-own-kopi-password');
  await page.getByLabel('Repeat the new password').fill('my-own-kopi-password');
  await page.getByRole('button', { name: 'Save and continue' }).click();
  await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
  expect(api.passwords.get('wayan@tokokopi.example')).toBe('my-own-kopi-password');
});
