/**
 * `load.yaml` of a service (docs/load.md): the scenarios `vgate load` drives at a declared arrival rate and the
 * budgets each must hold. Unknown fields are refused (a typo must never read as "no budget"), and every number is
 * checked against the limits below, so a file that loads is a file that means what it says.
 *
 * Pure apart from the file read in `readLoadConfig`; shared by the CLI and the guard.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAlias, isMap, isScalar, parseDocument, visit } from 'yaml';

export const LOAD_FILE = 'load.yaml';

/** Iterations per second, constant arrival rate. */
export const MIN_RATE = 1;
export const MAX_RATE = 2000;
/** The measured window. A shorter one cannot tell a p99 from noise, a longer one is a soak test. */
export const MIN_DURATION_S = 10;
export const MAX_DURATION_S = 600;
/** Unmeasured warm-up before the measured window (JIT, connection pools and caches fill). */
export const WARMUP_S = 10;

export interface LoadBudgets {
  p95Ms?: number;
  p99Ms?: number;
  errorRate?: number;
}

/** Without a budget of its own, a scenario's error rate may not exceed this: latency of failed calls means nothing. */
export const DEFAULT_ERROR_RATE = 0.01;

/** The budgets a scenario is judged by: the declared ones, plus the error rate ceiling when none was declared. */
export function effectiveBudgets(budgets: LoadBudgets): LoadBudgets {
  return { ...budgets, errorRate: budgets.errorRate ?? DEFAULT_ERROR_RATE };
}

export const BUDGET_KEYS = ['p95Ms', 'p99Ms', 'errorRate'] as const;

export interface LoadScenario {
  name: string;
  /** The k6 script, relative to the service directory, `/`-separated. */
  script: string;
  /** A seeded user of the environment, whose credential reaches the script. */
  user?: string;
  rate: number;
  /**
   * The statuses that count as success. Without it a response is an error from 400 up; with it, only these are fine
   * (so `[200, 404]` accepts a 404 and refuses a 500 and a 302).
   */
  expectStatus?: number[];
  /** As written (`60s`), and in seconds. */
  duration: string;
  durationS: number;
  budgets: LoadBudgets;
}

export interface LoadConfig {
  scenarios: LoadScenario[];
}

const SCENARIO_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const SCENARIO_KEYS = ['script', 'user', 'rate', 'duration', 'expectStatus', 'budgets'];

function mapping(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`${where} must be a mapping`);
  return value as Record<string, unknown>;
}

function onlyKeys(raw: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(raw))
    if (!allowed.includes(key)) throw new Error(`${where}.${key} is not a field (expected: ${allowed.join(', ')})`);
}

/** `60s`, `10m`, `90` (seconds): whole seconds only, so a window is never a fraction of an iteration. */
export function durationSeconds(value: unknown, where: string): number {
  const m = /^(\d+)\s*(s|m)?$/.exec(typeof value === 'number' ? String(value) : String(value).trim());
  if ((typeof value !== 'string' && typeof value !== 'number') || !m)
    throw new Error(`${where}: expected a duration such as 60s or 10m, got ${JSON.stringify(value)}`);
  const seconds = Number(m[1]) * (m[2] === 'm' ? 60 : 1);
  if (seconds < MIN_DURATION_S || seconds > MAX_DURATION_S)
    throw new Error(`${where}: the duration must be between ${MIN_DURATION_S}s and ${MAX_DURATION_S / 60}m`);
  return seconds;
}

/** A path inside the service directory: relative, no `..`, no backslash, no NUL. */
export function scriptPathProblem(script: string): string | undefined {
  if (script.trim() === '' || script !== script.trim()) return 'is empty or has surrounding spaces';
  if (script.includes('\0') || script.includes('\\')) return 'has a character a path must not have';
  if (script.startsWith('/') || /^[A-Za-z]:/.test(script)) return 'must be relative to the service directory';
  const parts = script.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return 'must stay inside the service directory';
  if (!/\.(js|mjs|ts)$/.test(script)) return 'must be a .js, .mjs or .ts file';
  return undefined;
}

function budgetsOf(raw: unknown, where: string): LoadBudgets {
  const mapped = mapping(raw, where);
  onlyKeys(mapped, BUDGET_KEYS, where);
  const out: LoadBudgets = {};
  for (const key of BUDGET_KEYS) {
    const value = mapped[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value))
      throw new Error(`${where}.${key} must be a number, got ${JSON.stringify(value)}`);
    if (key === 'errorRate' ? value < 0 || value > 1 : value <= 0)
      throw new Error(
        key === 'errorRate'
          ? `${where}.${key} must be a fraction from 0 to 1 (0.01 is 1 %), got ${value}`
          : `${where}.${key} must be above 0 milliseconds, got ${value}`,
      );
    out[key] = value;
  }
  if (Object.keys(out).length === 0)
    throw new Error(
      `${where} needs at least one of ${BUDGET_KEYS.join(', ')}: a scenario without a budget judges nothing`,
    );
  return out;
}

