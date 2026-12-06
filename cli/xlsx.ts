/**
 * Minimal, dependency-free XLSX reader for `vgate criteria import`.
 *
 * Reads the ZIP central directory directly (`node:zlib` `inflateRawSync`), resolves `xl/workbook.xml` +
 * `xl/_rels/workbook.xml.rels`, `xl/sharedStrings.xml`, and the target worksheet XML. Reads shared strings, inline
 * strings, numbers, booleans, and cached formula values — never evaluates formulas or macros.
 *
 * Fail closed against hostile archives: refuses OLE2/encrypted files, legacy `.xls`, ZIP64, encrypted ZIP entries,
 * XML DOCTYPE/ENTITY declarations, excessive entry counts, and inflated sizes past the budget (default 50 MB).
 */
import { inflateRawSync } from 'node:zlib';

export const XLSX_MAX_INFLATED_BYTES = 50 * 1024 * 1024;
export const XLSX_MAX_ENTRIES = 2000;

export class XlsxError extends Error {}

export interface XlsxRow {
  /** 1-based Excel row number. */
  rowNumber: number;
  values: string[];
}

export interface XlsxSheet {
  sheetName: string;
  sheets: string[];
  headers: string[];
  rows: XlsxRow[];
}

export interface ReadXlsxOptions {
  sheet?: string;
  maxInflatedBytes?: number;
  maxEntries?: number;
}

interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  compSize: number;
  uncompSize: number;
  localHeaderOffset: number;
}

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_CD = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

/** Converts an Excel column letters reference (e.g. `A` -> 0, `Z` -> 25, `AA` -> 26) to a 0-based index. */
export function colToIndex(col: string): number {
  const upper = col.toUpperCase();
  if (!/^[A-Z]+$/.test(upper)) throw new XlsxError(`Invalid column reference: ${JSON.stringify(col)}`);
  let index = 0;
  for (let i = 0; i < upper.length; i++) {
    index = index * 26 + (upper.charCodeAt(i) - 64);
  }
  return index - 1;
}

function hasForbiddenExtraField(buf: Buffer, start: number, length: number): string | null {
  let pos = start;
  const end = start + length;
  while (pos + 4 <= end) {
    const headerId = buf.readUInt16LE(pos);
    const dataSize = buf.readUInt16LE(pos + 2);
    if (headerId === 0x0001) return 'ZIP64 archives are not supported';
    if (headerId === 0x9901) return 'Encrypted XLSX files are not supported: export to CSV first';
    pos += 4 + dataSize;
  }
  return null;
}

function normalizeEntryPath(raw: string): string {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  if (cleaned.includes('\0')) throw new XlsxError('XLSX archive contains a null byte in an entry path');
  const parts = cleaned.split('/');
  if (parts.some((p) => p === '..')) throw new XlsxError(`Unsafe path in XLSX archive: ${raw}`);
  return parts.filter((p) => p !== '' && p !== '.').join('/');
}

function resolveArchivePath(baseDir: string, target: string): string {
  if (target.startsWith('/')) return normalizeEntryPath(target);
  const combined = baseDir ? `${baseDir}/${target}` : target;
  const out: string[] = [];
  for (const part of combined.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) throw new XlsxError(`Relationship target escapes archive root: ${target}`);
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join('/');
}

