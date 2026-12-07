/**
 * One entry point for the three file kinds: parse a file, render records into one, validate a file.
 *
 *   const format = loadFormat('deps/files/settlement.format.yaml');
 *   const errors = await validateFile(format, bytes);              // [] when the file is exactly what the format allows
 *   const bytes = renderFile(format, [{ type: 'header', ... }]);    // refuses what does not fit
 */
import * as csv from './csv.ts';
import * as fixedWidth from './fixed-width.ts';
import type { Format } from './format.ts';
import * as xml from './xml-file.ts';
import type { FileError, ParseResult, RecordInput } from './types.ts';

export type { Format } from './format.ts';
export { checkFormat, loadFormat, loadFormatChecked, schemaProblem } from './format.ts';
export type { FileError, ParsedRecord, ParseResult, RecordInput } from './types.ts';
export { describeErrors, FileRefused } from './types.ts';

export async function parseFile(format: Format, bytes: Uint8Array): Promise<ParseResult> {
  switch (format.format) {
    case 'fixed-width':
      return fixedWidth.parse(format, bytes);
    case 'csv':
      return csv.parse(format, bytes);
    case 'xml':
      return xml.parse(format, bytes);
  }
}

export async function validateFile(format: Format, bytes: Uint8Array): Promise<FileError[]> {
  return (await parseFile(format, bytes)).errors;
}

/** Records (`{ type, <field>: value }`; CSV rows `{ <column>: value }`) as file bytes. Throws FileRefused. */
export function renderFile(format: Format, records: readonly RecordInput[]): Buffer {
  const given = records as Record<string, unknown>[];
  switch (format.format) {
    case 'fixed-width':
      return fixedWidth.render(format, given);
    case 'csv':
      return csv.render(format, given);
    case 'xml':
      return xml.render(format, given);
  }
}

/** The record types a folder of this format has, as provider coverage counts them (`file` for CSV and XML). */
export function recordTypes(format: Format): string[] {
  return format.format === 'fixed-width' ? format.records.map((r) => r.type) : ['file'];
}

/** The record types present in a parsed file, in first-seen order (`file` for CSV and XML). */
export function typesPresent(format: Format, records: { type: string }[]): string[] {
  if (format.format !== 'fixed-width') return ['file'];
  return [...new Set(records.map((r) => r.type))];
}
