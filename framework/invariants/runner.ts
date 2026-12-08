/**
 * Evaluates a service's invariants (docs/invariants.md) and turns the answers into what the gate, the CLI and the
 * Playwright fixture each need: results, a `vgate.invariants/1` report, JUnit and Markdown.
 *
 * The rules that keep it from passing on what it did not see:
 *   - an error, a timeout, an unreachable database or an unresolved dependency is `inconclusive`, never `holds`;
 *   - a query that was refused or cannot be wrapped never runs;
 *   - a run of only some invariants (`--only`) cannot be a `pass`;
 *   - the rows in a report are masked (cards, credentials, secret-named columns) and cut to a sample, and only in a
 *     SEALED run (a disposable environment of the service's own): against shared data a report carries each
 *     invariant's state, its violation count, and an error's SQLSTATE and condition name, never a value and never
 *     the database's message text;
 *   - the whole run has a time budget (RUN_BUDGET_MS); what it did not reach is inconclusive.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CheckCommit, CheckFinding, CheckReport, CheckVerdict } from '../../packages/schema/checks.ts';
import { CHECKS } from '../../packages/schema/checks.ts';
import type { ServiceConfig } from '../config.ts';
import { maskSensitiveText, REDACTED } from '../deps/recordings.ts';
import { PLACEHOLDER } from '../env/placeholders.ts';
import { ADAPTERS, type Adapter, type AdapterFactory, type Row } from './adapters.ts';
import { searchPath } from './adapters.ts';
import { MIN_TIMEOUT_MS, SAMPLE_ROWS, type Invariant } from './config.ts';

export type InvariantState = 'holds' | 'violated' | 'inconclusive';

export interface InvariantResult {
  id: string;
  dependency: string;
  description: string;
  state: InvariantState;
  /** Violating rows found, at most SAMPLE_ROWS; with `truncated`, "20+". */
  violations: number;
  truncated: boolean;
  /** The violating rows, masked, values as text. */
  sample: Row[];
  durationMs: number;
  /** An inconclusive invariant's reason: the error's first line, without credentials. */
  error?: string;
}

export interface InvariantsDetails {
  invariants: InvariantResult[];
  /** How many invariants the service declares; more than `invariants.length` when `--only` selected some. */
  declared: number;
  /** True when only some of the declared invariants were evaluated: such a report is never a pass. */
  partial: boolean;
}

export const INVARIANTS_JUNIT = 'junit/invariants.xml';
/** The JUnit id of a failure that is not one invariant's: the file could not be read, or evaluation crashed. */
export const FILE_ID = 'INVARIANTS-FILE';

// ---------------------------------------------------------------------------------------------------------------
// Where an invariant's database is

export interface Target {
  kind: string;
  url: string;
  /** PostgreSQL: `environments.<env>.db.schema`, the `search_path` of the invariants' connection. */
  schema?: string;
}

/**
 * Connection-URL parameters that would override what the adapter sets on its own connection (the read-only session,
 * the timeouts, the search path): an invariant's URL may not carry them.
 */
const OVERRIDING_PARAMETER =
  /(^|[\s?&])(options|pgoptions|search_path|searchpath|currentschema|init_command|initcommand|sessionvariables)\s*=/i;

/** Why a dependency cannot be reached; `notUp` when it is the environment that is not running. */
export class TargetError extends Error {
  constructor(
    message: string,
    readonly notUp = false,
  ) {
    super(message);
  }
}

type TargetSource = Pick<ServiceConfig, 'env' | 'environment'>;

/**
 * True when the run is against a SEALED environment: one of vgate's own disposable ones (the service's `environment:`
 * is sealed, its app runs from an image, and this `environments.<env>` is disposable). Only there may a report carry
 * data from the database; anything else is shared data, or cannot be shown to be vgate's own.
 */
export function isSealed(svc: TargetSource): boolean {
  return (
    svc.environment !== undefined &&
    svc.environment.sealed &&
    svc.environment.app.command === undefined &&
    svc.env.disposable === true
  );
}

const unresolved = (value: string) => new RegExp(PLACEHOLDER.source).test(value);

/**
 * The database an invariant's `dependency` names, as the tests of this environment reach it:
 *   - `environments.<env>.dependencies.<name>` of a kind with an adapter and a `url` (mysql): that URL;
 *   - the service's own PostgreSQL (`environments.<env>.db`): the name `db`, or the name of the one postgres
 *     dependency the service's `environment:` declares. In a shared environment give `db` the URL of a read-only user.
 * Anything else is refused with what exists, never guessed.
 */
