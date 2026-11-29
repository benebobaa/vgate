/** M2a: changes, KPIs, incidents and the GitHub integration, against the mocked API. */
import { RUN_IDS, kpisFixture } from './support/fixtures.ts';
import { expect, prefer, test } from './support/test.ts';

test.beforeEach(async ({ page, api }) => {
  api.signInAs('rina@tokokopi.example');
  await prefer(page, { locale: 'en' });
});

test('the overview shows the five KPIs, each explained, and a weekly trend with a table view', async ({ page }) => {
  await page.goto('/p/toko-kopi');
  const kpis = page.locator('.kpis--changes');
  await expect(kpis.locator('.kpi')).toHaveCount(5);
  const tile = (label: string) => kpis.locator('.kpi', { has: page.locator('.kpi__label', { hasText: label }) });
  await expect(tile('Accepted changes').locator('.kpi__value')).toHaveText('44');
  await expect(tile('Accepted changes')).toContainText('44 of 52 changes that started in this period (85%)');
  await expect(tile('Human review per accepted change').locator('.kpi__value')).toHaveText('2.6h');
  await expect(tile('Human review per accepted change')).toContainText('59% needed nobody at all');
  await expect(tile('Rework rate')).toContainText('redone with new code after a failure or a needed person');
  await expect(tile('Accepted changes')).toContainText(
    "every service's latest decision passed or was approved; a rejection holds until a newer decision is approved",
  );
  await expect(tile('Rework rate').locator('.kpi__value')).toHaveText('21%');
  await expect(tile('Reverts and escaped defects').locator('.kpi__value')).toHaveText('1 / 2');
  await expect(tile('Cost per accepted change').locator('.kpi__value')).toHaveText('$1.08');

  const trend = page.locator('section', { has: page.getByRole('heading', { name: 'Changes per week' }) });
  await expect(trend.getByRole('img', { name: /Changes per week/ })).toBeVisible();
  await trend.getByRole('button', { name: 'Show as table' }).click();
  await expect(trend.locator('tbody tr')).toHaveCount(8);
  await expect(trend.locator('thead')).toContainText('Escaped defects');

  await page.getByRole('group', { name: 'Language' }).getByRole('button', { name: 'ID' }).click();
  await expect(page.getByText('Perubahan diterima', { exact: true })).toBeVisible();
  await expect(page.getByText('Biaya per perubahan diterima', { exact: true })).toBeVisible();
});

test('cost nobody measured reads "Not measured", never $0; empty ratios read as a dash', async ({ page, api }) => {
  api.kpis = {
    ...kpisFixture(30),
    accepted: 0,
    acceptanceRate: 0,
    reworkRate: null,
    humanReview: { medianHours: null, unattendedShare: null },
    cost: { totalUsd: 0, perAcceptedChangeUsd: null, measuredChanges: 0 },
  };
  await page.goto('/p/toko-kopi');
  const kpis = page.locator('.kpis--changes');
  await expect(kpis).toContainText('Not measured');
  await expect(kpis).toContainText('No run in this period reported what it cost.');
  await expect(kpis).not.toContainText('$0');
  await expect(kpis.locator('.kpi', { hasText: 'Rework rate' }).locator('.kpi__value')).toHaveText('—');
  await expect(kpis).toContainText('No change was accepted in this period.');
  await expect(page.getByRole('heading', { name: 'Cost per week' })).toHaveCount(0);
});

