/**
 * TestRail API v2 client for `vgate criteria import --testrail`.
 *
 * Reads cases via `GET index.php?/api/v2/get_cases/<project>` (and section names via `get_sections/<project>`),
 * following `_links.next` / `offset` pagination across every page. Credentials come strictly from `TESTRAIL_USER` and
 * `TESTRAIL_API_KEY` (HTTP Basic auth), HTTPS is required except for loopback addresses, cross-origin redirects/links
 * are refused so credentials never leak, and every error message is redacted through `redact`.
 *
 * Priority mapping (`priority_id`, TestRail's 4-level default scale -> vgate's 3-level scale):
 *   1 (Low) -> low, 2 (Medium) -> medium, 3 (High) -> high, 4 (Critical) -> high.
 */
import type { Priority } from '../packages/schema/criteria.ts';
import { redact } from './drift.ts';
import { UsageError } from './output.ts';

export class TestRailNotReadyError extends Error {}

export interface TestRailOptions {
  url: string;
  project: string;
  suite?: string;
  section?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface ImportedRow {
  ref: string | null;
  story: string | null;
  title: string | null;
  given: string | null;
  when: string | null;
  then: string | null;
  ticket: string | null;
  priority: Priority | null;
  /** Human-readable locator for skip messages (e.g. `row 3` or `C1042`). */
  locator: string;
}

interface TestRailStep {
  content?: unknown;
  expected?: unknown;
}

interface TestRailCase {
  id?: unknown;
  title?: unknown;
  section_id?: unknown;
  priority_id?: unknown;
  refs?: unknown;
  custom_preconds?: unknown;
  custom_steps?: unknown;
  custom_expected?: unknown;
  custom_steps_separated?: unknown;
}

interface TestRailSection {
  id?: unknown;
  name?: unknown;
}

interface PaginatedResponse<T> {
  items: T[];
  next: string | null;
  offset?: number;
  limit?: number;
}

const POSITIVE_INT = /^[1-9]\d*$/;
const MAX_PAGES = 500;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

/** Validates and normalises a TestRail base URL (https required unless loopback; no embedded credentials). */
export function validateTestRailUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError(`--testrail must be a valid URL, not ${JSON.stringify(raw)}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new UsageError(
      '--testrail URL must not include credentials: set TESTRAIL_USER and TESTRAIL_API_KEY in the environment instead',
    );
  }
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url;
  throw new UsageError(
    `--testrail requires https:// (http:// is allowed only for loopback hosts like localhost or 127.0.0.1)`,
  );
}

/**
 * Maps TestRail's default 4-tier `priority_id` (1=Low, 2=Medium, 3=High, 4=Critical) to vgate's 3-tier priority.
 * Unknown or absent values return `null`.
 */
export function mapTestRailPriority(priorityId: unknown): Priority | null {
  const n = typeof priorityId === 'number' ? priorityId : Number(priorityId);
  if (!Number.isInteger(n)) return null;
  if (n === 1) return 'low';
  if (n === 2) return 'medium';
  if (n === 3 || n === 4) return 'high';
  return null;
}

function cleanStr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function buildApiUrl(base: URL, apiPath: string, params: Record<string, string | undefined>): string {
  const originAndPath = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  const queryParts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') queryParts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }
  const suffix = queryParts.length > 0 ? `&${queryParts.join('&')}` : '';
  return `${originAndPath}/index.php?${apiPath}${suffix}`;
}

