/**
 * Acceptance criteria (docs/criteria.md): the pure `requireCriteria` aggregation rule (shared by the release criteria
 * view and stage ladder promotion eligibility) and the queries that serve GET /projects/{slug}/criteria and
 * GET /projects/{slug}/releases/{version}/criteria.
 *
 * The server never recomputes a criterion's state from test results: every state comes from the validated
 * `vgate.criteria/1` document stored with the signed gate run, and manual evidence comes from completed manual runs
 * approved by someone other than their uploader with no current rejection.
 */
import {
  CRITERIA_SCHEMA,
  type CriteriaDocument,
  type CriteriaSummary,
  type CriterionResult,
  type CriterionState,
  type CriterionStatus,
  type StoryResult,
} from '../../../packages/schema/criteria.ts';
import { unwrapDocument } from './bundles.ts';
import type { Queryable, Row } from './db.ts';
import { iso } from './http.ts';
import type { BuildRef, ReleaseRow, Stage } from './stages.ts';
import { blobKey, type Storage } from './storage.ts';

export function emptySummary(): CriteriaSummary {
  return { accepted: 0, passed: 0, failed: 0, untested: 0, manual: 0, draft: 0, retired: 0 };
}

export function sumSummaries(summaries: readonly CriteriaSummary[]): CriteriaSummary {
  const total = emptySummary();
  for (const s of summaries) {
    total.accepted += s.accepted;
    total.passed += s.passed;
    total.failed += s.failed;
    total.untested += s.untested;
    total.manual += s.manual;
    total.draft += s.draft;
    total.retired += s.retired;
  }
  return total;
}

export interface ManualRunApprovalInput {
  runId: string;
  outcome: string;
  uploaderId: string;
  uploaderName: string;
  receivedAt: Date;
  runApproval: string;
  latestDecision: 'approve' | 'reject' | null;
  latestApproverId: string | null;
  latestApproverName: string | null;
  hasCurrentRejection: boolean;
}

export interface ManualEvidenceJson {
  runId: string;
  uploadedBy: string;
  approved: boolean;
  approvedBy: string | null;
  at: string;
}

/**
 * Pure manual-evidence approval rule: a manual run counts as approved only when its outcome is passed, its latest approval
 * is `approve` by someone other than its uploader, and no reviewer holds a current rejection on that run.
 */
export function evaluateManualRunApproval(input: ManualRunApprovalInput): ManualEvidenceJson {
  const approved =
    input.outcome === 'passed' &&
    input.runApproval === 'approved' &&
    input.latestDecision === 'approve' &&
    input.latestApproverId !== null &&
    input.latestApproverId !== input.uploaderId &&
    !input.hasCurrentRejection;
  return {
    runId: input.runId,
    uploadedBy: input.uploaderName,
    approved,
    approvedBy: approved ? input.latestApproverName : null,
    at: iso(input.receivedAt)!,
  };
}

export interface StageServiceCriteriaInput {
  service: string;
  digest: string;
  /** Newest completed gate run at this stage on this digest, or null if none exists. */
  gateRunId: string | null;
  /** Whether that gate run carried a `vgate.criteria/1` document. */
  hasCriteriaDoc: boolean;
  /** The stored criterion states from that gate run (never recomputed from tests). */
  criteria: ReadonlyArray<{ id: string; status: CriterionStatus; state: CriterionState }>;
}

export interface StageCriteriaEvaluation {
  met: boolean;
  /** True when at least one accepted criterion has state `failed` (blocked rather than waiting). */
  blocked: boolean;
  /** Plain-words reasons why `met` is false; empty when `met` is true. */
  reasons: string[];
  /** Qualifying gate run ids and approved manual run ids that proved this stage's criteria. */
  runIds: string[];
}

/**
 * Pure `requireCriteria` rule (docs/criteria.md): a stage's criteria are met only when, for every service of the
 * release, the newest completed gate run at that stage on the service's release digest carries `criteria.json`, every
 * accepted criterion in it is `passed` or `manual`, and every `manual` criterion has at least one approved manual run
 * at that stage on that digest naming it. Missing evidence never passes.
 */
