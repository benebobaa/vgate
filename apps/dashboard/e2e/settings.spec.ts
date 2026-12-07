import { BUDI, CI_IDENTITY_ID, READ_TOKEN_IDS } from './support/fixtures.ts';
import { AUDIT_HEAD } from './support/mock-api.ts';
import { apiCall, expect, prefer, test } from './support/test.ts';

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

// ------------------------------------------------------------------------------------ stage ladder (docs/stages.md)

const nav = (page: import('@playwright/test').Page) => page.getByRole('navigation', { name: 'Main navigation' });

test.describe('settings: stage ladder', () => {
  const STAGES = '/p/toko-kopi/settings/stages';
  const rows = (page: import('@playwright/test').Page) => page.locator('.stage-row');
  const puts = (api: { calls: string[] }) => api.calls.filter((c) => c.startsWith('PUT /projects/toko-kopi/stages'));

  test('an admin sees the ladder in order, with each stage’s sign-off policy', async ({ page }) => {
    await page.goto(STAGES);
    await expect(nav(page).getByRole('link', { name: 'Stage ladder' })).toBeVisible();
    await expect(rows(page)).toHaveCount(3);
    await expect(rows(page).nth(0).getByLabel('Stage name')).toHaveValue('sit');
    await expect(rows(page).nth(1).getByLabel('Stage name')).toHaveValue('uat');
    await expect(rows(page).nth(2).getByLabel('Stage name')).toHaveValue('production');
    await expect(rows(page).nth(2).getByLabel('Sign-offs required')).toHaveValue('2');
    await expect(rows(page).nth(1).getByLabel('Stakeholder')).toBeChecked();
    await expect(rows(page).nth(1).getByLabel('Admin', { exact: true })).not.toBeChecked();
    await expect(page.getByText('not in vgate.yaml', { exact: false })).toBeVisible();
    await expect(page.getByText('Promotions already recorded stand.', { exact: false })).toBeVisible();
  });

  test('changes a stage’s policy, saves it, and releases are judged against it', async ({ page, api }) => {
    await page.goto(STAGES);
    const uat = rows(page).nth(1);
    await uat.getByLabel('Sign-offs required').selectOption('2');
    await uat.getByLabel('QA lead', { exact: true }).check();
    await page.getByRole('button', { name: 'Save the ladder' }).click();
    await expect(page.getByText('Stage ladder saved.')).toBeVisible();
    expect(api.stageLadder.stages[1]).toEqual({
      name: 'uat',
      signOff: { required: 2, roles: ['stakeholder', 'qa_lead'] },
      requireCriteria: false,
      requireJourneys: [],
    });
    expect(api.stageLadder.updatedBy).toBe('Rina Wijaya');
    expect(api.csrfMisses).toEqual([]);
    await page.goto('/p/toko-kopi/releases/1.4.0');
    await expect(page.getByRole('region', { name: 'uat', exact: true })).toContainText('2 people must approve');
  });

  test('checks the ladder against the contract before sending anything', async ({ page, api }) => {
    await page.goto(STAGES);
    await page.getByRole('button', { name: 'Add a stage' }).click();
    await expect(rows(page)).toHaveCount(4);
    const added = rows(page).nth(3);
    const save = page.getByRole('button', { name: 'Save the ladder' });
    await save.click();
    await expect(added.getByText('Give the stage a name.')).toBeVisible();
    await added.getByLabel('Stage name').fill('Canary');
    await expect(added.getByText('Use lower-case letters, digits, dashes', { exact: false })).toBeVisible();
    await added.getByLabel('Stage name').fill('sit');
    await expect(added.getByText('Another stage already has this name.')).toBeVisible();
    await added.getByLabel('Stage name').fill('canary');
    await added.getByLabel('Sign-offs required').selectOption('2');
    await expect(added.getByText('Pick at least one role that may sign off.')).toBeVisible();
    await save.click();
    expect(puts(api)).toEqual([]);
    await added.getByLabel('QA lead', { exact: true }).check();
    await save.click();
    await expect(page.getByText('Stage ladder saved.')).toBeVisible();
    expect(puts(api)).toHaveLength(1);
    expect(api.stageLadder.stages.at(-1)).toEqual({
      name: 'canary',
      signOff: { required: 2, roles: ['qa_lead'] },
      requireCriteria: false,
      requireJourneys: [],
    });
  });

  test('a ladder has at most 10 stages and at least one', async ({ page, api }) => {
    await page.goto(STAGES);
    const add = page.getByRole('button', { name: 'Add a stage' });
    for (let i = 0; i < 7; i++) await add.click();
    await expect(rows(page)).toHaveCount(10);
    await expect(add).toBeDisabled();
    for (let i = 9; i >= 0; i--)
      await page
        .getByRole('button', { name: /^Remove stage/ })
        .first()
        .click();
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByText('This project has no stage ladder yet.')).toBeVisible();
    await page.getByRole('button', { name: 'Save the ladder' }).click();
    await expect(page.getByText('Add at least one stage.')).toBeVisible();
    expect(puts(api)).toEqual([]);
  });

  test('reorders and removes stages; the order saved is the ladder order', async ({ page, api }) => {
    await page.goto(STAGES);
    await expect(page.getByRole('button', { name: 'Move sit up' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Move production down' })).toBeDisabled();
    await page.getByRole('button', { name: 'Move uat up' }).click();
    await expect(rows(page).nth(0).getByLabel('Stage name')).toHaveValue('uat');
    await expect(rows(page).nth(1).getByLabel('Stage name')).toHaveValue('sit');
    await page.getByRole('button', { name: 'Remove stage production' }).click();
    await expect(rows(page)).toHaveCount(2);
    await page.getByRole('button', { name: 'Save the ladder' }).click();
    await expect(page.getByText('Stage ladder saved.')).toBeVisible();
    expect(api.stageLadder.stages.map((x) => x.name)).toEqual(['uat', 'sit']);
    // Releases are judged against the ladder as it is now: production no longer counts.
    await page.goto('/p/toko-kopi/releases/1.4.0');
    await expect(page.getByRole('region', { name: 'production', exact: true })).toHaveCount(0);
  });

  test('a project with no ladder starts one', async ({ page, api }) => {
    api.stageLadder = { stages: [], updatedAt: null, updatedBy: null };
    await page.goto(STAGES);
    await expect(page.getByText('This project has no stage ladder yet.')).toBeVisible();
    await page.getByRole('button', { name: 'Add a stage' }).click();
    await rows(page).first().getByLabel('Stage name').fill('sit');
    await page.getByRole('button', { name: 'Save the ladder' }).click();
    await expect(page.getByText('Stage ladder saved.')).toBeVisible();
    expect(api.stageLadder.stages).toEqual([
      { name: 'sit', signOff: { required: 0, roles: [] }, requireCriteria: false, requireJourneys: [] },
    ]);
  });

  test('anyone else reads the ladder and cannot change it', async ({ page, api }) => {
    api.signInAs('dewi@tokokopi.example');
    await page.goto(STAGES);
    await expect(page.getByText('Only project admins change the ladder.', { exact: false })).toBeVisible();
    await expect(rows(page)).toHaveCount(3);
    await expect(rows(page).first().getByLabel('Stage name')).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Save the ladder' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add a stage' })).toHaveCount(0);
    await expect(nav(page).getByRole('link', { name: 'Stage ladder' })).toHaveCount(0);
    const put = await apiCall(page, 'PUT', '/projects/toko-kopi/stages', { stages: [{ name: 'only' }] });
    expect(put.status).toBe(403);
    expect(api.stageLadder.stages).toHaveLength(3);
  });

  test('the server refuses a ladder the contract does not allow', async ({ page, api }) => {
    await page.goto(STAGES);
    const put = (stages: unknown) => apiCall(page, 'PUT', '/projects/toko-kopi/stages', { stages });
    expect((await put([])).status).toBe(400);
    expect((await put(Array.from({ length: 11 }, (_, i) => ({ name: `s${i}` })))).status).toBe(400);
    expect((await put([{ name: 'a' }, { name: 'a' }])).status).toBe(400);
    expect((await put([{ name: 'Not Valid' }])).status).toBe(400);
    expect((await put([{ name: 'a', signOff: { required: 6, roles: ['admin'] } }])).status).toBe(400);
    expect((await put([{ name: 'a', signOff: { required: 1, roles: [] } }])).status).toBe(400);
    expect((await put([{ name: 'a', signOff: { required: 1, roles: ['engineer'] } }])).status).toBe(400);
    expect(api.stageLadder.stages).toHaveLength(3);
    const ok = await put([{ name: 'a' }, { name: 'b', signOff: { required: 5, roles: ['admin'] } }]);
    expect(ok.status).toBe(200);
  });

  test('is in Bahasa Indonesia too', async ({ page }) => {
    await prefer(page, { locale: 'id' });
    await page.goto(STAGES);
    await expect(page.getByRole('heading', { name: 'Tangga tahap', level: 1 })).toBeVisible();
    await page.getByRole('button', { name: 'Tambah tahap' }).click();
    await page.getByRole('button', { name: 'Simpan tangga' }).click();
    await expect(page.getByText('Beri nama pada tahap ini.')).toBeVisible();
  });
});

