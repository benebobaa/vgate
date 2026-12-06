/**
 * `vgate gate --journey <name>`: runs a cross-service journey gate (docs/journeys.md) and writes one `vgate.verdict/1`
 * verdict with a `journey` block to `reports/verdict.json`.
 *
 * Steps: typecheck, lint, wiring, test, coverage.
 * - Sealed (`--env local`, the default): starts the sealed journey environment before `test` (`journeyUp`), collects
 *   proxy traffic counters and DNS outbound attempts, and ALWAYS tears the environment down (`journeyDown`) even on
 *   failure. `--member-digest` is refused on a sealed run.
 * - Shared (`--env <env>`): starts no environment; resolves each member's digest from `--member-digest` and/or
 *   `GET <baseUrl><versionPath>` (5 s timeout). Any disagreement or malformed digest is refused before any test runs;
 *   any member without a digest marks the verdict partial (`complete: false`).
 */
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, type WriteStream } from 'node:fs';
import { join, relative } from 'node:path';
import type { Outbound } from '../framework/env/lifecycle.ts';
import { interpolateShared, JourneyConfigError, readJourney, type JourneyConfig } from '../framework/journey/config.ts';
import { checkJourneyCoverage, JOURNEY_JUNIT_REL, type JourneyCoverageResult } from '../framework/journey/coverage.ts';
import {
  journeyDown,
  journeyEdgeBytes,
  journeyOutbound,
  journeyUp,
  type JourneyEnvState,
} from '../framework/journey/env.ts';
import { checkWiring, wiringFailed, wiringLines, type WiringResult } from '../framework/journey/wiring.ts';
import type { ProjectConfig } from '../framework/project.ts';
import type { CriteriaBinding } from '../packages/schema/criteria.ts';
import {
  isPartial,
  JOURNEY_LIMITS,
  RELEASE_DIGEST,
  validateJourneyBlock,
  type ContractState,
  type JourneyEdgeResult,
  type JourneyMemberResult,
  type JourneyVerdictBlock,
} from '../packages/schema/journey.ts';
import { writeSignedOrPlainJson } from '../packages/verification/index.ts';
import { treeState, type TreeState } from './commit.ts';
import {
  clearTestResults,
  fresh,
  readCriteriaBinding,
  runTaskStep,
  VERDICT_FILE,
  type EnvironmentFacts,
} from './gate.ts';
import { parseJunit, type TestSummary } from './junit.ts';
import { CLI, EXIT, tail, UsageError, type Result } from './output.ts';
import { prepare, withoutJudgeSecrets, type Runtime } from './runtime.ts';
import type { Streamed } from './stack.ts';

export const JOURNEY_STEPS = ['typecheck', 'lint', 'wiring', 'test', 'coverage'] as const;
export type JourneyStep = (typeof JOURNEY_STEPS)[number];

export const NOT_RUN_REL = join('journey', 'not-run.json');

const VERSION_TIMEOUT_MS = 5_000;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export interface JourneyStepResult {
  name: JourneyStep;
  status: 'pass' | 'fail';
  exitCode: number | null;
  durationMs: number;
  log: string;
  tail?: string[];
}

export interface JourneyCoverageSummary {
  unexercised: string[];
  uncalled: string[];
  criteriaFailures?: string[];
  criteriaProblems?: string[];
}

export interface JourneyOutbound extends Outbound {
  member: string | null;
}

export interface JourneyVerdict {
  schema: 'vgate.verdict/1';
  service: string;
  environment: string;
  verdict: 'pass' | 'fail';
  complete: boolean;
  startedAt: string;
  durationMs: number;
  expectations: Record<string, string>;
  commit?: TreeState;
  steps: JourneyStepResult[];
  tests?: TestSummary;
  wiring?: WiringResult;
  coverage?: JourneyCoverageSummary;
  criteria?: CriteriaBinding;
  journey: JourneyVerdictBlock;
  /** Why the run cannot pass beyond its steps: no tests ran, the outbound watch or the teardown failed. */
  problems?: string[];
  sandbox: EnvironmentFacts;
  evidence: Record<string, string | string[]>;
}

