import { createHash } from 'node:crypto';
import { shopScreenshot } from './support/png.ts';
import { expect, prefer, test } from './support/test.ts';

test('a QA lead uploads a manual result: files are hashed in the browser, uploaded, and the run opens', async ({
  page,
  api,
}) => {
  api.signInAs('dewi@tokokopi.example');
  await prefer(page, { locale: 'en' });
  const png = shopScreenshot(2, { width: 400, height: 300 });
  const log = Buffer.from('tapped Pay, waited 4 s, receipt shown\n');
  await page.goto('/p/toko-kopi/upload');

  await page.getByRole('button', { name: 'Upload result' }).click();
  await expect(page.getByText('Fix the highlighted fields.')).toBeVisible();
  await expect(page.getByText('Add at least one file', { exact: false })).toBeVisible();

  await page.getByLabel('What was tested').fill('Refund to e-wallet');
  await page.getByText('Needs a person', { exact: true }).click();
  await page.getByLabel(/^Service/).fill('payments');
  await page.getByLabel(/^Summary/).fill('Refund arrived, but the amount shown is rounded.');
  await page.locator('input[type=file]').setInputFiles([
    { name: 'refund-screen.png', mimeType: 'image/png', buffer: png },
    { name: 'notes.log', mimeType: 'text/plain', buffer: log },
  ]);
  const sha = createHash('sha256').update(png).digest('hex');
  await expect(page.getByText(`sha256 ${sha.slice(0, 12)}`)).toBeVisible();
  await page.getByLabel('Test name: refund-screen.png').fill('[PAY-301] refund to e-wallet');
  await page.getByRole('button', { name: 'Upload result' }).click();

  await expect(page).toHaveURL(/\/p\/toko-kopi\/runs\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { name: 'Refund to e-wallet', level: 1 })).toBeVisible();
  await expect(page.locator('.run-head').getByText('Manual result — not verified')).toBeVisible();
  await expect(page.locator('.run-head').getByText('Needs a person', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open [PAY-301] refund to e-wallet' })).toBeVisible();

  const puts = api.calls.filter((c) => c.startsWith('PUT /bundles/'));
  expect(puts).toHaveLength(2);
  expect(puts.some((c) => c.endsWith(sha))).toBe(true);
  expect(api.calls.some((c) => /^POST \/bundles\/[0-9a-f-]+\/complete$/.test(c))).toBe(true);
  expect(api.csrfMisses).toEqual([]);
  const manifest = [...api.pending.values()][0]?.manifest;
  expect(manifest).toMatchObject({
    schema: 'vgate.bundle/1',
    kind: 'manual',
    project: 'toko-kopi',
    service: 'payments',
    outcome: 'attention',
    documents: [],
  });
  expect(manifest?.artifacts.map((a) => [a.path, a.kind, a.mediaType])).toEqual([
    ['manual/refund-screen.png', 'screenshot', 'image/png'],
    ['manual/notes.log', 'log', 'text/plain'],
  ]);
});

test('a stakeholder is told to ask someone else to upload', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await prefer(page, { locale: 'en' });
  await page.goto('/p/toko-kopi/upload');
  await expect(page.getByText('Stakeholders review results but do not upload them.', { exact: false })).toBeVisible();
  await expect(page.locator('form')).toHaveCount(0);
});

