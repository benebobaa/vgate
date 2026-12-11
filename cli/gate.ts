/**
 * `gate`: runs the regression gate and answers with one verdict. The steps are the Taskfile's; what this adds is the
 * answer in a form a caller can act on without reading logs: which step failed, which tests, which documented
 * responses are still unreached, and where the evidence is. The same verdict is written to reports/verdict.json.
 */
import { hardwareNotSelected, mobileRanEverything } from '../framework/mobile/facts.ts';
import type { MobileFacts } from '../framework/mobile/types.ts';
import { createHash } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  type WriteStream,
} from 'node:fs';
import { join, relative } from 'node:path';
import { loadService, type ServiceConfig } from '../framework/config.ts';
import { criteriaLines, writeCriteriaEvidence } from '../framework/criteria-evidence.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { checkRegistry, describeEntry, loadRegistry, registryPath, today } from '../framework/known-failures.ts';
import {
  validateCriteriaDocument,
  type CriteriaBinding,
  type CriteriaDocument,
  type CriteriaSummary,
} from '../packages/schema/criteria.ts';
import { treeState, type TreeState } from './commit.ts';
import { stackUp } from './doctor.ts';
import { clearInvariantsJunit, gateInvariants } from './invariants.ts';
import { mergeSummaries, parseJunit, testcaseNames, type TestSummary } from './junit.ts';
import { CLI, EXIT, UsageError, tail, type Result } from './output.ts';
import { prepare, stepEnv, withoutJudgeSecrets, type Runtime } from './runtime.ts';
import {
  declaresHardware,
  mobileCoverageStep,
  mobileKit,
  mobilePreflight,
  mobileTestStep,
  type MobileHooks,
} from './mobile.ts';
import { runStreamed, type Streamed } from './stack.ts';
import { envOutbound, type Outbound } from '../framework/env/lifecycle.ts';
import type { LogFacts } from '../framework/logs/analyze.ts';
import { FINDINGS_FILE, judgeLogs, unmeasuredFacts } from '../framework/logs/evidence.ts';
import type { UiFindings } from '../framework/ui/fixtures.ts';
import { browserOfProject } from '../framework/ui/projects.ts';
import { writeSignedOrPlainJson } from '../packages/verification/index.ts';

export const STEPS = ['selftest', 'typecheck', 'lint', 'test', 'contract', 'coverage'] as const;
export type Step = (typeof STEPS)[number];

/** Steps that call the running service. `coverage` only reads what `test` observed. */
const NEEDS_STACK: readonly Step[] = ['test', 'contract'];

/** The verdict, in the project's reports directory (vgate.yaml's reportsDir; `reports` by default). */
export const VERDICT_FILE = 'reports/verdict.json';
/** The invariants' JUnit (cli/invariants.ts gateInvariants) is a test report like the others: its cases are tests. */
const INVARIANTS_JUNIT_FILE = 'junit/invariants.xml';
const JUNIT_FILES = ['junit/playwright-api.xml', 'junit/playwright-faults.xml', INVARIANTS_JUNIT_FILE];

export interface StepResult {
  name: Step;
  status: 'pass' | 'fail';
  exitCode: number | null;
  durationMs: number;
  /** Path of the step's full output, relative to the project root. */
  log: string;
  /** The end of the log, for a failed step whose failure is not itemised elsewhere. */
  tail?: string[];
}

export interface CoverageSummary {
  covered: number;
  demanded: number;
  excluded: number;
  percent: number;
  /** Documented responses no test reached: `POST /path 409 CODE`. */
  gaps: string[];
  /** Responses the service gave that the contract does not document. */
  undocumented: string[];
  /** Inventory scenario ids without a test. */
  untested: string[];
  /** Incidents (framework/incidents.ts) no scenario and collected test guard: `incident INC-3 has no regression test`. */
  unguarded?: string[];
  /** A UI service's committed visual baselines no test compares (framework/ui/baselines.ts), relative to the service. */
  uncomparedBaselines?: string[];
  /** Acceptance criteria judgement failures (untested, failed, unknown ids). */
  criteriaFailures?: string[];
  /** Invalid acceptance criteria files (parse/validation problems). */
  criteriaProblems?: string[];
}

/** The known-failures registry as this run saw it. Present when the service has one. */
export interface RegistrySummary {
  file: string;
  entries: number;
  /** Entries past their date: their tests count as normal tests again, and the test step fails. */
  expired: string[];
  /** Entries no test of the run matches. */
  stale: string[];
  /** The registry could not be read; the test step failed before any test ran. */
  error?: string;
}

