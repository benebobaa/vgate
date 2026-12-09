/**
 * The CLI side of mobile services (docs/mobile.md): how `up`, `down`, `gate` and `doctor` reach the device driver in
 * framework/mobile. The executor and the driver options are injectable, so the tests drive the whole path with fake
 * adb, simctl and Maestro and need no device.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ServiceConfig } from '../framework/config.ts';
import { driverFor, readMobileState, type SignalSource } from '../framework/mobile/lifecycle.ts';
import { HARDWARE_SELECT_ENV } from '../framework/mobile/hardware.ts';
import { driverOptions, type DeviceDriver, type DriverOptions } from '../framework/mobile/driver.ts';
import { defaultExecutor, type Executor } from '../framework/mobile/exec.ts';
import { judgeMobile } from '../framework/mobile/facts.ts';
import { listFlows } from '../framework/mobile/flows.ts';
import { mobileCoverage, writeMobileCoverage } from '../framework/mobile/coverage.ts';
import { findMaestro, MAESTRO_VERSION, type MaestroInstall } from '../framework/mobile/maestro.ts';
import { runMobile } from '../framework/mobile/run.ts';
import { MOBILE_PLATFORMS, type MobileFacts, type MobilePlatform } from '../framework/mobile/types.ts';
import { CLI, UsageError } from './output.ts';

/** What the tests replace: the executor, the driver's timing and host, Maestro's location, the environment. */
export interface MobileHooks {
  exec?: Executor;
  driver?: Partial<DriverOptions>;
  /** A Maestro to use instead of looking for the pinned one. */
  maestro?: MaestroInstall;
  env?: NodeJS.ProcessEnv;
  /** Doctor only: where Maestro is cached, and whether /dev/kvm is usable. */
  maestroHome?: string;
  /** The sha256 a Maestro download must have; the pinned release's by default (tests pin their fake's). */
  maestroSha256?: string;
  kvm?: () => boolean;
  /** Where termination signals come from during `up`; the process's by default (tests drive their own). */
  signals?: SignalSource;
}

export interface MobileKit {
  exec: Executor;
  options: DriverOptions;
  driver: (platform: MobilePlatform) => DeviceDriver;
  env: NodeJS.ProcessEnv;
  /** Real devices are selected (`--hardware` or VGATE_MOBILE_HARDWARE=1). */
  hardware: boolean;
  signals?: SignalSource;
}

/**
 * Whether the real devices run: the `--hardware` flag, or `VGATE_MOBILE_HARDWARE=1` (a lab machine sets it once).
 * Unselected, they are recorded as skipped and never make a gate partial: hardware is opt-in.
 */
