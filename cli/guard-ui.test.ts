import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  guard,
  isBaseline,
  mobileConfigRule,
  mobileFlowsRule,
  testsRule,
  uiConfigRule,
  visualRule,
  type GuardReport,
} from './guard.ts';
import { baselineHashes, baselinesChanged, summarise, uiFacts, type Verdict } from './gate.ts';

const shot = 'regression/web/tests/__screenshots__/linux/visual.spec.ts/signin-desktop.png';

describe('visualRule: committed screenshots are expectations', () => {
  it('sends a changed or deleted baseline to a human, and takes a new one as additive', () => {
    const other = 'regression/web/tests/__screenshots__/linux/visual.spec.ts/signin-mobile.png';
    const added = 'regression/web/tests/__screenshots__/linux/visual.spec.ts/notes-desktop.png';
    const result = visualRule(
      new Map([
        [shot, 'aaa'],
        [other, 'bbb'],
      ]),
      new Map([
        [shot, 'ccc'],
        [added, 'ddd'],
      ]),
    );
    assert.deepEqual(
      result.findings.map((f) => [f.file, f.detail]),
      [
        [shot, 'a visual baseline changed: check the image diff'],
        [other, 'a visual baseline was deleted'],
      ],
    );
    assert.deepEqual(
      result.info.map((f) => f.file),
      [added],
    );
  });

  it('says nothing when the images are the same', () => {
    const same = new Map([[shot, 'aaa']]);
    const result = visualRule(same, new Map(same));
    assert.deepEqual([result.findings, result.info], [[], []]);
  });

  it('recognises baselines by their place, not by any png', () => {
    assert.ok(isBaseline(shot));
    assert.ok(!isBaseline('regression/web/tests/fixtures/logo.png'));
    assert.ok(!isBaseline('regression/web/tests/__screenshots__/linux/notes.txt'));
  });
});

describe('uiConfigRule: the browser rules may only get stricter without a human', () => {
  const yaml = (ui: string) => `name: web\nui:\n${ui}`;
  const base = yaml(
    [
      '  allowedOrigins: [self]',
      '  viewports: { desktop: { width: 1280, height: 800 }, mobile: { width: 390, height: 844 } }',
      '  a11y: { minImpact: serious }',
      '  budgets: { lcpMs: 2500, cls: 0.1 }',
    ].join('\n'),
  );
  const details = (head: string | undefined) => uiConfigRule('service.yaml', base, head).findings.map((f) => f.detail);

  it('flags every loosening, naming it', () => {
    const head = yaml(
      [
        "  allowedOrigins: [self, 'https://tracker.example.com']",
        '  viewports: { desktop: { width: 1280, height: 800 } }',
        '  a11y: { minImpact: critical, disable: [color-contrast] }',
        '  budgets: { lcpMs: 4000 }',
      ].join('\n'),
    );
    assert.deepEqual(details(head), [
      'ui.a11y.minImpact lowered the bar: serious -> critical',
      'ui.a11y.disable now skips the axe rule color-contrast',
      'ui.allowedOrigins now lets the page reach https://tracker.example.com',
      'ui.viewports: mobile is no longer checked',
      'ui.budgets.lcpMs raised: 2500 -> 4000',
      'ui.budgets.cls removed (was 0.1)',
    ]);
  });

  it('flags removing ui: altogether, and accepts a stricter setting silently', () => {
    assert.deepEqual(details('name: web\n'), [
      'ui: removed: the browser rules (sealed page, accessibility, budgets) no longer apply',
    ]);
    const stricter = yaml(
      [
        '  allowedOrigins: [self]',
        '  viewports: { desktop: { width: 1280, height: 800 }, mobile: { width: 390, height: 844 } }',
        '  a11y: { minImpact: moderate }',
        '  budgets: { lcpMs: 2000, cls: 0.05 }',
      ].join('\n'),
    );
    assert.deepEqual(details(stricter), []);
    // A service that never had ui: has nothing to loosen.
    assert.deepEqual(uiConfigRule('service.yaml', 'name: api\n', stricter).findings, []);
  });
});

