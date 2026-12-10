/**
 * Evidence bundles (docs/architecture-platform.md, "Upload protocol"): pending bundles, content-addressed blobs, and
 * the step that turns a complete bundle into a run. The server never computes a verdict; it only refuses to show a
 * better one than the evidence itself states (crossCheck).
 */
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { outcomeOf, type BundleManifest, type Outcome } from '../../../packages/schema/bundle.ts';
import {
  CHECK_KINDS,
  CHECKS,
  checkKindOf,
  checkOutcome,
  checkVerdict,
  type CheckKind,
} from '../../../packages/schema/checks.ts';
import {
  CRITERIA_SCHEMA,
  sameSummary,
  validateCriteriaDocument,
  type CriteriaDocument,
  type CriteriaSummary,
} from '../../../packages/schema/criteria.ts';
import {
  isPartial,
  journeyMismatch,
  validateJourneyBlock,
  type JourneyVerdictBlock,
} from '../../../packages/schema/journey.ts';
import { canonicalJson } from '../../../packages/verification/signing.ts';
import { appendAudit, type Actor } from './audit.ts';
import { createPool, LOCKS, transaction, type Db, type Queryable, type Tx } from './db.ts';
import { badRequest, conflict, HttpError, tooLarge, unprocessable } from './errors.ts';
import type { Notifier, NotificationPayload } from './notify.ts';
import { blobKey, type Storage } from './storage.ts';
import { autoVerify, loadPolicy } from './agents.ts';
import { enqueueGithubStatus } from './github.ts';
import { Semaphore } from './http.ts';
import { log } from './log.ts';

export const OUTCOME_RANK: Record<Outcome, number> = { passed: 0, neutral: 1, attention: 2, failed: 3 };
export const worse = (a: Outcome, b: Outcome): Outcome => (OUTCOME_RANK[b] > OUTCOME_RANK[a] ? b : a);

/** Where each vgate evidence document keeps its own verdict word. Other document schemas carry none. */
const VERDICT_FIELD: Record<string, 'verdict' | 'decision'> = {
  'vgate.verdict/1': 'verdict',
  'vgate.resources/1': 'verdict',
  // load, dast and invariants (packages/schema/checks.ts): read by checkVerdict, never by the verdict word alone.
  'vgate.load/1': 'verdict',
  'vgate.dast/1': 'verdict',
  'vgate.invariants/1': 'verdict',
  'vgate.mutation/1': 'verdict',
  'vgate.migrations/1': 'verdict',
  'vgate.canary/1': 'verdict',
  'vgate.guard/1': 'decision',
  'vgate.decision/1': 'decision',
};

/** The agent evidence documents (docs/agents.md), whose outcome is not a single verdict word. */
export const VERIFICATION_SCHEMA = 'vgate.verification/1';
export const REPRODUCTION_SCHEMA = 'vgate.reproduction/1';

/** A test the runner re-ran that fails on the head and passes on the base: a regression the change introduced. */
const isRegression = (t: unknown): boolean =>
  typeof t === 'object' &&
  t !== null &&
  (t as { head?: unknown }).head === 'fail' &&
  (t as { base?: unknown }).base === 'pass';

/**
 * What a document says, as an outcome; null when its schema carries no verdict.
 * - vgate.verification/1: PASS is passed; PASS+NOTES is attention (notes for a person); FAIL is failed only when it is
 *   evidence-backed: `evidenceBacked` and at least one test the runner re-ran fails on the head and passes on the base
 *   (rule 2). A FAIL without that is attention, never a block. Anything else is attention.
 * - vgate.reproduction/1: not a verdict on a change. Reproduced is attention (a person looks); not reproduced is
 *   neutral; anything else is attention.
 * - vgate.load/1, vgate.dast/1, vgate.invariants/1: checkVerdict, fail-closed. A verdict this version does not know,
 *   a missing findings list or a payload that is not an object is attention at best (never passed, never no verdict),
 *   and a `block` finding makes it failed whatever the verdict word says.
 * - every other vgate document: its verdict word (outcomeOf).
 */
export function documentOutcome(schema: string, payload: unknown): Outcome | null {
  const p = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>;
  if (checkKindOf(schema) !== undefined) return checkOutcome(checkVerdict(p));
  if (schema === VERIFICATION_SCHEMA) {
    const backed = p.evidenceBacked === true && Array.isArray(p.tests) && p.tests.some(isRegression);
    if (p.verdict === 'PASS') return 'passed';
    if (p.verdict === 'FAIL' && backed) return 'failed';
    return 'attention';
  }
  if (schema === REPRODUCTION_SCHEMA) return p.reproduced === false ? 'neutral' : 'attention';
  const word = documentVerdict(schema, payload);
  return word === null ? null : outcomeOf(word);
}

/** A document's own verdict word, or null when its schema carries none. */
export function documentVerdict(schema: string, payload: unknown): string | null {
  if (checkKindOf(schema) !== undefined)
    return checkVerdict(typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {});
  const field = VERDICT_FIELD[schema];
  if (!field || typeof payload !== 'object' || payload === null) return null;
  const value = (payload as Record<string, unknown>)[field];
  if (typeof value === 'string') return value;
  // Nested shapes (`{verdict: {verdict: 'fail'}}`) are read the same way.
  if (typeof value === 'object' && value !== null) {
    const inner = (value as Record<string, unknown>)[field];
    if (typeof inner === 'string') return inner;
  }
  return null;
}

/** A parsed document: its payload when it is a `{payload, signature}` envelope, else the object itself. */
export function unwrapDocument(value: unknown): unknown {
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'payload' in value &&
    'signature' in value &&
    typeof (value as { signature: unknown }).signature === 'object'
  )
    return (value as { payload: unknown }).payload;
  return value;
}

const AGENT_SCHEMAS = [VERIFICATION_SCHEMA, REPRODUCTION_SCHEMA];

/** The job an agent document answers: `job` is `{id}`, as in the manifest; any other shape answers none. */
function agentJobOf(payload: unknown): string | null {
  const job = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).job : null;
  if (typeof job === 'object' && job !== null && !Array.isArray(job)) {
    const id = (job as { id?: unknown }).id;
    if (typeof id === 'string') return id.toLowerCase();
  }
  return null;
}

export interface ParsedDocument {
  path: string;
  /** The schema the manifest declared for it. */
  schema: string;
  /** The parsed payload; undefined when the bytes are not JSON. */
  payload: unknown;
}

/**
 * Cross-checks a manifest against its documents.
 * - For `verification` and `reproduction` bundles, the run outcome is derived ONLY from the required document's
 *   `documentOutcome`, never from `manifest.outcome` (Rule 2: a verification FAIL counts only when backed by evidence in
 *   the document, and a reproduction is never `failed`). If the document's own `schema` differs from the declared
 *   schema, it is at least `attention` and the `job.id` check still applies.
 * - For all other kinds, the run's outcome is the worst of the manifest's claim, its own verdict word (except manual),
 *   and every document's verdict: a manifest can never make evidence look better than it is.
 */
