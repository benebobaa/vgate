/** Journeys on a phone: no sideways scroll and no axe violations, with rich data and with bad data. */
import type { Page } from '@playwright/test';
import { JOURNEY_RUN_IDS, checkoutEdges, checkoutMembers, edge, journeyRun } from './support/journeys.ts';
import { expect, expectAccessible, prefer, test } from './support/test.ts';

/**
 * How far the page is wider than the phone's screen. `innerWidth` is no yardstick: on a phone it grows with the content,
 * so a page that overflows still reads 0 against it. The visual viewport stays the width of the screen.
 */
const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - (window.visualViewport?.width ?? window.innerWidth));

const PATHS = [
  '/p/toko-kopi/journeys',
  '/p/toko-kopi/journeys?journey=loyalty',
  '/p/toko-kopi/journeys?branch=empty',
  '/p/toko-kopi/releases/1.4.0',
  '/p/toko-kopi/releases/1.4.1',
  '/p/toko-kopi/releases/1.4.2',
  '/p/toko-kopi/releases/1.3.2',
  '/p/toko-kopi/releases/1.4.0/journeys/print?lang=id',
  '/p/toko-kopi/releases/1.4.1/journeys/print?lang=en',
];

for (const path of PATHS) {
  test(`journeys: no sideways scroll and no axe violations on ${path}`, async ({ page, api }) => {
    api.signInAs('dewi@tokokopi.example');
    api.stageLadder.stages[0]!.requireJourneys = ['checkout', 'refund'];
    await prefer(page, { locale: 'id' });
    await page.goto(path);
    await page.locator('h1').first().waitFor();
    await page.waitForLoadState('networkidle');
    const overflow = await sideways(page);
    expect(overflow).toBeLessThanOrEqual(0);
    await expectAccessible(page);
  });
}

test('journeys: bad evidence on a phone has no sideways scroll and no axe violations', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  api.journeyRuns.main = [
    journeyRun({
      journey: 'checkout',
      runId: JOURNEY_RUN_IDS.checkoutMain,
      partial: true,
      notRun: ['refund after a cut connection with a very long name that must wrap on a narrow screen @sealed'],
      members: checkoutMembers({ sealed: true }),
      edges: [
        edge('orders', 'payments', 'payments', 'breaking', 0),
        edge('payments', 'ledger', 'ledger', 'unknown', null),
        ...checkoutEdges(true).slice(2),
      ],
    }),
  ];
  await prefer(page, { locale: 'en' });
  await page.goto('/p/toko-kopi/journeys');
  await page.locator('.jr-status').first().waitFor();
  const overflow = await sideways(page);
  expect(overflow).toBeLessThanOrEqual(0);
  await expectAccessible(page);
});

test('journeys: the stages editor with journey chips and an error has no sideways scroll and no axe violations', async ({
  page,
  api,
}) => {
  api.signInAs('rina@tokokopi.example');
  api.stageLadder.stages[0]!.requireJourneys = ['checkout', 'refund', 'a-journey-with-a-rather-long-name-indeed'];
  await prefer(page, { locale: 'id' });
  await page.goto('/p/toko-kopi/settings/stages');
  await page.locator('.stage-editor').waitFor();
  await page.getByLabel('Nama journey').first().fill('Bad Name');
  await page.getByRole('button', { name: 'Tambah journey' }).first().click();
  await page.getByText('Bukan nama journey', { exact: false }).first().waitFor();
  const overflow = await sideways(page);
  expect(overflow).toBeLessThanOrEqual(0);
  await expectAccessible(page);
});
