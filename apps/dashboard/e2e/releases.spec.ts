/**
 * Releases and the stage ladder (docs/stages.md): the list and its ladder strips, a release's evidence per stage,
 * sign-off by the roles a stage lists, promotion by QA leads and admins when eligible, and the server's refusals.
 * The mocked server follows the contract (support/mock-api.ts, support/releases.ts); `apiCall` checks the rules the
 * interface only explains.
 */
import type { Page } from '@playwright/test';
import { CI_RUN_ID, RUN_IDS } from './support/fixtures.ts';
import { apiCall, expect, prefer, test } from './support/test.ts';

const LIST = '/p/toko-kopi/releases';
const detail = (version: string) => `${LIST}/${encodeURIComponent(version)}`;
const API = '/projects/toko-kopi/releases';

test.beforeEach(async ({ page }) => {
  await prefer(page, { locale: 'en' });
});

const strip = (page: Page, version: string) => page.getByRole('list', { name: `Stage ladder of release ${version}` });
const card = (page: Page, stage: string) => page.getByRole('region', { name: stage, exact: true });

test('lists releases newest first, each with a ladder strip that names every stage and its state in words', async ({
  page,
  api,
}) => {
  api.signInAs('dewi@tokokopi.example');
  await page.goto(LIST);
  const rows = page.locator('.release');
  await expect(rows).toHaveCount(6);
  await expect(rows.first()).toContainText('1.5.0-rc2');
  await expect(rows.last()).toContainText('1.3.2');
  const chips = (version: string) => strip(page, version).getByRole('listitem');
  // Each state has its own word (and icon): colour is never the only signal.
  await expect(chips('1.3.2').nth(2)).toContainText('production: Promoted');
  await expect(chips('1.4.0').nth(1)).toContainText('uat: Promoted');
  await expect(chips('1.4.0').nth(2)).toContainText('production: Waiting');
  await expect(chips('1.4.1').nth(1)).toContainText('uat: Blocked');
  await expect(chips('1.4.2').nth(1)).toContainText('uat: Eligible');
  await expect(chips('1.4.2').nth(2)).toContainText('production: Not reached');
  await expect(chips('1.5.0-rc2').nth(0)).toContainText('sit: Promoted');
  // The stage the release is on now is marked, once.
  await expect(chips('1.4.0').locator('.ladder__now')).toHaveCount(1);
  await expect(chips('1.4.0').nth(1)).toHaveAttribute('aria-current', 'step');
  // A row shows the version, commit, who created it and when.
  await expect(rows.nth(2)).toContainText('1.4.2');
  await expect(rows.nth(2)).toContainText('orders deploy pipeline (CI)');
  await expect(rows.nth(4)).toContainText('(CI)');
  await expect(rows.nth(1)).toContainText('ci-linux-1 (runner)');
  await expect(rows.first().locator('.chip--mono')).toHaveText(/^[0-9a-f]{7}$/);
});

test('pages through releases without repeating any', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  api.releasePageSize = 2;
  await page.goto(LIST);
  const rows = page.locator('.release');
  await expect(rows).toHaveCount(2);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(rows).toHaveCount(4);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(rows).toHaveCount(6);
  await expect(page.getByText('That is everything.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  const versions = await rows.locator('.release__version').allTextContents();
  expect(new Set(versions).size).toBe(6);
});

test('the sidebar has a Releases entry that opens the list', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto('/p/toko-kopi');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Releases' }).click();
  await expect(page).toHaveURL(LIST);
  await expect(page.getByRole('heading', { name: 'Releases', level: 1 })).toBeVisible();
  await page.getByRole('link', { name: '1.4.0', exact: true }).click();
  await expect(page).toHaveURL(detail('1.4.0'));
  await expect(page.getByRole('heading', { name: '1.4.0', level: 1 })).toBeVisible();
});