export function crossCheck(
  manifest: Pick<BundleManifest, 'outcome' | 'verdict' | 'kind'> & { job?: { id: string } },
  documents: ParsedDocument[],
): { outcome: Outcome; problems: string[] } {
  const problems: string[] = [];
  const agentKind = manifest.kind === 'verification' || manifest.kind === 'reproduction';

  if (agentKind) {
    const requiredSchema = manifest.kind === 'verification' ? VERIFICATION_SCHEMA : REPRODUCTION_SCHEMA;
    const required = documents.filter((d) => d.schema === requiredSchema);
    if (required.length !== 1) {
      problems.push(
        `A ${manifest.kind} bundle must carry exactly one ${requiredSchema} document (found ${required.length}).`,
      );
      return { outcome: 'attention', problems };
    }
    const doc = required[0];
    if (doc.payload === undefined) {
      problems.push(`${doc.path} is not valid JSON.`);
      return { outcome: 'attention', problems };
    }
    const inner = (doc.payload as Record<string, unknown> | null)?.schema;
    const schemaMismatch = inner !== undefined && inner !== doc.schema;
    if (schemaMismatch) problems.push(`${doc.path} is declared as ${doc.schema} but says it is ${String(inner)}.`);
    let jobMismatch = false;
    if (manifest.job && agentJobOf(doc.payload) !== manifest.job.id.toLowerCase()) {
      problems.push(`${doc.path} answers another job than the manifest's ${manifest.job.id}.`);
      jobMismatch = true;
    }
    const said = documentOutcome(requiredSchema, doc.payload) ?? 'attention';
    let outcome: Outcome = said;
    if (schemaMismatch || jobMismatch) outcome = worse(outcome, 'attention');
    if (said !== manifest.outcome) {
      const word = (doc.payload as Record<string, unknown>).verdict;
      problems.push(
        `${doc.path} says ${word === undefined ? requiredSchema : JSON.stringify(word)} (${said}), but the manifest says ${manifest.outcome}.`,
      );
    }
    for (const extra of documents) {
      if (extra === doc) continue;
      if (extra.payload === undefined) {
        problems.push(`${extra.path} is not valid JSON.`);
        continue;
      }
      const extraInner = (extra.payload as Record<string, unknown> | null)?.schema;
      if (extraInner !== undefined && extraInner !== extra.schema) {
        problems.push(`${extra.path} is declared as ${extra.schema} but says it is ${String(extraInner)}.`);
      }
    }
    return { outcome, problems };
  }

  let outcome: Outcome = manifest.outcome;
  // A load, dast or invariants bundle stands on its report: exactly one document of that kind's schema. None (or only
  // unrelated ones) proves nothing, and two could hide the worse behind the better.
  if ((CHECK_KINDS as readonly string[]).includes(manifest.kind)) {
    const wanted = CHECKS[manifest.kind as CheckKind].schema;
    const found = documents.filter((d) => d.schema === wanted).length;
    if (found !== 1) {
      problems.push(`A ${manifest.kind} bundle must carry exactly one ${wanted} document (found ${found}).`);
      outcome = worse(outcome, 'attention');
    }
  }
  if (manifest.kind !== 'manual') {
    const own = outcomeOf(manifest.verdict);
    if (OUTCOME_RANK[own] > OUTCOME_RANK[manifest.outcome]) {
      problems.push(
        `The manifest says ${manifest.outcome}, but its own verdict ${JSON.stringify(manifest.verdict)} means ${own}.`,
      );
      outcome = worse(outcome, own);
    }
  }
  for (const doc of documents) {
    if (doc.payload === undefined) {
      problems.push(`${doc.path} is not valid JSON.`);
      // Evidence that should carry a verdict but cannot be read is never a pass.
      if (VERDICT_FIELD[doc.schema] || AGENT_SCHEMAS.includes(doc.schema)) outcome = worse(outcome, 'attention');
      continue;
    }
    const declared = (doc.payload as Record<string, unknown> | null)?.schema;
    const schemaMismatch = declared !== undefined && declared !== doc.schema;
    if (schemaMismatch) {
      problems.push(`${doc.path} is declared as ${doc.schema} but says it is ${String(declared)}.`);
      outcome = worse(outcome, 'attention');
    }
    const schemas = schemaMismatch && typeof declared === 'string' ? [doc.schema, declared] : [doc.schema];
    if (schemas.some((s) => AGENT_SCHEMAS.includes(s)) && manifest.job) {
      if (agentJobOf(doc.payload) !== manifest.job.id.toLowerCase()) {
        problems.push(`${doc.path} answers another job than the manifest's ${manifest.job.id}.`);
        outcome = worse(outcome, 'attention');
      }
    }
    for (const schema of schemas) {
      const said = documentOutcome(schema, doc.payload);
      if (said === null) continue;
      if (OUTCOME_RANK[said] > OUTCOME_RANK[manifest.outcome]) {
        const word = documentVerdict(schema, doc.payload) ?? (doc.payload as Record<string, unknown>).verdict;
        problems.push(
          `${doc.path} says ${word === undefined ? schema : JSON.stringify(word)} (${said}), but the manifest says ${manifest.outcome}.`,
        );
        outcome = worse(outcome, said);
      }
    }
  }
  return { outcome, problems };
}

export interface BundleState {
  bundleId: string;
  state: 'pending' | 'complete';
  missing: string[];
  runId: string | null;
}

/**
 * Whether a listed hash (`bb`, of bundle `b`) is proven for the bundle's project: its bytes were uploaded to this
 * bundle and are still stored, or a completed run of the same project already holds it at the size this manifest
 * lists. Global presence in storage never counts. A receipt whose blob row the collector removed since (its marking
 * snapshot can predate the bundle) counts as missing, so the client uploads the bytes again instead of the bundle
 * being stuck until it expires (formal/BundleProtocol.tla, NoStuckReceipt).
 */
export const PROVEN = `((bb.received_at IS NOT NULL AND EXISTS (SELECT 1 FROM blobs bl WHERE bl.sha256 = bb.sha256)) OR EXISTS (
    SELECT 1 FROM run_files f JOIN runs r ON r.id = f.run_id WHERE f.sha256 = bb.sha256 AND f.size = bb.size AND r.project_id = b.project_id))`;

/** Clears receipts whose blob row is gone (see PROVEN): the bundle's missing list then names them again. */
export async function dropStaleReceipts(db: Queryable, bundleId: string): Promise<void> {
  await db.query(
    `UPDATE bundle_blobs bb SET received_at = NULL
      WHERE bb.bundle_id = $1 AND bb.received_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM blobs bl WHERE bl.sha256 = bb.sha256)`,
    [bundleId],
  );
}

export async function bundleState(db: Queryable, bundleId: string): Promise<BundleState> {
  const { rows } = await db.query(
    `SELECT b.state, r.id AS run_id,
            coalesce((SELECT array_agg(bb.sha256 ORDER BY bb.sha256) FROM bundle_blobs bb
                       WHERE bb.bundle_id = b.id AND NOT ${PROVEN}),
                     '{}') AS missing
       FROM bundles b LEFT JOIN runs r ON r.bundle_id = b.id WHERE b.id = $1`,
    [bundleId],
  );
  const row = rows[0];
  return {
    bundleId,
    state: row.state,
    missing: row.state === 'complete' ? [] : row.missing,
    runId: row.run_id ?? null,
  };
}

export interface NewBundle {
  manifest: BundleManifest;
  projectId: string;
  signature: unknown | null;
  runnerId: string | null;
  uploaderId: string | null;
  /**
   * The runner's signature over the upload request, with what it covers (`POST /api/v1/bundles <date> <body sha256>`):
   * kept so `vgate evidence verify` can check it later. Null for a manual bundle.
   */
  upload?: { keyId: string; date: string; bodySha256: string; signature: string } | null;
}

