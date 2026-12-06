/**
 * `vgate criteria import` (docs/criteria.md): import existing test cases from CSV, XLSX or TestRail API v2 into
 * `<servicesDir>/<service>/criteria/<STORY>.yaml` as `draft` criteria.
 *
 * Idempotent and fail-closed:
 * - writes drafts only;
 * - matches existing criteria by `source.ref` and updates them only while `status: draft`;
 * - never edits `accepted` or `retired` criteria, reporting field differences instead;
 * - allocates `<STORY>-AC<n>` using the next free number above every existing criterion (retired included);
 * - validates every generated YAML with `parseStory` before writing a single byte;
 * - refuses to run when existing criteria files have validation problems;
 * - `--dry-run` writes nothing.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';
import { Document, isMap, isScalar, isSeq, Pair, parseDocument, YAMLMap, YAMLSeq } from 'yaml';
import { CRITERIA_DIR, parseStory, readCriteria, type Criterion, type Story } from '../framework/criteria.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { CRITERIA_LIMITS, STORY_ID, type Priority } from '../packages/schema/criteria.ts';
import { parseCsv } from './csv.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import { fetchTestRailCases, TestRailNotReadyError, type ImportedRow } from './testrail.ts';
import { readXlsx, XlsxError } from './xlsx.ts';

export const IMPORT_FIELDS = ['ref', 'story', 'title', 'given', 'when', 'then', 'ticket', 'priority'] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];

/** Recognised headers per field (docs/criteria.md), matched case- and accent-insensitively. */
const HEADER_ALIASES: Record<ImportField, readonly string[]> = {
  ref: ['id', 'case id', 'test case id', 'no', 'kode', 'id kasus'],
  story: ['story', 'feature', 'module', 'section', 'epic', 'fitur', 'modul', 'bagian'],
  title: ['title', 'test case', 'scenario', 'name', 'judul', 'skenario', 'nama kasus uji'],
  given: ['given', 'precondition', 'preconditions', 'prasyarat', 'kondisi awal'],
  when: ['when', 'steps', 'test steps', 'action', 'langkah', 'langkah pengujian', 'aksi'],
  then: ['then', 'expected', 'expected result', 'hasil yang diharapkan', 'hasil diharapkan', 'ekspektasi'],
  ticket: ['ticket', 'refs', 'jira', 'issue', 'requirement', 'tiket'],
  priority: ['priority', 'prioritas'],
};

// eslint-disable-next-line no-control-regex
const CONTROL_STRIP = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const REF_COMMENT = /source\.ref:\s*([^\r\n]+)/;

/** Case- and accent-insensitive header key (NFD decomposition + strip combining diacritics). */
export function normalizeHeader(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalises a raw string into a valid `STORY_ID`: strip accents, upper-case, replace non `[A-Z0-9]` runs with `-`,
 * trim leading/trailing `-`, prefix `S-` if it does not start with a letter, and cap at 40 characters.
 */
export function normalizeStoryId(raw: string): string {
  let id = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!id) return '';
  if (!/^[A-Z]/.test(id)) id = `S-${id}`;
  if (id.length > 40) id = id.slice(0, 40).replace(/-+$/, '');
  return id;
}

/** Maps spreadsheet priority values (English, Bahasa Indonesia, P1-P3, 1-3) to vgate's priority enum. */
export function parseSpreadsheetPriority(raw: string): Priority | null {
  const norm = normalizeHeader(raw);
  if (norm === 'high' || norm === 'tinggi' || norm === 'p1' || norm === '1') return 'high';
  if (norm === 'medium' || norm === 'sedang' || norm === 'p2' || norm === '2') return 'medium';
  if (norm === 'low' || norm === 'rendah' || norm === 'p3' || norm === '3') return 'low';
  return null;
}

