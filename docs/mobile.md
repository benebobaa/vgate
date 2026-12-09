# Mobile services

A mobile service is an app vgate drives the way a person does. On a clean emulator or simulator, vgate installs the
app fresh, runs its [Maestro](https://maestro.mobile.dev) flows, and records screenshots, crashes, ANRs and
accessibility problems as evidence. The verdict is the same signed, deterministic kind as for an API or a web app.
Nobody taps through a test plan by hand or pastes phone screenshots into a document.

```
vgate up --service cups     boots each device clean (animations off, locale, time zone), installs the app fresh
vgate gate --service cups   runs every flow on every device: JUnit, screenshots, crashes, ANRs, accessibility
vgate down --service cups   shuts the devices down and erases them
```

Android runs on emulators: Linux with KVM in CI, or macOS. iOS runs on simulators, macOS only. Appium may sit behind
the same interface later. Real Android phones plugged into the machine that runs the gate are opt-in
([Real devices](#real-devices-m8)); iOS device farms are not part of vgate yet.

## Declaring one

A service with a `mobile:` block is a mobile service. It has no `spec`, as a `ui:` service has none, and it cannot also
have `ui:`.

```yaml
# regression/cups/service.yaml
name: cups
mobile:
  flows: flows # Maestro flows (*.yaml), relative to the service; default flows
  locale: id_ID # default en_US
  timezone: Asia/Jakarta # default UTC
  android:
    appId: com.example.cups
    app: app/android/build/outputs/apk/debug/app-debug.apk # the built APK, relative to the service
    build: ./gradlew -p app/android assembleDebug # optional: `vgate up` runs it when the APK is missing
    devices:
      - name: pixel-34 # [a-z0-9-], unique within the platform
        api: 34 # Android API level of the system image
        profile: pixel_7 # an avdmanager device profile; default pixel_7
  ios:
    appId: com.example.cups
    app: app/ios/build/Build/Products/Debug-iphonesimulator/Cups.app
    build: xcodebuild -project app/ios/Cups.xcodeproj -scheme Cups -sdk iphonesimulator -derivedDataPath app/ios/build
    devices:
      - name: iphone-15
        type: iPhone 15 # a simctl device type
        runtime: iOS-17-5 # a simctl runtime; default the newest installed
  a11y:
    labels: true # every element that can be tapped has a text or accessibility label
    touchTargets: true # at least 48 dp (Android) or 44 pt (iOS) on both sides
    disable: [] # rule ids to switch off, each with a reason in the PR
  failOn: [crash, anr] # default both; an empty list records them without failing
```

- At least one platform. A platform may be declared but skipped on a machine that cannot run it (iOS on Linux):
  the gate then records it as `not run`, and a gate that skipped a declared platform is never `complete`.
- `app` must be a file (`.apk`) or a directory (`.app`) inside the service directory. Links are refused.
- The app's build output (Gradle's `build/` and `.gradle/`, Xcode's `build/` and a generated `.xcodeproj`) belongs
  in the project's `.prettierignore` and `.gitignore`. Otherwise the gate's `lint` step reads it.
- Environments (`environments.<name>`) work as for any service, and every service needs one: an app with no backend
  names any `baseUrl` (the example names `http://localhost:8099`), which it simply ignores. `baseUrl` is the API the app talks to. When the app
  needs a backend, the service's `environment:` (sealed dependencies) or `stack.sh` starts it, and vgate passes its URL
  to the app as the launch argument `VGATE_BASE_URL`. An Android emulator reaches the host at `10.0.2.2`; vgate
  rewrites `localhost` for it.

## What runs

### `vgate up`

For each declared platform this machine can run, and each device of it:

1. **Android.** Create the AVD `vgate-<service>-<device>` if missing (system image
   `system-images;android-<api>;google_apis;<arch>`, installed by `vgate doctor --fix`). Boot it headless with
   `-no-window -no-audio -no-boot-anim -wipe-data`. Wait for `sys.boot_completed`. Set all three animation scales to
   0, the locale and the time zone, and keep the screen on.
2. **iOS.** Create the simulator `vgate-<service>-<device>` if missing, erase it, boot it and wait for boot. Set the
   locale and the time zone, and turn animations off where simctl allows.
3. Build the app when `build` is set and the artifact is missing. Uninstall any previous install, then install the
   artifact fresh.

`VGATE_ANDROID_SERIAL` or `VGATE_IOS_UDID` (comma-separated `name=serial`) attaches to devices that are already
running, for example ones a CI action booted, instead of creating them. vgate still installs the app fresh and
applies the settings.

`VGATE_MOBILE_PLATFORMS` (comma-separated, e.g. `ios`) runs only those platforms on this machine, for `up`, `gate`,
`down` and `doctor` (unselected platforms are skipped and `--fix` installs nothing for them). A declared platform left
out is recorded as skipped (`not run`), so a single-platform verdict is partial and never `complete`. CI runs each
platform in its own job this way, and `vgate decide` merges the current per-platform verdicts for the same commit/tree:
the merged gate is complete when the union of devices that ran covers every declared device and every merged verdict
passed with all steps.

`vgate down` uninstalls the app, then shuts down and deletes only the devices `vgate up` created.

### `vgate gate`

The `test` step of a mobile service runs Maestro instead of Playwright, and runs each flow on its own so every flow is
judged separately. Each flow's header `appId` must match the platform's `appId` or `${VGATE_APP_ID}`; otherwise the flow
fails as an error before Maestro runs:

```
maestro --device <id> test <flow> --format junit --output reports/junit/maestro-<platform>__<device>__<flow>.xml \
  --test-output-dir reports/test-results/mobile/<platform>-<device>/<flow>/
```

After each flow, vgate collects:

- **Screenshots.** Maestro's `takeScreenshot` images, and the screenshot it takes on failure, under the flow's
  output directory.
- **Crashes and ANRs of the app.**
  - Android: the crash log buffer (`logcat -b crash`), and `ANR in <appId>` from the system log. The device's logs are
    cleared before each flow.
  - iOS: the app's crash reports written during the flow (`DiagnosticReports`, newer than the flow's start).
- **Accessibility of the screen the flow ended on.** The view hierarchy from `maestro hierarchy` is checked against
  the `a11y` rules. v1 checks only that last screen; see Limits.

Checks fail closed: if crash/ANR logs cannot be cleared or collected, or an enabled accessibility check cannot read the
view hierarchy (or Android screen density for `touchTargets`), that flow's result is `error` and fails the verdict.

The findings go to `reports/mobile/findings.jsonl`, one JSON object per line:
`{ platform, device, flow, kind: crash|anr|a11y, rule?, message, element? }`.

The verdict's `mobile` facts hold:

- `devices`: each device's platform, name, model, OS version, whether it ran, and `skipped: true` for unsupported or
  unselected platforms;
- `flows`: per device, each flow and its result;
- `crashes`, `anrs` and `a11y`: counts, plus the first findings.

The verdict passes only when:

- every runnable (supported and selected) device booted and installed the app (only unsupported or unselected platforms
  are skipped without failing);
- every flow passed on every device that ran;
- no finding of a kind in `failOn` was recorded;
- no `a11y` finding of an enabled rule was recorded;
- nothing else in the gate failed.

`complete` additionally needs every declared platform to have run (or, in `vgate decide`, merged current per-platform
verdicts whose union covers every declared device and all steps passed).

`coverage` for a mobile service checks two things: every flow under `flows/` ran on every device, and every flow
takes at least one screenshot.

### Guard

`vgate guard` treats mobile configuration and flows as expectations:

- Any change to `appId`, `app`, `build`, `locale`, `timezone`, or per-device `api`/`profile`/`type`/`runtime` — as well
  as removing platforms/devices, moving `flows`, or loosening `failOn`/`a11y` — requires a human.
- Every YAML file under `mobile.flows` recursively (`*.yaml`/`*.yml`, case-insensitive, including `config.yaml`/
  `config.yml` and subflows) is guarded like visual baselines: modifying or deleting an existing file requires a human,
  while adding a new file is additive (`info`).

### Evidence

`vgate push` already collects `reports/test-results/**`, so the mobile screenshots go into the bundle. Each one is
labelled `<flow> [<platform> <device>]` (`artifacts[].test`). `reports/mobile/findings.jsonl` goes in as a `report`
artifact. The dashboard shows the run's devices, each flow's result per device, the crashes, ANRs and accessibility
findings, and the screenshots grouped by device.

## Doctor

`vgate doctor --service <mobile service> [--fix]` checks the following:

- **Java 17 or newer.** Maestro needs it.
- **Maestro**, at the version vgate pins. `--fix` installs it into `~/.cache/vgate/maestro/<version>`; vgate never
  uses a Maestro on `PATH` with another version.
- **Android tooling.** `ANDROID_HOME` with `platform-tools`, `emulator` and `cmdline-tools` (`avdmanager`,
  `sdkmanager`), and each device's system image (`--fix` installs it with `sdkmanager`). On Linux, `/dev/kvm` must be
  writable.
- **iOS tooling.** macOS, `xcrun simctl`, and each device's type and runtime. On Linux an iOS platform is reported as
  `skipped`, not `fail`.

## CI

Two jobs gate the example (`services/example-mobile`, a small original ordering app with Android and iOS builds):

- **`gate example-mobile (android)`** on `ubuntu-latest`. It enables KVM, builds the APK with Gradle, and runs
  `vgate doctor --fix`, `vgate up`, `vgate gate` and `vgate down`, then uploads `reports-example-mobile-android`.
- **`gate example-mobile (ios)`** on `macos-latest`. It builds the app with `xcodebuild`, after generating the
  project with XcodeGen, then runs the same steps and uploads `reports-example-mobile-ios`.

`dogfood` pushes both reports and requires screenshots from both platforms.

## Real devices (M8)

Some teams need a real phone: a handset the app ships to, an Android-based payment terminal, a camera or NFC that an
emulator does not have. vgate can run the same Maestro flows on Android devices attached to the machine that runs the
gate (a self-hosted CI runner, a lab box). It is **opt-in**: a PR gate keeps the emulators, and real devices run at a
stage gate (SIT or UAT) when someone asks for them. Nothing here needs an account with a device-farm company.

### Declare

```yaml
mobile:
  locale: id_ID
  timezone: Asia/Jakarta
  android:
    appId: com.example.cups
    app: app/android/app-debug.apk
    devices: # emulators, as before: run on every gate
      - { name: pixel-34, api: 34 }
    hardware: # real devices: run only when hardware is selected
      - name: galaxy-a15 # a device name: [a-z0-9-], unique across devices and hardware of the platform
        match:
          model: SM-A155F # required: the exact `ro.product.model`
          manufacturer: samsung # optional: the exact `ro.product.manufacturer`, case-insensitive
          minOs: 14 # optional: the Android major version, `ro.build.version.release`
```

- `devices` may be left out when `hardware` is declared: a service of real devices only.
- `ios.hardware` is refused. Real iPhones come through a device farm: Maestro has no official support for physical iOS
  devices, and vgate does not drive one.
- The `appId` is installed fresh on the phone and uninstalled by `down`, so use a debug or test application id on a
  phone that also carries the production app, or a phone that is only for testing.

### Select

Real devices run only with `vgate up --hardware`, `vgate gate --hardware` and `vgate down --hardware`, or with
`VGATE_MOBILE_HARDWARE=1` in the environment (a lab machine sets it once).

|                        | Without hardware selected                             | With hardware selected                                      |
| ---------------------- | ----------------------------------------------------- | ----------------------------------------------------------- |
| a `hardware:` entry    | recorded as `skipped`, reason `hardware not selected` | looked for, leased, driven                                  |
| the verdict            | complete and passed when the rest passed              | an entry that did not run fails the verdict, never complete |
| `vgate decide` merging | the entry is not demanded                             | every declared entry must have run in some verdict          |

`--hardware` for a service that declares no `hardware:` is a usage error (exit 2). `VGATE_MOBILE_HARDWARE=1` is not: a
lab machine sets it for every service, and for one without real devices it does nothing. `down` takes the flag for
symmetry, but it does not need it: the state `up` wrote says what to give back, and `down` gives back all of it.

### Finding the phone

`up` runs `adb devices -l` and looks only at devices whose state is `device` and whose serial is not `emulator-*`. It
reads `ro.product.model`, `ro.product.manufacturer`, `ro.build.version.release`, `ro.build.version.sdk` and
`ro.build.fingerprint` with `adb -s <serial> shell getprop`, and gives each entry the first device in serial order that
matches it and that nobody else holds. Two entries never get the same device. A device in another state is named by the
first 12 hex digits of the SHA-256 of its serial, with what to do:

- `unauthorized`: accept the USB debugging prompt on the phone;
- `offline`: unplug and replug the cable, or run `adb kill-server`.

`VGATE_ANDROID_HARDWARE=galaxy-a15=<serial>,...` pins entries to serials. The serial must still match the entry: a pin
names the phone, it does not override what the phone is. (`VGATE_ANDROID_SERIAL` still attaches an emulator entry to
a running device, as before; it is not for real devices.)

### Locks

One gate at a time per phone, across processes. A lock is a file `~/.cache/vgate/devices/android-<12 hex>.lock`
(`VGATE_HOME` moves the directory), created exclusively, holding `{ pid, startedAt, service, lease }`. The file name
and content carry the hash of the serial, never the serial.

- A phone that someone else holds is unavailable: `up` tries the next matching phone, or the entry does not run, and the
  reason says who holds it.
- A lock whose process is gone is stale and is taken over; `up` says so in its notes.
- `vgate up` is a process of its own, and `gate` and `down` come later. When `up` is done the lock becomes a **lease**:
  it names the state file (`reports/stack/<service>.mobile.json`) that lists the phone, and stays held while that file
  does. A lease whose state file no longer lists the phone is stale. `down` releases it.
- `up` gives back every phone it holds on every other way out: a failed install, a thrown error, SIGINT or SIGTERM. Each
  is restored first, then its lock released. A phone that could not be put back keeps its lock, so nobody is handed a
  half-configured phone, and `down` can be run again.
- A lease whose `up` was never followed by `down` (the reports directory still exists) holds the phone for as long as
  its state file lists it. The "in use" reason, and `vgate doctor --hardware`, name the service and the state file and
  say how to free the phone: `vgate down --hardware --service <svc>` run in that project, or delete that state file once
  nobody uses it.
- **A killed gate does not lose the owner's settings.** Before the first change, `up` writes what the phone had
  (settings and per-app locale) into the lock, atomically, and the record stays through the lease. When a later `up` takes
  over a stale lock that carries a record (the gate was killed with SIGKILL, or the machine lost power), it puts those
  settings back first, from the record and never from what the phone reports now (those are vgate's own values), and
  uses the record as its own restore values, so a chain of kills still ends with the owner's original settings. If the
  settings cannot be put back, the device is refused and the lock keeps the record. `down` removes the record with the
  lock.
- A lock file that cannot be read (empty, cut short, a record that does not parse) is never taken over, however old: it
  may hold the owner's settings and vgate does not guess them. The reason names the file; check the animation scales and
  the stay-awake setting on the phone, then delete the file.
- A lock is never broken: a live holder is waited for or refused.

### What vgate changes, and gives back

Never a reboot, a wipe, a factory reset, `adb emu kill` or a deleted device: a real device is not vgate's. Before it
changes anything, `up` reads the old value and writes it to the state; `down` puts it back, also when the gate failed
and when `up` failed half-way (a setting that already has its old value is not written again; one that was never set is
deleted again).

| Change                                                                    | Put back by `down`                                         |
| ------------------------------------------------------------------------- | ---------------------------------------------------------- |
| the three animation scales (`settings put global ... 0`)                  | the recorded values                                        |
| `stay_on_while_plugged_in` = 7, and a wake key press                      | the recorded value                                         |
| the app installed fresh (`adb uninstall`, then `adb install`)             | the app uninstalled                                        |
| the app's own locale, Android 13 and newer (`cmd locale set-app-locales`) | reset to the system locale                                 |
| before each flow: `am force-stop <appId>` and `pm clear <appId>`          | nothing: the data is the app's, and the app is uninstalled |

Crashes, ANRs, accessibility findings and screenshots are collected as on an emulator (`logcat -c` before each flow).

**Locale and time zone are checked, not changed.** On Android 13 (API 33) and newer the locale is set per app, which
needs no root and leaves the phone's language alone. Below 33 the phone's `persist.sys.locale` (or `ro.product.locale`)
must already be the service's locale. The phone's time zone (`persist.sys.timezone`) must already be the service's; vgate
never changes it. A mismatch makes that entry not run, and the reason says what to set on the phone. `UTC` and `Etc/UTC`
count as the same zone.

**A phone that goes away.** vgate looks at the phone before each flow and after it. A phone that went offline (or lost
its lease) makes that flow an `error`, and every later flow too; the device is recorded as `did not run`, and the
verdict fails. If `pm clear` fails, the flow is an `error` and Maestro is not started. Nothing a phone does not answer is
ever a pass.

### Evidence

`MobileFacts.devices[]` of a real device carries `hardware: true`, and, once it ran, `manufacturer`, `build` (the
fingerprint), `serial` (12 hex digits of the SHA-256, never the serial), `api`, besides `model` and `os`. The dashboard
shows a "Real device" badge by the model, and a not-selected entry as "Not selected" instead of "Did not run".
A serial is never written to a report, the state, a lock or a log, and is not printed: an adb or Maestro line that
names it is masked as `serial:<hash>`. The state holds the hash, and `gate` and `down` find the serial again among the
attached devices (a phone that is no longer attached is reported by hash, and `down` keeps its record and its lock).

`coverage` demands every flow on a selected real device like on an emulator. `vgate guard` sends to a human the removal
of a `hardware:` entry and any change of its `match`.

### `vgate decide`

A verdict with real devices selected and one without, for the same commit, never merge into a gate that claims hardware
ran when it did not. The rule: hardware facts count only from verdicts that selected it. A real device that a verdict did
not select is neither run nor missing there. When any current verdict selected hardware, every declared `hardware:` entry
must have run in some verdict that selected it, or the gate is `missing` (`missing devices: android tab-a9 (real
device)`); a selected entry that did not run is a failure, whatever the other verdicts say. When no verdict selected it,
hardware is not demanded, so a PR gate stays as complete as it was.

### Doctor

`vgate doctor --service <name> --hardware` lists the real devices attached to this machine, one line each with the model,
the manufacturer, the Android version and API level, the state, and the entry it would serve (or that it serves none),
then one line per `hardware:` entry: served, or why not. An `unauthorized` phone says to accept the USB debugging prompt
on the phone. Nothing is locked or changed on any phone. A service of real devices only needs `adb` (platform-tools),
not the emulator, the AVD tools or KVM.

### Not yet proven on a real phone

This lane was built and tested without a phone, against a fake `adb` that follows adb's documented output
(`adb devices -l` lines and states, `getprop`, `settings get/put/delete global`, `pm clear`, `cmd locale`). What the
fake cannot tell:

- how a particular phone answers: vendors differ in `getprop` values, in refusing `settings put global` from the shell,
  and in what the lock screen needs. The phone must be unlocked (no PIN) for Maestro to drive it;
- whether `cmd locale set-app-locales <appId>` without `--locales` clears the app's locale on every vendor's build (the
  AOSP shell command takes an empty list; `down` also uninstalls the app, which removes it);
- a phone that drops off the USB bus in the middle of an adb call (the call times out; the next look finds it gone);
- Android-based payment terminals: their firmware often has no `settings` provider or `pm`. `up` will say which command
  it could not run.

Run `vgate doctor --hardware` and a gate with one flow on your own phone before relying on it at a stage gate, and
report any difference.

## Not in M3

- Accessibility checks on every screen. v1 checks the last screen of each flow; a flow can end on each screen it
  cares about.
- Visual baselines for mobile screenshots.
- Network sealing for the app: an emulator's traffic is not yet confined to the declared dependencies.
- Agent jobs that write Maestro flows (verify-pr for a mobile service).
- iOS devices and device farms: real Android phones are in ([Real devices](#real-devices-m8)); real iPhones are not,
  because Maestro has no official physical-iOS support.
- Appium.
