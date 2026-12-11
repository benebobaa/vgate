/**
 * `vgate resources --service <s> --base <ref>`: does this change make the service slower, hungrier or leaky?
 * (docs/resources.md)
 *
 * Judged from trunk: the workload that compares the two sides is the MERGE BASE's own tests (already merged, so the
 * change cannot steer what is measured). Two scratch copies run side by side, each with its own environment and a
 * name that does not say which side it is: the merge base as it is, and HEAD (the working tree, like `vgate mutate`)
 * with the base's tests, support, contract and plan in place of its own. Both use the change's `environment:` (its
 * code may need it), so only the app's code differs. The workload (the base's API tests, or its
 * `budgets.workload.grep`) runs one warm-up round per side, then measured rounds alternating base/head, head/base,
 * never at the same time. The tests the change adds then run on the change alone (`sides.extra`, judged by
 * analyzeExtra), so new code paths are measured too. A prebuilt image or a host command cannot be compared.
 * framework/resources/probe.ts samples each app's processes while a round runs (peak memory) and once it settled
 * (idle handles, memory, CPU); framework/resources/analyze.ts judges head against base under the stricter budgets.
 *
 * Writes <reports>/resources.json (`vgate.resources/1`, bound to the commit like a gate verdict, signed when a key
 * is configured) and resources.md. Exit 0 pass or not-applicable, 1 regressed, breach or inconclusive, 3 not ready.
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parse, parseDocument } from 'yaml';
import { writeSignedOrPlainJson } from '../packages/verification/signing.ts';
import { loadService, type ServiceConfig } from '../framework/config.ts';
import { kindOf } from '../framework/env/catalog/index.ts';
import { readState, runLabels } from '../framework/env/lifecycle.ts';
import { readProject, type ProjectConfig } from '../framework/project.ts';
import { mainProjectArgs } from '../framework/ui/projects.ts';
import { appExtraFor, captureProfiles, prepareProfileDir, realDocker } from '../framework/profile/capture.ts';
import { describeEntry } from '../framework/profile/diff.ts';
import { buildProfileReport, explainFindings, type SideCapture } from '../framework/profile/report.ts';
import { analyze, analyzeExtra } from '../framework/resources/analyze.ts';
import { readSizing, sizingFindings, workloadUse } from '../framework/resources/sizing.ts';
import {
  attributeWork,
  observedCallsFrom,
  parseWorkFeed,
  roundWorkOf,
  WORK_FEED_ENV,
  workFeedOf,
  WorkMeter,
  type Snapshot,
} from '../framework/resources/work.ts';
import { resolveBudgets } from '../framework/resources/budgets.ts';
import { containerProber, emptySample, hostProber, removeProbes, type Prober } from '../framework/resources/probe.ts';
import {
  RESOURCES_FILE,
  RESOURCES_SCHEMA,
  type Budgets,
  type ProcessSample,
  type ProfileFacts,
  type ResourceFinding,
  type ResourcesReport,
  type ResourcesVerdict,
  type RoundResult,
  type RoundWork,
  type SideRun,
} from '../framework/resources/types.ts';
import { changeSet, type ChangeSet } from './affected.ts';
import { treeState } from './commit.ts';
import { git } from './guard.ts';
import { servicePathsOf } from './mutate.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import { isServiceAppPath, resourceSources } from './resource-sources.ts';
import { prepare, stepEnv, toolEnv, type Runtime } from './runtime.ts';
import {
  children,
  killGroup,
  removeScratch,
  run,
  runTests,
  sameProcess,
  scratchCopy,
  sleep,
  startStack,
  sweepScratch,
  tail,
  type Stack,
} from './scratch.ts';

export const RESOURCES_SUMMARY_FILE = 'resources.md';
export const DEFAULT_RESOURCES_TIMEOUT_MS = 20 * 60_000;
/** Fewer measured rounds per side cannot tell a leak from noise (budgets.workload.rounds has the same floor). */
export const MIN_ROUNDS = 3;

type Side = 'base' | 'head';

export interface ResourcesOptions {
  service: string;
  base: string | undefined;
  env: string;
  /** Measured rounds per side; raises budgets.workload.rounds, never lowers it. */
  rounds?: number;
  timeoutMs?: number;
  /**
   * How the work counters (statements, calls) are attributed. `round` (default): the tests keep their parallel workers
   * and only the whole round is counted. `test`: the tests run one at a time, each snapshotted, so a regression names
   * its operation or test and a per-call ceiling can be checked, at the cost of the suite's parallelism (+65 % round
   * time on example-payments, measured: more than the ~20 % the default may add).
   */
  attribution?: 'test' | 'round';
  /**
   * Capture CPU and allocation profiles of base and head in one extra round each and name what got more expensive
   * (`--profile`). Needs `budgets.profile` in service.yaml; a service that declares it is profiled without the flag.
   */
  profile?: boolean;
  live: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// The trees. The base tree is the merge base as it is: nothing of the change touches it. The head tree is the change
// with everything under the services directory that is not this service's own app code taken from the base: the
// tests, support, stubs, contract, plan and shared helpers the comparison runs are trunk's, never the change's.
// ---------------------------------------------------------------------------------------------------------------

/** A service directory's verification subdirectories (cli/resource-sources.ts agrees): never where an env file goes. */
const VERIFICATION_DIRS = new Set(['tests', 'support', 'deps', 'perf', 'generated', 'node_modules']);

/**
 * Every entry below `dir` (relative, `/`-separated), read with lstat: files and symlinks, never following a link,
 * node_modules and .git included unless `skip` says otherwise.
 */
function entries(
  dir: string,
  skip: (name: string) => boolean = () => false,
  prefix = '',
): Array<{ rel: string; link: boolean }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    if (skip(name)) return [];
    const rel = prefix === '' ? name : `${prefix}/${name}`;
    const stat = lstatSync(join(dir, name));
    if (stat.isSymbolicLink()) return [{ rel, link: true }];
    if (stat.isDirectory()) return entries(join(dir, name), skip, rel);
    return [{ rel, link: false }];
  });
}

/** The symlinks below a directory (relative paths), without following any. */
export function symlinksUnder(dir: string): string[] {
  return entries(dir)
    .filter((e) => e.link)
    .map((e) => e.rel);
}

/** Removes every node_modules directory below `dir` (whatever a tree committed there must never resolve a module). */
export function removeNodeModules(dir: string): string[] {
  const removed: string[] = [];
  const visit = (at: string, rel: string) => {
    if (!existsSync(at)) return;
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      const stat = lstatSync(path);
      const sub = rel === '' ? name : `${rel}/${name}`;
      if (name === 'node_modules') {
        rmSync(path, { recursive: true, force: true });
        removed.push(sub);
      } else if (stat.isDirectory() && !stat.isSymbolicLink()) visit(path, sub);
    }
  };
  visit(dir, '');
  return removed;
}

/**
 * Makes `headServices` (the change's services directory) trunk's, but for the app code of `service`: every file that
 * is not `<service>/<path>` with isServiceAppPath(path) goes, and every such file of `baseServices` comes. Other
 * services and shared helpers are the base's wholesale; inside the service, the shared classifier alone decides
 * (`paths:` never makes a verification file the app's). Both trees must hold no symlink here (symlinksUnder).
 */
export function overlayServices(baseServices: string, headServices: string, service: string): void {
  const isApp = (rel: string) => rel.startsWith(`${service}/`) && isServiceAppPath(rel.slice(service.length + 1));
  for (const { rel } of entries(headServices)) if (!isApp(rel)) rmSync(join(headServices, rel), { force: true });
  for (const { rel } of entries(baseServices)) {
    if (isApp(rel)) continue;
    mkdirSync(dirname(join(headServices, rel)), { recursive: true });
    cpSync(join(baseServices, rel), join(headServices, rel));
  }
}

/**
 * The base's service.yaml with the change's `environment:` block in place of its own (the change's code may need a
 * new dependency or setting); everything else (the tests' environments, rules, budgets) stays the base's. The change's
 * block is taken as plain data (its aliases resolved), the base's comments survive. Pure.
 */
export function withEnvironment(baseYaml: string, headYaml: string): string {
  const doc = parseDocument(baseYaml);
  const head = (parseDocument(headYaml).toJS() ?? {}) as Record<string, unknown>;
  if (head.environment === undefined || head.environment === null) doc.delete('environment');
  else doc.set('environment', doc.createNode(head.environment));
  return doc.toString();
}

