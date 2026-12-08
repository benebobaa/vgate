/**
 * `services/<svc>/invariants.yaml` (docs/invariants.md): rules about the service's own data that no single API test
 * sees. An invariant is a read-only SQL query that returns the rows VIOLATING a rule; zero rows means it holds.
 *
 *   invariants:
 *     - id: LEDGER-BALANCED
 *       dependency: postgres            # a database of the service (framework/invariants/runner.ts resolveTarget)
 *       description: every charge's debits equal its credits
 *       query: |
 *         SELECT charge_id FROM ledger_entries GROUP BY charge_id HAVING SUM(...) <> 0
 *       timeoutMs: 10000                # optional, default 10000, at most 120000
 *
 * Pure parsing, so the rules are self-tested without a database. Unknown fields are refused anywhere: a misspelt
 * `timeoutMs` that silently fell back to a default would be a check nobody meant.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { isReadOnlySql } from '../http/write-guard.ts';
import { sqlProblem, stripTrailingSemicolon } from './sql.ts';

export const INVARIANTS_FILE = 'invariants.yaml';
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_TIMEOUT_MS = 120_000;
export const MIN_TIMEOUT_MS = 100;
/** An invariants.yaml with more invariants than this is refused: a nightly run's cost must stay bounded. */
export const MAX_INVARIANTS = 50;
/** At most this many violating rows are fetched and reported; one more is fetched to know there were others. */
export const SAMPLE_ROWS = 20;
export const ID_PATTERN = /^[A-Z][A-Z0-9-]{2,63}$/;

const MAX_FILE_BYTES = 256 * 1024;
const MAX_QUERY_CHARS = 20_000;
const MAX_DESCRIPTION_CHARS = 200;
const DEPENDENCY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ENTRY_KEYS = ['id', 'dependency', 'description', 'query', 'timeoutMs'];

export interface Invariant {
  id: string;
  dependency: string;
  description: string;
  /** One read-only statement, without a trailing `;`. */
  query: string;
  timeoutMs: number;
}

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);

/** Drops leading whitespace, `-- ...` and `/* ... *\/` comments, so the statement's first word can be read. */
function firstCode(sql: string): string {
  let rest = sql;
  for (;;) {
    const trimmed = rest.replace(/^\s+/, '');
    if (trimmed.startsWith('--')) {
      const end = trimmed.indexOf('\n');
      rest = end < 0 ? '' : trimmed.slice(end + 1);
    } else if (trimmed.startsWith('/*')) {
      const end = trimmed.indexOf('*/');
      if (end < 0 || trimmed[2] === '!') return '';
      rest = trimmed.slice(end + 2);
    } else return trimmed;
  }
}

/**
 * Why `sql` cannot be an invariant's query, or undefined when it can. The early layer, before the database's own
 * enforcement (docs/invariants.md): one statement and no function that locks, waits or reads files, judged on the
 * tokens under both PostgreSQL's and MySQL's lexing (framework/invariants/sql.ts); read-only by the write guard's rule;
 * and a SELECT or a WITH (a violation query is wrapped as a subquery, which EXPLAIN, SHOW and DESCRIBE are not).
 */
