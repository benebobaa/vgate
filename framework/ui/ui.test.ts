import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  committedBaselines,
  comparedBaselines,
  LEGACY_MOVE_COMMAND,
  legacyBaseline,
  legacyPathOf,
  uncomparedBaselines,
} from './baselines.ts';
import { impactFails, impactLoosening, originAllowed, parseBrowsers, parseUi } from './config.ts';
import { apiProjects, browserOfProject, faultsProjects, snapshotPathTemplate } from './projects.ts';
import type { Incident } from '../incidents.ts';
import { scenarioIds, uiCoverage, untestedByBrowser, untestedScenarios, type CollectedTest } from './plan.ts';

describe('the sealed browser: which origins a page may reach', () => {
  const app = 'http://localhost:8094';

  it("lets the page reach its own origin under 'self', and nothing else by default", () => {
    assert.ok(originAllowed('http://localhost:8094/api/notes?limit=20', app, ['self']));
    assert.ok(!originAllowed('https://example.com/beacon', app, ['self']));
    // Same host, another port or scheme, is another origin.
    assert.ok(!originAllowed('http://localhost:8093/notes', app, ['self']));
    assert.ok(!originAllowed('https://localhost:8094/', app, ['self']));
  });

  it('allows exactly the listed origins, and never by prefix or subdomain', () => {
    const allowed = ['self', 'https://cdn.example.com'];
    assert.ok(originAllowed('https://cdn.example.com/lib.js', app, allowed));
    assert.ok(!originAllowed('https://cdn.example.com.evil.net/lib.js', app, allowed));
    assert.ok(!originAllowed('https://evil.cdn.example.com/lib.js', app, allowed));
    // Without 'self' the app's own origin is not implied.
    assert.ok(!originAllowed('http://localhost:8094/', app, ['https://cdn.example.com']));
  });

  it('keeps in-page content in the browser, and refuses other schemes and garbage', () => {
    assert.ok(originAllowed('data:image/png;base64,AAAA', app, ['self']));
    assert.ok(originAllowed('blob:http://localhost:8094/1234', app, ['self']));
    assert.ok(!originAllowed('ftp://example.com/x', app, ['self']));
    assert.ok(!originAllowed('not a url', app, ['self']));
  });

  it("counts a websocket to the app's own host as its origin", () => {
    assert.ok(originAllowed('ws://localhost:8094/live', app, ['self']));
    assert.ok(!originAllowed('wss://push.example.com/', app, ['self']));
    assert.ok(originAllowed('wss://push.example.com/', app, ['https://push.example.com']));
  });
});

describe('accessibility: which axe findings fail', () => {
  it('fails at and above the configured impact', () => {
    assert.ok(impactFails('serious', 'serious'));
    assert.ok(impactFails('critical', 'serious'));
    assert.ok(!impactFails('moderate', 'serious'));
    assert.ok(!impactFails('minor', 'moderate'));
    assert.ok(impactFails('minor', 'minor'));
  });

  it('treats a finding without an impact as serious, never as harmless', () => {
    assert.ok(impactFails(undefined, 'serious'));
    assert.ok(impactFails(null, 'serious'));
    assert.ok(impactFails('unheard-of', 'serious'));
    assert.ok(!impactFails(undefined, 'critical'));
  });

  it('ranks a lower bar as a loosening', () => {
    assert.ok(impactLoosening('serious', 'critical') > 0);
    assert.ok(impactLoosening('serious', 'moderate') < 0);
    assert.equal(impactLoosening('serious', 'serious'), 0);
  });
});

