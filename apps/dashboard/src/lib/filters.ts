/**
 * The runs list's filters live in the URL, so a filtered view can be shared and survives a reload. Only known keys
 * and valid enum values are read back; anything else in the query string is dropped.
 */
import { BUNDLE_KINDS, OUTCOMES } from '@vgate/schema';
import type { RunFilters } from '../api/types.ts';

export type FilterKey = 'service' | 'stage' | 'kind' | 'outcome' | 'branch' | 'commit' | 'origin' | 'approval';
export type Filters = Pick<RunFilters, FilterKey>;

export const FILTER_KEYS: readonly FilterKey[] = [
  'service',
  'stage',
  'kind',
  'outcome',
  'branch',
  'commit',
  'origin',
  'approval',
];

export const ORIGINS = ['runner', 'manual'] as const;
export const APPROVALS = ['none', 'approved', 'rejected'] as const;

const oneOf = <T extends string>(values: readonly T[], value: string | null): T | undefined =>
  value !== null && (values as readonly string[]).includes(value) ? (value as T) : undefined;

const text = (value: string | null, max = 200): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
};

export function filtersFromSearch(params: URLSearchParams): Filters {
  const commit = text(params.get('commit'), 64)?.toLowerCase();
  const filters: Filters = {
    service: text(params.get('service')),
    stage: text(params.get('stage')),
    kind: oneOf(BUNDLE_KINDS, params.get('kind')),
    outcome: oneOf(OUTCOMES, params.get('outcome')),
    branch: text(params.get('branch'), 255),
    commit: commit && /^[0-9a-f]{7,64}$/.test(commit) ? commit : undefined,
    origin: oneOf(ORIGINS, params.get('origin')),
    approval: oneOf(APPROVALS, params.get('approval')),
  };
  return compact(filters);
}

/** The query string for a set of filters, keys in a stable order, empty values left out. */
export function searchFromFilters(filters: Filters): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of FILTER_KEYS) {
    const value = filters[key];
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return params;
}

export function compact(filters: Filters): Filters {
  const out: Filters = {};
  for (const key of FILTER_KEYS) {
    const value = filters[key];
    if (value !== undefined && value !== '') (out as Record<string, string>)[key] = value;
  }
  return out;
}

export function activeCount(filters: Filters): number {
  return Object.keys(compact(filters)).length;
}
