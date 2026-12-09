/**
 * Real Android devices attached to the machine that runs the gate (docs/mobile.md, "Real devices (M8)"): finding the
 * phone a `hardware:` entry names, leasing it exclusively, recording and restoring what vgate changes on it. vgate
 * never creates, wipes, reboots or deletes such a device.
 *
 * Sources of the behaviour the code (and the fake in fake-world.ts) relies on:
 * - `adb devices -l`: https://developer.android.com/tools/adb#devicestatus (states `device`, `offline`, `no device`; the
 *   `unauthorized` state is what a phone reports before the USB debugging prompt is accepted) and the `-l` line format
 *   `<serial> <state> usb:<port> product:<p> model:<m> device:<d> transport_id:<n>` printed by adb's `list_devices`.
 * - system properties: https://developer.android.com/reference/android/os/Build (`ro.product.model`,
 *   `ro.product.manufacturer`, `ro.build.version.release`, `ro.build.version.sdk`, `ro.build.fingerprint`).
 * - `settings get/put/delete global <key>`: `get` prints `null` for a key that was never set
 *   (https://developer.android.com/reference/android/provider/Settings.Global, `adb shell settings`).
 * - `cmd locale set-app-locales <package> [--user <id>] [--locales <tags>]`: per-app locales, Android 13 (API 33) and
 *   newer, https://developer.android.com/guide/topics/resources/app-languages and AOSP `LocaleManagerShellCommand`
 *   (without `--locales` the list is empty, which resets the app to the system locale).
 * - `pm clear <package>` prints `Success`; `am force-stop <package>`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AndroidDriver } from './android.ts';
import {
  oneLine,
  type Device,
  type HardwareCapable,
  type HardwareClaim,
  type HardwareContext,
  type HardwareRestore,
} from './driver.ts';
import { firstLine, outputOf } from './exec.ts';
import type { AndroidHardware } from './types.ts';

export { HARDWARE_NOT_SELECTED } from './types.ts';

/** `name=serial,...`: pins a hardware entry to a serial (the serial must still match the entry). */
export const HARDWARE_ENV = 'VGATE_ANDROID_HARDWARE';
/** `1` selects the real devices for `up`, `gate` and `down`, like `--hardware`. */
export const HARDWARE_SELECT_ENV = 'VGATE_MOBILE_HARDWARE';

/** The first 12 hex digits of the serial's SHA-256: all that a file or report carries of a serial. */
export const serialHash = (serial: string): string => createHash('sha256').update(serial).digest('hex').slice(0, 12);

/** What the state file holds in place of a serial. */
export const hashedId = (hash: string): string => `hw:${hash}`;
export const isHashedId = (id: string): boolean => id.startsWith('hw:');

/** Replaces the serial in a text by its hash (an adb error names the serial it could not find). */
export function maskSerial(text: string, serial: string | undefined): string {
  if (!serial || serial.length < 4 || isHashedId(serial)) return text;
  return text.split(serial).join(`serial:${serialHash(serial)}`);
}

// ------------------------------------------------------------------------------------------------- adb devices -l

export interface AttachedDevice {
  serial: string;
  /** `device`, `offline`, `unauthorized`, `no permissions`, ... exactly as adb prints it. */
  state: string;
}

const ADB_STATES = [
  'device',
  'offline',
  'unauthorized',
  'authorizing',
  'connecting',
  'recovery',
  'sideload',
  'rescue',
  'bootloader',
  'host',
  'no permissions',
];

/** Every device `adb devices -l` lists (emulators too), in the order adb lists them. */
export function parseAdbDevicesLong(output: string): AttachedDevice[] {
  const lines = output.split('\n').map((l) => l.trim());
  const header = lines.findIndex((l) => l.startsWith('List of devices attached'));
  if (header < 0) return [];
  const out: AttachedDevice[] = [];
  for (const line of lines.slice(header + 1)) {
    // `* daemon started successfully` can come after the header on a first call.
    if (line === '' || line.startsWith('*')) continue;
    const hit = /^(\S+)\s+(.*)$/.exec(line);
    if (!hit) continue;
    const rest = hit[2];
    const state = ADB_STATES.find((s) => rest === s || rest.startsWith(`${s} `)) ?? rest.split(/\s+/)[0];
    out.push({ serial: hit[1], state });
  }
  return out;
}

