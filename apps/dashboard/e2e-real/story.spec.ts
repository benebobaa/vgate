/**
 * The whole story against the real server and the real CLI: first-run setup, a project, its people, a runner enrolled
 * with `vgate runner enroll`, signed evidence pushed with `vgate push`, sign-off by a stakeholder in another session,
 * a manual result its uploader cannot approve, the audit chain, a signed webhook delivery, and the language saved on
 * the account; then the agents (M2b) and the stage ladder with releases, sign-offs and promotions (M2c).
 */
import { createHmac } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import type {
  AgentPolicy,
  ChangeDetail,
  GithubIntegration,
  Job,
  JobPage,
  Kpis,
  AuditPage,
  Me,
  ReadToken,
  Release,
  ProjectJourneys,
  ReleaseCriteria,
  ReleaseJourneys,
  ReleasePage,
  RunDetail,
  SetupState,
  Stats,
  StageJourneys,
  StageLadder,
} from '../src/api/types.ts';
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
import { agentFixture } from './support/agent-fixture.ts';
import {
  AUTO,
  criteriaGate,
  DRAFT,
  FIXED,
  M4_DIGEST,
  M4_RELEASE,
  M4_SERVICE,
  mainBranchEnv,
  MANUAL,
  repoHead,
  tamperWithCriteria,
} from './support/criteria.ts';
import {
  JOURNEY,
  JOURNEY_PAYMENTS_DIGEST,
  JOURNEY_RELEASE,
  journeyRun,
  type JourneyRunOptions,
} from './support/journey.ts';
import {
  ORDERS,
  ORDERS_DIGEST,
  ORDERS_OTHER_DIGEST,
  PAYMENTS,
  PAYMENTS_DIGEST,
  RELEASE,
  RELEASE_COMMIT,
  releaseDecision,
  type Verdict,
} from './support/ladder.ts';
import { freePort, githubRequests, readState, vgate, webhookReceiver, type Delivery } from './support/stack.ts';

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

// ------------------------------------------------------------------------------------------------ M2b: agent runners
// The server's agent endpoints (docs/agents.md), driven from the dashboard, and one job run end to end by the real
// `vgate runner serve`. VGATE_E2E_M2B=0 skips them (a server and CLI built before M2b).
const M2B = process.env.VGATE_E2E_M2B !== '0';
let agentJobId = '';

test('agents: the admin sets the policy; the overview shows today’s agent spend', async () => {
  test.skip(!M2B, 'VGATE_E2E_M2B=0: a server without agent endpoints');
  await admin.goto(`/p/${SLUG}/settings/agents`);
  await expect(admin.locator('.stop-switch')).toBeVisible();
  await expect(admin.getByText('Agents never hold a key.')).toBeVisible();
  await expectAccessible(admin);
  await admin.getByLabel('Let agents work in this project').check();
  await admin.getByLabel('Daily cap (US$)').fill('20');
  const verify = admin.getByRole('group', { name: 'Verify a pull request' });
  await verify.getByLabel('Up to (US$)').fill('4');
  await verify.getByLabel('Up to (minutes)').fill('30');
  // Automatic verification off: the only verify-pr jobs are the ones this story queues.
  await admin.getByLabel('Verify every pull request').uncheck();
  await admin.getByRole('button', { name: 'Save policy' }).click();
  await expect(admin.getByText('Agent policy saved.')).toBeVisible();
  const policy = await get<AgentPolicy>(admin, `/api/v1/projects/${SLUG}/agent-policy`);
  expect(policy).toMatchObject({ enabled: true, dailyUsdCap: 20, stopped: false, autoVerifyPullRequests: false });
  expect(policy.defaults['verify-pr']).toEqual({ maxUsd: 4, maxMinutes: 30 });
  await admin.goto(`/p/${SLUG}`);
  await expect(admin.locator('.agent-spend')).toContainText('Agent spend today');
});

test('agents: the engineer queues a verification from the change, budget lowered; it shows on the Agents page', async () => {
  test.skip(!M2B, 'VGATE_E2E_M2B=0: a server without agent endpoints');
  await engineer.goto(`/p/${SLUG}/changes/pr-77`);
  await engineer.getByRole('button', { name: 'Verify this pull request with an agent' }).click();
  const dialog = engineer.getByRole('dialog', { name: 'Verify this pull request with an agent' });
  await expect(dialog.getByLabel('Pull request number')).toHaveValue('77');
  await expect(dialog.getByLabel('Head commit')).toHaveValue(FIX_SHA);
  await dialog.getByLabel('Up to (US$)').fill('9');
  await dialog.getByRole('button', { name: 'Queue job' }).click();
  await expect(dialog.getByText('Only lower than the project’s default.')).toBeVisible();
  await dialog.getByLabel('Up to (US$)').fill('2');
  await dialog.getByRole('button', { name: 'Queue job' }).click();
  await expect(engineer.getByText('Job queued.')).toBeVisible();
  await expect(engineer).toHaveURL(/\/agents\/[0-9a-f-]{36}$/);
  agentJobId = engineer.url().split('/').at(-1) ?? '';
  const job = await get<Job>(engineer, `/api/v1/jobs/${agentJobId}`);
  expect(job).toMatchObject({
    kind: 'verify-pr',
    state: 'queued',
    input: { pullRequest: 77, headSha: FIX_SHA },
    budget: { maxUsd: 2, maxMinutes: 30 },
  });
  await engineer.goto(`/p/${SLUG}/agents`);
  await expect(engineer.locator('.job', { hasText: 'Pull request #77' })).toContainText('Queued');
  await expectAccessible(engineer);
});

test('agents: the server refuses a raised budget even when the page is bypassed', async () => {
  test.skip(!M2B, 'VGATE_E2E_M2B=0: a server without agent endpoints');
  const me = await get<Me>(engineer, '/api/v1/auth/me');
  const response = await engineer.request.post(`/api/v1/projects/${SLUG}/jobs`, {
    headers: { 'X-Vgate-CSRF': me.csrfToken },
    data: { kind: 'verify-pr', input: { pullRequest: 77, headSha: FIX_SHA }, budget: { maxUsd: 50, maxMinutes: 30 } },
  });
  expect(response.status()).toBe(400);
});

test('agents: the admin stops all agent work with a reason, everyone sees it, and resumes with a reason', async () => {
  test.skip(!M2B, 'VGATE_E2E_M2B=0: a server without agent endpoints');
  await admin.goto(`/p/${SLUG}/settings/agents`);
  await admin.getByRole('button', { name: 'Stop all agent work' }).click();
  const dialog = admin.getByRole('dialog', { name: 'Stop all agent work?' });
  await dialog.getByRole('button', { name: 'Stop all agent work' }).click();
  await expect(dialog.getByText('Say why.')).toBeVisible();
  await dialog.getByLabel('Why').fill('Pausing agents while the runner moves to its own VM.');
  await dialog.getByRole('button', { name: 'Stop all agent work' }).click();
  await expect(admin.locator('.stop-switch')).toContainText('All agent work is stopped');
  await expect(admin.locator('.stop-switch')).toContainText(ADMIN.name);
  await engineer.goto(`/p/${SLUG}/agents`);
  await expect(engineer.locator('.stop-banner')).toContainText('Pausing agents while the runner moves');
  await admin.getByRole('button', { name: 'Resume agent work' }).click();
  const resume = admin.getByRole('dialog', { name: 'Resume agent work?' });
  await resume.getByLabel('Why').fill('Runner moved.');
  await resume.getByRole('button', { name: 'Resume' }).click();
  await expect(admin.locator('.stop-switch')).toContainText('Agents may work');
  expect((await get<AgentPolicy>(admin, `/api/v1/projects/${SLUG}/agent-policy`)).stopped).toBe(false);
});

test('agents: the engineer cancels the queued job; the stakeholder cannot cancel or start one', async () => {
  test.skip(!M2B, 'VGATE_E2E_M2B=0: a server without agent endpoints');
  // The stakeholder chose Bahasa Indonesia earlier in the story.
  await stakeholder.goto(`/p/${SLUG}/agents/${agentJobId}`);
  await expect(stakeholder.locator('.job-head')).toContainText('Dalam antrean');
  await expect(stakeholder.getByRole('button', { name: 'Batalkan pekerjaan' })).toHaveCount(0);
  await stakeholder.goto(`/p/${SLUG}/agents`);
  await expect(stakeholder.getByText('Engineer, QA lead, dan admin yang memulai pekerjaan agen.')).toBeVisible();
  await expect(stakeholder.getByRole('button', { name: 'Pekerjaan baru' })).toHaveCount(0);
  await engineer.goto(`/p/${SLUG}/agents/${agentJobId}`);
  await engineer.getByRole('button', { name: 'Cancel job' }).click();
  await engineer.getByRole('dialog', { name: 'Cancel this job?' }).getByRole('button', { name: 'Cancel job' }).click();
  await expect(engineer.getByText('Job cancelled.')).toBeVisible();
  await expect(engineer.locator('.job-head')).toContainText('Cancelled');
  const page = await get<JobPage>(engineer, `/api/v1/projects/${SLUG}/jobs?state=cancelled`);
  expect(page.items.map((j) => j.id)).toContain(agentJobId);
});

test('agents: `vgate runner serve --once --unsafe-worktree` verifies a pull request end to end; its regression blocks the change', async () => {
  test.skip(!M2B, 'VGATE_E2E_M2B=0: a server without agent endpoints');
  test.setTimeout(300_000);
  const fixture = agentFixture(join(state.tmp, 'agent-job'), await freePort());
  const pr = { number: 91, branch: 'feat/value-two' };

  // The pull request already has a passing decision on its head: on its own, the change would be accepted.
  const decided = join(state.tmp, 'pr91-decision');
  decisionEvidence(decided, fixture.head, { service: 'tiny', decision: 'merge' });
  const pushed = vgate(
    ['push', '--root', decided, '--project', SLUG, '--stage', 'pr'],
    home,
    pullRequestEnv(fixture.head, state.tmp, pr),
  );
  expect(pushed.code, `${pushed.stdout}\n${pushed.stderr}`).toBe(0);
  const statuses = () =>
    githubRequests(state).filter((r) => r.path === `/repos/toko-kopi/shop/statuses/${fixture.head}`);
  await expect.poll(() => statuses().at(-1)?.body.state, { timeout: 20_000 }).toBe('success');

  // The QA lead queues the verification from the Agents page.
  await engineer.goto(`/p/${SLUG}/agents`);
  await engineer.getByRole('button', { name: 'New job' }).click();
  const dialog = engineer.getByRole('dialog', { name: 'New agent job' });
  await dialog.getByLabel('Pull request number').fill(String(pr.number));
  await dialog.getByLabel('Head commit').fill(fixture.head);
  await dialog.getByLabel(/Base commit/).fill(fixture.base);
  await dialog.getByRole('button', { name: 'Queue job' }).click();
  await expect(engineer).toHaveURL(/\/agents\/[0-9a-f-]{36}$/);
  const jobId = engineer.url().split('/').at(-1) ?? '';
  await expect(engineer.locator('.job-head')).toContainText('Queued');

  // The real runner claims it, runs the fake harness in a worktree, re-checks head and base itself, pushes, finishes.
  const served = vgate(
    [
      'runner',
      'serve',
      '--once',
      '--unsafe-worktree',
      '--kinds',
      'verify-pr',
      '--harness',
      'fake',
      '--harness-file',
      fixture.harnessFile,
      '--repo',
      fixture.repo,
    ],
    home,
    { TINY_PORT: String(fixture.port) },
    // A whole job (agent, re-check on head and base, push): about a minute, more on a loaded machine.
    270_000,
  );
  expect(served.code, `${served.stdout}\n${served.stderr}`).toBe(0);
  const job = await get<Job>(engineer, `/api/v1/jobs/${jobId}`);
  expect(job, JSON.stringify(job)).toMatchObject({
    state: 'succeeded',
    runner: { sandbox: 'unsafe-worktree' },
    result: { outcome: 'failed', evidenceBacked: true },
  });
  expect(job.result?.runIds).toHaveLength(1);
  const runId = job.result?.runIds?.[0] ?? '';
  const run = await get<RunDetail>(engineer, `/api/v1/runs/${runId}`);
  expect(run).toMatchObject({ kind: 'verification', outcome: 'failed', job: { id: jobId } });

  // The job page: done, a proven regression, evidence-backed, and flagged as unsandboxed.
  await engineer.reload();
  const head = engineer.locator('.job-head');
  await expect(head).toContainText('Succeeded');
  await expect(head).toContainText('Unsandboxed');
  await expect(
    engineer.locator('.notice', { hasText: 'could read its key: treat this evidence with care' }),
  ).toBeVisible();
  const result = engineer.locator('section', { has: engineer.getByRole('heading', { name: 'Result' }) });
  await expect(result).toContainText('Failed');
  await expect(result).toContainText('Evidence-backed');
  await expectAccessible(engineer);

  // Its evidence: the runner's own verification, linked back to the job, unsandboxed too.
  await engineer.locator('.job-run').getByRole('link').click();
  await expect(engineer).toHaveURL(new RegExp(`/runs/${runId}$`));
  await expect(engineer.locator('.run-head .badge--unsandboxed')).toBeVisible();
  await expect(engineer.locator('.run-head').getByRole('link', { name: 'Open the job' })).toHaveAttribute(
    'href',
    `/p/${SLUG}/agents/${jobId}`,
  );
  const doc = engineer.locator('.doc', { hasText: 'Agent verification' });
  await expect(doc.locator('.doc__head')).toContainText('Regression proven');
  const row = doc.locator('tbody tr', { hasText: 'the value stays 1' });
  await expect(row).toContainText('Regression: blocks');
  await expectAccessible(engineer);

  // The change: the agent's verification is a group of its own on the head, and it blocks.
  await engineer.goto(`/p/${SLUG}/changes/pr-${pr.number}`);
  const group = engineer.locator('.head-group--agent');
  await expect(group).toContainText('Agent verification');
  await expect(group).toContainText('Blocked');
  await expect(engineer.locator('.change-head')).toContainText('Rejected');
  // And GitHub hears it on the pull request's head commit.
  await expect.poll(() => statuses().at(-1)?.body.state, { timeout: 20_000 }).toBe('failure');
});

