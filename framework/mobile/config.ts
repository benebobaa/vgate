/**
 * The `mobile:` block of a service.yaml (docs/mobile.md): parsed into MobileConfig (types.ts), with every rule the doc
 * states. Throws on anything it would have to guess, with an error that names the key.
 */
import { lstatSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  A11Y_RULES,
  DEVICE_NAME,
  type AndroidDevice,
  type AndroidHardware,
  type IosDevice,
  type MobileConfig,
  type MobilePlatformConfig,
} from './types.ts';

type Raw = Record<string, unknown>;

const isMapping = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);

function fail(where: string, message: string): never {
  throw new Error(`${where}: ${message}`);
}

/** Rejects a key nobody reads: a misspelt `failon` must not leave the default in force unnoticed. */
function onlyKeys(raw: Raw, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) fail(`${where}.${key}`, `unknown key (expected one of: ${allowed.join(', ')})`);
  }
}

function mapping(value: unknown, where: string): Raw {
  if (!isMapping(value)) fail(where, 'must be a mapping');
  return value;
}

function str(value: unknown, where: string, fallback?: string): string {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || value.trim() === '') fail(where, 'must be a non-empty string');
  return value;
}

function bool(value: unknown, where: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') fail(where, 'must be true or false');
  return value;
}

const LOCALE = /^[a-z]{2,3}(?:[_-][A-Za-z]{2,4})?(?:[_-][A-Za-z0-9]{2,8})?$/;
/** Android applicationId and iOS bundle identifier alike: letters, digits, dots, dashes, underscores. */
const APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const RUNTIME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

function timezone(value: unknown, where: string): string {
  const tz = str(value, where, 'UTC');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    fail(where, `"${tz}" is not an IANA time zone (e.g. Asia/Jakarta, UTC)`);
  }
  return tz;
}

