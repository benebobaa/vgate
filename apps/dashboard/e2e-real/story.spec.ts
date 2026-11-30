/**
 * The whole story against the real server and the real CLI: first-run setup, a project, its people, a runner enrolled
 * with `vgate runner enroll`, signed evidence pushed with `vgate push`, sign-off by a stakeholder in another session,
 * a manual result its uploader cannot approve, the audit chain, a signed webhook delivery, and the language saved on
 * the account.
 */
import { createHmac } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import type { ChangeDetail, GithubIntegration, Kpis, Me, RunDetail, SetupState, Stats } from '../src/api/types.ts';
import { shopScreenshot } from '../e2e/support/png.ts';
import {
  decisionEvidence,
  FIX_SHA,
  fixedGateEvidence,
  gateEvidence,
  MERGE_SHA,
  pullRequestEnv,
  SCREENSHOTS,
} from './support/evidence.ts';
import { githubRequests, readState, vgate, webhookReceiver, type Delivery } from './support/stack.ts';

test.describe.configure({ mode: 'serial' });

const PASSWORD = 'kopi-susu-gula-aren-2026'; // gitleaks:allow (throwaway test account)
const ADMIN = { name: 'Rina Wijaya', email: 'rina@tokokopi.example' };
const STAKEHOLDER = { name: 'Budi Santoso', email: 'budi@tokokopi.example' };
const ENGINEER = { name: 'Agus Pratama', email: 'agus@tokokopi.example' };
const SLUG = 'toko-kopi';
const GITHUB_TOKEN = 'github_pat_11E2EFAKE0123456789abcdefghij';

const state = readState();
const home = join(state.tmp, 'runner-home');
mkdirSync(home, { recursive: true });

let admin: Page;
let stakeholder: Page;
let engineer: Page;
const contexts: BrowserContext[] = [];
let receiver: Awaited<ReturnType<typeof webhookReceiver>>;
let webhookSecret = '';
let gateRunId = '';
let gateSha = '';
let manualRunUrl = '';

async function newPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ baseURL: state.url, locale: 'en-GB' });
  // Start every person in English on this device; the account's saved language takes over once signed in.
  await context.addInitScript(() => {
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('vgate.locale', 'en');
    }
  });
  contexts.push(context);
  return context.newPage();
}

/** People the admin created sign in with the temporary password once, then must choose their own. */
const OWN_PASSWORD = 'my-own-kopi-password-2026';

async function signIn(page: Page, who: { email: string }) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(who.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Choose your own password' })).toBeVisible();
  await page.getByLabel('Temporary password').fill(PASSWORD);
  await page.getByLabel('New password', { exact: true }).fill(OWN_PASSWORD);
  await page.getByLabel('Repeat the new password').fill(OWN_PASSWORD);
  await page.getByRole('button', { name: 'Save and continue' }).click();
  await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
}

/** A GET through the person's own session, typed with the contract. */
async function get<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.ok(), `${path}: ${response.status()}`).toBe(true);
  return (await response.json()) as T;
}

async function expectAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([]);
}

function verifySignature(delivery: Delivery, secret: string) {
  const expected = `sha256=${createHmac('sha256', secret).update(delivery.body, 'utf8').digest('hex')}`;
  expect(delivery.headers['x-vgate-signature']).toBe(expected);
}

test.beforeAll(async ({ browser }) => {
  admin = await newPage(browser);
  stakeholder = await newPage(browser);
  engineer = await newPage(browser);
  receiver = await webhookReceiver();
});

test.afterAll(async () => {
  for (const context of contexts) await context.close();
  await receiver?.close();
});

