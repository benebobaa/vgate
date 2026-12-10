/**
 * A pretend machine for the mobile tests: adb, emulator, avdmanager, sdkmanager, xcrun simctl, Maestro, java, curl and
 * unzip as one in-memory `Executor`. Nothing is installed and no device exists; the world records every command, so a
 * test asserts what vgate ran as well as what it concluded. Test support, not part of the runtime's behaviour.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { commandEnv, type ExecOptions, type ExecResult, type Executor, type StartOptions } from './exec.ts';

/** What a pretend flow does when Maestro runs it. */
export interface FakeFlow {
  result: 'pass' | 'fail';
  /** Image files `takeScreenshot` writes. */
  screenshots?: number;
  /** Lines the crash log buffer holds after the flow (Android). */
  crashLog?: string;
  /** Lines the system log holds after the flow (Android). */
  systemLog?: string;
  /** What `maestro hierarchy` answers on the screen the flow ends on. */
  hierarchy?: unknown;
  /** Called with the device id when the flow runs, e.g. to drop an iOS crash report. */
  onRun?: (device: string) => void;
  /** When true, Maestro exits 0 without writing the JUnit file (for testing stale JUnit cleanup). */
  skipJunit?: boolean;
  /** Extra lines Maestro prints, given the device id it ran on (it names the device in its own log). */
  output?: (device: string) => string;
}

export interface FakeEmulator {
  avd: string;
  /** `adb shell getprop sys.boot_completed` answers 1 after this many looks. */
  bootAfter: number;
  looks: number;
  /** A device that was running before vgate: not vgate's to remove. */
  external: boolean;
  installed: Set<string>;
  settings: string[];
  props: Record<string, string>;
  crashLog: string;
  systemLog: string;
  pid?: number;
}

/**
 * A real Android phone on a USB cable. The `adb devices -l` line and the answers follow adb's own output: a state other
 * than `device` makes every `-s` command fail the way adb does (`error: device unauthorized.` / `error: device offline`);
 * `settings get global <key>` prints `null` for a key never set; `pm clear` prints `Success`; `cmd locale` exists from
 * API 33 on. Sources are listed in framework/mobile/hardware.ts.
 */
export interface FakeUsbDevice {
  serial: string;
  /** What `adb devices -l` prints after the serial. */
  state: 'device' | 'offline' | 'unauthorized' | 'no permissions';
  /** `getprop` answers; a property not listed prints an empty line, as on a phone. */
  props: Record<string, string>;
  /** `settings get/put/delete global`: a key not in the map is `null`. */
  settings: Map<string, string>;
  installed: Set<string>;
  /** `cmd locale get/set-app-locales`: package -> BCP-47 tags. */
  appLocales: Map<string, string>;
  crashLog: string;
  systemLog: string;
  /** `pm clear` fails (prints `Failed`). */
  failPmClear: boolean;
  /** `settings put global` is refused (some vendors do this). */
  failSettingsPut: boolean;
  /** Every `adb -s <serial> shell` line, in order. */
  readonly shellLog: string[];
}

export interface FakeSimulator {
  udid: string;
  name: string;
  state: 'Shutdown' | 'Booted';
  runtime: string;
  type: string;
  installed: Set<string>;
  defaults: string[];
}

const JAVA_VERSION = 'openjdk version "17.0.9" 2023-10-17';

