/**
 * ISO 9564 PIN blocks (docs/terminals.md). Format 0 only, encrypted under a test zone PIN key with TDES (ECB, one
 * 8-byte block). Format 4 (AES) is not implemented: it is not proven against a published vector here.
 *
 * Format 0 (ISO 9564-1, "ISO format 0", the same block as ANSI X9.8):
 *   PIN field : 0 | N | P1..PN | F fill to 16 nibbles           N = PIN length (4..12), fill nibbles are F
 *   PAN field : 0000 | the 12 rightmost digits of the PAN, check digit excluded
 *   clear block = PIN field XOR PAN field; the encrypted block is TDES(clear block) under the PIN key.
 *
 * The PIN, the clear block and the key never appear in an error, in `toJSON` or when a value is inspected: a
 * `PinKey` prints as `<PinKey: 16 bytes>`.
 */
import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv } from 'node:crypto';
import { inspect } from 'node:util';

export class PinBlockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PinBlockError';
  }
}

/** A test zone PIN key: 2-key (16 bytes) or 3-key (24 bytes) TDES. It never prints its value. */
export class PinKey {
  readonly #bytes: Buffer;

  private constructor(bytes: Buffer) {
    this.#bytes = bytes;
  }

  /** From hex text (32 or 48 hex characters). The error names the length it got, never the value. */
  static fromHex(hex: string): PinKey {
    if (typeof hex !== 'string' || !/^(?:[0-9A-Fa-f]{2})+$/.test(hex))
      throw new PinBlockError('PIN key must be hex text (32 hex characters for 2-key TDES, 48 for 3-key)');
    const bytes = Buffer.from(hex, 'hex');
    if (bytes.length !== 16 && bytes.length !== 24)
      throw new PinBlockError(`PIN key must be 16 or 24 bytes (TDES), got ${bytes.length}`);
    return new PinKey(bytes);
  }

  get length(): number {
    return this.#bytes.length;
  }

  /** The 24-byte key node:crypto wants (a 2-key key is K1 K2 K1). */
  tdesKey(): Buffer {
    return this.#bytes.length === 16
      ? Buffer.concat([this.#bytes, this.#bytes.subarray(0, 8)])
      : Buffer.from(this.#bytes);
  }

  toJSON(): string {
    return `<PinKey: ${this.#bytes.length} bytes>`;
  }

  toString(): string {
    return this.toJSON();
  }

  [inspect.custom](): string {
    return this.toJSON();
  }
}

/** TDES (EDE) of one or more whole 8-byte blocks, ECB, no padding. */
export function tdesEncrypt(key: PinKey, block: Buffer): Buffer {
  if (block.length === 0 || block.length % 8 !== 0) throw new PinBlockError('TDES input must be whole 8-byte blocks');
  const cipher = createCipheriv('des-ede3-ecb', key.tdesKey(), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

export function tdesDecrypt(key: PinKey, block: Buffer): Buffer {
  if (block.length === 0 || block.length % 8 !== 0) throw new PinBlockError('TDES input must be whole 8-byte blocks');
  const cipher = createDecipheriv('des-ede3-ecb', key.tdesKey(), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

/** The 8-byte PAN field of format 0: 0000 and the 12 rightmost PAN digits without the check digit. */
export function panField(pan: string): Buffer {
  if (typeof pan !== 'string' || !/^\d{13,19}$/.test(pan)) throw new PinBlockError('PAN must be 13 to 19 digits');
  const withoutCheck = pan.slice(0, -1);
  return Buffer.from(`0000${withoutCheck.slice(-12)}`, 'hex');
}

function checkPin(pin: unknown): asserts pin is string {
  if (typeof pin !== 'string' || !/^\d{4,12}$/.test(pin)) throw new PinBlockError('PIN must be 4 to 12 digits');
}

const xor = (a: Buffer, b: Buffer): Buffer => Buffer.from(a.map((byte, i) => byte ^ b[i]));

/** The clear ISO 9564 format 0 block (8 bytes). */
export function clearPinBlock0(pin: string, pan: string): Buffer {
  checkPin(pin);
  const pinField = Buffer.from(`0${pin.length.toString(16)}${pin}`.padEnd(16, 'F'), 'hex');
  return xor(pinField, panField(pan));
}

/** The encrypted block as uppercase hex (16 characters), the value of a `b` 8-byte field such as 52. */
export function encryptPinBlock0(pin: string, pan: string, key: PinKey): string {
  return tdesEncrypt(key, clearPinBlock0(pin, pan)).toString('hex').toUpperCase();
}

/** The PIN inside a clear format 0 block, refusing a block that is not one. The error never holds PIN digits. */
export function pinFromClearBlock0(clear: Buffer, pan: string): string {
  if (clear.length !== 8) throw new PinBlockError(`PIN block must be 8 bytes, got ${clear.length}`);
  const pinField = xor(clear, panField(pan)).toString('hex').toUpperCase();
  if (pinField[0] !== '0') throw new PinBlockError(`not an ISO 9564 format 0 block (format nibble ${pinField[0]})`);
  const length = parseInt(pinField[1], 16);
  if (length < 4 || length > 12) throw new PinBlockError(`PIN length nibble ${pinField[1]} is outside 4..12`);
  const pin = pinField.slice(2, 2 + length);
  if (!/^\d+$/.test(pin)) throw new PinBlockError('PIN field holds a non-digit nibble');
  if (!/^F*$/.test(pinField.slice(2 + length))) throw new PinBlockError('PIN field fill nibbles are not all F');
  return pin;
}

/** Decrypts an encrypted format 0 block (hex) and returns the PIN: for a fake host or issuer that verifies it. */
export function decryptPinBlock0(blockHex: string, pan: string, key: PinKey): string {
  if (!/^[0-9A-Fa-f]{16}$/.test(blockHex)) throw new PinBlockError('encrypted PIN block must be 16 hex characters');
  return pinFromClearBlock0(tdesDecrypt(key, Buffer.from(blockHex, 'hex')), pan);
}
