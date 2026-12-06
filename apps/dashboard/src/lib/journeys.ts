/**
 * Cross-service journeys as the dashboard shows them (docs/journeys.md). Pure: no React, no fetch.
 *
 * The CLI judges a journey and the server picks the run that counts for a release; neither is recomputed here. This
 * module checks that what the server answered is backed by what it lists, so the page never calls a journey passed,
 * or a stage met, over evidence that says otherwise:
 *
 * - a run that is partial (a member without a digest on a shared environment, or steps left out);
 * - a wiring edge whose contract is breaking or unknown, or that carried 0 bytes (UNEXERCISED);
 * - a run whose own blocks contradict each other (a sealed run that skipped tests, a verdict word that says failed);
 * - for a release: a run of another commit, a member on another digest, a sealed run that never met the stage's
 *   environment, a required journey the answer does not list, or one with no run that counts.
 *
 * A disagreement is shown, never smoothed over. The name grammar, the contract states and `isPartial` are
 * packages/schema/journey.ts's own; nothing is forked here.
 */
import { CONTRACT_STATES, JOURNEY_NAME, isPartial, validateJourneyBlock } from '@vgate/schema/journey';
import type { JourneyEdge, JourneyMember, JourneyRun, Outcome, StageJourney, StageJourneys } from '../api/types.ts';
import { csvRow } from './criteria.ts';
import { OUTCOME_ORDER, verdictTone } from './outcome.ts';

export { CONTRACT_STATES, JOURNEY_NAME };

export const DEFAULT_BRANCH = 'main';

/** The contract's most journeys a stage may require (Stage.requireJourneys maxItems). */
export const MAX_REQUIRED_JOURNEYS = 50;

// ----------------------------------------------------------------------------------------------- edges

/** What is wrong with one wiring edge. An edge with none is compatible and carried traffic. */
export type EdgeIssue = 'breaking' | 'unknown' | 'unexercised';

/**
 * The issues of an edge. A contract state this build does not know reads as unknown. `bytes` 0 is UNEXERCISED; so is
 * a sealed run with no counter at all (a sealed run measures every edge). On a shared environment the edge carries no
 * counter (`bytes` is null): that is "not measured", not a problem of the edge.
 */
export function edgeIssues(edge: Pick<JourneyEdge, 'contract' | 'bytes'>, sealed: boolean): EdgeIssue[] {
  const issues: EdgeIssue[] = [];
  if (edge.contract === 'breaking') issues.push('breaking');
  else if (edge.contract !== 'compatible') issues.push('unknown');
  if (edge.bytes === 0 || (sealed && edge.bytes === null)) issues.push('unexercised');
  return issues;
}

/** The one issue an edge is drawn with when it has several: the contract before the traffic. */
export function mainIssue(issues: readonly EdgeIssue[]): EdgeIssue | null {
  return issues.includes('breaking') ? 'breaking' : issues.includes('unknown') ? 'unknown' : (issues[0] ?? null);
}

// ----------------------------------------------------------------------------------------------- one run

/** Something in a run's own evidence that keeps it from being shown as passed. */
export type RunProblem =
  | { kind: 'verdict'; verdict: string; outcome: string }
  | { kind: 'partial' }
  /** `external`: a member from outside the project pinned by digest on a sealed run; else a shared environment's. */
  | { kind: 'memberDigest'; member: string; external: boolean }
  | { kind: 'edge'; from: string; to: string; dependency: string; issue: EdgeIssue }
  | { kind: 'invalid'; problems: string[] };

/** The run as the shared `journey` block of a verdict, to be checked with the shared rules. */
function blockOf(run: JourneyRun) {
  return {
    name: run.journey,
    env: run.env,
    sealed: run.sealed,
    members: run.members.map((m) => ({ name: m.name, service: m.service, image: m.image, digest: m.digest })),
    edges: run.edges.map((e) => ({
      from: e.from,
      dependency: e.dependency,
      to: e.to,
      contract: e.contract,
      bytes: e.bytes,
    })),
    notRun: run.notRun,
  };
}

/** How a run's outcome is read: one this build does not know (a newer server) needs a person. */
export function normalizeOutcome(outcome: string): Outcome {
  return (OUTCOME_ORDER as readonly string[]).includes(outcome) ? (outcome as Outcome) : 'attention';
}