test('changes filter by state in the URL and open to the whole story of one change', async ({ page }) => {
  await page.goto('/p/toko-kopi/changes');
  await expect(page.getByText('a rejection holds until a newer decision is approved', { exact: false })).toBeVisible();
  await page.getByRole('group', { name: 'State' }).getByRole('button', { name: 'Accepted' }).click();
  await expect(page).toHaveURL(/state=accepted/);
  const rows = page.locator('.change');
  await expect(rows.first()).toBeVisible();
  for (const badges of await rows.locator('.change__badges').allTextContents()) expect(badges).toContain('Accepted');
  await expect(page.locator('.change', { hasText: 'revert bulk pricing' })).toContainText('Revert');
  await expect(page.locator('.change', { hasText: 'decide #283' })).toContainText('Needed nobody');

  await page.getByRole('group', { name: 'State' }).getByRole('button', { name: 'All' }).click();
  await page.getByRole('link', { name: 'decide #318 bulk discount' }).click();
  await expect(page).toHaveURL(/\/changes\/pr-318$/);
  await expect(page.getByRole('heading', { name: 'decide #318 bulk discount', level: 1 })).toBeVisible();
  const times = await page
    .locator('.timeline time')
    .evaluateAll((els) => els.map((e) => e.getAttribute('datetime') ?? ''));
  expect(times.length).toBeGreaterThan(3);
  expect([...times].sort()).toEqual(times);
  await expect(page.locator('.timeline__item').last()).toContainText('decide #318 bulk discount');
  await expect(page.getByText('Bulk discount applied twice for 20+ cups')).toBeVisible();
  await page.locator('.timeline__item').last().getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`/runs/${RUN_IDS.decision}$`));
  // The run links back to its change and shows what producing it cost.
  await expect(page.locator('.run-head .facts')).toContainText('pr-318');
  await expect(page.locator('.run-head .facts')).toContainText('$1.84');
  await expect(page.locator('.run-head .facts')).toContainText('412,000 in, 38,000 out tokens');
});

test('an escaped defect is recorded with a safe link and a change, then resolved with its regression test', async ({
  page,
  api,
}) => {
  await page.goto('/p/toko-kopi/incidents');
  await page.getByRole('button', { name: 'Record an escaped defect' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Record an escaped defect' });
  await dialog.getByLabel('What went wrong').fill('QRIS payment timed out at checkout');
  await dialog.getByLabel('Severity').selectOption('critical');
  await dialog.getByLabel(/Change that introduced it/).selectOption({ label: '#318 decide #318 bulk discount' });
  await dialog.getByLabel(/Ticket or postmortem/).fill('javascript:alert(1)');
  await dialog.getByRole('button', { name: 'Record an escaped defect' }).click();
  await expect(dialog.getByText('Use an http:// or https:// link.')).toBeVisible();
  await dialog.getByLabel(/Ticket or postmortem/).fill('https://tickets.tokokopi.example/SHOP-530');
  await dialog.getByRole('button', { name: 'Record an escaped defect' }).click();
  await expect(page.getByText('Incident recorded.')).toBeVisible();
  const item = page.locator('.incident', { hasText: 'QRIS payment timed out' });
  await expect(item).toContainText('Critical');
  await expect(item).toContainText('tickets.tokokopi.example');
  expect(api.incidents[0]).toMatchObject({
    changeId: 'pr-318',
    severity: 'critical',
    link: 'https://tickets.tokokopi.example/SHOP-530',
  });

  await item.getByLabel(/Regression test/).fill('[INC-3] QRIS checkout retries before timing out');
  await item.getByRole('button', { name: 'Save test' }).click();
  await expect(page.getByText('Regression test saved.')).toBeVisible();
  await item.getByRole('button', { name: /Mark resolved/ }).click();
  await expect(item).toContainText('Resolved');
  expect(api.incidents[0]).toMatchObject({
    status: 'resolved',
    regressionTest: '[INC-3] QRIS checkout retries before timing out',
  });
});

test('a stakeholder reads incidents but cannot record them', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto('/p/toko-kopi/incidents');
  await expect(page.getByText('Stakeholders read incidents', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Record an escaped defect' })).toHaveCount(0);
  await expect(page.getByText('Bulk discount applied twice for 20+ cups')).toBeVisible();
});

test('GitHub is connected with a write-only token; a server without a secret key says what to do', async ({
  page,
  api,
}) => {
  await page.goto('/p/toko-kopi/settings/integrations');
  await expect(page.getByText('Not connected')).toBeVisible();
  await expect(page.getByText('“Commit statuses: write”', { exact: false })).toBeVisible();
  await page.getByLabel('Repository').fill('toko-kopi/shop');
  await page.getByLabel('Fine-grained token').fill('github_pat_11ABCDEFG0123456789abcdef');
  await expect(page.getByLabel('Fine-grained token')).toHaveAttribute('type', 'password');

  api.secretKeyMissing = true;
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByText('Its administrator must set VGATE_SECRET_KEY', { exact: false })).toBeVisible();

  api.secretKeyMissing = false;
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByText('Connected to toko-kopi/shop')).toBeVisible();
  await expect(page.getByLabel('Fine-grained token')).toHaveValue('');
  expect(api.githubToken).toBe('github_pat_11ABCDEFG0123456789abcdef');
  await expect(page.getByText('github_pat_')).toHaveCount(0);

  await page.getByRole('button', { name: 'Disconnect' }).click();
  await page.getByRole('dialog', { name: 'Disconnect' }).getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByText('Not connected')).toBeVisible();
  expect(api.githubToken).toBeNull();
});

