import { describe, expect, it } from 'vitest';
import { activeCount, filtersFromSearch, searchFromFilters } from './filters.ts';

describe('run filters in the URL', () => {
  it('round-trips every filter', () => {
    const filters = {
      service: 'orders',
      stage: 'uat',
      kind: 'gate' as const,
      outcome: 'failed' as const,
      branch: 'release/2026.11',
      commit: 'abcdef1',
      origin: 'manual' as const,
      approval: 'none' as const,
    };
    const search = searchFromFilters(filters);
    expect(search.toString()).toBe(
      'service=orders&stage=uat&kind=gate&outcome=failed&branch=release%2F2026.11&commit=abcdef1&origin=manual&approval=none',
    );
    expect(filtersFromSearch(new URLSearchParams(search))).toEqual(filters);
  });

  it('drops unknown keys, bad enum values and short commit prefixes', () => {
    const f = filtersFromSearch(
      new URLSearchParams('outcome=great&kind=nope&origin=robot&commit=abc&foo=1&service=%20%20'),
    );
    expect(f).toEqual({});
  });

  it('lower-cases a commit prefix', () => {
    expect(filtersFromSearch(new URLSearchParams('commit=ABCDEF12')).commit).toBe('abcdef12');
  });

  it('leaves empty values out of the URL and the count', () => {
    expect(searchFromFilters({ service: '', outcome: 'passed' }).toString()).toBe('outcome=passed');
    expect(activeCount({ service: '', outcome: 'passed', stage: undefined })).toBe(1);
  });
});
