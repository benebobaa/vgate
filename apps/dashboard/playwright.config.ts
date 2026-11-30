import { defineConfig, devices } from '@playwright/test';

const PORT = 4173;
const external = process.env.VGATE_E2E_SERVER;

// e2e/** run against the built dashboard (vite preview) with the API mocked by route interception (e2e/support).
// With VGATE_E2E_SERVER the same tests run against a real vgate server that serves the dashboard itself.
export default defineConfig({
  testDir: 'e2e',
  // Only Playwright specs: e2e/support/*.test.ts are vitest unit tests of the mock.
  testMatch: /\.spec\.ts$/,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: external ?? `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    timezoneId: 'Asia/Jakarta',
  },
  projects: [
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
      testIgnore: /shots\.spec|mobile\.spec/,
    },
    { name: 'phone', use: { ...devices['Pixel 7'] }, testMatch: /mobile\.spec/ },
    { name: 'shots', use: { ...devices['Desktop Chrome'] }, testMatch: /shots\.spec/ },
  ],
  webServer: external
    ? undefined
    : {
        command: 'bun run preview',
        port: PORT,
        reuseExistingServer: !process.env.CI,
      },
});
