/**
 * The shared decision rule (src/decisions.ts), the one SQL the GitHub status, a change's state, its acceptance time and
 * the KPIs all read: named cases, the review's probes, agents' verification runs (docs/agents.md), then random histories
 * replayed event by event against a plain statement of the rule (docs/platform.md).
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
  kind?: 'decision' | 'gate' | 'verification' | 'reproduction';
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

const kindOf = (r: Run) => r.kind ?? 'decision';

/**
 * The rule, as docs/platform.md and docs/agents.md state it, for a change's head `head` at the moment just before `t`.
 * Decision and verification runs are judged, each kind its own groups; only decisions are expected on a new head, and
 * a head with no decision group (present or missing) waits.
 */
function stateAt(runs: Run[], head: string, t: number): State | 'none' {
  const arrived = runs.map((r, i) => ({ r, seq: i + 1 })).filter((x) => x.r.at < t);
  const decisions = arrived.filter((x) => kindOf(x.r) === 'decision');
  const judged = arrived.filter((x) => ['decision', 'verification'].includes(kindOf(x.r)));
  const key = (r: Run) => `${kindOf(r)}|${r.service ?? ''}|${r.stage ?? 'pr'}`;
  const onHead = judged.filter((x) => x.r.code === head);
  const groups = new Map<string, { r: Run; seq: number; approval: Approval }[]>();
  for (const x of onHead)
    groups.set(key(x.r), [...(groups.get(key(x.r)) ?? []), { ...x, approval: approvalAt(x.r, t) }]);
  const acked = onHead.some((x) => (x.r.signs ?? []).some((s) => s.ack && s.at < t));
  const states: State[] = [...groups.values()].map((g) => {
    const latest = g[g.length - 1];
    const kind = kindOf(latest.r);
    const rejected = Math.max(0, ...g.filter((x) => x.approval === 'rejected').map((x) => x.seq));
    const lift = Math.max(
      0,
      ...g
        .filter((x) => x.approval === 'approved' && (x.r.outcome !== 'failed' || kind === 'verification'))
        .map((x) => x.seq),
    );
    const unapprovedFailedVerify =
      kind === 'verification' && g.some((x) => x.r.outcome === 'failed' && x.approval !== 'approved');
    if ((kind === 'decision' && latest.r.outcome === 'failed') || unapprovedFailedVerify || rejected > lift)
      return 'failure';
    if (latest.r.outcome === 'passed' || latest.approval === 'approved') return 'success';
    return 'pending';
  });
  const expected = new Set(decisions.map((x) => key(x.r)));
  for (const k of expected) if (!groups.has(k) && !acked) states.push('pending');
  if (groups.size > 0 && !onHead.some((x) => kindOf(x.r) === 'decision')) states.push('pending');
  if (states.length === 0) return 'none';
  return states.includes('failure') ? 'failure' : states.includes('pending') ? 'pending' : 'success';
}