describe('the verdict sums the browser findings', () => {
  it('counts pages once, and names hosts and accessibility rules', () => {
    const finding = (over: object) => ({
      test: 't',
      pages: ['http://localhost:8094/', 'http://localhost:8094/?x=1'],
      outbound: [],
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      a11y: [],
      budgetBreaches: [],
      ...over,
    });
    const facts = uiFacts([
      finding({}),
      finding({
        outbound: [{ method: 'GET', url: 'https://example.com/beacon' }],
        a11y: [{ id: 'label', impact: 'critical', help: 'h', url: 'u', targets: ['#key'] }],
        consoleErrors: ['boom'],
      }),
    ]);
    assert.deepEqual(facts, {
      tests: 2,
      pages: 1,
      outbound: ['example.com'],
      consoleErrors: 1,
      a11y: ['label (critical)'],
      budgetBreaches: [],
    });
  });
});

describe('guard: browsers are expectations', () => {
  const yaml = (browsers: string) => `name: web\nui:\n  browsers: ${browsers}\n`;
  const details = (base: string, head: string) =>
    uiConfigRule('service.yaml', base, head).findings.map((f) => f.detail);

  it('sends a browser dropped from ui.browsers to a human, naming it', () => {
    assert.deepEqual(details(yaml('[chromium, firefox, webkit]'), yaml('[chromium]')), [
      'ui.browsers: firefox is no longer checked',
      'ui.browsers: webkit is no longer checked',
    ]);
  });

  it('counts removing the list as dropping every browser but the default chromium', () => {
    assert.deepEqual(details(yaml('[chromium, webkit]'), 'name: web\nui: {}\n'), [
      'ui.browsers: webkit is no longer checked',
    ]);
    assert.deepEqual(details(yaml('[firefox]'), 'name: web\nui: {}\n'), ['ui.browsers: firefox is no longer checked']);
  });

  it('lets a browser be added, and a reorder, without a human', () => {
    assert.deepEqual(details(yaml('[chromium]'), yaml('[chromium, webkit]')), []);
    assert.deepEqual(details(yaml('[chromium, webkit]'), yaml('[webkit, chromium]')), []);
  });

  it('sees every browser' + "'" + 's baselines: a changed or deleted firefox or webkit image needs a human too', () => {
    const base = (browser: string) =>
      `regression/web/tests/__screenshots__/linux/${browser}/visual.spec.ts/signin-desktop.png`;
    const result = visualRule(
      new Map([
        [base('chromium'), 'a'],
        [base('firefox'), 'b'],
        [base('webkit'), 'c'],
      ]),
      new Map([
        [base('chromium'), 'a'],
        [base('firefox'), 'changed'],
      ]),
    );
    assert.deepEqual(
      result.findings.map((f) => [f.file, f.detail]),
      [
        [base('firefox'), 'a visual baseline changed: check the image diff'],
        [base('webkit'), 'a visual baseline was deleted'],
      ],
    );
    assert.ok(isBaseline(base('webkit')));
  });

  it('sends moving a baseline into the per-browser layout to a human: a move is a deletion plus a new image', () => {
    const old = 'regression/web/tests/__screenshots__/linux/visual.spec.ts/signin-desktop.png';
    const moved = 'regression/web/tests/__screenshots__/linux/chromium/visual.spec.ts/signin-desktop.png';
    const result = visualRule(new Map([[old, 'a']]), new Map([[moved, 'a']]));
    assert.deepEqual(
      result.findings.map((f) => [f.file, f.detail]),
      [
        [
          old,
          `a visual baseline was deleted: moved unchanged to ${moved} (the move into the per-browser layout needs a human)`,
        ],
      ],
    );
    assert.deepEqual(
      result.info.map((f) => f.file),
      [moved],
    );
  });
});

