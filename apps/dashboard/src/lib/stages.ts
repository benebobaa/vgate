/**
 * The stage ladder, releases, CI identities and read tokens as the dashboard reads and edits them (docs/stages.md).
 * Pure: no React, no fetch. The server decides everything (eligibility, who may sign off, what a ladder may look
 * like); this module only maps what it answered to what a person sees, and checks a form against the contract's
 * bounds before it is sent, so a mistake costs no round trip. The server enforces the same rules again.
 */
import type {
  CiIdentityInput,
  ProjectRole,
  ReadToken,
  ReadTokenInput,
  ReleaseStageStatus,
  SignOffRole,
  Stage,
  StageLadderInput,
  StageState,
} from '../api/types.ts';
import { journeyListChecks } from './journeys.ts';
import type { Tone } from './outcome.ts';

/** The bundle `stage` pattern (StageName in the contract). */
export const STAGE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const LADDER_LIMITS = { minStages: 1, maxStages: 10, maxRequired: 5 } as const;
export const SIGN_OFF_ROLES: readonly SignOffRole[] = ['stakeholder', 'qa_lead', 'admin'];

export const STAGE_STATES: readonly StageState[] = ['promoted', 'eligible', 'blocked', 'waiting', 'not-reached'];

/** How a stage's state looks. Colour is never alone: each state has its own icon and a word. */
export const STAGE_STATE_TONE: Record<StageState, Tone> = {
  promoted: 'passed',
  eligible: 'info',
  blocked: 'failed',
  waiting: 'attention',
  'not-reached': 'neutral',
};
export const STAGE_STATE_ICON = {
  promoted: 'check',
  eligible: 'chevronRight',
  blocked: 'cross',
  waiting: 'clock',
  'not-reached': 'dash',
} as const;

/** A state this build does not know (a newer server) reads as not reached: it never looks like progress. */
export function normalizeState(state: string): StageState {
  return (STAGE_STATES as readonly string[]).includes(state) ? (state as StageState) : 'not-reached';
}

export interface StripChip {
  stage: string;
  state: StageState;
  /** The highest stage the release is on: the one the chip row marks as "now". */
  current: boolean;
}

/** The ladder strip of one release: a chip per stage, in ladder order, the highest promoted stage marked current. */
export function ladderStrip(ladder: ReadonlyArray<Pick<ReleaseStageStatus, 'stage' | 'state'>>): StripChip[] {
  const at = reachedIndex(ladder);
  return ladder.map((entry, index) => ({
    stage: entry.stage,
    state: normalizeState(entry.state),
    current: index === at,
  }));
}

function reachedIndex(ladder: ReadonlyArray<Pick<ReleaseStageStatus, 'state'>>): number {
  let at = -1;
  ladder.forEach((entry, index) => {
    if (entry.state === 'promoted') at = index;
  });
  return at;
}

/** The highest stage the release is on, or null when the ladder is empty. */
export function reachedStage(ladder: ReadonlyArray<Pick<ReleaseStageStatus, 'stage' | 'state'>>): string | null {
  return ladder[reachedIndex(ladder)]?.stage ?? null;
}

/** The stage the release may be promoted to now, if any (never more than the one right after the highest). */
export function eligibleStage(ladder: ReadonlyArray<Pick<ReleaseStageStatus, 'stage' | 'state'>>): string | null {
  return ladder.find((entry) => entry.state === 'eligible')?.stage ?? null;
}

/** Who may record a promotion by hand: a project QA lead or admin (a CI credential goes through the API). */
export function canPromoteRole(role: ProjectRole | null): boolean {
  return role === 'qa_lead' || role === 'admin';
}

export type SignOffAccess = 'yes' | 'notReached' | 'noSignOff' | 'role' | 'noRole';

/**
 * Whether this person may sign off at a stage: they hold a role the stage lists, and the release has reached it
 * (the stage's own state is promoted). Otherwise why not, so the page can say so. The server answers 403 or 409 to
 * the same cases.
 */
export function signOffAccess(
  role: ProjectRole | null,
  policy: Pick<Stage, 'signOff'> | undefined,
  status: Pick<ReleaseStageStatus, 'state'>,
): SignOffAccess {
  if (status.state !== 'promoted') return 'notReached';
  if (!policy || policy.signOff.required === 0 || policy.signOff.roles.length === 0) return 'noSignOff';
  if (role === null) return 'noRole';
  return (policy.signOff.roles as readonly string[]).includes(role) ? 'yes' : 'role';
}

/** `sha256:aa…` as the 12 characters a person can compare by eye; the whole digest stays in a title. */
export function shortDigest(digest: string): string {
  return digest.replace(/^sha256:/, '').slice(0, 12);
}

// ----------------------------------------------------------------------------------------------- ladder editor