export function evaluateStageCriteria(
  stageName: string,
  services: readonly StageServiceCriteriaInput[],
  manualEvidenceFor: (service: string, criterionId: string) => readonly ManualEvidenceJson[],
): StageCriteriaEvaluation {
  const blockedReasons: string[] = [];
  const waitingReasons: string[] = [];
  const runIds = new Set<string>();

  for (const svc of services) {
    if (svc.gateRunId === null) {
      waitingReasons.push(`${svc.service} has no gate run of the release commit on ${svc.digest} at ${stageName}`);
      continue;
    }
    runIds.add(svc.gateRunId);
    if (!svc.hasCriteriaDoc) {
      waitingReasons.push(`${svc.service} gate run at ${stageName} has no acceptance criteria document`);
      continue;
    }
    for (const c of svc.criteria) {
      if (c.status !== 'accepted') continue;
      if (c.state === 'passed') continue;
      if (c.state === 'failed') {
        blockedReasons.push(`${svc.service} ${c.id} failed at ${stageName}`);
        continue;
      }
      if (c.state === 'untested') {
        waitingReasons.push(`${svc.service} ${c.id} is untested at ${stageName}`);
        continue;
      }
      if (c.state === 'manual') {
        const approvedRuns = manualEvidenceFor(svc.service, c.id).filter((m) => m.approved);
        if (approvedRuns.length === 0) {
          waitingReasons.push(`${svc.service} ${c.id} (manual) has no approved manual evidence at ${stageName}`);
        } else {
          for (const m of approvedRuns) runIds.add(m.runId);
        }
        continue;
      }
      waitingReasons.push(`${svc.service} ${c.id} is ${c.state} at ${stageName}`);
    }
  }

  const reasons = [...blockedReasons, ...waitingReasons];
  return {
    met: reasons.length === 0,
    blocked: blockedReasons.length > 0,
    reasons,
    runIds: [...runIds],
  };
}

interface ManualRow {
  release_id: string;
  service: string;
  stage: string;
  criterion_id: string;
  run_id: string;
  outcome: string;
  uploader_id: string;
  uploader_name: string;
  received_at: Date;
  approval: string;
  latest_decision: 'approve' | 'reject' | null;
  latest_approver_id: string | null;
  latest_approver_name: string | null;
  has_current_rejection: boolean;
}

/**
 * Loads completed manual runs naming criteria on the given releases' digests at the given stages, together with the
 * approval state of each run. Keyed by `${releaseId}|${stage}|${service}|${criterionId}`.
 */
async function loadManualEvidenceMap(
  db: Queryable,
  projectId: string,
  releaseIds: readonly string[],
  stageNames: readonly string[],
): Promise<Map<string, ManualEvidenceJson[]>> {
  const map = new Map<string, ManualEvidenceJson[]>();
  if (releaseIds.length === 0 || stageNames.length === 0) return map;
  const { rows } = await db.query<ManualRow>(
    `WITH rel AS (
       SELECT r.id AS release_id, b.service, b.digest
         FROM releases r, jsonb_to_recordset(r.builds) AS b(service text, digest text)
        WHERE r.project_id = $1 AND r.id = ANY($2::uuid[])
     ),
     manual_runs AS (
       SELECT DISTINCT rel.release_id, rel.service, r.stage, r.id AS run_id, r.seq, r.outcome,
              r.uploader_id, u.name AS uploader_name, r.received_at, r.approval
         FROM rel
         JOIN runs r ON r.project_id = $1
                    AND r.service = rel.service
                    AND r.build_digest = rel.digest
                    AND r.stage = ANY($3::text[])
                    AND r.kind = 'manual'
                    AND r.uploader_id IS NOT NULL
         JOIN users u ON u.id = r.uploader_id
         JOIN run_manual_criteria mc ON mc.run_id = r.id
     ),
     latest_approval AS (
       SELECT DISTINCT ON (a.run_id) a.run_id, a.decision, a.user_id, u.name AS user_name
         FROM approvals a
         JOIN users u ON u.id = a.user_id
        WHERE a.run_id IN (SELECT run_id FROM manual_runs)
        ORDER BY a.run_id, a.at DESC, a.id DESC
     ),
     per_user_latest AS (
       SELECT DISTINCT ON (a.run_id, a.user_id) a.run_id, a.user_id, a.decision
         FROM approvals a
        WHERE a.run_id IN (SELECT run_id FROM manual_runs)
        ORDER BY a.run_id, a.user_id, a.at DESC, a.id DESC
     ),
     current_rejections AS (
       SELECT run_id, bool_or(decision = 'reject') AS has_rejection
         FROM per_user_latest
        GROUP BY run_id
     )
     SELECT mr.release_id, mr.service, mr.stage, mc.criterion_id, mr.run_id, mr.outcome,
            mr.uploader_id, mr.uploader_name, mr.received_at, mr.approval,
            la.decision AS latest_decision,
            la.user_id AS latest_approver_id,
            la.user_name AS latest_approver_name,
            coalesce(cr.has_rejection, false) AS has_current_rejection
       FROM manual_runs mr
       JOIN run_manual_criteria mc ON mc.run_id = mr.run_id
       LEFT JOIN latest_approval la ON la.run_id = mr.run_id
       LEFT JOIN current_rejections cr ON cr.run_id = mr.run_id
      ORDER BY mr.seq DESC, mc.criterion_id`,
    [projectId, releaseIds, stageNames],
  );
  for (const r of rows) {
    const key = `${r.release_id}|${r.stage}|${r.service}|${r.criterion_id}`;
    const entry = evaluateManualRunApproval({
      runId: r.run_id,
      outcome: r.outcome,
      uploaderId: r.uploader_id,
      uploaderName: r.uploader_name,
      receivedAt: r.received_at,
      runApproval: r.approval,
      latestDecision: r.latest_decision,
      latestApproverId: r.latest_approver_id,
      latestApproverName: r.latest_approver_name,
      hasCurrentRejection: r.has_current_rejection === true,
    });
    const list = map.get(key);
    if (list) list.push(entry);
    else map.set(key, [entry]);
  }
  return map;
}

