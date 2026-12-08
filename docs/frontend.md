# Frontend pull requests

A pull request that changes a web frontend gets the same verdict as one that changes a backend: real browser flows,
judged by plain tooling, no model in the gate. A UI service is a service whose `service.yaml` declares `ui:`; its
tests drive real browsers through Playwright (Chromium, and Firefox and WebKit when the service declares them), and
every test is held to a few rules automatically, without a line in the test. `services/example-web` is the reference.

## What every test is held to

| Rule                    | What fails the test                                                                                                                                                                                                                                                                                                                       | Setting                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Sealed browser          | A request or websocket to an origin outside `ui.allowedOrigins` (it is blocked, recorded, and fails); a redirect there (recorded: Playwright cannot block it)                                                                                                                                                                             | `allowedOrigins` (default self)  |
| Console and page errors | `console.error`, a failed `console.assert`, an uncaught exception, a failed request (4xx/5xx or network) to the app's own origin, in the page or a popup it opens                                                                                                                                                                         | `ui.expect…` in the test         |
| Accessibility           | An axe-core violation at or above `ui.a11y.minImpact` (checked after every `goto`, on every popup once it has loaded, and at the end); a page of the app reached another way (a click, a form, client-side routing, a popup closed before its check), or a dialog shown on the same URL, that the test never checks with `ui.checkA11y()` | `a11y.minImpact`, `a11y.disable` |
| Web vitals              | Largest contentful paint or cumulative layout shift above `ui.budgets`                                                                                                                                                                                                                                                                    | `budgets` (optional)             |
| Visual                  | `expect(page).toHaveScreenshot(...)` differing from the committed baseline by one pixel                                                                                                                                                                                                                                                   | baselines next to the tests      |

A test that causes an error on purpose says so, and only that error passes:

```ts
ui.expectFailedRequest({ method: 'POST', path: /^\/api\/notes$/, status: 403 });
ui.expectConsoleError(/rejected/);
```

Every test's findings go to `<reports>/ui/*.jsonl`, and the gate's verdict summarises them (`ui`: pages visited,
outbound hosts, console errors, accessibility rules, budget breaches): `browser: 2 pages, accessible, no outbound
call`.

## service.yaml

```yaml
name: web
ui:
  baseUrl: http://localhost:3000 # optional: the environment's baseUrl otherwise
  allowedOrigins: [self] # 'self' is the app's own origin; add exact origins (https://cdn.example.com) only
  viewports:
    desktop: { width: 1280, height: 800 }
    mobile: { width: 390, height: 844 }
  clock: '2026-01-15T09:00:00Z' # the page's fixed time: dates and timers are the same on every run
  a11y: { minImpact: serious, disable: [] }
  budgets: { lcpMs: 2500, cls: 0.1 }
  browsers: [chromium, firefox, webkit] # every test runs once in each; default [chromium]
environments:
  local:
    disposable: true
    baseUrl: http://localhost:3000
    healthPath: /
```

How the app starts is the same as for any service: a `stack.sh` (a static server, `vite preview`, `next start`) or a
declared `environment:` app. Its backend is either another service of the project started alongside it (as
example-web starts the example notes API) or stubs through the `http-stub` dependency kind (docs/dependencies.md).
A UI service needs no contract of its own: without `spec:` the Schemathesis step does not apply, and the coverage
step checks the plan instead: every scenario of `inventory.yaml` has a test the run collected.

Tests use `createUiTest()` instead of `createTest()`:

```ts
import { createUiTest, expect } from '@vgate/framework/ui/fixtures.ts';
export const test = createUiTest();

test('[UI-CREATE-201] adding a note shows it in the list (rule 4)', async ({ page, ui }) => {
  await page.goto(ui.url('/'));
  // ...
});
```

## Browsers

`ui.browsers` lists the engines the service's users have: any of `chromium`, `firefox`, `webkit`. It defaults to
`[chromium]`, so a service that says nothing runs as before. An unknown name, a duplicate and an empty list are
refused.

Every test runs once in every declared browser. Each browser is a Playwright project of its own, built by the runtime
from `service.yaml`, never from the tests: a pull request cannot drop a browser by editing a test. The name of a test
carries the browser, so a failure says where:

```text
[webkit] › notes.spec.ts:40:3 › notes › [UI-CREATE-201] adding a note with a title shows it in the list (rule 4)
```

Every rule in the table above holds per browser, each in its own run. A request only WebKit makes is blocked and fails
the WebKit test. A console error only Firefox logs fails the Firefox test. Each finding in `<reports>/ui/*.jsonl` says
which browser it is from, and the gate's summary names it: `the page tried to reach example.com [webkit]`.