/** What the server parses per bundle: bounded, so a manifest cannot make it hold gigabytes of JSON. */
export const DOCUMENT_LIMITS = {
  maxDocuments: 64,
  maxTotalBytes: 32 * 1024 * 1024,
  /** Documents up to this size are kept parsed for RunDetail; larger ones are read through the file URL. */
  inlineBytes: 256 * 1024,
} as const;

/** Problems with a manifest's documents beyond validateManifest's (422). */
export function documentProblems(m: BundleManifest): string[] {
  const problems: string[] = [];
  if (m.documents.length > DOCUMENT_LIMITS.maxDocuments)
    problems.push(`a bundle holds at most ${DOCUMENT_LIMITS.maxDocuments} documents`);
  const total = m.documents.reduce((sum, d) => sum + d.size, 0);
  if (total > DOCUMENT_LIMITS.maxTotalBytes)
    problems.push(`a bundle's documents total at most ${DOCUMENT_LIMITS.maxTotalBytes} bytes`);
  const seen = new Map<string, string>();
  for (const d of m.documents) {
    const other = seen.get(d.sha256);
    if (other) problems.push(`documents ${other} and ${d.path} are the same file; list it once`);
    else seen.set(d.sha256, d.path);
  }
  const criteriaDocs = m.documents.filter((d) => d.schema === CRITERIA_SCHEMA);
  if (criteriaDocs.length > 0 && !CRITERIA_KINDS.includes(m.kind))
    problems.push(`a ${CRITERIA_SCHEMA} document is only allowed in a gate or journey bundle`);
  if (criteriaDocs.length > 1) problems.push(`a ${m.kind} bundle may carry at most one ${CRITERIA_SCHEMA} document`);
  if (m.kind === 'journey') {
    const verdicts = m.documents.filter((d) => d.schema === VERDICT_SCHEMA).length;
    if (verdicts !== 1)
      problems.push(
        `a journey bundle must carry the signed ${VERDICT_SCHEMA} document (verdict.json) exactly once (found ${verdicts})`,
      );
  }
  return problems;
}

/** The bundle kinds that may carry a vgate.criteria/1 document: a service's gate, and a journey's (docs/journeys.md). */
const CRITERIA_KINDS: readonly string[] = ['gate', 'journey'];
const VERDICT_SCHEMA = 'vgate.verdict/1';
const FULL_COMMIT_RE = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const CRITERIA_SHA_RE = /^[0-9a-f]{64}$/;

interface LoadedDocument extends ParsedDocument {
  sha256: string;
  parsed: unknown;
  truncated: boolean;
  authorFamily: string | null;
  /** Full parsed JSON when the document is (or claims to be) vgate.criteria/1, even past inlineBytes. */
  fullCriteria: unknown;
}

/**
 * Validates the binding between a gate bundle's `vgate.criteria/1` document, its `vgate.verdict/1` document, and the
 * manifest (docs/criteria.md, "Evidence"). Throws 422 on any violation so a bundle can never become a run unless it
 * passes. Returns the validated CriteriaDocument when present, or null when the bundle carries no criteria.
 */
export function validateCriteriaBinding(
  manifest: Pick<BundleManifest, 'kind' | 'service' | 'commit'>,
  documents: readonly LoadedDocument[],
): CriteriaDocument | null {
  const isSchema = (d: LoadedDocument, target: string) =>
    d.schema === target ||
    (typeof d.payload === 'object' &&
      d.payload !== null &&
      !Array.isArray(d.payload) &&
      (d.payload as Record<string, unknown>).schema === target);

  const criteriaDocs = documents.filter((d) => isSchema(d, CRITERIA_SCHEMA));
  if (!CRITERIA_KINDS.includes(manifest.kind)) {
    if (criteriaDocs.length > 0)
      throw unprocessable(`A ${CRITERIA_SCHEMA} document is only allowed in a gate or journey bundle.`);
    return null;
  }
  const what = `A ${manifest.kind} bundle`;
  if (criteriaDocs.length > 1) throw unprocessable(`${what} may carry at most one ${CRITERIA_SCHEMA} document.`);

  const verdictDocs = documents.filter((d) => isSchema(d, 'vgate.verdict/1'));
  const verdictsWithCriteria = verdictDocs.filter((d) => {
    if (typeof d.payload !== 'object' || d.payload === null || Array.isArray(d.payload)) return false;
    const c = (d.payload as Record<string, unknown>).criteria;
    return c !== undefined && c !== null;
  });

  if (criteriaDocs.length === 0) {
    if (verdictsWithCriteria.length > 0)
      throw unprocessable(`verdict.json records criteria, but the bundle carries no ${CRITERIA_SCHEMA} document.`);
    return null;
  }

  const cDoc = criteriaDocs[0];
  if (cDoc.schema !== CRITERIA_SCHEMA)
    throw unprocessable(`${cDoc.path} carries ${CRITERIA_SCHEMA} but is declared as ${cDoc.schema}.`);
  if (cDoc.fullCriteria === undefined) throw unprocessable(`${cDoc.path} is not valid JSON.`);
  const problems = validateCriteriaDocument(cDoc.fullCriteria);
  if (problems.length > 0) throw unprocessable('The criteria document is not valid.', problems);
  const criteria = cDoc.fullCriteria as CriteriaDocument;

  if (!manifest.service || criteria.service !== manifest.service)
    throw unprocessable(
      `criteria.json service (${criteria.service}) does not match manifest.service (${manifest.service ?? 'none'}).`,
    );
  if (
    criteria.commit === null ||
    manifest.commit.sha === null ||
    !FULL_COMMIT_RE.test(manifest.commit.sha) ||
    criteria.commit !== manifest.commit.sha
  )
    throw unprocessable('criteria.json commit must be a full commit SHA matching manifest.commit.sha.');

  if (verdictDocs.length === 0)
    throw unprocessable(`${what} carrying ${CRITERIA_SCHEMA} must also carry a vgate.verdict/1 document binding it.`);
  if (verdictDocs.length > 1)
    throw unprocessable(`${what} carrying ${CRITERIA_SCHEMA} must carry a single vgate.verdict/1 document.`);
  if (verdictsWithCriteria.length === 0) throw unprocessable('verdict.json does not bind criteria.json.');
  const vDoc = verdictDocs[0];
  if (vDoc.schema !== 'vgate.verdict/1')
    throw unprocessable(`${vDoc.path} carries vgate.verdict/1 but is declared as ${vDoc.schema}.`);
  const binding = (vDoc.payload as Record<string, unknown>).criteria;
  if (typeof binding !== 'object' || binding === null || Array.isArray(binding))
    throw unprocessable('verdict.json criteria binding must be an object with sha256 and summary.');
  const b = binding as Record<string, unknown>;
  if (typeof b.sha256 !== 'string' || !CRITERIA_SHA_RE.test(b.sha256) || b.sha256 !== cDoc.sha256)
    throw unprocessable('criteria.json SHA-256 does not match verdict.json.');
  if (
    typeof b.summary !== 'object' ||
    b.summary === null ||
    Array.isArray(b.summary) ||
    !sameSummary(criteria.summary, b.summary as CriteriaSummary)
  )
    throw unprocessable('criteria.json summary does not match verdict.json.');

  return criteria;
}

/** A journey run as stored: the verified block of its signed verdict, and whether it is partial (never counts). */
export interface JourneyRunBlock {
  block: JourneyVerdictBlock;
  partial: boolean;
}