export const isEmulatorSerial = (serial: string): boolean => serial.startsWith('emulator-');

/** What the operator does about a device adb lists in a state other than `device`. */
export function stateFix(state: string): string {
  switch (state) {
    case 'unauthorized':
    case 'authorizing':
      return 'accept the USB debugging prompt on the phone (tick "Always allow from this computer")';
    case 'offline':
    case 'connecting':
      return 'unplug and replug the cable, or run adb kill-server';
    case 'no permissions':
      return 'this user cannot open the USB device: add the udev rule for the phone (Linux) or run adb kill-server';
    default:
      return 'the device is not in normal mode: boot it normally and unlock it';
  }
}

// ------------------------------------------------------------------------------------------------- matching

export interface HardwareProps {
  model: string;
  manufacturer: string;
  /** `ro.build.version.release`, e.g. `14`. */
  release: string;
  /** `ro.build.version.sdk`. */
  sdk: number;
  fingerprint: string;
}

/** Why the device is not the one the entry names; undefined when it is. */
export function matchHardware(entry: AndroidHardware, props: HardwareProps): string | undefined {
  if (props.model !== entry.match.model)
    return `its model is ${props.model || 'unknown'}, ${entry.name} wants ${entry.match.model}`;
  if (
    entry.match.manufacturer !== undefined &&
    props.manufacturer.toLowerCase() !== entry.match.manufacturer.toLowerCase()
  )
    return `its manufacturer is ${props.manufacturer || 'unknown'}, ${entry.name} wants ${entry.match.manufacturer}`;
  if (entry.match.minOs !== undefined) {
    const major = /^\d+/.exec(props.release)?.[0];
    if (major === undefined)
      return `its Android version "${props.release}" is not a number, ${entry.name} wants ${entry.match.minOs} or newer`;
    if (Number(major) < entry.match.minOs)
      return `it runs Android ${props.release}, ${entry.name} wants ${entry.match.minOs} or newer`;
  }
  return undefined;
}

const bcp47 = (locale: string): string => locale.replace('_', '-');
const sameLocale = (a: string, b: string): boolean => bcp47(a).toLowerCase() === bcp47(b).toLowerCase();
const zoneAlias = (zone: string): string => (zone === 'Etc/UTC' || zone === 'Etc/GMT' || zone === 'GMT' ? 'UTC' : zone);
const sameZone = (a: string, b: string): boolean => zoneAlias(a) === zoneAlias(b);

// ------------------------------------------------------------------------------------------------- pins

/**
 * `name=serial,...` (or one bare serial for a service with a single hardware entry) from VGATE_ANDROID_HARDWARE: the
 * serial each named entry must use. The serial must still match the entry's model, so a wrong pin runs nothing.
 */
export function hardwarePins(env: NodeJS.ProcessEnv, entries: Array<{ name: string }>): Map<string, string> {
  const raw = (env[HARDWARE_ENV] ?? '').trim();
  const out = new Map<string, string>();
  if (raw === '') return out;
  for (const entry of raw
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)) {
    const eq = entry.indexOf('=');
    if (eq < 0) {
      if (entries.length !== 1)
        throw new Error(
          `${HARDWARE_ENV}: "${entry}" names no entry; with ${entries.length} hardware entries use name=serial pairs`,
        );
      out.set(entries[0].name, entry);
      continue;
    }
    const name = entry.slice(0, eq).trim();
    const serial = entry.slice(eq + 1).trim();
    if (!entries.some((e) => e.name === name))
      throw new Error(
        `${HARDWARE_ENV}: "${name}" is not a declared hardware entry (${entries.map((e) => e.name).join(', ')})`,
      );
    if (serial === '') throw new Error(`${HARDWARE_ENV}: ${name}= has no serial`);
    if (isEmulatorSerial(serial)) throw new Error(`${HARDWARE_ENV}: ${name} is pinned to an emulator (${serial})`);
    out.set(name, serial);
  }
  const serials = [...out.values()];
  if (new Set(serials).size !== serials.length)
    throw new Error(`${HARDWARE_ENV}: two hardware entries are pinned to the same device`);
  return out;
}

// ------------------------------------------------------------------------------------------------- locks

/**
 * The lock file of a device: `<dir>/android-<hash>.lock`. While `vgate up` runs it names that process (`pid`); once
 * `up` is done it becomes a lease (`state` = the state file that lists the device), which outlives the process
 * because `gate` and `down` are other processes.
 */
