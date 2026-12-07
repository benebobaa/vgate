/**
 * Cross-service journeys (docs/journeys.md): the project's Journeys page, a release's journeys per stage, the printed
 * report and the CSV, and the `requireJourneys` list of a stage. The mocked server follows the contract
 * (support/mock-api.ts, support/journeys.ts); `apiCall` checks the rules the interface only explains. Everything is
 * invented: a coffee shop with an orders, a payments and a ledger service, and a fraud service from outside.
 *
 * The bar: the pages never show a journey as passed, or a stage as met, when the evidence says otherwise: a partial run,
 * an edge whose contract is breaking or unknown or that carried 0 bytes, tests not run on a shared environment (never
 * counted as passed), a run of another commit or digest, or a server `met` that what is on screen contradicts.
 */
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import {
  FRAUD_DIGEST,
  JOURNEY_RUN_IDS,
  LEDGER_DIGEST,
  checkoutEdges,
  checkoutMembers,
  edge,
  journeyRun,
} from './support/journeys.ts';
import type { MockApi } from './support/mock-api.ts';
import { apiCall, expect, prefer, test } from './support/test.ts';
import type { JourneyRun, ReleaseJourneys, StageJourney } from '../src/api/types.ts';

const JOURNEYS = '/p/toko-kopi/journeys';
const release = (version: string) => `/p/toko-kopi/releases/${encodeURIComponent(version)}`;
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' });
const kpi = (page: Page, label: string) =>
  page.locator('.jr-headline .kpi').filter({ has: page.locator('.kpi__label', { hasText: new RegExp(`^${label}$`) }) });
const card = (page: Page, journey: string) => page.getByRole('region', { name: journey, exact: true });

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

/** The cases of "the bar": a verdict of passed that the run's own evidence does not back. Sealed runs on main. */
const BAD_RUNS: Array<{ name: string; run: Partial<JourneyRun>; says: string; badge?: RegExp }> = [
  {
    name: 'a partial run',
    run: { partial: true },
    says: 'The run is partial: a member has no digest, or steps were left out.',
  },
  {
    name: 'an edge whose contract is breaking',
    run: { edges: [edge('orders', 'payments', 'payments', 'breaking', 18234)] },
    says: 'orders to payments (payments): the contract is breaking.',
    badge: /Breaking/,
  },
  {
    name: 'an edge whose contract is unknown',
    run: { edges: [edge('orders', 'payments', 'payments', 'unknown', 18234)] },
    says: 'orders to payments (payments): the contract is unknown, so the two are not known to agree.',
    badge: /Unknown/,
  },
  {
    name: 'an edge that carried 0 bytes',
    run: { edges: [edge('orders', 'payments', 'payments', 'compatible', 0)] },
    says: 'orders to payments (payments): UNEXERCISED, no traffic crossed this edge.',
    badge: /UNEXERCISED/,
  },
  {
    name: 'a sealed run with no counter on its edge',
    run: { edges: [edge('orders', 'payments', 'payments', 'compatible', null)] },
    says: 'orders to payments (payments): UNEXERCISED, no traffic crossed this edge.',
    badge: /UNEXERCISED/,
  },
  {
    name: 'a sealed run that skipped tests',
    run: { notRun: ['refund after a cut connection @sealed'] },
    says: 'a sealed journey run runs every test',
  },
  {
    name: 'a verdict word that says failed over an outcome of passed',
    run: { verdict: 'fail' },
    says: 'The verdict word “fail” does not match the outcome passed.',
  },
  {
    name: 'an external member without a digest on a sealed run',
    run: { members: checkoutMembers({ sealed: true, fraud: null }) },
    says: 'fraud is not built here and has no digest, so it is not pinned.',
  },
  {
    name: 'a member without a digest on a shared environment',
    run: {
      sealed: false,
      env: 'sit',
      members: checkoutMembers({
        sealed: false,
        orders: `sha256:${'1'.repeat(64)}`,
        payments: `sha256:${'2'.repeat(64)}`,
        ledger: LEDGER_DIGEST,
        fraud: null,
      }),
      edges: checkoutEdges(false),
    },
    says: 'fraud has no digest on a shared environment.',
  },
];

// ---------------------------------------------------------------------------------------------- the Journeys page

