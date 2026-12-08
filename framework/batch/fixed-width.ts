/**
 * Fixed-width files: parse, render and check against a FixedWidthFormat (format.ts for the decisions).
 *
 * Parsing is strict in the same way rendering is: a field is read loosely (what number or text does it hold?), then
 * written back canonically, and the two must be the same bytes. So a number padded with spaces where the format says
 * '0', a text shifted by one position, a date that is not on the calendar, are all the same kind of error. Nothing is
 * trimmed, truncated or padded to fit.
 */
import { formatDecimal, parseDecimal, rescale } from './decimal.ts';
import { decode, encode } from './encoding.ts';
import { padField, type CheckSpec, type FieldSpec, type FixedWidthFormat, type RecordSpec } from './format.ts';
import { splitLines, terminator } from './lines.ts';
import { ErrorList, FileRefused, type ParsedRecord, type ParseResult } from './types.ts';
import { checkValue, valueText, type ValueRule } from './values.ts';

const ruleOf = (field: FieldSpec): ValueRule => ({
  ...field,
  // A constant is judged by being equal to it (a blank filler is allowed), not by being filled.
  required: field.required && field.value === undefined,
});

/** The value a field's bytes hold, loosely: padding taken off, nothing judged yet. */
function unpad(field: FieldSpec, raw: string): { value: string } | { error: string } {
  if (field.type === 'date') return { value: /^ +$/.test(raw) ? '' : raw };
  if (field.type === 'number') {
    if (/^ +$/.test(raw)) return { value: '' };
    // Read loosely whatever the pad: readField then insists on the exact layout, so the error says what is wrong.
    const match = /^ *(-?)([0-9]+)$/.exec(raw);
    if (!match) return { error: `is not a number (got ${JSON.stringify(raw)})` };
    if (match[1] && !field.signed) return { error: `has a sign (${JSON.stringify(raw)}) but the format allows none` };
    const minor = BigInt(match[2]);
    if (match[1] && minor === 0n) return { error: `is negative zero (${JSON.stringify(raw)})` };
    return { value: formatDecimal(match[1] ? -minor : minor, field.scale) };
  }
  let value = raw;
  if (field.align === 'left') while (value.endsWith(field.pad)) value = value.slice(0, -1);
  else while (value.startsWith(field.pad)) value = value.slice(1);
  return { value };
}

/** The value in `raw` if it is exactly what the format allows there, else why not. */
function readField(format: FixedWidthFormat, field: FieldSpec, raw: string): { value: string } | { error: string } {
  const read = unpad(field, raw);
  if ('error' in read) return read;
  const { value } = read;
  if (field.value !== undefined) {
    if (value !== field.value)
      return { error: `must be ${JSON.stringify(field.value)} (got ${JSON.stringify(value)})` };
  }
  const reason = checkValue(ruleOf(field), value);
  if (reason) return { error: reason };
  const laid = padField(field, value, format.encoding);
  if ('error' in laid) return { error: laid.error };
  if (laid.text !== raw)
    return {
      error: `is not padded or aligned as the format says: expected ${JSON.stringify(laid.text)}, got ${JSON.stringify(raw)}`,
    };
  return { value };
}

const whenMatches = (record: RecordSpec, line: Uint8Array): boolean =>
  line.length >= record.when.at - 1 + record.when.bytes.length &&
  Buffer.from(line.subarray(record.when.at - 1, record.when.at - 1 + record.when.bytes.length)).equals(
    record.when.bytes,
  );

/** One field's bytes as text, through the same strict decoding as the whole file (it keeps a U+FEFF that is data). */
function fieldBytes(format: FixedWidthFormat, line: Uint8Array, field: FieldSpec): string | undefined {
  const decoded = decode(line.subarray(field.at - 1, field.at - 1 + field.length), format.encoding);
  return 'text' in decoded ? decoded.text : undefined;
}

