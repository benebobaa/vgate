/**
 * `vgate invariants --service <s> [--env <env>] [--only ID,...]`: do the service's data rules hold? (docs/invariants.md)
 *
 * An invariant (services/<svc>/invariants.yaml) is a read-only SQL query that returns the rows violating a rule. This
 * evaluates them against an environment's databases as the tests reach them, each on its own connection in a
 * read-only transaction the database enforces and always rolls back (docs/invariants.md, "What enforces what"). It may
 * run against a shared environment (a nightly check of production through a read-only user); then the report carries
 * each invariant's state, count and error code, never a value or the database's message.
 *
 * Writes <reports>/invariants.json (`vgate.invariants/1`, a CheckReport: bound to the commit, signed when a key is
 * configured) and invariants.md. Exit 0 pass or not-applicable; 1 breach, inconclusive or needs-review; 3 not ready
 * (the sealed environment is not up).
 *
 * `gateInvariants` is the gate's half: after the Playwright run of the `test` step, while the environment is still up,
 * it records each invariant as a JUnit test case so the test step fails when one is violated or inconclusive.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { checkHeadline, CHECKS, type CheckReport } from '../packages/schema/checks.ts';
import { writeSignedOrPlainJson } from '../packages/verification/signing.ts';
import { loadService, type ServiceConfig } from '../framework/config.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { INVARIANTS_FILE, loadInvariants, type Invariant } from '../framework/invariants/config.ts';
import {
  buildReport,
  countText,
  evaluateInvariants,
  fileFailure,
  INVARIANTS_JUNIT,
  isSealed,
  junitCases,
  renderMarkdown,
  writeJunit,
  type EvaluateOptions,
  type InvariantResult,
  type InvariantsDetails,
} from '../framework/invariants/runner.ts';
import { treeState } from './commit.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import { VERSION } from './version.ts';

export interface InvariantsOptions {
  service: string;
  env: string;
  /** Only these invariants: a partial run, never a pass. */
  only?: string[];
  /** Tests only: fake adapters. */
  evaluate?: EvaluateOptions;
}

/** `--only A,B` as a list; refuses an empty or malformed one. */
export function parseOnly(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const ids = value.split(',').map((id) => id.trim());
  if (ids.some((id) => id === ''))
    throw new UsageError('--only needs invariant ids separated by commas, e.g. LEDGER-BALANCED,LEDGER-ORDER-KNOWN');
  return ids;
}

function notReady(service: string, why: string, next: string[]): Result {
  return {
    command: 'invariants',
    ok: false,
    exitCode: EXIT.notReady,
    summary: `Invariants of ${service} not evaluated: ${why.split('\n')[0]}`,
    data: { service, error: why },
    next,
  };
}

const lineOf = (r: InvariantResult) =>
  `${r.state.padEnd(12)} ${r.id.padEnd(28)} ${r.state === 'holds' ? 'holds' : r.state === 'violated' ? `${countText(r)} violate it` : (r.error ?? '')}`;

export function toResult(report: CheckReport<InvariantsDetails>, file: string): Result {
  const ok = report.verdict === 'pass' || report.verdict === 'not-applicable';
  const again = `${CLI} invariants --service ${report.service} --env ${report.environment}`;
  return {
    command: 'invariants',
    ok,
    exitCode: ok ? EXIT.ok : EXIT.failed,
    summary: checkHeadline(report),
    data: report,
    next: ok
      ? []
      : report.verdict === 'breach'
        ? [`fix the data (or the code that wrote it) behind each violated invariant in ${file}, then ${again}`]
        : [`find why the check could not tell (${file}), then ${again}`],
    text: [...report.details.invariants.map(lineOf), `Report: ${file}`],
  };
}

