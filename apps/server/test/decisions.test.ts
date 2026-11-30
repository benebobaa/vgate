/**
 * The shared decision rule (src/decisions.ts), the one SQL the GitHub status, a change's state, its acceptance time and
 * the KPIs all read: named cases, the review's probes, then random histories replayed event by event against a plain
 * statement of the rule (docs/platform.md).
 */
import assert from 'node:assert/strict';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { SQL } from 'bun';
import { acceptedAtCtes, CHANGE_STATE_SQL, changeDecisionCtes, decisionStateCtes } from '../src/decisions.ts';

type Outcome = 'passed' | 'failed' | 'attention' | 'neutral';
type Approval = 'none' | 'approved' | 'rejected';
type State = 'success' | 'pending' | 'failure';
interface Sign {
  at: number;
  d: 'approve' | 'reject';
  ack?: boolean;
}
/** One run of a change, in completion order (seq); times are whole seconds after an epoch. */
interface Run {
  code: string;
  kind?: 'decision' | 'gate';
  service?: string | null;
  stage?: string;
  outcome?: Outcome;
  at: number;
  signs?: Sign[];
}

const EPOCH = Date.UTC(2026, 0, 1);
const time = (t: number) => new Date(EPOCH + t * 1000);
const seconds = (d: Date | null) => (d === null ? null : (d.getTime() - EPOCH) / 1000);

const approvalAt = (r: Run, t: number): Approval => {
  const before = (r.signs ?? []).filter((s) => s.at < t).sort((a, b) => a.at - b.at);
  const last = before[before.length - 1];
  return last ? (last.d === 'approve' ? 'approved' : 'rejected') : 'none';
};

/** The rule, as docs/platform.md states it, for a change's head `head` at the moment just before `t`. */
function stateAt(runs: Run[], head: string, t: number): State | 'none' {
  const arrived = runs.map((r, i) => ({ r, seq: i + 1 })).filter((x) => x.r.at < t);
  const decisions = arrived.filter((x) => (x.r.kind ?? 'decision') === 'decision');
  const key = (r: Run) => `${r.service ?? ''}|${r.stage ?? 'pr'}`;
  const onHead = decisions.filter((x) => x.r.code === head);
  const groups = new Map<string, { r: Run; seq: number; approval: Approval }[]>();
  for (const x of onHead)
    groups.set(key(x.r), [...(groups.get(key(x.r)) ?? []), { ...x, approval: approvalAt(x.r, t) }]);
  const acked = onHead.some((x) => (x.r.signs ?? []).some((s) => s.ack && s.at < t));
  const states: State[] = [...groups.values()].map((g) => {
    const latest = g[g.length - 1];
    const rejected = Math.max(0, ...g.filter((x) => x.approval === 'rejected').map((x) => x.seq));
    const lift = Math.max(
      0,
      ...g.filter((x) => x.approval === 'approved' && x.r.outcome !== 'failed').map((x) => x.seq),
    );
    if (latest.r.outcome === 'failed' || rejected > lift) return 'failure';
    if (latest.r.outcome === 'passed' || latest.approval === 'approved') return 'success';
    return 'pending';
  });
  const expected = new Set(decisions.map((x) => key(x.r)));
  for (const k of expected) if (!groups.has(k) && !acked) states.push('pending');
  if (states.length === 0) return 'none';
  return states.includes('failure') ? 'failure' : states.includes('pending') ? 'pending' : 'success';
}

