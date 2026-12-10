/**
 * `vgate doctor` for a mobile service (docs/mobile.md, "Doctor"): Java 17+, the pinned Maestro, the Android SDK and
 * the system images of the declared devices, KVM on Linux, and the iOS simulators of the declared device types and
 * runtimes. `--fix` installs Maestro into the cache and the missing Android system images; nothing else.
 */
import { accessSync, constants, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { ServiceConfig } from '../framework/config.ts';
import { androidHome, cmdlineToolsBin, imageArch, systemImage, systemImageDir } from '../framework/mobile/android.ts';
import { driverOptions } from '../framework/mobile/driver.ts';
import { firstLine, outputOf, type Executor } from '../framework/mobile/exec.ts';
import { AndroidHardwareDriver, hardwarePins } from '../framework/mobile/hardware.ts';
import { listFlows } from '../framework/mobile/flows.ts';
import { runtimeId } from '../framework/mobile/ios.ts';
import { findMaestro, installMaestro, MAESTRO_VERSION, maestroOnPathVersion } from '../framework/mobile/maestro.ts';
import type { MobilePlatform } from '../framework/mobile/types.ts';
import type { Check } from './doctor.ts';
import { atLeast, parseVersion } from './doctor.ts';
import { selectedPlatforms } from './mobile.ts';
import { CLI } from './output.ts';

export interface MobileDoctorContext {
  exec: Executor;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  /** Where Maestro is cached; `~/.cache/vgate/maestro/<version>`'s parent by default. */
  maestroHome?: string;
  /** The sha256 the Maestro download must have; the pinned release's by default (tests pin their fake's). */
  maestroSha256?: string;
  /** Is /dev/kvm usable? Replaced by the tests. */
  kvm?: () => boolean;
  /** `--hardware`: also check the real devices (attached, matched to the entries, leased by nobody). */
  hardware?: boolean;
  /** Where the locks on real devices live, and whether a process is alive: the tests use their own. */
  lockDir?: string;
  alive?: (pid: number) => boolean;
}

const MIN_JAVA = [17, 0, 0];

function kvmWritable(): boolean {
  try {
    accessSync('/dev/kvm', constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function javaCheck(id: string, ctx: MobileDoctorContext): Promise<Check> {
  const run = await ctx.exec.run('java', ['-version'], { timeoutMs: 15_000 });
  const fix =
    ctx.platform === 'darwin'
      ? 'brew install --cask temurin@17'
      : "sudo apt-get install -y openjdk-17-jre-headless   # or your distribution's JDK 17+";
  if (run.missing || run.code === null)
    return { id, status: 'fail', detail: 'Java is not installed (Maestro needs 17 or newer)', fix };
  const line = firstLine(outputOf(run));
  const found = parseVersion(line.replace(/^.*?version\s+"?/i, ''));
  if (!found || !atLeast(found, MIN_JAVA))
    return { id, status: 'fail', detail: `found ${line || 'unknown'}, Maestro needs Java >= 17`, fix };
  return { id, status: 'ok', detail: line };
}

export async function maestroCheck(id: string, ctx: MobileDoctorContext): Promise<Check> {
  const found = await findMaestro(ctx.exec, MAESTRO_VERSION, ctx.maestroHome);
  if (found)
    return {
      id,
      status: 'ok',
      detail: `Maestro ${found.version} (${found.source === 'cache' ? found.path : 'on PATH'})`,
    };
  const other = await maestroOnPathVersion(ctx.exec);
  return {
    id,
    status: 'fail',
    detail:
      other.version === undefined
        ? `Maestro ${MAESTRO_VERSION} is not installed`
        : `Maestro ${other.version} is on PATH, but vgate runs flows with ${MAESTRO_VERSION} only`,
    fix: `${CLI} doctor --fix`,
    autofix: true,
  };
}

function unselectedReason(platform: MobilePlatform, env: NodeJS.ProcessEnv): string | undefined {
  const only = selectedPlatforms(env);
  if (!only || only.includes(platform)) return undefined;
  return `not selected on this machine (VGATE_MOBILE_PLATFORMS=${env.VGATE_MOBILE_PLATFORMS})`;
}

export function androidChecks(svc: ServiceConfig, ctx: MobileDoctorContext, id: (what: string) => string): Check[] {
  const android = svc.mobile?.android;
  if (!android) return [];
  const unselected = unselectedReason('android', ctx.env);
  if (unselected) return [{ id: id('android'), status: 'skipped', detail: unselected }];
  if (ctx.platform !== 'linux' && ctx.platform !== 'darwin')
    return [
      {
        id: id('android-sdk'),
        status: 'fail',
        detail: `Android emulators run on Linux or macOS, not ${ctx.platform}`,
        fix: 'Run the gate on Linux (with KVM) or macOS',
      },
    ];
  const checks: Check[] = [];
  const home = androidHome(ctx.env);
  const missing: string[] = [];
  let sdkOk = false;
  // A service of real devices only needs adb: no emulator, no AVD tools, no KVM.
  const emulators = android.devices.length > 0;
  if (!home) missing.push('ANDROID_HOME is not set');
  else {
    if (!existsSync(join(home, 'platform-tools', 'adb'))) missing.push('platform-tools (adb)');
    if (emulators) {
      if (!existsSync(join(home, 'emulator', 'emulator'))) missing.push('emulator');
      const bin = cmdlineToolsBin(home);
      if (!bin) missing.push('cmdline-tools (avdmanager)');
      else if (!existsSync(join(bin, 'sdkmanager'))) missing.push('cmdline-tools (sdkmanager)');
    }
    sdkOk = missing.length === 0;
  }
  // With the command-line tools there, the rest (platform-tools, emulator) is sdkmanager's to install: --fix does it.
  const packagesOnly =
    home !== undefined &&
    cmdlineToolsBin(home) !== undefined &&
    missing.every((m) => m === 'platform-tools (adb)' || m === 'emulator');
  checks.push(
    sdkOk
      ? { id: id('android-sdk'), status: 'ok', detail: `ANDROID_HOME ${home}` }
      : {
          id: id('android-sdk'),
          status: 'fail',
          detail: `the Android SDK is incomplete: ${missing.join(', ')}`,
          fix: 'Install the Android command-line tools (https://developer.android.com/studio#command-line-tools-only), then: sdkmanager "platform-tools" "emulator", and export ANDROID_HOME',
          ...(packagesOnly ? { autofix: true } : {}),
        },
  );
  if (sdkOk && home) {
    const absent = [...new Set(android.devices.map((d) => d.api))]
      .filter((api) => !existsSync(systemImageDir(home, api, ctx.arch)))
      .map((api) => systemImage(api, ctx.arch));
    checks.push(
      absent.length === 0
        ? { id: id('android-images'), status: 'ok', detail: `system images present (${imageArch(ctx.arch)})` }
        : {
            id: id('android-images'),
            status: 'fail',
            detail: `missing system image${absent.length === 1 ? '' : 's'}: ${absent.join(', ')}`,
            fix: `${CLI} doctor --fix`,
            autofix: true,
          },
    );
  }
  if (ctx.platform === 'linux' && emulators) {
    const writable = (ctx.kvm ?? kvmWritable)();
    checks.push(
      writable
        ? { id: id('kvm'), status: 'ok', detail: '/dev/kvm is writable' }
        : {
            id: id('kvm'),
            status: 'fail',
            detail: '/dev/kvm is missing or not writable: an emulator without KVM is far too slow',
            fix: 'Enable virtualization, then: sudo usermod -aG kvm $USER (in CI: the KVM udev rule of the android emulator runner)',
          },
    );
  }
  return checks;
}

/**
 * `vgate doctor --hardware`: the real devices attached to this machine, what each reports, and which hardware entry
 * of the service each would serve (nothing is locked or changed). An `unauthorized` phone says how to fix it.
 */
export async function hardwareChecks(
  svc: ServiceConfig,
  ctx: MobileDoctorContext,
  id: (what: string) => string,
): Promise<Check[]> {
  const mobile = svc.mobile;
  const entries = mobile?.android?.hardware ?? [];
  if (!mobile || entries.length === 0) return [];
  const unselected = unselectedReason('android', ctx.env);
  if (unselected) return [{ id: id('hardware'), status: 'skipped', detail: unselected }];
  const home = androidHome(ctx.env);
  if (!home || !existsSync(join(home, 'platform-tools', 'adb')))
    return [
      {
        id: id('hardware'),
        status: 'fail',
        detail: 'adb is not available, so no real device can be listed',
        fix: 'Install the Android SDK platform-tools and export ANDROID_HOME',
      },
    ];
  const options = driverOptions(ctx.exec, {
    env: ctx.env,
    platform: ctx.platform,
    arch: ctx.arch,
    ...(ctx.lockDir ? { lockDir: ctx.lockDir } : {}),
    ...(ctx.alive ? { alive: ctx.alive } : {}),
  });
  let survey;
  try {
    const pins = hardwarePins(ctx.env, entries);
    survey = await new AndroidHardwareDriver(options).survey(
      entries,
      { service: svc.name, locale: mobile.locale, timezone: mobile.timezone },
      pins,
    );
  } catch (error) {
    return [
      {
        id: id('hardware'),
        status: 'fail',
        detail: (error as Error).message,
        fix: 'Check that adb works (adb devices -l) and the VGATE_ANDROID_HARDWARE pins',
      },
    ];
  }
  const checks: Check[] = [];
  for (const d of survey.devices) {
    const what = d.props
      ? `${d.props.model} (${d.props.manufacturer}), Android ${d.props.release} (API ${d.props.sdk}), state ${d.state}`
      : `state ${d.state}`;
    if (d.state !== 'device')
      checks.push({
        id: id(`device:${d.hash}`),
        status: 'fail',
        detail: `device ${d.hash}: ${what}`,
        fix: d.problem ?? 'Check the cable and USB debugging',
      });
    else if (!d.props)
      checks.push({
        id: id(`device:${d.hash}`),
        status: 'fail',
        detail: `device ${d.hash}: ${what}, but it does not answer: ${d.problem ?? ''}`,
        fix: 'Unplug and replug the phone, or run adb kill-server',
      });
    else
      checks.push({
        id: id(`device:${d.hash}`),
        status: 'ok',
        detail: `device ${d.hash}: ${what}; ${
          d.heldBy
            ? `in use by ${d.heldBy}`
            : d.serves
              ? `would serve ${d.serves}`
              : 'serves no hardware entry of this service'
        }`,
      });
  }
  for (const entry of survey.entries) {
    const want = entries.find((e) => e.name === entry.name)!;
    checks.push(
      entry.serves
        ? {
            id: id(`hardware:${entry.name}`),
            status: 'ok',
            detail: `${entry.name}: device ${entry.serves} would serve it`,
          }
        : {
            id: id(`hardware:${entry.name}`),
            status: 'fail',
            detail: `${entry.name}: no attached device serves it${entry.why.length > 0 ? ` (${entry.why.join('; ')})` : ''}`,
            fix: entry.held
              ? `A matching device is in use: ${entry.held}`
              : `Attach an Android phone with model ${want.match.model}${want.match.manufacturer ? ` (${want.match.manufacturer})` : ''}${want.match.minOs ? ` on Android ${want.match.minOs} or newer` : ''}, enable USB debugging and accept the prompt on the phone`,
          },
    );
  }
  return checks;
}

interface SimctlList {
  devicetypes?: Array<{ name?: string; identifier?: string }>;
  runtimes?: Array<{ name?: string; identifier?: string; isAvailable?: boolean; platform?: string }>;
}

async function simctlList(ctx: MobileDoctorContext, what: 'devicetypes' | 'runtimes'): Promise<SimctlList | undefined> {
  const run = await ctx.exec.run('xcrun', ['simctl', 'list', what, '-j'], { timeoutMs: 60_000 });
  if (run.code !== 0) return undefined;
  try {
    return JSON.parse(run.stdout) as SimctlList;
  } catch {
    return undefined;
  }
}

export async function iosChecks(
  svc: ServiceConfig,
  ctx: MobileDoctorContext,
  id: (what: string) => string,
): Promise<Check[]> {
  const ios = svc.mobile?.ios;
  if (!ios) return [];
  const unselected = unselectedReason('ios', ctx.env);
  if (unselected) return [{ id: id('ios'), status: 'skipped', detail: unselected }];
  if (ctx.platform !== 'darwin')
    return [
      {
        id: id('ios'),
        status: 'skipped',
        detail: 'iOS simulators run on macOS only: the gate records ios as not run (a partial verdict)',
      },
    ];
  const types = await simctlList(ctx, 'devicetypes');
  const runtimes = await simctlList(ctx, 'runtimes');
  if (!types || !runtimes)
    return [
      {
        id: id('ios'),
        status: 'fail',
        detail: '`xcrun simctl` does not answer: Xcode and its command-line tools are not usable',
        fix: 'Install Xcode, then: sudo xcode-select -s /Applications/Xcode.app && sudo xcodebuild -runFirstLaunch',
      },
    ];
  const problems: string[] = [];
  for (const device of ios.devices) {
    if (!(types.devicetypes ?? []).some((t) => t.name === device.type || t.identifier === device.type))
      problems.push(`${device.name}: no device type "${device.type}"`);
    const iosRuntimes = (runtimes.runtimes ?? []).filter(
      (r) => r.isAvailable !== false && /iOS/i.test(`${r.platform ?? ''}${r.identifier ?? ''}`),
    );
    if (device.runtime) {
      if (!iosRuntimes.some((r) => r.identifier === runtimeId(device.runtime!)))
        problems.push(`${device.name}: no runtime ${device.runtime}`);
    } else if (iosRuntimes.length === 0) problems.push(`${device.name}: no iOS runtime is installed`);
  }
  return [
    problems.length === 0
      ? { id: id('ios'), status: 'ok', detail: `simulators: ${ios.devices.map((d) => d.type).join(', ')}` }
      : {
          id: id('ios'),
          status: 'fail',
          detail: problems.join('; '),
          fix: 'Install the missing runtime: xcodebuild -downloadPlatform iOS (or Xcode > Settings > Platforms)',
        },
  ];
}

export function flowsCheck(svc: ServiceConfig, id: string): Check {
  const dir = relative(svc.dir, svc.mobile!.flows) || '.';
  try {
    const flows = listFlows(svc.mobile!.flows);
    if (flows.length > 0)
      return { id, status: 'ok', detail: `${flows.length} flow${flows.length === 1 ? '' : 's'} in ${dir}/` };
    return {
      id,
      status: 'fail',
      detail: `no Maestro flow (*.yaml) in ${dir}/`,
      fix: `Add flows to ${dir}/ of ${svc.name}`,
    };
  } catch (error) {
    return { id, status: 'fail', detail: (error as Error).message, fix: `Rename the flow file in ${dir}/` };
  }
}

/** The checks a mobile service adds to `vgate doctor`. */
export async function mobileChecks(svc: ServiceConfig, ctx: MobileDoctorContext): Promise<Check[]> {
  const id = (what: string) => `service:${svc.name}:${what}`;
  try {
    selectedPlatforms(ctx.env);
  } catch (error) {
    return [
      {
        id: id('platforms'),
        status: 'fail',
        detail: (error as Error).message,
        fix: 'Set VGATE_MOBILE_PLATFORMS to android, ios, or both (or unset it)',
      },
    ];
  }
  return [
    flowsCheck(svc, id('flows')),
    await javaCheck(id('java'), ctx),
    await maestroCheck(id('maestro'), ctx),
    ...androidChecks(svc, ctx, id),
    ...(ctx.hardware ? await hardwareChecks(svc, ctx, id) : []),
    ...(await iosChecks(svc, ctx, id)),
  ];
}

/** `--fix`: Maestro into the cache. */
export async function fixMaestro(ctx: MobileDoctorContext, log: (line: string) => void): Promise<boolean> {
  log(`Installing Maestro ${MAESTRO_VERSION} into the vgate cache`);
  const result = await installMaestro(ctx.exec, MAESTRO_VERSION, ctx.maestroHome, ctx.maestroSha256);
  if (!result.ok) log(result.error ?? 'Maestro install failed');
  else if (result.unverified) log('The Maestro download was not checked against a hash (the pin has none yet)');
  return result.ok;
}

/** The SDK packages a device needs that are missing: `platform-tools` (adb) and `emulator`. */
export function missingSdkPackages(home: string): string[] {
  return [
    ...(existsSync(join(home, 'platform-tools', 'adb')) ? [] : ['platform-tools']),
    ...(existsSync(join(home, 'emulator', 'emulator')) ? [] : ['emulator']),
  ];
}

/** `--fix`: the SDK packages (platform-tools, emulator) and the system images of every declared Android device. */
export async function fixAndroidImages(
  services: ServiceConfig[],
  ctx: MobileDoctorContext,
  log: (line: string) => void,
): Promise<boolean> {
  if (unselectedReason('android', ctx.env)) return true;
  const home = androidHome(ctx.env);
  const bin = home ? cmdlineToolsBin(home) : undefined;
  if (!home || !bin) return false;
  const sdkmanager = join(bin, 'sdkmanager');
  const images = [
    ...new Set(
      services.flatMap((svc) =>
        (svc.mobile?.android?.devices ?? [])
          .filter((d) => !existsSync(systemImageDir(home, d.api, ctx.arch)))
          .map((d) => systemImage(d.api, ctx.arch)),
      ),
    ),
  ];
  const packages = [...missingSdkPackages(home), ...images];
  if (packages.length === 0) return true;
  // Licences first: sdkmanager asks for each one, and no one is there to answer.
  const env = { ANDROID_HOME: home };
  await ctx.exec.run(sdkmanager, ['--licenses'], { input: 'y\n'.repeat(100), timeoutMs: 300_000, env });
  for (const image of packages) {
    log(`sdkmanager "${image}"`);
    const run = await ctx.exec.run(sdkmanager, [image], { input: 'y\n'.repeat(20), timeoutMs: 1_800_000, env });
    if (run.code !== 0) {
      log(`sdkmanager could not install ${image}: ${firstLine(outputOf(run))}`);
      return false;
    }
  }
  return true;
}
