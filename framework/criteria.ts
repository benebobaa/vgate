/**
 * Acceptance criteria (docs/criteria.md): `<service dir>/criteria/<STORY>.yaml`, one file per story, written by people
 * (or drafted by an agent or `vgate criteria import`), proven by tests that carry a criterion's id in brackets in their
 * title. This module reads and validates the files and computes each criterion's state from one run's test results.
 * The coverage step (framework/cli/coverage-report.ts) writes the result as `vgate.criteria/1`.
 *
 * Fail closed: a malformed file is a problem that fails the coverage step, never "no criteria"; a skipped or absent
 * test proves nothing; an id carried by a test that no file declares is a problem, so a typo cannot pass for proof.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  CRITERIA_LIMITS,
  CRITERION_ID,
  CRITERION_STATUSES,
  PRIORITIES,
  STORY_ID,
  VERIFIED_BY,
  expectedState,
  summarize,
  type CriteriaSummary,
  type CriterionResult,
  type CriterionStatus,
  type CriterionTest,
  type Priority,
  type StoryResult,
  type VerifiedBy,
} from '../packages/schema/criteria.ts';

export const CRITERIA_DIR = 'criteria';

export interface Criterion {
  id: string;
  status: CriterionStatus;
  verifiedBy: VerifiedBy;
  reason: string | null;
  given: string;
  when: string;
  then: string;
  priority: Priority | null;
  /** Where an importer took it from (a TestRail case id, a spreadsheet row key): matches re-imports to it. */
  source: string | null;
}

export interface Story {
  story: string;
  title: string;
  ticket: string | null;
  url: string | null;
  source: { kind: 'csv' | 'xlsx' | 'testrail'; ref: string } | null;
  /** Relative to the service directory: `criteria/CHECKOUT.yaml`. */
  file: string;
  criteria: Criterion[];
}

export interface CriteriaFiles {
  stories: Story[];
  /** Every problem, each naming its file: any problem fails the coverage step and `vgate criteria check`. */
  problems: string[];
}

const STORY_KEYS = new Set(['story', 'title', 'ticket', 'url', 'source', 'criteria']);
const CRITERION_KEYS = new Set(['id', 'status', 'verifiedBy', 'reason', 'given', 'when', 'then', 'priority', 'source']);
const SOURCE_KINDS = ['csv', 'xlsx', 'testrail'] as const;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/;