/** Parses `--map <field>=<column>` into its field and column header name. */
export function parseMapFlag(entry: string): { field: ImportField; column: string } {
  const eq = entry.indexOf('=');
  if (eq <= 0 || eq === entry.length - 1) {
    throw new UsageError(
      `--map must be <field>=<column>, e.g. --map then="Hasil Akhir" (got ${JSON.stringify(entry)})`,
    );
  }
  const field = entry.slice(0, eq).trim().toLowerCase();
  const column = entry.slice(eq + 1).trim();
  if (!(IMPORT_FIELDS as readonly string[]).includes(field)) {
    throw new UsageError(`Unknown --map field ${JSON.stringify(field)}. Fields: ${IMPORT_FIELDS.join(', ')}`);
  }
  if (!column) {
    throw new UsageError(`--map ${field}=<column> requires a column header name`);
  }
  return { field: field as ImportField, column };
}

function sanitizeText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.replace(/\r\n?/g, '\n').replace(CONTROL_STRIP, '').trim();
}

function sanitizeSingleLine(raw: string | null | undefined, maxLen: number): string {
  if (!raw) return '';
  return raw
    .replace(/\r\n?|\n/g, ' ')
    .replace(CONTROL_STRIP, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .trim();
}

function resolveColumns(
  headers: readonly string[],
  maps: readonly { field: ImportField; column: string }[],
  storyColumn?: string,
): Partial<Record<ImportField, number>> {
  const normalizedHeaders = headers.map(normalizeHeader);
  const cols: Partial<Record<ImportField, number>> = {};

  // Auto-detect from the doc's header table (first matching column wins per field).
  for (const field of IMPORT_FIELDS) {
    const aliases = HEADER_ALIASES[field];
    const idx = normalizedHeaders.findIndex((h) => aliases.includes(h));
    if (idx >= 0) cols[field] = idx;
  }

  const overrides = [...maps, ...(storyColumn ? [{ field: 'story' as ImportField, column: storyColumn }] : [])];
  for (const { field, column } of overrides) {
    const exact = headers.indexOf(column);
    const idx = exact >= 0 ? exact : normalizedHeaders.indexOf(normalizeHeader(column));
    if (idx < 0) {
      throw new UsageError(
        `Column ${JSON.stringify(column)} (for ${field}) not found in headers: ${headers.join(', ') || '(none)'}`,
      );
    }
    cols[field] = idx;
  }

  return cols;
}

function rowsFromTable(
  headers: readonly string[],
  rows: readonly { rowNumber: number; values: readonly string[] }[],
  cols: Partial<Record<ImportField, number>>,
  fallbackRefPrefix: string,
): ImportedRow[] {
  const cell = (values: readonly string[], field: ImportField): string | null => {
    const idx = cols[field];
    if (idx === undefined) return null;
    const raw = values[idx];
    if (raw === undefined) return null;
    const cleaned = sanitizeText(raw);
    return cleaned === '' ? null : cleaned;
  };

  return rows.map((row) => {
    const explicitRef = cell(row.values, 'ref');
    const rawPriority = cell(row.values, 'priority');
    return {
      ref: explicitRef !== null ? sanitizeSingleLine(explicitRef, 200) : `${fallbackRefPrefix}#row-${row.rowNumber}`,
      story: cell(row.values, 'story'),
      title: cell(row.values, 'title'),
      given: cell(row.values, 'given'),
      when: cell(row.values, 'when'),
      then: cell(row.values, 'then'),
      ticket: cell(row.values, 'ticket'),
      priority: rawPriority !== null ? parseSpreadsheetPriority(rawPriority) : null,
      locator: explicitRef ? `row ${row.rowNumber} (${explicitRef})` : `row ${row.rowNumber}`,
    };
  });
}

interface MutableCriterion extends Criterion {
  sourceRef: string | null;
}

interface MutableStory {
  story: string;
  title: string;
  ticket: string | null;
  url: string | null;
  source: Story['source'];
  criteria: MutableCriterion[];
  dirty: boolean;
  existed: boolean;
}

function readCriterionRefs(yamlText: string): Map<string, string> {
  const refs = new Map<string, string>();
  const doc = parseDocument(yamlText);
  const list = doc.get('criteria');
  if (!isSeq(list)) return refs;
  for (const item of list.items) {
    if (!isMap(item)) continue;
    const idPair = item.items.find((p) => isScalar(p.key) && p.key.value === 'id');
    if (!idPair || !isScalar(idPair.value) || typeof idPair.value.value !== 'string') continue;
    const id = idPair.value.value.trim();
    const commentText = [idPair.value.comment, item.commentBefore].filter(Boolean).join('\n');
    const match = REF_COMMENT.exec(commentText);
    if (match && match[1].trim() !== '') {
      refs.set(id, match[1].trim());
    }
  }
  return refs;
}

function nextCriterionNumber(story: MutableStory): number {
  let max = 0;
  for (const c of story.criteria) {
    const m = /-AC([1-9][0-9]{0,3})$/.exec(c.id);
    if (m) max = Math.max(max, Number.parseInt(m[1], 10));
  }
  return max + 1;
}

function storySourceRefSummary(criteria: readonly MutableCriterion[], fallback: string): string {
  const refs = criteria.map((c) => c.sourceRef).filter((r): r is string => r !== null && r !== '');
  if (refs.length === 0) return sanitizeSingleLine(fallback, 200) || 'import';
  if (refs.length === 1) return sanitizeSingleLine(refs[0], 200);
  return sanitizeSingleLine(`${refs[0]}..${refs[refs.length - 1]} (${refs.length})`, 200);
}

/** Serialises a story with keys in the exact order of `docs/criteria.md`. */
export function serializeStoryYaml(story: MutableStory): string {
  const doc = new Document();
  const root = new YAMLMap();
  root.add(new Pair('story', story.story));
  root.add(new Pair('title', story.title));
  if (story.ticket !== null) root.add(new Pair('ticket', story.ticket));
  if (story.url !== null) root.add(new Pair('url', story.url));
  if (story.source !== null) {
    const src = new YAMLMap();
    src.add(new Pair('kind', story.source.kind));
    src.add(new Pair('ref', story.source.ref));
    root.add(new Pair('source', src));
  }
  const seq = new YAMLSeq();
  for (const c of story.criteria) {
    const item = new YAMLMap();
    const idNode = doc.createNode(c.id);
    if (c.sourceRef !== null) {
      idNode.comment = ` source.ref: ${c.sourceRef}`;
    }
    item.add(new Pair('id', idNode));
    item.add(new Pair('status', c.status));
    if (c.verifiedBy === 'manual') item.add(new Pair('verifiedBy', c.verifiedBy));
    if (c.reason !== null) item.add(new Pair('reason', c.reason));
    item.add(new Pair('given', c.given));
    item.add(new Pair('when', c.when));
    item.add(new Pair('then', c.then));
    if (c.priority !== null) item.add(new Pair('priority', c.priority));
    seq.add(item);
  }
  root.add(new Pair('criteria', seq));
  doc.contents = root;
  return doc.toString({ lineWidth: 120 });
}

export interface FieldDiff {
  field: 'given' | 'when' | 'then' | 'priority';
  existing: string | null;
  incoming: string | null;
}

export interface ImportedItem {
  id: string;
  story: string;
  ref: string | null;
  changes?: FieldDiff[];
}

export interface SkippedItem {
  locator: string;
  ref: string | null;
  id?: string;
  story?: string;
  reason: string;
  differences?: FieldDiff[];
}

export interface CriteriaImportOptions {
  service: string;
  from?: string;
  sheet?: string;
  maps?: string[];
  storyColumn?: string;
  prefix?: string;
  testrail?: string;
  project?: string;
  suite?: string;
  section?: string;
  dryRun: boolean;
  env?: NodeJS.ProcessEnv;
}

function diffCriterion(
  existing: MutableCriterion,
  incoming: { given: string; when: string; then: string; priority: Priority | null },
): FieldDiff[] {
  const diffs: FieldDiff[] = [];
  if (existing.given.trim() !== incoming.given) {
    diffs.push({ field: 'given', existing: existing.given, incoming: incoming.given });
  }
  if (existing.when.trim() !== incoming.when) {
    diffs.push({ field: 'when', existing: existing.when, incoming: incoming.when });
  }
  if (existing.then.trim() !== incoming.then) {
    diffs.push({ field: 'then', existing: existing.then, incoming: incoming.then });
  }
  if (existing.priority !== incoming.priority) {
    diffs.push({ field: 'priority', existing: existing.priority, incoming: incoming.priority });
  }
  return diffs;
}

export async function criteriaImport(project: ProjectConfig, options: CriteriaImportOptions): Promise<Result> {
  const hasFrom = options.from !== undefined;
  const hasTestRail = options.testrail !== undefined;
  if (hasFrom === hasTestRail) {
    throw new UsageError(
      `Specify either --from <file.csv|file.xlsx> or --testrail <https://...> --project <id> (not both)`,
    );
  }
  if (hasFrom && (options.project !== undefined || options.suite !== undefined || options.section !== undefined)) {
    throw new UsageError('--project, --suite and --section apply only to --testrail');
  }
  if (
    hasTestRail &&
    (options.sheet !== undefined || (options.maps && options.maps.length > 0) || options.storyColumn !== undefined)
  ) {
    throw new UsageError('--sheet, --map and --story-column apply only to --from');
  }

  const defaultPrefix = normalizeStoryId(options.prefix ?? options.service);
  if (!defaultPrefix || !STORY_ID.test(defaultPrefix)) {
    throw new UsageError(
      `--prefix ${JSON.stringify(options.prefix ?? options.service)} cannot be normalised to a valid story id`,
    );
  }

  // Refuse to import over broken existing criteria files: fix them first.
  const serviceDir = join(project.servicesDir, options.service);
  const existingRead = readCriteria(serviceDir);
  if (existingRead.problems.length > 0) {
    return {
      command: 'criteria import',
      ok: false,
      exitCode: EXIT.failed,
      summary: `Refusing to import: ${existingRead.problems.length} problem${existingRead.problems.length === 1 ? '' : 's'} in existing ${options.service} criteria files`,
      data: { service: options.service, problems: existingRead.problems },
      next: [`${CLI} criteria check --service ${options.service}`],
      text: existingRead.problems,
    };
  }

  // Load rows from CSV, XLSX or TestRail.
  let sourceKind: 'csv' | 'xlsx' | 'testrail';
  let sourceMeta: Record<string, unknown>;
  let rows: ImportedRow[];

  if (hasFrom) {
    const filePath = options.from as string;
    if (!existsSync(filePath)) {
      throw new UsageError(`Import file does not exist: ${filePath}`);
    }
    const ext = extname(filePath).toLowerCase();
    const parsedMaps = (options.maps ?? []).map(parseMapFlag);
    const fileBase = basename(filePath);

    if (ext === '.csv') {
      if (options.sheet !== undefined) throw new UsageError('--sheet applies only to .xlsx files');
      sourceKind = 'csv';
      let table;
      try {
        table = parseCsv(readFileSync(filePath, 'utf8'));
      } catch (error) {
        throw new UsageError(`Could not parse CSV ${filePath}: ${(error as Error).message}`);
      }
      const cols = resolveColumns(table.headers, parsedMaps, options.storyColumn);
      rows = rowsFromTable(table.headers, table.rows, cols, fileBase);
      sourceMeta = { kind: 'csv', file: filePath, delimiter: table.delimiter };
    } else if (ext === '.xlsx') {
      sourceKind = 'xlsx';
      let sheet;
      try {
        sheet = readXlsx(readFileSync(filePath), { sheet: options.sheet });
      } catch (error) {
        if (error instanceof XlsxError) throw new UsageError(error.message);
        throw error;
      }
      const cols = resolveColumns(sheet.headers, parsedMaps, options.storyColumn);
      rows = rowsFromTable(sheet.headers, sheet.rows, cols, `${fileBase}:${sheet.sheetName}`);
      sourceMeta = { kind: 'xlsx', file: filePath, sheet: sheet.sheetName };
    } else if (ext === '.xls') {
      throw new UsageError('Legacy .xls files are not supported: export to CSV or XLSX first');
    } else {
      throw new UsageError(`Unsupported file type ${JSON.stringify(ext || fileBase)}: use .csv or .xlsx`);
    }
  } else {
    if (!options.project) {
      throw new UsageError('--testrail requires --project <id>');
    }
    sourceKind = 'testrail';
    try {
      rows = await fetchTestRailCases({
        url: options.testrail as string,
        project: options.project,
        suite: options.suite,
        section: options.section,
        env: options.env,
      });
    } catch (error) {
      if (error instanceof UsageError) throw error;
      if (error instanceof TestRailNotReadyError) {
        return {
          command: 'criteria import',
          ok: false,
          exitCode: EXIT.notReady,
          summary: error.message,
          data: { service: options.service, source: { kind: 'testrail' } },
          next: ['set TESTRAIL_USER and TESTRAIL_API_KEY and verify the TestRail URL and project id'],
        };
      }
      throw error;
    }
    sourceMeta = {
      kind: 'testrail',
      url: new URL(options.testrail as string).origin,
      project: options.project,
      ...(options.suite ? { suite: options.suite } : {}),
      ...(options.section ? { section: options.section } : {}),
    };
  }

  // Load existing stories into mutable structures, preserving per-criterion source.ref comments.
  const stories = new Map<string, MutableStory>();
  let totalCriteria = 0;
  for (const s of existingRead.stories) {
    const rawText = readFileSync(join(serviceDir, s.file), 'utf8');
    const refMap = readCriterionRefs(rawText);
    const criteria: MutableCriterion[] = s.criteria.map((c) => {
      const commentRef = refMap.get(c.id) ?? null;
      const fallbackStoryRef = commentRef === null && s.criteria.length === 1 && s.source?.ref ? s.source.ref : null;
      return { ...c, sourceRef: commentRef ?? fallbackStoryRef };
    });
    totalCriteria += criteria.length;
    stories.set(s.story, {
      story: s.story,
      title: s.title,
      ticket: s.ticket,
      url: s.url,
      source: s.source,
      criteria,
      dirty: false,
      existed: true,
    });
  }

  const created: ImportedItem[] = [];
  const updated: ImportedItem[] = [];
  const unchanged: ImportedItem[] = [];
  const skipped: SkippedItem[] = [];
  const seenBatchKeys = new Set<string>();

  for (const row of rows) {
    const rawWhen = sanitizeText(row.when);
    const rawThen = sanitizeText(row.then);
    const rawTitle = sanitizeText(row.title);
    const rawGiven = sanitizeText(row.given);
    const ref = row.ref ? sanitizeSingleLine(row.ref, 200) : null;

    if (!rawWhen && !rawThen) {
      skipped.push({ locator: row.locator, ref, reason: 'no when and no then' });
      continue;
    }
    const when = rawWhen || rawTitle;
    if (!when) {
      skipped.push({ locator: row.locator, ref, reason: 'missing when' });
      continue;
    }
    if (!rawThen) {
      skipped.push({ locator: row.locator, ref, reason: 'missing then' });
      continue;
    }
    const then = rawThen;
    const given = rawGiven || (rawWhen && rawTitle ? rawTitle : 'none');

    if (given.length > CRITERIA_LIMITS.textChars) {
      skipped.push({ locator: row.locator, ref, reason: `given exceeds ${CRITERIA_LIMITS.textChars} characters` });
      continue;
    }
    if (when.length > CRITERIA_LIMITS.textChars) {
      skipped.push({ locator: row.locator, ref, reason: `when exceeds ${CRITERIA_LIMITS.textChars} characters` });
      continue;
    }
    if (then.length > CRITERIA_LIMITS.textChars) {
      skipped.push({ locator: row.locator, ref, reason: `then exceeds ${CRITERIA_LIMITS.textChars} characters` });
      continue;
    }

    const fromStoryCol = row.story ? normalizeStoryId(row.story) : '';
    const fromTicket = row.ticket ? normalizeStoryId(row.ticket) : '';
    const storyId = fromStoryCol || fromTicket || defaultPrefix;
    const batchKey = ref ? `${storyId}::${ref}` : null;
    if (batchKey !== null) {
      if (seenBatchKeys.has(batchKey)) {
        skipped.push({ locator: row.locator, ref, story: storyId, reason: `duplicate source.ref ${ref} in import` });
        continue;
      }
      seenBatchKeys.add(batchKey);
    }

    const incoming = { given, when, then, priority: row.priority };

    // Match by source.ref within the target story first; if not found, check other stories to avoid duplicating an
    // accepted/retired criterion that moved sections.
    let matchedStory = stories.get(storyId);
    let matched = ref ? matchedStory?.criteria.find((c) => c.sourceRef === ref) : undefined;
    let matchedElsewhere: { story: MutableStory; criterion: MutableCriterion } | undefined;

    if (!matched && ref) {
      const elsewhereMatches: Array<{ story: MutableStory; criterion: MutableCriterion }> = [];
      for (const s of stories.values()) {
        if (s.story === storyId) continue;
        const found = s.criteria.find((c) => c.sourceRef === ref);
        if (found) elsewhereMatches.push({ story: s, criterion: found });
      }
      if (elsewhereMatches.length === 1) {
        matchedElsewhere = elsewhereMatches[0];
        matchedStory = matchedElsewhere.story;
        matched = matchedElsewhere.criterion;
      }
    }

    if (matched && matchedStory) {
      const diffs = diffCriterion(matched, incoming);
      if (diffs.length === 0 && !matchedElsewhere) {
        unchanged.push({ id: matched.id, story: matchedStory.story, ref });
        continue;
      }
      if (matched.status !== 'draft') {
        skipped.push({
          locator: row.locator,
          ref,
          id: matched.id,
          story: matchedStory.story,
          reason:
            `${matched.id} is ${matched.status} and cannot be edited by import` +
            (matchedElsewhere ? ` (lives in story ${matchedStory.story}, not ${storyId})` : ''),
          differences: diffs,
        });
        continue;
      }
      if (diffs.length === 0) {
        unchanged.push({ id: matched.id, story: matchedStory.story, ref });
        continue;
      }
      matched.given = incoming.given;
      matched.when = incoming.when;
      matched.then = incoming.then;
      matched.priority = incoming.priority;
      matchedStory.dirty = true;
      updated.push({ id: matched.id, story: matchedStory.story, ref, changes: diffs });
      continue;
    }

    // Create a new draft criterion in `storyId`.
    let targetStory = stories.get(storyId);
    if (!targetStory) {
      const storyTitle =
        sanitizeSingleLine(row.story, CRITERIA_LIMITS.titleChars) ||
        sanitizeSingleLine(row.title, CRITERIA_LIMITS.titleChars) ||
        storyId;
      const ticket = sanitizeSingleLine(row.ticket, 200) || null;
      targetStory = {
        story: storyId,
        title: storyTitle,
        ticket,
        url: null,
        source: { kind: sourceKind, ref: ref ?? storyId },
        criteria: [],
        dirty: true,
        existed: false,
      };
      stories.set(storyId, targetStory);
    }

    if (targetStory.criteria.length >= CRITERIA_LIMITS.perStory) {
      skipped.push({
        locator: row.locator,
        ref,
        story: storyId,
        reason: `story ${storyId} reached the limit of ${CRITERIA_LIMITS.perStory} criteria`,
      });
      continue;
    }
    if (totalCriteria >= CRITERIA_LIMITS.perService) {
      skipped.push({
        locator: row.locator,
        ref,
        story: storyId,
        reason: `service ${options.service} reached the limit of ${CRITERIA_LIMITS.perService} criteria`,
      });
      continue;
    }

    const nextNum = nextCriterionNumber(targetStory);
    if (nextNum > 9999) {
      skipped.push({
        locator: row.locator,
        ref,
        story: storyId,
        reason: `story ${storyId} exceeded maximum criterion number AC9999`,
      });
      continue;
    }

    const id = `${storyId}-AC${nextNum}`;
    targetStory.criteria.push({
      id,
      status: 'draft',
      verifiedBy: 'auto',
      reason: null,
      given: incoming.given,
      when: incoming.when,
      then: incoming.then,
      priority: incoming.priority,
      sourceRef: ref,
    });
    if (!targetStory.ticket && row.ticket) {
      targetStory.ticket = sanitizeSingleLine(row.ticket, 200) || null;
    }
    targetStory.source = {
      kind: targetStory.source?.kind ?? sourceKind,
      ref: storySourceRefSummary(targetStory.criteria, ref ?? storyId),
    };
    targetStory.dirty = true;
    totalCriteria++;
    created.push({ id, story: storyId, ref });
  }

  // Serialise and validate every dirty story with `parseStory` BEFORE touching the filesystem.
  const toWrite: Array<{
    story: string;
    absPath: string;
    relPath: string;
    content: string;
    action: 'created' | 'updated';
  }> = [];
  for (const story of [...stories.values()].sort((a, b) => a.story.localeCompare(b.story))) {
    if (!story.dirty || story.criteria.length === 0) continue;
    const relFromService = `${CRITERIA_DIR}/${story.story}.yaml`;
    const content = serializeStoryYaml(story);
    const verified = parseStory(content, relFromService);
    if (verified.problems.length > 0) {
      throw new Error(`Refusing to write invalid criteria file ${relFromService}: ${verified.problems.join('; ')}`);
    }
    const absPath = join(serviceDir, CRITERIA_DIR, `${story.story}.yaml`);
    toWrite.push({
      story: story.story,
      absPath,
      relPath: relative(project.root, absPath),
      content,
      action: story.existed ? 'updated' : 'created',
    });
  }

  if (!options.dryRun && toWrite.length > 0) {
    mkdirSync(join(serviceDir, CRITERIA_DIR), { recursive: true });
    for (const file of toWrite) {
      writeFileSync(file.absPath, file.content, 'utf8');
    }
  }

  const differences = skipped.filter((s) => s.differences && s.differences.length > 0);
  const text: string[] = [];
  for (const f of toWrite) {
    text.push(`${options.dryRun ? 'would write' : 'wrote'}  ${f.relPath} (${f.action})`);
  }
  for (const item of created) {
    text.push(`  created    ${item.id}${item.ref ? ` (ref ${item.ref})` : ''}`);
  }
  for (const item of updated) {
    const fields = item.changes?.map((d) => d.field).join(', ') ?? '';
    text.push(`  updated    ${item.id}${item.ref ? ` (ref ${item.ref})` : ''}${fields ? ` [${fields}]` : ''}`);
  }
  for (const item of unchanged) {
    text.push(`  unchanged  ${item.id}${item.ref ? ` (ref ${item.ref})` : ''}`);
  }
  for (const item of skipped) {
    text.push(`  skipped    ${item.id ?? item.locator}: ${item.reason}`);
    for (const d of item.differences ?? []) {
      text.push(
        `             ${d.field}: existing=${JSON.stringify(d.existing)} vs incoming=${JSON.stringify(d.incoming)}`,
      );
    }
  }

  const next = options.dryRun
    ? [
        `re-run without --dry-run to write ${toWrite.length} file${toWrite.length === 1 ? '' : 's'}`,
        `${CLI} criteria check --service ${options.service}`,
      ]
    : [
        `${CLI} criteria check --service ${options.service}`,
        `review and accept the draft criteria in a pull request, then run ${CLI} gate --service ${options.service}`,
      ];

  const verb = options.dryRun ? 'Dry run' : 'Imported';
  return {
    command: 'criteria import',
    ok: true,
    exitCode: EXIT.ok,
    summary:
      `${verb} (${options.service}): ${created.length} created, ${updated.length} updated, ` +
      `${unchanged.length} unchanged, ${skipped.length} skipped (${toWrite.length} file${toWrite.length === 1 ? '' : 's'})`,
    data: {
      service: options.service,
      source: sourceMeta,
      dryRun: options.dryRun,
      files: toWrite.map((f) => ({ file: f.relPath, story: f.story, action: f.action })),
      created,
      updated,
      unchanged,
      skipped,
      differences,
    },
    next,
    text,
  };
}
