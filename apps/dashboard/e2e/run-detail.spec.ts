import { CI_RUN_ID, RUN_IDS } from './support/fixtures.ts';
import { expect, prefer, test } from './support/test.ts';

const url = (id: string) => `/p/toko-kopi/runs/${id}`;

test.beforeEach(async ({ page }) => {
  await prefer(page, { locale: 'en' });
});

test('a gate run shows its verdict, failures and screenshots; the lightbox moves with the keyboard', async ({
  page,
  api,
}) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url(RUN_IDS.storefront));
  await expect(page.getByRole('heading', { name: 'gate storefront/uat', level: 1 })).toBeVisible();
  await expect(page.locator('.run-head').getByText('Failed', { exact: true })).toBeVisible();
  await expect(page.getByText('Signed by runner ci-linux-1')).toBeVisible();
  await expect(page.getByText('pays with a saved card', { exact: false }).first()).toBeVisible();
  await expect(page.getByText('POST /api/payments 402 CARD_DECLINED')).toBeVisible();

  const thumbs = page.getByRole('button', { name: /^Open / });
  await expect(thumbs).toHaveCount(6);
  await thumbs.nth(0).click();
  const box = page.getByRole('dialog', { name: 'Screenshot viewer' });
  await expect(box).toBeVisible();
  await expect(box.getByText('1 of 6')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(box.getByText('2 of 6')).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(box.getByText('6 of 6')).toBeVisible();
  const img = box.locator('img');
  await expect(img).toHaveAttribute('src', /^\/api\/v1\/runs\/[0-9a-f-]+\/files\/[0-9a-f]{64}$/);
  expect(await img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(box).toBeHidden();
  await expect(thumbs.nth(0)).toBeFocused();
});

test('HTML reports, XML and traces are downloads only; logs can be read as text', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(`${url(RUN_IDS.storefront)}?tab=evidence`);
  const files = page.locator('.files');
  await expect(files.locator('.file__name', { hasText: 'index.html' })).toBeVisible();
  await expect(page.locator('iframe, object, embed')).toHaveCount(0);
  const report = files.locator('.file', { hasText: 'index.html' });
  await expect(report.getByText('Download only: never opened in the dashboard.')).toBeVisible();
  await expect(report.getByRole('link', { name: /Download/ })).toHaveAttribute('href', /\?download=true$/);
  await expect(report.getByRole('button', { name: 'View' })).toHaveCount(0);

  const log = files.locator('.file', { hasText: 'test.log' });
  await log.getByRole('button', { name: 'View' }).click();
  await expect(log.locator('pre')).toContainText('[SF-204] pays with a saved card');
  // The report's script is never executed or rendered.
  await expect(page.getByText('never runs in the dashboard')).toHaveCount(0);
});

test('a stakeholder approves a run with a comment and it shows in the history', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url(RUN_IDS.decision));
  await expect(page.getByRole('heading', { name: 'Merge decision' })).toBeVisible();
  await expect(page.getByText('payments: the guard found a weakened expectation', { exact: false })).toBeVisible();
  await page.getByRole('radio', { name: 'Approve' }).click();
  await page.getByLabel(/Comment/).fill('Reviewed the refund test change with Dewi: intended.');
  await page.getByRole('button', { name: 'Approve this run' }).click();
  await expect(page.getByText('Approved.')).toBeVisible();
  await expect(page.locator('.history')).toContainText('Budi Santoso approved');
  await expect(page.locator('.history')).toContainText('Reviewed the refund test change');
  expect(api.csrfMisses).toEqual([]);
  const run = api.runs.find((r) => r.id === RUN_IDS.decision);
  expect(run?.approval).toBe('approved');
});

test('rejecting needs a comment', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url(RUN_IDS.resources));
  await expect(page.getByText('p95 of POST /api/orders went from 41 ms to 63 ms', { exact: false })).toBeVisible();
  await expect(page.getByText('Needs a person', { exact: true }).first()).toBeVisible();
  await page.getByRole('radio', { name: 'Reject' }).click();
  await page.getByRole('button', { name: 'Reject this run' }).click();
  await expect(page.getByText('Write what must change before rejecting.')).toBeVisible();
  await page.getByLabel(/Comment/).fill('Too slow for checkout peaks.');
  await page.getByRole('button', { name: 'Reject this run' }).click();
  await expect(page.locator('.history')).toContainText('Budi Santoso rejected');
});

test('the uploader of a manual result cannot sign it off', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  await page.goto(url(RUN_IDS.manual));
  await expect(page.locator('.run-head').getByText('Manual result — not verified')).toBeVisible();
  await expect(page.getByText('You uploaded this manual result, so someone else must sign it off.')).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Approve' })).toHaveCount(0);
});

