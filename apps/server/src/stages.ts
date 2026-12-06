/**
 * The stage ladder and releases (docs/stages.md): the ladder's validation, a release's ladder status computed now from
 * the evidence, sign-off and promotion. Every state-changing step on one release (sign-off, promotion) runs under
 * `SELECT ... FOR UPDATE` on the release row, so a rejection that commits first always wins over a promotion in flight.
 *
 * The evidence is judged by the one shared decision rule (src/decisions.ts `releaseDecisionCtes`): this file only turns
 * its states into the release's ladder, and never decides what a run means.
 */
import { z } from 'zod';
import { appendAudit, type Actor as AuditActor } from './audit.ts';
import { evaluateReleasesCriteria } from './criteria.ts';
import { transaction, type Db, type Queryable, type Row } from './db.ts';
import { releaseDecisionCtes } from './decisions.ts';
import { badRequest, conflict, forbidden, HttpError, notFound } from './errors.ts';
import { iso, type SessionUser } from './http.ts';
import { evaluateReleasesJourneys } from './journeys.ts';
import { JOURNEY_NAME } from '../../../packages/schema/journey.ts';

export const STAGE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const SIGN_OFF_ROLES = ['stakeholder', 'qa_lead', 'admin'] as const;
export type SignOffRole = (typeof SIGN_OFF_ROLES)[number];
export const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
export const SERVICE_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
export const COMMIT_RE = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
export const CHANGE_RE = /^(pr-[1-9][0-9]{0,9}|mr-[1-9][0-9]{0,9}|branch-[a-z0-9][a-z0-9-]{0,80}-[0-9a-f]{8})$/;

export interface Stage {
  name: string;
  signOff: { required: number; roles: SignOffRole[] };
  requireCriteria: boolean;
  /** Journeys (docs/journeys.md) that must have passed at this stage, on the release, to leave it. */
  requireJourneys: string[];
}

export const StageName = z.string().regex(STAGE_NAME_RE, 'must be lower-case letters, digits, - or _ (1 to 32)');

const SignOffPolicy = z
  .object({
    required: z.number().int().min(0).max(5).default(0),
    roles: z
      .array(z.enum(SIGN_OFF_ROLES))
      .max(3)
      .refine((roles) => new Set(roles).size === roles.length, 'roles must be unique')
      .default([]),
  })
  .strict()
  .refine((p) => p.required === 0 || p.roles.length > 0, {
    message: 'name at least one role that may sign off when required is above 0',
    path: ['roles'],
  });

export const StageLadderInput = z
  .object({
    stages: z
      .array(
        z
          .object({
            name: StageName,
            signOff: SignOffPolicy.default({ required: 0, roles: [] }),
            requireCriteria: z.boolean().default(false),
            requireJourneys: z
              .array(z.string().regex(JOURNEY_NAME, 'must be a journey name (lower-case letters, digits, dashes)'))
              .max(50)
              .refine((names) => new Set(names).size === names.length, 'journeys must be unique')
              .default([]),
          })
          .strict(),
      )
      .min(1)
      .max(10),
  })
  .strict()
  .refine((l) => new Set(l.stages.map((s) => s.name)).size === l.stages.length, {
    message: 'stage names must be unique',
    path: ['stages'],
  });

export interface LadderRecord {
  stages: Stage[];
  updatedAt: Date | null;
  updatedBy: string | null;
}

/** The project's ladder; `stages` is empty when it has none. */
export async function loadLadder(db: Queryable, projectId: string): Promise<LadderRecord> {
  const { rows } = await db.query(
    `SELECT l.stages, l.updated_at, u.name AS updated_by FROM stage_ladders l
       LEFT JOIN users u ON u.id = l.updated_by WHERE l.project_id = $1`,
    [projectId],
  );
  const row = rows[0];
  if (!row) return { stages: [], updatedAt: null, updatedBy: null };
  const raw = row.stages as Array<
    Omit<Stage, 'requireCriteria' | 'requireJourneys'> & { requireCriteria?: boolean; requireJourneys?: unknown }
  >;
  return {
    stages: raw.map((s) => ({
      name: s.name,
      signOff: s.signOff,
      requireCriteria: s.requireCriteria === true,
      // A ladder written before M5 has none: no requirement.
      requireJourneys: Array.isArray(s.requireJourneys)
        ? s.requireJourneys.filter((n): n is string => typeof n === 'string')
        : [],
    })),
    updatedAt: row.updated_at,
    updatedBy: row.updated_by ?? null,
  };
}