test('a release shows, per stage, its services with shortened digests, sign-offs, and why it waits', async ({
  page,
  api,
}) => {
  api.signInAs('dewi@tokokopi.example');
  await page.goto(detail('1.4.0'));
  // The builds it is bound to, in full.
  const builds = page.getByRole('region', { name: 'Builds' });
  await expect(builds.locator('code').first()).toHaveText(/^sha256:[0-9a-f]{64}$/);
  // uat: services, shortened digests with the whole digest in a title, a link to the last run.
  const uat = card(page, 'uat');
  await expect(uat).toContainText('Promoted');
  const orders = uat.getByRole('row', { name: /orders/ });
  const digest = orders.locator('code');
  await expect(digest).toHaveText(/^[0-9a-f]{12}$/);
  await expect(digest).toHaveAttribute('title', /^sha256:[0-9a-f]{64}$/);
  await expect(orders).toContainText('Clear');
  await expect(orders.getByRole('link', { name: /Open run/ })).toHaveAttribute(
    'href',
    `/p/toko-kopi/runs/${RUN_IDS.pr330orders}`,
  );
  // required vs met, and nobody has signed off at uat yet.
  await expect(uat).toContainText('1 person must approve');
  await expect(uat).toContainText('Not met');
  await expect(uat).toContainText('No one has signed off at this stage yet.');
  // sit: Dewi approved: met, with who, role, decision and the time.
  const sit = card(page, 'sit');
  await expect(sit).toContainText('Met');
  const row = sit.getByRole('row', { name: /Dewi Lestari/ });
  await expect(row).toContainText('QA lead');
  await expect(row).toContainText('Approved');
  // production: waiting, and the reason names what is missing.
  const production = card(page, 'production');
  await expect(production).toContainText('Waiting');
  await expect(production.getByText('uat needs 1 sign-off(s)', { exact: false })).toBeVisible();
  await expect(production).toContainText('2 people must approve');
});

test('a failed service and a rejection both show as blocked, with their reasons', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  await page.goto(detail('1.5.0-rc1'));
  await expect(card(page, 'uat')).toContainText('Blocked');
  await expect(card(page, 'uat').getByText('the guard found a weakened test', { exact: false }).first()).toBeVisible();
  await expect(card(page, 'sit').getByRole('row', { name: /orders/ })).toContainText('Failed');
  await page.goto(detail('1.4.1'));
  await expect(card(page, 'uat')).toContainText('Blocked');
  await expect(card(page, 'uat').getByText('Dewi Lestari rejected at sit: The refund total is wrong')).toBeVisible();
  await expect(card(page, 'sit').getByRole('row', { name: /Dewi Lestari/ })).toContainText('Rejected');
  await expect(card(page, 'sit').getByRole('row', { name: /Dewi Lestari/ })).toContainText('The refund total is wrong');
});

test('a service with no decision yet reads pending and has no run to open', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  await page.goto(detail('1.5.0-rc2'));
  const payments = card(page, 'sit').getByRole('row', { name: /payments/ });
  await expect(payments).toContainText('Pending');
  await expect(payments).toContainText('No run yet');
  await expect(payments.getByRole('link')).toHaveCount(0);
  await expect(card(page, 'uat')).toContainText('Waiting');
  await expect(card(page, 'production')).toContainText('Not reached');
});

test('the link to a last run opens that run, pushed by CI', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  await page.goto(detail('1.4.2'));
  await card(page, 'sit')
    .getByRole('row', { name: /orders/ })
    .getByRole('link', { name: /Open run/ })
    .click();
  await expect(page).toHaveURL(`/p/toko-kopi/runs/${CI_RUN_ID}`);
  await expect(page.getByRole('heading', { name: 'gate orders/sit', level: 1 })).toBeVisible();
});