test('the changes feed never shows a change twice when one moves to the top between pages', async ({ page, api }) => {
  api.changePageSize = 5;
  await page.goto('/p/toko-kopi/changes');
  await expect(page.locator('.change')).toHaveCount(5);
  // A new run lands on a change from a later page: it jumps to the top, shifting the feed by one.
  const moved = api.runs.find((r) => r.change?.id === 'pr-295');
  if (!moved) throw new Error('fixture change pr-295 missing');
  api.runs.unshift({ ...moved, id: '7a1e0c00-0000-4000-8000-0000000009a1', receivedAt: new Date().toISOString() });
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.locator('.change')).toHaveCount(9);
  const ids = await page.locator('.change__title').evaluateAll((els) => els.map((e) => e.getAttribute('href')));
  expect(new Set(ids).size).toBe(ids.length);
});

test('a change with only manual runs is listed with a hint that the KPIs leave it out', async ({ page }) => {
  await page.goto('/p/toko-kopi/changes');
  const manual = page.locator('.change', { hasText: 'Manual check payments #7' });
  await expect(manual).toContainText('Manual only');
  await expect(manual.locator('.badge--manual-only')).toHaveAttribute('title', /not counted in the KPIs/);
  await expect(page.locator('.change', { hasText: 'decide #283' }).locator('.badge--manual-only')).toHaveCount(0);
});

test('a change waits for a service that decided on an earlier commit; a QA lead acknowledges it with a reason', async ({
  page,
  api,
}) => {
  api.signInAs('dewi@tokokopi.example');
  await page.goto('/p/toko-kopi/changes/pr-330');
  const head = page.locator('section', { has: page.getByRole('heading', { name: 'Decisions on the current commit' }) });
  await expect(page.locator('.change-head')).toContainText('Open');
  const orders = head.locator('.head-group', { hasText: 'orders' });
  await expect(orders).toContainText('Missing on this commit');
  await expect(orders).toContainText('Waiting for orders · pr on this commit');
  await expect(orders.getByRole('link')).toHaveCount(0);
  const payments = head.locator('.head-group', { hasText: 'payments' });
  await expect(payments).toContainText('Clear');
  await expect(payments.getByRole('link', { name: /Open the decision/ })).toHaveAttribute(
    'href',
    `/p/toko-kopi/runs/${RUN_IDS.pr330payments}`,
  );

  await head.getByRole('button', { name: 'Acknowledge missing services' }).click();
  const dialog = page.getByRole('dialog', { name: 'Acknowledge missing services' });
  await expect(dialog).toContainText('only if they will not decide again');
  await expect(dialog).toContainText('orders · pr');
  await dialog.getByRole('button', { name: 'Acknowledge and approve' }).click();
  await expect(dialog.getByText('Say why they will not decide again.')).toBeVisible();
  await dialog
    .getByLabel(/Why they will not decide again/)
    .fill('Refunds moved into payments; orders no longer runs this check.');
  await dialog.getByRole('button', { name: 'Acknowledge and approve' }).click();
  await expect(page.getByText('Missing services acknowledged.')).toBeVisible();
  await expect(page.locator('.change-head')).toContainText('Accepted');
  // Acknowledged groups drop off the head; the trail is the approval in the sign-off history.
  await expect(head.locator('.head-group', { hasText: 'orders' })).toHaveCount(0);
  const approval = api.runs.find((r) => r.id === RUN_IDS.pr330payments)?.approvals.at(-1);
  expect(approval).toMatchObject({ decision: 'approve', acknowledgesMissing: true });
  expect(api.csrfMisses).toEqual([]);

  // The acknowledgement is part of the sign-off history.
  await payments.getByRole('link', { name: /Open the decision/ }).click();
  await expect(page.locator('.history')).toContainText('Acknowledged missing services');
  await expect(page.locator('.history')).toContainText('Refunds moved into payments');
});

test('only QA leads and admins see the acknowledgement', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto('/p/toko-kopi/changes/pr-330');
  await expect(page.getByText('Missing on this commit')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Acknowledge missing services' })).toHaveCount(0);
});
