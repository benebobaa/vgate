import { defineConfig } from '@playwright/test';
import { join } from 'node:path';
import { loadService, reportsDir } from './framework/config.ts';
import { project } from './framework/project.ts';
import { apiProjects, faultsProjects, snapshotPathTemplate } from './framework/ui/projects.ts';

// The runtime's config, for any project: the tests are the project's (VGATE_PROJECT), the evidence goes to the
// project's reports directory, and everything else (global setup, retries, reporters) is the judge's.
const journey = process.env.JOURNEY;
const testEnv = process.env.TEST_ENV ?? 'local';
const listSealed = process.env.VGATE_LIST_SEALED === '1';
const svc = journey ? undefined : loadService();
// `task test` runs the api and faults suites as separate invocations; each keeps its own HTML and JUnit report.
const suite = process.env.PW_SUITE ?? (journey ? 'journey' : 'all');

export default defineConfig({
  testDir: journey ? join(project.servicesDir, journey, 'tests') : `${svc!.dir}/tests`,
  // One output directory per suite: Playwright empties its outputDir when a run starts, so the faults invocation would
  // otherwise delete the api suite's screenshots, videos and traces (the evidence `vgate push` sends).
  outputDir: join(reportsDir, 'test-results', suite),
  ...(journey ? {} : { globalSetup: './framework/global-setup.ts' }),
  // On a shared environment, @sealed journey tests are never run; VGATE_LIST_SEALED=1 lifts the filter for `--list`.
  // Case-insensitive so it matches Playwright CLI's `--grep @sealed` identically.
  ...(journey && testEnv !== 'local' && !listSealed ? { grepInvert: /@sealed/i } : {}),
  // A gate that retries hides flakiness; a focused test hides everything else.
  retries: 0,
  forbidOnly: true,
  workers: Number(process.env.WORKERS ?? 4),
  timeout: 60_000,
  expect: {
    timeout: 10_000,
    // Visual baselines (UI services, docs/frontend.md): pixel-exact on one platform (no pixel may differ, by any shade),
    // no animation or caret.
    toHaveScreenshot: { animations: 'disabled', caret: 'hide', scale: 'css', maxDiffPixels: 0, threshold: 0 },
  },
  // Baselines live next to the tests, one set per platform (fonts render differently on macOS and Linux) and, for a UI
  // service, one per browser (docs/frontend.md).
  snapshotPathTemplate: snapshotPathTemplate(),
  // A missing or different baseline fails; only an explicit `VGATE_UPDATE_SNAPSHOTS=1` run writes new ones, and the
  // guard sends a changed baseline to a human.
  updateSnapshots: process.env.VGATE_UPDATE_SNAPSHOTS === '1' ? 'all' : 'none',
  reporter: [
    ['list'],
    ['html', { outputFolder: join(reportsDir, 'html', suite), open: 'never' }],
    [
      'junit',
      {
        outputFile: join(reportsDir, 'junit', `playwright-${suite}.xml`),
        // A UI service's test runs once per browser: its name says where (`[webkit] [UI-SIGNIN-200] ...`).
        includeProjectInTestName: svc?.ui !== undefined,
      },
    ],
    [
      'allure-playwright',
      {
        resultsDir: join(reportsDir, 'allure-results'),
        environmentInfo: journey
          ? { journey, environment: testEnv }
          : { service: svc!.name, environment: svc!.env.name, baseUrl: svc!.env.baseUrl },
      },
    ],
  ],
  // A screenshot of every browser test, passed or failed: it is the evidence a stakeholder looks at (vgate push sends it
  // to the dashboard), instead of screenshots someone takes by hand. API tests have no page and take none.
  use: { trace: 'retain-on-failure', screenshot: 'on' },
  projects: journey
    ? [{ name: 'journey' }]
    : [
        // `api`, or for a UI service one project per browser it declares (framework/ui/projects.ts).
        ...apiProjects(svc?.ui),
        // Dependency faults pause shared containers, so they must never run beside other tests. A plain
        // `playwright test` orders them after the main suite (and skips them when it fails); `task test` runs them as
        // a separate invocation with --no-deps, so a failing api suite never hides a fault result. A UI service has
        // one per declared browser (faults-<browser>).
        ...faultsProjects(svc?.ui),
      ],
});
