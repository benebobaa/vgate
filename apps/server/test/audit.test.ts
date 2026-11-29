/** The audit chain: written with every action, verifiable, tamper-evident, never forked by concurrency. */
import assert from 'node:assert/strict';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { entryHash, GENESIS } from '../src/audit.ts';
import { assertStatus, doc, enrollRunner, push, world, type Reply, type World } from './helpers.ts';

describe('audit', () => {
  let w: World;
  before(async () => {
    w = await world();
  });
  after(() => w.server.stop());

  test('every human decision is on the record, in the project log, newest first', async () => {
    const stakeholder = await w.person('stakeholder');
    const runner = await enrollRunner(w);
    const { runId } = await push(
      w,
      runner,
      [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'needs-approval' })],
      {
        outcome: 'attention',
        verdict: 'needs-approval',
      },
    );
    assertStatus(await stakeholder.client.post(`/runs/${runId}/approvals`, { decision: 'approve' }), 201);
    assertStatus(
      await w.admin.post('/projects/shop/notifications', {
        channel: 'email',
        target: 'qa@example.test',
        events: ['run.failed'],
      }),
      201,
    );
    assertStatus(await w.admin.put(`/projects/shop/members/${stakeholder.id}`, { role: 'qa_lead' }), 200);
    assertStatus(await w.admin.del(`/projects/shop/runners/${runner.runnerId}`), 204);
    assertStatus(await w.admin.del(`/projects/shop/members/${stakeholder.id}`), 204);
    assertStatus(await w.admin.patch('/projects/shop', { name: 'Example Shop 2' }), 200);

    const page = await w.admin.get('/projects/shop/audit?limit=200');
    assertStatus(page, 200);
    const actions = page.body.items.map((e: { action: string }) => e.action);
    for (const action of [
      'project.created',
      'member.added',
      'enrollment_token.issued',
      'runner.enrolled',
      'run.created',
      'approval.recorded',
      'notification_rule.created',
      'member.role_changed',
      'runner.revoked',
      'member.removed',
      'project.updated',
    ])
      assert.ok(actions.includes(action), action);
    assert.equal(actions[0], 'project.updated');
    const seqs = page.body.items.map((e: { seq: number }) => e.seq);
    assert.deepEqual(
      seqs,
      [...seqs].sort((a, b) => b - a),
    );
    const approval = page.body.items.find((e: { action: string }) => e.action === 'approval.recorded');
    assert.equal(approval.actor.type, 'user');
    assert.equal(approval.actor.id, stakeholder.id);
    assert.equal(approval.details.role, 'stakeholder');
    assert.match(approval.hash, /^[0-9a-f]{64}$/);
    // Instance-level entries (user.created) are not in a project's log.
    assert.ok(!actions.includes('user.created'));
    // Pagination.
    const first: Reply = await w.admin.get('/projects/shop/audit?limit=4');
    assert.equal(first.body.items.length, 4);
    const second = await w.admin.get(`/projects/shop/audit?limit=4&cursor=${first.body.nextCursor}`);
    assert.equal(second.body.items[0].seq < first.body.items[3].seq, true);
  });

  test('concurrent writers never fork the chain', async () => {
    const people = await Promise.all(Array.from({ length: 6 }, () => w.person(null)));
    await Promise.all(
      people.flatMap((p) => [
        w.admin.put(`/projects/shop/members/${p.id}`, { role: 'engineer' }),
        w.admin.patch(`/users/${p.id}`, { name: `Renamed ${p.id.slice(0, 4)}` }),
      ]),
    );
    const verify = await w.admin.get('/audit/verify');
    assertStatus(verify, 200);
    assert.equal(verify.body.ok, true);
    assert.equal(verify.body.brokenAt, null);
    const { rows } = await w.server.sql.query('SELECT count(*)::int AS n FROM audit_log');
    assert.equal(verify.body.entries, rows[0].n);
    const links = await w.server.sql.query(
      'SELECT prev_hash, count(*)::int AS n FROM audit_log GROUP BY prev_hash HAVING count(*) > 1',
    );
    assert.equal(links.rows.length, 0, 'no two entries share a predecessor');
  });

  test('the database refuses edits; a tampered row is found by verify', async () => {
    await assert.rejects(w.server.sql.query(`UPDATE audit_log SET target = 'x' WHERE seq = 1`), /append-only/);
    await assert.rejects(w.server.sql.query('DELETE FROM audit_log WHERE seq = 1'), /append-only/);
    const { rows } = await w.server.sql.query(`SELECT seq FROM audit_log WHERE action = 'approval.recorded' LIMIT 1`);
    const seq = Number(rows[0].seq);
    await w.server.sql.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update');
    await w.server.sql.query(
      `UPDATE audit_log SET details = jsonb_set(details, '{decision}', '"reject"') WHERE seq = $1`,
      [seq],
    );
    await w.server.sql.query('ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_update');
    const verify = await w.admin.get('/audit/verify');
    assert.equal(verify.body.ok, false);
    assert.equal(verify.body.brokenAt, seq);
  });

  test('the hash covers the previous hash and the entry', () => {
    const fields = {
      seq: 1,
      at: '2026-11-28T10:00:00.000Z',
      projectId: null,
      actor: { type: 'system' as const },
      action: 'auth.login_failed',
      target: 'email:x@example.test',
      details: { b: 1, a: 2 },
    };
    const h = entryHash(GENESIS, fields);
    assert.equal(h, entryHash(GENESIS, { ...fields, details: { a: 2, b: 1 } }), 'key order does not matter');
    assert.notEqual(h, entryHash('1'.repeat(64), fields));
    assert.notEqual(h, entryHash(GENESIS, { ...fields, target: 'email:y@example.test' }));
  });
});
