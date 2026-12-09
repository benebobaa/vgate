/**
 * Real Android devices (docs/mobile.md, "Real devices (M8)"), proved against a fake adb that behaves like the real
 * one (framework/mobile/fake-world.ts). No phone is needed. What these tests cannot say is how a real phone answers:
 * the doc lists what is not proven on hardware.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  FakeWorld,
  FAKE_MAESTRO_ZIP_SHA256,
  node,
  type FakeFlow,
  type FakeUsbDevice,
} from '../framework/mobile/fake-world.ts';
import { lockPath, serialHash, type DeviceLock } from '../framework/mobile/hardware.ts';
import { readMobileState, type SignalSource } from '../framework/mobile/lifecycle.ts';
import { mobileConfigRule } from './guard.ts';
import { readProject } from '../framework/project.ts';
import { treeState } from './commit.ts';
import { decide, type Decision } from './decide.ts';
import { doctor } from './doctor.ts';
import { gate, gateComplete, STEPS, type Verdict } from './gate.ts';
import type { MobileHooks } from './mobile.ts';
import { EXIT, UsageError } from './output.ts';
import { currentRuntime } from './runtime.ts';
import { stack } from './stack.ts';

const dirs: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-hardware-cli-'));
  dirs.push(dir);
  return dir;
};
const savedHome = process.env.VGATE_HOME;
before(() => {
  process.env.VGATE_HOME = temp();
});
after(() => {
  if (savedHome === undefined) delete process.env.VGATE_HOME;
  else process.env.VGATE_HOME = savedHome;
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const SER_A = 'RZ8N90ABCDE';
const SER_B = 'RZ8N91FGHIJ';
const SER_C = 'RZ8N92KLMNO';
const hash = serialHash;

const screen = (...children: unknown[]) => node({ bounds: '[0,0][1080,2400]' }, children);
const goodScreen = screen(node({ clickable: 'true', text: 'Order', bounds: '[100,100][300,300]' }));
const flowOk = (over: Partial<FakeFlow> = {}): FakeFlow => ({
  result: 'pass',
  screenshots: 2,
  hierarchy: goodScreen,
  ...over,
});

interface Options {
  /** Declare the emulator too (default true). */
  emulator?: boolean;
  /** The `hardware:` entries as YAML list items, indented four spaces under `hardware:`. */
  hardware?: string;
  /** Extra lines under `mobile:`. */
  extra?: string;
  /** Extra process environment. */
  env?: NodeJS.ProcessEnv;
  /** Build the APK on `vgate up` instead of having it. */
  build?: boolean;
  /** A directory shared with another scenario, for the locks. */
  lockDir?: string;
  /** No `hardware:` at all. */
  noHardware?: boolean;
  /** The service's time zone (default Asia/Jakarta). */
  timezone?: string;
}

const DEFAULT_HARDWARE = `      - name: galaxy-a15
        match: { model: SM-A155F, manufacturer: samsung, minOs: 14 }`;

interface Scenario {
  root: string;
  service: string;
  world: FakeWorld;
  hooks: MobileHooks;
  lockDir: string;
  reports: string;
  signals: { handlers: Array<(signal: NodeJS.Signals) => Promise<void>> };
}

function scenario(options: Options = {}): Scenario {
  const root = temp();
  writeFileSync(join(root, 'vgate.yaml'), 'servicesDir: services\n');
  const service = 'cups';
  const dir = join(root, 'services', service);
  mkdirSync(join(dir, 'flows'), { recursive: true });
  for (const flow of ['login', 'order'])
    writeFileSync(join(dir, 'flows', `${flow}.yaml`), 'appId: com.example.cups\n---\n- launchApp\n');
  mkdirSync(join(dir, 'app'), { recursive: true });
  if (!options.build) writeFileSync(join(dir, 'app', 'app-debug.apk'), 'apk');
  const devices = options.emulator === false ? '' : `\n    devices:\n      - { name: pixel-34, api: 34 }`;
  const hardware = options.noHardware ? '' : `\n    hardware:\n${options.hardware ?? DEFAULT_HARDWARE}`;
  writeFileSync(
    join(dir, 'service.yaml'),
    `name: ${service}
mobile:
  locale: id_ID
  timezone: ${options.timezone ?? 'Asia/Jakarta'}
  android:
    appId: com.example.cups
    app: app/app-debug.apk${options.build ? '\n    build: mkdir -p app && echo apk > app/app-debug.apk' : ''}${devices}${hardware}
${options.extra ?? ''}
environments:
  local:
    baseUrl: http://localhost:8090
    users: {}
`,
  );
  const sdk = join(root, 'sdk');
  for (const file of [
    'platform-tools/adb',
    'emulator/emulator',
    'cmdline-tools/latest/bin/avdmanager',
    'cmdline-tools/latest/bin/sdkmanager',
  ]) {
    mkdirSync(join(sdk, file, '..'), { recursive: true });
    writeFileSync(join(sdk, file), '');
  }
  mkdirSync(join(sdk, 'system-images', 'android-34', 'google_apis', 'x86_64'), { recursive: true });
  const world = new FakeWorld();
  world.androidHome = sdk;
  world.flows = { login: flowOk(), order: flowOk() };
  let clock = Date.now();
  const lockDir = options.lockDir ?? join(root, 'locks');
  const signals = { handlers: [] as Array<(signal: NodeJS.Signals) => Promise<void>> };
  const source: SignalSource = {
    on(handler) {
      signals.handlers.push(handler);
      return () => void signals.handlers.splice(signals.handlers.indexOf(handler), 1);
    },
  };
  const hooks: MobileHooks = {
    exec: world.exec,
    env: { ANDROID_HOME: sdk, ANDROID_AVD_HOME: join(root, 'avd'), ...options.env },
    driver: {
      platform: 'linux',
      arch: 'x64',
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
      pollMs: 1,
      bootTimeoutMs: 20,
      alive: world.alive,
      kill: world.kill,
      lockDir,
      pid: 4242,
    },
    maestro: { path: 'maestro', source: 'path', version: '2.12.1' },
    maestroHome: join(root, 'maestro-cache'),
    maestroSha256: FAKE_MAESTRO_ZIP_SHA256,
    kvm: () => true,
    signals: source,
  };
  return { root, service, world, hooks, lockDir, reports: join(root, 'reports'), signals };
}

const stackAction = (s: Scenario, action: 'up' | 'down' | 'status', hardware = false) =>
  stack(readProject(s.root), currentRuntime(), {
    service: s.service,
    env: 'local',
    action,
    yes: false,
    live: false,
    mobile: s.hooks,
    hardware,
  });

const gateRun = (s: Scenario, hardware = false, steps: string[] = ['test', 'coverage']) =>
  gate(readProject(s.root), currentRuntime(), {
    service: s.service,
    env: 'local',
    steps,
    live: false,
    mobile: s.hooks,
    hardware,
  });

const verdictOf = (result: { data?: unknown }) => result.data as Verdict;
const deviceFact = (v: Verdict, name: string) => v.mobile!.devices.find((d) => d.name === name)!;
const phone = (s: Scenario, serial: string, over: Parameters<FakeWorld['addUsbDevice']>[1] = {}): FakeUsbDevice =>
  s.world.addUsbDevice(serial, over);

/** Every file under a directory, with its text. */
function filesUnder(dir: string): Array<{ file: string; text: string }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(file);
    return statSync(file).size > 1_000_000 ? [] : [{ file, text: readFileSync(file, 'utf8') }];
  });
}

const ORIGINAL = ['1.0', '1.0', '1.0', '0'];
const KEYS = [
  'window_animation_scale',
  'transition_animation_scale',
  'animator_duration_scale',
  'stay_on_while_plugged_in',
];
const settingsOf = (p: FakeUsbDevice) => KEYS.map((key) => p.settings.get(key) ?? 'null');