/**
 * Batch criteria evaluation for `evaluateReleases` (src/stages.ts): reads only the database (works inside a
 * transaction under `SELECT ... FOR UPDATE` on the release row). Returns a map keyed by `${releaseId}|${stageName}`.
 */
export async function evaluateReleasesCriteria(
  db: Queryable,
  projectId: string,
  releases: readonly ReleaseRow[],
  stageNames: readonly string[],
): Promise<Map<string, StageCriteriaEvaluation>> {
  const out = new Map<string, StageCriteriaEvaluation>();
  if (releases.length === 0 || stageNames.length === 0) return out;
  const releaseIds = releases.map((r) => r.id as string);

  const [gateRes, manualMap] = await Promise.all([
    db.query<{
      release_id: string;
      service: string;
      digest: string;
      stage: string;
      run_id: string;
      has_criteria_doc: boolean;
    }>(
      `WITH rel AS (
         SELECT r.id AS release_id, r.commit_sha, b.service, b.digest
           FROM releases r, jsonb_to_recordset(r.builds) AS b(service text, digest text)
          WHERE r.project_id = $1 AND r.id = ANY($2::uuid[])
       )
       SELECT DISTINCT ON (rel.release_id, rel.service, x.stage)
              rel.release_id, rel.service, rel.digest, x.stage, x.id AS run_id,
              EXISTS (
                SELECT 1 FROM run_files f
                 WHERE f.run_id = x.id AND f.role = 'document' AND f.schema = $4
              ) AS has_criteria_doc
         FROM rel
         JOIN runs x ON x.project_id = $1
                    AND x.service = rel.service
                    AND x.build_digest = rel.digest
                    AND x.commit_sha = rel.commit_sha
                    AND x.stage = ANY($3::text[])
                    AND x.kind = 'gate'
        ORDER BY rel.release_id, rel.service, x.stage, x.seq DESC`,
      [projectId, releaseIds, stageNames, CRITERIA_SCHEMA],
    ),
    loadManualEvidenceMap(db, projectId, releaseIds, stageNames),
  ]);

  const gateByKey = new Map<string, { runId: string; hasCriteriaDoc: boolean }>();
  const criteriaRunIds = new Set<string>();
  for (const g of gateRes.rows) {
    gateByKey.set(`${g.release_id}|${g.stage}|${g.service}`, {
      runId: g.run_id,
      hasCriteriaDoc: g.has_criteria_doc === true,
    });
    if (g.has_criteria_doc) criteriaRunIds.add(g.run_id);
  }

  const criteriaByRun = new Map<string, Array<{ id: string; status: CriterionStatus; state: CriterionState }>>();
  if (criteriaRunIds.size > 0) {
    const critRes = await db.query<{
      run_id: string;
      criterion_id: string;
      status: CriterionStatus;
      state: CriterionState;
    }>(
      `SELECT run_id, criterion_id, status, state
         FROM run_criteria
        WHERE run_id = ANY($1::uuid[])
        ORDER BY run_id, story, criterion_id`,
      [[...criteriaRunIds]],
    );
    for (const c of critRes.rows) {
      const list = criteriaByRun.get(c.run_id);
      const item = { id: c.criterion_id, status: c.status, state: c.state };
      if (list) list.push(item);
      else criteriaByRun.set(c.run_id, [item]);
    }
  }

  for (const release of releases) {
    const builds = release.builds as BuildRef[];
    for (const stageName of stageNames) {
      const inputs: StageServiceCriteriaInput[] = builds.map((b) => {
        const gate = gateByKey.get(`${release.id}|${stageName}|${b.service}`);
        return {
          service: b.service,
          digest: b.digest,
          gateRunId: gate?.runId ?? null,
          hasCriteriaDoc: gate?.hasCriteriaDoc ?? false,
          criteria: gate?.hasCriteriaDoc ? (criteriaByRun.get(gate.runId) ?? []) : [],
        };
      });
      const evaluation = evaluateStageCriteria(
        stageName,
        inputs,
        (service, criterionId) => manualMap.get(`${release.id}|${stageName}|${service}|${criterionId}`) ?? [],
      );
      out.set(`${release.id}|${stageName}`, evaluation);
    }
  }
  return out;
}

