/**
 * Acceptance criteria as the dashboard shows them (docs/criteria.md). Pure: no React, no fetch.
 *
 * The CLI judges and the server aggregates: a criterion's state is never computed here. This module only filters
 * what the server answered, derives the headline numbers from the server's own summaries, exports a CSV, validates a
 * criterion id a person typed, and (because "nothing may be called proven without evidence") double-checks that a state
 * the server reported is backed by the tests it lists. A disagreement is shown, never smoothed over.
 *
 * The id grammar, the states and the state rule are packages/schema/criteria.ts's own; nothing is forked here.
 */
import {
  CRITERION_ID,
  CRITERION_STATES,
  CRITERION_STATUSES,
  CRITERIA_LIMITS,
  expectedState,
  sameSummary,
  summarize,
  type CriterionStatus,
} from '@vgate/schema/criteria';
import type {
  CriteriaStory,
  Criterion,
  CriterionState,
  CriteriaSummary,
  CriterionTest,
  ServiceCriteria,
  StageCriteria,
} from '../api/types.ts';

export { CRITERION_ID, CRITERION_STATES, CRITERION_STATUSES };

/** Most manual criteria one manual bundle may name (the contract's maxItems and the schema's limit). */
export const MAX_MANUAL_CRITERIA = 200;

export const DEFAULT_BRANCH = 'main';

// ----------------------------------------------------------------------------------------------- headline numbers

export interface Headline {
  accepted: number;
  /** Proven automatically: accepted, automated, and a test carrying the id passed in that same gate run. */
  passed: number;
  failed: number;
  untested: number;
  manual: number;
  /** manual / accepted, or null when nothing is accepted: no criteria never reads as "0 % manual" or NaN. */
  manualShare: number | null;
}

const count = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** The headline from the server's own summary. With zero accepted criteria the share is null, never 0 or NaN. */
export function headline(summary: CriteriaSummary): Headline {
  const accepted = count(summary.accepted);
  const manual = count(summary.manual);
  return {
    accepted,
    passed: count(summary.passed),
    failed: count(summary.failed),
    untested: count(summary.untested),
    manual,
    manualShare: accepted > 0 ? Math.min(1, manual / accepted) : null,
  };
}

// ----------------------------------------------------------------------------------------------- consistency

/** A test proves a criterion only through its id in brackets in its title, matched whole (`[A-AC1]` is not `[A-AC10]`). */
export function carriesId(test: Pick<CriterionTest, 'title'>, id: string): boolean {
  return test.title.includes(`[${id}]`);
}

/**
 * Whether a criterion's state is the one its status, verification and listed tests imply (the shared rule), and every
 * listed test carries the criterion's own id. A test that does not carry it proves nothing, so a state resting on one
 * (a mismatched or mistyped id) is not backed.
 */
export function stateBacked(c: Pick<Criterion, 'id' | 'status' | 'verifiedBy' | 'state' | 'tests'>): boolean {
  return (
    c.tests.every((t) => carriesId(t, c.id)) &&
    c.state === expectedState(c.status, c.verifiedBy, c.tests.map(normalizeTest))
  );
}

function normalizeTest(t: Criterion['tests'][number]) {
  return { title: t.title, file: t.file ?? null, outcome: t.outcome };
}

/** A criterion the server calls proven (or failed) although its tests do not say so, or any other disagreement. */
export interface Inconsistency {
  service: string;
  id: string;
  reason: 'state' | 'summary';
}

/**
 * Where the answer contradicts itself: a criterion whose state its tests do not back, and a service whose summary is
 * not the count of its criteria's states. Each is shown as a warning; the page never presents such a number as proof.
 */
export function inconsistencies(services: readonly ServiceCriteria[]): Inconsistency[] {
  const out: Inconsistency[] = [];
  for (const service of services) {
    for (const story of service.stories)
      for (const c of story.criteria)
        if (!stateBacked(c)) out.push({ service: service.service, id: c.id, reason: 'state' });
    if (service.stories.length > 0 && !sameSummary(service.summary, summarize(service.stories.map(asStoryResult))))
      out.push({ service: service.service, id: '', reason: 'summary' });
  }
  return out;
}