/**
 * Validates a journey bundle against its signed `vgate.verdict/1` document (docs/journeys.md, "Evidence"). A journey
 * bundle must carry exactly one verdict document, whose `journey` block is valid, agrees with the manifest's block
 * (name, env, every member's name, service and digest) and names the manifest's service; anything else is 422, so a
 * bundle can never become a journey run on a block the signed verdict does not state. Any other kind carrying a
 * journey block in its verdict is refused as well. Returns null for a bundle that is not a journey bundle.
 */
export function validateJourneyBinding(
  manifest: Pick<BundleManifest, 'kind' | 'service' | 'journey' | 'commit'>,
  documents: readonly LoadedDocument[],
): JourneyRunBlock | null {
  const isVerdict = (d: LoadedDocument) =>
    d.schema === VERDICT_SCHEMA ||
    (typeof d.payload === 'object' &&
      d.payload !== null &&
      !Array.isArray(d.payload) &&
      (d.payload as Record<string, unknown>).schema === VERDICT_SCHEMA);
  const verdictDocs = documents.filter(isVerdict);

  if (manifest.kind !== 'journey') {
    const claims = verdictDocs.some((d) => {
      const p = d.payload as Record<string, unknown> | undefined;
      return typeof p === 'object' && p !== null && !Array.isArray(p) && p.journey !== undefined && p.journey !== null;
    });
    if (claims) throw unprocessable('A journey block in verdict.json is only allowed in a journey bundle.');
    return null;
  }

  if (manifest.journey === undefined) throw unprocessable('A journey bundle must name its journey (journey).');
  if (verdictDocs.length === 0)
    throw unprocessable(`A journey bundle must carry the signed ${VERDICT_SCHEMA} document (verdict.json).`);
  if (verdictDocs.length > 1)
    throw unprocessable(`A journey bundle must carry a single ${VERDICT_SCHEMA} document, not ${verdictDocs.length}.`);
  const vDoc = verdictDocs[0];
  if (vDoc.schema !== VERDICT_SCHEMA)
    throw unprocessable(`${vDoc.path} carries ${VERDICT_SCHEMA} but is declared as ${vDoc.schema}.`);
  if (typeof vDoc.payload !== 'object' || vDoc.payload === null || Array.isArray(vDoc.payload))
    throw unprocessable(`${vDoc.path} is not a JSON object.`);
  const verdict = vDoc.payload as Record<string, unknown>;
  // The verdict's own word decides the run's outcome (crossCheck); a verdict that states none must not leave the
  // manifest's claim standing alone.
  const word = documentVerdict(VERDICT_SCHEMA, verdict);
  if (verdict.schema !== VERDICT_SCHEMA || word === null || word === '')
    throw unprocessable('verdict.json states no verdict; a journey bundle needs the verdict it judged.');
  if (verdict.journey === undefined || verdict.journey === null)
    throw unprocessable('verdict.json carries no journey block; a journey bundle needs one.');
  const problems = validateJourneyBlock(verdict.journey);
  if (problems.length > 0) throw unprocessable("The verdict's journey block is not valid.", problems);
  const block = verdict.journey as JourneyVerdictBlock;
  const mismatch = journeyMismatch(manifest.journey, block);
  if (mismatch !== null)
    throw unprocessable(`The manifest's journey block does not match the signed verdict: ${mismatch}.`);
  if (manifest.service !== block.name)
    throw unprocessable(`manifest.service (${manifest.service ?? 'none'}) must be the journey's name (${block.name}).`);
  if (verdict.service !== undefined && verdict.service !== block.name)
    throw unprocessable(`verdict.json is for ${JSON.stringify(verdict.service)}, not the journey ${block.name}.`);
  // The commit the verdict judged must be the commit the run is filed under (requireJourneys counts by commit).
  const judged =
    typeof verdict.commit === 'object' && verdict.commit !== null
      ? (verdict.commit as Record<string, unknown>).sha
      : undefined;
  // A full SHA must equal the manifest's; a short one (an older verdict) must be its prefix.
  if (
    judged !== undefined &&
    judged !== null &&
    (typeof judged !== 'string' || judged.length < 7 || !(manifest.commit.sha ?? '').startsWith(judged))
  )
    throw unprocessable(
      `verdict.json judged commit ${String(judged)}, but the bundle is filed under ${manifest.commit.sha ?? 'no commit'}.`,
    );
  // Partial (never counts for a release): a member without a digest, or a run that left steps out (`--steps`), whatever
  // the manifest claims. Only a verdict that says `complete: true` ran every step.
  return { block, partial: isPartial(block) || verdict.complete !== true };
}

/** Stored bytes a project's bundles and runs reference (each blob once). */
export async function projectUsage(db: Queryable, projectId: string): Promise<number> {
  const { rows } = await db.query(
    `SELECT coalesce(sum(size), 0)::float8 AS bytes FROM (
       SELECT DISTINCT ON (bb.sha256) bb.size FROM bundle_blobs bb JOIN bundles b ON b.id = bb.bundle_id
        WHERE b.project_id = $1) s`,
    [projectId],
  );
  return Number(rows[0].bytes);
}

/**
 * Stores a pending bundle, or recognises the same one again. Returns whether it was created. A new bundle must fit
 * the project's storage quota (413) and its origin's limit of pending bundles (429).
 */
