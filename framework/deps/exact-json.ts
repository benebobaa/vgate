/**
 * JSON for assertions that must not lose what a service wrote: `JSON.parse` turns 12345678901234567890 into
 * 12345678901234567000 and 125000.50 into 125000.5, so a value could compare equal to something it never was.
 * `parseExactJson` returns every number that is not a safe integer (big integers, decimals, exponents) as a
 * `JsonNumber` holding the text written in the document, so its type survives (a string "1234..." is not the number
 * 1234...); safe integers stay numbers. Used by the helpers that parse a payload (memcached, NATS, the secrets
 * helper). Hand-rolled over the text, not a reviver with source access, because the standalone vgate binary runs on a
 * JavaScript engine that does not have it.
 */
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';

/** A JSON number that is not a safe integer, kept exactly as written. Match it with `jsonNumber('10.5')`. */
export class JsonNumber {
  constructor(readonly text: string) {}

  toString(): string {
    return this.text;
  }

  toJSON(): string {
    return this.text;
  }

  [inspect.custom](): string {
    return `JsonNumber(${this.text})`;
  }
}

const NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/** A `JsonNumber` for a match object: the number exactly as the service wrote it (`jsonNumber('125000.50')`). */
export function jsonNumber(text: string): JsonNumber {
  NUMBER.lastIndex = 0;
  if (typeof text !== 'string' || NUMBER.exec(text)?.[0] !== text || /^-?0\d/.test(text))
    throw new Error(`jsonNumber needs a JSON number written as text, such as '10.5' (got ${JSON.stringify(text)})`);
  return new JsonNumber(text);
}

/**
 * Refuses a match value that could never compare as the author means. A JS number that is not a safe integer (10.5,
 * 1e21) is refused because the payload's copy is a `JsonNumber`: write `jsonNumber('10.5')`.
 */
export function assertMatchValue(who: string, key: string, expected: unknown): void {
  if (expected === null || typeof expected === 'string' || typeof expected === 'boolean') return;
  if (expected instanceof JsonNumber) return;
  if (typeof expected === 'number') {
    if (Number.isSafeInteger(expected)) return;
    throw new Error(
      `${who} match.${key} is the number ${String(expected)}, which is not a safe integer: match the exact written ` +
        `number with jsonNumber(${JSON.stringify(Number.isFinite(expected) ? String(expected) : 'text')}) ` +
        `(imported from the exact-json helper) or use a predicate`,
    );
  }
  throw new Error(
    `${who} match.${key} must be a string, number, boolean, jsonNumber(...) or null (use a predicate for anything else)`,
  );
}

/** Type- and value-exact comparison of a parsed payload field with a match value. */
export function matchValueEquals(actual: unknown, expected: unknown): boolean {
  if (expected instanceof JsonNumber) {
    if (actual instanceof JsonNumber) return actual.text === expected.text;
    // jsonNumber('10') for a payload that wrote the safe integer 10.
    return typeof actual === 'number' && String(actual) === expected.text;
  }
  return actual === expected;
}

/** Parses JSON text; throws SyntaxError when it is not JSON. Numbers beyond a safe integer come back as `JsonNumber`. */
export function parseExactJson(text: string): unknown {
  const marker = `\u0000vgate-number:${randomBytes(8).toString('hex')}:`;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      NUMBER.lastIndex = i;
      const token = NUMBER.exec(text)?.[0];
      if (token === undefined) {
        out += c;
        i += 1;
        continue;
      }
      const plainInteger = /^-?\d+$/.test(token);
      // A leading zero (007, 01.5) is not JSON: left as written so JSON.parse refuses it instead of it becoming a string.
      const keep = /^-?0\d/.test(token) || (plainInteger && Number.isSafeInteger(Number(token)));
      out += keep ? token : JSON.stringify(marker + token);
      i += token.length;
    } else {
      out += c;
      i += 1;
    }
  }
  return JSON.parse(out, (_key, value: unknown) =>
    typeof value === 'string' && value.startsWith(marker) ? new JsonNumber(value.slice(marker.length)) : value,
  ) as unknown;
}

/** The parsed payload, or the text itself when it is not JSON (a plain string, binary). */
export function jsonOrText(text: string): unknown {
  try {
    return parseExactJson(text);
  } catch {
    return text;
  }
}