export interface Verdict {
  schema: 'vgate.verdict/1';
  service: string;
  environment: string;
  verdict: 'pass' | 'fail';
  /** False when only some steps ran: such a verdict says nothing about the others. */
  complete: boolean;
  startedAt: string;
  durationMs: number;
  /** What the running stack was built from, when its stack.sh recorded it. */
  build?: string;
  /** sha256 of the files that hold the expectations, so a verdict names what it was computed against. */
  expectations: Record<string, string>;
  /** The commit and uncommitted state the gate ran on, taken before its first step; `sha` null outside git. */
  commit?: TreeState;
  steps: StepResult[];
  /** `tests.knownFailures` are the failures the registry tolerated; `tests.failed` are the ones that count. */
  tests?: TestSummary;
  registry?: RegistrySummary;
  coverage?: CoverageSummary;
  /** Acceptance criteria binding (`reports/coverage/criteria.json`), present when criteria.json was written in this run. */
  criteria?: CriteriaBinding;
  /**
   * Where the service ran (named `sandbox` because `environment` is the service.yaml environment's name): `declared` (a sealed environment of its own, docs/environments.md) or `script` (its
   * stack.sh). `outbound` lists every name a container of the environment tried to reach outside it; in a sealed
   * environment one from the app fails the verdict.
   */
  sandbox: EnvironmentFacts;
  /** A UI service's browser facts (framework/ui): what the tests' pages did. Each problem also failed its test. */
  ui?: UiFacts;
  /** A mobile service's device facts (docs/mobile.md): devices, flows per device, crashes, ANRs, accessibility. */
  mobile?: MobileFacts;
  /**
   * What the app wrote to its logs (docs/logs.md): lines captured and attributed to tests, sensitive-data and contract
   * findings, or why the capture could not be judged (`unmeasured`). A finding fails the verdict.
   */
  logs?: LogFacts;
  evidence: Record<string, string | string[]>;
}

export interface UiFacts {
  tests: number;
  pages: number;
  outbound: string[];
  consoleErrors: number;
  a11y: string[];
  budgetBreaches: string[];
  /**
   * Visual baselines the run itself wrote or changed (a run with VGATE_UPDATE_SNAPSHOTS=1, set by hand or by anything
   * that ran before the gate in the same CI job): such a run compared nothing visual, so it never passes.
   */
  baselinesWritten?: string[];
  /** The browsers the service declares and what each one ran: tests, and the pages (paths) its tests visited. */
  browsers?: Record<string, { tests: number; pages: string[] }>;
  /**
   * What stops the run from passing although every test did: a declared browser no test reported from (nothing was
   * verified in it), a page some browsers visited and others did not, a budget no browser could measure.
   */
  browserGaps?: string[];
}

/** What a UI service declares, as far as the browser facts need it (`ui:` of its service.yaml). */
export interface UiDeclared {
  browsers: readonly string[];
  budgets?: { lcpMs?: number; cls?: number };
}

/**
 * Sums the browser findings this run's tests wrote (<reports>/ui/*.jsonl, framework/ui/fixtures.ts). With the service's
 * declaration it also judges the browsers: each one must have reported, every page must have been visited in all of
 * them, and each budget must have been measured by some browser (`browserGaps`, which fail the run).
 */
export function uiFacts(findings: UiFindings[], declared?: UiDeclared): UiFacts {
  const browserOf = (f: UiFindings) => f.browser ?? 'chromium';
  const ran = [...new Set(findings.map(browserOf))];
  // Which browser a finding came from is said only when there is a choice, so a one-browser summary reads as before.
  const several = (declared?.browsers.length ?? 0) > 1 || ran.length > 1;
  const at = (text: string, f: UiFindings) => (several ? `${text} [${browserOf(f)}]` : text);
  const pathsOf = (f: UiFindings) => f.pages.map((url) => new URL(url).pathname);
  const facts: UiFacts = {
    tests: findings.length,
    pages: new Set(findings.flatMap(pathsOf)).size,
    outbound: [...new Set(findings.flatMap((f) => f.outbound.map((o) => at(new URL(o.url).host, f))))],
    consoleErrors: findings.reduce((sum, f) => sum + f.consoleErrors.length + f.pageErrors.length, 0),
    a11y: [...new Set(findings.flatMap((f) => f.a11y.map((a) => at(`${a.id} (${a.impact})`, f))))],
    budgetBreaches: [...new Set(findings.flatMap((f) => f.budgetBreaches.map((b) => at(b, f))))],
  };
  if (!declared) return facts;

  facts.browsers = Object.fromEntries(
    [...new Set([...declared.browsers, ...ran])].map((browser) => {
      const own = findings.filter((f) => browserOf(f) === browser);
      return [browser, { tests: own.length, pages: [...new Set(own.flatMap(pathsOf))].sort() }];
    }),
  );
  const gaps: string[] = [];
  const reported = declared.browsers.filter((browser) => ran.includes(browser));
  for (const browser of declared.browsers.filter((b) => !ran.includes(b)))
    gaps.push(`no test ran in ${browser}: nothing was verified there`);
  for (const browser of ran.filter((b) => !declared.browsers.includes(b)))
    gaps.push(`tests ran in ${browser}, which service.yaml does not declare`);
  // A finding whose engine is not the one its project stands for ran in a browser it was not declared for.
  for (const f of findings) {
    const expected = f.project === undefined ? undefined : browserOfProject(f.project);
    if (f.project !== undefined && expected !== browserOf(f))
      gaps.push(`${f.test} ran in ${browserOf(f)} under the ${f.project} project`);
  }
  // Every UI test must have run in every declared browser (a skipped test writes no finding): the tests of the
  // browsers that reported, by title without the browser, are compared. Generated ids in URLs never matter here.
  const testsOf = (browser: string) => new Set(findings.filter((f) => browserOf(f) === browser).map((f) => f.test));
  const allTests = [...new Set(reported.flatMap((b) => [...testsOf(b)]))].sort();
  for (const test of allTests) {
    const without = reported.filter((b) => !testsOf(b).has(test));
    if (without.length > 0) gaps.push(`${test} did not run in ${without.join(', ')}`);
  }
  const measured = (metric: 'lcp' | 'cls') =>
    findings.some((f) =>
      metric === 'lcp'
        ? f.vitals?.lcpMs !== undefined
        : f.vitals?.cls !== undefined && !f.vitals.unsupported?.includes('cls'),
    );
  for (const [key, metric] of [
    ['lcpMs', 'lcp'],
    ['cls', 'cls'],
  ] as const)
    if (declared.budgets?.[key] !== undefined && !measured(metric))
      gaps.push(
        `ui.budgets.${key} was measured by no browser (${declared.browsers.join(', ')}): a budget nobody measured judges nothing`,
      );
  if (gaps.length > 0) facts.browserGaps = gaps;
  return facts;
}

