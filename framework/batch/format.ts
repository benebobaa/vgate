/**
 * A file format is a contract like any other (docs/legacy.md, "SFTP and batch files"): fixed-width, CSV or XML, with
 * the encoding and line ending the provider uses. `checkFormat` refuses a format that is ambiguous or incomplete, so
 * a format can never let a file through that its author did not mean to allow: unknown keys, overlapping fields,
 * bytes no field describes, record types a line could be both of, checks naming nothing.
 *
 * Decisions the design leaves open (each one fails closed):
 * - Positions and lengths of a fixed-width file count BYTES, whatever the encoding; a field may not cut a multi-byte
 *   character. Every byte of a record belongs to a field (declare a filler field with `value: ''` for blanks).
 * - `encoding` and `lineEnding` are required: nothing is guessed. `finalLineEnding` is `required` (default) or
 *   `forbidden`. A byte order mark is refused.
 * - A number is a decimal string. In fixed-width the decimal point is implied by `scale`; in CSV it is written, with
 *   exactly `scale` digits. A sign is only allowed with `signed: true` and is a leading `-` (after the pad spaces, or
 *   as the field's first character when the pad is '0'); `+` never. Negative zero and leading zeros in the value
 *   are refused. Numbers are right-aligned, padded with '0' (default) or ' '.
 * - `pattern` on a date is the date pattern (YYYY MM DD HH mm ss and the separators - / . : T space); on text and
 *   code it is a regular expression that must match the whole value.
 * - `required` is true unless the format says false; a constant `value` field is never blank-checked.
 * - Values never contain line breaks or control characters (a CSV field cannot span lines).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { loadSchemaSet, parseXml, validateXsd } from '../xml/xml.ts';
import { byteLength, encode, ENCODINGS, type Encoding } from './encoding.ts';
import type { FinalLineEnding, LineEnding } from './lines.ts';
import {
  anchored,
  checkDatePattern,
  checkValue,
  datePatternLength,
  hasControl,
  VALUE_TYPES,
  type ValueRule,
} from './values.ts';

export interface FieldSpec extends ValueRule {
  name: string;
  /** 1-based first byte. */
  at: number;
  /** Bytes. */
  length: number;
  pad: string;
  align: 'left' | 'right';
  /** A constant: the field must always carry exactly this. */
  value?: string;
}

export interface RecordSpec {
  type: string;
  when: { at: number; value: string; bytes: Buffer };
  occurs: 'first' | 'last' | 'any';
  /** Sorted by position, covering bytes 1..length without gaps. */
  fields: FieldSpec[];
  /** Bytes per line of this record type. */
  length: number;
}

export interface FieldRef {
  record: string;
  field: string;
}

export interface CheckSpec {
  /** The control field the file states (a number). */
  field: FieldRef;
  equals: { count: string } | { sum: FieldRef };
}

export interface FixedWidthFormat {
  format: 'fixed-width';
  encoding: Encoding;
  lineEnding: LineEnding;
  finalLineEnding: FinalLineEnding;
  records: RecordSpec[];
  checks: CheckSpec[];
}

export interface ColumnSpec extends ValueRule {
  name: string;
  /** The text of the header line for this column. */
  title: string;
}

export interface CsvFormat {
  format: 'csv';
  encoding: Encoding;
  lineEnding: LineEnding;
  finalLineEnding: FinalLineEnding;
  header: boolean;
  delimiter: string;
  quote: string;
  columns: ColumnSpec[];
}

export interface XmlFormat {
  format: 'xml';
  encoding: Encoding;
  /** Absolute path of the root XSD (relative to the format file when loaded from a file). */
  schema: string;
}

export type Format = FixedWidthFormat | CsvFormat | XmlFormat;

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);
const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const RESERVED = ['type', 'line', 'fields'];
const MAX_SCALE = 18;
const XSD_NS = 'http://www.w3.org/2001/XMLSchema';

class Problems {
  readonly list: string[] = [];
  add(at: string, message: string): void {
    this.list.push(`${at}: ${message}`);
  }
  /** Refuses keys the format does not know. */
  only(raw: Raw, allowed: string[], at: string): void {
    for (const key of Object.keys(raw))
      if (!allowed.includes(key)) this.add(at, `unknown key "${key}" (allowed: ${allowed.join(', ')})`);
  }
}

