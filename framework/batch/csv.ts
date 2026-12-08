/**
 * CSV files (RFC 4180 quoting): parse, render and check against a CsvFormat (format.ts for the decisions).
 *
 * A record is one line: a field cannot contain a line break (a quoted one is refused), and an empty line is an error,
 * never an empty row. A quote inside an unquoted field, text after a closing quote or an unterminated quote is an
 * error. The header line must name the declared columns, in order. Cells are checked against their column's type,
 * `required`, `enum` and `pattern`; numbers are canonical decimals written with their point.
 */
import { encode } from './encoding.ts';
import type { CsvFormat } from './format.ts';
import { splitLines, terminator } from './lines.ts';
import { ErrorList, FileRefused, type ParsedRecord, type ParseResult } from './types.ts';
import { checkValue, valueText } from './values.ts';

/** The cells of one line, or why it is not a well-formed CSV line. */
export function splitCells(line: string, delimiter: string, quote: string): string[] | { error: string } {
  const cells: string[] = [];
  let at = 0;
  for (;;) {
    if (line[at] === quote) {
      let cell = '';
      at += 1;
      for (;;) {
        if (at >= line.length) return { error: 'has a quoted field that is never closed' };
        if (line[at] === quote) {
          if (line[at + 1] === quote) {
            cell += quote;
            at += 2;
            continue;
          }
          at += 1;
          break;
        }
        cell += line[at];
        at += 1;
      }
      if (at < line.length && line[at] !== delimiter)
        return {
          error: `has text after a closing quote (${JSON.stringify(line[at])}); expected ${JSON.stringify(delimiter)} or the end of the line`,
        };
      cells.push(cell);
    } else {
      let end = line.indexOf(delimiter, at);
      if (end < 0) end = line.length;
      const cell = line.slice(at, end);
      if (cell.includes(quote)) return { error: `has a quote inside an unquoted field (${JSON.stringify(cell)})` };
      cells.push(cell);
      at = end;
    }
    if (at >= line.length) return cells;
    at += 1; // the delimiter
    if (at >= line.length) {
      cells.push('');
      return cells;
    }
  }
}

export function parse(format: CsvFormat, bytes: Uint8Array): ParseResult {
  const errors = new ErrorList();
  const records: ParsedRecord[] = [];
  const lines = splitLines(bytes, format.encoding, format.lineEnding, format.finalLineEnding, errors);
  if (!lines) return { records, errors: errors.finish() };
  const text = lines.map((line) => Buffer.from(line).toString(format.encoding === 'utf-8' ? 'utf8' : 'latin1'));
  const titles = format.columns.map((c) => c.title);
  let first = 0;
  if (format.header) {
    first = 1;
    const cells = splitCells(text[0], format.delimiter, format.quote);
    if (text[0] === '') errors.add(1, 'the header line is empty');
    else if ('error' in cells) errors.add(1, `header ${cells.error}`);
    else if (cells.length !== titles.length || cells.some((cell, i) => cell !== titles[i]))
      errors.add(
        1,
        `header is ${cells.map((c) => JSON.stringify(c)).join(',')} but the format says ${titles.map((t) => JSON.stringify(t)).join(',')}`,
      );
  }
  for (let index = first; index < text.length; index += 1) {
    const number = index + 1;
    if (text[index] === '') {
      errors.add(number, 'is an empty line');
      continue;
    }
    const cells = splitCells(text[index], format.delimiter, format.quote);
    if ('error' in cells) {
      errors.add(number, cells.error);
      continue;
    }
    if (cells.length !== format.columns.length) {
      errors.add(number, `has ${cells.length} columns but the format has ${format.columns.length}`);
      continue;
    }
    if (format.header && cells.every((cell, i) => cell === titles[i])) {
      errors.add(number, 'repeats the header line');
      continue;
    }
    const fields: Record<string, string> = {};
    let good = true;
    for (const [i, column] of format.columns.entries()) {
      const reason = checkValue(column, cells[i]);
      if (reason) {
        errors.add(number, `${column.name} (column ${i + 1}) ${reason}`, column.name);
        good = false;
      } else fields[column.name] = cells[i];
    }
    if (good) records.push({ type: 'row', line: number, fields });
  }
  return { records, errors: errors.finish() };
}

const quoted = (value: string, format: CsvFormat): string => {
  // A blank value in a one-column file would be an empty line, which is no row: it is written as an empty quoted field.
  const needs =
    value.includes(format.delimiter) ||
    value.includes(format.quote) ||
    value !== value.trim() ||
    (value === '' && format.columns.length === 1);
  return needs ? `${format.quote}${value.split(format.quote).join(format.quote + format.quote)}${format.quote}` : value;
};

/** Rows as a test gives them (`{ <column>: value }`, `type: 'row'` optional); unknown or missing columns are errors. */
export function render(format: CsvFormat, rows: Record<string, unknown>[]): Buffer {
  const errors = new ErrorList();
  const lines: string[] = [];
  if (format.header) lines.push(format.columns.map((c) => quoted(c.title, format)).join(format.delimiter));
  for (const [index, row] of rows.entries()) {
    const number = index + 1;
    const { type, ...rest } = row;
    if (type !== undefined && type !== 'row')
      errors.add(number, `a CSV record is of type "row" (got ${JSON.stringify(type)})`);
    let values: Record<string, unknown> = rest;
    // `fields` is a parsed record's shape only when it is a plain object; anything else stays, and is no column.
    if (typeof rest.fields === 'object' && rest.fields !== null && !Array.isArray(rest.fields)) {
      if (Object.keys(rest).some((key) => key !== 'fields' && key !== 'line'))
        errors.add(number, 'give either { <column>: ... } or { fields }, not both');
      values = rest.fields as Record<string, unknown>;
    }
    for (const key of Object.keys(values))
      if (!format.columns.some((c) => c.name === key)) errors.add(number, `there is no column ${key}`, key);
    const cells: string[] = [];
    for (const column of format.columns) {
      const given = valueText(values[column.name]);
      if ('error' in given) {
        errors.add(number, `${column.name} ${given.error}`, column.name);
        continue;
      }
      const reason = checkValue(column, given.value);
      if (reason) errors.add(number, `${column.name} ${reason}`, column.name);
      cells.push(quoted(given.value, format));
    }
    lines.push(cells.join(format.delimiter));
  }
  if (errors.count > 0) throw new FileRefused('the rows', errors.finish(), 'row');
  const eol = terminator(format.lineEnding);
  const text = lines.join(eol) + (lines.length > 0 && format.finalLineEnding === 'required' ? eol : '');
  const encoded = encode(text, format.encoding);
  if ('error' in encoded) throw new FileRefused('the rows', [{ line: 0, reason: encoded.error }], 'row');
  return encoded.bytes;
}