function resolveNextUrl(base: URL, next: string): string {
  const trimmed = next.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.origin !== base.origin) {
      throw new TestRailNotReadyError('TestRail pagination link points to a different origin (refused)');
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new TestRailNotReadyError('TestRail pagination link carries embedded credentials (refused)');
    }
    return parsed.href;
  }
  const basePrefix = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  if (trimmed.startsWith('/index.php?')) return `${basePrefix}${trimmed}`;
  if (trimmed.startsWith('index.php?')) return `${basePrefix}/${trimmed}`;
  if (trimmed.startsWith('/api/v2/')) return `${basePrefix}/index.php?${trimmed}`;
  if (trimmed.startsWith('api/v2/')) return `${basePrefix}/index.php?/${trimmed}`;
  const resolved = new URL(trimmed, `${basePrefix}/`);
  if (resolved.origin !== base.origin) {
    throw new TestRailNotReadyError('TestRail pagination link points to a different origin (refused)');
  }
  return resolved.href;
}

function extractPage<T>(body: unknown, key: 'cases' | 'sections'): PaginatedResponse<T> {
  if (Array.isArray(body)) {
    return { items: body as T[], next: null };
  }
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    const items = Array.isArray(record[key]) ? (record[key] as T[]) : null;
    if (items === null) {
      throw new TestRailNotReadyError(`Unexpected TestRail response: missing "${key}" list`);
    }
    const links =
      record._links && typeof record._links === 'object' ? (record._links as Record<string, unknown>) : null;
    const next = typeof links?.next === 'string' && links.next.trim() !== '' ? links.next : null;
    const offset = typeof record.offset === 'number' ? record.offset : undefined;
    const limit = typeof record.limit === 'number' ? record.limit : undefined;
    return { items, next, offset, limit };
  }
  throw new TestRailNotReadyError('Unexpected TestRail response: expected a JSON array or object');
}

function secretsList(user: string, apiKey: string, basicToken: string): string[] {
  const candidates = [user, apiKey, basicToken, encodeURIComponent(user), encodeURIComponent(apiKey)];
  return [...new Set(candidates.filter((s) => s.length > 0))];
}

async function fetchAllPages<T>(
  base: URL,
  initialUrl: string,
  key: 'cases' | 'sections',
  authHeader: string,
  secrets: readonly string[],
  timeoutMs: number,
): Promise<T[]> {
  const hide = (text: string) => redact(text, secrets);
  const out: T[] = [];
  const seen = new Set<string>();
  let url: string | null = initialUrl;

  for (let page = 0; page < MAX_PAGES && url !== null; page++) {
    if (seen.has(url)) {
      throw new TestRailNotReadyError('TestRail pagination loop detected');
    }
    seen.add(url);

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: authHeader,
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new TestRailNotReadyError(`Could not reach TestRail: ${hide((error as Error).message)}`);
    }

    if (response.status >= 300 && response.status < 400) {
      throw new TestRailNotReadyError(
        `TestRail returned redirect ${response.status}; redirects are refused to protect credentials`,
      );
    }
    if (!response.ok) {
      const bodyText = (await response.text().catch(() => '')).slice(0, 300);
      const detail = bodyText ? `: ${hide(bodyText)}` : '';
      throw new TestRailNotReadyError(`TestRail API returned HTTP ${response.status}${detail}`);
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new TestRailNotReadyError('TestRail API returned invalid JSON');
    }

    const parsed = extractPage<T>(json, key);
    out.push(...parsed.items);

    if (parsed.next !== null) {
      url = resolveNextUrl(base, parsed.next);
    } else if (
      parsed.offset !== undefined &&
      parsed.limit !== undefined &&
      parsed.limit > 0 &&
      parsed.items.length === parsed.limit &&
      !('_links' in (json as Record<string, unknown>))
    ) {
      const nextOffset = parsed.offset + parsed.limit;
      const baseWithoutOffset = initialUrl.replace(/&offset=\d+/g, '').replace(/&limit=\d+/g, '');
      url = `${baseWithoutOffset}&limit=${parsed.limit}&offset=${nextOffset}`;
    } else {
      url = null;
    }
  }

  if (url !== null) {
    throw new TestRailNotReadyError(`TestRail pagination exceeded ${MAX_PAGES} pages`);
  }

  return out;
}