/** Content hashes of a service's committed visual baselines, every platform (path relative to the service). */
export function baselineHashes(serviceDir: string): Map<string, string> {
  const root = join(serviceDir, 'tests', '__screenshots__');
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out.set(relative(serviceDir, path), createHash('sha256').update(readFileSync(path)).digest('hex'));
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

/** The baselines added, changed or removed between two hash sets. */
export function baselinesChanged(before: Map<string, string>, after: Map<string, string>): string[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths].filter((path) => before.get(path) !== after.get(path)).sort();
}

function readUi(reports: string, since: number, declared?: UiDeclared): UiFacts | undefined {
  const dir = join(reports, 'ui');
  const findings = existsSync(dir)
    ? readdirSync(dir)
        .map((name) => join(dir, name))
        .filter((file) => file.endsWith('.jsonl') && fresh(file, since))
        .flatMap((file) =>
          readFileSync(file, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as UiFindings),
        )
    : [];
  // A UI service that reported nothing verified nothing in any of its browsers: that is a fact, not an absence.
  return findings.length === 0 && !declared ? undefined : uiFacts(findings, declared);
}

export interface EnvironmentFacts {
  kind: 'declared' | 'script';
  sealed: boolean;
  project?: string;
  outbound: Outbound[];
}

export interface GateOptions {
  service: string;
  env: string;
  /** A subset of STEPS; all of them when absent. */
  steps?: string[];
  live: boolean;
  /** Tests only: fake adb/simctl/Maestro for a mobile service (cli/mobile.ts). */
  mobile?: MobileHooks;
  /** `--hardware`: the service's real devices run too (`mobile.android.hardware`; docs/mobile.md). */
  hardware?: boolean;
}

/**
 * A gate is complete when every step ran and, for a mobile service, every declared device did too: iOS skipped on a
 * Linux machine is a partial run, whatever else passed.
 */
export function gateComplete(steps: readonly Step[], mobile: boolean, facts: MobileFacts | undefined): boolean {
  return steps.length === STEPS.length && (!mobile || (facts !== undefined && mobileRanEverything(facts)));
}

export function selectSteps(names: string[] | undefined): Step[] {
  if (!names || names.length === 0) return [...STEPS];
  const unknown = names.filter((name) => !(STEPS as readonly string[]).includes(name));
  if (unknown.length > 0) throw new UsageError(`Unknown step ${unknown.join(', ')}. Steps: ${STEPS.join(', ')}`);
  // The gate's own order, whatever order they were named in: coverage reads what test wrote.
  return STEPS.filter((step) => names.includes(step));
}

export function fresh(file: string, since: number): boolean {
  return existsSync(file) && statSync(file).mtimeMs >= since;
}

function readRegistry(root: string, svc: ServiceConfig, junit: string[]): RegistrySummary | undefined {
  const file = relative(root, registryPath(svc.dir));
  if (!existsSync(registryPath(svc.dir))) return undefined;
  try {
    const entries = loadRegistry(svc.dir);
    const titles =
      junit.length > 0 ? junit.flatMap((path) => testcaseNames(readFileSync(join(root, path), 'utf8'))) : undefined;
    const { expired, stale } = checkRegistry(entries, today(), titles);
    return { file, entries: entries.length, expired: expired.map(describeEntry), stale: stale.map(describeEntry) };
  } catch (error) {
    return { file, entries: 0, expired: [], stale: [], error: (error as Error).message };
  }
}

/**
 * The run's JUnit reports, as paths relative to the project root: Playwright's, or for a mobile service the one
 * Maestro wrote per flow and device (`junit/maestro-<platform>__<device>__<flow>.xml`).
 */
function readTests(
  root: string,
  reports: string,
  since: number,
  mobile = false,
): { tests?: TestSummary; files: string[] } {
  const names = mobile
    ? existsSync(join(reports, 'junit'))
      ? readdirSync(join(reports, 'junit'))
          .filter((name) => /^maestro-.*\.xml$/.test(name))
          .sort()
          .map((name) => `junit/${name}`)
      : []
    : JUNIT_FILES;
  // The invariants of a mobile service's backend are judged as tests too; their file is this run's or absent.
  if (mobile) names.push(INVARIANTS_JUNIT_FILE);
  // A mobile run deletes every maestro-*.xml before its first flow (framework/mobile/run.ts), so each one there is
  // this run's. Its age is not checked: Linux stamps files with a coarse clock that can trail Date.now() by a few
  // milliseconds, and the first flow's report would be dropped.
  const files = names
    .map((file) => join(reports, file))
    .filter((file) => (mobile && !file.endsWith(INVARIANTS_JUNIT_FILE) ? existsSync(file) : fresh(file, since)));
  if (files.length === 0) return { files };
  return {
    tests: mergeSummaries(files.map((file) => parseJunit(readFileSync(file, 'utf8')))),
    files: files.map((file) => relative(root, file)),
  };
}

