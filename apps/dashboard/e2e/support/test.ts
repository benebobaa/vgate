/**
 * The e2e tests' entry point. `api` is the mocked server (support/mock-api.ts), installed on every page before it
 * loads. Set VGATE_E2E_SERVER=<url> to run the same tests against a real server instead (phase C): then nothing is
 * mocked and tests that need seeded mock state are skipped by `mockOnly`.
 */
import AxeBuilder from '@axe-core/playwright';
import { test as base, expect, type Page } from '@playwright/test';
import { MockApi } from './mock-api.ts';

export const REAL_SERVER = process.env.VGATE_E2E_SERVER;

/** The mocked server behind each page, so `prefer` can pin the accounts' saved locale too. */
const apis = new WeakMap<Page, MockApi>();

export const test = base.extend<{ api: MockApi }>({
  api: [
    async ({ page }, use) => {
      const api = new MockApi();
      apis.set(page, api);
      if (!REAL_SERVER) await api.install(page);
      await use(api);
    },
    { auto: true },
  ],
});

export { expect };

/** Skips a test that relies on mock-only state (seeded fixtures, fresh server) when running against a real server. */
export function mockOnly() {
  test.skip(!!REAL_SERVER, 'needs the mocked API');
}

/** Fails on any WCAG 2.1 A/AA violation on the page as it is now. */
export async function expectAccessible(page: Page, exclude: string[] = []) {
  let builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']);
  for (const selector of exclude) builder = builder.exclude(selector);
  const results = await builder.analyze();
  const summary = results.violations.map(
    (v) =>
      `${v.id} (${v.impact}): ${v.nodes
        .map((n) => n.target.join(' '))
        .slice(0, 3)
        .join(' | ')}`,
  );
  expect(summary, 'axe violations').toEqual([]);
}

/** Pins the locale and theme the app starts with (localStorage) before the first navigation. */
export async function prefer(page: Page, prefs: { locale?: 'id' | 'en'; theme?: 'light' | 'dark' }) {
  if (prefs.locale) apis.get(page)?.setLocales(prefs.locale);
  await page.addInitScript((p) => {
    // Only on the first load: a later choice made in the app must survive reloads.
    if (sessionStorage.getItem('vgate.e2e.prefs')) return;
    sessionStorage.setItem('vgate.e2e.prefs', '1');
    if (p.locale) localStorage.setItem('vgate.locale', p.locale);
    if (p.theme) localStorage.setItem('vgate.theme', p.theme);
  }, prefs);
}
