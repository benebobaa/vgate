/**
 * `dast.yaml` of a service (docs/dast.md): who `vgate dast` scans as, how long it may take and which alerts a person
 * accepted. Optional; every unknown field is refused, because a typo that silently does nothing must never read as a
 * setting. Pure: parsing takes the text and the date.
 */
import { parse } from 'yaml';

export const DAST_FILE = 'dast.yaml';
export const DEFAULT_MAX_MINUTES = 10;
export const MAX_MINUTES = 60;
/** An acceptance may run at most this long: a risk is re-read by a person at least once a year. */
export const MAX_ACCEPT_DAYS = 366;

export interface AcceptedAlert {
  /** ZAP's plugin id, as text (`10038`). */
  alert: string;
  /** A regex that must match the WHOLE URL path (`^(?:...)$`); absent: every path. */
  path?: string;
  /** The highest risk the acceptance covers; absent: any. An alert that rises above it needs a person again. */
  risk?: 'Low' | 'Medium' | 'High';
  reason: string;
  /** The last day (UTC) the acceptance holds, `YYYY-MM-DD`. */
  until: string;
}

export interface DastConfig {
  /** Seeded users to scan as, besides anonymous; absent: the first seeded user. */
  users?: string[];
  maxMinutes: number;
  accepted: AcceptedAlert[];
}

export const DEFAULT_DAST: DastConfig = { maxMinutes: DEFAULT_MAX_MINUTES, accepted: [] };

type Raw = Record<string, unknown>;

function fail(where: string, message: string): never {
  throw new Error(`${where}: ${message}`);
}

const isRecord = (value: unknown): value is Raw =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);

function refuseUnknown(raw: Raw, known: readonly string[], where: string): void {
  const extra = Object.keys(raw).filter((key) => !known.includes(key));
  if (extra.length > 0)
    fail(where, `unknown field ${extra.map((k) => `"${k}"`).join(', ')} (allowed: ${known.join(', ')})`);
}

/** `YYYY-MM-DD` of a YAML date or date text; refuses a day that does not exist. */
export function dayOf(value: unknown, where: string): string {
  const text = value instanceof Date ? value.toISOString().slice(0, 10) : typeof value === 'string' ? value : undefined;
  if (text === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(text)) fail(where, 'must be a date, YYYY-MM-DD');
  const parsed = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text)
    fail(where, `"${text}" is not a calendar day`);
  return text;
}

function pluginId(value: unknown, where: string): string {
  const text = typeof value === 'number' && Number.isInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,9}$/.test(text))
    fail(where, "must be ZAP's plugin id, a whole number such as 10038");
  return text;
}

export const MAX_PATH_PATTERN = 200;
const UNBOUNDED = /^(?:[*+]|\{\d+,\})/;

/** Why a path pattern is not safe to run on every path of a scan (undefined: it is). */
export function unsafePattern(path: string): string | undefined {
  if (path.length > MAX_PATH_PATTERN) return `is longer than ${MAX_PATH_PATTERN} characters`;
  if (/\\[1-9]|\\k</.test(path.replace(/\\\\/g, ''))) return 'uses a back reference';
  // A group that holds an unbounded repeat or an alternation and is itself repeated without bound can take
  // exponential time (ReDoS) on a long path: write the paths out, or repeat something simple.
  const stack: Array<{ inner: boolean; alt: boolean }> = [];
  let inClass = false;
  for (let i = 0; i < path.length; i += 1) {
    const ch = path[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === '(') stack.push({ inner: false, alt: false });
    else if (ch === '|') {
      const top = stack.at(-1);
      if (top) top.alt = true;
    } else if (ch === ')') {
      const group = stack.pop();
      if (group && (group.inner || group.alt) && UNBOUNDED.test(path.slice(i + 1)))
        return 'repeats a group that itself repeats or branches (such a pattern can take exponential time)';
      if (group && stack.length > 0 && (group.inner || UNBOUNDED.test(path.slice(i + 1)))) {
        const parent = stack.at(-1);
        if (parent) parent.inner = true;
      }
    } else if ((ch === '*' || ch === '+' || (ch === '{' && /^\{\d+,\}/.test(path.slice(i)))) && stack.length > 0) {
      const top = stack.at(-1);
      if (top) top.inner = true;
    }
  }
  return undefined;
}