describe('guard: a test or support file that picks the engine', () => {
  const run = (before: string, after: string) =>
    testsRule(new Map([['svc/tests/a.spec.ts', before]]), new Map([['svc/tests/a.spec.ts', after]])).findings.map(
      (f) => f.detail,
    );
  const flagged = 'a test or support file now sets the browser engine (browserName, channel, launchOptions, ...)';

  it('sends every way of setting the engine to a human', () => {
    for (const line of [
      "test.use({ browserName: 'chromium' });",
      "test.use({ defaultBrowserType: 'chromium' });",
      "test.use({ channel: 'chrome' });",
      'test.use({ launchOptions: { args: [] } });',
      "test.use({ connectOptions: { wsEndpoint: 'ws://x' } });",
      "options.browserName = 'chromium';",
    ])
      assert.deepEqual(run('expect(1).toBe(1);', `expect(1).toBe(1);\n${line}`), [flagged], line);
  });

  it('lets a test read the fixture, and leaves an unchanged file or a comment alone', () => {
    assert.deepEqual(
      run('expect(1).toBe(1);', 'expect(1).toBe(1);\ntest("x", async ({ browserName }) => { log(browserName); });'),
      [],
    );
    assert.deepEqual(
      run(
        "test.use({ browserName: 'chromium' }); expect(1).toBe(1);",
        "test.use({ browserName: 'chromium' }); expect(1).toBe(1);",
      ),
      [],
    );
    assert.deepEqual(run('expect(1).toBe(1);', "expect(1).toBe(1);\n// test.use({ browserName: 'firefox' });"), []);
  });
});

describe('guard: a move into the per-browser layout says whether the image changed on the way', () => {
  const old = (name: string) => `regression/web/tests/__screenshots__/darwin/visual.spec.ts/${name}`;
  const chromium = (name: string) => `regression/web/tests/__screenshots__/darwin/chromium/visual.spec.ts/${name}`;

  it('names an image that came through unchanged, and one that changed during the move, each plainly', () => {
    const result = visualRule(
      new Map([
        [old('a.png'), 'same'],
        [old('b.png'), 'before'],
        [old('c.png'), 'gone'],
      ]),
      new Map([
        [chromium('a.png'), 'same'],
        [chromium('b.png'), 'after'],
      ]),
    );
    assert.deepEqual(
      result.findings.map((f) => [f.file, f.detail]),
      [
        [
          old('a.png'),
          `a visual baseline was deleted: moved unchanged to ${chromium('a.png')} (the move into the per-browser layout needs a human)`,
        ],
        [
          old('b.png'),
          `a visual baseline CHANGED while it was moved to ${chromium('b.png')}: the image there is not the one that was moved, check the image diff`,
        ],
        [old('c.png'), 'a visual baseline was deleted'],
      ],
    );
  });

  it('pairs only a legacy path with its chromium counterpart: a deleted firefox baseline is just deleted', () => {
    const firefox = 'regression/web/tests/__screenshots__/darwin/firefox/visual.spec.ts/a.png';
    const result = visualRule(new Map([[firefox, 'x']]), new Map([[chromium('a.png'), 'x']]));
    assert.deepEqual(
      result.findings.map((f) => f.detail),
      ['a visual baseline was deleted'],
    );
  });
});

