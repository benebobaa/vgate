/** Sign-off as a GitHub check: the commit status vgate/sign-off, the token encrypted at rest and never shown. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { describeCommit, describeDecision, plainDescription, type DecisionGroup } from '../src/github.ts';
import { createNotifier } from '../src/notify.ts';
import { createSecretBox, parseSecretKey } from '../src/secrets.ts';
import {
  artifact,
  assertStatus,
  claimedVerifyJob,
  enableAgents,
  enrollRunner,
  PNG,
  push,
  verificationDoc,
  verificationManifest,
  world,
  type Runner,
  type World,
} from './helpers.ts';

const SHA = 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00';
const TOKEN = 'github_pat_11ABCDEFG0123456789_examplefinegrainedtokenvalue';

interface Received {
  path: string;
  headers: Headers;
  body: Record<string, unknown>;
}

describe('secrets at rest', () => {
  test('AES-256-GCM round trip, bound to its project, tamper-evident, rotatable', () => {
    const key = randomBytes(32);
    const box = createSecretBox(key);
    const stored = box.encrypt(TOKEN, 'project-a');
    assert.ok(!stored.includes(TOKEN));
    assert.match(stored, /^v1:[0-9a-f]{8}:/);
    assert.equal(box.decrypt(stored, 'project-a'), TOKEN);
    assert.notEqual(box.encrypt(TOKEN, 'project-a'), stored, 'a fresh IV each time');
    assert.throws(() => box.decrypt(stored, 'project-b'), /another project/);
    const parts = stored.split(':');
    parts[3] = Buffer.from('x'.repeat(10)).toString('base64url');
    assert.throws(() => box.decrypt(parts.join(':'), 'project-a'));
    // A truncated authentication tag (GCM would accept down to 4 bytes) is refused: tags are 16 bytes, always.
    const short = stored.split(':');
    short[4] = Buffer.from(short[4], 'base64url').subarray(0, 4).toString('base64url');
    assert.throws(() => box.decrypt(short.join(':'), 'project-a'), /does not decrypt/);
    // Rotation: the new key encrypts; the previous one still decrypts what it wrote.
    const next = createSecretBox(randomBytes(32), [key]);
    assert.equal(next.decrypt(stored, 'project-a'), TOKEN);
    assert.throws(() => createSecretBox(randomBytes(32)).decrypt(stored, 'project-a'), /does not have/);
    assert.equal(parseSecretKey(key.toString('hex')).equals(key), true);
    assert.equal(parseSecretKey(key.toString('base64')).equals(key), true);
    assert.equal(parseSecretKey(key.toString('base64url')).equals(key), true);
    assert.throws(() => parseSecretKey('too short'), /32 bytes/);
  });

  test("the words for a decision and a commit (the state is the shared rule's: decisions.test.ts)", () => {
    assert.equal(describeDecision('passed', 'none', null, 'MERGE all green'), 'Passed: MERGE all green');
    assert.equal(describeDecision('attention', 'none', null, 'x'), 'Waiting for sign-off in vgate');
    assert.equal(describeDecision('neutral', 'none', null, 'x'), 'Waiting for sign-off in vgate');
    assert.equal(describeDecision('attention', 'approved', 'Sari', 'x'), 'Approved in vgate by Sari');
    assert.equal(describeDecision('attention', 'rejected', 'Sari', 'x'), 'Rejected in vgate by Sari');
    assert.equal(describeDecision('failed', 'approved', 'Sari', 'tests'), 'Blocked: tests');
    const g = (over: Partial<DecisionGroup>): DecisionGroup => ({
      lastId: 'run-1',
      kind: 'decision',
      service: '',
      stage: 'pr',
      state: 'success',
      held: false,
      missing: false,
      outcome: 'passed',
      approval: 'none',
      summary: 'ok',
      signer: null,
      rejectedBy: null,
      commitState: 'success',
      ...over,
    });
    assert.equal(describeCommit([]), null);
    assert.deepEqual(
      describeCommit([
        g({ service: 'payments', commitState: 'pending' }),
        g({ lastId: null, service: 'orders', state: 'pending', missing: true, commitState: 'pending' }),
      ]),
      { state: 'pending', description: 'Waiting for orders · pr on this commit', runId: 'run-1' },
    );
    assert.deepEqual(describeCommit([g({})]), { state: 'success', description: 'Passed: ok', runId: 'run-1' });
    assert.deepEqual(
      describeCommit([g({ state: 'failure', held: true, rejectedBy: 'Sari', commitState: 'failure' })]),
      { state: 'failure', description: 'Rejected in vgate by Sari; sign off the new run', runId: 'run-1' },
    );
    const groups = [
      g({ lastId: 'p', service: 'payments', commitState: 'failure' }),
      g({
        lastId: 'o',
        service: 'orders',
        stage: 'merge',
        state: 'failure',
        outcome: 'failed',
        summary: 'tests',
        commitState: 'failure',
      }),
      g({ lastId: 'x', service: 'orders', state: 'failure', outcome: 'failed', commitState: 'failure' }),
    ];
    assert.deepEqual(describeCommit(groups), {
      state: 'failure',
      description: 'orders · merge (+1 more): Blocked: tests',
      runId: 'o',
    });
    assert.deepEqual(describeCommit([g({ lastId: 'a' }), g({ lastId: 'b', service: 'orders' })]), {
      state: 'success',
      description: 'All 2 decisions passed or approved in vgate',
      runId: 'a',
    });
    const long = plainDescription(`line\none\u0007 ${'x'.repeat(300)}`);
    assert.ok(long.length <= 140);
    assert.ok(!/[\u0000-\u001f]/.test(long));
    // Cut in code points: an emoji is never split into a lone surrogate.
    const emoji = plainDescription('😀'.repeat(200));
    assert.equal(Array.from(emoji).length, 140);
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(emoji));
  });
});

describe('the GitHub integration', () => {
  let w: World;
  let runner: Runner;
  let github: ReturnType<typeof Bun.serve>;
  const received: Received[] = [];
  let answers: { status: number; body: unknown }[] = [];
  const output: string[] = [];
  let restore: () => void;

  before(async () => {
    github = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        received.push({
          path: new URL(request.url).pathname,
          headers: request.headers,
          body: (await request.json()) as Record<string, unknown>,
        });
        const answer = answers.shift() ?? { status: 201, body: { id: 1, state: 'ok' } };
        return Response.json(answer.body, { status: answer.status });
      },
    });
    w = await world({
      VGATE_SECRET_KEY: randomBytes(32).toString('base64'),
      VGATE_GITHUB_API_URL: `http://127.0.0.1:${github.port}`,
    });
    runner = await enrollRunner(w);
    // Everything the server writes, to prove the token never appears in a log line.
    const out = process.stdout.write.bind(process.stdout);
    const err = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => (
      output.push(String(chunk)),
      true
    )) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => (
      output.push(String(chunk)),
      true
    )) as typeof process.stderr.write;
    restore = () => {
      process.stdout.write = out;
      process.stderr.write = err;
    };
  });
  after(async () => {
    restore();
    github.stop(true);
    await w.server.stop();
  });

  let headCounter = 0;
  /** A fresh, full-length pull-request head commit. */
  const newHead = () => (++headCounter).toString(16).padStart(8, '0').repeat(5);
  const MERGE_REF = 'deadbeef'.repeat(5);

  /** A decision run on pull request 42 whose head is `head`; CI checked out a merge ref (commit.sha). */
  const decision = (outcome: 'passed' | 'attention' | 'failed', head: string, extra: Record<string, unknown> = {}) =>
    push(w, runner, [], {
      kind: 'decision',
      outcome,
      verdict: { passed: 'merge', attention: 'needs-approval', failed: 'blocked' }[outcome],
      summary: `DECISION ${outcome}`,
      pullRequest: { number: 42, url: 'https://github.com/acme/shop/pull/42', headSha: head },
      commit: { sha: MERGE_REF, branch: 'feature/checkout', dirty: false },
      change: { id: 'pr-42' },
      ...extra,
    });

  const deliver = () => w.server.deps.notifier.deliverDue();

  test('configure: project admin only, validated, the token never returned', async () => {
    const lead = await w.person('qa_lead');
    const none = await lead.client.get('/projects/shop/integrations/github');
    assertStatus(none, 200);
    assert.deepEqual(none.body, {
      configured: false,
      repo: null,
      statusContext: 'vgate/sign-off',
      lastDeliveredAt: null,
      lastError: null,
    });
    assertStatus(await lead.client.put('/projects/shop/integrations/github', { repo: 'acme/shop', token: TOKEN }), 403);
    for (const bad of [
      { repo: 'acme', token: TOKEN },
      { repo: 'acme/shop/extra', token: TOKEN },
      { repo: '../etc/passwd', token: TOKEN },
      { repo: 'acme/shop', token: 'short' },
      { repo: 'acme/shop', token: `${TOKEN} with spaces` },
    ])
      assertStatus(await w.admin.put('/projects/shop/integrations/github', bad), 400);
    const put = await w.admin.put('/projects/shop/integrations/github', { repo: 'acme/shop', token: TOKEN });
    assertStatus(put, 200);
    assert.equal(put.body.configured, true);
    assert.equal(put.body.repo, 'acme/shop');
    assert.ok(!put.text.includes(TOKEN));
    const { rows } = await w.server.sql.query('SELECT token_ciphertext FROM github_integrations');
    assert.ok(!rows[0].token_ciphertext.includes(TOKEN));
    assert.ok(!rows[0].token_ciphertext.includes(Buffer.from(TOKEN).toString('base64')));
    const engineer = await w.person('engineer');
    assertStatus(await engineer.client.get('/projects/shop/integrations/github'), 403);
  });

  test('a decision run sets the status on the head commit, a sign-off moves it on', async () => {
    received.length = 0;
    const head = newHead();
    const { runId } = await decision('attention', head);
    // Not statuses: a gate run, a decision without a head commit, a decision with a short one is refused upstream.
    await push(w, runner, [], {
      kind: 'gate',
      pullRequest: { number: 42, headSha: head },
      commit: { sha: SHA, dirty: false },
    });
    await decision('passed', head, { pullRequest: { number: 42 } });
    await decision('passed', head, { pullRequest: undefined, change: undefined });
    assert.equal(await deliver(), 1);
    assert.equal(received.length, 1);
    const [first] = received;
    // The head commit, never commit.sha (a merge ref here).
    assert.equal(first.path, `/repos/acme/shop/statuses/${head}`);
    assert.equal(first.headers.get('authorization'), `Bearer ${TOKEN}`);
    assert.equal(first.headers.get('accept'), 'application/vnd.github+json');
    assert.equal(first.headers.get('x-github-api-version'), '2022-11-28');
    assert.deepEqual(first.body, {
      state: 'pending',
      context: 'vgate/sign-off',
      description: 'Waiting for sign-off in vgate',
      target_url: `http://vgate.test/projects/shop/runs/${runId}`,
    });
    const stakeholder = await w.person('stakeholder');
    assertStatus(await stakeholder.client.post(`/runs/${runId}/approvals`, { decision: 'approve' }), 201);
    assert.equal(await deliver(), 1);
    assert.equal(received[1].body.state, 'success');
    assert.match(String(received[1].body.description), /^Approved in vgate by /);
    const integration = await w.admin.get('/projects/shop/integrations/github');
    assert.ok(integration.body.lastDeliveredAt);
    assert.equal(integration.body.lastError, null);
  });

  test('R1: pass then fail on the same commit, the first delivery failing: the commit ends failure', async () => {
    received.length = 0;
    const head = newHead();
    answers = [{ status: 502, body: { message: 'Server Error' } }];
    await decision('passed', head);
    assert.equal(await deliver(), 1); // refused by GitHub, to be retried
    await decision('failed', head); // folds into the pending row
    const pending = await w.server.sql.query(
      `SELECT count(*)::int AS n FROM notification_outbox WHERE status = 'pending' AND payload ->> 'headSha' = $1`,
      [head],
    );
    assert.equal(pending.rows[0].n, 1, 'one pending row per commit');
    await w.server.sql.query(`UPDATE notification_outbox SET next_attempt_at = now() WHERE status = 'pending'`);
    assert.equal(await deliver(), 1);
    assert.deepEqual(
      received.map((r) => r.body.state),
      ['success', 'failure'],
    );
  });

  test('R1b: approving an older decision after a newer failed one records the sign-off; the commit stays failure', async () => {
    received.length = 0;
    const head = newHead();
    const { runId: older } = await decision('attention', head);
    await decision('failed', head);
    assert.equal(await deliver(), 1);
    assertStatus(await w.admin.post(`/runs/${older}/approvals`, { decision: 'approve' }), 201);
    // Any sign-off on the commit is re-sent (it can lift a rejection that holds); the newer failure still decides.
    assert.equal(await deliver(), 1);
    assert.deepEqual(
      received.map((r) => r.body.state),
      ['failure', 'failure'],
    );
    assert.equal((await w.admin.get(`/runs/${older}`)).body.approval, 'approved');
  });

  test('a stale retry cannot undo a later sign-off', async () => {
    received.length = 0;
    const head = newHead();
    answers = [{ status: 502, body: { message: 'Server Error' } }];
    const { runId } = await decision('attention', head);
    assert.equal(await deliver(), 1);
    assertStatus(await w.admin.post(`/runs/${runId}/approvals`, { decision: 'reject' }), 201);
    await w.server.sql.query(`UPDATE notification_outbox SET next_attempt_at = now() WHERE status = 'pending'`);
    assert.equal(await deliver(), 1);
    assert.deepEqual(
      received.map((r) => r.body.state),
      ['pending', 'failure'],
    );
  });

  test('GitHub refuses: its message is recorded (never the token); retried with backoff for about a day', async () => {
    received.length = 0;
    const head = newHead();
    answers = [{ status: 401, body: { message: 'Bad credentials', documentation_url: 'https://docs.github.com' } }];
    await decision('failed', head);
    assert.equal(await deliver(), 1);
    const row = (await w.server.sql.query(`SELECT * FROM notification_outbox ORDER BY id DESC LIMIT 1`)).rows[0];
    assert.equal(row.status, 'pending');
    assert.match(row.last_error, /GitHub answered 401: Bad credentials/);
    const integration = await w.admin.get('/projects/shop/integrations/github');
    assert.equal(integration.body.lastError, 'GitHub answered 401: Bad credentials');
    // Late attempts wait at most an hour, and the thirtieth is the last.
    answers = [
      { status: 500, body: { message: 'still down' } },
      { status: 500, body: { message: 'still down' } },
    ];
    await w.server.sql.query('UPDATE notification_outbox SET next_attempt_at = now(), attempts = 28 WHERE id = $1', [
      row.id,
    ]);
    await deliver();
    const late = (await w.server.sql.query('SELECT * FROM notification_outbox WHERE id = $1', [row.id])).rows[0];
    assert.equal(late.status, 'pending');
    const wait = (late.next_attempt_at.getTime() - Date.now()) / 1000;
    assert.ok(wait > 3500 && wait <= 3601, `waits ${wait}s`);
    await w.server.sql.query('UPDATE notification_outbox SET next_attempt_at = now() WHERE id = $1', [row.id]);
    await deliver();
    assert.equal(
      (await w.server.sql.query('SELECT status FROM notification_outbox WHERE id = $1', [row.id])).rows[0].status,
      'failed',
    );
    // A later success clears the error.
    await decision('failed', newHead());
    assert.equal(await deliver(), 1);
    assert.equal((await w.admin.get('/projects/shop/integrations/github')).body.lastError, null);
  });

  test('another repository drops the statuses queued for the old one; recent commits are sent to the new one', async () => {
    const head = newHead();
    await decision('passed', head);
    assertStatus(await w.admin.put('/projects/shop/integrations/github', { repo: 'acme/other', token: TOKEN }), 200);
    received.length = 0;
    while ((await deliver()) > 0);
    assert.ok(received.length > 1, 'every commit with a recent decision');
    assert.ok(received.every((r) => r.path.startsWith('/repos/acme/other/statuses/')));
    assert.ok(received.some((r) => r.path.endsWith(head)));
    received.length = 0;
    await decision('passed', newHead());
    assert.equal(await deliver(), 1);
    assert.match(received[0].path, /^\/repos\/acme\/other\/statuses\//);
  });

  test('the token appears in no response, audit entry, outbox row or log line', async () => {
    const audit = await w.server.sql.query('SELECT details::text AS d, target FROM audit_log');
    assert.ok(audit.rows.every((r) => !r.d.includes(TOKEN) && !r.target.includes(TOKEN)));
    assert.ok(audit.rows.some((r) => r.d.includes('acme/shop')));
    const outbox = await w.server.sql.query(
      "SELECT payload::text AS p, coalesce(last_error, '') AS e FROM notification_outbox",
    );
    assert.ok(outbox.rows.every((r) => !r.p.includes(TOKEN) && !r.e.includes(TOKEN)));
    assert.ok(!output.join('').includes(TOKEN));
    for (const path of ['/projects/shop/integrations/github', '/projects/shop/audit?limit=200'])
      assert.ok(!(await w.admin.get(path)).text.includes(TOKEN), path);
  });

  test('removing it stops the statuses; without VGATE_SECRET_KEY nothing can be configured or sent', async () => {
    assertStatus(await w.admin.del('/projects/shop/integrations/github'), 204);
    assertStatus(await w.admin.del('/projects/shop/integrations/github'), 404);
    received.length = 0;
    await decision('passed', newHead());
    assert.equal(await deliver(), 0);
    const plain = await world();
    try {
      const refused = await plain.admin.put('/projects/shop/integrations/github', { repo: 'acme/shop', token: TOKEN });
      assertStatus(refused, 503);
      assert.match(refused.body.message, /VGATE_SECRET_KEY/);
      // An integration saved while the server had a key, then the key removed: the failure is on the integration.
      const projectId = (await plain.server.sql.query(`SELECT id FROM projects WHERE slug = 'shop'`)).rows[0].id;
      await plain.server.sql.query(
        `INSERT INTO github_integrations (project_id, repo, token_ciphertext) VALUES ($1, 'acme/shop', 'v1:00000000:a:b:c')`,
        [projectId],
      );
      const r = await enrollRunner(plain);
      await push(plain, r, [], {
        kind: 'decision',
        outcome: 'passed',
        verdict: 'merge',
        pullRequest: { number: 1, headSha: newHead() },
      });
      assert.equal(await plain.server.deps.notifier.deliverDue(), 1);
      const status = await plain.admin.get('/projects/shop/integrations/github');
      assert.equal(status.body.lastError, 'VGATE_SECRET_KEY is not set on the server');
    } finally {
      await plain.server.stop();
    }
  });
});

