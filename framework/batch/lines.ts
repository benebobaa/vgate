/**
 * Splitting a file into lines under the format's line-ending rule: every line ends with the declared terminator, a
 * mixed file is an error, and the last line's terminator follows the format's `finalLineEnding`.
 */
import { decode, type Encoding } from './encoding.ts';
import { ErrorList } from './types.ts';

export type LineEnding = 'lf' | 'crlf';
export type FinalLineEnding = 'required' | 'forbidden';

const LF = 0x0a;
const CR = 0x0d;

/**
 * Checks the file as a whole (not empty, valid in its encoding, no byte order mark) and returns its lines as bytes
 * (without terminators), or undefined when the file cannot be read as lines at all.
 */
export function splitLines(
  bytes: Uint8Array,
  encoding: Encoding,
  lineEnding: LineEnding,
  finalLineEnding: FinalLineEnding,
  errors: ErrorList,
): Uint8Array[] | undefined {
  if (bytes.length === 0) {
    errors.add(0, 'the file is empty');
    return undefined;
  }
  const decoded = decode(bytes, encoding);
  if ('error' in decoded) {
    const line =
      decoded.offset === undefined ? 0 : bytes.subarray(0, decoded.offset).filter((b) => b === LF).length + 1;
    errors.add(line, decoded.error);
    return undefined;
  }
  if (decoded.text.startsWith('﻿')) {
    errors.add(1, 'begins with a byte order mark, which the format does not have');
    return undefined;
  }
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let at = 0; at < bytes.length; at += 1) {
    const byte = bytes[at];
    const number = lines.length + 1;
    if (byte === LF) {
      if (lineEnding === 'crlf') {
        if (at > start && bytes[at - 1] === CR) lines.push(bytes.subarray(start, at - 1));
        else {
          errors.add(number, 'ends with a line feed alone, but the format says crlf (mixed line endings)');
          lines.push(bytes.subarray(start, at));
        }
      } else lines.push(bytes.subarray(start, at));
      start = at + 1;
    } else if (byte === CR) {
      const paired = at + 1 < bytes.length && bytes[at + 1] === LF;
      if (lineEnding === 'lf')
        errors.add(number, 'contains a carriage return, but the format says lf (mixed line endings)');
      else if (!paired) errors.add(number, 'contains a carriage return that is not followed by a line feed');
    }
  }
  if (start < bytes.length) {
    const number = lines.length + 1;
    if (finalLineEnding === 'required')
      errors.add(number, 'the last line has no line ending, which the format requires');
    lines.push(bytes.subarray(start));
  } else if (finalLineEnding === 'forbidden') {
    errors.add(lines.length, 'the file ends with a line ending, which the format forbids');
  }
  return lines;
}

export const terminator = (lineEnding: LineEnding): string => (lineEnding === 'crlf' ? '\r\n' : '\n');
