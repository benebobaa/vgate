/**
 * The `test` step of a mobile service (docs/mobile.md, "vgate gate"): every Maestro flow on every device that ran, one
 * flow per Maestro call, then what each flow left behind (screenshots, crashes, ANRs, accessibility of its last
 * screen). Writes the JUnit reports, the screenshots' directories and `reports/mobile/findings.jsonl`, and returns the
 * verdict's `mobile` facts.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseAllDocuments } from 'yaml';
import { parseTestcases } from '../../cli/junit.ts';
import type { ServiceConfig } from '../config.ts';
import { hardwareOf, type DeviceDriver } from './driver.ts';
import type { Executor } from './exec.ts';
import { a11yFindings, crashFindings, parseHierarchy } from './findings.ts';
import { listFlows, type Flow } from './flows.ts';
import { buildFacts } from './facts.ts';
import { maskSerial } from './hardware.ts';
import type { MobileState, StateDevice } from './lifecycle.ts';
import { runFlow, viewHierarchy, type MaestroInstall } from './maestro.ts';
import type { FlowResult, MobileConfig, MobileFacts, MobileFinding, MobilePlatform } from './types.ts';
import { HARDWARE_NOT_SELECTED, MOBILE_PLATFORMS } from './types.ts';

export interface RunOptions {
  svc: ServiceConfig;
  reportsDir: string;
  /** What `vgate up` recorded; absent when it never ran. */
  state: MobileState | undefined;
  exec: Executor;
  driver: (platform: MobilePlatform) => DeviceDriver;
  maestro: MaestroInstall;
  /** The API the app talks to (service.yaml's environment), before any rewrite for the emulator. */
  baseUrl: string;
  log: (line: string) => void;
  flowTimeoutMs?: number;
  /** Real devices are selected (`--hardware`): the entries of `mobile.android.hardware` run; otherwise they are skipped. */
  hardware?: boolean;
}

export interface RunResult {
  facts: MobileFacts;
  findings: MobileFinding[];
  /** The JUnit reports this run wrote, absolute. */
  junit: string[];
}

export const junitName = (platform: string, device: string, flow: string): string =>
  `maestro-${platform}__${device}__${flow}.xml`;

/** Reads the `appId` from a Maestro flow's YAML header document (the document before `---`). */
export function flowHeaderAppId(file: string): { appId?: string; error?: string } {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    return { error: `could not read flow file: ${(error as Error).message}` };
  }
  const docs = parseAllDocuments(text);
  if (docs.length === 0) return { error: 'flow file is empty' };
  const first = docs[0];
  if (first.errors.length > 0) return { error: `invalid YAML in flow header: ${first.errors[0].message}` };
  const header = first.toJS() as unknown;
  if (!header || typeof header !== 'object' || Array.isArray(header))
    return { error: 'flow has no YAML header with appId' };
  const appId = (header as Record<string, unknown>).appId;
  if (typeof appId !== 'string' || appId.trim() === '') return { error: 'flow header is missing appId' };
  return { appId: appId.trim() };
}

/** An Android emulator reaches the host at 10.0.2.2: `localhost` is the emulator itself. */
export function appBaseUrl(platform: MobilePlatform, baseUrl: string): string {
  if (platform !== 'android') return baseUrl;
  try {
    const url = new URL(baseUrl);
    if (['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(url.hostname)) {
      url.hostname = '10.0.2.2';
      return url.toString().replace(/\/$/, baseUrl.endsWith('/') ? '/' : '');
    }
  } catch {
    // not a URL: leave it
  }
  return baseUrl;
}

const IMAGE = /\.(png|jpe?g)$/i;

/** Screenshots under a flow's output directory, Maestro's `takeScreenshot` images and its failure screenshot alike. */
export function countScreenshots(dir: string): number {
  if (!existsSync(dir)) return 0;
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countScreenshots(join(dir, entry.name));
    else if (entry.isFile() && IMAGE.test(entry.name)) count++;
  }
  return count;
}