export class FakeWorld {
  /** Every command line run, `command arg arg...`. */
  readonly calls: string[] = [];
  readonly avds = new Set<string>();
  readonly emulators = new Map<string, FakeEmulator>();
  /** Real phones attached by USB (docs/mobile.md, "Real devices (M8)"). */
  readonly usb = new Map<string, FakeUsbDevice>();
  /** Anything that would reboot, wipe, reset or delete a real device: a test asserts it stays empty. */
  readonly destructive: string[] = [];
  readonly simulators: FakeSimulator[] = [];
  flows: Record<string, FakeFlow> = {};
  /** The flow each device ran last: what `maestro hierarchy` describes. */
  private readonly lastFlow = new Map<string, string>();
  /** The first Maestro the host has on PATH; undefined: none. */
  maestroOnPath: string | undefined = '2.12.1';
  /** `java -version`; undefined: Java is not installed. */
  java: string | undefined = JAVA_VERSION;
  iosRuntimes = ['com.apple.CoreSimulator.SimRuntime.iOS-17-5'];
  iosDeviceTypes = ['iPhone 15'];
  /** The CPU architecture directory name `sdkmanager` installs images under. */
  androidHome = '';
  arch = 'x86_64';
  bootAfter = 1;
  failBuild = false;
  failLogcat: false | true | 'clear' | 'crash' | 'system' = false;
  failEmuKill = false;
  failBootstatus = false;
  readonly failInstallOn = new Set<string>();
  densityOutput = 'Physical density: 160\n';
  lastAvdDeleteHome: string | undefined;
  readonly timeouts: Array<{ call: string; timeoutMs?: number }> = [];
  readonly killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  ignoreSigterm = false;
  private nextUdid = 1;
  private nextPid = 4000;

  /** Runs commands as this machine's tools would. */
  readonly exec: Executor = {
    run: (command, args, options) => this.run(command, args, options),
    start: (command, args, options) => this.start(command, args, options),
  };

  /** Commands whose first words match, for assertions. */
  called(prefix: string): string[] {
    return this.calls.filter((call) => call.startsWith(prefix) || call.includes(` ${prefix}`));
  }

  /** A phone on a USB cable: Android 14 (API 34) Samsung SM-A155F unless the test says otherwise. */
  addUsbDevice(
    serial: string,
    over: Partial<Omit<FakeUsbDevice, 'serial' | 'props'>> & { props?: Record<string, string> } = {},
  ): FakeUsbDevice {
    const device: FakeUsbDevice = {
      serial,
      state: 'device',
      settings: new Map([
        ['window_animation_scale', '1.0'],
        ['transition_animation_scale', '1.0'],
        ['animator_duration_scale', '1.0'],
        ['stay_on_while_plugged_in', '0'],
      ]),
      installed: new Set(),
      appLocales: new Map(),
      crashLog: '',
      systemLog: '',
      failPmClear: false,
      failSettingsPut: false,
      shellLog: [],
      ...over,
      props: {
        'ro.product.model': 'SM-A155F',
        'ro.product.manufacturer': 'samsung',
        'ro.build.version.release': '14',
        'ro.build.version.sdk': '34',
        'ro.build.fingerprint': 'samsung/a15nsxx/a15:14/UP1A.231005.007/A155FXXU3AXA1:user/release-keys',
        'persist.sys.timezone': 'Asia/Jakarta',
        'persist.sys.locale': 'id-ID',
        ...over.props,
      },
    };
    this.usb.set(serial, device);
    return device;
  }

  /** Marks a process as gone: `alive` answers false for it (a lock held by it is stale). */
  markDead(pid: number): void {
    this.dead.add(pid);
  }

  /** An emulator that was running before vgate (a CI action booted it). */
  addExternalEmulator(serial: string, avd = 'ci-emulator'): FakeEmulator {
    const emulator = this.newEmulator(avd, true);
    emulator.looks = emulator.bootAfter;
    this.emulators.set(serial, emulator);
    return emulator;
  }

  private newEmulator(avd: string, external = false): FakeEmulator {
    return {
      avd,
      bootAfter: this.bootAfter,
      looks: 0,
      external,
      installed: new Set(),
      settings: [],
      props: {},
      crashLog: '',
      systemLog: '',
    };
  }

  private ok(stdout = ''): ExecResult {
    return { code: 0, stdout, stderr: '', missing: false, timedOut: false };
  }

  private fail(stderr: string, code = 1): ExecResult {
    return { code, stdout: '', stderr, missing: false, timedOut: false };
  }

  private absent(command: string): ExecResult {
    return { code: null, stdout: '', stderr: `${command}: not found`, missing: true, timedOut: false };
  }

  /** The next emulator started exits at once, its log saying why (as a real one does with an AVD it cannot find). */
  emulatorDies = false;
  private readonly dead = new Set<number>();

  /** DriverOptions.alive for this world: every process it started runs, except an emulator that died. */
  readonly alive = (pid: number): boolean => !this.dead.has(pid);