/**
 * The compiled path pattern of an accepted entry: the pattern must match the WHOLE path (`/docs` accepts `/docs` and
 * nothing longer), so a short pattern never accepts more than it names. Throws on a pattern that is not a valid regex
 * or that is too long or too costly to run.
 */
export function pathPattern(path: string, where = 'path'): RegExp {
  const bad = unsafePattern(path);
  if (bad !== undefined) return fail(where, `"${path.slice(0, 40)}${path.length > 40 ? '...' : ''}" ${bad}`);
  try {
    new RegExp(path);
    return new RegExp(`^(?:${path})$`);
  } catch (error) {
    return fail(where, `"${path}" is not a valid regular expression (${(error as Error).message})`);
  }
}

/**
 * Parses the text of a dast.yaml. `now` fixes "at most one year ahead". An `until` in the past is accepted here: the
 * verdict turns its alerts into approve findings, which is louder than refusing to read the file.
 */
export function parseDast(text: string, where = DAST_FILE, now: Date = new Date()): DastConfig {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    return fail(where, `is not valid YAML: ${(error as Error).message.split('\n')[0]}`);
  }
  if (raw === null || raw === undefined) return { ...DEFAULT_DAST, accepted: [] };
  if (!isRecord(raw)) return fail(where, 'must be a mapping');
  refuseUnknown(raw, ['users', 'maxMinutes', 'accepted'], where);

  let users: string[] | undefined;
  if (raw.users !== undefined) {
    if (!Array.isArray(raw.users) || raw.users.some((u) => typeof u !== 'string' || u === ''))
      fail(`${where} users`, 'must be a list of seeded user names');
    const taken = (raw.users as string[]).find((u) => u.toLowerCase() === 'anonymous');
    if (taken !== undefined)
      fail(`${where} users`, `"${taken}" is the name of the scan with no identity (anonymous): pick another user`);
    users = [...new Set(raw.users as string[])];
    if (users.length === 0)
      fail(`${where} users`, 'is empty: list at least one user, or leave users out for the default');
  }

  let maxMinutes = DEFAULT_MAX_MINUTES;
  if (raw.maxMinutes !== undefined) {
    const value = raw.maxMinutes;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_MINUTES)
      fail(`${where} maxMinutes`, `must be a whole number of minutes from 1 to ${MAX_MINUTES}`);
    maxMinutes = value;
  }

  const accepted: AcceptedAlert[] = [];
  if (raw.accepted !== undefined) {
    if (!Array.isArray(raw.accepted)) fail(`${where} accepted`, 'must be a list');
    const limit = new Date(now.getTime() + MAX_ACCEPT_DAYS * 86_400_000).toISOString().slice(0, 10);
    raw.accepted.forEach((entry: unknown, index) => {
      const at = `${where} accepted[${index}]`;
      if (!isRecord(entry)) fail(at, 'must be a mapping');
      refuseUnknown(entry, ['alert', 'path', 'risk', 'reason', 'until'], at);
      const alert = pluginId(entry.alert, `${at}.alert`);
      let path: string | undefined;
      if (entry.path !== undefined) {
        if (typeof entry.path !== 'string' || entry.path === '')
          fail(`${at}.path`, 'must be a regular expression on the URL path');
        pathPattern(entry.path, `${at}.path`);
        path = entry.path;
      }
      let risk: AcceptedAlert['risk'];
      if (entry.risk !== undefined) {
        if (entry.risk !== 'Low' && entry.risk !== 'Medium' && entry.risk !== 'High')
          fail(`${at}.risk`, 'must be Low, Medium or High: the highest risk the acceptance covers');
        risk = entry.risk;
      }
      if (typeof entry.reason !== 'string' || entry.reason.trim().length < 5)
        fail(`${at}.reason`, 'is required: say why the alert does not apply (at least a few words)');
      if (entry.until === undefined) fail(`${at}.until`, 'is required: an acceptance ends on a date');
      const until = dayOf(entry.until, `${at}.until`);
      if (until > limit)
        fail(`${at}.until`, `${until} is more than a year ahead (the latest allowed today is ${limit})`);
      accepted.push({
        alert,
        ...(path === undefined ? {} : { path }),
        ...(risk === undefined ? {} : { risk }),
        reason: entry.reason.trim(),
        until,
      });
    });
  }
  return { ...(users ? { users } : {}), maxMinutes, accepted };
}
