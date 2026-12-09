/** The verdict's `mobile` facts and the rules that turn them into pass or fail (docs/mobile.md, "vgate gate"). */
import { HARDWARE_NOT_SELECTED, type MobileConfig, type MobileFacts, type MobileFinding } from './types.ts';

/** The most findings the verdict's facts carry; the rest are in reports/mobile/findings.jsonl. */
export const FACT_FINDINGS = 20;

export function buildFacts(
  devices: MobileFacts['devices'],
  flows: MobileFacts['flows'],
  findings: MobileFinding[],
  notes: string[] = [],
): MobileFacts {
  return {
    devices,
    flows,
    crashes: findings.filter((f) => f.kind === 'crash').length,
    anrs: findings.filter((f) => f.kind === 'anr').length,
    a11y: findings.filter((f) => f.kind === 'a11y').length,
    findings: findings.slice(0, FACT_FINDINGS),
    ...(notes.length > 0 ? { notes } : {}),
  };
}

export interface MobileJudgement {
  pass: boolean;
  /** Why not, one line each (empty on a pass). */
  reasons: string[];
}

/**
 * The verdict passes only when every runnable device ran, every flow passed on every device that ran, none of the
 * `failOn` kinds was recorded, no finding of an enabled a11y rule was recorded, and at least one flow ran (a gate that
 * ran nothing verified nothing). Only devices marked `skipped` (unsupported host platform, unselected via
 * VGATE_MOBILE_PLATFORMS, or a real device that was not selected) may be not run without failing.
 */
export function judgeMobile(facts: MobileFacts, config: Pick<MobileConfig, 'failOn'>): MobileJudgement {
  const reasons: string[] = [];
  for (const device of facts.devices.filter((d) => !d.ran && !d.skipped))
    reasons.push(`${device.platform} ${device.name} did not run: ${device.reason ?? 'device failed'}`);
  const bad = facts.flows.filter((f) => f.result !== 'pass');
  if (facts.flows.length === 0) reasons.push('no flow ran');
  if (bad.length > 0) reasons.push(`${bad.length} of ${facts.flows.length} flow runs did not pass`);
  if (config.failOn.includes('crash') && facts.crashes > 0) reasons.push(`${facts.crashes} app crashes`);
  if (config.failOn.includes('anr') && facts.anrs > 0) reasons.push(`${facts.anrs} ANRs`);
  if (facts.a11y > 0) reasons.push(`${facts.a11y} accessibility findings`);
  return { pass: reasons.length === 0, reasons };
}

/** A real device the run did not select: hardware is opt-in, so it is neither a failure nor a gap in the gate. */
export const hardwareNotSelected = (device: MobileFacts['devices'][number]): boolean =>
  device.hardware === true && device.skipped === true && device.reason === HARDWARE_NOT_SELECTED;

/**
 * Whether the run selected real devices: some real device of the facts was run or was meant to run. A verdict whose
 * every real device is `hardware not selected` made no claim about hardware.
 */
export const hardwareSelectedIn = (facts: MobileFacts): boolean =>
  facts.devices.some((d) => d.hardware === true && !hardwareNotSelected(d));

/**
 * Every declared platform ran: every declared device booted and was driven. A real device that was not selected is
 * the one exception (hardware is opt-in: a PR gate without it stays complete); one that was selected and did not run
 * is not.
 */
export const mobileRanEverything = (facts: MobileFacts): boolean =>
  facts.devices.every((d) => d.ran || hardwareNotSelected(d));