describe('hardware: selection', () => {
  it('leaves the real devices alone unless they are selected, and a PR gate without them stays complete', async () => {
    const s = scenario();
    const p = phone(s, SER_A);
    const up = await stackAction(s, 'up');
    assert.equal(up.ok, true, up.summary);
    assert.match((up.data as { notes: string[] }).notes.join('\n'), /real devices not selected: galaxy-a15/);
    assert.deepEqual(
      readMobileState(s.reports, s.service)?.devices.map((d) => d.name),
      ['pixel-34'],
    );
    assert.deepEqual(settingsOf(p), ORIGINAL, 'the phone was not touched');
    assert.equal(p.shellLog.length, 0, 'not even read');
    assert.equal(existsSync(s.lockDir), false, 'and not locked');

    const result = await gateRun(s);
    const verdict = verdictOf(result);
    assert.equal(verdict.verdict, 'pass', result.summary);
    const skipped = deviceFact(verdict, 'galaxy-a15');
    assert.deepEqual(
      { ran: skipped.ran, skipped: skipped.skipped, reason: skipped.reason, hardware: skipped.hardware },
      { ran: false, skipped: true, reason: 'hardware not selected', hardware: true },
    );
    assert.equal(gateComplete(STEPS, true, verdict.mobile), true);
    assert.match(result.summary, /1 real device not selected/);
    assert.doesNotMatch(result.summary, /not run/);
    // Not a single flow on the phone.
    assert.equal(
      verdict.mobile!.flows.every((f) => f.device === 'pixel-34'),
      true,
    );
  });

  it('VGATE_MOBILE_HARDWARE=1 selects them like --hardware, and refuses a value it does not know', async () => {
    const s = scenario({ env: { VGATE_MOBILE_HARDWARE: '1' } });
    phone(s, SER_A);
    const up = await stackAction(s, 'up');
    assert.equal(up.ok, true, up.summary);
    assert.deepEqual(
      readMobileState(s.reports, s.service)?.devices.map((d) => d.name),
      ['pixel-34', 'galaxy-a15'],
    );
    const bad = scenario({ env: { VGATE_MOBILE_HARDWARE: 'yes' } });
    await assert.rejects(
      stackAction(bad, 'up'),
      (e: Error) => e instanceof UsageError && /VGATE_MOBILE_HARDWARE is "yes"/.test(e.message),
    );
  });

  it('is a usage error to ask for hardware where none is declared', async () => {
    const s = scenario({ noHardware: true });
    await assert.rejects(
      stackAction(s, 'up', true),
      (e: Error) => e instanceof UsageError && /declares no real device/.test(e.message),
    );
    await assert.rejects(stackAction(s, 'down', true), UsageError);
    await assert.rejects(
      gateRun(s, true),
      (e: Error) => e instanceof UsageError && /declares no real device/.test(e.message),
    );
    await assert.rejects(
      doctor(readProject(s.root), currentRuntime(), { env: 'local', fix: false, hardware: true, mobile: s.hooks }),
      UsageError,
    );
    // The environment switch is a lab machine's default for every service: for one without hardware it is a no-op.
    const env = scenario({ noHardware: true, env: { VGATE_MOBILE_HARDWARE: '1' } });
    assert.equal((await stackAction(env, 'up')).ok, true);
  });

  it('with hardware selected, a phone that is not up is not ready, and says to run up --hardware', async () => {
    const s = scenario();
    phone(s, SER_A);
    await stackAction(s, 'up');
    const result = await gateRun(s, true);
    assert.equal(result.exitCode, EXIT.notReady);
    assert.match(result.summary, /not up \(android galaxy-a15 \(real device\)\): nothing was verified/);
    assert.deepEqual(result.next, ['vgate up --service cups --hardware']);
  });
});

describe('hardware: up, gate and down on a phone', () => {
  it('brings the phone up clean, runs every flow on it and on the emulator, and gives it back', async () => {
    const s = scenario();
    const p = phone(s, SER_A);
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, true, up.summary);

    // Recorded first, then changed: the animations are off, the screen stays on, the app is on the phone.
    assert.deepEqual(settingsOf(p), ['0', '0', '0', '7']);
    assert.equal(p.installed.has('com.example.cups'), true);
    // Android 14 sets the language per app and leaves the system locale and the time zone alone.
    assert.equal(p.appLocales.get('com.example.cups'), 'id-ID');
    assert.equal(p.props['persist.sys.locale'], 'id-ID');
    assert.equal(p.props['persist.sys.timezone'], 'Asia/Jakarta');
    assert.equal(
      p.shellLog.some((l) => /setprop/.test(l)),
      false,
    );

    // The lease: a lock file named after the hash of the serial, holding pid, time, service and the state it belongs to.
    const lock = JSON.parse(readFileSync(lockPath(s.lockDir, SER_A), 'utf8')) as DeviceLock;
    assert.equal(lock.service, 'cups');
    assert.equal(lock.pid, 4242);
    assert.equal(lock.state, join(s.reports, 'stack', 'cups.mobile.json'));

    const state = readMobileState(s.reports, s.service)!;
    const real = state.devices.find((d) => d.name === 'galaxy-a15')!;
    assert.equal(real.hardware, true);
    assert.equal(real.id, `hw:${hash(SER_A)}`, 'the state holds the hash, never the serial');
    assert.equal(real.created, false);
    assert.deepEqual(real.restore?.settings, {
      window_animation_scale: '1.0',
      transition_animation_scale: '1.0',
      animator_duration_scale: '1.0',
      stay_on_while_plugged_in: '0',
    });

    const result = await gateRun(s, true);
    const verdict = verdictOf(result);
    assert.equal(verdict.verdict, 'pass', `${result.summary}\n${(result.text ?? []).join('\n')}`);
    const fact = deviceFact(verdict, 'galaxy-a15');
    assert.deepEqual(fact, {
      platform: 'android',
      name: 'galaxy-a15',
      model: 'SM-A155F',
      os: '14',
      ran: true,
      hardware: true,
      manufacturer: 'samsung',
      build: 'samsung/a15nsxx/a15:14/UP1A.231005.007/A155FXXU3AXA1:user/release-keys',
      serial: hash(SER_A),
      api: 34,
    });
    assert.deepEqual(verdict.mobile!.flows.map((f) => `${f.device}:${f.flow}:${f.result}`).sort(), [
      'galaxy-a15:login:pass',
      'galaxy-a15:order:pass',
      'pixel-34:login:pass',
      'pixel-34:order:pass',
    ]);
    assert.equal(gateComplete(STEPS, true, verdict.mobile), true);
    // Maestro drove the phone by its serial: the one place it is used.
    assert.equal(
      s.world.calls.some((c) => c.startsWith(`maestro --device ${SER_A} test`)),
      true,
    );

    const down = await stackAction(s, 'down');
    assert.equal(down.ok, true, down.summary);
    assert.match(down.summary, /real devices given back, settings restored, locks released \(android galaxy-a15/);
    assert.deepEqual(settingsOf(p), ORIGINAL);
    assert.equal(p.installed.has('com.example.cups'), false, 'the app is uninstalled');
    assert.equal(p.appLocales.size, 0, 'the per-app locale is reset');
    assert.equal(existsSync(lockPath(s.lockDir, SER_A)), false, 'the lock is released');
    assert.equal(readMobileState(s.reports, s.service), undefined);
    assert.deepEqual(s.world.destructive, []);
  });

  it('restores a setting that was never set by deleting it, and the others to their value', async () => {
    const s = scenario({ emulator: false });
    const p = phone(s, SER_A);
    p.settings.delete('stay_on_while_plugged_in');
    p.settings.set('animator_duration_scale', '0.5');
    await stackAction(s, 'up', true);
    assert.deepEqual(settingsOf(p), ['0', '0', '0', '7']);
    await stackAction(s, 'down');
    assert.equal(p.settings.has('stay_on_while_plugged_in'), false);
    assert.equal(p.settings.get('animator_duration_scale'), '0.5');
    assert.ok(p.shellLog.includes('settings delete global stay_on_while_plugged_in'));
  });

  it('down gives the phone back whether or not --hardware is passed: the state says what up did', async () => {
    const s = scenario();
    const p = phone(s, SER_A);
    await stackAction(s, 'up', true);
    const down = await stackAction(s, 'down', false);
    assert.equal(down.ok, true, down.summary);
    assert.deepEqual(settingsOf(p), ORIGINAL);
    assert.equal(existsSync(lockPath(s.lockDir, SER_A)), false);
  });

  it('restores the settings when a flow failed and the gate failed', async () => {
    const s = scenario();
    const p = phone(s, SER_A);
    s.world.flows.order = flowOk({ result: 'fail' });
    await stackAction(s, 'up', true);
    const result = await gateRun(s, true);
    assert.equal(verdictOf(result).verdict, 'fail');
    assert.equal(gateComplete(STEPS, true, verdictOf(result).mobile), true, 'complete, and failed');
    await stackAction(s, 'down');
    assert.deepEqual(settingsOf(p), ORIGINAL);
    assert.equal(existsSync(lockPath(s.lockDir, SER_A)), false);
  });

  it('clears the app before every flow: force-stop, then pm clear, then the flow', async () => {
    const s = scenario({ emulator: false });
    const p = phone(s, SER_A);
    await stackAction(s, 'up', true);
    await gateRun(s, true);
    const log = p.shellLog.filter((l) => /force-stop|pm clear/.test(l));
    assert.deepEqual(log, [
      'am force-stop com.example.cups',
      'pm clear com.example.cups',
      'am force-stop com.example.cups',
      'pm clear com.example.cups',
    ]);
    // `adb logcat -c` as for an emulator.
    assert.ok(s.world.calls.some((c) => c.includes(`-s ${SER_A} logcat -b all -c`)));
  });

  it('a pm clear that fails makes the flow an error that never ran, never a pass', async () => {
    const s = scenario({ emulator: false });
    const p = phone(s, SER_A);
    await stackAction(s, 'up', true);
    p.failPmClear = true;
    const result = await gateRun(s, true);
    const verdict = verdictOf(result);
    assert.equal(verdict.verdict, 'fail');
    assert.deepEqual(
      verdict.mobile!.flows.map((f) => f.result),
      ['error', 'error'],
    );
    assert.equal(
      s.world.calls.some((c) => c.startsWith('maestro --device') && c.includes(' test ')),
      false,
      'maestro did not run',
    );
    assert.match((verdict.mobile!.notes ?? []).join('\n'), /pm clear com\.example\.cups on galaxy-a15 failed: Failed/);
  });

  it('takes crashes, ANRs and screenshots from a phone as from an emulator', async () => {
    const s = scenario({ emulator: false });
    const p = phone(s, SER_A);
    s.world.flows.login = flowOk({
      crashLog:
        '11-30 10:00:00.123  1234  1234 E AndroidRuntime: FATAL EXCEPTION: main\n11-30 10:00:00.123  1234  1234 E AndroidRuntime: Process: com.example.cups, PID: 1234\n11-30 10:00:00.123  1234  1234 E AndroidRuntime: java.lang.IllegalStateException: boom\n',
    });
    await stackAction(s, 'up', true);
    const result = await gateRun(s, true);
    const verdict = verdictOf(result);
    assert.equal(verdict.verdict, 'fail');
    assert.equal(verdict.mobile!.crashes, 1);
    assert.equal(verdict.mobile!.findings[0].device, 'galaxy-a15');
    assert.equal(
      verdict.mobile!.flows.every((f) => f.screenshots === 2),
      true,
    );
    void p;
  });
});