test.describe('who may sign off where', () => {
  test('a stakeholder signs off at uat only; elsewhere the page says why not', async ({ page, api }) => {
    api.signInAs('budi@tokokopi.example');
    await page.goto(detail('1.4.0'));
    await expect(card(page, 'uat').getByRole('radiogroup', { name: 'Sign off at uat' })).toBeVisible();
    await expect(card(page, 'sit').getByRole('radiogroup')).toHaveCount(0);
    await expect(card(page, 'sit')).toContainText(
      'Your role here is Stakeholder. Sign-off at this stage is for: QA lead, Admin.',
    );
    // production is not reached and a stakeholder is not on its list: nothing to say, nothing to do.
    await expect(card(page, 'production').getByRole('radiogroup')).toHaveCount(0);
    await expect(card(page, 'production')).not.toContainText('Your role here');
  });

  test('a QA lead signs off at sit, not at uat, and sees that production is not open yet', async ({ page, api }) => {
    api.signInAs('dewi@tokokopi.example');
    await page.goto(detail('1.4.0'));
    await expect(card(page, 'sit').getByRole('radiogroup', { name: 'Sign off at sit' })).toBeVisible();
    await expect(card(page, 'uat').getByRole('radiogroup')).toHaveCount(0);
    await expect(card(page, 'uat')).toContainText(
      'Your role here is QA lead. Sign-off at this stage is for: Stakeholder.',
    );
    await expect(card(page, 'production').getByRole('radiogroup')).toHaveCount(0);
    await expect(card(page, 'production')).toContainText(
      'Sign-off at production opens once the release has been promoted to it.',
    );
  });

  test('an engineer cannot sign off anywhere', async ({ page, api }) => {
    api.signInAs('agus@tokokopi.example');
    await page.goto(detail('1.4.0'));
    await expect(page.getByRole('radiogroup')).toHaveCount(0);
    await expect(card(page, 'uat')).toContainText('Your role here is Engineer.');
  });

  test('a stage the release has not reached offers no sign-off, even to a role it lists', async ({ page, api }) => {
    api.signInAs('dewi@tokokopi.example');
    await page.goto(detail('1.5.0-rc2'));
    await expect(card(page, 'sit').getByRole('radiogroup')).toHaveCount(1);
    await expect(card(page, 'production').getByRole('radiogroup')).toHaveCount(0);
    await expect(card(page, 'production')).toContainText('opens once the release has been promoted to it');
  });

  test('a stakeholder approves with a comment and the release becomes eligible for production', async ({
    page,
    api,
  }) => {
    api.signInAs('budi@tokokopi.example');
    await page.goto(detail('1.4.0'));
    await expect(strip(page, '1.4.0').getByRole('listitem').nth(2)).toContainText('production: Waiting');
    const uat = card(page, 'uat');
    await uat.getByRole('radio', { name: 'Approve' }).click();
    await uat.getByLabel(/Comment/).fill('Walked through checkout on the staging shop.');
    await uat.getByRole('button', { name: 'Approve this release' }).click();
    await expect(page.getByText('Sign-off recorded: approved.')).toBeVisible();
    await expect(uat.getByRole('row', { name: /Budi Santoso/ })).toContainText('Approved');
    await expect(uat.getByRole('row', { name: /Budi Santoso/ })).toContainText('Stakeholder');
    await expect(uat).toContainText('Met');
    await expect(strip(page, '1.4.0').getByRole('listitem').nth(2)).toContainText('production: Eligible');
    expect(api.csrfMisses).toEqual([]);
    const rec = api.releases.find((r) => r.version === '1.4.0');
    expect(rec?.signOffs.at(-1)).toMatchObject({
      stage: 'uat',
      user: 'Budi Santoso',
      role: 'stakeholder',
      decision: 'approve',
      comment: 'Walked through checkout on the staging shop.',
    });
    // The list sees it too.
    await page.goto(LIST);
    await expect(strip(page, '1.4.0').getByRole('listitem').nth(2)).toContainText('production: Eligible');
  });

  test('rejecting needs a comment, then blocks the next stage with the person and the reason', async ({
    page,
    api,
  }) => {
    api.signInAs('budi@tokokopi.example');
    await page.goto(detail('1.4.0'));
    const uat = card(page, 'uat');
    await uat.getByRole('radio', { name: 'Reject' }).click();
    await uat.getByRole('button', { name: 'Reject this release' }).click();
    await expect(uat.getByText('Write what must change before rejecting.')).toBeVisible();
    expect(api.calls.filter((c) => c.endsWith('/signoffs'))).toEqual([]);
    await uat.getByLabel('Comment').fill('The receipt shows the wrong total.');
    await uat.getByRole('button', { name: 'Reject this release' }).click();
    await expect(page.getByText('Sign-off recorded: rejected.')).toBeVisible();
    await expect(uat.getByRole('row', { name: /Budi Santoso/ })).toContainText('Rejected');
    await expect(card(page, 'production')).toContainText('Blocked');
    await expect(
      card(page, 'production').getByText('Budi Santoso rejected at uat: The receipt shows the wrong total.'),
    ).toBeVisible();
  });

  test('approving again lifts a rejection (a person counts once, by their latest word)', async ({ page, api }) => {
    api.signInAs('dewi@tokokopi.example');
    await page.goto(detail('1.4.1'));
    await expect(strip(page, '1.4.1').getByRole('listitem').nth(1)).toContainText('uat: Blocked');
    const sit = card(page, 'sit');
    await sit.getByRole('radio', { name: 'Approve' }).click();
    await sit.getByLabel(/Comment/).fill('Fixed in 1.4.2 and rechecked here.');
    await sit.getByRole('button', { name: 'Approve this release' }).click();
    await expect(strip(page, '1.4.1').getByRole('listitem').nth(1)).toContainText('uat: Eligible');
    await expect(sit.getByRole('row', { name: /Dewi Lestari/ })).toHaveCount(1);
    await expect(sit.getByRole('row', { name: /Dewi Lestari/ })).toContainText('Approved');
  });

  test('the server enforces the same sign-off rules', async ({ page, api }) => {
    api.signInAs('dewi@tokokopi.example');
    await page.goto(LIST);
    const signoffs = (version: string) => `${API}/${version}/signoffs`;
    // a role the stage does not list: 403
    expect((await apiCall(page, 'POST', signoffs('1.4.0'), { stage: 'uat', decision: 'approve' })).status).toBe(403);
    // a rejection without a comment: 400, with or without blanks
    expect((await apiCall(page, 'POST', signoffs('1.4.0'), { stage: 'sit', decision: 'reject' })).status).toBe(400);
    expect(
      (await apiCall(page, 'POST', signoffs('1.4.0'), { stage: 'sit', decision: 'reject', comment: '   ' })).status,
    ).toBe(400);
    // an unknown stage: 400
    expect((await apiCall(page, 'POST', signoffs('1.4.0'), { stage: 'qa', decision: 'approve' })).status).toBe(400);
    // a stage the release has not reached: 409
    expect(
      (await apiCall(page, 'POST', signoffs('1.5.0-rc2'), { stage: 'production', decision: 'approve' })).status,
    ).toBe(409);
    // an unknown release: 404
    expect((await apiCall(page, 'POST', signoffs('9.9.9'), { stage: 'sit', decision: 'approve' })).status).toBe(404);
    expect(api.releases.find((r) => r.version === '1.4.0')?.signOffs).toHaveLength(1);
    // allowed: a listed role, on a reached stage
    const ok = await apiCall(page, 'POST', signoffs('1.4.0'), { stage: 'sit', decision: 'approve', comment: 'Again.' });
    expect(ok.status).toBe(201);
    // a stakeholder may not sign off at sit
    api.signInAs('budi@tokokopi.example');
    expect((await apiCall(page, 'POST', signoffs('1.4.0'), { stage: 'sit', decision: 'approve' })).status).toBe(403);
  });
});

