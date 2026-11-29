import { RUN_IDS } from './support/fixtures.ts';
import { expect, test } from './support/test.ts';

test('the dashboard makes no request outside its own origin (fonts and icons are bundled)', async ({
  page,
  api,
  baseURL,
}) => {
  api.signInAs('rina@tokokopi.example');
  const own = new URL(baseURL as string).origin;
  const foreign: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.protocol !== 'data:' && url.protocol !== 'blob:' && url.origin !== own) foreign.push(request.url());
  });
  for (const path of [
    '/login',
    '/p/toko-kopi',
    '/p/toko-kopi/runs',
    `/p/toko-kopi/runs/${RUN_IDS.storefront}?tab=evidence`,
  ]) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
  }
  expect(foreign).toEqual([]);
});