interface CoverageFile {
  service?: string;
  covered?: number;
  demanded?: number;
  excluded?: number;
  percent?: number;
  rows?: Array<{ operation: string; status: string; code?: string | null; state: string }>;
  undocumented?: Array<{ method: string; path: string; status: number; code?: string | null }>;
  untested?: string[];
  incidents?: Array<{ state: string; detail: string }>;
  uncomparedBaselines?: string[];
  criteria?: {
    summary?: CriteriaSummary;
    failures?: string[];
    problems?: string[];
  };
}

function readCoverage(reports: string, service: string, since: number): CoverageSummary | undefined {
  const file = join(reports, 'coverage', 'coverage.json');
  if (!fresh(file, since)) return undefined;
  const report = JSON.parse(readFileSync(file, 'utf8')) as CoverageFile;
  if (report.service !== service) return undefined;
  return {
    covered: report.covered ?? 0,
    demanded: report.demanded ?? 0,
    excluded: report.excluded ?? 0,
    percent: report.percent ?? 0,
    gaps: (report.rows ?? [])
      .filter((row) => row.state === 'gap')
      .map((row) => `${row.operation} ${row.status} ${row.code ?? '-'}`),
    undocumented: (report.undocumented ?? []).map(
      (call) => `${call.method} ${call.path} ${call.status} ${call.code ?? '-'}`,
    ),
    untested: report.untested ?? [],
    unguarded: (report.incidents ?? [])
      .filter((i) => i.state === 'no-scenario' || i.state === 'no-test')
      .map((i) => i.detail),
    uncomparedBaselines: report.uncomparedBaselines ?? [],
    ...(report.criteria
      ? {
          criteriaFailures: report.criteria.failures ?? [],
          criteriaProblems: report.criteria.problems ?? [],
        }
      : {}),
  };
}

/**
 * Reads `reports/coverage/criteria.json` written in this run and returns its SHA-256 and summary binding for
 * `verdict.json`. Returns undefined if missing, older than `since`, for another service, or invalid.
 */
export function readCriteriaBinding(reports: string, service: string, since: number): CriteriaBinding | undefined {
  const file = join(reports, 'coverage', 'criteria.json');
  if (!fresh(file, since)) return undefined;
  let bytes: Buffer;
  let doc: CriteriaDocument;
  try {
    bytes = readFileSync(file);
    doc = JSON.parse(bytes.toString('utf8')) as CriteriaDocument;
  } catch {
    return undefined;
  }
  if (doc.service !== service) return undefined;
  if (validateCriteriaDocument(doc).length > 0) return undefined;
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    summary: doc.summary,
  };
}

/** A mobile service's coverage step judges its criteria from this run's Maestro reports (framework/criteria-evidence.ts). */
function evaluateMobileCriteria(
  root: string,
  svc: ServiceConfig,
  reports: string,
  commitSha: string | null,
  startedAt: Date,
  testsRan: boolean,
  write: (line: string) => void,
): { failed: boolean } {
  const junitDir = join(reports, 'junit');
  const junitFiles = existsSync(junitDir)
    ? readdirSync(junitDir)
        .filter((name) => /^maestro-.*\.xml$/.test(name))
        .sort()
        .map((name) => join(junitDir, name))
    : [];
  const evidence = writeCriteriaEvidence({
    service: svc,
    projectRoot: root,
    reportsDir: reports,
    junitFiles,
    runStarted: startedAt.toISOString(),
    testsRan,
    commit: commitSha,
  });
  if (!evidence) return { failed: false };
  const covFile = join(reports, 'coverage', 'coverage.json');
  // Only this run's coverage.json gets the criteria; an earlier run's file is never refreshed into looking current.
  if (fresh(covFile, startedAt.getTime())) {
    try {
      const existing = JSON.parse(readFileSync(covFile, 'utf8')) as Record<string, unknown>;
      existing.criteria = evidence.report;
      writeFileSync(covFile, JSON.stringify(existing, null, 2));
    } catch {
      write('  CRITERIA  coverage.json of this run could not be read; the criteria failures above still fail the step');
    }
  }
  for (const line of criteriaLines(evidence)) write(line);
  return { failed: evidence.failed };
}

function expectations(root: string, svc: ServiceConfig): Record<string, string> {
  const files = [svc.specPath, join(svc.dir, 'inventory.yaml'), join(svc.dir, 'service.yaml')];
  return Object.fromEntries(
    files
      .filter((file) => existsSync(file))
      .map((file) => [relative(root, file), createHash('sha256').update(readFileSync(file)).digest('hex')]),
  );
}

/**
 * Screenshots, videos and traces are the evidence of one run: an earlier run's (a test since renamed or removed) must
 * not be pushed beside this verdict. Only a run that runs the tests clears them; a run of other steps leaves them.
 */
export function clearTestResults(reportsDir: string, steps: readonly string[]): void {
  if (steps.includes('test')) rmSync(join(reportsDir, 'test-results'), { recursive: true, force: true });
}

/** Runs one Taskfile step in the vgate runtime, stripping the judge's secrets from the child environment. */
export function runTaskStep(
  project: ProjectConfig,
  runtime: Runtime,
  taskName: string,
  taskArgs: string[],
  extraEnv: Record<string, string>,
  options: { live: boolean; log: WriteStream; childBaseEnv?: NodeJS.ProcessEnv },
): Promise<Streamed> {
  const task = join(runtime.root, 'node_modules', '.bin', 'task');
  return runStreamed(task, ['--taskfile', join(runtime.root, 'Taskfile.yml'), taskName, ...taskArgs], {
    cwd: runtime.root,
    env: {
      ...(options.childBaseEnv ?? withoutJudgeSecrets(process.env)),
      ...stepEnv(project, runtime),
      ...extraEnv,
    },
    live: options.live,
    log: options.log,
  });
}

