/**
 * `vgate up` / `vgate down` for a mobile service (docs/mobile.md): boot or attach to each device, apply the
 * deterministic settings, build the app when missing and install it fresh; and the reverse, which removes only what
 * `up` created. What it did is recorded in `<reports>/stack/<service>.mobile.json`, which the gate reads.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { ServiceConfig } from '../config.ts';
import { insideService } from './config.ts';
import { hardwareOf, type Device, type DeviceDriver, type DriverOptions } from './driver.ts';
import { firstLine, outputOf, type Executor } from './exec.ts';
import { AndroidHardwareDriver, hardwarePins, hashedId, maskSerial } from './hardware.ts';
import { IosDriver } from './ios.ts';
import type {
  AndroidDevice,
  AndroidHardware,
  IosDevice,
  MobileConfig,
  MobilePlatform,
  MobilePlatformConfig,
} from './types.ts';
import { MOBILE_PLATFORMS } from './types.ts';

export interface StateDevice extends Device {
  appId: string;
}

export interface MobileState {
  schema: 'vgate.mobile-state/1';
  service: string;
  startedAt: string;
  devices: StateDevice[];
  /** Declared devices this machine cannot run (iOS on Linux). */
  skipped: Array<{ platform: MobilePlatform; name: string; reason: string }>;
  /** Declared devices that could not be brought up. */
  failed: Array<{ platform: MobilePlatform; name: string; reason: string }>;
}

export const mobileStatePath = (reportsDir: string, service: string): string =>
  join(reportsDir, 'stack', `${service}.mobile.json`);