// ------------------------------------------------------------------------------------------------ M2c: stage ladder
// docs/stages.md end to end: the ladder defined in the dashboard, a release created by the real CLI, evidence pushed
// with `vgate push --build-digest`, `vgate promote --check` with a read token, sign-offs and promotions by people
// whose role allows them. Every step asserts what a person sees and what the server says. CI OIDC is not covered: it
// needs a real issuer (an https JWKS the server can reach), which this harness does not serve.
// VGATE_E2E_M2C=0 skips them (a server and CLI built before M2c).
const M2C = process.env.VGATE_E2E_M2C !== '0';
const LADDER = [
  { name: 'sit', required: 1, roles: ['QA lead', 'Admin'] },
  { name: 'uat', required: 1, roles: ['Stakeholder'] },
  { name: 'production', required: 2, roles: ['QA lead', 'Admin'] },
];
const releasePath = `/api/v1/projects/${SLUG}/releases/${RELEASE}`;
let readToken = '';

/** A write through the person's own session (the CSRF header the dashboard sends). */
async function send(page: Page, method: 'POST' | 'PUT', path: string, data: unknown) {
  const me = await get<Me>(page, '/api/v1/auth/me');
  return page.request.fetch(path, { method, data, headers: { 'X-Vgate-CSRF': me.csrfToken } });
}

const release = (page: Page) => get<Release>(page, releasePath);
function stageOf(r: Release, stage: string) {
  const found = r.ladder.find((s) => s.stage === stage);
  if (!found) throw new Error(`the release has no stage ${stage}`);
  return found;
}

/** `vgate promote --check` the way a CD pipeline runs it: a read token, nothing signed. */
function check(to: string) {
  return vgate(
    ['promote', '--release', RELEASE, '--to', to, '--check', '--server', state.url, '--project', SLUG],
    home,
    {
      VGATE_READ_TOKEN: readToken,
    },
  );
}
const checkData = (r: ReturnType<typeof vgate>) =>
  (r.json?.data ?? {}) as { state?: string; reasons?: string[]; to?: string };

/** The real `vgate push` of one service's decision, bound to a build with --build-digest (or to none). */
function pushDecision(name: string, stage: string, service: string, verdict: Verdict, digest?: string) {
  const dir = join(state.tmp, `ladder-${name}`);
  releaseDecision(
    dir,
    service,
    verdict,
    `${name}: ${service} ${verdict === 'merge' ? 'passed' : 'failed'} at ${stage}`,
  );
  const pushed = vgate(
    ['push', '--root', dir, '--project', SLUG, '--stage', stage, ...(digest ? ['--build-digest', digest] : [])],
    home,
  );
  expect(pushed.code, `${pushed.stdout}\n${pushed.stderr}`).toBe(0);
  expect(pushed.json?.ok).toBe(true);
}

