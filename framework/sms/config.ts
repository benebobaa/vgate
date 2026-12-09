/**
 * `sms:` of an environment in service.yaml (docs/otp.md): where a stage environment's one-time codes are read from
 * when the service sends real SMS to a test SIM that a `vgate sim-agent` watches. Pure parsing, so the rules are tested
 * without any agent. A sealed environment does not write it: its `sms-sink` dependency is the source.
 *
 *   sms:
 *     simFarm:
 *       url: https://sims.lab.example
 *       tokenEnv: SIM_AGENT_TOKEN        # the NAME of the environment variable that holds the token
 *       number: '+6281200000001'         # optional: lease this one SIM
 *       leaseSeconds: 600                # optional, 30-3600: how long the test holds the SIM
 *       leaseWaitSeconds: 30             # optional, 0-600: how long it waits when every SIM is taken
 *       allowInsecureHttp: false         # optional: plain http to a host that is not this machine
 */
import { isE164 } from './e164.ts';

export interface SimFarmConfig {
  /** The agent's base URL, without a trailing slash. */
  url: string;
  /** The name of the environment variable that holds the bearer token (read when a test leases, never stored). */
  tokenEnv: string;
  /** The MSISDN to lease; any free SIM when absent. */
  number?: string;
  leaseSeconds: number;
  leaseWaitSeconds: number;
}

export interface SmsConfig {
  simFarm: SimFarmConfig;
}

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);

function noUnknown(raw: Raw, allowed: readonly string[], at: string): void {
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknown.length > 0)
    throw new Error(`${at}: unknown field(s) ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
}

function boundedInteger(raw: Raw, field: string, at: string, min: number, max: number, fallback: number): number {
  const value = raw[field];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new Error(`${at}.${field} must be a whole number from ${min} to ${max} (got ${JSON.stringify(value)})`);
  return value;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** The parsed block, or undefined when the environment has none. */
export function parseSms(value: unknown, at: string): SmsConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error(`${at} must be a map (sms: { simFarm: { url, tokenEnv } })`);
  noUnknown(value, ['simFarm'], at);
  const farm = value.simFarm;
  if (!isRecord(farm)) throw new Error(`${at}.simFarm is required: { url, tokenEnv, number? }`);
  const here = `${at}.simFarm`;
  noUnknown(farm, ['url', 'tokenEnv', 'number', 'leaseSeconds', 'leaseWaitSeconds', 'allowInsecureHttp'], here);

  const rawUrl = farm.url;
  if (typeof rawUrl !== 'string' || rawUrl === '') throw new Error(`${here}.url is required`);
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${here}.url must be a URL (got ${JSON.stringify(rawUrl)})`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error(`${here}.url must be an http or https URL (got ${parsed.protocol})`);
  if (parsed.username !== '' || parsed.password !== '')
    throw new Error(`${here}.url must not carry credentials: the token comes from tokenEnv`);
  const allowInsecure = farm.allowInsecureHttp;
  if (allowInsecure !== undefined && typeof allowInsecure !== 'boolean')
    throw new Error(`${here}.allowInsecureHttp must be true or false`);
  // The bearer token and every one-time code would cross the network in clear text.
  if (parsed.protocol === 'http:' && !LOOPBACK.has(parsed.hostname) && allowInsecure !== true)
    throw new Error(
      `${here}.url is plain http to ${parsed.hostname}: the token and every code would travel unencrypted. ` +
        'Put the agent behind a TLS proxy and use https, or set allowInsecureHttp: true for a network you trust',
    );

  const tokenEnv = farm.tokenEnv;
  if (typeof tokenEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv))
    throw new Error(
      `${here}.tokenEnv must be the name of an environment variable (e.g. SIM_AGENT_TOKEN), not the token`,
    );

  const number = farm.number;
  if (number !== undefined && (typeof number !== 'string' || !isE164(number)))
    throw new Error(`${here}.number must be an E.164 number: a "+" and 8 to 15 digits (quote it in YAML)`);

  return {
    simFarm: {
      url: rawUrl.replace(/\/+$/, ''),
      tokenEnv,
      ...(number === undefined ? {} : { number: number }),
      leaseSeconds: boundedInteger(farm, 'leaseSeconds', here, 30, 3600, 600),
      leaseWaitSeconds: boundedInteger(farm, 'leaseWaitSeconds', here, 0, 600, 30),
    },
  };
}