/**
 * Everything in the run's own evidence that says it is not a clean pass, independent of its verdict: partial, an edge
 * that is breaking, unknown or UNEXERCISED, a verdict word that disagrees with the outcome, and any contradiction the
 * shared journey rules find in the blocks (a sealed run that skipped tests, an edge naming a member the run lacks).
 */
export function runProblems(run: JourneyRun): RunProblem[] {
  const out: RunProblem[] = [];
  if (verdictTone(run.verdict) !== run.outcome)
    out.push({ kind: 'verdict', verdict: run.verdict, outcome: run.outcome });
  if (run.partial || isPartial(blockOf(run))) out.push({ kind: 'partial' });
  // A shared environment names a digest for every member; a sealed run builds its own services, but a member from
  // outside (no service) is still pinned by digest, and the page shows a missing one as "No digest".
  for (const m of run.members)
    if (m.digest === null && (!run.sealed || m.service === null))
      out.push({ kind: 'memberDigest', member: m.name, external: run.sealed });
  for (const e of run.edges)
    for (const issue of edgeIssues(e, run.sealed))
      out.push({ kind: 'edge', from: e.from, to: e.to, dependency: e.dependency, issue });
  const invalid = validateJourneyBlock(blockOf(run));
  if (invalid.length > 0) out.push({ kind: 'invalid', problems: invalid });
  return out;
}

export type JourneyStatus = 'passed' | 'unconfirmed' | Exclude<Outcome, 'passed'>;

export const JOURNEY_STATUSES: readonly JourneyStatus[] = ['passed', 'unconfirmed', 'failed', 'attention', 'neutral'];

/**
 * What a journey run may be called. `passed` only when the verdict passed and nothing in the run's evidence says
 * otherwise; a verdict of passed over a partial run, a breaking edge or traffic that never crossed an edge is
 * `unconfirmed`, never passed.
 */
export function journeyStatus(run: JourneyRun): { status: JourneyStatus; problems: RunProblem[] } {
  const problems = runProblems(run);
  const outcome = normalizeOutcome(run.outcome);
  if (outcome !== 'passed') return { status: outcome, problems };
  return { status: problems.length > 0 ? 'unconfirmed' : 'passed', problems };
}

// ----------------------------------------------------------------------------------------------- headline

export interface Headline {
  total: number;
  /** Passed, with nothing in the evidence against it. */
  passed: number;
  /** The verdict says passed, the evidence does not back it. */
  unconfirmed: number;
  failed: number;
  /** Needs a person, or not judged. */
  other: number;
}

export function headline(runs: readonly JourneyRun[]): Headline {
  const h: Headline = { total: runs.length, passed: 0, unconfirmed: 0, failed: 0, other: 0 };
  for (const run of runs) {
    const { status } = journeyStatus(run);
    if (status === 'passed') h.passed++;
    else if (status === 'unconfirmed') h.unconfirmed++;
    else if (status === 'failed') h.failed++;
    else h.other++;
  }
  return h;
}

/** Warnings for an answer that contradicts itself: a journey listed twice. */
export function duplicates(runs: readonly JourneyRun[]): string[] {
  const seen = new Set<string>();
  const out = new Set<string>();
  for (const run of runs) (seen.has(run.journey) ? out : seen).add(run.journey);
  return [...out];
}

// ----------------------------------------------------------------------------------------------- filter

/** The runs of the journey asked for, or all of them. */
export function filterRuns(runs: readonly JourneyRun[], journey: string): JourneyRun[] {
  return journey ? runs.filter((r) => r.journey === journey) : [...runs];
}

/** A journey name read from the address: only a valid one is used, anything else is dropped. */
export function journeyFromSearch(value: string | null): string {
  const v = value?.trim() ?? '';
  return JOURNEY_NAME.test(v) ? v : '';
}

// ----------------------------------------------------------------------------------------------- a release's stage

/** What the release is, for the checks that need it: the commit and the digest of each of its builds. */
export interface ReleaseContext {
  commitSha: string;
  builds: ReadonlyArray<{ service: string; digest: string }>;
}

