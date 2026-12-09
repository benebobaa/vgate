/**
 * ModemManager's `mmcli`, read as JSON (`-J`), through an injectable Executor (framework/mobile/exec.ts) so the tests
 * use a pretend modem (fake-mmcli.ts) and no modem is needed.
 *
 * What is read, and where ModemManager documents it (https://www.freedesktop.org/software/ModemManager/man/latest/mmcli.1.html;
 * the objects: https://www.freedesktop.org/software/ModemManager/api/latest/):
 *   mmcli -L -J                                {"modem-list": ["/org/freedesktop/ModemManager1/Modem/0", ...]}
 *   mmcli -m <n> -J                            {"modem": {"generic": {"equipment-identifier", "state", "sim", ...},
 *                                                         "3gpp": {"registration-state", ...}, "dbus-path"}}
 *   mmcli -m <n> --messaging-list-sms -J       {"modem.messaging.sms": ["/org/freedesktop/ModemManager1/SMS/0", ...]}
 *   mmcli -s <path> -J                         {"sms": {"content": {"number", "text", "data"},
 *                                                       "properties": {"pdu-type", "state", "storage", "timestamp", ...}}}
 *   mmcli -m <n> --messaging-delete-sms=<path> removes the message from the modem's storage
 * ModemManager prints a missing value as "--"; every reader below turns it into undefined. The field names follow the
 * mmcli man page and the D-Bus API; they have been written from that documentation and checked against a pretend
 * modem only, never against a real one (docs/otp.md, "Not proven on hardware").
 */
import { firstLine, type Executor } from '../../mobile/exec.ts';

export class MmcliError extends Error {
  readonly kind: 'missing' | 'failed' | 'malformed' | 'timeout';
  constructor(kind: MmcliError['kind'], message: string) {
    super(message);
    this.name = 'MmcliError';
    this.kind = kind;
  }
}

export interface ModemInfo {
  /** The number at the end of the D-Bus path: what `mmcli -m` takes. */
  index: number;
  path: string;
  /** The IMEI (GSM) or MEID (CDMA). A serial of the device: never printed in clear (mask.ts `serialHash`). */
  equipmentId: string | undefined;
  /** `MMModemState`: failed, unknown, initializing, locked, disabled, disabling, enabling, enabled, searching, registered, disconnecting, connecting, connected. */
  state: string;
  /** `MMModem3gppRegistrationState`: idle, home, searching, denied, unknown, roaming, home-sms-only, roaming-sms-only, ... */
  registration: string | undefined;
  /** `unlock-required`: `sim-pin`, `sim-puk`, ... ; undefined when the SIM needs nothing. */
  unlockRequired: string | undefined;
}

/** A message as `mmcli -s` shows it. The text is the message's: callers keep it in memory only and never log it. */
export interface RawSms {
  path: string;
  /** `content.number`: the sender of a received message. */
  number: string | undefined;
  text: string | undefined;
  /** `content.data` was set: a binary message, which this agent leaves alone. */
  hasData: boolean;
  /** `MMSmsState`: unknown, stored, receiving, received, sending, sent. */
  state: string;
  /** `MMSmsPduType`: unknown, deliver, submit, status-report, cdma-deliver, ... */
  pduType: string;
  storage: string | undefined;
  /** The SMSC's time stamp, as ModemManager prints it (ISO 8601); undefined when it has none. */
  timestamp: string | undefined;
}

type Json = Record<string, unknown>;

function value(text: unknown): string | undefined {
  return typeof text === 'string' && text !== '' && text !== '--' ? text : undefined;
}

function dig(root: unknown, ...keys: string[]): unknown {
  let at: unknown = root;
  for (const key of keys) {
    if (at === null || typeof at !== 'object') return undefined;
    at = (at as Json)[key];
  }
  return at;
}

const MODEM_PATH = /^\/org\/freedesktop\/ModemManager1\/Modem\/(\d+)$/;
const SMS_PATH = /^\/org\/freedesktop\/ModemManager1\/SMS\/\d+$/;

export const modemIndex = (path: string): number | undefined => {
  const match = MODEM_PATH.exec(path);
  return match ? Number(match[1]) : undefined;
};

export class Mmcli {
  constructor(
    private readonly exec: Executor,
    private readonly options: { binary?: string; timeoutMs?: number } = {},
  ) {}