/** A path under the service directory: never outside it, never through a link. Returns it absolute. */
export function insideService(dir: string, value: string, where: string, mustNotBeLink: boolean): string {
  if (isAbsolute(value)) fail(where, `"${value}" must be relative to the service directory`);
  const abs = resolve(dir, value);
  const rel = relative(dir, abs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    fail(where, `"${value}" is outside the service directory`);
  if (mustNotBeLink) {
    // Every component from the service directory down: a link anywhere on the way could lead outside it.
    let at = dir;
    for (const part of rel.split(sep)) {
      at = resolve(at, part);
      let stat;
      try {
        stat = lstatSync(at);
      } catch {
        return abs; // not built yet: `vgate up` builds it, and checks again then
      }
      if (stat.isSymbolicLink()) fail(where, `"${value}" goes through a link (${part}); links are refused`);
    }
  }
  return abs;
}

function deviceName(value: unknown, where: string, seen: Set<string>): string {
  const name = str(value, `${where}.name`);
  if (!DEVICE_NAME.test(name))
    fail(`${where}.name`, `"${name}" must match ${DEVICE_NAME.source} (lowercase letters, digits and dashes)`);
  if (seen.has(name)) fail(`${where}.name`, `"${name}" is used twice on this platform`);
  seen.add(name);
  return name;
}

interface HardwareParser<H> {
  parse: (raw: Raw, where: string, seen: Set<string>) => H;
}

function platform<D, H = never>(
  raw: unknown,
  dir: string,
  where: string,
  extension: '.apk' | '.app',
  device: (raw: Raw, where: string, seen: Set<string>) => D,
  hardware?: HardwareParser<H>,
): MobilePlatformConfig<D, H> {
  const p = mapping(raw, where);
  if (!hardware && p.hardware !== undefined)
    fail(
      `${where}.hardware`,
      'real iPhones come through a device farm: Maestro has no official support for physical iOS devices, and vgate does not drive one',
    );
  onlyKeys(
    p,
    hardware ? ['appId', 'app', 'build', 'devices', 'hardware'] : ['appId', 'app', 'build', 'devices'],
    where,
  );
  const appId = str(p.appId, `${where}.appId`);
  if (!APP_ID.test(appId)) fail(`${where}.appId`, `"${appId}" is not an application id (letters, digits, . - _)`);
  const appPath = str(p.app, `${where}.app`);
  const app = insideService(dir, appPath, `${where}.app`, true);
  if (!app.endsWith(extension))
    fail(`${where}.app`, `"${appPath}" must be ${extension === '.apk' ? 'an .apk file' : 'an .app directory'}`);
  try {
    const stat = statSync(app);
    if (extension === '.apk' ? !stat.isFile() : !stat.isDirectory())
      fail(`${where}.app`, `"${appPath}" must be ${extension === '.apk' ? 'a file' : 'a directory'}`);
  } catch (error) {
    if (!(error as NodeJS.ErrnoException).code) throw error;
    // Missing is fine: `build` produces it.
  }
  const build = p.build === undefined ? undefined : str(p.build, `${where}.build`);
  if (p.hardware !== undefined && !Array.isArray(p.hardware))
    fail(`${where}.hardware`, 'must be a list of real devices');
  const hardwareRaw: unknown[] = Array.isArray(p.hardware) ? p.hardware : [];
  // A service that is all real devices has no emulators to list.
  if ((!Array.isArray(p.devices) || p.devices.length === 0) && hardwareRaw.length === 0)
    fail(`${where}.devices`, `must list at least one device${hardware ? ' (or a hardware entry)' : ''}`);
  if (p.devices !== undefined && !Array.isArray(p.devices)) fail(`${where}.devices`, 'must be a list');
  const seen = new Set<string>();
  const devices = ((p.devices as unknown[] | undefined) ?? []).map((d: unknown, i) =>
    device(mapping(d, `${where}.devices[${i}]`), `${where}.devices[${i}]`, seen),
  );
  const result: MobilePlatformConfig<D, H> = { appId, app, build, devices };
  if (hardware)
    result.hardware = hardwareRaw.map((h, i) =>
      hardware.parse(mapping(h, `${where}.hardware[${i}]`), `${where}.hardware[${i}]`, seen),
    );
  return result;
}

const android = (raw: Raw, where: string, seen: Set<string>): AndroidDevice => {
  onlyKeys(raw, ['name', 'api', 'profile'], where);
  const name = deviceName(raw.name, where, seen);
  const api = raw.api;
  if (typeof api !== 'number' || !Number.isInteger(api) || api < 21 || api > 99)
    fail(`${where}.api`, 'must be an Android API level, an integer such as 34');
  const profile = str(raw.profile, `${where}.profile`, 'pixel_7');
  if (!PROFILE.test(profile)) fail(`${where}.profile`, `"${profile}" is not an avdmanager device profile id`);
  return { name, api, profile };
};

const printable = (text: string): boolean => text.length <= 100 && !CONTROL.test(text);

const androidHardware: HardwareParser<AndroidHardware> = {
  parse(raw, where, seen) {
    onlyKeys(raw, ['name', 'match'], where);
    const name = deviceName(raw.name, where, seen);
    if (raw.match === undefined) fail(`${where}.match`, 'is required: the model (and optionally manufacturer, minOs)');
    const match = mapping(raw.match, `${where}.match`);
    onlyKeys(match, ['model', 'manufacturer', 'minOs'], `${where}.match`);
    const model = str(match.model, `${where}.match.model`).trim();
    if (!printable(model)) fail(`${where}.match.model`, 'must be the exact ro.product.model, e.g. SM-A155F');
    const manufacturer =
      match.manufacturer === undefined ? undefined : str(match.manufacturer, `${where}.match.manufacturer`).trim();
    if (manufacturer !== undefined && !printable(manufacturer))
      fail(`${where}.match.manufacturer`, 'must be the ro.product.manufacturer, e.g. samsung');
    const minOs = match.minOs;
    if (minOs !== undefined && (typeof minOs !== 'number' || !Number.isInteger(minOs) || minOs < 1 || minOs > 99))
      fail(`${where}.match.minOs`, 'must be an Android major version, an integer such as 14');
    return {
      name,
      match: {
        model,
        ...(manufacturer !== undefined ? { manufacturer } : {}),
        ...(minOs !== undefined ? { minOs } : {}),
      },
    };
  },
};

const ios = (raw: Raw, where: string, seen: Set<string>): IosDevice => {
  onlyKeys(raw, ['name', 'type', 'runtime'], where);
  const name = deviceName(raw.name, where, seen);
  const type = str(raw.type, `${where}.type`);
  if (CONTROL.test(type) || type.trimStart().startsWith('-'))
    fail(`${where}.type`, 'must be a simctl device type such as "iPhone 15"');
  const runtime = raw.runtime === undefined ? undefined : str(raw.runtime, `${where}.runtime`);
  if (runtime !== undefined && !RUNTIME.test(runtime))
    fail(`${where}.runtime`, `"${runtime}" is not a simctl runtime such as iOS-17-5`);
  return { name, type, runtime };
};

/** Parses `mobile:`; undefined when the service declares none. `serviceDir` is the absolute service directory. */
export function parseMobile(raw: unknown, serviceDir: string, where = 'service.yaml mobile'): MobileConfig | undefined {
  if (raw === undefined) return undefined;
  const m = mapping(raw, where);
  onlyKeys(m, ['flows', 'locale', 'timezone', 'android', 'ios', 'a11y', 'failOn'], where);

  if (m.android === undefined && m.ios === undefined)
    fail(where, 'declares no platform: add android: or ios: (at least one)');

  const flows = insideService(serviceDir, str(m.flows, `${where}.flows`, 'flows'), `${where}.flows`, true);
  const locale = str(m.locale, `${where}.locale`, 'en_US');
  if (!LOCALE.test(locale)) fail(`${where}.locale`, `"${locale}" is not a locale such as en_US or id_ID`);

  const a11yRaw = m.a11y === undefined ? {} : mapping(m.a11y, `${where}.a11y`);
  onlyKeys(a11yRaw, ['labels', 'touchTargets', 'disable'], `${where}.a11y`);
  const disable = a11yRaw.disable === undefined ? [] : a11yRaw.disable;
  if (!Array.isArray(disable) || disable.some((d) => typeof d !== 'string'))
    fail(`${where}.a11y.disable`, `must be a list of rule ids (${A11Y_RULES.join(', ')})`);
  for (const id of disable as string[])
    if (!(A11Y_RULES as readonly string[]).includes(id))
      fail(`${where}.a11y.disable`, `"${id}" is not a rule id (${A11Y_RULES.join(', ')})`);
  const off = new Set(disable as string[]);

  const failOnRaw = m.failOn === undefined ? ['crash', 'anr'] : m.failOn;
  if (!Array.isArray(failOnRaw)) fail(`${where}.failOn`, 'must be a list: crash, anr, both, or [] to only record them');
  for (const kind of failOnRaw)
    if (kind !== 'crash' && kind !== 'anr')
      fail(`${where}.failOn`, `"${String(kind)}" is not crash or anr (accessibility fails per enabled a11y rule)`);

  return {
    flows,
    locale,
    timezone: timezone(m.timezone, `${where}.timezone`),
    android:
      m.android === undefined
        ? undefined
        : platform(m.android, serviceDir, `${where}.android`, '.apk', android, androidHardware),
    ios: m.ios === undefined ? undefined : platform(m.ios, serviceDir, `${where}.ios`, '.app', ios),
    a11y: {
      labels: bool(a11yRaw.labels, `${where}.a11y.labels`, true) && !off.has('labels'),
      touchTargets: bool(a11yRaw.touchTargets, `${where}.a11y.touchTargets`, true) && !off.has('touchTargets'),
      disable: [...off],
    },
    failOn: [...new Set(failOnRaw as Array<'crash' | 'anr'>)],
  };
}