export function queryProblem(sql: string): string | undefined {
  if (sql.trim() === '') return 'is empty';
  if (sql.length > MAX_QUERY_CHARS) return `is longer than ${MAX_QUERY_CHARS} characters`;
  const lexed = sqlProblem(sql);
  if (lexed) return lexed;
  if (!isReadOnlySql(sql)) return 'must be one read-only statement (SELECT or WITH, one statement, no writing keyword)';
  const first = /^\(*\s*([a-z]+)/i.exec(firstCode(sql))?.[1]?.toUpperCase();
  if (first !== 'SELECT' && first !== 'WITH') return 'must start with SELECT or WITH';
  return undefined;
}

/** The query as it is run: no trailing `;` (the wrapper adds its own closing). */
export function normalizeQuery(sql: string): string {
  return stripTrailingSemicolon(sql);
}

function text(entry: Raw, key: string, at: string): string {
  const value = entry[key];
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${at}.${key} is required: a non-empty string`);
  return value;
}

/**
 * Parses the document. Throws one Error naming the first problem (`invariants[2].query ...`): a file that does not
 * parse is never read as "no invariants".
 */
export function parseInvariants(source: string, where = INVARIANTS_FILE): Invariant[] {
  let doc: unknown;
  try {
    doc = parse(source);
  } catch (error) {
    throw new Error(`${where} is not valid YAML: ${(error as Error).message.split('\n')[0]}`, { cause: error });
  }
  if (!isRecord(doc)) throw new Error(`${where} must be a map with an \`invariants:\` list`);
  const extra = Object.keys(doc).filter((key) => key !== 'invariants');
  if (extra.length > 0) throw new Error(`${where}: unknown field(s) ${extra.join(', ')} (only \`invariants:\`)`);
  const list = doc.invariants;
  if (!Array.isArray(list) || list.length === 0)
    throw new Error(
      `${where}: \`invariants:\` must list at least one invariant (delete the file to declare none; an empty list ` +
        'would read as a check that holds)',
    );
  if (list.length > MAX_INVARIANTS)
    throw new Error(
      `${where}: ${list.length} invariants, at most ${MAX_INVARIANTS} (split the service's rules, or drop some)`,
    );
  const seen = new Set<string>();
  return list.map((entry: unknown, index) => {
    const at = `${where} invariants[${index}]`;
    if (!isRecord(entry)) throw new Error(`${at} must be a map`);
    const unknown = Object.keys(entry).filter((key) => !ENTRY_KEYS.includes(key));
    if (unknown.length > 0)
      throw new Error(`${at}: unknown field(s) ${unknown.join(', ')} (known: ${ENTRY_KEYS.join(', ')})`);
    const id = text(entry, 'id', at);
    if (!ID_PATTERN.test(id)) throw new Error(`${at}.id ${JSON.stringify(id)} must match ${ID_PATTERN.source}`);
    if (seen.has(id)) throw new Error(`${at}.id ${id} is used twice`);
    seen.add(id);
    const dependency = text(entry, 'dependency', `${at} (${id})`);
    if (!DEPENDENCY_PATTERN.test(dependency))
      throw new Error(`${at}.dependency ${JSON.stringify(dependency)} is not a dependency name`);
    const description = text(entry, 'description', `${at} (${id})`).trim();
    if (/[\r\n]/.test(description) || description.length > MAX_DESCRIPTION_CHARS)
      throw new Error(`${at}.description must be one line of at most ${MAX_DESCRIPTION_CHARS} characters`);
    const query = text(entry, 'query', `${at} (${id})`);
    const problem = queryProblem(query);
    if (problem) throw new Error(`${at}.query ${problem}`);
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    if (entry.timeoutMs !== undefined) {
      const value = entry.timeoutMs;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS)
        throw new Error(
          `${at}.timeoutMs must be a whole number of milliseconds from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}`,
        );
      timeoutMs = value;
    }
    return { id, dependency, description, query: normalizeQuery(query), timeoutMs };
  });
}

/** The service's invariants; undefined when it has no invariants.yaml. Throws when the file is unusable. */
export function loadInvariants(serviceDir: string): Invariant[] | undefined {
  const file = join(serviceDir, INVARIANTS_FILE);
  if (!existsSync(file)) return undefined;
  const stat = statSync(file);
  if (!stat.isFile()) throw new Error(`${INVARIANTS_FILE} is not a regular file`);
  if (stat.size > MAX_FILE_BYTES) throw new Error(`${INVARIANTS_FILE} is larger than ${MAX_FILE_BYTES} bytes`);
  return parseInvariants(readFileSync(file, 'utf8'));
}