export async function createBundle(
  db: Db,
  input: NewBundle,
  limits: { projectQuotaBytes: number; maxPendingBundles: number },
  actor: Actor,
): Promise<{ created: boolean; state: BundleState }> {
  const canonical = canonicalJson(input.manifest);
  return transaction(db, async (tx) => {
    const inserted = await tx.query(
      `INSERT INTO bundles (id, project_id, manifest, manifest_canonical, signature, runner_id, uploader_id, upload_signature)
       VALUES ($1, $2, $3::text::jsonb, $4, $5::text::jsonb, $6, $7, $8::text::jsonb) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [
        input.manifest.id,
        input.projectId,
        canonical,
        canonical,
        input.signature === null ? null : JSON.stringify(input.signature),
        input.runnerId,
        input.uploaderId,
        input.upload ? JSON.stringify(input.upload) : null,
      ],
    );
    if (inserted.rows.length === 0) {
      const existing = (
        await tx.query('SELECT manifest_canonical, project_id, uploader_id FROM bundles WHERE id = $1 FOR UPDATE', [
          input.manifest.id,
        ])
      ).rows[0];
      const same =
        existing.manifest_canonical === canonical &&
        existing.project_id === input.projectId &&
        (existing.uploader_id ?? null) === input.uploaderId;
      if (!same) throw conflict('A different bundle with this id already exists.');
      await dropStaleReceipts(tx, input.manifest.id);
      return { created: false, state: await bundleState(tx, input.manifest.id) };
    }
    // One origin's pending bundles, counted under a lock per origin so parallel pushes cannot overshoot.
    const origin = input.runnerId ? `runner:${input.runnerId}` : `user:${input.uploaderId}`;
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`pending:${origin}`]);
    const pending = await tx.query(
      `SELECT count(*)::int AS n FROM bundles
        WHERE state = 'pending' AND id <> $1 AND (runner_id = $2 OR uploader_id = $3)`,
      [input.manifest.id, input.runnerId, input.uploaderId],
    );
    if (pending.rows[0].n >= limits.maxPendingBundles)
      throw new HttpError(
        'rate_limited',
        `${pending.rows[0].n} bundles are still pending; complete them (or wait 24 hours for them to expire) first.`,
      );
    const sizes = new Map<string, number>();
    for (const file of [...input.manifest.documents, ...input.manifest.artifacts])
      sizes.set(file.sha256, Math.max(sizes.get(file.sha256) ?? 0, file.size));
    if (limits.projectQuotaBytes > 0) {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`quota:${input.projectId}`]);
      const { rows } = await tx.query(
        `SELECT DISTINCT bb.sha256 FROM bundle_blobs bb JOIN bundles b ON b.id = bb.bundle_id
          WHERE b.project_id = $1 AND bb.sha256 = ANY($2::text[])`,
        [input.projectId, [...sizes.keys()]],
      );
      const known = new Set(rows.map((r) => r.sha256 as string));
      const adding = [...sizes].filter(([sha]) => !known.has(sha)).reduce((sum, [, size]) => sum + size, 0);
      const used = await projectUsage(tx, input.projectId);
      if (used + adding > limits.projectQuotaBytes)
        throw new HttpError(
          'too_large',
          `This bundle would take the project to ${used + adding} stored bytes, over its quota of ${limits.projectQuotaBytes}.`,
        );
    }
    if (sizes.size > 0)
      await tx.query(
        `INSERT INTO bundle_blobs (bundle_id, sha256, size)
         SELECT $1, f.sha256, f.size FROM jsonb_to_recordset($2::text::jsonb) AS f(sha256 text, size bigint)`,
        [input.manifest.id, JSON.stringify([...sizes].map(([sha256, size]) => ({ sha256, size })))],
      );
    const m = input.manifest;
    await appendAudit(tx, {
      projectId: input.projectId,
      actor,
      action: 'bundle.created',
      target: `bundle:${m.id}`,
      details: {
        kind: m.kind,
        stage: m.stage,
        files: m.documents.length + m.artifacts.length,
        bytes: [...m.documents, ...m.artifacts].reduce((sum, f) => sum + f.size, 0),
      },
    });
    return { created: true, state: await bundleState(tx, input.manifest.id) };
  });
}

/**
 * Streams one upload to a temp file while hashing it, then moves it into content-addressed storage. Refuses bytes
 * beyond `expectedSize` (413) and any size or hash mismatch (400).
 */
/** Whether a listed hash is already proven for this bundle (see PROVEN). */
export async function blobProven(db: Queryable, bundleId: string, sha256: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT ${PROVEN} AS proven FROM bundle_blobs bb JOIN bundles b ON b.id = bb.bundle_id
      WHERE bb.bundle_id = $1 AND bb.sha256 = $2`,
    [bundleId, sha256],
  );
  return rows[0]?.proven === true;
}

/** Thrown inside a transaction that could not take a lock without waiting; the caller retries after it ends. */
class Busy extends Error {}

/**
 * Runs `fn` in a short transaction holding the per-blob lock, without ever waiting on a lock while holding a pooled
 * connection: the lock is only tried; on contention the transaction ends and is retried after a backoff (503 after
 * about ten seconds).
 */
async function withBlobLock<T>(db: Db, sha256: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  let wait = 20;
  for (let elapsed = 0; elapsed < 10_000; elapsed += wait, wait = Math.min(wait * 2, 1000)) {
    try {
      return await transaction(db, async (tx) => {
        const { rows } = await tx.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok', [`blob:${sha256}`]);
        if (rows[0].ok !== true) throw new Busy();
        return fn(tx);
      });
    } catch (error) {
      if (!(error instanceof Busy)) throw error;
    }
    await Bun.sleep(wait);
  }
  throw new HttpError('unavailable', 'That file is being cleaned up; retry in a few seconds.');
}

/** How long a blob upload may take: a minute plus 256 KiB/s for the listed size. */
export const blobDeadlineMs = (size: number): number => 60_000 + Math.ceil(size / (256 * 1024)) * 1000;

/**
 * Receives one listed blob for a bundle: always streams and hashes the bytes (proof of possession) to a temp file with
 * no database connection held, then, when the content-addressed store lacks them, pins the hash (so the collector
 * leaves it alone), stores the object, and records it and the receipt in a second short transaction, once storage
 * confirms the object is still there.
 */
export async function receiveBlob(
  db: Db,
  storage: Storage,
  bundleId: string,
  /** The project of the bundle row the request started with: the receipt lands only on a row of that project. */
  projectId: string,
  sha256: string,
  expectedSize: number,
  body: ReadableStream<Uint8Array> | null,
  deadlineMs = blobDeadlineMs(expectedSize),
): Promise<void> {
  const temp = join(await storage.tempDir(), `${sha256}.${randomUUID()}.part`);
  const hash = createHash('sha256');
  let size = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > expectedSize)
        return callback(tooLarge(`The blob is larger than the ${expectedSize} bytes the manifest lists.`));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  const signal = AbortSignal.timeout(deadlineMs);
  try {
    const source = body ? Readable.fromWeb(body as never) : Readable.from([]);
    try {
      await pipeline(source, meter, createWriteStream(temp, { flags: 'wx' }), { signal });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (signal.aborted) throw new HttpError('request_timeout', `The blob did not arrive within ${deadlineMs} ms.`);
      throw badRequest('The upload was interrupted.');
    }
    if (size !== expectedSize) throw badRequest(`The blob is ${size} bytes; the manifest lists ${expectedSize}.`);
    if (hash.digest('hex') !== sha256) throw badRequest('The bytes do not hash to the SHA-256 in the URL.');
    // Keyed to the project too: should the bundle expire meanwhile and another project create one with the same id,
    // these bytes prove nothing for that project.
    const receipt = (tx: Tx) =>
      tx.query(
        `UPDATE bundle_blobs bb SET received_at = now() FROM bundles b
          WHERE b.id = bb.bundle_id AND bb.bundle_id = $1 AND bb.sha256 = $2 AND b.project_id = $3`,
        [bundleId, sha256, projectId],
      );
    const stored = await withBlobLock(db, sha256, async (tx) => {
      const { rows } = await tx.query('SELECT 1 FROM blobs WHERE sha256 = $1', [sha256]);
      if (rows.length > 0) {
        // Already stored (by any project): the bytes proved possession; keep the one copy.
        await receipt(tx);
        return true;
      }
      await tx.query(
        `INSERT INTO blob_pins (sha256, pinned_until) VALUES ($1, now() + interval '1 hour')
         ON CONFLICT (sha256) DO UPDATE SET pinned_until = EXCLUDED.pinned_until`,
        [sha256],
      );
      await tx.query('DELETE FROM blob_tombstones WHERE sha256 = $1', [sha256]);
      return false;
    });
    if (stored) return;
    await storage.putFile(blobKey(sha256), temp, size);
    await withBlobLock(db, sha256, async (tx) => {
      // The pin is one row per hash: another upload's second transaction, or its hour running out, can end it, and
      // the collector may then have deleted the object since putFile. It deletes only under this lock, so an object
      // still here now outlives the row written below (formal/BundleProtocol.tla, NoRowWithoutObject).
      if (!(await storage.exists(blobKey(sha256))))
        throw new HttpError('unavailable', 'The upload was cleaned up while it was being stored; retry.');
      await tx.query(
        `INSERT INTO blobs (sha256, size, storage_key) VALUES ($1, $2, $3) ON CONFLICT (sha256) DO NOTHING`,
        [sha256, size, blobKey(sha256)],
      );
      await tx.query('DELETE FROM blob_pins WHERE sha256 = $1', [sha256]);
      await receipt(tx);
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    log('error', 'blob upload failed', { sha256, error: (error as Error).message });
    throw new HttpError('unavailable', 'The upload could not be stored; retry.');
  } finally {
    await rm(temp, { force: true });
  }
}

interface BundleRow {
  id: string;
  project_id: string;
  manifest: BundleManifest;
  signature: { keyId?: string; signedAt?: string } | null;
  runner_id: string | null;
  uploader_id: string | null;
  state: 'pending' | 'complete';
}

/**
 * Step 3: a pending bundle whose blobs are all present becomes a run, in one transaction with its files, the audit
 * entry and the notifications.
 */
export async function completeBundle(
  db: Db,
  storage: Storage,
  notifier: Notifier,
  publicUrl: string,
  bundle: BundleRow,
  actor: Actor,
): Promise<BundleState> {
  if (bundle.state === 'complete') return bundleState(db, bundle.id);
  await dropStaleReceipts(db, bundle.id);
  const state = await bundleState(db, bundle.id);
  if (state.missing.length > 0)
    throw conflict(`${state.missing.length} blob(s) are still missing; upload them first.`, state.missing.slice(0, 50));
  const manifest = bundle.manifest;
  // Every entry, not only the largest listing of a hash, must match the stored size.
  const files = [...manifest.documents, ...manifest.artifacts];
  const stored = new Map<string, number>(
    (
      await db.query('SELECT sha256, size FROM blobs WHERE sha256 = ANY($1)', [
        [...new Set(files.map((f) => f.sha256))],
      ])
    ).rows.map((r) => [r.sha256 as string, Number(r.size)]),
  );
  const wrong = files.filter((f) => Number(stored.get(f.sha256)) !== f.size);
  if (wrong.length > 0)
    throw unprocessable(
      'Some files are a different size than the manifest says.',
      wrong.slice(0, 50).map((f) => `${f.path}: ${stored.get(f.sha256)} bytes, not ${f.size}`),
    );

  // Read and parse the documents before taking any lock (S3 reads can be slow): one at a time, each distinct file
  // once, keeping only what the verdict check needs plus small documents whole. A few completions at once at most.
  const problemsBefore = documentProblems(manifest);
  if (problemsBefore.length > 0) throw unprocessable('The manifest is not valid.', problemsBefore);
  const release = manifest.documents.length > 0 ? DOCUMENT_SLOTS.tryAcquire() : () => undefined;
  if (!release) throw new HttpError('rate_limited', 'The server is checking other bundles; retry in a few seconds.');
  const documents: LoadedDocument[] = [];
  try {
    for (const doc of manifest.documents) documents.push(await readDocument(storage, bundle.id, doc));
  } finally {
    release();
  }
  const criteriaDoc = validateCriteriaBinding(manifest, documents);
  const journeyRun = validateJourneyBinding(manifest, documents);
  const { outcome, problems } = crossCheck(manifest, documents);

  return transaction(db, async (tx) => {
    const locked = (await tx.query('SELECT state FROM bundles WHERE id = $1 FOR UPDATE', [bundle.id])).rows[0];
    if (locked.state === 'complete') return bundleState(tx, bundle.id);
    // The blobs were checked before the lock; check again under it (the garbage collector may have run).
    const stillMissing = (await bundleState(tx, bundle.id)).missing;
    if (stillMissing.length > 0) throw conflict('Some blobs disappeared; upload them again.', stillMissing);
    if (bundle.runner_id) {
      const runner = (
        await tx.query(
          `SELECT revoked_at, (expires_at IS NOT NULL AND expires_at <= now()) AS expired FROM runners WHERE id = $1`,
          [bundle.runner_id],
        )
      ).rows[0];
      if (runner?.revoked_at || runner?.expired)
        throw conflict('The runner that signed this bundle has been revoked or has expired.');
    }
    // H3: re-verify job ownership, state, lease, and project policy under the job row lock before creating a run.
    if (manifest.job) {
      if (!bundle.runner_id) throw conflict('A manual bundle cannot answer an agent job.');
      const job = (
        await tx.query(
          `SELECT state, runner_id, (lease_until IS NOT NULL AND lease_until >= now()) AS lease_active
             FROM jobs WHERE id = $1 AND project_id = $2 FOR UPDATE`,
          [manifest.job.id, bundle.project_id],
        )
      ).rows[0];
      if (!job) throw conflict(`Job ${manifest.job.id} no longer exists in this project.`);
      if (job.state !== 'running') throw conflict(`Job ${manifest.job.id} is ${job.state}, not running.`);
      if (job.runner_id !== bundle.runner_id) throw conflict(`Job ${manifest.job.id} is claimed by another runner.`);
      if (!job.lease_active) throw conflict(`Job ${manifest.job.id}'s lease has expired.`);
      const policy = await loadPolicy(tx, bundle.project_id);
      if (!policy.enabled) throw conflict('Agent work is disabled for this project.');
      if (policy.stopped)
        throw conflict(`Agent work in this project is stopped: ${policy.stoppedReason ?? 'no reason given'}`);
    }
    const runId = await insertRun(tx, bundle, outcome, problems, documents, criteriaDoc, journeyRun);
    await tx.query(`UPDATE bundles SET state = 'complete', completed_at = now() WHERE id = $1`, [bundle.id]);
    await appendAudit(tx, {
      projectId: bundle.project_id,
      actor,
      action: 'run.created',
      target: `run:${runId}`,
      details: {
        bundleId: bundle.id,
        kind: manifest.kind,
        stage: manifest.stage,
        service: manifest.service ?? null,
        outcome,
        claimedOutcome: manifest.outcome,
        commit: manifest.commit.sha,
        files: manifest.documents.length + manifest.artifacts.length,
        consistency: problems.length,
      },
    });
    // A decision (or an agent's verification) on a pull request's commit becomes the `vgate/sign-off` commit status
    // (when the project has GitHub).
    if (manifest.kind === 'decision' || manifest.kind === 'verification')
      await enqueueGithubStatus(tx, bundle.project_id, runId);
    // autoVerifyPullRequests: a runner's decision on a pull request's head queues one verify-pr job for it.
    if (manifest.kind === 'decision' && bundle.runner_id && manifest.pullRequest?.headSha)
      await autoVerify(tx, bundle.project_id, {
        number: manifest.pullRequest.number,
        headSha: manifest.pullRequest.headSha,
      });
    if (outcome !== 'neutral') {
      const project = (await tx.query('SELECT slug, name FROM projects WHERE id = $1', [bundle.project_id])).rows[0];
      await notifier.enqueue(tx, bundle.project_id, {
        event: `run.${outcome}` as NotificationPayload['event'],
        project: { slug: project.slug, name: project.name },
        run: runPayload(runId, manifest, outcome),
        url: `${publicUrl}/projects/${project.slug}/runs/${runId}`,
        at: new Date().toISOString(),
      });
    }
    return bundleState(tx, bundle.id);
  });
}

/** Completions parsing documents at once (each holds up to 16 MB of JSON while it parses). */
export const DOCUMENT_SLOTS = new Semaphore(2);

/** Extracts the lower-cased author family from a `vgate.decision/1` or `vgate.claim/1` payload (before any truncation). */
function extractAuthorFamily(schema: string, payload: unknown): string | null {
  if (schema !== 'vgate.decision/1' && schema !== 'vgate.claim/1') return null;
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const author =
    typeof p.author === 'object' && p.author !== null ? (p.author as Record<string, unknown>).family : undefined;
  const detected =
    typeof p.detected === 'object' && p.detected !== null ? (p.detected as Record<string, unknown>).family : undefined;
  const raw = typeof author === 'string' ? author : typeof detected === 'string' ? detected : null;
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  return normalized && normalized !== 'unknown' ? normalized : null;
}

/** Reads one document: its verdict summary and author family always, its whole parsed JSON only when small. */
async function readDocument(
  storage: Storage,
  bundleId: string,
  doc: BundleManifest['documents'][number],
): Promise<LoadedDocument> {
  let payload: unknown;
  try {
    // The stored size was checked against the manifest (at most 16 MB per document, 32 MB per bundle).
    const text = await storage.readText(blobKey(doc.sha256));
    payload = unwrapDocument(JSON.parse(text));
  } catch (error) {
    log('warn', 'document could not be parsed', { bundle: bundleId, path: doc.path, error: (error as Error).message });
    return {
      path: doc.path,
      sha256: doc.sha256,
      schema: doc.schema,
      payload: undefined,
      parsed: null,
      truncated: false,
      authorFamily: null,
      fullCriteria: undefined,
    };
  }
  const authorFamily = extractAuthorFamily(doc.schema, payload);
  const p = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>;
  const isCriteria = doc.schema === CRITERIA_SCHEMA || p.schema === CRITERIA_SCHEMA;
  if (doc.size <= DOCUMENT_LIMITS.inlineBytes)
    return {
      path: doc.path,
      sha256: doc.sha256,
      schema: doc.schema,
      payload,
      parsed: payload,
      truncated: false,
      authorFamily,
      fullCriteria: isCriteria ? payload : undefined,
    };
  // Large: keep only the fields the verdict check reads (authorFamily was already extracted above).
  const summary: Record<string, unknown> = {};
  for (const key of ['schema', 'verdict', 'decision']) {
    const value = p[key];
    if (typeof value === 'string') summary[key] = value;
    else if (typeof value === 'object' && value !== null) {
      const inner = (value as Record<string, unknown>)[key];
      if (typeof inner === 'string') summary[key] = { [key]: inner };
    }
  }
  // Preserve verdict.json's criteria binding even for large verdict documents.
  if (p.criteria !== undefined) summary.criteria = p.criteria;
  // And a journey run's block (checked against the manifest at completion), with the service the verdict is for.
  if (p.journey !== undefined) summary.journey = p.journey;
  if (p.service !== undefined) summary.service = p.service;
  // Whether every step ran (a journey run that left steps out is partial) and the commit the verdict judged.
  if (p.complete !== undefined) summary.complete = p.complete;
  if (typeof p.commit === 'object' && p.commit !== null)
    summary.commit = { sha: (p.commit as Record<string, unknown>).sha };
  // What documentOutcome reads of the agent documents: whether a FAIL is backed (one regression is enough), the job.
  if (typeof p.evidenceBacked === 'boolean') summary.evidenceBacked = p.evidenceBacked;
  if (typeof p.reproduced === 'boolean') summary.reproduced = p.reproduced;
  if (Array.isArray(p.tests)) summary.tests = p.tests.filter(isRegression).slice(0, 1);
  if (p.job !== undefined) summary.job = { id: agentJobOf(p) };
  return {
    path: doc.path,
    sha256: doc.sha256,
    schema: doc.schema,
    payload: summary,
    parsed: null,
    truncated: true,
    authorFamily,
    fullCriteria: isCriteria ? payload : undefined,
  };
}

export function runPayload(runId: string, m: BundleManifest, outcome: Outcome): NotificationPayload['run'] {
  return {
    id: runId,
    title: m.title,
    outcome,
    verdict: m.verdict,
    kind: m.kind,
    stage: m.stage,
    service: m.service ?? null,
    commit: m.commit.sha,
    branch: m.commit.branch ?? null,
    summary: m.summary,
    manual: m.kind === 'manual',
  };
}

async function insertRun(
  tx: Tx,
  bundle: BundleRow,
  outcome: Outcome,
  problems: string[],
  documents: { path: string; parsed: unknown; truncated: boolean; authorFamily: string | null }[],
  criteriaDoc: CriteriaDocument | null,
  journeyRun: JourneyRunBlock | null,
): Promise<string> {
  const m = bundle.manifest;
  const manual = bundle.uploader_id !== null;
  const screenshots = m.artifacts.filter((a) => a.kind === 'screenshot').length;
  const authorFamily = manual
    ? null
    : (documents.map((d) => d.authorFamily).find((f): f is string => f !== null) ?? null);
  const { rows } = await tx.query(
    `INSERT INTO runs (bundle_id, project_id, service, stage, kind, title, outcome, claimed_outcome, verdict, summary,
                       commit_sha, branch, commit_dirty, pr_number, pr_url, ci, build_digest, started_at, finished_at,
                       vgate_version, runner_id, uploader_id, consistency, screenshots, change_id, change_revert,
                       cost_usd, cost_input_tokens, cost_output_tokens, cost_agent, pr_head_sha, job_id, author_family)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::text::jsonb, $17, $18, $19, $20, $21,
             $22, $23::text::jsonb, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33)
     RETURNING id`,
    [
      bundle.id,
      bundle.project_id,
      m.service ?? null,
      m.stage,
      m.kind,
      m.title,
      outcome,
      m.outcome,
      m.verdict,
      m.summary,
      m.commit.sha,
      m.commit.branch ?? null,
      m.commit.dirty,
      m.pullRequest?.number ?? null,
      // A person's upload never sets where a pull request points or where its status goes.
      manual ? null : (m.pullRequest?.url ?? null),
      m.ci ? JSON.stringify(m.ci) : null,
      m.build?.digest ?? null,
      m.startedAt,
      m.finishedAt,
      m.vgateVersion,
      bundle.runner_id,
      bundle.uploader_id,
      JSON.stringify(problems),
      screenshots,
      m.change?.id ?? null,
      !manual && m.change?.revert === true,
      m.cost?.usd ?? null,
      m.cost?.inputTokens ?? null,
      m.cost?.outputTokens ?? null,
      m.cost?.agent ?? null,
      manual ? null : (m.pullRequest?.headSha ?? null),
      // Checked when the bundle arrived (routes/bundles.ts) and again under the job lock at completion.
      manual ? null : (m.job?.id ?? null),
      authorFamily,
    ],
  );
  const runId = rows[0].id as string;
  const byPath = new Map(documents.map((d) => [d.path, d]));
  const files = [
    ...m.documents.map((d) => ({ ...d, role: 'document', kind: null, test: null })),
    ...m.artifacts.map((a) => ({ ...a, role: 'artifact', schema: null, test: a.test ?? null })),
  ];
  await tx.query(
    `INSERT INTO run_files (run_id, path, sha256, size, media_type, role, kind, schema, test, parsed,
                            document_truncated, ord)
     SELECT $1, f.path, f.sha256, f.size, f.media_type, f.role, f.kind, f.schema, f.test, f.parsed,
            coalesce(f.truncated, false), f.ord
       FROM jsonb_to_recordset($2::text::jsonb) AS f(path text, sha256 text, size bigint, media_type text, role text,
                                                     kind text, schema text, test text, parsed jsonb,
                                                     truncated boolean, ord int)`,
    [
      runId,
      JSON.stringify(
        files.map((f, ord) => ({
          path: f.path,
          sha256: f.sha256,
          size: f.size,
          media_type: f.mediaType,
          role: f.role,
          kind: f.kind,
          schema: f.schema,
          test: f.test,
          parsed: f.role === 'document' ? (byPath.get(f.path)?.parsed ?? null) : null,
          truncated: f.role === 'document' ? (byPath.get(f.path)?.truncated ?? false) : false,
          ord,
        })),
      ),
    ],
  );
  if (criteriaDoc) {
    const criteriaRows = criteriaDoc.stories.flatMap((s) =>
      s.criteria.map((c) => ({
        service: criteriaDoc.service,
        story: s.story,
        criterion_id: c.id,
        status: c.status,
        verified_by: c.verifiedBy,
        reason: c.reason,
        given: c.given,
        when_: c.when,
        then_: c.then,
        ticket: s.ticket,
        url: s.url,
        priority: c.priority,
        state: c.state,
        tests: c.tests,
      })),
    );
    if (criteriaRows.length > 0) {
      await tx.query(
        `INSERT INTO run_criteria (run_id, project_id, service, story, criterion_id, status, verified_by, reason,
                                   given, when_, then_, ticket, url, priority, state, tests)
         SELECT $1, $2, c.service, c.story, c.criterion_id, c.status, c.verified_by, c.reason,
                c.given, c.when_, c.then_, c.ticket, c.url, c.priority, c.state, c.tests
           FROM jsonb_to_recordset($3::text::jsonb) AS c(service text, story text, criterion_id text, status text,
                                                         verified_by text, reason text, given text, when_ text,
                                                         then_ text, ticket text, url text, priority text, state text,
                                                         tests jsonb)`,
        [runId, bundle.project_id, JSON.stringify(criteriaRows)],
      );
    }
  }
  if (journeyRun) {
    const { block, partial } = journeyRun;
    await tx.query(
      `INSERT INTO run_journeys (run_id, project_id, journey, env, sealed, partial, edges, not_run)
       VALUES ($1, $2, $3, $4, $5, $6, $7::text::jsonb, $8::text::jsonb)`,
      [
        runId,
        bundle.project_id,
        block.name,
        block.env,
        block.sealed,
        partial,
        JSON.stringify(
          block.edges.map((e) => ({
            from: e.from,
            dependency: e.dependency,
            to: e.to,
            contract: e.contract,
            bytes: e.bytes,
          })),
        ),
        JSON.stringify(block.notRun),
      ],
    );
    await tx.query(
      `INSERT INTO run_journey_members (run_id, ord, name, service, image, digest)
       SELECT $1, m.ord, m.name, m.service, m.image, m.digest
         FROM jsonb_to_recordset($2::text::jsonb) AS m(ord int, name text, service text, image text, digest text)`,
      [
        runId,
        JSON.stringify(
          block.members.map((mem, ord) => ({
            ord,
            name: mem.name,
            service: mem.service,
            image: mem.image,
            digest: mem.digest,
          })),
        ),
      ],
    );
  }
  if (m.kind === 'manual' && m.criteria && m.criteria.length > 0) {
    await tx.query(
      `INSERT INTO run_manual_criteria (run_id, criterion_id)
       SELECT $1, criterion_id FROM unnest($2::text[]) AS criterion_id`,
      [runId, m.criteria],
    );
  }
  return runId;
}

export type { BundleRow };

/**
 * Discards pending bundles older than 24 hours and blobs nothing references any more (no run file, no bundle, no pin
 * of an upload in progress), on the collector's own connection, never a pooled one.
 *
 * 1. One transaction moves the unreferenced rows to `blob_tombstones` and commits: from then on nothing points at
 *    those objects, so a crash later leaves only orphan objects, never a row without its object.
 * 2. Each tombstone's object is deleted outside any transaction, under that blob's lock (held at session level on
 *    the collector's connection), and only if no upload re-pinned or re-stored it meanwhile; then the tombstone goes.
 *    A tombstone left by a crash is simply swept on the next pass.
 */
export async function collectGarbage(
  storage: Storage,
  databaseUrl: string,
  olderThanHours = 24,
): Promise<{ bundles: number; blobs: number }> {
  const own = createPool(databaseUrl, 1);
  try {
    const marked = await transaction(own, async (tx) => {
      const { rows } = await tx.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [LOCKS.blobGc]);
      if (rows[0].ok !== true) return null; // another replica is collecting
      const bundles = await tx.query(
        `DELETE FROM bundles WHERE state = 'pending' AND created_at < now() - make_interval(hours => $1) RETURNING id`,
        [olderThanHours],
      );
      await tx.query('DELETE FROM blob_pins WHERE pinned_until < now()');
      await tx.query(
        `WITH gone AS (
           DELETE FROM blobs b
            WHERE NOT EXISTS (SELECT 1 FROM run_files f WHERE f.sha256 = b.sha256)
              AND NOT EXISTS (SELECT 1 FROM bundle_blobs bb WHERE bb.sha256 = b.sha256)
              AND NOT EXISTS (SELECT 1 FROM blob_pins p WHERE p.sha256 = b.sha256)
            RETURNING sha256, storage_key)
         INSERT INTO blob_tombstones (sha256, storage_key) SELECT sha256, storage_key FROM gone
         ON CONFLICT (sha256) DO NOTHING`,
      );
      return bundles.rowCount;
    });
    if (marked === null) return { bundles: 0, blobs: 0 };
    let blobs = 0;
    const { rows: tombstones } = await own.query('SELECT sha256, storage_key FROM blob_tombstones LIMIT 5000');
    const conn = await own.sql.reserve();
    try {
      for (const t of tombstones) {
        await conn.unsafe('SELECT pg_advisory_lock(hashtext($1))', [`blob:${t.sha256}`]);
        try {
          const [live] = (await conn.unsafe(
            `SELECT EXISTS (SELECT 1 FROM blobs WHERE sha256 = $1)
                 OR EXISTS (SELECT 1 FROM blob_pins WHERE sha256 = $1 AND pinned_until > now()) AS live`,
            [t.sha256],
          )) as { live: boolean }[];
          if (!live.live) {
            try {
              await storage.delete(t.storage_key);
              blobs++;
            } catch (error) {
              log('warn', 'blob delete failed; retried next pass', {
                key: t.storage_key,
                error: (error as Error).message,
              });
              continue;
            }
          }
          await conn.unsafe('DELETE FROM blob_tombstones WHERE sha256 = $1', [t.sha256]);
        } finally {
          await conn.unsafe('SELECT pg_advisory_unlock(hashtext($1))', [`blob:${t.sha256}`]);
        }
      }
    } finally {
      conn.release();
    }
    const result = { bundles: marked, blobs };
    if (result.bundles || result.blobs) log('info', 'garbage collected', result);
    return result;
  } finally {
    await own.end();
  }
}

/** Deletes expired sessions, old sign-in failures and abandoned OIDC requests. */
export async function purgeExpired(db: Db): Promise<void> {
  await db.query('DELETE FROM sessions WHERE expires_at < now()');
  await db.query(`DELETE FROM rate_counters WHERE window_start < now() - interval '1 day'`);
  await db.query(`DELETE FROM oidc_states WHERE created_at < now() - interval '1 hour'`);
  // A CI token's jti is only kept until the token can no longer be presented at all (src/routes/ci.ts).
  await db.query('DELETE FROM oidc_jti WHERE expires_at < now()');
}
