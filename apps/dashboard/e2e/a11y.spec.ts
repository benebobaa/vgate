import { AGENT_RUN_IDS, CI_RUN_ID, JOB_IDS, MOBILE_RUN_IDS, RUN_IDS } from './support/fixtures.ts';
import { expectAccessible, prefer, test } from './support/test.ts';

const screens = [
  { name: 'projects', path: '/', ready: '.project-list' },
  { name: 'overview', path: '/p/toko-kopi', ready: '.kpis--changes' },
  { name: 'runs', path: '/p/toko-kopi/runs', ready: '.run-list' },
  { name: 'changes', path: '/p/toko-kopi/changes', ready: '.change-list' },
  { name: 'change detail', path: '/p/toko-kopi/changes/pr-318', ready: '.timeline' },
  { name: 'incidents', path: '/p/toko-kopi/incidents', ready: '.incidents' },
  { name: 'integrations', path: '/p/toko-kopi/settings/integrations', ready: '.integration-status' },
  { name: 'run detail', path: `/p/toko-kopi/runs/${RUN_IDS.storefront}`, ready: '.doc' },
  { name: 'run evidence', path: `/p/toko-kopi/runs/${RUN_IDS.storefront}?tab=evidence`, ready: '.files' },
  { name: 'run decision', path: `/p/toko-kopi/runs/${RUN_IDS.decision}`, ready: '.doc' },
  { name: 'run resources', path: `/p/toko-kopi/runs/${RUN_IDS.resources}`, ready: '.doc' },
  { name: 'run manual', path: `/p/toko-kopi/runs/${RUN_IDS.manual}`, ready: '.shots' },
  { name: 'upload', path: '/p/toko-kopi/upload', ready: '.dropzone' },
  { name: 'members', path: '/p/toko-kopi/settings/members', ready: '.people' },
  { name: 'runners', path: '/p/toko-kopi/settings/runners', ready: 'table' },
  { name: 'notifications', path: '/p/toko-kopi/settings/notifications', ready: '.rules' },
  { name: 'audit', path: '/p/toko-kopi/settings/audit', ready: '.audit' },
  { name: 'admin users', path: '/admin/users', ready: '.people' },
  { name: 'admin audit', path: '/admin/audit', ready: '.copy' },
  { name: 'account', path: '/account', ready: 'form' },
  { name: 'agents', path: '/p/toko-kopi/agents', ready: '.job-list' },
  { name: 'job running', path: `/p/toko-kopi/agents/${JOB_IDS.running330}`, ready: '.job-head' },
  { name: 'job queued', path: `/p/toko-kopi/agents/${JOB_IDS.queuedBulk}`, ready: '.untrusted' },
  { name: 'job verified', path: `/p/toko-kopi/agents/${JOB_IDS.verified318}`, ready: '.job-run' },
  { name: 'agent settings', path: '/p/toko-kopi/settings/agents', ready: '.stop-switch' },
  { name: 'run verification', path: `/p/toko-kopi/runs/${AGENT_RUN_IDS.verification}`, ready: '.verification-table' },
  { name: 'run reproduction', path: `/p/toko-kopi/runs/${AGENT_RUN_IDS.reproduction}`, ready: '.doc' },
  { name: 'run mobile passing', path: `/p/toko-kopi/runs/${MOBILE_RUN_IDS.passing}`, ready: '.mobile-flows' },
  { name: 'run mobile failing', path: `/p/toko-kopi/runs/${MOBILE_RUN_IDS.failing}`, ready: '.mobile-finding' },
  {
    name: 'run mobile evidence',
    path: `/p/toko-kopi/runs/${MOBILE_RUN_IDS.failing}?tab=evidence`,
    ready: '.shot-group',
  },
  { name: 'run pushed by CI', path: `/p/toko-kopi/runs/${CI_RUN_ID}`, ready: '.ci-origin' },
  { name: 'releases', path: '/p/toko-kopi/releases', ready: '.release-list' },
  { name: 'release waiting', path: '/p/toko-kopi/releases/1.4.0', ready: '.stage-card' },
  { name: 'release eligible', path: '/p/toko-kopi/releases/1.4.2', ready: '.stage-card' },
  { name: 'release blocked', path: '/p/toko-kopi/releases/1.4.1', ready: '.stage-card' },
  { name: 'release pending', path: '/p/toko-kopi/releases/1.5.0-rc2', ready: '.stage-card' },
  { name: 'release promoted', path: '/p/toko-kopi/releases/1.3.2', ready: '.stage-card' },
  { name: 'criteria', path: '/p/toko-kopi/criteria', ready: '.crit-list' },
  { name: 'criteria, filtered', path: '/p/toko-kopi/criteria?state=failed&q=refund', ready: '.crit-list' },
  { name: 'criteria, one service', path: '/p/toko-kopi/criteria?service=payments', ready: '.crit-list' },
  { name: 'criteria, no criteria on the branch', path: '/p/toko-kopi/criteria?branch=empty', ready: '.empty' },
  {
    name: 'release criteria, manual evidence missing',
    path: '/p/toko-kopi/releases/1.4.0#criteria',
    ready: '.crit-stage',
  },
  { name: 'release criteria, failing', path: '/p/toko-kopi/releases/1.4.2#criteria', ready: '.crit-stage' },
  { name: 'criteria report', path: '/p/toko-kopi/releases/1.4.0/criteria/print?lang=id', ready: '.paper__sheet' },
  {
    name: 'criteria report in English',
    path: '/p/toko-kopi/releases/1.4.2/criteria/print?lang=en',
    ready: '.paper__sheet',
  },
  { name: 'journeys', path: '/p/toko-kopi/journeys', ready: '.jr-headline' },
  { name: 'journeys, one journey', path: '/p/toko-kopi/journeys?journey=loyalty', ready: '.jr-headline' },
  { name: 'journeys, none on the branch', path: '/p/toko-kopi/journeys?branch=empty', ready: '.empty' },
  { name: 'release journeys', path: '/p/toko-kopi/releases/1.4.0#journeys', ready: '.jr-stage' },
  { name: 'release journeys, failing', path: '/p/toko-kopi/releases/1.4.1#journeys', ready: '.jr-stage' },
  { name: 'journeys report', path: '/p/toko-kopi/releases/1.4.0/journeys/print?lang=id', ready: '.paper__sheet' },
  {
    name: 'journeys report in English',
    path: '/p/toko-kopi/releases/1.4.1/journeys/print?lang=en',
    ready: '.paper__sheet',
  },
  { name: 'stage ladder settings', path: '/p/toko-kopi/settings/stages', ready: '.stage-editor' },
  { name: 'CI identities', path: '/p/toko-kopi/settings/ci', ready: 'table' },
  { name: 'read tokens', path: '/p/toko-kopi/settings/tokens', ready: 'table' },
];