describe('hardware: finding the phone', () => {
  it('records an entry no phone serves as not run, and the gate is neither passed nor complete', async () => {
    const s = scenario();
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, false);
    assert.match(up.summary, /no real Android device is attached/);
    const result = await gateRun(s, true);
    const verdict = verdictOf(result);
    const fact = deviceFact(verdict, 'galaxy-a15');
    assert.equal(fact.ran, false);
    assert.equal(fact.skipped, undefined, 'selected, so not skipped');
    assert.match(fact.reason ?? '', /no real Android device is attached/);
    assert.equal(verdict.verdict, 'fail');
    assert.equal(gateComplete(STEPS, true, verdict.mobile), false);
    assert.match((result.text ?? []).join('\n'), /NOT RUN {2}android galaxy-a15/);
  });

  it('matches on model, manufacturer and minOs, and says why each other phone was not taken', async () => {
    const s = scenario({ emulator: false });
    phone(s, 'AAAAAAAA01', { props: { 'ro.product.model': 'Pixel 7' } });
    phone(s, 'AAAAAAAA02', { props: { 'ro.build.version.release': '13', 'ro.build.version.sdk': '33' } });
    phone(s, 'AAAAAAAA03', { props: { 'ro.product.manufacturer': 'xiaomi' } });
    const none = await stackAction(s, 'up', true);
    assert.equal(none.ok, false);
    const reason = readMobileState(s.reports, s.service)?.failed[0]?.reason ?? '';
    assert.match(reason, new RegExp(`device ${hash('AAAAAAAA01')} \\(Pixel 7\\): its model is Pixel 7`));
    assert.match(
      reason,
      new RegExp(`device ${hash('AAAAAAAA02')} \\(SM-A155F\\): it runs Android 13, galaxy-a15 wants 14 or newer`),
    );
    assert.match(reason, new RegExp(`device ${hash('AAAAAAAA03')} \\(SM-A155F\\): its manufacturer is xiaomi`));

    // A manufacturer written in another case still matches; the first match in serial order is taken.
    phone(s, 'AAAAAAAA05', { props: { 'ro.product.manufacturer': 'SAMSUNG' } });
    phone(s, 'AAAAAAAA04');
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, true, up.summary);
    assert.equal(readMobileState(s.reports, s.service)?.devices[0].serial, hash('AAAAAAAA04'));
  });

  it('never gives one phone to two entries, and gives each entry its own', async () => {
    const hardware = `      - { name: tab-one, match: { model: SM-A155F } }\n      - { name: tab-two, match: { model: SM-A155F } }`;
    const one = scenario({ emulator: false, hardware });
    phone(one, SER_A);
    const up1 = await stackAction(one, 'up', true);
    assert.equal(up1.ok, false);
    const state1 = readMobileState(one.reports, one.service)!;
    assert.deepEqual(
      state1.devices.map((d) => d.name),
      ['tab-one'],
    );
    assert.equal(state1.failed[0].name, 'tab-two');
    assert.match(state1.failed[0].reason, new RegExp(`device ${hash(SER_A)} serves another hardware entry`));

    const two = scenario({ emulator: false, hardware });
    phone(two, SER_B);
    phone(two, SER_A);
    const up2 = await stackAction(two, 'up', true);
    assert.equal(up2.ok, true, up2.summary);
    const state2 = readMobileState(two.reports, two.service)!;
    assert.deepEqual(
      state2.devices.map((d) => [d.name, d.serial]),
      [
        ['tab-one', hash(SER_A)],
        ['tab-two', hash(SER_B)],
      ],
    );
  });

  it('VGATE_ANDROID_HARDWARE pins an entry to a serial, which must still match it', async () => {
    const pinned = (serial: string) =>
      scenario({ emulator: false, env: { VGATE_ANDROID_HARDWARE: `galaxy-a15=${serial}` } });
    const s = pinned(SER_B);
    phone(s, SER_A);
    phone(s, SER_B);
    assert.equal((await stackAction(s, 'up', true)).ok, true);
    assert.equal(
      readMobileState(s.reports, s.service)?.devices[0].serial,
      hash(SER_B),
      'not the first in serial order',
    );

    const wrong = pinned(SER_B);
    phone(wrong, SER_A);
    phone(wrong, SER_B, { props: { 'ro.product.model': 'Pixel 7' } });
    const up = await stackAction(wrong, 'up', true);
    assert.equal(up.ok, false);
    assert.match(up.summary, new RegExp(`device ${hash(SER_B)} \\(Pixel 7\\): its model is Pixel 7`));
    assert.equal(
      readMobileState(wrong.reports, wrong.service)?.devices.length,
      0,
      'it did not fall back to the other phone',
    );

    const gone = pinned(SER_C);
    phone(gone, SER_A);
    assert.match(
      (await stackAction(gone, 'up', true)).summary,
      new RegExp(`pins galaxy-a15 to device ${hash(SER_C)}, which adb does not list`),
    );

    const emulator = pinned('emulator-5554');
    await assert.doesNotReject(stackAction(emulator, 'up', true));
    assert.match((await stackAction(emulator, 'up', true)).summary, /pinned to an emulator/);
  });

  it('names an unauthorized or offline phone by hash, with the fix, and does not take it', async () => {
    const s = scenario({ emulator: false });
    phone(s, SER_A, { state: 'unauthorized' });
    phone(s, SER_B, { state: 'offline' });
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, false);
    const reason = readMobileState(s.reports, s.service)?.failed[0]?.reason ?? '';
    assert.match(
      reason,
      new RegExp(`device ${hash(SER_A)} is unauthorized: accept the USB debugging prompt on the phone`),
    );
    assert.match(reason, new RegExp(`device ${hash(SER_B)} is offline: unplug and replug the cable`));
    assert.equal(existsSync(s.lockDir), false);
  });
});