function notReady(summary: string, data: unknown, next: string[]): Result {
  return { command: 'gate', ok: false, exitCode: EXIT.notReady, summary, data, next };
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export function summarise(verdict: Verdict): string {
  const failed = verdict.steps.filter((step) => step.status === 'fail').map((step) => step.name);
  const parts = [
    failed.length > 0
      ? `${failed.join(', ')} failed`
      : `${verdict.steps.length} step${verdict.steps.length === 1 ? '' : 's'} passed`,
  ];
  if (verdict.tests) {
    const { failed, total, knownFailures } = verdict.tests;
    if (total === 0) parts.push('no tests ran');
    else parts.push(failed > 0 ? `${failed} of ${total} tests failed` : `${total - knownFailures.length} tests passed`);
    if (knownFailures.length > 0) parts.push(`${knownFailures.length} known failures tolerated`);
  }
  const registry = verdict.registry;
  if (registry?.error) parts.push('known-failures registry invalid');
  else if (registry && registry.expired.length + registry.stale.length > 0)
    parts.push(`registry: ${registry.expired.length} expired, ${registry.stale.length} stale`);
  if (verdict.coverage) parts.push(`coverage ${verdict.coverage.covered}/${verdict.coverage.demanded}`);
  if (verdict.criteria) parts.push(`criteria ${verdict.criteria.summary.passed}/${verdict.criteria.summary.accepted}`);
  if (verdict.ui) {
    const ui = verdict.ui;
    const written = ui.baselinesWritten ?? [];
    const browserNames = Object.keys(ui.browsers ?? {});
    const problems = [
      ...(written.length > 0
        ? [
            `the run wrote ${written.length} visual baseline${written.length === 1 ? '' : 's'} instead of comparing them`,
          ]
        : []),
      ...(ui.browserGaps ?? []),
      ...(ui.outbound.length > 0 ? [`the page tried to reach ${ui.outbound.join(', ')}`] : []),
      ...(ui.a11y.length > 0 ? [`accessibility: ${ui.a11y.join(', ')}`] : []),
      ...(ui.consoleErrors > 0 ? [`${ui.consoleErrors} console errors`] : []),
      ...ui.budgetBreaches,
    ];
    parts.push(
      problems.length > 0
        ? `browser: ${problems.join(', ')}`
        : `browser${browserNames.length > 1 ? ` (${browserNames.join(', ')})` : ''}: ${ui.pages} page${ui.pages === 1 ? '' : 's'}, accessible, no outbound call`,
    );
  }
  if (verdict.logs) parts.push(logsSummary(verdict.logs));
  if (verdict.mobile) {
    const m = verdict.mobile;
    const ran = m.devices.filter((d) => d.ran).length;
    // A real device that was not selected is opt-in, not a gap: it is said apart from the devices that failed to run.
    const unselected = m.devices.filter(hardwareNotSelected).length;
    const notRun = m.devices.length - ran - unselected;
    const passed = m.flows.filter((f) => f.result === 'pass').length;
    parts.push(
      `mobile: ${passed}/${m.flows.length} flow runs on ${ran} device${ran === 1 ? '' : 's'}` +
        (notRun > 0 ? `, ${notRun} not run` : '') +
        (unselected > 0 ? `, ${unselected} real device${unselected === 1 ? '' : 's'} not selected` : '') +
        `, ${m.crashes} crashes, ${m.anrs} ANRs, ${m.a11y} accessibility findings`,
    );
  }
  if (!verdict.complete) parts.push('partial run');
  const env = verdict.sandbox;
  if (env?.kind === 'declared') {
    const escaped = env.sealed ? env.outbound.filter((a) => a.from === 'app') : [];
    parts.push(
      escaped.length > 0
        ? `the app tried to reach ${escaped.map((a) => a.host).join(', ')} from its sealed environment`
        : env.sealed
          ? 'sealed environment, no outbound call'
          : 'environment not sealed',
    );
  }
  const head = `GATE ${verdict.verdict === 'pass' ? 'PASSED' : 'FAILED'} ${verdict.service}/${verdict.environment}`;
  return `${head}: ${parts.join('; ')} (${seconds(verdict.durationMs)})`;
}

/** `logs: clean (120 lines)`, `logs: 2 sensitive (pan 1, known 1), 1 contract finding(s)`, or why it was not measured. */
export function logsSummary(logs: LogFacts): string {
  const { total, sensitive, contract, byDetector } = logs.findings;
  const lines = `${logs.captured} line${logs.captured === 1 ? '' : 's'}`;
  if (total > 0) {
    const detectors = Object.entries(byDetector)
      .filter(([name]) => name !== 'contract')
      .map(([name, n]) => `${name} ${n}`)
      .join(', ');
    const said = [
      ...(sensitive > 0 ? [`${sensitive} sensitive value${sensitive === 1 ? '' : 's'} (${detectors})`] : []),
      ...(contract > 0 ? [`${contract} line${contract === 1 ? '' : 's'} breaking the log contract`] : []),
    ];
    return `logs: ${said.join(', ')} in ${lines}${logs.unmeasured ? `; not fully measured: ${logs.unmeasured}` : ''}`;
  }
  return logs.unmeasured ? `logs: not measured (${logs.unmeasured})` : `logs: clean (${lines})`;
}

const SHOWN = 20;

export function render(verdict: Verdict): string[] {
  const lines = verdict.steps.map(
    (step) => `${step.status.padEnd(4)}  ${step.name.padEnd(9)}  ${seconds(step.durationMs).padStart(7)}  ${step.log}`,
  );
  const more = (hidden: number) => (hidden > 0 ? [`+${hidden} more in ${VERDICT_FILE}`] : []);
  const failures = verdict.tests?.failures ?? [];
  for (const failure of failures.slice(0, SHOWN)) {
    const where = failure.line ? `${failure.file}:${failure.line}` : failure.file;
    lines.push(`FAIL ${failure.id ? `[${failure.id}] ` : ''}${where}  ${failure.message || failure.title}`);
  }
  lines.push(...more(failures.length - SHOWN));
  const known = verdict.tests?.knownFailures ?? [];
  for (const hit of known.slice(0, SHOWN)) lines.push(`KNOWN [${hit.id}] ${hit.ticket}  ${hit.title}`);
  lines.push(...more(known.length - SHOWN));
  const registry = verdict.registry;
  if (registry?.error) lines.push(`REGISTRY INVALID  ${registry.error}`);
  lines.push(...(registry?.expired ?? []).map((entry) => `EXPIRED  ${entry}`));
  lines.push(...(registry?.stale ?? []).map((entry) => `STALE  ${entry}`));
  for (const step of verdict.steps.filter((s) => s.tail)) {
    lines.push(`--- ${step.name} (end of ${step.log})`, ...(step.tail ?? []).map((line) => `  ${line}`));
  }
  const coverage = verdict.coverage;
  if (coverage) {
    lines.push(...coverage.gaps.slice(0, SHOWN).map((gap) => `GAP  ${gap}`), ...more(coverage.gaps.length - SHOWN));
    lines.push(...coverage.undocumented.slice(0, SHOWN).map((call) => `UNDOCUMENTED  ${call}`));
    lines.push(...coverage.untested.slice(0, SHOWN).map((id) => `UNTESTED  ${id}`));
    lines.push(...(coverage.unguarded ?? []).slice(0, SHOWN).map((detail) => `INCIDENT  ${detail}`));
    lines.push(
      ...(coverage.criteriaProblems ?? []).slice(0, SHOWN).map((problem) => `CRITERIA FILE  ${problem}`),
      ...more((coverage.criteriaProblems ?? []).length - SHOWN),
    );
    lines.push(
      ...(coverage.criteriaFailures ?? []).slice(0, SHOWN).map((failure) => `CRITERION  ${failure}`),
      ...more((coverage.criteriaFailures ?? []).length - SHOWN),
    );
    lines.push(
      ...(coverage.uncomparedBaselines ?? [])
        .slice(0, SHOWN)
        .map((path) => `UNCOMPARED  ${path} (a committed visual baseline no test compares)`),
    );
  }
  const logs = verdict.logs;
  if (logs) {
    for (const f of logs.first) {
      const who = f.tests.length > 0 ? ` [${f.tests.join(' | ')}${f.testCount > f.tests.length ? ' ...' : ''}]` : '';
      lines.push(
        f.kind === 'sensitive'
          ? `LOG SENSITIVE  line ${f.line}: ${f.detector} ${f.name}${who}: ${f.masked}`
          : `LOG CONTRACT  line ${f.line}: ${f.message}${who}: ${f.masked}`,
      );
    }
    lines.push(...more(logs.findings.total - logs.first.length));
    if (logs.unmeasured) lines.push(`LOG NOT MEASURED  ${logs.unmeasured}`);
    for (const skipped of logs.skippedKnown ?? []) lines.push(`LOG NOTE  not searched: ${skipped}`);
  }
  for (const path of verdict.ui?.baselinesWritten ?? []) lines.push(`BASELINE WRITTEN  ${path}`);
  for (const gap of verdict.ui?.browserGaps ?? []) lines.push(`BROWSER  ${gap}`);
  const mobile = verdict.mobile;
  if (mobile) {
    for (const d of mobile.devices.filter((d) => !d.ran))
      lines.push(`NOT RUN  ${d.platform} ${d.name}: ${d.reason ?? 'did not run'}`);
    const bad = mobile.flows.filter((f) => f.result !== 'pass');
    for (const f of bad.slice(0, SHOWN))
      lines.push(`FLOW ${f.result.toUpperCase()}  ${f.flow} [${f.platform} ${f.device}]`);
    lines.push(...more(bad.length - SHOWN));
    for (const f of mobile.findings.slice(0, SHOWN))
      lines.push(
        `${f.kind.toUpperCase()}  ${f.flow} [${f.platform} ${f.device}]  ${f.rule ? `${f.rule}: ` : ''}${f.message}`,
      );
    for (const note of mobile.notes ?? []) lines.push(`NOTE  ${note}`);
  }
  return lines;
}

export async function gate(project: ProjectConfig, runtime: Runtime, options: GateOptions): Promise<Result> {
  const steps = selectSteps(options.steps);
  const { service, env } = options;
  const root = project.root;
  const reports = project.reportsDir;
  const shown = (path: string) => relative(root, path) || '.';
  // An earlier run's verdict must not outlive this one: a gate that stops before its steps (the stack is down, the
  // runtime will not install) would otherwise leave a stale `pass` for whoever reads the file.
  rmSync(join(reports, 'verdict.json'), { force: true });

  let svc: ServiceConfig;
  try {
    svc = loadService(service, env, root);
  } catch (error) {
    return notReady((error as Error).message, { service, environment: env }, [`${CLI} doctor --service ${service}`]);
  }
  if (options.hardware === true && !declaresHardware(svc))
    throw new UsageError(
      `--hardware: ${service} declares no real device (mobile.android.hardware in its service.yaml): there is nothing to select`,
    );
  // The judge is the runtime: installed once per version, and reached from the project through its links.
  const ready = prepare(project, runtime, options.live);
  if (!ready.ok) {
    return notReady(ready.error ?? 'the vgate runtime is not ready', { service, runtime: runtime.root }, [
      `${CLI} doctor --fix`,
    ]);
  }
  if (steps.some((step) => NEEDS_STACK.includes(step)) && (await stackUp(svc)) === false) {
    return notReady(
      `The ${service} stack is DOWN at ${svc.env.baseUrl}${svc.env.healthPath ?? ''}: nothing was verified`,
      { service, environment: env },
      [`${CLI} up --service ${service}`],
    );
  }

  // A mobile service needs its devices up and Maestro installed before its `test` step can verify anything.
  const kit = svc.mobile ? mobileKit(options.mobile, options.hardware === true) : undefined;
  let maestro: Awaited<ReturnType<typeof mobilePreflight>>['maestro'];
  if (kit && steps.includes('test')) {
    const preflight = await mobilePreflight(svc, reports, kit, options.mobile ?? {});
    if (preflight.problem) return notReady(preflight.problem, { service, environment: env }, preflight.next);
    maestro = preflight.maestro;
  }

  // The code under judgement is the tree as it stands now, before any step runs (they only write vgate's output).
  const commit = treeState(project);
  const startedAt = new Date();
  const started = startedAt.getTime();
  const logDir = join(reports, 'gate');
  mkdirSync(logDir, { recursive: true });
  clearTestResults(reports, steps);
  // The invariants of an earlier run must never stand in for this one's.
  if (steps.includes('test')) clearInvariantsJunit(reports);

  // A run must compare the committed baselines, never write them: Playwright writes them when VGATE_UPDATE_SNAPSHOTS=1
  // reaches it, and in CI anything that ran earlier in the job (the app, its stack.sh) can set that for later steps.
  const baselinesBefore = svc.ui ? baselineHashes(svc.dir) : undefined;

  const results: StepResult[] = [];
  let mobileFacts: MobileFacts | undefined;
  // One run id per gate, never inherited: global setup keeps only the observed-call files of the current run id, so a
  // RUN_ID left in the caller's environment would let coverage count calls from an earlier run.
  // Short, like the Taskfile's own: it becomes part of generated usernames, which have length caps.
  const runId = Date.now().toString(36).slice(-6);
  // The judge's credentials (signing keys, a runner's push key, the autonomy switch) never reach the PR's tests or
  // stack script: with them, the code under judgement could sign its own evidence.
  const childBaseEnv = withoutJudgeSecrets(process.env);

  // Every step runs, even after a failure: the caller gets the whole picture from one run.
  for (const name of steps) {
    const logFile = join(logDir, `${name}.log`);
    const log = createWriteStream(logFile);
    if (options.live) process.stderr.write(`\n=== ${name} ===\n`);
    let run: Streamed;
    if (kit && svc.mobile && (name === 'test' || name === 'coverage')) {
      // Flows on devices instead of Playwright, and flows x devices instead of documented responses.
      const write = (line: string) => {
        log.write(`${line}\n`);
        if (options.live) process.stderr.write(`${line}\n`);
      };
      const step =
        name === 'test'
          ? await mobileTestStep(svc, reports, kit, maestro!, write)
          : mobileCoverageStep(svc, reports, mobileFacts, write, !steps.includes('test'));
      if (name === 'test') mobileFacts = step.facts;
      let code = step.code;
      if (name === 'coverage') {
        const mc = evaluateMobileCriteria(root, svc, reports, commit.sha, startedAt, steps.includes('test'), write);
        if (mc.failed && code === 0) code = 1;
      }
      run = { code, output: step.output, durationMs: step.durationMs };
    } else {
      run = await runTaskStep(
        project,
        runtime,
        name,
        [`SERVICE=${service}`, `TEST_ENV=${env}`],
        {
          SERVICE: service,
          TEST_ENV: env,
          RUN_ID: runId,
          VGATE_RUN_STARTED: startedAt.toISOString(),
          VGATE_TESTS_RAN: steps.includes('test') ? '1' : '0',
        },
        { live: options.live, log, childBaseEnv },
      );
    }
    if (name === 'test') {
      // The service's data invariants (docs/invariants.md): after the tests, while the environment is still up, each is
      // a JUnit test case, so the test step fails when one is violated or could not be evaluated.
      const invariants = await gateInvariants(svc, reports).catch((error: unknown) => ({
        ran: true,
        failed: true,
        lines: [`INVARIANTS  could not be evaluated: ${(error as Error).message.split('\n')[0]}`],
      }));
      if (invariants.lines.length > 0) {
        const text = `${invariants.lines.join('\n')}\n`;
        log.write(text);
        if (options.live) process.stderr.write(text);
        run = { ...run, output: `${run.output}${run.output.endsWith('\n') ? '' : '\n'}${text}` };
      }
      if (invariants.failed && run.code === 0) run = { ...run, code: 1 };
    }
    await new Promise<void>((done) => log.end(done));
    results.push({
      name,
      status: run.code === 0 ? 'pass' : 'fail',
      exitCode: run.code,
      durationMs: run.durationMs,
      log: relative(root, logFile),
      tail: run.code === 0 ? undefined : tail(run.output, 25),
    });
  }

  const { tests, files: junit } = steps.includes('test')
    ? readTests(root, reports, started, svc.mobile !== undefined)
    : { tests: undefined, files: [] };
  // A mobile flow is judged by Maestro's own result, not by the registry of tolerated Playwright failures.
  const registry = steps.includes('test') && !svc.mobile ? readRegistry(root, svc, junit) : undefined;
  const coverage = steps.includes('coverage') ? readCoverage(reports, service, started) : undefined;
  const criteria = steps.includes('coverage') ? readCriteriaBinding(reports, service, started) : undefined;
  // Failed tests are itemised from JUnit, and coverage problems from its report: the log's end adds nothing then.
  for (const result of results) {
    if (result.name === 'test' && tests && tests.failed > 0) delete result.tail;
    if (result.name === 'coverage' && coverage) delete result.tail;
  }

  const sandbox: EnvironmentFacts = svc.environment
    ? {
        kind: 'declared',
        sealed: svc.environment.sealed && svc.environment.app.command === undefined,
        project: svc.env.declared?.project,
        outbound: await envOutbound(reports, service),
      }
    : { kind: 'script', sealed: false, outbound: [] };
  // The point of a sealed environment: the app reached nothing outside it. An attempt is a failure, not a warning.
  const escaped = sandbox.sealed ? sandbox.outbound.filter((attempt) => attempt.from === 'app') : [];

  const buildFile = join(reports, 'stack', `${service}.build`);
  const failed = results.filter((result) => result.status === 'fail').map((result) => result.name);
  const baselinesWritten = baselinesBefore ? baselinesChanged(baselinesBefore, baselineHashes(svc.dir)) : [];
  let ui =
    svc.ui && steps.includes('test')
      ? readUi(reports, started, { browsers: svc.ui.browsers, budgets: svc.ui.budgets })
      : undefined;
  if (baselinesWritten.length > 0)
    ui = {
      ...(ui ?? uiFacts([])),
      baselinesWritten: baselinesWritten.map((path) => relative(root, join(svc.dir, path))),
    };
  // What the app wrote while the tests ran, judged while its environment is still up (docs/logs.md).
  const logs =
    steps.includes('test') && !svc.mobile
      ? await judgeLogs(svc, reports).catch((error: unknown) =>
          unmeasuredFacts(svc.logs?.declared === true, `the logs could not be judged: ${(error as Error).message}`),
        )
      : undefined;
  const pass =
    failed.length === 0 &&
    escaped.length === 0 &&
    baselinesWritten.length === 0 &&
    (ui?.browserGaps ?? []).length === 0 &&
    (logs?.findings.total ?? 0) === 0;
  const verdict: Verdict = {
    schema: 'vgate.verdict/1',
    service,
    environment: env,
    verdict: pass ? 'pass' : 'fail',
    complete: gateComplete(steps, svc.mobile !== undefined, mobileFacts),
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - started,
    build: existsSync(buildFile) ? readFileSync(buildFile, 'utf8').trim() : undefined,
    expectations: expectations(root, svc),
    commit,
    steps: results,
    tests,
    registry,
    coverage,
    ...(criteria ? { criteria } : {}),
    sandbox,
    ui,
    mobile: mobileFacts,
    ...(logs ? { logs } : {}),
    evidence: {
      junit,
      traces: shown(join(reports, 'test-results')),
      ...(svc.mobile ? { mobile: shown(join(reports, 'mobile', 'findings.jsonl')) } : {}),
      ...(logs ? { logFindings: shown(join(reports, 'logs', FINDINGS_FILE)) } : {}),
      coverage: shown(join(reports, 'coverage', 'coverage.md')),
      ...(criteria ? { criteria: shown(join(reports, 'coverage', 'criteria.json')) } : {}),
      logs: shown(logDir),
      verdict: shown(join(reports, 'verdict.json')),
    },
  };
  writeSignedOrPlainJson(join(reports, 'verdict.json'), verdict);

  const next = failed.length === 0 ? [] : [`${CLI} gate --service ${service} --steps ${failed.join(',')}`];
  // The summary names the hosts; the fix is in the app's configuration, after which the gate runs again.
  if ((escaped.length > 0 || (ui?.browserGaps ?? []).length > 0) && next.length === 0)
    next.push(`${CLI} gate --service ${service}`);
  if ((logs?.findings.total ?? 0) > 0)
    next.push(
      `stop the app logging what ${shown(join(reports, 'logs', FINDINGS_FILE))} names (masked there), restart the environment (${CLI} up --service ${service}) and run ${CLI} gate --service ${service} again`,
    );
  if (baselinesWritten.length > 0)
    next.push(
      `review the written baselines (git diff), commit them if they are right, and run ${CLI} gate --service ${service} without VGATE_UPDATE_SNAPSHOTS`,
    );
  return {
    command: 'gate',
    ok: pass,
    exitCode: pass ? EXIT.ok : EXIT.failed,
    summary: summarise(verdict),
    data: verdict,
    next,
    text: render(verdict),
  };
}
