/**
 * The authorisation matrix, table-driven: every endpoint against every kind of caller. A non-member gets 404 for a
 * project's resources (existence does not leak); a member without the permission gets 403.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import {
  artifact,
  assertStatus,
  Client,
  doc,
  enableAgents,
  enrollRunner,
  manifest,
  PNG,
  push,
  sha256,
  world,
  type Reply,
  type World,
} from './helpers.ts';

type Caller = 'anonymous' | 'outsider' | 'instanceAdmin' | 'stakeholder' | 'engineer' | 'qa_lead' | 'admin';
const CALLERS: Caller[] = ['anonymous', 'outsider', 'instanceAdmin', 'stakeholder', 'engineer', 'qa_lead', 'admin'];

describe('authorisation matrix', () => {
  let w: World;
  const clients = {} as Record<Caller, Client>;
  let runId = '';
  let fileSha = '';
  let revokedRunnerId = '';
  let targetUserId = '';
  let jobId = '';
  const reproduce = { kind: 'reproduce-bug', input: { title: 'Bug', report: 'It breaks on the second coupon.' } };
  /** A fresh queued job (for rows that change one). */
  const newJob = async () => (await w.admin.post('/projects/shop/jobs', reproduce)).body.id as string;

  before(async () => {
    w = await world({ VGATE_SECRET_KEY: Buffer.alloc(32, 7).toString('base64') });
    clients.anonymous = new Client(w.server.url);
    clients.outsider = (await w.person(null)).client;
    clients.instanceAdmin = (await w.person(null, { instanceAdmin: true })).client;
    for (const role of ['stakeholder', 'engineer', 'qa_lead', 'admin'] as const)
      clients[role] = (await w.person(role)).client;
    targetUserId = (await w.person('engineer')).id;
    const runner = await enrollRunner(w);
    const png = artifact('ui/home.png', PNG, 'image/png');
    const pushed = await push(w, runner, [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'pass' }), png], {
      change: { id: 'pr-1' },
    });
    runId = pushed.runId;
    fileSha = sha256(PNG);
    const other = await enrollRunner(w, w.slug, 'old-runner');
    revokedRunnerId = other.runnerId;
    assertStatus(await w.admin.del(`/projects/shop/runners/${revokedRunnerId}`), 204);
    await enableAgents(w);
    jobId = await newJob();
  });
  after(() => w.server.stop());

  const manualManifest = () =>
    manifest('shop', [], { kind: 'manual', outcome: 'passed', verdict: 'passed', title: 'manual checkout check' });

  /** [name, request, expected status per caller] */
  const rows: [string, (c: Client) => Promise<Reply>, Record<Caller, number>][] = [
    [
      'GET /projects/{slug}',
      (c) => c.get('/projects/shop'),
      { anonymous: 401, outsider: 404, instanceAdmin: 200, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'PATCH /projects/{slug}',
      (c) => c.patch('/projects/shop', { name: 'Example Shop' }),
      { anonymous: 401, outsider: 404, instanceAdmin: 200, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 200 },
    ],
    [
      'GET /projects/{slug}/members',
      (c) => c.get('/projects/shop/members'),
      { anonymous: 401, outsider: 404, instanceAdmin: 200, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'PUT /projects/{slug}/members/{userId}',
      (c) => c.put(`/projects/shop/members/${targetUserId}`, { role: 'engineer' }),
      { anonymous: 401, outsider: 404, instanceAdmin: 200, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 200 },
    ],
    [
      'POST /projects/{slug}/enrollment-tokens',
      (c) => c.post('/projects/shop/enrollment-tokens', {}),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 403, qa_lead: 201, admin: 201 },
    ],
    [
      'GET /projects/{slug}/runners',
      (c) => c.get('/projects/shop/runners'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'DELETE /projects/{slug}/runners/{runnerId}',
      (c) => c.del(`/projects/shop/runners/${revokedRunnerId}`),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 403, qa_lead: 204, admin: 204 },
    ],
    [
      'POST /projects/{slug}/manual-bundles',
      (c) => c.post('/projects/shop/manual-bundles', manualManifest()),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 201, qa_lead: 201, admin: 201 },
    ],
    [
      'GET /projects/{slug}/facets',
      (c) => c.get('/projects/shop/facets'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'GET /projects/{slug}/runs',
      (c) => c.get('/projects/shop/runs'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'GET /runs/{runId}',
      (c) => c.get(`/runs/${runId}`),
      { anonymous: 401, outsider: 404, instanceAdmin: 404, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'GET /runs/{runId}/files/{sha256}',
      (c) => c.get(`/runs/${runId}/files/${fileSha}`),
      { anonymous: 401, outsider: 404, instanceAdmin: 404, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'POST /runs/{runId}/approvals',
      (c) => c.post(`/runs/${runId}/approvals`, { decision: 'approve' }),
      { anonymous: 401, outsider: 404, instanceAdmin: 404, stakeholder: 201, engineer: 403, qa_lead: 201, admin: 201 },
    ],
    [
      'GET /projects/{slug}/notifications',
      (c) => c.get('/projects/shop/notifications'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 403, qa_lead: 200, admin: 200 },
    ],
    [
      'POST /projects/{slug}/notifications',
      (c) =>
        c.post('/projects/shop/notifications', { channel: 'email', target: 'qa@example.test', events: ['run.failed'] }),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 201 },
    ],
    [
      'DELETE /projects/{slug}/notifications/{ruleId}',
      async (c) => {
        const rule = await w.admin.post('/projects/shop/notifications', {
          channel: 'email',
          target: 'qa@example.test',
          events: ['run.failed'],
        });
        return c.del(`/projects/shop/notifications/${rule.body.id}`);
      },
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 204 },
    ],
    [
      'GET /projects/{slug}/audit',
      (c) => c.get('/projects/shop/audit'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 403, qa_lead: 200, admin: 200 },
    ],
    [
      'GET /projects/{slug}/stats',
      (c) => c.get('/projects/shop/stats'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'GET /projects/{slug}/changes',
      (c) => c.get('/projects/shop/changes'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'GET /projects/{slug}/changes/{changeId}',
      (c) => c.get('/projects/shop/changes/pr-1'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'GET /projects/{slug}/kpis',
      (c) => c.get('/projects/shop/kpis'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'GET /projects/{slug}/incidents',
      (c) => c.get('/projects/shop/incidents'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'POST /projects/{slug}/incidents',
      (c) =>
        c.post('/projects/shop/incidents', { title: 'Bug', severity: 'low', detectedAt: '2026-11-20T08:00:00.000Z' }),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 201, qa_lead: 201, admin: 201 },
    ],
    [
      'PATCH /projects/{slug}/incidents/{incidentId}',
      async (c) => {
        const incident = await w.admin.post('/projects/shop/incidents', {
          title: 'Bug',
          severity: 'low',
          detectedAt: '2026-11-20T08:00:00.000Z',
        });
        return c.patch(`/projects/shop/incidents/${incident.body.id}`, { status: 'resolved' });
      },
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'GET /projects/{slug}/integrations/github',
      (c) => c.get('/projects/shop/integrations/github'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 403, qa_lead: 200, admin: 200 },
    ],
    [
      'PUT /projects/{slug}/integrations/github',
      (c) =>
        c.put('/projects/shop/integrations/github', { repo: 'acme/shop', token: 'github_pat_examplefinegrainedtoken' }),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 200 },
    ],
    [
      'DELETE /projects/{slug}/integrations/github',
      async (c) => {
        await w.admin.put('/projects/shop/integrations/github', {
          repo: 'acme/shop',
          token: 'github_pat_examplefinegrainedtoken',
        });
        return c.del('/projects/shop/integrations/github');
      },
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 204 },
    ],
    [
      'GET /projects/{slug}/jobs',
      (c) => c.get('/projects/shop/jobs'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'POST /projects/{slug}/jobs',
      (c) => c.post('/projects/shop/jobs', reproduce),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 201, qa_lead: 201, admin: 201 },
    ],
    [
      'GET /jobs/{jobId}',
      (c) => c.get(`/jobs/${jobId}`),
      { anonymous: 401, outsider: 404, instanceAdmin: 404, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'POST /jobs/{jobId}/cancel',
      async (c) => c.post(`/jobs/${await newJob()}/cancel`),
      { anonymous: 401, outsider: 404, instanceAdmin: 404, stakeholder: 403, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'GET /projects/{slug}/agent-policy',
      (c) => c.get('/projects/shop/agent-policy'),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 200, engineer: 200, qa_lead: 200, admin: 200 },
    ],
    [
      'PUT /projects/{slug}/agent-policy',
      (c) =>
        c.put('/projects/shop/agent-policy', {
          enabled: true,
          dailyUsdCap: 50,
          defaults: { 'verify-pr': { maxUsd: 5, maxMinutes: 30 }, 'reproduce-bug': { maxUsd: 5, maxMinutes: 30 } },
        }),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 200 },
    ],
    [
      'POST /projects/{slug}/agent-stop',
      (c) => c.post('/projects/shop/agent-stop', { stopped: false, reason: 'checking the matrix' }),
      { anonymous: 401, outsider: 404, instanceAdmin: 403, stakeholder: 403, engineer: 403, qa_lead: 200, admin: 200 },
    ],
    [
      'POST /runners/jobs/claim (a session is not a runner)',
      (c) =>
        c.post('/runners/jobs/claim', {
          kinds: ['verify-pr'],
          agent: { harness: 'x', family: 'y', sandbox: 'docker' },
        }),
      { anonymous: 401, outsider: 401, instanceAdmin: 401, stakeholder: 401, engineer: 401, qa_lead: 401, admin: 401 },
    ],
    [
      'POST /runners/jobs/{jobId}/heartbeat (a session is not a runner)',
      (c) => c.post(`/runners/jobs/${jobId}/heartbeat`, {}),
      { anonymous: 401, outsider: 401, instanceAdmin: 401, stakeholder: 401, engineer: 401, qa_lead: 401, admin: 401 },
    ],
    [
      'POST /runners/jobs/{jobId}/finish (a session is not a runner)',
      (c) =>
        c.post(`/runners/jobs/${jobId}/finish`, { state: 'failed', outcome: 'neutral', summary: '', bundleIds: [] }),
      { anonymous: 401, outsider: 401, instanceAdmin: 401, stakeholder: 401, engineer: 401, qa_lead: 401, admin: 401 },
    ],
    [
      'POST /users/{userId}/password',
      (c) => c.post(`/users/${targetUserId}/password`, { password: 'a temporary password' }),
      { anonymous: 401, outsider: 403, instanceAdmin: 200, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 403 },
    ],
    [
      'GET /audit/verify',
      (c) => c.get('/audit/verify'),
      { anonymous: 401, outsider: 403, instanceAdmin: 200, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 403 },
    ],
    [
      'POST /projects',
      (c) => c.post('/projects', { slug: `p-${randomUUID().slice(0, 8)}`, name: 'Another' }),
      { anonymous: 401, outsider: 403, instanceAdmin: 201, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 403 },
    ],
    [
      'GET /users',
      (c) => c.get('/users'),
      { anonymous: 401, outsider: 403, instanceAdmin: 200, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 403 },
    ],
    [
      'POST /users',
      (c) => c.post('/users', { email: `u-${randomUUID().slice(0, 8)}@example.test`, name: 'New' }),
      { anonymous: 401, outsider: 403, instanceAdmin: 201, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 403 },
    ],
    [
      'PATCH /users/{userId}',
      (c) => c.patch(`/users/${targetUserId}`, { name: 'Renamed Person' }),
      { anonymous: 401, outsider: 403, instanceAdmin: 200, stakeholder: 403, engineer: 403, qa_lead: 403, admin: 403 },
    ],
  ];

  for (const [name, request, expected] of rows) {
    test(name, async () => {
      for (const caller of CALLERS) {
        const reply = await request(clients[caller]);
        assert.equal(
          reply.status,
          expected[caller],
          `${name} as ${caller}: expected ${expected[caller]}, got ${reply.status} ${reply.text.slice(0, 200)}`,
        );
        if (reply.status >= 400) {
          assert.equal(typeof reply.body.error, 'string', `${name} as ${caller}: Error schema`);
          assert.equal(typeof reply.body.message, 'string');
        }
      }
    });
  }

  test('a project that does not exist and one the caller is not in look the same', async () => {
    const missing = await clients.outsider.get('/projects/no-such-project');
    const hidden = await clients.outsider.get('/projects/shop');
    assert.equal(missing.status, 404);
    assert.equal(hidden.status, 404);
    assert.deepEqual(missing.body, hidden.body);
    const missingRun = await clients.outsider.get(`/runs/${randomUUID()}`);
    const hiddenRun = await clients.outsider.get(`/runs/${runId}`);
    assert.equal(missingRun.status, 404);
    assert.equal(hiddenRun.status, 404);
    assert.deepEqual(missingRun.body, hiddenRun.body);
  });

  test('project lists: members see theirs, an instance admin sees all with myRole null', async () => {
    const outsider = await clients.outsider.get('/projects');
    assert.deepEqual(outsider.body.items, []);
    const engineer = await clients.engineer.get('/projects');
    assert.equal(engineer.body.items.length, 1);
    assert.equal(engineer.body.items[0].myRole, 'engineer');
    const iadmin = await clients.instanceAdmin.get('/projects');
    const shop = iadmin.body.items.find((p: { slug: string }) => p.slug === 'shop');
    assert.equal(shop.myRole, null);
  });

  test('the last project admin cannot be demoted or removed', async () => {
    const p = await w.admin.post('/projects', { slug: 'solo', name: 'Solo' });
    assertStatus(p, 201);
    assertStatus(await w.admin.put(`/projects/solo/members/${w.adminId}`, { role: 'engineer' }), 409);
    assertStatus(await w.admin.del(`/projects/solo/members/${w.adminId}`), 409);
    assertStatus(await w.admin.put(`/projects/solo/members/${randomUUID()}`, { role: 'engineer' }), 404);
    assertStatus(await w.admin.put(`/projects/solo/members/${targetUserId}`, { role: 'owner' }), 400);
    assertStatus(await w.admin.put(`/projects/solo/members/${targetUserId}`, { role: 'admin' }), 200);
    assertStatus(await w.admin.put(`/projects/solo/members/${w.adminId}`, { role: 'engineer' }), 200);
    assertStatus(await w.admin.del(`/projects/solo/members/${targetUserId}`), 409);
  });
});