export interface DeviceLock {
  pid: number;
  startedAt: string;
  service: string;
  /** Random id of this holder: the state records the same one, so a taken-over device is noticed. */
  lease: string;
  /** The absolute state file of the lease (`reports/stack/<service>.mobile.json`); absent while `up` runs. */
  state?: string;
  /**
   * What the phone had before this holder changed anything (settings, and the per-app locale tag). It is written to the
   * lock, atomically, before the first change, so a gate that is killed (SIGKILL, power loss) leaves the owner's real
   * values behind: the next holder of a stale lock restores THESE, never what it reads from the phone now (those are
   * vgate's own values). It stays in the lock through the lease and goes away with the lock when `down` succeeds.
   */
  restore?: HardwareRestore;
}

export interface LockEnv {
  dir: string;
  alive: (pid: number) => boolean;
  now: () => number;
}

export const lockPath = (dir: string, serial: string): string => join(dir, `android-${serialHash(serial)}.lock`);

function validRestore(value: unknown): value is HardwareRestore {
  if (typeof value !== 'object' || value === null) return false;
  const { settings, appLocale } = value as { settings?: unknown; appLocale?: unknown };
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) return false;
  if (!Object.values(settings).every((v) => v === null || typeof v === 'string')) return false;
  return appLocale === undefined || typeof appLocale === 'string';
}

function readLock(file: string): DeviceLock | 'unreadable' | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return 'unreadable';
  }
  try {
    const lock = JSON.parse(text) as Partial<DeviceLock>;
    // A record of the original settings that cannot be read makes the whole lock unreadable: never guess them.
    if (
      typeof lock.pid === 'number' &&
      typeof lock.service === 'string' &&
      typeof lock.lease === 'string' &&
      (lock.restore === undefined || validRestore(lock.restore))
    )
      return lock as DeviceLock;
  } catch {
    // below
  }
  return 'unreadable';
}

/** Does the state file the lease names still list this device under this lease? */
function leaseValid(lock: DeviceLock, hash: string): boolean {
  if (!lock.state) return false;
  try {
    const state = JSON.parse(readFileSync(lock.state, 'utf8')) as { devices?: Array<Partial<Device>> };
    return (state.devices ?? []).some((d) => d.hardware === true && d.serial === hash && d.lease === lock.lease);
  } catch {
    return false;
  }
}

/** A lease is held while its state lists it; a lock without one, while its process runs. */
const lockHeld = (lock: DeviceLock, hash: string, env: LockEnv): boolean =>
  lock.state ? leaseValid(lock, hash) : env.alive(lock.pid);

export type Acquired = { ok: true; tookOver?: DeviceLock } | { ok: false; holder: DeviceLock | 'unreadable' };

/**
 * Creates the lock file whole and exclusively: the content is written to a private temp file, then hard-linked to the
 * lock name (fails with EEXIST when the lock exists, like O_EXCL). A killed writer therefore never leaves a half-written
 * lock. Where the file system has no hard links it falls back to O_EXCL.
 */
