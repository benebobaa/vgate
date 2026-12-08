import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MARK_LEAD_MS, percentile, Recorder } from './stats.ts';

const recorder = (patch = {}) =>
  new Recorder({ windowMs: 10_000, graceMs: 2_000, ok: (status) => status < 400, ...patch });

describe('percentile', () => {
  it('is the nearest rank: a value that was measured', () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(sorted, 50), 50);
    assert.equal(percentile(sorted, 95), 95);
    assert.equal(percentile(sorted, 99), 99);
    assert.equal(percentile(sorted, 100), 100);
    assert.equal(percentile([7], 99), 7);
    assert.ok(Number.isNaN(percentile([], 50)));
  });
});

describe('the measured window', () => {
  it('counts nothing before the marker, and counts it as before', () => {
    const r = recorder();
    r.arrive(1, 1000);
    r.finish(1, 1010, { status: 200 });
    const result = r.finalize(2000, false);
    assert.equal(result.marked, false);
    assert.equal(result.requests, 0);
    assert.equal(result.before, 1);
    assert.equal(result.complete, false, 'no window, never complete');
    assert.equal(result.latencyMs, null);
  });
  it('opens at the marker (a hair earlier) and closes after the declared width', () => {
    const r = recorder();
    r.arrive(1, 4_000); // the warm-up
    assert.equal(r.mark(5_000), true);
    r.arrive(2, 5_000 - MARK_LEAD_MS - 1); // just before the window
    r.arrive(3, 5_000 - MARK_LEAD_MS); // the first instant of the window
    r.arrive(4, 5_000 - MARK_LEAD_MS + 10_000); // the last instant
    r.arrive(5, 5_000 - MARK_LEAD_MS + 10_001); // after
    for (const id of [3, 4]) r.finish(id, 15_000, { status: 200 });
    const result = r.finalize(17_000, true);
    assert.deepEqual([result.before, result.requests, result.after], [2, 2, 1]);
    assert.equal(r.deadline, 5_000 - MARK_LEAD_MS + 10_000 + 2_000);
  });
  it('the first marker wins: a script that calls it again moves nothing', () => {
    const r = recorder();
    assert.equal(r.mark(5_000), true);
    assert.equal(r.mark(9_000), false);
    assert.equal(r.finalize(20_000, true).markedAt, 5_000);
  });
});

describe('what counts as an error', () => {
  const finishWith = (outcome: Parameters<Recorder['finish']>[2], ok?: (s: number) => boolean) => {
    const r = recorder(ok ? { ok } : {});
    r.mark(0);
    r.arrive(1, 100);
    r.finish(1, 150, outcome);
    return r.finalize(20_000, true);
  };
  it('a status below 400 is fine by default; 400 and above is an error', () => {
    assert.equal(finishWith({ status: 200 }).errors.status, 0);
    assert.equal(finishWith({ status: 302 }).errors.status, 0);
    assert.equal(finishWith({ status: 404 }).errors.status, 1, '4xx is an error unless it is expected');
    assert.equal(finishWith({ status: 503 }).errors.status, 1);
  });
  it('with expected statuses, exactly those are fine', () => {
    const ok = (s: number) => [200, 404].includes(s);
    assert.equal(finishWith({ status: 404 }, ok).errors.status, 0);
    assert.equal(finishWith({ status: 500 }, ok).errors.status, 1);
    assert.equal(finishWith({ status: 302 }, ok).errors.status, 1);
  });
  it('a connection error and a caller that gave up are errors with their own counters', () => {
    assert.equal(finishWith({ error: 'upstream' }).errors.upstream, 1);
    assert.equal(finishWith({ error: 'aborted' }).errors.aborted, 1);
  });
  it('a request with no answer at the end is an error with the time it waited as its latency', () => {
    const r = recorder();
    r.mark(0);
    r.arrive(1, 100);
    r.arrive(2, 200);
    r.finish(1, 130, { status: 200 });
    const result = r.finalize(12_100, true);
    assert.equal(result.errors.unanswered, 1);
    assert.equal(result.requests, 2);
    assert.deepEqual(result.latencyMs, { p50: 30, p95: 11_900, p99: 11_900, max: 11_900 });
  });
  it('counts the statuses it saw', () => {
    const r = recorder();
    r.mark(0);
    for (const [id, status] of [
      [1, 200],
      [2, 200],
      [3, 500],
    ] as const) {
      r.arrive(id, 100 + id);
      r.finish(id, 120 + id, { status });
    }
    assert.deepEqual(r.finalize(20_000, true).statuses, { '200': 2, '500': 1 });
  });
});

describe('closing the book', () => {
  it('a window that has elapsed is whole for a signal that comes before the grace ends', () => {
    const r = recorder();
    assert.equal(r.windowElapsed(1_000), false, 'no marker, no window');
    r.mark(5_000);
    assert.equal(r.windowElapsed(5_000 - MARK_LEAD_MS + 9_999), false);
    assert.equal(r.windowElapsed(5_000 - MARK_LEAD_MS + 10_000), true);
  });
  it('is idempotent: the first figures stand, later requests change nothing', () => {
    const r = recorder();
    r.mark(0);
    r.arrive(1, 100);
    const first = r.finalize(12_100, true);
    r.arrive(2, 200);
    r.finish(1, 12_200, { status: 200 });
    assert.deepEqual(r.finalize(30_000, false), first);
    assert.equal(r.finalized, true);
  });
  it('a result cut short by a signal is not complete', () => {
    const r = recorder();
    r.mark(0);
    r.arrive(1, 100);
    assert.equal(r.finalize(3_000, false).complete, false);
  });
  it('ignores the end of a request it never counted', () => {
    const r = recorder();
    r.mark(0);
    r.finish(99, 100, { status: 500 });
    assert.equal(r.finalize(20_000, true).errors.status, 0);
  });
});