  /** DriverOptions.kill for this world: records signals and marks the pid dead (unless SIGTERM is ignored). */
  readonly kill = (pid: number, signal: NodeJS.Signals): void => {
    this.killed.push({ pid, signal });
    if (signal === 'SIGTERM' && this.ignoreSigterm) return;
    this.dead.add(pid);
    for (const [serial, emu] of this.emulators) {
      if (emu.pid === pid) this.emulators.delete(serial);
    }
  };

  private start(command: string, args: string[], options?: StartOptions): { pid?: number } {
    this.calls.push([command, ...args].join(' '));
    const pid = this.nextPid++;
    if (basename(command) === 'emulator') {
      const avd = args[args.indexOf('-avd') + 1];
      const port = args[args.indexOf('-port') + 1];
      // A real emulator finds the AVD only through ANDROID_AVD_HOME (when set): a .ini elsewhere is unknown to it.
      const avdHomeDir = options?.env?.ANDROID_AVD_HOME;
      const findable = !avdHomeDir || existsSync(join(avdHomeDir, `${avd}.ini`));
      if (this.emulatorDies || !this.avds.has(avd) || !findable) {
        this.dead.add(pid);
        if (options?.logFile) {
          mkdirSync(dirname(options.logFile), { recursive: true });
          writeFileSync(
            options.logFile,
            `ERROR        | Unknown AVD name [${avd}], use -list-avds to see valid list.\n`,
          );
        }
      } else {
        const emu = this.newEmulator(avd);
        emu.pid = pid;
        this.emulators.set(`emulator-${port}`, emu);
      }
    }
    return { pid };
  }

  private run(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
    const call = [command, ...args].join(' ');
    this.calls.push(call);
    this.timeouts.push({ call, timeoutMs: options.timeoutMs });
    return Promise.resolve(this.dispatch(command, args, options));
  }

  private dispatch(command: string, args: string[], options: ExecOptions): ExecResult {
    switch (basename(command)) {
      case 'adb':
        return this.adb(args);
      case 'avdmanager':
        return this.avdmanager(args, options);
      case 'sdkmanager':
        return this.sdkmanager(args);
      case 'xcrun':
        return this.xcrun(args);
      case 'maestro':
        return this.maestro(command, args);
      case 'java':
        return this.java
          ? { ...this.ok(), stderr: `${this.java}\nOpenJDK Runtime Environment\n` }
          : this.absent('java');
      case 'curl':
        return this.curl(args);
      case 'unzip':
        return this.unzip(args);
      case 'bash': {
        // A service's build command: the real shell, in the service directory.
        if (this.failBuild) return this.fail('build failed');
        const ran = spawnSync('bash', args, { cwd: options.cwd, encoding: 'utf8', env: commandEnv(options.env) });
        return { code: ran.status, stdout: ran.stdout, stderr: ran.stderr, missing: false, timedOut: false };
      }
      default:
        return this.absent(command);
    }
  }

  /** `adb devices -l` rows for the phones: serial padded, state, usb port, then the key:value pairs adb adds. */
  private usbRows(): string[] {
    let transport = 10;
    return [...this.usb.values()].map((d) => {
      const model = (d.props['ro.product.model'] ?? '').replace(/\W/g, '_');
      const extra =
        d.state === 'device'
          ? `usb:1-${transport} product:${model.toLowerCase()}xx model:${model} device:${model.toLowerCase()} transport_id:${transport++}`
          : `usb:1-${transport} transport_id:${transport++}`;
      return `${d.serial.padEnd(22)} ${d.state} ${extra}`;
    });
  }

