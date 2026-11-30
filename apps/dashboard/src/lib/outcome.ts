/**
 * One mapping from what evidence concluded to how it looks, used everywhere: list badges, run headers, chart bars,
 * finding severities. Colour is never the only signal: every tone has an icon and a word.
 */
import { OUTCOMES, outcomeOf } from '@vgate/schema';
import type { Outcome } from '../api/types.ts';

export type Tone = 'passed' | 'failed' | 'attention' | 'neutral' | 'info';
export type IconName = 'check' | 'cross' | 'alert' | 'dash' | 'info';

export const OUTCOME_ORDER: readonly Outcome[] = OUTCOMES;

/** Chart stacking order, bottom to top: the good news at the base, failures on top where the eye lands. */
export const STACK_ORDER: readonly Outcome[] = ['passed', 'neutral', 'attention', 'failed'];

export const TONE_ICON: Record<Tone, IconName> = {
  passed: 'check',
  failed: 'cross',
  attention: 'alert',
  neutral: 'dash',
  info: 'info',
};

export function outcomeTone(outcome: Outcome): Tone {
  return outcome;
}

/** A vgate verdict word (any document kind) to a tone: outcomeOf from packages/schema/bundle.ts, plus a few words. */
export function verdictTone(verdict: string): Tone {
  const v = verdict.toLowerCase();
  if (['note', 'not-required'].includes(v)) return 'neutral';
  return outcomeOf(v);
}

/** Resource-finding severities: block blocks the merge, approve needs a person, note only informs. */
export function severityTone(severity: 'block' | 'approve' | 'note'): Tone {
  return severity === 'block' ? 'failed' : severity === 'approve' ? 'attention' : 'neutral';
}

export function approvalTone(approval: 'none' | 'approved' | 'rejected'): Tone {
  return approval === 'approved' ? 'passed' : approval === 'rejected' ? 'failed' : 'neutral';
}
