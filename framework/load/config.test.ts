import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  durationSeconds,
  effectiveBudgets,
  parseLoadConfig,
  readLoadConfig,
  scriptPathProblem,
  statusOk,
} from './config.ts';

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const FILE = `
scenarios:
  checkout:
    script: load/checkout.js
    user: buyer
    rate: 50
    duration: 60s
    budgets: { p95Ms: 300, p99Ms: 800, errorRate: 0.01 }
  browse:
    script: load/browse.js
    rate: 200
    duration: 2m
    budgets: { p95Ms: 120 }
`;

describe('load.yaml', () => {
  it('loads scenarios with their rate, window and budgets', () => {
    const config = parseLoadConfig(FILE);
    assert.deepEqual(
      config.scenarios.map((s) => [s.name, s.script, s.user, s.rate, s.durationS, s.budgets]),
      [
        ['checkout', 'load/checkout.js', 'buyer', 50, 60, { p95Ms: 300, p99Ms: 800, errorRate: 0.01 }],
        ['browse', 'load/browse.js', undefined, 200, 120, { p95Ms: 120 }],
      ],
    );
  });

  it('refuses an unknown field anywhere, so a typo is never "no budget"', () => {
    const bad = (text: string) => assert.throws(() => parseLoadConfig(text), /not a field|not a budget|is not/);
    bad(`${FILE}\nextra: 1`);
    bad(FILE.replace('rate: 50', 'rate: 50\n    ratee: 5'));
    bad(FILE.replace('p95Ms: 300', 'p95ms: 300'));
    bad(FILE.replace('budgets: { p95Ms: 120 }', 'budgets: { p95Ms: 120, p90Ms: 5 }'));
  });

  it('keeps every limit: rate 1..2000 whole, duration 10s..10m, a budget that judges something', () => {
    const one = (patch: (s: string) => string) => () => parseLoadConfig(patch(FILE));
    assert.throws(
      one((s) => s.replace('rate: 50', 'rate: 0')),
      /rate must be/,
    );
    assert.throws(
      one((s) => s.replace('rate: 50', 'rate: 2001')),
      /rate must be/,
    );
    assert.throws(
      one((s) => s.replace('rate: 50', 'rate: 1.5')),
      /rate must be/,
    );
    assert.throws(
      one((s) => s.replace('rate: 50', "rate: '50'")),
      /rate must be/,
    );
    assert.throws(
      one((s) => s.replace('duration: 60s', 'duration: 9s')),
      /between 10s and 10m/,
    );
    assert.throws(
      one((s) => s.replace('duration: 60s', 'duration: 11m')),
      /between 10s and 10m/,
    );
    assert.throws(
      one((s) => s.replace('duration: 60s', 'duration: soon')),
      /expected a duration/,
    );
    assert.throws(
      one((s) => s.replace('{ p95Ms: 120 }', '{}')),
      /needs at least one/,
    );
    assert.throws(
      one((s) => s.replace('p95Ms: 120', 'p95Ms: 0')),
      /above 0/,
    );
    assert.throws(
      one((s) => s.replace('p95Ms: 120', 'p95Ms: -5')),
      /above 0/,
    );
    assert.throws(
      one((s) => s.replace('errorRate: 0.01', 'errorRate: 1.5')),
      /fraction from 0 to 1/,
    );
    assert.throws(
      one((s) => s.replace('errorRate: 0.01', 'errorRate: 1%')),
      /must be a number/,
    );
    assert.throws(
      one((s) => s.replace(/ {4}budgets: \{ p95Ms: 120 \}/, '')),
      /budgets is required/,
    );
    assert.doesNotThrow(one((s) => s.replace('rate: 50', 'rate: 2000').replace('duration: 60s', 'duration: 10m')));
    assert.doesNotThrow(one((s) => s.replace('rate: 50', 'rate: 1').replace('duration: 60s', 'duration: 10s')));
    assert.doesNotThrow(one((s) => s.replace('errorRate: 0.01', 'errorRate: 0')));
  });

  it('refuses an empty file, no scenarios, bad YAML and a bad scenario name', () => {
    assert.throws(() => parseLoadConfig(''), /must be a mapping/);
    assert.throws(() => parseLoadConfig('scenarios: {}'), /at least one scenario/);
    assert.throws(() => parseLoadConfig('scenarios: ['), /not valid YAML/);
    assert.throws(() => parseLoadConfig(FILE.replace('checkout:', '"a b":')), /scenario name/);
    assert.throws(() => parseLoadConfig(FILE.replace('user: buyer', 'user: ""')), /seeded user/);
  });

  it('keeps a script inside the service directory', () => {
    assert.equal(scriptPathProblem('load/a.js'), undefined);
    assert.equal(scriptPathProblem('a.ts'), undefined);
    for (const bad of [
      '/etc/passwd',
      '../x.js',
      'load/../../x.js',
      'load//x.js',
      './x.js',
      'load\\x.js',
      'load/x.sh',
      'C:/x.js',
      ' x.js',
    ])
      assert.notEqual(scriptPathProblem(bad), undefined, bad);
  });

  it('reads whole seconds only', () => {
    assert.equal(durationSeconds('90s', 'd'), 90);
    assert.equal(durationSeconds('2m', 'd'), 120);
    assert.equal(durationSeconds(30, 'd'), 30);
    assert.throws(() => durationSeconds('1.5m', 'd'));
    assert.throws(() => durationSeconds('500ms', 'd'));
  });

  it('is absent when the service has no load.yaml, and throws when it does not parse', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-loadcfg-'));
    temps.push(dir);
    assert.equal(readLoadConfig(dir), undefined);
    mkdirSync(join(dir, 'load'));
    writeFileSync(join(dir, 'load.yaml'), FILE);
    assert.equal(readLoadConfig(dir)?.scenarios.length, 2);
    writeFileSync(join(dir, 'load.yaml'), 'scenarios: nope');
    assert.throws(() => readLoadConfig(dir), /load.yaml/);
  });
});