function oneOf<T extends string>(
  raw: Raw,
  key: string,
  allowed: readonly T[],
  at: string,
  problems: Problems,
  fallback?: T,
): T | undefined {
  const value = raw[key];
  if (value === undefined) {
    if (fallback === undefined) problems.add(at, `${key} is required (one of ${allowed.join(', ')})`);
    return fallback;
  }
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    problems.add(at, `${key} must be one of ${allowed.join(', ')} (got ${JSON.stringify(value)})`);
    return undefined;
  }
  return value as T;
}

function integer(raw: Raw, key: string, at: string, problems: Problems, min: number, max?: number): number | undefined {
  const value = raw[key];
  if (value === undefined) {
    problems.add(at, `${key} is required`);
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    problems.add(at, `${key} must be an integer ${max === undefined ? `of at least ${min}` : `from ${min} to ${max}`}`);
    return undefined;
  }
  return value;
}

function bool(raw: Raw, key: string, at: string, problems: Problems, fallback: boolean): boolean {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    problems.add(at, `${key} must be true or false`);
    return fallback;
  }
  return value;
}

function nonEmptyString(raw: Raw, key: string, at: string, problems: Problems): string | undefined {
  const value = raw[key];
  if (typeof value !== 'string' || value === '') {
    problems.add(at, `${key} is required (a non-empty string${typeof value === 'number' ? ': quote it' : ''})`);
    return undefined;
  }
  return value;
}

/** The part of a field or column that is a value rule: type, scale, signed, pattern, enum, required. */
function valueRule(raw: Raw, at: string, problems: Problems): ValueRule {
  const type = oneOf(raw, 'type', VALUE_TYPES, at, problems, 'text')!;
  const rule: ValueRule = { type, required: bool(raw, 'required', at, problems, true), scale: 0, signed: false };
  if (type === 'number') {
    if (raw.scale !== undefined) rule.scale = integer(raw, 'scale', at, problems, 0, MAX_SCALE) ?? 0;
    rule.signed = bool(raw, 'signed', at, problems, false);
  } else {
    for (const key of ['scale', 'signed'])
      if (raw[key] !== undefined) problems.add(at, `${key} only applies to numbers (this field is ${type})`);
  }
  if (raw.pattern !== undefined) {
    if (type === 'number') problems.add(at, 'pattern does not apply to numbers; use scale, signed and enum');
    else if (typeof raw.pattern !== 'string' || raw.pattern === '')
      problems.add(at, 'pattern must be a non-empty string');
    else if (type === 'date') {
      const reason = checkDatePattern(raw.pattern);
      if (reason) problems.add(at, reason);
      else rule.datePattern = raw.pattern;
    } else {
      try {
        rule.regex = anchored(raw.pattern);
      } catch (error) {
        problems.add(
          at,
          `pattern ${JSON.stringify(raw.pattern)} is not a regular expression: ${(error as Error).message}`,
        );
      }
    }
  } else if (type === 'date') problems.add(at, 'a date needs pattern: the date pattern, e.g. YYYYMMDD');
  if (raw.enum !== undefined) {
    if (type === 'date') problems.add(at, 'enum does not apply to dates');
    else if (
      !Array.isArray(raw.enum) ||
      raw.enum.length === 0 ||
      raw.enum.some((v) => typeof v !== 'string' || v === '')
    )
      problems.add(at, 'enum must be a non-empty list of non-empty strings (quote numbers)');
    else {
      const values = raw.enum as string[];
      if (new Set(values).size !== values.length) problems.add(at, 'enum lists a value twice');
      rule.enum = values;
    }
  }
  // Every enum value must itself be a value of the type: an unreachable enum entry is a typo that would never match.
  if (rule.enum) {
    const plain: ValueRule = { ...rule, enum: undefined, required: true };
    for (const value of rule.enum) {
      const reason = checkValue(plain, value);
      if (reason) problems.add(at, `enum value ${JSON.stringify(value)} ${reason}`);
    }
  }
  return rule;
}