/** The head: the newest commit, the one whose first run is latest in completion order. */
function headOf(runs: Run[]): string {
  const first = new Map<string, number>();
  runs.forEach((r, i) => first.has(r.code) || first.set(r.code, i));
  return [...first.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

/** Expected verdict: state now, head, and acceptedAt (the start of the final stretch of `success`, replayed). */
function expected(runs: Run[]) {
  const head = headOf(runs);
  const now = stateAt(runs, head, Infinity);
  const state = now === 'failure' ? 'rejected' : now === 'success' ? 'accepted' : 'open';
  let acceptedAt: number | null = null;
  if (state === 'accepted') {
    const times = [...new Set(runs.flatMap((r) => [r.at, ...(r.signs ?? []).map((s) => s.at)]))].sort((a, b) => a - b);
    acceptedAt = Math.max(...times.filter((t) => stateAt(runs, head, t) !== 'success'));
  }
  return { state, head, acceptedAt };
}

describe('the decision rule', () => {
  let sql: SQL;
  before(() => {
    sql = new SQL({ url: process.env.VGATE_TEST_DATABASE_URL!, max: 1 });
  });
  after(() => sql.close());

  /** The SQL's verdict for each change (state, head, acceptedAt in seconds). */
  async function judge(changes: Run[][]) {
    let seq = 0;
    const runs: Record<string, unknown>[] = [];
    const approvals: Record<string, unknown>[] = [];
    changes.forEach((rs, c) =>
      rs.forEach((r) => {
        const id = `run-${++seq}`;
        runs.push({
          change_id: `c${c}`,
          seq,
          id,
          kind: r.kind ?? 'decision',
          service: r.service ?? null,
          stage: r.stage ?? 'pr',
          outcome: r.outcome ?? 'passed',
          approval: approvalAt(r, Infinity),
          received_at: time(r.at).toISOString(),
          by_runner: true,
          pr_head_sha: r.code,
          commit_sha: `merge-${seq}`,
        });
        (r.signs ?? []).forEach((s, k) =>
          approvals.push({
            id: `${id}-${k}`,
            run_id: id,
            decision: s.d,
            at: time(s.at).toISOString(),
            acknowledges_missing: s.ack === true,
          }),
        );
      }),
    );
    const rows = (await sql.unsafe(
      `WITH src AS (
         SELECT * FROM jsonb_to_recordset($1::text::jsonb) AS x(change_id text, seq bigint, id text, kind text,
           service text, stage text, outcome text, approval text, received_at timestamptz, by_runner boolean,
           pr_head_sha text, commit_sha text)
       ),
       ap AS (
         SELECT * FROM jsonb_to_recordset($2::text::jsonb) AS x(id text, run_id text, decision text, at timestamptz,
           acknowledges_missing boolean)
       ),
       ${changeDecisionCtes('src', 'ap')},
       ${acceptedAtCtes('src', 'ap')}
       SELECT h.change_id, h.code AS head, ${CHANGE_STATE_SQL} AS state, acc.accepted_at
         FROM heads h LEFT JOIN subject_state s ON s.subject = h.change_id
         LEFT JOIN accepted acc ON acc.change_id = h.change_id`,
      [JSON.stringify(runs), JSON.stringify(approvals)],
    )) as { change_id: string; head: string; state: string; accepted_at: Date | null }[];
    const by = new Map(rows.map((r) => [r.change_id, r]));
    return changes.map((_, c) => {
      const r = by.get(`c${c}`)!;
      return { state: r.state, head: r.head, acceptedAt: seconds(r.accepted_at) };
    });
  }
  const one = async (runs: Run[]) => (await judge([runs]))[0];
  const d = (outcome: Outcome, at: number, over: Partial<Run> = {}): Run => ({ code: 'H', outcome, at, ...over });

  test('the rule over one commit: groups, sign-offs, holds, missing groups', async () => {
    const judgeGroups = async (
      runs: { service?: string; outcome: Outcome; approval?: Approval }[],
      expect = [] as string[],
    ) => {
      const rows = (await sql.unsafe(
        `WITH dec AS (
           SELECT 's' AS subject, x.seq, 'run-' || x.seq AS id, x.service, 'pr' AS stage, x.outcome,
                  coalesce(x.approval, 'none') AS approval
             FROM ROWS FROM (jsonb_to_recordset($1::text::jsonb) AS (service text, outcome text, approval text))
                  WITH ORDINALITY AS x(service, outcome, approval, seq)
         ),
         expected AS (SELECT 's' AS subject, e AS service, 'pr' AS stage FROM unnest($2::text[]) e),
         acked AS (SELECT 's' AS subject WHERE false),
         ${decisionStateCtes()}
         SELECT state FROM subject_state`,
        [JSON.stringify(runs), expect],
      )) as { state: State }[];
      return rows[0]?.state;
    };
    assert.equal(await judgeGroups([{ outcome: 'failed' }, { outcome: 'passed' }]), 'success');
    assert.equal(await judgeGroups([{ outcome: 'neutral' }]), 'pending', 'nothing judged: a person decides');
    assert.equal(await judgeGroups([{ outcome: 'neutral', approval: 'approved' }]), 'success');
    assert.equal(await judgeGroups([{ outcome: 'failed', approval: 'approved' }]), 'failure');
    assert.equal(await judgeGroups([{ outcome: 'passed', approval: 'rejected' }]), 'failure');
    assert.equal(
      await judgeGroups([
        { service: 'orders', outcome: 'failed' },
        { service: 'payments', outcome: 'passed' },
      ]),
      'failure',
    );
    assert.equal(await judgeGroups([{ service: 'payments', outcome: 'passed' }], ['orders', 'payments']), 'pending');
  });

  test('the review probes', async () => {
    // P1: rejected at 20, approved again at 50: accepted when the rejection was taken back.
    assert.deepEqual(
      await one([
        d('passed', 10, {
          signs: [
            { at: 20, d: 'reject' },
            { at: 50, d: 'approve' },
          ],
        }),
      ]),
      {
        state: 'accepted',
        head: 'H',
        acceptedAt: 50,
      },
    );
    // P2: the old rejected run approved again at 50 lifts its hold over the pass at 10.
    const p2 = await one([
      d('attention', 1, {
        signs: [
          { at: 2, d: 'reject' },
          { at: 50, d: 'approve' },
        ],
      }),
      d('passed', 10),
    ]);
    assert.equal(p2.acceptedAt, 50);
    // P3: a redundant later approval never moves it.
    assert.equal(
      (
        await one([
          d('attention', 1, {
            signs: [
              { at: 5, d: 'approve' },
              { at: 90, d: 'approve' },
            ],
          }),
        ])
      ).acceptedAt,
      5,
    );
    // P4: a newer run approved at 40; a later rejection of the older run does not hold (a newer approval lifts it).
    const p4 = await one([
      d('attention', 1, { signs: [{ at: 60, d: 'reject' }] }),
      d('attention', 2, { signs: [{ at: 40, d: 'approve' }] }),
    ]);
    assert.deepEqual([p4.state, p4.acceptedAt], ['accepted', 40]);
    // P5: a hold survives passing re-runs on the same commit.
    assert.equal(
      (await one([d('attention', 1, { signs: [{ at: 2, d: 'reject' }] }), d('passed', 10), d('passed', 20)])).state,
      'rejected',
    );
    // P6: approving a failed run never lifts a hold.
    const p6 = [
      d('attention', 1, { signs: [{ at: 2, d: 'reject' }] }),
      d('failed', 3, { signs: [{ at: 4, d: 'approve' }] }),
      d('passed', 10),
    ];
    assert.equal((await one(p6)).state, 'rejected');
    // P7: no service is a group of its own.
    assert.equal((await one([d('failed', 0), d('passed', 1)])).state, 'accepted');
    assert.equal((await one([d('failed', 0), d('passed', 1, { service: 'orders' })])).state, 'rejected');
    // P8: a later passing re-run of a group that had cleared never moves it.
    const p8 = [
      d('passed', 10, { service: 'a' }),
      d('attention', 11, { service: 'b', signs: [{ at: 50, d: 'approve' }] }),
      d('passed', 100, { service: 'a' }),
    ];
    assert.equal((await one(p8)).acceptedAt, 50);
    // P9: a late decision for the old commit never moves the head back; the change is judged on the new one.
    const p9 = [
      d('attention', 1, { code: 'OLD', signs: [{ at: 2, d: 'reject' }] }),
      d('passed', 10, { code: 'NEW' }),
      d('passed', 20, { code: 'OLD' }),
    ];
    assert.deepEqual(await one(p9), { state: 'accepted', head: 'NEW', acceptedAt: 10 });
    // ... and a group that decided only on the old commit is waited for on the new one.
    const p9b = [...p9.slice(0, 2), d('passed', 20, { code: 'OLD', service: 'late' })];
    assert.deepEqual(await one(p9b), { state: 'open', head: 'NEW', acceptedAt: null });
    // P10: a rejection on the old commit does not hold the new one.
    assert.deepEqual(await one(p9.slice(0, 2)), { state: 'accepted', head: 'NEW', acceptedAt: 10 });
    // P11: orders failed on the old commit; payments passing on the new one is not enough until orders decides there.
    const p11 = [
      d('failed', 1, { code: 'OLD', service: 'orders' }),
      d('passed', 10, { code: 'NEW', service: 'payments' }),
    ];
    assert.deepEqual(await one(p11), { state: 'open', head: 'NEW', acceptedAt: null });
    assert.deepEqual(await one([...p11, d('passed', 20, { code: 'NEW', service: 'orders' })]), {
      state: 'accepted',
      head: 'NEW',
      acceptedAt: 20,
    });
    // ... or a lead acknowledges orders will not decide there (it was removed).
    const acked = [
      p11[0],
      d('passed', 10, { code: 'NEW', service: 'payments', signs: [{ at: 30, d: 'approve', ack: true }] }),
    ];
    assert.deepEqual(await one(acked), { state: 'accepted', head: 'NEW', acceptedAt: 30 });
    // A gate alone on a new commit moves the head: nothing decided there yet.
    assert.equal((await one([d('passed', 1, { code: 'OLD' }), { code: 'NEW', kind: 'gate', at: 5 }])).state, 'open');
  });

  test('2,000 random histories replayed event by event agree with the rule as written', async () => {
    let seed = 20_261_130;
    const rand = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * n); // the high bits: the low ones cycle
    };
    const pick = <T>(xs: readonly T[]) => xs[rand(xs.length)];
    const histories: Run[][] = Array.from({ length: 2000 }, () => {
      let code = 0;
      return Array.from({ length: 1 + rand(6) }, (_, i) => {
        // The head moves now and then; a late run for an older commit now and then.
        if (rand(4) === 0) code++;
        const onCode = rand(6) === 0 && code > 0 ? code - 1 : code;
        const kind = rand(6) === 0 ? 'gate' : 'decision';
        // Arrival order may differ from completion order (seq).
        const at = i * 1000 + rand(1500);
        let last = at;
        const signs: Sign[] =
          kind === 'gate'
            ? []
            : Array.from({ length: pick([0, 0, 1, 1, 2, 3]) }, () => {
                const sign = pick(['approve', 'reject'] as const);
                last += 1 + rand(3000);
                return { at: last, d: sign, ack: sign === 'approve' && rand(8) === 0 };
              });
        return {
          code: `C${onCode}`,
          kind,
          service: pick([null, 'orders', 'payments'] as const),
          stage: pick(['pr', 'pr', 'merge'] as const),
          outcome: pick(['passed', 'failed', 'attention', 'neutral'] as const),
          at,
          signs,
        };
      });
    });
    const got = await judge(histories);
    const seen = { accepted: 0, open: 0, rejected: 0, moved: 0 };
    histories.forEach((h, i) => {
      const want = expected(h);
      assert.deepEqual(got[i], want, JSON.stringify(h));
      seen[want.state as 'accepted']++;
      if (want.head !== h[h.length - 1].code) seen.moved++;
    });
    for (const [k, n] of Object.entries(seen)) assert.ok(n > 50, `${k} came up ${n} times`);
  });
});
