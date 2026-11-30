/**
 * The e2e tests' entry point. `api` is the mocked server (support/mock-api.ts), installed on every page before it
 * loads. Set VGATE_E2E_SERVER=<url> to run the same tests against a real server instead (phase C): then nothing is
 * mocked and tests that need seeded mock state are skipped by `mockOnly`.
 */
import AxeBuilder from '@axe-core/playwright';
import { test as base, expect, type Page } from '@playwright/test';
import { CSRF, MockApi } from './mock-api.ts';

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

/**
 * One API call made from the page with the session's CSRF header, as the dashboard itself would make it: to check
 * that the server (here the mock, which follows the contract) enforces a rule the interface only explains.
 */
export async function apiCall(
  page: Page,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  json?: unknown,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  return page.evaluate(
    async ({ method, path, json, csrf }) => {
      const response = await fetch(`/api/v1${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Vgate-CSRF': csrf },
        body: json === undefined ? undefined : JSON.stringify(json),
      });
      const text = await response.text();
      return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
    },
    { method, path, json, csrf: CSRF },
  );
}
