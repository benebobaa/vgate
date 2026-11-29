import { defineConfig, devices } from '@playwright/test';

// Phase C: the dashboard against the REAL vgate server (apps/server, from source), a throwaway Postgres container and
// the REAL CLI (runner enroll, push). global-setup.ts starts the stack and sets VGATE_E2E_REAL_URL; workers inherit
// it. One worker: the story builds on itself (setup, project, people, runner, evidence, sign-off).
export default defineConfig({
  testDir: '.',
  testMatch: /\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI
    ? [['list'], ['html', { open: 'never', outputFolder: '../playwright-report-real' }]]
    : 'list',
  outputDir: '../test-results/e2e-real',
  globalSetup: './global-setup.ts',
  globalTeardown: './global-teardown.ts',
  use: {
    ...devices['Desktop Chrome'],
    baseURL: process.env.VGATE_E2E_REAL_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