export function resolveTarget(
  svc: TargetSource,
  name: string,
  adapters: Record<string, AdapterFactory> = ADAPTERS,
  /** `lenient`: describe the target even when its address is a placeholder or carries a refused parameter (the guard). */
  { lenient = false }: { lenient?: boolean } = {},
): Target {
  const env = svc.env;
  const supported = Object.keys(adapters).join(', ');
  const shared = (env.dependencies ?? {})[name] as { kind: string; url?: string } | undefined;
  const declared = svc.environment?.dependencies[name];
  const postgres = Object.entries(svc.environment?.dependencies ?? {}).filter(([, dep]) => dep.kind === 'postgres');

  const live = (target: Target): Target => {
    if (lenient) return target;
    if (unresolved(target.url))
      throw new TargetError(
        `environment ${env.name} is not up (${name}'s address is still a placeholder): start it with vgate up`,
        true,
      );
    if (OVERRIDING_PARAMETER.test(target.url))
      throw new TargetError(
        `dependency ${name}'s url carries options, search_path or currentSchema: set \`db.schema\` instead, an ` +
          "invariant's connection settings are the adapter's own",
      );
    if (target.schema !== undefined) {
      try {
        searchPath(target.schema);
      } catch (error) {
        throw new TargetError((error as Error).message);
      }
    }
    return target;
  };

  if (shared !== undefined) {
    if (!(shared.kind in adapters))
      throw new TargetError(
        `dependency ${name} is of kind ${shared.kind}; invariants run against ${supported} databases`,
      );
    if (typeof shared.url !== 'string' || shared.url === '')
      throw new TargetError(`environments.${env.name}.dependencies.${name} has no url`);
    return live({ kind: shared.kind, url: shared.url });
  }

  if ((name === 'db' && declared === undefined) || declared?.kind === 'postgres') {
    if (!('postgres' in adapters)) throw new TargetError('invariants cannot run against postgres here');
    if (declared !== undefined && postgres.length !== 1)
      throw new TargetError(
        `dependency ${name} is one of ${postgres.length} postgres dependencies, and environments.${env.name}.db is ` +
          'one database: name it `db`, or declare one postgres dependency',
      );
    if (!env.db?.url) throw new TargetError(`environments.${env.name} has no db: { url } for dependency ${name}`);
    return live({ kind: 'postgres', url: env.db.url, ...(env.db.schema ? { schema: env.db.schema } : {}) });
  }

  if (declared !== undefined)
    throw new TargetError(
      `dependency ${name} (${declared.kind}) needs environments.${env.name}.dependencies.${name} with its url ` +
        `(${supported} databases are supported)`,
    );
  const known = [
    ...new Set([...Object.keys(env.dependencies ?? {}), ...Object.keys(svc.environment?.dependencies ?? {})]),
  ];
  throw new TargetError(
    `unknown dependency ${name} (the service has: ${[...known, ...(env.db ? ['db'] : [])].sort().join(', ') || 'none'})`,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Masking and errors

const SECRET_COLUMN =
  /(pass(word|wd|phrase)?|secret|token|api[_-]?key|private[_-]?key|credential|authorization|card[_-]?(number|no|num)|cvv|cvc|(^|[_-])pan($|[_-]))/i;
const MAX_VALUE_CHARS = 200;

/** A reported row: card numbers and credentials masked as everywhere in vgate, secret-named columns hidden. */
export function maskRow(row: Row): Row {
  return Object.fromEntries(
    Object.entries(row).map(([column, value]) => {
      if (value === null) return [column, null];
      if (SECRET_COLUMN.test(column)) return [column, REDACTED];
      const masked = maskSensitiveText(value);
      return [column, masked.length > MAX_VALUE_CHARS ? `${masked.slice(0, MAX_VALUE_CHARS)}…` : masked];
    }),
  );
}

/** The error's first line, safe to print: no password, no credential shape, no card number. */
export function scrubError(error: unknown, secrets: readonly string[] = []): string {
  let line = (error instanceof Error ? error.message : String(error)).split('\n')[0].trim();
  for (const secret of secrets) if (secret.length >= 3) line = line.split(secret).join(REDACTED);
  line = line.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:@/]*):[^\s@/]*@/gi, `$1:${REDACTED}@`);
  line = maskSensitiveText(line);
  return line.length > 300 ? `${line.slice(0, 300)}…` : line || 'the query failed';
}