/** One thing the evidence on screen lacks for a stage's `requireJourneys` rule. Worded by the page. */
export type StageGap =
  | { kind: 'absent'; journey: string }
  | { kind: 'noRun'; journey: string }
  | { kind: 'outcome'; journey: string; outcome: Outcome }
  | { kind: 'problem'; journey: string; problem: RunProblem }
  | { kind: 'sealed'; journey: string }
  | { kind: 'commit'; journey: string }
  | { kind: 'digest'; journey: string; member: string; service: string }
  | { kind: 'flag'; journey: string; required: boolean }
  | { kind: 'runOf'; journey: string; of: string }
  | { kind: 'duplicate'; journey: string }
  /** The server says met, yet gives a reason (`journey` is empty for the stage's own). */
  | { kind: 'reason'; journey: string; reason: string };

/** The gaps of one run listed for a journey of a stage (its own evidence, and against the release when known). */
function runGaps(entry: StageJourney, run: JourneyRun, release?: ReleaseContext): StageGap[] {
  const journey = entry.journey;
  const gaps: StageGap[] = [];
  if (run.journey !== journey) gaps.push({ kind: 'runOf', journey, of: run.journey });
  const outcome = normalizeOutcome(run.outcome);
  if (outcome !== 'passed') gaps.push({ kind: 'outcome', journey, outcome });
  for (const problem of runProblems(run)) gaps.push({ kind: 'problem', journey, problem });
  // A stage's journey runs against that stage's own environment; a sealed run never met it.
  if (run.sealed) gaps.push({ kind: 'sealed', journey });
  if (release) {
    if (run.commitSha !== release.commitSha) gaps.push({ kind: 'commit', journey });
    for (const m of run.members) {
      const build = m.service === null ? undefined : release.builds.find((b) => b.service === m.service);
      if (build && m.digest !== null && m.digest !== build.digest)
        gaps.push({ kind: 'digest', journey, member: m.name, service: build.service });
      // A digest-less member is already a problem (memberDigest); a sealed run's local builds are `sealed`.
    }
  }
  return gaps;
}

type StageEvidence = Pick<StageJourneys, 'required' | 'journeys'> & Partial<Pick<StageJourneys, 'met' | 'reasons'>>;

/**
 * The gaps of one journey's entry, for the run it lists: its own evidence (`runGaps`), an entry whose `required` flag
 * contradicts the stage's list, and a journey listed more than once. An entry with no run has none (the page says that
 * no run counts). Applies to every entry, required or not, whether or not the stage is met.
 */
export function entryGaps(entry: StageJourney, stage: StageEvidence, release?: ReleaseContext): StageGap[] {
  if (!entry.run) return [];
  const gaps = runGaps(entry, entry.run, release);
  const isRequired = stage.required.includes(entry.journey);
  if (entry.required !== isRequired) gaps.push({ kind: 'flag', journey: entry.journey, required: isRequired });
  if (stage.journeys.filter((j) => j.journey === entry.journey).length > 1)
    gaps.push({ kind: 'duplicate', journey: entry.journey });
  return gaps;
}

/**
 * What a journey may be called on a release's page: its run's status, and never `passed` while the entry has a gap
 * (a clean run of another commit or digest, a sealed one, one listed for another journey, a contradicted flag).
 */
export function entryStatus(
  entry: StageJourney,
  stage: StageEvidence,
  release?: ReleaseContext,
): { status: JourneyStatus; gaps: StageGap[] } | null {
  if (!entry.run) return null;
  const gaps = entryGaps(entry, stage, release);
  const { status } = journeyStatus(entry.run);
  return { status: status === 'passed' && gaps.length > 0 ? 'unconfirmed' : status, gaps };
}

/**
 * What the evidence on screen says about a stage's `requireJourneys` rule, independent of the server's `met`. Empty
 * means the evidence shown does meet it. The server's answer wins when it says not met; when it says met and this
 * finds a gap, the page shows the gap instead of a green "met" (missing evidence never passes). With `release`, a run
 * of another commit or on another digest than the release's own is a gap too. Every entry listed for a required
 * journey is checked, not the first; a met stage that still lists a reason is a gap.
 */
