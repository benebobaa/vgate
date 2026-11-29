/**
 * Real-shaped gate evidence for `vgate push`: a vgate project directory (vgate.yaml + reports/) holding what
 * `vgate gate --service storefront` writes for a UI service: verdict.json (vgate.verdict/1, bound to this repository's
 * HEAD), JUnit, the step logs and Playwright's test-results (screenshots, a trace) and an HTML coverage report.
 * The real `vgate push` reads, hashes, signs and uploads it exactly as it would after a real gate run (which needs the
 * service's sealed stack: Docker, a browser and minutes).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { shopScreenshot } from '../../e2e/support/png.ts';
import { REPO } from './stack.ts';

function write(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

export const SCREENSHOTS = [
  'test-results/storefront-menu-SF-101-home-shows-the-menu-chromium/home.png',
  'test-results/storefront-cart-SF-102-adds-a-latte-to-the-cart-chromium/cart.png',
  'test-results/storefront-checkout-SF-204-pays-with-a-saved-card-chromium/test-failed-1.png',
];

export function gateEvidence(dir: string): { sha: string; reports: string } {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
  const reports = join(dir, 'reports');
  write(join(dir, 'vgate.yaml'), 'reportsDir: reports\n');
  const started = new Date(Date.now() - 6 * 60_000).toISOString();
  const verdict = {
    schema: 'vgate.verdict/1',
    service: 'storefront',
    environment: 'uat',
    verdict: 'fail',
    complete: true,
    startedAt: started,
    durationMs: 341_220,
    // Thousands of expectation files make this verdict larger than the 256 KiB the server inlines in a run: the
    // dashboard must fetch it through the file URL (RunDetail.documentsTruncated).
    expectations: Object.fromEntries(
      Array.from({ length: 3000 }, (_, i) => [
        `regression/storefront/scenarios/SF-${1000 + i}-checkout-flow.yaml`,
        'a'.repeat(64),
      ]),
    ),
    commit: { sha, dirty: false, fingerprint: null },
    steps: [
      { name: 'selftest', status: 'pass', exitCode: 0, durationMs: 910, log: 'reports/gate/selftest.log' },
      { name: 'typecheck', status: 'pass', exitCode: 0, durationMs: 2210, log: 'reports/gate/typecheck.log' },
      { name: 'lint', status: 'pass', exitCode: 0, durationMs: 3480, log: 'reports/gate/lint.log' },
      {
        name: 'test',
        status: 'fail',
        exitCode: 1,
        durationMs: 298_400,
        log: 'reports/gate/test.log',
        tail: ['  11 passed, 1 failed', 'Error: 1 test failed'],
      },
      { name: 'contract', status: 'pass', exitCode: 0, durationMs: 16_100, log: 'reports/gate/contract.log' },
      { name: 'coverage', status: 'pass', exitCode: 0, durationMs: 1200, log: 'reports/gate/coverage.log' },
    ],
    tests: {
      total: 12,
      failed: 1,
      skipped: 0,
      failures: [
        {
          id: 'SF-204',
          title: '[SF-204] pays with a saved card',
          file: 'regression/storefront/tests/checkout.spec.ts',
          line: 88,
          message: 'expect(locator).toHaveText("Pesanan diterima") — received "Pembayaran gagal, coba lagi"',
        },
      ],
      knownFailures: [],
    },
    coverage: {
      covered: 21,
      demanded: 23,
      excluded: 0,
      percent: 91.3,
      gaps: ['POST /api/orders 409 ORDER_ALREADY_PAID', 'POST /api/payments 402 CARD_DECLINED'],
      undocumented: [],
      untested: [],
    },
    sandbox: {
      kind: 'declared',
      sealed: true,
      outbound: [{ from: 'app', host: 'payments.internal', port: 8080, blocked: false }],
    },
    ui: { tests: 12, pages: 5, outbound: [], consoleErrors: 0, a11y: [], budgetBreaches: [] },
    evidence: {},
  };
  write(join(reports, 'verdict.json'), JSON.stringify(verdict, null, 2));
  write(
    join(reports, 'junit/playwright-api.xml'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="12" failures="1"><testsuite name="storefront" tests="12" failures="1">' +
      '<testcase name="[SF-101] home shows the menu" time="1.2"/>' +
      '<testcase name="[SF-204] pays with a saved card" time="5.1"><failure message="expected Pesanan diterima"/></testcase>' +
      '</testsuite></testsuites>\n',
  );
  for (const step of ['selftest', 'typecheck', 'lint', 'contract', 'coverage'])
    write(join(reports, `gate/${step}.log`), `[${step}] ok\n`);
  write(
    join(reports, 'gate/test.log'),
    'Running 12 tests using 4 workers\n  ✓ [SF-101] home shows the menu\n  ✘ [SF-204] pays with a saved card\n  11 passed, 1 failed\n',
  );
  SCREENSHOTS.forEach((path, i) => write(join(reports, path), shopScreenshot(i === 2 ? 3 : i, { error: i === 2 })));
  write(
    join(reports, 'test-results/storefront-checkout-SF-204-pays-with-a-saved-card-chromium/trace.zip'),
    Buffer.alloc(4096, 1),
  );
  write(
    join(reports, 'coverage/index.html'),
    '<!doctype html><title>coverage</title><script>alert(1)</script><h1>21/23</h1>',
  );
  return { sha, reports };
}