export function parse(format: FixedWidthFormat, bytes: Uint8Array): ParseResult {
  const errors = new ErrorList();
  const records: ParsedRecord[] = [];
  const lines = splitLines(bytes, format.encoding, format.lineEnding, format.finalLineEnding, errors);
  if (!lines) return { records, errors: errors.finish() };

  const classified = new Map<string, number[]>();
  const failed = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const number = index + 1;
    const matching = format.records.filter((record) => whenMatches(record, line));
    if (matching.length === 0) {
      errors.add(
        number,
        `matches no record type (${format.records.map((r) => `${r.type}: ${JSON.stringify(r.when.value)} at byte ${r.when.at}`).join('; ')})`,
      );
      continue;
    }
    if (matching.length > 1) {
      errors.add(number, `matches more than one record type (${matching.map((r) => r.type).join(', ')})`);
      continue;
    }
    const spec = matching[0];
    classified.set(spec.type, [...(classified.get(spec.type) ?? []), number]);
    if (line.length !== spec.length) {
      errors.add(number, `${spec.type} line is ${line.length} bytes but the record is ${spec.length}`);
      failed.add(`${spec.type}:${number}`);
      continue;
    }
    const fields: Record<string, string> = {};
    for (const field of spec.fields) {
      const raw = fieldBytes(format, line, field);
      const read =
        raw === undefined
          ? { error: 'cuts a multi-byte character or is not valid in the encoding' }
          : readField(format, field, raw);
      if ('error' in read) {
        errors.add(
          number,
          `${field.name} (bytes ${field.at}-${field.at + field.length - 1}) ${read.error}`,
          `${spec.type}.${field.name}`,
        );
        failed.add(`${spec.type}:${number}`);
      } else fields[field.name] = read.value;
    }
    records.push({ type: spec.type, line: number, fields });
  }

  for (const spec of format.records) {
    const at = classified.get(spec.type) ?? [];
    if (spec.occurs === 'any') continue;
    if (at.length === 0) errors.add(0, `the ${spec.type} record is missing (the ${spec.occurs} line must be one)`);
    else if (at.length > 1)
      errors.add(at[1], `${spec.type} occurs ${at.length} times (lines ${at.join(', ')}); exactly one is allowed`);
    else if (spec.occurs === 'first' && at[0] !== 1) errors.add(at[0], `${spec.type} must be the first line`);
    else if (spec.occurs === 'last' && at[0] !== lines.length) errors.add(at[0], `${spec.type} must be the last line`);
  }

  for (const check of format.checks) runCheck(format, check, records, classified, failed, errors);
  return { records, errors: errors.finish() };
}

function runCheck(
  format: FixedWidthFormat,
  check: CheckSpec,
  records: ParsedRecord[],
  classified: Map<string, number[]>,
  failed: Set<string>,
  errors: ErrorList,
): void {
  const left = records.find((r) => r.type === check.field.record);
  const stated = left?.fields[check.field.field];
  // A missing or unreadable control record is already an error of its own.
  if (!left || stated === undefined) return;
  if (stated === '') {
    // An optional control field left blank would otherwise skip the very check it exists for.
    const name = `${check.field.record}.${check.field.field}`;
    errors.add(left.line, `${name} is blank, so the control total cannot be checked`, name);
    return;
  }
  const leftField = format.records.find((r) => r.type === left.type)!.fields.find((f) => f.name === check.field.field)!;
  const statedMinor = parseDecimal(stated, leftField.scale, leftField.signed);
  if ('error' in statedMinor) return;
  const name = `${check.field.record}.${check.field.field}`;
  if ('count' in check.equals) {
    const counted = classified.get(check.equals.count)?.length ?? 0;
    const scale = leftField.scale;
    if (statedMinor.minor !== BigInt(counted) * 10n ** BigInt(scale))
      errors.add(
        left.line,
        `${name} is ${stated} but the file has ${counted} ${check.equals.count} record${counted === 1 ? '' : 's'}`,
        name,
      );
    return;
  }
  const { record, field } = check.equals.sum;
  const source = format.records.find((r) => r.type === record)!.fields.find((f) => f.name === field)!;
  const scale = Math.max(leftField.scale, source.scale);
  let total = 0n;
  let used = 0;
  for (const entry of records.filter((r) => r.type === record)) {
    const value = entry.fields[field];
    if (value === undefined || value === '') continue;
    const parsed = parseDecimal(value, source.scale, source.signed);
    if ('error' in parsed) continue;
    total += rescale(parsed.minor, source.scale, scale);
    used += 1;
  }
  if (failed.size > 0 && [...failed].some((key) => key.startsWith(`${record}:`))) return;
  if (rescale(statedMinor.minor, leftField.scale, scale) !== total)
    errors.add(
      left.line,
      `${name} is ${stated} but the sum of ${record}.${field} over ${used} record${used === 1 ? '' : 's'} is ${formatDecimal(total, scale)}`,
      name,
    );
}

