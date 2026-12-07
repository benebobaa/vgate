/**
 * ISO 8583 wire codec and stream framer (docs/legacy.md, "ISO 8583").
 * Pure, erasable TypeScript with node: builtins only so vgate's simulator runs it directly on Node 24.
 *
 * Fail-closed: encoding refuses undefined fields, bad charsets, bad date/time formats, and wrong lengths (fixed `n` is
 * left-padded only when explicitly opted in via `{ pad: true }`); decoding never pads or trims, requires uppercase hex
 * bitmaps, refuses an all-zero secondary bitmap when bit 1 is set, and refuses trailing bytes, undefined bitmap bits,
 * bad field charsets/formats, and variable lengths exceeding the specification's maximum.
 */
import { Buffer } from 'node:buffer';
import {
  FIELD_KEY_PATTERN,
  MTI_PATTERN,
  validateFieldValue,
  type FieldSpec,
  type Iso8583Message,
  type Iso8583Spec,
} from './spec.ts';

export class CodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodecError';
  }
}

export interface EncodeOptions {
  /** Left-pad fixed-length `n` fields with leading '0' when shorter than their length (test convenience). Default: false. */
  pad?: boolean;
}

/** Wraps an already-encoded message body in the specification's length prefix. */
export function frameBody(spec: Iso8583Spec, body: Buffer): Buffer {
  if (spec.frame.encoding === 'binary') {
    if (body.length > 0xffff) {
      throw new CodecError(`message body length ${body.length} exceeds 2-byte binary frame maximum (65535)`);
    }
    const header = Buffer.alloc(2);
    header.writeUInt16BE(body.length, 0);
    return Buffer.concat([header, body]);
  }
  if (body.length > 9999) {
    throw new CodecError(`message body length ${body.length} exceeds 4-digit ASCII frame maximum (9999)`);
  }
  const header = Buffer.from(String(body.length).padStart(4, '0'), 'ascii');
  return Buffer.concat([header, body]);
}

/** Verifies and strips the specification's length prefix from a single complete frame. */
export function unframeBody(spec: Iso8583Spec, frame: Buffer): Buffer {
  if (spec.frame.encoding === 'binary') {
    if (frame.length < 2) {
      throw new CodecError(`truncated 2-byte binary frame header (got ${frame.length} bytes)`);
    }
    const declared = frame.readUInt16BE(0);
    const actual = frame.length - 2;
    if (actual < declared) {
      throw new CodecError(`truncated message: frame header declares ${declared} bytes, got ${actual}`);
    }
    if (actual > declared) {
      throw new CodecError(`trailing bytes after frame: frame header declares ${declared} bytes, got ${actual}`);
    }
    return frame.subarray(2);
  }
  if (frame.length < 4) {
    throw new CodecError(`truncated 4-digit ASCII frame header (got ${frame.length} bytes)`);
  }
  const header = frame.subarray(0, 4).toString('latin1');
  if (!/^\d{4}$/.test(header)) {
    throw new CodecError(`invalid 4-digit ASCII frame header "${header}"`);
  }
  const declared = Number(header);
  const actual = frame.length - 4;
  if (actual < declared) {
    throw new CodecError(`truncated message: frame header declares ${declared} bytes, got ${actual}`);
  }
  if (actual > declared) {
    throw new CodecError(`trailing bytes after frame: frame header declares ${declared} bytes, got ${actual}`);
  }
  return frame.subarray(4);
}

function encodeField(fieldNum: number, field: FieldSpec, rawValue: string, options?: EncodeOptions): Buffer {
  const err = validateFieldValue(fieldNum, field, rawValue, options);
  if (err) throw new CodecError(err);

  const value =
    field.variable === undefined && field.type === 'n' && options?.pad === true
      ? rawValue.padStart(field.length, '0')
      : rawValue;

  const data = field.type === 'b' ? Buffer.from(value, 'hex') : Buffer.from(value, 'ascii');

  if (field.variable === undefined) return data;
  const prefixDigits = field.variable === 'LL' ? 2 : 3;
  const lenPrefix = String(data.length).padStart(prefixDigits, '0');
  return Buffer.concat([Buffer.from(lenPrefix, 'ascii'), data]);
}