test('files are fingerprinted one at a time; a file that cannot be read can be retried or removed', async ({
  page,
  api,
}) => {
  api.signInAs('dewi@tokokopi.example');
  await prefer(page, { locale: 'en' });
  // Instrument SubtleCrypto: count concurrent digests, and fail the 7-byte file "BROKEN!".
  await page.addInitScript(() => {
    const original = crypto.subtle.digest.bind(crypto.subtle);
    const w = window as unknown as { inFlight: number; maxInFlight: number };
    w.inFlight = 0;
    w.maxInFlight = 0;
    crypto.subtle.digest = async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
      w.inFlight++;
      w.maxInFlight = Math.max(w.maxInFlight, w.inFlight);
      try {
        await new Promise((r) => setTimeout(r, 50));
        if ((data as ArrayBuffer).byteLength === 7) throw new Error('NotReadableError');
        return await original(algorithm, data);
      } finally {
        w.inFlight--;
      }
    };
  });
  await page.goto('/p/toko-kopi/upload');
  await page.locator('input[type=file]').setInputFiles([
    { name: 'a.png', mimeType: 'image/png', buffer: shopScreenshot(0, { width: 64, height: 48 }) },
    { name: 'b.png', mimeType: 'image/png', buffer: shopScreenshot(1, { width: 64, height: 48 }) },
    { name: 'broken.log', mimeType: 'text/plain', buffer: Buffer.from('BROKEN!') },
    { name: 'c.log', mimeType: 'text/plain', buffer: Buffer.from('fine\n') },
  ]);
  const broken = page.locator('.upload-file', { hasText: 'broken.log' });
  await expect(broken.getByRole('alert')).toContainText('This file could not be read (NotReadableError)');
  await expect(page.locator('.upload-file', { hasText: 'c.log' })).toContainText('sha256');
  expect(await page.evaluate(() => (window as unknown as { maxInFlight: number }).maxInFlight)).toBe(1);

  await page.getByLabel('What was tested').fill('Menu photos');
  await page.getByRole('button', { name: 'Upload result' }).click();
  await expect(page.getByText('Some files could not be read. Try them again or remove them.')).toBeVisible();
  await broken.getByRole('button', { name: 'Try again' }).click();
  await expect(broken.getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: 'Remove broken.log' }).click();
  await page.getByRole('button', { name: 'Upload result' }).click();
  await expect(page).toHaveURL(/\/runs\/[0-9a-f-]{36}$/);
});

test('a file over the server limit is refused before it is read', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  await prefer(page, { locale: 'en' });
  await page.goto('/p/toko-kopi/upload');
  await page.locator('.dropzone').waitFor();
  // A 513 MiB file, made in the page so the test does not have to hold it.
  await page.evaluate(() => {
    const input = document.querySelector('input[type=file]') as HTMLInputElement;
    const big = new File([new Blob([new Uint8Array(1)])], 'huge.mp4', { type: 'video/mp4' });
    Object.defineProperty(big, 'size', { value: 513 * 1024 * 1024 });
    const dt = new DataTransfer();
    dt.items.add(big);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect(
    page.getByText('huge.mp4 was not added: it is larger than the 512 MB the server accepts.'),
  ).toBeVisible();
  await expect(page.locator('.upload-file')).toHaveCount(0);
});

test('blob uploads are retried on 408/429/503; a server that stays busy gets a clear message and a resume', async ({
  page,
  api,
}) => {
  api.signInAs('dewi@tokokopi.example');
  await prefer(page, { locale: 'en' });
  await page.goto('/p/toko-kopi/upload');
  await page.getByLabel('What was tested').fill('Receipt printer');
  await page
    .locator('input[type=file]')
    .setInputFiles([
      { name: 'receipt.png', mimeType: 'image/png', buffer: shopScreenshot(6, { width: 80, height: 60 }) },
    ]);
  await expect(page.locator('.upload-file')).toContainText('sha256');

  // Five busy answers in a row: the upload gives up with an explanation, nothing is lost.
  api.blobFailures = [503, 429, 408, 503, 503];
  await page.getByRole('button', { name: 'Upload result' }).click();
  await expect(page.getByText('The server stayed busy or timed out after 5 tries.', { exact: false })).toBeVisible();
  expect(api.calls.filter((c) => c.startsWith('PUT /bundles/'))).toHaveLength(5);
  const firstBundle = [...api.pending.keys()][0];

  // Two more busy answers, then it goes through: same bundle resumed, run opens.
  api.blobFailures = [503, 429];
  await page.getByRole('button', { name: 'Upload result' }).click();
  await expect(page).toHaveURL(/\/runs\/[0-9a-f-]{36}$/);
  expect([...api.pending.keys()]).toEqual([firstBundle]);
  expect(api.calls.filter((c) => c.startsWith('PUT /bundles/'))).toHaveLength(8);
});
