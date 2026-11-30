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
the same interface later. Device farms are M8.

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

## Not in M3

- Accessibility checks on every screen. v1 checks the last screen of each flow; a flow can end on each screen it
  cares about.
- Visual baselines for mobile screenshots.
- Network sealing for the app: an emulator's traffic is not yet confined to the declared dependencies.
- Agent jobs that write Maestro flows (verify-pr for a mobile service).
- Real devices and device farms (M8).
- Appium.