export const ladderJson = (l: LadderRecord) => ({
  stages: l.stages,
  updatedAt: iso(l.updatedAt),
  updatedBy: l.updatedBy,
});

/** The 409 every release endpoint gives a project without a ladder. */
export const noLadder = () => conflict('This project has no stage ladder; a project admin defines one first.');

/** A promotion refused (409): the reasons are in `reasons` as well as `details`. */
export class PromotionRefusal extends HttpError {
  constructor(
    message: string,
    readonly reasons: string[],
  ) {
    super('conflict', message, reasons);
  }
  override body() {
    return { ...super.body(), reasons: this.reasons };
  }
}

export interface BuildRef {
  service: string;
  digest: string;
}

/** Builds in their canonical order (by service): what idempotency compares and what is stored. */
export const sortedBuilds = (builds: BuildRef[]): BuildRef[] =>
  [...builds]
    .map((b) => ({ service: b.service, digest: b.digest }))
    .sort((a, b) => (a.service < b.service ? -1 : a.service > b.service ? 1 : 0));

export const RELEASE_SELECT = `SELECT r.*, rn.name AS runner_name, ci.name AS ci_name
  FROM releases r JOIN runners rn ON rn.id = r.created_by_runner
  LEFT JOIN ci_identities ci ON ci.id = rn.ci_identity_id`;

export type ReleaseRow = Row;

export interface PublicActor {
  type: 'user' | 'runner' | 'ci';
  name: string;
}

interface ServiceJson {
  service: string;
  digest: string;
  state: 'success' | 'failure' | 'pending';
  lastRunId: string | null;
  reason: string;
}

interface SignOffJson {
  id: string;
  stage: string;
  user: string;
  role: SignOffRole;
  decision: 'approve' | 'reject';
  comment: string | null;
  at: string;
}

export interface StageStatus {
  stage: string;
  state: 'promoted' | 'eligible' | 'blocked' | 'waiting' | 'not-reached';
  promotedAt: string | null;
  promotedBy: PublicActor | null;
  services: ServiceJson[];
  signOffs: SignOffJson[];
  signOffRequired: number;
  signOffMet: boolean;
  reasons: string[];
}

/** What a promotion freezes: the runs and sign-offs of the stage it leaves. */
export interface Evidence {
  runIds: string[];
  signOffIds: string[];
}

export interface ReleaseEvaluation {
  stages: StageStatus[];
  /** The evidence of each stage (what it takes to leave it), by stage index. */
  evidence: Evidence[];
  /** The promotion rows of this release keyed by stage name. */
  promotions: Map<string, Row>;
}

interface GroupRow {
  subject: string;
  kind: 'decision' | 'verification';
  state: 'success' | 'failure' | 'pending';
  last_id: string;
  outcome: string;
  approval: string;
  failed_verify_seq: unknown;
  subject_state: 'success' | 'failure' | 'pending';
}

const RANK = { failure: 0, pending: 1, success: 2 } as const;