for (const theme of ['light', 'dark'] as const) {
  test.describe(`axe, ${theme}`, () => {
    test('login', async ({ page }) => {
      await prefer(page, { theme, locale: 'en' });
      await page.goto('/login');
      await page.locator('form').waitFor();
      await expectAccessible(page);
    });
    for (const s of screens) {
      test(s.name, async ({ page, api }) => {
        api.signInAs('rina@tokokopi.example');
        await prefer(page, { theme, locale: 'id' });
        await page.goto(s.path);
        await page.locator(s.ready).first().waitFor();
        await expectAccessible(page);
      });
    }
    test('the stage ladder editor with problems, and a stage to sign off', async ({ page, api }) => {
      api.signInAs('rina@tokokopi.example');
      await prefer(page, { theme, locale: 'id' });
      await page.goto('/p/toko-kopi/settings/stages');
      await page.locator('.stage-editor').waitFor();
      await page.getByRole('button', { name: 'Tambah tahap' }).click();
      await page.getByRole('button', { name: 'Simpan tangga' }).click();
      await page.getByText('Beri nama pada tahap ini.').waitFor();
      await expectAccessible(page);
      api.signInAs('budi@tokokopi.example');
      await page.goto('/p/toko-kopi/releases/1.4.0');
      await page.getByRole('radio', { name: 'Tolak' }).click();
      await page.getByRole('button', { name: 'Tolak rilis ini' }).click();
      await page.getByText('Tulis apa yang harus diubah sebelum menolak.').waitFor();
      await expectAccessible(page);
    });

    test('the promote dialog, with and without the server refusing', async ({ page, api }) => {
      api.signInAs('dewi@tokokopi.example');
      await prefer(page, { theme, locale: 'id' });
      await page.goto('/p/toko-kopi/releases/1.4.2');
      await page.getByRole('button', { name: 'Promosikan ke uat' }).click();
      await page.locator('dialog[open]').waitFor();
      await expectAccessible(page);
      api.releases
        .find((r) => r.version === '1.4.2')
        ?.signOffs.push({
          id: 'a1000000-0000-4000-8000-000000000002',
          stage: 'sit',
          user: 'Dewi Lestari',
          role: 'qa_lead',
          decision: 'reject',
          comment: 'Bug baru.',
          at: new Date(Date.now() + 5000).toISOString(),
        });
      await page.locator('dialog[open]').getByRole('button', { name: 'Promosikan', exact: true }).click();
      await page.locator('dialog[open] .notice').waitFor();
      await expectAccessible(page);
    });

    test('the CI identity form, the new token form and a token shown once', async ({ page, api }) => {
      api.signInAs('rina@tokokopi.example');
      await prefer(page, { theme, locale: 'id' });
      await page.goto('/p/toko-kopi/settings/ci');
      await page.getByRole('button', { name: 'Identitas CI baru' }).first().click();
      await page.getByRole('button', { name: 'Daftarkan identitas' }).click();
      await page.locator('dialog[open] .field--error').first().waitFor();
      await expectAccessible(page);
      await page.goto('/p/toko-kopi/settings/tokens');
      await page.getByRole('button', { name: 'Token baca baru' }).first().click();
      await page.getByRole('dialog', { name: 'Buat token baca' }).getByLabel('Nama').fill('skrip cek');
      await page.getByRole('button', { name: 'Buat token' }).click();
      await page.getByRole('dialog', { name: 'Token baca' }).locator('.copy__value').waitFor();
      await expectAccessible(page);
      await page.getByRole('button', { name: 'Selesai' }).click();
      await page.getByRole('button', { name: 'Cabut skrip cek' }).click();
      await page.locator('dialog[open]').waitFor();
      await expectAccessible(page);
    });

    test('non-admins on the settings pages read a notice', async ({ page, api }) => {
      api.signInAs('dewi@tokokopi.example');
      await prefer(page, { theme, locale: 'id' });
      for (const path of ['ci', 'tokens', 'stages']) {
        await page.goto(`/p/toko-kopi/settings/${path}`);
        await page.locator('.notice').first().waitFor();
        await expectAccessible(page);
      }
    });

    test('agent settings while stopped, and the stop dialog', async ({ page, api }) => {
      api.signInAs('rina@tokokopi.example');
      if (api.agentPolicy)
        Object.assign(api.agentPolicy, { stopped: true, stoppedBy: 'Dewi Lestari', stoppedReason: 'Runaway spend.' });
      await prefer(page, { theme, locale: 'id' });
      await page.goto('/p/toko-kopi/settings/agents');
      await page.locator('.stop-switch--stopped').waitFor();
      await expectAccessible(page);
      await page.goto('/p/toko-kopi/agents');
      await page.locator('.stop-banner').waitFor();
      await expectAccessible(page);
      await page.getByRole('button', { name: 'Pekerjaan baru' }).click();
      await page.locator('dialog[open] form').waitFor();
      await expectAccessible(page);
    });
  });
}