test.describe('promotion', () => {
  test('a QA lead promotes an eligible release after confirming, and the next stage re-evaluates', async ({
    page,
    api,
  }) => {
    api.signInAs('dewi@tokokopi.example');
    await page.goto(detail('1.4.2'));
    await expect(card(page, 'uat')).toContainText('Eligible');
    await card(page, 'uat').getByRole('button', { name: 'Promote to uat' }).click();
    const dialog = page.getByRole('dialog', { name: 'Promote 1.4.2 to uat?' });
    await expect(dialog).toContainText('Recording the promotion is audited and cannot be undone.');
    // Cancel promotes nothing.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    expect(api.calls.filter((c) => c.endsWith('/promotions'))).toEqual([]);
    await card(page, 'uat').getByRole('button', { name: 'Promote to uat' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Promote' }).click();
    await expect(page.getByText('Promoted to uat.')).toBeVisible();
    await expect(card(page, 'uat')).toContainText('Promoted');
    await expect(card(page, 'uat')).toContainText('Dewi Lestari (person)');
    await expect(card(page, 'uat').getByRole('button', { name: 'Promote to uat' })).toHaveCount(0);
    // production now waits for the stakeholder's sign-off at uat.
    await expect(card(page, 'production')).toContainText('Waiting');
    await expect(strip(page, '1.4.2').getByRole('listitem').nth(1)).toContainText('uat: Promoted');
    expect(api.csrfMisses).toEqual([]);
    expect(api.releases.find((r) => r.version === '1.4.2')?.promotions).toMatchObject([
      { stage: 'uat', by: { type: 'user', name: 'Dewi Lestari' } },
    ]);
    // The list is up to date as well.
    await page.goto(LIST);
    await expect(strip(page, '1.4.2').getByRole('listitem').nth(1)).toContainText('uat: Promoted');
  });

  test('an admin may promote too; a stakeholder and an engineer may not', async ({ page, api }) => {
    for (const [email, may] of [
      ['rina@tokokopi.example', true],
      ['dewi@tokokopi.example', true],
      ['budi@tokokopi.example', false],
      ['agus@tokokopi.example', false],
    ] as const) {
      api.signInAs(email);
      await page.goto(detail('1.4.2'));
      await expect(card(page, 'uat')).toContainText('Eligible');
      await expect(page.getByRole('button', { name: 'Promote to uat' })).toHaveCount(may ? 1 : 0);
      if (!may) await expect(card(page, 'uat')).toContainText('Only QA leads and admins promote a release.');
    }
  });

  test('there is no Promote button where the release is not eligible', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    for (const version of ['1.5.0-rc2', '1.5.0-rc1', '1.4.1', '1.4.0', '1.3.2']) {
      await page.goto(detail(version));
      await expect(page.getByRole('heading', { name: version, level: 1 })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Promote to/ })).toHaveCount(0);
    }
  });

  test('a promotion the server refuses shows its reasons, and the page catches up', async ({ page, api }) => {
    api.signInAs('dewi@tokokopi.example');
    await page.goto(detail('1.4.2'));
    await card(page, 'uat').getByRole('button', { name: 'Promote to uat' }).click();
    // Someone rejects the release while the dialog is open.
    api.releases
      .find((r) => r.version === '1.4.2')
      ?.signOffs.push({
        id: 'a1000000-0000-4000-8000-000000000001',
        stage: 'sit',
        user: 'Dewi Lestari',
        role: 'qa_lead',
        decision: 'reject',
        comment: 'Found a refund bug just now.',
        at: new Date(Date.now() + 5000).toISOString(),
      });
    const dialog = page.getByRole('dialog', { name: 'Promote 1.4.2 to uat?' });
    await dialog.getByRole('button', { name: 'Promote' }).click();
    await expect(dialog.getByText('The release may not be promoted to uat:')).toBeVisible();
    await expect(dialog.getByText('Dewi Lestari rejected at sit: Found a refund bug just now.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(card(page, 'uat')).toContainText('Blocked');
    await expect(card(page, 'uat').getByRole('button', { name: 'Promote to uat' })).toHaveCount(0);
    expect(api.releases.find((r) => r.version === '1.4.2')?.promotions).toEqual([]);
  });

  test('the server enforces the same promotion rules', async ({ page, api }) => {
    api.signInAs('dewi@tokokopi.example');
    await page.goto(LIST);
    const promote = (version: string, to: string) => apiCall(page, 'POST', `${API}/${version}/promotions`, { to });
    // not eligible (a service is pending): 409 with the reasons
    const waiting = await promote('1.5.0-rc2', 'uat');
    expect(waiting.status).toBe(409);
    expect(waiting.body?.reasons).toContainEqual(expect.stringContaining('payments'));
    // blocked by a failure
    expect((await promote('1.5.0-rc1', 'uat')).status).toBe(409);
    // only the stage right after the highest promoted one
    const skip = await promote('1.4.2', 'production');
    expect(skip.status).toBe(409);
    expect(skip.body?.reasons).toEqual([expect.stringContaining('not the next stage')]);
    // an unknown stage and an unknown release
    expect((await promote('1.4.2', 'qa')).status).toBe(400);
    expect((await promote('9.9.9', 'uat')).status).toBe(404);
    // a stakeholder may not
    api.signInAs('budi@tokokopi.example');
    expect((await promote('1.4.2', 'uat')).status).toBe(403);
    expect(api.releases.find((r) => r.version === '1.4.2')?.promotions).toEqual([]);
    // eligible, by a QA lead: recorded once; again it answers with the same promotion
    api.signInAs('dewi@tokokopi.example');
    const first = await promote('1.4.2', 'uat');
    expect(first.status).toBe(201);
    const again = await promote('1.4.2', 'uat');
    expect(again.status).toBe(200);
    expect(again.body?.id).toBe(first.body?.id);
    expect(api.releases.find((r) => r.version === '1.4.2')?.promotions).toHaveLength(1);
    // the first stage is always reached
    expect((await promote('1.4.2', 'sit')).status).toBe(200);
  });

  test('people never create releases', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    await page.goto(LIST);
    expect((await apiCall(page, 'POST', API, { version: '2.0.0' })).status).toBe(403);
    await expect(page.getByRole('button', { name: /new release|create release/i })).toHaveCount(0);
  });
});

