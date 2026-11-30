import { BUDI } from './support/fixtures.ts';
import { AUDIT_HEAD } from './support/mock-api.ts';
import { expect, prefer, test } from './support/test.ts';

test.beforeEach(async ({ page, api }) => {
  api.signInAs('rina@tokokopi.example');
  await prefer(page, { locale: 'en' });
});

test('issues a runner enrolment token and shows both commands once', async ({ page, baseURL }) => {
  await page.goto('/p/toko-kopi/settings/runners');
  await page.getByLabel('Valid for').selectOption({ label: '1 day' });
  await page.getByRole('button', { name: 'Issue an enrolment token' }).click();
  const dialog = page.getByRole('dialog', { name: 'Enrolment token' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('It is shown only once', { exact: false })).toBeVisible();
  const origin = new URL(baseURL as string).origin;
  await expect(dialog.locator('code').nth(0)).toHaveText(
    `vgate runner enroll --server ${origin} --token vgr_enr_3kQ9xT2mW7pL5nB8vC1zR4yH`,
  );
  await expect(dialog.locator('code').nth(1)).toHaveText(
    `vgate runner enroll --server ${origin} --token vgr_enr_3kQ9xT2mW7pL5nB8vC1zR4yH --print-env`,
  );
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('vgr_enr_3kQ9xT2mW7pL5nB8vC1zR4yH')).toHaveCount(0);
});

test('lists enrolment tokens without their values and revokes an unused one', async ({ page }) => {
  await page.goto('/p/toko-kopi/settings/runners');
  const tokens = page.getByRole('region', { name: 'Enrolment tokens' });
  await expect(tokens.locator('tbody tr')).toHaveCount(1);
  await expect(tokens).toContainText('Used');
  await page.getByRole('button', { name: 'Issue an enrolment token' }).click();
  await page.getByRole('dialog', { name: 'Enrolment token' }).getByRole('button', { name: 'Done' }).click();
  await expect(tokens.locator('tbody tr')).toHaveCount(2);
  await expect(tokens.locator('tbody tr').first()).toContainText('Unused');
  await expect(tokens).not.toContainText('vgr_enr_');
  await tokens.getByRole('button', { name: /^Revoke/ }).click();
  const confirm = page.getByRole('dialog', { name: 'Revoke enrolment token' });
  await confirm.getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByText('Token revoked.')).toBeVisible();
  await expect(tokens.locator('tbody tr').first()).toContainText('Revoked');
});

test('revokes a runner after confirming', async ({ page, api }) => {
  await page.goto('/p/toko-kopi/settings/runners');
  await page.getByRole('button', { name: 'Revoke build-mac-mini' }).click();
  const confirm = page.getByRole('dialog', { name: 'Revoke' });
  await expect(confirm).toContainText('Results it signs from now on are refused.');
  await confirm.getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByText('build-mac-mini was revoked.')).toBeVisible();
  expect(api.runners.find((r) => r.name === 'build-mac-mini')?.revoked).toBe(true);
});

test('adds a member by exact email and changes their role', async ({ page, api }) => {
  api.users.push({
    ...BUDI,
    id: '0b7a6a3e-1111-4c8f-9a51-000000000009',
    email: 'sari@tokokopi.example',
    name: 'Sari Utami',
  });
  await page.goto('/p/toko-kopi/settings/members');
  await page.getByLabel('Email').fill('nobody@tokokopi.example');
  await page.getByRole('button', { name: 'Find' }).click();
  await expect(page.getByText('No user has that email.', { exact: false })).toBeVisible();
  await page.getByLabel('Email').fill('sari@tokokopi.example');
  await page.getByRole('button', { name: 'Find' }).click();
  await page.getByLabel('Add Sari Utami as').selectOption('stakeholder');
  await page.getByRole('button', { name: 'Add a member' }).click();
  await expect(page.getByText('Sari Utami was added.')).toBeVisible();
  await page.getByLabel('Role: Sari Utami').selectOption('qa_lead');
  await expect(page.getByText('Role changed.')).toBeVisible();
  expect(api.members.find((m) => m.user.name === 'Sari Utami')?.role).toBe('qa_lead');
});

test('a webhook rule shows its signing secret once', async ({ page }) => {
  await page.goto('/p/toko-kopi/settings/notifications');
  await page.getByLabel('Channel').selectOption('webhook');
  await page.getByLabel('Send to').fill('https://hooks.tokokopi.example/vgate');
  await page.getByLabel('Someone signed off').check();
  await page.getByRole('button', { name: 'Add a rule' }).last().click();
  const dialog = page.getByRole('dialog', { name: 'Webhook signing secret' });
  await expect(dialog.getByText('whsec_9fK2pQ7xL4mZ8nV3')).toBeVisible();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('.rule', { hasText: 'hooks.tokokopi.example' })).toContainText('Signed');
  await expect(page.getByText('whsec_9fK2pQ7xL4mZ8nV3')).toHaveCount(0);
});