function fieldSpec(
  raw: unknown,
  at: string,
  encoding: Encoding | undefined,
  problems: Problems,
): FieldSpec | undefined {
  if (!isRecord(raw)) {
    problems.add(at, 'must be an object { name, at, length, ... }');
    return undefined;
  }
  problems.only(
    raw,
    ['name', 'at', 'length', 'type', 'scale', 'signed', 'pad', 'align', 'value', 'pattern', 'enum', 'required'],
    at,
  );
  const name = nonEmptyString(raw, 'name', at, problems);
  if (name !== undefined) {
    if (!NAME.test(name))
      problems.add(at, `name ${JSON.stringify(name)} must be letters, digits and _, starting with a letter`);
    else if (RESERVED.includes(name)) problems.add(at, `name "${name}" is reserved (${RESERVED.join(', ')})`);
  }
  const where = `${at}${name ? ` (${name})` : ''}`;
  const position = integer(raw, 'at', where, problems, 1);
  const length = integer(raw, 'length', where, problems, 1);
  const rule = valueRule(raw, where, problems);
  let pad = ' ';
  let align: 'left' | 'right' = 'left';
  if (rule.type === 'date') {
    for (const key of ['pad', 'align'])
      if (raw[key] !== undefined) problems.add(where, `${key} does not apply to dates: a date fills its field exactly`);
    if (rule.datePattern !== undefined && length !== undefined && length !== datePatternLength(rule.datePattern))
      problems.add(
        where,
        `length ${length} does not fit the date pattern ${rule.datePattern} (${datePatternLength(rule.datePattern)})`,
      );
  } else {
    if (rule.type === 'number') {
      pad = '0';
      align = 'right';
    }
    if (raw.pad !== undefined) {
      if (typeof raw.pad !== 'string' || !/^[ -~]$/.test(raw.pad))
        problems.add(where, 'pad must be one printable ASCII character');
      else pad = raw.pad;
    }
    if (raw.align !== undefined) {
      if (raw.align !== 'left' && raw.align !== 'right') problems.add(where, 'align must be left or right');
      else align = raw.align;
    }
    if (rule.type === 'number') {
      if (pad !== '0' && pad !== ' ') problems.add(where, "a number is padded with '0' or ' '");
      if (align !== 'right') problems.add(where, 'a number is right-aligned');
    }
  }
  let value: string | undefined;
  if (raw.value !== undefined) {
    if (typeof raw.value !== 'string') problems.add(where, 'value must be a string (quote it: YAML turns 007 into 7)');
    else value = raw.value;
  }
  if (name === undefined || position === undefined || length === undefined) return undefined;
  const spec: FieldSpec = { ...rule, name, at: position, length, pad, align, value };
  checkEnumValues(rule, encoding, where, problems, spec);
  // A constant must itself be a value the field can carry, in the field's exact width.
  if (value !== undefined && encoding !== undefined) {
    const bad = checkConstant(spec, encoding);
    if (bad) problems.add(where, `value ${JSON.stringify(value)} ${bad}`);
  }
  return spec;
}

/** Every enum value must be writable in the format's encoding (and, in fixed-width, fit the field), or it can never match. */
function checkEnumValues(
  rule: ValueRule,
  encoding: Encoding | undefined,
  at: string,
  problems: Problems,
  field?: FieldSpec,
): void {
  if (!rule.enum || encoding === undefined) return;
  for (const value of rule.enum) {
    const encoded = encode(value, encoding);
    if ('error' in encoded) {
      problems.add(at, `enum value ${JSON.stringify(value)} ${encoded.error}`);
      continue;
    }
    if (field) {
      const laid = padField(field, value, encoding);
      if ('error' in laid) problems.add(at, `enum value ${JSON.stringify(value)} ${laid.error}`);
    }
  }
}

function checkConstant(spec: FieldSpec, encoding: Encoding): string | undefined {
  const reason = checkValue({ ...spec, required: false }, spec.value!);
  if (reason) return reason;
  const encoded = encode(spec.value!, encoding);
  if ('error' in encoded) return encoded.error;
  const padded = padField(spec, spec.value!, encoding);
  return 'error' in padded ? padded.error : undefined;
}

/**
 * `value` laid out in the field: padded and aligned, or why it does not fit. The value must already satisfy
 * checkValue. A blank value is all spaces for numbers and dates, all pad for text.
 */
