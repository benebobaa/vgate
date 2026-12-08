/**
 * What may be written to a report or a saved log of a load run (docs/load.md): never a credential the run used, never a
 * card number. k6 prints what a script logs and the app logs what it receives, so both are cleaned before they are
 * saved. Pure.
 */

/** A credential shorter than this is too common a string to cut out of a log without wrecking it. */
const MIN_SECRET = 6;

/** Whether the digits pass the Luhn check, as every real card number does. */
export function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

/** A run of 13 to 19 digits, spaces and dashes allowed between digits, that passes the Luhn check. */
const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;

/**
 * `text` with every secret value replaced by `[redacted]` and every card number by `[card]`. A secret is also looked
 * for in its URL-encoded form, and as the part after a scheme (`Bearer abc` hides `abc` too).
 */
export function redact(text: string, secrets: string[] = []): string {
  const values = new Set<string>();
  const strict = (value: string) =>
    encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  for (const secret of secrets) {
    const after = secret.split(/\s+/).pop() ?? secret;
    for (const form of [secret, after])
      if (form.length >= MIN_SECRET)
        for (const variant of [form, encodeURIComponent(form), strict(form)]) values.add(variant);
  }
  let out = text;
  // Longest first, so a secret that contains another is cut out whole.
  for (const value of [...values].sort((a, b) => b.length - a.length)) out = out.split(value).join('[redacted]');
  return out.replace(CARD, (match) => (luhn(match.replace(/[ -]/g, '')) ? '[card]' : match));
}