describe('a plain YAML document (round 2: the YAML 1.1 repro)', () => {
  const scenario = '  a:\n    script: load/a.js\n    rate: 50\n    duration: 30s\n    budgets: { p95Ms: 300 }\n';

  it('refuses a %YAML 1.1 document: merge keys and other 1.1 readings are off the table', () => {
    const text =
      '%YAML 1.1\n---\nscenarios:\n  a:\n    <<: { script: load/a.js, rate: 50, duration: 30s }\n    budgets: { p95Ms: 1 }\n';
    assert.throws(() => parseLoadConfig(text), /YAML version must be 1\.2.*1\.1/);
  });
  it('refuses the director’s repro exactly: a 1.1 document with an anchor and a merge key', () => {
    const text =
      '%YAML 1.1\n---\nx: &d { script: load/a.js, rate: 50, duration: 30s }\nscenarios:\n  a:\n    <<: *d\n    budgets: { p95Ms: 1 }\n';
    assert.throws(() => parseLoadConfig(text), /load\.yaml: .*(YAML version|directives)/);
  });
  it('refuses a merge key and an alias in a plain document too: write every scenario out in full', () => {
    const merge = `scenarios:\n  a:\n    <<: { script: load/a.js, rate: 50, duration: 30s }\n    budgets: { p95Ms: 1 }\n`;
    assert.throws(() => parseLoadConfig(merge), /merge key \(<<\) is not allowed/);
    const anchored = `scenarios:\n  a:\n    script: &s load/a.js\n    rate: 50\n    duration: 30s\n    budgets: { p95Ms: 300 }\n  b:\n    script: *s\n    rate: 50\n    duration: 30s\n    budgets: { p95Ms: 300 }\n`;
    assert.throws(() => parseLoadConfig(anchored), /(anchor|alias) .* is not allowed/);
  });
  it('refuses several documents and a repeated key', () => {
    assert.throws(
      () => parseLoadConfig(`scenarios:\n${scenario}---\nscenarios: {}\n`),
      /one plain document|not valid YAML/,
    );
    assert.throws(() => parseLoadConfig(`scenarios:\n${scenario}scenarios: {}\n`), /not valid YAML/);
  });
  it('reads numbers the 1.2 way: 1:30 and 010 are not sexagesimal or octal', () => {
    const text = `scenarios:\n  a:\n    script: load/a.js\n    rate: 010\n    duration: 30s\n    budgets: { p95Ms: 300 }\n`;
    assert.equal(parseLoadConfig(text).scenarios[0].rate, 10);
    assert.throws(() => parseLoadConfig(text.replace('rate: 010', 'rate: 1:30')), /rate must be a whole number/);
  });
});

describe('expectStatus', () => {
  const text = (extra: string) =>
    `scenarios:\n  a:\n    script: load/a.js\n    rate: 50\n    duration: 30s\n${extra}    budgets: { p95Ms: 300 }\n`;
  it('is read as a sorted list of statuses, and absent by default', () => {
    assert.equal(parseLoadConfig(text('')).scenarios[0].expectStatus, undefined);
    assert.deepEqual(
      parseLoadConfig(text('    expectStatus: [404, 200, 200]\n')).scenarios[0].expectStatus,
      [200, 404],
    );
  });
  it('refuses an empty list, a non-list and a status that is not one', () => {
    for (const bad of ['[]', '200', '[99]', '[600]', '["200"]', '[200.5]'])
      assert.throws(() => parseLoadConfig(text(`    expectStatus: ${bad}\n`)), /expectStatus/, bad);
  });
  it('decides what a success is: below 400 by default, exactly the list when declared', () => {
    assert.deepEqual(
      [200, 302, 399, 400, 404, 500].map((s) => statusOk(s, undefined)),
      [true, true, true, false, false, false],
    );
    assert.deepEqual(
      [200, 302, 404, 500].map((s) => statusOk(s, [200, 404])),
      [true, false, true, false],
    );
  });
});

describe('the error rate ceiling', () => {
  it('is added when none is declared, and never replaces a declared one', () => {
    assert.deepEqual(effectiveBudgets({ p95Ms: 300 }), { p95Ms: 300, errorRate: 0.01 });
    assert.deepEqual(effectiveBudgets({ errorRate: 0.2 }), { errorRate: 0.2 });
  });
});
