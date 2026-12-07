/**
 * The mock server's copy of the stage ladder rules (docs/stages.md, apps/server/openapi.yaml `ReleaseStageStatus`),
 * computed from raw evidence the way the server computes it from signed runs:
 *
 * - The first stage is always promoted. A later stage is promoted when a promotion to it was recorded and the stage
 *   before is promoted (a promotion to a stage no longer on the ladder counts for nothing).
 * - A stage's services and sign-offs are its own evidence: what it takes to leave it. A service is clear, failed or
 *   pending by the shared decision rule (the fixtures hold that answer per stage and service).
 * - Each person's latest sign-off counts. A rejection by someone the stage allows blocks until they approve again.
 *   A person counts once. The sign-off is met when enough distinct allowed people approve and nobody rejects.
 * - A stage that sets `requireCriteria` also needs every accepted acceptance criterion proven at it (criteria.ts): a
 *   failing criterion blocks, missing evidence (no gate run, no criteria, no approved manual run) waits.
 * - A stage that sets `requireJourneys` also needs each named journey passed at it on the release's own digests
 *   (journeys.ts): a failed journey blocks, missing evidence (no run that counts, a partial run) waits.
 * - A release may enter stage k when stage k-1 is promoted and, at k-1, no service failed or was rejected (blocked),
 *   nothing is pending or missing (waiting), else it is eligible. A stage after one not promoted is not reached.
 */
import type { Release, ReleaseServiceStatus, ReleaseSignOff, ReleaseStageStatus, Stage } from '../../src/api/types.ts';
import { criteriaRule, type ReleaseCriteriaData } from './criteria.ts';
import type { ReleaseRecord } from './fixtures.ts';
import { journeyRule, type ReleaseJourneyData } from './journeys.ts';

/** Each person's latest sign-off at a stage, oldest first. */
export function latestSignOffs(rec: ReleaseRecord, stage: string): ReleaseSignOff[] {
  const latest = new Map<string, ReleaseSignOff>();
  for (const s of [...rec.signOffs].filter((x) => x.stage === stage).sort((a, b) => a.at.localeCompare(b.at)))
    latest.set(s.user, s);
  return [...latest.values()].sort((a, b) => a.at.localeCompare(b.at));
}

function servicesAt(rec: ReleaseRecord, stage: string): ReleaseServiceStatus[] {
  return rec.builds.map((b) => ({
    service: b.service,
    digest: b.digest,
    ...(rec.evidence[stage]?.[b.service] ?? {
      state: 'pending' as const,
      lastRunId: null,
      reason: `No decision run on this build at ${stage} yet`,
    }),
  }));
}

/** What it takes to leave a stage, and where it stands: failures and rejections block, missing evidence waits. */
export function leaving(
  rec: ReleaseRecord,
  policy: Stage,
  criteria?: ReleaseCriteriaData[string],
  journeys?: ReleaseJourneyData[string],
): { state: 'blocked' | 'waiting' | 'clear'; reasons: string[] } {
  const services = servicesAt(rec, policy.name);
  const signOffs = latestSignOffs(rec, policy.name).filter((s) => policy.signOff.roles.includes(s.role));
  const approvers = signOffs.filter((s) => s.decision === 'approve').length;
  const blocked: string[] = [];
  const waiting: string[] = [];
  for (const s of services) {
    if (s.state === 'failure') blocked.push(`${s.service}: ${s.reason}`);
    else if (s.state === 'pending') waiting.push(`${s.service}: ${s.reason}`);
  }
  for (const s of signOffs.filter((x) => x.decision === 'reject'))
    blocked.push(`${s.user} rejected at ${policy.name}${s.comment ? `: ${s.comment}` : ''}`);
  if (policy.requireCriteria) {
    const rule = criteriaRule(policy.name, rec.builds, criteria?.[policy.name], rec.commitSha);
    blocked.push(...rule.blocked);
    waiting.push(...rule.waiting);
  }
  if (policy.requireJourneys.length > 0) {
    const rule = journeyRule(policy.name, policy.requireJourneys, rec, journeys?.[policy.name]);
    blocked.push(...rule.blocked);
    waiting.push(...rule.waiting);
  }
  if (approvers < policy.signOff.required)
    waiting.push(
      `${policy.name} needs ${policy.signOff.required} sign-off(s) from distinct people; ${approvers} so far`,
    );
  if (blocked.length) return { state: 'blocked', reasons: [...blocked, ...waiting] };
  if (waiting.length) return { state: 'waiting', reasons: waiting };
  return { state: 'clear', reasons: [] };
}