/** Maestro's JUnit report for one flow: how it ended. */
export function flowResult(code: number | null, junitFile: string): FlowResult {
  let cases: ReturnType<typeof parseTestcases>;
  try {
    cases = parseTestcases(readFileSync(junitFile, 'utf8'));
  } catch {
    return 'error';
  }
  if (cases.some((c) => c.result === 'fail')) return 'fail';
  // Exit 0 with a report of passing cases; anything else (a crash of Maestro itself, a timeout) is not a verdict.
  return code === 0 && cases.length > 0 && cases.every((c) => c.result === 'pass') ? 'pass' : 'error';
}

/** Declared devices and whether each ran: from what `vgate up` recorded and what this machine can run. */
export function deviceFacts(
  mobile: MobileConfig,
  state: MobileState | undefined,
  driver: (platform: MobilePlatform) => DeviceDriver,
  hardware = false,
  /** Real devices `up` recorded that could not be found again now: `<platform> <name>` -> why. */
  unresolved: ReadonlyMap<string, string> = new Map(),
): { facts: MobileFacts['devices']; ran: StateDevice[] } {
  const facts: MobileFacts['devices'] = [];
  const ran: StateDevice[] = [];
  for (const platform of MOBILE_PLATFORMS) {
    const cfg = mobile[platform];
    if (!cfg) continue;
    const unsupported = driver(platform).unsupported();
    const declared: Array<{ name: string; hardware: boolean }> = [
      ...cfg.devices.map((d) => ({ name: d.name, hardware: false })),
      ...(cfg.hardware ?? []).map((d) => ({ name: d.name, hardware: true })),
    ];
    for (const entry of declared) {
      const up = state?.devices.find((d) => d.platform === platform && d.name === entry.name);
      const failed = state?.failed.find((d) => d.platform === platform && d.name === entry.name);
      const tag = entry.hardware ? { hardware: true as const } : {};
      if (unsupported)
        facts.push({
          platform,
          name: entry.name,
          model: '',
          os: '',
          ran: false,
          skipped: true,
          reason: unsupported,
          ...tag,
        });
      else if (entry.hardware && !hardware)
        // Hardware is opt-in: not selected is skipped, and does not make the gate partial.
        facts.push({
          platform,
          name: entry.name,
          model: '',
          os: '',
          ran: false,
          skipped: true,
          reason: HARDWARE_NOT_SELECTED,
          ...tag,
        });
      else if (!up || failed || unresolved.has(`${platform} ${entry.name}`))
        facts.push({
          platform,
          name: entry.name,
          model: up?.model ?? '',
          os: up?.os ?? '',
          ran: false,
          reason:
            failed?.reason ??
            unresolved.get(`${platform} ${entry.name}`) ??
            `not brought up: run vgate up${entry.hardware ? ' --hardware' : ''}`,
          ...tag,
        });
      else {
        facts.push({
          platform,
          name: entry.name,
          model: up.model,
          os: up.os,
          ran: true,
          ...tag,
          ...(entry.hardware
            ? {
                manufacturer: up.manufacturer,
                build: up.build,
                serial: up.serial,
                api: up.api,
              }
            : {}),
        });
        ran.push(up);
      }
    }
  }
  return { facts, ran };
}

/**
 * The state's real devices with their serials found again among the attached devices (the state holds only hashes).
 * A phone that cannot be found is not run: the reason goes with the device's facts.
 */
async function resolveHardware(
  state: MobileState | undefined,
  driver: (platform: MobilePlatform) => DeviceDriver,
): Promise<{ state: MobileState | undefined; unresolved: Map<string, string> }> {
  const unresolved = new Map<string, string>();
  if (!state) return { state, unresolved };
  const devices: StateDevice[] = [];
  for (const device of state.devices) {
    if (!device.hardware) {
      devices.push(device);
      continue;
    }
    const hw = hardwareOf(driver(device.platform));
    const found = hw ? await hw.resolveHardware(device) : { problem: 'this machine cannot drive real devices' };
    if ('problem' in found) unresolved.set(`${device.platform} ${device.name}`, found.problem);
    devices.push('id' in found ? { ...device, id: found.id } : device);
  }
  return { state: { ...state, devices }, unresolved };
}

