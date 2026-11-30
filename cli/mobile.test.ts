import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { FakeWorld, node, type FakeFlow, FAKE_MAESTRO_ZIP_SHA256 } from '../framework/mobile/fake-world.ts';
import { readMobileState } from '../framework/mobile/lifecycle.ts';
import type { MobileFinding } from '../framework/mobile/types.ts';
import { readProject } from '../framework/project.ts';
import { doctor, type Check } from './doctor.ts';
import { gate, gateComplete, STEPS, type Verdict } from './gate.ts';
import { selectedPlatforms, type MobileHooks } from './mobile.ts';
import { EXIT } from './output.ts';
import { collect, mobileTestOf } from './push.ts';
import { currentRuntime } from './runtime.ts';
import { stack } from './stack.ts';

const dirs: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-mobile-cli-'));
  dirs.push(dir);
  return dir;
};
const savedHome = process.env.VGATE_HOME;
before(() => {
  // The pinned Maestro is looked up in the cache: an empty one, so the machine's own is never used.
  process.env.VGATE_HOME = temp();
});
after(() => {
  if (savedHome === undefined) delete process.env.VGATE_HOME;
  else process.env.VGATE_HOME = savedHome;
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const LOG = '11-30 10:00:00.123  1234  1234 E AndroidRuntime: ';
const screen = (...children: unknown[]) => node({ bounds: '[0,0][1080,2400]' }, children);
const goodScreen = screen(node({ clickable: 'true', text: 'Order', bounds: '[100,100][300,300]' }));
const flowOk = (over: Partial<FakeFlow> = {}): FakeFlow => ({
  result: 'pass',
  screenshots: 2,
  hierarchy: goodScreen,
  ...over,
});

interface Scenario {
  root: string;
  service: string;
  world: FakeWorld;
  hooks: MobileHooks;
  sdk: string;
  diagnostics: string;
}

interface Options {
  /** Extra lines under `mobile:` (two-space indented by the caller). */
  extra?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  build?: boolean;
  ios?: boolean;
  /** Skip the Maestro hook, so the pinned one is looked for. */
  findMaestro?: boolean;
  apk?: boolean;
  env?: NodeJS.ProcessEnv;
}

function scenario(options: Options = {}): Scenario {
  const root = temp();
  const platform = options.platform ?? 'linux';
  const arch = options.arch ?? 'x64';
  writeFileSync(join(root, 'vgate.yaml'), 'servicesDir: services\n');
  const service = 'cups';
  const dir = join(root, 'services', service);
  mkdirSync(join(dir, 'flows'), { recursive: true });
  for (const flow of ['login', 'order'])
    writeFileSync(join(dir, 'flows', `${flow}.yaml`), 'appId: com.example.cups\n---\n- launchApp\n');
  mkdirSync(join(dir, 'app', 'Cups.app'), { recursive: true });
  if (options.apk !== false) writeFileSync(join(dir, 'app', 'app-debug.apk'), 'apk');
  const ios =
    options.ios === false
      ? ''
      : `
  ios:
    appId: com.example.cups
    app: app/Cups.app
    devices:
      - { name: iphone-15, type: iPhone 15 }`;
  writeFileSync(
    join(dir, 'service.yaml'),
    `name: ${service}
mobile:
  android:
    appId: com.example.cups
    app: app/app-debug.apk${options.build ? '\n    build: mkdir -p app && echo apk > app/app-debug.apk' : ''}
    devices:
      - { name: pixel-34, api: 34 }${ios}
${options.extra ?? ''}
environments:
  local:
    baseUrl: http://localhost:8090
    users: {}
`,
  );
  // A fake Android SDK: the tools the driver looks for, and the system image the device needs.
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
  const world = new FakeWorld();
  world.androidHome = sdk;
  const imageArch = arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
  mkdirSync(join(sdk, 'system-images', 'android-34', 'google_apis', imageArch), { recursive: true });
  world.flows = { login: flowOk(), order: flowOk() };
  const diagnostics = join(root, 'DiagnosticReports');
  mkdirSync(diagnostics);
  const hooks: MobileHooks = {
    exec: world.exec,
    // The AVDs live in the scenario (never the real ~/.android); XDG too, for the test of an avdmanager that writes there.
    env: { ANDROID_HOME: sdk, ANDROID_AVD_HOME: join(root, 'avd'), XDG_CONFIG_HOME: join(root, 'xdg'), ...options.env },
    driver: {
      platform,
      arch,
      sleep: () => Promise.resolve(),
      pollMs: 1,
      bootTimeoutMs: 20,
      diagnosticsDir: diagnostics,
      alive: world.alive,
    },
    maestro: options.findMaestro ? undefined : { path: 'maestro', source: 'path', version: '2.12.1' },
    maestroHome: join(root, 'maestro-cache'),
    maestroSha256: FAKE_MAESTRO_ZIP_SHA256,
    kvm: () => true,
  };
  return { root, service, world, hooks, sdk, diagnostics };
}

const stackAction = (s: Scenario, action: 'up' | 'down' | 'status') =>
  stack(readProject(s.root), currentRuntime(), {
    service: s.service,
    env: 'local',
    action,
    yes: false,
    live: false,
    mobile: s.hooks,
  });

const gateRun = (s: Scenario, steps: string[] = ['test', 'coverage']) =>
  gate(readProject(s.root), currentRuntime(), {
    service: s.service,
    env: 'local',
    steps,
    live: false,
    mobile: s.hooks,
  });

const findings = (s: Scenario): MobileFinding[] =>
  readFileSync(join(s.root, 'reports', 'mobile', 'findings.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as MobileFinding);

async function upThenGate(s: Scenario, steps?: string[]) {
  const up = await stackAction(s, 'up');
  assert.equal(up.ok, true, up.summary);
  const result = await gateRun(s, steps);
  return { up, result, verdict: result.data as Verdict };
}

describe('mobile: vgate up and down', () => {
  it('boots Android clean, installs the app fresh, and skips iOS on Linux', async () => {
    const s = scenario();
    const up = await stackAction(s, 'up');
    assert.equal(up.ok, true, up.summary);
    assert.match(up.summary, /1 device up, 1 skipped \(iOS simulators run on macOS only\)/);

    assert.deepEqual([...s.world.avds], ['vgate-cups-pixel-34']);
    const [serial, emulator] = [...s.world.emulators][0];
    assert.equal(serial, 'emulator-5554');
    const start = s.world.calls.find((c) => c.includes('/emulator -avd'))!;
    for (const flag of ['-no-window', '-no-audio', '-no-boot-anim', '-wipe-data', '-avd vgate-cups-pixel-34'])
      assert.ok(start.includes(flag), `${flag} in ${start}`);
    for (const scale of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'])
      assert.ok(emulator.settings.includes(`settings put global ${scale} 0`), scale);
    assert.ok(emulator.settings.includes('svc power stayon true'));
    assert.ok(emulator.settings.includes('setprop persist.sys.timezone UTC'));
    assert.ok(emulator.settings.includes('setprop persist.sys.locale en-US'));
    assert.ok(emulator.installed.has('com.example.cups'));
    const order = (needle: string) => s.world.calls.findIndex((c) => c.includes(needle));
    assert.ok(order('avdmanager create avd') < order('/emulator -avd'));
    assert.ok(order('uninstall com.example.cups') < order('install -r -t'), 'a fresh install: the old one goes first');
    assert.ok(s.world.simulators.length === 0, 'no simulator was touched');

    const state = readMobileState(join(s.root, 'reports'), 'cups')!;
    assert.equal(state.devices[0].model, 'sdk_gphone64_x86_64');
    assert.equal(state.devices[0].os, '14');
    assert.equal(state.devices[0].created, true);
    assert.equal(state.skipped[0].platform, 'ios');
  });

  it('builds the app when it is missing, and only then', async () => {
    const missing = scenario({ build: true, apk: false, ios: false });
    const up = await stackAction(missing, 'up');
    assert.equal(up.ok, true, up.summary);
    assert.ok(existsSync(join(missing.root, 'services', 'cups', 'app', 'app-debug.apk')));
    assert.ok(missing.world.calls.some((c) => c.startsWith('bash -c mkdir -p app')));

    const present = scenario({ build: true, ios: false });
    await stackAction(present, 'up');
    assert.ok(!present.world.calls.some((c) => c.startsWith('bash -c')), 'the artifact exists: no build');

    const broken = scenario({ build: true, apk: false, ios: false });
    broken.world.failBuild = true;
    const failed = await stackAction(broken, 'up');
    assert.equal(failed.ok, false);
    assert.equal(failed.exitCode, EXIT.notReady);
    assert.match(failed.summary, /build failed/);
  });

  it('reports a missing system image and an unset ANDROID_HOME by name, not as a crash', async () => {
    const s = scenario({ ios: false });
    rmSync(join(s.sdk, 'system-images'), { recursive: true });
    const noImage = await stackAction(s, 'up');
    assert.equal(noImage.ok, false);
    assert.match(
      noImage.summary,
      /system image system-images;android-34;google_apis;x86_64 is not installed: run vgate doctor --fix/,
    );

    const unset = scenario({ ios: false });
    unset.hooks.env = {};
    delete process.env.ANDROID_HOME;
    delete process.env.ANDROID_SDK_ROOT;
    const result = await stackAction(unset, 'up');
    assert.equal(result.ok, false);
    assert.match(result.summary, /ANDROID_HOME is not set/);
  });

  it('down uninstalls the app, then removes the emulator and the AVD it created, and its record', async () => {
    const s = scenario({ ios: false });
    await stackAction(s, 'up');
    const down = await stackAction(s, 'down');
    assert.equal(down.ok, true, down.summary);
    assert.equal(s.world.emulators.size, 0);
    assert.equal(s.world.avds.size, 0);
    assert.equal(readMobileState(join(s.root, 'reports'), 'cups'), undefined);
    const order = (needle: string) => s.world.calls.findLastIndex((c) => c.includes(needle));
    assert.ok(order('uninstall com.example.cups') < order('emu kill'));
    assert.ok(order('emu kill') < order('avdmanager delete avd'));
    // Down again: nothing left, nothing to do.
    assert.equal((await stackAction(s, 'down')).ok, true);
  });

  it('attaches to a running emulator, applies the settings, installs fresh, and never deletes it', async () => {
    const s = scenario({ ios: false, env: { VGATE_ANDROID_SERIAL: 'pixel-34=emulator-5556' } });
    const external = s.world.addExternalEmulator('emulator-5556');
    external.installed.add('com.example.cups');
    const up = await stackAction(s, 'up');
    assert.equal(up.ok, true, up.summary);
    assert.equal(s.world.avds.size, 0, 'no AVD was created');
    assert.ok(!s.world.calls.some((c) => c.includes('/emulator -avd')), 'no emulator was started');
    assert.ok(external.settings.includes('settings put global window_animation_scale 0'));
    assert.ok(s.world.calls.some((c) => c.includes('-s emulator-5556 uninstall com.example.cups')));
    assert.ok(external.installed.has('com.example.cups'));
    assert.equal(readMobileState(join(s.root, 'reports'), 'cups')!.devices[0].created, false);

    const down = await stackAction(s, 'down');
    assert.equal(down.ok, true, down.summary);
    assert.match(down.summary, /left alone: android pixel-34 \(emulator-5556, attached\)/);
    assert.ok(s.world.emulators.has('emulator-5556'), 'the emulator it attached to is still running');
    assert.ok(external.installed.size === 0, 'only the app was removed');
    assert.ok(!s.world.calls.some((c) => c.includes('emu kill') || c.includes('avdmanager delete')));
  });

  it('refuses to attach to a serial adb does not see', async () => {
    const s = scenario({ ios: false, env: { VGATE_ANDROID_SERIAL: 'emulator-9999' } });
    const up = await stackAction(s, 'up');
    assert.equal(up.ok, false);
    assert.match(up.summary, /VGATE_ANDROID_SERIAL names emulator-9999 for pixel-34, but adb sees it as absent/);
    assert.equal(s.world.avds.size, 0);
  });

  it('on macOS creates, erases and boots the simulator, and down deletes only what it created; attach keeps the rest', async () => {
    const s = scenario({ platform: 'darwin', arch: 'arm64' });
    const up = await stackAction(s, 'up');
    assert.equal(up.ok, true, up.summary);
    assert.equal(s.world.simulators.length, 1);
    const sim = s.world.simulators[0];
    assert.equal(sim.name, 'vgate-cups-iphone-15');
    assert.equal(sim.state, 'Booted');
    assert.ok(sim.installed.has('com.example.cups'));
    assert.ok(sim.defaults.some((d) => d.includes('AppleLocale -string en_US')));
    const order = (needle: string) => s.world.calls.findIndex((c) => c.includes(needle));
    assert.ok(order('simctl erase') < order('simctl boot'));
    assert.ok(order('simctl boot') < order('simctl install'));
    assert.equal(
      readMobileState(join(s.root, 'reports'), 'cups')!.devices.find((d) => d.platform === 'ios')!.os,
      '17.5',
    );
    const down = await stackAction(s, 'down');
    assert.equal(down.ok, true, down.summary);
    assert.equal(s.world.simulators.length, 0);

    const attached = scenario({
      platform: 'darwin',
      arch: 'arm64',
      env: { VGATE_IOS_UDID: 'AAAAAAAA-0000-0000-0000-000000000001' },
    });
    attached.world.simulators.push({
      udid: 'AAAAAAAA-0000-0000-0000-000000000001',
      name: 'ci-sim',
      state: 'Booted',
      runtime: attached.world.iosRuntimes[0],
      type: 'iPhone 15',
      installed: new Set(['com.example.cups']),
      defaults: [],
    });
    await stackAction(attached, 'up');
    assert.ok(
      !attached.world.calls.some((c) => c.includes('simctl create') || c.includes('simctl erase')),
      'an attached simulator is not erased',
    );
    await stackAction(attached, 'down');
    assert.equal(attached.world.simulators.length, 1, 'the simulator it attached to is still there');
    assert.equal(attached.world.simulators[0].state, 'Booted');
    assert.equal(attached.world.simulators[0].installed.size, 0);
  });

  it('a second up replaces what the first created instead of booting twice', async () => {
    const s = scenario({ ios: false });
    await stackAction(s, 'up');
    const again = await stackAction(s, 'up');
    assert.equal(again.ok, true, again.summary);
    assert.equal(s.world.emulators.size, 1);
    assert.equal(s.world.avds.size, 1);
    assert.equal(s.world.calls.filter((c) => c.includes('emu kill')).length, 1);
  });

  it('status says what is up', async () => {
    const s = scenario({ ios: false });
    assert.match((await stackAction(s, 'status')).summary, /devices DOWN/);
    await stackAction(s, 'up');
    assert.match((await stackAction(s, 'status')).summary, /1 devices up/);
  });
});

describe('mobile: vgate gate', () => {
  it('runs every flow on every device that ran: JUnit, screenshots, findings, facts, a pass', async () => {
    const s = scenario();
    const { result, verdict } = await upThenGate(s);
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    assert.equal(verdict.verdict, 'pass');
    assert.deepEqual(
      verdict.steps.map((step) => [step.name, step.status]),
      [
        ['test', 'pass'],
        ['coverage', 'pass'],
      ],
    );
    const mobile = verdict.mobile!;
    assert.deepEqual(
      mobile.devices.map((d) => [d.platform, d.name, d.ran, d.model, d.os]),
      [
        ['android', 'pixel-34', true, 'sdk_gphone64_x86_64', '14'],
        ['ios', 'iphone-15', false, '', ''],
      ],
    );
    assert.equal(mobile.devices[1].reason, 'iOS simulators run on macOS only');
    assert.deepEqual(
      mobile.flows.map((f) => [f.platform, f.device, f.flow, f.result, f.screenshots]),
      [
        ['android', 'pixel-34', 'login', 'pass', 2],
        ['android', 'pixel-34', 'order', 'pass', 2],
      ],
    );
    assert.deepEqual([mobile.crashes, mobile.anrs, mobile.a11y], [0, 0, 0]);
    // Every flow runs on its own, with the arguments of the doc, and its own JUnit report.
    const reports = join(s.root, 'reports');
    const maestro = s.world.calls.filter((c) => c.startsWith('maestro --device emulator-5554 test'));
    assert.equal(maestro.length, 2);
    assert.ok(maestro[0].includes('login.yaml'));
    assert.ok(
      maestro[0].includes(`--format junit --output ${join(reports, 'junit', 'maestro-android-pixel-34-login.xml')}`),
    );
    assert.ok(
      maestro[0].includes(`--test-output-dir ${join(reports, 'test-results', 'mobile', 'android-pixel-34', 'login')}`),
    );
    assert.ok(maestro[0].includes('-e VGATE_BASE_URL=http://10.0.2.2:8090'), 'localhost is the host for the emulator');
    assert.ok(existsSync(join(reports, 'junit', 'maestro-android-pixel-34-order.xml')));
    assert.ok(existsSync(join(reports, 'test-results', 'mobile', 'android-pixel-34', 'login', 'shot-0.png')));
    assert.equal(verdict.tests?.total, 2);
    assert.deepEqual(verdict.evidence.junit, [
      'reports/junit/maestro-android-pixel-34-login.xml',
      'reports/junit/maestro-android-pixel-34-order.xml',
    ]);
    assert.deepEqual(findings(s), []);
    assert.equal(verdict.coverage?.covered, 2);
    assert.equal(verdict.coverage?.demanded, 2);
    assert.ok(existsSync(join(reports, 'verdict.json')));
    assert.match(
      result.summary,
      /mobile: 2\/2 flow runs on 1 device, 1 not run, 0 crashes, 0 ANRs, 0 accessibility findings/,
    );
    // iOS did not run on Linux: a partial verdict, which is never complete, even with every step.
    assert.equal(verdict.complete, false);
    assert.equal(gateComplete(STEPS, true, mobile), false);
    assert.equal(gateComplete(STEPS, true, { ...mobile, devices: mobile.devices.filter((d) => d.ran) }), true);
    assert.equal(gateComplete(STEPS, true, undefined), false);
    assert.equal(gateComplete(STEPS, false, undefined), true);
  });

  it('fails a flow that failed, and says which one on which device', async () => {
    const s = scenario({ ios: false });
    s.world.flows.order = flowOk({ result: 'fail' });
    const { result, verdict } = await upThenGate(s);
    assert.equal(result.exitCode, EXIT.failed);
    assert.equal(verdict.verdict, 'fail');
    assert.equal(verdict.steps[0].status, 'fail');
    assert.deepEqual(
      verdict.mobile!.flows.map((f) => f.result),
      ['pass', 'fail'],
    );
    assert.equal(verdict.tests?.failed, 1);
    assert.ok(result.text?.some((line) => line === 'FLOW FAIL  order [android pixel-34]'));
    assert.deepEqual(result.next, ['vgate gate --service cups --steps test']);
  });

  it('records an app crash from the crash log, fails on it, and records without failing when failOn is empty', async () => {
    const crash = [
      `${LOG}FATAL EXCEPTION: main`,
      `${LOG}Process: com.example.cups, PID: 4321`,
      `${LOG}java.lang.IllegalStateException: cart is empty`,
    ].join('\n');
    const s = scenario({ ios: false });
    s.world.flows.order = flowOk({ crashLog: crash });
    const { verdict } = await upThenGate(s);
    assert.equal(verdict.verdict, 'fail');
    assert.equal(verdict.mobile!.crashes, 1);
    assert.deepEqual(
      findings(s).map((f) => [f.kind, f.flow, f.message]),
      [['crash', 'order', 'FATAL EXCEPTION in com.example.cups: java.lang.IllegalStateException: cart is empty']],
    );
    // The logs are cleared before each flow: login's run saw no crash.
    assert.ok(s.world.calls.some((c) => c.includes('logcat -b all -c')));

    const lenient = scenario({ ios: false, extra: '  failOn: []\n' });
    lenient.world.flows.order = flowOk({ crashLog: crash });
    const run = await upThenGate(lenient);
    assert.equal(run.verdict.verdict, 'pass');
    assert.equal(run.verdict.mobile!.crashes, 1, 'still recorded');
    assert.equal(findings(lenient).length, 1);
  });

  it('records an ANR from the system log, and lets failOn pick which kinds fail', async () => {
    const anr = [
      '11-30 10:00:00.123   500   520 E ActivityManager: ANR in com.example.cups (com.example.cups/.MainActivity)',
      '11-30 10:00:00.125   500   520 E ActivityManager: Reason: Input dispatching timed out',
    ].join('\n');
    const s = scenario({ ios: false });
    s.world.flows.login = flowOk({ systemLog: anr });
    const { verdict } = await upThenGate(s);
    assert.equal(verdict.mobile!.anrs, 1);
    assert.equal(verdict.verdict, 'fail');
    assert.match(findings(s)[0].message, /ANR in com\.example\.cups .*Input dispatching timed out/);

    const crashOnly = scenario({ ios: false, extra: '  failOn: [crash]\n' });
    crashOnly.world.flows.login = flowOk({ systemLog: anr });
    const run = await upThenGate(crashOnly);
    assert.equal(run.verdict.mobile!.anrs, 1);
    assert.equal(run.verdict.verdict, 'pass', 'an ANR is not in failOn');
  });

  it('checks the last screen for an unlabeled 30x30 button, and each a11y rule can be switched off', async () => {
    const bad = screen(
      node({
        clickable: 'true',
        class: 'android.widget.ImageButton',
        'resource-id': 'cups:id/close',
        bounds: '[10,10][40,40]',
      }),
    );
    const run = async (extra?: string) => {
      const s = scenario({ ios: false, extra });
      s.world.flows.order = flowOk({ hierarchy: bad });
      const out = await upThenGate(s);
      return { s, ...out };
    };

    const both = await run();
    assert.equal(both.verdict.verdict, 'fail');
    assert.deepEqual(
      findings(both.s).map((f) => [f.flow, f.rule, f.element?.id]),
      [
        ['order', 'labels', 'cups:id/close'],
        ['order', 'touchTargets', 'cups:id/close'],
      ],
    );
    assert.equal(both.verdict.mobile!.a11y, 2);
    assert.match(both.verdict.mobile!.findings[1].message, /30x30 dp, below the 48 dp touch target/);
    assert.ok(both.result.text?.some((line) => line.startsWith('A11Y  order [android pixel-34]  labels:')));

    const noTargets = await run('  a11y: { disable: [touchTargets] }\n');
    assert.deepEqual(
      findings(noTargets.s).map((f) => f.rule),
      ['labels'],
    );
    assert.equal(noTargets.verdict.verdict, 'fail');

    const noLabels = await run('  a11y: { labels: false }\n');
    assert.deepEqual(
      findings(noLabels.s).map((f) => f.rule),
      ['touchTargets'],
    );

    const none = await run('  a11y: { disable: [labels, touchTargets] }\n');
    assert.deepEqual(findings(none.s), []);
    assert.equal(none.verdict.verdict, 'pass');
    assert.ok(
      !none.s.world.calls.some((c) => c.includes(' hierarchy')),
      'with both rules off the hierarchy is not even read',
    );
  });

  it('notes a screen whose hierarchy could not be read instead of passing it silently', async () => {
    const s = scenario({ ios: false });
    delete s.world.flows.order.hierarchy;
    const { verdict } = await upThenGate(s);
    assert.equal(verdict.verdict, 'pass');
    assert.match(
      verdict.mobile!.notes?.[0] ?? '',
      /android pixel-34 order: no view hierarchy, accessibility of its last screen was not checked/,
    );
  });

  it('on macOS reads the iOS crash reports the app wrote during the flow, and none from before it', async () => {
    const s = scenario({ platform: 'darwin', arch: 'arm64' });
    const report = (name: string, ageMs: number) => {
      const file = join(s.diagnostics, name);
      writeFileSync(
        file,
        '{"bundleID":"com.example.cups"}\n{"exception":{"type":"EXC_BAD_ACCESS","signal":"SIGSEGV"}}',
      );
      const at = (Date.now() + ageMs) / 1000;
      utimesSync(file, at, at);
    };
    report('Cups-before.ips', -3_600_000);
    s.world.flows.order = flowOk({
      onRun: (device) => !device.startsWith('emulator-') && report('Cups-during.ips', 0),
    });
    const { verdict } = await upThenGate(s);
    const ios = verdict.mobile!.flows.filter((f) => f.platform === 'ios');
    assert.equal(ios.length, 2);
    const crashes = findings(s).filter((f) => f.platform === 'ios');
    assert.deepEqual(
      crashes.map((f) => f.flow),
      ['order'],
    );
    assert.match(crashes[0].message, /Cups-during\.ips: EXC_BAD_ACCESS/);
    assert.equal(verdict.verdict, 'fail');
    assert.ok(verdict.mobile!.devices.every((d) => d.ran));
    assert.ok(existsSync(join(s.root, 'reports', 'test-results', 'mobile', 'ios-iphone-15', 'login', 'shot-0.png')));
    assert.ok(existsSync(join(s.root, 'reports', 'junit', 'maestro-ios-iphone-15-login.xml')));
    assert.equal(gateComplete(STEPS, true, verdict.mobile), true, 'every declared platform ran');
  });

  it('is not ready, and verifies nothing, before vgate up and without the pinned Maestro', async () => {
    const down = scenario({ ios: false });
    const notUp = await gateRun(down);
    assert.equal(notUp.exitCode, EXIT.notReady);
    assert.match(notUp.summary, /devices of cups are not up \(android pixel-34\): nothing was verified/);
    assert.deepEqual(notUp.next, ['vgate up --service cups']);
    assert.ok(!existsSync(join(down.root, 'reports', 'verdict.json')));

    const noMaestro = scenario({ ios: false, findMaestro: true });
    noMaestro.world.maestroOnPath = '1.39.0';
    const wrongVersion = await gateRun(noMaestro);
    assert.equal(wrongVersion.exitCode, EXIT.notReady);
    assert.match(wrongVersion.summary, /Maestro 2\.12\.1 is not installed/);
    assert.deepEqual(wrongVersion.next, ['vgate doctor --service cups --fix']);
  });

  it('a device that did not boot is recorded as not run, and with nothing run the verdict fails', async () => {
    const s = scenario({ ios: false });
    s.world.bootAfter = 10_000;
    const up = await stackAction(s, 'up');
    assert.equal(up.ok, false);
    assert.match(up.summary, /did not finish booting/);
    const result = await gateRun(s);
    const verdict = result.data as Verdict;
    assert.equal(verdict.verdict, 'fail');
    assert.equal(verdict.mobile!.devices[0].ran, false);
    assert.match(verdict.mobile!.devices[0].reason ?? '', /did not finish booting/);
    assert.equal(verdict.mobile!.flows.length, 0);
    assert.equal(verdict.complete, false);
  });

  it('coverage fails a flow that took no screenshot', async () => {
    const s = scenario({ ios: false });
    s.world.flows.order = flowOk({ screenshots: 0 });
    const { verdict } = await upThenGate(s);
    assert.equal(verdict.steps[0].status, 'pass');
    assert.equal(verdict.steps[1].status, 'fail');
    assert.deepEqual(verdict.coverage?.untested, ['order [android pixel-34]: no screenshot']);
    assert.equal(verdict.verdict, 'fail');
  });

  it('an avdmanager that writes the AVD elsewhere: vgate finds it and points the emulator there', async () => {
    const s = scenario({ ios: false });
    s.world.avdmanagerWritesTo = join(s.root, 'xdg', '.android', 'avd');
    const up = await stackAction(s, 'up');
    assert.equal(up.ok, true, up.summary);
    const started = s.world.calls.find((c) => c.includes('-avd vgate-cups-pixel-34'));
    assert.ok(started, 'the emulator was started');
    assert.ok(existsSync(join(s.root, 'xdg', '.android', 'avd', 'vgate-cups-pixel-34.ini')));
    // Nowhere to be found: the error says where it looked, and points at avdmanager's own output.
    const lost = scenario({ ios: false });
    lost.world.avdmanagerWritesTo = join(lost.root, 'nowhere-known');
    const failed = await stackAction(lost, 'up');
    assert.match(failed.summary, /no vgate-cups-pixel-34\.ini is in .*avdmanager\.log/);
  });

  it('an emulator that exits before booting fails up at once, with the reason from its log', async () => {
    const s = scenario({ ios: false });
    s.world.emulatorDies = true;
    const sleeps: number[] = [];
    s.hooks.driver = {
      ...s.hooks.driver,
      bootTimeoutMs: 60_000,
      sleep: (ms: number) => (sleeps.push(ms), Promise.resolve()),
    };
    const up = await stackAction(s, 'up');
    assert.match(up.summary, /exited before booting: ERROR +\| Unknown AVD name/);
    assert.ok(sleeps.length < 3, `waited ${sleeps.length} polls for a dead emulator`);
  });

  it('VGATE_MOBILE_PLATFORMS runs only the platforms named: the others are not run, and the verdict is never complete', async () => {
    const s = scenario({ platform: 'darwin', arch: 'arm64' });
    s.hooks.env = { ...s.hooks.env, VGATE_MOBILE_PLATFORMS: 'ios' };
    const { verdict } = await upThenGate(s);
    const android = verdict.mobile!.devices.filter((d) => d.platform === 'android');
    assert.ok(
      android.length > 0 && android.every((d) => !d.ran && /not selected on this machine/.test(d.reason ?? '')),
    );
    assert.ok(verdict.mobile!.flows.every((f) => f.platform === 'ios'));
    assert.ok(!s.world.calls.some((c) => c.includes('avdmanager create')), 'no Android device is created');
    assert.equal(verdict.complete, false);
    assert.throws(
      () => selectedPlatforms({ VGATE_MOBILE_PLATFORMS: 'windows' }),
      /names no platform vgate knows: windows/,
    );
  });

  it('takes nothing from an earlier run: findings, JUnit and screenshots are this run only', async () => {
    const s = scenario({ ios: false });
    await stackAction(s, 'up');
    const reports = join(s.root, 'reports');
    mkdirSync(join(reports, 'junit'), { recursive: true });
    writeFileSync(join(reports, 'junit', 'maestro-android-pixel-34-gone.xml'), '<testsuites/>');
    mkdirSync(join(reports, 'mobile'), { recursive: true });
    writeFileSync(join(reports, 'mobile', 'findings.jsonl'), '{"kind":"crash"}\n');
    const result = await gateRun(s);
    assert.equal((result.data as Verdict).tests?.total, 2);
    assert.ok(!existsSync(join(reports, 'junit', 'maestro-android-pixel-34-gone.xml')));
    assert.deepEqual(findings(s), []);
  });
});

describe('mobile: vgate doctor', () => {
  const run = async (s: Scenario, fix = false): Promise<Check[]> => {
    const result = await doctor(readProject(s.root), currentRuntime(), {
      service: s.service,
      env: 'local',
      fix,
      mobile: s.hooks,
    });
    return (result.data as { checks: Check[] }).checks.filter((c) => c.id.startsWith('service:cups:'));
  };
  const status = (checks: Check[], what: string) => checks.find((c) => c.id === `service:cups:${what}`)?.status;

  it('is ok on a ready Linux machine and skips (not fails) iOS', async () => {
    const s = scenario();
    const checks = await run(s);
    for (const what of ['flows', 'java', 'maestro', 'android-sdk', 'android-images', 'kvm'])
      assert.equal(status(checks, what), 'ok', what);
    assert.equal(status(checks, 'ios'), 'skipped');
    assert.match(checks.find((c) => c.id.endsWith(':ios'))!.detail, /macOS only/);
    assert.equal(checks.find((c) => c.id.endsWith(':java'))!.detail, 'openjdk version "17.0.9" 2023-10-17');
  });

  it('fails each missing piece with the fix that repairs it', async () => {
    const s = scenario();
    s.world.java = 'openjdk version "11.0.21" 2023-10-17';
    s.world.maestroOnPath = '1.39.0';
    rmSync(join(s.sdk, 'system-images'), { recursive: true });
    s.hooks.kvm = () => false;
    const checks = await run(s);
    const get = (what: string) => checks.find((c) => c.id === `service:cups:${what}`)!;
    assert.equal(get('java').status, 'fail');
    assert.match(get('java').detail, /Maestro needs Java >= 17/);
    assert.equal(get('maestro').status, 'fail');
    assert.match(get('maestro').detail, /Maestro 1\.39\.0 is on PATH, but vgate runs flows with 2\.12\.1 only/);
    assert.equal(get('maestro').autofix, true);
    assert.equal(get('android-images').status, 'fail');
    assert.match(get('android-images').detail, /system-images;android-34;google_apis;x86_64/);
    assert.equal(get('android-images').autofix, true);
    assert.equal(get('kvm').status, 'fail');

    s.world.java = undefined;
    assert.match((await run(s)).find((c) => c.id.endsWith(':java'))!.detail, /Java is not installed/);
    s.hooks.env = {};
    const noSdk = await run(s);
    assert.equal(status(noSdk, 'android-sdk'), 'fail');
    assert.match(noSdk.find((c) => c.id.endsWith(':android-sdk'))!.detail, /ANDROID_HOME is not set/);
    assert.equal(
      noSdk.find((c) => c.id.endsWith(':android-images')),
      undefined,
    );
  });

  it('--fix installs Maestro into the cache and the missing system image, and then they are ok', async () => {
    const s = scenario();
    s.world.maestroOnPath = undefined;
    rmSync(join(s.sdk, 'system-images'), { recursive: true });
    assert.equal(status(await run(s), 'maestro'), 'fail');
    const checks = await run(s, true);
    assert.equal(status(checks, 'maestro'), 'ok');
    assert.equal(status(checks, 'android-images'), 'ok');
    assert.ok(existsSync(join(s.root, 'maestro-cache', 'maestro', '2.12.1', 'maestro', 'bin', 'maestro')));
    assert.ok(s.world.calls.some((c) => c.endsWith('sdkmanager system-images;android-34;google_apis;x86_64')));
    assert.ok(s.world.calls.some((c) => c.includes('releases/download/cli-2.12.1/maestro.zip')));
  });

  it('--fix installs the missing SDK packages (emulator) with sdkmanager when the command-line tools are there', async () => {
    const s = scenario();
    rmSync(join(s.sdk, 'emulator'), { recursive: true, force: true });
    const before = (await run(s)).find((c) => c.id === 'service:cups:android-sdk')!;
    assert.equal(before.status, 'fail');
    assert.match(before.detail, /incomplete: emulator/);
    const after = await run(s, true);
    assert.equal(status(after, 'android-sdk'), 'ok');
    assert.ok(s.world.calls.some((c) => c.endsWith('sdkmanager emulator')));
  });

  it('on macOS checks the simulator device types and runtimes', async () => {
    const s = scenario({ platform: 'darwin', arch: 'arm64' });
    assert.equal(status(await run(s), 'ios'), 'ok');
    s.world.iosDeviceTypes = ['iPhone 14'];
    const missingType = (await run(s)).find((c) => c.id.endsWith(':ios'))!;
    assert.equal(missingType.status, 'fail');
    assert.match(missingType.detail, /iphone-15: no device type "iPhone 15"/);
    s.world.iosDeviceTypes = ['iPhone 15'];
    s.world.iosRuntimes = [];
    assert.match((await run(s)).find((c) => c.id.endsWith(':ios'))!.detail, /no iOS runtime is installed/);
  });
});

describe('mobile: vgate push labels the screenshots', () => {
  it('names a flow output file by flow, platform and device', () => {
    assert.equal(mobileTestOf('test-results/mobile/android-pixel-34/login/shot-0.png'), 'login [android pixel-34]');
    assert.equal(mobileTestOf('test-results/mobile/ios-iphone-15/order/sub/shot.png'), 'order [ios iphone-15]');
    assert.equal(mobileTestOf('test-results/api/some-test/shot.png'), undefined);
    assert.equal(mobileTestOf('test-results/mobile/windows-pc/login/shot.png'), undefined);
  });

  it('collects the screenshots with their labels and findings.jsonl as a report', () => {
    const reports = temp();
    const write = (path: string, text: string) => {
      mkdirSync(join(reports, path, '..'), { recursive: true });
      writeFileSync(join(reports, path), text);
    };
    write(
      'verdict.json',
      JSON.stringify({
        schema: 'vgate.verdict/1',
        service: 'cups',
        verdict: 'pass',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    );
    write('test-results/mobile/android-pixel-34/login/shot-0.png', 'png');
    write('test-results/mobile/ios-iphone-15/login/shot-0.png', 'png');
    write('mobile/findings.jsonl', '{"kind":"crash"}\n');
    write(
      'junit/maestro-android-pixel-34-login.xml',
      '<testsuites><testsuite><testcase name="login"/></testsuite></testsuites>',
    );
    const { candidates } = collect(reports);
    assert.equal(candidates.length, 1);
    const artifacts = Object.fromEntries(candidates[0].artifacts.map((a) => [a.rel, [a.kind, a.test]]));
    assert.deepEqual(artifacts['test-results/mobile/android-pixel-34/login/shot-0.png'], [
      'screenshot',
      'login [android pixel-34]',
    ]);
    assert.deepEqual(artifacts['test-results/mobile/ios-iphone-15/login/shot-0.png'], [
      'screenshot',
      'login [ios iphone-15]',
    ]);
    assert.deepEqual(artifacts['mobile/findings.jsonl'], ['report', undefined]);
    assert.deepEqual(artifacts['junit/maestro-android-pixel-34-login.xml'], ['junit', undefined]);
  });
});
