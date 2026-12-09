/**
 * The M3 contract for mobile services (docs/mobile.md): the parsed `mobile:` block of service.yaml, the findings the
 * gate records per flow, and the verdict's `mobile` facts. Shared by the parser (framework/config.ts), the device and
 * Maestro driver (framework/mobile/*), the gate (cli/gate.ts), push (cli/push.ts) and the dashboard (which renders
 * `Verdict.mobile`). Change it only with docs/mobile.md.
 */

export const MOBILE_PLATFORMS = ['android', 'ios'] as const;
export type MobilePlatform = (typeof MOBILE_PLATFORMS)[number];

/** The reason of a real device that the run did not select: hardware is opt-in, so this is not a gap in the gate. */
export const HARDWARE_NOT_SELECTED = 'hardware not selected';

/** A device name: unique within its platform, used in AVD/simulator names, report paths and labels. */
export const DEVICE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A Maestro flow's name: its file name without `.yaml`/`.yml`. */
export const FLOW_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface AndroidDevice {
  name: string;
  /** API level of the system image, e.g. 34. */
  api: number;
  /** avdmanager device profile; default `pixel_7`. */
  profile: string;
}

/**
 * A real Android phone (or Android-based terminal) attached to the machine that runs the gate (docs/mobile.md, "Real
 * devices (M8)"). The `name` is a DEVICE_NAME, unique across the platform's `devices` and `hardware`.
 */
export interface AndroidHardware {
  name: string;
  match: {
    /** Exact `ro.product.model`. */
    model: string;
    /** Exact `ro.product.manufacturer`, compared without regard to case. */
    manufacturer?: string;
    /** Smallest Android major version (`ro.build.version.release`). */
    minOs?: number;
  };
}

export interface IosDevice {
  name: string;
  /** simctl device type, e.g. `iPhone 15`. */
  type: string;
  /** simctl runtime, e.g. `iOS-17-5`; absent: the newest installed. */
  runtime?: string;
}

export interface MobilePlatformConfig<D, H = never> {
  /** Android applicationId / iOS bundle identifier. */
  appId: string;
  /** The built app (`.apk` file or `.app` directory), absolute, inside the service directory. */
  app: string;
  /** Run in the service directory by `vgate up` when `app` is missing. */
  build?: string;
  /** Emulators and simulators vgate creates: they run on every gate. */
  devices: D[];
  /** Real devices (Android only): they run only when hardware is selected (`--hardware`). Empty when none. */
  hardware?: H[];
}

export const A11Y_RULES = ['labels', 'touchTargets'] as const;
export type A11yRule = (typeof A11Y_RULES)[number];

export const FINDING_KINDS = ['crash', 'anr', 'a11y'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

export interface MobileConfig {
  /** Absolute directory of the Maestro flows; default `<service>/flows`. */
  flows: string;
  /** Default `en_US`. */
  locale: string;
  /** IANA time zone; default `UTC`. */
  timezone: string;
  android?: MobilePlatformConfig<AndroidDevice, AndroidHardware>;
  ios?: MobilePlatformConfig<IosDevice>;
  /** Enabled accessibility rules (both by default, minus `disable`). */
  a11y: { labels: boolean; touchTargets: boolean; disable: string[] };
  /** Finding kinds that fail the verdict (besides a11y, which fails per enabled rule); default `['crash', 'anr']`. */
  failOn: Array<'crash' | 'anr'>;
}

/** One line of `reports/mobile/findings.jsonl`. */
export interface MobileFinding {
  platform: MobilePlatform;
  device: string;
  flow: string;
  kind: FindingKind;
  /** The a11y rule (kind `a11y`). */
  rule?: A11yRule;
  /** One line, printable, at most 500 characters: never a whole log. */
  message: string;
  /** The element an a11y finding is about: its id, text or class, and bounds. */
  element?: { id?: string; text?: string; className?: string; bounds?: [number, number, number, number] };
}

export type FlowResult = 'pass' | 'fail' | 'error';

/** The verdict's `mobile` facts (cli/gate.ts Verdict.mobile). */
export interface MobileFacts {
  devices: Array<{
    platform: MobilePlatform;
    name: string;
    /** Model and OS version as the device reports them, e.g. `sdk_gphone64_x86_64`, `14`; empty when not run. */
    model: string;
    os: string;
    /** False when the platform could not run on this machine (iOS on Linux) or the device did not boot. */
    ran: boolean;
    /**
     * True when the platform is unsupported on this machine or unselected via VGATE_MOBILE_PLATFORMS (not a failure),
     * or when a real device was not selected (`hardware: true`, reason `hardware not selected`: hardware is opt-in).
     */
    skipped?: true;
    /** Why it did not run. */
    reason?: string;
    /** A real device (M8), not an emulator or simulator. */
    hardware?: true;
    /** `ro.product.manufacturer`, a real device that ran. */
    manufacturer?: string;
    /** `ro.build.fingerprint`, a real device that ran. */
    build?: string;
    /** The device's serial as the first 12 hex digits of its SHA-256: never the serial itself. */
    serial?: string;
    /** Android API level (`ro.build.version.sdk`), a real device that ran. */
    api?: number;
  }>;
  /** Per device that ran, each flow and its result. */
  flows: Array<{ platform: MobilePlatform; device: string; flow: string; result: FlowResult; screenshots: number }>;
  crashes: number;
  anrs: number;
  /** Count of a11y findings of enabled rules. */
  a11y: number;
  /** The first findings (at most 20), for the dashboard and the PR summary. */
  findings: MobileFinding[];
  /** What the driver could not check or had to skip (an unreadable hierarchy, a capped finding list), one line each. */
  notes?: string[];
}