function serviceStatus(service: string, digest: string, stage: string, groups: GroupRow[] | undefined) {
  if (!groups || groups.length === 0)
    return {
      json: {
        service,
        digest,
        state: 'pending' as const,
        lastRunId: null,
        reason: `no decision run on ${digest} at ${stage} yet`,
      },
      runIds: [] as string[],
    };
  const state = groups[0].subject_state;
  // The group that explains the state: the worst one (failure, then pending), decisions before verifications.
  const ordered = [...groups].sort(
    (a, b) => RANK[a.state] - RANK[b.state] || (a.kind === b.kind ? 0 : a.kind === 'decision' ? -1 : 1),
  );
  const pick = ordered.find((g) => g.state === state) ?? ordered[0];
  let reason: string;
  if (state === 'failure')
    reason =
      pick.kind === 'decision' && pick.outcome === 'failed'
        ? 'the latest decision run failed'
        : pick.failed_verify_seq !== null && pick.failed_verify_seq !== undefined
          ? "an agent's verification proved a regression on this build"
          : 'a person rejected the latest result';
  else if (state === 'pending')
    reason = !groups.some((g) => g.kind === 'decision')
      ? "only an agent's verification so far; a decision run on this build is needed"
      : pick.kind === 'verification'
        ? "an agent's verification has notes a person has to approve"
        : 'the latest decision run needs a person to approve it';
  else {
    const decision = groups.find((g) => g.kind === 'decision') ?? pick;
    reason =
      decision.approval === 'approved' && decision.outcome !== 'passed'
        ? 'the latest decision run was approved by a person'
        : 'the latest decision run passed';
  }
  return {
    json: { service, digest, state, lastRunId: pick.last_id, reason },
    runIds: [...new Set(groups.map((g) => g.last_id))],
  };
}

function actorOf(by: { type: string; user?: string | null; runner?: string | null; ci?: string | null }): PublicActor {
  if (by.type === 'user') return { type: 'user', name: by.user ?? 'unknown' };
  if (by.type === 'ci') return { type: 'ci', name: by.ci ?? by.runner ?? 'unknown' };
  return { type: 'runner', name: by.runner ?? 'unknown' };
}

export const createdByJson = (r: ReleaseRow): PublicActor =>
  actorOf({ type: r.created_by_type, runner: r.runner_name, ci: r.ci_name });

/**
 * How far a release has climbed the ladder as it is now: the first stage always (it is on it from creation), then each
 * next stage only while that stage has a promotion of its own. Nothing is inferred from a later stage's promotion: a
 * reordered ladder, or a stage added below a promoted one, must be climbed again on its evidence (fails closed).
 */
export function reachedIndex(ladder: readonly { name: string }[], promoted: (stage: string) => boolean): number {
  let k = 0;
  while (k + 1 < ladder.length && promoted(ladder[k + 1].name)) k++;
  return k;
}

/**
 * Each release's ladder status as it is now (the ladder as it is now): per stage the decisions on the release's digests
 * at that stage, each person's latest sign-off, and the state of entering the stage. Stages up to `reachedIndex` are
 * promoted; the one after it is judged by the evidence of the stage before it; the rest are not reached.
 */