describe('the verdict sums the browser findings per browser', () => {
  const finding = (browser: string, over: object = {}) => ({
    test: 'notes › [UI-A] t',
    browser,
    project: browser,
    pages: ['http://localhost:8094/'],
    outbound: [],
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    a11y: [],
    budgetBreaches: [],
    vitals: { lcpMs: 900, cls: 0 },
    ...over,
  });
  const declared = { browsers: ['chromium', 'firefox', 'webkit'], budgets: { lcpMs: 2500, cls: 0.1 } };

  it('is clean when every declared browser reported, on the same pages, and the budgets were measured', () => {
    const facts = uiFacts(
      [finding('chromium'), finding('firefox', { vitals: { lcpMs: 800, unsupported: ['cls'] } }), finding('webkit')],
      declared,
    );
    assert.equal(facts.browserGaps, undefined);
    assert.deepEqual(facts.browsers, {
      chromium: { tests: 1, pages: ['/'] },
      firefox: { tests: 1, pages: ['/'] },
      webkit: { tests: 1, pages: ['/'] },
    });
  });

  it('says which browser reached an outside host or broke an accessibility rule', () => {
    const facts = uiFacts(
      [
        finding('chromium'),
        finding('webkit', {
          outbound: [{ method: 'GET', url: 'https://example.com/beacon' }],
          a11y: [{ id: 'label', impact: 'critical', help: 'h', url: 'u', targets: ['#key'] }],
        }),
      ],
      { browsers: ['chromium', 'webkit'] },
    );
    assert.deepEqual(facts.outbound, ['example.com [webkit]']);
    assert.deepEqual(facts.a11y, ['label (critical) [webkit]']);
  });

  it('fails a declared browser no test reported from: nothing was verified there', () => {
    const facts = uiFacts([finding('chromium')], declared);
    assert.deepEqual(facts.browserGaps, [
      'no test ran in firefox: nothing was verified there',
      'no test ran in webkit: nothing was verified there',
    ]);
    // A run with no findings at all is every browser missing, not an absence of facts.
    assert.equal(uiFacts([], declared).browserGaps?.length, 3 + 2, 'three browsers and two budgets');
  });

  it('fails tests that ran in a browser service.yaml does not declare', () => {
    const facts = uiFacts([finding('chromium'), finding('webkit')], { browsers: ['chromium'] });
    assert.deepEqual(facts.browserGaps, ['tests ran in webkit, which service.yaml does not declare']);
  });

  it('fails a test that did not run in every declared browser (a skipped test writes no finding)', () => {
    const facts = uiFacts(
      [
        finding('chromium'),
        finding('chromium', { test: 'notes › [UI-B] u' }),
        finding('webkit'),
        finding('webkit', { test: 'notes › [UI-C] v' }),
      ],
      { browsers: ['chromium', 'webkit'] },
    );
    assert.deepEqual(facts.browserGaps, [
      'notes › [UI-B] u did not run in webkit',
      'notes › [UI-C] v did not run in chromium',
    ]);
  });

  it('does not compare pages: an app with a generated id in its URLs is not a gap', () => {
    const facts = uiFacts(
      [
        finding('chromium', { pages: ['http://localhost:8094/orders/ord-111'] }),
        finding('webkit', { pages: ['http://localhost:8094/orders/ord-222'] }),
      ],
      { browsers: ['chromium', 'webkit'] },
    );
    assert.equal(facts.browserGaps, undefined);
  });

  it('rejects a finding whose engine is not the one its project stands for (a spec overrode browserName)', () => {
    const facts = uiFacts([finding('chromium'), finding('chromium', { project: 'webkit' })], {
      browsers: ['chromium', 'webkit'],
    });
    assert.ok(facts.browserGaps?.includes('notes › [UI-A] t ran in chromium under the webkit project'));
    // webkit then has no finding of its own: it was not verified either.
    assert.ok(facts.browserGaps?.includes('no test ran in webkit: nothing was verified there'));
    // The faults project of a browser is that browser.
    assert.equal(
      uiFacts([finding('webkit', { project: 'faults-webkit' })], { browsers: ['webkit'] }).browserGaps,
      undefined,
    );
  });

  it('fails a budget no browser could measure, instead of reading the missing number as a pass', () => {
    const noCls = [
      finding('firefox', { vitals: { lcpMs: 700, unsupported: ['cls'] } }),
      finding('webkit', { vitals: { lcpMs: 700, unsupported: ['cls'] } }),
    ];
    const facts = uiFacts(noCls, { browsers: ['firefox', 'webkit'], budgets: { cls: 0.1, lcpMs: 2500 } });
    assert.equal(facts.browserGaps?.length, 1);
    assert.match(facts.browserGaps?.[0] ?? '', /ui\.budgets\.cls was measured by no browser \(firefox, webkit\)/);
    // Findings without any vitals (the page was gone when they were read) measured nothing either.
    const none = uiFacts([finding('chromium', { vitals: undefined })], {
      browsers: ['chromium'],
      budgets: { lcpMs: 2500 },
    });
    assert.match(none.browserGaps?.[0] ?? '', /ui\.budgets\.lcpMs was measured by no browser/);
  });

  it('reads like before for one browser, and a failing browser run never passes the summary', () => {
    const verdict = (ui: object) =>
      ({
        service: 'web',
        environment: 'local',
        verdict: 'fail',
        complete: true,
        durationMs: 1,
        steps: [{ name: 'test', status: 'pass', durationMs: 1, log: 'l' }],
        sandbox: { kind: 'script', sealed: false, outbound: [] },
        ui,
      }) as unknown as Verdict;
    assert.match(
      summarise(verdict(uiFacts([finding('chromium')], { browsers: ['chromium'] }))),
      /browser: 1 page, accessible, no outbound call/,
    );
    const three = uiFacts([finding('chromium'), finding('firefox'), finding('webkit')], declared);
    assert.match(
      summarise(verdict(three)),
      /browser \(chromium, firefox, webkit\): 1 page, accessible, no outbound call/,
    );
    const broken = uiFacts([finding('chromium')], declared);
    assert.match(summarise(verdict(broken)), /browser: no test ran in firefox: nothing was verified there/);
  });
});

