/**
 * What a value of a field or column may be, shared by fixed-width fields and CSV columns. A value is always a string:
 * numbers are canonical decimals ('123.45'), dates are written as their pattern says. `checkValue` says why a value
 * does not fit its rule, or nothing when it does.
 */
import { parseDecimal } from './decimal.ts';

export type ValueType = 'text' | 'number' | 'date' | 'code';

export const VALUE_TYPES: readonly ValueType[] = ['text', 'number', 'date', 'code'];

export interface ValueRule {
  type: ValueType;
  /** A blank value is refused when true. */
  required: boolean;
  /** number: fraction digits (implied in fixed-width files, written in CSV). */
  scale: number;
  /** number: whether `-` is allowed. */
  signed: boolean;
  /** date: the pattern (YYYY MM DD HH mm ss and separators). */
  datePattern?: string;
  /** text and code: the value must match all of it. */
  regex?: RegExp;
  /** The values allowed, in canonical form. */
  enum?: string[];
}

/** Whether `text` has a control character: C0 (which includes line breaks and tabs) or DEL. */
export function hasControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
const TOKEN = /YYYY|MM|DD|HH|mm|ss/y;
const SEPARATORS = '-/.: T';

interface DateToken {
  token?: 'YYYY' | 'MM' | 'DD' | 'HH' | 'mm' | 'ss';
  literal?: string;
}

function tokenize(pattern: string): DateToken[] | string {
  const tokens: DateToken[] = [];
  let at = 0;
  while (at < pattern.length) {
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(pattern);
    if (match) {
      tokens.push({ token: match[0] as DateToken['token'] });
      at += match[0].length;
    } else if (SEPARATORS.includes(pattern[at])) {
      tokens.push({ literal: pattern[at] });
      at += 1;
    } else
      return `date pattern ${JSON.stringify(pattern)}: unknown character ${JSON.stringify(pattern[at])} at ${at + 1}`;
  }
  return tokens;
}

/** Why a date pattern is not usable, or undefined. Needs YYYY, MM and DD once each; HH, mm, ss optionally. */
export function checkDatePattern(pattern: string): string | undefined {
  const tokens = tokenize(pattern);
  if (typeof tokens === 'string') return tokens;
  const count = (token: string) => tokens.filter((t) => t.token === token).length;
  for (const required of ['YYYY', 'MM', 'DD'])
    if (count(required) !== 1) return `date pattern ${JSON.stringify(pattern)} must contain ${required} exactly once`;
  for (const optional of ['HH', 'mm', 'ss'])
    if (count(optional) > 1) return `date pattern ${JSON.stringify(pattern)} contains ${optional} twice`;
  if ((count('ss') === 1 && count('mm') === 0) || (count('mm') === 1 && count('HH') === 0))
    return `date pattern ${JSON.stringify(pattern)}: a time needs HH before mm and mm before ss`;
  return undefined;
}

/** The number of characters a value of this date pattern has (every token and separator is one byte wide). */
export const datePatternLength = (pattern: string): number => pattern.length;

const leap = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Why `value` is not a real date or time in `pattern`, or undefined. */
export function checkDate(value: string, pattern: string): string | undefined {
  const tokens = tokenize(pattern);
  if (typeof tokens === 'string') return tokens;
  const parts: Record<string, number> = {};
  let at = 0;
  for (const t of tokens) {
    if (t.literal !== undefined) {
      if (value[at] !== t.literal) return `is not a date written as ${pattern} (got ${JSON.stringify(value)})`;
      at += 1;
    } else {
      const width = t.token === 'YYYY' ? 4 : 2;
      const digits = value.slice(at, at + width);
      if (digits.length !== width || !/^[0-9]+$/.test(digits))
        return `is not a date written as ${pattern} (got ${JSON.stringify(value)})`;
      parts[t.token!] = Number(digits);
      at += width;
    }
  }
  if (at !== value.length) return `is not a date written as ${pattern} (got ${JSON.stringify(value)})`;
  const { YYYY: year, MM: month, DD: day, HH: hour, mm: minute, ss: second } = parts;
  if (year < 1) return `has year 0000, which is not a calendar year (got ${value})`;
  if (month < 1 || month > 12)
    return `has month ${String(month).padStart(2, '0')}, which does not exist (got ${value})`;
  const days = month === 2 && leap(year) ? 29 : DAYS[month - 1];
  if (day < 1 || day > days) return `is not a calendar date: ${year}-${month} has ${days} days (got ${value})`;
  if (hour !== undefined && hour > 23) return `has hour ${hour}, which does not exist (got ${value})`;
  if (minute !== undefined && minute > 59) return `has minute ${minute}, which does not exist (got ${value})`;
  if (second !== undefined && second > 59) return `has second ${second}, which does not exist (got ${value})`;
  return undefined;
}

/** Why `value` breaks `rule`, or undefined. A blank value is fine only when the rule does not require one. */
export function checkValue(rule: ValueRule, value: string): string | undefined {
  if (value === '') return rule.required ? 'is required but blank' : undefined;
  if (hasControl(value)) return 'contains a control character';
  switch (rule.type) {
    case 'number': {
      const parsed = parseDecimal(value, rule.scale, rule.signed);
      if ('error' in parsed) return parsed.error;
      break;
    }
    case 'date': {
      const reason = checkDate(value, rule.datePattern ?? '');
      if (reason) return reason;
      break;
    }
    case 'code':
      if (/\s/.test(value)) return `is a code and must not contain whitespace (got ${JSON.stringify(value)})`;
      break;
    case 'text':
      break;
  }
  if (rule.regex && !rule.regex.test(value))
    return `does not match the pattern ${rule.regex.source.slice(4, -2)} (got ${JSON.stringify(value)})`;
  if (rule.enum && !rule.enum.includes(value))
    return `is not one of ${rule.enum.map((v) => JSON.stringify(v)).join(', ')} (got ${JSON.stringify(value)})`;
  return undefined;
}

/** A record's field value as given by a test, as the string the format works with. */
export function valueText(given: unknown): { value: string } | { error: string } {
  if (given === undefined || given === null) return { value: '' };
  if (typeof given === 'string') return { value: given };
  if (typeof given === 'bigint') return { value: given.toString() };
  if (typeof given === 'number') {
    if (Number.isSafeInteger(given)) return { value: String(given) };
    return { error: `is the JS number ${given}: give decimal amounts as strings ('123.45'), never as floats` };
  }
  return { error: `must be a string (got ${typeof given})` };
}

/** `^(?:pattern)$`, so a pattern must match the whole value. Throws on a pattern that is not a regular expression. */
export function anchored(pattern: string): RegExp {
  // On its own first: `a)|(?:b` is not a pattern, yet inside the wrapper below it would compile and drop both anchors.
  new RegExp(pattern, 'u');
  return new RegExp(`^(?:${pattern})$`, 'u');
}
