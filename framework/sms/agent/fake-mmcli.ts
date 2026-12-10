/**
 * A pretend ModemManager for the agent's tests: `mmcli` as one in-memory `Executor` (framework/mobile/exec.ts), holding
 * modems and the SMS objects in them. No modem exists; the fake records every command it was run with, so a test asserts
 * what the agent ran (a message is deleted after it is read) as well as what it concluded. Test support, not part of the
 * runtime's behaviour.
 *
 * The output follows ModemManager's documentation (see mmcli.ts for the fields and the man page URL). Failures are
 * switched on per modem, per message or per command, to prove the agent records them instead of passing silently.
 */
import type { ExecOptions, ExecResult, Executor, StartOptions } from '../../mobile/exec.ts';

export interface FakeSmsObject {
  /** `/org/freedesktop/ModemManager1/SMS/<n>`. */
  path: string;
  number: string;
  text: string | undefined;
  data?: string;
  state: 'unknown' | 'stored' | 'receiving' | 'received' | 'sending' | 'sent';
  pduType: 'unknown' | 'deliver' | 'submit' | 'status-report' | 'cdma-deliver';
  storage: string;
  timestamp: string;
}

export interface FakeModem {
  index: number;
  equipmentId: string;
  state: string;
  registration: string;
  unlockRequired?: string;
  sms: FakeSmsObject[];
}

const MODEM = '/org/freedesktop/ModemManager1/Modem/';
const SMS = '/org/freedesktop/ModemManager1/SMS/';

export class FakeMmcli {
  /** Every command line run, `mmcli arg arg...`. */
  readonly calls: string[] = [];
  readonly modems = new Map<number, FakeModem>();
  /** `mmcli` is not installed: every run is ENOENT. */
  missing = false;
  /** `mmcli --version` first line. */
  version = 'mmcli 1.22.0';
  /** Failures, switched on by a test. */
  failList = false;
  readonly failModem = new Set<number>();
  readonly failListSms = new Set<number>();
  /** SMS paths whose `mmcli -s` exits 1. */
  readonly failRead = new Set<string>();
  /** SMS paths whose `mmcli -s` prints something that is not JSON (and contains the message's text). */
  readonly malformedRead = new Set<string>();
  /** SMS paths that cannot be deleted. */
  readonly failDelete = new Set<string>();
  /** Every `mmcli -m <n> -J` prints half a document. */
  malformedModem = false;
  private nextSms = 0;

  readonly exec: Executor = {
    run: (command, args, options) => this.run(command, args, options),
    start: (_command: string, _args: string[], _options?: StartOptions) => ({}),
  };

  addModem(index: number, init: Partial<Omit<FakeModem, 'index'>> = {}): FakeModem {
    const modem: FakeModem = {
      index,
      equipmentId: init.equipmentId ?? `86000000000${String(index).padStart(4, '0')}`,
      state: init.state ?? 'registered',
      registration: init.registration ?? 'home',
      unlockRequired: init.unlockRequired,
      sms: init.sms ?? [],
    };
    this.modems.set(index, modem);
    return modem;
  }

  /** A message arrives on a modem, as a received `deliver` PDU. Returns its path. */
  receive(index: number, from: string, text: string, extra: Partial<FakeSmsObject> = {}): FakeSmsObject {
    const modem = this.modems.get(index);
    if (!modem) throw new Error(`no fake modem ${index}`);
    const sms: FakeSmsObject = {
      path: `${SMS}${this.nextSms++}`,
      number: from,
      text,
      state: 'received',
      pduType: 'deliver',
      storage: 'sim',
      timestamp: '2026-12-09T12:00:00+07:00',
      ...extra,
    };
    modem.sms.push(sms);
    return sms;
  }

  /** Commands whose line starts with `prefix`, for assertions. */
  called(prefix: string): string[] {
    return this.calls.filter((call) => call.startsWith(prefix));
  }

