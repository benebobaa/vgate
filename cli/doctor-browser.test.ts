import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { ServiceConfig } from '../framework/config.ts';
import type { BrowserName } from '../framework/ui/config.ts';
import {
  browserCheck,
  browserLaunchCheck,
  declaredBrowsers,
  missingLibraries,
  uvNeeded,
  type UiBrowsers,
} from './doctor.ts';
import type { Runtime } from './runtime.ts';

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function runtime(installed: boolean): Runtime {
  const root = mkdtempSync(join(tmpdir(), 'vgate-browser-'));
  dirs.push(root);
  if (installed) mkdirSync(join(root, 'node_modules', '@playwright', 'test'), { recursive: true });
  return { root } as Runtime;
}

const web = (...browsers: BrowserName[]): UiBrowsers => ({ service: 'web', browsers });
/** A fake Playwright: each browser's executable exists only when it is in `installed`. */
function finder(rt: Runtime, installed: BrowserName[]) {
  return (_runtime: Runtime, browser: BrowserName) => {
    const path = join(rt.root, `${browser}-bin`);
    if (installed.includes(browser)) writeFileSync(path, '');
    return path;
  };
}

describe('doctor: the browsers of UI services', () => {
  it('checks nothing when no service has a UI', () => {
    assert.equal(
      browserCheck(runtime(true), [], () => '/nowhere'),
      undefined,
    );
  });

  it('fails with the fix when Chromium is missing, and passes when it is there', () => {
    const rt = runtime(true);
    const missing = browserCheck(rt, [web('chromium')], () => join(rt.root, 'chrome'));
    assert.equal(missing?.status, 'fail');
    assert.equal(missing?.autofix, true);
    assert.match(missing?.detail ?? '', /Chromium is not installed .* web/);

    const chrome = join(rt.root, 'chrome');
    writeFileSync(chrome, '');
    assert.equal(browserCheck(rt, [web('chromium')], () => chrome)?.status, 'ok');
    // Playwright that cannot even name its browser is a missing browser, not a pass.
    assert.equal(browserCheck(rt, [web('chromium')], () => undefined)?.status, 'fail');
  });

  it('asks for the runtime first when it is not installed', () => {
    const check = browserCheck(
      runtime(false),
      [web('chromium'), { service: 'admin', browsers: ['chromium'] }],
      () => '/nowhere',
    );
    assert.equal(check?.status, 'fail');
    assert.match(check?.detail ?? '', /runtime is not installed yet .* web, admin/);
  });

  it('checks every declared browser, names the ones missing, and offers the install', () => {
    const rt = runtime(true);
    const all = web('chromium', 'firefox', 'webkit');
    assert.equal(browserCheck(rt, [all], finder(rt, ['chromium', 'firefox', 'webkit']))?.status, 'ok');

    const partial = browserCheck(rt, [all], (_r, browser) =>
      browser === 'chromium' ? join(rt.root, 'chromium-bin') : '/nowhere',
    );
    assert.equal(partial?.status, 'fail');
    assert.equal(partial?.autofix, true);
    assert.match(partial?.detail ?? '', /Firefox and WebKit are not installed .* web \(chromium, firefox, webkit\)/);
    assert.doesNotMatch(partial?.detail ?? '', /Chromium is not/);
  });

  it('asks for the browsers a service declares, not for the ones it does not', () => {
    const rt = runtime(true);
    const asked: string[] = [];
    browserCheck(rt, [web('webkit')], (_r, browser) => {
      asked.push(browser);
      return undefined;
    });
    assert.deepEqual(asked, ['webkit']);
  });

  it('unions the browsers of several UI services, each once, in a fixed order', () => {
    assert.deepEqual(
      declaredBrowsers([web('webkit', 'chromium'), { service: 'admin', browsers: ['firefox', 'chromium'] }]),
      ['chromium', 'firefox', 'webkit'],
    );
    assert.deepEqual(declaredBrowsers([]), []);
  });
});

describe('doctor: a declared browser must start, not only be installed', () => {
  const rt = { root: '/runtime' } as Runtime;

  it('passes when every browser starts', () => {
    const check = browserLaunchCheck(rt, ['chromium', 'webkit'], () => undefined);
    assert.equal(check.status, 'ok');
    assert.equal(check.id, 'browser-launch');
    assert.match(check.detail, /Chromium and WebKit start/);
  });

  it('names the system libraries WebKit on Linux lacks, and the exact command that installs them', () => {
    const error = [
      'browserType.launch: Host system is missing dependencies to run browsers.',
      'Missing libraries:',
      '    libgtk-4.so.1',
      '    libwoff2dec.so.1.0.2',
      '    libgtk-4.so.1',
    ].join('\n');
    const check = browserLaunchCheck(rt, ['chromium', 'webkit'], (_r, browser) =>
      browser === 'webkit' ? error : undefined,
    );
    assert.equal(check.status, 'fail');
    assert.equal(check.autofix, undefined, 'the libraries need root: doctor never installs them');
    assert.match(
      check.detail,
      /WebKit does not start: missing system libraries libgtk-4\.so\.1, libwoff2dec\.so\.1\.0\.2/,
    );
    assert.doesNotMatch(check.detail, /Chromium/);
    assert.equal(
      check.fix,
      "On Linux install the browsers' system libraries (needs root): sudo /runtime/node_modules/.bin/playwright install-deps webkit",
    );
  });

  it('says what it can when the failure names no library', () => {
    const check = browserLaunchCheck(
      rt,
      ['firefox'],
      () => 'browserType.launch: Timeout 30000ms exceeded.\n  - <launching> firefox',
    );
    assert.equal(check.status, 'fail');
    assert.match(check.detail, /Firefox does not start: browserType\.launch: Timeout 30000ms exceeded/);
  });

  it('reads library names out of Playwright text, once each', () => {
    assert.deepEqual(missingLibraries('║ libasound.so.2 ║ libgbm.so.1 ║ libasound.so.2'), [
      'libasound.so.2',
      'libgbm.so.1',
    ]);
    assert.deepEqual(missingLibraries('nothing missing'), []);
  });
});

describe('doctor: uv, for the contract step', () => {
  it('is needed by every service with a contract, a UI service with one too, and by a service that does not load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-uv-'));
    dirs.push(dir);
    const spec = join(dir, 'openapi.yaml');
    writeFileSync(spec, 'openapi: 3.1.0\n');
    const svc = (over: Partial<ServiceConfig>) =>
      ({ name: 's', specPath: join(dir, 'none.yaml'), ...over }) as ServiceConfig;
    const ui = {
      allowedOrigins: ['self'],
      viewports: {},
      clock: '',
      a11y: { minImpact: 'serious' as const, disable: [] },
      browsers: ['chromium' as const],
    };
    assert.equal(uvNeeded([svc({ ui })]), false, 'a UI service without a contract');
    assert.equal(uvNeeded([svc({ ui, specPath: spec })]), true, 'a UI service with a contract runs Schemathesis');
    assert.equal(uvNeeded([svc({ ui }), svc({ specPath: spec })]), true);
    assert.equal(uvNeeded([svc({ ui }), undefined]), true);
    assert.equal(uvNeeded([]), true);
  });
});