function str(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * One criteria file. Returns the story (or null when it cannot be read at all) and its problems; never throws.
 * `file` is relative to the service directory.
 */
export function parseStory(text: string, file: string): { story: Story | null; problems: string[] } {
  const problems: string[] = [];
  const add = (p: string) => problems.push(`${file}: ${p}`);
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    add(`not valid YAML (${(error as Error).message.split('\n')[0]})`);
    return { story: null, problems };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    add('expected a mapping with story, title and criteria');
    return { story: null, problems };
  }
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) if (!STORY_KEYS.has(key)) add(`unknown field ${key}`);

  const name = file.replace(/^.*\//, '').replace(/\.ya?ml$/, '');
  const story = str(r.story);
  if (!STORY_ID.test(name)) add(`a criteria file is named <STORY>.yaml with STORY like CHECKOUT or SHOP-412`);
  if (story !== name) add(`story must be ${name}, the file's name (got ${story ?? 'none'})`);
  const title = str(r.title);
  if (!title) add('title is required');
  else if (title.length > CRITERIA_LIMITS.titleChars || CONTROL.test(title))
    add(`title must be printable, at most ${CRITERIA_LIMITS.titleChars} characters`);
  const ticket = str(r.ticket) ?? null;
  if (ticket !== null && (ticket.length > 200 || CONTROL.test(ticket))) add('ticket must be a short printable string');
  const url = str(r.url) ?? null;
  if (url !== null && (url.length > 2000 || !/^https?:\/\/[^\s]+$/.test(url))) add('url must be an http(s) URL');
  let source: Story['source'] = null;
  if (r.source !== undefined) {
    const s = r.source as Record<string, unknown> | null;
    const kind = str(s?.kind);
    const ref = str(s?.ref);
    if (!s || typeof s !== 'object' || !kind || !(SOURCE_KINDS as readonly string[]).includes(kind) || !ref)
      add(`source must be { kind: ${SOURCE_KINDS.join(' | ')}, ref }`);
    else source = { kind: kind as (typeof SOURCE_KINDS)[number], ref };
  }

  const criteria: Criterion[] = [];
  if (!Array.isArray(r.criteria) || r.criteria.length === 0 || r.criteria.length > CRITERIA_LIMITS.perStory)
    add(`criteria must list 1 to ${CRITERIA_LIMITS.perStory} criteria`);
  else
    r.criteria.forEach((rawC, i) => {
      const at = `criteria[${i}]`;
      if (!rawC || typeof rawC !== 'object' || Array.isArray(rawC)) return add(`${at} must be a mapping`);
      const c = rawC as Record<string, unknown>;
      for (const key of Object.keys(c)) if (!CRITERION_KEYS.has(key)) add(`${at}: unknown field ${key}`);
      const id = str(c.id);
      const where = id ? `${at} (${id})` : at;
      if (!id || !CRITERION_ID.test(id)) return add(`${at}: id must be <STORY>-AC<n> (got ${id ?? 'none'})`);
      if (story && !id.startsWith(`${story}-AC`)) add(`${where}: id must start with ${story}-AC`);
      const status = str(c.status);
      if (!status || !(CRITERION_STATUSES as readonly string[]).includes(status))
        return add(`${where}: status must be one of ${CRITERION_STATUSES.join(', ')} (got ${status ?? 'none'})`);
      const verifiedBy = str(c.verifiedBy) ?? 'auto';
      if (!(VERIFIED_BY as readonly string[]).includes(verifiedBy))
        return add(`${where}: verifiedBy must be auto or manual (got ${verifiedBy})`);
      const reason = str(c.reason) ?? null;
      if (verifiedBy === 'manual' && !reason) add(`${where}: verifiedBy: manual needs a reason`);
      const texts: Record<'given' | 'when' | 'then', string> = { given: '', when: '', then: '' };
      for (const key of ['given', 'when', 'then'] as const) {
        const v = str(c[key]);
        if (!v) add(`${where}: ${key} is required`);
        else if (v.length > CRITERIA_LIMITS.textChars || CONTROL.test(v))
          add(`${where}: ${key} must be printable, at most ${CRITERIA_LIMITS.textChars} characters`);
        else texts[key] = v;
      }
      if (reason !== null && (reason.length > CRITERIA_LIMITS.textChars || CONTROL.test(reason)))
        add(`${where}: reason must be printable, at most ${CRITERIA_LIMITS.textChars} characters`);
      const priority = str(c.priority) ?? null;
      if (priority !== null && !(PRIORITIES as readonly string[]).includes(priority))
        add(`${where}: priority must be one of ${PRIORITIES.join(', ')}`);
      const ref = str(c.source) ?? null;
      if (ref !== null && (ref.length > 200 || CONTROL.test(ref) || /[\r\n]/.test(ref)))
        add(`${where}: source must be a short single-line reference`);
      criteria.push({
        id,
        status: status as CriterionStatus,
        verifiedBy: verifiedBy as VerifiedBy,
        reason,
        ...texts,
        priority: priority as Priority | null,
        source: ref,
      });
    });

  const seen = new Set<string>();
  for (const c of criteria) {
    if (seen.has(c.id)) add(`${c.id} appears twice`);
    seen.add(c.id);
  }
  return {
    story: { story: story ?? name, title: title ?? '', ticket, url, source, file, criteria },
    problems,
  };
}