/** The shared `summarize` reads only states and statuses; the answer's stories have all of that. */
function asStoryResult(story: CriteriaStory) {
  return {
    story: story.story,
    title: story.title,
    ticket: story.ticket ?? null,
    url: story.url ?? null,
    file: story.file ?? '',
    criteria: story.criteria.map((c) => ({
      id: c.id,
      status: c.status,
      verifiedBy: c.verifiedBy,
      reason: c.reason ?? null,
      given: c.given,
      when: c.when,
      then: c.then,
      priority: c.priority ?? null,
      state: c.state,
      tests: c.tests.map(normalizeTest),
    })),
  };
}

// ----------------------------------------------------------------------------------------------- filters

export interface CriteriaFilters {
  state?: CriterionState;
  status?: CriterionStatus;
  story?: string;
  /** Free text over a criterion's id, Given/When/Then, reason and its story's ticket and id. */
  q?: string;
}

export const FILTER_KEYS = ['state', 'status', 'story', 'q'] as const satisfies ReadonlyArray<keyof CriteriaFilters>;

const oneOf = <T extends string>(values: readonly T[], value: string | null): T | undefined =>
  value !== null && (values as readonly string[]).includes(value) ? (value as T) : undefined;

/** The filters in the URL: only known keys and valid values are read back, anything else is dropped. */
export function filtersFromSearch(params: URLSearchParams): CriteriaFilters {
  const filters: CriteriaFilters = {};
  const state = oneOf(CRITERION_STATES, params.get('state'));
  const status = oneOf(CRITERION_STATUSES, params.get('status'));
  const story = params.get('story')?.trim().slice(0, 200);
  const q = params.get('q')?.trim().slice(0, 200);
  if (state) filters.state = state;
  if (status) filters.status = status;
  if (story) filters.story = story;
  if (q) filters.q = q;
  return filters;
}

export function activeFilters(filters: CriteriaFilters): number {
  return FILTER_KEYS.filter((k) => !!filters[k]).length;
}

/** Case-insensitive substring match over the id, the three clauses, the reason and the story's ticket and id. */
export function matchesText(story: Pick<CriteriaStory, 'story' | 'ticket'>, c: Criterion, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [c.id, c.given, c.when, c.then, c.reason ?? '', story.ticket ?? '', story.story].some((field) =>
    field.toLowerCase().includes(needle),
  );
}

export function matchesFilters(story: CriteriaStory, c: Criterion, filters: CriteriaFilters): boolean {
  if (filters.state && c.state !== filters.state) return false;
  if (filters.status && c.status !== filters.status) return false;
  if (filters.story && story.story !== filters.story) return false;
  return filters.q ? matchesText(story, c, filters.q) : true;
}

/** The stories with only the criteria that pass the filters; a story with none left is dropped. */
export function filterStories(stories: readonly CriteriaStory[], filters: CriteriaFilters): CriteriaStory[] {
  const out: CriteriaStory[] = [];
  for (const story of stories) {
    const criteria = story.criteria.filter((c) => matchesFilters(story, c, filters));
    if (criteria.length > 0) out.push({ ...story, criteria });
  }
  return out;
}

/** Every story id across services, sorted, for the story filter. */
export function storyIds(services: readonly ServiceCriteria[]): string[] {
  return [...new Set(services.flatMap((s) => s.stories.map((st) => st.story)))].sort();
}

export function criterionCount(stories: readonly CriteriaStory[]): number {
  return stories.reduce((n, s) => n + s.criteria.length, 0);
}

// ----------------------------------------------------------------------------------------------- stage check

/**
 * What the evidence on screen says about a stage's `requireCriteria` rule, independent of the server's `met`. Empty
 * means the evidence shown does meet it. The server's answer wins when it says not met; when it says met and this
 * finds a gap, the page shows the gap instead of a green "met" (missing evidence never passes).
 */
export function stageGaps(stage: Pick<StageCriteria, 'stage' | 'services'>): string[] {
  const gaps: string[] = [];
  if (stage.services.length === 0) gaps.push(`${stage.stage}: no service evidence`);
  for (const svc of stage.services) {
    const at = `${svc.service}`;
    if (!svc.runId) {
      gaps.push(`${at}: no completed gate run on this build`);
      continue;
    }
    if (!svc.digest) gaps.push(`${at}: the gate run has no build digest`);
    if (svc.stories.length === 0) {
      gaps.push(`${at}: the gate run carries no criteria`);
      continue;
    }
    for (const story of svc.stories)
      for (const c of story.criteria) {
        if (c.status !== 'accepted') continue;
        if (!stateBacked(c)) gaps.push(`${at} ${c.id}: ${c.state} is not backed by its tests`);
        else if (c.state === 'manual') {
          if (!c.manualEvidence?.some((e) => e.approved)) gaps.push(`${at} ${c.id}: manual, no approved evidence`);
        } else if (c.state !== 'passed') gaps.push(`${at} ${c.id}: ${c.state}`);
      }
  }
  return gaps;
}

