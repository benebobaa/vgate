/**
 * RFC 4180 CSV parser and formula-injection-safe CSV formatter for `vgate criteria import` and `vgate criteria report`.
 *
 * Handles UTF-8 BOM, automatic delimiter detection (comma, semicolon for Excel in Indonesian/European locales, tab),
 * quoted multi-line fields, escaped quotes (`""`), and CRLF/LF line endings.
 */

export type CsvDelimiter = ',' | ';' | '\t';

export interface CsvRow {
  /** 1-based logical record number in the file (header is 1, first data row is 2). */
  rowNumber: number;
  values: string[];
}

export interface CsvTable {
  delimiter: CsvDelimiter;
  headers: string[];
  rows: CsvRow[];
}

const DELIMITERS: readonly CsvDelimiter[] = [',', ';', '\t'];
// Cells starting with = + - @ tab or CR are interpreted as formulas by spreadsheets (OWASP CSV Injection).
const FORMULA_LEAD = /^[=+\-@\t\r]/;

/**
 * Parses RFC 4180 records using a given delimiter. Throws on unterminated quotes or trailing garbage after a closing
 * quote. Stops after `maxRecords` if provided (used for delimiter detection).
 */
function parseRecords(text: string, delimiter: CsvDelimiter, maxRecords?: number): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStart = true;
  let recordIndex = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          const next = text[i + 1];
          if (next !== undefined && next !== delimiter && next !== '\r' && next !== '\n') {
            throw new Error(
              `Unexpected character ${JSON.stringify(next)} after closing quote on CSV row ${recordIndex}`,
            );
          }
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = '';
      fieldStart = true;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      records.push(row);
      if (maxRecords !== undefined && records.length >= maxRecords) return records;
      row = [];
      field = '';
      fieldStart = true;
      recordIndex++;
      continue;
    }

    field += ch;
    fieldStart = false;
  }

  if (inQuotes) throw new Error(`Unterminated quoted field in CSV on row ${recordIndex}`);

  // Keep the final record unless it is merely the empty tail after a trailing newline.
  if (row.length > 0 || field !== '') {
    row.push(field);
    records.push(row);
  }

  return records;
}

/**
 * Detects the field delimiter among `,`, `;` and tab by sampling the first non-empty records with each candidate and
 * picking the one with consistent column counts (> 1 column). Defaults to `,`.
 */
export function detectDelimiter(text: string): CsvDelimiter {
  const stripped = text.startsWith('\uFEFF') ? text.slice(1) : text;
  let best: { delimiter: CsvDelimiter; score: number; cols: number } | null = null;

  for (const delimiter of DELIMITERS) {
    let sample: string[][];
    try {
      sample = parseRecords(stripped, delimiter, 12).filter((r) => r.some((c) => c.trim() !== ''));
    } catch {
      continue;
    }
    if (sample.length === 0) continue;
    const cols = sample[0].length;
    if (cols <= 1) continue;

    const dataRows = sample.slice(1);
    const matching = dataRows.filter((r) => r.length === cols).length;
    const consistency = dataRows.length === 0 ? 1 : matching / dataRows.length;
    // Prefer high consistency across rows; break ties by wider column split, then candidate order (, ; \t).
    const score = consistency * 1000 + Math.min(cols, 100);
    if (best === null || score > best.score) {
      best = { delimiter, score, cols };
    }
  }

  return best?.delimiter ?? ',';
}

/** Parses a UTF-8 CSV document (with or without BOM) into headers and 1-based numbered data rows. */
export function parseCsv(text: string): CsvTable {
  const stripped = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const delimiter = detectDelimiter(stripped);
  const all = parseRecords(stripped, delimiter);

  let headerIndex = -1;
  for (let i = 0; i < all.length; i++) {
    if (all[i].some((cell) => cell.trim() !== '')) {
      headerIndex = i;
      break;
    }
  }
  if (headerIndex === -1) return { delimiter, headers: [], rows: [] };

  const headers = all[headerIndex].map((h) => h.trim());
  const rows: CsvRow[] = [];
  for (let i = headerIndex + 1; i < all.length; i++) {
    const values = all[i];
    if (!values.some((cell) => cell.trim() !== '')) continue;
    rows.push({ rowNumber: i + 1, values });
  }
  return { delimiter, headers, rows };
}

/**
 * Neutralises spreadsheet formula injection: any cell starting with `=`, `+`, `-`, `@`, tab or CR gets a leading `'`.
 */
export function neutralizeCsvCell(value: string): string {
  return FORMULA_LEAD.test(value) ? `'${value}` : value;
}

/** Formats one CSV cell per RFC 4180 after formula-injection neutralisation. */
export function csvCell(value: string): string {
  const safe = neutralizeCsvCell(value);
  if (/[",\r\n]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

/** Formats headers and rows as a formula-safe RFC 4180 CSV document. */
export function formatCsv(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))];
  return `${lines.join('\n')}\n`;
}