/** The head: the newest commit, the one whose first run (reproductions aside) is latest in completion order. */
function headOf(runs: Run[]): string {
  const first = new Map<string, number>();
  runs.forEach((r, i) => kindOf(r) === 'reproduction' || first.has(r.code) || first.set(r.code, i));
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
      runs: { kind?: 'decision' | 'verification'; service?: string; outcome: Outcome; approval?: Approval }[],
      expect = [] as string[],
    ) => {
      const rows = (await sql.unsafe(
        `WITH dec AS (
           SELECT 's' AS subject, x.seq, 'run-' || x.seq AS id, coalesce(x.kind, 'decision') AS kind, x.service,
                  'pr' AS stage, x.outcome, coalesce(x.approval, 'none') AS approval
             FROM ROWS FROM (jsonb_to_recordset($1::text::jsonb) AS (kind text, service text, outcome text,
                                                                     approval text))
                  WITH ORDINALITY AS x(kind, service, outcome, approval, seq)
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
    // An agent's verification is a group of its own: a proven regression blocks, notes wait, a pass is only clear.
    const v = (outcome: Outcome, approval?: Approval) => ({ kind: 'verification' as const, outcome, approval });
    assert.equal(await judgeGroups([{ outcome: 'passed' }, v('failed')]), 'failure');
    assert.equal(await judgeGroups([{ outcome: 'passed' }, v('attention')]), 'pending');
    assert.equal(await judgeGroups([{ outcome: 'passed' }, v('attention', 'approved')]), 'success');
    assert.equal(await judgeGroups([{ outcome: 'passed' }, v('passed')]), 'success');
    assert.equal(await judgeGroups([{ outcome: 'failed' }, v('passed')]), 'failure', 'a pass never turns red green');
    // ... and never stands in for a decision.
    assert.equal(await judgeGroups([v('passed')]), 'pending');
    assert.equal(await judgeGroups([v('failed')]), 'failure');
    // C2: an evidence-backed failed verification holds the group blocked on the same head even if a later verification
    // passes; only approving the failed verification run (human overrule) clears it. Failed decisions still never clear.
    assert.equal(await judgeGroups([{ outcome: 'passed' }, v('failed'), v('passed')]), 'failure');
    assert.equal(await judgeGroups([{ outcome: 'passed' }, v('failed'), v('passed', 'approved')]), 'failure');
    assert.equal(await judgeGroups([{ outcome: 'passed' }, v('failed', 'approved')]), 'success');
    assert.equal(await judgeGroups([{ outcome: 'passed' }, v('failed', 'approved'), v('passed')]), 'success');
    assert.equal(await judgeGroups([{ outcome: 'passed' }, v('failed', 'approved'), v('attention')]), 'pending');
    assert.equal(await judgeGroups([{ outcome: 'failed', approval: 'approved' }]), 'failure');
    // A later decision and verification of the same service are different groups.
    assert.equal(
      await judgeGroups([
        { service: 'orders', outcome: 'failed' },
        { ...v('passed'), service: 'orders' },
      ]),
      'failure',
    );
  });

  test("agents' verification runs on a change (docs/agents.md)", async () => {
    const v = (outcome: Outcome, at: number, over: Partial<Run> = {}): Run =>
      d(outcome, at, { kind: 'verification', ...over });
    // A regression the agent proved blocks a change its decision passed.
    assert.equal((await one([d('passed', 10), v('failed', 20)])).state, 'rejected');
    // Notes wait for a person; a sign-off clears them, and acceptance dates from it.
    assert.deepEqual(await one([d('passed', 10), v('attention', 20)]), { state: 'open', head: 'H', acceptedAt: null });
    assert.deepEqual(await one([d('passed', 10), v('attention', 20, { signs: [{ at: 50, d: 'approve' }] })]), {
      state: 'accepted',
      head: 'H',
      acceptedAt: 50,
    });
    // A pass adds nothing: accepted when the decision passed, at the decision.
    assert.deepEqual(await one([d('passed', 10), v('passed', 20)]), { state: 'accepted', head: 'H', acceptedAt: 10 });
    // Alone it decides nothing.
    assert.equal((await one([v('passed', 10)])).state, 'open');
    // C2: PASS after FAIL on the same head stays rejected; overruling the failed verification run clears it, and
    // acceptedAt dates from that overrule.
    assert.equal((await one([d('passed', 10), v('failed', 20), v('passed', 30)])).state, 'rejected');
    assert.deepEqual(
      await one([d('passed', 10), v('failed', 20, { signs: [{ at: 50, d: 'approve' }] }), v('passed', 30)]),
      { state: 'accepted', head: 'H', acceptedAt: 50 },
    );
    assert.deepEqual(await one([d('passed', 10), v('failed', 20, { signs: [{ at: 50, d: 'approve' }] })]), {
      state: 'accepted',
      head: 'H',
      acceptedAt: 50,
    });
    // A failed verification of an older commit holds nothing on the new head: it is never expected.
    assert.deepEqual(
      await one([d('passed', 1, { code: 'OLD' }), v('failed', 2, { code: 'OLD' }), d('passed', 10, { code: 'NEW' })]),
      {
        state: 'accepted',
        head: 'NEW',
        acceptedAt: 10,
      },
    );
    // A reproduction is not a verdict on a change: ignored, and it never moves the head.
    assert.deepEqual(
      await one([d('passed', 10), { code: 'OTHER', kind: 'reproduction', outcome: 'attention', at: 20 }]),
      {
        state: 'accepted',
        head: 'H',
        acceptedAt: 10,
      },
    );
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
        const roll = rand(10);
        const kind =
          i === 0 || roll > 3 ? 'decision' : roll === 0 ? 'gate' : roll === 1 ? 'reproduction' : 'verification';
        // Arrival order may differ from completion order (seq).
        const at = i * 1000 + rand(1500);
        let last = at;
        const signs: Sign[] =
          kind === 'gate' || kind === 'reproduction'
            ? []
            : Array.from({ length: pick([0, 0, 1, 1, 2, 3]) }, () => {
                const sign = pick(['approve', 'reject'] as const);
                last += 1 + rand(3000);
                return { at: last, d: sign, ack: kind === 'decision' && sign === 'approve' && rand(8) === 0 };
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