The gate also fails when the browsers were not all judged:

- a declared browser no test reported from (`no test ran in firefox: nothing was verified there`);
- tests that ran in a browser `service.yaml` does not declare;
- a UI test that did not run in every declared browser (`notes › [UI-CREATE-201] … did not run in webkit`): a test
  skipped in one browser writes no finding. Pages are not compared across browsers, so ids generated into URLs are
  fine;
- a test that ran in another engine than its project stands for (below);
- a budget no browser could measure (below).

A test cannot change its browser. If a spec sets `test.use({ browserName: 'chromium' })` under the `webkit` project,
the page would run Chromium and pass for WebKit. The fixtures compare the engine that really runs the page with the
project's, and fail the test (`the test ran in chromium under the webkit project, which is webkit: a test cannot change
its browser`). The finding records the project, and the gate refuses a finding whose engine is not its project's. The
guard sends a test or support file that newly sets `browserName`, `defaultBrowserType`, `channel`, `launchOptions` or
`connectOptions` to a human (`tests-weakened`).

Dependency-fault tests (`tests/faults/`) of a UI service run once per browser too, in a `faults-<browser>` project of
that browser, after that browser's main project.

### Coverage per browser

A planned scenario is covered only when a test of it ran in every declared browser. A test the browser skipped did not
run, and a test title without the browser's prefix is not that browser's. The coverage report lists the gaps per
browser: `UI-CREATE-201 [webkit]` has no test in WebKit, a bare `UI-CREATE-201` has none anywhere. Visual baselines
are checked the same way: one a browser no longer compares is `UNCOMPARED`.

Acceptance criteria and incidents are proven per test title (`[AC-3]`, `[INC-7]`), and the title of a test is the
same in every browser. So a criterion is proven, and an incident is guarded, only when its tests ran in every declared
browser: a failure in one browser fails it, and a test missing in one browser leaves the scenario uncovered (above).

### Web vitals and browsers

Largest contentful paint is measured in every browser that reports it. Cumulative layout shift is measured in Chromium
only: Firefox and WebKit have no layout-shift entries. They record it as unsupported, never as a zero that would pass
any budget. A budget that no declared browser measured fails the gate: `ui.budgets.cls was measured by no browser
(firefox, webkit)`. A service with a `cls` budget keeps Chromium in `ui.browsers`.

## Deterministic screenshots

A baseline is an expectation only if the same page draws the same pixels every time. The fixtures fix everything
that would vary between runs of one machine: the clock (`ui.clock`), locale `en-US`, time zone UTC, light colour
scheme, reduced motion, device scale 1, and the screenshot itself has animations disabled and the caret hidden.
Content that changes by nature (counters, other users' data) is masked with `toHaveScreenshot`'s `mask` option, or
the screenshot is taken of a page that has none (example-web screenshots its sign-in page).

Fonts render differently across operating systems, and engines draw differently, so baselines are kept per platform
and per browser: `tests/__screenshots__/<platform>/<browser>/<spec>/<name>.png`. A missing baseline fails the run like a different one; new
baselines are written only by an explicit run with `VGATE_UPDATE_SNAPSHOTS=1`, and a gate run that writes or changes a
baseline fails (`the run wrote N visual baselines instead of comparing them`): it compared nothing, whoever set the
variable. Review the written images, commit them, and run the gate again. A committed baseline of the platform that
no test compares any more (a viewport dropped from a test's loop, a screenshot renamed) fails the coverage step
(`UNCOMPARED`): delete it, which the guard sends to a human, or compare it again. CI runs on Linux, so its baselines
are made on Linux: run the gate once with `VGATE_UPDATE_SNAPSHOTS=1` in the CI image (or the CI job) and commit
`__screenshots__/linux/`.

### Moving baselines from before browsers were declared

**An existing UI service needs this once, after upgrading, and a human approves it.** Baselines made before
`ui.browsers` sat directly under the platform: `__screenshots__/<platform>/<spec>/<name>.png` (subfolders and
`*.test.ts` included). They were Chromium's. Move them once, inside the service's `tests/__screenshots__`:

```sh
for platform in */; do
  platform=${platform%/}; mkdir -p "$platform/chromium"
  find "$platform" -mindepth 1 -maxdepth 1 ! -name chromium ! -name firefox ! -name webkit -exec mv {} "$platform/chromium/" \;
