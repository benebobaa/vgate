/**
 * `vgate up` / `vgate down` for a mobile service (docs/mobile.md): boot or attach to each device, apply the
 * deterministic settings, build the app when missing and install it fresh; and the reverse, which removes only what
 * `up` created. What it did is recorded in `<reports>/stack/<service>.mobile.json`, which the gate reads.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { ServiceConfig } from '../config.ts';
import { insideService } from './config.ts';
import { AndroidDriver } from './android.ts';
import type { Device, DeviceDriver, DriverOptions } from './driver.ts';
import { firstLine, outputOf, type Executor } from './exec.ts';
import { IosDriver } from './ios.ts';
import type { AndroidDevice, IosDevice, MobileConfig, MobilePlatform, MobilePlatformConfig } from './types.ts';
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

function writeMobileState(reportsDir: string, state: MobileState): void {
  const file = mobileStatePath(reportsDir, state.service);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

export function driverFor(platform: MobilePlatform, options: DriverOptions): DeviceDriver {
  return platform === 'android' ? new AndroidDriver(options) : new IosDriver(options);
}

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
  cfg: MobilePlatformConfig<unknown>,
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

/** Brings every device of every runnable platform up, clean, with the app installed fresh. */
export async function mobileUp(options: UpOptions): Promise<UpResult> {
  const { svc, reportsDir, log } = options;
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

  for (const platform of MOBILE_PLATFORMS) {
    const cfg = mobile[platform] as MobilePlatformConfig<AndroidDevice | IosDevice> | undefined;
    if (!cfg) continue;
    const driver = options.driver(platform);
    const unsupported = driver.unsupported();
    if (unsupported) {
      for (const device of cfg.devices) state.skipped.push({ platform, name: device.name, reason: unsupported });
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
    if (up.length === 0) continue;
    const problem = await buildIfMissing(cfg, platform, svc, options);
    if (problem) {
      errors.push(`${platform}: ${problem}`);
      for (const device of up) state.failed.push({ platform, name: device.name, reason: problem });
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
  }
  writeMobileState(reportsDir, state);
  return { ok: errors.length === 0, state, errors, notes, replaced };
}

export interface DownResult {
  /** What was deleted (emulators, AVDs, simulators). */
  removed: string[];
  /** Devices left alone because `up` attached to them. */
  kept: string[];
  errors: string[];
}

/** Uninstalls the app, then shuts down and deletes only the devices `up` created. */
export async function mobileDown(
  options: Pick<UpOptions, 'svc' | 'reportsDir' | 'driver' | 'log'>,
  state: MobileState | undefined = readMobileState(options.reportsDir, options.svc.name),
): Promise<DownResult> {
  const out: DownResult = { removed: [], kept: [], errors: [] };
  if (!state) return out;
  const remaining: StateDevice[] = [];
  for (const device of state.devices) {
    const driver = options.driver(device.platform);
    try {
      await driver.uninstall(device, device.appId);
    } catch (error) {
      out.errors.push(`${device.platform} ${device.name}: uninstall: ${(error as Error).message}`);
    }
    try {
      const removed = await driver.down(device);
      if (device.created) out.removed.push(...removed.map((r) => `${r} (${device.name})`));
      else out.kept.push(`${device.platform} ${device.name} (${device.id}, attached)`);
    } catch (error) {
      out.errors.push(`${device.platform} ${device.name}: ${(error as Error).message}`);
      remaining.push(device);
    }
  }
  if (remaining.length === 0) rmSync(mobileStatePath(options.reportsDir, state.service), { force: true });
  else writeMobileState(options.reportsDir, { ...state, devices: remaining, skipped: [], failed: [] });
  return out;
}
