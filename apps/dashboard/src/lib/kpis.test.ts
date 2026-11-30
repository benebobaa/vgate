import { describe, expect, it } from 'vitest';
import { changeCost, costView, duration, hasActivity, ratio, uniqueById, usd } from './kpis.ts';

describe('KPI formatting', () => {
  it('shows a missing ratio as a dash, never 0%', () => {
    expect(ratio('en-GB', null)).toBe('—');
    expect(ratio('en-GB', undefined)).toBe('—');
    expect(ratio('en-GB', 0)).toBe('0%');
    expect(ratio('en-GB', 0.256)).toBe('26%');
    expect(ratio('id-ID', 0.5)).toBe('50%');
  });
  it('reads review time in minutes, hours or days', () => {
    expect(duration('en-GB', null)).toBe('—');
    expect(duration('en-GB', 0)).toBe('1m');
    expect(duration('en-GB', 0.25)).toBe('15m');
    expect(duration('en-GB', 3.44)).toBe('3.4h');
    expect(duration('en-GB', 72)).toBe('3d');
    expect(duration('id-ID', 3.44)).toBe('3,4 jam');
  });
  it('formats dollars with cents only for small amounts', () => {
    expect(usd('en-GB', 1.234)).toBe('$1.23');
    expect(usd('id-ID', 1.234)).toBe('$1,23');
    expect(usd('en-US', 1.234)).toBe('$1.23');
    expect(usd('en-US', 123.4)).toBe('$123');
  });
  it('never turns an unmeasured cost into $0', () => {
    expect(costView({ totalUsd: 0, perAcceptedChangeUsd: null, measuredChanges: 0 })).toEqual({ kind: 'unmeasured' });
    // Even a server that sent 0 with nothing measured reads as unmeasured.
    expect(costView({ totalUsd: 0, perAcceptedChangeUsd: 0, measuredChanges: 0 })).toEqual({ kind: 'unmeasured' });
    expect(costView({ totalUsd: 4.2, perAcceptedChangeUsd: null, measuredChanges: 2 })).toEqual({
      kind: 'no-accepted',
      totalUsd: 4.2,
      measured: 2,
    });
    expect(costView({ totalUsd: 4.2, perAcceptedChangeUsd: 2.1, measuredChanges: 2 })).toEqual({
      kind: 'measured',
      perChangeUsd: 2.1,
      totalUsd: 4.2,
      measured: 2,
    });
    expect(changeCost('en-US', null)).toBeNull();
    expect(changeCost('en-US', 0)).toBe('$0.00');
  });
  it('knows an empty window from a quiet one', () => {
    const week = {
      weekStart: '2026-11-23',
      changes: 0,
      accepted: 0,
      reworked: 0,
      reverts: 0,
      escapedDefects: 0,
      costUsd: 0,
    };
    expect(hasActivity([week, week])).toBe(false);
    expect(hasActivity([week, { ...week, escapedDefects: 1 }])).toBe(true);
  });
});

describe('the changes feed', () => {
  it('keeps the first (newest) occurrence when a change moved between page fetches', () => {
    const page1 = [
      { id: 'pr-3', n: 1 },
      { id: 'pr-2', n: 1 },
    ];
    const page2 = [
      { id: 'pr-2', n: 2 },
      { id: 'pr-1', n: 2 },
    ];
    expect(uniqueById([...page1, ...page2])).toEqual([
      { id: 'pr-3', n: 1 },
      { id: 'pr-2', n: 1 },
      { id: 'pr-1', n: 2 },
    ]);
  });
});