/** Opens the release the way a person does: from the Releases list (a direct link is tested on its own below). */
async function openRelease(page: Page) {
  await page.goto(`/p/${SLUG}/releases`);
  await page.getByRole('link', { name: RELEASE, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/releases/${RELEASE.replace(/\./g, '\\.')}$`));
  await expect(page.getByRole('heading', { name: RELEASE, level: 1 })).toBeVisible();
}
const card = (page: Page, stage: string) =>
  page.locator('section.stage-card').filter({ has: page.getByRole('heading', { name: stage, exact: true, level: 2 }) });
const chip = (page: Page, stage: string) =>
  page.getByRole('list', { name: `Stage ladder of release ${RELEASE}` }).locator('.ladder__chip', { hasText: stage });
const serviceRow = (page: Page, stage: string, service: string) =>
  card(page, stage)
    .getByRole('table', { name: /^Services/ })
    .locator('tbody tr', { hasText: service });
const signOffForm = (page: Page, stage: string) => page.getByRole('radiogroup', { name: `Sign off at ${stage}` });

/** The stakeholder chose Bahasa Indonesia earlier in the story: back to English for this part. */
async function inEnglish(page: Page) {
  await page.goto(`/p/${SLUG}`);
  await expect(page.getByRole('group', { name: /^(Language|Bahasa)$/ })).toBeVisible();
  if ((await page.getByRole('group', { name: 'Bahasa' }).count()) > 0)
    await page.getByRole('group', { name: 'Bahasa' }).getByRole('button', { name: 'EN' }).click();
  await expect(page.getByRole('group', { name: 'Language' })).toBeVisible();
}

test('ladder: the admin defines sit, uat and production in Settings, Stage ladder; a stakeholder only reads it', async () => {
  test.skip(!M2C, 'VGATE_E2E_M2C=0: a server without the stage ladder');
  await admin.goto(`/p/${SLUG}/releases`);
  // No ladder yet: the contract's 409 shows as a next step, not an error.
  await expect(admin.getByText('This project has no stage ladder.')).toBeVisible();
  await admin.getByRole('link', { name: 'Set up the stage ladder' }).click();
  await expect(admin).toHaveURL(new RegExp(`/p/${SLUG}/settings/stages$`));
  await expect(admin.getByText('This project has no stage ladder yet.')).toBeVisible();
  await expectAccessible(admin);

  for (const [i, stage] of LADDER.entries()) {
    await admin.getByRole('button', { name: 'Add a stage' }).click();
    const row = admin.locator('.stage-row').nth(i);
    await row.getByLabel('Stage name').fill(stage.name);
    await row.getByLabel('Sign-offs required').selectOption(String(stage.required));
    for (const role of stage.roles) await row.getByLabel(role).check();
  }
  await admin.getByRole('button', { name: 'Save the ladder' }).click();
  await expect(admin.getByText('Stage ladder saved.')).toBeVisible();

  const ladder = await get<StageLadder>(admin, `/api/v1/projects/${SLUG}/stages`);
  expect(ladder.stages).toEqual([
    { name: 'sit', requireCriteria: false, requireJourneys: [], signOff: { required: 1, roles: ['qa_lead', 'admin'] } },
    { name: 'uat', requireCriteria: false, requireJourneys: [], signOff: { required: 1, roles: ['stakeholder'] } },
    {
      name: 'production',
      requireCriteria: false,
      requireJourneys: [],
      signOff: { required: 2, roles: ['qa_lead', 'admin'] },
    },
  ]);
  expect(ladder.updatedBy).toBe(ADMIN.name);
  await admin.reload();
  await expect(admin.locator('.stage-row')).toHaveCount(3);
  await expect(admin.locator('.stage-row').nth(1).getByLabel('Stage name')).toHaveValue('uat');
  await expect(admin.locator('.stage-row').nth(1).getByLabel('Stakeholder')).toBeChecked();
  await expect(admin.locator('.stage-row').nth(1).getByLabel('Admin')).not.toBeChecked();
  await expectAccessible(admin);

  // The stakeholder reads the ladder and has no way to edit it; the server refuses a direct write all the same.
  await inEnglish(stakeholder);
  await stakeholder.goto(`/p/${SLUG}/settings/stages`);
  await expect(stakeholder.getByText('Only project admins change the ladder. You can read it here.')).toBeVisible();
  await expect(stakeholder.locator('.stage-row')).toHaveCount(3);
  await expect(stakeholder.getByRole('button', { name: 'Save the ladder' })).toHaveCount(0);
  await expect(stakeholder.getByRole('button', { name: 'Add a stage' })).toHaveCount(0);
  const refused = await send(stakeholder, 'PUT', `/api/v1/projects/${SLUG}/stages`, {
    stages: [{ name: 'prod', signOff: { required: 0, roles: [] } }],
  });
  expect(refused.status()).toBe(403);
  expect((await get<StageLadder>(admin, `/api/v1/projects/${SLUG}/stages`)).stages).toHaveLength(3);
});

test('release: the real CLI creates 1.0.0 with two services and two digests; it appears on the Releases page at sit', async () => {
  test.skip(!M2C, 'VGATE_E2E_M2C=0: a server without the stage ladder');
  const args = [
    'release',
    'create',
    '--version',
    RELEASE,
    '--build',
    `${ORDERS}=${ORDERS_DIGEST}`,
    '--build',
    `${PAYMENTS}=${PAYMENTS_DIGEST}`,
    '--commit',
    RELEASE_COMMIT,
  ];
  const created = vgate(args, home);
  expect(created.code, `${created.stdout}\n${created.stderr}`).toBe(0);
  expect(created.json?.ok).toBe(true);
  // A release never changes: the same content again is a no-op, other content under the same version is refused.
  expect(vgate(args, home).code).toBe(0);
  const other = vgate(
    [
      'release',
      'create',
      '--version',
      RELEASE,
      '--build',
      `${ORDERS}=${ORDERS_OTHER_DIGEST}`,
      '--commit',
      RELEASE_COMMIT,
    ],
    home,
  );
  expect(other.code).toBe(1);

  await admin.goto(`/p/${SLUG}/releases`);
  const row = admin.locator('.release', { hasText: RELEASE });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(RELEASE_COMMIT.slice(0, 7));
  await expect(row).toContainText(ORDERS);
  await expect(row).toContainText(PAYMENTS);
  await expect(row).toContainText('ci-e2e (runner)');
  await expect(chip(admin, 'sit')).toContainText('Promoted');
  await expect(chip(admin, 'sit')).toContainText('now');
  await expect(chip(admin, 'uat')).toContainText('Waiting');
  await expect(chip(admin, 'production')).toContainText('Not reached');

  const page = await get<ReleasePage>(admin, `/api/v1/projects/${SLUG}/releases`);
  expect(page.items.map((r) => r.version)).toEqual([RELEASE]);
  const server = await release(admin);
  expect(server).toMatchObject({
    version: RELEASE,
    commitSha: RELEASE_COMMIT,
    builds: [
      { service: ORDERS, digest: ORDERS_DIGEST },
      { service: PAYMENTS, digest: PAYMENTS_DIGEST },
    ],
    createdBy: { type: 'runner', name: 'ci-e2e' },
  });
  expect(server.ladder.map((s) => [s.stage, s.state])).toEqual([
    ['sit', 'promoted'],
    ['uat', 'waiting'],
    ['production', 'not-reached'],
  ]);
});

test('read token: the admin creates one (shown once); promote --check exits 1 with reasons while evidence and sign-off are missing', async () => {
  test.skip(!M2C, 'VGATE_E2E_M2C=0: a server without read tokens');
  await admin.goto(`/p/${SLUG}/settings/tokens`);
  await expect(admin.getByText('No read token has been created.')).toBeVisible();
  await expectAccessible(admin);
  await admin.getByRole('button', { name: 'New read token' }).first().click();
  const create = admin.getByRole('dialog', { name: 'Create a read token' });
  await create.getByLabel('Name').fill('deploy pipeline');
  await create.getByRole('button', { name: 'Create the token' }).click();
  const shown = admin.getByRole('dialog', { name: 'Read token' });
  await expect(shown.getByText('It is shown only once')).toBeVisible();
  readToken = ((await shown.locator('.copy__value').textContent()) ?? '').trim();
  expect(readToken).toMatch(/^vgr_[A-Za-z0-9_-]{43}$/);
  await shown.getByRole('button', { name: 'Done' }).click();

  // Listed with its name and state, never with its value; the server keeps only a hash.
  const row = admin.locator('tbody tr', { hasText: 'deploy pipeline' });
  await expect(row).toContainText('Active');
  await expect(row).toContainText(ADMIN.name);
  await admin.reload();
  await expect(admin.locator('tbody tr', { hasText: 'deploy pipeline' })).toContainText('Active');
  await expect(admin.locator('body')).not.toContainText(readToken);
  const tokens = await get<ReadToken[]>(admin, `/api/v1/projects/${SLUG}/tokens`);
  expect(tokens).toHaveLength(1);
  expect(tokens[0]).toMatchObject({ name: 'deploy pipeline', createdBy: ADMIN.name, revokedAt: null });
  expect(JSON.stringify(tokens)).not.toContain(readToken);

  // The token reads this project and does nothing else.
  const auth = { authorization: `Bearer ${readToken}` };
  const read = await fetch(`${state.url}${releasePath}`, { headers: auth });
  expect(read.status).toBe(200);
  const write = await fetch(`${state.url}${releasePath}/promotions`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ to: 'uat' }),
  });
  expect(write.status).toBe(403);
  expect((await fetch(`${state.url}/api/v1/projects`, { headers: auth })).status).toBe(403);
  expect(
    (await fetch(`${state.url}${releasePath}`, { headers: { authorization: `Bearer vgr_${'x'.repeat(43)}` } })).status,
  ).toBe(401);

  // A pipeline asks, and is told no, with the reasons: nothing was decided at sit yet.
  const asked = check('uat');
  expect(asked.code, `${asked.stdout}\n${asked.stderr}`).toBe(1);
  expect(asked.json?.ok).toBe(false);
  expect(checkData(asked).state).toBe('waiting');
  const reasons = checkData(asked).reasons ?? [];
  expect(reasons).toContain(`${ORDERS} at sit: no decision run on ${ORDERS_DIGEST} at sit yet`);
  expect(reasons).toContain(`${PAYMENTS} at sit: no decision run on ${PAYMENTS_DIGEST} at sit yet`);
  expect(reasons).toContain('sign-off at sit: 0 of 1 approvals');
  // It was used: the list says when (at most once a minute, but the first use always shows).
  expect((await get<ReadToken[]>(admin, `/api/v1/projects/${SLUG}/tokens`))[0]?.lastUsedAt).toBeTruthy();
});

test('evidence: a failing service blocks sit, a passing re-run and a pass on the same digest lift it, another digest never counts', async () => {
  test.skip(!M2C, 'VGATE_E2E_M2C=0: a server without the stage ladder');
  // Orders fails on the release's digest, payments passes on its own.
  pushDecision('sit-orders-fail', 'sit', ORDERS, 'blocked', ORDERS_DIGEST);
  pushDecision('sit-payments-pass', 'sit', PAYMENTS, 'merge', PAYMENTS_DIGEST);

  await openRelease(admin);
  await expect(chip(admin, 'uat')).toContainText('Blocked');
  await expect(card(admin, 'uat').locator('.stage-state')).toContainText('Blocked');
  const why = card(admin, 'uat').locator('.stage-card__reasons');
  await expect(why).toContainText('Why it cannot enter this stage yet');
  await expect(why).toContainText(`${ORDERS} at sit: the latest decision run failed`);
  await expect(serviceRow(admin, 'sit', ORDERS)).toContainText('Failed');
  await expect(serviceRow(admin, 'sit', ORDERS)).toContainText('the latest decision run failed');
  await expect(serviceRow(admin, 'sit', PAYMENTS)).toContainText('Clear');
  await expect(serviceRow(admin, 'sit', ORDERS).getByRole('link', { name: /Open run/ })).toBeVisible();
  const blocked = await release(admin);
  const sit = stageOf(blocked, 'sit');
  expect(stageOf(blocked, 'uat').state).toBe('blocked');
  expect(sit.services.map((s) => [s.service, s.digest, s.state])).toEqual([
    [ORDERS, ORDERS_DIGEST, 'failure'],
    [PAYMENTS, PAYMENTS_DIGEST, 'success'],
  ]);
  const failedRunId = sit.services[0]?.lastRunId;
  expect(failedRunId).toBeTruthy();
  const failedRun = await get<RunDetail>(admin, `/api/v1/runs/${failedRunId}`);
  expect(failedRun).toMatchObject({ kind: 'decision', outcome: 'failed', service: ORDERS });
  expect(check('uat').code).toBe(1);
  expect(checkData(check('uat')).state).toBe('blocked');

  // A passing orders decision on ANOTHER build, and one that names no build at all, count for nothing here.
  pushDecision('sit-orders-other-digest', 'sit', ORDERS, 'merge', ORDERS_OTHER_DIGEST);
  pushDecision('sit-orders-no-digest', 'sit', ORDERS, 'merge');
  const stillBlocked = await release(admin);
  expect(stageOf(stillBlocked, 'uat').state).toBe('blocked');
  expect(stageOf(stillBlocked, 'sit').services[0]).toMatchObject({
    service: ORDERS,
    state: 'failure',
    lastRunId: failedRunId,
  });
  await openRelease(admin);
  await expect(serviceRow(admin, 'sit', ORDERS)).toContainText('Failed');
  await expect(chip(admin, 'uat')).toContainText('Blocked');
  // The runs exist (the other build's run is listed) but belong to no release.
  const runs = await get<{ items: Array<{ service?: string | null; stage?: string }> }>(
    admin,
    `/api/v1/projects/${SLUG}/runs?kind=decision&stage=sit`,
  );
  expect(runs.items.filter((r) => r.service === ORDERS)).toHaveLength(3);

  // Orders passes on the release's digest: the clear decision is the latest of its group, so the failure is lifted.
  pushDecision('sit-orders-pass', 'sit', ORDERS, 'merge', ORDERS_DIGEST);
  await openRelease(admin);
  await expect(serviceRow(admin, 'sit', ORDERS)).toContainText('Clear');
  await expect(serviceRow(admin, 'sit', PAYMENTS)).toContainText('Clear');
  // Clear everywhere, but the stage asks for one sign-off by a QA lead or an admin: waiting, not eligible.
  await expect(chip(admin, 'uat')).toContainText('Waiting');
  await expect(card(admin, 'uat').locator('.stage-card__reasons')).toContainText('sign-off at sit: 0 of 1 approvals');
  await expect(card(admin, 'uat').locator('.stage-card__reasons')).not.toContainText('decision run');
  await expect(card(admin, 'sit')).toContainText('1 person must approve');
  await expect(card(admin, 'sit')).toContainText('Not met');
  await expect(admin.getByRole('button', { name: 'Promote to uat' })).toHaveCount(0);
  await expectAccessible(admin);
  await admin.screenshot({ path: test.info().outputPath('real-release-waiting.png'), fullPage: true });
  const waiting = await release(admin);
  expect(stageOf(waiting, 'uat')).toMatchObject({
    state: 'waiting',
    reasons: ['sign-off at sit: 0 of 1 approvals'],
  });
  expect(stageOf(waiting, 'sit')).toMatchObject({ signOffRequired: 1, signOffMet: false, signOffs: [] });
  expect(stageOf(waiting, 'sit').services.map((s) => s.state)).toEqual(['success', 'success']);
  expect(checkData(check('uat')).state).toBe('waiting');
  expect(check('uat').code).toBe(1);
});

test('sign-off at sit: the stakeholder has no control and a direct call is 403; the QA lead signs, then promote --check exits 0', async () => {
  test.skip(!M2C, 'VGATE_E2E_M2C=0: a server without the stage ladder');
  await openRelease(stakeholder);
  await expect(card(stakeholder, 'sit')).toContainText(
    'Your role here is Stakeholder. Sign-off at this stage is for: QA lead, Admin.',
  );
  await expect(signOffForm(stakeholder, 'sit')).toHaveCount(0);
  await expect(stakeholder.getByRole('button', { name: 'Approve this release' })).toHaveCount(0);
  // The server does not trust the page.
  const direct = await send(stakeholder, 'POST', `${releasePath}/signoffs`, { stage: 'sit', decision: 'approve' });
  expect(direct.status()).toBe(403);
  expect(stageOf(await release(admin), 'sit').signOffs).toEqual([]);

  // The QA lead (and the admin) have the form; a rejection without a comment is not sent.
  await openRelease(engineer);
  await expect(signOffForm(engineer, 'sit')).toBeVisible();
  await expect(signOffForm(engineer, 'uat')).toHaveCount(0);
  await engineer.getByRole('radio', { name: 'Reject' }).click();
  await engineer.getByRole('button', { name: 'Reject this release' }).click();
  await expect(engineer.getByText('Write what must change before rejecting.')).toBeVisible();
  expect(stageOf(await release(admin), 'sit').signOffs).toEqual([]);

  await engineer.getByRole('radio', { name: 'Approve' }).click();
  await engineer.getByLabel(/Comment/).fill('SIT sheet reviewed: orders and payments behave.');
  await engineer.getByRole('button', { name: 'Approve this release' }).click();
  await expect(engineer.getByText('Sign-off recorded: approved.')).toBeVisible();
  const signOffs = card(engineer, 'sit').getByRole('table', { name: /^Sign-offs/ });
  await expect(signOffs).toContainText(ENGINEER.name);
  await expect(signOffs).toContainText('QA lead');
  await expect(signOffs).toContainText('Approved');
  await expect(signOffs).toContainText('SIT sheet reviewed');
  await expect(card(engineer, 'sit')).toContainText('Met');
  await expect(chip(engineer, 'uat')).toContainText('Eligible');

  const eligible = await release(admin);
  expect(stageOf(eligible, 'uat')).toMatchObject({ state: 'eligible', reasons: [] });
  expect(stageOf(eligible, 'sit')).toMatchObject({ signOffMet: true });
  expect(stageOf(eligible, 'sit').signOffs).toHaveLength(1);
  expect(stageOf(eligible, 'sit').signOffs[0]).toMatchObject({
    user: ENGINEER.name,
    role: 'qa_lead',
    decision: 'approve',
    comment: 'SIT sheet reviewed: orders and payments behave.',
  });
  const passed = check('uat');
  expect(passed.code, `${passed.stdout}\n${passed.stderr}`).toBe(0);
  expect(passed.json?.ok).toBe(true);
  expect(checkData(passed).state).toBe('eligible');

  // Eligible, but promotion is for QA leads and admins: the stakeholder sees why there is no button, and a call is 403.
  await openRelease(stakeholder);
  await expect(chip(stakeholder, 'uat')).toContainText('Eligible');
  await expect(stakeholder.getByRole('button', { name: 'Promote to uat' })).toHaveCount(0);
  await expect(card(stakeholder, 'uat')).toContainText('Only QA leads and admins promote a release.');
  const promote = await send(stakeholder, 'POST', `${releasePath}/promotions`, { to: 'uat' });
  expect(promote.status()).toBe(403);
  expect(stageOf(await release(admin), 'uat').state).toBe('eligible');
});

test('promotion to uat: the QA lead promotes in the dashboard; the audit shows the promotion', async () => {
  test.skip(!M2C, 'VGATE_E2E_M2C=0: a server without the stage ladder');
  await openRelease(engineer);
  // Checked before the toast below: axe sampling a toast mid-fade reports a contrast it does not have once settled.
  await expectAccessible(engineer);
  await engineer.getByRole('button', { name: 'Promote to uat' }).click();
  const dialog = engineer.getByRole('dialog', { name: `Promote ${RELEASE} to uat?` });
  await dialog.getByRole('button', { name: 'Promote' }).click();
  await expect(engineer.getByText('Promoted to uat.')).toBeVisible();
  await expect(chip(engineer, 'uat')).toContainText('Promoted');
  await expect(chip(engineer, 'uat')).toContainText('now');
  await expect(chip(engineer, 'sit')).not.toContainText('now');
  await expect(card(engineer, 'uat')).toContainText(`Promoted`);
  await expect(card(engineer, 'uat')).toContainText(`by ${ENGINEER.name} (person)`);
  await expect(engineer.getByRole('button', { name: 'Promote to uat' })).toHaveCount(0);

  const promoted = await release(admin);
  expect(stageOf(promoted, 'uat')).toMatchObject({
    state: 'promoted',
    promotedBy: { type: 'user', name: ENGINEER.name },
  });
  // Promotion changed no evidence: sit's decisions and sign-off are as they were.
  expect(stageOf(promoted, 'sit').signOffs).toHaveLength(1);
  // Idempotent: promoting again answers with the existing promotion.
  expect((await send(engineer, 'POST', `${releasePath}/promotions`, { to: 'uat' })).status()).toBe(200);
  // production is not reachable yet: the stage before it is not clear.
  expect(stageOf(promoted, 'production').state).toBe('waiting');
  const skip = await send(engineer, 'POST', `${releasePath}/promotions`, { to: 'production' });
  expect(skip.status()).toBe(409);
  const promotedCheck = check('uat');
  expect(promotedCheck.code).toBe(0);
  expect(checkData(promotedCheck).state).toBe('promoted');

  // The audit trail, in the dashboard and from the API.
  await admin.goto(`/p/${SLUG}/settings/audit`);
  // The dashboard shows each action by its label (en).
  for (const label of [
    'Stage ladder changed',
    'Read token created',
    'Release created',
    'Release signed off',
    'Release promoted',
  ])
    await expect(admin.locator('.audit__what', { hasText: label }).first()).toBeVisible();
  const promotedEntry = admin.locator('.audit__item', { hasText: 'Release promoted' }).first();
  await expect(promotedEntry).toContainText(ENGINEER.name);
  await expect(promotedEntry).toContainText('uat');
  const audit = await get<AuditPage>(admin, `/api/v1/projects/${SLUG}/audit?limit=50`);
  const entry = audit.items.find((e) => e.action === 'release.promoted');
  expect(entry?.actor).toMatchObject({ type: 'user', name: ENGINEER.name });
  expect(entry?.details).toMatchObject({ version: RELEASE, stage: 'uat' });
  expect(JSON.stringify(entry?.details)).toContain(String(stageOf(promoted, 'sit').signOffs[0]?.id));
});

test('uat: a stakeholder rejection blocks production until they approve again; only then the Promote control appears', async () => {
  test.skip(!M2C, 'VGATE_E2E_M2C=0: a server without the stage ladder');
  // The evidence at uat: both services clear on the release's digests. Sign-off still missing: waiting.
  pushDecision('uat-orders-pass', 'uat', ORDERS, 'merge', ORDERS_DIGEST);
  pushDecision('uat-payments-pass', 'uat', PAYMENTS, 'merge', PAYMENTS_DIGEST);
  await openRelease(engineer);
  await expect(chip(engineer, 'production')).toContainText('Waiting');
  await expect(serviceRow(engineer, 'uat', ORDERS)).toContainText('Clear');
  await expect(card(engineer, 'production').locator('.stage-card__reasons')).toContainText(
    'sign-off at uat: 0 of 1 approvals',
  );
  await expect(engineer.getByRole('button', { name: 'Promote to production' })).toHaveCount(0);
  // The QA lead cannot stand in for the stakeholder, and the server agrees.
  await expect(signOffForm(engineer, 'uat')).toHaveCount(0);
  await expect(card(engineer, 'uat')).toContainText(
    'Your role here is QA lead. Sign-off at this stage is for: Stakeholder.',
  );
  expect(
    (await send(engineer, 'POST', `${releasePath}/signoffs`, { stage: 'uat', decision: 'approve' })).status(),
  ).toBe(403);
  expect(check('production').code).toBe(1);

  // The stakeholder rejects (a comment is required).
  await openRelease(stakeholder);
  await expect(signOffForm(stakeholder, 'uat')).toBeVisible();
  await expect(signOffForm(stakeholder, 'sit')).toHaveCount(0);
  await stakeholder.getByRole('radio', { name: 'Reject' }).click();
  await stakeholder.getByRole('button', { name: 'Reject this release' }).click();
  await expect(stakeholder.getByText('Write what must change before rejecting.')).toBeVisible();
  const noComment = await send(stakeholder, 'POST', `${releasePath}/signoffs`, { stage: 'uat', decision: 'reject' });
  expect(noComment.status()).toBe(400);
  await stakeholder.getByLabel(/Comment/).fill('The UAT total is wrong for 20+ cups.');
  await stakeholder.getByRole('button', { name: 'Reject this release' }).click();
  await expect(stakeholder.getByText('Sign-off recorded: rejected.')).toBeVisible();
  await expect(card(stakeholder, 'uat').getByRole('table', { name: /^Sign-offs/ })).toContainText('Rejected');

  const reason = `${STAKEHOLDER.name} rejected the release at uat: The UAT total is wrong for 20+ cups.`;
  const rejected = await release(admin);
  expect(stageOf(rejected, 'production')).toMatchObject({
    state: 'blocked',
    reasons: expect.arrayContaining([reason]),
  });
  await openRelease(engineer);
  await expect(chip(engineer, 'production')).toContainText('Blocked');
  await expect(card(engineer, 'production').locator('.stage-card__reasons')).toContainText(reason);
  await expect(engineer.getByRole('button', { name: 'Promote to production' })).toHaveCount(0);
  // The server refuses it too, with the reason.
  const refusal = await send(engineer, 'POST', `${releasePath}/promotions`, { to: 'production' });
  expect(refusal.status()).toBe(409);
  expect(((await refusal.json()) as { reasons: string[] }).reasons).toContain(reason);
  const asked = check('production');
  expect(asked.code).toBe(1);
  expect(checkData(asked).state).toBe('blocked');
  expect(checkData(asked).reasons).toContain(reason);

  // They approve again: their latest sign-off is the one that counts.
  await openRelease(stakeholder);
  await stakeholder.getByRole('radio', { name: 'Approve' }).click();
  await stakeholder.getByLabel(/Comment/).fill('Fixed in the UAT build; total is right now.');
  await stakeholder.getByRole('button', { name: 'Approve this release' }).click();
  await expect(stakeholder.getByText('Sign-off recorded: approved.')).toBeVisible();
  await expect(stakeholder.getByRole('button', { name: 'Promote to production' })).toHaveCount(0);
  await expect(card(stakeholder, 'production')).toContainText('Only QA leads and admins promote a release.');
  const approved = await release(admin);
  expect(stageOf(approved, 'production')).toMatchObject({ state: 'eligible', reasons: [] });
  expect(stageOf(approved, 'uat').signOffs.map((s) => [s.user, s.decision])).toEqual([[STAKEHOLDER.name, 'approve']]);
  expect(check('production').code).toBe(0);

  await openRelease(engineer);
  await expect(chip(engineer, 'production')).toContainText('Eligible');
  await engineer.getByRole('button', { name: 'Promote to production' }).click();
  await engineer
    .getByRole('dialog', { name: `Promote ${RELEASE} to production?` })
    .getByRole('button', { name: 'Promote' })
    .click();
  await expect(engineer.getByText('Promoted to production.')).toBeVisible();
  await expect(chip(engineer, 'production')).toContainText('now');
  expect(stageOf(await release(admin), 'production')).toMatchObject({
    state: 'promoted',
    promotedBy: { type: 'user', name: ENGINEER.name },
  });
  expect(checkData(check('production')).state).toBe('promoted');
});

test('production: two distinct people must approve; the same person twice counts once', async () => {
  test.skip(!M2C, 'VGATE_E2E_M2C=0: a server without the stage ladder');
  const approve = (page: Page) =>
    send(page, 'POST', `${releasePath}/signoffs`, { stage: 'production', decision: 'approve' });
  expect((await approve(engineer)).status()).toBe(201);
  expect((await approve(engineer)).status()).toBe(201);
  let production = stageOf(await release(admin), 'production');
  expect(production).toMatchObject({ signOffRequired: 2, signOffMet: false });
  expect(production.signOffs.map((s) => s.user)).toEqual([ENGINEER.name]);
  await openRelease(admin);
  await expect(card(admin, 'production')).toContainText('2 people must approve');
  await expect(card(admin, 'production')).toContainText('1 approved so far');
  await expect(card(admin, 'production')).toContainText('Not met');

  // The admin may also sign off at sit (already promoted); this is the production form.
  const form = admin.getByRole('form', { name: 'Sign off at production' });
  await form.getByRole('radio', { name: 'Approve' }).click();
  await form.getByRole('button', { name: 'Approve this release' }).click();
  await expect(admin.getByText('Sign-off recorded: approved.')).toBeVisible();
  await expect(card(admin, 'production')).toContainText('2 approved so far');
  await expect(card(admin, 'production').getByText('Met', { exact: true })).toBeVisible();
  production = stageOf(await release(admin), 'production');
  expect(production.signOffMet).toBe(true);
  expect(production.signOffs.map((s) => s.user).sort()).toEqual([ADMIN.name, ENGINEER.name].sort());
  // The stakeholder is not on the list for production.
  expect(
    (await send(stakeholder, 'POST', `${releasePath}/signoffs`, { stage: 'production', decision: 'approve' })).status(),
  ).toBe(403);
});

// Found by this suite (fixed in apps/server/src/static.ts): an app route that only looks like a file, a release
// version with dots, must open the dashboard on a direct load, a reload or a pasted link.
test('release: a direct link to a release with a dotted version opens the page', async () => {
  test.skip(!M2C, 'VGATE_E2E_M2C=0: a server without the stage ladder');
  const response = await admin.goto(`/p/${SLUG}/releases/${RELEASE}`);
  expect(response?.status()).toBe(200);
  await expect(admin.getByRole('heading', { name: RELEASE, level: 1 })).toBeVisible({ timeout: 3_000 });
});

// ------------------------------------------------------------------------------------------------ M4: acceptance criteria
// docs/criteria.md against the real server and the real CLI: a stage that requires criteria, a gate run whose
// criteria.json is bound by its verdict (a tampered file is refused by `vgate push`), the release's criteria view with
// the server's reasons, a manual criterion proven by a manual run someone else approved, and the printed report.
// Release 1.1.0 has one service so that one push is all the criteria evidence the release needs. The stage ladder
// tests above must have run: these use its project, runner, people, read token and ladder.
// VGATE_E2E_M4=0 skips them (a server and CLI built before M4).
const M4 = process.env.VGATE_E2E_M4 !== '0';
const m4Path = `/api/v1/projects/${SLUG}/releases/${M4_RELEASE}`;
// The server counts only a gate run of the release's own commit on its digest; a run of another commit does not count.
const noRunReason = `${M4_SERVICE} has no gate run of the release commit on ${M4_DIGEST} at sit`;
const sitReasons = {
  untested: `${M4_SERVICE} ${FIXED} is untested at sit`,
  manual: `${M4_SERVICE} ${MANUAL} (manual) has no approved manual evidence at sit`,
};
let m4RunId = '';
let m4ManualRunId = '';

const m4Release = () => get<Release>(admin, m4Path);
const m4Criteria = (page: Page = admin) => get<ReleaseCriteria>(page, `${m4Path}/criteria`);
const m4Check = (to: string) =>
  vgate(['promote', '--release', M4_RELEASE, '--to', to, '--check', '--server', state.url, '--project', SLUG], home, {
    VGATE_READ_TOKEN: readToken,
  });
const gateRunIds = async () =>
  (
    await get<{ items: Array<{ id: string }> }>(
      admin,
      `/api/v1/projects/${SLUG}/runs?kind=gate&stage=sit&service=${M4_SERVICE}`,
    )
  ).items.map((r) => r.id);

/** The real `vgate push` of a gate run on release 1.1.0's build at sit, as the CI job of a push to main. */
function pushCriteriaGate(dir: string, sha: string) {
  return vgate(
    ['push', '--root', dir, '--project', SLUG, '--stage', 'sit', '--build-digest', M4_DIGEST],
    home,
    mainBranchEnv(sha, state.tmp),
  );
}

const m4Open = async (page: Page) => {
  await page.goto(`/p/${SLUG}/releases/${M4_RELEASE}`);
  await expect(page.getByRole('heading', { name: M4_RELEASE, level: 1 })).toBeVisible();
};
const chipOf = (page: Page, stage: string) =>
  page
    .getByRole('list', { name: `Stage ladder of release ${M4_RELEASE}` })
    .locator('.ladder__chip', { hasText: stage });
const critSection = (page: Page) => page.locator('section#criteria');
const critStage = (page: Page, stage: string) =>
  critSection(page)
    .locator('.crit-stage')
    .filter({ has: page.getByRole('heading', { name: `Criteria at ${stage}` }) });
const critCard = (scope: Page | ReturnType<Page['locator']>, id: string) =>
  scope.locator('.crit').filter({ hasText: new RegExp(`${id}(?![0-9])`) });
const headline = (page: Page, label: string) =>
  page
    .locator('.crit-headline .kpi')
    .filter({ has: page.locator('.kpi__label', { hasText: new RegExp(`^${label}$`) }) });

test('criteria: the admin makes sit require them in Settings, Stage ladder; a stakeholder only reads that', async () => {
  test.skip(!M2C || !M4, 'VGATE_E2E_M2C=0 or VGATE_E2E_M4=0: a server without the stage ladder or criteria');
  await admin.goto(`/p/${SLUG}/settings/stages`);
  const sit = admin.locator('.stage-row').nth(0);
  await expect(sit.getByLabel('Stage name')).toHaveValue('sit');
  const toggle = sit.getByLabel('Require acceptance criteria');
  await expect(toggle).not.toBeChecked();
  await expect(admin.locator('.stage-row').nth(1).getByLabel('Require acceptance criteria')).not.toBeChecked();
  await toggle.check();
  await admin.getByRole('button', { name: 'Save the ladder' }).click();
  await expect(admin.getByText('Stage ladder saved.')).toBeVisible();

  // Only sit changed, and the sign-off rules next to it are as they were.
  const ladder = await get<StageLadder>(admin, `/api/v1/projects/${SLUG}/stages`);
  expect(ladder.stages).toMatchObject([
    { name: 'sit', requireCriteria: true, requireJourneys: [], signOff: { required: 1, roles: ['qa_lead', 'admin'] } },
    { name: 'uat', requireCriteria: false, requireJourneys: [], signOff: { required: 1, roles: ['stakeholder'] } },
    {
      name: 'production',
      requireCriteria: false,
      requireJourneys: [],
      signOff: { required: 2, roles: ['qa_lead', 'admin'] },
    },
  ]);
  await admin.reload();
  await expect(admin.locator('.stage-row').nth(0).getByLabel('Require acceptance criteria')).toBeChecked();
  await expectAccessible(admin);

  await inEnglish(stakeholder);
  await stakeholder.goto(`/p/${SLUG}/settings/stages`);
  await expect(stakeholder.getByLabel('Require acceptance criteria')).toHaveCount(0);
  await expect(stakeholder.locator('.stage-row').nth(0)).toContainText('Criteria required');
  await expect(stakeholder.locator('.stage-row').nth(1)).toContainText('Criteria not required');
  // The server does not trust the page: the stakeholder cannot flip it with a direct call either.
  const refused = await send(stakeholder, 'PUT', `/api/v1/projects/${SLUG}/stages`, {
    stages: ladder.stages.map((s) => ({ ...s, requireCriteria: false })),
  });
  expect(refused.status()).toBe(403);
  expect((await get<StageLadder>(admin, `/api/v1/projects/${SLUG}/stages`)).stages[0]).toMatchObject({
    requireCriteria: true,
  });
});

test('criteria: the real CLI creates release 1.1.0 (one service); with no evidence its sit criteria are not met', async () => {
  test.skip(!M2C || !M4, 'VGATE_E2E_M2C=0 or VGATE_E2E_M4=0: a server without the stage ladder or criteria');
  const created = vgate(
    ['release', 'create', '--version', M4_RELEASE, '--build', `${M4_SERVICE}=${M4_DIGEST}`, '--commit', repoHead()],
    home,
  );
  expect(created.code, `${created.stdout}\n${created.stderr}`).toBe(0);

  // Missing evidence never passes: no gate run on the digest, so the stage is not met and uat waits.
  const view = await m4Criteria();
  expect(view.version).toBe(M4_RELEASE);
  expect(view.stages).toHaveLength(1);
  expect(view.stages[0]).toMatchObject({
    stage: 'sit',
    required: true,
    met: false,
    reasons: [noRunReason],
  });
  expect(view.stages[0]?.services[0]).toMatchObject({ service: M4_SERVICE, runId: null, stories: [] });
  const released = await m4Release();
  expect(released.ladder.map((s) => [s.stage, s.state])).toEqual([
    ['sit', 'promoted'],
    ['uat', 'waiting'],
    ['production', 'not-reached'],
  ]);
  expect(released.ladder[1]?.reasons).toContain(noRunReason);

  await m4Open(admin);
  const sit = critStage(admin, 'sit');
  await expect(sit).toContainText('Not met');
  await expect(sit).toContainText('Required to leave this stage');
  await expect(sit.getByText(noRunReason)).toBeVisible();
  await expect(sit.getByText('No completed gate run on this build at this stage.')).toBeVisible();
});

test('criteria: a tampered criteria.json is refused by the CLI; the bound one is pushed and the release shows what is missing', async () => {
  test.skip(!M2C || !M4, 'VGATE_E2E_M2C=0 or VGATE_E2E_M4=0: a server without the stage ladder or criteria');
  // The other things sit asks for are satisfied first, so that only criteria keep the next stage waiting: a passing
  // decision on the build, and the QA lead's sign-off.
  pushDecision('m4-sit-orders-pass', 'sit', M4_SERVICE, 'merge', M4_DIGEST);
  const signed = await send(engineer, 'POST', `${m4Path}/signoffs`, {
    stage: 'sit',
    decision: 'approve',
    comment: 'SIT sheet reviewed.',
  });
  expect(signed.ok(), await signed.text()).toBe(true);

  // A gate run of another commit on the same digest (a branch build) is evidence of that commit, not of the release:
  // however clean it is, the stage still waits for a run of the release commit.
  const branchGate = criteriaGate(join(state.tmp, 'm4-branch'), { fixed: true, marker: 7, commit: 'b'.repeat(40) });
  const branchPush = pushCriteriaGate(branchGate.dir, branchGate.sha);
  expect(branchPush.code, `${branchPush.stdout}\n${branchPush.stderr}`).toBe(0);
  const other = (await m4Criteria()).stages[0];
  expect(other).toMatchObject({ stage: 'sit', required: true, met: false, reasons: [noRunReason] });
  expect((await m4Release()).ladder[1]).toMatchObject({ stage: 'uat', state: 'waiting' });
  expect((await m4Release()).ladder[1]?.reasons).toContain(noRunReason);
  expect(checkData(m4Check('uat'))).toMatchObject({ state: 'waiting' });

  // Bytes changed after the verdict bound them: the push stops, and nothing reaches the server.
  const before = await gateRunIds();
  const forged = criteriaGate(join(state.tmp, 'm4-forged'), { fixed: false, marker: 1 });
  tamperWithCriteria(forged);
  const refused = pushCriteriaGate(forged.dir, forged.sha);
  expect(refused.code, `${refused.stdout}\n${refused.stderr}`).not.toBe(0);
  expect(refused.json?.ok).toBe(false);
  expect(`${refused.stdout}\n${refused.stderr}`).toMatch(/does not match verdict\.json/);
  expect(await gateRunIds()).toEqual(before);
  expect((await m4Criteria()).stages[0]?.services[0]?.runId).toBeNull();

  // The same evidence untouched: signed, bound and pushed. The gate failed (a criterion has no passing test).
  const gate = criteriaGate(join(state.tmp, 'm4-gate-1'), { fixed: false, marker: 2 });
  const pushed = pushCriteriaGate(gate.dir, gate.sha);
  expect(pushed.code, `${pushed.stdout}\n${pushed.stderr}`).toBe(0);
  expect(pushed.json?.ok).toBe(true);
  const after = await gateRunIds();
  expect(after).toHaveLength(before.length + 1);
  m4RunId = after.find((id) => !before.includes(id)) ?? '';

  // The server's view of sit: not met, and it names exactly what is missing.
  const view = (await m4Criteria()).stages[0];
  expect(view).toMatchObject({ stage: 'sit', required: true, met: false });
  expect(view?.reasons).toEqual([sitReasons.untested, sitReasons.manual]);
  const svc = view?.services[0];
  expect(svc).toMatchObject({ service: M4_SERVICE, runId: m4RunId, commitSha: gate.sha, digest: M4_DIGEST });
  expect(svc?.summary).toEqual({ accepted: 3, passed: 1, failed: 0, untested: 1, manual: 1, draft: 1, retired: 0 });
  const criteria = svc?.stories.flatMap((s) => s.criteria) ?? [];
  expect(criteria.map((c) => [c.id, c.state])).toEqual([
    [AUTO, 'passed'],
    [FIXED, 'untested'],
    [MANUAL, 'manual'],
    [DRAFT, 'draft'],
  ]);
  expect(criteria[0]?.tests).toEqual([
    { title: `[${AUTO}] paying a cart creates an order`, file: 'tests/checkout.spec.ts', outcome: 'passed' },
  ]);
  expect(criteria[2]?.manualEvidence).toEqual([]);

  // The next stage waits for the criteria and for nothing else; a pipeline is told no, with the same reasons.
  const waiting = (await m4Release()).ladder[1];
  expect(waiting).toMatchObject({ stage: 'uat', state: 'waiting', reasons: [sitReasons.untested, sitReasons.manual] });
  const asked = m4Check('uat');
  expect(asked.code, `${asked.stdout}\n${asked.stderr}`).toBe(1);
  expect(checkData(asked)).toMatchObject({ state: 'waiting', reasons: [sitReasons.untested, sitReasons.manual] });

  // What a person sees on the release page.
  await m4Open(admin);
  const sit = critStage(admin, 'sit');
  await expect(sit).toContainText('Not met');
  await expect(sit.getByText(sitReasons.untested)).toBeVisible();
  await expect(sit.getByText(sitReasons.manual)).toBeVisible();
  await expect(sit.getByRole('link', { name: new RegExp(`^${m4RunId.slice(0, 8)}`) })).toBeVisible();
  await expect(sit.locator('code[title^="sha256:"]')).toHaveText(M4_DIGEST.slice(7, 19));
  await expect(critCard(sit, AUTO).locator('.crit-state')).toHaveText('Passed');
  await expect(critCard(sit, FIXED).locator('.crit-state')).toHaveText('Untested');
  await expect(critCard(sit, MANUAL).locator('.crit-state')).toHaveText('Manual');
  await expect(critCard(sit, MANUAL)).toContainText('needs a physical 3-D Secure device until M8');
  await expect(critCard(sit, MANUAL)).toContainText('No completed manual run at this stage names this criterion');
  await expect(critCard(sit, DRAFT).locator('.crit-state')).toHaveText('Draft');
  await expect(critCard(sit, AUTO)).toContainText(`[${AUTO}] paying a cart creates an order`);
  await expect(critCard(sit, AUTO)).toContainText('a signed-in customer with 2 items in the cart');
  await expect(chipOf(admin, 'uat')).toContainText('Waiting');
  await expect(card(admin, 'uat').locator('.stage-card__reasons')).toContainText(sitReasons.untested);
  await expect(card(admin, 'uat').locator('.stage-card__reasons')).toContainText(sitReasons.manual);
  await expect(card(admin, 'uat').locator('.stage-card__reasons')).not.toContainText('sign-off at sit');
  await expect(card(admin, 'uat').locator('.stage-card__reasons')).not.toContainText('decision run');
  await expectAccessible(admin);

  // The project's Criteria page, on the branch the commit was pushed from (main).
  await admin.goto(`/p/${SLUG}/criteria`);
  await expect(admin.getByRole('heading', { name: 'Acceptance criteria', level: 1 })).toBeVisible();
  await expect(headline(admin, 'Accepted')).toContainText('3');
  await expect(headline(admin, 'Proven automatically')).toContainText('1');
  await expect(headline(admin, 'Manual share')).toContainText('33%');
  await expect(headline(admin, 'Untested')).toContainText('1');
  await expect(admin.getByRole('heading', { name: M4_SERVICE, level: 2 })).toBeVisible();
  await expect(admin.getByText('CHECKOUT: Customers can pay for their cart')).toBeVisible();
  await expect(admin.getByRole('link', { name: 'SHOP-412' })).toHaveAttribute(
    'href',
    'https://tracker.tokokopi.example/browse/SHOP-412',
  );
  await expect(critCard(admin, FIXED).locator('.crit-state')).toHaveText('Untested');
  await expect(admin.locator('.crit__id')).toHaveText([AUTO, FIXED, MANUAL, DRAFT]);
  await expectAccessible(admin);
  await admin.getByLabel('State', { exact: true }).selectOption('untested');
  await expect(admin.locator('.crit__id')).toHaveText([FIXED]);
  await expect(headline(admin, 'Accepted')).toContainText('3');
  await critCard(admin, FIXED)
    .getByRole('link', { name: /Open run/ })
    .click();
  await expect(admin).toHaveURL(new RegExp(`/runs/${m4RunId}$`));
});

test('criteria: a second push fixes the untested criterion; a manual run on the build, approved by someone else, proves the last', async () => {
  test.skip(!M2C || !M4, 'VGATE_E2E_M2C=0 or VGATE_E2E_M4=0: a server without the stage ladder or criteria');
  const gate = criteriaGate(join(state.tmp, 'm4-gate-2'), { fixed: true, marker: 3 });
  const pushed = pushCriteriaGate(gate.dir, gate.sha);
  expect(pushed.code, `${pushed.stdout}\n${pushed.stderr}`).toBe(0);
  const latest = (await m4Criteria()).stages[0];
  expect(latest?.services[0]?.runId).not.toBe(m4RunId);
  expect(latest?.services[0]?.summary).toEqual({
    accepted: 3,
    passed: 2,
    failed: 0,
    untested: 0,
    manual: 1,
    draft: 1,
    retired: 0,
  });
  // Only the manual criterion is left.
  expect(latest).toMatchObject({ met: false, reasons: [sitReasons.manual] });
  expect(checkData(m4Check('uat'))).toMatchObject({ state: 'waiting', reasons: [sitReasons.manual] });

  // The engineer uploads a manual result in the dashboard, naming the criterion with the picker. First without saying
  // which build it tested: the form warns, and the run belongs to no release, so it can never prove the criterion.
  const manualGroup = engineer.getByRole('group', { name: `Manual criteria of ${M4_SERVICE}` });
  const fillManualForm = async (title: string) => {
    await engineer.getByLabel('What was tested').fill(title);
    await engineer.getByLabel(/^Service/).fill(M4_SERVICE);
    await engineer.getByLabel(/^Stage/).fill('sit');
    await engineer.getByLabel(/^Summary/).fill('Approved the challenge on a Pixel 6; the order was paid.');
    await expect(manualGroup.getByText(MANUAL)).toBeVisible();
    // Only the chosen service's manual criteria are offered: not the automated ones, not the draft.
    await expect(manualGroup.getByText(AUTO)).toHaveCount(0);
    await expect(manualGroup.getByText(DRAFT)).toHaveCount(0);
    await manualGroup.getByLabel(MANUAL).check();
  };
  const attachAndUpload = async (seed: number) => {
    await engineer
      .locator('input[type=file]')
      .setInputFiles([
        { name: '3ds.png', mimeType: 'image/png', buffer: shopScreenshot(seed, { width: 360, height: 640 }) },
      ]);
    await engineer.getByRole('button', { name: 'Upload result' }).click();
    await expect(engineer).toHaveURL(/\/runs\/[0-9a-f-]{36}$/, { timeout: 30_000 });
    return engineer.url().split('/').pop() ?? '';
  };

  await engineer.goto(`/p/${SLUG}/upload`);
  await expect(engineer.getByText('Give a service above to see its manual criteria.')).toBeVisible();
  await fillManualForm('3-D Secure checkout on Android');
  await expect(engineer.getByText(/No build digest is given/)).toBeVisible();
  await engineer.getByLabel('Other criterion ids').fill('NOT-A-CRITERION');
  await engineer.getByRole('button', { name: 'Upload result' }).click();
  await expect(engineer.getByText('Not a criterion id (STORY-AC1): NOT-A-CRITERION')).toBeVisible();
  await engineer.getByLabel('Other criterion ids').fill('');
  const formRunId = await attachAndUpload(5);
  const stakeholderOnlyApproves = await send(stakeholder, 'POST', `/api/v1/runs/${formRunId}/approvals`, {
    decision: 'approve',
  });
  expect(stakeholderOnlyApproves.ok(), await stakeholderOnlyApproves.text()).toBe(true);
  expect((await m4Criteria()).stages[0]?.reasons).toEqual([sitReasons.manual]);

  // The same form, choosing release 1.1.0 and its service: the build digest is filled in, so the run is on the
  // release's own build and can count once someone else approves it.
  await engineer.goto(`/p/${SLUG}/upload`);
  await engineer.getByLabel(/^Release/).selectOption(M4_RELEASE);
  await fillManualForm('3-D Secure checkout on Android, release build');
  await expect(engineer.getByLabel('Build digest')).toHaveValue(M4_DIGEST);
  await expect(engineer.getByText(/No build digest is given/)).toHaveCount(0);
  await expectAccessible(engineer);
  m4ManualRunId = await attachAndUpload(6);
  // Uploaded is not approved: the evidence is listed and does not count, and its uploader cannot approve it.
  const pending = (await m4Criteria()).stages[0];
  expect(pending?.reasons).toEqual([sitReasons.manual]);
  const manual = pending?.services[0]?.stories.flatMap((s) => s.criteria).find((c) => c.id === MANUAL);
  expect(manual?.manualEvidence).toMatchObject([{ runId: m4ManualRunId, uploadedBy: ENGINEER.name, approved: false }]);
  const own = await send(engineer, 'POST', `/api/v1/runs/${m4ManualRunId}/approvals`, { decision: 'approve' });
  expect(own.status()).toBe(403);
  expect((await m4Criteria()).stages[0]?.met).toBe(false);
  await m4Open(admin);
  await expect(critCard(critStage(admin, 'sit'), MANUAL)).toContainText(`Uploaded by ${ENGINEER.name}`);
  await expect(critCard(critStage(admin, 'sit'), MANUAL)).toContainText('Not approved');

  // The stakeholder reads the run and approves it; now the criterion is proven and the stage is met.
  await stakeholder.goto(`/p/${SLUG}/runs/${m4ManualRunId}`);
  await stakeholder.getByRole('radio', { name: 'Approve' }).click();
  await stakeholder.getByRole('button', { name: 'Approve this run' }).click();
  await expect(stakeholder.locator('.history')).toContainText(`${STAKEHOLDER.name} approved`);
  const met = (await m4Criteria()).stages[0];
  expect(met).toMatchObject({ stage: 'sit', required: true, met: true, reasons: [] });
  const proven = met?.services[0]?.stories.flatMap((s) => s.criteria).find((c) => c.id === MANUAL);
  expect(proven?.manualEvidence).toMatchObject([
    { runId: m4ManualRunId, uploadedBy: ENGINEER.name, approved: true, approvedBy: STAKEHOLDER.name },
  ]);

  // The next stage is eligible: its criteria reasons are gone (and nothing else was in the way).
  const eligible = (await m4Release()).ladder[1];
  expect(eligible).toMatchObject({ stage: 'uat', state: 'eligible', reasons: [] });
  const passed = m4Check('uat');
  expect(passed.code, `${passed.stdout}\n${passed.stderr}`).toBe(0);
  expect(checkData(passed).state).toBe('eligible');

  await m4Open(admin);
  const sit = critStage(admin, 'sit');
  await expect(sit.locator('.badge', { hasText: /^Met$/ })).toBeVisible();
  await expect(sit).not.toContainText('Not met');
  await expect(sit.getByText('Why not')).toHaveCount(0);
  await expect(critCard(sit, FIXED).locator('.crit-state')).toHaveText('Passed');
  await expect(critCard(sit, MANUAL)).toContainText(`Uploaded by ${ENGINEER.name}`);
  await expect(critCard(sit, MANUAL)).toContainText('Approved');
  await expect(critCard(sit, MANUAL)).toContainText(`by ${STAKEHOLDER.name}`);
  await expect(critCard(sit, MANUAL).getByRole('link', { name: new RegExp(`${ENGINEER.name}`) })).toHaveAttribute(
    'href',
    `/p/${SLUG}/runs/${m4ManualRunId}`,
  );
  await expect(chipOf(admin, 'uat')).toContainText('Eligible');
  await expect(card(admin, 'uat').locator('.stage-card__reasons')).toHaveCount(0);
  await expectAccessible(admin);
  await admin.screenshot({ path: test.info().outputPath('real-release-criteria-met.png'), fullPage: true });

  // The Criteria page now shows the newest gate run: nothing untested, one manual criterion.
  await admin.goto(`/p/${SLUG}/criteria`);
  await expect(headline(admin, 'Proven automatically')).toContainText('2');
  await expect(headline(admin, 'Untested')).toContainText('0');
  await expect(critCard(admin, FIXED).locator('.crit-state')).toHaveText('Passed');
  await expectAccessible(admin);
});

test('criteria: the print view is the acceptance report, in Bahasa Indonesia and in English', async () => {
  test.skip(!M2C || !M4, 'VGATE_E2E_M2C=0 or VGATE_E2E_M4=0: a server without the stage ladder or criteria');
  const sha = repoHead();
  await m4Open(admin);
  await critSection(admin).getByLabel('Stage').selectOption('sit');
  await critSection(admin).getByRole('link', { name: 'Print view' }).click();
  await expect(admin).toHaveURL(
    new RegExp(`/releases/${M4_RELEASE.replace(/\./g, '\\.')}/criteria/print\\?stage=sit&lang=`),
  );

  await admin.goto(`/p/${SLUG}/releases/${M4_RELEASE}/criteria/print?stage=sit&lang=id`);
  await expect(admin.getByRole('heading', { name: 'Laporan penerimaan', level: 1 })).toBeVisible();
  const sheet = admin.locator('.paper__sheet');
  await expect(admin.getByRole('navigation')).toHaveCount(0);
  await expect(sheet).toContainText(M4_RELEASE);
  await expect(sheet).toContainText(sha.slice(0, 7));
  await expect(sheet).toContainText(M4_DIGEST);
  await expect(admin.locator('.crit__id')).toHaveText([AUTO, FIXED, MANUAL, DRAFT]);
  await expect(critCard(sheet, AUTO).locator('.crit-state')).toHaveText('Lulus');
  await expect(critCard(sheet, FIXED).locator('.crit-state')).toHaveText('Lulus');
  await expect(critCard(sheet, MANUAL).locator('.crit-state')).toHaveText('Manual');
  await expect(critCard(sheet, DRAFT).locator('.crit-state')).toHaveText('Draf');
  await expect(critCard(sheet, MANUAL)).toContainText(STAKEHOLDER.name);
  await expect(sheet.getByRole('list', { name: 'Tahap' })).toContainText('sit: kriteria wajib, terpenuhi');
  await expectAccessible(admin);

  await admin.goto(`/p/${SLUG}/releases/${M4_RELEASE}/criteria/print?stage=sit&lang=en`);
  await expect(admin.getByRole('heading', { name: 'Acceptance report', level: 1 })).toBeVisible();
  await expect(admin.locator('.crit__id')).toHaveText([AUTO, FIXED, MANUAL, DRAFT]);
  await expect(critCard(sheet, AUTO).locator('.crit-state')).toHaveText('Passed');
  await expect(critCard(sheet, FIXED).locator('.crit-state')).toHaveText('Passed');
  await expect(critCard(sheet, MANUAL).locator('.crit-state')).toHaveText('Manual');
  await expect(critCard(sheet, DRAFT).locator('.crit-state')).toHaveText('Draft');
  await expect(sheet.getByRole('list', { name: 'Stages' })).toContainText('sit: criteria required, met');
  await expect(sheet).toContainText(`[${AUTO}] paying a cart creates an order`);
  await expectAccessible(admin);
  await admin.screenshot({ path: test.info().outputPath('real-criteria-report.png'), fullPage: true });
});

// ------------------------------------------------------------------------------------------------ M5: journeys
// docs/journeys.md against the real server and the real CLI: a stage that requires the journey `checkout`, release
// 1.2.0 with no journey run, runs that are stored and do not count (another commit, partial, the wrong digest), the
// run that does, and what a newer run changes. The journey gate itself needs Docker and the services: the reports it
// writes (verdict.json with the journey block, the JUnit, the logs) are crafted, and `vgate push` sends them as the
// bundle of kind journey a CI job would. Release 1.2.0 builds `orders` on the digest release 1.1.0 already has proven
// (criteria, decision), so that the journey is the one thing keeping uat waiting. The criteria stories above must have
// run. VGATE_E2E_M5=0 skips these (a server and CLI built before M5).
const M5 = process.env.VGATE_E2E_M5 !== '0';
const SKIP_M5 = 'VGATE_E2E_M2C=0, VGATE_E2E_M4=0 or VGATE_E2E_M5=0: a server without the ladder, criteria or journeys';
const jrPath = `/api/v1/projects/${SLUG}/releases/${JOURNEY_RELEASE}`;
const jrReasons = {
  noRun: `${JOURNEY} has no journey run of the release commit at sit`,
  bare: `${JOURNEY} at sit is partial: orders ran without a build digest, and a partial run never counts`,
  bareDigest: `${JOURNEY} at sit ran orders without a build digest, not the release's ${M4_DIGEST}`,
  steps: `${JOURNEY} at sit is partial: it left gate steps out, and a partial run never counts`,
  otherDigest: `${JOURNEY} at sit ran orders on ${ORDERS_OTHER_DIGEST} not the release's ${M4_DIGEST}`,
  failed: `${JOURNEY} failed at sit`,
};
let jrGoodRunId = '';

const jrRelease = () => get<Release>(admin, jrPath);
/** The release's journeys at sit, the only stage it has reached. */
async function jrSit(): Promise<StageJourneys> {
  const view = await get<ReleaseJourneys>(admin, `${jrPath}/journeys`);
  expect(view.version).toBe(JOURNEY_RELEASE);
  expect(view.stages.map((s) => s.stage)).toEqual(['sit']);
  return view.stages[0] as StageJourneys;
}
const jrCheck = () =>
  vgate(
    ['promote', '--release', JOURNEY_RELEASE, '--to', 'uat', '--check', '--server', state.url, '--project', SLUG],
    home,
    { VGATE_READ_TOKEN: readToken },
  );
const jrRunIds = async () =>
  (
    await get<{ items: Array<{ id: string }> }>(
      admin,
      `/api/v1/projects/${SLUG}/runs?kind=journey&stage=sit&service=${JOURNEY}`,
    )
  ).items.map((r) => r.id);

/** The real `vgate push` of one journey run on the shared sit environment, as the CI job of a push to main. */
function pushJourney(name: string, opts: JourneyRunOptions) {
  const dir = join(state.tmp, `journey-${name}`);
  journeyRun(dir, opts);
  return vgate(['push', '--root', dir, '--project', SLUG, '--stage', 'sit'], home, mainBranchEnv(opts.sha, state.tmp));
}
/** Pushes a journey run, checks the CLI took it and the server stored one run more; returns the new run's id. */
async function pushStored(name: string, opts: JourneyRunOptions) {
  const before = await jrRunIds();
  const pushed = pushJourney(name, opts);
  expect(pushed.code, `${pushed.stdout}\n${pushed.stderr}`).toBe(0);
  expect(pushed.json?.ok).toBe(true);
  const after = await jrRunIds();
  expect(after).toHaveLength(before.length + 1);
  return after.find((id) => !before.includes(id)) ?? '';
}

const jrOpen = async (page: Page) => {
  await page.goto(`/p/${SLUG}/releases/${JOURNEY_RELEASE}`);
  await expect(page.getByRole('heading', { name: JOURNEY_RELEASE, level: 1 })).toBeVisible();
};
const jrChip = (page: Page, stage: string) =>
  page
    .getByRole('list', { name: `Stage ladder of release ${JOURNEY_RELEASE}` })
    .locator('.ladder__chip', { hasText: stage });
const jrStage = (page: Page) => page.locator('section#journeys .jr-stage');
const jrEntry = (page: Page) => jrStage(page).locator(`.jr-entry[data-journey="${JOURNEY}"]`);

test('journeys: the admin makes sit require checkout in Settings, Stage ladder; a stakeholder only reads that', async () => {
  test.skip(!M2C || !M4 || !M5, SKIP_M5);
  await admin.goto(`/p/${SLUG}/settings/stages`);
  const sit = admin.locator('.stage-row').nth(0);
  await expect(sit.getByLabel('Stage name')).toHaveValue('sit');
  await expect(sit).toContainText('No journey required');
  await expect(admin.locator('.stage-row').nth(1)).toContainText('No journey required');

  // A name that is not a journey name is not added, and says why; Enter adds a name and does not save the ladder.
  await sit.getByLabel('Journey name').fill('Checkout!');
  await sit.getByRole('button', { name: 'Add journey' }).click();
  await expect(sit.getByText('Not a journey name: Checkout!')).toBeVisible();
  await expect(sit.getByRole('list', { name: 'Journeys required at sit' })).toHaveCount(0);
  await sit.getByLabel('Journey name').fill(JOURNEY);
  await sit.getByLabel('Journey name').press('Enter');
  await expect(sit.getByRole('list', { name: 'Journeys required at sit' })).toContainText(JOURNEY);
  expect((await get<StageLadder>(admin, `/api/v1/projects/${SLUG}/stages`)).stages[0]?.requireJourneys).toEqual([]);
  await expectAccessible(admin);
  await admin.getByRole('button', { name: 'Save the ladder' }).click();
  await expect(admin.getByText('Stage ladder saved.')).toBeVisible();

  // Only sit changed; the criteria and sign-off rules next to it are as they were.
  const ladder = await get<StageLadder>(admin, `/api/v1/projects/${SLUG}/stages`);
  expect(ladder.stages).toMatchObject([
    {
      name: 'sit',
      requireCriteria: true,
      requireJourneys: [JOURNEY],
      signOff: { required: 1, roles: ['qa_lead', 'admin'] },
    },
    { name: 'uat', requireCriteria: false, requireJourneys: [], signOff: { required: 1, roles: ['stakeholder'] } },
    {
      name: 'production',
      requireCriteria: false,
      requireJourneys: [],
      signOff: { required: 2, roles: ['qa_lead', 'admin'] },
    },
  ]);
  await admin.reload();
  await expect(
    admin.locator('.stage-row').nth(0).getByRole('list', { name: 'Journeys required at sit' }),
  ).toContainText(JOURNEY);
  await expect(admin.locator('.stage-row').nth(0).getByLabel('Require acceptance criteria')).toBeChecked();

  await inEnglish(stakeholder);
  await stakeholder.goto(`/p/${SLUG}/settings/stages`);
  await expect(stakeholder.getByLabel('Journey name')).toHaveCount(0);
  await expect(stakeholder.getByRole('button', { name: 'Add journey' })).toHaveCount(0);
  await expect(stakeholder.locator('.stage-row').nth(0)).toContainText('Required journeys');
  await expect(
    stakeholder.locator('.stage-row').nth(0).getByRole('list', { name: 'Journeys required at sit' }),
  ).toContainText(JOURNEY);
  await expect(stakeholder.locator('.stage-row').nth(1)).toContainText('No journey required');
  // The server does not trust the page: the stakeholder cannot empty the list with a direct call either.
  const refused = await send(stakeholder, 'PUT', `/api/v1/projects/${SLUG}/stages`, {
    stages: ladder.stages.map((s) => ({ ...s, requireJourneys: [] })),
  });
  expect(refused.status()).toBe(403);
  expect((await get<StageLadder>(admin, `/api/v1/projects/${SLUG}/stages`)).stages[0]?.requireJourneys).toEqual([
    JOURNEY,
  ]);
});

test('journeys: release 1.2.0 has no journey run, so uat is held back with the server’s reason and the page says no run counts', async () => {
  test.skip(!M2C || !M4 || !M5, SKIP_M5);
  const created = vgate(
    [
      'release',
      'create',
      '--version',
      JOURNEY_RELEASE,
      '--build',
      `${M4_SERVICE}=${M4_DIGEST}`,
      '--commit',
      repoHead(),
    ],
    home,
  );
  expect(created.code, `${created.stdout}\n${created.stderr}`).toBe(0);
  // The other things sit asks for: the QA lead signs. The decision and the criteria are on the build already.
  const signed = await send(engineer, 'POST', `${jrPath}/signoffs`, {
    stage: 'sit',
    decision: 'approve',
    comment: 'SIT sheet reviewed: checkout works end to end.',
  });
  expect(signed.ok(), await signed.text()).toBe(true);

  // Missing evidence never passes: no journey run at all.
  const sit = await jrSit();
  expect(sit).toMatchObject({
    stage: 'sit',
    required: [JOURNEY],
    met: false,
    reasons: [jrReasons.noRun],
    journeys: [{ journey: JOURNEY, required: true, run: null, reasons: [jrReasons.noRun] }],
  });
  const waiting = (await jrRelease()).ladder[1];
  expect(waiting).toMatchObject({ stage: 'uat', state: 'waiting', reasons: [jrReasons.noRun] });
  const asked = jrCheck();
  expect(asked.code, `${asked.stdout}\n${asked.stderr}`).toBe(1);
  expect(checkData(asked)).toMatchObject({ state: 'waiting', reasons: [jrReasons.noRun] });

  await jrOpen(admin);
  await expect(jrChip(admin, 'uat')).toContainText('Waiting');
  await expect(card(admin, 'uat').locator('.stage-card__reasons')).toContainText(jrReasons.noRun);
  await expect(jrStage(admin)).toHaveCount(1);
  await expect(jrStage(admin)).toContainText('1 journey required');
  await expect(jrStage(admin).locator('.jr-stage-state')).toHaveText('Waiting');
  await expect(jrStage(admin).locator('.crit-stage__reasons').getByText(jrReasons.noRun)).toBeVisible();
  await expect(jrEntry(admin).locator('.chip', { hasText: 'Required' })).toBeVisible();
  await expect(jrEntry(admin).getByText('No run counts for this release at this stage.')).toBeVisible();
  await expect(jrEntry(admin).locator('.jr-norun').getByText(jrReasons.noRun)).toBeVisible();
  await expectAccessible(admin);
});

test('journeys: runs the server stores but does not count: another commit, a member without a digest, steps left out, another digest', async () => {
  test.skip(!M2C || !M4 || !M5, SKIP_M5);
  const sha = repoHead();
  const notCounted = async (reasons: string[], runId?: string) => {
    const sit = await jrSit();
    expect(sit).toMatchObject({ met: false, reasons, journeys: [{ journey: JOURNEY, run: null, reasons }] });
    expect(runId === undefined || (await jrRunIds()).includes(runId)).toBe(true);
    expect((await jrRelease()).ladder[1]).toMatchObject({ stage: 'uat', state: 'waiting', reasons });
    const asked = jrCheck();
    expect(asked.code, `${asked.stdout}\n${asked.stderr}`).toBe(1);
    expect(checkData(asked)).toMatchObject({ state: 'waiting', reasons });
  };

  // A clean run of another commit on the right digests (a branch build) is evidence of that commit, not of the
  // release: the CLI sends it and the server files it under its own commit, where it never counts for 1.2.0.
  const elsewhere = await pushStored('other-commit', { sha: 'b'.repeat(40), marker: 1, ordersDigest: M4_DIGEST });
  const filed = await get<RunDetail>(admin, `/api/v1/runs/${elsewhere}`);
  expect(filed).toMatchObject({ kind: 'journey', service: JOURNEY, stage: 'sit', outcome: 'passed' });
  expect(filed.commit.sha).toBe('b'.repeat(40));
  await notCounted([jrReasons.noRun], elsewhere);

  // A member that ran without a digest: partial. The CLI says so (outcome attention) and the server never counts it.
  const bare = await pushStored('partial-bare', { sha, marker: 2, ordersDigest: null, complete: false });
  expect(await get<RunDetail>(admin, `/api/v1/runs/${bare}`)).toMatchObject({ kind: 'journey', outcome: 'attention' });
  await notCounted([jrReasons.bare, jrReasons.bareDigest], bare);

  // A run that left steps out is partial too, even when every member names its digest.
  const left = await pushStored('partial-steps', { sha, marker: 3, ordersDigest: M4_DIGEST, complete: false });
  await notCounted([jrReasons.steps], left);

  // Complete and passing, but orders ran on another build than the release's.
  const wrong = await pushStored('other-digest', { sha, marker: 4, ordersDigest: ORDERS_OTHER_DIGEST });
  expect(await get<RunDetail>(admin, `/api/v1/runs/${wrong}`)).toMatchObject({ kind: 'journey', outcome: 'passed' });
  await notCounted([jrReasons.otherDigest], wrong);

  // What a person sees: the stage waits, and the run listed is not shown as the one that counts.
  await jrOpen(admin);
  await expect(jrChip(admin, 'uat')).toContainText('Waiting');
  await expect(card(admin, 'uat').locator('.stage-card__reasons')).toContainText(jrReasons.otherDigest);
  await expect(jrStage(admin).locator('.jr-stage-state')).toHaveText('Waiting');
  await expect(jrStage(admin).locator('.crit-stage__reasons').getByText(jrReasons.otherDigest)).toBeVisible();
  await expect(jrEntry(admin).getByText('No run counts for this release at this stage.')).toBeVisible();
  await expect(jrEntry(admin).getByText('The run that counts')).toHaveCount(0);
  await expect(jrEntry(admin).locator('.jr-status')).toHaveCount(0);
  await expectAccessible(admin);

  // The Journeys page is about the branch, not the release: its newest run on main is the partial-free one just
  // pushed. A partial run is not drawn as passed there either.
  await admin.goto(`/p/${SLUG}/journeys`);
  await expect(admin.getByRole('heading', { name: 'Journeys', level: 1 })).toBeVisible();
  await expect(admin.getByRole('heading', { name: JOURNEY, level: 2 })).toBeVisible();
  await expect(admin.locator('.jr-status')).toHaveText('Passed');
  const partial = await pushStored('partial-last', { sha, marker: 5, ordersDigest: null, complete: false });
  await admin.reload();
  await expect(admin.locator('.jr-status')).toHaveText('Needs a person');
  await expect(admin.locator('.jr-partial')).toBeVisible();
  await expect(admin.locator('.jr-nodigest')).toBeVisible();
  const branch = await get<ProjectJourneys>(admin, `/api/v1/projects/${SLUG}/journeys?branch=main`);
  expect(branch.journeys).toMatchObject([{ journey: JOURNEY, runId: partial, partial: true, outcome: 'attention' }]);
  await expectAccessible(admin);
  // The release still has no run that counts; its reasons are those of the newest run of its commit.
  await notCounted([jrReasons.bare, jrReasons.bareDigest], partial);
  await jrOpen(admin);
  await expect(jrStage(admin).locator('.crit-stage__reasons').getByText(jrReasons.bare)).toBeVisible();
  await expect(jrStage(admin).locator('.crit-stage__reasons').getByText(jrReasons.bareDigest)).toBeVisible();
});

test('journeys: a complete passing run of the release commit on its digests counts; uat is eligible and promote --check lists no journey', async () => {
  test.skip(!M2C || !M4 || !M5, SKIP_M5);
  jrGoodRunId = await pushStored('good', { sha: repoHead(), marker: 6, ordersDigest: M4_DIGEST });

  const sit = await jrSit();
  expect(sit).toMatchObject({ stage: 'sit', required: [JOURNEY], met: true, reasons: [] });
  expect(sit.journeys).toHaveLength(1);
  expect(sit.journeys[0]).toMatchObject({ journey: JOURNEY, required: true, reasons: [] });
  expect(sit.journeys[0]?.run).toMatchObject({
    journey: JOURNEY,
    runId: jrGoodRunId,
    commitSha: repoHead(),
    env: 'sit',
    sealed: false,
    verdict: 'pass',
    outcome: 'passed',
    partial: false,
    members: [
      { name: 'orders', service: 'orders', digest: M4_DIGEST },
      { name: 'payments', service: 'payments', digest: JOURNEY_PAYMENTS_DIGEST },
    ],
    edges: [{ from: 'orders', dependency: 'payments', to: 'payments', contract: 'compatible', bytes: null }],
    notRun: [],
  });
  const eligible = (await jrRelease()).ladder[1];
  expect(eligible).toMatchObject({ stage: 'uat', state: 'eligible', reasons: [] });
  const passed = jrCheck();
  expect(passed.code, `${passed.stdout}\n${passed.stderr}`).toBe(0);
  expect(checkData(passed)).toMatchObject({ state: 'eligible' });
  expect(`${passed.stdout}`).not.toContain(JOURNEY);

  await jrOpen(admin);
  await expect(jrChip(admin, 'uat')).toContainText('Eligible');
  await expect(card(admin, 'uat').locator('.stage-card__reasons')).toHaveCount(0);
  await expect(jrStage(admin).locator('.jr-stage-state')).toHaveText('Met');
  await expect(jrStage(admin).locator('.crit-stage__reasons')).toHaveCount(0);
  await expect(jrStage(admin).getByText('Why not')).toHaveCount(0);
  await expect(jrEntry(admin).locator('.jr-status')).toHaveText('Passed');
  await expect(jrEntry(admin).getByText('No run counts for this release at this stage.')).toHaveCount(0);
  await expect(jrEntry(admin).getByRole('link', { name: new RegExp(`^${jrGoodRunId.slice(0, 8)}`) })).toBeVisible();
  await expect(jrEntry(admin).locator('.jr-facts')).toContainText('Shared: sit');
  await expect(jrEntry(admin).locator('.jr-facts')).toContainText(repoHead().slice(0, 7));
  const members = jrEntry(admin).getByRole('table', { name: `Members of ${JOURNEY}` });
  await expect(members.locator('tbody tr', { hasText: 'orders' }).locator(`[title="${M4_DIGEST}"]`)).toBeVisible();
  await expect(
    members.locator('tbody tr', { hasText: 'payments' }).locator(`[title="${JOURNEY_PAYMENTS_DIGEST}"]`),
  ).toBeVisible();
  await expect(jrEntry(admin).getByRole('list', { name: `Wiring edges of ${JOURNEY}` })).toContainText(
    'orders calls payments through payments',
  );
  await expect(jrEntry(admin).getByRole('list', { name: `Wiring edges of ${JOURNEY}` })).toContainText(
    'Not measured on a shared environment',
  );
  await expectAccessible(admin);
  await admin.screenshot({ path: test.info().outputPath('real-release-journeys-met.png'), fullPage: true });

  // The Journeys page: the newest run on main is the good one, and the journey is passed.
  await admin.goto(`/p/${SLUG}/journeys`);
  await expect(admin.locator('.jr-status')).toHaveText('Passed');
  await expect(admin.locator('.jr-partial')).toHaveCount(0);
  expect((await get<ProjectJourneys>(admin, `/api/v1/projects/${SLUG}/journeys?branch=main`)).journeys).toMatchObject([
    { journey: JOURNEY, runId: jrGoodRunId, partial: false, outcome: 'passed' },
  ]);
  await expectAccessible(admin);

  // The print view of the report, in Bahasa Indonesia and in English.
  await admin.goto(`/p/${SLUG}/releases/${JOURNEY_RELEASE}/journeys/print?stage=sit&lang=id`);
  await expect(admin.getByRole('heading', { name: 'Laporan journey', level: 1 })).toBeVisible();
  await expect(admin.getByRole('navigation')).toHaveCount(0);
  await expect(admin.locator('.paper__sheet')).toContainText(JOURNEY_RELEASE);
  await expect(admin.locator('.paper__sheet')).toContainText(M4_DIGEST);
  await expect(admin.locator('.paper__sheet').getByRole('list', { name: 'Tahap' })).toContainText(
    'sit: 1 journey wajib, terpenuhi',
  );
  await expectAccessible(admin);
  await admin.goto(`/p/${SLUG}/releases/${JOURNEY_RELEASE}/journeys/print?stage=sit&lang=en`);
  await expect(admin.getByRole('heading', { name: 'Journey report', level: 1 })).toBeVisible();
  await expect(admin.locator('.paper__sheet').getByRole('list', { name: 'Stages' })).toContainText(
    'sit: 1 journey required, met',
  );
  await expectAccessible(admin);
});

test('journeys: a newer partial run changes nothing; a newer failing run on the release’s build blocks uat', async () => {
  test.skip(!M2C || !M4 || !M5, SKIP_M5);
  // The newest run that counts is the one that decides: a newer run that does not count cannot take the stage back.
  await pushStored('partial-after', { sha: repoHead(), marker: 7, ordersDigest: null, complete: false });
  const still = await jrSit();
  expect(still).toMatchObject({ met: true, reasons: [] });
  expect(still.journeys[0]?.run?.runId).toBe(jrGoodRunId);
  expect(jrCheck().code).toBe(0);

  // A failing run that does count (the release's commit, complete, every member on its digest) is the newest one: the
  // stage is blocked rather than waiting, and a pipeline is told no with the server's reason.
  const failing = await pushStored('failing', { sha: repoHead(), marker: 8, ordersDigest: M4_DIGEST, verdict: 'fail' });
  const sit = await jrSit();
  expect(sit).toMatchObject({ met: false, reasons: [jrReasons.failed] });
  expect(sit.journeys[0]?.run).toMatchObject({ runId: failing, outcome: 'failed', partial: false });
  expect((await jrRelease()).ladder[1]).toMatchObject({ stage: 'uat', state: 'blocked', reasons: [jrReasons.failed] });
  const asked = jrCheck();
  expect(asked.code, `${asked.stdout}\n${asked.stderr}`).toBe(1);
  expect(checkData(asked)).toMatchObject({ state: 'blocked', reasons: [jrReasons.failed] });

  await jrOpen(admin);
  await expect(jrChip(admin, 'uat')).toContainText('Blocked');
  await expect(card(admin, 'uat').locator('.stage-card__reasons')).toContainText(jrReasons.failed);
  await expect(jrStage(admin).locator('.jr-stage-state')).toHaveText('Blocked');
  await expect(jrEntry(admin).locator('.jr-status')).toHaveText('Failed');
  await expect(jrStage(admin).locator('.crit-stage__reasons').getByText(jrReasons.failed)).toBeVisible();
  await expectAccessible(admin);
});

test('the server log has no errors', () => {
  const lines = readFileSync(state.serverLog, 'utf8').split('\n').filter(Boolean);
  const errors = lines.filter((l) => l.includes('"level":"error"'));
  expect(errors).toEqual([]);
});
