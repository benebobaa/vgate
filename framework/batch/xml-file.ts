/**
 * XML files: checked against the format's XSD (libxml2 through framework/xml). The declared encoding is held to the
 * bytes and to the document's own XML declaration, so a file the provider's parser would read differently from the
 * way the test did is refused. A schema that cannot be loaded or applied is an error, never "no errors".
 */
import { validateXsd } from '../xml/xml.ts';
import { decode } from './encoding.ts';
import type { XmlFormat } from './format.ts';
import { ErrorList, FileRefused, type ParseResult } from './types.ts';

/** Names an XML declaration may use for each declared encoding (an ascii file is also valid UTF-8). */
const DECLARED: Record<XmlFormat['encoding'], string[]> = {
  ascii: ['us-ascii', 'ascii', 'utf-8'],
  'utf-8': ['utf-8'],
  latin1: ['iso-8859-1', 'iso8859-1', 'latin1', 'iso_8859-1'],
};

/**
 * The text handed to libxml2. `text` is already decoded (the bytes were held to the format's encoding and the
 * declaration above), and xmllint-wasm writes a JS string into libxml2 as UTF-8, so the declaration must say UTF-8: left
 * as ISO-8859-1, libxml2 would decode the UTF-8 bytes of "é" a second time (and refuse aliases it does not know).
 */
export function forLibxml(text: string): string {
  return text.replace(/^(<\?xml\s[^>]*?encoding\s*=\s*)(["'])[^"']+\2/, '$1"UTF-8"');
}

export async function parse(format: XmlFormat, bytes: Uint8Array): Promise<ParseResult> {
  const errors = new ErrorList();
  if (bytes.length === 0) {
    errors.add(0, 'the file is empty');
    return { records: [], errors: errors.finish() };
  }
  const decoded = decode(bytes, format.encoding);
  if ('error' in decoded) {
    errors.add(0, decoded.error);
    return { records: [], errors: errors.finish() };
  }
  const { text } = decoded;
  if (text.startsWith('﻿')) {
    errors.add(1, 'begins with a byte order mark, which the format does not have');
    return { records: [], errors: errors.finish() };
  }
  const declaration = /^<\?xml\s[^>]*?encoding\s*=\s*["']([^"']+)["']/.exec(text);
  if (declaration) {
    if (!DECLARED[format.encoding].includes(declaration[1].toLowerCase()))
      errors.add(1, `the XML declaration says encoding ${declaration[1]} but the format says ${format.encoding}`);
  } else if (format.encoding === 'latin1')
    errors.add(1, 'a latin1 file needs an XML declaration with encoding="ISO-8859-1": a parser would read it as UTF-8');
  if (errors.count > 0) return { records: [], errors: errors.finish() };
  let reasons: string[];
  try {
    reasons = await validateXsd(forLibxml(text), format.schema);
  } catch (error) {
    errors.add(0, `the schema ${format.schema} could not be applied: ${(error as Error).message}`);
    return { records: [], errors: errors.finish() };
  }
  for (const reason of reasons) {
    const located = /^line (\d+): (.*)$/s.exec(reason);
    if (located) errors.add(Number(located[1]), located[2]);
    else errors.add(0, reason);
  }
  return { records: [], errors: errors.finish() };
}

/** An XML folder takes text or bytes: there are no records to render. */
export function render(_format: XmlFormat, _records: Record<string, unknown>[]): never {
  throw new FileRefused('the records', [
    { line: 0, reason: 'an XML file has no records: give its text (or bytes), which is checked against the schema' },
  ]);
}
