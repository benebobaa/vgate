/**
 * The device driver: one interface per platform (android.ts via adb/emulator/avdmanager, ios.ts via xcrun simctl).
 * The lifecycle (`vgate up` / `down`, framework/mobile/lifecycle.ts) and the flow runner (run.ts) only know this
 * interface, so a device farm or Appium can sit behind it later (M8).
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Executor } from './exec.ts';
import type { AndroidDevice, IosDevice, MobilePlatform } from './types.ts';

/** A device vgate drives: what `vgate up` recorded, and everything the gate needs to run a flow on it. */
export interface Device {
  platform: MobilePlatform;
  /** The name in service.yaml. */
  name: string;
  /** Android serial (`emulator-5554`) or iOS UDID: what `--device` takes. */
  id: string;
  /** The AVD or simulator name vgate made (`vgate-<service>-<device>`); for an attached device, its own name. */
  resource: string;
  /**
   * True for a device vgate made or booted under its own name (`vgate-<service>-<device>`): `vgate down` deletes it.
   * False when `vgate up` attached to a device that was already running: `down` never touches that.
   */
  created: boolean;
  /** As the device reports them; empty when not known. */
  model: string;
  os: string;
  /** Android screen density (dpi), for the touch-target size. */
  density?: number;
  /** The emulator's process id, when `vgate up` started it. */
  pid?: number;
  /** Android AVD directory where `<resource>.ini` lives, persisted so `vgate down` deletes the right AVD. */
  avdDir?: string;
}

export interface TouchTargetSpec {
  /** Smallest touch target in the units of Maestro's hierarchy bounds (px on Android, pt on iOS). */
  minSize: number;
  /** Bounds units per dp/pt: `density / 160` on Android, `1` on iOS (same density as `minSize`). */
  perUnit: number;
  unit: 'dp' | 'pt';
}

export interface UpContext {
  service: string;
  locale: string;
  timezone: string;
  reportsDir: string;
  /** Attach to this serial/UDID (VGATE_ANDROID_SERIAL / VGATE_IOS_UDID) instead of creating the device. */
  attach?: string;
  log: (line: string) => void;
}

export interface DriverOptions {
  exec: Executor;
  /** Environment for lookups (ANDROID_HOME, HOME...); the process's by default. */
  env: NodeJS.ProcessEnv;
  /** The host platform; `process.platform` by default. */
  platform: NodeJS.Platform;
  /** The host's CPU architecture, for the Android system image. */
  arch: string;
  sleep: (ms: number) => Promise<void>;
  /** The longest wait for a device to boot, and the pause between two looks. */
  bootTimeoutMs: number;
  pollMs: number;
  /** Where iOS writes crash reports (`~/Library/Logs/DiagnosticReports`). */
  diagnosticsDir: string;
  /** Whether a process vgate started is still running (an emulator that died is not waited for). */
  alive: (pid: number) => boolean;
  /** Sends a signal to a process vgate started; replaced by the tests so fake pids never signal real processes. */
  kill: (pid: number, signal: NodeJS.Signals) => void;
  /** Wall-clock milliseconds; `Date.now` by default, replaced by tests for deterministic deadline checks. */
  now: () => number;
}

export function driverOptions(exec: Executor, overrides: Partial<DriverOptions> = {}): DriverOptions {
  const env = overrides.env ?? process.env;
  return {
    exec,
    env,
    platform: process.platform,
    arch: process.arch,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    // A fresh iOS simulator took 4.5 min to boot on a CI runner (macos-latest); 10 min leaves room, and a dead
    // emulator is still noticed at once (alive).
    bootTimeoutMs: 10 * 60_000,
    pollMs: 2_000,
    diagnosticsDir: join(env.HOME ?? homedir(), 'Library', 'Logs', 'DiagnosticReports'),
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    kill: (pid, signal) => {
      try {
        process.kill(pid, signal);
      } catch {
        // ESRCH: already exited
      }
    },
    now: () => Date.now(),
    ...overrides,
  };
}

export interface CrashReport {
  crashes: string[];
  anrs: string[];
}

export interface DeviceDriver<D extends AndroidDevice | IosDevice = AndroidDevice | IosDevice> {
  readonly platform: MobilePlatform;
  /** Why this machine cannot run the platform (iOS on Linux); undefined when it can. */
  unsupported(): string | undefined;
  /** Creates (or attaches to) the device, boots it clean and applies the deterministic settings. */
  up(device: D, context: UpContext): Promise<Device & { notes: string[] }>;
  /** Uninstalls any earlier install of the app and installs the artifact fresh. */
  install(device: Device, app: string, appId: string): Promise<void>;
  uninstall(device: Device, appId: string): Promise<void>;
  /**
   * Shuts the device down and deletes it, when `vgate up` created it; leaves one it attached to alone. Returns what it
   * removed, one entry each.
   */
  down(device: Device): Promise<string[]>;
  /** Forgets the device's earlier logs, so the next crash check sees this flow's only. */
  clearLogs(device: Device): Promise<void>;
  /** The app's crashes and ANRs since `sinceMs` (epoch); one line each. */
  crashes(device: Device, appId: string, app: string, sinceMs: number): Promise<CrashReport>;
  /** The smallest touch target and scale in the units of Maestro's hierarchy bounds (px on Android, pt on iOS). */
  minTouchTarget(device: Device): Promise<TouchTargetSpec>;
}

/** The AVD or simulator name for a service's device. */
export const resourceName = (service: string, device: string): string => `vgate-${service}-${device}`;

/** One printable line of at most 500 characters. */
export function oneLine(text: string, max = 500): string {
  return text
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
