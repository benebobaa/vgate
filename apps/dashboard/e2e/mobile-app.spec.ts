import { MOBILE_RUN_IDS, RUN_IDS } from './support/fixtures.ts';
import { expect, expectAccessible, mockOnly, prefer, test } from './support/test.ts';

const url = (id: string, tab?: string) => `/p/toko-kopi/runs/${id}${tab ? `?tab=${tab}` : ''}`;

test.beforeEach(async ({ page }) => {
  mockOnly();
  await prefer(page, { locale: 'en' });
});

test('a failing mobile run shows its devices, flows per device, counts and first findings', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url(MOBILE_RUN_IDS.failing));
  await expect(page.getByRole('heading', { name: 'gate cups/uat (crash)', level: 1 })).toBeVisible();
  const block = page.locator('.block', { has: page.getByRole('heading', { name: 'Mobile app' }) });
  await expect(block).toContainText('2 devices, 2 flows run');
  await expect(block.locator('.mobile-counts')).toContainText('1 crash');
  await expect(block.locator('.mobile-counts')).toContainText('0 ANRs');
  await expect(block.locator('.mobile-counts')).toContainText('1 accessibility problem');

  // The devices: the emulator ran; the simulator did not, and why.
  const devices = block.getByRole('table', { name: 'Devices' });
  await expect(devices.getByRole('row', { name: /pixel-34 android sdk_gphone64_x86_64 14 Ran/ })).toBeVisible();
  const notRun = devices.getByRole('row', { name: /iphone-15 ios/ });
  await expect(notRun).toContainText('Did not run');
  await expect(notRun).toContainText('Did not run: iOS simulators need macOS');

  // Flows of the device that ran, with their results and screenshot counts; none for the one that did not.
  const flows = block.getByRole('table', { name: 'Flows on pixel-34 (android)' });
  await expect(flows.getByRole('row', { name: /login Pass 2/ })).toBeVisible();
  await expect(flows.getByRole('row', { name: /order-latte Fail 1/ })).toBeVisible();
  await expect(block.getByRole('table', { name: /Flows on iphone-15/ })).toHaveCount(0);

  // The findings, as plain text: a crash and an accessibility finding with its element.
  const findings = block.locator('.mobile-finding');
  await expect(findings).toHaveCount(2);
  await expect(findings.nth(0)).toContainText('Crash');
  await expect(findings.nth(0)).toContainText('Flow order-latte on pixel-34 (android)');
  await expect(findings.nth(1)).toContainText('Accessibility');
  await expect(findings.nth(1)).toContainText('No label');
  await expect(findings.nth(1)).toContainText('The element can be tapped but has no text or accessibility label.');
  await expect(findings.nth(1)).toContainText('id btn_pay android.widget.ImageButton [24, 1650, 168, 1794]');
  // Untrusted text stays text: the markup in a crash message is shown, never parsed.
  await expect(findings.nth(0)).toContainText('<img src=x onerror=alert(1)>');
  await expect(block.locator('.mobile-finding img')).toHaveCount(0);
});

test('a passing mobile run lists every device with all flows passing and no findings', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url(MOBILE_RUN_IDS.passing));
  const block = page.locator('.block', { has: page.getByRole('heading', { name: 'Mobile app' }) });
  await expect(block).toContainText('3 devices, 6 flows run');
  await expect(block.locator('.mobile-counts')).toContainText('0 crashes');
  await expect(block.getByRole('table', { name: 'Devices' }).getByRole('row')).toHaveCount(4);
  for (const name of ['pixel-34 (android)', 'tablet-33 (android)', 'iphone-15 (ios)']) {
    const rows = block.getByRole('table', { name: `Flows on ${name}` }).locator('tbody tr');
    await expect(rows).toHaveCount(2);
    await expect(rows.getByText('Pass', { exact: true })).toHaveCount(2);
  }
  await expect(block.locator('.mobile-finding')).toHaveCount(0);
  await expect(block.getByText('First findings')).toHaveCount(0);
});

test('a verdict without mobile facts has no mobile block', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url(RUN_IDS.storefront));
  await expect(page.locator('.doc').first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Mobile app' })).toHaveCount(0);
});

test('the screenshots are grouped by device, and the viewer follows that order', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url(MOBILE_RUN_IDS.passing, 'evidence'));
  const titles = page.locator('.shot-group__title');
  await expect(titles).toHaveText([
    'Screenshots from pixel-34 (android) 4',
    'Screenshots from tablet-33 (android) 1',
    'Screenshots from iphone-15 (ios) 1',
  ]);
  const ios = page.locator('.shot-group', { has: page.getByRole('heading', { name: /iphone-15/ }) });
  await ios.getByRole('button', { name: 'Open login [ios iphone-15]' }).click();
  const box = page.getByRole('dialog', { name: 'Screenshot viewer' });
  await expect(box.getByText('6 of 6')).toBeVisible();
  await expect(box).toContainText('login [ios iphone-15]');
  await page.keyboard.press('ArrowLeft');
  await expect(box.getByText('5 of 6')).toBeVisible();
  await expect(box).toContainText('login [android tablet-33]');
});

test('screenshots that name no device come last, under their own heading', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url(MOBILE_RUN_IDS.failing, 'evidence'));
  await expect(page.locator('.shot-group__title')).toHaveText([
    'Screenshots from pixel-34 (android) 2',
    'Other screenshots 1',
  ]);
  // A web run keeps its single, ungrouped list.
  await page.goto(url(RUN_IDS.storefront, 'evidence'));
  await expect(page.locator('.shot-group')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Open / })).toHaveCount(6);
});

test('the mobile verdict and the grouped screenshots read in Bahasa Indonesia', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await prefer(page, { locale: 'id' });
  await page.goto(url(MOBILE_RUN_IDS.failing));
  const block = page.locator('.block', { has: page.getByRole('heading', { name: 'Aplikasi seluler' }) });
  await expect(block).toContainText('2 perangkat, 2 alur dijalankan');
  await expect(block.locator('.mobile-counts')).toContainText('1 masalah aksesibilitas');
  await expect(block.getByRole('table', { name: 'Perangkat' })).toContainText(
    'Tidak berjalan: iOS simulators need macOS',
  );
  await expect(block.getByRole('table', { name: 'Alur di pixel-34 (android)' })).toContainText('Gagal');
  await expect(block.locator('.mobile-finding').nth(1)).toContainText('Tanpa label');
  await page.goto(url(MOBILE_RUN_IDS.failing, 'evidence'));
  await expect(page.locator('.shot-group__title').first()).toContainText('Tangkapan layar dari pixel-34 (android)');
  await expect(page.locator('.shot-group__title').nth(1)).toContainText('Tangkapan layar lainnya');
});

test('a phone-width run page has no sideways scroll and no axe violations', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.setViewportSize({ width: 360, height: 740 });
  for (const path of [url(MOBILE_RUN_IDS.failing), url(MOBILE_RUN_IDS.failing, 'evidence')]) {
    await page.goto(path);
    await page.locator('h1').first().waitFor();
    await page.waitForLoadState('networkidle');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, path).toBeLessThanOrEqual(0);
    await expectAccessible(page);
  }
});
