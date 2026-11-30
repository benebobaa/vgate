/**
 * Android devices: emulators driven through adb, emulator, avdmanager and sdkmanager (docs/mobile.md, `vgate up`).
 * The Android SDK is `ANDROID_HOME`; a system image is `system-images;android-<api>;google_apis;<arch>`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  escapeRegExp,
  oneLine,
  resourceName,
  type CrashReport,
  type Device,
  type DeviceDriver,
  type DriverOptions,
  type UpContext,
} from './driver.ts';
import { firstLine, outputOf } from './exec.ts';
import type { AndroidDevice } from './types.ts';

export interface AndroidTools {
  home: string;
  adb: string;
  emulator: string;
  avdmanager: string;
  sdkmanager: string;
}

/**
 * Where AVDs live: `ANDROID_AVD_HOME`, else `~/.android/avd`. Passed to avdmanager and the emulator alike: their own
 * defaults differ between versions (a new avdmanager may write elsewhere than the emulator looks).
 */
export function avdHome(env: NodeJS.ProcessEnv): string {
  return env.ANDROID_AVD_HOME || join(env.HOME ?? homedir(), '.android', 'avd');
}

/**
 * Every directory a version of avdmanager may write AVDs to, in the order the emulator searches (ANDROID_AVD_HOME,
 * ANDROID_SDK_HOME/avd, then the user's home) plus the newer ANDROID_USER_HOME and XDG locations.
 */
export function avdCandidates(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME ?? homedir();
  const dirs = [
    avdHome(env),
    env.ANDROID_USER_HOME && join(env.ANDROID_USER_HOME, 'avd'),
    env.ANDROID_SDK_HOME && join(env.ANDROID_SDK_HOME, 'avd'),
    env.ANDROID_SDK_HOME && join(env.ANDROID_SDK_HOME, '.android', 'avd'),
    join(home, '.android', 'avd'),
    join(env.XDG_CONFIG_HOME || join(home, '.config'), '.android', 'avd'),
  ];
  return [...new Set(dirs.filter((d): d is string => typeof d === 'string' && d !== ''))];
}

/** The last error lines of an emulator log (or why there are none), one line, for an error message. */
export function emulatorLogTail(log: string | undefined): string {
  if (!log) return 'no emulator log (an attached device)';
  try {
    const lines = readFileSync(log, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const errors = lines.filter((l) => /ERROR|FATAL|PANIC/i.test(l));
    const pick = (errors.length > 0 ? errors : lines).slice(-2).join(' | ');
    return pick === '' ? `the emulator log ${log} is empty` : pick.slice(0, 400);
  } catch {
    return `no emulator log at ${log}`;
  }
}

/** The SDK's tools under ANDROID_HOME (or ANDROID_SDK_ROOT); undefined parts are missing. */
export function androidHome(env: NodeJS.ProcessEnv): string | undefined {
  return env.ANDROID_HOME || env.ANDROID_SDK_ROOT || undefined;
}

/** `cmdline-tools/latest/bin`, else the first version directory that holds avdmanager. */
export function cmdlineToolsBin(home: string): string | undefined {
  const root = join(home, 'cmdline-tools');
  const candidates = ['latest', ...(existsSync(root) ? readdirSync(root).sort().reverse() : [])];
  return candidates.map((dir) => join(root, dir, 'bin')).find((bin) => existsSync(join(bin, 'avdmanager')));
}

/** The tools, or why they cannot be found (the message names the fix). */
export function androidTools(env: NodeJS.ProcessEnv): AndroidTools {
  const home = androidHome(env);
  if (!home)
    throw new Error('ANDROID_HOME is not set: point it at the Android SDK (vgate doctor says what is missing)');
  const adb = join(home, 'platform-tools', 'adb');
  const emulator = join(home, 'emulator', 'emulator');
  const bin = cmdlineToolsBin(home);
  if (!existsSync(adb)) throw new Error(`adb not found at ${adb} (the platform-tools package)`);
  if (!existsSync(emulator)) throw new Error(`emulator not found at ${emulator} (the emulator package)`);
  if (!bin) throw new Error(`avdmanager not found under ${join(home, 'cmdline-tools')} (the cmdline-tools package)`);
  return { home, adb, emulator, avdmanager: join(bin, 'avdmanager'), sdkmanager: join(bin, 'sdkmanager') };
}

/** The system image's CPU architecture for this host. */
export const imageArch = (arch: string): string => (arch === 'arm64' ? 'arm64-v8a' : 'x86_64');

export const systemImage = (api: number, arch: string): string =>
  `system-images;android-${api};google_apis;${imageArch(arch)}`;

/** Where the SDK keeps an installed system image. */
export const systemImageDir = (home: string, api: number, arch: string): string =>
  join(home, 'system-images', `android-${api}`, 'google_apis', imageArch(arch));

/** Devices adb lists: `serial -> state`. */
export function parseAdbDevices(output: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of output.split('\n').slice(1)) {
    const [serial, state] = line.trim().split(/\s+/);
    if (serial && state) out.set(serial, state);
  }
  return out;
}

