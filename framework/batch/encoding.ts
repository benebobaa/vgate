/**
 * The three encodings a batch file may declare. Decoding is strict (a byte the encoding does not allow is an error,
 * never a replacement character) and encoding is strict (a character the encoding cannot hold is an error, never `?`).
 */

export type Encoding = 'ascii' | 'utf-8' | 'latin1';

export const ENCODINGS: readonly Encoding[] = ['ascii', 'utf-8', 'latin1'];

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function decode(bytes: Uint8Array, encoding: Encoding): { text: string } | { error: string; offset?: number } {
  if (encoding === 'ascii') {
    const offset = bytes.findIndex((byte) => byte > 0x7f);
    if (offset >= 0)
      return {
        error: `byte 0x${bytes[offset].toString(16).toUpperCase().padStart(2, '0')} is not ASCII (the format says ascii)`,
        offset,
      };
    return { text: Buffer.from(bytes).toString('latin1') };
  }
  if (encoding === 'latin1') return { text: Buffer.from(bytes).toString('latin1') };
  try {
    return { text: UTF8.decode(bytes) };
  } catch {
    return { error: 'is not valid UTF-8 (the format says utf-8)' };
  }
}

export function encode(text: string, encoding: Encoding): { bytes: Buffer } | { error: string } {
  if (encoding === 'utf-8') {
    if (LONE_SURROGATE.test(text)) return { error: 'contains an unpaired surrogate, which UTF-8 cannot hold' };
    return { bytes: Buffer.from(text, 'utf8') };
  }
  const limit = encoding === 'ascii' ? 0x7f : 0xff;
  for (const char of text) {
    if (char.codePointAt(0)! > limit)
      return {
        error: `contains "${char}" (U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}), which ${encoding} cannot hold`,
      };
  }
  return { bytes: Buffer.from(text, 'latin1') };
}

export function byteLength(text: string, encoding: Encoding): number {
  return encoding === 'utf-8' ? Buffer.byteLength(text, 'utf8') : text.length;
}