  private fail(stderr: string): ExecResult {
    return { code: 1, stdout: '', stderr, missing: false, timedOut: false };
  }

  private ok(stdout: string): ExecResult {
    return { code: 0, stdout, stderr: '', missing: false, timedOut: false };
  }

  private modemOf(arg: string): FakeModem | undefined {
    const index = arg.startsWith(MODEM) ? Number(arg.slice(MODEM.length)) : Number(arg);
    return this.modems.get(index);
  }

  private run(command: string, args: string[], _options?: ExecOptions): Promise<ExecResult> {
    this.calls.push([command, ...args].join(' '));
    return Promise.resolve(this.answer(command, args));
  }

  private answer(command: string, args: string[]): ExecResult {
    if (command !== 'mmcli' || this.missing)
      return {
        code: null,
        stdout: '',
        stderr: `${command}: spawn ${command} ENOENT\n`,
        missing: true,
        timedOut: false,
      };
    if (args[0] === '--version') return this.ok(`${this.version}\nCopyright (2011 - 2023) The mmcli authors\n`);
    const json = args.includes('-J');
    if (args[0] === '-L') {
      if (this.failList)
        return this.fail(
          "error: couldn't connect to ModemManager: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown",
        );
      return this.ok(JSON.stringify({ 'modem-list': [...this.modems.keys()].map((i) => `${MODEM}${i}`) }));
    }
    if (args[0] === '-m') {
      const modem = this.modemOf(args[1]);
      if (!modem || this.failModem.has(modem.index))
        return this.fail(`error: couldn't find modem at '${MODEM}${args[1]}'`);
      if (args[2] === '--messaging-list-sms') {
        if (this.failListSms.has(modem.index)) return this.fail("error: couldn't list SMS: timeout");
        return this.ok(JSON.stringify({ 'modem.messaging.sms': modem.sms.map((s) => s.path) }));
      }
      const del = args[2]?.startsWith('--messaging-delete-sms=')
        ? args[2].slice('--messaging-delete-sms='.length)
        : undefined;
      if (del !== undefined) {
        if (this.failDelete.has(del)) return this.fail("error: couldn't delete SMS: Device is busy");
        const at = modem.sms.findIndex((s) => s.path === del);
        if (at < 0) return this.fail(`error: couldn't find SMS at '${del}'`);
        modem.sms.splice(at, 1);
        return this.ok('successfully deleted SMS from modem\n');
      }
      if (json && args.length === 3) {
        if (this.malformedModem) return this.ok('{"modem": {"generic": ');
        return this.ok(
          JSON.stringify({
            modem: {
              '3gpp': { 'registration-state': modem.registration },
              'dbus-path': `${MODEM}${modem.index}`,
              generic: {
                'equipment-identifier': modem.equipmentId,
                state: modem.state,
                'unlock-required': modem.unlockRequired ?? '--',
                'own-numbers': [],
              },
            },
          }),
        );
      }
    }
    if (args[0] === '-s' && json) {
      const path = args[1];
      const found = [...this.modems.values()].flatMap((m) => m.sms).find((s) => s.path === path);
      if (!found || this.failRead.has(path)) return this.fail(`error: couldn't find SMS at '${path}'`);
      // What a person would have seen: the text of a message that did not parse is in the output, so the agent must
      // not copy that output into an error.
      if (this.malformedRead.has(path)) return this.ok(`{"sms": {"content": {"text": "${found.text ?? ''}"`);
      return this.ok(
        JSON.stringify({
          sms: {
            content: { data: found.data ?? '--', number: found.number, text: found.text ?? '--' },
            'dbus-path': found.path,
            properties: {
              'pdu-type': found.pduType,
              state: found.state,
              storage: found.storage,
              smsc: '--',
              timestamp: found.timestamp,
              validity: '--',
            },
          },
        }),
      );
    }
    return this.fail(`error: unsupported fake mmcli arguments: ${args.join(' ')}`);
  }
}