/** Every criteria file of a service directory, by story id, with every problem (ids unique across the service). */
export function readCriteria(serviceDir: string): CriteriaFiles {
  const dir = join(serviceDir, CRITERIA_DIR);
  if (!existsSync(dir)) return { stories: [], problems: [] };
  const stories: Story[] = [];
  const problems: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const file = `${CRITERIA_DIR}/${name}`;
    if (name.startsWith('.')) continue;
    if (!/\.ya?ml$/.test(name)) {
      problems.push(`${file}: only <STORY>.yaml files belong in ${CRITERIA_DIR}/`);
      continue;
    }
    const parsed = parseStory(readFileSync(join(dir, name), 'utf8'), file);
    problems.push(...parsed.problems);
    if (parsed.story) stories.push(parsed.story);
  }
  const owner = new Map<string, string>();
  const storyFiles = new Map<string, string>();
  let total = 0;
  for (const s of stories) {
    const other = storyFiles.get(s.story);
    if (other) problems.push(`${s.file}: story ${s.story} is also ${other}`);
    storyFiles.set(s.story, s.file);
    for (const c of s.criteria) {
      total++;
      const first = owner.get(c.id);
      if (first && first !== s.file) problems.push(`${s.file}: ${c.id} is also declared in ${first}`);
      if (!first) owner.set(c.id, s.file);
    }
  }
  if (total > CRITERIA_LIMITS.perService)
    problems.push(`${CRITERIA_DIR}/: a service holds at most ${CRITERIA_LIMITS.perService} criteria (has ${total})`);
  stories.sort((a, b) => a.story.localeCompare(b.story));
  return { stories, problems };
}

/** A test of the run: its title, its spec file (relative to the tests directory, or null) and its final result. */
export interface RunTest {
  title: string;
  file: string | null;
  outcome: CriterionTest['outcome'];
}

const TAG = /\[([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-AC[1-9][0-9]{0,3})\]/g;

/** The criterion ids a test title carries, each in brackets, whole id only (`[CHECKOUT-AC1]` never proves AC10). */
export function criterionTags(title: string): string[] {
  return [...new Set([...title.matchAll(TAG)].map((m) => m[1]))];
}

export interface CriteriaJudgement {
  stories: StoryResult[];
  summary: CriteriaSummary;
  unknown: Array<{ id: string; test: string }>;
  /** Plain-words reasons the coverage step fails: untested and failed criteria, unknown ids. */
  failures: string[];
}

/**
 * Each criterion's state from one run's tests (docs/criteria.md, States). `fileBase` prefixes each story's file so the
 * document names it relative to the project root. Pure: the caller reads the run's JUnit reports and nothing older.
 */
export function judgeCriteria(
  stories: readonly Story[],
  tests: readonly RunTest[],
  fileBase: string,
): CriteriaJudgement {
  const byId = new Map<string, CriterionTest[]>();
  const declared = new Set(stories.flatMap((s) => s.criteria.map((c) => c.id)));
  const unknown: Array<{ id: string; test: string }> = [];
  for (const t of tests)
    for (const id of criterionTags(t.title)) {
      if (!declared.has(id)) {
        if (unknown.length < CRITERIA_LIMITS.unknown && !unknown.some((u) => u.id === id))
          unknown.push({ id, test: t.title });
        continue;
      }
      const list = byId.get(id) ?? [];
      if (list.length < CRITERIA_LIMITS.testsPerCriterion)
        list.push({ title: t.title, file: t.file, outcome: t.outcome });
      byId.set(id, list);
    }
  const results: StoryResult[] = stories.map((s) => ({
    story: s.story,
    title: s.title,
    ticket: s.ticket,
    url: s.url,
    file: fileBase ? `${fileBase.replace(/\/$/, '')}/${s.file}` : s.file,
    criteria: s.criteria.map((c): CriterionResult => {
      const ctests = byId.get(c.id) ?? [];
      const { source: _source, ...rest } = c;
      return { ...rest, state: expectedState(c.status, c.verifiedBy, ctests), tests: ctests };
    }),
  }));
  const failures: string[] = [];
  for (const s of results)
    for (const c of s.criteria) {
      if (c.state === 'untested') failures.push(`criterion ${c.id} has no passing test`);
      if (c.state === 'failed') failures.push(`criterion ${c.id} has a failing test`);
    }
  for (const u of unknown) failures.push(`test "${u.test}" carries [${u.id}], which no criteria file declares`);
  return { stories: results, summary: summarize(results), unknown, failures };
}