export function padField(spec: FieldSpec, value: string, encoding: Encoding): { text: string } | { error: string } {
  if (spec.type === 'date') {
    if (value === '') return { text: ' '.repeat(spec.length) };
    return value.length === spec.length ? { text: value } : { error: `does not fit its ${spec.length} bytes` };
  }
  if (spec.type === 'number') {
    if (value === '') return { text: ' '.repeat(spec.length) };
    const negative = value.startsWith('-');
    const digits = value
      .replace('-', '')
      .replace('.', '')
      .replace(/^0+(?=.)/, '');
    const body = spec.pad === '0' ? digits : `${negative ? '-' : ''}${digits}`;
    const width = spec.pad === '0' && negative ? spec.length - 1 : spec.length;
    if (body.length > width)
      return {
        error: `needs ${body.length + (spec.pad === '0' && negative ? 1 : 0)} bytes but the field has ${spec.length}`,
      };
    const padded = body.padStart(width, spec.pad);
    return { text: spec.pad === '0' && negative ? `-${padded}` : padded };
  }
  if (value !== '') {
    if (spec.pad === ' ' && value !== value.trim())
      return { error: 'has leading or trailing spaces, which a space-padded field cannot tell from padding' };
    if (spec.pad !== ' ' && (spec.align === 'right' ? value.startsWith(spec.pad) : value.endsWith(spec.pad)))
      return {
        error: `begins or ends with the pad character ${JSON.stringify(spec.pad)}, which cannot be told from padding`,
      };
  }
  const size = byteLength(value, encoding);
  if (size > spec.length) return { error: `is ${size} bytes but the field has ${spec.length}` };
  const fill = spec.pad.repeat(spec.length - size);
  return { text: spec.align === 'left' ? value + fill : fill + value };
}

function parseRef(text: unknown, at: string, problems: Problems): FieldRef | undefined {
  const match = typeof text === 'string' ? /^([A-Za-z][A-Za-z0-9_]*)\.([A-Za-z][A-Za-z0-9_]*)$/.exec(text) : null;
  if (!match) {
    problems.add(at, `must be <record>.<field> (got ${JSON.stringify(text)})`);
    return undefined;
  }
  return { record: match[1], field: match[2] };
}

function compileFixedWidth(raw: Raw, encoding: Encoding | undefined, problems: Problems): FixedWidthFormat | undefined {
  problems.only(raw, ['format', 'encoding', 'lineEnding', 'finalLineEnding', 'records', 'checks'], 'format');
  const lineEnding = oneOf(raw, 'lineEnding', ['lf', 'crlf'] as const, 'format', problems);
  const finalLineEnding = oneOf(
    raw,
    'finalLineEnding',
    ['required', 'forbidden'] as const,
    'format',
    problems,
    'required',
  );
  const records: RecordSpec[] = [];
  if (!Array.isArray(raw.records) || raw.records.length === 0)
    problems.add('records', 'at least one record type is required');
  else {
    for (const [index, entry] of raw.records.entries()) {
      const record = recordSpec(entry, `records[${index}]`, encoding, problems);
      if (record) records.push(record);
    }
  }
  const types = new Map<string, RecordSpec>();
  for (const record of records) {
    if (types.has(record.type)) problems.add(`records.${record.type}`, 'record type is declared twice');
    types.set(record.type, record);
  }
  for (const occurs of ['first', 'last'] as const) {
    const named = records.filter((r) => r.occurs === occurs);
    if (named.length > 1)
      problems.add('records', `more than one record type occurs ${occurs} (${named.map((r) => r.type).join(', ')})`);
  }
  // Two types a line could both be would make "exactly one record type matches" depend on luck.
  for (const [i, a] of records.entries())
    for (const b of records.slice(i + 1))
      if (!distinguishable(a.when, b.when))
        problems.add(
          `records.${a.type}`,
          `cannot be told apart from ${b.type}: a line can satisfy both "when" literals (make them differ at a shared position)`,
        );
  const checks: CheckSpec[] = [];
  if (raw.checks !== undefined) {
    if (!Array.isArray(raw.checks)) problems.add('checks', 'must be a list');
    else
      for (const [index, entry] of raw.checks.entries()) {
        const check = checkSpec(entry, `checks[${index}]`, types, problems);
        if (check) checks.push(check);
      }
  }
  if (lineEnding === undefined || encoding === undefined || finalLineEnding === undefined) return undefined;
  return { format: 'fixed-width', encoding, lineEnding, finalLineEnding, records, checks };
}

/** True when no line can satisfy both literals (they cover a common byte and differ there). */
function distinguishable(a: RecordSpec['when'], b: RecordSpec['when']): boolean {
  const from = Math.max(a.at, b.at);
  const to = Math.min(a.at + a.bytes.length, b.at + b.bytes.length);
  for (let at = from; at < to; at += 1) if (a.bytes[at - a.at] !== b.bytes[at - b.at]) return true;
  return false;
}

