/**
 * What parsing a batch file returns (docs/legacy.md, "SFTP and batch files"): the records it could read and every
 * reason the file breaks its format. Callers must look at `errors` before they trust `records`.
 */

export interface FileError {
  /** 1-based line of the file (the record number when rendering); 0 for a problem of the file as a whole. */
  line: number;
  field?: string;
  reason: string;
}

export interface ParsedRecord {
  type: string;
  line: number;
  /** Field name -> value. Numbers are canonical decimal strings ('123.45'), dates as written, never JS numbers. */
  fields: Record<string, string>;
}

export interface ParseResult {
  records: ParsedRecord[];
  errors: FileError[];
}

/** Records as a test gives them: `{ type, <field>: value }` (CSV rows `{ <column>: value }`), or a parsed record. */
export type RecordInput = ParsedRecord | { readonly [key: string]: unknown };

/** At most this many problems are listed; a file that is wrong everywhere does not drown the report. */
const MAX_ERRORS = 100;

/** Collects errors up to a limit; `finish()` states how many more there were, so truncation is never silent. */
export class ErrorList {
  private readonly items: FileError[] = [];
  private overflow = 0;

  add(line: number, reason: string, field?: string): void {
    if (this.items.length < MAX_ERRORS)
      this.items.push(field === undefined ? { line, reason } : { line, field, reason });
    else this.overflow += 1;
  }

  get count(): number {
    return this.items.length + this.overflow;
  }

  finish(): FileError[] {
    if (this.overflow === 0) return [...this.items];
    return [...this.items, { line: 0, reason: `... and ${this.overflow} more problems` }];
  }
}

export const describeError = (error: FileError, unit = 'line'): string =>
  `${error.line > 0 ? `${unit} ${error.line}` : 'file'}: ${error.reason}`;

export const describeErrors = (errors: FileError[], unit = 'line'): string =>
  errors.map((error) => `  ${describeError(error, unit)}`).join('\n');

/** A file, or the records meant to become one, that its format refuses. Carries every reason. */
export class FileRefused extends Error {
  constructor(
    readonly subject: string,
    readonly errors: FileError[],
    unit = 'line',
  ) {
    super(
      `${subject} breaks its format (${errors.length} problem${errors.length === 1 ? '' : 's'}):\n${describeErrors(errors, unit)}`,
    );
    this.name = 'FileRefused';
  }
}