test.describe('the Journeys page', () => {
  test('is in the sidebar, and counts a journey as passed only when nothing is against it', async ({ page }) => {
    await page.goto('/p/toko-kopi');
    await nav(page).getByRole('link', { name: 'Journeys' }).click();
    await expect(page).toHaveURL(JOURNEYS);
    await expect(page.getByRole('heading', { name: 'Journeys', level: 1 })).toBeVisible();
    await expect(kpi(page, 'Journeys')).toContainText('3');
    await expect(kpi(page, 'Passed')).toContainText('2');
    await expect(kpi(page, 'Not confirmed')).toContainText('0');
    await expect(kpi(page, 'Failed')).toContainText('1');
    await expect(kpi(page, 'Needs a person')).toContainText('0');
    await expect(page.getByText('Showing 3 of 3 journeys')).toBeVisible();
  });

  test('lists each journey with its verdict, environment, commit and run', async ({ page }) => {
    await page.goto(JOURNEYS);
    const checkout = card(page, 'checkout');
    await expect(checkout.locator('.jr-status')).toHaveText('Passed');
    await expect(checkout.locator('.jr-facts')).toContainText('Sealed');
    await expect(checkout.locator('.jr-facts')).toContainText('pass');
    await expect(checkout.locator('.jr-facts code[title^="c0ffee1"]')).toHaveText('c0ffee1');
    await expect(checkout.getByRole('link', { name: /^9b1e0c00/ })).toHaveAttribute(
      'href',
      `/p/toko-kopi/runs/${JOURNEY_RUN_IDS.checkoutMain}`,
    );
    const refund = card(page, 'refund');
    await expect(refund.locator('.jr-status')).toHaveText('Passed');
    await expect(refund.locator('.jr-facts')).toContainText('Shared: sit');
    await expect(card(page, 'loyalty').locator('.jr-status')).toHaveText('Failed');
  });

  test('lists the members: a service or an external one, its image, its digest shortened with the whole one on hover', async ({
    page,
  }) => {
    await page.goto(JOURNEYS);
    const table = card(page, 'checkout').getByRole('table', { name: 'Members of checkout' });
    const row = (name: string) =>
      table.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) });
    await expect(row('orders')).toContainText('Service orders');
    await expect(row('orders').locator('code')).toHaveText(/^vgate\/orders-app:[0-9a-f]{6}$/);
    // A sealed run builds its services from the code under test: no registry digest to show.
    await expect(row('orders')).toContainText('Local build');
    await expect(row('fraud')).toContainText('External');
    await expect(row('fraud').locator('code').first()).toHaveText(`registry.example/fraud@${FRAUD_DIGEST}`);
    const digest = row('fraud').locator('code[title^="sha256:"]');
    await expect(digest).toHaveText(/^[0-9a-f]{12}$/);
    await expect(digest).toHaveAttribute('title', FRAUD_DIGEST);
  });

  test('copies a digest whole', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(JOURNEYS);
    const row = card(page, 'checkout')
      .getByRole('table', { name: 'Members of checkout' })
      .getByRole('row')
      .filter({ has: page.getByRole('rowheader', { name: 'fraud', exact: true }) });
    await row.getByRole('button', { name: 'Copy the digest of fraud' }).click();
    await expect(row.getByText('Copied')).toBeAttached();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FRAUD_DIGEST);
  });

  test('shows the wiring as a picture and, beside it, every edge in words with its contract and traffic', async ({
    page,
  }) => {
    await page.goto(JOURNEYS);
    const checkout = card(page, 'checkout');
    // The picture repeats the list: it is not for assistive technology, so nothing is only in the picture.
    await expect(checkout.locator('svg.jr-graph__svg')).toHaveAttribute('aria-hidden', 'true');
    await expect(checkout.locator('.jr-gnode')).toHaveCount(4);
    await expect(checkout.locator('.jr-gedge')).toHaveCount(3);
    const edges = checkout.getByRole('list', { name: 'Wiring edges of checkout' });
    await expect(edges.getByRole('listitem')).toHaveCount(3);
    const first = edges.getByRole('listitem').filter({ hasText: 'orders calls payments through payments' });
    await expect(first).toContainText('Compatible');
    await expect(first).toContainText('18,234 B carried');
    await expect(card(page, 'refund').getByRole('list', { name: 'Wiring edges of refund' })).toContainText(
      'Not measured on a shared environment',
    );
  });

  test('lists a failed journey’s breaking edge that carried 0 bytes, in words and with its own line style', async ({
    page,
  }) => {
    await page.goto(JOURNEYS);
    const loyalty = card(page, 'loyalty');
    const edges = loyalty.getByRole('list', { name: 'Wiring edges of loyalty' });
    await expect(edges).toContainText('orders calls loyalty through loyalty');
    await expect(edges.locator('.jr-contract')).toHaveText('Breaking');
    await expect(edges.locator('.jr-unexercised')).toContainText('UNEXERCISED');
    await expect(loyalty.locator('.jr-gedge--breaking')).toHaveCount(1);
    await expect(loyalty.locator('.jr-gedge__mark')).toHaveText('×');
    const why = loyalty.getByRole('alert').filter({ hasText: 'Why this is not shown as passed' });
    await expect(why).toContainText('orders to loyalty (loyalty): the contract is breaking.');
    await expect(why).toContainText('orders to loyalty (loyalty): UNEXERCISED, no traffic crossed this edge.');
  });

  for (const bad of BAD_RUNS) {
    test(`never shows ${bad.name} as passed`, async ({ page, api }) => {
      api.journeyRuns.main = [journeyRun({ journey: 'checkout', runId: JOURNEY_RUN_IDS.checkoutMain, ...bad.run })];
      await page.goto(JOURNEYS);
      const checkout = card(page, 'checkout');
      await expect(checkout.locator('.jr-status')).toHaveText('Not confirmed');
      await expect(checkout.locator('.jr-status--passed')).toHaveCount(0);
      await expect(page.locator('.jr-status--passed')).toHaveCount(0);
      await expect(kpi(page, 'Passed')).toContainText('0');
      await expect(kpi(page, 'Not confirmed')).toContainText('1');
      await expect(checkout.getByRole('alert')).toContainText(bad.says);
      if (bad.badge) await expect(checkout.locator('.jr-edges')).toContainText(bad.badge);
    });
  }

  test('says a partial run is partial next to its journey, and its members without a digest', async ({ page, api }) => {
    api.journeyRuns.main = [
      journeyRun({
        journey: 'refund',
        runId: JOURNEY_RUN_IDS.refundMain,
        sealed: false,
        partial: true,
        members: checkoutMembers({
          sealed: false,
          orders: `sha256:${'1'.repeat(64)}`,
          payments: null,
          ledger: LEDGER_DIGEST,
        }),
        edges: checkoutEdges(false),
      }),
    ];
    await page.goto(JOURNEYS);
    const refund = card(page, 'refund');
    await expect(refund.locator('.jr-partial')).toHaveText('Partial');
    await expect(refund.locator('.jr-status')).toHaveText('Not confirmed');
    const payments = refund
      .getByRole('table', { name: 'Members of refund' })
      .getByRole('row')
      .filter({ has: page.getByRole('rowheader', { name: 'payments', exact: true }) });
    await expect(payments.locator('.jr-nodigest')).toHaveText('No digest');
    await expect(refund.getByRole('alert')).toContainText('payments has no digest on a shared environment.');
  });

  test('lists the tests a shared environment did not run, and never counts them as passed', async ({ page }) => {
    await page.goto(JOURNEYS);
    const refund = card(page, 'refund');
    const notRun = refund.getByRole('list', { name: 'Tests not run for refund' });
    await expect(notRun.getByRole('listitem')).toHaveText([
      /refund after a cut connection @sealed/,
      /a slow ledger delays the receipt @sealed/,
    ]);
    await expect(notRun.getByText('Not run')).toHaveCount(2);
    await expect(refund).toContainText('A shared environment does not run them, so they are never counted as passed.');
    await expect(refund).toContainText('2 tests not run');
    await expect(card(page, 'checkout')).toContainText('No test was skipped.');
  });

  test('shows a journey that needs a person, or whose outcome this build does not know, as needing one, and a skipped one as not judged', async ({
    page,
    api,
  }) => {
    api.journeyRuns.main = [
      journeyRun({ journey: 'a-review', runId: JOURNEY_RUN_IDS.checkoutMain, verdict: 'review', outcome: 'attention' }),
      journeyRun({
        journey: 'b-newer',
        runId: JOURNEY_RUN_IDS.refundMain,
        verdict: 'green',
        outcome: 'green' as JourneyRun['outcome'],
      }),
      journeyRun({ journey: 'c-skipped', runId: JOURNEY_RUN_IDS.loyaltyMain, verdict: 'skipped', outcome: 'neutral' }),
    ];
    await page.goto(JOURNEYS);
    await expect(card(page, 'a-review').locator('.jr-status')).toHaveText('Needs a person');
    await expect(card(page, 'b-newer').locator('.jr-status')).toHaveText('Needs a person');
    // A skipped run judged nothing: it is shown as not judged, never as passed.
    await expect(card(page, 'c-skipped').locator('.jr-status')).toHaveText('Not judged');
    await expect(kpi(page, 'Passed')).toContainText('0');
  });

  test('asks the server for the branch chosen, and keeps it in the address', async ({ page }) => {
    await page.goto(JOURNEYS);
    const request = page.waitForRequest((r) => /\/journeys\?.*branch=feat%2Fbulk-discount/.test(r.url()));
    await page.getByLabel('Branch').fill('feat/bulk-discount');
    await page.getByRole('button', { name: 'Show' }).click();
    await request;
    await expect(page).toHaveURL(/branch=feat%2Fbulk-discount/);
    await expect(page.getByText('Showing 1 of 1 journey')).toBeVisible();
    await expect(card(page, 'checkout').locator('.jr-facts code[title^="9a8b7c6"]')).toBeVisible();
    // Back to main: the default needs no parameter.
    await page.getByLabel('Branch').fill('main');
    await page.getByRole('button', { name: 'Show' }).click();
    await expect(page).toHaveURL(JOURNEYS);
    await expect(page.getByText('Showing 3 of 3 journeys')).toBeVisible();
  });

  test('filters to one journey, keeps the filter in the address, and clears it', async ({ page }) => {
    await page.goto(JOURNEYS);
    await page.getByLabel('Journey', { exact: true }).selectOption('refund');
    await expect(page).toHaveURL(/journey=refund/);
    await expect(card(page, 'refund')).toBeVisible();
    await expect(card(page, 'checkout')).toHaveCount(0);
    await expect(page.getByText('Showing 1 of 3 journeys')).toBeVisible();
    // The headline stays whole while a filter is on.
    await expect(kpi(page, 'Journeys')).toContainText('3');
    await page.getByRole('button', { name: 'Clear the filter' }).click();
    await expect(card(page, 'checkout')).toBeVisible();
    await page.goto(`${JOURNEYS}?journey=loyalty`);
    await expect(card(page, 'loyalty')).toBeVisible();
    await expect(page.getByLabel('Journey', { exact: true })).toHaveValue('loyalty');
    // A name that is not a journey name is dropped from the address.
    await page.goto(`${JOURNEYS}?journey=Not%20A%20Name`);
    await expect(page.getByText('Showing 3 of 3 journeys')).toBeVisible();
  });

  test('says there is nothing to filter to when a journey has no run on the branch', async ({ page }) => {
    await page.goto(`${JOURNEYS}?journey=ghost`);
    await expect(page.getByText('No journey matches this filter.')).toBeVisible();
    await expect(page.getByLabel('Journey', { exact: true })).toHaveValue('ghost');
  });

  test('explains how to add a journey when a branch has none, with no headline numbers made up', async ({ page }) => {
    await page.goto(`${JOURNEYS}?branch=empty`);
    await expect(page.getByText('No journey run on this branch yet.')).toBeVisible();
    await expect(page.getByText('No journey has a completed run on empty.')).toBeVisible();
    await expect(page.getByText('docs/journeys.md')).toBeVisible();
    await expect(kpi(page, 'Journeys')).toContainText('0');
    await expect(kpi(page, 'Passed')).toContainText('0');
  });

  test('says it is loading, then shows the journeys', async ({ page }) => {
    await page.route('**/api/v1/projects/toko-kopi/journeys*', async (route) => {
      await new Promise((r) => setTimeout(r, 600));
      await route.fallback();
    });
    await page.goto(JOURNEYS);
    await expect(page.getByRole('status').filter({ hasText: 'Loading' })).toBeVisible();
    await expect(card(page, 'checkout')).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Loading' })).toHaveCount(0);
  });

  test('says when the journeys cannot be loaded, and loads them on retry', async ({ page }) => {
    let fail = true;
    await page.route('**/api/v1/projects/toko-kopi/journeys*', async (route) => {
      if (fail) await route.fulfill({ status: 500, json: { error: 'internal', message: 'The database is away.' } });
      else await route.fallback();
    });
    await page.goto(JOURNEYS);
    await expect(page.getByRole('alert').filter({ hasText: 'The database is away.' })).toBeVisible({ timeout: 15_000 });
    // No headline numbers are drawn over an answer that never came.
    await expect(page.locator('.jr-headline')).toHaveCount(0);
    fail = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(card(page, 'checkout')).toBeVisible();
  });

  test('flags an answer that lists a journey twice', async ({ page, api }) => {
    const runs = api.journeyRuns.main ?? [];
    api.journeyRuns.main = [...runs, ...runs.slice(0, 1)];
    await page.goto(JOURNEYS);
    await expect(page.getByRole('alert').filter({ hasText: 'This answer contradicts itself' })).toContainText(
      'checkout is listed more than once.',
    );
  });

  test('renders text as text, never as HTML', async ({ page, api }) => {
    const hostile = '<img src=x onerror="document.title=1"> after a cut connection @sealed';
    api.journeyRuns.main = [
      journeyRun({
        journey: 'refund',
        runId: JOURNEY_RUN_IDS.refundMain,
        sealed: false,
        members: checkoutMembers({
          sealed: false,
          orders: `sha256:${'1'.repeat(64)}`,
          payments: `sha256:${'2'.repeat(64)}`,
          ledger: LEDGER_DIGEST,
        }),
        edges: checkoutEdges(false),
        notRun: [hostile],
      }),
    ];
    await page.goto(JOURNEYS);
    await expect(card(page, 'refund')).toContainText(hostile);
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
    expect(await page.title()).not.toBe('1');
  });

  test('is read-only and open to every member, a stakeholder too, and refuses a person who is no member', async ({
    page,
    api,
  }) => {
    api.signInAs('budi@tokokopi.example');
    await page.goto(JOURNEYS);
    await expect(card(page, 'checkout')).toBeVisible();
    await expect(page.getByRole('button', { name: /save|delete|promote/i })).toHaveCount(0);
    api.signInAs('rina@tokokopi.example');
    api.members = api.members.filter((m) => m.user.email !== 'rina@tokokopi.example');
    await page.goto(JOURNEYS);
    await expect(page.getByRole('alert').filter({ hasText: 'You do not have access to this.' })).toBeVisible();
  });

  test('is in Bahasa Indonesia too', async ({ page, api }) => {
    await prefer(page, { locale: 'id' });
    api.setLocales('id');
    await page.goto(JOURNEYS);
    await expect(page.getByRole('heading', { name: 'Journey', level: 1 })).toBeVisible();
    await expect(kpi(page, 'Belum terkonfirmasi')).toContainText('0');
    const loyalty = card(page, 'loyalty');
    await expect(loyalty.locator('.jr-status')).toHaveText('Gagal');
    await expect(loyalty.getByRole('list', { name: 'Sambungan loyalty' })).toContainText(
      'orders memanggil loyalty lewat loyalty',
    );
    await expect(loyalty.locator('.jr-contract')).toHaveText('Merusak');
    await expect(
      card(page, 'refund').getByRole('list', { name: 'Tes yang tidak dijalankan untuk refund' }),
    ).toBeVisible();
    await expect(card(page, 'refund').getByRole('table', { name: 'Anggota refund' })).toBeVisible();
  });
});