describe('hardware: the lock', () => {
  it('a phone another service holds is not available: the next matching phone is used, or the entry does not run', async () => {
    const lockDir = join(temp(), 'shared-locks');
    const first = scenario({ emulator: false, lockDir });
    phone(first, SER_A);
    assert.equal((await stackAction(first, 'up', true)).ok, true);

    // Another checkout, the same lab machine and the same phones.
    const second = scenario({ emulator: false, lockDir });
    phone(second, SER_A);
    const blocked = await stackAction(second, 'up', true);
    assert.equal(blocked.ok, false);
    assert.match(blocked.summary, new RegExp(`device ${hash(SER_A)} \\(SM-A155F\\) is in use by service cups since`));
    assert.match(blocked.summary, /its lease is listed in \S+cups\.mobile\.json/);
    assert.match(blocked.summary, /`vgate down --hardware --service cups` run in that project/);
    assert.match(blocked.summary, /or delete that state file once nobody uses it/);
    assert.equal(readMobileState(second.reports, second.service)?.devices.length, 0);

    // With a second matching phone, it takes that one.
    phone(second, SER_B);
    const next = await stackAction(second, 'up', true);
    assert.equal(next.ok, true, next.summary);
    assert.equal(readMobileState(second.reports, second.service)?.devices[0].serial, hash(SER_B));

    // The first one is still the first one's: its settings and its lock are untouched by the second.
    assert.equal(existsSync(lockPath(lockDir, SER_A)), true);
    assert.equal((await stackAction(first, 'down')).ok, true);
    assert.equal(existsSync(lockPath(lockDir, SER_A)), false);
    assert.equal(existsSync(lockPath(lockDir, SER_B)), true);
  });

  it('a lock held by a live process is waited for or refused, never broken', async () => {
    const s = scenario({ emulator: false });
    const p = phone(s, SER_A);
    mkdirSync(s.lockDir, { recursive: true });
    const held: DeviceLock = { pid: 7001, startedAt: '2026-12-09T09:00:00.000Z', service: 'orders', lease: 'theirs' };
    writeFileSync(lockPath(s.lockDir, SER_A), JSON.stringify(held));
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, false);
    assert.match(
      up.summary,
      /is in use by service orders \(pid 7001, since 2026-12-09T09:00:00.000Z; its gate is still running\)/,
    );
    assert.deepEqual(JSON.parse(readFileSync(lockPath(s.lockDir, SER_A), 'utf8')), held, 'the lock is as it was');
    assert.deepEqual(settingsOf(p), ORIGINAL, 'and so is the phone');
  });

  it('a stale lock (its process is gone) is taken over, and the takeover is in the notes', async () => {
    const s = scenario({ emulator: false });
    phone(s, SER_A);
    mkdirSync(s.lockDir, { recursive: true });
    writeFileSync(
      lockPath(s.lockDir, SER_A),
      JSON.stringify({ pid: 7002, startedAt: '2026-12-08T09:00:00.000Z', service: 'orders', lease: 'old' }),
    );
    s.world.markDead(7002);
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, true, up.summary);
    assert.match(
      (up.data as { notes: string[] }).notes.join('\n'),
      new RegExp(
        `device ${hash(SER_A)}: took over a stale lock \\(held by service orders, pid 7002, since 2026-12-08T09:00:00.000Z; its process is gone\\)`,
      ),
    );
    assert.equal((JSON.parse(readFileSync(lockPath(s.lockDir, SER_A), 'utf8')) as DeviceLock).service, 'cups');
  });

  it('a failed up gives the phone back: settings restored, lock released, nothing left in the state', async () => {
    const s = scenario({ emulator: false });
    const p = phone(s, SER_A);
    s.world.failInstallOn.add(SER_A);
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, false);
    assert.match(up.summary, /adb install .* on galaxy-a15 failed/);
    assert.deepEqual(settingsOf(p), ORIGINAL, 'what was changed is put back');
    assert.equal(existsSync(lockPath(s.lockDir, SER_A)), false);
    const state = readMobileState(s.reports, s.service)!;
    assert.deepEqual(state.devices, []);
    assert.equal(state.failed[0].name, 'galaxy-a15');
    // A later gate sees it did not run, with the reason.
    const verdict = verdictOf(await gateRun(s, true));
    assert.equal(deviceFact(verdict, 'galaxy-a15').ran, false);
    assert.equal(verdict.verdict, 'fail');
  });

  it('a phone whose settings the vendor refuses is given back too', async () => {
    const s = scenario({ emulator: false });
    const p = phone(s, SER_A, { failSettingsPut: true });
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, false);
    assert.match(up.summary, /settings put global window_animation_scale was refused/);
    assert.equal(existsSync(lockPath(s.lockDir, SER_A)), false);
    assert.deepEqual(settingsOf(p), ORIGINAL);
  });

  it('an error thrown out of up gives the phone back before it propagates', async () => {
    const s = scenario({ emulator: false, build: true });
    const p = phone(s, SER_A);
    const real = s.world.exec;
    // The build command is the one step whose failure is not caught inside up: make the machine itself throw.
    s.hooks.exec = {
      run: (command, args, options) =>
        command === 'bash' ? Promise.reject(new Error('the machine fell over')) : real.run(command, args, options),
      start: (command, args, options) => real.start(command, args, options),
    };
    await assert.rejects(stackAction(s, 'up', true), /the machine fell over/);
    assert.deepEqual(settingsOf(p), ORIGINAL);
    assert.equal(existsSync(lockPath(s.lockDir, SER_A)), false);
    assert.deepEqual(readMobileState(s.reports, s.service)?.devices ?? [], []);
  });

  it('SIGINT and SIGTERM during up give the phone back, and a finished up has no handler left', async () => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      const s = scenario({ emulator: false });
      const p = phone(s, SER_A);
      const real = s.world.exec;
      // The install never returns: the process is "in the middle of up" when the signal arrives.
      s.hooks.exec = {
        run: (command, args, options) =>
          args.includes('install') && args.includes('-r') ? new Promise(() => {}) : real.run(command, args, options),
        start: (command, args, options) => real.start(command, args, options),
      };
      void stackAction(s, 'up', true);
      for (let i = 0; i < 200 && !p.shellLog.some((l) => l === 'input keyevent KEYCODE_WAKEUP'); i++)
        await new Promise((done) => setImmediate(done));
      for (let i = 0; i < 200 && !s.world.calls.some((c) => c.includes(' install -r ')); i++)
        await new Promise((done) => setImmediate(done));
      assert.deepEqual(settingsOf(p), ['0', '0', '0', '7'], 'the phone was changed');
      assert.equal(existsSync(lockPath(s.lockDir, SER_A)), true);
      assert.equal(s.signals.handlers.length, 1);
      await s.signals.handlers[0](signal);
      assert.deepEqual(settingsOf(p), ORIGINAL, `${signal}: settings restored`);
      assert.equal(existsSync(lockPath(s.lockDir, SER_A)), false, `${signal}: lock released`);
      assert.deepEqual(readMobileState(s.reports, s.service)?.devices ?? [], []);
    }
    const done = scenario({ emulator: false });
    phone(done, SER_A);
    await stackAction(done, 'up', true);
    assert.equal(done.signals.handlers.length, 0, 'no handler outlives up');
    // After a successful up the lease stays: the process is gone, the phone is still leased.
    assert.equal(existsSync(lockPath(done.lockDir, SER_A)), true);
  });

  it('a phone that is gone at down keeps its lease and its record, and a later down puts everything back', async () => {
    const s = scenario({ emulator: false });
    const p = phone(s, SER_A);
    await stackAction(s, 'up', true);
    p.state = 'offline';
    const down = await stackAction(s, 'down');
    assert.equal(down.ok, false);
    assert.equal(down.exitCode, EXIT.notReady);
    assert.match(down.summary, new RegExp(`device ${hash(SER_A)} is offline`));
    assert.match(down.summary, /its lock is kept/);
    assert.equal(existsSync(lockPath(s.lockDir, SER_A)), true);
    assert.equal(readMobileState(s.reports, s.service)?.devices.length, 1);
    assert.doesNotMatch(JSON.stringify(down), new RegExp(SER_A));

    p.state = 'device';
    const again = await stackAction(s, 'down');
    assert.equal(again.ok, true, again.summary);
    assert.deepEqual(settingsOf(p), ORIGINAL);
    assert.equal(existsSync(lockPath(s.lockDir, SER_A)), false);
  });

  it('a second up replaces the first: the phone goes back and is taken again, not locked against itself', async () => {
    const s = scenario({ emulator: false });
    const p = phone(s, SER_A);
    await stackAction(s, 'up', true);
    const second = await stackAction(s, 'up', true);
    assert.equal(second.ok, true, second.summary);
    assert.deepEqual(settingsOf(p), ['0', '0', '0', '7']);
    await stackAction(s, 'down');
    assert.deepEqual(settingsOf(p), ORIGINAL, 'the settings before the first up, not the ones the first up set');
  });
});