function createExclusive(file: string, record: DeviceLock): void {
  const text = `${JSON.stringify(record)}\n`;
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  try {
    linkSync(tmp, file);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // already gone
    }
  }
  const fd = openSync(file, 'wx', 0o600);
  try {
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/**
 * Takes the lock exclusively. A stale one (its process gone, its lease unlisted) is taken over, a live one never. The
 * original-settings record of a stale lock is carried into the new lock in the same write, so it is never lost. A lock
 * that cannot be read is never taken: it may hold the owner's original settings, and vgate does not guess them.
 */
export function acquireLock(env: LockEnv, serial: string, record: DeviceLock): Acquired {
  mkdirSync(env.dir, { recursive: true, mode: 0o700 });
  const file = lockPath(env.dir, serial);
  const hash = serialHash(serial);
  let tookOver: DeviceLock | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      createExclusive(file, tookOver?.restore && !record.restore ? { ...record, restore: tookOver.restore } : record);
      return { ok: true, ...(tookOver ? { tookOver } : {}) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const held = readLock(file);
    if (held === undefined) continue; // released between our two looks
    if (held === 'unreadable') return { ok: false, holder: held };
    if (lockHeld(held, hash, env)) return { ok: false, holder: held };
    tookOver = held;
    try {
      unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return { ok: false, holder: 'unreadable' };
}

/** Removes the lock when this holder still owns it; never one another process took over. */
export function releaseLock(env: LockEnv, serial: string, lease: string | undefined): void {
  const file = lockPath(env.dir, serial);
  const held = readLock(file);
  if (held === undefined || held === 'unreadable' || held.lease !== lease) return;
  try {
    unlinkSync(file);
  } catch {
    // already gone
  }
}

/** Rewrites the lock this holder owns with more fields, atomically (temp file, then rename). */
function updateLock(env: LockEnv, serial: string, lease: string, patch: Partial<DeviceLock>): void {
  const file = lockPath(env.dir, serial);
  const held = readLock(file);
  if (held === undefined || held === 'unreadable' || held.lease !== lease)
    throw new Error(`the lock on device ${serialHash(serial)} is no longer this gate's`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ...held, ...patch })}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Rewrites the lock as a lease, atomically; the record of the original settings stays in it. */
export function leaseLock(env: LockEnv, serial: string, lease: string, stateFile: string): void {
  updateLock(env, serial, lease, { state: stateFile });
}

/** Writes what the phone had before vgate changes anything into the lock, atomically. Call it before the first change. */
export function recordRestore(env: LockEnv, serial: string, lease: string, restore: HardwareRestore): void {
  updateLock(env, serial, lease, { restore });
}

/** The lock on a device without taking it: who holds it now, or undefined when nobody does (stale locks do not count). */
export function currentHolder(env: LockEnv, serial: string): DeviceLock | 'unreadable' | undefined {
  const held = readLock(lockPath(env.dir, serial));
  if (held === undefined) return undefined;
  if (held === 'unreadable') return held;
  return lockHeld(held, serialHash(serial), env) ? held : undefined;
}

/**
 * Who holds a device, for a message. A lease names its service and state file and says how to free the phone; a lock
 * that cannot be read says which file and why vgate does not take it.
 */
export function describeHolder(holder: DeviceLock | 'unreadable', file?: string): string {
  if (holder === 'unreadable')
    return `a lock file that cannot be read${file ? ` (${file})` : ''}: it may hold the settings the phone had before vgate changed them, which vgate does not guess; check the animation scales and the stay-awake setting on the phone, then delete the file`;
  return holder.state
    ? `service ${holder.service} since ${holder.startedAt} (its lease is listed in ${holder.state}; free the phone with \`vgate down --hardware --service ${holder.service}\` run in that project, or delete that state file once nobody uses it)`
    : `service ${holder.service} (pid ${holder.pid}, since ${holder.startedAt}; its gate is still running)`;
}

// ------------------------------------------------------------------------------------------------- the driver

/** Animation scales and the stay-awake setting: the global settings vgate changes on a real device. */
export const ANIMATION_SETTINGS = ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'];
export const STAY_ON_SETTING = 'stay_on_while_plugged_in';
const CHANGED_SETTINGS = [...ANIMATION_SETTINGS, STAY_ON_SETTING];
/** Locale and time zone are only checked, never changed, system-wide; the per-app locale exists from this API on. */
export const APP_LOCALE_API = 33;
const SHOWN_REASONS = 5;

export class AndroidHardwareDriver extends AndroidDriver implements HardwareCapable {
  private lockEnv(): LockEnv {
    return { dir: this.o.lockDir, alive: this.o.alive, now: this.o.now };
  }

  /** Every device adb lists. Throws when adb itself does not answer. */
  async listAttached(): Promise<AttachedDevice[]> {
    const run = await this.o.exec.run(this.tools().adb, ['devices', '-l'], { timeoutMs: 30_000 });
    if (run.code !== 0) throw new Error(`adb devices -l failed: ${firstLine(outputOf(run)) || 'no answer'}`);
    return parseAdbDevicesLong(run.stdout);
  }

  private async getprop(serial: string, prop: string): Promise<string> {
    const run = await this.shell(serial, `getprop ${prop}`, 15_000);
    if (run.code !== 0)
      throw new Error(maskSerial(`adb getprop ${prop} failed: ${firstLine(outputOf(run)) || 'no answer'}`, serial));
    return run.stdout.trim();
  }

  private async readProps(serial: string): Promise<HardwareProps> {
    return {
      model: await this.getprop(serial, 'ro.product.model'),
      manufacturer: await this.getprop(serial, 'ro.product.manufacturer'),
      release: await this.getprop(serial, 'ro.build.version.release'),
      sdk: Number(await this.getprop(serial, 'ro.build.version.sdk')),
      fingerprint: await this.getprop(serial, 'ro.build.fingerprint'),
    };
  }

  /** Time zone, and below Android 13 the locale, must already be the service's: vgate does not change them. */
  private async environmentProblem(
    serial: string,
    props: HardwareProps,
    context: HardwareContext,
  ): Promise<string | undefined> {
    const zone = await this.getprop(serial, 'persist.sys.timezone');
    if (!sameZone(zone, context.timezone))
      return `its time zone is ${zone || 'not set'} but ${context.service} runs in ${context.timezone}: set it on the phone (Settings > System > Date and time; vgate does not change it), then run vgate up --hardware again`;
    if (props.sdk < APP_LOCALE_API) {
      const locale =
        (await this.getprop(serial, 'persist.sys.locale')) || (await this.getprop(serial, 'ro.product.locale'));
      if (!sameLocale(locale, context.locale))
        return `its locale is ${locale || 'not set'} but ${context.service} runs in ${context.locale}: set the language on the phone (Settings > System > Languages; Android ${props.release} cannot set it per app, and vgate does not change it system-wide), then run vgate up --hardware again`;
    }
    return undefined;
  }

  private async readSettings(serial: string): Promise<Record<string, string | null>> {
    const settings: Record<string, string | null> = {};
    for (const key of CHANGED_SETTINGS) {
      const run = await this.shell(serial, `settings get global ${key}`, 15_000);
      if (run.code !== 0)
        throw new Error(
          maskSerial(
            `could not read ${key} (vgate records the old value before it changes one): ${firstLine(outputOf(run))}`,
            serial,
          ),
        );
      const value = run.stdout.trim();
      settings[key] = value === '' || value === 'null' ? null : value;
    }
    return settings;
  }

  async claimHardware(entry: AndroidHardware, context: HardwareContext): Promise<HardwareClaim> {
    let attached: AttachedDevice[];
    try {
      attached = await this.listAttached();
    } catch (error) {
      return { reason: (error as Error).message };
    }
    const physical = attached.filter((d) => !isEmulatorSerial(d.serial)).sort((a, b) => (a.serial < b.serial ? -1 : 1));
    if (physical.length === 0)
      return {
        reason: `no real Android device is attached (adb lists no device besides emulators): plug the phone in and enable USB debugging`,
      };
    let candidates = physical;
    if (context.pin !== undefined) {
      candidates = physical.filter((d) => d.serial === context.pin);
      if (candidates.length === 0)
        return {
          reason: `${HARDWARE_ENV} pins ${entry.name} to device ${serialHash(context.pin)}, which adb does not list`,
        };
    }
    const why: string[] = [];
    for (const d of candidates) {
      const tag = `device ${serialHash(d.serial)}`;
      if (context.claimed.has(d.serial)) {
        why.push(`${tag} serves another hardware entry`);
        continue;
      }
      if (d.state !== 'device') {
        why.push(`${tag} is ${d.state}: ${stateFix(d.state)}`);
        continue;
      }
      let props: HardwareProps;
      try {
        props = await this.readProps(d.serial);
      } catch (error) {
        why.push(`${tag} stopped answering: ${(error as Error).message}`);
        continue;
      }
      const mismatch = matchHardware(entry, props);
      if (mismatch) {
        why.push(`${tag} (${props.model || 'unknown model'}): ${mismatch}`);
        continue;
      }
      const lease = randomUUID();
      const acquired = acquireLock(this.lockEnv(), d.serial, {
        pid: this.o.pid,
        startedAt: new Date(this.o.now()).toISOString(),
        service: context.service,
        lease,
      });
      if (!acquired.ok) {
        why.push(
          `${tag} (${props.model}) is in use by ${describeHolder(acquired.holder, lockPath(this.o.lockDir, d.serial))}`,
        );
        continue;
      }
      const left = acquired.tookOver?.restore;
      try {
        if (left) {
          // A gate that was killed after it changed this phone never gave it back: what the phone holds now is vgate's
          // values, not the owner's. Put the owner's back first, from the record in the lock, never from the phone.
          const back = await this.putBack(d.serial, left.settings);
          if (back.problems.length > 0) {
            // The lock stays (its record is the only copy of the owner's settings) and goes stale when this process ends.
            why.push(
              maskSerial(
                `${tag} (${props.model}): an earlier gate of service ${acquired.tookOver?.service} was killed after it changed this phone, and its settings could not be put back (${back.problems.join('; ')}); its lock is kept with the original settings, run vgate up again`,
                d.serial,
              ),
            );
            continue;
          }
          if (left.appLocale !== undefined && context.appId)
            await this.shell(d.serial, `cmd locale set-app-locales ${context.appId}`, 30_000);
        }
        const problem = await this.environmentProblem(d.serial, props, context);
        if (problem) {
          releaseLock(this.lockEnv(), d.serial, lease);
          why.push(`${tag} (${props.model}): ${problem}`);
          continue;
        }
        // The originals of an earlier killed gate win over what the phone says now.
        const settings = left ? left.settings : await this.readSettings(d.serial);
        const density = await this.readDensity(d.serial);
        const restore: HardwareRestore = {
          settings,
          ...(props.sdk >= APP_LOCALE_API ? { appLocale: bcp47(context.locale) } : {}),
        };
        // Before anything on the phone changes, the originals go into the lock (atomic rewrite).
        recordRestore(this.lockEnv(), d.serial, lease, restore);
        const notes: string[] = [];
        if (acquired.tookOver)
          notes.push(
            `${tag}: took over a stale lock (held by service ${acquired.tookOver.service}, pid ${acquired.tookOver.pid}, since ${acquired.tookOver.startedAt}; its process is gone)${left ? ', put back the settings it had changed and kept its record of the original ones' : ''}`,
          );
        context.claimed.add(d.serial);
        context.log(
          `android ${entry.name}: using ${tag} (${props.manufacturer} ${props.model}, Android ${props.release})`,
        );
        return {
          device: {
            platform: 'android',
            name: entry.name,
            id: d.serial,
            resource: props.model,
            created: false,
            model: props.model,
            os: props.release,
            density,
            hardware: true,
            manufacturer: props.manufacturer,
            build: props.fingerprint,
            serial: serialHash(d.serial),
            api: props.sdk,
            lease,
            appId: context.appId,
            restore,
            notes,
          },
        };
      } catch (error) {
        releaseLock(this.lockEnv(), d.serial, lease);
        why.push(`${tag} (${props.model}): ${maskSerial((error as Error).message, d.serial)}`);
      }
    }
    const shown = why.slice(0, SHOWN_REASONS).join('; ');
    const more = why.length > SHOWN_REASONS ? ` (+${why.length - SHOWN_REASONS} more)` : '';
    return { reason: oneLine(`no attached device serves ${entry.name}: ${shown}${more}`, 900) };
  }

  /** `settings put` on the real device; a refusal is an error (the phone did not take the setting). */
  private async put(serial: string, key: string, value: string): Promise<void> {
    const run = await this.shell(serial, `settings put global ${key} ${value}`, 15_000);
    if (run.code !== 0)
      throw new Error(
        maskSerial(`settings put global ${key} was refused: ${firstLine(outputOf(run)) || 'no answer'}`, serial),
      );
  }

  async configureHardware(device: Device): Promise<void> {
    for (const key of ANIMATION_SETTINGS) await this.put(device.id, key, '0');
    // 7 = AC | USB | wireless: the screen stays on while the phone is plugged in.
    await this.put(device.id, STAY_ON_SETTING, '7');
    // Wake the screen without changing any setting (KEYCODE_WAKEUP = 224).
    await this.shell(device.id, 'input keyevent KEYCODE_WAKEUP', 15_000);
  }

  override async uninstall(device: Device, appId: string): Promise<void> {
    // Put the app's own locale back first: the uninstall that follows removes it too, but only when the app is there.
    if (device.hardware && device.restore?.appLocale !== undefined)
      await this.shell(device.id, `cmd locale set-app-locales ${appId}`, 30_000);
    await super.uninstall(device, appId);
  }

  override async install(device: Device, app: string, appId: string): Promise<void> {
    await super.install(device, app, appId);
    const tag = device.restore?.appLocale;
    if (device.hardware && tag !== undefined) {
      const run = await this.shell(device.id, `cmd locale set-app-locales ${appId} --locales ${tag}`, 30_000);
      if (run.code !== 0)
        throw new Error(
          maskSerial(
            `could not set the locale of ${appId} to ${tag} on ${device.name}: ${firstLine(outputOf(run))}`,
            device.id,
          ),
        );
    }
  }

  async prepareFlow(device: Device, appId: string): Promise<void> {
    if (!device.hardware) return;
    const stop = await this.shell(device.id, `am force-stop ${appId}`, 30_000);
    if (stop.code !== 0)
      throw new Error(
        maskSerial(`am force-stop ${appId} on ${device.name} failed: ${firstLine(outputOf(stop))}`, device.id),
      );
    const clear = await this.shell(device.id, `pm clear ${appId}`, 30_000);
    if (clear.code !== 0 || !/Success/.test(clear.stdout))
      throw new Error(
        maskSerial(
          `pm clear ${appId} on ${device.name} failed: ${firstLine(outputOf(clear)) || 'no Success'}`,
          device.id,
        ),
      );
    await this.shell(device.id, 'input keyevent KEYCODE_WAKEUP', 15_000);
  }

  async unreachable(device: Device): Promise<string | undefined> {
    if (!device.hardware) return undefined;
    let attached: AttachedDevice[];
    try {
      attached = await this.listAttached();
    } catch (error) {
      return `adb stopped answering: ${(error as Error).message}`;
    }
    const found = attached.find((d) => d.serial === device.id);
    if (!found) return 'went offline: adb no longer lists it';
    if (found.state !== 'device') return `went ${found.state}: ${stateFix(found.state)}`;
    if (device.lease !== undefined) {
      const held = readLock(lockPath(this.o.lockDir, device.id));
      if (held === undefined || held === 'unreadable' || held.lease !== device.lease)
        return 'lost its lease: another gate took the device over';
    }
    return undefined;
  }

  commitLease(device: Device, stateFile: string): void {
    if (device.lease === undefined) return;
    leaseLock(this.lockEnv(), device.id, device.lease, stateFile);
  }

  async resolveHardware(device: Device): Promise<{ id: string } | { problem: string }> {
    const hash = device.serial;
    if (hash === undefined) return { problem: 'the state records no serial for it' };
    let attached: AttachedDevice[];
    try {
      attached = await this.listAttached();
    } catch (error) {
      return { problem: (error as Error).message };
    }
    const found = attached.find((d) => !isEmulatorSerial(d.serial) && serialHash(d.serial) === hash);
    if (!found) return { problem: `device ${hash} is not attached` };
    if (found.state !== 'device') return { problem: `device ${hash} is ${found.state}: ${stateFix(found.state)}` };
    return { id: found.serial };
  }

  /**
   * Puts back what `up` changed and releases the lock; never kills, reboots or wipes the phone. The lock is kept when
   * something could not be put back, so nobody else is handed a half-configured phone, and `down` can be run again.
   */
  override async down(device: Device): Promise<string[]> {
    if (!device.hardware) return super.down(device);
    let serial = device.id;
    if (isHashedId(serial)) {
      const resolved = await this.resolveHardware(device);
      if ('problem' in resolved)
        throw new Error(
          `${resolved.problem}: what vgate changed on ${device.name} could not be put back, and its lock is kept (run vgate down again with the phone attached)`,
        );
      serial = resolved.id;
    }
    if (device.appId) await this.shell(serial, `am force-stop ${device.appId}`, 30_000);
    const { restored, problems } = await this.putBack(serial, device.restore?.settings ?? {});
    if (problems.length > 0)
      throw new Error(
        maskSerial(
          `could not put back ${problems.length} setting${problems.length === 1 ? '' : 's'} on ${device.name} (${problems.join('; ')}); its lock is kept`,
          serial,
        ),
      );
    releaseLock(this.lockEnv(), serial, device.lease);
    return [`${device.name}: ${restored.length} settings restored`];
  }

  /** Puts recorded settings back (a key that was never set is deleted); what already has its old value is left alone. */
  private async putBack(
    serial: string,
    settings: Record<string, string | null>,
  ): Promise<{ restored: string[]; problems: string[] }> {
    const problems: string[] = [];
    const restored: string[] = [];
    for (const [key, value] of Object.entries(settings)) {
      // Only what vgate changed is put back: a setting that already has its old value (a refused `put`, an earlier
      // `down` that got this far) is left alone.
      const now = await this.shell(serial, `settings get global ${key}`, 15_000);
      if (now.code === 0) {
        const current = now.stdout.trim();
        if ((current === '' || current === 'null' ? null : current) === value) {
          restored.push(key);
          continue;
        }
      }
      const run = await this.shell(
        serial,
        value === null ? `settings delete global ${key}` : `settings put global ${key} ${value}`,
        15_000,
      );
      if (run.code === 0) restored.push(key);
      else problems.push(`${key}: ${firstLine(outputOf(run)) || 'no answer'}`);
    }
    return { restored, problems };
  }

  /**
   * What `vgate doctor --hardware` shows: every attached real device with what it reports, and which entry would get
   * it. Read-only: nothing is locked, nothing is changed on any phone.
   */
  async survey(
    entries: AndroidHardware[],
    context: Omit<HardwareContext, 'claimed' | 'pin' | 'appId' | 'log'>,
    pins: Map<string, string>,
  ): Promise<HardwareSurvey> {
    const attached = (await this.listAttached())
      .filter((d) => !isEmulatorSerial(d.serial))
      .sort((a, b) => (a.serial < b.serial ? -1 : 1));
    const devices: SurveyedDevice[] = [];
    for (const d of attached) {
      const info: SurveyedDevice = { hash: serialHash(d.serial), state: d.state };
      const holder = currentHolder(this.lockEnv(), d.serial);
      if (holder) info.heldBy = describeHolder(holder, lockPath(this.o.lockDir, d.serial));
      if (d.state === 'device') {
        try {
          info.props = await this.readProps(d.serial);
        } catch (error) {
          info.problem = (error as Error).message;
        }
      } else info.problem = stateFix(d.state);
      devices.push(info);
    }
    const claimed = new Set<string>();
    const served: SurveyedEntry[] = [];
    for (const entry of entries) {
      const why: string[] = [];
      const pin = pins.get(entry.name);
      let serves: SurveyedDevice | undefined;
      let held: string | undefined;
      for (const [i, d] of attached.entries()) {
        const info = devices[i];
        if (pin !== undefined && d.serial !== pin) continue;
        if (claimed.has(d.serial)) {
          why.push(`device ${info.hash} serves another entry`);
          continue;
        }
        if (!info.props) {
          why.push(`device ${info.hash} is ${d.state === 'device' ? 'not answering' : d.state}`);
          continue;
        }
        const mismatch = matchHardware(entry, info.props);
        if (mismatch) {
          why.push(`device ${info.hash} (${info.props.model}): ${mismatch}`);
          continue;
        }
        if (info.heldBy) {
          why.push(`device ${info.hash} (${info.props.model}) is in use by ${info.heldBy}`);
          held = info.heldBy;
          continue;
        }
        let problem: string | undefined;
        try {
          problem = await this.environmentProblem(d.serial, info.props, {
            ...context,
            appId: '',
            claimed,
            log: () => {},
          });
        } catch (error) {
          problem = (error as Error).message;
        }
        if (problem) {
          why.push(`device ${info.hash} (${info.props.model}): ${problem}`);
          continue;
        }
        claimed.add(d.serial);
        info.serves = entry.name;
        serves = info;
        break;
      }
      if (!serves && pin !== undefined && !attached.some((d) => d.serial === pin))
        why.push(`${HARDWARE_ENV} pins it to device ${serialHash(pin)}, which adb does not list`);
      if (!serves && attached.length === 0) why.push('no real Android device is attached');
      served.push({ name: entry.name, serves: serves?.hash, why, ...(!serves && held ? { held } : {}) });
    }
    return { devices, entries: served };
  }
}

export interface SurveyedDevice {
  hash: string;
  state: string;
  props?: HardwareProps;
  /** Why it cannot be used (the fix, for a state other than `device`). */
  problem?: string;
  /** The entry that would get this device. */
  serves?: string;
  /** Who holds it now (service, lease and how to free it), when somebody does. */
  heldBy?: string;
}

export interface SurveyedEntry {
  name: string;
  /** The hash of the device that would serve it. */
  serves?: string;
  why: string[];
  /** Who holds a device that matched it, when that is why nothing serves it. */
  held?: string;
}

export interface HardwareSurvey {
  devices: SurveyedDevice[];
  entries: SurveyedEntry[];
}