// ---------------------------------------------------------------------------------------------- a release's journeys

/** The checkout journey on a release's own commit and digests, as a clean run of a shared environment. */
function goodRun(api: MockApi, version: string, stage: string, over: Partial<JourneyRun> = {}): JourneyRun {
  const rec = api.releases.find((r) => r.version === version);
  if (!rec) throw new Error(`no release ${version}`);
  const digest = (service: string) => rec.builds.find((b) => b.service === service)?.digest ?? null;
  return journeyRun({
    journey: 'checkout',
    runId: '9b1e0c00-0000-4000-8000-000000000999',
    sealed: false,
    env: stage,
    commitSha: rec.commitSha,
    members: checkoutMembers({
      sealed: false,
      orders: digest('orders'),
      payments: digest('payments'),
      ledger: LEDGER_DIGEST,
    }),
    edges: checkoutEdges(false),
    ...over,
  });
}

/** A fixed answer that says the stage is met, with the entries given: the server contradicting the evidence it lists. */
function claimMet(api: MockApi, version: string, stage: string, entries: StageJourney[], required = ['checkout']) {
  const answer: ReleaseJourneys = {
    version,
    stages: [{ stage, required, met: true, journeys: entries, reasons: [] }],
  };
  api.releaseJourneysOverride = answer;
}