describe('hardware: a gate that was killed after it changed the phone', () => {
  /** The owner's own settings: none of them what vgate sets, one never set at all. */
  const OWNER = { window_animation_scale: '1.5', transition_animation_scale: '0.5', animator_duration_scale: '2.0' };
  const ownersPhone = (s: Scenario, over: Parameters<FakeWorld['addUsbDevice']>[1] = {}) => {
    const p = phone(s, SER_A, over);
    for (const [key, value] of Object.entries(OWNER)) p.settings.set(key, value);
    p.settings.delete('stay_on_while_plugged_in');
    return p;
  };
  const ownerValues = (p: FakeUsbDevice) =>
    [...Object.keys(OWNER), 'stay_on_while_plugged_in'].map((k) => p.settings.get(k) ?? 'null');
  const OWNER_VALUES = ['1.5', '0.5', '2.0', 'null'];
  const lockOf = (s: Scenario) => JSON.parse(readFileSync(lockPath(s.lockDir, SER_A), 'utf8')) as DeviceLock;
  const stateFile = (s: Scenario) => join(s.reports, 'stack', 'cups.mobile.json');
  /** SIGKILL or a power cut after `up` finished: no down, the process is gone, and the state file no longer lists the phone. */
  const kill = (s: Scenario) => {
    s.world.markDead(4242);
    rmSync(stateFile(s));
  };

  it('writes the original settings into the lock before the first change on the phone', async () => {
    const s = scenario({ emulator: false });
    const p = ownersPhone(s);
    const real = s.world.exec;
    let seen: DeviceLock | undefined;
    s.hooks.exec = {
      run: (command, args, options) => {
        if (args.join(' ').includes('settings put global') && !seen) seen = lockOf(s);
        return real.run(command, args, options);
      },
      start: (command, args, options) => real.start(command, args, options),
    };
    assert.equal((await stackAction(s, 'up', true)).ok, true);
    assert.deepEqual(seen?.restore, {
      settings: {
        window_animation_scale: '1.5',
        transition_animation_scale: '0.5',
        animator_duration_scale: '2.0',
        stay_on_while_plugged_in: null,
      },
      appLocale: 'id-ID',
    });
    assert.deepEqual(
      seen?.restore?.settings,
      lockOf(s).restore?.settings,
      'and it is still there once the lease is written',
    );
    assert.ok(lockOf(s).state, 'the lease');
    // down puts the owner's values back and the record goes with the lock.
    assert.equal((await stackAction(s, 'down')).ok, true);
    assert.deepEqual(ownerValues(p), OWNER_VALUES);
    assert.equal(existsSync(lockPath(s.lockDir, SER_A)), false);
  });

  it("after a kill, the next up puts the first run's originals back, never vgate's own values", async () => {
    const s = scenario({ emulator: false });
    const p = ownersPhone(s);
    await stackAction(s, 'up', true);
    assert.deepEqual(settingsOf(p), ['0', '0', '0', '7'], "vgate's values are on the phone");
    kill(s); // no down

    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, true, up.summary);
    assert.match(
      (up.data as { notes: string[] }).notes.join('\n'),
      /took over a stale lock .*put back the settings it had changed/,
    );
    // The record was never read off the phone: the originals are still the owner's.
    assert.deepEqual(readMobileState(s.reports, s.service)?.devices[0].restore?.settings, {
      window_animation_scale: '1.5',
      transition_animation_scale: '0.5',
      animator_duration_scale: '2.0',
      stay_on_while_plugged_in: null,
    });
    assert.deepEqual(lockOf(s).restore?.settings, readMobileState(s.reports, s.service)?.devices[0].restore?.settings);
    assert.equal((await stackAction(s, 'down')).ok, true);
    assert.deepEqual(ownerValues(p), OWNER_VALUES);
    assert.equal(existsSync(lockPath(s.lockDir, SER_A)), false);
  });

  it('a kill in the middle of up (before the lease) is the same: the lock is stale, its record is used', async () => {
    const s = scenario({ emulator: false });
    const p = ownersPhone(s);
    const real = s.world.exec;
    s.hooks.exec = {
      run: (command, args, options) =>
        args.includes('install') && args.includes('-r') ? new Promise(() => {}) : real.run(command, args, options),
      start: (command, args, options) => real.start(command, args, options),
    };
    void stackAction(s, 'up', true); // never returns: SIGKILL
    for (let i = 0; i < 400 && !s.world.calls.some((c) => c.includes(' install -r ')); i++)
      await new Promise((done) => setImmediate(done));
    assert.deepEqual(settingsOf(p), ['0', '0', '0', '7']);
    assert.equal(lockOf(s).state, undefined, 'no lease yet');
    s.world.markDead(4242);

    s.hooks.exec = real;
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, true, up.summary);
    assert.equal((await stackAction(s, 'down')).ok, true);
    assert.deepEqual(ownerValues(p), OWNER_VALUES);
  });

  it("a chain of two kills in a row still gives back the first run's originals", async () => {
    const s = scenario({ emulator: false });
    const p = ownersPhone(s);
    await stackAction(s, 'up', true);
    kill(s);
    assert.equal((await stackAction(s, 'up', true)).ok, true);
    assert.deepEqual(settingsOf(p), ['0', '0', '0', '7'], 'the second run changed it again');
    kill(s);
    const third = await stackAction(s, 'up', true);
    assert.equal(third.ok, true, third.summary);
    assert.equal(readMobileState(s.reports, s.service)?.devices[0].restore?.settings.window_animation_scale, '1.5');
    assert.equal((await stackAction(s, 'down')).ok, true);
    assert.deepEqual(ownerValues(p), OWNER_VALUES);
  });

  it('when the old settings cannot be put back, the device is refused, the lock keeps the record, and a later up recovers', async () => {
    const s = scenario({ emulator: false });
    const p = ownersPhone(s);
    await stackAction(s, 'up', true);
    kill(s);
    p.failSettingsPut = true;
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, false);
    assert.match(up.summary, /was killed after it changed this phone, and its settings could not be put back/);
    assert.match(up.summary, /its lock is kept with the original settings/);
    assert.equal(lockOf(s).restore?.settings.window_animation_scale, '1.5', "the only copy of the owner's settings");
    assert.doesNotMatch(up.summary, new RegExp(SER_A));

    // The failed process ends; the phone answers again.
    s.world.markDead(4242);
    p.failSettingsPut = false;
    assert.equal((await stackAction(s, 'up', true)).ok, true);
    assert.equal((await stackAction(s, 'down')).ok, true);
    assert.deepEqual(ownerValues(p), OWNER_VALUES);
  });

  it('a lock that cannot be read refuses the device with the file and what to do, and is left alone', async () => {
    for (const text of [
      '',
      '{"pid": 1',
      JSON.stringify({ pid: 1, service: 'x', lease: 'l', restore: { settings: { a: 7 } } }),
    ]) {
      const s = scenario({ emulator: false });
      const p = ownersPhone(s);
      mkdirSync(s.lockDir, { recursive: true });
      writeFileSync(lockPath(s.lockDir, SER_A), text);
      const old = new Date(Date.now() - 7 * 86_400_000);
      utimesSync(lockPath(s.lockDir, SER_A), old, old);
      const up = await stackAction(s, 'up', true);
      assert.equal(up.ok, false, text);
      assert.match(up.summary, /a lock file that cannot be read \(.*android-[0-9a-f]{12}\.lock\)/);
      assert.match(
        up.summary,
        /does not guess; check the animation scales and the stay-awake setting on the phone, then delete the file/,
      );
      assert.equal(readFileSync(lockPath(s.lockDir, SER_A), 'utf8'), text);
      assert.deepEqual(ownerValues(p), OWNER_VALUES, 'the phone was not touched');
      assert.equal(
        p.shellLog.some((l) => /settings (put|delete)/.test(l)),
        false,
      );
    }
  });

  it('a lock without a record (nothing was changed) is taken over as before, from what the phone has', async () => {
    const s = scenario({ emulator: false });
    const p = ownersPhone(s);
    mkdirSync(s.lockDir, { recursive: true });
    writeFileSync(
      lockPath(s.lockDir, SER_A),
      JSON.stringify({ pid: 7003, startedAt: '2026-12-08T09:00:00.000Z', service: 'orders', lease: 'old' }),
    );
    s.world.markDead(7003);
    assert.equal((await stackAction(s, 'up', true)).ok, true);
    await stackAction(s, 'down');
    assert.deepEqual(ownerValues(p), OWNER_VALUES);
  });
});

