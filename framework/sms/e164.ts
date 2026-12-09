/**
 * A phone number as the SMS sink and the SIM agent take it: E.164 form, a `+` and 8 to 15 digits (ITU-T E.164 allows 15
 * digits at most; the lower bound only keeps out obvious typos). Erasable TypeScript with no imports: the sink container
 * runs this file as it is (framework/env/catalog/sms-sink.ts).
 */
const E164 = /^\+[0-9]{8,15}$/;

export function isE164(value: unknown): boolean {
  return typeof value === 'string' && E164.test(value);
}

export const E164_RULE = 'an E.164 number: a "+" and 8 to 15 digits';
