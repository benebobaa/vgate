/**
 * Acceptance criteria (docs/criteria.md): the project's Criteria page, a release's criteria per stage, the printed
 * report and the CSV, the `requireCriteria` switch of a stage, and manual runs that name the criteria they evidence.
 * The mocked server follows the contract (support/mock-api.ts, support/criteria.ts); `apiCall` checks the rules the
 * interface only explains. Everything is invented: a coffee shop with an orders and a payments service.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { criterion, service, sum } from './support/criteria.ts';
import { RUN_IDS } from './support/fixtures.ts';
import { apiCall, expect, prefer, test } from './support/test.ts';

const CRITERIA = '/p/toko-kopi/criteria';
const release = (version: string) => `/p/toko-kopi/releases/${encodeURIComponent(version)}`;
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' });
const kpi = (page: Page, label: string) =>
  page
    .locator('.crit-headline .kpi')
    .filter({ has: page.locator('.kpi__label', { hasText: new RegExp(`^${label}$`) }) });
const card = (page: Page, id: string) => page.locator('.crit').filter({ has: page.getByText(id, { exact: true }) });
const shown = (page: Page) => page.locator('.crit__id');

test.beforeEach(async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  await prefer(page, { locale: 'en' });
});

/** A small RFC 4180 reader, so a test can look at every cell of an exported file. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------- the Criteria page

test.describe('the Criteria page', () => {
  test('is in the sidebar, and shows the headline numbers with the manual share', async ({ page }) => {
    await page.goto('/p/toko-kopi');
    await nav(page).getByRole('link', { name: 'Criteria' }).click();
    await expect(page).toHaveURL(CRITERIA);
    await expect(page.getByRole('heading', { name: 'Acceptance criteria', level: 1 })).toBeVisible();
    await expect(kpi(page, 'Accepted')).toContainText('6');
    await expect(kpi(page, 'Proven automatically')).toContainText('2');
    await expect(kpi(page, 'Manual share')).toContainText('33%');
    await expect(kpi(page, 'Untested')).toContainText('1');
    await expect(kpi(page, 'Failed')).toContainText('1');
    await expect(page.getByText('Showing 8 of 8 criteria')).toBeVisible();
  });

  test('lists each service with its run, commit, digest and the stories under it', async ({ page }) => {
    await page.goto(CRITERIA);
    const orders = page.getByRole('region', { name: 'orders', exact: true });
    await expect(orders.getByRole('heading', { name: 'CHECKOUT: Customers can pay for their cart' })).toBeVisible();
    await expect(orders.getByRole('heading', { name: 'REFUND: Customers can get their money back' })).toBeVisible();
    await expect(orders).toContainText('4 accepted: 1 passed, 1 manual, 1 untested, 1 failed');
    await expect(orders.getByRole('link', { name: /^7a1e0c00/ })).toHaveAttribute(
      'href',
      `/p/toko-kopi/runs/${RUN_IDS.pr330orders}`,
    );
    await expect(orders.locator('dd code').first()).toBeVisible();
    await expect(page.getByRole('region', { name: 'payments', exact: true })).toContainText('PAYMENT-AC1');
  });

  test('shows a criterion’s state in words, its priority, its tests and a link to the run', async ({ page }) => {
    await page.goto(CRITERIA);
    const ac1 = card(page, 'CHECKOUT-AC1');
    await expect(ac1.locator('.crit-state')).toHaveText('Passed');
    await expect(ac1).toContainText('Accepted');
    await expect(ac1).toContainText('High');
    await expect(ac1.getByText('[CHECKOUT-AC1] paying a cart creates an order')).toBeVisible();
    await expect(ac1).toContainText('tests/checkout.spec.ts');
    await expect(ac1.getByRole('link', { name: /Open run/ })).toHaveAttribute(
      'href',
      `/p/toko-kopi/runs/${RUN_IDS.pr330orders}`,
    );
    await expect(card(page, 'REFUND-AC1').locator('.crit-state')).toHaveText('Failed');
    await expect(card(page, 'REFUND-AC1').locator('.badge', { hasText: 'Failed' })).toHaveCount(2); // its state, and its failing test
    await expect(card(page, 'CHECKOUT-AC3').locator('.crit-state')).toHaveText('Untested');
    await expect(card(page, 'CHECKOUT-AC3')).toContainText('Skipped');
    await expect(card(page, 'CHECKOUT-AC4').locator('.crit-state')).toHaveText('Draft');
    await expect(card(page, 'REFUND-AC2').locator('.crit-state')).toHaveText('Retired');
    const manual = card(page, 'CHECKOUT-AC2');
    await expect(manual.locator('.crit-state')).toHaveText('Manual');
    await expect(manual).toContainText('Why it is manual: needs a physical 3-D Secure device until M8');
    await expect(manual).toContainText('No test carries this id.');
    // State has an accessible name of its own: an icon and a word, never colour alone.
    await expect(manual.locator('.crit-state svg')).toHaveCount(1);
  });

  test('renders Given, When and Then as text with their line breaks, never as HTML', async ({ page }) => {
    await page.goto(CRITERIA);
    const title = await page.title();
    const then = card(page, 'REFUND-AC1').locator('.crit__gwt dd').nth(2);
    await expect(then).toContainText('<img src=x onerror="document.title=1">');
    await expect(then).toContainText('(line two)');
    await expect(page.locator('.crit img')).toHaveCount(0);
    expect(await page.title()).toBe(title);
    expect(await then.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe('pre-wrap');
    expect(await then.evaluate((el) => el.textContent?.includes('\n'))).toBe(true);
  });

  test('links a ticket only when its URL is http(s), safely, and shows it as text otherwise', async ({ page }) => {
    await page.goto(CRITERIA);
    const link = page.getByRole('link', { name: /SHOP-412/ }).first();
    await expect(link).toHaveAttribute('href', 'https://tracker.tokokopi.example/browse/SHOP-412');
    await expect(link).toHaveAttribute('target', '_blank');
    expect(await link.getAttribute('rel')).toContain('noopener');
    expect(await link.getAttribute('rel')).toContain('noreferrer');
    // SHOP-455's link is javascript: : the ticket is still named, as plain text.
    await expect(page.getByText('SHOP-455')).toBeVisible();
    await expect(page.getByRole('link', { name: /SHOP-455/ })).toHaveCount(0);
    await expect(page.locator('a[href^="javascript:" i]')).toHaveCount(0);
    for (const href of await page
      .locator('a[target="_blank"]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('href'))))
      expect(href).toMatch(/^https?:\/\//);
  });

  test('warns about tests whose id no criteria file declares', async ({ page }) => {
    await page.goto(CRITERIA);
    const warning = page.getByRole('alert').filter({ hasText: 'no criteria file declares' });
    await expect(warning).toContainText('CHECKOUT-AC9');
    await expect(warning).toContainText('[CHECKOUT-AC9] a typo in a tag');
  });

  test('says so when a service’s newest gate run carries no criteria, instead of hiding it', async ({ page }) => {
    await page.goto(CRITERIA);
    await expect(page.getByRole('region', { name: 'storefront', exact: true })).toContainText(
      'The newest gate run for this service carries no criteria.',
    );
  });

  test('filters by state, status, story and text, keeps the headline whole, and keeps the filters in the URL', async ({
    page,
  }) => {
    await page.goto(CRITERIA);
    await page.getByLabel('State', { exact: true }).selectOption('failed');
    await expect(shown(page)).toHaveText(['REFUND-AC1']);
    await expect(page).toHaveURL(/state=failed/);
    await expect(page.getByText('Showing 1 of 8 criteria')).toBeVisible();
    // The headline is the server's, for the whole branch: a filter never changes what is counted.
    await expect(kpi(page, 'Accepted')).toContainText('6');
    await page.getByLabel('State', { exact: true }).selectOption('');
    await page.getByLabel('Status', { exact: true }).selectOption('draft');
    await expect(shown(page)).toHaveText(['CHECKOUT-AC4']);
    await page.getByLabel('Status', { exact: true }).selectOption('');
    await page.getByLabel('Story', { exact: true }).selectOption('PAYMENT');
    await expect(shown(page)).toHaveText(['PAYMENT-AC1', 'PAYMENT-AC2']);
    await expect(page.getByRole('region', { name: 'orders', exact: true })).toHaveCount(0);
    await page.getByLabel('Story', { exact: true }).selectOption('');
    await page.getByLabel('Search').fill('COUPON');
    await expect(shown(page)).toHaveText(['CHECKOUT-AC3']);
    await page.getByLabel('Search').fill('shop-501');
    await expect(shown(page)).toHaveText(['PAYMENT-AC1', 'PAYMENT-AC2']);
    await page.getByLabel('Search').fill('refund-ac1');
    await expect(shown(page)).toHaveText(['REFUND-AC1']);
    await page.reload();
    await expect(page.getByLabel('Search')).toHaveValue('refund-ac1');
    await expect(shown(page)).toHaveText(['REFUND-AC1']);
  });

  test('says nothing matches, and clears the filters', async ({ page }) => {
    await page.goto(CRITERIA);
    await page.getByLabel('Search').fill('no such text anywhere');
    await expect(page.getByText('No criterion matches these filters.')).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).first().click();
    await expect(shown(page)).toHaveCount(8);
    await expect(page.getByLabel('Search')).toHaveValue('');
  });

  test('asks the server for the branch and the service chosen', async ({ page }) => {
    await page.goto(CRITERIA);
    const request = page.waitForRequest((r) => /\/criteria\?.*service=payments/.test(r.url()));
    await page.getByLabel('Service', { exact: true }).selectOption('payments');
    expect(new URL((await request).url()).searchParams.get('branch')).toBe('main');
    await expect(shown(page)).toHaveText(['PAYMENT-AC1', 'PAYMENT-AC2']);
    await expect(kpi(page, 'Accepted')).toContainText('2');
    await page.getByLabel('Service', { exact: true }).selectOption('');
    const other = page.waitForRequest((r) => /\/criteria\?.*branch=develop/.test(r.url()));
    await page.getByLabel('Branch').fill('develop');
    await page.getByRole('button', { name: 'Show' }).click();
    await other;
    await expect(page).toHaveURL(/branch=develop/);
  });

  test('explains how to add criteria when a branch has none, and never shows 0 % manual', async ({ page }) => {
    await page.goto(`${CRITERIA}?branch=develop`);
    await expect(page.getByText('No criteria on this branch yet.')).toBeVisible();
    await expect(page.getByText('docs/criteria.md')).toBeVisible();
    await expect(page.getByText('criteria/<STORY>.yaml', { exact: false })).toBeVisible();
    await expect(kpi(page, 'Accepted')).toContainText('0');
    await expect(kpi(page, 'Manual share')).toContainText('—');
    await expect(kpi(page, 'Manual share')).toContainText('No accepted criteria yet');
    await expect(kpi(page, 'Manual share')).not.toContainText('%');
    await expect(kpi(page, 'Manual share')).not.toContainText('NaN');
  });

  test('flags an answer that calls a criterion passed with no test behind it', async ({ page, api }) => {
    const liar = criterion('SHOP-AC1', {
      given: 'a customer',
      when: 'the customer pays',
      then: 'an order exists',
      tests: [{ title: '[SHOP-AC9] a test for another criterion', file: null, outcome: 'passed' }],
      state: 'passed',
    });
    const stories = [{ story: 'SHOP', title: 'Shop', ticket: null, url: null, file: null, criteria: [liar] }];
    const orders = service('orders', stories, { runId: RUN_IDS.pr330orders, commitSha: 'c0ffee1' });
    api.projectCriteriaOverride = { branch: 'main', services: [orders], totals: sum([orders]) };
    await page.goto(CRITERIA);
    await expect(page.getByRole('alert').filter({ hasText: 'This answer contradicts itself' })).toContainText(
      'orders SHOP-AC1',
    );
    await expect(card(page, 'SHOP-AC1')).toContainText('Not backed by its tests');
  });

  test('is read-only and open to every member, a stakeholder too', async ({ page, api }) => {
    api.signInAs('budi@tokokopi.example');
    await page.goto(CRITERIA);
    await expect(shown(page)).toHaveCount(8);
    await expect(page.getByRole('button', { name: /accept|edit|delete/i })).toHaveCount(0);
  });

  test('is in Bahasa Indonesia too', async ({ page, api }) => {
    await prefer(page, { locale: 'id' });
    api.setLocales('id');
    await page.goto(CRITERIA);
    await expect(page.getByRole('heading', { name: 'Kriteria penerimaan', level: 1 })).toBeVisible();
    await expect(kpi(page, 'Porsi manual')).toContainText('33%');
    await expect(card(page, 'REFUND-AC1').locator('.crit-state')).toHaveText('Gagal');
    await expect(card(page, 'REFUND-AC1')).toContainText('Diketahui');
    await expect(card(page, 'CHECKOUT-AC2')).toContainText('Mengapa manual');
  });
});

// ---------------------------------------------------------------------------------------------- a release's criteria

test.describe('a release’s acceptance criteria', () => {
  const section = (page: Page) => page.locator('section#criteria');
  const stage = (page: Page, name: string) =>
    section(page)
      .locator('.crit-stage')
      .filter({ has: page.getByRole('heading', { name: `Criteria at ${name}` }) });

  test('shows, per stage, whether the rule is met, why not, and the services’ gate runs and digests', async ({
    page,
  }) => {
    await page.goto(release('1.4.0'));
    await expect(stage(page, 'sit')).toContainText('Met');
    await expect(stage(page, 'sit')).toContainText('Not required to leave this stage');
    const uat = stage(page, 'uat');
    await expect(uat).toContainText('Not met');
    await expect(uat.getByText('payments PAYMENT-AC2 (manual) has no approved manual evidence at uat')).toBeVisible();
    const orders = uat.locator('.crit-service').filter({ has: page.getByRole('heading', { name: 'orders' }) });
    await expect(orders.locator('dd code').nth(1)).toHaveText(/^[0-9a-f]{7}$/);
    await expect(orders.locator('code[title^="sha256:"]')).toHaveText(/^[0-9a-f]{12}$/);
    await expect(orders.getByRole('link', { name: /^7a1e0c00/ })).toBeVisible();
    await expect(orders).toContainText('4 accepted: 3 passed, 1 manual, 0 untested, 0 failed');
  });

  test('shows manual evidence: who uploaded, approved or not, by whom, and a link to that run', async ({ page }) => {
    await page.goto(release('1.4.0'));
    const uat = stage(page, 'uat');
    const done = uat.locator('.crit').filter({ hasText: 'CHECKOUT-AC2' });
    await expect(done).toContainText('Uploaded by Agus Pratama');
    await expect(done).toContainText('Approved');
    await expect(done).toContainText('by Dewi Lestari');
    await expect(done.getByRole('link', { name: /Open manual run/ })).toHaveAttribute(
      'href',
      `/p/toko-kopi/runs/${RUN_IDS.manual}`,
    );
    const waiting = uat.locator('.crit').filter({ hasText: 'PAYMENT-AC2' });
    await expect(waiting).toContainText('Uploaded by Agus Pratama');
    await expect(waiting).toContainText('Not approved');
    await expect(waiting).not.toContainText('by Dewi Lestari');
  });

  test('says when no manual run names a manual criterion, and when no gate run qualifies', async ({ page }) => {
    await page.goto(release('1.4.2'));
    const sit = stage(page, 'sit');
    await expect(sit).toContainText('Not met');
    await expect(sit.locator('.crit').filter({ hasText: 'CHECKOUT-AC2' })).toContainText(
      'No completed manual run at this stage names this criterion on this build.',
    );
    await expect(sit.getByText('orders REFUND-AC1 failed at sit')).toBeVisible();
    await expect(sit.locator('.crit').filter({ hasText: 'REFUND-AC1' }).locator('.crit-state')).toHaveText('Failed');
    await page.goto(release('1.5.0-rc2'));
    const bare = stage(page, 'sit');
    await expect(bare).toContainText('Not met');
    await expect(bare.getByText('No completed gate run on this build at this stage.')).toHaveCount(2);
    await expect(bare.getByText('orders has no completed gate run on its build at sit')).toBeVisible();
  });

  test('chooses one stage, and lists a release that is only on its first stage', async ({ page }) => {
    await page.goto(release('1.4.0'));
    await section(page).getByLabel('Stage').selectOption('uat');
    await expect(stage(page, 'uat')).toBeVisible();
    await expect(stage(page, 'sit')).toHaveCount(0);
    await page.goto(release('1.4.2'));
    await expect(section(page).locator('.crit-stage')).toHaveCount(1);
  });

  test('does not show a green “met” over evidence with gaps when the server says met', async ({ page, api }) => {
    api.criteriaAlwaysMet = true;
    await page.goto(release('1.4.2'));
    const sit = stage(page, 'sit');
    await expect(sit).toContainText('Not confirmed by the evidence shown');
    await expect(sit.locator('.badge', { hasText: /^Met$/ })).toHaveCount(0);
    await expect(sit.getByText('orders REFUND-AC1: failed')).toBeVisible();
    await expect(sit.getByText('orders CHECKOUT-AC3: untested')).toBeVisible();
    await expect(sit.getByText('orders CHECKOUT-AC2: manual, no approved evidence')).toBeVisible();
    // Clean evidence stays met even when the server would say so anyway.
    await page.goto(release('1.4.0'));
    await expect(stage(page, 'sit').locator('.badge', { hasText: /^Met$/ })).toBeVisible();
    await expect(stage(page, 'uat')).toContainText('Not confirmed by the evidence shown');
  });

  test('downloads a CSV of the criteria that no spreadsheet can run as a formula', async ({ page }) => {
    await page.goto(release('1.4.2'));
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      section(page).getByRole('button', { name: 'Download CSV' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('acceptance-criteria-toko-kopi-1.4.2-all.csv');
    const text = readFileSync(await download.path(), 'utf8');
    expect(text.startsWith('﻿')).toBe(true);
    const rows = parseCsv(text.slice(1));
    expect(rows[0]).toEqual([
      'Stage',
      'Service',
      'Story',
      'Ticket',
      'Criterion',
      'Status',
      'Verified by',
      'Priority',
      'State',
      'Given',
      'When',
      'Then',
      'Tests',
      'Manual evidence',
      'Run',
      'Commit',
      'Digest',
    ]);
    const ids = rows.slice(1).map((r) => r[4]);
    expect(ids).toEqual(['CHECKOUT-AC1', 'CHECKOUT-AC2', 'CHECKOUT-AC3', 'REFUND-AC1', 'PAYMENT-AC1', 'PAYMENT-AC2']);
    const ac3 = rows.find((r) => r[4] === 'CHECKOUT-AC3') as string[];
    expect(ac3[8]).toBe('untested');
    expect(ac3[9]).toBe("'+62 811 5550 100 holds a coupon for 10 percent");
    expect(rows.find((r) => r[4] === 'REFUND-AC1')?.[8]).toBe('failed');
    expect(rows.find((r) => r[4] === 'REFUND-AC1')?.[11]).toContain('(line two)');
    for (const row of rows) for (const cell of row) expect(cell, cell).not.toMatch(/^[=+\-@\t\r]/);
    expect(rows.every((r) => r.length === 17)).toBe(true);
    expect(rows.find((r) => r[4] === 'PAYMENT-AC2')?.[13]).toBe('Agus Pratama, Approved, Dewi Lestari');
  });

  test('downloads one stage, with Indonesian column names in Bahasa Indonesia', async ({ page, api }) => {
    await prefer(page, { locale: 'id' });
    api.setLocales('id');
    await page.goto(release('1.4.0'));
    await section(page).getByLabel('Tahap').selectOption('uat');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      section(page).getByRole('button', { name: 'Unduh CSV' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('kriteria-penerimaan-toko-kopi-1.4.0-uat.csv');
    const rows = parseCsv(readFileSync(await download.path(), 'utf8').slice(1));
    expect(rows[0]?.slice(0, 5)).toEqual(['Tahap', 'Layanan', 'Cerita', 'Tiket', 'Kriteria']);
    expect(new Set(rows.slice(1).map((r) => r[0]))).toEqual(new Set(['uat']));
  });

  test('says so when the project has no stage ladder', async ({ page }) => {
    // The release page itself loads; only the criteria view answers that there is no ladder (409).
    await page.route('**/releases/1.4.0/criteria', (route) =>
      route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'conflict', message: 'This project has no stage ladder.' }),
      }),
    );
    await page.goto(release('1.4.0'));
    await expect(
      section(page).getByText('This project has no stage ladder yet, so a release has no criteria view.'),
    ).toBeVisible();
    await expect(section(page).getByRole('button', { name: 'Download CSV' })).toHaveCount(0);
  });

  test('the server refuses what the contract does not allow', async ({ page }) => {
    await page.goto('/p/toko-kopi');
    const get = (path: string) => apiCall(page, 'GET', path);
    expect((await get('/projects/toko-kopi/criteria?service=NOT%20A%20SERVICE')).status).toBe(400);
    expect((await get('/projects/toko-kopi/criteria?service=payments')).status).toBe(200);
    expect((await get('/projects/no-such/criteria')).status).toBe(404);
    expect((await get('/projects/toko-kopi/releases/9.9.9/criteria')).status).toBe(404);
    expect((await get('/projects/toko-kopi/releases/1.4.0/criteria?stage=Bad!')).status).toBe(400);
    expect((await get('/projects/toko-kopi/releases/1.4.0/criteria?stage=production')).status).toBe(409);
    expect((await get('/projects/toko-kopi/releases/1.4.0/criteria?stage=uat')).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------- the printed report

test.describe('the printed report', () => {
  const PRINT = (version: string, query = '') => `${release(version)}/criteria/print${query}`;

  test('has no navigation, in the language its link names, with the release, commit, digests and time', async ({
    page,
    baseURL,
  }) => {
    await page.goto(PRINT('1.4.0', '?stage=uat&lang=id'));
    await expect(page.getByRole('heading', { name: 'Laporan penerimaan', level: 1 })).toBeVisible();
    await expect(page.locator('.paper')).toHaveAttribute('class', /paper/);
    await expect(page.locator('[lang="id"]').first()).toBeVisible();
    await expect(page.locator('.sidebar')).toHaveCount(0);
    await expect(page.getByRole('navigation')).toHaveCount(0);
    const meta = page.locator('.paper__meta');
    await expect(meta).toContainText('Proyek');
    await expect(meta).toContainText('toko-kopi');
    await expect(meta).toContainText('1.4.0');
    await expect(meta.locator('code').first()).toHaveText(/^[0-9a-f]{40}$/);
    await expect(meta.locator('.paper__builds code')).toHaveText([/^sha256:[0-9a-f]{64}$/, /^sha256:[0-9a-f]{64}$/]);
    await expect(meta.locator('time')).toBeVisible();
    await expect(page.locator('.paper__how')).toContainText('Bukti yang tidak ada tidak pernah dihitung lulus.');
    await expect(page.getByRole('list', { name: 'Tahap' })).toContainText('uat: kriteria tidak wajib, belum terpenuhi');
    // Per criterion: its state in words, and where the evidence lives, as text a printed page still carries.
    const ac1 = page.locator('.crit').filter({ hasText: 'CHECKOUT-AC1' });
    await expect(ac1.locator('.crit-state')).toHaveText('Lulus');
    await expect(ac1).toContainText('Diketahui');
    const origin = new URL(baseURL as string).origin;
    await expect(page.locator('.crit-url').first()).toContainText(`${origin}/p/toko-kopi/runs/`);
    await expect(page.locator('.crit').filter({ hasText: 'PAYMENT-AC2' })).toContainText('Belum disetujui');
    await expect(page.locator('.crit').filter({ hasText: 'CHECKOUT-AC2' })).toContainText('Disetujui');
    await expect(page.locator('.paper__foot')).toContainText('Dibuat');
  });

  test('is in English when the link says so, whatever the person’s own language', async ({ page, api }) => {
    await prefer(page, { locale: 'id' });
    api.setLocales('id');
    await page.goto(PRINT('1.4.0', '?lang=en'));
    await expect(page.getByRole('heading', { name: 'Acceptance report', level: 1 })).toBeVisible();
    await expect(page.locator('.crit').filter({ hasText: 'CHECKOUT-AC1' }).locator('.crit-state').first()).toHaveText(
      'Passed',
    );
    await expect(page.getByRole('list', { name: 'Stages' })).toContainText('sit: criteria not required, met');
    await expect(page.getByRole('list', { name: 'Stages' })).toContainText('uat: criteria not required, not met');
    // Without ?lang the person’s own language is used.
    await page.goto(PRINT('1.4.0'));
    await expect(page.getByRole('heading', { name: 'Laporan penerimaan', level: 1 })).toBeVisible();
    // The person’s saved language is untouched by what they printed in.
    await page.goto(PRINT('1.4.0', '?lang=en'));
    await page.goto('/p/toko-kopi');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'id');
  });

  test('switches language from the page, and prints without its own controls', async ({ page }) => {
    await page.goto(PRINT('1.4.0', '?lang=en'));
    await page.getByRole('link', { name: 'Bahasa Indonesia' }).click();
    await expect(page).toHaveURL(/lang=id/);
    await expect(page.getByRole('heading', { name: 'Laporan penerimaan', level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Bahasa Indonesia' })).toHaveAttribute('aria-current', 'true');
    await expect(page.locator('.paper__bar')).toBeVisible();
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('.paper__bar')).toBeHidden();
    await expect(page.getByRole('heading', { name: 'Laporan penerimaan', level: 1 })).toBeVisible();
    const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(background).toBe('rgb(255, 255, 255)');
  });

  test('reports every stage the release reached, or just the one asked for', async ({ page }) => {
    await page.goto(PRINT('1.3.2', '?lang=en'));
    await expect(page.getByRole('heading', { name: 'sit', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'uat', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'production', level: 2 })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Stages' })).toContainText('production: criteria not required, met');
    await page.goto(PRINT('1.3.2', '?lang=en&stage=sit'));
    await expect(page.getByRole('heading', { level: 2 })).toHaveCount(1);
    await expect(page.locator('.paper__meta')).toContainText('sit');
  });

  test('never prints a stage as met over evidence with gaps', async ({ page, api }) => {
    api.criteriaAlwaysMet = true;
    await page.goto(PRINT('1.4.2', '?lang=en'));
    await expect(page.getByRole('list', { name: 'Stages' })).toContainText('sit: criteria not required, not met');
    await expect(page.getByText('Not confirmed by the evidence shown').first()).toBeVisible();
  });

  test('opens from the release page with the stage and language chosen there', async ({ page }) => {
    await page.goto(release('1.4.0'));
    await page
      .getByRole('region', { name: 'Acceptance criteria', exact: true })
      .getByLabel('Stage')
      .selectOption('uat');
    await page.getByRole('link', { name: 'Print view' }).click();
    await expect(page).toHaveURL(/\/releases\/1\.4\.0\/criteria\/print\?stage=uat&lang=en$/);
    await expect(page.getByRole('heading', { name: 'Acceptance report', level: 1 })).toBeVisible();
    await page.getByRole('link', { name: 'Back to the release' }).click();
    await expect(page).toHaveURL(release('1.4.0'));
  });

  test('needs a signed-in person, and says when a release or ladder is missing', async ({ page, api }) => {
    await page.goto(PRINT('9.9.9', '?lang=en'));
    await expect(page.getByRole('alert')).toBeVisible();
    api.current = null;
    await page.goto(PRINT('1.4.0', '?lang=en'));
    await expect(page).toHaveURL(/\/login\?returnTo=/);
  });
});

// ---------------------------------------------------------------------------------------------- stage policy

test.describe('stage setting: require acceptance criteria', () => {
  const STAGES = '/p/toko-kopi/settings/stages';
  const rows = (page: Page) => page.locator('.stage-row');

  test('an admin switches it on for one stage, and the ladder PUT carries it for every stage', async ({
    page,
    api,
  }) => {
    api.signInAs('rina@tokokopi.example');
    await page.goto(STAGES);
    const sit = rows(page).nth(0).getByLabel('Require acceptance criteria');
    await expect(sit).not.toBeChecked();
    await sit.check();
    await page.getByRole('button', { name: 'Save the ladder' }).click();
    await expect(page.getByText('Stage ladder saved.')).toBeVisible();
    expect(api.stageLadder.stages.map((s) => [s.name, s.requireCriteria])).toEqual([
      ['sit', true],
      ['uat', false],
      ['production', false],
    ]);
    await page.reload();
    await expect(rows(page).nth(0).getByLabel('Require acceptance criteria')).toBeChecked();
    await expect(rows(page).nth(1).getByLabel('Require acceptance criteria')).not.toBeChecked();
    // Saving a different edit afterwards must not switch it off.
    await rows(page).nth(1).getByLabel('Sign-offs required').selectOption('2');
    await rows(page).nth(1).getByLabel('QA lead', { exact: true }).check();
    await page.getByRole('button', { name: 'Save the ladder' }).click();
    await expect(page.getByText('Stage ladder saved.')).toBeVisible();
    expect(api.stageLadder.stages[0]?.requireCriteria).toBe(true);
    expect(api.csrfMisses).toEqual([]);
  });

  test('turning it on holds a release back, with the server’s reasons on the release page', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    await page.goto(release('1.4.2'));
    await expect(page.getByRole('region', { name: 'uat', exact: true })).toContainText('Eligible');
    await page.goto(STAGES);
    await rows(page).nth(0).getByLabel('Require acceptance criteria').check();
    await page.getByRole('button', { name: 'Save the ladder' }).click();
    await expect(page.getByText('Stage ladder saved.')).toBeVisible();
    await page.goto(release('1.4.2'));
    const uat = page.getByRole('region', { name: 'uat', exact: true });
    await expect(uat).toContainText('Blocked');
    await expect(uat.getByText('orders REFUND-AC1 failed at sit')).toBeVisible();
    await expect(uat.getByText('orders CHECKOUT-AC3 has no passing test at sit')).toBeVisible();
    await expect(uat.getByRole('button', { name: 'Promote to uat' })).toHaveCount(0);
    // The criteria section of the same page now says the stage requires it.
    await expect(
      page.getByRole('region', { name: 'Acceptance criteria', exact: true }).getByText('Required to leave this stage'),
    ).toBeVisible();
  });

  test('a release with no criteria evidence waits instead of passing once a stage requires it', async ({
    page,
    api,
  }) => {
    api.signInAs('rina@tokokopi.example');
    api.stageLadder.stages[0]!.requireCriteria = true;
    await page.goto(release('1.5.0-rc2'));
    const uat = page.getByRole('region', { name: 'uat', exact: true });
    await expect(uat).toContainText('Waiting');
    await expect(uat.getByText('orders has no completed gate run on its build at sit')).toBeVisible();
  });

  test('anyone else reads it as a state in words, and the server refuses their change', async ({ page, api }) => {
    api.stageLadder.stages[1]!.requireCriteria = true;
    await page.goto(STAGES);
    await expect(rows(page).nth(1)).toContainText('Require acceptance criteria: Criteria required');
    await expect(rows(page).nth(0)).toContainText('Require acceptance criteria: Criteria not required');
    await expect(page.getByLabel('Require acceptance criteria')).toHaveCount(0);
    const put = await apiCall(page, 'PUT', '/projects/toko-kopi/stages', {
      stages: [{ name: 'sit', requireCriteria: true }],
    });
    expect(put.status).toBe(403);
    expect(api.stageLadder.stages[0]?.requireCriteria).toBe(false);
  });

  test('the server stores it as a boolean, defaults it to off, and refuses anything else', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    await page.goto(STAGES);
    const put = (stages: unknown) => apiCall(page, 'PUT', '/projects/toko-kopi/stages', { stages });
    expect((await put([{ name: 'a', requireCriteria: 'yes' }])).status).toBe(400);
    expect((await put([{ name: 'a', requireCriteria: 1 }])).status).toBe(400);
    expect((await put([{ name: 'a' }, { name: 'b', requireCriteria: true }])).status).toBe(200);
    expect(api.stageLadder.stages.map((s) => s.requireCriteria)).toEqual([false, true]);
  });

  test('is in Bahasa Indonesia too', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    await prefer(page, { locale: 'id' });
    api.setLocales('id');
    await page.goto(STAGES);
    await expect(rows(page).first().getByLabel('Wajibkan kriteria penerimaan')).toBeVisible();
  });
});

// ---------------------------------------------------------------------------------------------- manual upload

test.describe('manual upload: criteria this run evidences', () => {
  const UPLOAD = '/p/toko-kopi/upload';
  const pick = (page: Page) => page.getByRole('group', { name: 'Manual criteria' });
  const manifestOf = (api: { pending: Map<string, { manifest: { criteria?: string[] } }> }) =>
    [...api.pending.values()][0]?.manifest;

  async function fillAndUpload(page: Page) {
    await page.getByLabel('What was tested').fill('Pay with an e-wallet');
    await page
      .locator('input[type=file]')
      .setInputFiles([{ name: 'ewallet.log', mimeType: 'text/plain', buffer: Buffer.from('approved in the app\n') }]);
    await expect(page.getByText(/^sha256 [0-9a-f]{12}$/)).toBeVisible();
    await page.getByRole('button', { name: 'Upload result' }).click();
  }

  test('offers the accepted manual criteria of the project to tick, and nothing else', async ({ page }) => {
    await page.goto(UPLOAD);
    await expect(pick(page).getByRole('checkbox')).toHaveCount(2);
    await expect(pick(page).getByRole('checkbox', { name: 'CHECKOUT-AC2' })).not.toBeChecked();
    await expect(pick(page).getByRole('checkbox', { name: 'PAYMENT-AC2' })).not.toBeChecked();
    await expect(pick(page).getByText('CHECKOUT-AC1')).toHaveCount(0);
    await expect(pick(page).getByText('CHECKOUT-AC4')).toHaveCount(0);
  });

  test('sends the ticked and the typed ids as the manifest’s criteria', async ({ page, api }) => {
    await page.goto(UPLOAD);
    await pick(page).getByRole('checkbox', { name: 'PAYMENT-AC2' }).check();
    await page.getByLabel('Other criterion ids').fill('REFUND-AC3, CHECKOUT-AC2\nPAYMENT-AC2');
    await fillAndUpload(page);
    await expect(page).toHaveURL(/\/p\/toko-kopi\/runs\//);
    expect(manifestOf(api)?.criteria).toEqual(['PAYMENT-AC2', 'REFUND-AC3', 'CHECKOUT-AC2']);
    expect(api.csrfMisses).toEqual([]);
  });

  test('leaves criteria out of the manifest when none is named', async ({ page, api }) => {
    await page.goto(UPLOAD);
    await fillAndUpload(page);
    await expect(page).toHaveURL(/\/p\/toko-kopi\/runs\//);
    const manifest = manifestOf(api);
    expect(manifest).toBeDefined();
    expect(manifest && 'criteria' in manifest).toBe(false);
  });

  test('refuses a criterion id typed wrong, before anything is sent', async ({ page, api }) => {
    await page.goto(UPLOAD);
    await page.getByLabel('Other criterion ids').fill('REFUND-AC3 checkout-ac2 REFUND-AC0');
    await expect(page.getByText('Not a criterion id (STORY-AC1): checkout-ac2, REFUND-AC0')).toBeVisible();
    await page.getByLabel('What was tested').fill('Pay with an e-wallet');
    await page
      .locator('input[type=file]')
      .setInputFiles([{ name: 'a.log', mimeType: 'text/plain', buffer: Buffer.from('x') }]);
    await expect(page.getByText(/^sha256 [0-9a-f]{12}$/)).toBeVisible();
    await page.getByRole('button', { name: 'Upload result' }).click();
    await expect(page.getByText('Fix the highlighted fields.')).toBeVisible();
    expect(api.calls.some((c) => c.startsWith('POST /projects/toko-kopi/manual-bundles'))).toBe(false);
    expect(api.pending.size).toBe(0);
  });

  test('says when the project has no accepted manual criteria yet, and still takes typed ids', async ({
    page,
    api,
  }) => {
    api.projectCriteriaOverride = { branch: 'main', services: [], totals: sum([]) };
    await page.goto(UPLOAD);
    await expect(page.getByText('This project has no accepted manual criteria on its main branch.')).toBeVisible();
    await page.getByLabel('Other criterion ids').fill('CHECKOUT-AC2');
    await fillAndUpload(page);
    await expect(page).toHaveURL(/\/p\/toko-kopi\/runs\//);
    expect(manifestOf(api)?.criteria).toEqual(['CHECKOUT-AC2']);
  });

  test('the server takes criteria only on manual bundles, as a list of 1 to 200 unique criterion ids', async ({
    page,
  }) => {
    await page.goto(UPLOAD);
    const base = {
      schema: 'vgate.bundle/1',
      project: 'toko-kopi',
      stage: 'uat',
      title: 'x',
      outcome: 'passed',
      artifacts: [],
      documents: [],
    };
    const post = (extra: Record<string, unknown>) =>
      apiCall(page, 'POST', '/projects/toko-kopi/manual-bundles', {
        ...base,
        id: randomUUID(),
        ...extra,
      });
    expect((await post({ kind: 'gate', criteria: ['CHECKOUT-AC2'] })).status).toBe(400);
    expect((await post({ kind: 'manual', criteria: [] })).status).toBe(400);
    expect((await post({ kind: 'manual', criteria: ['nope'] })).status).toBe(400);
    expect((await post({ kind: 'manual', criteria: ['CHECKOUT-AC2', 'CHECKOUT-AC2'] })).status).toBe(400);
    expect((await post({ kind: 'manual', criteria: ['CHECKOUT-AC2'] })).status).toBe(201);
    expect((await post({ kind: 'manual' })).status).toBe(201);
  });

  test('is in Bahasa Indonesia too', async ({ page, api }) => {
    await prefer(page, { locale: 'id' });
    api.setLocales('id');
    await page.goto(UPLOAD);
    await expect(page.getByRole('group', { name: 'Kriteria manual' })).toBeVisible();
    await page.getByLabel('Id kriteria lain').fill('salah');
    await expect(page.getByText('Bukan id kriteria (STORY-AC1): salah')).toBeVisible();
  });
});