describe('hardware: a lease left behind by a state file', () => {
  it('names the service and the state file, and how to free the phone, in up and in doctor', async () => {
    const lockDir = join(temp(), 'shared-locks');
    const first = scenario({ emulator: false, lockDir });
    phone(first, SER_A);
    await stackAction(first, 'up', true); // an up without its down
    const file = join(first.reports, 'stack', 'cups.mobile.json');

    const second = scenario({ emulator: false, lockDir });
    phone(second, SER_A);
    const up = await stackAction(second, 'up', true);
    assert.equal(up.ok, false);
    const wording = (text: string) => {
      assert.ok(text.includes(`its lease is listed in ${file}`), text);
      assert.match(text, /service cups since/);
      assert.match(text, /`vgate down --hardware --service cups` run in that project/);
      assert.match(text, /or delete that state file once nobody uses it/);
    };
    wording(up.summary);

    const checks = (
      (
        await doctor(readProject(second.root), currentRuntime(), {
          env: 'local',
          fix: false,
          hardware: true,
          mobile: second.hooks,
        })
      ).data as {
        checks: Array<{ id: string; status: string; detail: string; fix?: string }>;
      }
    ).checks;
    const device = checks.find((c) => c.id === `service:cups:device:${hash(SER_A)}`)!;
    wording(device.detail);
    const entry = checks.find((c) => c.id === 'service:cups:hardware:galaxy-a15')!;
    assert.equal(entry.status, 'fail');
    wording(entry.detail);
    wording(entry.fix ?? '');

    // Deleting that state file frees the phone, as the message says; the hold rule itself is unchanged.
    rmSync(file);
    assert.equal((await stackAction(second, 'up', true)).ok, true);
  });
});

describe('hardware: locale and time zone are checked, not changed', () => {
  it('sets the locale per app on Android 13 and newer, leaves the system locale alone, and resets it on down', async () => {
    const s = scenario({ emulator: false });
    // The phone speaks English: a per-app locale does not need it to speak Indonesian.
    const p = phone(s, SER_A, { props: { 'persist.sys.locale': 'en-US' } });
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, true, up.summary);
    assert.equal(p.appLocales.get('com.example.cups'), 'id-ID');
    assert.equal(p.props['persist.sys.locale'], 'en-US');
    assert.ok(p.shellLog.includes('cmd locale set-app-locales com.example.cups --locales id-ID'));
    await stackAction(s, 'down');
    assert.equal(p.appLocales.has('com.example.cups'), false);
    assert.ok(p.shellLog.includes('cmd locale set-app-locales com.example.cups'), 'reset without --locales');
  });

  it('below Android 13 the phone must already speak the service locale: it is not changed, and the entry does not run', async () => {
    const hardware = `      - { name: old-phone, match: { model: SM-A155F } }`;
    const wrong = scenario({ emulator: false, hardware });
    const p = phone(wrong, SER_A, {
      props: { 'ro.build.version.release': '12', 'ro.build.version.sdk': '31', 'persist.sys.locale': 'en-US' },
    });
    const up = await stackAction(wrong, 'up', true);
    assert.equal(up.ok, false);
    assert.match(up.summary, /its locale is en-US but cups runs in id_ID: set the language on the phone/);
    assert.match(up.summary, /Android 12 cannot set it per app, and vgate does not change it system-wide/);
    assert.equal(
      p.shellLog.some((l) => /setprop|cmd locale|settings put/.test(l)),
      false,
      'nothing was changed',
    );
    assert.equal(existsSync(lockPath(wrong.lockDir, SER_A)), false);

    // `ro.product.locale` is read when `persist.sys.locale` is empty; id-ID and id_ID are the same locale.
    const right = scenario({ emulator: false, hardware });
    const q = phone(right, SER_A, {
      props: {
        'ro.build.version.release': '12',
        'ro.build.version.sdk': '31',
        'persist.sys.locale': '',
        'ro.product.locale': 'id-ID',
      },
    });
    const ok = await stackAction(right, 'up', true);
    assert.equal(ok.ok, true, ok.summary);
    assert.equal(
      q.shellLog.some((l) => /cmd locale/.test(l)),
      false,
      'no per-app locale before API 33',
    );
    await stackAction(right, 'down');
    assert.equal(
      q.shellLog.some((l) => /cmd locale/.test(l)),
      false,
    );
  });

  it('a phone in another time zone is not run, with the setting to change, and its zone is left as it is', async () => {
    const s = scenario({ emulator: false });
    const p = phone(s, SER_A, { props: { 'persist.sys.timezone': 'Europe/Berlin' } });
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, false);
    assert.match(
      up.summary,
      /its time zone is Europe\/Berlin but cups runs in Asia\/Jakarta: set it on the phone \(Settings > System > Date and time; vgate does not change it\)/,
    );
    assert.equal(p.props['persist.sys.timezone'], 'Europe/Berlin');
    assert.equal(
      p.shellLog.some((l) => /setprop|settings put/.test(l)),
      false,
    );
    assert.equal(existsSync(lockPath(s.lockDir, SER_A)), false, 'the lock was given back');
  });

  it('takes UTC and Etc/UTC for the same zone', async () => {
    const s = scenario({ emulator: false, timezone: 'UTC' });
    phone(s, SER_A, { props: { 'persist.sys.timezone': 'Etc/UTC' } });
    assert.equal((await stackAction(s, 'up', true)).ok, true);
  });
});

describe('hardware: a phone that goes away, and the things vgate never does', () => {
  it('a phone that goes offline mid-gate: that flow and the rest are errors, the device did not run, nothing passes', async () => {
    const s = scenario({ emulator: false });
    const p = phone(s, SER_A);
    s.world.flows.login = flowOk({ onRun: () => void (p.state = 'offline') });
    await stackAction(s, 'up', true);
    const result = await gateRun(s, true);
    const verdict = verdictOf(result);
    assert.equal(verdict.verdict, 'fail');
    assert.deepEqual(
      verdict.mobile!.flows.map((f) => `${f.flow}:${f.result}`),
      ['login:error', 'order:error'],
    );
    const fact = deviceFact(verdict, 'galaxy-a15');
    assert.equal(fact.ran, false);
    assert.match(fact.reason ?? '', /went offline|went unauthorized|offline/);
    assert.equal(gateComplete(STEPS, true, verdict.mobile), false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(SER_A));
  });

  it('a phone that is unplugged between flows: the next flow is an error and never run', async () => {
    const s = scenario({ emulator: false });
    s.world.flows.order = flowOk();
    await stackAction(s, 'up', true);
    s.world.usb.delete(SER_A); // unplugged after up
    const result = await gateRun(s, true);
    const verdict = verdictOf(result);
    assert.equal(deviceFact(verdict, 'galaxy-a15').ran, false);
    assert.equal(verdict.verdict, 'fail');
  });

  it('a lease that was lost (its lock taken from under the gate) makes the device not run', async () => {
    const s = scenario({ emulator: false });
    phone(s, SER_A);
    await stackAction(s, 'up', true);
    rmSync(lockPath(s.lockDir, SER_A));
    const verdict = verdictOf(await gateRun(s, true));
    assert.match(deviceFact(verdict, 'galaxy-a15').reason ?? '', /lost its lease/);
    assert.equal(verdict.verdict, 'fail');
  });

  it('never reboots, wipes, resets, kills or deletes anything on a phone, in any path', async () => {
    const s = scenario();
    const p = phone(s, SER_A);
    const q = phone(s, SER_B, { state: 'unauthorized' });
    s.world.flows.order = flowOk({ result: 'fail' });
    await stackAction(s, 'up', true);
    await gateRun(s, true);
    await stackAction(s, 'down');
    // A failed up, and an up interrupted, too.
    const failing = scenario();
    phone(failing, SER_A);
    failing.world.failInstallOn.add(SER_A);
    await stackAction(failing, 'up', true);

    for (const world of [s.world, failing.world]) {
      assert.deepEqual(world.destructive, []);
      const onPhone = world.calls.filter((c) => c.includes(`-s ${SER_A}`) || c.includes(`-s ${SER_B}`));
      assert.ok(onPhone.length > 10);
      for (const call of onPhone)
        assert.doesNotMatch(call, /\b(reboot|recovery|wipe|factory|sideload|emu|root|remount)\b|rm -rf|MASTER_CLEAR/);
    }
    // The emulator's own `emu kill` is for the AVD vgate made, never a phone's serial.
    assert.equal(
      s.world.calls.some((c) => /-s (RZ8N9\w+) emu/.test(c)),
      false,
    );
    void p;
    void q;
  });

  it('refuses a phone that is not selected by name: an emulator serial is never a real device', async () => {
    const s = scenario({ emulator: false });
    s.world.addExternalEmulator('emulator-5556');
    const up = await stackAction(s, 'up', true);
    assert.equal(up.ok, false);
    assert.match(up.summary, /no real Android device is attached/);
    assert.equal(s.world.emulators.has('emulator-5556'), true, 'and the emulator was not touched');
  });
});