  private adb(args: string[]): ExecResult {
    if (args[0] === 'devices') {
      const rows = [...this.emulators].map(([serial, e]) => `${serial}\t${e.looks >= 1 ? 'device' : 'offline'}`);
      // `-l` is the long form; the daemon banner a first call prints comes before the header, as adb prints it.
      if (args[1] === '-l') {
        const long = [...this.emulators].map(
          ([serial, e]) =>
            `${serial.padEnd(22)} ${e.looks >= 1 ? 'device' : 'offline'} product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:1`,
        );
        return this.ok(`List of devices attached\n${[...long, ...this.usbRows()].join('\n')}\n`);
      }
      return this.ok(
        `List of devices attached\n${[...rows, ...[...this.usb.values()].map((d) => `${d.serial}\t${d.state}`)].join('\n')}\n`,
      );
    }
    if (args[0] !== '-s') return this.fail('adb: usage');
    const serial = args[1];
    const phone = this.usb.get(serial);
    if (phone) return this.adbUsb(phone, args.slice(2));
    const device = this.emulators.get(serial);
    if (!device) return this.fail(`adb: device '${serial}' not found`);
    const [sub, ...rest] = args.slice(2);
    switch (sub) {
      case 'wait-for-device':
        return this.ok();
      case 'shell': {
        const line = rest.join(' ');
        if (line === 'getprop sys.boot_completed') return this.ok(++device.looks > device.bootAfter ? '1\n' : '\n');
        if (line === 'getprop ro.product.model') return this.ok('sdk_gphone64_x86_64\n');
        if (line === 'getprop ro.build.version.release') return this.ok('14\n');
        if (line === 'wm density') return this.ok(this.densityOutput);
        device.settings.push(line);
        return this.ok();
      }
      case 'uninstall': {
        const had = device.installed.delete(rest[0]);
        return had ? this.ok('Success\n') : this.fail('Failure [DELETE_FAILED_INTERNAL_ERROR]');
      }
      case 'install': {
        if (this.failInstallOn.has(serial) || this.failInstallOn.has(device.avd))
          return this.fail('Failure [INSTALL_FAILED_TEST_ONLY]');
        const apk = rest.at(-1) as string;
        if (!existsSync(apk)) return this.fail(`adb: failed to stat ${apk}`);
        device.installed.add('com.example.cups');
        return this.ok('Performing Streamed Install\nSuccess\n');
      }
      case 'logcat':
        if (rest.includes('-c')) {
          if (this.failLogcat === true || this.failLogcat === 'clear') return this.fail('adb: logcat -c failed');
          device.crashLog = '';
          device.systemLog = '';
          return this.ok();
        }
        if (rest.includes('crash')) {
          if (this.failLogcat === true || this.failLogcat === 'crash') return this.fail('adb: logcat crash failed');
          return this.ok(device.crashLog);
        }
        if (this.failLogcat === true || this.failLogcat === 'system') return this.fail('adb: logcat system failed');
        return this.ok(device.systemLog);
      case 'emu':
        if (rest[0] === 'avd' && rest[1] === 'name') return this.ok(`${device.avd}\nOK\n`);
        if (rest[0] === 'kill') {
          if (this.failEmuKill) return this.fail('adb: emu kill failed');
          this.emulators.delete(serial);
        }
        return this.ok();
      default:
        return this.fail(`adb: unknown command ${sub}`);
    }
  }

  /** The error adb prints for a command to a phone that is not in state `device`. */
  private usbRefusal(phone: FakeUsbDevice): ExecResult | undefined {
    switch (phone.state) {
      case 'device':
        return undefined;
      case 'unauthorized':
        return this.fail(
          "error: device unauthorized.\nThis adbd's $ADB_VENDOR_KEYS is not set; try 'adb kill-server' if that seems wrong.\nOtherwise check for a confirmation dialog on your device or the adb manual for more information.",
        );
      case 'offline':
        return this.fail('error: device offline');
      default:
        return this.fail(
          `error: insufficient permissions for device: user in plugdev group; are your udev rules wrong?`,
        );
    }
  }

