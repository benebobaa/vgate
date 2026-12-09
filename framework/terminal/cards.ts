/**
 * Test cards (docs/terminals.md): invented or documented test PANs only, their track 2 equivalent (field 35), a PIN
 * and the card's own EMV data. A card prints masked: the PAN as first 6 + last 4, the expiry hidden, the PIN never.
 *
 * Only PANs that are Luhn-valid and either on the list of widely documented test numbers or in vgate's invented
 * range (the six-digit prefix 999999, which no issuer uses) are accepted, so a real card number pasted into a test
 * is refused instead of travelling through the reports.
 */
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { parse } from 'yaml';
import { hexBytes, tagBytes, TlvError } from './tlv.ts';

export class CardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CardError';
  }
}

/** The invented PAN prefix of vgate's own test cards. */
export const INVENTED_PAN_PREFIX = '999999';

/** Test PANs the payment industry documents for sandboxes (Visa, Mastercard, American Express, Discover, JCB, Diners). */
export const DOCUMENTED_TEST_PANS: readonly string[] = [
  '4111111111111111',
  '4012888888881881',
  '4242424242424242',
  '5555555555554444',
  '5105105105105100',
  '2223003122003222',
  '378282246310005',
  '371449635398431',
  '6011111111111117',
  '6011000990139424',
  '3530111333300000',
  '30569309025904',
];