/** Whether a response with this status counts as a success: the default is below 400, `expectStatus` replaces it. */
export function statusOk(status: number, expectStatus: readonly number[] | undefined): boolean {
  return expectStatus === undefined ? status < 400 : expectStatus.includes(status);
}

function expectStatusOf(raw: unknown, where: string): number[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0)
    throw new Error(`${where} must be a non-empty list of HTTP statuses such as [200, 404]`);
  const out: number[] = [];
  for (const status of raw as unknown[]) {
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599)
      throw new Error(`${where} has ${JSON.stringify(status)}: a status is a whole number from 100 to 599`);
    if (!out.includes(status)) out.push(status);
  }
  return out.sort((a, b) => a - b);
}

/**
 * The YAML of a load.yaml is plain: one document, YAML 1.2, no anchors, aliases or merge keys. A `%YAML 1.1` directive
 * would make `<<` merge keys and `yes`, `010` or `1:30` mean something else, and an alias lets one line change many
 * numbers; a budget file must say what it says where it says it.
 */
function plainDocument(text: string, file: string): unknown {
  const doc = parseDocument(text, { merge: false, uniqueKeys: true });
  if (doc.errors.length > 0) throw new Error(`${file}: not valid YAML: ${doc.errors[0].message.split('\n')[0]}`);
  const version = doc.directives.yaml;
  if (version.explicit && version.version !== '1.2')
    throw new Error(
      `${file}: the YAML version must be 1.2 (or none); ${version.version} reads numbers and keys differently`,
    );
  if (/^%/m.test(text) || text.split(/^---/m).length > 2)
    throw new Error(`${file}: directives and several documents are not allowed: a load.yaml is one plain document`);
  let refused: string | undefined;
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node)) refused ??= 'an alias (*name)';
      else if ((isMap(node) || isScalar(node)) && node.anchor) refused ??= `an anchor (&${node.anchor})`;
    },
    Pair(_key, pair) {
      if (isScalar(pair.key) && pair.key.value === '<<') refused ??= 'a merge key (<<)';
    },
  });
  if (refused) throw new Error(`${file}: ${refused} is not allowed: write every scenario out in full`);
  return doc.toJS() as unknown;
}

/** Parses the text of a load.yaml; `file` names it in errors. Throws an Error that says which field is wrong. */
export function parseLoadConfig(text: string, file = LOAD_FILE): LoadConfig {
  const doc = plainDocument(text, file);
  try {
    const root = mapping(doc, 'the file');
    onlyKeys(root, ['scenarios'], 'the file');
    const scenarios = mapping(root.scenarios, 'scenarios');
    const names = Object.keys(scenarios);
    if (names.length === 0) throw new Error('scenarios must declare at least one scenario');
    return {
      scenarios: names.map((name): LoadScenario => {
        const where = `scenarios.${name}`;
        if (!SCENARIO_NAME.test(name))
          throw new Error(`${where}: a scenario name is letters, digits, - and _ (at most 40 characters)`);
        const raw = mapping(scenarios[name], where);
        onlyKeys(raw, SCENARIO_KEYS, where);
        if (typeof raw.script !== 'string') throw new Error(`${where}.script must be the path of a k6 script`);
        const problem = scriptPathProblem(raw.script);
        if (problem) throw new Error(`${where}.script ${problem}`);
        if (raw.user !== undefined && (typeof raw.user !== 'string' || raw.user === ''))
          throw new Error(`${where}.user must be the name of a seeded user`);
        const rate = raw.rate;
        if (typeof rate !== 'number' || !Number.isInteger(rate) || rate < MIN_RATE || rate > MAX_RATE)
          throw new Error(
            `${where}.rate must be a whole number of iterations per second from ${MIN_RATE} to ${MAX_RATE}, got ${JSON.stringify(rate)}`,
          );
        if (raw.duration === undefined) throw new Error(`${where}.duration is required (e.g. 60s)`);
        const durationS = durationSeconds(raw.duration, `${where}.duration`);
        if (raw.budgets === undefined) throw new Error(`${where}.budgets is required`);
        const expectStatus = expectStatusOf(raw.expectStatus, `${where}.expectStatus`);
        return {
          name,
          script: raw.script,
          ...(raw.user !== undefined ? { user: raw.user } : {}),
          rate,
          ...(expectStatus !== undefined ? { expectStatus } : {}),
          duration: typeof raw.duration === 'number' ? `${raw.duration}s` : (raw.duration as string).trim(),
          durationS,
          budgets: budgetsOf(raw.budgets, `${where}.budgets`),
        };
      }),
    };
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`, { cause: error });
  }
}

/** The service's load.yaml, or undefined when it has none. A file that does not parse throws. */
export function readLoadConfig(serviceDir: string): LoadConfig | undefined {
  const file = join(serviceDir, LOAD_FILE);
  if (!existsSync(file)) return undefined;
  return parseLoadConfig(readFileSync(file, 'utf8'), LOAD_FILE);
}
