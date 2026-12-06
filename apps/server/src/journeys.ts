/**
 * Cross-service journeys (docs/journeys.md): the pure `requireJourneys` rule (shared by the release journeys view and
 * stage ladder promotion eligibility) and the queries that serve GET /projects/{slug}/journeys and
 * GET /projects/{slug}/releases/{version}/journeys.
 *
 * The server never recomputes a journey's verdict: a run's outcome is the one stored with the signed journey run (the
 * worse of the manifest's claim and the signed verdict.json's own word), and its members, edges and digests are the
 * block of that verdict, checked against the manifest before the run existed (src/bundles.ts validateJourneyBinding).
 *
 * Missing evidence never passes. A journey run counts for a release only when it is of the release's commit, at the
 * stage, not partial, and names for every member that is a service of the release exactly the release's digest, and
 * for every other member a digest at all.
 */
import type { Queryable, Row } from './db.ts';
import { iso } from './http.ts';
import type { BuildRef, ReleaseRow, Stage } from './stages.ts';

export interface JourneyMemberJson {
  name: string;
  service: string | null;
  image: string | null;
  digest: string | null;
}

export interface JourneyEdgeJson {
  from: string;
  dependency: string;
  to: string;
  contract: 'compatible' | 'breaking' | 'unknown';
  bytes: number | null;
}

export interface JourneyRunJson {
  journey: string;
  runId: string;
  commitSha: string | null;
  env: string;
  sealed: boolean;
  verdict: string;
  outcome: 'passed' | 'failed' | 'attention' | 'neutral';
  partial: boolean;
  at: string;
  members: JourneyMemberJson[];
  edges: JourneyEdgeJson[];
  notRun: string[];
}

export interface StageJourneyJson {
  journey: string;
  required: boolean;
  run: JourneyRunJson | null;
  reasons: string[];
}

export interface StageJourneysEvaluation {
  /** Every required journey has a counting run that passed. */
  met: boolean;
  /** A required journey's counting run failed: blocked rather than waiting. */
  blocked: boolean;
  /** Plain-words reasons why `met` is false (blocked ones first); empty when `met` is true. */
  reasons: string[];
  /** The counting runs of the required journeys: what promoting out of the stage freezes. */
  runIds: string[];
  journeys: StageJourneyJson[];
}

/** Candidate runs kept per (release, stage, journey): a flood of newer runs can only hide older ones (fails closed). */
const CANDIDATES_PER_JOURNEY = 50;

/**
 * Why a journey run does not count for a release (empty when it does): partial, or a member of the release's services on
 * another digest than the release's, or any other member without a digest.
 */
export function whyNotCounted(run: JourneyRunJson, stageName: string, builds: readonly BuildRef[]): string[] {
  const at = `${run.journey} at ${stageName}`;
  const digestOf = new Map(builds.map((b) => [b.service, b.digest]));
  const reasons: string[] = [];
  if (run.partial) {
    const bare = run.members.filter((m) => m.digest === null).map((m) => m.name);
    reasons.push(
      bare.length > 0
        ? `${at} is partial: ${bare.join(', ')} ran without a build digest, and a partial run never counts`
        : `${at} is partial: it left gate steps out, and a partial run never counts`,
    );
  }
  for (const m of run.members) {
    const released = m.service !== null ? digestOf.get(m.service) : undefined;
    if (released !== undefined) {
      if (m.digest === null) reasons.push(`${at} ran ${m.name} without a build digest, not the release's ${released}`);
      else if (m.digest !== released) reasons.push(`${at} ran ${m.name} on ${m.digest} not the release's ${released}`);
    } else if (m.digest === null && !run.partial) {
      reasons.push(`${at} ran ${m.name} without a build digest`);
    }
  }
  return reasons;
}

/**
 * Pure `requireJourneys` rule (docs/journeys.md): for each journey a stage requires, the newest completed journey run of
 * the release commit at the stage that counts for the release must have passed. `candidates` holds, per journey, the
 * completed journey runs of the release commit at this stage, newest first. A journey with no counting run keeps the
 * stage waiting (never met); a counting run that failed blocks it. Journeys that ran at the stage without being required
 * are listed too, with the same judgement, and never change `met`.
 */