/**
 * The files an `environment:` block names through the options its dependency kinds declare as files (postgres
 * `seed`, mysql and mongodb `init`, keycloak `realmFile`: against the service directory) and a dependency's
 * `migrate.dir` (against the project root). Nothing else written there is a path. Pure.
 */
export function environmentFiles(yaml: string): Array<{ path: string; from: 'service' | 'project' }> {
  const raw = (parseDocument(yaml).toJS() ?? {}) as { environment?: { dependencies?: unknown } };
  const deps = raw.environment?.dependencies;
  if (!deps || typeof deps !== 'object') return [];
  const out: Array<{ path: string; from: 'service' | 'project' }> = [];
  for (const value of Object.values(deps as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const dep = value as Record<string, unknown>;
    const options: Record<string, unknown> = {
      ...(dep.options && typeof dep.options === 'object' ? (dep.options as Record<string, unknown>) : {}),
      ...Object.fromEntries(Object.entries(dep).filter(([k]) => !['kind', 'image', 'options', 'faults'].includes(k))),
    };
    const kind = typeof dep.kind === 'string' ? kindOf(dep.kind) : undefined;
    for (const key of kind?.pathOptions ?? [])
      if (typeof options[key] === 'string') out.push({ path: options[key], from: 'service' });
    const migrate = options.migrate;
    if (migrate && typeof migrate === 'object' && typeof (migrate as { dir?: unknown }).dir === 'string')
      out.push({ path: (migrate as { dir: string }).dir, from: 'project' });
  }
  return out;
}

/**
 * The service.yaml of the head tree: the base's, with the change's environment. Files that environment names inside
 * the service directory and that the head tree lacks after the overlay (a new seed) come from the change: never into a
 * verification directory, never through a symlink. Migrations elsewhere are app code, the head tree's own already.
 */
function applyEnvironment(
  treeServiceDir: string,
  baseYaml: string,
  head: { yaml: string; projectRoot: string; serviceDir: string },
): void {
  writeFileSync(join(treeServiceDir, 'service.yaml'), withEnvironment(baseYaml, head.yaml));
  for (const file of environmentFiles(head.yaml)) {
    if (isAbsolute(file.path) || /[{}$]/.test(file.path)) continue;
    const source = join(file.from === 'service' ? head.serviceDir : head.projectRoot, file.path);
    const rel = relative(head.serviceDir, source).split('\\').join('/');
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
    if (VERIFICATION_DIRS.has(rel.split('/')[0]) || rel.split('/').includes('node_modules')) continue;
    if (!existsSync(source) || existsSync(join(treeServiceDir, rel))) continue;
    if (lstatSync(source).isSymbolicLink() || symlinksUnder(source).length > 0) continue;
    mkdirSync(dirname(join(treeServiceDir, rel)), { recursive: true });
    cpSync(source, join(treeServiceDir, rel), { recursive: true });
  }
}

/**
 * The state of a tree as git sees it (HEAD and the working tree's changes, without vgate's own reports): taken before
 * the first base round and compared before every one, so a tree changed by anything during the run is noticed.
 */
function treeFingerprint(dir: string, reportsRel: string): string {
  const head = git(dir, ['rev-parse', 'HEAD']).out.trim();
  const status = git(dir, ['status', '--porcelain', '--ignored=no', '--untracked-files=all'])
    .out.split('\n')
    .filter((line) => {
      const path = line.slice(3).replace(/^"|"$/g, '');
      return line.trim() !== '' && !(reportsRel !== '' && (path === reportsRel || path.startsWith(`${reportsRel}/`)));
    });
  return `${head}\n${status.join('\n')}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Rounds, samples and latencies (pure).
// ---------------------------------------------------------------------------------------------------------------

/**
 * The order the rounds run in. Interleaved (both apps up at once): the warm-ups, then base/head in odd rounds and
 * head/base in even ones, so a runner that slows down slows both. Not interleaved (a host app holds a fixed port, so
 * only one runs at a time): every round of the base first (before any of the change's code runs on this machine),
 * then every round of the change. Round 0 is the warm-up. Pure.
 */
export function roundPlan(rounds: number, interleaved: boolean): Array<{ side: Side; round: number }> {
  if (!interleaved)
    return (['base', 'head'] as const).flatMap((side) =>
      Array.from({ length: rounds + 1 }, (_, round) => ({ side, round })),
    );
  const plan: Array<{ side: Side; round: number }> = [
    { side: 'base', round: 0 },
    { side: 'head', round: 0 },
  ];
  for (let round = 1; round <= rounds; round++) {
    const order: Side[] = round % 2 === 1 ? ['base', 'head'] : ['head', 'base'];
    for (const side of order) plan.push({ side, round });
  }
  return plan;
}

/** Two samples agree on the handles (fds, connections, threads): the app has settled. Pure. */
export function steady(a: ProcessSample, b: ProcessSample): boolean {
  return a.fds === b.fds && a.tcp === b.tcp && a.threads === b.threads;
}

/** The larger of two RSS readings, a known value winning over an unknown one. Pure. */
export function higher(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/**
 * Per operation (`METHOD /path/{template}`), the durations of the successful calls (status below 400) in observed-feed
 * text (framework/http/client.ts CallRecorder: one JSON object per line). Lines without a duration are skipped. Pure.
 */
export function latenciesFrom(texts: string[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const text of texts)
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let call: { method?: unknown; path?: unknown; status?: unknown; durationMs?: unknown };
      try {
        call = JSON.parse(line) as typeof call;
      } catch {
        continue;
      }
      const { method, path, status, durationMs } = call;
      if (typeof method !== 'string' || typeof path !== 'string') continue;
      if (typeof status !== 'number' || status >= 400 || typeof durationMs !== 'number') continue;
      (out[`${method} ${path}`] ??= []).push(durationMs);
    }
  return out;
}

/**
 * Per operation, the response sizes in bytes of the successful calls (status below 400) in observed-feed text. A line
 * from before sizes were recorded (no `responseBytes`) is skipped, so an older feed still reads. Pure.
 */
export function sizesFrom(texts: string[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const text of texts)
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let call: { method?: unknown; path?: unknown; status?: unknown; responseBytes?: unknown };
      try {
        call = JSON.parse(line) as typeof call;
      } catch {
        continue;
      }
      const { method, path, status, responseBytes } = call;
      if (typeof method !== 'string' || typeof path !== 'string') continue;
      if (typeof status !== 'number' || status >= 400) continue;
      if (typeof responseBytes !== 'number' || !Number.isFinite(responseBytes) || responseBytes < 0) continue;
      (out[`${method} ${path}`] ??= []).push(responseBytes);
    }
  return out;
}

/** The first line of an error (what went wrong) and its last (what the logs ended with), for a note. Pure. */
export function firstAndLast(message: string): string {
  const lines = message.split('\n').filter((l) => l.trim() !== '');
  if (lines.length <= 2) return lines.join(' | ');
  return `${lines[0]} | ... | ${lines[lines.length - 1]}`;
}

/** How many calls through vgate's HTTP client the observed-feed text holds, successful or not: a profile's divisor. Pure. */
export function callsIn(texts: string[]): number {
  let n = 0;
  for (const text of texts)
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const call = JSON.parse(line) as { method?: unknown; path?: unknown };
        if (typeof call.method === 'string' && typeof call.path === 'string') n++;
      } catch {
        /* not a call */
      }
    }
  return n;
}

/** The secret values of a service's environment (app variables and dependency options named like a secret). Pure. */
export function secretsOfEnvironment(
  decl: { app: { env: Record<string, unknown> }; dependencies: object } | undefined,
): string[] {
  if (!decl) return [];
  const found = new Set<string>();
  const visit = (value: unknown, name: string, depth: number) => {
    if (typeof value === 'string') {
      if (/PASSWORD|SECRET|TOKEN|KEY/i.test(name) && value.length >= 4 && !/^[{$]/.test(value)) found.add(value);
    } else if (value !== null && typeof value === 'object' && depth < 5)
      for (const [k, v] of Object.entries(value)) visit(v, k, depth + 1);
  };
  visit(decl.app.env, '', 0);
  visit(decl.dependencies, '', 0);
  return [...found].sort((a, b) => b.length - a.length);
}

/** The observed-call feed of one test run (its RUN_ID), as text per worker file. */
function observedOf(reportsDir: string, runId: string | undefined): string[] {
  const dir = join(reportsDir, 'observed');
  if (!runId || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.startsWith(`${runId}-w`) && f.endsWith('.jsonl'))
    .map((f) => readFileSync(join(dir, f), 'utf8'));
}

// ---------------------------------------------------------------------------------------------------------------
// The verdict and the report (pure).
// ---------------------------------------------------------------------------------------------------------------

type Verdict = Exclude<ResourcesVerdict, 'not-applicable'>;
interface Judged {
  verdict: Verdict;
  findings: ResourceFinding[];
  reasons: string[];
}

/** analyze.ts's rule: any block is a breach; any approve that is inconclusive makes it inconclusive; else regressed. */
export function verdictOf(findings: ResourceFinding[]): Verdict {
  if (findings.some((f) => f.severity === 'block')) return 'breach';
  const approve = findings.filter((f) => f.severity === 'approve');
  if (approve.length === 0) return 'pass';
  return approve.some((f) => f.kind === 'inconclusive') ? 'inconclusive' : 'regressed';
}

const RANK: Record<Verdict, number> = { pass: 0, regressed: 1, inconclusive: 2, breach: 3 };

/** A reason without its leading verdict word, for a part that does not lead. */
const unprefixed = (reason: string) => reason.replace(/^(pass|regressed|breach|inconclusive):\s*/, '');

/** Findings judged on their own: the verdict they make, the worst first as the headline, notes last. Pure. */
function judgeFindings(findings: ResourceFinding[]): Judged {
  const verdict = verdictOf(findings);
  const order = (f: ResourceFinding) => (f.severity === 'block' ? 0 : f.severity === 'approve' ? 1 : 2);
  const details = [...findings].sort((a, b) => order(a) - order(b)).map((f) => f.detail);
  const reasons = [...details];
  if (verdict !== 'pass' && reasons.length > 0) reasons[0] = `${verdict}: ${reasons[0]}`;
  return { verdict, findings, reasons };
}

/**
 * Several judgements as one: the worst verdict, its headline first, every finding and reason kept. On a tie the
 * `preferred` part leads (the run's own reason: it says why better than a tally), else the first. Pure.
 */
export function combine(parts: Judged[], preferred?: Judged): Judged {
  const present = parts.filter((p) => p.findings.length > 0 || p.reasons.length > 0);
  if (present.length === 0) return { verdict: 'pass', findings: [], reasons: [] };
  const worst = Math.max(...present.map((p) => RANK[p.verdict]));
  const lead =
    preferred && present.includes(preferred) && RANK[preferred.verdict] === worst && preferred.verdict !== 'pass'
      ? preferred
      : present.find((p) => RANK[p.verdict] === worst)!;
  const reasons = [
    lead.reasons[0],
    ...present.flatMap((p) => (p === lead ? p.reasons.slice(1) : p.reasons.map(unprefixed))),
  ].filter((r): r is string => r !== undefined);
  return { verdict: lead.verdict, findings: present.flatMap((p) => p.findings), reasons: [...new Set(reasons)] };
}

export interface Measured {
  /** The comparison, both sides driven by the merge base's tests; null when there was none (a new service). */
  base: SideRun | null;
  head: SideRun | null;
  /** The change-only phase: the tests the change adds, on the change alone; null when it adds none. */
  extra?: SideRun | null;
  /** Why the run stopped before it measured everything (the time limit, the base app that did not start). */
  stopped?: string;
  /** What the run itself found beside the measurements (a new service, budgets, a side that cannot be sampled). */
  findings?: ResourceFinding[];
}

const measuredRounds = (side: SideRun | null | undefined) => side?.rounds.filter((r) => r.round > 0).length ?? 0;

/** A side that never ran a round (its app did not start, the time limit came first): unmeasured, never zero. */
export function unmeasuredSide(side: 'base' | 'head', probe: SideRun['probe'] = 'none'): SideRun {
  return {
    side,
    start: { at: Date.now(), rssBytes: null, fds: null, tcp: null, threads: null, cpuSeconds: null },
    rounds: [],
    probe,
  };
}

/**
 * The judgement of a run: analyze() over the comparison whenever there was one (it judges the change on its own when
 * the base has too few rounds, and lets a block win), analyzeExtra() over the change-only phase, and the run's own
 * findings; the worst decides. A run that stopped early is at least inconclusive, never a pass; a breach stays a
 * breach. Pure (analyze and analyzeExtra are).
 */
export function judgeRun(measured: Measured, budgets: Budgets): Judged {
  const own: ResourceFinding[] = [
    ...(measured.stopped
      ? [
          {
            signal: 'workload' as const,
            kind: 'inconclusive' as const,
            severity: 'approve' as const,
            detail: measured.stopped,
          },
        ]
      : []),
    ...(measured.findings ?? []),
  ];
  const parts: Judged[] = [];
  if (measured.base && measured.head) parts.push(analyze(measured.base, measured.head, budgets, measured.extra));
  if (measured.extra) parts.push(judgeFindings(analyzeExtra(measured.extra, budgets).findings));
  const mine = own.length > 0 ? judgeFindings(own) : undefined;
  if (mine) parts.push(mine);
  if (parts.length === 0)
    return judgeFindings([
      {
        signal: 'workload',
        kind: 'inconclusive',
        severity: 'approve',
        detail: 'nothing was measured',
      },
    ]);
  return combine(parts, mine);
}

/** A test as Playwright lists it: its file (relative to the tests) and its full title. */
export interface ListedTest {
  file: string;
  title: string;
}

/** The tests of `playwright test --list` output (`  [api] › items.spec.ts:4:3 › GET /items › [ITM-200] ...`). Pure. */
export function listedTests(output: string): ListedTest[] | undefined {
  if (!/^Total: \d+ tests? in /m.test(output)) return undefined;
  const out: ListedTest[] = [];
  for (const line of output.split('\n')) {
    const m = /^\s+\[[^\]]+\] › (.+?):\d+:\d+ › (.+)$/.exec(line);
    if (m) out.push({ file: m[1], title: m[2].trim() });
  }
  return out;
}

/** A test file's path below the tests directory (both through their real paths), or as given when it is not below. */
export function testPath(file: string, testsDir: string): string {
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const rel = relative(real(testsDir), real(file)).split('\\').join('/');
  return rel.startsWith('..') || isAbsolute(rel) ? file : rel;
}

/** HEAD's tests the base did not have (by file and title): what the change-only phase runs. Pure. */
export function addedTests(head: ListedTest[], base: ListedTest[]): ListedTest[] {
  const known = new Set(base.map((t) => `${t.file}\0${t.title}`));
  return head.filter((t) => !known.has(`${t.file}\0${t.title}`));
}

const LABEL: Record<ResourcesVerdict, string> = {
  pass: 'RESOURCES OK',
  regressed: 'RESOURCES REGRESSED',
  breach: 'RESOURCES BREACH',
  inconclusive: 'RESOURCES INCONCLUSIVE',
  'not-applicable': 'RESOURCES NOT APPLICABLE',
};

/** `RESOURCES BREACH orders: ...`: the label, the service and the headline without its leading verdict word. Pure. */
export function headlineOf(report: Pick<ResourcesReport, 'verdict' | 'service' | 'reasons'>): string {
  const first = (report.reasons[0] ?? '').replace(/^(pass|regressed|breach|inconclusive|not-applicable):\s*/, '');
  const text = first.startsWith(`${report.service}: `) ? first.slice(report.service.length + 2) : first;
  return `${LABEL[report.verdict]} ${report.service}${text ? `: ${text}` : ''}`;
}

const mib = (bytes: number | null | undefined) =>
  bytes === null || bytes === undefined ? '-' : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
const n = (value: number | null | undefined) => (value === null || value === undefined ? '-' : String(value));

/** One line per side: how it idled after the warm-up and after its last round. */
function sideLines(report: ResourcesReport): string[] {
  return (['base', 'head', 'extra'] as const).flatMap((side) => {
    const run = report.sides[side];
    if (!run) return side === 'extra' ? [] : [`${side}: not measured`];
    const last = run.rounds.filter((r) => r.round > 0).at(-1);
    const at = (s: ProcessSample | undefined) =>
      s ? `fds ${n(s.fds)}, tcp ${n(s.tcp)}, threads ${n(s.threads)}, rss ${mib(s.rssBytes)}` : '-';
    return [
      `${side}: ${measuredRounds(run)} measured round(s), probe ${run.probe}; idle after warm-up ${at(run.start)}; after the last round ${at(last?.idle)}`,
    ];
  });
}

/** A finding's sentence, with the functions the profile blames after it when there are any. */
const withCause = (f: Pick<ResourceFinding, 'detail' | 'explainedBy'>): string =>
  f.explainedBy && f.explainedBy.length > 0
    ? `${f.detail} Where the profile points: ${f.explainedBy.join('; ')}.`
    : f.detail;

/** The profile's lines for a person: what got more expensive per kind (the top `limit`), the files and the notes. Pure. */
export function profileLines(report: Pick<ResourcesReport, 'profile'>, limit = 5): string[] {
  const p = report.profile;
  if (!p) return [];
  const out: string[] = [];
  for (const kind of ['cpu', 'alloc'] as const) {
    const facts = p[kind];
    if (!facts) continue;
    const top = facts.top.filter((e) => e.significant).slice(0, limit);
    out.push(
      top.length > 0
        ? `${kind === 'cpu' ? 'CPU' : 'allocation'}, more expensive than the base:`
        : `${kind === 'cpu' ? 'CPU' : 'allocation'}: no function stands out as more expensive`,
      ...top.map((e) => `  ${describeEntry(e, kind, p.runtime)}`),
    );
  }
  if (p.files.length > 0) out.push(`files: ${p.files.join(', ')}`);
  return out;
}

export function renderMarkdown(report: ResourcesReport): string {
  const rows = report.findings.map(
    (f) =>
      `| ${f.severity} | ${f.signal}${f.operation ? ` ${f.operation}` : ''} | ${f.kind} | ${n(f.base)} | ${n(f.head)} | ${n(f.limit)} | ${withCause(f).replace(/\|/g, '\\|')} |`,
  );
  return [
    `# Resources: ${report.service}`,
    '',
    `**${headlineOf(report)}**`,
    '',
    `Merge base \`${report.mergeBase.slice(0, 12)}\`, commit \`${(report.commit.sha ?? 'none').slice(0, 12)}\`${report.commit.dirty ? ' (with uncommitted changes)' : ''}; ${report.budgets.workload.rounds} measured rounds per side${report.budgets.workload.grep ? `, workload \`--grep ${report.budgets.workload.grep}\`` : ''}; ${(report.durationMs / 1000).toFixed(0)}s.`,
    '',
    ...report.reasons.slice(1).map((r) => `- ${r}`),
    ...(report.reasons.length > 1 ? [''] : []),
    ...(rows.length > 0
      ? [
          '| severity | signal | kind | base | head | limit | detail |',
          '| --- | --- | --- | --- | --- | --- | --- |',
          ...rows,
          '',
        ]
      : []),
    ...sideLines(report).map((l) => `- ${l}`),
    '',
    ...(report.profile
      ? [
          `## Profile (${report.profile.runtime}, ${report.profile.status})`,
          '',
          ...profileLines(report).map((l) => (l.startsWith('  ') ? `  - ${l.trim()}` : `- ${l}`)),
          ...report.profile.notes.map((note) => `- note: ${note}`),
          '',
        ]
      : []),
  ].join('\n');
}