/** Converts a single TestRail case record into a normalized importer row. */
export function mapTestRailCase(raw: TestRailCase, sections: ReadonlyMap<number, string>): ImportedRow {
  const idNum = typeof raw.id === 'number' && Number.isInteger(raw.id) ? raw.id : null;
  const ref = idNum !== null ? `C${idNum}` : null;
  const sectionId = typeof raw.section_id === 'number' ? raw.section_id : null;
  const story = sectionId !== null ? (sections.get(sectionId) ?? null) : null;
  const title = cleanStr(raw.title);
  const given = cleanStr(raw.custom_preconds);

  let when: string | null = null;
  let then: string | null = null;

  if (Array.isArray(raw.custom_steps_separated) && raw.custom_steps_separated.length > 0) {
    const steps = raw.custom_steps_separated as TestRailStep[];
    const contents = steps.map((s) => cleanStr(s?.content)).filter((v): v is string => v !== null);
    const expecteds = steps.map((s) => cleanStr(s?.expected)).filter((v): v is string => v !== null);
    if (contents.length > 0) when = contents.join('\n');
    if (expecteds.length > 0) then = expecteds.join('\n');
  }

  if (when === null) when = cleanStr(raw.custom_steps);
  if (then === null) then = cleanStr(raw.custom_expected);

  return {
    ref,
    story,
    title,
    given,
    when,
    then,
    ticket: cleanStr(raw.refs),
    priority: mapTestRailPriority(raw.priority_id),
    locator: ref ?? (title ? `case "${title}"` : 'TestRail case'),
  };
}

/** Fetches every section name and test case for the given TestRail project/suite/section. */
export async function fetchTestRailCases(options: TestRailOptions): Promise<ImportedRow[]> {
  const base = validateTestRailUrl(options.url);
  if (!POSITIVE_INT.test(options.project)) {
    throw new UsageError(
      `--project must be a positive integer TestRail project id, not ${JSON.stringify(options.project)}`,
    );
  }
  if (options.suite !== undefined && !POSITIVE_INT.test(options.suite)) {
    throw new UsageError(`--suite must be a positive integer TestRail suite id, not ${JSON.stringify(options.suite)}`);
  }
  if (options.section !== undefined && !POSITIVE_INT.test(options.section)) {
    throw new UsageError(
      `--section must be a positive integer TestRail section id, not ${JSON.stringify(options.section)}`,
    );
  }

  const env = options.env ?? process.env;
  const user = env.TESTRAIL_USER?.trim() ?? '';
  const apiKey = env.TESTRAIL_API_KEY?.trim() ?? '';
  if (!user || !apiKey) {
    throw new TestRailNotReadyError(
      'TESTRAIL_USER and TESTRAIL_API_KEY environment variables are required for --testrail (never pass credentials as flags)',
    );
  }

  const basicToken = Buffer.from(`${user}:${apiKey}`, 'utf8').toString('base64');
  const authHeader = `Basic ${basicToken}`;
  const secrets = secretsList(user, apiKey, basicToken);
  const timeoutMs = options.timeoutMs ?? 30_000;

  const sectionsUrl = buildApiUrl(base, `/api/v2/get_sections/${options.project}`, {
    suite_id: options.suite,
  });
  const sectionsRaw = await fetchAllPages<TestRailSection>(
    base,
    sectionsUrl,
    'sections',
    authHeader,
    secrets,
    timeoutMs,
  );
  const sections = new Map<number, string>();
  for (const s of sectionsRaw) {
    if (typeof s?.id === 'number' && typeof s.name === 'string' && s.name.trim() !== '') {
      sections.set(s.id, s.name.trim());
    }
  }

  const casesUrl = buildApiUrl(base, `/api/v2/get_cases/${options.project}`, {
    suite_id: options.suite,
    section_id: options.section,
  });
  const casesRaw = await fetchAllPages<TestRailCase>(base, casesUrl, 'cases', authHeader, secrets, timeoutMs);
  return casesRaw.map((c) => mapTestRailCase(c, sections));
}