export function hardwareSelected(env: NodeJS.ProcessEnv, flag = false): boolean {
  if (flag) return true;
  const raw = (env[HARDWARE_SELECT_ENV] ?? '').trim();
  if (raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw new UsageError(`${HARDWARE_SELECT_ENV} is "${raw}": use 1 to run the real devices, or leave it unset`);
}

/** Does the service declare any real device? (`--hardware` with none is a usage error.) */
export const declaresHardware = (svc: ServiceConfig): boolean => (svc.mobile?.android?.hardware?.length ?? 0) > 0;

export function mobileKit(hooks: MobileHooks = {}, hardware = false): MobileKit {
  const exec = hooks.exec ?? defaultExecutor;
  const env = hooks.env ?? process.env;
  const options = driverOptions(exec, { env, ...hooks.driver });
  const drivers = new Map<MobilePlatform, DeviceDriver>();
  return {
    exec,
    options,
    env,
    hardware: hardwareSelected(env, hardware),
    signals: hooks.signals,
    driver: (platform) => {
      let found = drivers.get(platform);
      if (!found) drivers.set(platform, (found = selected(driverFor(platform, options), env)));
      return found;
    },
  };
}

/**
 * `VGATE_MOBILE_PLATFORMS` (comma-separated, e.g. `ios`) runs only those platforms on this machine: a declared platform
 * left out is reported like one this machine cannot run (not run, with the reason), so the verdict is partial, never
 * complete. CI runs each platform in its own job this way (docs/mobile.md).
 */
export function selectedPlatforms(env: NodeJS.ProcessEnv): MobilePlatform[] | undefined {
  const raw = (env.VGATE_MOBILE_PLATFORMS ?? '').trim();
  if (raw === '') return undefined;
  const names = raw.split(',').map((p) => p.trim().toLowerCase());
  const unknown = names.filter((p) => !(MOBILE_PLATFORMS as readonly string[]).includes(p));
  if (unknown.length > 0)
    throw new Error(`VGATE_MOBILE_PLATFORMS names no platform vgate knows: ${unknown.join(', ')} (android, ios)`);
  return names as MobilePlatform[];
}

function selected(driver: DeviceDriver, env: NodeJS.ProcessEnv): DeviceDriver {
  const only = selectedPlatforms(env);
  if (!only || only.includes(driver.platform)) return driver;
  const reason = `not selected on this machine (VGATE_MOBILE_PLATFORMS=${env.VGATE_MOBILE_PLATFORMS})`;
  return new Proxy(driver, {
    get: (target, key, receiver) =>
      key === 'unsupported' ? () => reason : (Reflect.get(target, key, receiver) as unknown),
  });
}

/** Facts the `test` step leaves for the `coverage` step of the same gate (or a later `--steps coverage`). */
export const runFactsPath = (reportsDir: string, service: string): string =>
  join(reportsDir, 'stack', `${service}.mobile-run.json`);

function readRunFacts(reportsDir: string, service: string): MobileFacts | undefined {
  try {
    return JSON.parse(readFileSync(runFactsPath(reportsDir, service), 'utf8')) as MobileFacts;
  } catch {
    return undefined;
  }
}

export interface Preflight {
  /** Why nothing can be verified yet; undefined when the gate can run. */
  problem?: string;
  next: string[];
  maestro?: MaestroInstall;
}

/**
 * Before the `test` step: Maestro of the pinned version is installed, and `vgate up` has brought the devices this
 * machine can run up. Without them nothing was verified: that is "not ready", not a failing verdict.
 */
export async function mobilePreflight(
  svc: ServiceConfig,
  reportsDir: string,
  kit: MobileKit,
  hooks: MobileHooks,
): Promise<Preflight> {
  const mobile = svc.mobile!;
  const maestro = hooks.maestro ?? (await findMaestro(kit.exec, MAESTRO_VERSION, hooks.maestroHome));
  if (!maestro)
    return {
      problem: `Maestro ${MAESTRO_VERSION} is not installed (vgate runs flows with that version only)`,
      next: [`${CLI} doctor --service ${svc.name} --fix`],
    };
  const state = readMobileState(reportsDir, svc.name);
  const missing: string[] = [];
  let missingHardware = false;
  for (const platform of MOBILE_PLATFORMS) {
    const cfg = mobile[platform];
    if (!cfg || kit.driver(platform).unsupported()) continue;
    const known = (name: string) =>
      state?.devices.some((d) => d.platform === platform && d.name === name) ||
      state?.failed.some((d) => d.platform === platform && d.name === name);
    for (const device of cfg.devices) if (!known(device.name)) missing.push(`${platform} ${device.name}`);
    // Real devices are looked for only when selected: otherwise the gate records them as skipped.
    if (kit.hardware)
      for (const device of cfg.hardware ?? [])
        if (!known(device.name)) {
          missing.push(`${platform} ${device.name} (real device)`);
          missingHardware = true;
        }
  }
  if (missing.length > 0)
    return {
      problem: `The devices of ${svc.name} are not up (${missing.join(', ')}): nothing was verified`,
      next: [`${CLI} up --service ${svc.name}${missingHardware ? ' --hardware' : ''}`],
    };
  return { next: [], maestro };
}

export interface MobileStepResult {
  code: number;
  output: string;
  durationMs: number;
  facts?: MobileFacts;
}

/** The `test` step: every flow on every device that ran. Exit 0 when the facts pass the rules. */
export async function mobileTestStep(
  svc: ServiceConfig,
  reportsDir: string,
  kit: MobileKit,
  maestro: MaestroInstall,
  write: (line: string) => void,
): Promise<MobileStepResult> {
  const started = Date.now();
  rmSync(runFactsPath(reportsDir, svc.name), { force: true });
  const lines: string[] = [];
  const log = (line: string) => {
    lines.push(line);
    write(line);
  };
  try {
    const run = await runMobile({
      svc,
      reportsDir,
      state: readMobileState(reportsDir, svc.name),
      exec: kit.exec,
      driver: kit.driver,
      maestro,
      baseUrl: svc.env.baseUrl,
      log,
      hardware: kit.hardware,
    });
    const judged = judgeMobile(run.facts, svc.mobile!);
    for (const device of run.facts.devices.filter((d) => !d.ran))
      log(`NOT RUN ${device.platform} ${device.name}: ${device.reason ?? ''}`);
    for (const note of run.facts.notes ?? []) log(`NOTE ${note}`);
    for (const reason of judged.reasons) log(`FAIL ${reason}`);
    const file = runFactsPath(reportsDir, svc.name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(run.facts, null, 2)}\n`);
    return { code: judged.pass ? 0 : 1, output: lines.join('\n'), durationMs: Date.now() - started, facts: run.facts };
  } catch (error) {
    log(`FAIL ${(error as Error).message}`);
    return { code: 1, output: lines.join('\n'), durationMs: Date.now() - started };
  }
}

/** The `coverage` step: every flow ran on every device that ran, and took a screenshot. */
export function mobileCoverageStep(
  svc: ServiceConfig,
  reportsDir: string,
  facts: MobileFacts | undefined,
  write: (line: string) => void,
  allowDisk = true,
): MobileStepResult {
  const started = Date.now();
  try {
    const found = facts ?? (allowDisk ? readRunFacts(reportsDir, svc.name) : undefined);
    if (!found) {
      const output = allowDisk
        ? 'No mobile run in this gate or before it: run the test step first.'
        : 'No mobile run facts from the test step in this gate.';
      write(output);
      return { code: 1, output, durationMs: Date.now() - started };
    }
    const coverage = mobileCoverage(listFlows(svc.mobile!.flows), found);
    writeMobileCoverage(reportsDir, svc.name, coverage);
    const lines = [
      `Coverage ${svc.name} (mobile): ${coverage.covered}/${coverage.demanded} flow runs ran and took a screenshot`,
      ...coverage.untested.map((u) => `  UNTESTED   ${u}`),
    ];
    for (const line of lines) write(line);
    return {
      code: coverage.untested.length > 0 || coverage.demanded === 0 ? 1 : 0,
      output: lines.join('\n'),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    const output = `FAIL ${(error as Error).message}`;
    write(output);
    return { code: 1, output, durationMs: Date.now() - started };
  }
}