test.describe('a release’s journeys', () => {
  const section = (page: Page) => page.locator('section#journeys');
  const stage = (page: Page, name: string) =>
    section(page)
      .locator('.jr-stage')
      .filter({ has: page.getByRole('heading', { name: `Journeys at ${name}`, level: 3 }) });

  test('sits next to the criteria, and shows per stage what is required and the journeys that ran there', async ({
    page,
  }) => {
    await page.goto(release('1.4.0'));
    await expect(page.locator('section#criteria')).toBeVisible();
    await expect(section(page).getByRole('heading', { name: 'Journeys', level: 2 })).toBeVisible();
    const sit = stage(page, 'sit');
    await expect(sit).toContainText('No journey required');
    await expect(sit.locator('.jr-stage-state')).toHaveText('Nothing required');
    const checkout = sit.locator('.jr-entry[data-journey="checkout"]');
    await expect(checkout).toContainText('Not required');
    await expect(checkout.locator('.jr-status')).toHaveText('Passed');
    await expect(stage(page, 'uat')).toBeVisible();
    await expect(stage(page, 'production')).toHaveCount(0);
  });

  test('is met when each required journey passed on the release’s own commit and digests', async ({ page, api }) => {
    api.stageLadder.stages[0]!.requireJourneys = ['checkout'];
    await page.goto(release('1.4.0'));
    const sit = stage(page, 'sit');
    await expect(sit).toContainText('1 journey required');
    await expect(sit.locator('.jr-stage-state')).toHaveText('Met');
    const checkout = sit.locator('.jr-entry[data-journey="checkout"]');
    await expect(checkout).toContainText('Required');
    await expect(checkout.locator('.jr-status')).toHaveText('Passed');
    // The members, wiring and the tests not run are the run the stage counts.
    await expect(checkout.getByRole('table', { name: 'Members of checkout' })).toBeVisible();
    await expect(checkout.getByRole('list', { name: 'Wiring edges of checkout' })).toBeVisible();
    await expect(checkout.getByRole('list', { name: 'Tests not run for checkout' })).toContainText('@sealed');
    await expect(checkout.locator('.jr-facts')).toContainText('Shared: sit');
  });

  test('waits, with the server’s reason, when no run of the release commit exists', async ({ page, api }) => {
    api.stageLadder.stages[0]!.requireJourneys = ['checkout'];
    await page.goto(release('1.5.0-rc1'));
    const sit = stage(page, 'sit');
    await expect(sit.locator('.jr-stage-state')).toHaveText('Waiting');
    await expect(sit.locator('.crit-stage__reasons')).toContainText(
      'checkout has no journey run of the release commit at sit',
    );
    const checkout = sit.locator('.jr-entry[data-journey="checkout"]');
    await expect(checkout).toContainText('No run counts for this release at this stage.');
    await expect(checkout.locator('.jr-status')).toHaveCount(0);
  });

  test('says why a run of another digest, or one with a member without a digest, does not count', async ({
    page,
    api,
  }) => {
    api.stageLadder.stages[0]!.requireJourneys = ['checkout'];
    await page.goto(release('1.4.2'));
    const moved = stage(page, 'sit');
    await expect(moved.locator('.jr-stage-state')).toHaveText('Waiting');
    await expect(moved.locator('.jr-entry[data-journey="checkout"]')).toContainText(
      /checkout at sit ran payments on sha256:[0-9a-f]{64} not the release's sha256:[0-9a-f]{64}/,
    );
    await page.goto(release('1.5.0-rc2'));
    const partial = stage(page, 'sit');
    await expect(partial.locator('.jr-stage-state')).toHaveText('Waiting');
    await expect(partial.locator('.jr-entry[data-journey="checkout"]')).toContainText(
      'checkout at sit is partial: fraud ran without a build digest, and a partial run never counts',
    );
  });

  test('blocks on a failed journey, and shows the run with the edge that broke', async ({ page, api }) => {
    api.stageLadder.stages[0]!.requireJourneys = ['checkout'];
    await page.goto(release('1.4.1'));
    const sit = stage(page, 'sit');
    await expect(sit.locator('.jr-stage-state')).toHaveText('Blocked');
    await expect(sit.locator('.crit-stage__reasons')).toContainText('checkout failed at sit');
    const checkout = sit.locator('.jr-entry[data-journey="checkout"]');
    await expect(checkout.locator('.jr-status')).toHaveText('Failed');
    await expect(checkout.locator('.jr-edges .jr-contract').filter({ hasText: 'Breaking' })).toHaveCount(1);
  });

  test('holds a release back at the next stage, with the journey’s reasons on the release page', async ({
    page,
    api,
  }) => {
    api.signInAs('rina@tokokopi.example');
    api.stageLadder.stages[0]!.requireJourneys = ['checkout'];
    await page.goto(release('1.4.1'));
    const uat = page.getByRole('region', { name: 'uat', exact: true });
    await expect(uat).toContainText('Blocked');
    await expect(uat.getByText('checkout failed at sit')).toBeVisible();
    await page.goto(release('1.4.2'));
    const waiting = page.getByRole('region', { name: 'uat', exact: true });
    await expect(waiting).toContainText('Waiting');
    await expect(waiting.getByRole('button', { name: 'Promote to uat' })).toHaveCount(0);
  });

  test('chooses one stage, and forgets it on another release', async ({ page }) => {
    await page.goto(release('1.4.0'));
    await section(page).getByLabel('Stage').selectOption('uat');
    await expect(stage(page, 'uat')).toBeVisible();
    await expect(stage(page, 'sit')).toHaveCount(0);
    await page.goto(release('1.3.2'));
    await expect(stage(page, 'sit')).toBeVisible();
    await expect(stage(page, 'production')).toBeVisible();
  });

  test('lists a release that has reached only its first stage', async ({ page }) => {
    await page.goto(release('1.5.0-rc1'));
    await expect(stage(page, 'sit')).toBeVisible();
    await expect(stage(page, 'sit')).toContainText('No journey is required or ran at this stage.');
    await expect(section(page).getByLabel('Stage').locator('option')).toHaveText(['All stages reached', 'sit']);
  });

  test('says the tests a shared environment did not run were not run, in the release view too', async ({ page }) => {
    await page.goto(release('1.4.0'));
    const checkout = stage(page, 'sit').locator('.jr-entry[data-journey="checkout"]');
    const list = checkout.getByRole('list', { name: 'Tests not run for checkout' });
    await expect(list).toContainText('refund after a cut connection @sealed');
    await expect(list.getByText('Not run')).toHaveCount(1);
    await expect(checkout).toContainText('so they are never counted as passed');
  });

  // The server says met; what is on screen says otherwise. Every case of the bar: the page shows the gap, never green.
  const CONTRADICTED: Array<{
    name: string;
    entries: (api: MockApi) => StageJourney[];
    says: string;
    required?: string[];
    /** A clean run that only the release or the stage's list holds against: its entry says so, and is no pass. */
    held?: boolean;
  }> = [
    {
      name: 'no run that counts',
      entries: () => [{ journey: 'checkout', required: true, run: null, reasons: [] }],
      says: 'checkout: no run counts for this release',
    },
    {
      name: 'a required journey the answer does not list',
      entries: () => [],
      says: 'checkout: required, but the answer lists no run for it',
    },
    {
      name: 'a partial run',
      entries: (api) => [
        { journey: 'checkout', required: true, run: goodRun(api, '1.4.0', 'sit', { partial: true }), reasons: [] },
      ],
      says: 'checkout: The run is partial: a member has no digest, or steps were left out.',
    },
    {
      name: 'a member without a digest',
      entries: (api) => {
        const rec = api.releases.find((r) => r.version === '1.4.0');
        return [
          {
            journey: 'checkout',
            required: true,
            run: goodRun(api, '1.4.0', 'sit', {
              partial: true,
              members: checkoutMembers({
                sealed: false,
                orders: rec?.builds[0]?.digest,
                payments: null,
                ledger: LEDGER_DIGEST,
              }),
            }),
            reasons: [],
          },
        ];
      },
      says: 'checkout: payments has no digest on a shared environment.',
    },
    {
      name: 'a failed verdict',
      entries: (api) => [
        {
          journey: 'checkout',
          required: true,
          run: goodRun(api, '1.4.0', 'sit', { verdict: 'fail', outcome: 'failed' }),
          reasons: [],
        },
      ],
      says: 'checkout: the verdict is failed',
    },
    {
      name: 'an edge whose contract is breaking',
      entries: (api) => [
        {
          journey: 'checkout',
          required: true,
          run: goodRun(api, '1.4.0', 'sit', { edges: [edge('orders', 'payments', 'payments', 'breaking')] }),
          reasons: [],
        },
      ],
      says: 'checkout: orders to payments (payments): the contract is breaking.',
    },
    {
      name: 'an edge whose contract is unknown',
      entries: (api) => [
        {
          journey: 'checkout',
          required: true,
          run: goodRun(api, '1.4.0', 'sit', { edges: [edge('orders', 'payments', 'payments', 'unknown')] }),
          reasons: [],
        },
      ],
      says: 'checkout: orders to payments (payments): the contract is unknown, so the two are not known to agree.',
    },
    {
      name: 'an edge that carried 0 bytes',
      entries: (api) => [
        {
          journey: 'checkout',
          required: true,
          run: goodRun(api, '1.4.0', 'sit', { edges: [edge('orders', 'payments', 'payments', 'compatible', 0)] }),
          reasons: [],
        },
      ],
      says: 'checkout: orders to payments (payments): UNEXERCISED, no traffic crossed this edge.',
    },
    {
      name: 'a run of another commit',
      entries: (api) => [
        {
          journey: 'checkout',
          required: true,
          run: goodRun(api, '1.4.0', 'sit', { commitSha: 'b'.repeat(40) }),
          reasons: [],
        },
      ],
      says: 'checkout: the run is of another commit than the release’s',
      held: true,
    },
    {
      name: 'a member on another digest than the release’s',
      entries: (api) => {
        const rec = api.releases.find((r) => r.version === '1.4.0');
        return [
          {
            journey: 'checkout',
            required: true,
            run: goodRun(api, '1.4.0', 'sit', {
              members: checkoutMembers({
                sealed: false,
                orders: rec?.builds[0]?.digest,
                payments: `sha256:${'9'.repeat(64)}`,
                ledger: LEDGER_DIGEST,
              }),
            }),
            reasons: [],
          },
        ];
      },
      says: 'checkout: member payments ran payments on another digest than the release’s',
      held: true,
    },
    {
      name: 'a sealed run, which never met the stage’s environment',
      entries: (api) => [
        {
          journey: 'checkout',
          required: true,
          run: goodRun(api, '1.4.0', 'sit', {
            sealed: true,
            env: 'local',
            members: checkoutMembers({ sealed: true }),
            edges: checkoutEdges(true),
          }),
          reasons: [],
        },
      ],
      says: 'checkout: the run is sealed, so it never met this stage’s environment',
      held: true,
    },
    {
      name: 'a journey marked required that the stage’s list does not name',
      entries: (api) => [{ journey: 'checkout', required: false, run: goodRun(api, '1.4.0', 'sit'), reasons: [] }],
      says: 'checkout: listed as not required, but the stage’s list says it is required',
      held: true,
    },
    {
      name: 'a run that belongs to another journey',
      entries: (api) => [
        { journey: 'checkout', required: true, run: goodRun(api, '1.4.0', 'sit', { journey: 'refund' }), reasons: [] },
      ],
      says: 'checkout: the run listed belongs to refund',
      held: true,
    },
  ];

  for (const c of CONTRADICTED) {
    test(`never shows a stage as met over ${c.name}, whatever the server says`, async ({ page, api }) => {
      claimMet(api, '1.4.0', 'sit', c.entries(api), c.required);
      await page.goto(release('1.4.0'));
      const sit = stage(page, 'sit');
      await expect(sit.locator('.jr-stage-state')).toHaveText('Not confirmed');
      await expect(sit.locator('.jr-stage-state--met')).toHaveCount(0);
      await expect(sit.getByRole('alert').filter({ hasText: 'Not confirmed' })).toContainText(c.says);
      await expect(sit.getByRole('alert').filter({ hasText: 'Not confirmed' })).toContainText(
        'The server says met, but the evidence below has gaps.',
      );
      await expect(page.locator('.jr-stage-state--met')).toHaveCount(0);
      // Nor is any journey on the page drawn as passed over this evidence.
      await expect(page.locator('.jr-status--passed')).toHaveCount(0);
      if (c.held) {
        const entry = sit.locator('.jr-entry[data-journey="checkout"]');
        await expect(entry.locator('.jr-status')).toHaveText('Not confirmed');
        await expect(entry.getByRole('alert').filter({ hasText: 'Why this run does not count here' })).toContainText(
          c.says,
        );
      }
    });
  }

  for (const c of CONTRADICTED.filter((x) => x.held)) {
    test(`writes ${c.name} into the CSV as unconfirmed, never as passed`, async ({ page, api }) => {
      claimMet(api, '1.4.0', 'sit', c.entries(api), c.required);
      await page.goto(release('1.4.0'));
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        section(page).getByRole('button', { name: 'Download CSV' }).click(),
      ]);
      const rows = parseCsv(readFileSync(await download.path(), 'utf8').slice(1));
      expect(rows).toHaveLength(2);
      expect(rows[1]?.[3]).toMatch(/^unconfirmed:/);
      expect(rows[1]?.[3]).not.toBe('passed');
    });
  }

  test('writes the kind of what the release holds against a run into the CSV State', async ({ page, api }) => {
    claimMet(api, '1.4.0', 'sit', [
      {
        journey: 'checkout',
        required: true,
        run: goodRun(api, '1.4.0', 'sit', { commitSha: 'b'.repeat(40) }),
        reasons: [],
      },
    ]);
    await page.goto(release('1.4.0'));
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      section(page).getByRole('button', { name: 'Download CSV' }).click(),
    ]);
    const rows = parseCsv(readFileSync(await download.path(), 'utf8').slice(1));
    expect(rows[1]?.slice(0, 5)).toEqual(['sit', 'checkout', 'true', 'unconfirmed:commit', 'passed']);
  });

  test('judges every entry on its own: a clean run of another commit on a journey the stage does not require, with the stage not met, is no pass', async ({
    page,
    api,
  }) => {
    api.releaseJourneysOverride = {
      version: '1.4.0',
      stages: [
        {
          stage: 'sit',
          required: ['checkout'],
          met: false,
          journeys: [
            {
              journey: 'checkout',
              required: true,
              run: null,
              reasons: ['checkout has no journey run of the release commit at sit'],
            },
            {
              journey: 'refund',
              required: false,
              run: goodRun(api, '1.4.0', 'sit', { journey: 'refund', commitSha: 'b'.repeat(40) }),
              reasons: [],
            },
          ],
          reasons: ['checkout has no journey run of the release commit at sit'],
        },
      ],
    };
    await page.goto(release('1.4.0'));
    const sit = stage(page, 'sit');
    await expect(sit.locator('.jr-stage-state')).toHaveText('Waiting');
    const refund = sit.locator('.jr-entry[data-journey="refund"]');
    await expect(refund.locator('.jr-status')).toHaveText('Not confirmed');
    await expect(refund.getByRole('alert').filter({ hasText: 'Why this run does not count here' })).toContainText(
      'refund: the run is of another commit than the release’s',
    );
    await expect(page.locator('.jr-status--passed')).toHaveCount(0);
  });

  test('checks every entry of a journey listed twice, not the first, and flags the duplicate', async ({
    page,
    api,
  }) => {
    claimMet(api, '1.4.0', 'sit', [
      { journey: 'checkout', required: true, run: goodRun(api, '1.4.0', 'sit'), reasons: [] },
      { journey: 'checkout', required: true, run: null, reasons: [] },
    ]);
    await page.goto(release('1.4.0'));
    const sit = stage(page, 'sit');
    await expect(sit.locator('.jr-stage-state')).toHaveText('Not confirmed');
    const notice = sit.getByRole('alert').filter({ hasText: 'The server says met' });
    await expect(notice).toContainText('checkout: listed more than once, so which run counts is unclear');
    await expect(notice).toContainText('checkout: no run counts for this release');
    await expect(sit.locator('.jr-entry[data-journey="checkout"]')).toHaveCount(2);
    // The clean run of the first entry is not a pass either while it is listed twice.
    await expect(page.locator('.jr-status--passed')).toHaveCount(0);
  });

  test('does not call a met stage met while it still gives a reason, and always shows the reasons', async ({
    page,
    api,
  }) => {
    api.releaseJourneysOverride = {
      version: '1.4.0',
      stages: [
        {
          stage: 'sit',
          required: ['checkout'],
          met: true,
          journeys: [{ journey: 'checkout', required: true, run: goodRun(api, '1.4.0', 'sit'), reasons: [] }],
          reasons: ['checkout failed at sit'],
        },
      ],
    };
    await page.goto(release('1.4.0'));
    const sit = stage(page, 'sit');
    await expect(sit.locator('.jr-stage-state')).toHaveText('Not confirmed');
    await expect(sit.locator('.crit-stage__reasons')).toContainText('checkout failed at sit');
    await expect(sit.getByRole('alert').filter({ hasText: 'The server says met' })).toContainText(
      'the server says met but still gives a reason: checkout failed at sit',
    );
  });

  test('does the same for a reason a required journey carries under a met stage', async ({ page, api }) => {
    claimMet(api, '1.4.0', 'sit', [
      {
        journey: 'checkout',
        required: true,
        run: goodRun(api, '1.4.0', 'sit'),
        reasons: ['checkout at sit needs attention (review); it has not passed'],
      },
    ]);
    await page.goto(release('1.4.0'));
    const sit = stage(page, 'sit');
    await expect(sit.locator('.jr-stage-state')).toHaveText('Not confirmed');
    await expect(sit.locator('.jr-entry[data-journey="checkout"]')).toContainText(
      'checkout at sit needs attention (review); it has not passed',
    );
    await expect(sit.getByRole('alert').filter({ hasText: 'The server says met' })).toContainText(
      'checkout: the server says met but still gives a reason',
    );
  });

  test('does not believe a server that says every stage is met whatever the evidence holds', async ({ page, api }) => {
    api.journeysAlwaysMet = true;
    api.stageLadder.stages[0]!.requireJourneys = ['checkout', 'refund'];
    await page.goto(release('1.4.2'));
    const sit = stage(page, 'sit');
    await expect(sit.locator('.jr-stage-state')).toHaveText('Not confirmed');
    await expect(sit.getByRole('alert')).toContainText('checkout: no run counts for this release');
    await expect(sit.getByRole('alert')).toContainText('refund: no run counts for this release');
  });

  test('shows a journey that passed with nothing against it, and a met stage, as met', async ({ page, api }) => {
    claimMet(api, '1.4.0', 'sit', [
      { journey: 'checkout', required: true, run: goodRun(api, '1.4.0', 'sit'), reasons: [] },
    ]);
    await page.goto(release('1.4.0'));
    const sit = stage(page, 'sit');
    await expect(sit.locator('.jr-stage-state')).toHaveText('Met');
    await expect(sit.getByRole('alert')).toHaveCount(0);
  });

  test('leaves a journey the stage does not require out of the verdict, whatever happened to it', async ({
    page,
    api,
  }) => {
    claimMet(
      api,
      '1.4.0',
      'sit',
      [
        { journey: 'checkout', required: true, run: goodRun(api, '1.4.0', 'sit'), reasons: [] },
        {
          journey: 'refund',
          required: false,
          run: goodRun(api, '1.4.0', 'sit', { journey: 'refund', partial: true }),
          reasons: [],
        },
      ],
      ['checkout'],
    );
    await page.goto(release('1.4.0'));
    const sit = stage(page, 'sit');
    await expect(sit.locator('.jr-stage-state')).toHaveText('Met');
    // Still not drawn as passed: the journey itself has a partial run.
    await expect(sit.locator('.jr-entry[data-journey="refund"] .jr-status')).toHaveText('Not confirmed');
  });

  test('downloads a CSV with every journey, its state, members, wiring and tests not run', async ({ page, api }) => {
    api.stageLadder.stages[0]!.requireJourneys = ['checkout', 'refund'];
    await page.goto(release('1.4.0'));
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      section(page).getByRole('button', { name: 'Download CSV' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('journeys-toko-kopi-1.4.0-all-stages.csv');
    const text = readFileSync(await download.path(), 'utf8');
    expect(text.startsWith('﻿')).toBe(true);
    const rows = parseCsv(text.slice(1));
    expect(rows[0]).toEqual([
      'Stage',
      'Journey',
      'Required',
      'State',
      'Outcome',
      'Verdict',
      'Partial',
      'Environment',
      'Sealed',
      'Run',
      'Commit',
      'Run time',
      'Members',
      'Wiring edges',
      'Tests not run',
      'Reasons',
    ]);
    expect(rows.every((r) => r.length === 16)).toBe(true);
    const sit = rows.filter((r) => r[0] === 'sit');
    // checkout counts; refund is required and has no run: its row says so, with the server's reason.
    expect(sit.map((r) => [r[1], r[2], r[3]])).toEqual([
      ['checkout', 'true', 'passed'],
      ['refund', 'true', 'no-run'],
    ]);
    const checkout = sit[0] as string[];
    expect(checkout[6]).toBe('false');
    expect(checkout[7]).toBe('sit');
    expect(checkout[8]).toBe('false');
    expect(checkout[12]).toMatch(
      /^orders \[orders\] sha256:[0-9a-f]{64} \| payments \[payments\] sha256:[0-9a-f]{64} \| ledger \[ledger\] sha256:/,
    );
    expect(checkout[12]).toContain(`fraud [external] ${FRAUD_DIGEST}`);
    expect(checkout[13]).toContain('orders->payments via payments: compatible, bytes n/a');
    expect(checkout[14]).toBe('refund after a cut connection @sealed');
    expect(sit[1]?.[15]).toBe('refund has no journey run of the release commit at sit');
    expect(rows.filter((r) => r[0] === 'uat')).toHaveLength(1);
  });

  test('says in the CSV which required journeys have no run, are absent or are not confirmed', async ({
    page,
    api,
  }) => {
    const partial = goodRun(api, '1.4.0', 'sit', { partial: true, notRun: ['=1+1 @sealed'] });
    api.releaseJourneysOverride = {
      version: '1.4.0',
      stages: [
        {
          stage: 'sit',
          required: ['checkout', 'ghost'],
          met: true,
          journeys: [{ journey: 'checkout', required: true, run: partial, reasons: [] }],
          reasons: [],
        },
        { stage: 'uat', required: [], met: true, journeys: [], reasons: [] },
      ],
    };
    await page.goto(release('1.4.0'));
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      section(page).getByRole('button', { name: 'Download CSV' }).click(),
    ]);
    const rows = parseCsv(readFileSync(await download.path(), 'utf8').slice(1));
    expect(rows.slice(1).map((r) => [r[0], r[1], r[3]])).toEqual([
      ['sit', 'checkout', 'unconfirmed:partial'],
      ['sit', 'ghost', 'absent'],
      ['uat', '', 'no-journeys'],
    ]);
    // A cell a spreadsheet would run as a formula gets an apostrophe; no cell starts with one of its characters.
    expect(rows[1]?.[14]).toBe("'=1+1 @sealed");
    for (const row of rows) for (const cell of row) expect(cell, cell).not.toMatch(/^[=+\-@\t\r]/);
    expect(rows[1]?.[6]).toBe('true');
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
    expect(download.suggestedFilename()).toBe('journey-toko-kopi-1.4.0-uat.csv');
    const rows = parseCsv(readFileSync(await download.path(), 'utf8').slice(1));
    expect(rows[0]?.slice(0, 5)).toEqual(['Tahap', 'Journey', 'Wajib', 'Keadaan', 'Hasil']);
    // The state words are the contract's machine words, the same in every language.
    expect(rows[1]?.[3]).toBe('passed');
    expect(rows).toHaveLength(2);
  });

  test('is in Bahasa Indonesia too', async ({ page, api }) => {
    await prefer(page, { locale: 'id' });
    api.setLocales('id');
    api.stageLadder.stages[0]!.requireJourneys = ['checkout'];
    await page.goto(release('1.4.1'));
    const sit = section(page)
      .locator('.jr-stage')
      .filter({ has: page.getByRole('heading', { name: 'Journey di sit' }) });
    await expect(sit.locator('.jr-stage-state')).toHaveText('Terblokir');
    await expect(sit).toContainText('1 journey wajib');
    await expect(sit.locator('.jr-entry[data-journey="checkout"] .jr-status')).toHaveText('Gagal');
  });

  test('says so when the project has no stage ladder', async ({ page, api }) => {
    await page.goto(release('1.4.0'));
    api.stageLadder.stages = [];
    await page.goto('/p/toko-kopi/releases/1.4.0/journeys/print');
    await expect(
      page.getByText('This project has no stage ladder yet, so a release has no journeys view.'),
    ).toBeVisible();
  });

  test('the server refuses what the contract does not allow', async ({ page, api }) => {
    await page.goto(JOURNEYS);
    const get = (path: string) => apiCall(page, 'GET', `/projects/toko-kopi${path}`);
    expect((await get('/releases/1.4.0/journeys?stage=Not%20A%20Stage')).status).toBe(400);
    expect((await get('/releases/1.4.0/journeys?stage=nowhere')).status).toBe(400);
    expect((await get('/releases/9.9.9/journeys')).status).toBe(404);
    expect((await get('/releases/1.4.0/journeys?stage=production')).status).toBe(200);
    expect((await get('/journeys?branch=')).status).toBe(400);
    expect((await get('/journeys?journey=Not%20A%20Journey')).status).toBe(400);
    expect((await get(`/journeys?branch=${'x'.repeat(256)}`)).status).toBe(400);
    expect((await get('/journeys?journey=checkout')).body).toMatchObject({ journeys: [{ journey: 'checkout' }] });
    api.stageLadder.stages = [];
    expect((await get('/releases/1.4.0/journeys')).status).toBe(409);
  });

  test('an instance admin who is no member of the project is refused', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    api.members = api.members.filter((m) => m.user.email !== 'rina@tokokopi.example');
    await page.goto('/p/toko-kopi');
    expect((await apiCall(page, 'GET', '/projects/toko-kopi/journeys')).status).toBe(403);
    expect((await apiCall(page, 'GET', '/projects/toko-kopi/releases/1.4.0/journeys')).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------------------------- the printed report

test.describe('the printed journey report', () => {
  const PRINT = (version: string, query = '') => `${release(version)}/journeys/print${query}`;

  test('has no navigation, in the language its link names, with the release, commit, whole digests and time', async ({
    page,
    api,
    baseURL,
  }) => {
    api.stageLadder.stages[0]!.requireJourneys = ['checkout'];
    await page.goto(PRINT('1.4.0', '?stage=sit&lang=id'));
    await expect(page.getByRole('heading', { name: 'Laporan journey', level: 1 })).toBeVisible();
    await expect(page.locator('[lang="id"]').first()).toBeVisible();
    await expect(page.locator('.sidebar')).toHaveCount(0);
    await expect(page.getByRole('navigation')).toHaveCount(0);
    const meta = page.locator('.paper__meta');
    await expect(meta).toContainText('toko-kopi');
    await expect(meta).toContainText('1.4.0');
    await expect(meta.locator('code').first()).toHaveText(/^[0-9a-f]{40}$/);
    await expect(meta.locator('.paper__builds code')).toHaveText([/^sha256:[0-9a-f]{64}$/, /^sha256:[0-9a-f]{64}$/]);
    await expect(meta.locator('time')).toBeVisible();
    await expect(page.locator('.paper__how')).toContainText('Bukti yang tidak ada tidak pernah dihitung lulus.');
    await expect(page.getByRole('list', { name: 'Tahap' })).toContainText('sit: 1 journey wajib, terpenuhi');
    // Every digest is written whole, and the run is an address a printed page still carries: no buttons, no short forms.
    const members = page.getByRole('table', { name: 'Anggota checkout' });
    await expect(members.locator('code').filter({ hasText: /^sha256:[0-9a-f]{64}$/ })).toHaveCount(4);
    await expect(page.getByRole('button', { name: /Salin/ })).toHaveCount(0);
    const origin = new URL(baseURL as string).origin;
    await expect(page.locator('.crit-url').first()).toContainText(`${origin}/p/toko-kopi/runs/`);
    await expect(page.getByRole('list', { name: 'Tes yang tidak dijalankan untuk checkout' })).toContainText('@sealed');
    await expect(page.locator('.paper__foot')).toContainText('Dibuat');
    // The picture is for screens: paper carries the list in words.
    await expect(page.locator('svg.jr-graph__svg')).toHaveCount(0);
  });

  test('is in English when the link says so, whatever the person’s own language', async ({ page, api }) => {
    await prefer(page, { locale: 'id' });
    api.setLocales('id');
    await page.goto(PRINT('1.4.0', '?lang=en'));
    await expect(page.getByRole('heading', { name: 'Journey report', level: 1 })).toBeVisible();
    await expect(page.locator('.paper__how')).toContainText('Missing evidence is never counted as passed.');
  });

  test('switches language from the page, and prints without its own controls', async ({ page }) => {
    await page.goto(PRINT('1.4.0', '?lang=en'));
    await page.getByRole('link', { name: 'Bahasa Indonesia' }).click();
    await expect(page).toHaveURL(/lang=id/);
    await expect(page.getByRole('heading', { name: 'Laporan journey', level: 1 })).toBeVisible();
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('.paper__bar')).toBeHidden();
    await expect(page.getByRole('heading', { name: 'Laporan journey', level: 1 })).toBeVisible();
  });

  test('reports every stage the release reached, or just the one asked for', async ({ page }) => {
    await page.goto(PRINT('1.3.2', '?lang=en'));
    await expect(page.getByRole('heading', { name: 'sit', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'uat', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'production', level: 2 })).toBeVisible();
    await page.goto(PRINT('1.3.2', '?lang=en&stage=uat'));
    await expect(page.getByRole('heading', { name: 'uat', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'sit', level: 2 })).toHaveCount(0);
  });

  test('never prints a stage as met over evidence with gaps, nor a journey as passed over a partial run', async ({
    page,
    api,
  }) => {
    claimMet(api, '1.4.0', 'sit', [
      { journey: 'checkout', required: true, run: goodRun(api, '1.4.0', 'sit', { partial: true }), reasons: [] },
    ]);
    await page.goto(PRINT('1.4.0', '?lang=en&stage=sit'));
    await expect(page.getByRole('list', { name: 'Stages' })).toContainText('sit: 1 journey required, not confirmed');
    await expect(page.locator('.jr-stage-state')).toHaveText('Not confirmed');
    await expect(page.locator('.jr-status')).toHaveText('Not confirmed');
    await expect(page.locator('.jr-stage-state--met, .jr-status--passed')).toHaveCount(0);
    await expect(page.getByRole('alert').filter({ hasText: 'Not confirmed' })).toContainText(
      'checkout: The run is partial',
    );
  });

  test('prints no pass over a clean run of another commit, in the entry as in the summary', async ({ page, api }) => {
    claimMet(api, '1.4.0', 'sit', [
      {
        journey: 'checkout',
        required: true,
        run: goodRun(api, '1.4.0', 'sit', { commitSha: 'b'.repeat(40) }),
        reasons: [],
      },
    ]);
    await page.goto(PRINT('1.4.0', '?lang=en&stage=sit'));
    const entry = page.locator('.jr-entry[data-journey="checkout"]');
    await expect(entry.locator('.jr-status')).toHaveText('Not confirmed');
    await expect(entry.getByRole('alert').filter({ hasText: 'Why this run does not count here' })).toContainText(
      'checkout: the run is of another commit than the release’s',
    );
    await expect(page.getByRole('list', { name: 'Stages' })).toContainText('sit: 1 journey required, not confirmed');
    await expect(page.locator('.jr-status--passed, .jr-stage-state--met')).toHaveCount(0);
  });

  test('summarises a stage that requires nothing as requiring nothing, not as met', async ({ page }) => {
    await page.goto(PRINT('1.4.0', '?lang=en'));
    const summary = page.getByRole('list', { name: 'Stages' });
    await expect(summary.getByRole('listitem').first()).toHaveText('sit: no journey required');
    await expect(summary).not.toContainText(/\bmet\b/);
    await expect(page.locator('.jr-stage-state').first()).toHaveText('Nothing required');
    await page.goto(PRINT('1.4.0', '?lang=id'));
    await expect(page.getByRole('list', { name: 'Tahap' }).getByRole('listitem').first()).toHaveText(
      'sit: tidak ada journey yang wajib',
    );
  });

  test('opens from the release page with the stage and language chosen there', async ({ page, api }) => {
    await prefer(page, { locale: 'id' });
    api.setLocales('id');
    await page.goto(release('1.4.0'));
    await page.locator('section#journeys').getByLabel('Tahap').selectOption('uat');
    await page.locator('section#journeys').getByRole('link', { name: 'Tampilan cetak' }).click();
    await expect(page).toHaveURL(/\/releases\/1\.4\.0\/journeys\/print\?stage=uat&lang=id/);
    await expect(page.getByRole('heading', { name: 'Laporan journey', level: 1 })).toBeVisible();
  });

  test('says there is no ladder only for the server’s no-ladder answer', async ({ page, api }) => {
    api.stageLadder.stages = [];
    await page.goto(PRINT('1.4.0', '?lang=en'));
    await expect(
      page.getByText('This project has no stage ladder yet, so a release has no journeys view.'),
    ).toBeVisible();
  });

  test('says when a release is missing', async ({ page }) => {
    await page.goto(PRINT('9.9.9', '?lang=en'));
    await expect(page.getByText('This page does not exist.')).toBeVisible();
  });
});

// ---------------------------------------------------------------------------------------------- stage setting

test.describe('stage setting: require journeys', () => {
  const STAGES = '/p/toko-kopi/settings/stages';
  const rows = (page: Page) => page.locator('.stage-row');
  const names = (api: MockApi) => api.stageLadder.stages.map((s) => [s.name, s.requireJourneys]);

  test('an admin lists the journeys a stage requires, and the ladder PUT carries the list for every stage', async ({
    page,
    api,
  }) => {
    api.signInAs('rina@tokokopi.example');
    await page.goto(STAGES);
    const sit = rows(page).nth(0);
    await expect(sit.getByText('No journey required')).toBeVisible();
    await sit.getByLabel('Journey name').fill('checkout');
    await sit.getByRole('button', { name: 'Add journey' }).click();
    await expect(sit.getByRole('list', { name: 'Journeys required at sit' }).getByRole('listitem')).toHaveText([
      'checkout',
    ]);
    await expect(sit.getByLabel('Journey name')).toHaveValue('');
    await page.getByRole('button', { name: 'Save the ladder' }).click();
    await expect(page.getByText('Stage ladder saved.')).toBeVisible();
    expect(names(api)).toEqual([
      ['sit', ['checkout']],
      ['uat', []],
      ['production', []],
    ]);
    await page.reload();
    await expect(rows(page).nth(0).getByRole('list', { name: 'Journeys required at sit' })).toContainText('checkout');
    await expect(rows(page).nth(1).getByText('No journey required')).toBeVisible();
    // Saving a different edit afterwards must not drop them.
    await rows(page).nth(1).getByLabel('Sign-offs required').selectOption('2');
    await rows(page).nth(1).getByLabel('QA lead', { exact: true }).check();
    await page.getByRole('button', { name: 'Save the ladder' }).click();
    await expect(page.getByText('Stage ladder saved.')).toBeVisible();
    expect(api.stageLadder.stages[0]?.requireJourneys).toEqual(['checkout']);
    expect(api.csrfMisses).toEqual([]);
  });

  test('offers the project’s journeys as suggestions, and a name typed adds without saving the ladder', async ({
    page,
    api,
  }) => {
    api.signInAs('rina@tokokopi.example');
    await page.goto(STAGES);
    const sit = rows(page).nth(0);
    const suggest = sit.getByRole('group', { name: 'Journeys of this project' });
    await expect(suggest.getByRole('button')).toHaveText(['Add checkout', 'Add loyalty', 'Add refund']);
    await suggest.getByRole('button', { name: 'Add refund' }).click();
    await expect(suggest.getByRole('button')).toHaveText(['Add checkout', 'Add loyalty']);
    await expect(sit.getByRole('list', { name: 'Journeys required at sit' })).toContainText('refund');
    // Enter adds the name; it must not submit the ladder.
    const before = api.stageLadder.updatedAt;
    await sit.getByLabel('Journey name').fill('not-yet-run');
    await sit.getByLabel('Journey name').press('Enter');
    await expect(sit.getByRole('list', { name: 'Journeys required at sit' })).toContainText('not-yet-run');
    await expect(page.getByText('Stage ladder saved.')).toHaveCount(0);
    expect(api.stageLadder.updatedAt).toBe(before);
    // Several names at once.
    await sit.getByLabel('Journey name').fill('alpha, beta  gamma');
    await sit.getByRole('button', { name: 'Add journey' }).click();
    await expect(sit.getByRole('list', { name: 'Journeys required at sit' }).getByRole('listitem')).toHaveText([
      'refund',
      'not-yet-run',
      'alpha',
      'beta',
      'gamma',
    ]);
  });

  test('keeps the suggestion buttons to the cap of 50 too', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    api.stageLadder.stages[0]!.requireJourneys = Array.from({ length: 50 }, (_, i) => `j${i}`);
    const before = api.stageLadder.updatedAt;
    await page.goto(STAGES);
    const sit = rows(page).nth(0);
    const list = sit.getByRole('list', { name: 'Journeys required at sit' }).getByRole('listitem');
    await expect(list).toHaveCount(50);
    await sit
      .getByRole('group', { name: 'Journeys of this project' })
      .getByRole('button', { name: 'Add checkout' })
      .click();
    await expect(list).toHaveCount(50);
    await expect(sit.getByText('A stage may require at most 50 journeys.')).toBeVisible();
    await expect(sit.getByRole('list', { name: 'Journeys required at sit' })).not.toContainText('checkout');
    // Nothing is sent: the ladder is saved only on the button, and a list over the cap never reaches it.
    expect(api.stageLadder.updatedAt).toBe(before);
    // Below the cap a suggestion adds.
    await sit.getByRole('button', { name: 'Remove journey j0' }).click();
    await sit
      .getByRole('group', { name: 'Journeys of this project' })
      .getByRole('button', { name: 'Add checkout' })
      .click();
    await expect(list).toHaveCount(50);
    await expect(sit.getByRole('list', { name: 'Journeys required at sit' })).toContainText('checkout');
  });

  test('removes a journey from the list', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    api.stageLadder.stages[1]!.requireJourneys = ['checkout', 'refund'];
    await page.goto(STAGES);
    const uat = rows(page).nth(1);
    await uat.getByRole('button', { name: 'Remove journey checkout' }).click();
    await expect(uat.getByRole('list', { name: 'Journeys required at uat' }).getByRole('listitem')).toHaveText([
      'refund',
    ]);
    await uat.getByRole('button', { name: 'Remove journey refund' }).click();
    await expect(uat.getByText('No journey required')).toBeVisible();
    await page.getByRole('button', { name: 'Save the ladder' }).click();
    await expect(page.getByText('Stage ladder saved.')).toBeVisible();
    expect(api.stageLadder.stages[1]?.requireJourneys).toEqual([]);
  });

  test('refuses a name that is no journey name, one already listed, and more than 50, before anything is sent', async ({
    page,
    api,
  }) => {
    api.signInAs('rina@tokokopi.example');
    api.stageLadder.stages[0]!.requireJourneys = ['checkout'];
    const before = api.stageLadder.updatedAt;
    await page.goto(STAGES);
    const sit = rows(page).nth(0);
    const input = sit.getByLabel('Journey name');
    await input.fill('Checkout Two');
    await sit.getByRole('button', { name: 'Add journey' }).click();
    await expect(sit.getByText('Not a journey name: Checkout, Two.')).toBeVisible();
    await expect(sit.getByRole('list', { name: 'Journeys required at sit' }).getByRole('listitem')).toHaveText([
      'checkout',
    ]);
    await input.fill('checkout');
    await sit.getByRole('button', { name: 'Add journey' }).click();
    await expect(sit.getByText('Already required here: checkout.')).toBeVisible();
    await expect(sit.getByRole('list', { name: 'Journeys required at sit' }).getByRole('listitem')).toHaveCount(1);
    await input.fill(Array.from({ length: 50 }, (_, i) => `j${i}`).join(' '));
    await sit.getByRole('button', { name: 'Add journey' }).click();
    await expect(sit.getByText('A stage may require at most 50 journeys.')).toBeVisible();
    await expect(sit.getByRole('list', { name: 'Journeys required at sit' }).getByRole('listitem')).toHaveCount(1);
    await input.fill(Array.from({ length: 49 }, (_, i) => `j${i}`).join(' '));
    await sit.getByRole('button', { name: 'Add journey' }).click();
    await expect(sit.getByRole('list', { name: 'Journeys required at sit' }).getByRole('listitem')).toHaveCount(50);
    await input.fill('one-more');
    await sit.getByRole('button', { name: 'Add journey' }).click();
    await expect(sit.getByText('A stage may require at most 50 journeys.')).toBeVisible();
    expect(api.stageLadder.updatedAt).toBe(before);
    expect(api.csrfMisses).toEqual([]);
  });

  test('turning it on holds a release back, and a stage that requires nothing holds nothing', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    await page.goto(release('1.4.2'));
    await expect(page.getByRole('region', { name: 'uat', exact: true })).toContainText('Eligible');
    await page.goto(STAGES);
    await rows(page)
      .nth(0)
      .getByRole('group', { name: 'Journeys of this project' })
      .getByRole('button', { name: 'Add checkout' })
      .click();
    await page.getByRole('button', { name: 'Save the ladder' }).click();
    await expect(page.getByText('Stage ladder saved.')).toBeVisible();
    await page.goto(release('1.4.2'));
    const uat = page.getByRole('region', { name: 'uat', exact: true });
    await expect(uat).toContainText('Waiting');
    await expect(uat.getByText(/checkout at sit ran payments on sha256:/)).toBeVisible();
    await expect(uat.getByRole('button', { name: 'Promote to uat' })).toHaveCount(0);
    await page.goto(release('1.4.1'));
    await expect(page.getByRole('region', { name: 'uat', exact: true })).toContainText('Blocked');
  });

  test('anyone else reads the names in words, and the server refuses their change', async ({ page, api }) => {
    api.stageLadder.stages[1]!.requireJourneys = ['checkout', 'refund'];
    await page.goto(STAGES);
    await expect(
      rows(page).nth(1).getByRole('list', { name: 'Journeys required at uat' }).getByRole('listitem'),
    ).toHaveText(['checkout', 'refund']);
    await expect(rows(page).nth(1)).toContainText('Required journeys:');
    await expect(rows(page).nth(0)).toContainText('No journey required');
    await expect(page.getByLabel('Journey name')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Remove journey|Add journey/ })).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Journeys of this project' })).toHaveCount(0);
    const put = await apiCall(page, 'PUT', '/projects/toko-kopi/stages', {
      stages: [{ name: 'sit', requireJourneys: ['checkout'] }],
    });
    expect(put.status).toBe(403);
    expect(api.stageLadder.stages[0]?.requireJourneys).toEqual([]);
  });

  test('the server stores a list of journey names, defaults it to none, and refuses anything else', async ({
    page,
    api,
  }) => {
    api.signInAs('rina@tokokopi.example');
    await page.goto(STAGES);
    const put = (stages: unknown) => apiCall(page, 'PUT', '/projects/toko-kopi/stages', { stages });
    expect((await put([{ name: 'a', requireJourneys: 'checkout' }])).status).toBe(400);
    expect((await put([{ name: 'a', requireJourneys: [1] }])).status).toBe(400);
    expect((await put([{ name: 'a', requireJourneys: ['Checkout'] }])).status).toBe(400);
    expect((await put([{ name: 'a', requireJourneys: ['x', 'x'] }])).status).toBe(400);
    expect((await put([{ name: 'a', requireJourneys: Array.from({ length: 51 }, (_, i) => `j${i}`) }])).status).toBe(
      400,
    );
    expect((await put([{ name: 'a' }, { name: 'b', requireJourneys: ['checkout'] }])).status).toBe(200);
    expect(names(api)).toEqual([
      ['a', []],
      ['b', ['checkout']],
    ]);
  });

  test('an instance admin who is no member of the project gets no journey controls', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    api.members = api.members.filter((m) => m.user.email !== 'rina@tokokopi.example');
    await page.goto(STAGES);
    await expect(page.getByLabel('Journey name')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save the ladder' })).toHaveCount(0);
  });

  test('is in Bahasa Indonesia too', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    await prefer(page, { locale: 'id' });
    api.setLocales('id');
    await page.goto(STAGES);
    const sit = rows(page).first();
    await sit.getByLabel('Nama journey').fill('Checkout');
    await sit.getByRole('button', { name: 'Tambah journey' }).click();
    await expect(sit.getByText('Bukan nama journey: Checkout.')).toBeVisible();
    await sit
      .getByRole('group', { name: 'Journey proyek ini' })
      .getByRole('button', { name: 'Tambah checkout' })
      .click();
    await expect(sit.getByRole('list', { name: 'Journey yang wajib di sit' })).toContainText('checkout');
    await expect(sit.getByText('Journey yang wajib').first()).toBeVisible();
  });
});