export async function evaluateReleases(
  db: Queryable,
  projectId: string,
  ladder: Stage[],
  releases: ReleaseRow[],
): Promise<Map<string, ReleaseEvaluation>> {
  const out = new Map<string, ReleaseEvaluation>();
  if (releases.length === 0) return out;
  const ids = releases.map((r) => r.id as string);
  const names = ladder.map((s) => s.name);
  const criteriaStageNames = ladder.filter((s) => s.requireCriteria).map((s) => s.name);
  const journeyStages = ladder.filter((s) => s.requireJourneys.length > 0);
  const [promotionRows, signOffRows, groupRows, criteriaEval, journeysEval] = await Promise.all([
    db.query(
      `SELECT p.*, u.name AS user_name, rn.name AS runner_name, ci.name AS ci_name
         FROM release_promotions p LEFT JOIN users u ON u.id = p.by_user
         LEFT JOIN runners rn ON rn.id = p.by_runner LEFT JOIN ci_identities ci ON ci.id = rn.ci_identity_id
        WHERE p.release_id = ANY($1::uuid[])`,
      [ids],
    ),
    db.query(
      `SELECT DISTINCT ON (s.release_id, s.stage, s.user_id) s.*, u.name AS user_name
         FROM release_signoffs s JOIN users u ON u.id = s.user_id
        WHERE s.release_id = ANY($1::uuid[]) AND s.stage = ANY($2::text[])
        ORDER BY s.release_id, s.stage, s.user_id, s.at DESC, s.id DESC`,
      [ids, names],
    ),
    db.query<GroupRow>(
      `WITH ${releaseDecisionCtes()}
       SELECT g.subject, g.kind, g.state, g.last_id, g.outcome, g.approval, g.failed_verify_seq, s.state AS subject_state
         FROM grp_state g JOIN subject_state s ON s.subject = g.subject`,
      [projectId, ids, names],
    ),
    criteriaStageNames.length > 0
      ? evaluateReleasesCriteria(db, projectId, releases, criteriaStageNames)
      : Promise.resolve(new Map()),
    journeyStages.length > 0
      ? evaluateReleasesJourneys(db, projectId, releases, journeyStages)
      : Promise.resolve(new Map()),
  ]);
  const groups = new Map<string, GroupRow[]>();
  for (const g of groupRows.rows) groups.set(g.subject, [...(groups.get(g.subject) ?? []), g]);

  for (const release of releases) {
    const promotions = new Map<string, Row>();
    for (const p of promotionRows.rows) if (p.release_id === release.id) promotions.set(p.stage, p);
    const builds = release.builds as BuildRef[];
    const signOffsAt = (stage: string) =>
      signOffRows.rows
        .filter((s) => s.release_id === release.id && s.stage === stage)
        .sort((a, b) => a.at.getTime() - b.at.getTime());

    // What it takes to leave each stage.
    const evidence = ladder.map((stage) => {
      const services = builds.map((b) =>
        serviceStatus(b.service, b.digest, stage.name, groups.get(`${release.id}|${b.service}|${stage.name}`)),
      );
      const all = signOffsAt(stage.name);
      // Only sign-offs by roles the stage allows now count, each person once (the latest is all that is kept).
      const counting = all.filter((s) => stage.signOff.roles.includes(s.role));
      const approvals = counting.filter((s) => s.decision === 'approve');
      const rejections = counting.filter((s) => s.decision === 'reject');
      // A required stage whose evaluation is missing is waiting, never "no requirement" (missing evidence never passes).
      const criteria = stage.requireCriteria
        ? (criteriaEval.get(`${release.id}|${stage.name}`) ?? {
            met: false,
            blocked: false,
            reasons: [`acceptance criteria at ${stage.name} were not evaluated`],
            runIds: [],
          })
        : null;
      // Same for journeys: a stage that requires some, without an evaluation, is waiting.
      const journeys =
        stage.requireJourneys.length > 0
          ? (journeysEval.get(`${release.id}|${stage.name}`) ?? {
              met: false,
              blocked: false,
              reasons: [`journeys at ${stage.name} were not evaluated`],
              runIds: [],
            })
          : null;
      return {
        services: services.map((s) => s.json),
        signOffs: all.map((s): SignOffJson => ({
          id: s.id,
          stage: s.stage,
          user: s.user_name,
          role: s.role,
          decision: s.decision,
          comment: s.comment ?? null,
          at: iso(s.at)!,
        })),
        approvals,
        rejections,
        met: approvals.length >= stage.signOff.required && rejections.length === 0,
        criteria,
        journeys,
        runIds: [
          ...new Set([
            ...services.flatMap((s) => s.runIds),
            ...(criteria ? criteria.runIds : []),
            ...(journeys ? journeys.runIds : []),
          ]),
        ],
        signOffIds: approvals.map((s) => s.id as string),
      };
    });

    const highest = reachedIndex(ladder, (name) => promotions.has(name));

    const stages: StageStatus[] = ladder.map((stage, k) => {
      const own = evidence[k];
      const base = {
        stage: stage.name,
        services: own.services,
        signOffs: own.signOffs,
        signOffRequired: stage.signOff.required,
        signOffMet: own.met,
      };
      if (k <= highest) {
        const row = promotions.get(stage.name);
        const by = row
          ? actorOf({ type: row.by_type, user: row.user_name, runner: row.runner_name, ci: row.ci_name })
          : k === 0
            ? createdByJson(release)
            : null;
        return {
          ...base,
          state: 'promoted',
          promotedAt: iso(row ? row.at : k === 0 ? release.created_at : null),
          promotedBy: by,
          reasons: [],
        };
      }
      if (k > highest + 1)
        return {
          ...base,
          state: 'not-reached',
          promotedAt: null,
          promotedBy: null,
          reasons: [`the release is not on ${ladder[k - 1].name} yet`],
        };
      // k is the stage right after the highest promoted one: judged by the evidence of the stage before it.
      const prev = ladder[k - 1];
      const e = evidence[k - 1];
      const failed = e.services.filter((s) => s.state === 'failure');
      const pending = e.services.filter((s) => s.state === 'pending');
      const crit = e.criteria;
      const jrn = e.journeys;
      const reasons = [
        ...failed.map((s) => `${s.service} at ${prev.name}: ${s.reason}`),
        ...e.rejections.map(
          (s) => `${s.user_name} rejected the release at ${prev.name}${s.comment ? `: ${s.comment}` : ''}`,
        ),
        ...pending.map((s) => `${s.service} at ${prev.name}: ${s.reason}`),
        ...(e.approvals.length < prev.signOff.required
          ? [`sign-off at ${prev.name}: ${e.approvals.length} of ${prev.signOff.required} approvals`]
          : []),
        ...(crit && !crit.met ? crit.reasons : []),
        ...(jrn && !jrn.met ? jrn.reasons : []),
      ];
      const state =
        failed.length > 0 || e.rejections.length > 0 || (crit?.blocked ?? false) || (jrn?.blocked ?? false)
          ? 'blocked'
          : pending.length > 0 || !e.met || (crit !== null && !crit.met) || (jrn !== null && !jrn.met)
            ? 'waiting'
            : 'eligible';
      return { ...base, state, promotedAt: null, promotedBy: null, reasons: state === 'eligible' ? [] : reasons };
    });
    out.set(release.id, {
      stages,
      promotions,
      evidence: evidence.map((e) => ({ runIds: e.runIds, signOffIds: e.signOffIds })),
    });
  }
  return out;
}

