# example-mobile: the framework's reference for a mobile app

Kopi, a small original coffee-ordering app, built once for Android and once for iOS. Both have the same screen: a menu
of three drinks with prices in Rupiah, plus and minus per drink, a total, and a Pay button that shows a confirmation.
`flows/` holds three [Maestro](https://maestro.mobile.dev) flows that drive both builds; `vgate gate` runs each on a
clean emulator (Android API 34, Pixel 7 profile) and a clean simulator (iPhone 15), and records screenshots, crashes,
ANRs and accessibility findings as evidence. How it works: [docs/mobile.md](../../docs/mobile.md).

```
services/example-mobile/
  service.yaml          the mobile: block
  flows/                order-one, order-several, pay (each takes screenshots)
  app/android/          Gradle project, Java, plain android.app.Activity: no AndroidX, no Kotlin, no libraries
  app/ios/              SwiftUI, generated with XcodeGen from project.yml: no packages
```

## The screen, on both platforms

| Control                  | Accessibility label | Size                           |
| ------------------------ | ------------------- | ------------------------------ |
| plus, per drink          | `Add <drink>`       | 56 dp / 56 pt square           |
| minus, per drink         | `Remove <drink>`    | 56 dp / 56 pt square           |
| Pay                      | `Pay`               | full width, 56 dp / 56 pt high |
| New order (after paying) | `New order`         | full width, 56 dp / 56 pt high |

Drinks: Kopi Tubruk (Rp 18.000), Kopi Susu (Rp 25.000), Es Kopi Gula Aren (Rp 28.000). Amounts are grouped by hand
(`Rp 25.000`), so the text never depends on the device's locale. The flows select by text, which Maestro matches
against the text or the accessibility label on both platforms, so one flow file serves both.

## Rules (the flows cite them)

1. The order starts empty: `Total: Rp 0`. (`order-one`)
2. Plus adds one of that drink to the total. (`order-one`, `order-several`)
3. Minus takes one away and never goes below zero (the control is disabled at zero). (`order-several`)
4. Pay with a non-empty order shows `Order confirmed. Paid <total>. Thank you!` and a New order button. (`pay`)
5. Every tappable control has an accessibility label and a touch target of at least 48 dp / 44 pt. (the gate's
   `a11y` rules, on the screen each flow ends on)

## Build it by hand

Android (Java 17, the Android SDK with platform 34, Gradle 8.9 or newer; no wrapper is committed because its jar cannot
be produced without a download, so use the `gradle` on your PATH):

```
gradle -p app/android assembleDebug
```

iOS (macOS with Xcode):

```
cd app/ios && xcodegen
xcodebuild -project Kopi.xcodeproj -scheme Kopi -sdk iphonesimulator -derivedDataPath build CODE_SIGNING_ALLOWED=NO
```

`vgate up --service example-mobile` runs the `build:` command of a platform whose app is missing, but the iOS project
must have been generated first.

## Run the gate

```
pnpm vgate doctor --service example-mobile --fix   # Maestro, the Android system image, checks for the simulator
pnpm vgate up --service example-mobile
pnpm vgate gate --service example-mobile
pnpm vgate down --service example-mobile
```

iOS needs macOS; on Linux the gate records it as `not run` and the verdict is not `complete`. CI gates the two
platforms in two jobs, `gate example-mobile (android)` and `gate example-mobile (ios)`
(`.github/workflows/ci.yml`), because the Android emulator needs KVM on Linux and the simulator needs macOS.
