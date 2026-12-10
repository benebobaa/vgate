/**
 * What may appear in an error, a log line, a report or a test attachment (docs/otp.md, "Security"): a one-time code is
 * a secret, a phone number is personal data, a device serial identifies a device. Everything here is deterministic and
 * pure; nothing is ever reversible from its output.
 */
import { createHash } from 'node:crypto';

/** Every run of 4 or more digits becomes asterisks of the same length: `kode 123456` -> `kode ******`. */
export function maskDigits(text: string): string {
  return text.replace(/\d{4,}/g, (run) => '*'.repeat(run.length));
}

/** A phone number with its first three characters (`+62`) and last three digits kept: `+62*******890`. */
export function maskNumber(number: string): string {
  if (number.length <= 7) return '*'.repeat(number.length);
  return `${number.slice(0, 3)}${'*'.repeat(number.length - 6)}${number.slice(-3)}`;
}

/** A device or modem serial as a short SHA-256 prefix: enough to tell two devices apart, no way back to the serial. */
export function serialHash(serial: string): string {
  return createHash('sha256').update(serial).digest('hex').slice(0, 8);
}

/** At most `max` characters, with a marker when something was cut: for a text that goes into an error message. */
export function clip(text: string, max = 80): string {
  return text.length <= max ? text : `${text.slice(0, max)}...`;
}

/** The text of a message as an error may show it: digits masked, whitespace folded, cut short. */
export function maskedText(text: string, max = 80): string {
  return clip(maskDigits(text).replace(/\s+/g, ' ').trim(), max);
}