/** Loads the stored `vgate.criteria/1` document for a run: inline from `run_files.parsed`, or from storage if large. */
async function readStoredCriteriaDoc(
  storage: Storage,
  row: { criteria_sha256: string | null; criteria_parsed: unknown; criteria_truncated: boolean | null },
): Promise<CriteriaDocument | null> {
  if (!row.criteria_sha256) return null;
  if (!row.criteria_truncated && row.criteria_parsed) return row.criteria_parsed as CriteriaDocument;
  const text = await storage.readText(blobKey(row.criteria_sha256));
  return unwrapDocument(JSON.parse(text)) as CriteriaDocument;
}

export interface CriterionJson extends CriterionResult {
  manualEvidence?: ManualEvidenceJson[];
}

export interface CriteriaStoryJson {
  story: string;
  title: string;
  ticket: string | null;
  url: string | null;
  file: string | null;
  criteria: CriterionJson[];
}

export interface ServiceCriteriaJson {
  service: string;
  runId: string | null;
  commitSha: string | null;
  digest: string | null;
  at: string | null;
  summary: CriteriaSummary;
  stories: CriteriaStoryJson[];
  unknown: Array<{ id: string; test: string }>;
}

function formatStories(
  stories: readonly StoryResult[],
  manualFor?: (criterionId: string) => ManualEvidenceJson[],
): CriteriaStoryJson[] {
  return stories.map((s) => ({
    story: s.story,
    title: s.title,
    ticket: s.ticket ?? null,
    url: s.url ?? null,
    file: s.file ?? null,
    criteria: s.criteria.map((c): CriterionJson => {
      const base: CriterionJson = {
        id: c.id,
        status: c.status,
        verifiedBy: c.verifiedBy,
        reason: c.reason ?? null,
        given: c.given,
        when: c.when,
        then: c.then,
        priority: c.priority ?? null,
        state: c.state,
        tests: c.tests.map((t) => ({ title: t.title, file: t.file ?? null, outcome: t.outcome })),
      };
      if (manualFor && c.state === 'manual') base.manualEvidence = manualFor(c.id);
      return base;
    }),
  }));
}

/** GET /projects/{slug}/criteria?branch=&service= */
export async function loadProjectCriteria(
  db: Queryable,
  storage: Storage,
  projectId: string,
  branch: string,
  service?: string,
): Promise<{ branch: string; services: ServiceCriteriaJson[]; totals: CriteriaSummary }> {
  const { rows } = await db.query<Row>(
    `SELECT DISTINCT ON (r.service)
            r.id, r.service, r.commit_sha, r.build_digest, r.received_at,
            f.sha256 AS criteria_sha256, f.parsed AS criteria_parsed, f.document_truncated AS criteria_truncated
       FROM runs r
       LEFT JOIN run_files f ON f.run_id = r.id AND f.role = 'document' AND f.schema = $4
      WHERE r.project_id = $1
        AND r.kind = 'gate'
        AND r.branch = $2
        AND r.service IS NOT NULL
        AND ($3::text IS NULL OR r.service = $3)
      ORDER BY r.service, r.seq DESC`,
    [projectId, branch, service ?? null, CRITERIA_SCHEMA],
  );
  const services: ServiceCriteriaJson[] = [];
  for (const row of rows) {
    const doc = await readStoredCriteriaDoc(storage, {
      criteria_sha256: row.criteria_sha256 ?? null,
      criteria_parsed: row.criteria_parsed ?? null,
      criteria_truncated: row.criteria_truncated ?? null,
    });
    services.push({
      service: row.service as string,
      runId: row.id as string,
      commitSha: (row.commit_sha as string | null) ?? null,
      digest: (row.build_digest as string | null) ?? null,
      at: iso(row.received_at as Date),
      summary: doc ? doc.summary : emptySummary(),
      stories: doc ? formatStories(doc.stories) : [],
      unknown: doc ? doc.unknown : [],
    });
  }
  return { branch, services, totals: sumSummaries(services.map((s) => s.summary)) };
}

