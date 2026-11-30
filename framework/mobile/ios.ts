/** iOS devices: simulators driven through `xcrun simctl` (docs/mobile.md, `vgate up`). macOS only. */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  oneLine,
  resourceName,
  type CrashReport,
  type Device,
  type DeviceDriver,
  type DriverOptions,
  type TouchTargetSpec,
  type UpContext,
} from './driver.ts';
import { firstLine, outputOf } from './exec.ts';
import type { IosDevice } from './types.ts';

export interface Simulator {
  udid: string;
  name: string;
  state: string;
  /** `com.apple.CoreSimulator.SimRuntime.iOS-17-5` */
  runtime: string;
  deviceType?: string;
  isAvailable: boolean;
}

const RUNTIME_PREFIX = 'com.apple.CoreSimulator.SimRuntime.';

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** `xcrun simctl list devices -j`. */
export function parseSimulators(json: string): Simulator[] {
  let parsed: { devices?: Record<string, Array<Record<string, unknown>>> };
  try {
    parsed = JSON.parse(json) as typeof parsed;
  } catch {
    return [];
  }
  return Object.entries(parsed.devices ?? {}).flatMap(([runtime, devices]) =>
    devices.map((d) => ({
      udid: text(d.udid),
      name: text(d.name),
      state: text(d.state),
      runtime,
      deviceType: typeof d.deviceTypeIdentifier === 'string' ? d.deviceTypeIdentifier : undefined,
      isAvailable: d.isAvailable !== false,
    })),
  );
}

/** `iOS-17-5` and `com.apple.CoreSimulator.SimRuntime.iOS-17-5` -> the identifier. */
export const runtimeId = (runtime: string): string =>
  runtime.startsWith(RUNTIME_PREFIX) ? runtime : `${RUNTIME_PREFIX}${runtime}`;

/** `com.apple.CoreSimulator.SimRuntime.iOS-17-5` -> `17.5`. */
export function runtimeVersion(runtime: string): string {
  const hit = /iOS-(\d+(?:-\d+)*)$/.exec(runtime);
  return hit ? hit[1].replace(/-/g, '.') : '';
}

/** How far before a flow's start a crash report may be dated and still be the flow's (see IosDriver.crashes). */
export const CRASH_SLACK_MS = 1000;
/** How long to wait before re-checking DiagnosticReports once when no crash report has appeared yet. */
export const CRASH_SETTLE_MS = 3_000;

/** The crash reports in a DiagnosticReports directory written since `sinceMs` for an app (bundle id or app name). */
export function iosCrashReports(dir: string, appId: string, appName: string, sinceMs: number): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!/\.(ips|crash)$/i.test(name)) continue;
    const file = join(dir, name);
    let mtime: number;
    let text: string;
    try {
      mtime = statSync(file).mtimeMs;
      if (mtime < sinceMs) continue;
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    // The app's own report names its bundle id (in the .ips header) or starts with its executable's name.
    if (!text.includes(appId) && !name.startsWith(`${appName}-`) && !name.startsWith(`${appName}_`)) continue;
    const exception =
      /Exception Type:\s*(.+)/.exec(text)?.[1] ??
      /"type"\s*:\s*"(EXC_[A-Z_]+)"/.exec(text)?.[1] ??
      /"signal"\s*:\s*"(SIG[A-Z]+)"/.exec(text)?.[1] ??
      'no exception type in the report';
    out.push(oneLine(`Crash report ${name}: ${exception}`));
  }
  return out;
}

export class IosDriver implements DeviceDriver<IosDevice> {
  readonly platform = 'ios' as const;
  constructor(private readonly o: DriverOptions) {}

  unsupported(): string | undefined {
    return this.o.platform === 'darwin' ? undefined : 'iOS simulators run on macOS only';
  }

  private simctl(args: string[], timeoutMs = 120_000) {
    return this.o.exec.run('xcrun', ['simctl', ...args], { timeoutMs });
  }

  private async simulators(): Promise<Simulator[]> {
    return parseSimulators((await this.simctl(['list', 'devices', '-j'])).stdout);
  }