export function releaseJson(release: ReleaseRow, evaluation: ReleaseEvaluation) {
  return {
    id: release.id,
    version: release.version,
    commitSha: release.commit_sha,
    changeId: release.change_id ?? null,
    builds: release.builds as BuildRef[],
    createdAt: iso(release.created_at),
    createdBy: createdByJson(release),
    ladder: evaluation.stages,
  };
}

/** The release row of a version, locked for the rest of the transaction (404 when there is none). */
async function lockRelease(tx: Queryable, projectId: string, version: string): Promise<ReleaseRow> {
  const { rows } = await tx.query(`SELECT * FROM releases WHERE project_id = $1 AND version = $2 FOR UPDATE`, [
    projectId,
    version,
  ]);
  if (!rows[0]) throw notFound('No such release.');
  const full = await tx.query(`${RELEASE_SELECT} WHERE r.id = $1`, [rows[0].id]);
  return full.rows[0];
}

export interface SignOffInput {
  projectId: string;
  version: string;
  stage: string;
  decision: 'approve' | 'reject';
  comment: string | null;
  user: SessionUser;
  /** The person's project role. */
  role: string | null;
}

/**
 * A person's sign-off of a release at a stage. Under the release's lock: the stage must exist (400), the person's
 * project role must be one the stage allows (403) and the release must be on the stage (409).
 */