// ------------------------------------------------------------------------------------------------- CI identities

test.describe('settings: CI identities', () => {
  const CI = '/p/toko-kopi/settings/ci';

  test('lists each identity with its exact claims and what it may do', async ({ page }) => {
    await page.goto(CI);
    await expect(nav(page).getByRole('link', { name: 'CI identities' })).toBeVisible();
    const row = page.getByRole('row', { name: /orders deploy pipeline/ });
    await expect(row).toContainText('https://token.actions.githubusercontent.com');
    await expect(row).toContainText('tokokopi/orders');
    await expect(row).toContainText('refs/heads/main');
    await expect(row).toContainText('deploy.yml@refs/heads/main');
    await expect(row).toContainText('Creates releases');
    await expect(row.getByText('sit', { exact: true })).toBeVisible();
    await expect(row.getByText('uat', { exact: true }).first()).toBeVisible();
    await expect(row).toContainText('Rina Wijaya');
  });

  test('registers an identity; omitted claims are not sent', async ({ page, api }) => {
    await page.goto(CI);
    await page.getByRole('button', { name: 'New CI identity' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Register a CI identity' });
    await dialog.getByLabel('Name', { exact: true }).fill('payments pipeline');
    await dialog.getByLabel('Repository').fill('tokokopi/payments');
    await dialog.getByLabel(/^Environment/).fill('uat');
    await dialog.getByRole('group', { name: 'Push evidence to these stages' }).getByLabel('sit').check();
    await dialog.getByLabel('May create releases').check();
    await dialog.getByRole('group', { name: 'May promote to these stages' }).getByLabel('uat').check();
    await dialog.getByRole('button', { name: 'Register the identity' }).click();
    await expect(page.getByText('CI identity registered.')).toBeVisible();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('row', { name: /payments pipeline/ })).toContainText('tokokopi/payments');
    expect(api.ciIdentities.at(-1)).toMatchObject({
      name: 'payments pipeline',
      issuer: 'https://token.actions.githubusercontent.com',
      claims: { repository: 'tokokopi/payments', environment: 'uat' },
      pushStages: ['sit'],
      canCreateReleases: true,
      canPromote: ['uat'],
    });
    expect(Object.keys(api.ciIdentities.at(-1)?.claims ?? {}).sort()).toEqual(['environment', 'repository']);
    expect(api.csrfMisses).toEqual([]);
  });

  test('checks the form before sending, and shows what the server refuses', async ({ page, api }) => {
    await page.goto(CI);
    await page.getByRole('button', { name: 'New CI identity' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Register a CI identity' });
    await dialog.getByLabel('Issuer').fill('http://gitlab.example.com');
    await dialog.getByRole('button', { name: 'Register the identity' }).click();
    await expect(dialog.getByText('This is required.')).toHaveCount(2);
    await expect(dialog.getByText('Use an https address', { exact: false })).toBeVisible();
    expect(api.calls.filter((c) => c.startsWith('POST') && c.endsWith('/ci-identities'))).toEqual([]);
    await dialog.getByLabel('Name', { exact: true }).fill('rogue');
    await dialog.getByLabel('Repository').fill('x/y');
    await dialog.getByLabel('Issuer').fill('https://ci.untrusted.example');
    await dialog.getByRole('button', { name: 'Register the identity' }).click();
    await expect(dialog.getByText('The issuer is not one the server trusts', { exact: false })).toBeVisible();
    expect(api.ciIdentities).toHaveLength(1);
  });

  test('deletes an identity only after confirming', async ({ page, api }) => {
    await page.goto(CI);
    await page.getByRole('button', { name: 'Delete orders deploy pipeline' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete CI identity' });
    await expect(dialog).toContainText('stop working at once');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('row', { name: /orders deploy pipeline/ })).toBeVisible();
    expect(api.ciIdentities).toHaveLength(1);
    await page.getByRole('button', { name: 'Delete orders deploy pipeline' }).click();
    await page.getByRole('dialog', { name: 'Delete CI identity' }).getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText('orders deploy pipeline was deleted.')).toBeVisible();
    await expect(page.getByText('No CI identity is registered.')).toBeVisible();
    expect(api.ciIdentities).toHaveLength(0);
  });

  test('is for project admins only, in the interface and in the server', async ({ page, api }) => {
    api.signInAs('dewi@tokokopi.example');
    await page.goto(CI);
    await expect(page.getByText('Only project admins manage CI identities.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'New CI identity' })).toHaveCount(0);
    await expect(page.getByRole('row')).toHaveCount(0);
    await expect(nav(page).getByRole('link', { name: 'CI identities' })).toHaveCount(0);
    expect(api.calls.filter((c) => c.includes('/ci-identities'))).toEqual([]);
    const base = '/projects/toko-kopi/ci-identities';
    expect((await apiCall(page, 'GET', base)).status).toBe(403);
    expect(
      (await apiCall(page, 'POST', base, { name: 'x', issuer: 'https://gitlab.com', claims: { repository: 'a/b' } }))
        .status,
    ).toBe(403);
    expect((await apiCall(page, 'DELETE', `${base}/${CI_IDENTITY_ID}`)).status).toBe(403);
    expect(api.ciIdentities).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------- read tokens

test.describe('settings: read tokens', () => {
  const TOKENS = '/p/toko-kopi/settings/tokens';

  test('lists tokens without their values, with their state', async ({ page }) => {
    await page.goto(TOKENS);
    await expect(nav(page).getByRole('link', { name: 'Read tokens' })).toBeVisible();
    const active = page.getByRole('row', { name: /deploy pipeline/ });
    await expect(active).toContainText('Active');
    await expect(active).toContainText('Rina Wijaya');
    await expect(active.getByRole('button', { name: 'Revoke deploy pipeline' })).toBeVisible();
    const revoked = page.getByRole('row', { name: /old dashboard script/ });
    await expect(revoked).toContainText('Revoked');
    await expect(revoked.getByRole('button')).toHaveCount(0);
    await expect(page.getByText('vgr_')).toHaveCount(0);
  });

  test('creates a token, shows it once with a copy button, and never again', async ({ page, api, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(TOKENS);
    await page.getByRole('button', { name: 'New read token' }).first().click();
    const form = page.getByRole('dialog', { name: 'Create a read token' });
    await form.getByLabel('Name').fill('ci check');
    await form.getByLabel('Valid for (days)').fill('30');
    await form.getByRole('button', { name: 'Create the token' }).click();
    const shown = page.getByRole('dialog', { name: 'Read token' });
    await expect(shown).toContainText('It is shown only once');
    const secret = await shown.locator('.copy__value').innerText();
    expect(secret).toMatch(/^vgr_[A-Za-z0-9_-]{43}$/);
    expect(secret).toBe(api.lastReadToken);
    await shown.getByRole('button', { name: 'Copy: Token' }).click();
    await expect(shown.locator('.copy__btn')).toContainText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(secret);
    await shown.getByRole('button', { name: 'Done' }).click();
    await expect(shown).toBeHidden();
    // Not on the page, not in the list, not in anything the server keeps or sends again.
    await expect(page.getByText(secret)).toHaveCount(0);
    const row = page.getByRole('row', { name: /ci check/ });
    await expect(row).toContainText('Active');
    expect(JSON.stringify(api.readTokens)).not.toContain(secret);
    await page.reload();
    await expect(page.getByRole('row', { name: /ci check/ })).toBeVisible();
    await expect(page.getByText(secret)).toHaveCount(0);
    const listed = await apiCall(page, 'GET', '/projects/toko-kopi/tokens');
    expect(JSON.stringify(listed.body)).not.toContain(secret);
    expect(api.csrfMisses).toEqual([]);
    // 30 days, as asked.
    const created = api.readTokens.find((x) => x.name === 'ci check');
    const days =
      (new Date(created?.expiresAt ?? 0).getTime() - new Date(created?.createdAt ?? 0).getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(30);
  });

  test('checks the name and the lifetime before sending', async ({ page, api }) => {
    await page.goto(TOKENS);
    await page.getByRole('button', { name: 'New read token' }).first().click();
    const form = page.getByRole('dialog', { name: 'Create a read token' });
    const create = form.getByRole('button', { name: 'Create the token' });
    await form.getByLabel('Valid for (days)').fill('0');
    await create.click();
    await expect(form.getByText('This is required.')).toBeVisible();
    await expect(form.getByText('Use 1 to 365 days.')).toBeVisible();
    await form.getByLabel('Valid for (days)').fill('366');
    await expect(form.getByText('Use 1 to 365 days.')).toBeVisible();
    await form.getByLabel('Valid for (days)').fill('1.5');
    await expect(form.getByText('Use a whole number of days.')).toBeVisible();
    await form.getByLabel('Name').fill('x'.repeat(101));
    await expect(form.getByText('Use at most 100 characters.')).toBeVisible();
    expect(api.calls.filter((c) => c.startsWith('POST') && c.endsWith('/tokens'))).toEqual([]);
    expect(api.readTokens).toHaveLength(2);
  });

  test('revokes a token only after confirming', async ({ page, api }) => {
    await page.goto(TOKENS);
    await page.getByRole('button', { name: 'Revoke deploy pipeline' }).click();
    const dialog = page.getByRole('dialog', { name: 'Revoke read token' });
    await expect(dialog).toContainText('Anything that uses it is refused from now on.');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('row', { name: /deploy pipeline/ })).toContainText('Active');
    expect(api.readTokens.find((x) => x.id === READ_TOKEN_IDS.active)?.revokedAt).toBeNull();
    await page.getByRole('button', { name: 'Revoke deploy pipeline' }).click();
    await page.getByRole('dialog', { name: 'Revoke read token' }).getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByText('deploy pipeline was revoked.')).toBeVisible();
    await expect(page.getByRole('row', { name: /deploy pipeline/ })).toContainText('Revoked');
    await expect(page.getByRole('button', { name: 'Revoke deploy pipeline' })).toHaveCount(0);
    expect(api.readTokens.find((x) => x.id === READ_TOKEN_IDS.active)?.revokedAt).not.toBeNull();
  });

  test('is for project admins only, in the interface and in the server', async ({ page, api }) => {
    api.signInAs('dewi@tokokopi.example');
    await page.goto(TOKENS);
    await expect(page.getByText('Only project admins manage read tokens.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'New read token' })).toHaveCount(0);
    await expect(nav(page).getByRole('link', { name: 'Read tokens' })).toHaveCount(0);
    expect(api.calls.filter((c) => c.endsWith('/tokens'))).toEqual([]);
    const base = '/projects/toko-kopi/tokens';
    expect((await apiCall(page, 'GET', base)).status).toBe(403);
    expect((await apiCall(page, 'POST', base, { name: 'x', expiresInDays: 30 })).status).toBe(403);
    expect((await apiCall(page, 'DELETE', `${base}/${READ_TOKEN_IDS.active}`)).status).toBe(403);
    expect(api.readTokens).toHaveLength(2);
    api.signInAs('rina@tokokopi.example');
    expect((await apiCall(page, 'POST', base, { name: 'x', expiresInDays: 366 })).status).toBe(400);
    expect((await apiCall(page, 'POST', base, { name: 'x', expiresInDays: 0 })).status).toBe(400);
    expect((await apiCall(page, 'POST', base, { name: '', expiresInDays: 30 })).status).toBe(400);
  });

  test('is in Bahasa Indonesia too', async ({ page }) => {
    await prefer(page, { locale: 'id' });
    await page.goto(TOKENS);
    await expect(page.getByRole('heading', { name: 'Token baca', level: 1 })).toBeVisible();
    await page.getByRole('button', { name: 'Token baca baru' }).first().click();
    await page.getByRole('dialog', { name: 'Buat token baca' }).getByRole('button', { name: 'Buat token' }).click();
    await expect(page.getByText('Wajib diisi.')).toBeVisible();
  });
});