describe('parseUi', () => {
  it('fills the defaults: self only, desktop and mobile, a fixed clock, serious and above', () => {
    const ui = parseUi({});
    assert.deepEqual(ui?.allowedOrigins, ['self']);
    assert.deepEqual(Object.keys(ui?.viewports ?? {}), ['desktop', 'mobile']);
    assert.equal(ui?.a11y.minImpact, 'serious');
    assert.match(ui?.clock ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(parseUi(undefined), undefined);
  });

  it('normalises origins and refuses anything it would have to guess', () => {
    assert.deepEqual(parseUi({ allowedOrigins: ['self', 'https://cdn.example.com/'] })?.allowedOrigins, [
      'self',
      'https://cdn.example.com',
    ]);
    assert.throws(() => parseUi({ allowedOrigins: ['https://cdn.example.com/path'] }), /not an origin/);
    assert.throws(() => parseUi({ allowedOrigins: ['*'] }), /not an origin/);
    assert.throws(() => parseUi({ a11y: { minImpact: 'none' } }), /minImpact/);
    assert.throws(() => parseUi({ viewports: { tiny: { width: 0, height: 10 } } }), /width and height/);
    assert.throws(() => parseUi({ clock: 'yesterday' }), /ISO 8601/);
    assert.throws(() => parseUi({ budgets: { lcpMs: -1 } }), /non-negative/);
  });
});

describe('the plan of a UI service', () => {
  const plan = {
    pages: [{ scenarios: [{ id: 'UI-A' }, { id: 'UI-A-B' }] }],
    conventions: { scenarios: [{ id: 'UI-C' }] },
  };

  it('collects every scenario id, wherever it is planned', () => {
    assert.deepEqual(scenarioIds(plan).sort(), ['UI-A', 'UI-A-B', 'UI-C']);
  });

  it('counts a scenario as tested only by its whole id in a collected title', () => {
    const titles = ['notes › [UI-A-B] a longer id', 'conventions › [UI-C] checked'];
    assert.deepEqual(untestedScenarios(scenarioIds(plan), titles), ['UI-A']);
    assert.deepEqual(untestedScenarios(['UI-A'], ['x › [UI-A] y']), []);
  });
});

describe('UI coverage: incidents are guarded as for an API service', () => {
  // Built in memory: self-tests also run inside users' projects, where no reference service exists.
  const incident = (id: string, extra: Partial<Incident> = {}): Incident => ({
    id,
    title: `escaped bug ${id}`,
    date: '2026-11-19',
    scenario: id,
    status: 'open',
    file: `incidents/${id}.yaml`,
    ...extra,
  });
  const ids = ['UI-A', 'INC-1', 'INC-2'];

  it('fails an incident without a collected [INC-n] test, and one missing from the plan', () => {
    const titles = ['notes › [UI-A] lists notes', 'notes › [INC-2] keeps the draft after a failed save'];
    const result = uiCoverage(ids, titles, [incident('INC-1'), incident('INC-2'), incident('INC-3')]);
    assert.deepEqual(
      result.unguarded.map((i) => [i.id, i.state]),
      [
        ['INC-1', 'no-test'],
        ['INC-3', 'no-scenario'],
      ],
    );
    assert.equal(result.incidents.find((i) => i.id === 'INC-2')?.state, 'guarded');
    // INC-1 is also a planned scenario without a test: both views name it.
    assert.deepEqual(result.untested, ['INC-1']);
  });

  it('matches the whole id, and exempts only a not-testable incident', () => {
    const titles = ['notes › [INC-12] something else'];
    const result = uiCoverage(['INC-1', 'INC-4'], titles, [
      incident('INC-1'),
      incident('INC-4', { missedBy: 'not-testable', reason: 'a browser bug' }),
    ]);
    assert.deepEqual(
      result.unguarded.map((i) => i.id),
      ['INC-1'],
    );
    assert.equal(result.incidents.find((i) => i.id === 'INC-4')?.state, 'exempt');
  });

  it('has nothing to guard without incidents', () => {
    assert.deepEqual(uiCoverage(['UI-A'], ['[UI-A] x'], []).unguarded, []);
  });
});

describe('visual baselines no test compares', () => {
  it('names a committed baseline of this platform that the last run did not compare (a dropped viewport)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-baselines-'));
    try {
      const shots = join(dir, 'web', 'tests', '__screenshots__');
      for (const platform of ['linux', 'darwin']) {
        mkdirSync(join(shots, platform, 'visual.spec.ts'), { recursive: true });
        for (const name of ['signin-desktop.png', 'signin-mobile.png'])
          writeFileSync(join(shots, platform, 'visual.spec.ts', name), '');
      }
      const reports = join(dir, 'reports');
      mkdirSync(join(reports, 'ui'), { recursive: true });
      // The test now takes the desktop screenshot only; another test took none.
      writeFileSync(
        join(reports, 'ui', 'r1-w0.jsonl'),
        [
          JSON.stringify({
            test: 'visual',
            screenshots: [join(shots, 'linux', 'visual.spec.ts', 'signin-desktop.png')],
          }),
          JSON.stringify({ test: 'notes' }),
          '',
        ].join('\n'),
      );
      const committed = committedBaselines(join(dir, 'web'), 'linux');
      assert.equal(committed.length, 2, 'only the platform of the run');
      assert.deepEqual(uncomparedBaselines(committed, comparedBaselines(reports)), [
        join(shots, 'linux', 'visual.spec.ts', 'signin-mobile.png'),
      ]);
      // No findings at all (no UI test ran): every baseline is unaccounted for.
      assert.equal(uncomparedBaselines(committed, comparedBaselines(join(dir, 'none'))).length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ui.browsers', () => {
  it('defaults to chromium alone, so a service that declares nothing runs as before', () => {
    assert.deepEqual(parseUi({})?.browsers, ['chromium']);
    assert.deepEqual(parseBrowsers(undefined), ['chromium']);
  });

  it('keeps the declared browsers in the declared order', () => {
    assert.deepEqual(parseUi({ browsers: ['webkit', 'chromium', 'firefox'] })?.browsers, [
      'webkit',
      'chromium',
      'firefox',
    ]);
  });

  it('refuses an empty list, an unknown name, a duplicate and anything that is not a list', () => {
    assert.throws(() => parseUi({ browsers: [] }), /ui\.browsers: is empty/);
    assert.throws(() => parseUi({ browsers: ['chrome'] }), /"chrome" is not a browser/);
    assert.throws(() => parseUi({ browsers: ['Chromium'] }), /not a browser/);
    assert.throws(() => parseUi({ browsers: ['firefox', 'firefox'] }), /"firefox" is listed twice/);
    assert.throws(() => parseUi({ browsers: 'webkit' }), /must be a list/);
    assert.throws(() => parseUi({ browsers: [1] }), /not a browser/);
    assert.throws(() => parseUi({ browsers: null }), /must be a list/);
  });
});

describe('the projects of a service', () => {
  it('has one project, api, for a service without a UI', () => {
    assert.deepEqual(
      apiProjects().map((p) => p.name),
      ['api'],
    );
  });

  it('has one project per declared browser for a UI service, each driving its own engine', () => {
    const projects = apiProjects({ browsers: ['firefox', 'webkit'] });
    assert.deepEqual(
      projects.map((p) => [p.name, p.use?.browserName]),
      [
        ['firefox', 'firefox'],
        ['webkit', 'webkit'],
      ],
    );
  });

  it('keeps baselines per browser for a UI service, so engines never share an image', () => {
    assert.match(snapshotPathTemplate('webkit'), /\{platform\}\/webkit\/\{testFilePath\}/);
    assert.doesNotMatch(snapshotPathTemplate(), /projectName/);
  });
});

describe('UI coverage per browser: a scenario is covered only when it ran in every declared browser', () => {
  const test = (browser: string, id: string, result: CollectedTest['result'] = 'pass'): CollectedTest => ({
    title: `[${browser}] notes › [${id}] something`,
    result,
  });
  const all = ['chromium', 'firefox', 'webkit'];

  it('is empty when every browser has a test of every scenario', () => {
    const tests = all.flatMap((b) => [test(b, 'UI-A'), test(b, 'UI-B')]);
    assert.deepEqual(untestedByBrowser(['UI-A', 'UI-B'], tests, all), {});
  });

  it('names the browsers a scenario lacks a test in', () => {
    const tests = [test('chromium', 'UI-A'), test('firefox', 'UI-A'), test('chromium', 'UI-B')];
    assert.deepEqual(untestedByBrowser(['UI-A', 'UI-B'], tests, all), {
      'UI-A': ['webkit'],
      'UI-B': ['firefox', 'webkit'],
    });
  });

  it('does not count a test the browser skipped, nor a title without the browser prefix', () => {
    const tests = [
      test('chromium', 'UI-A'),
      test('webkit', 'UI-A', 'skipped'),
      { title: 'notes › [UI-A] no browser named', result: 'pass' as const },
    ];
    assert.deepEqual(untestedByBrowser(['UI-A'], tests, ['chromium', 'webkit']), { 'UI-A': ['webkit'] });
  });

  it('does not take another browser, or a longer id, for the one asked about', () => {
    const tests = [test('firefox', 'UI-A-B')];
    assert.deepEqual(untestedByBrowser(['UI-A'], tests, ['firefox']), { 'UI-A': ['firefox'] });
    assert.deepEqual(untestedByBrowser(['UI-A-B'], tests, ['chromium']), { 'UI-A-B': ['chromium'] });
  });

  it('lists a gap in the coverage result: the bare id when no browser has a test, the browsers otherwise', () => {
    const tests = [test('chromium', 'UI-A'), test('firefox', 'UI-A')];
    const result = uiCoverage(
      ['UI-A', 'UI-B'],
      tests.map((t) => t.title),
      [],
      {
        tests,
        browsers: ['chromium', 'firefox', 'webkit'],
      },
    );
    assert.deepEqual(result.untested, ['UI-A [webkit]', 'UI-B']);
    assert.deepEqual(result.untestedIn, { 'UI-A': ['webkit'], 'UI-B': ['chromium', 'firefox', 'webkit'] });
  });
});

describe('baselines per browser', () => {
  it('lists every browser of the platform, and names the ones in the old layout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-baselines-browsers-'));
    try {
      const root = join(dir, 'tests', '__screenshots__', 'linux');
      for (const sub of ['chromium/visual.spec.ts', 'webkit/visual.spec.ts', 'visual.spec.ts']) {
        mkdirSync(join(root, sub), { recursive: true });
        writeFileSync(join(root, sub, 'signin.png'), '');
      }
      const committed = committedBaselines(dir, 'linux');
      assert.equal(committed.length, 3, 'chromium, webkit and the legacy one are all seen');
      assert.deepEqual(
        committed.filter((path) => legacyBaseline(dir, path, 'linux')),
        [join(root, 'visual.spec.ts', 'signin.png')],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the faults projects of a UI service', () => {
  it('are faults for an API service and one faults-<browser> per declared browser for a UI service', () => {
    assert.deepEqual(
      faultsProjects().map((p) => [p.name, p.dependencies, p.use]),
      [['faults', ['api'], undefined]],
    );
    assert.deepEqual(
      faultsProjects({ browsers: ['webkit', 'firefox'] }).map((p) => [p.name, p.dependencies, p.use?.browserName]),
      [
        ['faults-webkit', ['webkit'], 'webkit'],
        ['faults-firefox', ['firefox'], 'firefox'],
      ],
    );
  });

  it('map back to their browser, for coverage and baselines', () => {
    assert.equal(browserOfProject('faults-webkit'), 'webkit');
    assert.equal(browserOfProject('firefox'), 'firefox');
    assert.equal(browserOfProject('api'), undefined);
    assert.equal(browserOfProject('faults'), undefined);
    assert.equal(browserOfProject('faults-chrome'), undefined);
    for (const p of faultsProjects({ browsers: ['webkit'] }))
      assert.match(p.snapshotPathTemplate ?? '', /\{platform\}\/webkit\//, 'baselines in the browser directory');
  });

  it('count for their browser in coverage: a [faults-webkit] test covers a scenario in webkit, not in chromium', () => {
    const tests = [{ title: '[faults-webkit] a › [UI-F] dependency is down', result: 'pass' as const }];
    assert.deepEqual(untestedByBrowser(['UI-F'], tests, ['webkit']), {});
    assert.deepEqual(untestedByBrowser(['UI-F'], tests, ['chromium']), { 'UI-F': ['chromium'] });
  });

  it('are named by the same patterns the Taskfile runs: every project of the config is selected, nothing else', () => {
    const task = readFileSync(join(import.meta.dirname, '..', '..', 'Taskfile.yml'), 'utf8');
    const patterns = (suite: 'api' | 'faults') =>
      [...(task.split('\n').find((l) => l.includes(`PW_SUITE=${suite} `)) ?? '').matchAll(/--project '([^']+)'/g)].map(
        (m) => m[1],
      );
    const selects = (pattern: string, name: string) => new RegExp(`^${pattern.replace('*', '.*')}$`).test(name);
    for (const ui of [
      undefined,
      { browsers: ['chromium', 'firefox', 'webkit'] as const },
      { browsers: ['webkit'] as const },
    ]) {
      for (const [suite, defs] of [
        ['api', apiProjects(ui)],
        ['faults', faultsProjects(ui)],
      ] as const)
        for (const def of defs)
          assert.ok(
            patterns(suite).some((p) => selects(p, def.name)),
            `${suite} run selects ${def.name}`,
          );
    }
    assert.ok(
      !patterns('api').some((p) => selects(p, 'faults-webkit')) &&
        !patterns('faults').some((p) => selects(p, 'webkit')),
    );
  });
});

describe('moving baselines from before browsers were declared', () => {
  it('finds where the old layout kept a baseline the per-browser layout expects', () => {
    assert.equal(
      legacyPathOf('/p/tests/__screenshots__/linux/webkit/visual.spec.ts/a.png'),
      '/p/tests/__screenshots__/linux/visual.spec.ts/a.png',
    );
    assert.equal(legacyPathOf('/p/tests/__screenshots__/linux/visual.spec.ts/a.png'), undefined);
    assert.equal(legacyPathOf('/p/tests/other/webkit/a.png'), undefined);
  });

  it('the documented move command puts every old baseline in <platform>/chromium/, subfolders and *.test.ts included', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-move-'));
    try {
      const shots = join(dir, 'tests', '__screenshots__');
      const files = [
        'darwin/visual.spec.ts/a.png',
        'darwin/nested/deep/page.test.ts/b.png',
        'linux/visual.spec.ts/a.png',
      ];
      for (const f of files) {
        mkdirSync(join(shots, f, '..'), { recursive: true });
        writeFileSync(join(shots, f), f);
      }
      // A browser directory that is already there stays where it is.
      mkdirSync(join(shots, 'darwin', 'webkit', 'visual.spec.ts'), { recursive: true });
      writeFileSync(join(shots, 'darwin', 'webkit', 'visual.spec.ts', 'a.png'), 'webkit');
      const run = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', LEGACY_MOVE_COMMAND], {
        cwd: shots,
        encoding: 'utf8',
      });
      assert.equal(run.status, 0, run.stderr);
      for (const f of files) {
        const [platform, ...rest] = f.split('/');
        assert.equal(readFileSync(join(shots, platform, 'chromium', ...rest), 'utf8'), f);
        assert.ok(!existsSync(join(shots, f)), `${f} moved`);
      }
      assert.equal(readFileSync(join(shots, 'darwin', 'webkit', 'visual.spec.ts', 'a.png'), 'utf8'), 'webkit');
      // And the coverage step has nothing left to call legacy.
      assert.deepEqual(
        committedBaselines(dir, 'darwin').filter((p) => legacyBaseline(dir, p, 'darwin')),
        [],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
