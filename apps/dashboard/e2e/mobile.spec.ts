import { AGENT_RUN_IDS, CI_RUN_ID, JOB_IDS, MOBILE_RUN_IDS, RUN_IDS } from './support/fixtures.ts';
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

test('a QA lead stops all agent work from a phone and cancels a queued job', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  await prefer(page, { locale: 'id' });
  await page.goto('/p/toko-kopi/settings/agents');
  const stop = page.getByRole('button', { name: 'Hentikan semua pekerjaan agen' });
  await expect(stop).toBeInViewport();
  await stop.click();
  const dialog = page.getByRole('dialog', { name: 'Hentikan semua pekerjaan agen?' });
  await dialog.getByLabel('Alasannya').fill('Pengeluaran melonjak.');
  await dialog.getByRole('button', { name: 'Hentikan semua pekerjaan agen' }).click();
  await expect(page.locator('.stop-switch')).toContainText('Semua pekerjaan agen dihentikan');
  await page.getByRole('button', { name: 'Menu' }).click();
  const nav = page.getByRole('navigation', { name: 'Navigasi utama' });
  await expect(nav.getByRole('link', { name: 'Kebijakan agen' })).toBeVisible();
  await nav.getByRole('link', { name: 'Agen', exact: true }).click();
  await expect(page.locator('.stop-banner')).toContainText('Dihentikan oleh Dewi Lestari: “Pengeluaran melonjak.”');
  await page.getByRole('link', { name: 'Bulk discount applied twice for 20+ cups' }).click();
  await page.getByRole('button', { name: 'Batalkan pekerjaan' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Batalkan pekerjaan' }).click();
  await expect(page.locator('.job-head')).toContainText('Dibatalkan');
  expect(api.jobs.find((j) => j.id === JOB_IDS.queuedBulk)?.state).toBe('cancelled');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test('a QA lead promotes an eligible release from a phone', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  await prefer(page, { locale: 'id' });
  await page.goto('/p/toko-kopi/releases');
  await page.getByRole('link', { name: '1.4.2', exact: true }).click();
  const uat = page.getByRole('region', { name: 'uat', exact: true });
  await expect(uat.getByRole('button', { name: 'Promosikan ke uat' })).toBeVisible();
  await uat.getByRole('button', { name: 'Promosikan ke uat' }).click();
  await page
    .getByRole('dialog', { name: 'Promosikan 1.4.2 ke uat?' })
    .getByRole('button', { name: 'Promosikan', exact: true })
    .click();
  await expect(page.getByText('Dipromosikan ke uat.')).toBeVisible();
  await expect(uat).toContainText('Sudah dipromosikan');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test('a stakeholder signs a release off from a phone, and an admin edits the ladder', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await prefer(page, { locale: 'id' });
  await page.goto('/p/toko-kopi/releases/1.4.0');
  const uat = page.getByRole('region', { name: 'uat', exact: true });
  await uat.getByRole('radio', { name: 'Setujui' }).click();
  await uat.getByRole('button', { name: 'Setujui rilis ini' }).click();
  await expect(page.getByText('Persetujuan tercatat: disetujui.')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Tangga tahap rilis 1.4.0' }).getByRole('listitem').nth(2)).toContainText(
    'production: Layak naik',
  );
  api.signInAs('rina@tokokopi.example');
  await page.goto('/p/toko-kopi/settings/stages');
  await page.getByRole('button', { name: 'Tambah tahap' }).click();
  await page.locator('.stage-row').last().getByLabel('Nama tahap').fill('canary');
  await page.getByRole('button', { name: 'Simpan tangga' }).click();
  await expect(page.getByText('Tangga tahap tersimpan.')).toBeVisible();
  expect(api.stageLadder.stages.map((s) => s.name)).toEqual(['sit', 'uat', 'production', 'canary']);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

for (const path of [
  '/p/toko-kopi/releases',
  '/p/toko-kopi/releases/1.4.0',
  '/p/toko-kopi/releases/1.4.2',
  '/p/toko-kopi/releases/1.4.1',
  '/p/toko-kopi/releases/1.5.0-rc2',
  `/p/toko-kopi/runs/${CI_RUN_ID}`,
  '/p/toko-kopi/criteria',
  '/p/toko-kopi/criteria?service=payments&state=manual',
  '/p/toko-kopi/releases/1.4.0/criteria/print?lang=id',
  '/p/toko-kopi/releases/1.4.2/criteria/print?lang=en',
  '/p/toko-kopi/settings/stages',
  '/p/toko-kopi/settings/ci',
  '/p/toko-kopi/settings/tokens',
  '/p/toko-kopi/agents',
  `/p/toko-kopi/agents/${JOB_IDS.queuedBulk}`,
  `/p/toko-kopi/agents/${JOB_IDS.verified318}`,
  '/p/toko-kopi/settings/agents',
  `/p/toko-kopi/runs/${AGENT_RUN_IDS.verification}`,
  `/p/toko-kopi/runs/${AGENT_RUN_IDS.reproduction}`,
  `/p/toko-kopi/runs/${MOBILE_RUN_IDS.passing}`,
  `/p/toko-kopi/runs/${MOBILE_RUN_IDS.failing}`,
  `/p/toko-kopi/runs/${MOBILE_RUN_IDS.failing}?tab=evidence`,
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

for (const path of ['/p/toko-kopi/settings/stages', '/p/toko-kopi/settings/ci', '/p/toko-kopi/settings/tokens']) {
  test(`an admin has no sideways scroll and no axe violations on ${path}`, async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    await prefer(page, { locale: 'id' });
    await page.goto(path);
    await page.locator('h1').first().waitFor();
    await page.waitForLoadState('networkidle');
    await page.locator('.stage-editor, table').first().waitFor();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await expectAccessible(page);
  });
}

test('the new-identity and the token dialogs fit a phone', async ({ page, api }) => {
  api.signInAs('rina@tokokopi.example');
  await prefer(page, { locale: 'id' });
  await page.goto('/p/toko-kopi/settings/ci');
  await page.getByRole('button', { name: 'Identitas CI baru' }).first().click();
  await page.locator('dialog[open] form').waitFor();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  const box = await page.locator('dialog[open]').boundingBox();
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);
  await expectAccessible(page);
});