export function stageGaps(stage: StageEvidence, release?: ReleaseContext): StageGap[] {
  const gaps: StageGap[] = [];
  for (const entry of stage.journeys) {
    const isRequired = stage.required.includes(entry.journey);
    if (entry.required !== isRequired) gaps.push({ kind: 'flag', journey: entry.journey, required: isRequired });
  }
  for (const name of stage.required) {
    const entries = stage.journeys.filter((j) => j.journey === name);
    if (entries.length === 0) {
      gaps.push({ kind: 'absent', journey: name });
      continue;
    }
    if (entries.length > 1) gaps.push({ kind: 'duplicate', journey: name });
    for (const entry of entries) {
      if (!entry.run) gaps.push({ kind: 'noRun', journey: name });
      else gaps.push(...runGaps(entry, entry.run, release));
      if (stage.met === true) for (const reason of entry.reasons) gaps.push({ kind: 'reason', journey: name, reason });
    }
  }
  if (stage.met === true) for (const reason of stage.reasons ?? []) gaps.push({ kind: 'reason', journey: '', reason });
  return gaps;
}

export type StageState = 'met' | 'unconfirmed' | 'blocked' | 'waiting';

/**
 * Where a stage stands: the server's answer, held back when the evidence on screen disagrees. `met` only when the
 * server says met and the evidence has no gap. Not met is `blocked` when a required journey's counting run failed
 * (a failed journey blocks), otherwise `waiting` (missing evidence keeps the stage waiting).
 */
export function stageState(
  stage: StageEvidence & Pick<StageJourneys, 'met'>,
  release?: ReleaseContext,
): { state: StageState; gaps: StageGap[] } {
  if (stage.met) {
    const gaps = stageGaps(stage, release);
    return { state: gaps.length === 0 ? 'met' : 'unconfirmed', gaps };
  }
  const blocked = stage.journeys.some(
    (j) => stage.required.includes(j.journey) && j.run && normalizeOutcome(j.run.outcome) === 'failed',
  );
  return { state: blocked ? 'blocked' : 'waiting', gaps: [] };
}

/** The entries of a stage in the order the page lists them: required first, then the rest, each by name. */
export function orderedEntries(stage: Pick<StageJourneys, 'journeys'>): StageJourney[] {
  return [...stage.journeys].sort((a, b) =>
    a.required === b.required ? a.journey.localeCompare(b.journey) : a.required ? -1 : 1,
  );
}

/** The required journeys the answer does not list at all: each is still shown, as absent. */
export function absentRequired(stage: Pick<StageJourneys, 'required' | 'journeys'>): string[] {
  return stage.required.filter((name) => !stage.journeys.some((j) => j.journey === name));
}

// ----------------------------------------------------------------------------------------------- the wiring graph

export const NODE = { width: 150, height: 40, gapX: 90, gapY: 28, pad: 14, lane: 12, loop: 36 } as const;

export interface GraphNode {
  name: string;
  level: number;
  x: number;
  y: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  dependency: string;
  issues: EdgeIssue[];
  /** The SVG path from the consumer to the provider. */
  path: string;
  /** Where the edge's marker sits. */
  mid: { x: number; y: number };
}