export function evaluateStageJourneys(
  stageName: string,
  required: readonly string[],
  builds: readonly BuildRef[],
  candidates: ReadonlyMap<string, readonly JourneyRunJson[]>,
): StageJourneysEvaluation {
  const names = [...required, ...[...candidates.keys()].filter((n) => !required.includes(n)).sort()];
  const journeys: StageJourneyJson[] = [];
  const blockedReasons: string[] = [];
  const waitingReasons: string[] = [];
  const runIds = new Set<string>();

  for (const name of names) {
    const isRequired = required.includes(name);
    const runs = candidates.get(name) ?? [];
    const why = new Map(runs.map((r) => [r.runId, whyNotCounted(r, stageName, builds)]));
    const counting = runs.find((r) => why.get(r.runId)!.length === 0) ?? null;
    const reasons: string[] = [];
    let failed = false;
    if (counting === null) {
      reasons.push(
        ...(runs.length === 0
          ? [`${name} has no journey run of the release commit at ${stageName}`]
          : why.get(runs[0].runId)!),
      );
    } else if (counting.outcome === 'failed') {
      failed = true;
      reasons.push(`${name} failed at ${stageName}`);
    } else if (counting.outcome !== 'passed') {
      reasons.push(
        counting.outcome === 'attention'
          ? `${name} at ${stageName} needs attention (${counting.verdict}); it has not passed`
          : `${name} at ${stageName} judged nothing (${counting.verdict}); it has not passed`,
      );
    }
    if (isRequired) {
      if (counting !== null) runIds.add(counting.runId);
      (failed ? blockedReasons : waitingReasons).push(...reasons);
    }
    journeys.push({ journey: name, required: isRequired, run: counting, reasons });
  }

  const reasons = [...blockedReasons, ...waitingReasons];
  return { met: reasons.length === 0, blocked: blockedReasons.length > 0, reasons, runIds: [...runIds], journeys };
}

const asArray = <T>(value: unknown): T[] => {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? (value as T[]) : [];
};

/** Turns journey run rows (runs joined with run_journeys) and their member rows into the API's shape. */
async function journeyRuns(db: Queryable, rows: readonly Row[]): Promise<Map<string, JourneyRunJson>> {
  const out = new Map<string, JourneyRunJson>();
  if (rows.length === 0) return out;
  const memberRows = await db.query(
    `SELECT run_id, name, service, image, digest FROM run_journey_members
      WHERE run_id = ANY($1::uuid[]) ORDER BY run_id, ord`,
    [rows.map((r) => r.run_id as string)],
  );
  const members = new Map<string, JourneyMemberJson[]>();
  for (const m of memberRows.rows) {
    const list = members.get(m.run_id as string) ?? [];
    list.push({
      name: m.name as string,
      service: (m.service as string | null) ?? null,
      image: (m.image as string | null) ?? null,
      digest: (m.digest as string | null) ?? null,
    });
    members.set(m.run_id as string, list);
  }
  for (const r of rows) {
    out.set(r.run_id as string, {
      journey: r.journey as string,
      runId: r.run_id as string,
      commitSha: (r.commit_sha as string | null) ?? null,
      env: r.env as string,
      sealed: r.sealed === true,
      verdict: r.verdict as string,
      outcome: r.outcome as JourneyRunJson['outcome'],
      partial: r.partial === true,
      at: iso(r.received_at as Date)!,
      members: members.get(r.run_id as string) ?? [],
      edges: asArray<JourneyEdgeJson>(r.edges),
      notRun: asArray<string>(r.not_run),
    });
  }
  return out;
}

/** GET /projects/{slug}/journeys?branch=&journey= */
export async function loadProjectJourneys(
  db: Queryable,
  projectId: string,
  branch: string,
  journey?: string,
): Promise<{ branch: string; journeys: JourneyRunJson[] }> {
  const { rows } = await db.query(
    // runs.service is the journey's name (validateJourneyBinding), so the partial index on it serves DISTINCT ON.
    `SELECT DISTINCT ON (x.service)
            x.id AS run_id, x.commit_sha, x.verdict, x.outcome, x.received_at,
            j.journey, j.env, j.sealed, j.partial, j.edges, j.not_run
       FROM runs x
       JOIN run_journeys j ON j.run_id = x.id
      WHERE x.project_id = $1
        AND x.kind = 'journey'
        AND x.service IS NOT NULL
        AND x.branch = $2
        AND ($3::text IS NULL OR x.service = $3)
      ORDER BY x.service, x.seq DESC`,
    [projectId, branch, journey ?? null],
  );
  const runs = await journeyRuns(db, rows);
  return { branch, journeys: rows.map((r) => runs.get(r.run_id as string)!) };
}