describe('GitHub statuses stay right under races, outages and setting changes', () => {
  let w: World;
  let runner: Runner;
  let github: ReturnType<typeof Bun.serve>;
  /** The state GitHub holds per commit: the last write it applied. */
  const applied = new Map<string, { state: string; description: string }>();
  let delays: number[] = [];
  let answers: { status: number; body: unknown; headers?: Record<string, string> }[] = [];

  before(async () => {
    github = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const body = (await request.json()) as { state: string; description: string };
        const delay = delays.shift() ?? 0;
        if (delay) await Bun.sleep(delay);
        const answer = answers.shift() ?? { status: 201, body: {} };
        if (answer.status < 300) applied.set(path, { state: body.state, description: body.description });
        return Response.json(answer.body, { status: answer.status, headers: answer.headers });
      },
    });
    w = await world({
      VGATE_SECRET_KEY: randomBytes(32).toString('base64'),
      VGATE_GITHUB_API_URL: `http://127.0.0.1:${github.port}`,
    });
    runner = await enrollRunner(w);
    assertStatus(await w.admin.put('/projects/shop/integrations/github', { repo: 'acme/shop', token: TOKEN }), 200);
  });
  after(async () => {
    github.stop(true);
    await w.server.stop();
  });

  let n = 0;
  /** Each commit its own pull request, unless a test says otherwise: one pull request's groups are expected on all its commits. */
  const prOf = new Map<string, number>();
  const newHead = () => {
    const head = (++n + 1000).toString(16).padStart(8, '0').repeat(5);
    prOf.set(head, 1000 + n);
    return head;
  };
  const decision = (
    outcome: 'passed' | 'attention' | 'failed' | 'neutral',
    head: string,
    extra: Record<string, unknown> = {},
  ) =>
    push(w, runner, [], {
      kind: 'decision',
      outcome,
      verdict: { passed: 'merge', attention: 'needs-approval', failed: 'blocked', neutral: 'not-applicable' }[outcome],
      summary: `DECISION ${outcome}`,
      pullRequest: { number: prOf.get(head) ?? 42, headSha: head },
      ...extra,
    });
  const deliver = () => w.server.deps.notifier.deliverDue();
  const final = (head: string, repo = 'acme/shop') => applied.get(`/repos/${repo}/statuses/${head}`);
  const pendingRows = async (head: string) =>
    (
      await w.server.sql.query(
        `SELECT count(*)::int AS n FROM notification_outbox WHERE status = 'pending' AND payload ->> 'headSha' = $1`,
        [head],
      )
    ).rows[0].n as number;

  test('F1: a later pass in one service never hides a failure in another', async () => {
    const head = newHead();
    await decision('failed', head, { service: 'orders' });
    await decision('passed', head, { service: 'payments' });
    await deliver();
    assert.equal(final(head)?.state, 'failure');
    assert.match(final(head)!.description, /^orders · /);
    await decision('passed', head, { service: 'orders' });
    await deliver();
    assert.equal(final(head)?.state, 'success');
  });

  test("an agent's verification takes part (docs/agents.md): a proven regression blocks, notes wait, alone it decides nothing", async () => {
    await enableAgents(w);
    const verify = async (head: string, verdict: 'PASS' | 'PASS+NOTES' | 'FAIL') => {
      const pr = { number: prOf.get(head)!, headSha: head };
      const job = await claimedVerifyJob(w, runner, pr);
      const outcome = ({ PASS: 'passed', 'PASS+NOTES': 'attention', FAIL: 'failed' } as const)[verdict];
      const pushed = await push(
        w,
        runner,
        [verificationDoc(job.id, verdict)],
        verificationManifest(job.id, pr, outcome),
      );
      await w.server.sql.query(`UPDATE jobs SET state = 'succeeded', finished_at = now() WHERE id = $1`, [job.id]);
      return pushed;
    };
    const blocked = newHead();
    await decision('passed', blocked);
    await deliver();
    assert.equal(final(blocked)?.state, 'success');
    await verify(blocked, 'FAIL');
    await deliver();
    assert.equal(final(blocked)?.state, 'failure');
    assert.match(final(blocked)!.description, /^agent verification · example-orders · pr: Blocked: /);
    // C2: a later verification PASS on the same head never turns vgate/sign-off green; only a qa_lead/admin overrule does.
    const failedRunId = (
      await w.server.sql.query(
        `SELECT id FROM runs WHERE pr_head_sha = $1 AND kind = 'verification' AND outcome = 'failed'`,
        [blocked],
      )
    ).rows[0].id as string;
    await verify(blocked, 'PASS');
    await deliver();
    assert.equal(final(blocked)?.state, 'failure');
    assert.match(final(blocked)!.description, /Blocked by an earlier failed verification/);
    const lead = await w.person('qa_lead');
    assertStatus(
      await lead.client.post(`/runs/${failedRunId}/approvals`, {
        decision: 'approve',
        comment: 'Overruled after reviewing the test.',
      }),
      201,
    );
    await deliver();
    assert.equal(final(blocked)?.state, 'success');

    const notes = newHead();
    await decision('passed', notes);
    const { runId } = await verify(notes, 'PASS+NOTES');
    await deliver();
    assert.equal(final(notes)?.state, 'pending');
    assert.match(final(notes)!.description, /^agent verification · example-orders · pr: Waiting for sign-off/);
    assertStatus(await w.admin.post(`/runs/${runId}/approvals`, { decision: 'approve' }), 201);
    await deliver();
    assert.equal(final(notes)?.state, 'success');

    // A pass never stands in for a decision, and never turns a failed decision green.
    const alone = newHead();
    await verify(alone, 'PASS');
    await deliver();
    assert.deepEqual(final(alone), { state: 'pending', description: 'Waiting for a vgate decision on this commit' });
    const red = newHead();
    await decision('failed', red);
    await verify(red, 'PASS');
    await deliver();
    assert.equal(final(red)?.state, 'failure');
  });

  test('a rejection holds over a passing re-run on the same commit until the new run is signed off', async () => {
    const head = newHead();
    const { runId } = await decision('attention', head);
    assertStatus(await w.admin.post(`/runs/${runId}/approvals`, { decision: 'reject' }), 201);
    const { runId: rerun } = await decision('passed', head);
    await deliver();
    assert.equal(final(head)?.state, 'failure');
    assert.match(final(head)!.description, /^Rejected in vgate by .+; sign off the new run$/);
    const lead = await w.person('qa_lead');
    assertStatus(await lead.client.post(`/runs/${rerun}/approvals`, { decision: 'approve' }), 201);
    await deliver();
    assert.equal(final(head)?.state, 'success');
  });

  test('a service that decided on an earlier commit is waited for on the new one, unless a lead acknowledges it', async () => {
    const old = newHead();
    const head = newHead();
    const pr = { number: 77 };
    await decision('failed', old, { service: 'orders', pullRequest: { ...pr, headSha: old }, change: { id: 'pr-77' } });
    const { runId } = await decision('passed', head, {
      service: 'payments',
      pullRequest: { ...pr, headSha: head },
      change: { id: 'pr-77' },
    });
    while ((await deliver()) > 0);
    assert.deepEqual(final(head), { state: 'pending', description: 'Waiting for orders · pr on this commit' });
    const waiting = (await w.admin.get('/projects/shop/changes/pr-77')).body;
    assert.equal(waiting.state, 'open');
    assert.deepEqual(waiting.head, {
      sha: head,
      groups: [
        { kind: 'decision', service: 'payments', stage: 'pr', state: 'clear', runId, reason: 'passed' },
        {
          kind: 'decision',
          service: 'orders',
          stage: 'pr',
          state: 'missing',
          runId: null,
          reason: 'decided on an earlier commit, not yet on this one',
        },
      ],
      acknowledgeable: true,
    });
    // The escape hatch: an admin or QA lead, on the commit's latest decision, with a reason.
    const engineer = await w.person('engineer');
    const ack = {
      decision: 'approve',
      acknowledgeMissing: true,
      comment: 'acknowledge missing: orders moved to its own repo',
    };
    assertStatus(await engineer.client.post(`/runs/${runId}/approvals`, ack), 403);
    assertStatus(await w.admin.post(`/runs/${runId}/approvals`, { ...ack, comment: ' ' }), 400);
    assertStatus(await w.admin.post(`/runs/${runId}/approvals`, { ...ack, decision: 'reject' }), 400);
    const { runId: newer } = await decision('passed', head, {
      service: 'payments',
      pullRequest: { ...pr, headSha: head },
      change: { id: 'pr-77' },
    });
    assertStatus(await w.admin.post(`/runs/${runId}/approvals`, ack), 409);
    const done = await w.admin.post(`/runs/${newer}/approvals`, ack);
    assertStatus(done, 201);
    assert.equal(done.body.acknowledgesMissing, true);
    while ((await deliver()) > 0);
    assert.equal(final(head)?.state, 'success');
    const accepted = (await w.admin.get('/projects/shop/changes/pr-77')).body;
    assert.equal(accepted.state, 'accepted');
    assert.deepEqual(
      accepted.head.groups.map((g: { state: string }) => g.state),
      ['clear'],
      'acknowledged: orders no longer listed',
    );
    assert.equal(accepted.head.acknowledgeable, false);
    const audit = await w.admin.get('/projects/shop/audit?limit=5');
    assert.ok(
      audit.body.items.some(
        (e: { action: string; details: { acknowledgesMissing?: boolean } }) =>
          e.action === 'approval.recorded' && e.details.acknowledgesMissing === true,
      ),
    );
  });

  test('a change shows why it waits: a held rejection and a waiting group are not acknowledgeable', async () => {
    const old = newHead();
    const head = newHead();
    const on = (sha: string, service: string) => ({
      service,
      pullRequest: { number: 78, headSha: sha },
      change: { id: 'pr-78' },
    });
    await decision('failed', old, on(old, 'orders'));
    const { runId: rejected } = await decision('attention', head, on(head, 'payments'));
    const lead = await w.person('qa_lead');
    assertStatus(await lead.client.post(`/runs/${rejected}/approvals`, { decision: 'reject' }), 201);
    const { runId: rerun } = await decision('passed', head, on(head, 'payments'));
    const { runId: search } = await decision('attention', head, on(head, 'search'));
    const leadName = (await w.server.sql.query('SELECT name FROM users WHERE id = $1', [lead.id])).rows[0].name;
    const detail = (await w.admin.get('/projects/shop/changes/pr-78')).body;
    assert.equal(detail.state, 'rejected');
    assert.equal(detail.head.sha, head);
    assert.deepEqual(detail.head.groups, [
      { kind: 'decision', service: 'search', stage: 'pr', state: 'waiting', runId: search, reason: 'needs a sign-off' },
      {
        kind: 'decision',
        service: 'payments',
        stage: 'pr',
        state: 'blocked',
        runId: rerun,
        reason: `rejected by ${leadName}; sign off the new run`,
      },
      {
        kind: 'decision',
        service: 'orders',
        stage: 'pr',
        state: 'missing',
        runId: null,
        reason: 'decided on an earlier commit, not yet on this one',
      },
    ]);
    assert.equal(detail.head.acknowledgeable, false, 'something other than a missing group blocks');
    // Nothing decided yet: no head to show.
    await push(w, runner, [], {
      kind: 'gate',
      change: { id: 'pr-79' },
      pullRequest: { number: 79, headSha: newHead() },
    });
    assert.equal((await w.admin.get('/projects/shop/changes/pr-79')).body.head, null);
  });

  test('a neutral decision waits for a person, as a change does', async () => {
    const head = newHead();
    const { runId } = await decision('neutral', head, { change: { id: 'pr-4242' } });
    await deliver();
    assert.equal(final(head)?.state, 'pending');
    assert.equal((await w.admin.get('/projects/shop/changes/pr-4242')).body.state, 'open');
    assertStatus(await w.admin.post(`/runs/${runId}/approvals`, { decision: 'approve' }), 201);
    await deliver();
    assert.equal(final(head)?.state, 'success');
    assert.equal((await w.admin.get('/projects/shop/changes/pr-4242')).body.state, 'accepted');
  });

  test('F2: two deliverers on one commit: the one that read first lands first; the newer state lands last', async () => {
    const head = newHead();
    await decision('passed', head);
    delays = [1500]; // replica A's POST is slow to land
    const a = deliver(); // replica A: reads "success" under the commit's lock, POST in flight
    await Bun.sleep(300);
    await decision('failed', head); // row A is in flight: a fresh row
    const replicaB = createNotifier(w.server.deps.db, w.server.config);
    assert.equal(await replicaB.deliverDue(), 1); // claims the fresh row, cannot take the lock: leaves it queued
    await replicaB.stop();
    const queued = await w.server.sql.query(
      `SELECT attempts, in_flight_until FROM notification_outbox WHERE payload ->> 'headSha' = $1 ORDER BY id DESC LIMIT 1`,
      [head],
    );
    assert.deepEqual(queued.rows[0], { attempts: 0, in_flight_until: null }, 'left queued, attempts untouched');
    await a;
    assert.equal(final(head)?.state, 'success');
    await deliver();
    assert.equal(final(head)?.state, 'failure', 'the newer decision lands last');
    assert.equal(await pendingRows(head), 0);
    const rows = await w.server.sql.query(
      `SELECT attempts FROM notification_outbox WHERE payload ->> 'headSha' = $1 ORDER BY id`,
      [head],
    );
    assert.deepEqual(
      rows.rows.map((r) => r.attempts),
      [1, 1],
      'a skipped claim does not count as an attempt',
    );
  });

  test('F3: one repository, one project (case-insensitive), 409 with a clear message', async () => {
    assertStatus(await w.admin.post('/projects', { slug: 'other', name: 'Other' }), 201);
    for (const repo of ['acme/shop', 'ACME/Shop']) {
      const taken = await w.admin.put('/projects/other/integrations/github', { repo, token: TOKEN });
      assertStatus(taken, 409);
      assert.match(taken.body.message, /already connected to another vgate project/);
    }
    assertStatus(await w.admin.put('/projects/other/integrations/github', { repo: 'acme/other', token: TOKEN }), 200);
    // Saving its own repository again is not a conflict.
    assertStatus(await w.admin.put('/projects/shop/integrations/github', { repo: 'acme/shop', token: TOKEN }), 200);
    while ((await deliver()) > 0);
  });

  test('F4: removed, decided, added again: the newer decision reaches GitHub', async () => {
    const head = newHead();
    await decision('passed', head);
    await deliver();
    assert.equal(final(head)?.state, 'success');
    assertStatus(await w.admin.del('/projects/shop/integrations/github'), 204);
    await decision('failed', head);
    assertStatus(await w.admin.put('/projects/shop/integrations/github', { repo: 'acme/shop', token: TOKEN }), 200);
    while ((await deliver()) > 0);
    assert.equal(final(head)?.state, 'failure');
  });

  test('F5: a new event folded into a row near its last attempt gets a fresh set of attempts', async () => {
    const head = newHead();
    const { runId } = await decision('passed', head);
    await deliver();
    assert.equal(final(head)?.state, 'success');
    answers = [{ status: 500, body: { message: 'down' } }];
    assertStatus(await w.admin.post(`/runs/${runId}/approvals`, { decision: 'reject' }), 201);
    await w.server.sql.query(
      `UPDATE notification_outbox SET attempts = 28 WHERE status = 'pending' AND payload ->> 'headSha' = $1`,
      [head],
    );
    await deliver(); // attempt 29 fails
    answers = [{ status: 500, body: { message: 'down' } }];
    await decision('failed', head); // folds: attempts start again
    await deliver(); // fails once more, far from the last attempt
    const row = (
      await w.server.sql.query(
        `SELECT id, status, attempts FROM notification_outbox WHERE payload ->> 'headSha' = $1 ORDER BY id DESC`,
        [head],
      )
    ).rows[0];
    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 1);
    await w.server.sql.query('UPDATE notification_outbox SET next_attempt_at = now() WHERE id = $1', [row.id]);
    await deliver();
    assert.equal(final(head)?.state, 'failure');
  });

  test('F6: an approval and a rejection racing: the run, its latest sign-off and GitHub agree', async () => {
    const lead = await w.person('qa_lead');
    for (let i = 0; i < 3; i++) {
      const head = newHead();
      const { runId } = await decision('attention', head);
      // Hold the run so both requests are inside their transactions before either can sign.
      const blocker = await w.server.sql.sql.reserve();
      await blocker.unsafe('BEGIN');
      await blocker.unsafe('SELECT 1 FROM runs WHERE id = $1 FOR UPDATE', [runId]);
      const first = i % 2 === 0 ? w.admin.post(`/runs/${runId}/approvals`, { decision: 'approve' }) : null;
      const reject = lead.client.post(`/runs/${runId}/approvals`, { decision: 'reject' });
      const second = i % 2 === 1 ? w.admin.post(`/runs/${runId}/approvals`, { decision: 'approve' }) : null;
      await Bun.sleep(200);
      await blocker.unsafe('COMMIT');
      blocker.release();
      for (const reply of await Promise.all([first, reject, second].filter((p) => p !== null)))
        assertStatus(reply, 201);
      const detail = await w.admin.get(`/runs/${runId}`);
      const last = detail.body.approvals.at(-1).decision as 'approve' | 'reject';
      assert.equal(detail.body.approvals.length, 2);
      assert.equal(detail.body.approval, last === 'approve' ? 'approved' : 'rejected');
      const stamps = detail.body.approvals.map((a: { at: string }) => Date.parse(a.at));
      assert.ok(stamps[0] < stamps[1], 'the later sign-off is stamped later');
      while ((await deliver()) > 0);
      assert.equal(final(head)?.state, last === 'approve' ? 'success' : 'failure');
    }
  });

  test('F7: a moved repository is reported as such and given up at once; saving the setting again re-sends', async () => {
    const head = newHead();
    answers = [
      { status: 307, body: { message: 'Moved' }, headers: { location: 'https://api.github.com/repositories/9/x' } },
    ];
    await decision('passed', head);
    await deliver();
    const integration = await w.admin.get('/projects/shop/integrations/github');
    assert.equal(integration.body.lastError, 'repository moved or renamed: https://api.github.com/repositories/9/x');
    const row = (
      await w.server.sql.query(`SELECT status, attempts FROM notification_outbox WHERE payload ->> 'headSha' = $1`, [
        head,
      ])
    ).rows[0];
    assert.deepEqual({ status: row.status, attempts: row.attempts }, { status: 'failed', attempts: 1 });
    assert.equal(final(head), undefined);
    assertStatus(await w.admin.put('/projects/shop/integrations/github', { repo: 'acme/shop', token: TOKEN }), 200);
    while ((await deliver()) > 0);
    assert.equal(final(head)?.state, 'success');
    assert.equal((await w.admin.get('/projects/shop/integrations/github')).body.lastError, null);
  });
});