/** Records as a test gives them: `{ type, <field>: value }`, or a parsed record `{ type, fields }`. */
export type RenderRecord = Record<string, unknown>;

/**
 * The bytes of a file holding `records`. Every value must fit its field exactly; nothing is truncated, padded to fit
 * or ignored (an unknown field name is an error). A field with a constant `value` is filled in when left out. Throws
 * FileRefused (line = the record's position) with every reason. The result is not yet checked as a file (occurs
 * rules, control totals): SftpFiles validates what it renders.
 */
export function render(format: FixedWidthFormat, records: RenderRecord[]): Buffer {
  const errors = new ErrorList();
  const lines: string[] = [];
  for (const [index, record] of records.entries()) {
    const number = index + 1;
    const typeName = record.type;
    const spec = format.records.find((r) => r.type === typeName);
    if (!spec) {
      errors.add(
        number,
        `unknown record type ${JSON.stringify(typeName)} (known: ${format.records.map((r) => r.type).join(', ')})`,
      );
      continue;
    }
    const values = valuesOf(record);
    if (typeof values === 'string') {
      errors.add(number, values);
      continue;
    }
    for (const key of Object.keys(values))
      if (!spec.fields.some((f) => f.name === key))
        errors.add(number, `${spec.type} has no field ${key}`, `${spec.type}.${key}`);
    let line = '';
    for (const field of spec.fields) {
      const given = valueText(values[field.name]);
      if ('error' in given) {
        errors.add(number, `${field.name} ${given.error}`, `${spec.type}.${field.name}`);
        continue;
      }
      let value = given.value;
      if (field.value !== undefined) {
        if (value !== '' && value !== field.value)
          errors.add(
            number,
            `${field.name} must be ${JSON.stringify(field.value)} (got ${JSON.stringify(value)})`,
            `${spec.type}.${field.name}`,
          );
        value = field.value;
      }
      const reason = checkValue(ruleOf(field), value);
      if (reason) {
        errors.add(number, `${field.name} ${reason}`, `${spec.type}.${field.name}`);
        continue;
      }
      const laid = padField(field, value, format.encoding);
      if ('error' in laid) errors.add(number, `${field.name} ${laid.error}`, `${spec.type}.${field.name}`);
      else line += laid.text;
    }
    lines.push(line);
  }
  if (errors.count > 0) throw new FileRefused('the records', errors.finish(), 'record');
  const eol = terminator(format.lineEnding);
  const text = lines.join(eol) + (lines.length > 0 && format.finalLineEnding === 'required' ? eol : '');
  const encoded = encode(text, format.encoding);
  if ('error' in encoded) throw new FileRefused('the records', [{ line: 0, reason: encoded.error }], 'record');
  return encoded.bytes;
}

function valuesOf(given: RenderRecord): Record<string, unknown> | string {
  const keys = Object.keys(given).filter((k) => k !== 'type');
  if (
    keys.includes('fields') &&
    typeof given.fields === 'object' &&
    given.fields !== null &&
    !Array.isArray(given.fields)
  ) {
    if (keys.some((k) => k !== 'fields' && k !== 'line'))
      return 'give either { type, <field>: ... } or { type, fields }, not both';
    return given.fields as Record<string, unknown>;
  }
  const { type: _type, ...values } = given;
  return values;
}
