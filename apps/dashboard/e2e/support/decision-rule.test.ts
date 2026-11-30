/** The mock's copy of the server's decision rule (apps/server/src/decisions.ts) behaves as docs/platform.md says. */
import { describe, expect, it } from 'vitest';
import type { RunDetail } from '../../src/api/types.ts';
import { decisionState } from './mock-api.ts';

let clock = 0;
function decision(
  outcome: RunDetail['outcome'],
  approval: RunDetail['approval'] = 'none',
  opts: { service?: string; stage?: string; sha?: string } = {},
): RunDetail {
  clock += 1;
  const at = new Date(Date.UTC(2026, 10, 1, 0, clock)).toISOString();
  const signedAt = new Date(Date.UTC(2026, 10, 1, 0, clock, 30)).toISOString();
  return {
    id: `run-${clock}`,
    kind: 'decision',
    origin: { type: 'runner', runner: 'ci' },
    outcome,
    approval,
    service: opts.service ?? null,
    stage: opts.stage ?? 'pr',
    commit: { sha: opts.sha ?? 'a'.repeat(40), dirty: false },
    pullRequest: { number: 1, headSha: opts.sha ?? 'a'.repeat(40) },
    receivedAt: at,
    approvals:
      approval === 'none'
        ? []
        : [
            {
              id: `a-${clock}`,
              decision: approval === 'approved' ? 'approve' : 'reject',
              user: { id: 'u', name: 'U' },
              at: signedAt,
            },
          ],
  } as unknown as RunDetail;
}

describe('the decision rule', () => {
  it('no decision yet: open', () => {
    expect(decisionState([]).state).toBe('open');
  });
  it('passed, or approved after it needed a person (attention or neutral): accepted', () => {
    expect(decisionState([decision('passed')]).state).toBe('accepted');
    expect(decisionState([decision('attention', 'approved')]).state).toBe('accepted');
    expect(decisionState([decision('neutral', 'approved')]).state).toBe('accepted');
  });
  it('needing a person without a sign-off keeps it open, neutral included', () => {
    expect(decisionState([decision('attention')]).state).toBe('open');
    expect(decisionState([decision('neutral')]).state).toBe('open');
  });
  it('an approval never overrides a failure; a rejection rejects even a pass', () => {
    expect(decisionState([decision('failed', 'approved')]).state).toBe('rejected');
    expect(decisionState([decision('passed', 'rejected')]).state).toBe('rejected');
  });
  it('a rejection holds until a newer decision is approved, or the rejected run is approved again', () => {
    const rejected = decision('attention', 'rejected');
    expect(decisionState([rejected, decision('passed')]).state).toBe('rejected');
    expect(decisionState([rejected, decision('attention', 'approved')]).state).toBe('accepted');
    // Approving a failed run never lifts it.
    expect(decisionState([decision('attention', 'rejected'), decision('failed', 'approved')]).state).toBe('rejected');
    // The rejected run approved again (its latest sign-off is now an approval).
    expect(decisionState([decision('attention', 'approved')]).state).toBe('accepted');
  });
  it('every service and stage must clear: a pass in one never hides a failure in another', () => {
    expect(
      decisionState([
        decision('failed', 'none', { service: 'orders' }),
        decision('passed', 'none', { service: 'payments' }),
      ]).state,
    ).toBe('rejected');
    expect(
      decisionState([decision('attention', 'none', { stage: 'uat' }), decision('passed', 'none', { stage: 'pr' })])
        .state,
    ).toBe('open');
  });
  it('only the current head counts: a failure on an older commit does not hold a newer one back', () => {
    const old = decision('failed', 'none', { sha: 'b'.repeat(40) });
    const fresh = decision('passed', 'none', { sha: 'c'.repeat(40) });
    const result = decisionState([old, fresh]);
    expect(result.state).toBe('accepted');
    expect(result.acceptedAt).toBe(fresh.receivedAt);
  });

  it('a service that decided on an earlier commit but not on the head keeps the change waiting', () => {
    const older = decision('passed', 'none', { service: 'orders', sha: 'b'.repeat(40) });
    const head = decision('passed', 'none', { service: 'payments', sha: 'c'.repeat(40) });
    const result = decisionState([older, head]);
    expect(result.state).toBe('open');
    expect(result.head?.sha).toBe('c'.repeat(40));
    expect(result.head?.groups.find((g) => g.service === 'orders')).toMatchObject({ state: 'missing', runId: null });
    expect(result.head?.groups.find((g) => g.service === 'payments')).toMatchObject({ state: 'clear', runId: head.id });
    expect(result.head?.acknowledgeable).toBe(true);
  });
  it('an acknowledgement on the latest decision of the head clears the missing ones', () => {
    const older = decision('passed', 'none', { service: 'orders', sha: 'b'.repeat(40) });
    const head = decision('passed', 'approved', { service: 'payments', sha: 'c'.repeat(40) });
    (head.approvals[0] as { acknowledgesMissing?: boolean }).acknowledgesMissing = true;
    expect(decisionState([older, head]).state).toBe('accepted');
  });
  it('missing groups are not acknowledgeable while another group still needs a person', () => {
    const older = decision('passed', 'none', { service: 'orders', sha: 'b'.repeat(40) });
    const head = decision('attention', 'none', { service: 'payments', sha: 'c'.repeat(40) });
    expect(decisionState([older, head]).head?.acknowledgeable).toBe(false);
  });
  it('the head is the commit that first appeared last: a late run for an older commit never moves it back', () => {
    const a = decision('passed', 'none', { sha: 'a'.repeat(40) });
    const b = decision('passed', 'none', { sha: 'b'.repeat(40) });
    const lateForA = decision('failed', 'none', { sha: 'a'.repeat(40) });
    const result = decisionState([a, b, lateForA]);
    expect(result.head?.sha).toBe('b'.repeat(40));
    expect(result.state).toBe('accepted');
  });
});
