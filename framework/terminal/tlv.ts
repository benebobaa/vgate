/**
 * BER-TLV for EMV data (ISO 8583 field 55), docs/terminals.md. Pure TypeScript with node: builtins only.
 *
 * Encoding rules (ITU-T X.690 section 8.1, as profiled by EMV Book 3 Annex B "Rules for BER-TLV Data Objects"):
 *   - Tag: the first byte's bits 8-7 are the class and bit 6 says constructed (the value is itself TLV). When the low
 *     5 bits of the first byte are all 1 the tag continues in the next bytes: each has bit 8 set while more follow and
 *     clear on the last. The first continuation byte may not be 0x80 (a leading zero would make the tag ambiguous).
 *     EMV tags are up to 2 bytes in practice (9F02, 5F2A, BF0C); this module accepts up to 4.
 *   - Length: 0..127 in one byte; otherwise 0x81 + 1 byte, 0x82 + 2 bytes (up to 0x84 + 4 bytes). The shortest form
 *     must be used (a length that fits in the short form, or a long form with a leading zero byte, is refused, as in
 *     DER). 0x80 (indefinite length) and 0xFF are refused: EMV does not use them.
 *
 * The cryptogram (9F26) and every other value is supplied by the caller; nothing here derives issuer keys.
 */
import { Buffer } from 'node:buffer';

export class TlvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TlvError';
  }
}

export interface Tlv {
  /** Uppercase hex, 1 to 4 bytes, e.g. `9F02`. */
  tag: string;
  constructed: boolean;
  /** The value's bytes (for a constructed object, the bytes of its children). */
  value: Buffer;
  /** Parsed children of a constructed object. */
  children?: Tlv[];
}

/** What a caller gives the builder: a hex or byte value, or a list of children for a constructed tag. */
export interface TlvInput {
  tag: string;
  value: string | Buffer | TlvInput[];
}

export interface EmvTagInfo {
  name: string;
  /** Exact length in bytes when the tag has a fixed length; otherwise the range. */
  length: number | { min: number; max: number };
}

/** The common EMV tags (EMV Book 3 Annex A "Data Elements Dictionary"), by uppercase hex tag. */
export const EMV_TAGS: Readonly<Record<string, EmvTagInfo>> = {
  '4F': { name: 'applicationIdentifier', length: { min: 5, max: 16 } },
  '82': { name: 'applicationInterchangeProfile', length: 2 },
  '84': { name: 'dedicatedFileName', length: { min: 5, max: 16 } },
  '95': { name: 'terminalVerificationResults', length: 5 },
  '9A': { name: 'transactionDate', length: 3 },
  '9C': { name: 'transactionType', length: 1 },
  '5F2A': { name: 'transactionCurrencyCode', length: 2 },
  '5F34': { name: 'panSequenceNumber', length: 1 },
  '9F02': { name: 'amountAuthorised', length: 6 },
  '9F03': { name: 'amountOther', length: 6 },
  '9F09': { name: 'applicationVersionNumber', length: 2 },
  '9F10': { name: 'issuerApplicationData', length: { min: 1, max: 32 } },
  '9F1A': { name: 'terminalCountryCode', length: 2 },
  '9F26': { name: 'applicationCryptogram', length: 8 },
  '9F27': { name: 'cryptogramInformationData', length: 1 },
  '9F33': { name: 'terminalCapabilities', length: 3 },
  '9F34': { name: 'cvmResults', length: 3 },
  '9F35': { name: 'terminalType', length: 1 },
  '9F36': { name: 'applicationTransactionCounter', length: 2 },
  '9F37': { name: 'unpredictableNumber', length: 4 },
};

export const emvTagName = (tag: string): string | undefined => EMV_TAGS[tag.toUpperCase()]?.name;

const HEX = /^(?:[0-9A-Fa-f]{2})*$/;

/** Hex text to bytes; refuses anything but whole bytes. */
export function hexBytes(hex: string, what: string): Buffer {
  if (typeof hex !== 'string' || !HEX.test(hex)) throw new TlvError(`${what} must be hex text of whole bytes`);
  return Buffer.from(hex, 'hex');
}

