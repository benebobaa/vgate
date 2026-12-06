/**
 * Writes a service's acceptance-criteria evidence, `reports/coverage/criteria.json` (`vgate.criteria/1`,
 * docs/criteria.md), from the JUnit reports of THIS gate run. The one implementation every coverage path uses: the
 * contract coverage step (framework/cli/coverage-report.ts), the plan coverage of a UI service without a contract
 * (framework/ui/coverage.ts) and a mobile service's coverage step (cli/gate.ts).
 *
 * Fail closed: an earlier run's criteria.json is always removed first; a report older than the run's start, or any
 * report when the run did not include the test step (or the start is unknown), proves nothing, so every accepted
 * automated criterion is then `untested`; a document that fails the shared validator is a bug and throws.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseTestcases } from '../cli/junit.ts';
import {
  CRITERIA_SCHEMA,
  validateCriteriaDocument,
  type CriteriaDocument,
  type CriteriaSummary,
  type TestOutcome,
} from '../packages/schema/criteria.ts';
import { withoutJudgeSecrets } from '../packages/verification/secrets.ts';
import { CRITERIA_DIR, judgeCriteria, readCriteria, type CriteriaJudgement, type RunTest } from './criteria.ts';

export const CRITERIA_FILE = join('coverage', 'criteria.json');

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g;
const COMMIT_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const OUTCOME: Record<'pass' | 'fail' | 'skipped', TestOutcome> = {
  pass: 'passed',
  fail: 'failed',
  skipped: 'skipped',
};

const clean = (value: string, max: number): string => value.replace(CONTROL, ' ').slice(0, max);

/** The full commit HEAD names in `cwd`, or null outside git. */
export function headCommit(cwd: string): string | null {
  const run = spawnSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=',
      '-c',
      'protocol.ext.allow=never',
      'rev-parse',
      '--verify',
      '--quiet',
      'HEAD^{commit}',
    ],
    { cwd, encoding: 'utf8', env: { ...withoutJudgeSecrets(process.env), GIT_TERMINAL_PROMPT: '0' } },
  );
  const sha = (run.stdout ?? '').trim();
  return run.status === 0 && COMMIT_SHA.test(sha) ? sha : null;
}

export interface CriteriaRun {
  service: { name: string; dir: string };
  projectRoot: string;
  reportsDir: string;
  /** Every JUnit report the step would read; only those written since `runStarted` count. */
  junitFiles: readonly string[];
  /** The gate run's start (ISO), from VGATE_RUN_STARTED; absent or invalid: no report counts. */
  runStarted: string | undefined;
  /** Whether this gate run included the test step (VGATE_TESTS_RAN !== '0'). */
  testsRan: boolean;
  commit: string | null;
}

export interface CriteriaEvidence {
  judgement: CriteriaJudgement;
  problems: string[];
  /** What coverage.json records under `criteria`. */
  report: { summary: CriteriaSummary; failures: string[]; problems: string[] };
  /** Whether criteria.json was written (no file problems). */
  written: boolean;
  /** Any reason the coverage step must fail. */
  failed: boolean;
}

/** The run's start and test-step flag as the gate passes them to a step (cli/gate.ts). */
export function runFromEnv(env: NodeJS.ProcessEnv = process.env): Pick<CriteriaRun, 'runStarted' | 'testsRan'> {
  return { runStarted: env.VGATE_RUN_STARTED, testsRan: env.VGATE_TESTS_RAN !== '0' };
}

/** Judges and writes the criteria evidence; undefined (and no file) when the service has no criteria/ directory. */
export function writeCriteriaEvidence(run: CriteriaRun): CriteriaEvidence | undefined {
  const out = join(run.reportsDir, CRITERIA_FILE);
  rmSync(out, { force: true });
  if (!existsSync(join(run.service.dir, CRITERIA_DIR))) return undefined;

  const files = readCriteria(run.service.dir);
  const started = run.runStarted ? Date.parse(run.runStarted) : Number.NaN;
  const counts = !Number.isNaN(started) && run.testsRan;
  const tests: RunTest[] = (
    counts ? run.junitFiles.filter((f) => existsSync(f) && statSync(f).mtimeMs >= started) : []
  ).flatMap((file) =>
    parseTestcases(readFileSync(file, 'utf8')).map((tc) => ({
      title: clean(tc.title, 500),
      file: tc.file ? clean(tc.file, 512) : null,
      outcome: OUTCOME[tc.result],
    })),
  );
  const base = relative(run.projectRoot, run.service.dir).split(sep).join('/');
  const judgement = judgeCriteria(files.stories, tests, base);
  const written = files.problems.length === 0;
  if (written) {
    const doc: CriteriaDocument = {
      schema: CRITERIA_SCHEMA,
      service: run.service.name,
      commit: run.commit,
      startedAt: new Date(Number.isNaN(started) ? Date.now() : started).toISOString(),
      summary: judgement.summary,
      stories: judgement.stories,
      unknown: judgement.unknown,
    };
    const problems = validateCriteriaDocument(doc);
    if (problems.length > 0)
      throw new Error(`vgate produced an invalid ${CRITERIA_SCHEMA} document:\n  ${problems.join('\n  ')}`);
    mkdirSync(join(run.reportsDir, 'coverage'), { recursive: true });
    writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
  }
  return {
    judgement,
    problems: files.problems,
    report: { summary: judgement.summary, failures: judgement.failures, problems: files.problems },
    written,
    failed: files.problems.length > 0 || judgement.failures.length > 0,
  };
}

/** The lines a coverage step prints for its criteria. */
export function criteriaLines(evidence: CriteriaEvidence | undefined): string[] {
  if (!evidence) return [];
  return [
    ...evidence.problems.map((p) => `  CRITERIA FILE  ${p}`),
    ...evidence.judgement.failures.map((f) => `  CRITERION  ${f}`),
  ];
}

/** The Markdown section a coverage report gets for its criteria. */
export function criteriaMarkdown(evidence: CriteriaEvidence | undefined): string[] {
  if (!evidence) return [];
  const { judgement, problems } = evidence;
  const s = judgement.summary;
  const md = [
    '## Acceptance criteria',
    '',
    `Passed **${s.passed}/${s.accepted}** accepted (${s.failed} failed, ${s.untested} untested, ${s.manual} manual, ` +
      `${s.draft} draft, ${s.retired} retired)`,
    '',
  ];
  if (problems.length > 0) md.push('### File problems', '', ...problems.map((p) => `- ${p}`), '');
  if (judgement.stories.length > 0) {
    md.push('| Criterion | Story | Status | State | Tests / reason |', '|---|---|---|---|---|');
    for (const story of judgement.stories)
      for (const c of story.criteria) {
        const state = c.state === 'untested' || c.state === 'failed' ? `**${c.state.toUpperCase()}**` : c.state;
        const detail =
          c.verifiedBy === 'manual'
            ? (c.reason ?? '')
            : c.tests
                .slice(0, 3)
                .map((t) => `${t.title} (${t.outcome})`)
                .join('<br>') + (c.tests.length > 3 ? ` (+${c.tests.length - 3})` : '');
        md.push(
          `| \`${c.id}\` | ${story.story} | ${c.status}${c.verifiedBy === 'manual' ? ' (manual)' : ''} | ${state} | ${detail.replace(/\|/g, '\\|')} |`,
        );
      }
    md.push('');
  }
  if (judgement.unknown.length > 0)
    md.push(
      '### Unknown criterion ids in tests',
      '',
      ...judgement.unknown.map((u) => `- \`[${u.id}]\` in ${u.test}`),
      '',
    );
  return md;
}