function recordSpec(
  raw: unknown,
  at: string,
  encoding: Encoding | undefined,
  problems: Problems,
): RecordSpec | undefined {
  if (!isRecord(raw)) {
    problems.add(at, 'must be an object { type, when, fields, occurs }');
    return undefined;
  }
  problems.only(raw, ['type', 'when', 'occurs', 'fields'], at);
  const type = nonEmptyString(raw, 'type', at, problems);
  if (type !== undefined && !NAME.test(type))
    problems.add(at, `type ${JSON.stringify(type)} must be letters, digits and _, starting with a letter`);
  const where = `${at}${type ? ` (${type})` : ''}`;
  const occurs = oneOf(raw, 'occurs', ['first', 'last', 'any'] as const, where, problems, 'any');
  const fields: FieldSpec[] = [];
  if (!Array.isArray(raw.fields) || raw.fields.length === 0)
    problems.add(where, 'fields: at least one field is required');
  else
    for (const [index, entry] of raw.fields.entries()) {
      const field = fieldSpec(entry, `${where}.fields[${index}]`, encoding, problems);
      if (field) fields.push(field);
    }
  fields.sort((a, b) => a.at - b.at);
  const names = new Set<string>();
  let next = 1;
  for (const field of fields) {
    if (names.has(field.name)) problems.add(where, `field ${field.name} is declared twice`);
    names.add(field.name);
    if (field.at < next)
      problems.add(
        where,
        `field ${field.name} (bytes ${field.at}-${field.at + field.length - 1}) overlaps the field before it (up to byte ${next - 1})`,
      );
    else if (field.at > next)
      problems.add(
        where,
        `bytes ${next}-${field.at - 1} belong to no field: declare a filler field ({ name: filler, at: ${next}, length: ${field.at - next}, value: '' })`,
      );
    next = Math.max(next, field.at + field.length);
  }
  const length = next - 1;
  let when: RecordSpec['when'] | undefined;
  if (!isRecord(raw.when)) problems.add(where, 'when is required: { at: <first byte>, value: <literal> }');
  else {
    problems.only(raw.when, ['at', 'value'], `${where}.when`);
    const position = integer(raw.when, 'at', `${where}.when`, problems, 1);
    const literal = nonEmptyString(raw.when, 'value', `${where}.when`, problems);
    if (position !== undefined && literal !== undefined && encoding !== undefined) {
      const encoded = encode(literal, encoding);
      if ('error' in encoded) problems.add(`${where}.when`, `value ${encoded.error}`);
      else {
        when = { at: position, value: literal, bytes: encoded.bytes };
        if (!whenInsideConstant(when, fields, encoding))
          problems.add(
            `${where}.when`,
            `the literal ${JSON.stringify(literal)} at byte ${position} must lie inside a field of this record whose value is that literal (the field's own "value:"), so what is rendered is what is recognised`,
          );
      }
    }
  }
  if (type === undefined || when === undefined || occurs === undefined) return undefined;
  return { type, when, occurs, fields, length };
}

function whenInsideConstant(when: NonNullable<RecordSpec['when']>, fields: FieldSpec[], encoding: Encoding): boolean {
  const end = when.at + when.bytes.length - 1;
  return fields.some((field) => {
    if (field.value === undefined || when.at < field.at || end > field.at + field.length - 1) return false;
    const laid = padField(field, field.value, encoding);
    if ('error' in laid) return false;
    const bytes = encode(laid.text, encoding);
    return (
      'bytes' in bytes &&
      bytes.bytes.subarray(when.at - field.at, when.at - field.at + when.bytes.length).equals(when.bytes)
    );
  });
}