/** Checks a tag written as hex and returns its bytes. */
export function tagBytes(tag: string): Buffer {
  if (typeof tag !== 'string' || !/^(?:[0-9A-Fa-f]{2}){1,4}$/.test(tag))
    throw new TlvError(`tag ${JSON.stringify(tag)} must be 1 to 4 bytes of hex (e.g. 9F02)`);
  const bytes = Buffer.from(tag, 'hex');
  const problem = tagProblem(bytes);
  if (problem !== undefined) throw new TlvError(`tag ${tag.toUpperCase()}: ${problem}`);
  return bytes;
}

/** Why `bytes` is not exactly one tag, or undefined when it is. */
function tagProblem(bytes: Buffer): string | undefined {
  const first = bytes[0];
  if (first === 0x00 || first === 0xff) return 'is a padding byte, not a tag';
  const long = (first & 0x1f) === 0x1f;
  if (!long) return bytes.length === 1 ? undefined : 'is longer than its first byte says (a 1-byte tag)';
  if (bytes.length < 2) return 'continues in the next byte but there is none';
  if (bytes[1] === 0x80) return 'has a leading zero in its tag number (0x80)';
  for (let i = 1; i < bytes.length; i++) {
    const more = (bytes[i] & 0x80) !== 0;
    if (i < bytes.length - 1 && !more) return 'ends before its last byte';
    if (i === bytes.length - 1 && more) return 'continues in the next byte but there is none';
  }
  return undefined;
}

export function isConstructedTag(tag: string): boolean {
  return (tagBytes(tag)[0] & 0x20) !== 0;
}

function lengthBytes(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const out: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) out.unshift(rest % 256);
  if (out.length > 4) throw new TlvError(`value length ${length} is too long`);
  return Buffer.from([0x80 | out.length, ...out]);
}

function checkKnownLength(tag: string, length: number): void {
  const info = EMV_TAGS[tag];
  if (!info) return;
  const ok =
    typeof info.length === 'number' ? length === info.length : length >= info.length.min && length <= info.length.max;
  if (!ok) {
    const want = typeof info.length === 'number' ? `${info.length}` : `${info.length.min} to ${info.length.max}`;
    throw new TlvError(`tag ${tag} (${info.name}) is ${want} byte(s), got ${length}`);
  }
}

function encodeOne(input: TlvInput): Buffer {
  if (typeof input !== 'object' || input === null) throw new TlvError('a TLV object must be { tag, value }');
  const tag = tagBytes(input.tag);
  const name = input.tag.toUpperCase();
  const constructed = (tag[0] & 0x20) !== 0;
  let value: Buffer;
  if (Array.isArray(input.value)) {
    if (!constructed) throw new TlvError(`tag ${name} is primitive: its value must be bytes, not a list of objects`);
    value = Buffer.concat(input.value.map(encodeOne));
  } else {
    if (constructed) throw new TlvError(`tag ${name} is constructed: its value must be a list of objects`);
    value = typeof input.value === 'string' ? hexBytes(input.value, `tag ${name} value`) : Buffer.from(input.value);
    checkKnownLength(name, value.length);
  }
  return Buffer.concat([tag, lengthBytes(value.length), value]);
}

/** Encodes TLV objects one after the other. Known EMV tags must have their documented length. */
export function buildTlv(items: TlvInput[]): Buffer {
  if (!Array.isArray(items)) throw new TlvError('buildTlv takes a list of { tag, value }');
  return Buffer.concat(items.map(encodeOne));
}

/** The same, as uppercase hex (the form of a `b` field in a specification). */
export const buildTlvHex = (items: TlvInput[]): string => buildTlv(items).toString('hex').toUpperCase();

/**
 * Parses a sequence of TLV objects, recursively for constructed tags. Refuses, naming the byte offset (from the start
 * of the whole input): a truncated tag or length, an indefinite or non-minimal length, a length past the end of the
 * data, a padding byte where a tag should start, and trailing bytes.
 */
export function parseTlv(data: Buffer | string): Tlv[] {
  const buf = typeof data === 'string' ? hexBytes(data, 'TLV data') : data;
  return parseRange(buf, 0, buf.length);
}

