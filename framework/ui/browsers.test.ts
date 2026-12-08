/**
 * One service, three browsers: every test runs once in each, and each run is held to the UI rules in its own browser
 * (docs/frontend.md). The pages here misbehave in ONE engine only (a request only WebKit makes, a console error only
 * Firefox logs, a page the others never reach), so a pass in the other browsers proves nothing about that one: the
 * verdict must name the browser that broke the rule, and only that one.
 *
 * Runs the runtime's own Playwright on a throwaway project with an app server and an "outside" server on free ports.
 * A browser that is not installed (`vgate doctor --fix`) is left out of the service's `ui.browsers`; with fewer than
 * two installed the proof has nothing to compare and the suite is skipped.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import * as playwright from '@playwright/test';
import { BROWSERS, type BrowserName } from './config.ts';

const runtime = resolve(import.meta.dirname, '..', '..');
const installed: BrowserName[] = BROWSERS.filter((browser) => {
  try {
    return existsSync(playwright[browser].executablePath());
  } catch {
    return false;
  }
});

const page = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>t</title></head><body><main><h1>Fixture</h1>${body}</main></body></html>`;

// Which engine is this? The same test file runs in all of them: the page decides by its own user agent.
const ENGINE = `const engine = /Firefox\\//.test(navigator.userAgent) ? 'firefox' : /Chrome\\//.test(navigator.userAgent) ? 'chromium' : 'webkit';`;

function listen(server: Server): Promise<number> {
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done((server.address() as AddressInfo).port)));
}

interface Outcome {
  status: string;
  message: string;
}

describe(
  'the UI rules hold in every declared browser',
  { skip: installed.length < 2 ? `fewer than two browsers installed (${installed.join(', ') || 'none'})` : false },
  () => {
    let dir = '';
    let app: Server;
    let outside: Server;
    const reached: string[] = [];
    /** `<browser> <test title>` -> outcome. */
    const results = new Map<string, Outcome>();
    let findings: Array<{
      test: string;
      browser?: string;
      project?: string;
      pages: string[];
      outbound: Array<{ url: string }>;
      legacyBaselines?: Array<{ missing: string; found: string }>;
    }> = [];

    before(async () => {
      outside = createServer((req, res) => {
        reached.push(req.url ?? '');
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('outside');
      });
      const ext = `http://localhost:${await listen(outside)}`;
      app = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        if (req.url === '/beacon')
          res.end(
            page(
              `<script>${ENGINE} if (engine === 'webkit') fetch(${JSON.stringify(`${ext}/beacon`)}).catch(() => {});</script>`,
            ),
          );
        else if (req.url === '/console')
          res.end(
            page(`<script>${ENGINE} if (engine === 'firefox') console.error('only firefox logs this');</script>`),
          );
        else if (req.url === '/clean') res.end(page('<p>the same in every engine</p>'));
        else res.end(page('<p>home</p>'));
      });
      const appPort = await listen(app);

      dir = mkdtempSync(join(tmpdir(), 'vgate-ui-browsers-'));
      const svc = join(dir, 'services', 'web');
      mkdirSync(join(svc, 'tests'), { recursive: true });
      writeFileSync(join(dir, 'vgate.yaml'), 'version: 0.0.0\nservicesDir: services\n');
      writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
      writeFileSync(
        join(svc, 'service.yaml'),
        [
          'name: web',
          `ui: { allowedOrigins: [self], a11y: { minImpact: serious }, browsers: [${installed.join(', ')}] }`,
          'environments:',
          '  local:',
          '    disposable: true',
          `    baseUrl: http://localhost:${appPort}`,
          '    healthPath: /',
          '',
        ].join('\n'),
      );
      const fixtures = JSON.stringify(join(runtime, 'framework', 'ui', 'fixtures.ts'));
      writeFileSync(
        join(svc, 'tests', 'engines.spec.ts'),
        `import { createUiTest } from ${fixtures};
const test = createUiTest();
const settle = (page: import('@playwright/test').Page) => page.waitForTimeout(500);
test('beacon-in-webkit-only', async ({ page, ui }) => { await page.goto(ui.url('/beacon')); await settle(page); });
test('console-error-in-firefox-only', async ({ page, ui }) => { await page.goto(ui.url('/console')); await settle(page); });
test('clean-everywhere', async ({ page, ui }) => { await page.goto(ui.url('/clean')); });
`,
      );
      // A spec that pins the engine: under the webkit project it would run Chromium and pass for WebKit.
      writeFileSync(
        join(svc, 'tests', 'override.spec.ts'),
        `import { createUiTest } from ${fixtures};
const test = createUiTest();
test.use({ browserName: 'chromium' });
test('pinned-to-chromium', async ({ page, ui }) => { await page.goto(ui.url('/clean')); });
`,
      );
      // A screenshot whose baseline sits in the layout from before browsers were declared, not in the browser's.
      const legacy = join(svc, 'tests', '__screenshots__', process.platform, 'legacy.spec.ts');
      mkdirSync(legacy, { recursive: true });
      writeFileSync(join(legacy, 'home.png'), 'not compared: the per-browser path is what is looked up');
      writeFileSync(
        join(svc, 'tests', 'legacy.spec.ts'),
        `import { createUiTest, expect } from ${fixtures};
const test = createUiTest();
test('baseline-in-old-layout', async ({ page, ui }) => { await page.goto(ui.url('/clean')); await expect(page).toHaveScreenshot('home.png'); });
`,
      );
      // Dependency faults of a UI service run once per browser too (faults-<browser>).
      mkdirSync(join(svc, 'tests', 'faults'));
      writeFileSync(
        join(svc, 'tests', 'faults', 'dep.spec.ts'),
        `import { createUiTest } from ${fixtures};
const test = createUiTest();
test('fault-in-every-browser', async ({ page, ui }) => { await page.goto(ui.url('/clean')); });
`,
      );
      const reports = join(dir, 'reports');
      const run = await new Promise<{ stdout: string; stderr: string }>((done, failed) => {
        const child = spawn(
          join(runtime, 'node_modules', '.bin', 'playwright'),
          [
            'test',
            '--config',
            join(runtime, 'playwright.config.ts'),
            '--project',
            '*',
            '--no-deps',
            '--reporter',
            'json',
          ],
          {
            cwd: runtime,
            env: {
              ...process.env,
              VGATE_PROJECT: dir,
              VGATE_SERVICES_DIR: 'services',
              VGATE_REPORTS: reports,
              SERVICE: 'web',
              TEST_ENV: 'local',
              WORKERS: '3',
              VGATE_UPDATE_SNAPSHOTS: '',
              RUN_ID: 'br',
            },
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
        child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
        child.on('error', failed);
        child.on('close', () => done({ stdout, stderr }));
      });
      if (!run.stdout.trim().startsWith('{'))
        throw new Error(`playwright did not report:\n${run.stdout}\n${run.stderr}`);
      const report = JSON.parse(run.stdout) as {
        suites: Array<{
          specs: Array<{
            title: string;
            tests: Array<{
              projectName: string;
              results: Array<{ status: string; error?: { message?: string }; errors?: Array<{ message?: string }> }>;
            }>;
          }>;
        }>;
      };
      for (const spec of report.suites.flatMap((s) => s.specs))
        for (const test of spec.tests) {
          const result = test.results[0];
          results.set(`${test.projectName} ${spec.title}`, {
            status: result.status,
            message: result.error?.message ?? '',
          });
        }
      if (results.size === 0) throw new Error(`no test ran:\n${run.stdout.slice(0, 3000)}\n${run.stderr}`);
      const ui = join(reports, 'ui');
      findings = readdirSync(ui).flatMap((file) =>
        readFileSync(join(ui, file), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as (typeof findings)[number]),
      );
    });

    after(() => {
      app?.close();
      outside?.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    const outcome = (browser: string, title: string): Outcome => {
      const found = results.get(`${browser} ${title}`);
      assert.ok(found, `${title} ran in ${browser}`);
      return found;
    };

    it('runs every test once in every declared browser, and its faults in a faults project of the browser', () => {
      assert.equal(results.size, installed.length * 6);
      for (const browser of installed) {
        for (const title of [
          'beacon-in-webkit-only',
          'console-error-in-firefox-only',
          'clean-everywhere',
          'pinned-to-chromium',
          'baseline-in-old-layout',
        ])
          assert.ok(results.has(`${browser} ${title}`), `${title} ran in ${browser}`);
        const faults = outcome(`faults-${browser}` as BrowserName, 'fault-in-every-browser');
        assert.equal(faults.status, 'passed', faults.message);
      }
    });

    it('runs the faults of each browser in that browser, and the facts count it as that browser', () => {
      for (const browser of installed) {
        const own = findings.find(
          (f) => f.test.endsWith('fault-in-every-browser') && f.project === `faults-${browser}`,
        );
        assert.equal(own?.browser, browser, `faults-${browser} ran in ${browser}`);
      }
    });

    it('fails a spec that pins the engine: under another browser project it would run Chromium and pass for it', () => {
      assert.equal(outcome('chromium', 'pinned-to-chromium').status, 'passed', 'chromium is what it asked for');
      for (const other of installed.filter((b) => b !== 'chromium')) {
        const pinned = outcome(other, 'pinned-to-chromium');
        assert.equal(pinned.status, 'failed', `${other}: ${pinned.message}`);
        assert.match(
          pinned.message,
          new RegExp(
            `the test ran in chromium under the ${other} project, which is ${other}: a test cannot change its browser`,
          ),
        );
        const f = findings.find((x) => x.test.endsWith('pinned-to-chromium') && x.project === other);
        assert.equal(f?.browser, 'chromium', 'the finding says what really ran, and under which project');
      }
    });

    it('names the one-time move when a baseline is missing in the browser layout but present in the old one', () => {
      for (const browser of installed) {
        const outcomeOf = outcome(browser, 'baseline-in-old-layout');
        assert.equal(outcomeOf.status, 'failed');
        assert.match(
          outcomeOf.message,
          /is missing, but the old layout \(before browsers were declared\) has it at .*legacy\.spec\.ts\/home\.png: move the old baselines into <platform>\/chromium\//,
        );
      }
    });

    it('fails the request only WebKit makes in WebKit, and blocks it', { skip: !installed.includes('webkit') }, () => {
      const webkit = outcome('webkit', 'beacon-in-webkit-only');
      assert.equal(webkit.status, 'failed', webkit.message);
      assert.match(
        webkit.message,
        /the page tried to reach GET http:\/\/localhost:\d+\/beacon, outside ui\.allowedOrigins/,
      );
      assert.deepEqual(reached, [], 'the sealed browser never let it out');
      for (const other of installed.filter((b) => b !== 'webkit'))
        assert.equal(outcome(other, 'beacon-in-webkit-only').status, 'passed', `${other} makes no such request`);
    });

    it('fails the console error only Firefox logs in Firefox', { skip: !installed.includes('firefox') }, () => {
      const firefox = outcome('firefox', 'console-error-in-firefox-only');
      assert.equal(firefox.status, 'failed', firefox.message);
      assert.match(firefox.message, /console error: only firefox logs this/);
      for (const other of installed.filter((b) => b !== 'firefox'))
        assert.equal(outcome(other, 'console-error-in-firefox-only').status, 'passed', `${other} logs no such error`);
    });

    it('passes a page that behaves the same in every engine', () => {
      for (const browser of installed)
        assert.equal(
          outcome(browser, 'clean-everywhere').status,
          'passed',
          outcome(browser, 'clean-everywhere').message,
        );
    });

    it('says which browser each finding is from', () => {
      const beacon = findings.filter((f) => f.test.endsWith('beacon-in-webkit-only'));
      assert.deepEqual(
        beacon.map((f) => f.browser).sort(),
        [...installed].sort(),
        'one finding per browser, each naming it',
      );
      for (const f of beacon)
        assert.equal(f.outbound.length, f.browser === 'webkit' ? 1 : 0, `${f.browser}'s outbound requests`);
    });
  },
);