/**
 * The journey runs of each release's commit at each of the stages, newest first per journey, keyed by
 * `${releaseId}|${stage}`. Reads only the database (works inside a transaction under `SELECT ... FOR UPDATE`).
 */
async function loadCandidates(
  db: Queryable,
  projectId: string,
  releases: readonly ReleaseRow[],
  stageNames: readonly string[],
): Promise<Map<string, Map<string, JourneyRunJson[]>>> {
  const out = new Map<string, Map<string, JourneyRunJson[]>>();
  if (releases.length === 0 || stageNames.length === 0) return out;
  const { rows } = await db.query(
    `WITH rel AS (
       SELECT r.id AS release_id, r.commit_sha
         FROM releases r
        WHERE r.project_id = $1 AND r.id = ANY($2::uuid[])
     ),
     cand AS (
       SELECT rel.release_id, x.id AS run_id, x.stage, x.seq, x.commit_sha, x.verdict, x.outcome, x.received_at,
              j.journey, j.env, j.sealed, j.partial, j.edges, j.not_run,
              row_number() OVER (PARTITION BY rel.release_id, x.stage, j.journey ORDER BY x.seq DESC) AS rn
         FROM rel
         JOIN runs x ON x.project_id = $1
                    AND x.kind = 'journey'
                    AND x.commit_sha = rel.commit_sha
                    AND x.stage = ANY($3::text[])
         JOIN run_journeys j ON j.run_id = x.id
     )
     SELECT * FROM cand WHERE rn <= $4 ORDER BY release_id, stage, journey, seq DESC`,
    [projectId, releases.map((r) => r.id as string), stageNames, CANDIDATES_PER_JOURNEY],
  );
  const runs = await journeyRuns(db, rows);
  for (const r of rows) {
    const key = `${r.release_id}|${r.stage}`;
    const byJourney = out.get(key) ?? new Map<string, JourneyRunJson[]>();
    const list = byJourney.get(r.journey as string) ?? [];
    list.push(runs.get(r.run_id as string)!);
    byJourney.set(r.journey as string, list);
    out.set(key, byJourney);
  }
  return out;
}

/**
 * The `requireJourneys` evaluation of each release at each of the stages, keyed by `${releaseId}|${stage}`: what
 * `evaluateReleases` (src/stages.ts) and the release journeys view both read, so they can never disagree.
 */
export async function evaluateReleasesJourneys(
  db: Queryable,
  projectId: string,
  releases: readonly ReleaseRow[],
  stages: readonly Pick<Stage, 'name' | 'requireJourneys'>[],
): Promise<Map<string, StageJourneysEvaluation>> {
  const out = new Map<string, StageJourneysEvaluation>();
  const candidates = await loadCandidates(
    db,
    projectId,
    releases,
    stages.map((s) => s.name),
  );
  const none = new Map<string, JourneyRunJson[]>();
  for (const release of releases)
    for (const stage of stages)
      out.set(
        `${release.id}|${stage.name}`,
        evaluateStageJourneys(
          stage.name,
          stage.requireJourneys,
          release.builds as BuildRef[],
          candidates.get(`${release.id}|${stage.name}`) ?? none,
        ),
      );
  return out;
}

export interface StageJourneysJson {
  stage: string;
  required: string[];
  met: boolean;
  journeys: StageJourneyJson[];
  reasons: string[];
}

/** GET /projects/{slug}/releases/{version}/journeys?stage= */
export async function loadReleaseJourneys(
  db: Queryable,
  projectId: string,
  release: ReleaseRow,
  stages: readonly Stage[],
): Promise<{ version: string; stages: StageJourneysJson[] }> {
  const evaluations = await evaluateReleasesJourneys(db, projectId, [release], stages);
  return {
    version: release.version as string,
    stages: stages.map((stage) => {
      const e = evaluations.get(`${release.id}|${stage.name}`)!;
      return {
        stage: stage.name,
        required: stage.requireJourneys,
        met: e.met,
        journeys: e.journeys,
        reasons: e.reasons,
      };
    }),
  };
}
