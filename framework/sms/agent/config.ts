/**
 * `sims.yaml` of the SIM agent (docs/otp.md): which SIM sits in which modem, and its own number, because ModemManager
 * often does not know the number of a prepaid SIM.
 *
 *   sims:
 *     - modem: 0                  # the index at the end of the modem's D-Bus path (mmcli -m 0) ...
 *       number: '+6281200000001'
 *     - modem: '860000000000001'  # ... or its equipment identifier (the IMEI), quoted: YAML would drop a leading zero
 *       number: '+6281200000002'
 *
 * An index changes when a modem is plugged into another port; an equipment identifier does not.
 */
import { parse } from 'yaml';
import { isE164 } from '../e164.ts';
import { maskNumber } from '../mask.ts';
import type { SimConfig } from './agent.ts';

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);

/** The SIMs of a `sims.yaml` text; throws with the entry and the rule it broke. */
export function parseSims(text: string, where = 'sims.yaml'): SimConfig[] {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    throw new Error(`${where} is not valid YAML: ${(error as Error).message.split('\n')[0]}`, { cause: error });
  }
  if (!isRecord(doc)) throw new Error(`${where} must be a map with a "sims" list`);
  const unknown = Object.keys(doc).filter((key) => key !== 'sims');
  if (unknown.length > 0) throw new Error(`${where}: unknown key(s) ${unknown.join(', ')} (allowed: sims)`);
  const list = doc.sims;
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${where}: sims must be a non-empty list`);
  const sims: SimConfig[] = [];
  const modems = new Set<string>();
  const numbers = new Set<string>();
  list.forEach((entry: unknown, i) => {
    const at = `${where} sims[${i}]`;
    if (!isRecord(entry)) throw new Error(`${at} must be a map { modem, number }`);
    const extra = Object.keys(entry).filter((key) => key !== 'modem' && key !== 'number');
    if (extra.length > 0) throw new Error(`${at}: unknown key(s) ${extra.join(', ')} (allowed: modem, number)`);
    const number = entry.number;
    if (typeof number !== 'string' || !isE164(number))
      throw new Error(`${at}.number must be an E.164 number: a "+" and 8 to 15 digits (quote it in YAML)`);
    if (numbers.has(number)) throw new Error(`${at}.number ${maskNumber(number)} is listed twice`);
    numbers.add(number);
    const modem = entry.modem;
    let parsed: SimConfig['modem'];
    if (typeof modem === 'number') {
      if (!Number.isInteger(modem) || modem < 0 || String(modem).length > 4)
        throw new Error(
          `${at}.modem: a number is a modem index from 0 to 9999; quote an equipment identifier ("860...")`,
        );
      parsed = { index: modem };
    } else if (typeof modem === 'string' && /^[0-9A-Za-z]{6,32}$/.test(modem)) {
      parsed = { equipmentId: modem };
    } else if (typeof modem === 'string' && /^\d{1,4}$/.test(modem)) {
      parsed = { index: Number(modem) };
    } else {
      throw new Error(`${at}.modem must be a modem index (0) or a quoted equipment identifier (the IMEI)`);
    }
    const key = 'index' in parsed ? `index:${parsed.index}` : `id:${parsed.equipmentId}`;
    if (modems.has(key)) throw new Error(`${at}.modem is already used by another SIM`);
    modems.add(key);
    sims.push({ modem: parsed, number });
  });
  return sims;
}