test('the audit log reads in both languages; the chain verifies', async ({ page }) => {
  await page.goto('/p/toko-kopi/settings/audit');
  await expect(page.getByText('Runner revoked').first()).toBeVisible();
  await page.getByRole('button', { name: 'ID', exact: true }).click();
  await expect(page.getByText('Runner dicabut').first()).toBeVisible();
  await page.goto('/admin/audit');
  await page.getByRole('button', { name: 'Verifikasi rantai' }).click();
  await expect(page.getByText('Rantai utuh: 1284 entri terverifikasi.')).toBeVisible();
});

test('the audit head is exported with a copy button and verified against later', async ({ page }) => {
  await page.goto('/admin/audit');
  await expect(page.getByText('Store this somewhere outside vgate', { exact: false })).toBeVisible();
  const exported = `{"seq":${AUDIT_HEAD.seq},"hash":"${AUDIT_HEAD.hash}"}`;
  await expect(page.locator('.copy__value')).toHaveText(exported);
  await page.getByLabel('Entry', { exact: true }).fill(String(AUDIT_HEAD.seq));
  await page.getByLabel('Hash', { exact: true }).fill(AUDIT_HEAD.hash);
  await page.getByRole('button', { name: 'Verify against this head' }).click();
  await expect(page.getByText(`Entry ${AUDIT_HEAD.seq} still has the exported hash`, { exact: false })).toBeVisible();
  await page.getByLabel('Hash', { exact: true }).fill('0'.repeat(64));
  await page.getByRole('button', { name: 'Verify against this head' }).click();
  await expect(
    page.getByText(`Entry ${AUDIT_HEAD.seq} no longer has the exported hash`, { exact: false }),
  ).toBeVisible();
  await page.getByLabel('Hash', { exact: true }).fill('not-a-hash');
  await page.getByRole('button', { name: 'Verify against this head' }).click();
  await expect(page.getByText('64 lower-case hexadecimal characters.')).toBeVisible();
});

test('a person renames themself', async ({ page, api }) => {
  await page.goto('/account');
  await page.getByLabel('Full name').fill('Rina W.');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Name saved.')).toBeVisible();
  await expect(page.locator('.me__name')).toHaveText('Rina W.');
  expect(api.current?.name).toBe('Rina W.');
});

test("an instance admin resets another person's password with a generated temporary one", async ({ page, api }) => {
  await page.goto('/admin/users');
  await expect(page.getByRole('button', { name: 'Reset password Rina Wijaya' })).toBeDisabled();
  await page.getByRole('button', { name: 'Reset password Dewi Lestari' }).click();
  const dialog = page.getByRole('dialog', { name: 'Reset the password of Dewi Lestari' });
  await expect(dialog).toContainText('must choose their own password the next time they sign in');
  await dialog.getByLabel('Temporary password').fill('short');
  await dialog.getByRole('button', { name: 'Reset password' }).click();
  await expect(dialog.getByText('Use at least 12 characters.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Generate' }).click();
  const generated = await dialog.getByLabel('Temporary password').inputValue();
  expect(generated).toMatch(/^[a-km-zA-HJ-NP-Z2-9]{20}$/);
  await dialog.getByRole('button', { name: 'Reset password' }).click();
  await expect(dialog.locator('.copy__value')).toHaveText(generated);
  await expect(dialog).toContainText('it is shown only once');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toBeHidden();
  expect(api.passwords.get('dewi@tokokopi.example')).toBe(generated);
  expect(api.users.find((u) => u.name === 'Dewi Lestari')?.mustChangePassword).toBe(true);
  await expect(page.getByText(generated)).toHaveCount(0);
});

test('an instance admin creates a user', async ({ page, api }) => {
  await page.goto('/admin/users');
  await page.getByRole('button', { name: 'New user' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create a user' });
  await dialog.getByLabel('Full name').fill('Wayan Putra');
  await dialog.getByLabel('Email').fill('wayan@tokokopi.example');
  await dialog.getByRole('button', { name: 'New user' }).click();
  await expect(page.getByText('Wayan Putra was created.')).toBeVisible();
  expect(api.users.find((u) => u.name === 'Wayan Putra')?.hasPassword).toBe(false);
});