describe('hardware: a serial is never written or printed', () => {
  it('appears in no report file, no state, no lock, no log, no result and no doctor line', async () => {
    const s = scenario();
    phone(s, SER_A);
    phone(s, SER_B, { state: 'unauthorized' });
    s.world.flows.order = flowOk({
      result: 'fail',
      // Maestro's own output may name the device it ran on.
    });
    const results = [
      await stackAction(s, 'up', true),
      await stackAction(s, 'status'),
      await gateRun(s, true),
      await doctor(readProject(s.root), currentRuntime(), {
        env: 'local',
        fix: false,
        hardware: true,
        mobile: s.hooks,
      }),
      await stackAction(s, 'down'),
    ];
    const everything = JSON.stringify(results.map((r) => ({ ...r, text: r.text })));
    assert.doesNotMatch(everything, new RegExp(`${SER_A}|${SER_B}`), 'nothing a command returned');
    for (const root of [s.reports, s.lockDir]) {
      for (const { file, text } of filesUnder(root))
        assert.doesNotMatch(`${file}\n${text}`, new RegExp(`${SER_A}|${SER_B}`), file);
    }
    // And what it does carry is the hash.
    assert.match(everything, new RegExp(hash(SER_A)));
  });

  it('keeps the state free of the serial while a phone is leased', async () => {
    const s = scenario();
    phone(s, SER_A);
    await stackAction(s, 'up', true);
    const raw = readFileSync(join(s.reports, 'stack', 'cups.mobile.json'), 'utf8');
    assert.doesNotMatch(raw, new RegExp(SER_A));
    assert.match(raw, new RegExp(`"serial": "${hash(SER_A)}"`));
    const status = await stackAction(s, 'status');
    assert.match((status.text ?? []).join('\n'), new RegExp(`device ${hash(SER_A)}  real device, leased`));
  });

  it('masks it in what Maestro prints about a failed flow, in the gate log and in the facts', async () => {
    const s = scenario({ emulator: false });
    phone(s, SER_A);
    await stackAction(s, 'up', true);
    s.world.flows.login = flowOk({ result: 'fail', output: (device) => `Running on ${device}\nAssertion is false` });
    const result = await gateRun(s, true);
    const logs = filesUnder(join(s.reports, 'gate'));
    assert.ok(
      logs.some(({ text }) => text.includes(`Running on serial:${hash(SER_A)}`)),
      'the line is there, masked',
    );
    for (const { file, text } of logs) assert.doesNotMatch(text, new RegExp(SER_A), file);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(SER_A));
  });
});

describe('hardware: vgate doctor --hardware', () => {
  const run = (s: Scenario, hardware: boolean) =>
    doctor(readProject(s.root), currentRuntime(), { env: 'local', fix: false, hardware, mobile: s.hooks });
  const lines = (result: Awaited<ReturnType<typeof run>>) =>
    (result.data as { checks: Array<{ id: string; status: string; detail: string; fix?: string }> }).checks.filter(
      (c) => c.id.startsWith('service:cups:'),
    );

  it('lists each attached phone with model, OS, API and state, and the entry it would serve', async () => {
    const s = scenario();
    phone(s, SER_A);
    phone(s, SER_B, { props: { 'ro.product.model': 'Pixel 7', 'ro.product.manufacturer': 'Google' } });
    const checks = lines(await run(s, true));
    const a = checks.find((c) => c.id === `service:cups:device:${hash(SER_A)}`)!;
    assert.equal(a.status, 'ok');
    assert.match(a.detail, /SM-A155F \(samsung\), Android 14 \(API 34\), state device; would serve galaxy-a15/);
    const b = checks.find((c) => c.id === `service:cups:device:${hash(SER_B)}`)!;
    assert.match(
      b.detail,
      /Pixel 7 \(Google\), Android 14 \(API 34\), state device; serves no hardware entry of this service/,
    );
    const entry = checks.find((c) => c.id === 'service:cups:hardware:galaxy-a15')!;
    assert.equal(entry.status, 'ok');
    assert.equal(existsSync(s.lockDir), false, 'doctor locks nothing');
    assert.deepEqual(settingsOf(s.world.usb.get(SER_A)!), ORIGINAL, 'and changes nothing');
  });

  it('says how to fix an unauthorized phone, and what an unserved entry needs', async () => {
    const s = scenario({ emulator: false });
    phone(s, SER_A, { state: 'unauthorized' });
    const result = await run(s, true);
    const checks = lines(result);
    const device = checks.find((c) => c.id === `service:cups:device:${hash(SER_A)}`)!;
    assert.equal(device.status, 'fail');
    assert.match(device.detail, /state unauthorized/);
    assert.match(device.fix ?? '', /accept the USB debugging prompt on the phone/);
    const entry = checks.find((c) => c.id === 'service:cups:hardware:galaxy-a15')!;
    assert.equal(entry.status, 'fail');
    assert.match(entry.detail, /no attached device serves it/);
    assert.match(entry.fix ?? '', /Attach an Android phone with model SM-A155F \(samsung\) on Android 14 or newer/);
    assert.equal(result.ok, false);
  });

  it('shows a phone another service holds as in use, and does nothing about hardware without the flag', async () => {
    const s = scenario({ emulator: false });
    phone(s, SER_A);
    await stackAction(s, 'up', true);
    const entry = lines(await run(s, true)).find((c) => c.id === 'service:cups:hardware:galaxy-a15')!;
    assert.equal(entry.status, 'fail');
    assert.match(entry.detail, /is in use by service cups/);
    assert.equal(
      lines(await run(s, false)).some((c) => /hardware|device:/.test(c.id)),
      false,
    );
  });

  it('needs no emulator tooling for a service of real devices only', async () => {
    const s = scenario({ emulator: false });
    rmSync(join(s.hooks.env!.ANDROID_HOME as string, 'emulator'), { recursive: true });
    rmSync(join(s.hooks.env!.ANDROID_HOME as string, 'cmdline-tools'), { recursive: true });
    phone(s, SER_A);
    const checks = lines(await run(s, true));
    assert.equal(checks.find((c) => c.id === 'service:cups:android-sdk')?.status, 'ok');
    assert.equal(
      checks.some((c) => c.id === 'service:cups:kvm'),
      false,
    );
  });
});

describe('hardware: guard', () => {
  const base = `mobile:\n  android:\n    appId: a.b\n    app: app.apk\n    devices: [{ name: p, api: 34 }]\n    hardware:\n      - { name: galaxy-a15, match: { model: SM-A155F, minOs: 14 } }\n`;
  it('sends to a human the removal of a real device, and a change of what it matches', () => {
    const removed = mobileConfigRule('service.yaml', base, base.replace(/ {4}hardware:[\s\S]*$/, ''));
    assert.match(
      removed.findings.map((f) => f.detail).join(),
      /mobile\.android\.hardware: galaxy-a15 no longer runs the flows/,
    );
    const loosened = mobileConfigRule('service.yaml', base, base.replace('minOs: 14', 'minOs: 9'));
    assert.match(loosened.findings.map((f) => f.detail).join(), /hardware\.galaxy-a15\.match\.minOs changed: 14 -> 9/);
    const model = mobileConfigRule('service.yaml', base, base.replace('SM-A155F', 'SM-A156B'));
    assert.match(model.findings.map((f) => f.detail).join(), /match\.model changed: SM-A155F -> SM-A156B/);
  });
  it('lets a new real device in', () => {
    const added = base + '      - { name: pixel-8, match: { model: Pixel 8 } }\n';
    assert.deepEqual(mobileConfigRule('service.yaml', base, added).findings, []);
  });
});