function parseZipCentralDirectory(buf: Buffer, maxInflatedBytes: number, maxEntries: number): Map<string, ZipEntry> {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(OLE2_MAGIC)) {
    throw new XlsxError('Password-protected or legacy .xls file is not supported: export to CSV first');
  }
  if (buf.length < 22) throw new XlsxError('File is not a valid XLSX (ZIP) archive');

  // Scan backwards for End of Central Directory (max comment length 65535).
  const minPos = Math.max(0, buf.length - 22 - 65535);
  let eocdPos = -1;
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdPos = pos;
        break;
      }
    }
  }
  if (eocdPos < 0) throw new XlsxError('File is not a valid XLSX (ZIP) archive: missing central directory');

  if (eocdPos >= 20 && buf.readUInt32LE(eocdPos - 20) === SIG_ZIP64_LOCATOR) {
    throw new XlsxError('ZIP64 archives are not supported');
  }

  const diskNum = buf.readUInt16LE(eocdPos + 4);
  const cdDisk = buf.readUInt16LE(eocdPos + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdPos + 8);
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (
    diskNum === 0xffff ||
    cdDisk === 0xffff ||
    entriesOnDisk === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new XlsxError('ZIP64 archives are not supported');
  }
  if (diskNum !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new XlsxError('Multi-disk ZIP archives are not supported');
  }
  if (totalEntries > maxEntries) {
    throw new XlsxError(`XLSX archive has too many entries (${totalEntries} > ${maxEntries})`);
  }
  if (cdOffset + cdSize > eocdPos) {
    throw new XlsxError('XLSX central directory is out of bounds');
  }

  const entries = new Map<string, ZipEntry>();
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let declaredTotal = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd) throw new XlsxError('Truncated XLSX central directory');
    if (buf.readUInt32LE(pos) !== SIG_CD) throw new XlsxError('Corrupt XLSX central directory entry');

    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const recordEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdEnd) throw new XlsxError('Truncated XLSX central directory entry metadata');

    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0 || method === 99) {
      throw new XlsxError('Encrypted XLSX files are not supported: export to CSV first');
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new XlsxError('ZIP64 archives are not supported');
    }
    const extraProblem = hasForbiddenExtraField(buf, pos + 46 + nameLen, extraLen);
    if (extraProblem) throw new XlsxError(extraProblem);

    const encoding = (flags & 0x0800) !== 0 ? 'utf8' : 'latin1';
    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString(encoding);
    const name = normalizeEntryPath(rawName);
    if (name.toLowerCase() === 'encryptioninfo' || name.toLowerCase() === 'encryptedpackage') {
      throw new XlsxError('Encrypted XLSX files are not supported: export to CSV first');
    }

    declaredTotal += uncompSize;
    if (uncompSize > maxInflatedBytes || declaredTotal > maxInflatedBytes) {
      throw new XlsxError(`XLSX archive exceeds maximum inflated size (${maxInflatedBytes} bytes)`);
    }

    entries.set(name, { name, method, flags, compSize, uncompSize, localHeaderOffset });
    pos = recordEnd;
  }

  return entries;
}

class ZipReader {
  private readonly entries: Map<string, ZipEntry>;
  private readonly lowerIndex: Map<string, ZipEntry>;
  private totalInflated = 0;

  constructor(
    private readonly buf: Buffer,
    private readonly maxInflatedBytes: number,
    maxEntries: number,
  ) {
    this.entries = parseZipCentralDirectory(buf, maxInflatedBytes, maxEntries);
    this.lowerIndex = new Map<string, ZipEntry>();
    for (const [name, entry] of this.entries) {
      this.lowerIndex.set(name.toLowerCase(), entry);
    }
  }

  has(path: string): boolean {
    const norm = normalizeEntryPath(path);
    return this.entries.has(norm) || this.lowerIndex.has(norm.toLowerCase());
  }

  readText(path: string): string {
    return this.readBytes(path).toString('utf8');
  }

  private readBytes(path: string): Buffer {
    const norm = normalizeEntryPath(path);
    const entry = this.entries.get(norm) ?? this.lowerIndex.get(norm.toLowerCase());
    if (!entry) throw new XlsxError(`Missing required XLSX part: ${norm}`);

    const off = entry.localHeaderOffset;
    if (off + 30 > this.buf.length || this.buf.readUInt32LE(off) !== SIG_LOCAL) {
      throw new XlsxError(`Corrupt local header for XLSX entry ${entry.name}`);
    }
    const localFlags = this.buf.readUInt16LE(off + 6);
    if ((localFlags & 0x0001) !== 0 || (localFlags & 0x0040) !== 0) {
      throw new XlsxError('Encrypted XLSX files are not supported: export to CSV first');
    }
    const localNameLen = this.buf.readUInt16LE(off + 26);
    const localExtraLen = this.buf.readUInt16LE(off + 28);
    const extraProblem = hasForbiddenExtraField(this.buf, off + 30 + localNameLen, localExtraLen);
    if (extraProblem) throw new XlsxError(extraProblem);

    const dataStart = off + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compSize;
    if (dataEnd > this.buf.length) {
      throw new XlsxError(`Truncated data for XLSX entry ${entry.name}`);
    }

    const remaining = this.maxInflatedBytes - this.totalInflated;
    if (remaining < 0) {
      throw new XlsxError(`XLSX archive exceeds maximum inflated size (${this.maxInflatedBytes} bytes)`);
    }

    const compressed = this.buf.subarray(dataStart, dataEnd);
    let out: Buffer;
    if (entry.method === 0) {
      if (entry.compSize > remaining) {
        throw new XlsxError(`XLSX archive exceeds maximum inflated size (${this.maxInflatedBytes} bytes)`);
      }
      if (entry.compSize !== entry.uncompSize) {
        throw new XlsxError(`Stored entry size mismatch in XLSX entry ${entry.name}`);
      }
      out = compressed;
    } else if (entry.method === 8) {
      try {
        out = inflateRawSync(compressed, { maxOutputLength: remaining });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new XlsxError(`XLSX archive exceeds maximum inflated size (${this.maxInflatedBytes} bytes)`);
        }
        throw new XlsxError(`Could not decompress XLSX entry ${entry.name}: ${(error as Error).message}`);
      }
      if (entry.uncompSize > 0 && out.length !== entry.uncompSize) {
        throw new XlsxError(`Decompressed size mismatch for XLSX entry ${entry.name}`);
      }
    } else {
      throw new XlsxError(`Unsupported compression method ${entry.method} in XLSX entry ${entry.name}`);
    }