export async function invariants(project: ProjectConfig, options: InvariantsOptions): Promise<Result> {
  const { service, env } = options;
  const outFile = join(project.reportsDir, CHECKS.invariants.file);
  const mdFile = join(project.reportsDir, CHECKS.invariants.summary);
  // An earlier run's report must not outlive this one: a run that stops early would leave a stale `pass`.
  rmSync(outFile, { force: true });
  rmSync(mdFile, { force: true });

  let svc: ServiceConfig;
  try {
    svc = loadService(service, env, project.root);
  } catch (error) {
    return notReady(service, (error as Error).message, [`${CLI} doctor --service ${service}`]);
  }
  if (svc.environment && svc.env.declared?.up === false && svc.env.disposable)
    return notReady(service, `the ${env} environment is not up`, [`${CLI} up --service ${service} --env ${env}`]);

  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const commit = treeState(project);
  const write = (results: InvariantResult[], declared: number, extra?: { reason: string }): Result => {
    const report = buildReport({
      service,
      environment: env,
      sealed: isSealed(svc),
      startedAt,
      durationMs: Date.now() - started,
      commit: { sha: commit.sha, dirty: commit.dirty, fingerprint: commit.fingerprint },
      results,
      declared,
      vgate: VERSION,
    });
    if (extra) {
      report.verdict = 'inconclusive';
      report.reasons.unshift(extra.reason);
      report.findings.unshift({ severity: 'approve', id: 'INVARIANTS-FILE', detail: extra.reason });
    }
    mkdirSync(project.reportsDir, { recursive: true });
    writeSignedOrPlainJson(outFile, report);
    writeFileSync(mdFile, renderMarkdown(report));
    return toResult(report, relative(process.cwd(), outFile) || outFile);
  };

  let declared: Invariant[] | undefined;
  try {
    declared = loadInvariants(svc.dir);
  } catch (error) {
    return write([], 1, { reason: (error as Error).message.split('\n')[0] });
  }
  if (declared === undefined) return write([], 0);

  let chosen = declared;
  if (options.only !== undefined) {
    const unknown = options.only.filter((id) => !declared.some((inv) => inv.id === id));
    if (unknown.length > 0)
      throw new UsageError(
        `Unknown invariant ${unknown.join(', ')} in ${INVARIANTS_FILE} of ${service} (it has: ${declared.map((inv) => inv.id).join(', ')})`,
      );
    chosen = declared.filter((inv) => options.only!.includes(inv.id));
  }
  const results = await evaluateInvariants(chosen, svc, options.evaluate);
  return write(results, declared.length);
}

// ---------------------------------------------------------------------------------------------------------------
// The gate's half

export interface GateInvariants {
  /** False when the service has no invariants.yaml: nothing was written, nothing happens. */
  ran: boolean;
  /** True when an invariant was violated or inconclusive, or the file or the evaluation failed. */
  failed: boolean;
  /** Lines for the test step's log. */
  lines: string[];
}

/** Removes the previous run's JUnit file; the gate calls it before its test step so a stale one never stands in. */
export function clearInvariantsJunit(reportsDir: string): void {
  rmSync(join(reportsDir, INVARIANTS_JUNIT), { force: true });
}

/**
 * Evaluates every invariant of the service against the environment the gate just tested, and writes
 * `<reports>/junit/invariants.xml` with a test case `[INV] <ID> <description>` for each (a failure for a violated or
 * inconclusive one). A file that cannot be read, or an evaluation that crashes, is one failing test case, never silence.
 */
export async function gateInvariants(
  svc: ServiceConfig,
  reportsDir: string,
  evaluate?: EvaluateOptions,
): Promise<GateInvariants> {
  clearInvariantsJunit(reportsDir);
  if (!existsSync(join(svc.dir, INVARIANTS_FILE))) return { ran: false, failed: false, lines: [] };
  const lines: string[] = [];
  try {
    const declared = loadInvariants(svc.dir);
    if (declared === undefined) return { ran: false, failed: false, lines: [] };
    const results = await evaluateInvariants(declared, svc, evaluate);
    writeJunit(reportsDir, junitCases(results), svc.name);
    lines.push(
      `INVARIANTS  ${declared.length} evaluated against ${svc.env.name}`,
      ...results.map((r) => `  ${lineOf(r)}`),
    );
    return { ran: true, failed: results.some((r) => r.state !== 'holds'), lines };
  } catch (error) {
    const message = `${INVARIANTS_FILE} of ${svc.name}: ${(error as Error).message}`;
    writeJunit(reportsDir, [fileFailure(message)], svc.name);
    return { ran: true, failed: true, lines: [`INVARIANTS  ${message.split('\n')[0]}`] };
  }
}
