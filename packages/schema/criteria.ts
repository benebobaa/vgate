/**
 * Acceptance criteria (docs/criteria.md): the id grammar and the evidence document `vgate.criteria/1` that the gate's
 * coverage step writes to reports/coverage/criteria.json and `vgate push` sends inside the signed gate bundle.
 *
 * Shared by the CLI (framework/criteria.ts, the coverage step, push), the server (which stores and aggregates it, and
 * never recomputes a state) and the dashboard. Part of the CLI runtime: no dependencies.
 */

export const CRITERIA_SCHEMA = 'vgate.criteria/1';

/** A story id: the criteria file's name and its `story:` (`CHECKOUT`, `SHOP-412`). */
export const STORY_ID = /^[A-Z][A-Z0-9]*(-[A-Z0-9]+)*$/;
/** A criterion id: `<story>-AC<n>`, n from 1 to 9999. Shares the guard's scenario-id grammar, so tests carry it in brackets. */
export const CRITERION_ID = /^[A-Z][A-Z0-9]*(-[A-Z0-9]+)*-AC[1-9][0-9]{0,3}$/;

export const CRITERION_STATUSES = ['draft', 'accepted', 'retired'] as const;
export type CriterionStatus = (typeof CRITERION_STATUSES)[number];
export const VERIFIED_BY = ['auto', 'manual'] as const;
export type VerifiedBy = (typeof VERIFIED_BY)[number];
export const PRIORITIES = ['high', 'medium', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const CRITERION_STATES = ['passed', 'failed', 'untested', 'manual', 'draft', 'retired'] as const;
export type CriterionState = (typeof CRITERION_STATES)[number];
export const TEST_OUTCOMES = ['passed', 'failed', 'skipped'] as const;
export type TestOutcome = (typeof TEST_OUTCOMES)[number];

export interface CriterionTest {
  title: string;
  /** The spec file, relative to the service's tests directory, when the JUnit report names it. */
  file: string | null;
  outcome: TestOutcome;
}

export interface CriterionResult {
  id: string;
  status: CriterionStatus;
  verifiedBy: VerifiedBy;
  reason: string | null;
  given: string;
  when: string;
  then: string;
  priority: Priority | null;
  state: CriterionState;
  tests: CriterionTest[];
}

export interface StoryResult {
  story: string;
  title: string;
  ticket: string | null;
  url: string | null;
  /** The criteria file, relative to the project root. */
  file: string;
  criteria: CriterionResult[];
}

export interface CriteriaSummary {
  /** Criteria with status `accepted` (passed + failed + untested + manual). */
  accepted: number;
  passed: number;
  failed: number;
  untested: number;
  manual: number;
  draft: number;
  retired: number;
}

export interface CriteriaDocument {
  schema: typeof CRITERIA_SCHEMA;
  service: string;
  /** The commit the gate ran on (full hex), or null outside git. */
  commit: string | null;
  /** When the gate run that produced it started (ISO): binds it to that run's JUnit reports. */
  startedAt: string;
  summary: CriteriaSummary;
  stories: StoryResult[];
  /** Ids carried by collected tests that no criteria file declares: each fails the coverage step. */
  unknown: Array<{ id: string; test: string }>;
}

/** What verdict.json records about its criteria.json: the binding `vgate push` and the server check. */
export interface CriteriaBinding {
  sha256: string;
  summary: CriteriaSummary;
}

export const CRITERIA_LIMITS = {
  textChars: 2000,
  titleChars: 300,
  perStory: 200,
  perService: 2000,
  testsPerCriterion: 500,
  unknown: 500,
} as const;

/** Counts per state, the one way every consumer derives a summary. */
export function summarize(stories: readonly StoryResult[]): CriteriaSummary {
  const s: CriteriaSummary = { accepted: 0, passed: 0, failed: 0, untested: 0, manual: 0, draft: 0, retired: 0 };
  for (const story of stories)
    for (const c of story.criteria) {
      s[c.state]++;
      if (c.status === 'accepted') s.accepted++;
    }
  return s;
}

export function sameSummary(a: CriteriaSummary, b: CriteriaSummary): boolean {
  return (Object.keys(a) as Array<keyof CriteriaSummary>).every((k) => a[k] === b[k]) && Object.keys(b).length === 7;
}

/** The state a criterion's status, verification and test outcomes imply (docs/criteria.md, States). */
export function expectedState(
  status: CriterionStatus,
  verifiedBy: VerifiedBy,
  tests: readonly CriterionTest[],
): CriterionState {
  if (status === 'draft') return 'draft';
  if (status === 'retired') return 'retired';
  if (verifiedBy === 'manual') return 'manual';
  const ran = tests.filter((t) => t.outcome !== 'skipped');
  if (ran.some((t) => t.outcome === 'failed')) return 'failed';
  return ran.length > 0 ? 'passed' : 'untested';
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/;

/**
 * The problems with a `vgate.criteria/1` document, in plain words; empty when valid. Checks shape, limits, the id
 * grammar, unique ids, that every state is the one its status and tests imply (a document may not call an untested
 * criterion passed), and that the summary is the count of the states. Never throws.
 */
export function validateCriteriaDocument(value: unknown): string[] {
  const problems: string[] = [];
  const add = (p: string) => problems.push(p);
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return ['the criteria document is not an object'];
  const d = value as Record<string, unknown>;
  const text = (v: unknown, max: number, nullable = false) =>
    (nullable && v === null) || (typeof v === 'string' && v.length <= max && !CONTROL.test(v));
  if (d.schema !== CRITERIA_SCHEMA) add(`schema must be ${CRITERIA_SCHEMA}`);
  if (typeof d.service !== 'string' || !SLUG.test(d.service)) add('service must be a service name');
  if (d.commit !== null && (typeof d.commit !== 'string' || !COMMIT.test(d.commit)))
    add('commit must be a full commit id or null');
  if (typeof d.startedAt !== 'string' || Number.isNaN(Date.parse(d.startedAt))) add('startedAt must be an ISO date');
  if (!Array.isArray(d.stories)) return [...problems, 'stories must be an array'];
  if (!Array.isArray(d.unknown) || d.unknown.length > CRITERIA_LIMITS.unknown)
    add(`unknown must be an array of at most ${CRITERIA_LIMITS.unknown}`);
  else
    d.unknown.forEach((u, i) => {
      const r = u as Record<string, unknown> | null;
      if (typeof r !== 'object' || r === null || typeof r.id !== 'string' || r.id.length > 100 || !text(r.test, 500))
        add(`unknown[${i}] must be { id, test }`);
    });

  const ids = new Set<string>();
  const stories = new Set<string>();
  let total = 0;
  d.stories.forEach((raw, si) => {
    const where = `stories[${si}]`;
    if (typeof raw !== 'object' || raw === null) return add(`${where} must be an object`);
    const s = raw as Record<string, unknown>;
    if (typeof s.story !== 'string' || !STORY_ID.test(s.story)) add(`${where}.story is not a story id`);
    else if (stories.has(s.story)) add(`${where}.story ${s.story} appears twice`);
    else stories.add(s.story);
    if (!text(s.title, CRITERIA_LIMITS.titleChars) || s.title === '') add(`${where}.title must be a short string`);
    if (!text(s.ticket, 200, true)) add(`${where}.ticket must be a short string or null`);
    if (s.url !== null && (typeof s.url !== 'string' || s.url.length > 2000 || !/^https?:\/\/[^\s]+$/.test(s.url)))
      add(`${where}.url must be an http(s) URL or null`);
    if (!text(s.file, 512) || s.file === '') add(`${where}.file must be a path`);
    if (!Array.isArray(s.criteria) || s.criteria.length === 0 || s.criteria.length > CRITERIA_LIMITS.perStory)
      return add(`${where}.criteria must list 1 to ${CRITERIA_LIMITS.perStory} criteria`);
    s.criteria.forEach((rawC, ci) => {
      total++;
      const at = `${where}.criteria[${ci}]`;
      if (typeof rawC !== 'object' || rawC === null) return add(`${at} must be an object`);
      const c = rawC as Record<string, unknown>;
      if (typeof c.id !== 'string' || !CRITERION_ID.test(c.id)) add(`${at}.id is not a criterion id`);
      else {
        if (ids.has(c.id)) add(`${at}.id ${c.id} appears twice`);
        ids.add(c.id);
        if (typeof s.story === 'string' && !c.id.startsWith(`${s.story}-AC`))
          add(`${at}.id ${c.id} does not belong to story ${s.story}`);
      }
      if (!CRITERION_STATUSES.includes(c.status as CriterionStatus)) add(`${at}.status is not valid`);
      if (!VERIFIED_BY.includes(c.verifiedBy as VerifiedBy)) add(`${at}.verifiedBy is not valid`);
      if (!text(c.reason, CRITERIA_LIMITS.textChars, true)) add(`${at}.reason must be a string or null`);
      if (c.verifiedBy === 'manual' && (typeof c.reason !== 'string' || c.reason.trim() === ''))
        add(`${at}.reason is required for a manual criterion`);
      for (const key of ['given', 'when', 'then'])
        if (!text(c[key], CRITERIA_LIMITS.textChars) || String(c[key]).trim() === '')
          add(`${at}.${key} must be a non-empty string of at most ${CRITERIA_LIMITS.textChars}`);
      if (c.priority !== null && !PRIORITIES.includes(c.priority as Priority)) add(`${at}.priority is not valid`);
      if (!CRITERION_STATES.includes(c.state as CriterionState)) add(`${at}.state is not valid`);
      if (!Array.isArray(c.tests) || c.tests.length > CRITERIA_LIMITS.testsPerCriterion)
        return add(`${at}.tests must be an array of at most ${CRITERIA_LIMITS.testsPerCriterion}`);
      let testsOk = true;
      c.tests.forEach((rawT, ti) => {
        const t = rawT as Record<string, unknown> | null;
        if (
          typeof t !== 'object' ||
          t === null ||
          !text(t.title, 500) ||
          t.title === '' ||
          !text(t.file, 512, true) ||
          !TEST_OUTCOMES.includes(t.outcome as TestOutcome)
        ) {
          testsOk = false;
          add(`${at}.tests[${ti}] must be { title, file, outcome }`);
        } else if (typeof c.id === 'string' && !String(t.title).includes(`[${c.id}]`)) {
          testsOk = false;
          add(`${at}.tests[${ti}] does not carry [${c.id}] in its title`);
        }
      });
      if (
        testsOk &&
        CRITERION_STATUSES.includes(c.status as CriterionStatus) &&
        VERIFIED_BY.includes(c.verifiedBy as VerifiedBy) &&
        c.state !== expectedState(c.status as CriterionStatus, c.verifiedBy as VerifiedBy, c.tests as CriterionTest[])
      )
        add(`${at}.state ${String(c.state)} is not what its status and tests imply`);
    });
  });
  if (total > CRITERIA_LIMITS.perService) add(`a service holds at most ${CRITERIA_LIMITS.perService} criteria`);

  const summary = d.summary as CriteriaSummary | undefined;
  if (typeof summary !== 'object' || summary === null) add('summary must be an object');
  else if (problems.length === 0 && !sameSummary(summary, summarize(d.stories as StoryResult[])))
    add('summary does not match the criteria states');
  return problems;
}