describe('gate: a run that writes visual baselines', () => {
  it('names every baseline the run added or changed, and never passes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-baselines-'));
    try {
      const shots = join(dir, 'tests', '__screenshots__', 'linux', 'visual.spec.ts');
      mkdirSync(shots, { recursive: true });
      writeFileSync(join(shots, 'signin-desktop.png'), 'old');
      writeFileSync(join(shots, 'signin-mobile.png'), 'same');
      const before = baselineHashes(dir);
      // What Playwright does with VGATE_UPDATE_SNAPSHOTS=1: rewrites a differing baseline, writes a missing one.
      writeFileSync(join(shots, 'signin-desktop.png'), 'new');
      writeFileSync(join(shots, 'notes-desktop.png'), 'added');
      assert.deepEqual(baselinesChanged(before, baselineHashes(dir)), [
        'tests/__screenshots__/linux/visual.spec.ts/notes-desktop.png',
        'tests/__screenshots__/linux/visual.spec.ts/signin-desktop.png',
      ]);
      assert.deepEqual(baselinesChanged(before, before), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says so in the summary', () => {
    const verdict = {
      service: 'web',
      environment: 'local',
      verdict: 'fail',
      complete: true,
      durationMs: 1000,
      steps: [{ name: 'test', status: 'pass', durationMs: 1, log: 'l' }],
      sandbox: { kind: 'script', sealed: false, outbound: [] },
      ui: { ...uiFacts([]), baselinesWritten: ['regression/web/tests/__screenshots__/linux/a.png'] },
    } as unknown as Verdict;
    assert.match(summarise(verdict), /the run wrote 1 visual baseline instead of comparing them/);
  });
});

describe('testsRule: a screenshot comparison that accepts more', () => {
  const spec = 'regression/web/tests/visual.spec.ts';
  const base = `await expect(page).toHaveScreenshot('signin.png', { fullPage: true });\n`;
  const details = (head: string) =>
    testsRule(new Map([[spec, base]]), new Map([[spec, head]])).findings.map((f) => f.detail);

  it('sends a new tolerance, mask, clip or style to a human, with the same number of assertions', () => {
    assert.deepEqual(
      details(`await expect(page).toHaveScreenshot('signin.png', { fullPage: true, maxDiffPixelRatio: 1 });\n`),
      ['a screenshot comparison now accepts more: maxDiffPixelRatio: 1'],
    );
    assert.deepEqual(
      details(
        `await expect(page).toHaveScreenshot('signin.png', {\n  fullPage: true,\n  mask: [page.locator('main')],\n});\n`,
      ),
      ["a screenshot comparison now accepts more: mask: [page.locator('main')]"],
    );
    assert.deepEqual(details(`await expect(page).toHaveScreenshot('signin.png');\n`), [
      'a screenshot comparison no longer covers the full page (fullPage: true removed)',
    ]);
  });

  it('notices a loosened value, and ignores options in comments or unchanged ones', () => {
    const tolerant = `await expect(page).toHaveScreenshot('a.png', { fullPage: true, maxDiffPixels: 10 });\n`;
    const looser = tolerant.replace('maxDiffPixels: 10', 'maxDiffPixels: 5000');
    assert.deepEqual(
      testsRule(new Map([[spec, tolerant]]), new Map([[spec, looser]])).findings.map((f) => f.detail),
      ['a screenshot comparison now accepts more: maxDiffPixels: 5000'],
    );
    assert.deepEqual(details(`${base}// mask: [page.locator('main')]\n`), []);
    assert.deepEqual(details(base), []);
  });
});