export interface StageDraft {
  /** A stable key for the list while rows move: never sent. */
  key: string;
  name: string;
  required: number;
  roles: SignOffRole[];
  /** Leaving this stage needs every accepted acceptance criterion proven here (docs/criteria.md). */
  requireCriteria: boolean;
  /** Leaving this stage needs each of these journeys passed here on the release's builds (docs/journeys.md). */
  requireJourneys: string[];
}

export function draftsOf(stages: readonly Stage[], newKey: () => string): StageDraft[] {
  return stages.map((s) => ({
    key: newKey(),
    name: s.name,
    required: s.signOff.required,
    roles: SIGN_OFF_ROLES.filter((r) => s.signOff.roles.includes(r)),
    // Carried through the edit: saving a ladder never switches a stage's criteria policy on or off by accident.
    requireCriteria: s.requireCriteria === true,
    // Carried through the edit too: saving a ladder never drops the journeys a stage requires.
    requireJourneys: Array.isArray(s.requireJourneys) ? [...s.requireJourneys] : [],
  }));
}

/** Moves one row by `delta` places (-1 up, +1 down); a move past either end changes nothing. */
export function moveStage<T>(rows: readonly T[], index: number, delta: -1 | 1): T[] {
  const to = index + delta;
  if (index < 0 || index >= rows.length || to < 0 || to >= rows.length) return [...rows];
  const next = [...rows];
  const [row] = next.splice(index, 1);
  next.splice(to, 0, row as T);
  return next;
}

export type LadderProblem = 'empty' | 'tooMany';
export type StageNameProblem = 'required' | 'invalid' | 'duplicate';

export interface StageChecks {
  name: StageNameProblem | null;
  required: 'range' | null;
  roles: 'needed' | null;
  /** The required journeys: names that are no journey names, names listed twice, or more than the contract allows. */
  journeys: { invalid: string[]; duplicates: string[]; tooMany: boolean } | null;
}

export interface LadderChecks {
  ladder: LadderProblem | null;
  stages: StageChecks[];
  ok: boolean;
}

/**
 * The contract's rules for a ladder (StageLadderInput, SignOffPolicy): 1 to 10 uniquely named stages, 0 to 5 sign-offs,
 * and for each stage's `requireJourneys` journey names, unique, at most 50.
 */
export function ladderProblems(drafts: readonly StageDraft[]): LadderChecks {
  const names = drafts.map((d) => d.name.trim());
  const nameProblem = (name: string, i: number): StageNameProblem | null =>
    name === '' ? 'required' : !STAGE_NAME.test(name) ? 'invalid' : names.indexOf(name) !== i ? 'duplicate' : null;
  const stages: LadderChecks['stages'] = drafts.map((d, i) => ({
    name: nameProblem(names[i] ?? '', i),
    required:
      Number.isInteger(d.required) && d.required >= 0 && d.required <= LADDER_LIMITS.maxRequired ? null : 'range',
    roles: d.required > 0 && d.roles.length === 0 ? 'needed' : null,
    journeys: ((c) => (c.ok ? null : { invalid: c.invalid, duplicates: c.duplicates, tooMany: c.tooMany }))(
      journeyListChecks(d.requireJourneys),
    ),
  }));
  const ladder: LadderProblem | null =
    drafts.length < LADDER_LIMITS.minStages ? 'empty' : drafts.length > LADDER_LIMITS.maxStages ? 'tooMany' : null;
  return {
    ladder,
    stages,
    ok: ladder === null && stages.every((s) => !s.name && !s.required && !s.roles && !s.journeys),
  };
}

export function ladderInput(drafts: readonly StageDraft[]): StageLadderInput {
  return {
    stages: drafts.map((d) => ({
      name: d.name.trim(),
      signOff: { required: d.required, roles: SIGN_OFF_ROLES.filter((r) => d.roles.includes(r)) },
      requireCriteria: d.requireCriteria,
      requireJourneys: d.requireJourneys,
    })),
  };
}

// ----------------------------------------------------------------------------------------------- CI identities

export interface CiDraft {
  name: string;
  issuer: string;
  repository: string;
  ref: string;
  workflowRef: string;
  environment: string;
  pushStages: string[];
  canCreateReleases: boolean;
  canPromote: string[];
}

export const emptyCiDraft: CiDraft = {
  name: '',
  issuer: 'https://token.actions.githubusercontent.com',
  repository: '',
  ref: '',
  workflowRef: '',
  environment: '',
  pushStages: [],
  canCreateReleases: false,
  canPromote: [],
};

/** The issuers the server trusts out of the box (`VGATE_CI_OIDC_ISSUERS`); a self-hosted GitLab is typed in. */
export const DEFAULT_ISSUERS = ['https://token.actions.githubusercontent.com', 'https://gitlab.com'] as const;