  async up(device: IosDevice, context: UpContext): Promise<Device & { notes: string[] }> {
    const resource = resourceName(context.service, device.name);
    const notes: string[] = [];
    let sim: Simulator | undefined;
    let justCreated = false;
    const created = !context.attach;
    if (context.attach) {
      sim = (await this.simulators()).find((s) => s.udid === context.attach);
      if (!sim || sim.state !== 'Booted')
        throw new Error(
          `VGATE_IOS_UDID names ${context.attach} for ${device.name}, but simctl sees it as ${sim?.state ?? 'absent'}`,
        );
      context.log(`ios ${device.name}: attached to ${sim.udid}`);
    } else {
      sim = (await this.simulators()).find((s) => s.name === resource && s.isAvailable);
      if (!sim) {
        const args = ['create', resource, device.type, ...(device.runtime ? [runtimeId(device.runtime)] : [])];
        const made = await this.simctl(args);
        const udid = made.stdout.trim().split('\n').at(-1)?.trim() ?? '';
        if (made.code !== 0 || !/^[0-9A-Fa-f-]{36}$/.test(udid))
          throw new Error(`simctl could not create ${resource} (${device.type}): ${firstLine(outputOf(made))}`);
        sim = {
          udid,
          name: resource,
          state: 'Shutdown',
          runtime: device.runtime ? runtimeId(device.runtime) : '',
          isAvailable: true,
        };
        context.log(`ios ${device.name}: created simulator ${resource}`);
        justCreated = true;
      }
      // Clean: shut down if running, erase, boot, wait for boot. A simulator made just now is clean already: erasing it
      // again only costs boot time (minutes on a CI runner).
      const bootDeadline = this.o.now() + this.o.bootTimeoutMs;
      if (!justCreated) {
        await this.simctl(['shutdown', sim.udid]);
        const erased = await this.simctl(['erase', sim.udid]);
        if (erased.code !== 0) throw new Error(`simctl could not erase ${resource}: ${firstLine(outputOf(erased))}`);
      }
      const booted = await this.simctl(['boot', sim.udid]);
      if (booted.code !== 0 && !/current state: Booted/i.test(outputOf(booted))) {
        await this.simctl(['shutdown', sim.udid]);
        await this.simctl(['delete', sim.udid]);
        throw new Error(`simctl could not boot ${resource}: ${firstLine(outputOf(booted))}`);
      }
      const left = bootDeadline - this.o.now();
      const status =
        left > 0
          ? await this.simctl(['bootstatus', sim.udid, '-b'], left)
          : { code: null, stdout: '', stderr: '', missing: false, timedOut: true };
      if (status.code !== 0) {
        await this.simctl(['shutdown', sim.udid]);
        await this.simctl(['delete', sim.udid]);
        throw new Error(`${device.name} did not finish booting within ${Math.round(this.o.bootTimeoutMs / 1000)}s`);
      }
    }
    // Deterministic where simctl allows it: locale and languages, reduced motion. The simulator's time zone is the
    // host's; simctl has no setting for it.
    const language = context.locale.split(/[_-]/)[0];
    const defaults = async (domain: string, key: string, ...value: string[]) =>
      (await this.simctl(['spawn', sim.udid, 'defaults', 'write', domain, key, ...value])).code === 0;
    const applied = [
      await defaults('Apple Global Domain', 'AppleLocale', '-string', context.locale),
      await defaults('Apple Global Domain', 'AppleLanguages', '-array', language),
      await defaults('com.apple.Accessibility', 'ReduceMotionEnabled', '-bool', 'true'),
    ];
    if (applied.includes(false)) notes.push(`ios ${device.name}: some settings were refused by simctl`);
    notes.push(`ios ${device.name}: the simulator's time zone is the host's (simctl cannot set ${context.timezone})`);

    const listed = (await this.simulators()).find((s) => s.udid === sim.udid) ?? sim;
    const model = listed.deviceType?.replace(/^.*SimDeviceType\./, '').replace(/-/g, ' ') || device.type;
    return {
      platform: 'ios',
      name: device.name,
      id: sim.udid,
      resource: sim.name,
      created,
      model,
      os: runtimeVersion(listed.runtime),
      notes,
    };
  }

  async uninstall(device: Device, appId: string): Promise<void> {
    await this.simctl(['uninstall', device.id, appId]);
  }

  async install(device: Device, app: string, appId: string): Promise<void> {
    await this.uninstall(device, appId);
    const run = await this.simctl(['install', device.id, app], 300_000);
    if (run.code !== 0)
      throw new Error(`simctl install of ${app} on ${device.name} failed: ${firstLine(outputOf(run))}`);
  }

  async down(device: Device): Promise<string[]> {
    if (!device.created) return [];
    await this.simctl(['shutdown', device.id]);
    const deleted = await this.simctl(['delete', device.id]);
    if (deleted.code !== 0)
      throw new Error(`simctl could not delete ${device.resource}: ${firstLine(outputOf(deleted))}`);
    return [`simulator ${device.resource}`];
  }

  clearLogs(): Promise<void> {
    // Crash reports are told apart by their time, not by clearing them (they belong to the host).
    return Promise.resolve();
  }

  /** Reports already attributed to a flow: a report is counted once, even inside the next flow's slack. */
  private readonly attributed = new Set<string>();

  async crashes(_device: Device, appId: string, app: string, sinceMs: number): Promise<CrashReport> {
    const name = basename(app).replace(/\.app$/, '');
    const scan = (): string[] => {
      // A second of slack: file times can round below the flow's start, and iOS writes a report a moment after a crash.
      const found = iosCrashReports(this.o.diagnosticsDir, appId, name, sinceMs - CRASH_SLACK_MS);
      return found.filter((line) => {
        const key = line.split(':')[0];
        if (this.attributed.has(key)) return false;
        this.attributed.add(key);
        return true;
      });
    };
    let fresh = scan();
    if (fresh.length === 0) {
      await this.o.sleep(CRASH_SETTLE_MS);
      fresh = scan();
    }
    return { crashes: fresh, anrs: [] };
  }

  minTouchTarget(): Promise<TouchTargetSpec> {
    return Promise.resolve({ minSize: 44, perUnit: 1, unit: 'pt' });
  }
}
