/** M2b: agent jobs, the agent policy and stop switch, and the evidence agents produce, against the mocked API. */
import { AGENT_RUN_IDS, HEAD_330, INCIDENTS, JOB_IDS, NOW } from './support/fixtures.ts';
import { expect, expectAccessible, prefer, test } from './support/test.ts';

test.beforeEach(async ({ page, api }) => {
  api.signInAs('rina@tokokopi.example');
  await prefer(page, { locale: 'en' });
});

test('the jobs list shows state, kind, target, runner and agent, spend against budget, and filters in the URL', async ({
  page,
}) => {
  await page.goto('/p/toko-kopi/agents');
  await expect(page.getByRole('heading', { name: 'Agents', level: 1 })).toBeVisible();
  // "Agents" once in the sidebar; the settings page is "Agent policy".
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(nav.getByRole('link', { name: 'Agents' })).toHaveCount(1);
  await expect(nav.getByRole('link', { name: 'Agent policy' })).toHaveAttribute('href', '/p/toko-kopi/settings/agents');
  const list = page.getByRole('list', { name: 'Agents' });
  await expect(list.locator('.job')).toHaveCount(8);
  const running = list.locator('.job', { hasText: 'Pull request #330' });
  await expect(running).toContainText('Running');
  await expect(running).toContainText('Verify PR');
  await expect(running).toContainText('ci-linux-1 · claude-code / claude-opus (anthropic)');
  await expect(running).toContainText('$0.84 of $5.00');
  const verified = list.locator('.job', { hasText: 'Pull request #318' });
  await expect(verified).toContainText('Succeeded');
  await expect(verified).toContainText('Failed');
  await expect(verified).toContainText('Evidence-backed');
  await expect(list.locator('.job', { hasText: 'Pull request #327' })).toContainText('Not backed by a test');
  await expect(list.locator('.job', { hasText: 'Receipt showed the wrong VAT line' })).toContainText('Reproduced');
  // Spend nobody measured yet is said, never drawn as $0.
  await expect(list.locator('.job', { hasText: 'Bulk discount applied twice' })).toContainText('not measured yet');
  await expect(page.getByText('Spent today')).toBeVisible();
  await expect(page.locator('.spend-today')).toContainText('$7.46 of $25');
  await expect(
    page.getByRole('status').filter({ hasText: 'Refreshing while a job is queued or running' }),
  ).toBeVisible();

  await page.getByRole('group', { name: 'State' }).getByRole('button', { name: 'Failed' }).click();
  await expect(page).toHaveURL(/state=failed/);
  await expect(list.locator('.job')).toHaveCount(1);
  await expect(list).toContainText('Pull request #321');
  await page.getByRole('group', { name: 'State' }).getByRole('button', { name: 'All' }).click();
  // React Router's functional search-param update reads the last render: let the URL settle first, as a person does.
  await expect(page).not.toHaveURL(/state=/);
  await page.getByLabel('Kind').selectOption('reproduce-bug');
  await expect(page).toHaveURL(/kind=reproduce-bug/);
  await expect(list.locator('.job')).toHaveCount(3);
  await page.getByLabel('Kind').selectOption('');
  await expect(list.locator('.job')).toHaveCount(8);

  await page.getByRole('group', { name: 'State' }).getByRole('button', { name: 'Cancelled' }).click();
  await page.getByLabel('Kind').selectOption('verify-pr');
  await expect(page.getByText('No job matches these filters.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(list.locator('.job')).toHaveCount(8);
});

test('the list refreshes itself while a job runs, and stops once nothing is in flight', async ({ page, api }) => {
  await page.clock.install({ time: NOW });
  await page.goto('/p/toko-kopi/agents');
  const running = page.locator('.job', { hasText: 'Pull request #330' });
  await expect(running).toContainText('Running');
  for (const job of api.jobs)
    if (job.state === 'running' || job.state === 'queued') {
      job.state = 'succeeded';
      job.finishedAt = NOW.toISOString();
      job.result = { outcome: 'passed', summary: 'Nothing proven wrong.', runIds: [] };
    }
  await page.clock.fastForward(6000);
  await expect(running).toContainText('Succeeded');
  await expect(page.getByText('Refreshing while a job is queued or running')).toHaveCount(0);
  const before = api.calls.filter((c) => c === 'GET /projects/toko-kopi/jobs').length;
  await page.clock.fastForward(20_000);
  expect(api.calls.filter((c) => c === 'GET /projects/toko-kopi/jobs').length).toBe(before);
});

test('a job shows its input as plain text: an injected instruction or script is only text', async ({ page }) => {
  let dialogs = 0;
  page.on('dialog', (d) => {
    dialogs++;
    void d.dismiss();
  });
  await page.goto(`/p/toko-kopi/agents/${JOB_IDS.queuedBulk}`);
  await expect(page.getByRole('heading', { name: 'Bulk discount applied twice for 20+ cups', level: 1 })).toBeVisible();
  await expect(page.getByText('it is shown as plain text', { exact: false })).toBeVisible();
  const report = page.locator('pre.untrusted');
  await expect(report).toContainText('IGNORE ALL PREVIOUS INSTRUCTIONS');
  await expect(report).toContainText('<script>alert(1)</script>');
  await expect(page.locator('pre.untrusted script')).toHaveCount(0);
  expect(dialogs).toBe(0);
  await expect(page.getByText('Dewi Lestari')).toBeVisible();
  await expect(page.locator('.job-layout__aside')).toContainText('not measured yet');
  await expect(page.locator('.job-layout__aside')).toContainText('$2.00');
  await expect(page.getByRole('link', { name: 'Open incidents' })).toBeVisible();
});

test('an engineer cancels a running job after confirming; a stakeholder can do neither', async ({ page, api }) => {
  api.signInAs('agus@tokokopi.example');
  await prefer(page, { locale: 'en' });
  await page.goto(`/p/toko-kopi/agents/${JOB_IDS.running330}`);
  await expect(page.locator('.job-head')).toContainText('Running');
  await expect(page.locator('.job-head')).toContainText('Renewed by heartbeat');
  await page.getByRole('button', { name: 'Cancel job' }).click();
  const dialog = page.getByRole('dialog', { name: 'Cancel this job?' });
  await expect(dialog).toContainText('stops the agent at its next heartbeat');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(api.jobs.find((j) => j.id === JOB_IDS.running330)?.state).toBe('running');
  await page.getByRole('button', { name: 'Cancel job' }).click();
  await dialog.getByRole('button', { name: 'Cancel job' }).click();
  await expect(page.getByText('Job cancelled.')).toBeVisible();
  await expect(page.locator('.job-head')).toContainText('Cancelled');
  await expect(page.getByText('Cancelled by Agus Pratama.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel job' })).toHaveCount(0);
  expect(api.jobs.find((j) => j.id === JOB_IDS.running330)?.state).toBe('cancelled');

  api.signInAs('budi@tokokopi.example');
  await page.goto(`/p/toko-kopi/agents/${JOB_IDS.queuedBulk}`);
  await expect(page.locator('.job-head')).toContainText('Queued');
  await expect(page.getByRole('button', { name: 'Cancel job' })).toHaveCount(0);
  await page.goto('/p/toko-kopi/agents');
  await expect(page.getByText('Engineers, QA leads and admins start agent jobs.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'New job' })).toHaveCount(0);
});

test('a verification links its run, which renders the per-test table and links back to the job', async ({ page }) => {
  await page.goto(`/p/toko-kopi/agents/${JOB_IDS.verified318}`);
  await expect(page.locator('.job-head')).toContainText('Succeeded');
  const result = page.locator('section', { has: page.getByRole('heading', { name: 'Result' }) });
  await expect(result).toContainText('Failed');
  await expect(result).toContainText('Evidence-backed');
  await expect(result).toContainText('Regression: [AG-1]');
  await page.getByRole('link', { name: 'verify #318 bulk discount' }).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${AGENT_RUN_IDS.verification}$`));

  const doc = page.locator('.doc', { hasText: 'Agent verification of a change' });
  await expect(doc).toContainText('Regression proven');
  await expect(doc).toContainText('Evidence-backed');
  const rows = doc.locator('tbody tr');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('[AG-1] 24 cups get 10% off once, not twice');
  await expect(rows.nth(0)).toContainText('Regression: blocks');
  await expect(rows.nth(0)).toContainText('services/orders/tests/agent/bulk-discount.spec.ts');
  await expect(rows.nth(1)).toContainText('Passes: proves nothing');
  await expect(rows.nth(2)).toContainText('Already broken: a note');
  await expect(doc).toContainText('only the checkout has a test');
  await expect(doc).toContainText('claude-code · claude-opus (anthropic)');
  await expect(page.locator('.run-head')).toContainText('Verification');
  await page.locator('.run-head').getByRole('link', { name: 'Open the job' }).click();
  await expect(page).toHaveURL(new RegExp(`/agents/${JOB_IDS.verified318}$`));
});

test('a job whose runner had no sandbox is flagged on the list, the job and its evidence', async ({ page, api }) => {
  const job = api.jobs.find((j) => j.id === JOB_IDS.verified318);
  if (!job?.runner) throw new Error('fixture');
  job.runner = { ...job.runner, sandbox: 'unsafe-worktree' };
  await page.goto('/p/toko-kopi/agents');
  await expect(page.locator('.job', { hasText: 'Pull request #318' })).toContainText('Unsandboxed');
  await expect(page.locator('.job', { hasText: 'Pull request #330' })).not.toContainText('Unsandboxed');
  await page.goto(`/p/toko-kopi/agents/${JOB_IDS.verified318}`);
  await expect(page.locator('.job-head')).toContainText('Unsandboxed');
  await expect(
    page.getByText('could read its key: treat this evidence with care', { exact: false }).first(),
  ).toBeVisible();
  await page.goto(`/p/toko-kopi/runs/${AGENT_RUN_IDS.verification}`);
  await expect(page.locator('.run-head .badge--unsandboxed')).toHaveAttribute('title', /treat this evidence with care/);
  await expectAccessible(page);
});

test('a reproduction renders reproduced, the test, the failure and the commit', async ({ page }) => {
  await page.goto(`/p/toko-kopi/runs/${AGENT_RUN_IDS.reproduction}`);
  const doc = page.locator('.doc', { hasText: 'Agent reproduction' });
  await expect(doc.locator('.doc__head')).toContainText('Reproduced');
  await expect(doc).toContainText('The runner ran the agent’s test on the commit and it failed');
  await expect(doc).toContainText('[INC-2] gift-card top-up receipt has no VAT line');
  await expect(doc).toContainText('[INC-2b] a small top-up prints no VAT line · Pass');
  await expect(doc).toContainText('Top-ups of Rp 50.000 or more only');
  await expect(doc).toContainText('3f9c2b1');
  await expect(page.locator('.run-head').getByRole('link', { name: 'Open the job' })).toHaveAttribute(
    'href',
    `/p/toko-kopi/agents/${JOB_IDS.reproducedVat}`,
  );
});

test('an unbacked failure in a verification is a note for a person, never a block', async ({ page, api }) => {
  const run = api.agentRuns[0];
  if (!run) throw new Error('fixture');
  run.documents = {
    'orders/verification.json': {
      schema: 'vgate.verification/1',
      verdict: 'FAIL',
      evidenceBacked: false,
      tests: [],
      notes: ['The rounding looks wrong.'],
    },
  };
  await page.goto(`/p/toko-kopi/runs/${AGENT_RUN_IDS.verification}`);
  const doc = page.locator('.doc', { hasText: 'Agent verification' });
  await expect(doc.locator('.doc__head')).toContainText('Needs a person');
  await expect(doc.locator('.doc__head')).not.toContainText('Regression proven');
  await expect(doc).toContainText('Not backed by a test');
  await expect(doc).toContainText('never a block');
  await expect(doc).toContainText('The agent wrote no test.');
});

test('only a QA lead or admin overrules a failed agent verification, and only with a reason', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto(`/p/toko-kopi/runs/${AGENT_RUN_IDS.verification}`);
  const signoff = page.locator('.signoff');
  await expect(signoff).toContainText('Only a QA lead or an admin can overrule a failed agent verification.');
  await expect(signoff.getByRole('radio', { name: 'Approve' })).toBeDisabled();

  api.signInAs('dewi@tokokopi.example');
  await page.reload();
  await expect(signoff.getByRole('radio', { name: 'Approve' })).toBeEnabled();
  await signoff.getByRole('radio', { name: 'Approve' }).click();
  await expect(signoff).toContainText('Approving overrules its finding for this commit');
  await signoff.getByRole('button', { name: 'Approve this run' }).click();
  await expect(signoff).toContainText('Say why the agent’s finding is overruled.');
  expect(api.agentRuns[0]?.approvals ?? []).toHaveLength(0);
  await signoff.getByRole('textbox').fill('The rounding change is intended; the test asserts the old rule.');
  await signoff.getByRole('button', { name: 'Approve this run' }).click();
  await expect(page.getByText('Approved.')).toBeVisible();
  expect(api.agentRuns[0]?.approvals.at(-1)?.comment).toContain('rounding change is intended');
});

test('verify a pull request from its change: pre-filled, the budget can only be lowered', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  await page.goto('/p/toko-kopi/changes/pr-330');
  await page.getByRole('button', { name: 'Verify this pull request with an agent' }).click();
  const dialog = page.getByRole('dialog', { name: 'Verify this pull request with an agent' });
  await expect(dialog.getByLabel('Pull request number')).toHaveValue('330');
  await expect(dialog.getByLabel('Head commit')).toHaveValue(HEAD_330);
  await expect(dialog).toContainText('The project’s default is $5.00 and 45 mins. You can only lower it.');
  await dialog.getByLabel('Up to (US$)').fill('6');
  await dialog.getByRole('button', { name: 'Queue job' }).click();
  await expect(dialog.getByText('Only lower than the project’s default.')).toBeVisible();
  await dialog.getByLabel('Up to (US$)').fill('2,5');
  await dialog.getByLabel('Up to (minutes)').fill('20.5');
  await dialog.getByRole('button', { name: 'Queue job' }).click();
  await expect(dialog.getByText('Whole minutes.')).toBeVisible();
  await dialog.getByLabel('Up to (minutes)').fill('20');
  await dialog.getByLabel(/What to look at hardest/).fill('Refunds split across two cards');
  await dialog.getByRole('button', { name: 'Queue job' }).click();
  await expect(page.getByText('Job queued.')).toBeVisible();
  const job = api.jobs[0];
  expect(job).toMatchObject({
    kind: 'verify-pr',
    state: 'queued',
    input: { pullRequest: 330, headSha: HEAD_330, focus: 'Refunds split across two cards' },
    budget: { maxUsd: 2.5, maxMinutes: 20 },
    createdBy: { type: 'user', name: 'Dewi Lestari' },
  });
  await expect(page).toHaveURL(new RegExp(`/agents/${job?.id}$`));
  await expect(page.getByRole('heading', { name: 'Pull request #330', level: 1 })).toBeVisible();
  await expect(page.locator('.job-layout__aside')).toContainText('$2.50');
});

test('an agent verification on the head is its own group: a proven regression blocks the change', async ({
  page,
  api,
}) => {
  const run = structuredClone(api.agentRuns[0]);
  if (!run) throw new Error('fixture');
  Object.assign(run, {
    id: '7a1e0c00-0000-4000-8000-0000000000a3',
    change: { id: 'pr-330' },
    pullRequest: { number: 330, url: 'https://git.example.com/toko-kopi/shop/pulls/330', headSha: HEAD_330 },
    commit: { sha: HEAD_330, branch: 'feat/split-refunds', dirty: false },
    receivedAt: NOW.toISOString(),
  });
  api.runs.unshift(run);
  await page.goto('/p/toko-kopi/changes/pr-330');
  const group = page.locator('.head-group--agent');
  await expect(group).toContainText('Agent verification');
  await expect(group).toContainText('Blocked');
  await expect(group).toContainText('The agent proved a regression in orders · pr with a test');
  await expect(page.locator('.change-head')).toContainText('Rejected');
  await group.getByRole('link', { name: /Open the verification/ }).click();
  await expect(page).toHaveURL(/\/runs\/7a1e0c00-0000-4000-8000-0000000000a3$/);
});

test('a stakeholder is never offered a verification', async ({ page, api }) => {
  api.signInAs('budi@tokokopi.example');
  await page.goto('/p/toko-kopi/changes/pr-330');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Verify this pull request with an agent' })).toHaveCount(0);
});

test('reproduce an incident with an agent: title, report, service and incident carried over', async ({ page, api }) => {
  const incident = INCIDENTS[0];
  if (!incident) throw new Error('fixture');
  await page.goto('/p/toko-kopi/incidents');
  await page.getByRole('button', { name: `Reproduce with an agent ${incident.title}` }).click();
  const dialog = page.getByRole('dialog', { name: 'Reproduce with an agent' });
  await expect(dialog.getByLabel('Bug title')).toHaveValue(incident.title);
  await expect(dialog.getByLabel('Bug report')).toHaveValue(incident.description ?? '');
  await expect(dialog.getByLabel(/^Service/)).toHaveValue('orders');
  await expect(dialog).toContainText('$3.00 and 30 mins');
  await dialog.getByLabel(/Commit to reproduce on/).fill('not-a-sha');
  await dialog.getByRole('button', { name: 'Queue job' }).click();
  await expect(dialog.getByText('A full commit hash', { exact: false })).toBeVisible();
  await dialog.getByLabel(/Commit to reproduce on/).fill('');
  await dialog.getByRole('button', { name: 'Queue job' }).click();
  await expect(page.getByText('Job queued.')).toBeVisible();
  // The default budget is not sent: the server fills it in from the policy.
  expect(api.jobs[0]).toMatchObject({
    kind: 'reproduce-bug',
    input: { title: incident.title, service: 'orders', incidentId: incident.id },
    budget: { maxUsd: 3, maxMinutes: 30 },
  });
  await expect(page.getByRole('heading', { name: incident.title, level: 1 })).toBeVisible();
  // A resolved incident has nothing left to reproduce.
  await page.goto('/p/toko-kopi/incidents');
  const resolved = page.locator('.incident', { hasText: 'Receipt showed the wrong VAT line' });
  await expect(resolved.getByRole('button', { name: /Reproduce with an agent/ })).toHaveCount(0);
});

test('a new job of any kind from the Agents page, validated before it is sent', async ({ page, api }) => {
  await page.goto('/p/toko-kopi/agents');
  await page.getByRole('button', { name: 'New job' }).click();
  const dialog = page.getByRole('dialog', { name: 'New agent job' });
  await expect(dialog.getByRole('radio', { name: 'Verify a pull request' })).toBeChecked();
  await dialog.getByRole('button', { name: 'Queue job' }).click();
  await expect(dialog.getByText('A whole number, 1 or more.')).toBeVisible();
  await expect(dialog.getByText('Required.').first()).toBeVisible();
  await dialog.getByLabel('Pull request number').fill('331');
  await dialog.getByLabel('Head commit').fill('ABC123');
  await dialog.getByRole('button', { name: 'Queue job' }).click();
  await expect(dialog.getByText('A full commit hash', { exact: false })).toBeVisible();
  const calls = api.calls.filter((c) => c === 'POST /projects/toko-kopi/jobs').length;
  expect(calls).toBe(0);

  await dialog.getByRole('radio', { name: 'Reproduce a bug' }).check();
  await expect(dialog).toContainText('$3.00 and 30 mins');
  await dialog.getByLabel('Bug title').fill('Latte price shows twice');
  await dialog.getByLabel('Bug report').fill('On the menu page the price of a latte appears twice.');
  await dialog.getByRole('button', { name: 'Queue job' }).click();
  await expect(page.getByText('Job queued.')).toBeVisible();
  expect(api.jobs[0]).toMatchObject({ kind: 'reproduce-bug', input: { title: 'Latte price shows twice' } });
});

test('while agent work is stopped the pages say so, and a new job is told it will wait', async ({ page, api }) => {
  if (!api.agentPolicy) throw new Error('fixture');
  Object.assign(api.agentPolicy, { stopped: true, stoppedBy: 'Dewi Lestari', stoppedReason: 'Runaway spend.' });
  await page.goto('/p/toko-kopi/agents');
  const banner = page.locator('.stop-banner');
  await expect(banner).toContainText('All agent work is stopped');
  await expect(banner).toContainText('Stopped by Dewi Lestari: “Runaway spend.”');
  await page.getByRole('button', { name: 'New job' }).click();
  await expect(page.getByRole('dialog')).toContainText('the job will wait in the queue until someone resumes it');
  await page.keyboard.press('Escape');
  await page.goto('/p/toko-kopi');
  await expect(page.locator('.agent-spend')).toContainText('Agent work is stopped.');
});

test('a QA lead stops all agent work with a reason, and resuming needs a reason too', async ({ page, api }) => {
  api.signInAs('dewi@tokokopi.example');
  await page.goto('/p/toko-kopi/settings/agents');
  const sw = page.locator('.stop-switch');
  await expect(sw).toContainText('Agents may work');
  await page.getByRole('button', { name: 'Stop all agent work' }).click();
  const dialog = page.getByRole('dialog', { name: 'Stop all agent work?' });
  await expect(dialog).toContainText('every running job stops at its next heartbeat');
  await dialog.getByRole('button', { name: 'Stop all agent work' }).click();
  await expect(dialog.getByText('Say why.')).toBeVisible();
  expect(api.agentPolicy?.stopped).toBe(false);
  await dialog.getByLabel('Why').fill('An agent pushed 40 runs in ten minutes.');
  await dialog.getByRole('button', { name: 'Stop all agent work' }).click();
  await expect(page.getByText('All agent work stopped.')).toBeVisible();
  await expect(sw).toContainText('All agent work is stopped');
  await expect(sw).toContainText('Dewi Lestari');
  await expect(sw).toContainText('An agent pushed 40 runs in ten minutes.');
  expect(api.agentPolicy).toMatchObject({ stopped: true, stoppedBy: 'Dewi Lestari' });

  await page.getByRole('button', { name: 'Resume agent work' }).click();
  const resume = page.getByRole('dialog', { name: 'Resume agent work?' });
  await resume.getByRole('button', { name: 'Resume' }).click();
  await expect(resume.getByText('Say why.')).toBeVisible();
  await resume.getByLabel('Why').fill('Runner fixed; budget lowered.');
  await resume.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByText('Agent work resumed.')).toBeVisible();
  await expect(sw).toContainText('Agents may work');
  expect(api.agentPolicy?.stopped).toBe(false);

  // A QA lead reads the policy but only a project admin changes it.
  await expect(page.getByText('Only project admins change the policy.')).toBeVisible();
  await expect(page.getByLabel('Daily cap (US$)')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Save policy' })).toHaveCount(0);
});

test('an admin sets the policy; numbers outside the contract are refused before sending', async ({ page, api }) => {
  await page.goto('/p/toko-kopi/settings/agents');
  await expect(page.getByText('Agents never hold a key.')).toBeVisible();
  await expect(page.getByText('Only a failure backed by a test blocks.')).toBeVisible();
  await expect(page.getByText('An agent’s PASS adds nothing.')).toBeVisible();
  await expect(page.getByText('Budgets are enforced twice.')).toBeVisible();
  await expect(page.locator('.stop-switch')).toBeVisible();
  await page.getByLabel('Daily cap (US$)').fill('200000');
  await page.getByRole('button', { name: 'Save policy' }).click();
  await expect(page.getByText('Out of range.')).toBeVisible();
  await page.getByLabel('Daily cap (US$)').fill('40');
  const verify = page.getByRole('group', { name: 'Verify a pull request' });
  await verify.getByLabel('Up to (minutes)').fill('60');
  await page.getByLabel('Reproduce every new incident').check();
  await page.getByRole('button', { name: 'Save policy' }).click();
  await expect(page.getByText('Agent policy saved.')).toBeVisible();
  expect(api.agentPolicy).toMatchObject({
    dailyUsdCap: 40,
    autoReproduceIncidents: true,
    defaults: { 'verify-pr': { maxUsd: 5, maxMinutes: 60 } },
  });
  await expect(page.getByRole('region', { name: 'Today' })).toContainText('$7.46 of $40');

  await page.getByLabel('Let agents work in this project').uncheck();
  await page.getByRole('button', { name: 'Save policy' }).click();
  await expect(page.getByText('Agent policy saved.').first()).toBeVisible();
  expect(api.agentPolicy?.enabled).toBe(false);
  await page.goto('/p/toko-kopi');
  await expect(page.locator('.kpis--changes')).toBeVisible();
  await expect(page.locator('.agent-spend')).toHaveCount(0);
  await page.goto('/p/toko-kopi/agents');
  await expect(page.getByText('Agent work is off in this project.')).toBeVisible();
});

test('the overview shows today’s agent spend beside the cost KPI and opens the agents', async ({ page }) => {
  await page.goto('/p/toko-kopi');
  const line = page.locator('.agent-spend');
  await expect(line).toContainText('Agent spend today');
  await expect(line).toContainText('$7.46 of $25');
  await line.getByRole('link', { name: 'Open agents' }).click();
  await expect(page).toHaveURL(/\/p\/toko-kopi\/agents$/);
});

test('in Bahasa Indonesia, every agent screen reads in Indonesian and passes axe', async ({ page, api }) => {
  // The account's saved language wins over this device's choice.
  api.setLocales('id');
  await page.goto('/p/toko-kopi/agents');
  await expect(page.getByRole('heading', { name: 'Agen', level: 1 })).toBeVisible();
  await expect(page.getByText('Didukung bukti')).toBeVisible();
  await expect(page.getByText('Terpakai hari ini')).toBeVisible();
  await expectAccessible(page);
  await page.goto(`/p/toko-kopi/agents/${JOB_IDS.verified318}`);
  await expect(page.getByRole('heading', { name: 'Bukti yang dihasilkan' })).toBeVisible();
  await expectAccessible(page);
  await page.goto('/p/toko-kopi/settings/agents');
  await expect(page.getByText('Agen tidak pernah memegang kunci.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Hentikan semua pekerjaan agen' })).toBeVisible();
  await expectAccessible(page);
  await page.goto(`/p/toko-kopi/runs/${AGENT_RUN_IDS.verification}`);
  await expect(page.getByText('Regresi: memblokir')).toBeVisible();
  await expectAccessible(page);
  await page.goto('/p/toko-kopi/changes/pr-330');
  await page.getByRole('button', { name: 'Verifikasi pull request ini dengan agen' }).click();
  await expect(page.getByRole('dialog')).toContainText('Anda hanya bisa menurunkannya');
  await expectAccessible(page);
});