  private async run(args: string[]): Promise<string> {
    const binary = this.options.binary ?? 'mmcli';
    // The agent's token is the agent's: mmcli does not need it.
    const result = await this.exec.run(binary, args, {
      timeoutMs: this.options.timeoutMs ?? 15_000,
      env: { VGATE_SIM_AGENT_TOKEN: undefined },
    });
    const what = `mmcli ${args.filter((arg) => arg !== '-J').join(' ')}`;
    if (result.missing) throw new MmcliError('missing', 'mmcli is not installed (ModemManager provides it)');
    if (result.timedOut) throw new MmcliError('timeout', `${what} did not answer in time`);
    // stderr only: stdout of a successful `-s` is a message, and a message is never put in an error.
    if (result.code !== 0)
      throw new MmcliError('failed', `${what} failed: ${firstLine(result.stderr) || `exit ${result.code}`}`);
    return result.stdout;
  }

  private async json(args: string[]): Promise<unknown> {
    const out = await this.run([...args, '-J']);
    try {
      return JSON.parse(out) as unknown;
    } catch {
      // Not the output: it may hold a message.
      throw new MmcliError('malformed', `mmcli ${args.join(' ')} printed JSON that does not parse`);
    }
  }

  /** The first line of `mmcli --version`. */
  async version(): Promise<string> {
    return firstLine(await this.run(['--version']));
  }

  /** The D-Bus paths of the modems ModemManager manages. */
  async listModems(): Promise<string[]> {
    const list = dig(await this.json(['-L']), 'modem-list');
    if (!Array.isArray(list) || !list.every((path) => typeof path === 'string'))
      throw new MmcliError('malformed', 'mmcli -L printed no "modem-list"');
    return list;
  }

  async modem(index: number): Promise<ModemInfo> {
    const doc = await this.json(['-m', String(index)]);
    const state = value(dig(doc, 'modem', 'generic', 'state'));
    if (state === undefined) throw new MmcliError('malformed', `mmcli -m ${index} printed no modem state`);
    const path = value(dig(doc, 'modem', 'dbus-path')) ?? `/org/freedesktop/ModemManager1/Modem/${index}`;
    return {
      index,
      path,
      equipmentId: value(dig(doc, 'modem', 'generic', 'equipment-identifier')),
      state,
      registration: value(dig(doc, 'modem', '3gpp', 'registration-state')),
      unlockRequired: value(dig(doc, 'modem', 'generic', 'unlock-required')),
    };
  }

  /** The D-Bus paths of the messages in the modem's storage. */
  async listSms(index: number): Promise<string[]> {
    const doc = await this.json(['-m', String(index), '--messaging-list-sms']);
    // mmcli prints the key flat ("modem.messaging.sms"); a nested form is read as well.
    const list = (doc as Json)['modem.messaging.sms'] ?? dig(doc, 'modem', 'messaging', 'sms');
    if (list === undefined) return [];
    if (!Array.isArray(list) || !list.every((path) => typeof path === 'string' && SMS_PATH.test(path)))
      throw new MmcliError('malformed', `mmcli -m ${index} --messaging-list-sms printed no list of SMS paths`);
    return list as string[];
  }

  async readSms(path: string): Promise<RawSms> {
    if (!SMS_PATH.test(path)) throw new MmcliError('malformed', 'not an SMS path');
    const doc = await this.json(['-s', path]);
    const state = value(dig(doc, 'sms', 'properties', 'state'));
    const pduType = value(dig(doc, 'sms', 'properties', 'pdu-type'));
    if (state === undefined || pduType === undefined)
      throw new MmcliError('malformed', `mmcli -s ${path} printed no state or PDU type`);
    return {
      path,
      number: value(dig(doc, 'sms', 'content', 'number')),
      text: value(dig(doc, 'sms', 'content', 'text')),
      hasData: value(dig(doc, 'sms', 'content', 'data')) !== undefined,
      state,
      pduType,
      storage: value(dig(doc, 'sms', 'properties', 'storage')),
      timestamp: value(dig(doc, 'sms', 'properties', 'timestamp')),
    };
  }

  async deleteSms(index: number, path: string): Promise<void> {
    if (!SMS_PATH.test(path)) throw new MmcliError('malformed', 'not an SMS path');
    await this.run(['-m', String(index), `--messaging-delete-sms=${path}`]);
  }
}