describe('a slow GitHub never takes the connections requests need', () => {
  let w: World;
  let runner: Runner;
  let github: ReturnType<typeof Bun.serve>;
  let inFlight = 0;
  let most = 0;
  let release: () => void = () => undefined;
  let released = new Promise<void>((resolve) => (release = resolve));

  before(async () => {
    github = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        await request.json();
        inFlight++;
        most = Math.max(most, inFlight);
        await released; // GitHub hangs until the test lets it answer
        inFlight--;
        return Response.json({}, { status: 201 });
      },
    });
    w = await world({
      VGATE_SECRET_KEY: randomBytes(32).toString('base64'),
      VGATE_GITHUB_API_URL: `http://127.0.0.1:${github.port}`,
      VGATE_DELIVERY_TIMEOUT_MS: '30000',
    });
    runner = await enrollRunner(w);
    assertStatus(await w.admin.put('/projects/shop/integrations/github', { repo: 'acme/shop', token: TOKEN }), 200);
  });
  after(async () => {
    release();
    github.stop(true);
    await w.server.stop();
  });

  test('with every status deliverer blocked, sign-in checks and uploads still answer at once', async () => {
    for (let i = 0; i < 12; i++)
      await push(w, runner, [], {
        kind: 'decision',
        outcome: 'passed',
        verdict: 'merge',
        pullRequest: { number: i + 1, headSha: (i + 1).toString(16).padStart(40, 'a') },
      });
    const delivering = w.server.deps.notifier.deliverDue();
    for (let i = 0; i < 100 && inFlight < 3; i++) await Bun.sleep(20);
    await Bun.sleep(200);
    assert.equal(inFlight, 3, 'VGATE_DELIVERY_DB_CONNECTIONS (3) statuses at a time, the rest wait');
    // The held connections are the worker's own, never the request pool's.
    const { rows } = await w.server.sql.query(
      `SELECT application_name AS app, count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'idle in transaction' GROUP BY application_name`,
    );
    assert.deepEqual(rows, [{ app: 'vgate-delivery', n: 3 }]);
    for (const [what, call] of [
      ['GET /auth/me', async () => assertStatus(await w.admin.get('/auth/me'), 200)],
      ['a bundle with a blob', () => push(w, runner, [artifact('shot.png', PNG, 'image/png')], { kind: 'gate' })],
    ] as const) {
      const started = performance.now();
      await call();
      const ms = performance.now() - started;
      assert.ok(ms < 1500, `${what} took ${Math.round(ms)} ms`);
    }
    release();
    await delivering;
    assert.equal(most, 3);
    released = Promise.resolve();
  });
});