/** Injectable seams so unit tests exercise the journey gate without Docker or Playwright. */
export interface JourneyGateHooks {
  journeyUp?: typeof journeyUp;
  journeyDown?: typeof journeyDown;
  journeyEdgeBytes?: typeof journeyEdgeBytes;
  journeyOutbound?: typeof journeyOutbound;
  runTask?: (
    taskName: string,
    taskArgs: string[],
    extraEnv: Record<string, string>,
    options: { live: boolean; log: WriteStream },
  ) => Promise<Streamed>;
  prepare?: typeof prepare;
  fetch?: typeof fetch;
}

export interface JourneyGateOptions {
  journey: string;
  env: string;
  steps?: string[];
  /** Repeatable `--member-digest <member>=sha256:<64 hex>` flags (shared environments only). */
  memberDigests?: string[];
  live: boolean;
  hooks?: JourneyGateHooks;
}

export function selectJourneySteps(names: string[] | undefined): JourneyStep[] {
  if (!names || names.length === 0) return [...JOURNEY_STEPS];
  const unknown = names.filter((name) => !(JOURNEY_STEPS as readonly string[]).includes(name));
  if (unknown.length > 0)
    throw new UsageError(`Unknown step ${unknown.join(', ')}. Steps: ${JOURNEY_STEPS.join(', ')}`);
  return JOURNEY_STEPS.filter((step) => names.includes(step));
}

/** Parses repeatable `--member-digest <member>=sha256:<64 hex>` flags, refusing unknown members, duplicates or bad hashes. */
export function parseMemberDigests(values: readonly string[], memberNames: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of values) {
    const eq = raw.indexOf('=');
    if (eq <= 0) throw new UsageError(`--member-digest must be <member>=sha256:<64 hex>, not ${JSON.stringify(raw)}`);
    const member = raw.slice(0, eq);
    const digest = raw.slice(eq + 1);
    if (!memberNames.has(member))
      throw new UsageError(`--member-digest names unknown member "${member}". Members: ${[...memberNames].join(', ')}`);
    if (!RELEASE_DIGEST.test(digest))
      throw new UsageError(
        `--member-digest for ${member} must be sha256:<64 lower-case hex>, not ${JSON.stringify(digest)}`,
      );
    if (out.has(member)) throw new UsageError(`--member-digest for member "${member}" was given more than once`);
    out.set(member, digest);
  }
  return out;
}

/**
 * Fetches a deployed member's build digest from `GET <baseUrl><versionPath>` (5 s timeout).
 * Accepts JSON `{ "digest": "sha256:..." }` or plain text `sha256:...`. Any other value is refused.
 */
