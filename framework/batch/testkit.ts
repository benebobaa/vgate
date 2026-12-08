/* eslint-disable @typescript-eslint/no-explicit-any -- these tests edit parsed YAML one key at a time */
/** Shared by the batch tests: the invented formats under framework/deps/testdata/files and small raw-format builders. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { compileFormat, loadFormat, type CsvFormat, type FixedWidthFormat, type Format } from './format.ts';

export const FILES = resolve(import.meta.dirname, '../deps/testdata/files');

export const settlement = (): FixedWidthFormat => loadFormat(`${FILES}/settlement.format.yaml`) as FixedWidthFormat;
export const recon = (): CsvFormat => loadFormat(`${FILES}/recon.format.yaml`) as CsvFormat;

/** The settlement format as parsed YAML, to change one thing at a time. */
export const rawSettlement = (): Record<string, any> =>
  parseYaml(readFileSync(`${FILES}/settlement.format.yaml`, 'utf8')) as Record<string, any>;

/** A valid raw fixed-width format (as parsed YAML) to break one thing at a time. */
export function rawFixed(): Record<string, unknown> {
  return {
    format: 'fixed-width',
    encoding: 'ascii',
    lineEnding: 'lf',
    records: [
      {
        type: 'header',
        when: { at: 1, value: 'H' },
        occurs: 'first',
        fields: [
          { name: 'recordType', at: 1, length: 1, value: 'H' },
          { name: 'fileDate', at: 2, length: 8, type: 'date', pattern: 'YYYYMMDD' },
        ],
      },
      {
        type: 'detail',
        when: { at: 1, value: 'D' },
        fields: [
          { name: 'recordType', at: 1, length: 1, value: 'D' },
          { name: 'id', at: 2, length: 6, type: 'text' },
          { name: 'amount', at: 8, length: 8, type: 'number', scale: 2 },
        ],
      },
      {
        type: 'trailer',
        when: { at: 1, value: 'T' },
        occurs: 'last',
        fields: [
          { name: 'recordType', at: 1, length: 1, value: 'T' },
          { name: 'count', at: 2, length: 4, type: 'number' },
          { name: 'total', at: 6, length: 10, type: 'number', scale: 2 },
        ],
      },
    ],
    checks: [
      { field: 'trailer.count', equals: { count: 'detail' } },
      { field: 'trailer.total', equals: { sum: 'detail.amount' } },
    ],
  };
}

/** A valid raw CSV format. */
export function rawCsv(): Record<string, unknown> {
  return {
    format: 'csv',
    encoding: 'ascii',
    lineEnding: 'lf',
    columns: [
      { name: 'id', type: 'text' },
      { name: 'amount', type: 'number', scale: 2 },
      { name: 'note', type: 'text', required: false },
    ],
  };
}

/** The format a raw definition compiles to; throws with the problems when it is not sound. */
export function compile(raw: unknown): Format {
  const { format, errors } = compileFormat(raw);
  if (!format || errors.length > 0) throw new Error(errors.join('\n'));
  return format;
}

/** Edits a copy of a raw definition. */
export function edit(raw: Record<string, any>, change: (copy: any) => void): Record<string, any> {
  const copy = structuredClone(raw);
  change(copy);
  return copy;
}