export async function recordSignOff(db: Db, input: SignOffInput) {
  return transaction(db, async (tx) => {
    const release = await lockRelease(tx, input.projectId, input.version);
    const ladder = (await loadLadder(tx, input.projectId)).stages;
    if (ladder.length === 0) throw noLadder();
    const index = ladder.findIndex((s) => s.name === input.stage);
    if (index === -1) throw badRequest(`${input.stage} is not a stage of this project's ladder.`);
    const roles = ladder[index].signOff.roles as string[];
    if (!input.role || !roles.includes(input.role))
      throw forbidden(
        roles.length === 0
          ? `Nobody signs off at ${input.stage}.`
          : `Only ${roles.join(', ')} may sign off at ${input.stage}.`,
      );
    const promoted = new Set(
      (await tx.query('SELECT stage FROM release_promotions WHERE release_id = $1', [release.id])).rows.map(
        (r) => r.stage as string,
      ),
    );
    const highest = reachedIndex(ladder, (name) => promoted.has(name));
    if (index > highest) throw conflict(`The release has not reached ${input.stage} yet.`);
    const row = (
      await tx.query(
        `INSERT INTO release_signoffs (release_id, stage, user_id, role, decision, comment, at)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp()) RETURNING *`,
        [release.id, input.stage, input.user.id, input.role, input.decision, input.comment],
      )
    ).rows[0];
    await appendAudit(tx, {
      projectId: input.projectId,
      actor: { type: 'user', id: input.user.id, name: input.user.name },
      action: 'release.signed_off',
      target: `release:${release.id}`,
      details: {
        version: input.version,
        stage: input.stage,
        decision: input.decision,
        role: input.role,
        comment: input.comment,
        signOffId: row.id,
        session: input.user.sessionLabel,
      },
    });
    return {
      id: row.id as string,
      stage: row.stage as string,
      user: input.user.name,
      role: row.role as SignOffRole,
      decision: row.decision as 'approve' | 'reject',
      comment: (row.comment as string | null) ?? null,
      at: iso(row.at)!,
    };
  });
}

/**
 * Re-checks a runner credential inside the transaction that acts on it, under a share lock on the runner (and its CI
 * identity, which deletion locks for update): a credential revoked, expired or whose identity was removed after the
 * request was authenticated, but before this transaction, acts on nothing.
 */
export async function recheckRunner(
  tx: Queryable,
  runnerId: string,
  need: { promoteTo?: string; createReleases?: boolean } = {},
): Promise<void> {
  const row = (
    await tx.query(
      `SELECT r.revoked_at, (r.expires_at IS NOT NULL AND r.expires_at <= now()) AS expired, r.ci_identity_id,
              i.deleted_at, i.can_promote, i.can_create_releases
         FROM runners r LEFT JOIN ci_identities i ON i.id = r.ci_identity_id
        WHERE r.id = $1 FOR SHARE OF r`,
      [runnerId],
    )
  ).rows[0];
  if (!row || row.revoked_at || row.expired) throw forbidden('The runner credential has been revoked or has expired.');
  if (!row.ci_identity_id) return;
  const identity = (
    await tx.query('SELECT deleted_at FROM ci_identities WHERE id = $1 FOR SHARE', [row.ci_identity_id])
  ).rows[0];
  if (!identity || identity.deleted_at) throw forbidden('The CI identity was removed.');
  if (need.promoteTo !== undefined && !(row.can_promote as string[]).includes(need.promoteTo))
    throw forbidden(`This CI identity may not promote to ${need.promoteTo}.`);
  if (need.createReleases && !row.can_create_releases) throw forbidden('This CI identity may not create releases.');
}

export type PromotionActor =
  | { type: 'user'; user: SessionUser; role: string | null }
  | { type: 'ci'; runner: { id: string; name: string }; identity: { id: string; name: string } };

export interface PromotionJson {
  id: string;
  stage: string;
  at: string;
  by: PublicActor;
  evidence: Evidence;
}

/**
 * Promotes a release to `to` when it is eligible. Under the release's lock the ladder status is computed from the
 * evidence as committed so far, so a rejection that committed first is seen. `to` must be the stage right after the
 * highest promoted one (else the state is not-reached and the answer 409 with the reason); promoting to a stage already
 * reached answers with the promotion that exists, and records nothing.
 */