done
```

Until it is done, a screenshot test fails with the move in its failure text (`the visual baseline … is missing, but the
old layout (before browsers were declared) has it at …: move the old baselines into <platform>/chromium/ once`), and
the coverage step names each old image as `UNCOMPARED … (legacy layout)` and prints this command.

The guard sees the move as deletions and new images, so it needs a human (`visual-changed`). It says what a human has
to look at: `moved unchanged to …` when the image is the same bytes at the Chromium path, and `CHANGED while it was
moved to …` when it is not. Add the other browsers' baselines with a `VGATE_UPDATE_SNAPSHOTS=1` run and commit them.

Playwright writes no screenshot for a baseline that does not exist: it fails before taking one. The Linux baselines of a
browser never committed therefore cannot be read from a failed run. The GitHub workflow's `example-web` job writes them
after a failed gate (a separate run of the visual test, `VGATE_UPDATE_SNAPSHOTS=1`; the gate's own reports are set aside
and put back, so the `reports-<service>` artifact stays the failed gate's) and uploads
`__screenshots__/linux/` as the `example-web-linux-baselines` artifact, to review and commit. Take only the images
of the browsers that had none; that run rewrites the others too. The failed screenshot
comparisons of baselines that do exist (expected, actual and diff) are in the `reports-<service>` artifact.

## Screenshots as evidence

Every browser test leaves a screenshot of its page when it ends, passed or failed (`use: { screenshot: 'on' }` in
the runtime's playwright.config.ts; API tests have no page and take none): `test-finished-<n>.png` or
`test-failed-<n>.png` under `<reports>/test-results/<suite>/<test folder>/` (one directory per suite, api and faults). They are the evidence a stakeholder looks at
instead of screenshots someone takes by hand: `vgate push` sends each one with the gate's verdict, labelled with the
title of the test that took it, and the dashboard shows them in the run's gallery ([push.md](push.md)).

## The guard

Visual baselines and the browser rules are expectations, so weakening them needs a human (`vgate guard`):

- a changed or deleted baseline image of any browser (`visual-changed`; the image diff is in the run's evidence); a
  baseline moved into the per-browser layout is a deletion too, with `moved unchanged` or `CHANGED while it was moved`
  said in the finding;
- `ui.a11y.minImpact` lowered, an axe rule added to `a11y.disable`, an origin added to `allowedOrigins`, a viewport
  removed, a browser removed from `ui.browsers` (leaving it out counts as removing all but Chromium), a budget removed
  or raised, or `ui:` removed (`config-loosened`). A browser added is stricter and needs no one.

A new baseline is additive and needs no one.

## The browsers

`vgate doctor` checks that every browser a UI service declares is installed for the runtime's Playwright, and that it
starts: it launches each one and closes it. `vgate doctor --fix` installs exactly the declared browsers, through the
runtime's own `playwright install`, the version vgate pins. It never installs system libraries: they need root.

WebKit and Firefox on Linux need libraries that `playwright install` does not bring. When one does not start, doctor
says which libraries are missing and the command that fixes it:

```text
fail  browser-launch   WebKit does not start: missing system libraries libgtk-4.so.1, libwoff2dec.so.1.0.2
  next: On Linux install the browsers' system libraries (needs root): sudo <runtime>/node_modules/.bin/playwright install-deps webkit
```

The CI templates (`ci/github/vgate.yml`, `ci/gitlab/regression-gate.yml`) read `ui.browsers` of the service, run
`playwright install-deps` for those browsers only (`--with-deps` on Linux), cache the browsers, and run doctor again so
a browser that still does not start fails the job before any test runs. Only the three known names reach the command.
The GitHub workflow also uploads the screenshot diffs of a failed run.

Runtime cost: every browser is another full run of every test. The example-web `test` step took 45 s with one browser
and 126 s with three (macOS arm64, four workers, on a machine shared with other jobs; 76 s on a quieter run). Declare
the browsers your users have, not every browser there is.

## Not covered (yet)

- Mobile devices beyond viewport sizes (the `mobile` viewport is a window size in each browser, not a device).
- Browsers other than Chromium, Firefox and WebKit, and branded channels (Chrome, Edge, Safari itself).
- A Linux baseline made on macOS: baselines are per platform by design.
- Requests a page makes from a service worker or a WebAssembly socket outside Playwright's routing.
- Views a single-page app swaps without changing the URL other than dialogs (a tab panel, an accordion): the test
  checks those with `ui.checkA11y()` while they are shown. A dialog (`role="dialog"` or `alertdialog`, with or without
  `aria-modal`, or an open `<dialog>`) is enforced: one shown and closed without a check fails the test. So is a popup
  the test closes before its check ran: check it first with `ui.checkA11y(popup)`.