  private adbUsb(phone: FakeUsbDevice, args: string[]): ExecResult {
    const [sub, ...rest] = args;
    if (['reboot', 'emu', 'sideload', 'root', 'unroot', 'remount', 'disable-verity', 'reboot-bootloader'].includes(sub))
      this.destructive.push(`adb ${sub} ${rest.join(' ')}`.trim());
    const refused = this.usbRefusal(phone);
    if (refused) return refused;
    switch (sub) {
      case 'uninstall': {
        const had = phone.installed.delete(rest[0]);
        phone.appLocales.delete(rest[0]);
        return had ? this.ok('Success\n') : this.fail('Failure [DELETE_FAILED_INTERNAL_ERROR]');
      }
      case 'install': {
        if (this.failInstallOn.has(phone.serial)) return this.fail('Failure [INSTALL_FAILED_USER_RESTRICTED]');
        const apk = rest.at(-1) as string;
        if (!existsSync(apk)) return this.fail(`adb: failed to stat ${apk}`);
        phone.installed.add('com.example.cups');
        return this.ok('Performing Streamed Install\nSuccess\n');
      }
      case 'logcat':
        if (rest.includes('-c')) {
          if (this.failLogcat === true || this.failLogcat === 'clear') return this.fail('adb: logcat -c failed');
          phone.crashLog = '';
          phone.systemLog = '';
          return this.ok();
        }
        if (rest.includes('crash')) return this.ok(phone.crashLog);
        return this.ok(phone.systemLog);
      case 'shell':
        return this.shellUsb(phone, rest.join(' '));
      default:
        return this.fail(`adb: unknown command ${sub}`);
    }
  }

  private shellUsb(phone: FakeUsbDevice, line: string): ExecResult {
    phone.shellLog.push(line);
    if (/^(reboot|recovery)\b|\bwipe\b|factory|rm\s+-rf|MASTER_CLEAR|svc power (reboot|shutdown)/i.test(line))
      this.destructive.push(`adb shell ${line}`);
    let hit: RegExpExecArray | null;
    if ((hit = /^getprop (\S+)$/.exec(line))) {
      if (hit[1] === 'sys.boot_completed') return this.ok('1\n');
      return this.ok(`${phone.props[hit[1]] ?? ''}\n`);
    }
    if (line === 'wm density') return this.ok(this.densityOutput);
    if ((hit = /^settings get global (\S+)$/.exec(line))) return this.ok(`${phone.settings.get(hit[1]) ?? 'null'}\n`);
    if ((hit = /^settings put global (\S+) (\S+)$/.exec(line))) {
      if (phone.failSettingsPut)
        return this.fail('Exception occurred while executing: java.lang.SecurityException', 255);
      phone.settings.set(hit[1], hit[2]);
      return this.ok();
    }
    if ((hit = /^settings delete global (\S+)$/.exec(line))) {
      const had = phone.settings.delete(hit[1]);
      return this.ok(`Deleted ${had ? 1 : 0} rows\n`);
    }
    if (/^am force-stop \S+$/.test(line)) return this.ok();
    if (/^pm clear \S+$/.test(line)) {
      if (phone.failPmClear || !phone.installed.has('com.example.cups'))
        return { ...this.fail('Failed'), stdout: 'Failed\n', stderr: '' };
      return this.ok('Success\n');
    }
    if ((hit = /^cmd locale set-app-locales (\S+)(?: --locales (\S+))?$/.exec(line))) {
      if (Number(phone.props['ro.build.version.sdk']) < 33) return this.fail("cmd: Can't find service: locale", 20);
      if (hit[2]) phone.appLocales.set(hit[1], hit[2]);
      else phone.appLocales.delete(hit[1]);
      return this.ok();
    }
    if (/^input keyevent \S+$/.test(line)) return this.ok();
    return this.fail(`sh: ${line.split(' ')[0]}: not found`, 127);
  }

  /**
   * Where the fake avdmanager writes `<name>.ini`: the ANDROID_AVD_HOME it is given, unless a test makes it write
   * elsewhere (as a real one did in CI: somewhere the emulator did not look).
   */
  avdmanagerWritesTo: string | undefined;