function parseRange(buf: Buffer, start: number, end: number): Tlv[] {
  const out: Tlv[] = [];
  let at = start;
  while (at < end) {
    const tagStart = at;
    const first = buf[at++];
    if (first === 0x00 || first === 0xff)
      throw new TlvError(
        `offset ${tagStart}: byte 0x${first.toString(16).toUpperCase().padStart(2, '0')} is padding, not a tag`,
      );
    let tagEnd = at;
    if ((first & 0x1f) === 0x1f) {
      if (at >= end) throw new TlvError(`offset ${tagStart}: truncated tag (the tag continues but the data ends)`);
      if (buf[at] === 0x80) throw new TlvError(`offset ${at}: leading zero in a tag number (0x80)`);
      for (;;) {
        if (at >= end) throw new TlvError(`offset ${tagStart}: truncated tag (the tag continues but the data ends)`);
        if (at - tagStart >= 4) throw new TlvError(`offset ${tagStart}: tag is longer than 4 bytes`);
        const next = buf[at++];
        if ((next & 0x80) === 0) break;
      }
      tagEnd = at;
    }
    const tag = buf.subarray(tagStart, tagEnd).toString('hex').toUpperCase();
    if (at >= end) throw new TlvError(`offset ${tagStart}: tag ${tag} has no length byte`);
    const lengthAt = at;
    const lead = buf[at++];
    let length: number;
    if (lead < 0x80) {
      length = lead;
    } else {
      const count = lead & 0x7f;
      if (lead === 0x80) throw new TlvError(`offset ${lengthAt}: tag ${tag}: indefinite length (0x80) is not allowed`);
      if (lead === 0xff) throw new TlvError(`offset ${lengthAt}: tag ${tag}: length byte 0xFF is not allowed`);
      if (count > 4)
        throw new TlvError(`offset ${lengthAt}: tag ${tag}: length of ${count} bytes is not supported (at most 4)`);
      if (at + count > end)
        throw new TlvError(`offset ${lengthAt}: tag ${tag}: truncated length (needs ${count} byte(s))`);
      length = 0;
      for (let i = 0; i < count; i++) length = length * 256 + buf[at + i];
      if (buf[at] === 0x00)
        throw new TlvError(`offset ${lengthAt}: tag ${tag}: length has a leading zero byte (not the shortest form)`);
      if (length < 0x80) throw new TlvError(`offset ${lengthAt}: tag ${tag}: length ${length} must use the short form`);
      at += count;
    }
    if (at + length > end)
      throw new TlvError(`offset ${lengthAt}: tag ${tag}: length ${length} exceeds the ${end - at} byte(s) left`);
    const value = buf.subarray(at, at + length);
    const constructed = (first & 0x20) !== 0;
    const item: Tlv = { tag, constructed, value };
    if (constructed) item.children = parseRange(buf, at, at + length);
    else {
      const info = EMV_TAGS[tag];
      if (info) {
        try {
          checkKnownLength(tag, length);
        } catch (error) {
          throw new TlvError(`offset ${tagStart}: ${(error as Error).message}`);
        }
      }
    }
    out.push(item);
    at += length;
  }
  return out;
}

/** The first object with `tag` in a parsed list (searching constructed objects too), as uppercase hex. */
export function findTlv(items: Tlv[], tag: string): string | undefined {
  const want = tag.toUpperCase();
  for (const item of items) {
    if (item.tag === want) return item.value.toString('hex').toUpperCase();
    if (item.children) {
      const inner = findTlv(item.children, want);
      if (inner !== undefined) return inner;
    }
  }
  return undefined;
}

/** `{ tag, name, value }` rows for a report; names come from EMV_TAGS. Values are hex: do not print a cryptogram you must hide. */
export function describeTlv(items: Tlv[]): Array<{ tag: string; name?: string; value?: string; children?: unknown[] }> {
  return items.map((item) => ({
    tag: item.tag,
    ...(emvTagName(item.tag) ? { name: emvTagName(item.tag) } : {}),
    ...(item.children ? { children: describeTlv(item.children) } : { value: item.value.toString('hex').toUpperCase() }),
  }));
}