/** The release as `GET /releases/{version}` answers it, computed now against the ladder as it is now. */
export function releaseOf(
  rec: ReleaseRecord,
  stages: readonly Stage[],
  criteria?: ReleaseCriteriaData[string],
  journeys?: ReleaseJourneyData[string],
): Release {
  const promoted: boolean[] = [];
  const status: ReleaseStageStatus[] = stages.map((policy, k) => {
    const promotion = rec.promotions.find((p) => p.stage === policy.name);
    const isPromoted = k === 0 || (!!promotion && promoted[k - 1] === true);
    promoted.push(isPromoted);
    const prev = stages[k - 1];
    const signOffs = latestSignOffs(rec, policy.name);
    const approvers = signOffs.filter((s) => s.decision === 'approve' && policy.signOff.roles.includes(s.role)).length;
    const rejected = signOffs.some((s) => s.decision === 'reject' && policy.signOff.roles.includes(s.role));
    const own = {
      stage: policy.name,
      services: servicesAt(rec, policy.name),
      signOffs,
      signOffRequired: policy.signOff.required,
      signOffMet: approvers >= policy.signOff.required && !rejected,
    };
    if (isPromoted)
      return {
        ...own,
        state: 'promoted' as const,
        promotedAt: promotion?.at ?? rec.createdAt,
        promotedBy: promotion?.by ?? rec.createdBy,
        reasons: [],
      };
    if (!prev || promoted[k - 1] !== true)
      return {
        ...own,
        state: 'not-reached' as const,
        promotedAt: null,
        promotedBy: null,
        reasons: [`The release is not on ${prev?.name ?? 'the stage before'} yet`],
      };
    const before = leaving(rec, prev, criteria, journeys);
    return {
      ...own,
      state: before.state === 'clear' ? ('eligible' as const) : before.state,
      promotedAt: null,
      promotedBy: null,
      reasons: before.reasons,
    };
  });
  return {
    id: rec.id,
    version: rec.version,
    commitSha: rec.commitSha,
    changeId: rec.changeId,
    builds: rec.builds,
    createdAt: rec.createdAt,
    createdBy: rec.createdBy,
    ladder: status,
  };
}

export type PromotionCheck =
  | { kind: 'already'; stage: string }
  | { kind: 'ok'; stage: string; runIds: string[]; signOffIds: string[] }
  | { kind: 'refused'; reasons: string[] }
  | { kind: 'unknown' };

/**
 * Whether a release may be promoted to `to`: only to the stage right after its highest promoted stage, and only when
 * eligible. A stage already reached is idempotent; anything else is refused with the reasons.
 */
export function checkPromotion(
  rec: ReleaseRecord,
  stages: readonly Stage[],
  to: string,
  criteria?: ReleaseCriteriaData[string],
  journeys?: ReleaseJourneyData[string],
): PromotionCheck {
  const index = stages.findIndex((s) => s.name === to);
  if (index < 0) return { kind: 'unknown' };
  const ladder = releaseOf(rec, stages, criteria, journeys).ladder;
  const reached = ladder.reduce((at, s, i) => (s.state === 'promoted' ? i : at), 0);
  if (index <= reached) return { kind: 'already', stage: to };
  if (index !== reached + 1)
    return {
      kind: 'refused',
      reasons: [
        `${to} is not the next stage: the release is on ${ladder[reached]?.stage}, the next one is ${ladder[reached + 1]?.stage}`,
      ],
    };
  const target = ladder[index] as ReleaseStageStatus;
  if (target.state !== 'eligible') return { kind: 'refused', reasons: target.reasons };
  const before = ladder[reached] as ReleaseStageStatus;
  return {
    kind: 'ok',
    stage: to,
    runIds: before.services.flatMap((s) => (s.lastRunId ? [s.lastRunId] : [])),
    signOffIds: before.signOffs.map((s) => s.id),
  };
}