test('an engineer sees why they cannot sign off', async ({ page, api }) => {
  api.signInAs('agus@tokokopi.example');
  await page.goto(url(RUN_IDS.guard));
  await expect(page.getByText('Your role here is Engineer.', { exact: false })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Approve' })).toHaveCount(0);
});

test('consistency warnings and revoked runners are called out', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url(RUN_IDS.inconsistent));
  await expect(page.getByText('The server found disagreements in this evidence')).toBeVisible();
  await expect(page.getByText('the manifest says passed, but payments/verdict.json says fail')).toBeVisible();
  await expect(page.locator('.run-head').getByText('Evidence names commit a1b2c3d, CI ran 0d1e2f3')).toBeVisible();
  // Links chosen by whoever pushed the evidence show where they go.
  await expect(page.getByRole('link', { name: /verify.*ci\.example\.com/ })).toHaveAttribute('rel', /noopener/);
  await page.goto(url(RUN_IDS.revoked));
  await expect(page.getByText('Runner old-jenkins has since been revoked.', { exact: false })).toBeVisible();
});

test('mutation and guard reports render their findings; any document opens as JSON', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url(RUN_IDS.mutation));
  await expect(page.getByText('Add a test that orders exactly 10 cups', { exact: false })).toBeVisible();
  await expect(page.locator('.score__value')).toHaveText('71%');
  await page.goto(url(RUN_IDS.guard));
  await expect(page.getByText('tests-weakened').first()).toBeVisible();
  await page.getByRole('tab', { name: /Documents/ }).click();
  await expect(page).toHaveURL(/tab=documents/);
  await expect(page.getByRole('group', { name: 'payments/guard.json' })).toContainText('"vgate.guard/1"');
});

test('a missing run says so', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url('00000000-0000-4000-8000-000000000000'));
  await expect(page.getByText('This page does not exist.')).toBeVisible();
});

test('documents the server did not inline are fetched when small enough, else offered as a download', async ({
  page,
  api,
}) => {
  api.signInAs('budi@tokokopi.example');
  // The mutation report is not inlined: the Summary fetches it through the file URL and renders it as usual.
  await page.goto(url(RUN_IDS.mutation));
  await expect(page.getByText('Add a test that orders exactly 10 cups', { exact: false })).toBeVisible();
  expect(api.calls.some((c) => /^GET \/runs\/[^/]+\/files\/[0-9a-f]{64}$/.test(c))).toBe(true);
  await page.getByRole('tab', { name: 'Documents (1)' }).click();
  const doc = page.locator('.doc', { hasText: 'orders/mutation.json' });
  await expect(doc).toContainText('Larger than 256 KiB');
  await doc.getByRole('button', { name: 'View as data' }).click();
  await expect(doc.getByRole('group', { name: 'orders/mutation.json' })).toContainText('"vgate.mutation/1"');

  // A 6 MiB document is never fetched into the page: download only.
  await page.goto(`${url(RUN_IDS.decision)}?tab=documents`);
  const huge = page.locator('.doc', { hasText: 'decision-history.json' });
  await expect(huge).toContainText('Too large to show here. Download it to read it.');
  await expect(huge).toContainText('6 MB');
  await expect(huge.getByRole('button', { name: 'View as data' })).toHaveCount(0);
  await expect(huge.getByRole('link', { name: /Download/ })).toHaveAttribute('href', /\?download=true$/);
  await expect(page.getByRole('tab', { name: 'Documents (2)' })).toBeVisible();
});

test('links the server and the CLI build (/projects/<slug>/runs/<id>) open the run', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(`/projects/toko-kopi/runs/${RUN_IDS.storefront}?tab=evidence`);
  await expect(page).toHaveURL(new RegExp(`/p/toko-kopi/runs/${RUN_IDS.storefront}\\?tab=evidence$`));
  await expect(page.getByRole('heading', { name: 'gate storefront/uat', level: 1 })).toBeVisible();
});

test('a run pushed with a CI credential shows the identity and the OIDC claims of the job', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(url(CI_RUN_ID));
  await expect(page.getByRole('heading', { name: 'gate orders/sit', level: 1 })).toBeVisible();
  await expect(
    page.locator('.run-head__origin').getByText('Pushed by CI identity orders deploy pipeline'),
  ).toBeVisible();
  // The signed runner line stays (the credential is a signed runner underneath), the claims are text, never links.
  const claims = page.getByRole('region', { name: 'Pushed from CI' });
  await expect(claims).toContainText('orders deploy pipeline');
  await expect(claims).toContainText('tokokopi/orders');
  await expect(claims).toContainText('refs/heads/main');
  await expect(claims).toContainText('tokokopi/orders/.github/workflows/deploy.yml@refs/heads/main');
  await expect(claims).toContainText('48210377');
  await expect(claims).toContainText('dewi-lestari');
  await expect(claims.locator('a')).toHaveCount(0);
  // A run from an ordinary runner has no such panel.
  await page.goto(url(RUN_IDS.storefront));
  await expect(page.getByRole('region', { name: 'Pushed from CI' })).toHaveCount(0);
});

test('a CI run reads in Bahasa Indonesia', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await prefer(page, { locale: 'id' });
  await page.goto(url(CI_RUN_ID));
  await expect(page.getByRole('region', { name: 'Dikirim dari CI' })).toContainText('Identitas CI');
  await expect(page.getByText('Dikirim oleh identitas CI orders deploy pipeline')).toBeVisible();
});