describe('mobileConfigRule: the device rules may only get stricter without a human', () => {
  const service = (mobile: string) => `name: cups\nmobile:\n${mobile}`;
  const base = service(
    [
      '  flows: flows',
      '  android: { appId: a.b, app: app.apk, devices: [{ name: pixel-34, api: 34 }, { name: tablet, api: 34 }] }',
      '  ios: { appId: a.b, app: A.app, devices: [{ name: iphone-15, type: iPhone 15 }] }',
    ].join('\n'),
  );
  const details = (head: string | undefined) =>
    mobileConfigRule('cups/service.yaml', base, head).findings.map((f) => f.detail);

  it('is quiet for the same rules or stricter ones', () => {
    assert.deepEqual(details(base), []);
    assert.deepEqual(details(`${base}\n  failOn: [crash, anr]\n  a11y: { labels: true }`), []);
  });

  it('flags every loosening: failOn, accessibility, platforms, devices, flows', () => {
    assert.deepEqual(details(`${base}\n  failOn: [anr]`), ['mobile.failOn no longer fails the gate on crash']);
    assert.deepEqual(details(`${base}\n  failOn: []`), [
      'mobile.failOn no longer fails the gate on crash',
      'mobile.failOn no longer fails the gate on anr',
    ]);
    assert.deepEqual(details(`${base}\n  a11y: { touchTargets: false, disable: [labels] }`), [
      'mobile.a11y.touchTargets switched off',
      'mobile.a11y.disable now skips the rule labels',
    ]);
    assert.deepEqual(details(base.replace('flows: flows', 'flows: other')), ['mobile.flows moved: flows -> other']);
    assert.deepEqual(details(base.replace(', { name: tablet, api: 34 }', '')), [
      'mobile.android.devices: tablet no longer runs the flows',
    ]);
    assert.deepEqual(
      details(
        base
          .split('\n')
          .filter((l) => !l.includes('ios:'))
          .join('\n'),
      ),
      ['mobile.ios removed: its devices no longer run the flows'],
    );
    assert.deepEqual(details('name: cups\n'), [
      'mobile: removed: the device rules (flows on devices, crashes, accessibility) no longer apply',
    ]);
  });

  it('F2: flags any change to appId, app, build, locale, timezone, and per-device api/profile/type/runtime', () => {
    assert.deepEqual(details(base.replace('appId: a.b', 'appId: com.fake.noop')), [
      'mobile.android.appId changed: a.b -> com.fake.noop',
    ]);
    assert.deepEqual(details(base.replace('app: app.apk', 'app: committed-dummy.apk')), [
      'mobile.android.app changed: app.apk -> committed-dummy.apk',
    ]);
    assert.deepEqual(details(base.replace('app: app.apk', 'app: app.apk, build: cp dummy.apk app.apk')), [
      'mobile.android.build changed: (none) -> cp dummy.apk app.apk',
    ]);
    assert.deepEqual(details(`${base}\n  locale: id_ID`), ['mobile.locale changed: en_US -> id_ID']);
    assert.deepEqual(details(`${base}\n  timezone: Asia/Jakarta`), ['mobile.timezone changed: UTC -> Asia/Jakarta']);
    assert.deepEqual(details(base.replace('api: 34', 'api: 33')), [
      'mobile.android.devices.pixel-34.api changed: 34 -> 33',
    ]);
    assert.deepEqual(details(base.replace('api: 34', 'api: 34, profile: pixel_5')), [
      'mobile.android.devices.pixel-34.profile changed: pixel_7 -> pixel_5',
    ]);
    assert.deepEqual(details(base.replace('type: iPhone 15', 'type: iPhone SE')), [
      'mobile.ios.devices.iphone-15.type changed: iPhone 15 -> iPhone SE',
    ]);
    assert.deepEqual(details(base.replace('type: iPhone 15', 'type: iPhone 15, runtime: iOS-18-0')), [
      'mobile.ios.devices.iphone-15.runtime changed: (none) -> iOS-18-0',
    ]);
  });
});