function checkSpec(
  raw: unknown,
  at: string,
  types: Map<string, RecordSpec>,
  problems: Problems,
): CheckSpec | undefined {
  if (!isRecord(raw)) {
    problems.add(at, 'must be { field: <record>.<field>, equals: { count: <record> } | { sum: <record>.<field> } }');
    return undefined;
  }
  problems.only(raw, ['field', 'equals'], at);
  const field = parseRef(raw.field, `${at}.field`, problems);
  const numberField = (ref: FieldRef, where: string): boolean => {
    const record = types.get(ref.record);
    if (!record) {
      problems.add(where, `${ref.record} is not a record type of this format`);
      return false;
    }
    const spec = record.fields.find((f) => f.name === ref.field);
    if (!spec) {
      problems.add(where, `${ref.record} has no field ${ref.field}`);
      return false;
    }
    if (spec.type !== 'number') {
      problems.add(where, `${ref.record}.${ref.field} is ${spec.type}: a control total or count must be a number`);
      return false;
    }
    return true;
  };
  let ok = field !== undefined && numberField(field, `${at}.field`);
  if (field && ok && types.get(field.record)!.occurs === 'any') {
    problems.add(
      `${at}.field`,
      `${field.record} occurs any number of times: a control field must be in a record that occurs first or last`,
    );
    ok = false;
  }
  if (!isRecord(raw.equals)) {
    problems.add(at, 'equals is required: { count: <record> } or { sum: <record>.<field> }');
    return undefined;
  }
  problems.only(raw.equals, ['count', 'sum'], `${at}.equals`);
  const keys = Object.keys(raw.equals).filter((k) => k === 'count' || k === 'sum');
  if (keys.length !== 1) {
    problems.add(`${at}.equals`, 'give exactly one of count and sum');
    return undefined;
  }
  if (keys[0] === 'count') {
    const counted = raw.equals.count;
    if (typeof counted !== 'string' || !types.has(counted)) {
      problems.add(`${at}.equals.count`, `${JSON.stringify(counted)} is not a record type of this format`);
      return undefined;
    }
    return ok && field ? { field, equals: { count: counted } } : undefined;
  }
  const sum = parseRef(raw.equals.sum, `${at}.equals.sum`, problems);
  if (!sum || !numberField(sum, `${at}.equals.sum`)) return undefined;
  return ok && field ? { field, equals: { sum } } : undefined;
}

function compileCsv(raw: Raw, encoding: Encoding | undefined, problems: Problems): CsvFormat | undefined {
  problems.only(
    raw,
    ['format', 'encoding', 'lineEnding', 'finalLineEnding', 'header', 'delimiter', 'quote', 'columns'],
    'format',
  );
  const lineEnding = oneOf(raw, 'lineEnding', ['lf', 'crlf'] as const, 'format', problems);
  const finalLineEnding = oneOf(
    raw,
    'finalLineEnding',
    ['required', 'forbidden'] as const,
    'format',
    problems,
    'required',
  );
  const header = bool(raw, 'header', 'format', problems, true);
  const single = (key: string, fallback: string): string => {
    const value = raw[key] === undefined ? fallback : raw[key];
    if (typeof value !== 'string' || !/^[ -~\t]$/.test(value) || /[A-Za-z0-9 ]/.test(value)) {
      problems.add('format', `${key} must be one punctuation character (or a tab)`);
      return fallback;
    }
    return value;
  };
  const delimiter = single('delimiter', ',');
  const quote = single('quote', '"');
  if (delimiter === quote) problems.add('format', 'delimiter and quote must differ');
  if (quote === '\t') problems.add('format', 'quote cannot be a tab');
  const columns: ColumnSpec[] = [];
  if (!Array.isArray(raw.columns) || raw.columns.length === 0)
    problems.add('columns', 'at least one column is required');
  else {
    const names = new Set<string>();
    const titles = new Set<string>();
    for (const [index, entry] of raw.columns.entries()) {
      const at = `columns[${index}]`;
      if (!isRecord(entry)) {
        problems.add(at, 'must be an object { name, type, ... }');
        continue;
      }
      problems.only(entry, ['name', 'header', 'type', 'scale', 'signed', 'pattern', 'enum', 'required'], at);
      const name = nonEmptyString(entry, 'name', at, problems);
      if (name !== undefined) {
        if (!NAME.test(name))
          problems.add(at, `name ${JSON.stringify(name)} must be letters, digits and _, starting with a letter`);
        else if (RESERVED.includes(name)) problems.add(at, `name "${name}" is reserved (${RESERVED.join(', ')})`);
        if (names.has(name)) problems.add(at, `column ${name} is declared twice`);
        names.add(name);
      }
      const where = `${at}${name ? ` (${name})` : ''}`;
      let title = name;
      if (entry.header !== undefined) {
        if (!header) problems.add(where, 'header: the format has no header line (header: false)');
        else if (typeof entry.header !== 'string' || entry.header === '' || hasControl(entry.header))
          problems.add(where, 'header must be a non-empty single-line string');
        else title = entry.header;
      }
      const rule = valueRule(entry, where, problems);
      checkEnumValues(rule, encoding, where, problems);
      if (title !== undefined && encoding !== undefined) {
        const encoded = encode(title, encoding);
        if ('error' in encoded) problems.add(where, `header ${JSON.stringify(title)} ${encoded.error}`);
      }
      if (title !== undefined) {
        if (titles.has(title)) problems.add(where, `header ${JSON.stringify(title)} is used by two columns`);
        titles.add(title);
      }
      if (name !== undefined && title !== undefined) columns.push({ ...rule, name, title });
    }
  }
  if (lineEnding === undefined || encoding === undefined || finalLineEnding === undefined) return undefined;
  return { format: 'csv', encoding, lineEnding, finalLineEnding, header, delimiter, quote, columns };
}