const LOGCAT_PREFIX = [
  // threadtime: `11-30 10:00:00.123  1234  1234 E AndroidRuntime: message`
  /^\d\d-\d\d\s+[\d:.]+\s+\d+\s+\d+\s+[VDIWEF]\s+[^:]*:\s?/,
  // brief: `E/AndroidRuntime( 1234): message`
  /^[VDIWEF]\/[^(]*\(\s*\d+\):\s?/,
];

export function stripLogcatPrefix(line: string): string {
  for (const prefix of LOGCAT_PREFIX) if (prefix.test(line)) return line.replace(prefix, '');
  return line;
}

/** The app's crashes in a `logcat -b crash` dump: one message per FATAL EXCEPTION or native fatal signal. */
export function parseAndroidCrashes(log: string, appId: string): string[] {
  const lines = log.split('\n').map((line) => line.trimEnd());
  const out: string[] = [];
  const starts = lines.flatMap((line, i) => (line.includes('FATAL EXCEPTION') ? [i] : []));
  const process = new RegExp(`Process: ${escapeRegExp(appId)}(?:[,\\s]|$)`);
  for (const [n, start] of starts.entries()) {
    const window = lines.slice(start, Math.min(starts[n + 1] ?? lines.length, start + 40));
    const at = window.findIndex((line) => process.test(line));
    if (at < 0) continue;
    const detail = window
      .slice(at + 1)
      .map(stripLogcatPrefix)
      .find((line) => line.trim() !== '' && !/^\s+at /.test(line));
    out.push(oneLine(`FATAL EXCEPTION in ${appId}: ${detail ?? 'no exception line in the log'}`));
  }
  const native = new RegExp(`Fatal signal \\d+ \\((\\w+)\\).*\\(${escapeRegExp(appId)}\\)`);
  for (const line of lines) {
    const hit = native.exec(line);
    if (hit) out.push(oneLine(`Native crash in ${appId}: ${hit[1]}`));
  }
  return out;
}

/** The ANRs of the app in a system log dump: `ANR in <appId>`, with the reason when it follows. */
export function parseAndroidAnrs(log: string, appId: string): string[] {
  const lines = log.split('\n').map((line) => stripLogcatPrefix(line.trimEnd()));
  const anr = new RegExp(`ANR in ${escapeRegExp(appId)}(?![A-Za-z0-9_.])`);
  // The same ANR is logged more than once: one finding per subject, with the reason when any of them has it.
  const out = new Map<string, string>();
  lines.forEach((line, i) => {
    if (!anr.test(line)) return;
    const reason = lines.slice(i + 1, i + 6).find((l) => /^Reason:/i.test(l.trim()));
    const subject = oneLine(line.trim());
    if (reason || !out.has(subject)) out.set(subject, oneLine(reason ? `${subject} (${reason.trim()})` : subject));
  });
  return [...out.values()];
}

/** Locale in the form Android's system property takes: `id_ID` -> `id-ID`. */
const bcp47 = (locale: string): string => locale.replace('_', '-');

export class AndroidDriver implements DeviceDriver<AndroidDevice> {
  readonly platform = 'android' as const;
  constructor(private readonly o: DriverOptions) {}

  unsupported(): string | undefined {
    return this.o.platform === 'linux' || this.o.platform === 'darwin'
      ? undefined
      : `Android emulators run on Linux or macOS, not ${this.o.platform}`;
  }

  private tools(): AndroidTools {
    return androidTools(this.o.env);
  }

  private async adb(device: string, ...args: string[]) {
    return this.o.exec.run(this.tools().adb, ['-s', device, ...args], { timeoutMs: 60_000 });
  }

  private async shell(device: string, command: string) {
    return this.adb(device, 'shell', command);
  }

  /** The AVD directory for every avdmanager and emulator call (see avdHome). */
  /** The directory the AVDs were found in (locateAvd); until then, avdHome. */
  private avdDir?: string;

  private avdEnv(): NodeJS.ProcessEnv {
    return { ANDROID_AVD_HOME: this.avdDir ?? avdHome(this.o.env) };
  }

  /**
   * Where avdmanager really put `<name>.ini`: avdHome first, then every place a version of the tools is known to use.
   * The emulator is then pointed at that directory, so the two can never disagree again.
   */
  private locateAvd(name: string): string | undefined {
    const found = avdCandidates(this.o.env).find((dir) => existsSync(join(dir, `${name}.ini`)));
    if (found) this.avdDir = found;
    return found;
  }

  /** Booted, timed out, or the emulator process vgate started is gone (it never boots then: no point waiting). */
  private async waitBooted(serial: string, pid?: number): Promise<'booted' | 'timeout' | 'exited'> {
    const tries = Math.max(1, Math.ceil(this.o.bootTimeoutMs / this.o.pollMs));
    for (let i = 0; i < tries; i++) {
      if (pid !== undefined && !this.o.alive(pid)) return 'exited';
      const out = await this.shell(serial, 'getprop sys.boot_completed');
      if (out.code === 0 && out.stdout.trim() === '1') return 'booted';
      await this.o.sleep(this.o.pollMs);
    }
    return 'timeout';
  }

  private async freePort(): Promise<number> {
    const listed = await this.o.exec.run(this.tools().adb, ['devices'], { timeoutMs: 30_000 });
    const taken = parseAdbDevices(listed.stdout);
    for (let port = 5554; port <= 5584; port += 2) if (!taken.has(`emulator-${port}`)) return port;
    throw new Error('no free emulator port between 5554 and 5584: stop an emulator first');
  }

  private async avdExists(name: string): Promise<boolean> {
    const list = await this.o.exec.run(this.tools().avdmanager, ['list', 'avd', '-c'], {
      timeoutMs: 60_000,
      env: this.avdEnv(),
    });
    return list.stdout.split('\n').some((line) => line.trim() === name);
  }

  async up(device: AndroidDevice, context: UpContext): Promise<Device & { notes: string[] }> {
    const tools = this.tools();
    const resource = resourceName(context.service, device.name);
    let serial = context.attach;
    let created = false;
    let pid: number | undefined;
    let log: string | undefined;
    if (serial) {
      const state = parseAdbDevices((await this.o.exec.run(tools.adb, ['devices'], { timeoutMs: 30_000 })).stdout).get(
        serial,
      );
      if (state !== 'device')
        throw new Error(
          `VGATE_ANDROID_SERIAL names ${serial} for ${device.name}, but adb sees it as ${state ?? 'absent'}`,
        );
      context.log(`android ${device.name}: attached to ${serial}`);
    } else {
      if (!existsSync(systemImageDir(tools.home, device.api, this.o.arch)))
        throw new Error(
          `the system image ${systemImage(device.api, this.o.arch)} is not installed: run vgate doctor --fix`,
        );
      if (!(await this.avdExists(resource))) {
        const made = await this.o.exec.run(
          tools.avdmanager,
          [
            'create',
            'avd',
            '--force',
            '-n',
            resource,
            '-k',
            systemImage(device.api, this.o.arch),
            '-d',
            device.profile,
          ],
          { input: 'no\n', timeoutMs: 120_000, env: this.avdEnv() },
        );
        const avdLog = `${context.reportsDir}/stack/${context.service}.${device.name}.avdmanager.log`;
        mkdirSync(dirname(avdLog), { recursive: true });
        writeFileSync(avdLog, `${made.stdout}\n${made.stderr}`);
        if (made.code !== 0) throw new Error(`avdmanager could not create ${resource}: ${firstLine(outputOf(made))}`);
        context.log(`android ${device.name}: created AVD ${resource}`);
      }
      const avdDir = this.locateAvd(resource);
      if (!avdDir)
        throw new Error(
          `avdmanager reported ${resource} but no ${resource}.ini is in ${avdCandidates(this.o.env).join(', ')} (see reports/stack/${context.service}.${device.name}.avdmanager.log)`,
        );
      context.log(`android ${device.name}: AVD in ${avdDir}`);
      // A device with vgate's name is vgate's own (a leftover of an interrupted run, or just made): it is wiped on
      // boot and `vgate down` removes it. Only an attached device is never touched.
      created = true;
      const port = await this.freePort();
      serial = `emulator-${port}`;
      log = `${context.reportsDir}/stack/${context.service}.${device.name}.emulator.log`;
      mkdirSync(dirname(log), { recursive: true });
      pid = this.o.exec.start(
        tools.emulator,
        [
          '-avd',
          resource,
          '-port',
          String(port),
          '-no-window',
          '-no-audio',
          '-no-boot-anim',
          '-wipe-data',
          '-timezone',
          context.timezone,
          '-prop',
          `persist.sys.locale=${bcp47(context.locale)}`,
        ],
        { logFile: log, env: this.avdEnv() },
      ).pid;
      context.log(`android ${device.name}: booting ${serial}`);
    }
    // No `adb wait-for-device`: it would block on an emulator that died. The loop below waits for the device and
    // notices when the emulator vgate started is gone.
    const booted = await this.waitBooted(serial, pid);
    if (booted === 'exited')
      throw new Error(`the emulator for ${device.name} exited before booting: ${emulatorLogTail(log)}`);
    if (booted === 'timeout')
      throw new Error(
        `${device.name} did not finish booting within ${Math.round(this.o.bootTimeoutMs / 1000)}s: ${emulatorLogTail(log)}`,
      );

    const notes: string[] = [];
    // Deterministic: no animations (all three scales), the screen on, the locale and the time zone.
    for (const scale of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'])
      await this.shell(serial, `settings put global ${scale} 0`);
    await this.shell(serial, 'settings put global stay_on_while_plugged_in 7');
    await this.shell(serial, 'svc power stayon true');
    await this.shell(serial, 'settings put global auto_time_zone 0');
    await this.shell(serial, `setprop persist.sys.timezone ${context.timezone}`);
    await this.shell(serial, `setprop persist.sys.locale ${bcp47(context.locale)}`);

    const model = (await this.shell(serial, 'getprop ro.product.model')).stdout.trim();
    const os = (await this.shell(serial, 'getprop ro.build.version.release')).stdout.trim();
    const density = await this.readDensity(serial);
    return { platform: 'android', name: device.name, id: serial, resource, created, model, os, density, pid, notes };
  }

  private async readDensity(serial: string): Promise<number | undefined> {
    const out = (await this.shell(serial, 'wm density')).stdout;
    const override = /Override density:\s*(\d+)/.exec(out)?.[1];
    const physical = /Physical density:\s*(\d+)/.exec(out)?.[1];
    const found = Number(override ?? physical);
    return Number.isFinite(found) && found > 0 ? found : undefined;
  }

  async uninstall(device: Device, appId: string): Promise<void> {
    await this.adb(device.id, 'uninstall', appId);
  }

  async install(device: Device, app: string, appId: string): Promise<void> {
    await this.uninstall(device, appId);
    const run = await this.o.exec.run(this.tools().adb, ['-s', device.id, 'install', '-r', '-t', app], {
      timeoutMs: 300_000,
    });
    if (run.code !== 0 || !/Success/.test(run.stdout))
      throw new Error(`adb install of ${app} on ${device.name} failed: ${firstLine(outputOf(run))}`);
  }

  async down(device: Device): Promise<string[]> {
    const removed: string[] = [];
    if (!device.created) return removed;
    await this.adb(device.id, 'emu', 'kill');
    const tries = Math.max(1, Math.ceil(30_000 / this.o.pollMs));
    for (let i = 0; i < tries; i++) {
      const listed = parseAdbDevices(
        (await this.o.exec.run(this.tools().adb, ['devices'], { timeoutMs: 30_000 })).stdout,
      );
      if (!listed.has(device.id)) break;
      await this.o.sleep(this.o.pollMs);
    }
    removed.push(`emulator ${device.id}`);
    const deleted = await this.o.exec.run(this.tools().avdmanager, ['delete', 'avd', '-n', device.resource], {
      timeoutMs: 60_000,
      env: this.avdEnv(),
    });
    if (deleted.code !== 0)
      throw new Error(`avdmanager could not delete ${device.resource}: ${firstLine(outputOf(deleted))}`);
    removed.push(`AVD ${device.resource}`);
    return removed;
  }

  async clearLogs(device: Device): Promise<void> {
    await this.adb(device.id, 'logcat', '-b', 'all', '-c');
  }

  async crashes(device: Device, appId: string): Promise<CrashReport> {
    const crash = await this.adb(device.id, 'logcat', '-b', 'crash', '-d', '-v', 'threadtime');
    const system = await this.adb(device.id, 'logcat', '-b', 'main,system', '-d', '-v', 'threadtime');
    return { crashes: parseAndroidCrashes(crash.stdout, appId), anrs: parseAndroidAnrs(system.stdout, appId) };
  }

  async minTouchTarget(device: Device): Promise<number> {
    const density = device.density ?? (await this.readDensity(device.id)) ?? 160;
    return Math.round((48 * density) / 160);
  }
}