export interface StageCriteriaJson {
  stage: string;
  required: boolean;
  met: boolean;
  services: ServiceCriteriaJson[];
  reasons: string[];
}

/** GET /projects/{slug}/releases/{version}/criteria?stage= */
export async function loadReleaseCriteria(
  db: Queryable,
  storage: Storage,
  projectId: string,
  release: ReleaseRow,
  stages: readonly Stage[],
): Promise<{ version: string; stages: StageCriteriaJson[] }> {
  const builds = release.builds as BuildRef[];
  const stageNames = stages.map((s) => s.name);
  const [gateRes, manualMap] = await Promise.all([
    db.query<Row>(
      `WITH rel AS (
         SELECT b.service, b.digest
           FROM jsonb_to_recordset($2::text::jsonb) AS b(service text, digest text)
       )
       SELECT DISTINCT ON (rel.service, x.stage)
              rel.service, rel.digest, x.stage, x.id AS run_id, x.commit_sha, x.received_at,
              f.sha256 AS criteria_sha256, f.parsed AS criteria_parsed, f.document_truncated AS criteria_truncated
         FROM rel
         JOIN runs x ON x.project_id = $1
                    AND x.service = rel.service
                    AND x.build_digest = rel.digest
                    AND x.commit_sha = $5
                    AND x.stage = ANY($3::text[])
                    AND x.kind = 'gate'
         LEFT JOIN run_files f ON f.run_id = x.id AND f.role = 'document' AND f.schema = $4
        ORDER BY rel.service, x.stage, x.seq DESC`,
      [projectId, JSON.stringify(builds), stageNames, CRITERIA_SCHEMA, release.commit_sha],
    ),
    loadManualEvidenceMap(db, projectId, [release.id as string], stageNames),
  ]);

  const gateByKey = new Map<string, Row>();
  for (const r of gateRes.rows) gateByKey.set(`${r.stage}|${r.service}`, r);

  const stageResults: StageCriteriaJson[] = [];
  for (const stage of stages) {
    const serviceViews: ServiceCriteriaJson[] = [];
    const evalInputs: StageServiceCriteriaInput[] = [];
    for (const build of builds) {
      const gate = gateByKey.get(`${stage.name}|${build.service}`);
      if (!gate) {
        serviceViews.push({
          service: build.service,
          runId: null,
          commitSha: null,
          digest: build.digest,
          at: null,
          summary: emptySummary(),
          stories: [],
          unknown: [],
        });
        evalInputs.push({
          service: build.service,
          digest: build.digest,
          gateRunId: null,
          hasCriteriaDoc: false,
          criteria: [],
        });
        continue;
      }
      const doc = await readStoredCriteriaDoc(storage, {
        criteria_sha256: gate.criteria_sha256 ?? null,
        criteria_parsed: gate.criteria_parsed ?? null,
        criteria_truncated: gate.criteria_truncated ?? null,
      });
      serviceViews.push({
        service: build.service,
        runId: gate.run_id as string,
        commitSha: (gate.commit_sha as string | null) ?? null,
        digest: build.digest,
        at: iso(gate.received_at as Date),
        summary: doc ? doc.summary : emptySummary(),
        stories: doc
          ? formatStories(
              doc.stories,
              (criterionId) => manualMap.get(`${release.id}|${stage.name}|${build.service}|${criterionId}`) ?? [],
            )
          : [],
        unknown: doc ? doc.unknown : [],
      });
      evalInputs.push({
        service: build.service,
        digest: build.digest,
        gateRunId: gate.run_id as string,
        hasCriteriaDoc: doc !== null,
        criteria: doc
          ? doc.stories.flatMap((s) => s.criteria.map((c) => ({ id: c.id, status: c.status, state: c.state })))
          : [],
      });
    }
    const evaluation = evaluateStageCriteria(
      stage.name,
      evalInputs,
      (service, criterionId) => manualMap.get(`${release.id}|${stage.name}|${service}|${criterionId}`) ?? [],
    );
    stageResults.push({
      stage: stage.name,
      required: stage.requireCriteria,
      met: evaluation.met,
      services: serviceViews,
      reasons: evaluation.reasons,
    });
  }
  return { version: release.version as string, stages: stageResults };
}