export async function promoteRelease(
  db: Db,
  input: { projectId: string; version: string; to: string; actor: PromotionActor },
): Promise<{ promotion: PromotionJson; created: boolean }> {
  return transaction(db, async (tx) => {
    const release = await lockRelease(tx, input.projectId, input.version);
    if (input.actor.type === 'ci') await recheckRunner(tx, input.actor.runner.id, { promoteTo: input.to });
    const ladder = (await loadLadder(tx, input.projectId)).stages;
    if (ladder.length === 0) throw noLadder();
    const index = ladder.findIndex((s) => s.name === input.to);
    if (index === -1) throw badRequest(`${input.to} is not a stage of this project's ladder.`);
    const evaluation = (await evaluateReleases(tx, input.projectId, ladder, [release])).get(release.id)!;
    const status = evaluation.stages[index];
    if (status.state === 'promoted') {
      const row = evaluation.promotions.get(input.to);
      return {
        created: false,
        promotion: {
          // The first stage, reached at creation, may have no promotion of its own (the ladder changed since): it answers
          // with the release itself as its id; every other promoted stage has its own row (reachedIndex).
          id: (row?.id as string | undefined) ?? release.id,
          stage: input.to,
          at: status.promotedAt ?? iso(release.created_at)!,
          by: status.promotedBy ?? createdByJson(release),
          evidence: (row?.evidence as Evidence | undefined) ?? { runIds: [], signOffIds: [] },
        },
      };
    }
    if (status.state !== 'eligible')
      throw new PromotionRefusal(`The release is not eligible for ${input.to}.`, status.reasons);

    const evidence = evaluation.evidence[index - 1];
    const by = input.actor;
    const row = (
      await tx.query(
        // A row can exist from an older order of the ladder (it no longer counts, see reachedIndex): this promotion,
        // judged on today's evidence, replaces it; the audit log keeps both.
        `INSERT INTO release_promotions (release_id, stage, at, by_type, by_user, by_runner, evidence)
         VALUES ($1, $2, clock_timestamp(), $3, $4, $5, $6::text::jsonb)
         ON CONFLICT (release_id, stage) DO UPDATE SET at = EXCLUDED.at, by_type = EXCLUDED.by_type,
           by_user = EXCLUDED.by_user, by_runner = EXCLUDED.by_runner, evidence = EXCLUDED.evidence
         RETURNING *`,
        [
          release.id,
          input.to,
          by.type,
          by.type === 'user' ? by.user.id : null,
          by.type === 'ci' ? by.runner.id : null,
          JSON.stringify(evidence),
        ],
      )
    ).rows[0];
    const actor: AuditActor =
      by.type === 'user'
        ? { type: 'user', id: by.user.id, name: by.user.name }
        : { type: 'runner', id: by.runner.id, name: by.runner.name };
    await appendAudit(tx, {
      projectId: input.projectId,
      actor,
      action: 'release.promoted',
      target: `release:${release.id}`,
      details: {
        version: input.version,
        from: ladder[index - 1].name,
        stage: input.to,
        promotionId: row.id,
        evidence,
        by:
          by.type === 'user'
            ? { type: 'user', role: by.role, session: by.user.sessionLabel }
            : { type: 'ci', identityId: by.identity.id, identity: by.identity.name },
      },
    });
    return {
      created: true,
      promotion: {
        id: row.id as string,
        stage: input.to,
        at: iso(row.at)!,
        by: by.type === 'user' ? { type: 'user', name: by.user.name } : { type: 'ci', name: by.identity.name },
        evidence,
      },
    };
  });
}

/** The CI identity behind an ephemeral runner; 403 when it was removed (its runners are refused at once). */
export async function ciIdentityOfRunner(db: Queryable, runner: Row): Promise<Row> {
  const row = runner.ci_identity_id
    ? (await db.query('SELECT * FROM ci_identities WHERE id = $1', [runner.ci_identity_id])).rows[0]
    : undefined;
  if (!row || row.deleted_at) throw forbidden('The CI identity of this credential was removed.');
  return row;
}