export const CI_LIMITS = { name: 100, repository: 200, ref: 255, workflowRef: 400, environment: 100 } as const;

export type CiProblem = 'required' | 'tooLong' | 'notHttps' | 'unknownStage';
export type CiChecks = {
  [
    K in 'name' | 'issuer' | 'repository' | 'ref' | 'workflowRef' | 'environment' | 'pushStages' | 'canPromote'
  ]: CiProblem | null;
} & { ok: boolean };

/**
 * The stages a CI identity may push to: `pr` (pull-request evidence, rarely on the ladder) and every stage of the
 * ladder. Promotion stays limited to the ladder (docs/stages.md).
 */
export function pushStageOptions(ladderNames: readonly string[]): string[] {
  return [...new Set(['pr', ...ladderNames])];
}

/** The contract's CiIdentityInput: a name, an https issuer, `repository`, optional exact claims; promotions to stages of the ladder. */
export function ciIdentityProblems(draft: CiDraft, ladderNames: readonly string[]): CiChecks {
  const text = (value: string, max: number, required: boolean): CiProblem | null => {
    const v = value.trim();
    return v === '' ? (required ? 'required' : null) : v.length > max ? 'tooLong' : null;
  };
  const issuerProblem = (value: string): CiProblem | null => {
    const raw = value.trim();
    if (raw === '') return 'required';
    try {
      return new URL(raw).protocol === 'https:' ? null : 'notHttps';
    } catch {
      return 'notHttps';
    }
  };
  const known = (stages: readonly string[]): CiProblem | null =>
    stages.every((s) => ladderNames.includes(s)) ? null : 'unknownStage';
  const checks = {
    name: text(draft.name, CI_LIMITS.name, true),
    issuer: issuerProblem(draft.issuer),
    repository: text(draft.repository, CI_LIMITS.repository, true),
    ref: text(draft.ref, CI_LIMITS.ref, false),
    workflowRef: text(draft.workflowRef, CI_LIMITS.workflowRef, false),
    environment: text(draft.environment, CI_LIMITS.environment, false),
    pushStages: draft.pushStages.every((s) => STAGE_NAME.test(s)) ? null : ('unknownStage' as const),
    canPromote: known(draft.canPromote),
  };
  return { ...checks, ok: Object.values(checks).every((p) => p === null) };
}

/** The request body: omitted claims are left out (an omitted claim is not checked, an empty one would be refused). */
export function ciIdentityInput(draft: CiDraft): CiIdentityInput {
  const optional = (key: 'ref' | 'workflowRef' | 'environment') =>
    draft[key].trim() === '' ? {} : { [key]: draft[key].trim() };
  return {
    name: draft.name.trim(),
    issuer: draft.issuer.trim(),
    claims: {
      repository: draft.repository.trim(),
      ...optional('ref'),
      ...optional('workflowRef'),
      ...optional('environment'),
    },
    pushStages: draft.pushStages,
    canCreateReleases: draft.canCreateReleases,
    canPromote: draft.canPromote,
  };
}

// ----------------------------------------------------------------------------------------------- read tokens

export const READ_TOKEN_LIMITS = { name: 100, minDays: 1, maxDays: 365, defaultDays: 90 } as const;

export type ReadTokenProblem = 'required' | 'tooLong' | 'notWhole' | 'range';

export function readTokenProblems(draft: { name: string; expiresInDays: string }): {
  name: ReadTokenProblem | null;
  expiresInDays: ReadTokenProblem | null;
  ok: boolean;
} {
  const name = draft.name.trim();
  const days = draft.expiresInDays.trim();
  const nameProblem: ReadTokenProblem | null =
    name === '' ? 'required' : name.length > READ_TOKEN_LIMITS.name ? 'tooLong' : null;
  const daysProblem: ReadTokenProblem | null =
    days === ''
      ? 'required'
      : !/^\d+$/.test(days)
        ? 'notWhole'
        : Number(days) < READ_TOKEN_LIMITS.minDays || Number(days) > READ_TOKEN_LIMITS.maxDays
          ? 'range'
          : null;
  return { name: nameProblem, expiresInDays: daysProblem, ok: !nameProblem && !daysProblem };
}

export function readTokenInput(draft: { name: string; expiresInDays: string }): ReadTokenInput {
  return { name: draft.name.trim(), expiresInDays: Number(draft.expiresInDays.trim()) };
}

export type ReadTokenState = 'active' | 'expired' | 'revoked';

/** Revoked beats expired: a token an admin revoked reads as revoked even after its date. */
export function readTokenState(token: Pick<ReadToken, 'revokedAt' | 'expiresAt'>, now = Date.now()): ReadTokenState {
  if (token.revokedAt) return 'revoked';
  return new Date(token.expiresAt).getTime() <= now ? 'expired' : 'active';
}