/** Encodes an ISO 8583 message body (MTI + bitmap + fields, without the outer frame prefix). */
export function encodeBody(spec: Iso8583Spec, message: Iso8583Message, options?: EncodeOptions): Buffer {
  if (typeof message.mti !== 'string' || !MTI_PATTERN.test(message.mti)) {
    throw new CodecError(`invalid MTI "${String(message.mti)}": must be 4 ASCII digits`);
  }
  if (!message.fields || typeof message.fields !== 'object' || Array.isArray(message.fields)) {
    throw new CodecError('message.fields must be an object');
  }

  const entries: Array<[number, FieldSpec, string]> = [];
  for (const [key, value] of Object.entries(message.fields)) {
    if (!FIELD_KEY_PATTERN.test(key)) {
      throw new CodecError(`invalid field number "${key}": must be an integer between 2 and 128`);
    }
    const fieldNum = Number(key);
    const field = spec.fields[fieldNum];
    if (!field) {
      throw new CodecError(`field ${fieldNum} is not defined in the specification`);
    }
    if (typeof value !== 'string') {
      throw new CodecError(`field ${fieldNum} (${field.name}): value must be a string`);
    }
    entries.push([fieldNum, field, value]);
  }
  entries.sort((a, b) => a[0] - b[0]);

  const hasSecondary = entries.some(([num]) => num > 64);
  const primary = Buffer.alloc(8, 0);
  const secondary = hasSecondary ? Buffer.alloc(8, 0) : undefined;
  if (hasSecondary) {
    primary[0] |= 0x80; // bit 1 indicates secondary bitmap presence
  }
  for (const [num] of entries) {
    if (num <= 64) {
      const bit = num - 1;
      primary[Math.floor(bit / 8)] |= 0x80 >>> (bit % 8);
    } else {
      const bit = num - 65;
      secondary![Math.floor(bit / 8)] |= 0x80 >>> (bit % 8);
    }
  }

  const bitmapBuf =
    spec.bitmap.encoding === 'binary'
      ? secondary
        ? Buffer.concat([primary, secondary])
        : primary
      : Buffer.from((secondary ? Buffer.concat([primary, secondary]) : primary).toString('hex').toUpperCase(), 'ascii');

  const parts: Buffer[] = [Buffer.from(message.mti, 'ascii'), bitmapBuf];
  for (const [num, field, value] of entries) {
    parts.push(encodeField(num, field, value, options));
  }
  return Buffer.concat(parts);
}

/** Encodes a complete framed ISO 8583 message according to `spec`. */
export function encode(spec: Iso8583Spec, message: Iso8583Message, options?: EncodeOptions): Buffer {
  return frameBody(spec, encodeBody(spec, message, options));
}

function readBitmapBytes(spec: Iso8583Spec, body: Buffer, offset: number, label: string): [Buffer, number] {
  if (spec.bitmap.encoding === 'binary') {
    if (offset + 8 > body.length) {
      throw new CodecError(`truncated ${label} bitmap: need 8 bytes, have ${body.length - offset}`);
    }
    return [body.subarray(offset, offset + 8), offset + 8];
  }
  if (offset + 16 > body.length) {
    throw new CodecError(`truncated ${label} hex bitmap: need 16 ASCII hex chars, have ${body.length - offset}`);
  }
  const hex = body.subarray(offset, offset + 16).toString('latin1');
  if (!/^[0-9A-F]{16}$/.test(hex)) {
    throw new CodecError(`invalid ${label} uppercase hex bitmap "${hex}"`);
  }
  return [Buffer.from(hex, 'hex'), offset + 16];
}