describe('hardware: vgate decide merges per-platform and per-lane verdicts', () => {
  function repo(hardwareYaml = '      - { name: galaxy-a15, match: { model: SM-A155F } }') {
    const root = mkdtempSync(join(tmpdir(), 'vgate-decide-hw-'));
    dirs.push(root);
    const git = (...args: string[]) => {
      const out = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
      assert.equal(out.status, 0, out.stderr);
      return out.stdout.trim();
    };
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    write('vgate.yaml', 'version: 0.2.0\nservicesDir: services\npolicy:\n  autoMerge: low\n');
    write(
      'services/cups/service.yaml',
      [
        'name: cups',
        "paths: ['apps/cups/**']",
        'mobile:',
        '  android:',
        '    appId: com.example.cups',
        '    app: app/app-debug.apk',
        '    devices: [{ name: pixel-34, api: 34 }]',
        '    hardware:',
        hardwareYaml,
        '  ios:',
        '    appId: com.example.cups',
        '    app: app/Cups.app',
        '    devices: [{ name: iphone-15, type: iPhone 15 }]',
        'environments:',
        '  local:',
        '    baseUrl: http://localhost:8090',
      ].join('\n'),
    );
    write('apps/cups/main.kt', 'fun main() {}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'feature');
    write('apps/cups/main.kt', 'fun main() { println("hi") }\n');
    git('commit', '-qam', 'change');
    return { root, write };
  }

  const sha = (root: string, path: string) =>
    createHash('sha256')
      .update(readFileSync(join(root, path)))
      .digest('hex');
  const steps = (failed?: string) =>
    STEPS.map((name) => ({
      name,
      status: name === failed ? 'fail' : 'pass',
      exitCode: name === failed ? 1 : 0,
      durationMs: 1,
      log: `reports/gate/${name}.log`,
    }));

  type Device = Record<string, unknown>;
  const emulator: Device = { platform: 'android', name: 'pixel-34', model: 'emu', os: '14', ran: true };
  const iosSkipped: Device = {
    platform: 'ios',
    name: 'iphone-15',
    model: '',
    os: '',
    ran: false,
    skipped: true,
    reason: 'unselected',
  };
  const iosRan: Device = { platform: 'ios', name: 'iphone-15', model: 'iPhone 15', os: '17.5', ran: true };
  const hwNotSelected = (name = 'galaxy-a15'): Device => ({
    platform: 'android',
    name,
    model: '',
    os: '',
    ran: false,
    skipped: true,
    hardware: true,
    reason: 'hardware not selected',
  });
  const hwRan = (name = 'galaxy-a15'): Device => ({
    platform: 'android',
    name,
    model: 'SM-A155F',
    os: '14',
    ran: true,
    hardware: true,
    serial: hash(SER_A),
    api: 34,
  });
  const hwFailed = (name = 'galaxy-a15'): Device => ({
    platform: 'android',
    name,
    model: '',
    os: '',
    ran: false,
    hardware: true,
    reason: 'no attached device serves galaxy-a15',
  });

  const verdictJson = (root: string, now: unknown, devices: Device[], over: Record<string, unknown> = {}) =>
    JSON.stringify({
      schema: 'vgate.verdict/1',
      service: 'cups',
      environment: 'local',
      verdict: 'pass',
      complete: false,
      startedAt: '2026-12-09T00:00:00.000Z',
      durationMs: 10,
      expectations: { 'services/cups/service.yaml': sha(root, 'services/cups/service.yaml') },
      commit: now,
      steps: steps(),
      tests: { total: 2, failed: 0, skipped: 0, failures: [], knownFailures: [] },
      coverage: { covered: 2, demanded: 2, excluded: 0, percent: 100, gaps: [], undocumented: [], untested: [] },
      mobile: {
        devices,
        flows: devices
          .filter((d) => d.ran)
          .map((d) => ({ platform: d.platform, device: d.name, flow: 'login', result: 'pass', screenshots: 1 })),
        crashes: 0,
        anrs: 0,
        a11y: 0,
        findings: [],
      },
      evidence: {},
      ...over,
    });

  async function decideWith(
    verdicts: Record<string, Device[] | { devices: Device[]; over: Record<string, unknown> }>,
    yaml?: string,
  ): Promise<Decision> {
    const { root, write } = repo(yaml);
    const project = readProject(root);
    const ev = join(root, 'evidence');
    const now = treeState(project, [ev]);
    for (const [name, spec] of Object.entries(verdicts)) {
      const devices = Array.isArray(spec) ? spec : spec.devices;
      const over = Array.isArray(spec) ? {} : spec.over;
      write(`evidence/${name}/verdict.json`, verdictJson(root, now, devices, over));
    }
    write(
      'evidence/guard/guard.json',
      JSON.stringify({
        schema: 'vgate.guard/1',
        service: 'cups',
        base: 'main',
        head: now,
        decision: 'auto',
        findings: [],
        info: [],
      }),
    );
    return (await decide(project, { base: 'main', evidence: ev })).data as Decision;
  }

  it('a PR gate without hardware needs no hardware: android and ios verdicts merge into a pass', async () => {
    const d = await decideWith({
      android: [emulator, hwNotSelected(), iosSkipped],
      ios: [{ ...emulator, ran: false, skipped: true, reason: 'unselected' }, hwNotSelected(), iosRan],
    });
    assert.equal(d.services[0].gate, 'pass', d.services[0].gateDetail ?? '');
    assert.equal(d.decision, 'merge', d.reasons.join('; '));
  });

  it('a verdict that selected hardware and one that did not merge only when the phone really ran', async () => {
    const ran = await decideWith({ pr: [emulator, hwNotSelected(), iosRan], lab: [emulator, hwRan(), iosSkipped] });
    assert.equal(ran.services[0].gate, 'pass', ran.services[0].gateDetail ?? '');

    // The lab verdict selected the phone and it did not run: the other verdict's pass does not stand in for it.
    const failed = await decideWith({
      pr: [emulator, hwNotSelected(), iosRan],
      lab: { devices: [emulator, hwFailed(), iosSkipped], over: { verdict: 'fail', steps: steps('test') } },
    });
    assert.equal(failed.decision, 'blocked');
    assert.equal(failed.services[0].gate, 'fail');
    const failedDevice = await decideWith({
      pr: [emulator, hwNotSelected(), iosRan],
      lab: [emulator, hwFailed(), iosSkipped],
    });
    assert.equal(failedDevice.services[0].gate, 'fail');
    assert.match(failedDevice.services[0].gateDetail ?? '', /failed devices: android galaxy-a15/);
  });

  it('once hardware is selected anywhere, every declared real device is demanded', async () => {
    const yaml =
      '      - { name: galaxy-a15, match: { model: SM-A155F } }\n      - { name: tab-a9, match: { model: SM-X110 } }';
    const partial = await decideWith(
      {
        pr: [emulator, hwNotSelected(), hwNotSelected('tab-a9'), iosRan],
        lab: [emulator, hwRan(), hwNotSelected('tab-a9'), iosSkipped],
      },
      yaml,
    );
    assert.equal(partial.services[0].gate, 'missing');
    assert.match(partial.services[0].gateDetail ?? '', /missing devices: android tab-a9 \(real device\)/);
    const all = await decideWith(
      {
        pr: [emulator, hwNotSelected(), hwNotSelected('tab-a9'), iosRan],
        lab: [emulator, hwRan(), hwRan('tab-a9'), iosSkipped],
      },
      yaml,
    );
    assert.equal(all.services[0].gate, 'pass', all.services[0].gateDetail ?? '');
  });

  it('a verdict from a machine that never selected hardware cannot make the phone count as run', async () => {
    // Only the PR-lane verdicts: the phone is declared but nobody asked for it, so nothing is claimed, nothing demanded.
    const d = await decideWith({ android: [emulator, hwNotSelected(), iosSkipped] });
    assert.equal(d.services[0].gate, 'missing');
    assert.match(d.services[0].gateDetail ?? '', /missing devices: ios iphone-15/);
    assert.doesNotMatch(d.services[0].gateDetail ?? '', /real device/);
  });
});
