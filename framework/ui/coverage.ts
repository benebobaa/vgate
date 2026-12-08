/**
 * The coverage step of a UI service without a contract (`task coverage` runs it instead of coverage-report.ts): every
 * scenario of the plan has a collected test, and every incident (framework/incidents.ts) is guarded by its scenario and
 * a collected test, as for an API service, and every committed visual baseline of this platform is compared by a test
 * (baselines.ts). Writes <reports>/coverage/coverage.{md,json} like the contract report.
 *
 *   tsx framework/ui/coverage.ts [--strict]
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { parseTestcases } from '../../cli/junit.ts';
import { fail, parseArgs } from '../cli/args.ts';
import { loadService, projectRoot, reportsDir } from '../config.ts';
import {
  criteriaLines,
  criteriaMarkdown,
  headCommit,
  runFromEnv,
  writeCriteriaEvidence,
} from '../criteria-evidence.ts';
import { readIncidents } from '../incidents.ts';
import {
  committedBaselines,
  comparedBaselines,
  legacyBaseline,
  LEGACY_MOVE_COMMAND,
  uncomparedBaselines,
} from './baselines.ts';
import { scenarioIds, uiCoverage } from './plan.ts';

/** The one-time rule for baselines made before browsers were declared (docs/frontend.md). */
const LEGACY_HINT = `Baselines from before browsers were declared sit directly under __screenshots__/<platform>/. Move them once, inside services/<service>/tests/__screenshots__, then have a human review the move (the guard sees deletions):\n${LEGACY_MOVE_COMMAND}`;

const args = parseArgs(process.argv.slice(2), ['strict']);
const svc = loadService();
// An earlier run's criteria.json must never survive a run that stops early.
rmSync(resolve(reportsDir, 'coverage', 'criteria.json'), { force: true });
const planFile = resolve(svc.dir, 'inventory.yaml');
if (!existsSync(planFile))
  fail(`${svc.name}: no inventory.yaml; a UI service's plan is its coverage (docs/frontend.md)`);
const ids = scenarioIds(parse(readFileSync(planFile, 'utf8')));
if (ids.length === 0) fail(`${svc.name}: inventory.yaml plans no scenario; nothing is verified`);

const junit = ['playwright-api.xml', 'playwright-faults.xml']
  .map((file) => resolve(reportsDir, 'junit', file))
  .filter((file) => existsSync(file));
if (junit.length === 0) fail('No JUnit reports in reports/junit: run the tests first (task test).');
const tests = junit.flatMap((file) => parseTestcases(readFileSync(file, 'utf8')));
const titles = tests.map((t) => t.title);
const browsers = svc.ui?.browsers ?? ['chromium'];
// A scenario is covered only when a test of it ran in every declared browser; an unreadable incident file stops the
// report: an incident must never vanish from coverage.
const { untested, untestedIn, incidents, unguarded } = uiCoverage(ids, titles, readIncidents(svc.dir), {
  tests,
  browsers,
});
// A baseline no test compares is an expectation nobody checks: a dropped viewport, a renamed screenshot, a browser
// the service no longer declares, or one in the layout from before browsers were declared.
const uncomparedPaths = uncomparedBaselines(committedBaselines(svc.dir), comparedBaselines(reportsDir));
const uncompared = uncomparedPaths.map((path) => relative(svc.dir, path));
const legacy = uncomparedPaths.filter((path) => legacyBaseline(svc.dir, path)).map((path) => relative(svc.dir, path));
// Acceptance criteria (docs/criteria.md): proven only by tests in reports written since THIS gate run started.
const criteria = writeCriteriaEvidence({
  service: svc,
  projectRoot,
  reportsDir,
  junitFiles: junit,
  ...runFromEnv(),
  commit: headCommit(projectRoot),
});
const covered = ids.length - untested.length;
const percent = Math.round((covered / ids.length) * 1000) / 10;

const outDir = resolve(reportsDir, 'coverage');
mkdirSync(outDir, { recursive: true });
writeFileSync(
  resolve(outDir, 'coverage.json'),
  JSON.stringify(
    {
      service: svc.name,
      kind: 'ui',
      covered,
      demanded: ids.length,
      excluded: 0,
      percent,
      rows: [],
      browsers,
      untested,
      untestedIn,
      incidents,
      uncomparedBaselines: uncompared,
      ...(criteria ? { criteria: criteria.report } : {}),
    },
    null,
    2,
  ),
);
writeFileSync(
  resolve(outDir, 'coverage.md'),
  [
    `# Coverage: ${svc.name} (UI)`,
    '',
    `Planned scenarios with a collected test in ${browsers.length === 1 ? browsers[0] : `every declared browser (${browsers.join(', ')})`}: **${covered}/${ids.length}** (${percent}%).`,
    '',
    ...(untested.length > 0
      ? ['## Scenarios without a test', '', ...untested.map((entry) => `- \`${entry}\``), '']
      : []),
    ...(uncompared.length > 0
      ? [
          '## Visual baselines no test compares',
          '',
          ...uncompared.map((path) => `- \`${path}\`${legacy.includes(path) ? ' (legacy layout)' : ''}`),
          ...(legacy.length > 0 ? ['', LEGACY_HINT] : []),
          '',
        ]
      : []),
    ...(incidents.length > 0
      ? [
          '## Incidents',
          '',
          `Without a regression test: **${unguarded.length}** of ${incidents.length}`,
          '',
          '| Incident | Missed by | State |',
          '| --- | --- | --- |',
          ...incidents.map((i) => `| \`${i.id}\` ${i.title} | ${i.missedBy ?? '-'} | ${i.detail} |`),
          '',
        ]
      : []),
    ...criteriaMarkdown(criteria),
  ].join('\n'),
);
process.stdout.write(
  `Coverage ${svc.name} (UI): ${covered}/${ids.length} planned scenarios tested` +
    (incidents.length > 0 ? `, ${unguarded.length}/${incidents.length} incidents unguarded` : '') +
    '\n' +
    untested.map((id) => `  UNTESTED   ${id}\n`).join('') +
    unguarded.map((i) => `  INCIDENT   ${i.detail}\n`).join('') +
    uncompared
      .map(
        (path) =>
          `  UNCOMPARED ${path} (a committed baseline no test compares${legacy.includes(path) ? '; legacy layout' : ''})\n`,
      )
      .join('') +
    (legacy.length > 0 ? `  ${LEGACY_HINT}\n` : '') +
    criteriaLines(criteria)
      .map((line) => `${line}\n`)
      .join('') +
    `Report: ${relative(process.cwd(), resolve(outDir, 'coverage.md'))}\n`,
);
if (
  args.strict === true &&
  (untested.length > 0 || unguarded.length > 0 || uncompared.length > 0 || criteria?.failed === true)
)
  process.exit(1);