// ----------------------------------------------------------------------------------------------- criterion ids

/** A criterion id as the contract and the CLI write it: `<STORY>-AC<n>`. */
export function isCriterionId(value: string): boolean {
  return CRITERION_ID.test(value);
}

export interface ParsedIds {
  ids: string[];
  /** Entries that are not criterion ids, as typed. */
  invalid: string[];
  tooMany: boolean;
}

/** Ids typed or pasted, separated by spaces, commas, semicolons or lines: unique, validated, in the order given. */
export function parseCriterionIds(text: string): ParsedIds {
  const ids: string[] = [];
  const invalid: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const entry = raw.trim();
    if (!entry) continue;
    if (!isCriterionId(entry)) {
      if (!invalid.includes(entry)) invalid.push(entry);
    } else if (!ids.includes(entry)) ids.push(entry);
  }
  return { ids, invalid, tooMany: ids.length > MAX_MANUAL_CRITERIA };
}

/** The criteria a manual run may name: the accepted, manual ones of the project's criteria view, in id order. */
export function manualCriterionIds(services: readonly ServiceCriteria[]): string[] {
  const ids = new Set<string>();
  for (const svc of services)
    for (const story of svc.stories)
      for (const c of story.criteria) if (c.status === 'accepted' && c.verifiedBy === 'manual') ids.add(c.id);
  return [...ids].sort();
}

/** The manifest's `criteria`: the picked and typed ids together, unique; `undefined` (omitted) when there are none. */
export function manifestCriteria(picked: readonly string[], typed: readonly string[]): string[] | undefined {
  const all = [...new Set([...picked, ...typed])];
  return all.length > 0 ? all : undefined;
}

// ----------------------------------------------------------------------------------------------- CSV

/**
 * One CSV cell. A cell a spreadsheet would run as a formula (it starts with = + - @, a tab, a carriage return or a
 * line feed) gets a leading apostrophe, so a Given/When/Then or a test title can never execute when opened. Then
 * RFC 4180 quoting.
 */
export function csvCell(value: string | number | boolean | null | undefined): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvRow(cells: ReadonlyArray<string | number | boolean | null | undefined>): string {
  return cells.map(csvCell).join(',');
}

export interface CsvLabels {
  header: string[];
  yes: string;
  no: string;
}

/**
 * The criteria of some services as CSV (header first, CRLF line ends): one row per criterion with its state, its
 * Given/When/Then, its tests and, in the release view, its manual evidence. Always built from the full answer, never
 * from the filtered view, so an export cannot quietly leave a failing criterion out.
 */
export function criteriaCsv(
  rows: ReadonlyArray<{ stage?: string; service: ServiceCriteria }>,
  labels: CsvLabels,
): string {
  const lines = [csvRow(labels.header)];
  for (const { stage, service } of rows) {
    for (const story of service.stories)
      for (const c of story.criteria) {
        lines.push(
          csvRow([
            stage ?? '',
            service.service,
            story.story,
            story.ticket ?? '',
            c.id,
            c.status,
            c.verifiedBy,
            c.priority ?? '',
            c.state,
            c.given,
            c.when,
            c.then,
            c.tests.map((t) => `${t.title}: ${t.outcome}`).join(' | '),
            c.manualEvidence
              ?.map(
                (e) =>
                  `${e.uploadedBy}, ${e.approved ? labels.yes : labels.no}${e.approvedBy ? `, ${e.approvedBy}` : ''}`,
              )
              .join(' | ') ?? '',
            service.runId ?? '',
            service.commitSha ?? '',
            service.digest ?? '',
          ]),
        );
      }
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** The text of a file name for a download: ASCII letters, digits, dot, dash, underscore. */
export function safeFileName(...parts: string[]): string {
  return parts
    .map((p) => p.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, ''))
    .filter(Boolean)
    .join('-');
}

export const LIMITS = CRITERIA_LIMITS;