/** Decodes an unframed ISO 8583 message body (MTI + bitmap + fields). */
export function decodeBody(spec: Iso8583Spec, body: Buffer): Iso8583Message {
  if (body.length < 4) {
    throw new CodecError(`truncated MTI: need 4 bytes, got ${body.length}`);
  }
  const mti = body.subarray(0, 4).toString('latin1');
  if (!MTI_PATTERN.test(mti)) {
    throw new CodecError(`invalid MTI "${mti}": must be 4 ASCII digits`);
  }
  let offset = 4;

  const [primary, afterPrimary] = readBitmapBytes(spec, body, offset, 'primary');
  offset = afterPrimary;

  const hasSecondary = (primary[0] & 0x80) !== 0;
  let secondary: Buffer | undefined;
  if (hasSecondary) {
    const [sec, afterSecondary] = readBitmapBytes(spec, body, offset, 'secondary');
    if (sec.every((byte) => byte === 0)) {
      throw new CodecError('secondary bitmap indicator (bit 1) is set, but secondary bitmap is all zeros');
    }
    secondary = sec;
    offset = afterSecondary;
  }

  const presentFields: number[] = [];
  for (let bit = 2; bit <= 64; bit++) {
    const idx = bit - 1;
    if ((primary[Math.floor(idx / 8)] & (0x80 >>> (idx % 8))) !== 0) {
      presentFields.push(bit);
    }
  }
  if (secondary) {
    for (let bit = 65; bit <= 128; bit++) {
      const idx = bit - 65;
      if ((secondary[Math.floor(idx / 8)] & (0x80 >>> (idx % 8))) !== 0) {
        presentFields.push(bit);
      }
    }
  }

  const fields: Record<number, string> = {};
  for (const fieldNum of presentFields) {
    const field = spec.fields[fieldNum];
    if (!field) {
      throw new CodecError(`bitmap bit set for undefined field ${fieldNum}`);
    }
    let byteLen: number;
    if (field.variable !== undefined) {
      const prefixDigits = field.variable === 'LL' ? 2 : 3;
      if (offset + prefixDigits > body.length) {
        throw new CodecError(
          `field ${fieldNum} (${field.name}): truncated ${field.variable} length prefix (need ${prefixDigits} bytes, have ${body.length - offset})`,
        );
      }
      const prefixStr = body.subarray(offset, offset + prefixDigits).toString('latin1');
      if (!/^\d+$/.test(prefixStr)) {
        throw new CodecError(
          `field ${fieldNum} (${field.name}): invalid ${field.variable} length prefix "${prefixStr}"`,
        );
      }
      byteLen = Number(prefixStr);
      offset += prefixDigits;
      if (byteLen === 0) {
        throw new CodecError(`field ${fieldNum} (${field.name}): ${field.variable} length prefix must be positive`);
      }
      if (byteLen > field.length) {
        throw new CodecError(
          `field ${fieldNum} (${field.name}): ${field.variable} length prefix ${byteLen} exceeds maximum ${field.length}`,
        );
      }
    } else {
      byteLen = field.length;
    }

    if (offset + byteLen > body.length) {
      throw new CodecError(
        `field ${fieldNum} (${field.name}): truncated data (need ${byteLen} bytes, have ${body.length - offset})`,
      );
    }
    const slice = body.subarray(offset, offset + byteLen);
    offset += byteLen;

    const value = field.type === 'b' ? slice.toString('hex').toUpperCase() : slice.toString('latin1');
    // Decoding never pads or trims; also verify the wire bytes conform to the field's charset and format.
    const err = validateFieldValue(fieldNum, field, value, { pad: false });
    if (err) throw new CodecError(err);
    fields[fieldNum] = value;
  }

  if (offset < body.length) {
    throw new CodecError(`trailing bytes after last bitmap field (${body.length - offset} extra bytes)`);
  }

  return { mti, fields };
}

/** Decodes a complete framed ISO 8583 message according to `spec`. */
export function decode(spec: Iso8583Spec, frame: Buffer): Iso8583Message {
  return decodeBody(spec, unframeBody(spec, frame));
}

/**
 * Extracts complete framed messages from a stream (or iterable) of TCP chunks, handling both split frames across
 * multiple chunks and multiple coalesced frames inside one chunk.
 * Yields each complete frame (including its length prefix, ready for `decode(spec, frame)`).
 */
export async function* readFrames(
  spec: Iso8583Spec,
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): AsyncGenerator<Buffer, void, void> {
  const headerSize = spec.frame.prefix;
  const binary = spec.frame.encoding === 'binary';
  let pending: Buffer = Buffer.alloc(0);

  for await (const rawChunk of chunks) {
    if (rawChunk.length === 0) continue;
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);

    while (pending.length >= headerSize) {
      let bodyLen: number;
      if (binary) {
        bodyLen = pending.readUInt16BE(0);
      } else {
        const header = pending.subarray(0, 4).toString('latin1');
        if (!/^\d{4}$/.test(header)) {
          throw new CodecError(`invalid 4-digit ASCII frame header "${header}"`);
        }
        bodyLen = Number(header);
      }
      const totalLen = headerSize + bodyLen;
      if (pending.length < totalLen) break;
      const frame = Buffer.from(pending.subarray(0, totalLen));
      pending = pending.subarray(totalLen);
      yield frame;
    }
  }

  if (pending.length > 0) {
    throw new CodecError(`truncated frame at end of stream (${pending.length} leftover bytes)`);
  }
}
