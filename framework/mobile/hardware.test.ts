import assert from 'node:assert/strict';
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
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parse } from 'yaml';
import { parseMobile } from './config.ts';
import { buildFacts, hardwareNotSelected, hardwareSelectedIn, judgeMobile, mobileRanEverything } from './facts.ts';
import {
  acquireLock,
  currentHolder,
  describeHolder,
  hardwarePins,
  isEmulatorSerial,
  leaseLock,
  lockPath,
  matchHardware,
  maskSerial,
  parseAdbDevicesLong,
  recordRestore,
  releaseLock,
  serialHash,
  type DeviceLock,
  type HardwareProps,
} from './hardware.ts';
import { mobileCoverage } from './coverage.ts';
import { HARDWARE_NOT_SELECTED, type AndroidHardware, type MobileFacts } from './types.ts';

const dirs: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-hardware-'));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const ANDROID = `
android:
  appId: com.example.cups
  app: app/app-debug.apk
  devices:
    - { name: pixel-34, api: 34 }
  hardware:
    - name: galaxy-a15
      match:
        model: SM-A155F
        manufacturer: samsung
        minOs: 14
`;

const mobile = (yaml: string) => parseMobile(parse(yaml), temp(), 'cups service.yaml mobile');
const refuses = (yaml: string, message: RegExp) => assert.throws(() => mobile(yaml), message);

describe('hardware: the mobile.android.hardware block', () => {
  it('parses the contract of the brief', () => {
    const cfg = mobile(ANDROID)!;
    assert.deepEqual(cfg.android?.hardware, [
      { name: 'galaxy-a15', match: { model: 'SM-A155F', manufacturer: 'samsung', minOs: 14 } },
    ]);
    assert.deepEqual(cfg.android?.devices, [{ name: 'pixel-34', api: 34, profile: 'pixel_7' }]);
  });

  it('keeps model alone as the only required key, and lets a service be all real devices', () => {
    const cfg = mobile(
      `android:\n  appId: a.b\n  app: app.apk\n  hardware:\n    - { name: tab, match: { model: SM-X110 } }\n`,
    )!;
    assert.deepEqual(cfg.android?.devices, []);
    assert.deepEqual(cfg.android?.hardware, [{ name: 'tab', match: { model: 'SM-X110' } }]);
  });

  it('has no hardware by default, and still needs a device of some kind', () => {
    const cfg = mobile(`android:\n  appId: a.b\n  app: app.apk\n  devices: [{ name: p, api: 34 }]\n`)!;
    assert.deepEqual(cfg.android?.hardware, []);
    refuses(`android:\n  appId: a.b\n  app: app.apk\n  hardware: []\n`, /devices: must list at least one device/);
  });

  it('refuses ios.hardware: real iPhones come through a device farm', () => {
    refuses(
      `ios:\n  appId: a.b\n  app: Cups.app\n  devices: [{ name: i, type: iPhone 15 }]\n  hardware: [{ name: x, match: { model: iPhone } }]\n`,
      /mobile\.ios\.hardware: real iPhones come through a device farm: Maestro has no official support for physical iOS/,
    );
  });

  it('refuses what it would have to guess, naming the key', () => {
    const hw = (entry: string) => `android:\n  appId: a.b\n  app: app.apk\n  hardware:\n    - ${entry}\n`;
    refuses(hw('{ name: a, match: {} }'), /hardware\[0\]\.match\.model: must be a non-empty string/);
    refuses(hw('{ name: a }'), /hardware\[0\]\.match: is required/);
    refuses(hw('{ name: A_B, match: { model: x } }'), /hardware\[0\]\.name: "A_B" must match/);
    refuses(hw('{ name: a, match: { model: x, minOS: 14 } }'), /match\.minOS: unknown key/);
    refuses(hw('{ name: a, match: { model: x, minOs: "14" } }'), /match\.minOs: must be an Android major version/);
    refuses(hw('{ name: a, match: { model: x, minOs: 14.5 } }'), /match\.minOs: must be an Android major version/);
    refuses(hw('{ name: a, match: { model: x }, serial: abc }'), /hardware\[0\]\.serial: unknown key/);
    refuses(
      `android:\n  appId: a.b\n  app: app.apk\n  hardware: nope\n`,
      /mobile\.android\.hardware: must be a list of real devices/,
    );
  });

  it('keeps a name unique across the emulators and the real devices of the platform', () => {
    refuses(
      `android:\n  appId: a.b\n  app: app.apk\n  devices: [{ name: p, api: 34 }]\n  hardware: [{ name: p, match: { model: x } }]\n`,
      /hardware\[0\]\.name: "p" is used twice on this platform/,
    );
    refuses(
      `android:\n  appId: a.b\n  app: app.apk\n  hardware:\n    - { name: p, match: { model: x } }\n    - { name: p, match: { model: y } }\n`,
      /hardware\[1\]\.name: "p" is used twice on this platform/,
    );
  });
});

describe('hardware: adb devices -l', () => {
  it('reads the long format with its states, daemon banner and the "no permissions" line', () => {
    // adb's own format: https://android.googlesource.com/platform/packages/modules/adb (list_devices, `-l`).
    const out = [
      '* daemon not running; starting now at tcp:5037',
      '* daemon started successfully',
      'List of devices attached',
      'R58M12ABCDE            device usb:1-1 product:a15nsxx model:SM_A155F device:a15 transport_id:1',
      'ZY22XXXXXXXX           unauthorized usb:1-2 transport_id:2',
      '0123456789ABCDEF       offline usb:1-3 transport_id:3',
      'emulator-5554          device product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:4',
      '192.168.1.5:5555       device product:a15 model:SM_A155F device:a15 transport_id:5',
      'FEDCBA9876543210       no permissions (user in plugdev group; are your udev rules wrong?); see [http://developer.android.com/tools/device.html] usb:1-4',
      '',
    ].join('\n');
    assert.deepEqual(parseAdbDevicesLong(out), [
      { serial: 'R58M12ABCDE', state: 'device' },
      { serial: 'ZY22XXXXXXXX', state: 'unauthorized' },
      { serial: '0123456789ABCDEF', state: 'offline' },
      { serial: 'emulator-5554', state: 'device' },
      { serial: '192.168.1.5:5555', state: 'device' },
      { serial: 'FEDCBA9876543210', state: 'no permissions' },
    ]);
    assert.deepEqual(parseAdbDevicesLong('error: no devices/emulators found\n'), []);
    assert.equal(isEmulatorSerial('emulator-5554'), true);
    assert.equal(isEmulatorSerial('R58M12ABCDE'), false);
  });

  it('masks a serial wherever an adb message names it', () => {
    const masked = maskSerial("error: device 'R58M12ABCDE' not found", 'R58M12ABCDE');
    assert.equal(masked, `error: device 'serial:${serialHash('R58M12ABCDE')}' not found`);
    assert.equal(serialHash('R58M12ABCDE').length, 12);
    assert.doesNotMatch(masked, /R58M12ABCDE/);
  });
});

describe('hardware: matching a device to an entry', () => {
  const entry: AndroidHardware = {
    name: 'galaxy-a15',
    match: { model: 'SM-A155F', manufacturer: 'samsung', minOs: 14 },
  };
  const props: HardwareProps = {
    model: 'SM-A155F',
    manufacturer: 'samsung',
    release: '14',
    sdk: 34,
    fingerprint: 'x',
  };

  it('matches on the exact model, the manufacturer without regard to case, and the minimum Android version', () => {
    assert.equal(matchHardware(entry, props), undefined);
    assert.equal(matchHardware(entry, { ...props, manufacturer: 'Samsung' }), undefined);
    assert.equal(matchHardware(entry, { ...props, release: '15' }), undefined);
    assert.match(
      matchHardware(entry, { ...props, model: 'SM-A155' }) ?? '',
      /model is SM-A155, galaxy-a15 wants SM-A155F/,
    );
    assert.match(matchHardware(entry, { ...props, model: 'sm-a155f' }) ?? '', /model is sm-a155f/);
    assert.match(matchHardware(entry, { ...props, manufacturer: 'xiaomi' }) ?? '', /manufacturer is xiaomi/);
    assert.match(matchHardware(entry, { ...props, release: '13' }) ?? '', /Android 13, galaxy-a15 wants 14 or newer/);
    assert.match(matchHardware(entry, { ...props, release: 'VanillaIceCream' }) ?? '', /is not a number/);
  });

  it('asks nothing it was not told: only the model is required', () => {
    const bare: AndroidHardware = { name: 'tab', match: { model: 'SM-A155F' } };
    assert.equal(matchHardware(bare, { ...props, manufacturer: 'whoever', release: '9' }), undefined);
  });
});

describe('hardware: VGATE_ANDROID_HARDWARE pins', () => {
  const entries = [{ name: 'a' }, { name: 'b' }];
  it('reads name=serial pairs, and one bare serial for a single entry', () => {
    assert.deepEqual(
      [...hardwarePins({ VGATE_ANDROID_HARDWARE: 'a=SER1, b=SER2' }, entries)],
      [
        ['a', 'SER1'],
        ['b', 'SER2'],
      ],
    );
    assert.deepEqual([...hardwarePins({ VGATE_ANDROID_HARDWARE: 'SER1' }, [{ name: 'a' }])], [['a', 'SER1']]);
    assert.equal(hardwarePins({}, entries).size, 0);
  });
  it('refuses what it cannot place', () => {
    assert.throws(() => hardwarePins({ VGATE_ANDROID_HARDWARE: 'SER1' }, entries), /names no entry/);
    assert.throws(
      () => hardwarePins({ VGATE_ANDROID_HARDWARE: 'c=SER1' }, entries),
      /"c" is not a declared hardware entry/,
    );
    assert.throws(() => hardwarePins({ VGATE_ANDROID_HARDWARE: 'a=' }, entries), /a= has no serial/);
    assert.throws(() => hardwarePins({ VGATE_ANDROID_HARDWARE: 'a=emulator-5554' }, entries), /pinned to an emulator/);
    assert.throws(() => hardwarePins({ VGATE_ANDROID_HARDWARE: 'a=S,b=S' }, entries), /same device/);
  });
});

describe('hardware: the lock on a device', () => {
  const alive = new Set<number>([100, 200]);
  const env = (dir: string, now = Date.now()) => ({ dir, alive: (pid: number) => alive.has(pid), now: () => now });
  const record = (over: Partial<DeviceLock> = {}): DeviceLock => ({
    pid: 100,
    startedAt: '2026-12-09T10:00:00.000Z',
    service: 'cups',
    lease: 'lease-1',
    ...over,
  });

  it('is created with O_EXCL under android-<first 12 hex of sha256(serial)>.lock, holding pid, time and service', () => {
    const dir = temp();
    const got = acquireLock(env(dir), 'R58M12ABCDE', record());
    assert.deepEqual(got, { ok: true });
    const file = join(dir, `android-${serialHash('R58M12ABCDE')}.lock`);
    assert.equal(lockPath(dir, 'R58M12ABCDE'), file);
    assert.match(file, /android-[0-9a-f]{12}\.lock$/);
    const held = JSON.parse(readFileSync(file, 'utf8')) as DeviceLock;
    assert.equal(held.pid, 100);
    assert.equal(held.service, 'cups');
    assert.equal(held.startedAt, '2026-12-09T10:00:00.000Z');
    // The serial is not in the file, nor in its name.
    assert.doesNotMatch(readFileSync(file, 'utf8') + file, /R58M12ABCDE/);
    assert.equal(statSync(file).mode & 0o077, 0, 'private to the user');
  });

  it('is never taken from a live process, and says who holds it', () => {
    const dir = temp();
    acquireLock(env(dir), 'S1', record());
    const second = acquireLock(env(dir), 'S1', record({ pid: 200, service: 'orders', lease: 'lease-2' }));
    assert.equal(second.ok, false);
    assert.equal((second as { holder: DeviceLock }).holder.service, 'cups');
    assert.equal(currentHolder(env(dir), 'S1') !== undefined, true);
  });

  it('is taken over when its process is gone, and the takeover says whose it was', () => {
    const dir = temp();
    acquireLock(env(dir), 'S1', record({ pid: 999 })); // 999 is not alive
    const second = acquireLock(env(dir), 'S1', record({ pid: 200, service: 'orders', lease: 'lease-2' }));
    assert.equal(second.ok, true);
    assert.equal((second as { tookOver?: DeviceLock }).tookOver?.pid, 999);
    assert.equal((JSON.parse(readFileSync(lockPath(dir, 'S1'), 'utf8')) as DeviceLock).service, 'orders');
    assert.equal(currentHolder(env(temp()), 'S1'), undefined);
  });

  it('becomes a lease that outlives its process while the state still lists the device, and is stale when it does not', () => {
    const dir = temp();
    const hash = serialHash('S1');
    const state = join(temp(), 'cups.mobile.json');
    acquireLock(env(dir), 'S1', record({ pid: 999 }));
    // Leasing a lock that is not ours fails.
    assert.throws(() => leaseLock(env(dir), 'S1', 'other', state), /no longer this gate's/);
    mkdirSync(join(state, '..'), { recursive: true });
    writeFileSync(
      state,
      JSON.stringify({ devices: [{ hardware: true, serial: hash, lease: 'lease-1', name: 'galaxy-a15' }] }),
    );
    leaseLock(env(dir), 'S1', 'lease-1', state);
    // pid 999 is gone, yet the lease holds: a gate or a down is a later process.
    const blocked = acquireLock(env(dir), 'S1', record({ pid: 200, lease: 'lease-2' }));
    assert.equal(blocked.ok, false);
    assert.match(JSON.stringify((blocked as { holder: DeviceLock }).holder), /"state"/);
    // The state no longer lists it (a down removed it, the checkout is gone): the lease is stale.
    writeFileSync(state, JSON.stringify({ devices: [] }));
    const taken = acquireLock(env(dir), 'S1', record({ pid: 200, lease: 'lease-2' }));
    assert.equal(taken.ok, true);
  });

  it('is released only by its owner', () => {
    const dir = temp();
    acquireLock(env(dir), 'S1', record());
    releaseLock(env(dir), 'S1', 'somebody-else');
    assert.equal(existsSync(lockPath(dir, 'S1')), true);
    releaseLock(env(dir), 'S1', 'lease-1');
    assert.equal(existsSync(lockPath(dir, 'S1')), false);
    // Releasing what is not there is not an error.
    releaseLock(env(dir), 'S1', 'lease-1');
  });

  it("is never taken when it cannot be read, however old: it may hold the owner's original settings", () => {
    const dir = temp();
    const file = lockPath(dir, 'S1');
    mkdirSync(dir, { recursive: true });
    for (const text of ['', '{"pid": 999', '{"pid":999,"service":"cups","lease":"l","restore":{"settings":{"a":1}}}']) {
      writeFileSync(file, text);
      const old = new Date(Date.now() - 86_400_000);
      utimesSync(file, old, old);
      const got = acquireLock(env(dir), 'S1', record());
      assert.equal(got.ok, false, text);
      assert.equal((got as { holder: unknown }).holder, 'unreadable');
      assert.equal(readFileSync(file, 'utf8'), text, 'left exactly as it was');
    }
    assert.match(
      describeHolder('unreadable', file),
      /cannot be read \(.*android-[0-9a-f]{12}\.lock\).*delete the file/,
    );
  });

  it('is written whole: a lock never exists half-written, and no temp file stays behind', () => {
    const dir = temp();
    acquireLock(env(dir), 'S1', record({ restore: { settings: { a: '1.0', b: null }, appLocale: 'id-ID' } }));
    assert.deepEqual(
      readdirSync(dir).filter((f) => !f.endsWith('.lock')),
      [],
    );
    assert.deepEqual((JSON.parse(readFileSync(lockPath(dir, 'S1'), 'utf8')) as DeviceLock).restore, {
      settings: { a: '1.0', b: null },
      appLocale: 'id-ID',
    });
  });

  it('keeps the record of the original settings through the lease, hands it to whoever takes a stale lock, and drops it on release', () => {
    const dir = temp();
    const restore = { settings: { window_animation_scale: '1.0', stay_on_while_plugged_in: null }, appLocale: 'id-ID' };
    acquireLock(env(dir), 'S1', record({ pid: 999 }));
    recordRestore(env(dir), 'S1', 'lease-1', restore);
    assert.deepEqual((JSON.parse(readFileSync(lockPath(dir, 'S1'), 'utf8')) as DeviceLock).restore, restore);
    // Recording for a lock that is not ours fails: nothing is written.
    assert.throws(() => recordRestore(env(dir), 'S1', 'other', { settings: {} }), /no longer this gate's/);
    const state = join(temp(), 'cups.mobile.json');
    leaseLock(env(dir), 'S1', 'lease-1', state);
    const leased = JSON.parse(readFileSync(lockPath(dir, 'S1'), 'utf8')) as DeviceLock;
    assert.equal(leased.state, state);
    assert.deepEqual(leased.restore, restore, 'the lease rewrite keeps it');
    // The state does not exist: the lease is stale. The next holder gets the record, in the same write that takes the lock.
    const next = acquireLock(env(dir), 'S1', record({ pid: 200, lease: 'lease-2' }));
    assert.equal(next.ok, true);
    assert.deepEqual((next as { tookOver?: DeviceLock }).tookOver?.restore, restore);
    const now = JSON.parse(readFileSync(lockPath(dir, 'S1'), 'utf8')) as DeviceLock;
    assert.equal(now.lease, 'lease-2');
    assert.deepEqual(now.restore, restore, 'carried into the new lock');
    // A lock without a record stays without one.
    releaseLock(env(dir), 'S1', 'lease-2');
    assert.equal(existsSync(lockPath(dir, 'S1')), false, 'the record goes with the lock');
    acquireLock(env(dir), 'S1', record({ pid: 999 }));
    const plain = acquireLock(env(dir), 'S1', record({ pid: 200, lease: 'lease-3' }));
    assert.equal((JSON.parse(readFileSync(lockPath(dir, 'S1'), 'utf8')) as DeviceLock).restore, undefined);
    assert.equal(plain.ok, true);
  });

  it('says who holds a lease, in which state file, and how to free the phone', () => {
    const text = describeHolder({
      pid: 999,
      startedAt: '2026-12-09T10:00:00.000Z',
      service: 'cups',
      lease: 'l',
      state: '/work/shop/reports/stack/cups.mobile.json',
    });
    assert.match(text, /service cups since 2026-12-09T10:00:00.000Z/);
    assert.match(text, /listed in \/work\/shop\/reports\/stack\/cups\.mobile\.json/);
    assert.match(text, /`vgate down --hardware --service cups` run in that project/);
    assert.match(text, /or delete that state file once nobody uses it/);
  });
});

describe('hardware: facts and the verdict rules', () => {
  const real = (over: Partial<MobileFacts['devices'][number]> = {}): MobileFacts['devices'][number] => ({
    platform: 'android',
    name: 'galaxy-a15',
    model: 'SM-A155F',
    os: '14',
    ran: true,
    hardware: true,
    ...over,
  });
  const emulator: MobileFacts['devices'][number] = {
    platform: 'android',
    name: 'pixel-34',
    model: 'emu',
    os: '14',
    ran: true,
  };
  const notSelected = real({ ran: false, model: '', os: '', skipped: true, reason: HARDWARE_NOT_SELECTED });
  const passed = (device: string) => ({
    platform: 'android' as const,
    device,
    flow: 'login',
    result: 'pass' as const,
    screenshots: 1,
  });

  it('does not count a real device that was not selected as a gap, and counts one that was selected and did not run', () => {
    const without = buildFacts([emulator, notSelected], [passed('pixel-34')], []);
    assert.equal(hardwareNotSelected(notSelected), true);
    assert.equal(hardwareSelectedIn(without), false);
    assert.equal(mobileRanEverything(without), true, 'a PR gate without hardware stays complete');
    assert.equal(judgeMobile(without, { failOn: ['crash', 'anr'] }).pass, true);

    const failed = real({ ran: false, reason: 'no attached device serves galaxy-a15' });
    const selected = buildFacts([emulator, failed], [passed('pixel-34')], []);
    assert.equal(hardwareSelectedIn(selected), true);
    assert.equal(mobileRanEverything(selected), false);
    const judged = judgeMobile(selected, { failOn: ['crash', 'anr'] });
    assert.equal(judged.pass, false);
    assert.match(judged.reasons.join(), /android galaxy-a15 did not run: no attached device serves galaxy-a15/);
  });

  it('keeps an iOS device that was skipped a gap: only real devices are opt-in', () => {
    const ios = {
      platform: 'ios' as const,
      name: 'iphone-15',
      model: '',
      os: '',
      ran: false,
      skipped: true as const,
      reason: 'iOS simulators run on macOS only',
    };
    assert.equal(mobileRanEverything(buildFacts([emulator, ios], [passed('pixel-34')], [])), false);
  });

  it('demands every flow on a selected real device, like on an emulator', () => {
    const facts = buildFacts([emulator, real()], [passed('pixel-34'), passed('galaxy-a15')], []);
    const flows = [{ name: 'login' }, { name: 'order' }];
    const coverage = mobileCoverage(flows, facts);
    assert.equal(coverage.demanded, 4);
    assert.deepEqual(coverage.untested.sort(), [
      'order [android galaxy-a15]: not run',
      'order [android pixel-34]: not run',
    ]);
    // Not selected: not demanded.
    const off = mobileCoverage(flows, buildFacts([emulator, notSelected], [passed('pixel-34')], []));
    assert.equal(off.demanded, 2);
  });
});