export async function runMobile(o: RunOptions): Promise<RunResult> {
  const mobile = o.svc.mobile as MobileConfig;
  const { reportsDir, log } = o;
  const flows: Flow[] = listFlows(mobile.flows);
  const hardware = o.hardware === true;
  const found = hardware ? await resolveHardware(o.state, o.driver) : { state: o.state, unresolved: new Map() };
  const { facts: deviceList, ran } = deviceFacts(mobile, found.state, o.driver, hardware, found.unresolved);

  // This run's evidence only: an earlier run's reports must not stand in for it.
  rmSync(join(reportsDir, 'mobile'), { recursive: true, force: true });
  rmSync(join(reportsDir, 'test-results', 'mobile'), { recursive: true, force: true });
  mkdirSync(join(reportsDir, 'junit'), { recursive: true });
  mkdirSync(join(reportsDir, 'mobile'), { recursive: true });
  for (const file of readdirSync(join(reportsDir, 'junit')))
    if (/^maestro-.*\.xml$/.test(file)) rmSync(join(reportsDir, 'junit', file), { force: true });

  const findings: MobileFinding[] = [];
  const flowFacts: MobileFacts['flows'] = [];
  const junit: string[] = [];
  const notes: string[] = [];
  if (flows.length === 0) log(`no flow found in ${relative(o.svc.dir, mobile.flows) || '.'}`);

  for (const device of ran) {
    const driver = o.driver(device.platform);
    const cfg = mobile[device.platform]!;
    const appBase = appBaseUrl(device.platform, o.baseUrl);
    const rules = { labels: mobile.a11y.labels, touchTargets: mobile.a11y.touchTargets };
    // A real device's serial never reaches a log, a note or a reason: only its hash does.
    const real = device.hardware === true;
    const say = (line: string) => log(real ? maskSerial(line, device.id) : line);
    const note = (line: string) => notes.push(real ? maskSerial(line, device.id) : line);
    /** Why a real device can no longer be driven (it went offline): every flow from then on is an error. */
    let lost: string | undefined;
    const checkReachable = async () => {
      if (!real || lost !== undefined || !driver.unreachable) return;
      try {
        lost = await driver.unreachable(device);
      } catch (error) {
        lost = `could not be checked: ${(error as Error).message}`;
      }
      if (lost !== undefined) note(`${device.platform} ${device.name}: ${lost}`);
    };
    for (const flow of flows) {
      const ctx = { platform: device.platform, device: device.name, flow: flow.name };
      const junitFile = join(reportsDir, 'junit', junitName(device.platform, device.name, flow.name));
      const outputDir = join(reportsDir, 'test-results', 'mobile', `${device.platform}-${device.name}`, flow.name);
      mkdirSync(outputDir, { recursive: true });
      const label = `${device.platform} ${device.name} ${flow.name}`;
      const errored = (why: string) => {
        flowFacts.push({
          platform: device.platform,
          device: device.name,
          flow: flow.name,
          result: 'error',
          screenshots: 0,
        });
        say(`${label}: error (${why})`);
      };

      // A real phone can be unplugged at any time: a flow is never run on, or counted for, a device that is gone.
      await checkReachable();
      if (lost !== undefined) {
        errored(lost);
        continue;
      }

      const header = flowHeaderAppId(flow.file);
      if (header.error || (header.appId !== cfg.appId && header.appId !== '${VGATE_APP_ID}')) {
        const why =
          header.error ??
          `flow appId "${header.appId}" does not match platform appId "${cfg.appId}" (or "\${VGATE_APP_ID}")`;
        note(`${label}: ${why}`);
        flowFacts.push({
          platform: device.platform,
          device: device.name,
          flow: flow.name,
          result: 'error',
          screenshots: 0,
        });
        say(`${label}: error (${why})`);
        continue;
      }

      // A real device starts every flow with the app stopped and its data cleared: it is not an emulator wiped by `up`.
      if (real && driver.prepareFlow) {
        try {
          await driver.prepareFlow(device, cfg.appId);
        } catch (error) {
          note(`${label}: ${(error as Error).message.split('\n')[0].slice(0, 300)}`);
          errored('the app could not be reset on the device, so the flow was not run');
          continue;
        }
      }

      let collectionFailed = false;
      const collect = async <T>(what: string, run: () => Promise<T>): Promise<T | undefined> => {
        try {
          return await run();
        } catch (error) {
          collectionFailed = true;
          note(`${label}: ${what} could not be read: ${(error as Error).message.split('\n')[0].slice(0, 200)}`);
          return undefined;
        }
      };

      await collect('the device log', () => driver.clearLogs(device));
      rmSync(junitFile, { force: true });
      const started = Date.now();
      const ran1 = await runFlow(o.exec, o.maestro, {
        device: device.id,
        flow: flow.file,
        junit: junitFile,
        outputDir,
        vars: { VGATE_BASE_URL: appBase, VGATE_APP_ID: cfg.appId },
        timeoutMs: o.flowTimeoutMs,
        cwd: o.svc.dir,
      });
      junit.push(junitFile);
      let result = flowResult(ran1.code, junitFile);

      const report = await collect('the crash log', () => driver.crashes(device, cfg.appId, cfg.app, started));
      if (report) findings.push(...crashFindings(ctx, report));

      if (rules.labels || rules.touchTargets) {
        const view = await viewHierarchy(o.exec, o.maestro, device.id);
        const tree = view.code === 0 ? parseHierarchy(view.stdout) : undefined;
        if (!tree) {
          collectionFailed = true;
          note(`${label}: no view hierarchy, accessibility of its last screen was not checked`);
        } else {
          const touch = rules.touchTargets
            ? await collect('the touch target size', () => driver.minTouchTarget(device))
            : { minSize: 0, perUnit: 1, unit: device.platform === 'android' ? ('dp' as const) : ('pt' as const) };
          if (touch) {
            const checked = a11yFindings(ctx, tree, {
              rules,
              minSize: touch.minSize,
              perUnit: touch.perUnit,
              unit: touch.unit,
            });
            findings.push(...checked.findings);
            if (checked.capped) note(`${label}: more accessibility findings than are listed (the first 50 per rule)`);
          } else if (rules.labels) {
            const checked = a11yFindings(ctx, tree, {
              rules: { labels: true, touchTargets: false },
              minSize: 0,
              perUnit: 1,
              unit: device.platform === 'android' ? 'dp' : 'pt',
            });
            findings.push(...checked.findings);
            if (checked.capped) note(`${label}: more accessibility findings than are listed (the first 50 per rule)`);
          }
        }
      }

      if (collectionFailed) result = 'error';
      await checkReachable();
      if (lost !== undefined) result = 'error';

      const screenshots = countScreenshots(outputDir);
      flowFacts.push({ platform: device.platform, device: device.name, flow: flow.name, result, screenshots });
      say(`${label}: ${result} (${screenshots} screenshot${screenshots === 1 ? '' : 's'})`);
      if (result !== 'pass') {
        const tail = `${ran1.stdout}\n${ran1.stderr}`
          .split('\n')
          .map((l) => l.trimEnd())
          .filter(Boolean)
          .slice(-12);
        for (const line of tail) say(`    ${line}`);
        if (ran1.timedOut) say('    (maestro timed out and was stopped)');
      }
    }
    if (lost !== undefined) {
      // The device ran some flows and then went away: it did not run, whatever the earlier flows said.
      const fact = deviceList.find((d) => d.platform === device.platform && d.name === device.name);
      if (fact) {
        fact.ran = false;
        fact.reason = maskSerial(lost, device.id);
      }
    }
  }

  writeFileSync(
    join(reportsDir, 'mobile', 'findings.jsonl'),
    findings.map((f) => JSON.stringify(f)).join('\n') + (findings.length > 0 ? '\n' : ''),
  );
  return { facts: buildFacts(deviceList, flowFacts, findings, notes), findings, junit };
}