function compileXml(
  raw: Raw,
  encoding: Encoding | undefined,
  dir: string | undefined,
  problems: Problems,
): XmlFormat | undefined {
  problems.only(raw, ['format', 'encoding', 'schema'], 'format');
  const schema = nonEmptyString(raw, 'schema', 'format', problems);
  if (schema === undefined || encoding === undefined) return undefined;
  return { format: 'xml', encoding, schema: dir === undefined ? schema : resolve(dir, schema) };
}

/** The format `raw` describes and every problem found; `dir` resolves an XML format's `schema`. */
export function compileFormat(raw: unknown, dir?: string): { format?: Format; errors: string[] } {
  const problems = new Problems();
  if (!isRecord(raw)) return { errors: ['format: the format file must be a YAML mapping'] };
  const kind = oneOf(raw, 'format', ['fixed-width', 'csv', 'xml'] as const, 'format', problems);
  const encoding = oneOf(raw, 'encoding', ENCODINGS, 'format', problems);
  let format: Format | undefined;
  if (kind === 'fixed-width') format = compileFixedWidth(raw, encoding, problems);
  else if (kind === 'csv') format = compileCsv(raw, encoding, problems);
  else if (kind === 'xml') format = compileXml(raw, encoding, dir, problems);
  return problems.list.length > 0 ? { errors: problems.list } : { format, errors: [] };
}

/** Every problem of a format given as parsed YAML; empty when it is sound. */
export function checkFormat(raw: unknown): string[] {
  return compileFormat(raw).errors;
}

/** Reads and checks a format file (YAML). Throws with every problem, and for an XML format when its schema is missing or broken. */
export function loadFormat(path: string): Format {
  const file = resolve(path);
  if (!existsSync(file)) throw new Error(`file format ${path} does not exist`);
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(file, 'utf8'), { uniqueKeys: true });
  } catch (error) {
    throw new Error(`file format ${path} is not valid YAML: ${(error as Error).message}`, { cause: error });
  }
  const { format, errors } = compileFormat(raw, dirname(file));
  if (format?.format === 'xml' && errors.length === 0) {
    try {
      for (const file of loadSchemaSet(format.schema).files) {
        const root = parseXml(file.contents, file.fileName).documentElement!;
        if (root.namespaceURI !== XSD_NS || root.localName !== 'schema')
          errors.push(
            `schema: ${file.fileName} is not an XML Schema: its root element is ${root.nodeName}, not xs:schema`,
          );
      }
    } catch (error) {
      errors.push(`schema: ${(error as Error).message}`);
    }
  }
  if (errors.length > 0 || !format)
    throw new Error(`file format ${path} is not sound:\n${errors.map((e) => `  ${e}`).join('\n')}`);
  return format;
}

/**
 * Whether an XML format's schema compiles in libxml2 (the engine that will judge every file), or why not. Other formats
 * have nothing to compile. A probe document is validated: a schema that compiles answers "no matching global
 * declaration"; one that does not (an undefined type, a bad facet) makes the validator throw.
 */
export async function schemaProblem(format: Format): Promise<string | undefined> {
  if (format.format !== 'xml') return undefined;
  try {
    await validateXsd('<vgate-probe xmlns="urn:vgate:probe"/>', format.schema);
    return undefined;
  } catch (error) {
    return `the schema ${format.schema} does not compile: ${(error as Error).message.trim()}`;
  }
}

/** loadFormat, and for an XML format also the schema compile check; throws when either fails. */
export async function loadFormatChecked(path: string): Promise<Format> {
  const format = loadFormat(path);
  const problem = await schemaProblem(format);
  if (problem) throw new Error(`file format ${path} is not sound:\n  schema: ${problem}`);
  return format;
}