  private avdmanager(args: string[], options: ExecOptions): ExecResult {
    if (args[0] === 'list') return this.ok([...this.avds].join('\n') + '\n');
    if (args[0] === 'create') {
      const name = args[args.indexOf('-n') + 1];
      this.avds.add(name);
      const dir = this.avdmanagerWritesTo ?? options.env?.ANDROID_AVD_HOME;
      if (dir) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${name}.ini`), `path=${join(dir, `${name}.avd`)}\n`);
      }
      return this.ok();
    }
    if (args[0] === 'delete') {
      const name = args[args.indexOf('-n') + 1];
      this.lastAvdDeleteHome = options.env?.ANDROID_AVD_HOME;
      if (this.avdmanagerWritesTo && this.lastAvdDeleteHome !== this.avdmanagerWritesTo)
        return this.fail(`avdmanager: ${name} not found in ${this.lastAvdDeleteHome ?? '(none)'}`);
      if (this.lastAvdDeleteHome) rmSync(join(this.lastAvdDeleteHome, `${name}.ini`), { force: true });
      return this.avds.delete(name) ? this.ok() : this.fail(`avdmanager: ${name} does not exist`);
    }
    return this.fail('avdmanager: usage');
  }

  private sdkmanager(args: string[]): ExecResult {
    if (args[0] === '--licenses') return this.ok('All SDK package licenses accepted.\n');
    // SDK packages: what the real sdkmanager lays out, enough for the checks to find them.
    const tools: Record<string, string> = { 'platform-tools': 'platform-tools/adb', emulator: 'emulator/emulator' };
    if (args[0] in tools) {
      const file = join(this.androidHome, tools[args[0]]);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '');
      return this.ok();
    }
    const hit = /^system-images;android-(\d+);google_apis;(.+)$/.exec(args[0]);
    if (!hit) return this.fail(`sdkmanager: unknown package ${args[0]}`);
    mkdirSync(join(this.androidHome, 'system-images', `android-${hit[1]}`, 'google_apis', hit[2]), { recursive: true });
    return this.ok();
  }

  private xcrun(args: string[]): ExecResult {
    if (args[0] !== 'simctl') return this.fail('xcrun: unknown tool');
    const [sub, ...rest] = args.slice(1);
    const sim = (udid: string) => this.simulators.find((s) => s.udid === udid);
    switch (sub) {
      case 'list': {
        if (rest[0] === 'devicetypes')
          return this.ok(
            JSON.stringify({
              devicetypes: this.iosDeviceTypes.map((name) => ({
                name,
                identifier: `com.apple.CoreSimulator.SimDeviceType.${name.replace(/ /g, '-')}`,
              })),
            }),
          );
        if (rest[0] === 'runtimes')
          return this.ok(
            JSON.stringify({
              runtimes: this.iosRuntimes.map((identifier) => ({ identifier, isAvailable: true, platform: 'iOS' })),
            }),
          );
        const devices: Record<string, unknown[]> = {};
        for (const s of this.simulators)
          (devices[s.runtime] ??= []).push({
            udid: s.udid,
            name: s.name,
            state: s.state,
            isAvailable: true,
            deviceTypeIdentifier: `com.apple.CoreSimulator.SimDeviceType.${s.type.replace(/ /g, '-')}`,
          });
        return this.ok(JSON.stringify({ devices }));
      }
      case 'create': {
        const udid = `00000000-0000-0000-0000-${String(this.nextUdid++).padStart(12, '0')}`;
        this.simulators.push({
          udid,
          name: rest[0],
          state: 'Shutdown',
          runtime: rest[2] ?? this.iosRuntimes[0],
          type: rest[1],
          installed: new Set(),
          defaults: [],
        });
        return this.ok(`${udid}\n`);
      }
      case 'shutdown': {
        const s = sim(rest[0]);
        if (s) s.state = 'Shutdown';
        return this.ok();
      }
      case 'erase': {
        const s = sim(rest[0]);
        if (!s) return this.fail('Invalid device');
        if (s.state === 'Booted') return this.fail('Unable to erase contents and settings in current state: Booted');
        s.installed.clear();
        return this.ok();
      }
      case 'boot': {
        const s = sim(rest[0]);
        if (!s) return this.fail('Invalid device');
        s.state = 'Booted';
        return this.ok();
      }
      case 'bootstatus':
        return this.failBootstatus
          ? { code: null, stdout: '', stderr: 'simctl bootstatus timed out', missing: false, timedOut: true }
          : this.ok('Device already booted, nothing to do.\n');
      case 'spawn': {
        const s = sim(rest[0]);
        s?.defaults.push(rest.slice(1).join(' '));
        return this.ok();
      }
      case 'install': {
        const s = sim(rest[0]);
        if (!s) return this.fail('Invalid device');
        if (!existsSync(rest[1])) return this.fail(`No such app ${rest[1]}`);
        s.installed.add('com.example.cups');
        return this.ok();
      }
      case 'uninstall': {
        const s = sim(rest[0]);
        s?.installed.delete(rest[1]);
        return this.ok();
      }
      case 'delete': {
        const at = this.simulators.findIndex((s) => s.udid === rest[0]);
        if (at < 0) return this.fail('Invalid device');
        this.simulators.splice(at, 1);
        return this.ok();
      }
      default:
        return this.fail(`simctl: unknown subcommand ${sub}`);
    }
  }

  private maestro(command: string, args: string[]): ExecResult {
    if (args[0] === '--version') {
      // The cached copy is the pinned version; a Maestro on PATH is whatever the host has.
      const version = command === 'maestro' ? this.maestroOnPath : '2.12.1';
      return version ? this.ok(`${version}\n`) : this.absent('maestro');
    }
    if (args[0] !== '--device') return this.fail('maestro: usage');
    const serial = args[1];
    const phone = this.usb.get(serial);
    if (phone && phone.state !== 'device') return this.fail(`maestro: device ${serial} is ${phone.state}`);
    const device = this.emulators.get(serial) ?? phone;
    if (args[2] === 'hierarchy') {
      const flow = this.lastFlow.get(serial) ?? 'none';
      const tree = this.flows[flow]?.hierarchy;
      return tree === undefined
        ? this.fail('maestro: no hierarchy')
        : this.ok(`Running on ${serial}\n${JSON.stringify(tree)}\n`);
    }
    if (args[2] !== 'test') return this.fail('maestro: usage');
    const flowFile = args[3];
    const name = basename(flowFile).replace(/\.ya?ml$/, '');
    const flow = this.flows[name];
    if (!flow) return this.fail(`maestro: no such flow ${name}`);
    const out = args[args.indexOf('--output') + 1];
    const dir = args[args.indexOf('--test-output-dir') + 1];
    mkdirSync(dirname(out), { recursive: true });
    mkdirSync(dir, { recursive: true });
    if (!flow.skipJunit) {
      writeFileSync(
        out,
        `<?xml version="1.0"?><testsuites><testsuite name="Test Suite" tests="1"><testcase id="${name}" name="${name}" classname="${name}">${flow.result === 'fail' ? '<failure>Assertion is false: "Order placed" is visible</failure>' : ''}</testcase></testsuite></testsuites>`,
      );
    }
    for (let i = 0; i < (flow.screenshots ?? 0); i++) writeFileSync(join(dir, `shot-${i}.png`), 'png');
    if (flow.result === 'fail') writeFileSync(join(dir, 'screenshot-failed.png'), 'png');
    this.lastFlow.set(serial, name);
    if (device) {
      device.crashLog = flow.crashLog ?? '';
      device.systemLog = flow.systemLog ?? '';
    }
    flow.onRun?.(serial);
    const said = flow.output ? `${flow.output(serial)}\n` : '';
    return flow.result === 'pass' ? this.ok(`${said}Flow Passed\n`) : this.fail(`${said}Flow Failed\n`);
  }

  private curl(args: string[]): ExecResult {
    const out = args[args.indexOf('-o') + 1];
    if (!out) return this.fail('curl: no output');
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, FAKE_MAESTRO_ZIP);
    return this.ok();
  }

  private unzip(args: string[]): ExecResult {
    const dir = args[args.indexOf('-d') + 1];
    const launcher = join(dir, 'maestro', 'bin', 'maestro');
    mkdirSync(dirname(launcher), { recursive: true });
    writeFileSync(launcher, '#!/bin/sh\necho 2.12.1\n');
    chmodSync(launcher, 0o755);
    return this.ok();
  }
}

/** The bytes the fake `curl` downloads as maestro.zip, and their sha256 (what a test pins instead of the real one). */
export const FAKE_MAESTRO_ZIP = 'zip';
export const FAKE_MAESTRO_ZIP_SHA256 = createHash('sha256').update(FAKE_MAESTRO_ZIP).digest('hex');

/** A hierarchy node the way `maestro hierarchy` prints it. */
export function node(
  attributes: Record<string, string>,
  children: unknown[] = [],
): { attributes: Record<string, string>; children: unknown[] } {
  return { attributes, children };
}