function urlSecrets(url: string): string[] {
  try {
    const parsed = new URL(url);
    return [parsed.password, decodeURIComponent(parsed.password)].filter((s) => s !== '');
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Evaluation

export interface EvaluateOptions {
  /** Adapter factories by kind; the real ones by default (tests pass fakes). */
  adapters?: Record<string, AdapterFactory>;
  /** The whole run's time budget in ms (RUN_BUDGET_MS); the invariants it does not reach are inconclusive. */
  budgetMs?: number;
}

/** The whole run of one `vgate invariants` or one gate: what is not reached by then is inconclusive. */
export const RUN_BUDGET_MS = 10 * 60_000;

function inconclusive(inv: Invariant, error: string, durationMs: number): InvariantResult {
  return {
    id: inv.id,
    dependency: inv.dependency,
    description: inv.description,
    state: 'inconclusive',
    violations: 0,
    truncated: false,
    sample: [],
    durationMs,
    error,
  };
}

/** PostgreSQL's condition names for the SQLSTATEs an invariant's query is likely to meet; others are named by code. */
const CONDITIONS: Record<string, string> = {
  '0A000': 'feature_not_supported',
  '08000': 'connection_exception',
  '08001': 'sqlclient_unable_to_establish_sqlconnection',
  '08003': 'connection_does_not_exist',
  '08004': 'sqlserver_rejected_establishment_of_sqlconnection',
  '08006': 'connection_failure',
  '21000': 'cardinality_violation',
  '22003': 'numeric_value_out_of_range',
  '22012': 'division_by_zero',
  '22P02': 'invalid_text_representation',
  '25006': 'read_only_sql_transaction',
  '25P03': 'idle_in_transaction_session_timeout',
  '28000': 'invalid_authorization_specification',
  '28P01': 'invalid_password',
  '3D000': 'invalid_catalog_name',
  '3F000': 'invalid_schema_name',
  '42000': 'syntax_error_or_access_rule_violation',
  '42501': 'insufficient_privilege',
  '42601': 'syntax_error',
  '42702': 'ambiguous_column',
  '42703': 'undefined_column',
  '42804': 'datatype_mismatch',
  '42809': 'wrong_object_type',
  '42883': 'undefined_function',
  '42P01': 'undefined_table',
  '42P02': 'undefined_parameter',
  '42P18': 'indeterminate_datatype',
  '53300': 'too_many_connections',
  '54000': 'program_limit_exceeded',
  '55P03': 'lock_not_available',
  '57014': 'query_canceled',
  '57P01': 'admin_shutdown',
  '57P03': 'cannot_connect_now',
};

/**
 * What a SHARED run may say about a failure: the SQLSTATE and its condition name (PostgreSQL), MySQL's error code, the
 * network error's code, or "timed out"; never the database's message text, which can quote the data (a failed cast
 * names the value, a constraint names the row). vgate's own refusals (an unknown dependency, an address that carries
 * `options`) are config text and pass through.
 */
export function safeError(error: unknown, secrets: readonly string[] = []): string {
  if (error instanceof TargetError) return scrubError(error, secrets);
  const e = error as { code?: unknown; severity?: unknown; errno?: unknown; sqlState?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : undefined;
  if (code !== undefined && typeof e?.severity === 'string' && /^[0-9A-Z]{5}$/.test(code))
    return `SQLSTATE ${code} (${CONDITIONS[code] ?? 'condition not listed'})`;
  if (code !== undefined && /^ER_[A-Z0-9_]+$/.test(code))
    return `MySQL ${code}${typeof e?.sqlState === 'string' ? ` (SQLSTATE ${e.sqlState})` : ''}`;
  if (code !== undefined && /^E[A-Z0-9]{3,}$/.test(code)) return `connection error ${code}`;
  if (/timed out|timeout|read timeout/i.test(error instanceof Error ? error.message : String(error)))
    return 'timed out';
  return 'the query failed';
}

/** Evaluates each invariant in turn, each on its own connection. Never throws: a failure is `inconclusive`. */
export async function evaluateInvariants(
  invariants: readonly Invariant[],
  svc: TargetSource,
  options: EvaluateOptions = {},
): Promise<InvariantResult[]> {
  const adapters = options.adapters ?? ADAPTERS;
  const sealed = isSealed(svc);
  const budgetMs = options.budgetMs ?? RUN_BUDGET_MS;
  const runStarted = Date.now();
  const results: InvariantResult[] = [];
  for (const inv of invariants) {
    const started = Date.now();
    const remaining = budgetMs - (started - runStarted);
    if (remaining <= 0) {
      results.push(
        inconclusive(inv, `not run: the whole run's time budget of ${Math.round(budgetMs / 1000)} s was used up`, 0),
      );
      continue;
    }
    let target: Target | undefined;
    let adapter: Adapter | undefined;
    try {
      target = resolveTarget(svc, inv.dependency, adapters);
      adapter = adapters[target.kind](target.url);
      const found = await adapter.violations(inv.query, {
        limit: SAMPLE_ROWS,
        timeoutMs: Math.max(MIN_TIMEOUT_MS, Math.min(inv.timeoutMs, remaining)),
        ...(target.schema === undefined ? {} : { schema: target.schema }),
        countOnly: !sealed,
      });
      const rows = found.rows.slice(0, SAMPLE_ROWS);
      const count = Math.min(found.count ?? found.rows.length, SAMPLE_ROWS);
      const truncated = found.truncated || found.rows.length > SAMPLE_ROWS;
      results.push({
        id: inv.id,
        dependency: inv.dependency,
        description: inv.description,
        state: count === 0 && !truncated ? 'holds' : 'violated',
        violations: count,
        truncated,
        sample: sealed ? rows.map(maskRow) : [],
        durationMs: Date.now() - started,
      });
    } catch (error) {
      const secrets = target ? urlSecrets(target.url) : [];
      results.push(
        inconclusive(inv, sealed ? scrubError(error, secrets) : safeError(error, secrets), Date.now() - started),
      );
    } finally {
      await adapter?.close().catch(() => undefined);
    }
  }
  return results;
}

/** "3 rows" or "20+ rows". */
export function countText(result: Pick<InvariantResult, 'violations' | 'truncated'>): string {
  const n = result.violations;
  return `${n}${result.truncated ? '+' : ''} row${n === 1 && !result.truncated ? '' : 's'}`;
}

/** The sample as one line, for a message: `{"charge_id":"ch_1"}; {...}`, cut to `max` characters. */
export function sampleLine(sample: Row[], max = 240): string {
  const text = sample.map((row) => JSON.stringify(row)).join('; ');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** One line a person reads: `LEDGER-BALANCED violated: 2 rows violate it: {...}`. */
export function describeFailure(result: InvariantResult): string {
  if (result.state === 'inconclusive') return `${result.id} inconclusive: ${result.error ?? 'could not be evaluated'}`;
  const rows = sampleLine(result.sample);
  return `${result.id} violated: ${countText(result)} violate it${rows === '' ? '' : `: ${rows}`}`;
}

/** Throws one Error naming every invariant that did not hold (for a test's `expectHold`). Silent when all hold. */
export function assertHold(results: readonly InvariantResult[]): void {
  if (results.length === 0) throw new Error('no invariant was evaluated: nothing was checked');
  const bad = results.filter((r) => r.state !== 'holds');
  if (bad.length === 0) return;
  throw new Error(
    `${bad.length} of ${results.length} invariants did not hold:\n${bad
      .map((r) => `  ${describeFailure(r)}\n    rule: ${r.description}`)
      .join('\n')}`,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The report

export interface ReportInput {
  service: string;
  environment: string;
  sealed: boolean;
  startedAt: string;
  durationMs: number;
  commit: CheckCommit;
  results: InvariantResult[];
  declared: number;
  vgate?: string;
}

/** The `vgate.invariants/1` report for a run; the verdict is derived here and nowhere else. */
export function buildReport(input: ReportInput): CheckReport<InvariantsDetails> {
  const { results, declared } = input;
  const partial = results.length < declared;
  const violated = results.filter((r) => r.state === 'violated');
  const unsure = results.filter((r) => r.state === 'inconclusive');
  const findings: CheckFinding[] = [
    ...violated.map((r) => ({ severity: 'block' as const, id: r.id, detail: describeFailure(r) })),
    ...unsure.map((r) => ({ severity: 'approve' as const, id: r.id, detail: describeFailure(r) })),
  ];
  let verdict: CheckVerdict;
  const reasons: string[] = [];
  if (declared === 0) {
    verdict = 'not-applicable';
    reasons.push('the service declares no invariants');
  } else if (results.length === 0) {
    verdict = 'inconclusive';
    reasons.push('no invariant was evaluated');
  } else if (violated.length > 0) {
    verdict = 'breach';
    reasons.push(...violated.map((r) => describeFailure(r)), ...unsure.map((r) => describeFailure(r)));
  } else if (unsure.length > 0) {
    verdict = 'inconclusive';
    reasons.push(...unsure.map((r) => describeFailure(r)));
  } else if (partial) {
    verdict = 'needs-review';
    reasons.push(
      `only ${results.length} of ${declared} invariants were evaluated (--only): a partial run is never a pass`,
    );
  } else {
    verdict = 'pass';
    reasons.push(`all ${results.length} invariant${results.length === 1 ? '' : 's'} hold`);
  }
  return {
    schema: CHECKS.invariants.schema,
    kind: 'invariants',
    service: input.service,
    environment: input.environment,
    sealed: input.sealed,
    startedAt: input.startedAt,
    durationMs: input.durationMs,
    commit: input.commit,
    verdict,
    reasons,
    findings,
    details: { invariants: results, declared, partial },
    ...(input.vgate ? { vgate: input.vgate } : {}),
  };
}

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');

export function renderMarkdown(report: CheckReport<InvariantsDetails>): string {
  const lines = [
    `# Invariants: ${report.service} (${report.environment}${report.sealed ? ', sealed' : ', shared'})`,
    '',
    `Verdict: **${report.verdict}**. ${report.reasons[0] ?? ''}`,
    '',
    '| Invariant | State | Rows | Rule |',
    '| --- | --- | --- | --- |',
    ...report.details.invariants.map(
      (r) => `| ${r.id} | ${r.state} | ${r.state === 'inconclusive' ? '-' : countText(r)} | ${cell(r.description)} |`,
    ),
  ];
  for (const r of report.details.invariants.filter((x) => x.state !== 'holds')) {
    lines.push('', `## ${r.id} (${r.state})`, '');
    if (r.state === 'inconclusive') lines.push(`The query could not be evaluated: ${r.error ?? 'unknown error'}`);
    else if (r.sample.length === 0)
      lines.push(`${countText(r)} violate it (no values are reported for a shared environment's data).`);
    else
      lines.push(
        `${countText(r)} violate it (values masked):`,
        '',
        '```json',
        ...r.sample.map((row) => JSON.stringify(row)),
        '```',
      );
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// JUnit: each invariant is a test case `[INV] <ID> <description>`, so every consumer of the gate's JUnit sees it.

// eslint-disable-next-line no-control-regex
const XML_ILLEGAL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g;
const xml = (text: string) =>
  text
    .replace(XML_ILLEGAL, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export interface JunitCase {
  id: string;
  description: string;
  durationMs: number;
  /** Set when the case failed: the one-line message and the full text. */
  failure?: { type: string; message: string; text: string };
}

export function junitCases(results: readonly InvariantResult[]): JunitCase[] {
  return results.map((r) => ({
    id: r.id,
    description: r.description,
    durationMs: r.durationMs,
    ...(r.state === 'holds'
      ? {}
      : {
          failure: {
            type: r.state === 'violated' ? 'InvariantViolated' : 'InvariantInconclusive',
            // parseJunit keeps the first line of at most 400 characters: id, count and the first rows fit in it.
            message: describeFailure(r).replace(/\s+/g, ' ').slice(0, 390),
            text: [
              describeFailure(r),
              `rule: ${r.description}`,
              `dependency: ${r.dependency}`,
              ...(r.state === 'violated' && r.sample.length > 0
                ? ['masked rows:', ...r.sample.map((row) => JSON.stringify(row))]
                : []),
            ].join('\n'),
          },
        }),
  }));
}

/** The case of a failure that is not one invariant's (the file cannot be read, evaluation crashed). */
export function fileFailure(message: string): JunitCase {
  const line = message.split('\n')[0].replace(/\s+/g, ' ').slice(0, 380);
  return {
    id: FILE_ID,
    description: 'the invariants could not be evaluated',
    durationMs: 0,
    failure: { type: 'InvariantsUnavailable', message: `${FILE_ID} inconclusive: ${line}`, text: message },
  };
}

export function renderJunit(cases: readonly JunitCase[], service: string): string {
  const failures = cases.filter((c) => c.failure).length;
  const time = (cases.reduce((sum, c) => sum + c.durationMs, 0) / 1000).toFixed(3);
  const body = cases.map((c) => {
    const name = xml(`[INV] ${c.id} ${c.description}`.replace(/\s+/g, ' ').trim());
    const open = `    <testcase classname="invariants" name="${name}" time="${(c.durationMs / 1000).toFixed(3)}"`;
    if (!c.failure) return `${open}/>`;
    return `${open}>\n      <failure message="${xml(c.failure.message)}" type="${c.failure.type}">${xml(c.failure.text)}</failure>\n    </testcase>`;
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="invariants" tests="${cases.length}" failures="${failures}" errors="0" time="${time}">`,
    `  <testsuite name="invariants" tests="${cases.length}" failures="${failures}" errors="0" skipped="0" time="${time}" hostname="${xml(service)}">`,
    ...body,
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}

/** Writes `<reports>/junit/invariants.xml`. */
export function writeJunit(reportsDir: string, cases: readonly JunitCase[], service: string): string {
  const file = join(reportsDir, INVARIANTS_JUNIT);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, renderJunit(cases, service));
  return file;
}