export function luhnValid(digits: string): boolean {
  if (!/^\d{12,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** The Luhn check digit that completes `partial` (the PAN without its last digit). */
export function luhnCheckDigit(partial: string): string {
  if (!/^\d{11,18}$/.test(partial)) throw new CardError('a PAN body must be 11 to 18 digits');
  for (let digit = 0; digit <= 9; digit++) if (luhnValid(`${partial}${digit}`)) return String(digit);
  throw new CardError('no check digit found');
}

/** An invented PAN: the invented prefix, `body` (digits) and the check digit. `invented('1234567')` is 16 digits. */
export function inventedPan(body: string, length = 16): string {
  if (!/^\d+$/.test(body)) throw new CardError('the body of an invented PAN must be digits');
  const partial = `${INVENTED_PAN_PREFIX}${body}`.padEnd(length - 1, '0');
  if (partial.length !== length - 1)
    throw new CardError(
      `an invented PAN of ${length} digits takes a body of at most ${length - 1 - INVENTED_PAN_PREFIX.length} digits`,
    );
  return `${partial}${luhnCheckDigit(partial)}`;
}

/** First 6 and last 4 digits, the rest `*`; a value of 10 digits or fewer is all `*`. */
export function maskPan(pan: string): string {
  return pan.length <= 10 ? '*'.repeat(pan.length) : `${pan.slice(0, 6)}${'*'.repeat(pan.length - 10)}${pan.slice(-4)}`;
}

export interface CardInput {
  /** A label for reports (`visa-test`); never the PAN. */
  name?: string;
  pan: string;
  /** YYMM. */
  expiry: string;
  /** Three digits (ISO 7813), e.g. `201` (international, chip). */
  serviceCode: string;
  /** The PIN of the card; a transaction may give its own. Never printed. */
  pin?: string;
  /** Digits that follow the service code in track 2 (PIN verification data and the like). */
  discretionary?: string;
  /** The card's own EMV data by tag (hex values): AIP 82, ATC 9F36, IAD 9F10, cryptogram 9F26, CID 9F27, AID 84 or 4F. */
  emv?: Record<string, string>;
}

/** EMV tags that hold the PAN or track data: the card's PAN is the card's, never smuggled in through EMV data. */
const CARD_DATA_TAGS = ['5A', '56', '57', '9F6B', '5F20', '9F0B'];

const CARD_KEYS = ['name', 'pan', 'expiry', 'serviceCode', 'pin', 'discretionary', 'emv'];

/** A test card. Fields read normally; printing, JSON and inspection show the masked card. */
export class TestCard {
  readonly name: string | undefined;
  readonly #pan: string;
  readonly #expiry: string;
  readonly #serviceCode: string;
  readonly #pin: string | undefined;
  readonly #discretionary: string;
  readonly #emv: Readonly<Record<string, string>>;

  constructor(input: CardInput) {
    if (typeof input !== 'object' || input === null) throw new CardError('a card is { pan, expiry, serviceCode }');
    const unknown = Object.keys(input).filter((key) => !CARD_KEYS.includes(key));
    if (unknown.length > 0)
      throw new CardError(`card: unknown key(s) ${unknown.join(', ')} (allowed: ${CARD_KEYS.join(', ')})`);
    const { pan, expiry, serviceCode } = input;
    if (typeof pan !== 'string' || !/^\d{13,19}$/.test(pan)) throw new CardError('card.pan must be 13 to 19 digits');
    if (!luhnValid(pan)) throw new CardError(`card.pan ${maskPan(pan)} does not pass the Luhn check`);
    if (!pan.startsWith(INVENTED_PAN_PREFIX) && !DOCUMENTED_TEST_PANS.includes(pan))
      throw new CardError(
        `card.pan ${maskPan(pan)} is neither a documented test number nor in the invented range (${INVENTED_PAN_PREFIX}...): ` +
          'use inventedPan() or a documented test number; a real card number never goes into a test',
      );
    if (typeof expiry !== 'string' || !/^\d{2}(?:0[1-9]|1[0-2])$/.test(expiry))
      throw new CardError('card.expiry must be YYMM (e.g. 3012)');
    if (typeof serviceCode !== 'string' || !/^\d{3}$/.test(serviceCode))
      throw new CardError('card.serviceCode must be 3 digits');
    if (input.pin !== undefined && (typeof input.pin !== 'string' || !/^\d{4,12}$/.test(input.pin)))
      throw new CardError('card.pin must be 4 to 12 digits');
    const discretionary = input.discretionary ?? '';
    if (typeof discretionary !== 'string' || !/^\d*$/.test(discretionary))
      throw new CardError('card.discretionary must be digits');
    if (`${pan}=${expiry}${serviceCode}${discretionary}`.length > 37)
      throw new CardError(
        'card: track 2 (PAN, separator, expiry, service code, discretionary data) is longer than 37 characters',
      );
    const emv: Record<string, string> = {};
    for (const [tag, value] of Object.entries(input.emv ?? {})) {
      try {
        tagBytes(tag);
        hexBytes(value, `card.emv.${tag}`);
        if (CARD_DATA_TAGS.includes(tag.toUpperCase()))
          throw new TlvError(
            `tag ${tag.toUpperCase()} carries the PAN or cardholder data: set pan on the card instead`,
          );
      } catch (error) {
        throw new CardError(`card.emv.${tag}: ${error instanceof TlvError ? error.message : String(error)}`);
      }
      emv[tag.toUpperCase()] = value.toUpperCase();
    }
    this.name = input.name;
    this.#pan = pan;
    this.#expiry = expiry;
    this.#serviceCode = serviceCode;
    this.#pin = input.pin;
    this.#discretionary = discretionary;
    this.#emv = Object.freeze(emv);
  }

  get pan(): string {
    return this.#pan;
  }
  get expiry(): string {
    return this.#expiry;
  }
  get serviceCode(): string {
    return this.#serviceCode;
  }
  /** The card's PIN, when it has one. */
  get pin(): string | undefined {
    return this.#pin;
  }
  /** Track 2 equivalent data (field 35): `PAN=YYMMSSS<discretionary>`. */
  get track2(): string {
    return `${this.#pan}=${this.#expiry}${this.#serviceCode}${this.#discretionary}`;
  }
  /** Chip card: the card carries EMV data. */
  get chip(): boolean {
    return Object.keys(this.#emv).length > 0;
  }
  get emv(): Readonly<Record<string, string>> {
    return this.#emv;
  }

  /** Every secret string of the card, for scrubbing text that must not carry them. */
  secrets(): string[] {
    return [this.#pan, this.track2, ...(this.#pin ? [this.#pin] : [])];
  }

  toJSON(): Record<string, unknown> {
    return {
      ...(this.name ? { name: this.name } : {}),
      pan: maskPan(this.#pan),
      expiry: '****',
      serviceCode: this.#serviceCode,
      pin: this.#pin === undefined ? undefined : `<${this.#pin.length} digits>`,
      emv: Object.keys(this.#emv),
    };
  }

  toString(): string {
    return `<TestCard ${this.name ?? ''} ${maskPan(this.#pan)}>`.replace('  ', ' ');
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

/** A card from its parts: `defineCard({ pan: inventedPan('1000001'), expiry: '3012', serviceCode: '201', pin: '1234' })`. */
export const defineCard = (input: CardInput): TestCard => new TestCard(input);

/** Cards from a YAML file: `name: { pan, expiry, serviceCode, pin?, discretionary?, emv?: { tag: hex } }`. */
export function loadCards(path: string): Record<string, TestCard> {
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new CardError(`cards file ${path}: ${(error as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new CardError(`cards file ${path} must be a map of name -> card`);
  const out: Record<string, TestCard> = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      throw new CardError(`cards file ${path}: ${name} must be a map`);
    const record = entry as Record<string, unknown>;
    // YAML reads 3012 or 0905 as a number and drops a leading zero: digits are written as quoted text.
    const text = (field: string, value: unknown): unknown => {
      if (typeof value === 'number')
        throw new CardError(`${field} must be quoted text (a YAML number loses its leading zeros)`);
      return value;
    };
    try {
      out[name] = new TestCard({
        name,
        ...record,
        pan: text('pan', record.pan),
        expiry: text('expiry', record.expiry),
        serviceCode: text('serviceCode', record.serviceCode),
        pin: text('pin', record.pin),
        discretionary: text('discretionary', record.discretionary),
      } as CardInput);
    } catch (error) {
      throw new CardError(`cards file ${path}: ${name}: ${(error as Error).message}`);
    }
  }
  return out;
}