export interface Graph {
  width: number;
  height: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/**
 * The wiring as a layered picture, consumers on the left and the services they call to the right. A member's column
 * is the longest chain of calls that reaches it; a call that goes back (a cycle) is drawn as a loop under the nodes.
 * Edges that name a member the run does not list are left out of the picture (the page says so in words).
 */
export function layoutGraph(
  members: ReadonlyArray<Pick<JourneyMember, 'name'>>,
  edges: readonly JourneyEdge[],
  sealed: boolean,
): Graph {
  const names = members.map((m) => m.name);
  const known = edges.filter((e) => names.includes(e.from) && names.includes(e.to));
  const level = new Map<string, number>(names.map((n) => [n, 0]));
  // Longest path by relaxation; a cycle stops growing after as many rounds as there are members.
  for (let round = 0; round < names.length; round++) {
    let changed = false;
    for (const e of known) {
      if (e.from === e.to) continue;
      const next = (level.get(e.from) ?? 0) + 1;
      if (next > (level.get(e.to) ?? 0) && next < names.length) {
        level.set(e.to, next);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const columns = new Map<number, string[]>();
  for (const n of names) {
    const l = level.get(n) ?? 0;
    columns.set(l, [...(columns.get(l) ?? []), n]);
  }
  const nodes: GraphNode[] = [];
  const at = new Map<string, GraphNode>();
  [...columns.keys()]
    .sort((a, b) => a - b)
    .forEach((l, col) => {
      (columns.get(l) ?? []).forEach((name, row) => {
        const node = {
          name,
          level: col,
          x: NODE.pad + col * (NODE.width + NODE.gapX),
          y: NODE.pad + row * (NODE.height + NODE.gapY),
        };
        nodes.push(node);
        at.set(name, node);
      });
    });
  const pairCount = new Map<string, number>();
  let loops = 0;
  const drawn: GraphEdge[] = known.map((e) => {
    const from = at.get(e.from) as GraphNode;
    const to = at.get(e.to) as GraphNode;
    const pair = `${e.from}\u0000${e.to}`;
    const lane = pairCount.get(pair) ?? 0;
    pairCount.set(pair, lane + 1);
    const shift = lane * NODE.lane;
    const issues = edgeIssues(e, sealed);
    if (to.level > from.level) {
      const x1 = from.x + NODE.width;
      const y1 = from.y + NODE.height / 2 + shift;
      const x2 = to.x;
      const y2 = to.y + NODE.height / 2 + shift;
      const dx = (x2 - x1) / 2;
      return {
        from: e.from,
        to: e.to,
        dependency: e.dependency,
        issues,
        path: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
        mid: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 },
      };
    }
    // Same column or a call that goes back: out of the bottom of the consumer, round to the bottom of the provider.
    loops++;
    const depth = NODE.loop + shift;
    const x1 = from.x + NODE.width / 2 + shift;
    const y1 = from.y + NODE.height;
    const x2 = to.x + NODE.width / 2 + shift;
    const y2 = to.y + NODE.height;
    const low = Math.max(y1, y2) + depth;
    return {
      from: e.from,
      to: e.to,
      dependency: e.dependency,
      issues,
      path: `M ${x1} ${y1} C ${x1} ${low}, ${x2} ${low}, ${x2} ${y2}`,
      mid: { x: (x1 + x2) / 2, y: low * 0.75 + Math.max(y1, y2) * 0.25 },
    };
  });
  const cols = columns.size;
  const rows = Math.max(1, ...[...columns.values()].map((c) => c.length));
  return {
    width: NODE.pad * 2 + cols * NODE.width + Math.max(0, cols - 1) * NODE.gapX,
    height: NODE.pad * 2 + rows * NODE.height + Math.max(0, rows - 1) * NODE.gapY + (loops > 0 ? NODE.loop + 8 : 0),
    nodes,
    edges: drawn,
  };
}

// ----------------------------------------------------------------------------------------------- required journeys

export type JourneyListProblem = 'invalid' | 'duplicate' | 'tooMany';

export interface JourneyListChecks {
  /** The names that are not journey names, as typed. */
  invalid: string[];
  duplicates: string[];
  tooMany: boolean;
  ok: boolean;
}

/** The contract's rules for `requireJourneys`: journey names, unique, at most 50. */
export function journeyListChecks(names: readonly string[]): JourneyListChecks {
  const invalid = names.filter((n) => !JOURNEY_NAME.test(n));
  const dup = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
  const tooMany = names.length > MAX_REQUIRED_JOURNEYS;
  return { invalid, duplicates: dup, tooMany, ok: invalid.length === 0 && dup.length === 0 && !tooMany };
}

export interface ParsedNames {
  /** Valid names that are new to the list, in the order typed, once each. */
  names: string[];
  /** Entries that are not journey names, as typed. */
  invalid: string[];
  /** Valid entries the list already has. */
  already: string[];
}

/** Names typed or pasted, separated by spaces, commas, semicolons or lines, checked against the list so far. */
export function parseJourneyNames(text: string, current: readonly string[]): ParsedNames {
  const names: string[] = [];
  const invalid: string[] = [];
  const already: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const entry = raw.trim();
    if (!entry) continue;
    if (!JOURNEY_NAME.test(entry)) {
      if (!invalid.includes(entry)) invalid.push(entry);
    } else if (current.includes(entry)) {
      if (!already.includes(entry)) already.push(entry);
    } else if (!names.includes(entry)) names.push(entry);
  }
  return { names, invalid, already };
}

/** The journeys offered as suggestions: those the project has (or other stages require) that this stage does not. */
export function suggestions(known: readonly string[], chosen: readonly string[]): string[] {
  return [...new Set(known)].filter((n) => !chosen.includes(n) && JOURNEY_NAME.test(n)).sort();
}

// ----------------------------------------------------------------------------------------------- CSV

export interface CsvLabels {
  header: string[];
}

/** An edge as one cell: who calls whom through which dependency, the contract, the traffic and the flags. */
export function edgeCell(edge: JourneyEdge, sealed: boolean): string {
  const issues = edgeIssues(edge, sealed);
  const bytes = edge.bytes === null ? 'bytes n/a' : `${edge.bytes} bytes`;
  return `${edge.from}->${edge.to} via ${edge.dependency}: ${edge.contract}, ${bytes}${
    issues.includes('unexercised') ? ', UNEXERCISED' : ''
  }`;
}

/** A member as one cell: its name, the service it is or `external`, and its digest or `no-digest`. */
export function memberCell(member: JourneyMember): string {
  return `${member.name} [${member.service ?? 'external'}] ${member.digest ?? 'no-digest'}`;
}

/** The word a gap goes by in a state: a run problem by its kind, an edge by its issue, the rest by their own kind. */
function gapWord(gap: StageGap): string {
  if (gap.kind !== 'problem') return gap.kind;
  return gap.problem.kind === 'edge' ? `edge-${gap.problem.issue}` : gap.problem.kind;
}

/**
 * The machine word of what a stage's journey stands at, the same in every language: `no-run` (nothing counts),
 * `passed`, `failed`, `attention`, `neutral`, or `unconfirmed:<what is wrong>` for a verdict of passed that its own
 * evidence, or the release it is listed for, does not back (a partial run, a breaking edge, another commit or digest,
 * a sealed run, a run of another journey, a contradicted required flag, a duplicate).
 */
export function entryState(entry: StageJourney, stage: StageEvidence, release?: ReleaseContext): string {
  const evaluated = entryStatus(entry, stage, release);
  if (!evaluated) return 'no-run';
  if (evaluated.status !== 'unconfirmed') return evaluated.status;
  const kinds = [...new Set(evaluated.gaps.filter((g) => g.kind !== 'outcome').map(gapWord))];
  return `unconfirmed:${kinds.join('+')}`;
}

/**
 * The journeys of some stages as CSV (header first, CRLF line ends): one row per journey the stage requires or that
 * ran there, with its state, its environment, the members with their digests, every wiring edge with its contract
 * state and bytes, and the tests not run. Always built from the full answer, never from a filtered view:
 * - a journey with no run that counts still gets a row (state `no-run`), with the server's reasons;
 * - a required journey the answer does not list gets a row (state `absent`);
 * - a stage with no journeys at all gets a row (state `no-journeys`);
 * - a run whose evidence does not back its verdict, or that the release does not accept, is written
 *   `unconfirmed:<why>`, never as the bare outcome.
 */
export function journeysCsv(stages: readonly StageJourneys[], labels: CsvLabels, release?: ReleaseContext): string {
  const lines = [csvRow(labels.header)];
  for (const stage of stages) {
    const required = (name: string) => stage.required.includes(name);
    const bare = (journey: string, state: string, reasons = '') =>
      csvRow([
        stage.stage,
        journey,
        journey ? required(journey) : '',
        state,
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        reasons,
      ]);
    for (const entry of orderedEntries(stage)) {
      const run = entry.run;
      if (!run) {
        lines.push(bare(entry.journey, entryState(entry, stage, release), entry.reasons.join(' | ')));
        continue;
      }
      lines.push(
        csvRow([
          stage.stage,
          entry.journey,
          entry.required,
          entryState(entry, stage, release),
          run.outcome,
          run.verdict,
          run.partial,
          run.env,
          run.sealed,
          run.runId,
          run.commitSha ?? '',
          run.at,
          run.members.map(memberCell).join(' | '),
          run.edges.map((e) => edgeCell(e, run.sealed)).join(' | '),
          run.notRun.join(' | '),
          entry.reasons.join(' | '),
        ]),
      );
    }
    for (const name of absentRequired(stage)) lines.push(bare(name, 'absent'));
    if (stage.journeys.length === 0 && stage.required.length === 0) lines.push(bare('', 'no-journeys'));
  }
  return `${lines.join('\r\n')}\r\n`;
}