test('a fresh server sends sign-in to the first-run setup; the admin is created in the UI', async () => {
  await admin.goto('/login');
  await expect(admin).toHaveURL(/\/setup$/);
  await admin.getByLabel('Full name').fill(ADMIN.name);
  await admin.getByLabel('Email').fill(ADMIN.email);
  await admin.getByLabel('Password').fill(PASSWORD);
  await admin.getByRole('button', { name: 'Create administrator' }).click();
  await expect(admin.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
  expect(await get<SetupState>(admin, '/api/v1/auth/setup')).toEqual({ needed: false });
});

test('the admin creates the project and two people, and adds them as members', async () => {
  await admin.getByRole('button', { name: 'New project' }).first().click();
  const dialog = admin.getByRole('dialog', { name: 'Create a project' });
  await dialog.getByLabel('Display name').fill('Toko Kopi');
  await expect(dialog.getByLabel('Short name')).toHaveValue(SLUG);
  await dialog.getByLabel(/Repository URL/).fill('https://git.example.com/toko-kopi/shop');
  await dialog.getByRole('button', { name: 'New project' }).click();
  await expect(admin).toHaveURL(new RegExp(`/p/${SLUG}$`));
  await expect(admin.getByRole('heading', { name: 'Get the first evidence in' })).toBeVisible();

  for (const person of [STAKEHOLDER, ENGINEER]) {
    await admin.goto('/admin/users');
    await admin.getByRole('button', { name: 'New user' }).click();
    const create = admin.getByRole('dialog', { name: 'Create a user' });
    await create.getByLabel('Full name').fill(person.name);
    await create.getByLabel('Email').fill(person.email);
    await create.getByLabel(/^Password/).fill(PASSWORD);
    await create.getByLabel('Language').selectOption('en');
    await create.getByRole('button', { name: 'New user' }).click();
    await expect(admin.getByText(`${person.name} was created.`)).toBeVisible();
  }

  await admin.goto(`/p/${SLUG}/settings/members`);
  for (const [person, role] of [
    [STAKEHOLDER, 'stakeholder'],
    [ENGINEER, 'engineer'],
  ] as const) {
    await admin.getByLabel('Email').fill(person.email);
    await admin.getByRole('button', { name: 'Find' }).click();
    await admin.getByLabel(`Add ${person.name} as`).selectOption(role);
    await admin.getByRole('button', { name: 'Add a member' }).click();
    await expect(admin.getByText(`${person.name} was added.`)).toBeVisible();
  }
  await expect(admin.locator('.person')).toHaveCount(3);
});

test('a webhook rule points at a local receiver; its secret is shown once', async () => {
  await admin.goto(`/p/${SLUG}/settings/notifications`);
  await admin.getByLabel('Channel').selectOption('webhook');
  await admin.getByLabel('Send to').fill(receiver.url);
  await admin.getByLabel('A run needs a person').uncheck();
  await admin.getByLabel('Someone signed off').check();
  await admin.getByRole('button', { name: 'Add a rule' }).last().click();
  const dialog = admin.getByRole('dialog', { name: 'Webhook signing secret' });
  await expect(dialog).toBeVisible();
  webhookSecret = (await dialog.locator('code').textContent())?.trim() ?? '';
  expect(webhookSecret.length).toBeGreaterThan(16);
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(admin.locator('.rule', { hasText: receiver.url })).toContainText('Signed');
});

test('GitHub sign-off status is connected with a write-only token', async () => {
  await admin.goto(`/p/${SLUG}/settings/integrations`);
  await expect(admin.getByText('Not connected')).toBeVisible();
  await admin.getByLabel('Repository').fill('toko-kopi/shop');
  await admin.getByLabel('Fine-grained token').fill(GITHUB_TOKEN);
  await admin.getByRole('button', { name: 'Connect' }).click();
  await expect(admin.getByText('Connected to toko-kopi/shop')).toBeVisible();
  await expect(admin.getByLabel('Fine-grained token')).toHaveValue('');
  const github = await get<GithubIntegration>(admin, `/api/v1/projects/${SLUG}/integrations/github`);
  expect(github).toMatchObject({ configured: true, repo: 'toko-kopi/shop', statusContext: 'vgate/sign-off' });
  expect(JSON.stringify(github)).not.toContain(GITHUB_TOKEN);
});

test('a runner is enrolled with the real CLI using a token issued in the UI', async () => {
  await admin.goto(`/p/${SLUG}/settings/runners`);
  await admin.getByRole('button', { name: 'Issue an enrolment token' }).click();
  const dialog = admin.getByRole('dialog', { name: 'Enrolment token' });
  const command = (await dialog.locator('code').first().textContent()) ?? '';
  expect(command).toMatch(
    new RegExp(`^vgate runner enroll --server ${state.url.replace(/[.]/g, '\\.')} --token \\S+$`),
  );
  await expect(dialog.locator('code').nth(1)).toHaveText(`${command} --print-env`);
  const token = /--token (\S+)/.exec(command)?.[1] ?? '';
  await dialog.getByRole('button', { name: 'Done' }).click();

  const enrolled = vgate(['runner', 'enroll', '--server', state.url, '--token', token, '--name', 'ci-e2e'], home);
  expect(enrolled.code, `${enrolled.stdout}\n${enrolled.stderr}`).toBe(0);
  expect(enrolled.json?.ok).toBe(true);
  // The token was single-use.
  const again = vgate(
    ['runner', 'enroll', '--server', state.url, '--token', token, '--name', 'ci-e2e-2', '--force'],
    home,
  );
  expect(again.code).not.toBe(0);

  await admin.reload();
  const row = admin.locator('tr', { hasText: 'ci-e2e' });
  await expect(row).toContainText('Active');
  await expect(row).toContainText(`(${ADMIN.name})`);
  // The token is listed as used, by whom, and never with its value.
  const tokens = admin.getByRole('region', { name: 'Enrolment tokens' });
  await expect(tokens.locator('tbody tr')).toHaveCount(1);
  await expect(tokens.locator('tbody tr')).toContainText('Used');
  await expect(tokens.locator('tbody tr')).toContainText(ADMIN.name);
  await expect(tokens).not.toContainText(token);
  // A second, unused token can be revoked.
  await admin.getByRole('button', { name: 'Issue an enrolment token' }).click();
  await admin.getByRole('dialog', { name: 'Enrolment token' }).getByRole('button', { name: 'Done' }).click();
  await expect(tokens.locator('tbody tr').first()).toContainText('Unused');
  await tokens.getByRole('button', { name: /^Revoke/ }).click();
  await admin.getByRole('dialog', { name: 'Revoke enrolment token' }).getByRole('button', { name: 'Revoke' }).click();
  await expect(tokens.locator('tbody tr').first()).toContainText('Revoked');
});

test('the real CLI pushes signed gate evidence; the run shows its screenshots and signature', async () => {
  const project = join(state.tmp, 'project');
  const { sha } = gateEvidence(project);
  gateSha = sha;
  void sha;
  // Pushed from pull request #77's CI job, with what the agent's work cost.
  const pushed = vgate(
    [
      'push',
      '--root',
      project,
      '--project',
      SLUG,
      '--stage',
      'uat',
      '--cost-usd',
      '0.42',
      '--cost-input-tokens',
      '120000',
      '--cost-output-tokens',
      '9000',
      '--cost-agent',
      'claude-code',
    ],
    home,
    pullRequestEnv(gateSha, state.tmp),
  );
  expect(pushed.code, `${pushed.stdout}\n${pushed.stderr}`).toBe(0);
  expect(pushed.json?.ok).toBe(true);

  // A signed delivery for the failed run reaches the receiver.
  await expect
    .poll(() => receiver.deliveries.find((d) => d.headers['x-vgate-event'] === 'run.failed'), { timeout: 20_000 })
    .toBeTruthy();
  const failed = receiver.deliveries.find((d) => d.headers['x-vgate-event'] === 'run.failed') as Delivery;
  verifySignature(failed, webhookSecret);
  expect(failed.body).toContain('storefront');

  await admin.goto(`/p/${SLUG}/runs`);
  const row = admin.locator('.run-row', { hasText: 'storefront' }).first();
  await expect(row).toContainText('Failed');
  await expect(row).toContainText('ci-e2e');
  await expect(row).toContainText(sha.slice(0, 7));
  await expect(row).toContainText('3 screenshots');
  await row.locator('.run-row__title').click();
  await expect(admin).toHaveURL(/\/runs\/[0-9a-f-]{36}$/);
  gateRunId = admin.url().split('/').pop() ?? '';

  await expect(admin.getByText('Signed by runner ci-e2e')).toBeVisible();
  // The verdict is over 256 KiB: the server does not inline it; the page fetched it and rendered it all the same.
  const detail = await get<RunDetail>(admin, `/api/v1/runs/${gateRunId}`);
  expect(detail.documentsTruncated).toEqual(['verdict.json']);
  expect(detail.documents).toEqual({});
  await expect(admin.getByText('[SF-204] pays with a saved card').first()).toBeVisible();
  await expect(admin.getByText('POST /api/payments 402 CARD_DECLINED')).toBeVisible();
  const thumbs = admin.getByRole('button', { name: /^Open / });
  await expect(thumbs).toHaveCount(SCREENSHOTS.length);
  for (const img of await admin.locator('.shot img').all()) {
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBeGreaterThan(0);
  }
  await expectAccessible(admin);
  await admin.screenshot({ path: test.info().outputPath('real-run-detail.png'), fullPage: true });
  // The HTML coverage report is a download only, served as an attachment.
  await admin.getByRole('tab', { name: /Evidence/ }).click();
  const report = admin.locator('.file', { hasText: 'index.html' });
  await expect(report).toContainText('Download only');
  const href = (await report.getByRole('link', { name: /Download/ }).getAttribute('href')) ?? '';
  const served = await admin.request.get(href);
  expect(served.headers()['content-type']).toBe('application/octet-stream');
  expect(served.headers()['content-disposition']).toMatch(/^attachment/);
  expect(served.headers()['x-content-type-options']).toBe('nosniff');
});

test('the stakeholder signs the run off in their own session; the webhook delivery is signed', async () => {
  await signIn(stakeholder, STAKEHOLDER);
  await stakeholder.goto(`/p/${SLUG}/runs/${gateRunId}`);
  await stakeholder.getByRole('radio', { name: 'Approve' }).click();
  await expect(stakeholder.getByText('vgate judged this run as failed.', { exact: false })).toBeVisible();
  await stakeholder.getByLabel(/Comment/).fill('Known payment-provider sandbox outage; accepted for UAT.');
  await stakeholder.getByRole('button', { name: 'Approve this run' }).click();
  await expect(stakeholder.locator('.history')).toContainText(`${STAKEHOLDER.name} approved`);
  await expect(stakeholder.locator('.history')).toContainText('Stakeholder');

  const run = await get<RunDetail>(admin, `/api/v1/runs/${gateRunId}`);
  expect(run.approval).toBe('approved');
  expect(run.approvals[0]?.comment).toBe('Known payment-provider sandbox outage; accepted for UAT.');

  await expect
    .poll(() => receiver.deliveries.some((d) => d.headers['x-vgate-event'] === 'approval.recorded'), {
      timeout: 20_000,
    })
    .toBe(true);
  verifySignature(
    receiver.deliveries.find((d) => d.headers['x-vgate-event'] === 'approval.recorded') as Delivery,
    webhookSecret,
  );
});

test('the engineer uploads a manual result and cannot approve it; the stakeholder can', async () => {
  await signIn(engineer, ENGINEER);
  await engineer.goto(`/p/${SLUG}/upload`);
  await engineer.getByLabel('What was tested').fill('Checkout with QRIS on Android');
  await engineer.getByLabel(/^Service/).fill('storefront');
  await engineer.getByLabel(/^Summary/).fill('Paid 2 kopi susu with QRIS on a Pixel 6; receipt correct.');
  const png = shopScreenshot(2, { width: 360, height: 640 });
  await engineer.locator('input[type=file]').setInputFiles([
    { name: 'qris-receipt.png', mimeType: 'image/png', buffer: png },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Tested on Pixel 6, Chrome 131.\n') },
  ]);
  await engineer.getByLabel('Test name: qris-receipt.png').fill('[SF-301] QRIS receipt');
  await engineer.getByRole('button', { name: 'Upload result' }).click();
  await expect(engineer).toHaveURL(/\/runs\/[0-9a-f-]{36}$/, { timeout: 30_000 });
  manualRunUrl = new URL(engineer.url()).pathname;
  await expect(engineer.locator('.run-head').getByText('Manual result — not verified')).toBeVisible();
  await expect(engineer.getByText('Your role here is Engineer.', { exact: false })).toBeVisible();
  const shot = engineer.locator('.shot img').first();
  await expect.poll(() => shot.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(360);

  // The server refuses it too, whatever the UI shows.
  const me = await get<Me>(engineer, '/api/v1/auth/me');
  const runId = manualRunUrl.split('/').pop() ?? '';
  const direct = await engineer.request.post(`/api/v1/runs/${runId}/approvals`, {
    data: { decision: 'approve' },
    headers: { 'X-Vgate-CSRF': me.csrfToken },
  });
  expect(direct.status()).toBe(403);

  await stakeholder.goto(manualRunUrl);
  await expect(
    stakeholder.getByText('This is a manual result: no runner verified it.', { exact: false }),
  ).toBeVisible();
  await stakeholder.getByRole('radio', { name: 'Approve' }).click();
  await stakeholder.getByRole('button', { name: 'Approve this run' }).click();
  await expect(stakeholder.locator('.history')).toContainText(`${STAKEHOLDER.name} approved`);
  const run = await get<RunDetail>(stakeholder, `/api/v1/runs/${runId}`);
  expect(run.origin).toMatchObject({ type: 'manual', user: ENGINEER.name, userId: me.user.id });
  expect(run.signature.verified).toBe(false);
});

test('the change: fixed with new code, a merge decision needs a person; its approval accepts it and tells GitHub', async () => {
  // The fix lands as a new commit on pull request #77: the same gate passes there, then the merge decision.
  const fixed = join(state.tmp, 'project-fixed');
  fixedGateEvidence(fixed);
  const regate = vgate(
    ['push', '--root', fixed, '--project', SLUG, '--stage', 'uat'],
    home,
    pullRequestEnv(FIX_SHA, state.tmp),
  );
  expect(regate.code, `${regate.stdout}\n${regate.stderr}`).toBe(0);
  const project = join(state.tmp, 'project-decision');
  decisionEvidence(project, FIX_SHA);
  const pushed = vgate(
    ['push', '--root', project, '--project', SLUG, '--stage', 'uat'],
    home,
    pullRequestEnv(FIX_SHA, state.tmp),
  );
  expect(pushed.code, `${pushed.stdout}\n${pushed.stderr}`).toBe(0);

  // GitHub hears "pending" for the head commit while a person must look.
  // Statuses go to the pull request's head commit (from the event file), never to the synthetic merge commit.
  const statuses = () => githubRequests(state).filter((r) => r.path === `/repos/toko-kopi/shop/statuses/${FIX_SHA}`);
  await expect.poll(() => statuses().map((r) => r.body.state), { timeout: 20_000 }).toContain('pending');
  const pending = statuses().find((r) => r.body.state === 'pending');
  expect(pending).toMatchObject({ method: 'POST', authorization: `Bearer ${GITHUB_TOKEN}` });
  expect(pending?.body.context).toBe('vgate/sign-off');

  // The change page tells the whole story: the failed gate, then the decision, oldest first.
  await stakeholder.goto(`/p/${SLUG}/changes`);
  const row = stakeholder.locator('.change', { hasText: 'PR #77' });
  await expect(row).toContainText('Open');
  await expect(row).toContainText('3 runs');
  await expect(row).toContainText('$0.42');
  await row.locator('.change__title').click();
  await expect(stakeholder).toHaveURL(/\/changes\/pr-77$/);
  const items = stakeholder.locator('.timeline__item');
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText('gate storefront/uat');
  await expect(items.nth(0)).toContainText('Failed');
  await expect(items.nth(1)).toContainText('Passed');
  await expect(items.nth(1)).toContainText(FIX_SHA.slice(0, 7));
  await expect(items.nth(2)).toContainText('Needs a person');
  await expectAccessible(stakeholder);

  // The stakeholder approves the decision: the change is accepted, reworked (its gate failed first), and GitHub hears success.
  await items.nth(2).locator('.timeline__title').click();
  await stakeholder.getByRole('radio', { name: 'Approve' }).click();
  await stakeholder.getByLabel(/Comment/).fill('Retry policy reviewed with the payments team.');
  await stakeholder.getByRole('button', { name: 'Approve this run' }).click();
  await expect(stakeholder.locator('.history')).toContainText(`${STAKEHOLDER.name} approved`);
  await expect.poll(() => statuses().map((r) => r.body.state), { timeout: 20_000 }).toContain('success');
  const change = await get<ChangeDetail>(stakeholder, `/api/v1/projects/${SLUG}/changes/pr-77`);
  // Reworked: the gate failed, and the same gate ran again on a different commit.
  expect(change).toMatchObject({
    state: 'accepted',
    reworked: true,
    revert: false,
    runs: 3,
    costUsd: 0.42,
    manualOnly: false,
  });
  expect(change.timeline.map((r) => r.kind)).toEqual(['gate', 'gate', 'decision']);
  await expect
    .poll(
      async () => (await get<GithubIntegration>(admin, `/api/v1/projects/${SLUG}/integrations/github`)).lastDeliveredAt,
    )
    .toBeTruthy();
  expect(githubRequests(state).filter((r) => r.path.includes(MERGE_SHA))).toEqual([]);
  expect(githubRequests(state).every((r) => r.path === `/repos/toko-kopi/shop/statuses/${FIX_SHA}`)).toBe(true);
  // The run records the head commit it was about.
  const decision = change.timeline.find((r) => r.kind === 'decision');
  expect(decision?.pullRequest?.headSha).toBe(FIX_SHA);
});

test('an escaped defect is recorded against the change and shows on it', async () => {
  await engineer.goto(`/p/${SLUG}/incidents`);
  await engineer.getByRole('button', { name: 'Record an escaped defect' }).first().click();
  const dialog = engineer.getByRole('dialog', { name: 'Record an escaped defect' });
  await dialog.getByLabel('What went wrong').fill('Saved card charged twice on retry');
  await dialog.getByLabel('Severity').selectOption('critical');
  await dialog.getByLabel(/Change that introduced it/).selectOption({ label: '#77 decision vs origin/main' });
  await dialog.getByLabel(/Service/).fill('storefront');
  await dialog.getByLabel(/Ticket or postmortem/).fill('https://tickets.tokokopi.example/SHOP-611');
  await dialog.getByRole('button', { name: 'Record an escaped defect' }).click();
  const item = engineer.locator('.incident', { hasText: 'Saved card charged twice on retry' });
  await expect(item).toContainText('Critical');
  await expect(item).toContainText('tickets.tokokopi.example');
  await item.getByLabel(/Regression test/).fill('[INC-1] a retried saved-card payment charges once');
  await item.getByRole('button', { name: 'Save test' }).click();
  await expect(engineer.getByText('Regression test saved.')).toBeVisible();
  await expectAccessible(engineer);
  await engineer.goto(`/p/${SLUG}/changes/pr-77`);
  await expect(engineer.getByText('Saved card charged twice on retry')).toBeVisible();
});

test('the overview counts it all; the runs filter finds the manual result', async () => {
  await admin.goto(`/p/${SLUG}`);
  const kpi = (label: string) =>
    admin.locator('.kpi').filter({ has: admin.locator('.kpi__label', { hasText: new RegExp(`^${label}$`) }) });
  // Runs: the failed gate, the fixed gate, the decision and the manual result.
  await expect(kpi('Runs').locator('.kpi__value')).toHaveText('4');
  const stats = await get<Stats>(admin, `/api/v1/projects/${SLUG}/stats?days=30`);
  await expect(kpi('Awaiting sign-off').locator('.kpi__value')).toHaveText(String(stats.signOff.pending));
  await expect(admin.locator('.kpi--manual .kpi__value')).toHaveText('25%');
  // The five change KPIs, from the server's own counting.
  await expect(kpi('Accepted changes').locator('.kpi__value')).toHaveText('1');
  await expect(kpi('Rework rate').locator('.kpi__value')).toHaveText('100%');
  await expect(kpi('Reverts and escaped defects').locator('.kpi__value')).toHaveText('0 / 1');
  await expect(kpi('Cost per accepted change').locator('.kpi__value')).toHaveText('$0.42');
  const kpis = await get<Kpis>(admin, `/api/v1/projects/${SLUG}/kpis?days=30`);
  expect(kpis).toMatchObject({ accepted: 1, reworkRate: 1, reverts: 0, escapedDefects: 1 });
  expect(kpis.cost).toMatchObject({ measuredChanges: 1, perAcceptedChangeUsd: 0.42 });
  await expect(admin.getByRole('heading', { name: 'Changes per week' })).toBeVisible();
  await expectAccessible(admin);
  await admin.screenshot({ path: test.info().outputPath('real-overview.png'), fullPage: true });
  await admin.goto(`/p/${SLUG}/runs?origin=manual`);
  await expect(admin.locator('.run-row')).toHaveCount(1);
  await expect(admin.locator('.run-row')).toContainText('Checkout with QRIS on Android');
  await admin.goto(`/p/${SLUG}/runs?approval=approved`);
  await expect(admin.locator('.run-row')).toHaveCount(3);
  await admin.goto(`/p/${SLUG}/runs`);
  await admin.getByLabel('Commit').fill(gateSha.slice(0, 7));
  await expect(admin).toHaveURL(new RegExp(`commit=${gateSha.slice(0, 7)}`));
  await expect(admin.locator('.run-row')).toHaveCount(1);
  await expect(admin.locator('.run-row')).toContainText('gate storefront/uat');
  await admin.goto(`/p/${SLUG}/runs`);
  await admin.getByLabel('Service').fill('storefront');
  await expect(admin).toHaveURL(/service=storefront/);
  await expect(admin.locator('#known-service option[value="storefront"]')).toHaveCount(1);
});

test('the audit log reads the story back, and the chain verifies', async () => {
  await admin.goto(`/p/${SLUG}/settings/audit`);
  for (const label of [
    'Project created',
    'Member added',
    'Enrolment token issued',
    'Runner enrolled',
    'Result received',
    'Signed off',
    'Notification rule added',
  ])
    await expect(admin.locator('.audit__what', { hasText: label }).first()).toBeVisible();
  await admin.goto('/admin/audit');
  await admin.getByRole('button', { name: 'Verify the chain' }).click();
  await expect(admin.getByText(/^The chain is intact: \d+ entries verified\.$/)).toBeVisible();

  // Export the head, then verify against it; a forged hash for the same entry is caught.
  const head = JSON.parse((await admin.locator('.copy__value').textContent()) ?? '{}') as { seq: number; hash: string };
  expect(head.seq).toBeGreaterThan(5);
  expect(head.hash).toMatch(/^[0-9a-f]{64}$/);
  await admin.getByLabel('Entry', { exact: true }).fill(String(head.seq));
  await admin.getByLabel('Hash', { exact: true }).fill(head.hash);
  await admin.getByRole('button', { name: 'Verify against this head' }).click();
  await expect(admin.getByText(`Entry ${head.seq} still has the exported hash`, { exact: false })).toBeVisible();
  await admin
    .getByLabel('Hash', { exact: true })
    .fill(`${head.hash.slice(0, 63)}${head.hash.endsWith('0') ? '1' : '0'}`);
  await admin.getByRole('button', { name: 'Verify against this head' }).click();
  await expect(admin.getByText(`Entry ${head.seq} no longer has the exported hash`, { exact: false })).toBeVisible();
});

test('the language chosen is saved on the account and survives a reload and a new device', async ({ browser }) => {
  await stakeholder.goto(`/p/${SLUG}`);
  await stakeholder.getByRole('group', { name: 'Language' }).getByRole('button', { name: 'ID' }).click();
  await expect(stakeholder.getByRole('heading', { name: 'Perlu perhatian' })).toBeVisible();
  await expect.poll(async () => (await get<Me>(stakeholder, '/api/v1/auth/me')).user.locale).toBe('id');
  await stakeholder.evaluate(() => localStorage.removeItem('vgate.locale'));
  await stakeholder.reload();
  await expect(stakeholder.getByRole('heading', { name: 'Perlu perhatian' })).toBeVisible();

  const other = await newPage(browser);
  await other.goto('/login');
  await other.getByLabel('Email').fill(STAKEHOLDER.email);
  await other.getByLabel('Password').fill(OWN_PASSWORD);
  await other.getByRole('button', { name: 'Sign in' }).click();
  await expect(other.getByRole('heading', { name: 'Proyek', level: 1 })).toBeVisible();
});

test("the admin resets the engineer's password: their session ends and they choose a new one", async () => {
  await admin.goto('/admin/users');
  await admin.getByRole('button', { name: `Reset password ${ENGINEER.name}` }).click();
  const dialog = admin.getByRole('dialog', { name: `Reset the password of ${ENGINEER.name}` });
  await dialog.getByRole('button', { name: 'Generate' }).click();
  const temporary = await dialog.getByLabel('Temporary password').inputValue();
  await dialog.getByRole('button', { name: 'Reset password' }).click();
  await expect(dialog.locator('.copy__value')).toHaveText(temporary);
  await dialog.getByRole('button', { name: 'Done' }).click();

  // The engineer's existing session is gone: the next page load lands on sign-in.
  expect((await engineer.request.get('/api/v1/auth/me')).status()).toBe(401);
  await engineer.goto(`/p/${SLUG}`);
  await expect(engineer).toHaveURL(/\/login\?returnTo=/);
  await engineer.getByLabel('Email').fill(ENGINEER.email);
  await engineer.getByLabel('Password').fill(temporary);
  await engineer.getByRole('button', { name: 'Sign in' }).click();
  await expect(engineer.getByRole('heading', { name: 'Choose your own password' })).toBeVisible();
  await engineer.getByLabel('Temporary password').fill(temporary);
  await engineer.getByLabel('New password', { exact: true }).fill('agus-new-own-password-1');
  await engineer.getByLabel('Repeat the new password').fill('agus-new-own-password-1');
  await engineer.getByRole('button', { name: 'Save and continue' }).click();
  await expect(engineer).toHaveURL(new RegExp(`/p/${SLUG}$`));
});

test('a two-service change waits for the service missing on its new head until a QA lead acknowledges it', async () => {
  const OLD = '88aa'.repeat(10);
  const NEW = '88bb'.repeat(10);
  const pr = { number: 88, branch: 'feat/split-refunds' };
  const push = (name: string, sha: string, service: string) => {
    const dir = join(state.tmp, name);
    decisionEvidence(dir, sha, { service, decision: 'merge' });
    const result = vgate(
      ['push', '--root', dir, '--project', SLUG, '--stage', 'pr'],
      home,
      pullRequestEnv(sha, state.tmp, pr),
    );
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
  };
  // Both services decided on the first commit; after a new commit only payments decided again.
  push('pr88-orders-old', OLD, 'orders');
  push('pr88-payments-old', OLD, 'payments');
  push('pr88-payments-new', NEW, 'payments');

  const onNew = () => githubRequests(state).filter((r) => r.path === `/repos/toko-kopi/shop/statuses/${NEW}`);
  await expect.poll(() => onNew().at(-1)?.body.state, { timeout: 20_000 }).toBe('pending');
  expect(onNew().at(-1)?.body.description).toMatch(/orders/);

  // The engineer becomes the project's QA lead.
  await admin.goto(`/p/${SLUG}/settings/members`);
  await admin.getByLabel(`Role: ${ENGINEER.name}`).selectOption('qa_lead');
  await expect(admin.getByText('Role changed.')).toBeVisible();

  await engineer.goto(`/p/${SLUG}/changes/pr-88`);
  await expect(engineer.locator('.change-head')).toContainText('Open');
  const head = engineer.locator('section', {
    has: engineer.getByRole('heading', { name: 'Decisions on the current commit' }),
  });
  await expect(head).toContainText(NEW.slice(0, 7));
  await expect(head.locator('.head-group', { hasText: 'orders' })).toContainText('Missing on this commit');
  await expect(head.locator('.head-group', { hasText: 'payments' })).toContainText('Clear');
  await expectAccessible(engineer);
  await head.getByRole('button', { name: 'Acknowledge missing services' }).click();
  const dialog = engineer.getByRole('dialog', { name: 'Acknowledge missing services' });
  await dialog
    .getByLabel(/Why they will not decide again/)
    .fill('Refunds moved into payments; orders no longer decides on this pull request.');
  await dialog.getByRole('button', { name: 'Acknowledge and approve' }).click();
  await expect(engineer.getByText('Missing services acknowledged.')).toBeVisible();
  await expect(engineer.locator('.change-head')).toContainText('Accepted');
  await expect(head.locator('.head-group', { hasText: 'orders' })).toHaveCount(0);

  await expect.poll(() => onNew().at(-1)?.body.state, { timeout: 20_000 }).toBe('success');
  const change = await get<ChangeDetail>(engineer, `/api/v1/projects/${SLUG}/changes/pr-88`);
  expect(change.state).toBe('accepted');

  // The trail: the approval on the head's latest decision says it acknowledged the missing services, and why.
  await head
    .locator('.head-group', { hasText: 'payments' })
    .getByRole('link', { name: /Open the decision/ })
    .click();
  await expect(engineer.locator('.history')).toContainText('Acknowledged missing services');
  await expect(engineer.locator('.history')).toContainText('Refunds moved into payments');
});

test('the server log has no errors', () => {
  const lines = readFileSync(state.serverLog, 'utf8').split('\n').filter(Boolean);
  const errors = lines.filter((l) => l.includes('"level":"error"'));
  expect(errors).toEqual([]);
});