export async function fetchMemberDigest(
  member: string,
  baseUrl: string,
  versionPath: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<{ ok: true; digest: string } | { ok: false; reason: string }> {
  const url = `${baseUrl.replace(/\/$/, '')}${versionPath}`;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`timed out after ${VERSION_TIMEOUT_MS}ms`)),
    VERSION_TIMEOUT_MS,
  );
  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { accept: 'application/json, text/plain;q=0.9' },
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, reason: `member ${member}: GET ${url} answered HTTP ${response.status}` };
    }
    const text = await response.text();
    let candidate: unknown;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        candidate = (parsed as Record<string, unknown>).digest;
      } else {
        candidate = parsed;
      }
    } catch {
      candidate = text.trim();
    }
    if (typeof candidate !== 'string' || !RELEASE_DIGEST.test(candidate)) {
      const shown = typeof candidate === 'string' ? candidate.slice(0, 80) : JSON.stringify(candidate);
      return {
        ok: false,
        reason: `member ${member}: GET ${url} returned an invalid digest (${shown ?? 'missing'}); expected sha256:<64 hex>`,
      };
    }
    return { ok: true, digest: candidate };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `member ${member}: could not read digest from ${url}: ${message}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads `<reports>/journey/not-run.json` written during THIS run on a shared environment.
 * Ignores missing files or files older than `since`; sealed runs always return `[]`.
 */
export function readNotRun(reports: string, since: number, sealed: boolean): { titles: string[]; error?: string } {
  if (sealed) return { titles: [] };
  const file = join(reports, NOT_RUN_REL);
  if (!fresh(file, since)) return { titles: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch (error) {
    return { titles: [], error: `${NOT_RUN_REL} is not valid JSON: ${(error as Error).message}` };
  }
  const rawList = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null
      ? ((parsed as Record<string, unknown>).titles ??
        (parsed as Record<string, unknown>).notRun ??
        (parsed as Record<string, unknown>).tests)
      : undefined;
  if (!Array.isArray(rawList) || !rawList.every((item) => typeof item === 'string')) {
    return { titles: [], error: `${NOT_RUN_REL} must be a JSON array of test titles` };
  }
  const titles = rawList
    .map((t) => t.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, JOURNEY_LIMITS.text))
    .filter((t) => t.length > 0)
    .slice(0, JOURNEY_LIMITS.notRun);
  return { titles };
}

/** Whether an outbound DNS attempt came from a member's app container (rather than a dependency image). */
export function isMemberAppOutbound(
  attempt: { from: string; member?: string | null },
  memberNames: ReadonlySet<string>,
): boolean {
  if (attempt.from === 'app') return true;
  if (memberNames.has(attempt.from)) return true;
  if (attempt.from.endsWith('-app') && memberNames.has(attempt.from.slice(0, -4))) return true;
  if (
    attempt.member &&
    memberNames.has(attempt.member) &&
    (attempt.from === attempt.member || attempt.from === `${attempt.member}-app`)
  )
    return true;
  return false;
}

function journeyExpectations(root: string, journey: JourneyConfig): Record<string, string> {
  const files = new Set<string>([join(journey.dir, 'journey.yaml')]);
  for (const m of journey.members) {
    if (m.config) files.add(join(m.config.dir, 'service.yaml'));
    if (m.specPath) files.add(m.specPath);
  }
  for (const e of journey.wiring) {
    if (e.consumerContract) files.add(e.consumerContract);
  }
  return Object.fromEntries(
    [...files]
      .filter((file) => existsSync(file))
      .sort()
      .map((file) => [relative(root, file), createHash('sha256').update(readFileSync(file)).digest('hex')]),
  );
}

function overallWiringState(verdict: JourneyVerdict): ContractState {
  const states: ContractState[] = [
    ...verdict.journey.edges.map((e) => e.contract),
    ...(verdict.wiring?.topics.map((t) => t.state) ?? []),
  ];
  if (states.includes('breaking')) return 'breaking';
  if (states.includes('unknown')) return 'unknown';
  return 'compatible';
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const SHOWN = 20;

export function summariseJourney(verdict: JourneyVerdict): string {
  const failed = verdict.steps.filter((s) => s.status === 'fail').map((s) => s.name);
  const parts: string[] = [];
  if (failed.length > 0) parts.push(`${failed.join(', ')} failed`);
  for (const problem of verdict.problems ?? []) parts.push(problem);
  if (verdict.tests) {
    const { total, failed: failedTests } = verdict.tests;
    if (total - verdict.tests.skipped <= 0) parts.push('no tests ran');
    else if (failedTests > 0) parts.push(`${failedTests} of ${total} tests failed`);
    else parts.push(`${total} test${total === 1 ? '' : 's'}`);
  }
  const edgesCount = verdict.journey.edges.length;
  parts.push(`${edgesCount} edge${edgesCount === 1 ? '' : 's'}`);
  parts.push(`wiring ${overallWiringState(verdict)}`);
  if (verdict.journey.notRun.length > 0) parts.push(`${verdict.journey.notRun.length} not run`);
  if (verdict.criteria) parts.push(`criteria ${verdict.criteria.summary.passed}/${verdict.criteria.summary.accepted}`);
  if (!verdict.complete) parts.push(isPartial(verdict.journey) ? 'partial (missing digest)' : 'partial run');
  const memberNames = new Set(verdict.journey.members.map((m) => m.name));
  const escaped = verdict.sandbox.sealed
    ? verdict.sandbox.outbound.filter((a) => isMemberAppOutbound(a, memberNames))
    : [];
  if (escaped.length > 0) {
    parts.push(`outbound attempt to ${[...new Set(escaped.map((a) => a.host))].join(', ')}`);
  }
  const head = `JOURNEY ${verdict.verdict === 'pass' ? 'PASSED' : 'FAILED'} ${verdict.service}/${verdict.environment}`;
  return `${head}: ${parts.join(', ')} (${seconds(verdict.durationMs)})`;
}

export function renderJourney(verdict: JourneyVerdict): string[] {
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

  if (verdict.wiring) {
    const wLines = wiringLines(verdict.wiring);
    lines.push(...wLines.slice(0, SHOWN), ...more(wLines.length - SHOWN));
  }

  const cov = verdict.coverage;
  if (cov) {
    lines.push(...cov.unexercised.slice(0, SHOWN).map((edge) => `UNEXERCISED  ${edge}`));
    lines.push(...cov.uncalled.slice(0, SHOWN).map((member) => `UNCALLED  ${member}`));
    lines.push(
      ...(cov.criteriaProblems ?? []).slice(0, SHOWN).map((p) => `CRITERIA FILE  ${p}`),
      ...more((cov.criteriaProblems ?? []).length - SHOWN),
    );
    lines.push(
      ...(cov.criteriaFailures ?? []).slice(0, SHOWN).map((f) => `CRITERION  ${f}`),
      ...more((cov.criteriaFailures ?? []).length - SHOWN),
    );
  }

  for (const title of verdict.journey.notRun.slice(0, SHOWN)) {
    lines.push(title.endsWith('(@sealed)') ? `NOT RUN  ${title}` : `NOT RUN  ${title} (@sealed)`);
  }
  lines.push(...more(verdict.journey.notRun.length - SHOWN));

  const memberNames = new Set(verdict.journey.members.map((m) => m.name));
  if (verdict.sandbox.sealed) {
    const escaped = verdict.sandbox.outbound.filter((a) => isMemberAppOutbound(a, memberNames));
    for (const attempt of escaped.slice(0, SHOWN)) {
      lines.push(`OUTBOUND  ${attempt.from} -> ${attempt.host}`);
    }
  }

  for (const step of verdict.steps.filter((s) => s.tail)) {
    lines.push(`--- ${step.name} (end of ${step.log})`, ...(step.tail ?? []).map((line) => `  ${line}`));
  }

  return lines;
}

function notReady(summary: string, data: unknown, next: string[] = []): Result {
  return { command: 'gate', ok: false, exitCode: EXIT.notReady, summary, data, next };
}

export async function journeyGate(
  project: ProjectConfig,
  runtime: Runtime,
  options: JourneyGateOptions,
): Promise<Result> {
  const steps = selectJourneySteps(options.steps);
  const { journey: journeyName, env } = options;
  const root = project.root;
  const reports = project.reportsDir;
  const shown = (path: string) => relative(root, path) || '.';

  // An earlier run's verdict must never survive a run that stops before finishing.
  rmSync(join(reports, 'verdict.json'), { force: true });

  let journey: JourneyConfig;
  try {
    journey = readJourney(root, journeyName);
  } catch (error) {
    const message = error instanceof JourneyConfigError ? error.message : (error as Error).message;
    return notReady(message, { journey: journeyName, environment: env });
  }

  const envConfig = journey.environments[env];
  if (!envConfig) {
    throw new UsageError(
      `Unknown environment "${env}" for journey "${journey.name}". Environments: ${Object.keys(journey.environments).join(', ')}`,
    );
  }
  const sealed = envConfig.sealed;
  const memberNames = new Set(journey.members.map((m) => m.name));
  const rawMemberDigests = options.memberDigests ?? [];

  if (sealed && rawMemberDigests.length > 0) {
    throw new UsageError('--member-digest is only for shared environments, never for a sealed (local) journey run');
  }

  // Resolve and cross-check shared-environment member digests before any test runs.
  const sharedDigests = new Map<string, string | null>();
  if (!sealed) {
    const flagDigests = parseMemberDigests(rawMemberDigests, memberNames);
    const fetchFn = options.hooks?.fetch ?? globalThis.fetch;
    for (const m of journey.members) {
      const fromFlag = flagDigests.get(m.name);
      const memberEnv = envConfig.members[m.name];
      let fromVersion: string | undefined;
      if (memberEnv?.versionPath && (steps.includes('test') || fromFlag !== undefined)) {
        // The same ${VAR} resolution the journey's tests use for this member (framework/journey.ts).
        let baseUrl: string;
        let versionPath: string;
        try {
          baseUrl = interpolateShared(memberEnv.baseUrl, `environments.${env}.members.${m.name}.baseUrl`);
          versionPath = interpolateShared(memberEnv.versionPath, `environments.${env}.members.${m.name}.versionPath`);
        } catch (error) {
          return notReady((error as Error).message, { journey: journey.name, environment: env, member: m.name });
        }
        const fetched = await fetchMemberDigest(m.name, baseUrl, versionPath, fetchFn);
        if (!fetched.ok) {
          return notReady(fetched.reason, { journey: journey.name, environment: env, member: m.name });
        }
        fromVersion = fetched.digest;
      }
      if (fromFlag !== undefined && fromVersion !== undefined && fromFlag !== fromVersion) {
        return notReady(
          `Digest mismatch for member ${m.name}: --member-digest says ${fromFlag}, but its ${memberEnv.versionPath} says ${fromVersion}`,
          { journey: journey.name, environment: env, member: m.name, flagDigest: fromFlag, serviceDigest: fromVersion },
        );
      }
      sharedDigests.set(m.name, fromFlag ?? fromVersion ?? null);
    }
  }

  // Runtime preparation for Taskfile steps (typecheck, lint, test).
  const needsRuntime = steps.some((s) => s === 'typecheck' || s === 'lint' || s === 'test');
  if (needsRuntime) {
    const prepareFn = options.hooks?.prepare ?? prepare;
    const ready = prepareFn(project, runtime, options.live);
    if (!ready.ok) {
      return notReady(
        ready.error ?? 'the vgate runtime is not ready',
        { journey: journey.name, runtime: runtime.root },
        [`${CLI} doctor --fix`],
      );
    }
  }

  const commit = treeState(project);
  const startedAt = new Date();
  const started = startedAt.getTime();
  const logDir = join(reports, 'gate');
  mkdirSync(logDir, { recursive: true });
  clearTestResults(reports, steps);
  if (steps.includes('test')) {
    rmSync(join(reports, JOURNEY_JUNIT_REL), { force: true });
    rmSync(join(reports, NOT_RUN_REL), { force: true });
  }

  const runId = Date.now().toString(36).slice(-6);
  const childBaseEnv = withoutJudgeSecrets(process.env);
  const runTask =
    options.hooks?.runTask ??
    ((taskName, taskArgs, extraEnv, opts) =>
      runTaskStep(project, runtime, taskName, taskArgs, extraEnv, { ...opts, childBaseEnv }));
  const upFn = options.hooks?.journeyUp ?? journeyUp;
  const downFn = options.hooks?.journeyDown ?? journeyDown;
  const edgeBytesFn = options.hooks?.journeyEdgeBytes ?? journeyEdgeBytes;
  const outboundFn = options.hooks?.journeyOutbound ?? journeyOutbound;

  const results: JourneyStepResult[] = [];
  let wiringResult: WiringResult | undefined;
  let coverageResult: JourneyCoverageResult | undefined;
  let envState: JourneyEnvState | undefined;
  let edgeBytes: Record<string, number> | undefined;
  let outbound: JourneyOutbound[] = [];
  let downError: string | undefined;
  let outboundError: string | undefined;

  for (const name of steps) {
    const logFile = join(logDir, `${name}.log`);
    const log = createWriteStream(logFile);
    if (options.live) process.stderr.write(`\n=== ${name} ===\n`);
    const write = (line: string) => {
      log.write(`${line}\n`);
      if (options.live) process.stderr.write(`${line}\n`);
    };

    let run: Streamed;
    if (name === 'typecheck' || name === 'lint') {
      run = await runTask(
        name,
        [],
        {
          JOURNEY: journey.name,
          TEST_ENV: env,
          RUN_ID: runId,
          VGATE_RUN_STARTED: startedAt.toISOString(),
          VGATE_TESTS_RAN: steps.includes('test') ? '1' : '0',
        },
        { live: options.live, log },
      );
    } else if (name === 'wiring') {
      const stepStart = Date.now();
      wiringResult = checkWiring(journey);
      const lines = wiringLines(wiringResult);
      if (lines.length === 0)
        write(`wiring compatible (${wiringResult.edges.length} edges, ${wiringResult.topics.length} topics)`);
      else for (const line of lines) write(line);
      run = {
        code: wiringFailed(wiringResult) ? 1 : 0,
        output: lines.join('\n'),
        durationMs: Date.now() - stepStart,
      };
    } else if (name === 'test') {
      const stepStart = Date.now();
      if (sealed) {
        try {
          envState = await upFn({ journey, reportsDir: reports, projectRoot: root, live: options.live });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          write(`journeyUp failed: ${msg}`);
          await new Promise<void>((done) => log.end(done));
          return notReady(
            `Could not start sealed environment for journey ${journey.name}: ${(msg.split('\n')[0] ?? msg).slice(0, 300)}`,
            { journey: journey.name, environment: env },
            [`${CLI} doctor`],
          );
        }
        try {
          run = await runTask(
            'journey:test',
            [`JOURNEY=${journey.name}`, `TEST_ENV=${env}`],
            {
              JOURNEY: journey.name,
              TEST_ENV: env,
              RUN_ID: runId,
              VGATE_RUN_STARTED: startedAt.toISOString(),
              VGATE_TESTS_RAN: '1',
            },
            { live: options.live, log },
          );
          try {
            edgeBytes = await edgeBytesFn(envState);
          } catch (error) {
            write(`journeyEdgeBytes failed: ${(error as Error).message}`);
            edgeBytes = {};
          }
          try {
            outbound = await outboundFn(envState);
          } catch (error) {
            // The outbound watch did not run: that is never "no outbound attempt".
            outboundError = (error as Error).message;
            write(`journeyOutbound failed: ${outboundError}`);
            outbound = [];
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          write(`journey:test threw: ${msg}`);
          run = { code: 1, output: msg, durationMs: Date.now() - stepStart };
        } finally {
          try {
            await downFn(reports, journey.name, options.live);
          } catch (error) {
            downError = error instanceof Error ? error.message : String(error);
            write(`journeyDown failed: ${downError}`);
          }
        }
      } else {
        run = await runTask(
          'journey:test',
          [`JOURNEY=${journey.name}`, `TEST_ENV=${env}`],
          {
            JOURNEY: journey.name,
            TEST_ENV: env,
            RUN_ID: runId,
            VGATE_RUN_STARTED: startedAt.toISOString(),
            VGATE_TESTS_RAN: '1',
          },
          { live: options.live, log },
        );
      }
    } else {
      // coverage
      const stepStart = Date.now();
      coverageResult = checkJourneyCoverage({
        journey,
        projectRoot: root,
        reportsDir: reports,
        sealed,
        edgeBytes,
        runStarted: startedAt.toISOString(),
        testsRan: steps.includes('test'),
        commit: commit.sha,
      });
      if (coverageResult.lines.length === 0) write('journey coverage passed');
      else for (const line of coverageResult.lines) write(line);
      run = {
        code: coverageResult.failed ? 1 : 0,
        output: coverageResult.lines.join('\n'),
        durationMs: Date.now() - stepStart,
      };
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

  // Read JUnit written by THIS run only.
  const junitAbs = join(reports, JOURNEY_JUNIT_REL);
  const junitFresh = steps.includes('test') && fresh(junitAbs, started);
  const tests = junitFresh ? parseJunit(readFileSync(junitAbs, 'utf8')) : undefined;
  const junitFiles = junitFresh ? [relative(root, junitAbs)] : [];

  const notRunRead = readNotRun(reports, started, sealed);
  const criteria = steps.includes('coverage') ? readCriteriaBinding(reports, journey.name, started) : undefined;

  for (const r of results) {
    if (r.name === 'test' && tests && tests.failed > 0) delete r.tail;
    if (r.name === 'wiring' && wiringResult) delete r.tail;
    if (r.name === 'coverage' && coverageResult) delete r.tail;
  }

  const members: JourneyMemberResult[] = journey.members.map((m) =>
    sealed
      ? {
          name: m.name,
          service: m.service,
          image: envState?.members[m.name]?.image ?? m.image,
          digest: envState?.members[m.name]?.digest ?? m.digest,
        }
      : {
          name: m.name,
          service: m.service,
          image: null,
          digest: sharedDigests.get(m.name) ?? null,
        },
  );

  const wiringByKey = new Map(wiringResult?.edges.map((e) => [`${e.from}.${e.dependency}`, e.contract]) ?? []);
  const coverageByKey = new Map(coverageResult?.edges.map((e) => [`${e.from}.${e.dependency}`, e.bytes]) ?? []);

  const edges: JourneyEdgeResult[] = journey.wiring.map((e) => {
    const key = `${e.from}.${e.dependency}`;
    const proxy = `${e.from}-${e.dependency}`;
    const rawBytes = !sealed
      ? null
      : coverageByKey.has(key)
        ? coverageByKey.get(key)!
        : edgeBytes !== undefined
          ? Math.max(0, Math.floor(edgeBytes[proxy] ?? 0))
          : null;
    return {
      from: e.from,
      dependency: e.dependency,
      to: e.to,
      contract: wiringByKey.get(key) ?? 'unknown',
      bytes: rawBytes,
    };
  });

  const journeyBlock: JourneyVerdictBlock = {
    name: journey.name,
    env,
    sealed,
    members,
    edges,
    notRun: notRunRead.titles,
  };

  // Fail loudly on any bug in the verdict's journey block before writing it.
  const blockProblems = validateJourneyBlock(journeyBlock);
  if (blockProblems.length > 0) {
    throw new Error(`vgate produced an invalid journey verdict block:\n  ${blockProblems.join('\n  ')}`);
  }

  const sandbox: EnvironmentFacts = sealed
    ? {
        kind: 'declared',
        sealed: true,
        ...(envState?.project ? { project: envState.project } : {}),
        outbound,
      }
    : { kind: 'script', sealed: false, outbound: [] };

  const escaped = sealed ? outbound.filter((attempt) => isMemberAppOutbound(attempt, memberNames)) : [];
  const failedSteps = results.filter((r) => r.status === 'fail').map((r) => r.name);
  const testFailed = tests !== undefined && tests.failed > 0;
  // A test step that left no JUnit of this run, or ran no test at all (all skipped), proved nothing.
  const noTestsRan = steps.includes('test') && (tests === undefined || tests.total - tests.skipped <= 0);
  // On a shared environment a skipped test is evidence not gathered (sealed-only tests are tagged @sealed and listed
  // as not run): the run is partial.
  const sharedSkips = !sealed && tests !== undefined ? tests.skipped : 0;
  const pass =
    failedSteps.length === 0 &&
    !testFailed &&
    !noTestsRan &&
    escaped.length === 0 &&
    notRunRead.error === undefined &&
    downError === undefined &&
    outboundError === undefined;

  const complete = steps.length === JOURNEY_STEPS.length && !isPartial(journeyBlock) && sharedSkips === 0;
  const problems = [
    ...(noTestsRan && tests === undefined ? ['the test step left no JUnit report'] : []),
    ...(sharedSkips > 0 ? [`${sharedSkips} skipped on a shared environment`] : []),
    ...(outboundError !== undefined ? ['the outbound watch failed'] : []),
    ...(downError !== undefined ? ['the teardown failed'] : []),
  ];

  const coverageSummary: JourneyCoverageSummary | undefined = coverageResult
    ? {
        unexercised: coverageResult.unexercised.map((u) => `${u.from} -> ${u.to}`),
        uncalled: coverageResult.uncalled,
        ...(coverageResult.criteria
          ? {
              criteriaFailures: coverageResult.criteria.report.failures,
              criteriaProblems: coverageResult.criteria.report.problems,
            }
          : {}),
      }
    : undefined;

  const verdict: JourneyVerdict = {
    schema: 'vgate.verdict/1',
    service: journey.name,
    environment: env,
    verdict: pass ? 'pass' : 'fail',
    complete,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - started,
    expectations: journeyExpectations(root, journey),
    commit,
    steps: results,
    ...(tests ? { tests } : {}),
    ...(wiringResult ? { wiring: wiringResult } : {}),
    ...(coverageSummary ? { coverage: coverageSummary } : {}),
    ...(criteria ? { criteria } : {}),
    journey: journeyBlock,
    ...(problems.length > 0 ? { problems } : {}),
    sandbox,
    evidence: {
      junit: junitFiles,
      traces: shown(join(reports, 'test-results')),
      ...(criteria ? { criteria: shown(join(reports, 'coverage', 'criteria.json')) } : {}),
      logs: shown(logDir),
      verdict: shown(join(reports, 'verdict.json')),
    },
  };

  writeSignedOrPlainJson(join(reports, 'verdict.json'), verdict);

  const envFlag = env !== 'local' ? ` --env ${env}` : '';
  const next =
    failedSteps.length > 0
      ? [`${CLI} gate --journey ${journey.name}${envFlag} --steps ${failedSteps.join(',')}`]
      : !pass
        ? [`${CLI} gate --journey ${journey.name}${envFlag}`]
        : [];

  const text = renderJourney(verdict);
  if (noTestsRan)
    text.push(
      tests === undefined
        ? 'NO TESTS  the test step left no JUnit report of this run'
        : 'NO TESTS  every test was skipped',
    );
  if (sharedSkips > 0)
    text.push(`SKIPPED  ${sharedSkips} test(s) skipped on ${env}: the run is partial (tag sealed-only tests @sealed)`);
  if (notRunRead.error) text.push(`NOT RUN FILE  ${notRunRead.error}`);
  if (outboundError) text.push(`OUTBOUND WATCH FAILED  ${outboundError}`);
  if (downError) text.push(`DOWN FAILED  ${downError}`);

  return {
    command: 'gate',
    ok: pass,
    exitCode: pass ? EXIT.ok : EXIT.failed,
    summary: summariseJourney(verdict),
    data: verdict,
    next,
    text,
  };
}
