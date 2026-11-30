import { describe, expect, it } from 'vitest';
import { ApiError, backoffMs, isRetryable, retryAfter } from '../api/client.ts';
import { niceScale } from '../components/DailyChart.tsx';
import { commitMismatch } from '../pages/run/RunHeader.tsx';
import { enrollCommands } from '../pages/settings/Runners.tsx';
import { formatBytes, formatRelative, shortSha } from './format.ts';
import { STACK_ORDER, TONE_ICON, approvalTone, outcomeTone, severityTone, verdictTone } from './outcome.ts';

describe('outcome mapping', () => {
  it('gives every outcome its own tone and icon', () => {
    for (const o of ['passed', 'failed', 'attention', 'neutral'] as const) expect(outcomeTone(o)).toBe(o);
    expect(new Set(Object.values(TONE_ICON)).size).toBe(Object.keys(TONE_ICON).length);
  });
  it('maps verdict words of every document kind', () => {
    expect(verdictTone('pass')).toBe('passed');
    expect(verdictTone('merge')).toBe('passed');
    expect(verdictTone('auto')).toBe('passed');
    expect(verdictTone('fail')).toBe('failed');
    expect(verdictTone('blocked')).toBe('failed');
    expect(verdictTone('breach')).toBe('failed');
    expect(verdictTone('needs-approval')).toBe('attention');
    expect(verdictTone('regressed')).toBe('attention');
    expect(verdictTone('below')).toBe('attention');
    expect(verdictTone('inconclusive')).toBe('attention');
    expect(verdictTone('not-applicable')).toBe('neutral');
    expect(verdictTone('note')).toBe('neutral');
    expect(verdictTone('something-new')).toBe('attention');
  });
  it('maps resource severities and approvals', () => {
    expect(severityTone('block')).toBe('failed');
    expect(severityTone('approve')).toBe('attention');
    expect(severityTone('note')).toBe('neutral');
    expect(approvalTone('approved')).toBe('passed');
    expect(approvalTone('rejected')).toBe('failed');
    expect(approvalTone('none')).toBe('neutral');
  });
  it('stacks the chart with failures on top', () => {
    expect(STACK_ORDER.at(-1)).toBe('failed');
  });
});

describe('commitMismatch', () => {
  const run = (sha: string | null, ciSha?: string) => ({
    commit: { sha, dirty: false },
    ci: ciSha === undefined ? null : { provider: 'x', sha: ciSha },
  });
  it('flags a CI run that checked out another commit', () => {
    expect(commitMismatch(run('a1b2c3d4e5', '0d1e2f3a4b'))).toEqual({ evidence: 'a1b2c3d', ci: '0d1e2f3' });
  });
  it('accepts abbreviations of the same commit, and says nothing without both', () => {
    expect(commitMismatch(run('a1b2c3d4e5f6', 'a1b2c3d'))).toBeNull();
    expect(commitMismatch(run('a1b2c3d', 'A1B2C3D4E5'))).toBeNull();
    expect(commitMismatch(run(null, 'a1b2c3d'))).toBeNull();
    expect(commitMismatch(run('a1b2c3d'))).toBeNull();
  });
});

describe('blob upload retries', () => {
  it('retries timeouts, rate limits, a busy server and no answer; nothing else', () => {
    for (const status of [0, 408, 429, 503]) expect(isRetryable(new ApiError(status, null)), String(status)).toBe(true);
    for (const status of [400, 401, 403, 404, 409, 413, 500])
      expect(isRetryable(new ApiError(status, null)), String(status)).toBe(false);
  });
  it('backs off 1, 2, 4, 8 s (capped), or as the server asks', () => {
    expect([1, 2, 3, 4, 6].map((n) => backoffMs(n))).toEqual([1000, 2000, 4000, 8000, 15000]);
    const hinted = new ApiError(429, null);
    hinted.retryAfterMs = 3000;
    expect(backoffMs(1, hinted)).toBe(3000);
    expect(retryAfter('7')).toBe(7000);
    expect(retryAfter('Wed, 01 Jan 2031 00:00:10 GMT', Date.parse('Wed, 01 Jan 2031 00:00:00 GMT'))).toBe(10000);
    expect(retryAfter('soon')).toBeUndefined();
  });
});

describe('helpers', () => {
  it('formats in the active locale', () => {
    const now = Date.parse('2026-11-27T10:00:00Z');
    expect(formatRelative('en-GB', '2026-11-27T07:00:00Z', now)).toBe('3 hours ago');
    expect(formatRelative('id-ID', '2026-11-27T07:00:00Z', now)).toBe('3 jam yang lalu');
    expect(formatBytes('en-GB', 1536)).toBe('1.5 kB');
    expect(formatBytes('id-ID', 1536)).toBe('1,5 kB');
    expect(shortSha('3f9c2b1d8e7a')).toBe('3f9c2b1');
  });
  it('builds the runner enrolment commands', () => {
    expect(enrollCommands('https://vgate.tokokopi.example', 'tok')).toEqual({
      machine: 'vgate runner enroll --server https://vgate.tokokopi.example --token tok',
      ci: 'vgate runner enroll --server https://vgate.tokokopi.example --token tok --print-env',
    });
  });
  it('picks a readable chart axis', () => {
    expect(niceScale(8)).toEqual({ max: 8, step: 2 });
    expect(niceScale(0)).toEqual({ max: 4, step: 1 });
    expect(niceScale(37)).toEqual({ max: 40, step: 10 });
  });
});
