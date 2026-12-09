/**
 * The `terminals` block of an environment in service.yaml (docs/terminals.md): the payment terminals and ATMs vgate
 * plays against a service that is itself an ISO 8583 host. Pure parsing; framework/config.ts calls it.
 *
 *   terminals:
 *     edc-1:
 *       spec: contracts/acquirer.iso8583.yaml   # the service's own inbound ISO 8583 interface (the M6 format)
 *       target: '{app.iso8583}'                 # host:port of the service's ISO 8583 listener
 *       type: pos                               # pos | atm
 *       terminalId: EDC00001                    # field 41
 *       merchantId: '000000000000001'           # field 42 (required for pos)
 *       timeoutMs: 30000                        # the terminal's answer timeout, after which it reverses
 */
import { resolve } from 'node:path';

export interface TerminalConfig {
  /** Absolute path of the service's ISO 8583 specification. */
  spec: string;
  /** `host:port`, or a `{name.key}` placeholder that stays as written until the environment is up. */
  target: string;
  type: 'pos' | 'atm';
  terminalId: string;
  merchantId?: string;
  /** How long the terminal waits for an answer before it reverses. Default 30000. */
  timeoutMs: number;
  /** Retries of an unanswered reversal (as 0421 advices when the specification defines them). Default 3. */
  reversalRetries: number;
  /** ISO 4217 numeric currency of field 49. Default `360` (IDR). */
  currency: string;
  /** Local time (fields 12, 13) is the clock's UTC time plus this many minutes. Default 0. */
  utcOffsetMinutes: number;
  /** The first STAN this terminal uses (1..999999). Default 1. */
  startStan: number;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_REVERSAL_RETRIES = 3;

const KEYS = [
  'spec',
  'target',
  'type',
  'terminalId',
  'merchantId',
  'timeoutMs',
  'reversalRetries',
  'currency',
  'utcOffsetMinutes',
  'startStan',
];
const NAME = /^[a-z][a-z0-9-]{0,30}$/;
const PLACEHOLDER = /\{[a-z][\w-]*\.[\w-]+\}/i;

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);

function text(raw: Raw, field: string, at: string): string {
  const value = raw[field];
  if (typeof value !== 'string' || value === '') throw new Error(`${at}.${field} is required (a non-empty string)`);
  return value;
}

function integer(raw: Raw, field: string, at: string, min: number, max: number, fallback: number): number {
  const value = raw[field];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new Error(`${at}.${field} must be an integer from ${min} to ${max}`);
  return value;
}

/** `host:port` (or a placeholder for it); throws on anything else. */
export function checkTarget(target: string, at: string): void {
  if (PLACEHOLDER.test(target)) return;
  const match = /^([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\]):(\d{1,5})$/.exec(target);
  const port = match ? Number(match[2]) : 0;
  if (!match || port < 1 || port > 65535)
    throw new Error(`${at}.target must be host:port (got ${JSON.stringify(target)})`);
}

/** Splits a resolved `host:port` (an IPv6 host is written in brackets). */
export function splitTarget(target: string): { host: string; port: number } {
  const match = /^(?:\[([0-9A-Fa-f:]+)\]|([A-Za-z0-9.-]+)):(\d{1,5})$/.exec(target);
  if (!match) throw new Error(`terminal target ${JSON.stringify(target)} is not host:port`);
  return { host: match[1] ?? match[2], port: Number(match[3]) };
}

export function parseTerminals(raw: unknown, dir: string, where = 'terminals'): Record<string, TerminalConfig> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw new Error(`${where} must be a map of name -> terminal`);
  const out: Record<string, TerminalConfig> = {};
  for (const [name, value] of Object.entries(raw)) {
    const at = `${where}.${name}`;
    if (!NAME.test(name)) throw new Error(`${at}: a terminal name is a lower-case label (letters, digits, -)`);
    if (!isRecord(value)) throw new Error(`${at} must be a map`);
    const unknown = Object.keys(value).filter((key) => !KEYS.includes(key));
    if (unknown.length > 0)
      throw new Error(`${at}: unknown key(s) ${unknown.join(', ')} (allowed: ${KEYS.join(', ')})`);
    const type = value.type;
    if (type !== 'pos' && type !== 'atm') throw new Error(`${at}.type must be pos or atm`);
    const target = text(value, 'target', at);
    checkTarget(target, at);
    const terminalId = text(value, 'terminalId', at);
    if (!/^[\x20-\x7E]{1,16}$/.test(terminalId))
      throw new Error(`${at}.terminalId must be 1 to 16 printable ASCII characters`);
    let merchantId: string | undefined;
    if (value.merchantId !== undefined) {
      merchantId = text(value, 'merchantId', at);
      if (!/^[\x20-\x7E]{1,15}$/.test(merchantId))
        throw new Error(`${at}.merchantId must be 1 to 15 printable ASCII characters`);
    }
    if (type === 'pos' && merchantId === undefined)
      throw new Error(`${at}.merchantId is required for a pos terminal (field 42)`);
    const currency = value.currency === undefined ? '360' : value.currency;
    if (typeof currency !== 'string' || !/^\d{3}$/.test(currency))
      throw new Error(`${at}.currency must be a 3-digit ISO 4217 code written as text ('360')`);
    out[name] = {
      spec: resolve(dir, text(value, 'spec', at)),
      target,
      type,
      terminalId,
      ...(merchantId !== undefined ? { merchantId } : {}),
      timeoutMs: integer(value, 'timeoutMs', at, 1, 600_000, DEFAULT_TIMEOUT_MS),
      reversalRetries: integer(value, 'reversalRetries', at, 0, 10, DEFAULT_REVERSAL_RETRIES),
      currency,
      utcOffsetMinutes: integer(value, 'utcOffsetMinutes', at, -720, 840, 0),
      startStan: integer(value, 'startStan', at, 1, 999_999, 1),
    };
  }
  return out;
}