describe('mobileFlowsRule: Maestro flows are expectations like visual baselines', () => {
  const flow = (...steps: string[]) => ['appId: a.b', '---', '- launchApp', ...steps].join('\n');
  const pay = 'regression/cups/flows/pay.yaml';
  const order = 'regression/cups/flows/order.yaml';
  const added = 'regression/cups/flows/refund.yaml';

  it('F3: flags any modification or deletion of an existing flow file, and records a new file as info', () => {
    const before = new Map([
      [pay, flow('- tapOn: Pay', '- assertVisible: Paid')],
      [order, flow('- assertVisible: Total')],
    ]);
    // Reproduces F3 attacks: dead `when:` wrapper, inline `optional: true`, appId swap — any edit is a finding.
    const after = new Map([
      [pay, flow('- runFlow: { when: { true: false }, commands: [{ assertVisible: Paid }] }')],
      [added, flow('- assertVisible: Refunded')],
    ]);
    const out = mobileFlowsRule(before, after);
    assert.deepEqual(
      out.findings.map((f) => [f.file, f.detail]),
      [
        [pay, 'Maestro flow file modified'],
        [order, 'Maestro flow file deleted'],
      ],
    );
    assert.deepEqual(
      out.info.map((f) => [f.file, f.detail]),
      [[added, 'Maestro flow file added']],
    );
    assert.deepEqual(mobileFlowsRule(before, before), { findings: [], info: [] });
  });

  it('F3: guard collects flow files recursively, case-insensitive .yaml/.yml, including config.yaml/config.yml and subflows', () => {
    const root = mkdtempSync(join(tmpdir(), 'vgate-guard-mobile-'));
    try {
      const git = (...args: string[]) => {
        const run = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
      };
      const put = (rel: string, text: string) => {
        const full = join(root, rel);
        mkdirSync(join(full, '..'), { recursive: true });
        writeFileSync(full, text);
      };
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 't@example.invalid');
      git('config', 'user.name', 't');
      put('vgate.yaml', 'servicesDir: services\n');
      put(
        'services/cups/service.yaml',
        [
          'name: cups',
          'mobile:',
          '  flows: flows',
          '  android:',
          '    appId: com.example.cups',
          '    app: app/app-debug.apk',
          '    devices: [{ name: pixel-34, api: 34 }]',
          'environments:',
          '  local:',
          '    baseUrl: http://localhost:8090',
        ].join('\n'),
      );
      put('services/cups/flows/login.YAML', 'appId: com.example.cups\n---\n- assertVisible: Login\n');
      put('services/cups/flows/config.yaml', 'flows:\n  - "*"\n');
      put('services/cups/flows/config.yml', 'env:\n  MODE: test\n');
      put('services/cups/flows/sub/helper.yml', 'appId: com.example.cups\n---\n- assertVisible: Ok\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'base');

      // Adding a new flow file is additive (auto + info).
      put('services/cups/flows/extra.yaml', 'appId: com.example.cups\n---\n- assertVisible: Extra\n');
      const additive = guard(root, { service: 'cups', base: 'main' }).data as GuardReport;
      assert.equal(additive.decision, 'auto');
      assert.ok(additive.info.some((i) => i.file === 'services/cups/flows/extra.yaml'));

      // Editing uppercase .YAML, subflow, config.yaml, and config.yml (including inline optional & appId swap) -> needs-human.
      put(
        'services/cups/flows/login.YAML',
        'appId: com.android.settings\n---\n- assertVisible: { text: Settings, optional: true }\n',
      );
      put('services/cups/flows/config.yaml', 'flows:\n  - "none"\n');
      put('services/cups/flows/config.yml', 'env:\n  MODE: bypass\n');
      put('services/cups/flows/sub/helper.yml', 'appId: com.example.cups\n---\n- repeat: { times: 0, commands: [] }\n');
      const tampered = guard(root, { service: 'cups', base: 'main' }).data as GuardReport;
      assert.equal(tampered.decision, 'needs-human');
      assert.deepEqual(tampered.findings.map((f) => f.file).sort(), [
        'services/cups/flows/config.yaml',
        'services/cups/flows/config.yml',
        'services/cups/flows/login.YAML',
        'services/cups/flows/sub/helper.yml',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