/** `base`: the ref the caller passed (the merge base when absent), for the command that runs it again. */
export function toResult(report: ResourcesReport, file: string, base = report.mergeBase): Result {
  const ok = report.verdict === 'pass' || report.verdict === 'not-applicable';
  const again = `${CLI} resources --service ${report.service} --base ${base}`;
  return {
    command: 'resources',
    ok,
    exitCode: ok ? EXIT.ok : EXIT.failed,
    summary: headlineOf(report),
    data: report,
    next: ok
      ? []
      : report.verdict === 'inconclusive'
        ? [`find why the run could not tell (${file}), then ${again}`]
        : [`fix the findings in ${file}, then ${again}`],
    text: [
      ...report.findings.map(
        (f) =>
          `${f.severity.padEnd(7)} ${f.signal.padEnd(8)} ${f.operation && !f.detail.includes(f.operation) ? `${f.operation}: ` : ''}${withCause(f)}`,
      ),
      ...(report.verdict === 'not-applicable' ? [] : sideLines(report)),
      ...profileLines(report, 3).map((l) => `profile ${l}`),
      `Report: ${file}`,
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The run marker and the sweep: what a run stopped hard leaves behind goes on the next run or `vgate down`.
// ---------------------------------------------------------------------------------------------------------------

interface RunMarker {
  schema: 'vgate.resources-run/1';
  pid: number;
  service: string;
  gitTop: string;
  startedAt: string;
  copies: Array<{ side: Side | 'extra'; scratch: string; scratchReports: string }>;
}

const markerPath = (project: ProjectConfig, service: string) =>
  join(project.reportsDir, 'resources', `${service}.run.json`);

function readMarker(project: ProjectConfig, service: string): RunMarker | undefined {
  try {
    const marker = JSON.parse(readFileSync(markerPath(project, service), 'utf8')) as RunMarker;
    return marker.schema === 'vgate.resources-run/1' && Array.isArray(marker.copies) ? marker : undefined;
  } catch {
    return undefined;
  }
}

export interface ResourcesSweep {
  /** What was removed, in words; empty when nothing was left. */
  removed: string[];
  /** Another `vgate resources` of the service is running (its pid): its scratch copies were left alone. */
  busy?: number;
}

/**
 * Removes what an earlier `vgate resources` of the service left behind: per scratch copy its probe container, its
 * sealed environment and app images (by the labels of its reports dir), a host app it started and the worktree;
 * then the marker. A run still alive is left alone. `self`: the pid of the run calling it.
 */
export async function sweepResources(project: ProjectConfig, service: string, self?: number): Promise<ResourcesSweep> {
  const marker = readMarker(project, service);
  if (!marker) return { removed: [] };
  if (marker.pid !== self && sameProcess(marker.pid, marker.startedAt, 'run')) return { removed: [], busy: marker.pid };
  const removed: string[] = [];
  for (const copy of marker.copies) {
    const probes = await removeProbes(runLabels(copy.scratchReports, service));
    if (probes > 0) removed.push(`${probes} probe container(s) of ${copy.side}`);
    const gone = await sweepScratch({ ...copy, gitTop: marker.gitTop, startedAt: marker.startedAt }, service, 'app');
    removed.push(...gone.map((what) => `${what} (${copy.side})`));
  }
  git(marker.gitTop, ['worktree', 'prune']);
  rmSync(markerPath(project, service), { force: true });
  return { removed };
}

// ---------------------------------------------------------------------------------------------------------------
// The command.
// ---------------------------------------------------------------------------------------------------------------

function notReady(service: string, why: string, next: string[] = [`${CLI} doctor --service ${service}`]): Result {
  return {
    command: 'resources',
    ok: false,
    exitCode: EXIT.notReady,
    summary: `Resources of ${service} not measured: ${why.split('\n')[0]}`,
    data: { service, error: why },
    next,
  };
}

/** The raw `budgets:` block of a service.yaml text; undefined when it has none or does not parse. */
function budgetsBlock(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    const raw = parse(text) as unknown;
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>).budgets : undefined;
  } catch {
    return undefined;
  }
}

/** Where the service's service.yaml is at the merge base (top-relative), by the base's own vgate.yaml. */
function baseServiceYamlPath(change: ChangeSet, service: string): string {
  const config = git(change.top, ['show', `${change.mergeBase}:${change.prefix}vgate.yaml`]);
  let servicesDir = 'services';
  if (config.code === 0) {
    try {
      const raw = parse(config.out) as { servicesDir?: unknown } | null;
      servicesDir =
        typeof raw?.servicesDir === 'string' && raw.servicesDir !== ''
          ? raw.servicesDir.replace(/\/+$/, '')
          : 'regression';
    } catch {
      servicesDir = 'regression';
    }
  }
  return `${change.prefix}${servicesDir}/${service}/service.yaml`;
}

/** A worktree of the merge base, as it is, under a name that does not say which side it is. */
function baseWorktree(change: ChangeSet): string {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-resources-'));
  rmSync(dir, { recursive: true, force: true });
  const added = git(change.top, ['worktree', 'add', '--detach', '--quiet', dir, change.mergeBase]);
  if (added.code !== 0) throw new Error(`could not create a worktree of the merge base: ${added.err.trim()}`);
  return dir;
}

/** The tests the workload selects in a tree (`playwright test --list`; no stack needed). */
async function listWorkload(
  scratch: ProjectConfig,
  runtime: Runtime,
  service: string,
  env: string,
  grep: string | undefined,
): Promise<{ tests?: ListedTest[]; error?: string }> {
  if (!existsSync(join(scratch.servicesDir, service))) return { error: `it has no ${service} service` };
  const ready = prepare(scratch, runtime, false);
  if (!ready.ok) return { error: ready.error ?? 'the vgate runtime is not ready' };
  let projects: string[];
  try {
    projects = mainProjectArgs(join(scratch.servicesDir, service));
  } catch (error) {
    return { error: `the service's test projects cannot be determined: ${(error as Error).message}` };
  }
  const listed = await run(
    join(runtime.root, 'node_modules', '.bin', 'playwright'),
    [
      'test',
      '--list',
      '--config',
      join(runtime.root, 'playwright.config.ts'),
      ...projects,
      '--pass-with-no-tests',
      ...(grep !== undefined ? ['--grep', grep] : []),
    ],
    {
      cwd: runtime.root,
      env: { ...toolEnv(), ...stepEnv(scratch, runtime), SERVICE: service, TEST_ENV: env, PW_SUITE: 'api' },
      timeoutMs: 120_000,
    },
  );
  const tests = listedTests(listed.out);
  if (tests === undefined) return { error: tail(listed.out, 2).replace(/\n/g, ' ') };
  // Playwright prints a file outside its working directory by a relative path that runs through the tree's own
  // (random) location: name it by its path below the service's tests, the same in every tree.
  const testsDir = join(scratch.servicesDir, service, 'tests');
  return { tests: tests.map((t) => ({ ...t, file: testPath(resolve(runtime.root, t.file), testsDir) })) };
}

/** Contract types for a tree's service from its own contract (they are generated, never committed). */
async function generateTypes(serviceDir: string, runtime: Runtime): Promise<void> {
  let spec = 'openapi.yaml';
  try {
    const raw = parse(readFileSync(join(serviceDir, 'service.yaml'), 'utf8')) as Record<string, unknown> | null;
    if (typeof raw?.spec === 'string') spec = raw.spec;
  } catch {
    return;
  }
  if (!existsSync(join(serviceDir, spec))) return;
  await run(
    join(runtime.root, 'node_modules', '.bin', 'openapi-typescript'),
    [join(serviceDir, spec), '-o', join(serviceDir, 'generated', 'openapi.ts'), '--silent'],
    { timeoutMs: 60_000 },
  );
}

/** Why the base's code cannot be built and run beside the change's, or undefined when it can. */
function refusal(svc: ServiceConfig, top: string): string | undefined {
  const app = svc.environment?.app;
  if (!app) return undefined;
  if (app.image)
    return "the app is a prebuilt image (environment.app.image): the base's code is never built, so it cannot be compared";
  if (app.command)
    return (
      "the app is a host command (environment.app.command): it runs from the caller's working directory, not from a " +
      "copy of the base's code, so the two cannot be compared; build it from the repository (environment.app.build)"
    );
  const context = app.build?.context;
  if (context !== undefined) {
    const rel = relative(top, existsSync(context) ? realpathSync(context) : context);
    if (rel.startsWith('..') || isAbsolute(rel))
      return "the app's build context lies outside the repository: the base's code cannot be built from it";
  }
  return undefined;
}

interface SideState {
  side: Side;
  project: ProjectConfig;
  stack?: Stack;
  prober?: Prober;
  start?: ProcessSample;
  rounds: RoundResult[];
  probe: SideRun['probe'];
  /** Why the app could not be sampled (a port forwarder, no listener): reported as unmeasured. */
  probeProblem?: string;
  /** Exactly these tests (the change-only phase); otherwise the workload's grep. */
  only?: ListedTest[];
  /** What reads the databases' and stubs' work counters from the host; undefined when there is nothing to count. */
  meter?: WorkMeter;
  /** The tests could not be snapshotted one by one although they were asked to be: the work is judged per round. */
  attributionLost?: boolean;
}

export async function resources(project: ProjectConfig, runtime: Runtime, options: ResourcesOptions): Promise<Result> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_RESOURCES_TIMEOUT_MS;
  const deadline = started + timeoutMs;
  const service = options.service;
  if (options.rounds !== undefined && (!Number.isInteger(options.rounds) || options.rounds < MIN_ROUNDS))
    throw new UsageError(`--rounds needs a whole number of at least ${MIN_ROUNDS}`);
  const outFile = join(project.reportsDir, RESOURCES_FILE);
  const mdFile = join(project.reportsDir, RESOURCES_SUMMARY_FILE);
  rmSync(outFile, { force: true });
  rmSync(mdFile, { force: true });
  const change = changeSet(project, options.base);
  if ('result' in change) return { ...change.result, command: 'resources' };
  const commit = treeState(project);

  let svc: ServiceConfig;
  try {
    svc = loadService(service, options.env, project.root);
  } catch (error) {
    return notReady(service, (error as Error).message);
  }
  // Every round runs the tests, which write: never against a shared environment.
  if (!svc.env.disposable)
    throw new UsageError(
      `resources runs ${service}'s tests over and over: environment ${options.env} is not disposable`,
    );

  // The budgets: the stricter of the merge base's and the change's. Invalid at the base: the change's, over the
  // base's whole suite (a grep the change wrote never selects the base's tests), and a person looks at it.
  const yaml = join(realpathSync(project.servicesDir), service, 'service.yaml');
  const yamlRel = relative(change.top, yaml).split('\\').join('/');
  // The base's budgets from the base's own layout (its vgate.yaml's servicesDir), never through the change's path.
  const atBase = git(change.top, ['show', `${change.mergeBase}:${baseServiceYamlPath(change, service)}`]);
  const headYaml = readFileSync(yaml, 'utf8');
  const own: ResourceFinding[] = [];
  let budgets: Budgets;
  try {
    budgets = resolveBudgets(budgetsBlock(atBase.code === 0 ? atBase.out : undefined), budgetsBlock(headYaml), yamlRel);
  } catch (atBaseError) {
    try {
      const changes = resolveBudgets(undefined, budgetsBlock(headYaml), yamlRel);
      budgets = { ...changes, workload: { rounds: changes.workload.rounds } };
      own.push({
        signal: 'workload',
        kind: 'inconclusive',
        severity: 'approve',
        detail: `the base's budgets are invalid (${(atBaseError as Error).message.split('\n')[0]}): judged by the change's, over the base's whole suite`,
      });
    } catch (error) {
      return notReady(service, (error as Error).message, [`fix budgets: in ${relative(process.cwd(), yaml) || yaml}`]);
    }
  }
  // --rounds may only raise the budget's rounds: fewer would be a loosening nobody reviewed.
  if (options.rounds !== undefined)
    budgets = {
      ...budgets,
      workload: { ...budgets.workload, rounds: Math.max(budgets.workload.rounds, options.rounds) },
    };

  if (options.profile && !budgets.profile)
    throw new UsageError(
      `--profile needs budgets.profile in ${yamlRel}: the app's runtime (jvm, go, node or python), e.g. budgets: { profile: { runtime: jvm } } (docs/resources.md, Profiles)`,
    );
  const how: ResourcesReport['how'] = svc.environment ? 'declared' : 'script';
  const report: ResourcesReport = {
    schema: RESOURCES_SCHEMA,
    service,
    verdict: 'not-applicable',
    mergeBase: change.mergeBase,
    commit,
    startedAt: new Date(started).toISOString(),
    durationMs: 0,
    budgets,
    how,
    sides: { base: null, head: null, extra: null },
    findings: [],
    reasons: [],
  };
  const write = (): Result => {
    report.durationMs = Date.now() - started;
    writeSignedOrPlainJson(outFile, report);
    writeFileSync(mdFile, renderMarkdown(report));
    return toResult(report, relative(process.cwd(), outFile) || outFile, change.base);
  };

  const paths = servicePathsOf(project, service);
  const sources = resourceSources(project, change, { name: service, paths });
  if (sources.length === 0) {
    report.reasons = [`not-applicable: the change touches none of ${service}'s app code`];
    return write();
  }

  const refused = refusal(svc, change.top);
  if (refused) {
    const judged = judgeRun(
      {
        base: null,
        head: null,
        findings: [{ signal: 'workload', kind: 'inconclusive', severity: 'approve', detail: refused }, ...own],
      },
      budgets,
    );
    Object.assign(report, { verdict: judged.verdict, findings: judged.findings, reasons: judged.reasons });
    return write();
  }

  if (svc.environment) {
    const docker = await run('docker', ['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 20_000 });
    if (docker.code !== 0)
      return notReady(service, `Docker is not running or not installed: ${tail(docker.out, 1)}`, [
        'start Docker (Docker Desktop, OrbStack, Colima or the docker daemon), then run vgate resources again',
        `${CLI} doctor --service ${service}`,
      ]);
  }

  // What an earlier run stopped hard left behind goes first; a run still going is not disturbed.
  const leftovers = await sweepResources(project, service, process.pid);
  if (leftovers.busy !== undefined)
    return notReady(service, `another vgate resources of ${service} is running (pid ${leftovers.busy})`, []);
  if (leftovers.removed.length > 0 && options.live)
    process.stderr.write(`resources: removed what an interrupted run left: ${leftovers.removed.join(', ')}\n`);

  const progress = (line: string) => options.live && process.stderr.write(`${line}\n`);
  const sides: Partial<Record<Side | 'extra', SideState>> = {};
  const marker: RunMarker = {
    schema: 'vgate.resources-run/1',
    pid: process.pid,
    service,
    gitTop: change.top,
    startedAt: new Date(started).toISOString(),
    copies: [],
  };
  const saveMarker = () => {
    mkdirSync(dirname(markerPath(project, service)), { recursive: true });
    writeFileSync(markerPath(project, service), `${JSON.stringify(marker, null, 2)}\n`);
  };

  const stopSide = async (state: SideState | undefined) => {
    if (!state) return;
    await state.prober?.close().catch(() => undefined);
    state.prober = undefined;
    await state.meter?.close().catch(() => undefined);
    state.meter = undefined;
    await removeProbes(runLabels(state.project.reportsDir, service)).catch(() => 0);
    await state.stack?.stop().catch(() => undefined);
    state.stack = undefined;
  };
  // Everything the run created goes, once, however it ends: done, failed, interrupted.
  let cleaning: Promise<void> | undefined;
  const cleanup = () =>
    (cleaning ??= (async () => {
      for (const side of ['head', 'base', 'extra'] as const) await stopSide(sides[side]);
      if (marker.copies.length > 0) await sweepResources(project, service, process.pid).catch(() => undefined);
      for (const copy of marker.copies) if (existsSync(copy.scratch)) removeScratch(change.top, copy.scratch);
      rmSync(markerPath(project, service), { force: true });
    })());
  let interrupted: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    if (interrupted) return;
    interrupted = signal;
    process.stderr.write(
      `resources: ${signal}: stopping and removing the scratch copies, their environments and probes\n`,
    );
    for (const pid of children) killGroup(pid, 'SIGTERM');
    void cleanup().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  /** Starts a side's app and its probe; the reason when it did not start. */
  const startSide = async (state: SideState): Promise<string | undefined> => {
    try {
      state.stack = await startStack(state.project, runtime, service, options.env, false, true);
    } catch (error) {
      return (error as Error).message;
    }
    const scratchSvc = loadService(service, options.env, state.project.root);
    const decl = scratchSvc.environment;
    const envState = decl ? readState(state.project.reportsDir, service) : undefined;
    const prober =
      decl && envState?.appInside
        ? await containerProber({
            project: envState.project,
            composeFile: envState.composeFile,
            appPort: decl.app.port,
            labels: runLabels(state.project.reportsDir, service),
            name: service,
          })
        : await hostProber({
            port: decl ? decl.app.port : Number(new URL(scratchSvc.env.baseUrl).port || 80),
            pid: envState?.appPid,
          });
    if (prober.problem) {
      progress(`resources ${state.side}: the app cannot be sampled: ${prober.problem}`);
      state.probeProblem = prober.problem;
    }
    state.prober = prober;
    state.probe = prober.kind;
    // The work counters: the databases' statements and the stubs' journals, read from the host like the tests do.
    try {
      state.meter = await WorkMeter.open(scratchSvc.env);
    } catch (error) {
      progress(`resources ${state.side}: the work counters cannot be read: ${(error as Error).message}`);
    }
    return undefined;
  };

  const sample = (state: SideState) => state.prober?.sample() ?? Promise.resolve(emptySample());
  /** Waits for the app to settle after a round: 1s, then every 500ms until the handles hold still (5s at most). */
  const settle = async (state: SideState): Promise<ProcessSample> => {
    await sleep(1000);
    let last = await sample(state);
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      await sleep(500);
      const next = await sample(state);
      if (steady(last, next)) return next;
      last = next;
    }
    return last;
  };

  /** One workload run against one side, sampled. */
  const round = async (state: SideState, index: number): Promise<RoundResult | 'timeout'> => {
    const before = await sample(state);
    let peak = before.rssBytes;
    // --attribution test: one worker, so that each test's statements and calls are its own; the run falls back to the
    // whole round when that cannot be had (a meter that cannot be read, or tests that never write the feed).
    const attribute = options.attribution === 'test' && state.meter?.readable === true;
    const workBefore: Snapshot | undefined = state.meter ? await state.meter.snapshot() : undefined;
    let running = true;
    const sampler = (async () => {
      while (running) {
        await sleep(1000);
        if (!running) break;
        peak = higher(peak, (await sample(state)).rssBytes);
      }
    })();
    const tests = await runTests(state.project, runtime, service, options.env, {
      stopAtFirstFailure: false,
      timeoutMs: Math.max(1000, deadline - Date.now()),
      ...(state.only ? { only: state.only } : { grep: budgets.workload.grep }),
      ...(attribute ? { env: { [WORK_FEED_ENV]: '1', WORKERS: '1' } } : {}),
    });
    running = false;
    await sampler;
    if (tests.timedOut) return 'timeout';
    if (!tests.summary || tests.error)
      progress(`resources ${state.side} round ${index}: the tests did not run:\n${tail(tests.out, 8)}`);
    peak = higher(peak, (await sample(state)).rssBytes);
    const idle = await settle(state);
    const observed = observedOf(state.project.reportsDir, tests.runId);
    let work: RoundWork | undefined;
    if (state.meter && workBefore) {
      const total = state.meter.counts(workBefore, await state.meter.snapshot());
      const units = attribute
        ? attributeWork(parseWorkFeed(workFeedOf(state.project.reportsDir, tests.runId)), observedCallsFrom(observed))
        : undefined;
      if (attribute && Object.keys(units ?? {}).length === 0 && !tests.error) state.attributionLost = true;
      work = roundWorkOf(total, units, {
        unsupported: state.meter.unsupported,
        problems: [...state.meter.problems],
      });
    }
    const result: RoundResult = {
      side: state.side,
      round: index,
      idle,
      peakRssBytes: peak,
      cpuSeconds: idle.cpuSeconds !== null && before.cpuSeconds !== null ? idle.cpuSeconds - before.cpuSeconds : null,
      latencies: latenciesFrom(observed),
      sizes: sizesFrom(observed),
      ...(work ? { work } : {}),
      // An empty or unreported run measured nothing: never a round of zero failures.
      tests:
        tests.summary && !tests.error
          ? { total: tests.summary.total, failed: tests.summary.failed, skipped: tests.summary.skipped }
          : { total: 0, failed: tests.code === 0 ? 0 : 1 },
      durationMs: tests.durationMs,
    };
    progress(
      `resources ${state.side === 'head' && state.only ? 'extra' : state.side} ${index === 0 ? 'warm-up' : `round ${index}`}: ${result.tests.total} tests (${result.tests.failed} failed) in ${(tests.durationMs / 1000).toFixed(1)}s; idle fds ${n(idle.fds)}, tcp ${n(idle.tcp)}, threads ${n(idle.threads)}, rss ${mib(idle.rssBytes)}; peak ${mib(peak)}`,
    );
    return result;
  };

  /** What a side measured so far: its rounds, possibly none (then every value is unmeasured). */
  const sideRun = (key: Side | 'extra'): SideRun | null => {
    const state = sides[key];
    if (!state) return null;
    const side = key === 'extra' ? 'head' : key;
    return state.start
      ? { side, start: state.start, rounds: state.rounds, probe: state.probe }
      : { ...unmeasuredSide(side, state.probe), rounds: state.rounds };
  };
  const timeLimit = (where: string) =>
    `the run reached its time limit (${Math.round(timeoutMs / 60_000)}m) ${where}, after ${measuredRounds(sideRun('base'))} base, ${measuredRounds(sideRun('head'))} head and ${measuredRounds(sideRun('extra'))} change-only measured round(s) of ${budgets.workload.rounds}`;
  const finish = (stopped?: string): Result => {
    // An interrupted run writes no report: what it measured is not a judgement.
    if (interrupted)
      return {
        command: 'resources',
        ok: false,
        exitCode: EXIT.failed,
        summary: `Resources of ${service} not judged: interrupted (${interrupted})`,
        next: [],
      };
    const probeFindings: ResourceFinding[] = (['base', 'head', 'extra'] as const).flatMap((key) => {
      const problem = sides[key]?.probeProblem;
      const whose = key === 'base' ? "the base's" : key === 'head' ? "the change's" : "the change's (its new tests)";
      return problem
        ? [
            {
              signal: 'workload' as const,
              kind: 'unmeasured' as const,
              severity: 'approve' as const,
              detail: `${whose} app could not be sampled: ${problem}`,
            },
          ]
        : [];
    });
    const lost = (['base', 'head', 'extra'] as const).some((key) => sides[key]?.attributionLost);
    const attributionNote: ResourceFinding[] = lost
      ? [
          {
            signal: 'queries',
            kind: 'context',
            severity: 'note',
            detail:
              "the tests could not be snapshotted one by one (the service's own test fixtures do not extend vgate's, or only one run could be read), so statements and calls are judged per round, not per operation; a per-call ceiling cannot be checked",
          },
        ]
      : [];
    // Right-sizing is advice: what the budgets point at (a manifest, a values file) against what the change used.
    const head = sideRun('head');
    const extra = sideRun('extra');
    const sizing = budgets.sizing
      ? sizingFindings(
          readSizing(budgets.sizing, project.root),
          workloadUse(head && measuredRounds(head) > 0 ? head : extra),
        )
      : [];
    // A profile that was asked for and not captured is a note, never an error: profiles explain, they never decide.
    const profileWhy = !budgets.profile
      ? []
      : profileFacts
        ? profileFacts.notes
        : profileNotes.length > 0
          ? profileNotes
          : [profileSkipped ?? 'profiles were not captured: the comparison did not finish'];
    const profileNoteFindings: ResourceFinding[] = profileWhy.map((detail) => ({
      signal: 'profile' as const,
      kind: 'context' as const,
      severity: 'note' as const,
      detail,
    }));
    const measured: Measured = {
      base: sideRun('base'),
      head,
      extra,
      stopped,
      findings: [...own, ...probeFindings, ...attributionNote, ...sizing, ...profileNoteFindings],
    };
    report.sides = { base: measured.base, head: measured.head, extra: measured.extra ?? null };
    const judged = judgeRun(measured, budgets);
    report.verdict = judged.verdict;
    report.findings = profileFacts
      ? explainFindings(judged.findings, profileDiffs, profileFacts.runtime)
      : judged.findings;
    report.reasons = judged.reasons;
    if (budgets.profile)
      report.profile = profileFacts ?? {
        runtime: budgets.profile.runtime,
        status: 'not-captured',
        calls: { base: 0, head: 0 },
        notes: profileWhy,
        files: [],
      };
    return write();
  };

  // Profiles: one extra round per side after the measured ones (never part of the numbers judged). Everything that goes
  // wrong here is a note: profiles explain, they never decide.
  const profileNotes: string[] = [];
  const profileSides: Partial<Record<Side, SideCapture>> = {};
  let profileFacts: ProfileFacts | undefined;
  /** Why no profiling round was tried at all (a new service, a base that did not start). */
  let profileSkipped: string | undefined;
  let profileDiffs: ReturnType<typeof buildProfileReport>['diffs'] = {};
  const profileRound = async (side: Side, settings: NonNullable<Budgets['profile']>): Promise<void> => {
    const state = sides[side];
    if (!state) return;
    const hostDir = join(state.project.reportsDir, 'profile', side);
    prepareProfileDir(settings, hostDir);
    try {
      // The environment's files go in a directory name of their own: one started again at the path of the measured
      // rounds' (just removed) is started by Docker without its bind-mounted files (see EnvOptions.dirName).
      state.stack = await startStack(
        state.project,
        runtime,
        service,
        options.env,
        false,
        true,
        appExtraFor(settings, hostDir),
        `${service}-profile-${side}`,
      );
    } catch (error) {
      profileNotes.push(
        `the ${side}'s app did not start for its profiling round: ${firstAndLast((error as Error).message)}`,
      );
      return;
    }
    const envState = readState(state.project.reportsDir, service);
    if (!envState) {
      profileNotes.push(`the ${side}'s environment state was not found for its profiling round`);
      return;
    }
    progress(`resources ${side} profiling round (${settings.runtime})`);
    const captured = await captureProfiles(
      realDocker,
      settings,
      {
        project: envState.project,
        composeFile: envState.composeFile,
        // Swept with the side's other probes (stopSide, sweepResources) should the run end before the helper is removed.
        labels: runLabels(state.project.reportsDir, service),
        name: service,
        hostDir,
      },
      () =>
        runTests(state.project, runtime, service, options.env, {
          stopAtFirstFailure: false,
          timeoutMs: Math.max(1000, deadline - Date.now()),
          grep: budgets.workload.grep,
        }),
    );
    const tests = captured.result;
    profileNotes.push(...captured.notes.map((n) => `${side}: ${n}`));
    if (tests.timedOut) {
      profileNotes.push(`${side}: the profiling round reached the time limit: its profile was not used`);
      return;
    }
    if (!tests.summary || tests.error) {
      profileNotes.push(
        `${side}: the tests of the profiling round did not run, so its profile was not used: ${firstAndLast(tail(tests.out, 4))}`,
      );
      return;
    }
    const calls = callsIn(observedOf(state.project.reportsDir, tests.runId));
    profileSides[side] = {
      ...(captured.cpu ? { cpu: captured.cpu } : {}),
      ...(captured.alloc ? { alloc: captured.alloc } : {}),
      calls,
    };
    progress(
      `resources ${side} profiling round: ${tests.summary?.total ?? 0} tests, ${calls} calls${captured.cpu ? `, ${captured.cpu.samples.length} CPU stacks` : ''}${captured.alloc ? `, ${captured.alloc.samples.length} allocation stacks` : ''}`,
    );
  };
  const profilePhase = async () => {
    const settings = budgets.profile;
    if (!settings) return;
    const gone = (why: string) => profileNotes.push(`profiles were not captured: ${why}`);
    if (!svc.environment)
      return gone('the service has no declared environment (profiling starts the app in a sealed one)');
    for (const side of ['base', 'head'] as const) {
      if (interrupted) return;
      if (Date.now() >= deadline) return gone('the run reached its time limit before the profiling rounds');
      try {
        await profileRound(side, settings);
      } catch (error) {
        profileNotes.push(`${side}: the profiling round failed: ${tail((error as Error).message, 2)}`);
      } finally {
        await stopSide(sides[side]);
      }
    }
    const built = buildProfileReport({
      settings,
      base: profileSides.base,
      head: profileSides.head,
      notes: profileNotes.splice(0),
      secrets: secretsOfEnvironment(svc.environment),
    });
    profileFacts = built.facts;
    profileDiffs = built.diffs;
    for (const file of built.files) {
      const at = join(project.reportsDir, file.path);
      mkdirSync(dirname(at), { recursive: true });
      writeFileSync(at, file.content);
    }
  };

  const interleaved = svc.environment !== undefined;
  const userServiceDir = join(project.servicesDir, service);
  const refuse = (detail: string) => {
    own.push({ signal: 'workload', kind: 'inconclusive', severity: 'approve', detail });
    return finish();
  };
  try {
    // The base tree: the merge base as it is. Nothing of the change is ever written into it.
    const baseDir = baseWorktree(change);
    marker.copies.push({ side: 'base', scratch: baseDir, scratchReports: join(baseDir, change.prefix, 'reports') });
    saveMarker();
    let baseOwn: ProjectConfig | undefined;
    try {
      baseOwn = readProject(join(baseDir, change.prefix));
      marker.copies[0].scratchReports = baseOwn.reportsDir;
      saveMarker();
    } catch {
      baseOwn = undefined;
    }
    const baseServiceDir = baseOwn ? join(baseOwn.servicesDir, service) : undefined;
    const isNew = !baseServiceDir || !existsSync(join(baseServiceDir, 'service.yaml'));

    // The head tree: the change (HEAD, uncommitted, untracked).
    const headDir = scratchCopy(project, change, service, 'vgate-resources-');
    const headOwn = readProject(join(headDir, change.prefix));
    marker.copies.push({ side: 'head', scratch: headDir, scratchReports: headOwn.reportsDir });
    saveMarker();

    // A link is never followed: it could reach outside a tree, or make the base's files the change's.
    const links = [
      ...(baseOwn ? symlinksUnder(baseOwn.servicesDir).map((l) => `${l} (merge base)`) : []),
      ...symlinksUnder(headOwn.servicesDir).map((l) => `${l} (change)`),
    ];
    if (links.length > 0)
      return refuse(
        `symlinks under the services directory are not followed, so the trees cannot be compared: ${links.slice(0, 5).join(', ')}`,
      );
    // Modules come from vgate's runtime only: a committed node_modules (a stand-in framework) never resolves.
    const committed = git(change.top, [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      `${change.prefix}${project.servicesDirName}`,
    ])
      .out.split('\0')
      .filter((f) => f.split('/').includes('node_modules'));
    if (committed.length > 0)
      own.push({
        signal: 'workload',
        kind: 'inconclusive',
        severity: 'approve',
        detail: `the change carries node_modules under the services directory (${committed.slice(0, 3).join(', ')}${committed.length > 3 ? ', ...' : ''}): removed before the run, a person should ask why`,
      });
    removeNodeModules(headOwn.servicesDir);
    if (baseOwn) removeNodeModules(baseOwn.servicesDir);

    const grep = budgets.workload.grep;
    let listedBase: { tests?: ListedTest[]; error?: string } = {};
    if (isNew) {
      own.push({
        signal: 'workload',
        kind: 'inconclusive',
        severity: 'approve',
        detail: `${service} is new: there is nothing at the merge base to compare against, so only its own tests were measured`,
      });
      profileSkipped = `profiles were not captured: ${service} is new, so there is no base to compare a profile with`;
    } else {
      // The head tree's services directory becomes trunk's, but for this service's app code; its service.yaml is the
      // base's with the change's environment (the change's code may need it).
      const headServiceDir = join(headOwn.servicesDir, service);
      overlayServices(baseOwn!.servicesDir, headOwn.servicesDir, service);
      applyEnvironment(headServiceDir, readFileSync(join(baseServiceDir, 'service.yaml'), 'utf8'), {
        yaml: headYaml,
        projectRoot: project.root,
        serviceDir: userServiceDir,
      });
      for (const dir of [baseServiceDir, headServiceDir]) await generateTypes(dir, runtime);
      listedBase = await listWorkload(baseOwn!, runtime, service, options.env, grep);
      if (!listedBase.tests)
        own.push({
          signal: 'workload',
          kind: 'inconclusive',
          severity: 'approve',
          detail:
            `the merge base's tests could not be listed, so the comparison workload is unknown: ${listedBase.error ?? ''}`.trim(),
        });

      sides.base = { side: 'base', project: readProject(join(baseDir, change.prefix)), rounds: [], probe: 'none' };
      sides.head = { side: 'head', project: readProject(join(headDir, change.prefix)), rounds: [], probe: 'none' };
      for (const state of [sides.base, sides.head]) {
        const ready = prepare(state.project, runtime, false);
        if (!ready.ok)
          return notReady(service, ready.error ?? 'the vgate runtime is not ready', [`${CLI} doctor --fix`]);
      }
      // The base tree as it is now; anything that changes it during the run stops the comparison.
      const reportsRel = relative(baseDir, sides.base.project.reportsDir).split('\\').join('/');
      const pristine = treeFingerprint(baseDir, reportsRel);

      progress(
        `resources ${service}: ${sources.length} changed app file(s); the merge base's ${listedBase.tests?.length ?? '?'} tests drive ${budgets.workload.rounds} measured rounds per side${interleaved ? ', interleaved' : ', the base first'}; starting the apps`,
      );
      // Not ready, and no report: missing evidence blocks, which is right for a change whose own app does not start.
      // A host app (not interleaved) starts later, after every base round.
      if (interleaved) {
        const headProblem = await startSide(sides.head);
        if (headProblem) return notReady(service, `the change's app did not start: ${headProblem}`);
      }
      // The base not starting stops nothing: the change's rounds still run and are judged on their own.
      let baseDown: string | undefined;
      const baseDidNotStart = (problem: string) =>
        `the merge base's app did not start, so the change was judged on its own: ${tail(problem, 3)}`;
      const baseProblem = await startSide(sides.base);
      if (baseProblem) baseDown = baseDidNotStart(baseProblem);
      let current: Side = 'base';
      for (const step of roundPlan(budgets.workload.rounds, interleaved)) {
        if (interrupted) break;
        if (step.side === 'base' && baseDown) continue;
        const state = sides[step.side]!;
        if (Date.now() >= deadline)
          return finish([baseDown, timeLimit('in the comparison')].filter(Boolean).join('; '));
        if (step.side === 'base' && treeFingerprint(baseDir, reportsRel) !== pristine)
          return finish(
            `the base tree was modified during the run (before base round ${step.round}), so its measurements cannot be trusted`,
          );
        if (!interleaved && step.side !== current) {
          await stopSide(sides[current]);
          current = step.side;
          const problem = await startSide(state);
          if (problem) return notReady(service, `the change's app did not start: ${problem}`);
        }
        const result = await round(state, step.round);
        if (result === 'timeout')
          return finish([baseDown, timeLimit(`during ${step.side} round ${step.round}`)].filter(Boolean).join('; '));
        state.rounds.push(result);
        if (step.round === 0) state.start = result.idle;
      }
      await stopSide(sides.head);
      await stopSide(sides.base);
      if (baseDown) {
        own.push({ signal: 'workload', kind: 'inconclusive', severity: 'approve', detail: baseDown });
        profileSkipped =
          "profiles were not captured: the merge base's app did not start, so there is nothing to compare with";
      } else if (budgets.profile && !interrupted) await profilePhase();
    }
    if (interrupted) return finish();

    // The change-only phase, after every base round: the change's own tests (listed only now, the first time its
    // test code runs on this machine) that the base does not have, on a fresh copy of the change with its own files.
    const extraDir = scratchCopy(project, change, service, 'vgate-resources-');
    const extraProject = readProject(join(extraDir, change.prefix));
    marker.copies.push({ side: 'extra', scratch: extraDir, scratchReports: extraProject.reportsDir });
    saveMarker();
    removeNodeModules(extraProject.servicesDir);
    const listedHead = await listWorkload(extraProject, runtime, service, options.env, grep);
    let extraTests: ListedTest[] = [];
    if (!listedHead.tests)
      own.push({
        signal: 'workload',
        kind: 'inconclusive',
        severity: 'approve',
        detail:
          `the change's tests could not be listed, so its new tests were not measured: ${listedHead.error ?? ''}`.trim(),
      });
    else if (isNew) extraTests = listedHead.tests;
    else if (listedBase.tests) {
      extraTests = addedTests(listedHead.tests, listedBase.tests);
      own.push({
        signal: 'workload',
        kind: 'context',
        severity: 'note',
        detail: `the comparison ran the merge base's ${listedBase.tests.length} tests on both sides; the change adds ${extraTests.length}, run on the change alone`,
        base: listedBase.tests.length,
        head: listedHead.tests.length,
      });
    }
    if (extraTests.length > 0) {
      const ready = prepare(extraProject, runtime, false);
      if (!ready.ok) return notReady(service, ready.error ?? 'the vgate runtime is not ready', [`${CLI} doctor --fix`]);
      const state: SideState = { side: 'head', project: extraProject, rounds: [], probe: 'none', only: extraTests };
      sides.extra = state;
      progress(`resources ${service}: the change's ${extraTests.length} new test(s), on the change alone`);
      const problem = await startSide(state);
      if (problem) {
        if (isNew) return notReady(service, `the change's app did not start: ${problem}`);
        return finish(`the change's app did not start again for its new tests: ${tail(problem, 3)}`);
      }
      for (let index = 0; index <= budgets.workload.rounds; index++) {
        if (interrupted) break;
        if (Date.now() >= deadline) return finish(timeLimit("in the change's new tests"));
        const result = await round(state, index);
        if (result === 'timeout') return finish(timeLimit(`during the change's new tests, round ${index}`));
        state.rounds.push(result);
        if (index === 0) state.start = result.idle;
      }
    }
    return finish();
  } catch (error) {
    return notReady(service, (error as Error).message);
  } finally {
    await cleanup();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}
