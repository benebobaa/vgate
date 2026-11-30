/**
 * How the change-level KPIs read. Pure: the page passes the locale tag. A missing number is never shown as zero:
 * a ratio without a denominator is "—", and cost that nobody reported is "not measured", never "$0".
 */
import type { Kpis } from '../api/types.ts';

/** "—" for a ratio the server could not compute (no denominator); else a whole percent. */
export function ratio(tag: string, value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat(tag, { style: 'percent', maximumFractionDigits: 0 }).format(value);
}

/** Review time: minutes under an hour, hours (one decimal) under two days, else days. "—" when unknown. */
export function duration(tag: string, hours: number | null | undefined): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return '—';
  // "2.6h" reads well in English; Indonesian's narrow "2,6 j" does not, so it gets "2,6 jam".
  const unitDisplay = tag.startsWith('id') ? 'long' : 'narrow';
  const unit = (value: number, u: 'minute' | 'hour' | 'day', digits = 0) =>
    new Intl.NumberFormat(tag, { style: 'unit', unit: u, unitDisplay, maximumFractionDigits: digits }).format(value);
  if (hours < 1) return unit(Math.max(1, Math.round(hours * 60)), 'minute');
  if (hours < 48) return unit(Math.round(hours * 10) / 10, 'hour', 1);
  return unit(Math.round((hours / 24) * 10) / 10, 'day', 1);
}

/** US dollars: cents under $10, whole dollars above. */
export function usd(tag: string, value: number): string {
  return new Intl.NumberFormat(tag, {
    style: 'currency',
    currency: 'USD',
    // "$1.08" in both languages: a manager reads the amount, not the ISO code.
    currencyDisplay: 'narrowSymbol',
    maximumFractionDigits: value < 10 ? 2 : 0,
    minimumFractionDigits: value < 10 ? 2 : 0,
  }).format(value);
}

export type CostView =
  | { kind: 'unmeasured' }
  | { kind: 'no-accepted'; totalUsd: number; measured: number }
  | { kind: 'measured'; perChangeUsd: number; totalUsd: number; measured: number };

/** KPI 5 as the tile shows it: never a cost for something nobody measured. */
export function costView(cost: Kpis['cost']): CostView {
  if (!cost || cost.measuredChanges === 0) return { kind: 'unmeasured' };
  if (cost.perAcceptedChangeUsd === null || cost.perAcceptedChangeUsd === undefined)
    return { kind: 'no-accepted', totalUsd: cost.totalUsd, measured: cost.measuredChanges };
  return {
    kind: 'measured',
    perChangeUsd: cost.perAcceptedChangeUsd,
    totalUsd: cost.totalUsd,
    measured: cost.measuredChanges,
  };
}

/** A change's own cost: "not measured" (null) is not the same as free. */
export function changeCost(tag: string, costUsd: number | null | undefined): string | null {
  return costUsd === null || costUsd === undefined ? null : usd(tag, costUsd);
}

/** Whether the weekly series has anything to draw (an all-zero window gets the empty state, not a flat line). */
export function hasActivity(weekly: Kpis['weekly']): boolean {
  return weekly.some((w) => w.changes + w.accepted + w.reworked + w.reverts + w.escapedDefects > 0 || w.costUsd > 0);
}

/**
 * Pages of an activity feed, joined: a change that got a new run between two page fetches moves to the top and
 * would otherwise appear twice. The first (newest) occurrence wins.
 */
export function uniqueById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)));
}