    this.totalInflated += out.length;
    if (this.totalInflated > this.maxInflatedBytes) {
      throw new XlsxError(`XLSX archive exceeds maximum inflated size (${this.maxInflatedBytes} bytes)`);
    }
    return out;
  }
}

function assertSafeXml(xml: string, part: string): void {
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new XlsxError(`XLSX part ${part} contains a disallowed DOCTYPE or ENTITY declaration`);
  }
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const code = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return '';
        return String.fromCodePoint(code);
      }
    }
  });
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of raw.matchAll(re)) {
    const val = match[2] ?? match[3] ?? '';
    attrs[match[1]] = decodeXmlEntities(val);
  }
  return attrs;
}

function extractTextRuns(fragment: string): string {
  // Drop phonetic guide runs (<rPh>...</rPh>) so furigana/pronunciation metadata is not concatenated onto text.
  const clean = fragment.replace(/<(?:[A-Za-z0-9_]+:)?rPh\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9_]+:)?rPh>/g, '');
  let out = '';
  const re = /<(?:[A-Za-z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?t>/g;
  for (const match of clean.matchAll(re)) {
    out += decodeXmlEntities(match[1]);
  }
  return out;
}

function parseWorkbookSheets(xml: string): Array<{ name: string; rId: string }> {
  assertSafeXml(xml, 'xl/workbook.xml');
  const sheets: Array<{ name: string; rId: string }> = [];
  const re = /<(?:[A-Za-z0-9_]+:)?sheet\b([^>]*?)\/?>/g;
  for (const match of xml.matchAll(re)) {
    const attrs = parseAttributes(match[1]);
    const name = attrs.name;
    const rId = attrs['r:id'] ?? Object.entries(attrs).find(([k]) => k.endsWith(':id'))?.[1];
    if (name !== undefined && rId) sheets.push({ name, rId });
  }
  return sheets;
}

function parseRelationships(xml: string, part: string): Map<string, string> {
  assertSafeXml(xml, part);
  const rels = new Map<string, string>();
  const re = /<(?:[A-Za-z0-9_]+:)?Relationship\b([^>]*?)\/?>/g;
  for (const match of xml.matchAll(re)) {
    const attrs = parseAttributes(match[1]);
    if (attrs.Id && attrs.Target) rels.set(attrs.Id, attrs.Target);
  }
  return rels;
}

function parseSharedStrings(xml: string): string[] {
  assertSafeXml(xml, 'xl/sharedStrings.xml');
  const strings: string[] = [];
  const re = /<(?:[A-Za-z0-9_]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?si>/g;
  for (const match of xml.matchAll(re)) {
    strings.push(extractTextRuns(match[1]));
  }
  return strings;
}

function parseWorksheet(xml: string, part: string, sharedStrings: readonly string[]): XlsxRow[] {
  assertSafeXml(xml, part);
  const rows: XlsxRow[] = [];
  const rowRe = /<(?:[A-Za-z0-9_]+:)?row\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?row>/g;
  const cellRe = /<(?:[A-Za-z0-9_]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?c>)/g;
  const valueRe = /<(?:[A-Za-z0-9_]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?v>/;
  const inlineRe = /<(?:[A-Za-z0-9_]+:)?is\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?is>/;

  let lastRowNum = 0;
  for (const rowMatch of xml.matchAll(rowRe)) {
    const rowAttrs = parseAttributes(rowMatch[1]);
    const parsedRowNum = rowAttrs.r ? Number.parseInt(rowAttrs.r, 10) : lastRowNum + 1;
    const rowNumber = Number.isInteger(parsedRowNum) && parsedRowNum > 0 ? parsedRowNum : lastRowNum + 1;
    lastRowNum = rowNumber;

    const values: string[] = [];
    let nextCol = 0;

    for (const cellMatch of rowMatch[2].matchAll(cellRe)) {
      const attrs = parseAttributes(cellMatch[1]);
      const body = cellMatch[2] ?? '';
      let colIndex = nextCol;
      if (attrs.r) {
        const letters = /^([A-Za-z]+)/.exec(attrs.r)?.[1];
        if (letters) colIndex = colToIndex(letters);
      }
      // Excel's last column is XFD (index 16383): a larger reference is a hostile file, not a sheet.
      if (colIndex > 16383) throw new XlsxError(`cell ${attrs.r ?? ''} is beyond the last spreadsheet column (XFD)`);
      nextCol = colIndex + 1;

      while (values.length < colIndex) values.push('');

      const type = attrs.t ?? '';
      let text = '';
      if (type === 'inlineStr') {
        const isMatch = inlineRe.exec(body);
        text = isMatch ? extractTextRuns(isMatch[1]) : extractTextRuns(body);
      } else if (type === 's') {
        const vMatch = valueRe.exec(body);
        if (vMatch) {
          const idx = Number.parseInt(vMatch[1].trim(), 10);
          if (!Number.isInteger(idx) || idx < 0 || idx >= sharedStrings.length) {
            throw new XlsxError(`Invalid shared string index ${vMatch[1].trim()} in ${part} row ${rowNumber}`);
          }
          text = sharedStrings[idx];
        }
      } else if (type === 'b') {
        const vMatch = valueRe.exec(body);
        if (vMatch) text = vMatch[1].trim() === '1' ? 'TRUE' : 'FALSE';
      } else {
        // Numbers (`n` or omitted), cached formula strings (`str`), or formula errors (`e`): read `<v>` only, never `<f>`.
        const vMatch = valueRe.exec(body);
        if (vMatch) text = decodeXmlEntities(vMatch[1]);
      }

      values[colIndex] = text;
    }

    // Trim trailing empty cells.
    while (values.length > 0 && values[values.length - 1] === '') values.pop();
    if (values.some((v) => v.trim() !== '')) {
      rows.push({ rowNumber, values });
    }
  }

  return rows;
}

/** Reads one worksheet of an XLSX workbook from raw bytes into headers and 1-based Excel rows. */
export function readXlsx(buffer: Buffer, options: ReadXlsxOptions = {}): XlsxSheet {
  const maxInflatedBytes = options.maxInflatedBytes ?? XLSX_MAX_INFLATED_BYTES;
  const maxEntries = options.maxEntries ?? XLSX_MAX_ENTRIES;
  const zip = new ZipReader(buffer, maxInflatedBytes, maxEntries);

  const workbookXml = zip.readText('xl/workbook.xml');
  const sheets = parseWorkbookSheets(workbookXml);
  if (sheets.length === 0) throw new XlsxError('XLSX workbook declares no sheets');

  const relsXml = zip.readText('xl/_rels/workbook.xml.rels');
  const rels = parseRelationships(relsXml, 'xl/_rels/workbook.xml.rels');

  const targetSheet = options.sheet !== undefined ? sheets.find((s) => s.name === options.sheet) : sheets[0];
  if (!targetSheet) {
    throw new XlsxError(
      `Sheet ${JSON.stringify(options.sheet)} not found. Available sheets: ${sheets.map((s) => s.name).join(', ')}`,
    );
  }

  const relTarget = rels.get(targetSheet.rId);
  if (!relTarget) {
    throw new XlsxError(`Workbook relationship ${targetSheet.rId} for sheet "${targetSheet.name}" is missing`);
  }
  const sheetPath = resolveArchivePath('xl', relTarget);

  const sharedStrings = zip.has('xl/sharedStrings.xml') ? parseSharedStrings(zip.readText('xl/sharedStrings.xml')) : [];

  const allRows = parseWorksheet(zip.readText(sheetPath), sheetPath, sharedStrings);
  const sheetNames = sheets.map((s) => s.name);
  if (allRows.length === 0) {
    return { sheetName: targetSheet.name, sheets: sheetNames, headers: [], rows: [] };
  }

  const headers = allRows[0].values.map((h) => h.trim());
  const rows = allRows.slice(1);
  return { sheetName: targetSheet.name, sheets: sheetNames, headers, rows };
}