test.describe('states of the project and the page', () => {
  test('without a stage ladder the list says so and an admin is sent to set one up', async ({ page, api }) => {
    api.stageLadder = { stages: [], updatedAt: null, updatedBy: null };
    api.signInAs('rina@tokokopi.example');
    await page.goto(LIST);
    await expect(page.getByText('This project has no stage ladder.')).toBeVisible();
    await page.getByRole('link', { name: 'Set up the stage ladder' }).click();
    await expect(page).toHaveURL('/p/toko-kopi/settings/stages');
    api.signInAs('dewi@tokokopi.example');
    await page.goto(LIST);
    await expect(page.getByText('This project has no stage ladder.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Set up the stage ladder' })).toHaveCount(0);
    await page.goto(detail('1.4.0'));
    await expect(page.getByText('This project has no stage ladder.')).toBeVisible();
  });

  test('a project with a ladder and no releases explains where releases come from', async ({ page, api }) => {
    api.releases = [];
    api.signInAs('dewi@tokokopi.example');
    await page.goto(LIST);
    await expect(page.getByText('No release yet.')).toBeVisible();
    await expect(page.locator('code', { hasText: 'vgate release create' })).toBeVisible();
  });

  test('an unknown release is a not-found page, not a blank one', async ({ page, api }) => {
    api.signInAs('dewi@tokokopi.example');
    await page.goto(detail('9.9.9'));
    await expect(page.getByText('This page does not exist.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'All releases' })).toBeVisible();
  });

  test('a ladder that changed under a release counts only the stages it has now', async ({ page, api }) => {
    api.signInAs('rina@tokokopi.example');
    api.stageLadder = {
      ...api.stageLadder,
      stages: api.stageLadder.stages.filter((s) => s.name !== 'uat'),
    };
    await page.goto(detail('1.4.0'));
    await expect(card(page, 'uat')).toHaveCount(0);
    await expect(strip(page, '1.4.0').getByRole('listitem')).toHaveCount(2);
    await expect(card(page, 'production')).toContainText('Eligible');
  });
});

test('in Bahasa Indonesia the strip, the states and the sign-off read in Indonesian', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await prefer(page, { locale: 'id' });
  await page.goto(LIST);
  await expect(page.getByRole('heading', { name: 'Rilis', level: 1 })).toBeVisible();
  const chips = page.getByRole('list', { name: 'Tangga tahap rilis 1.4.0' }).getByRole('listitem');
  await expect(chips.nth(1)).toContainText('uat: Sudah dipromosikan');
  await expect(chips.nth(2)).toContainText('production: Menunggu');
  await page.getByRole('link', { name: '1.4.0', exact: true }).click();
  const uat = page.getByRole('region', { name: 'uat', exact: true });
  await uat.getByRole('radio', { name: 'Tolak' }).click();
  await uat.getByRole('button', { name: 'Tolak rilis ini' }).click();
  await expect(uat.getByText('Tulis apa yang harus diubah sebelum menolak.')).toBeVisible();
  await expect(page.getByRole('region', { name: 'sit', exact: true })).toContainText(
    'Peran Anda di sini adalah Stakeholder.',
  );
});