export function readMobileState(reportsDir: string, service: string): MobileState | undefined {
  const file = mobileStatePath(reportsDir, service);
  if (!existsSync(file)) return undefined;
  try {
    const state = JSON.parse(readFileSync(file, 'utf8')) as MobileState;
    return state.schema === 'vgate.mobile-state/1' && Array.isArray(state.devices) ? state : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A real device's serial is never written to a file: the state holds its hash (`hw:<12 hex>`), and `gate` and `down`
 * find the serial again among the attached devices.
 */
export const publicDevice = (device: StateDevice): StateDevice =>
  device.hardware && device.serial ? { ...device, id: hashedId(device.serial) } : device;

export const publicState = (state: MobileState): MobileState => ({
  ...state,
  devices: state.devices.map(publicDevice),
});

function writeMobileState(reportsDir: string, state: MobileState): void {
  const file = mobileStatePath(reportsDir, state.service);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(publicState(state), null, 2)}\n`);
}

export function driverFor(platform: MobilePlatform, options: DriverOptions): DeviceDriver {
  // The Android driver also drives real devices (hardware.ts); an emulator behaves exactly as without it.
  return platform === 'android' ? new AndroidHardwareDriver(options) : new IosDriver(options);
}

/** Termination signals, replaceable by the tests: the handler runs, then the process ends as it would have. */
export interface SignalSource {
  on(handler: (signal: NodeJS.Signals) => Promise<void>): () => void;
}

export const processSignals: SignalSource = {
  on(handler) {
    const listeners = (['SIGINT', 'SIGTERM'] as const).map((signal) => {
      const listener = () => void handler(signal).finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
      process.on(signal, listener);
      return [signal, listener] as const;
    });
    return () => listeners.forEach(([signal, listener]) => process.off(signal, listener));
  },
};

export const ATTACH_ENV: Record<MobilePlatform, string> = {
  android: 'VGATE_ANDROID_SERIAL',
  ios: 'VGATE_IOS_UDID',
};

/**
 * `name=serial,name=serial` (or one bare serial for a platform with a single device) from VGATE_ANDROID_SERIAL /
 * VGATE_IOS_UDID: the devices to attach to. A device it does not name is created.
 */
export function attachMap(
  env: NodeJS.ProcessEnv,
  platform: MobilePlatform,
  devices: Array<{ name: string }>,
): Map<string, string> {
  const key = ATTACH_ENV[platform];
  const raw = (env[key] ?? '').trim();
  const out = new Map<string, string>();
  if (raw === '') return out;
  for (const entry of raw
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)) {
    const eq = entry.indexOf('=');
    if (eq < 0) {
      if (devices.length !== 1)
        throw new Error(`${key}: "${entry}" names no device; with ${devices.length} devices use name=serial pairs`);
      out.set(devices[0].name, entry);
      continue;
    }
    const name = entry.slice(0, eq).trim();
    const id = entry.slice(eq + 1).trim();
    if (!devices.some((d) => d.name === name))
      throw new Error(
        `${key}: "${name}" is not a declared ${platform} device (${devices.map((d) => d.name).join(', ')})`,
      );
    if (id === '') throw new Error(`${key}: ${name}= has no serial`);
    out.set(name, id);
  }
  return out;
}

export interface UpOptions {
  svc: ServiceConfig;
  reportsDir: string;
  driver: (platform: MobilePlatform) => DeviceDriver;
  exec: Executor;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** Real devices are selected (`--hardware` / VGATE_MOBILE_HARDWARE=1): `up` claims them, otherwise it leaves them. */
  hardware?: boolean;
  /** Where termination signals come from; the process's by default. */
  signals?: SignalSource;
}

export interface UpResult {
  ok: boolean;
  state: MobileState;
  /** What went wrong, one line each. */
  errors: string[];
  notes: string[];
  /** What was removed first, from an earlier `up` that was never taken down. */
  replaced: string[];
}

async function buildIfMissing(
  cfg: MobilePlatformConfig<unknown, unknown>,
  platform: MobilePlatform,
  svc: ServiceConfig,
  options: UpOptions,
): Promise<string | undefined> {
  const where = `mobile.${platform}.app`;
  const inspect = (): { present: boolean; error?: string } => {
    try {
      insideService(svc.dir, relative(svc.dir, cfg.app), where, true);
    } catch (error) {
      return { present: false, error: (error as Error).message };
    }
    try {
      const stat = lstatSync(cfg.app);
      if (stat.isSymbolicLink())
        return { present: false, error: `${where}: "${relative(svc.dir, cfg.app)}" is a link; links are refused` };
      return { present: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { present: false };
      return { present: false, error: (error as Error).message };
    }
  };
  const before = inspect();
  if (before.error) return before.error;
  if (before.present) return undefined;
  if (!cfg.build) return `${relative(svc.dir, cfg.app)} does not exist and mobile.${platform}.build is not set`;
  options.log(`${platform}: building (${cfg.build})`);
  const run = await options.exec.run('bash', ['-c', cfg.build], { cwd: svc.dir, timeoutMs: 3_600_000 });
  if (run.code !== 0)
    return `mobile.${platform}.build failed (exit ${run.code ?? 'none'}): ${firstLine(outputOf(run).split('\n').slice(-5).join('\n'))}`;
  const after = inspect();
  if (after.error) return after.error;
  if (!after.present) return `mobile.${platform}.build ran, but ${relative(svc.dir, cfg.app)} still does not exist`;
  return undefined;
}

/** What `up` holds while it runs: the devices it claimed and has not yet handed on as leases. */
interface HardwareRun {
  svc: ServiceConfig;
  reportsDir: string;
  state: MobileState;
  inFlight: StateDevice[];
  errors: string[];
  notes: string[];
  options: UpOptions;
}

const serialOf = (device: StateDevice): string | undefined => (device.hardware ? device.id : undefined);

/** Puts back what `up` changed on a real device, releases its lock and forgets it; false when that did not succeed. */
async function abandonHardware(run: HardwareRun, device: StateDevice, reason: string | undefined): Promise<boolean> {
  const { state, options } = run;
  let restored = true;
  try {
    await options.driver(device.platform).down(device);
  } catch (error) {
    restored = false;
    run.errors.push(`android ${device.name}: ${maskSerial((error as Error).message, serialOf(device))}`);
  }
  run.inFlight.splice(0, run.inFlight.length, ...run.inFlight.filter((d) => d !== device));
  // A phone that could not be put back stays in the state: `down` must find it, and its lock is kept.
  if (restored) state.devices = state.devices.filter((d) => d !== device);
  if (reason !== undefined) {
    run.errors.push(`android ${device.name}: ${reason}`);
    state.failed.push({ platform: device.platform, name: device.name, reason });
  }
  writeMobileState(run.reportsDir, state);
  return restored;
}

/** Claims and configures the real devices of the entries, each with its own phone. */
async function claimHardware(
  run: HardwareRun,
  entries: AndroidHardware[],
  cfg: MobilePlatformConfig<AndroidDevice, AndroidHardware>,
  driver: DeviceDriver,
): Promise<StateDevice[]> {
  const { svc, reportsDir, state, options } = run;
  const mobile = svc.mobile as MobileConfig;
  const failAll = (reason: string) => {
    for (const entry of entries) {
      run.errors.push(`android ${entry.name}: ${reason}`);
      state.failed.push({ platform: 'android', name: entry.name, reason });
    }
  };
  const hw = hardwareOf(driver);
  if (!hw) {
    failAll('this machine cannot drive real devices');
    return [];
  }
  let pins: Map<string, string>;
  try {
    pins = hardwarePins(options.env, entries);
  } catch (error) {
    failAll((error as Error).message);
    return [];
  }
  const claimed = new Set<string>();
  const devices: StateDevice[] = [];
  for (const entry of entries) {
    const context = {
      service: svc.name,
      locale: mobile.locale,
      timezone: mobile.timezone,
      appId: cfg.appId,
      claimed,
      pin: pins.get(entry.name),
      log: options.log,
    };
    let claim;
    try {
      claim = await hw.claimHardware(entry, context);
    } catch (error) {
      claim = { reason: (error as Error).message };
    }
    if ('reason' in claim) {
      run.errors.push(`android ${entry.name}: ${claim.reason}`);
      state.failed.push({ platform: 'android', name: entry.name, reason: claim.reason });
      continue;
    }
    const { notes, ...record } = claim.device;
    run.notes.push(...notes);
    const device: StateDevice = { ...record, appId: cfg.appId };
    run.inFlight.push(device);
    state.devices.push(device);
    // Before the first change: what to put back is on disk even if this process dies on the next line.
    writeMobileState(reportsDir, state);
    try {
      await hw.configureHardware(device);
      devices.push(device);
      options.log(`android ${entry.name}: configured (${device.serial})`);
    } catch (error) {
      await abandonHardware(run, device, maskSerial((error as Error).message, device.id));
    }
  }
  return devices;
}

/** Brings every device of every runnable platform up, clean, with the app installed fresh. */
export async function mobileUp(options: UpOptions): Promise<UpResult> {
  const { svc, reportsDir } = options;
  const mobile = svc.mobile as MobileConfig;
  const errors: string[] = [];
  const notes: string[] = [];
  const replaced: string[] = [];

  // A second `up` starts from nothing: whatever the first created is removed (an emulator cannot boot twice).
  const earlier = readMobileState(reportsDir, svc.name);
  if (earlier) {
    const gone = await mobileDown(options, earlier);
    replaced.push(...gone.removed);
    errors.push(...gone.errors.map((e) => `earlier devices: ${e}`));
  }

  const state: MobileState = {
    schema: 'vgate.mobile-state/1',
    service: svc.name,
    startedAt: new Date().toISOString(),
    devices: [],
    skipped: [],
    failed: [],
  };
  const run: HardwareRun = { svc, reportsDir, state, inFlight: [], errors, notes, options };
  // Real devices taken by this process and not yet handed on: an interruption gives them back first.
  const off = (options.signals ?? processSignals).on(async () => {
    for (const device of [...run.inFlight]) await abandonHardware(run, device, 'interrupted: the phone was given back');
  });
  try {
    await bringUp(run, mobile);
    writeMobileState(reportsDir, state);
    // The phones are leased from here on: `gate` and `down` are other processes, and the lock outlives this one.
    const stateFile = mobileStatePath(reportsDir, svc.name);
    for (const device of [...run.inFlight]) {
      const hw = hardwareOf(options.driver(device.platform));
      const failed = state.failed.some((f) => f.platform === device.platform && f.name === device.name);
      if (!hw || failed) continue;
      try {
        hw.commitLease(device, stateFile);
        run.inFlight.splice(run.inFlight.indexOf(device), 1);
      } catch (error) {
        await abandonHardware(run, device, maskSerial((error as Error).message, device.id));
      }
    }
  } catch (error) {
    for (const device of [...run.inFlight]) await abandonHardware(run, device, undefined);
    throw error;
  } finally {
    off();
  }
  // Whatever is still held here failed: the lock is not leased, so it is given back.
  for (const device of [...run.inFlight]) await abandonHardware(run, device, undefined);
  writeMobileState(reportsDir, state);
  return { ok: errors.length === 0, state: publicState(state), errors, notes, replaced };
}

async function bringUp(run: HardwareRun, mobile: MobileConfig): Promise<void> {
  const { svc, reportsDir, state, errors, notes, options } = run;
  const { log } = options;
  for (const platform of MOBILE_PLATFORMS) {
    const cfg = mobile[platform] as MobilePlatformConfig<AndroidDevice | IosDevice, AndroidHardware> | undefined;
    if (!cfg) continue;
    const entries = platform === 'android' ? (cfg.hardware ?? []) : [];
    const driver = options.driver(platform);
    const unsupported = driver.unsupported();
    if (unsupported) {
      for (const device of cfg.devices) state.skipped.push({ platform, name: device.name, reason: unsupported });
      if (options.hardware)
        for (const entry of entries) state.skipped.push({ platform, name: entry.name, reason: unsupported });
      log(`${platform}: skipped (${unsupported})`);
      continue;
    }
    let attach: Map<string, string>;
    try {
      attach = attachMap(options.env, platform, cfg.devices);
    } catch (error) {
      errors.push((error as Error).message);
      for (const device of cfg.devices)
        state.failed.push({ platform, name: device.name, reason: (error as Error).message });
      continue;
    }
    const up: StateDevice[] = [];
    for (const device of cfg.devices) {
      try {
        const booted = await driver.up(device, {
          service: svc.name,
          locale: mobile.locale,
          timezone: mobile.timezone,
          reportsDir,
          attach: attach.get(device.name),
          log,
        });
        const { notes: deviceNotes, ...record } = booted;
        notes.push(...deviceNotes);
        const entry = { ...record, appId: cfg.appId };
        up.push(entry);
        state.devices.push(entry);
        // After each device, so an interrupted `up` still tells `down` what to remove.
        writeMobileState(reportsDir, state);
        log(`${platform} ${device.name}: up (${record.id})`);
      } catch (error) {
        const reason = (error as Error).message;
        errors.push(`${platform} ${device.name}: ${reason}`);
        state.failed.push({ platform, name: device.name, reason });
      }
    }
    let real: StateDevice[] = [];
    if (entries.length > 0) {
      if (options.hardware)
        real = await claimHardware(run, entries, cfg as MobilePlatformConfig<AndroidDevice, AndroidHardware>, driver);
      else
        notes.push(
          `real devices not selected: ${entries.map((e) => e.name).join(', ')} (vgate up --hardware, or VGATE_MOBILE_HARDWARE=1, runs them)`,
        );
    }
    if (up.length === 0 && real.length === 0) continue;
    const problem = await buildIfMissing(cfg, platform, svc, options);
    if (problem) {
      errors.push(`${platform}: ${problem}`);
      for (const device of up) state.failed.push({ platform, name: device.name, reason: problem });
      for (const device of real) await abandonHardware(run, device, problem);
      continue;
    }
    for (const device of up) {
      try {
        await driver.install(device, cfg.app, cfg.appId);
        log(`${platform} ${device.name}: ${cfg.appId} installed fresh`);
      } catch (error) {
        const reason = (error as Error).message;
        errors.push(`${platform} ${device.name}: ${reason}`);
        state.failed.push({ platform, name: device.name, reason });
        // The device stays in `devices` (it exists, `down` must find it) and is listed as failed (it cannot run flows).
      }
    }
    for (const device of real) {
      try {
        await driver.install(device, cfg.app, cfg.appId);
        log(`${platform} ${device.name}: ${cfg.appId} installed fresh`);
      } catch (error) {
        // A real phone is given back at once: settings restored, lock released, nothing left half-configured.
        await abandonHardware(run, device, maskSerial((error as Error).message, device.id));
      }
    }
  }
}

export interface DownResult {
  /** What was deleted (emulators, AVDs, simulators). */
  removed: string[];
  /** Devices left alone because `up` attached to them, and real devices (given back, never deleted). */
  kept: string[];
  /** Real devices whose settings were put back, one entry each. */
  restored: string[];
  errors: string[];
}

/**
 * Uninstalls the app, then shuts down and deletes only the devices `up` created. A real device is never deleted:
 * what `up` changed on it is put back, and its lock is released. This does not depend on `--hardware`: the state says
 * what `up` did, and `down` undoes all of it.
 */
export async function mobileDown(
  options: Pick<UpOptions, 'svc' | 'reportsDir' | 'driver' | 'log'>,
  state: MobileState | undefined = readMobileState(options.reportsDir, options.svc.name),
): Promise<DownResult> {
  const out: DownResult = { removed: [], kept: [], restored: [], errors: [] };
  if (!state) return out;
  const remaining: StateDevice[] = [];
  for (const device of state.devices) {
    const driver = options.driver(device.platform);
    let live: StateDevice = device;
    if (device.hardware) {
      // The state holds the serial's hash: find the phone among the attached devices.
      const hw = hardwareOf(driver);
      const found = hw ? await hw.resolveHardware(device) : { problem: 'this machine cannot drive real devices' };
      if ('problem' in found) {
        out.errors.push(
          `${device.platform} ${device.name}: ${found.problem}; what vgate changed on it was not put back and its lock is kept (run down again with the phone attached)`,
        );
        remaining.push(device);
        continue;
      }
      live = { ...device, id: found.id };
    }
    try {
      await driver.uninstall(live, device.appId);
    } catch (error) {
      out.errors.push(
        `${device.platform} ${device.name}: uninstall: ${maskSerial((error as Error).message, serialOf(live))}`,
      );
    }
    try {
      const removed = await driver.down(live);
      if (device.hardware) out.restored.push(`${device.platform} ${device.name} (device ${device.serial})`);
      else if (device.created) out.removed.push(...removed.map((r) => `${r} (${device.name})`));
      else out.kept.push(`${device.platform} ${device.name} (${device.id}, attached)`);
    } catch (error) {
      out.errors.push(`${device.platform} ${device.name}: ${maskSerial((error as Error).message, serialOf(live))}`);
      remaining.push(device);
    }
  }
  if (remaining.length === 0) rmSync(mobileStatePath(options.reportsDir, state.service), { force: true });
  else writeMobileState(options.reportsDir, { ...state, devices: remaining, skipped: [], failed: [] });
  return out;
}
