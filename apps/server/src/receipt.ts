/**
 * The trust receipt of one change (`vgate.trust-receipt/1`, docs/trust.md): the whole chain of trust on one page, from
 * who wrote the change to the audit entries that record what happened to it.
 *
 * It states only what this server already holds or checked itself:
 * - the runs, their runners, signatures (checked when the evidence arrived), verdicts, decisions and sign-offs are rows;
 * - guard findings, the author claim and mutation scores are read from documents a runner signed into a bundle;
 * - the audit entries are rows of the chain, with the hashes anyone can recompute (`vgate audit verify`).
 *
 * Whatever an agent wrote (its notes, its summary) is data, labelled `by: 'agent'`: never presented as a fact. A person's
 * words (a sign-off comment) are labelled `by: 'human'`. A claim the server cannot check says so (`attested`).
 */
import type { Queryable } from './db.ts';
import { changeFacts, changeHead, changeSummaryJson } from './changes.ts';
import { iso } from './http.ts';
import { RUN_SELECT } from './routes/runs.ts';
import { anchorJson } from './audit.ts';
import { notFound } from './errors.ts';

export const RECEIPT_SCHEMA = 'vgate.trust-receipt/1';

const MAX_NOTES = 20;
const MAX_NOTE_CHARS = 500;
const MAX_FINDINGS = 200;
const MAX_AUDIT_ENTRIES = 500;

type Row = Record<string, any>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

interface ParsedDoc {
  runId: string;
  path: string;
  sha256: string;
  schema: string;
  payload: Record<string, unknown> | null;
}

/** The author of a change: an attested one (decide checked the claim) is preferred over a bare claim document. */
export interface ReceiptAuthor {
  kind: 'agent' | 'human' | 'unknown';
  family: string | null;
  harness: string | null;
  model: string | null;
  sessionId: string | null;
  /** Where it was read from: `decision` (vgate decide verified the signed claim), `claim` (the document alone), `none`. */
  source: 'decision' | 'claim' | 'none';
  /**
   * True when `vgate decide` verified the claim's signature and that it describes this very tree. A bare claim document
   * is the pusher's statement: the server cannot check its signing key.
   */
  attested: boolean;
  /** The run whose document it was read from. */
  runId: string | null;
}

export function authorOf(docs: ParsedDoc[], runAuthorFamily: string | null): ReceiptAuthor {
  const none: ReceiptAuthor = {
    kind: 'unknown',
    family: runAuthorFamily,
    harness: null,
    model: null,
    sessionId: null,
    source: 'none',
    attested: false,
    runId: null,
  };
  const build = (
    source: 'decision' | 'claim',
    attested: boolean,
    runId: string,
    d: Record<string, unknown>,
  ): ReceiptAuthor => {
    const harness = str(d.harness);
    const family = str(d.family)?.toLowerCase() ?? null;
    // A claim that found no agent harness is "human" only in the sense that nothing agent-like was detected.
    const agent = (harness !== null && harness !== 'unknown') || (family !== null && family !== 'unknown');
    return {
      kind: agent ? 'agent' : 'human',
      family: family === 'unknown' ? null : family,
      harness: harness === 'unknown' ? null : harness,
      model: str(d.model),
      sessionId: str(d.sessionId),
      source,
      attested,
      runId,
    };
  };
  // Newest first: the last decision's attested author, else the last claim document.
  for (const doc of [...docs].reverse())
    if (doc.schema === 'vgate.decision/1' && doc.payload && isRecord(doc.payload.author))
      return build('decision', true, doc.runId, doc.payload.author);
  for (const doc of [...docs].reverse())
    if (doc.schema === 'vgate.claim/1' && doc.payload && isRecord(doc.payload.detected))
      return build('claim', false, doc.runId, doc.payload.detected);
  return none;
}

function findingsOf(payload: Record<string, unknown>, schema: string): { service: string | null; f: Row }[] {
  const out: { service: string | null; f: Row }[] = [];
  const take = (service: unknown, list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const f of list)
      if (isRecord(f) && str(f.rule) && str(f.file))
        out.push({ service: str(service), f: { rule: f.rule, file: f.file, detail: str(f.detail) ?? '' } });
  };
  if (schema === 'vgate.guard/1') take(payload.service, payload.findings);
  if (schema === 'vgate.decision/1' && Array.isArray(payload.services))
    for (const s of payload.services) if (isRecord(s)) take(s.name, s.guardFindings);
  return out;
}

const approvalJson = (a: Row, run: Row) => ({
  runId: run.id as string,
  runKind: run.kind as string,
  decision: a.decision as 'approve' | 'reject',
  role: a.role as string,
  by: 'human' as const,
  user: { id: a.user_id as string, name: a.user_name as string },
  comment: (a.comment as string | null) ?? null,
  at: iso(a.at),
  acknowledgesMissing: a.acknowledges_missing === true,
  overrulesAgent: a.decision === 'approve' && run.kind === 'verification' && run.outcome === 'failed',
});

export async function buildReceipt(
  db: Queryable,
  project: { id: string; slug: string; name: string },
  changeId: string,
  { includeAudit }: { includeAudit: boolean },
  now = new Date(),
) {
  const [fact] = await changeFacts(db, project.id, [changeId]);
  if (!fact) throw notFound('No such change.');
  const [runsRes, head] = await Promise.all([
    db.query(`${RUN_SELECT} WHERE r.project_id = $1 AND r.change_id = $2 ORDER BY r.seq`, [project.id, changeId]),
    changeHead(db, project.id, changeId),
  ]);
  const runs: Row[] = runsRes.rows;
  const runIds = runs.map((r) => r.id as string);
  const bundleIds = runs.map((r) => r.bundle_id as string);
  const jobIds = [...new Set(runs.map((r) => r.job_id as string | null).filter((j): j is string => !!j))];

  const [filesRes, approvalsRes, bundlesRes, jobsRes, releasesRes] = await Promise.all([
    db.query(
      `SELECT run_id, path, sha256, size, role, kind, schema, parsed FROM run_files WHERE run_id = ANY($1::uuid[])
        ORDER BY run_id, ord`,
      [runIds],
    ),
    db.query(
      `SELECT a.*, u.name AS user_name FROM approvals a JOIN users u ON u.id = a.user_id
        WHERE a.run_id = ANY($1::uuid[]) ORDER BY a.at, a.id`,
      [runIds],
    ),
    db.query(
      `SELECT id, signature, (upload_signature IS NOT NULL) AS upload_stored FROM bundles WHERE id = ANY($1::uuid[])`,
      [bundleIds],
    ),
    db.query(`SELECT id, agent_harness, agent_model, agent_family FROM jobs WHERE id = ANY($1::uuid[])`, [jobIds]),
    db.query(
      `SELECT rel.id, rel.version, rel.commit_sha FROM releases rel WHERE rel.project_id = $1 AND rel.change_id = $2
        ORDER BY rel.seq`,
      [project.id, changeId],
    ),
  ]);

  const files: Row[] = filesRes.rows;
  const docs: ParsedDoc[] = files
    .filter((f) => f.role === 'document')
    .map((f) => ({
      runId: f.run_id,
      path: f.path,
      sha256: f.sha256,
      schema: f.schema ?? '',
      payload: isRecord(f.parsed) ? f.parsed : null,
    }));
  const approvals: Row[] = approvalsRes.rows;
  const bundleById = new Map<string, Row>(bundlesRes.rows.map((b: Row) => [b.id, b]));
  const jobById = new Map<string, Row>(jobsRes.rows.map((j: Row) => [j.id, j]));
  const runById = new Map<string, Row>(runs.map((r) => [r.id, r]));

  const author = authorOf(
    docs.filter((d) => runById.get(d.runId)?.runner_id),
    runs
      .map((r) => r.author_family as string | null)
      .filter((f): f is string => !!f)
      .at(-1) ?? null,
  );

  // Every run that judged the change.
  const runItems = runs.map((r) => {
    const bundle = bundleById.get(r.bundle_id);
    const job = r.job_id ? jobById.get(r.job_id) : undefined;
    const mine = files.filter((f) => f.run_id === r.id);
    const transcript = mine.find((f) => f.path === 'agent/transcript.log');
    const signed = bundle?.signature && isRecord(bundle.signature) ? bundle.signature : null;
    return {
      id: r.id as string,
      kind: r.kind as string,
      title: r.title as string,
      service: (r.service as string | null) ?? null,
      stage: r.stage as string,
      outcome: r.outcome as string,
      verdict: r.verdict as string,
      commit: (r.commit_sha as string | null) ?? null,
      receivedAt: iso(r.received_at),
      vgateVersion: r.vgate_version as string,
      origin: r.runner_id
        ? {
            type: r.ci_identity_id ? ('ci' as const) : ('runner' as const),
            runner: r.runner_name as string,
            runnerRevoked: r.runner_revoked_at !== null,
            ...(r.ci_identity_name ? { ciIdentity: r.ci_identity_name as string } : {}),
          }
        : { type: 'manual' as const, user: (r.uploader_name as string | null) ?? null },
      agent: job
        ? {
            family: (job.agent_family as string | null) ?? null,
            harness: (job.agent_harness as string | null) ?? null,
            model: (job.agent_model as string | null) ?? null,
          }
        : null,
      signature: signed
        ? {
            signed: true as const,
            algorithm: (str(signed.algorithm) ?? 'ed25519') as string,
            keyId: str(signed.keyId),
            signedAt: str(signed.signedAt),
            // The server verifies the manifest's signature and the upload request's before it accepts a bundle.
            verifiedAtUpload: true as const,
            uploadSignatureStored: bundle?.upload_stored === true,
          }
        : { signed: false as const },
      approval: r.approval as string,
      transcript: transcript
        ? {
            path: transcript.path as string,
            sha256: transcript.sha256 as string,
            size: Number(transcript.size),
            url: `/api/v1/runs/${r.id}/files/${transcript.sha256}`,
          }
        : null,
      evidence: {
        documents: mine
          .filter((f) => f.role === 'document')
          .map((f) => ({
            path: f.path as string,
            schema: (f.schema as string | null) ?? null,
            sha256: f.sha256 as string,
            url: `/api/v1/runs/${r.id}/files/${f.sha256}`,
          })),
        files: mine.length,
      },
    };
  });

  // Guard findings and who approved the run that carries them.
  const guardFindings: Row[] = [];
  for (const d of docs) {
    if (!d.payload || (d.schema !== 'vgate.guard/1' && d.schema !== 'vgate.decision/1')) continue;
    const run = runById.get(d.runId)!;
    const mineApprovals = approvals.filter((a) => a.run_id === run.id);
    for (const { service, f } of findingsOf(d.payload, d.schema)) {
      if (guardFindings.length >= MAX_FINDINGS) break;
      guardFindings.push({
        runId: run.id,
        runKind: run.kind,
        service: service ?? run.service ?? null,
        rule: f.rule,
        file: f.file,
        detail: f.detail,
        status: run.approval === 'approved' ? 'approved' : run.approval === 'rejected' ? 'rejected' : 'unreviewed',
        approvedBy: mineApprovals
          .filter((a) => a.decision === 'approve')
          .map((a) => ({ name: a.user_name as string, role: a.role as string, at: iso(a.at) })),
      });
    }
  }

  // Agent notes: the agent's own words, labelled.
  const agentNotes: { by: 'agent'; runId: string; text: string }[] = [];
  for (const d of docs) {
    if (!d.payload || (d.schema !== 'vgate.verification/1' && d.schema !== 'vgate.reproduction/1')) continue;
    const notes = d.payload.notes;
    if (!Array.isArray(notes)) continue;
    for (const n of notes)
      if (typeof n === 'string' && n.trim() && agentNotes.length < MAX_NOTES)
        agentNotes.push({ by: 'agent', runId: d.runId, text: clip(n.trim(), MAX_NOTE_CHARS) });
  }

  // Criteria: the newest gate run per service that carries a vgate.criteria/1 document.
  const criteria = new Map<string, Row>();
  for (const d of docs) {
    if (d.schema !== 'vgate.criteria/1' || !d.payload || !isRecord(d.payload.summary)) continue;
    const service = str(d.payload.service) ?? runById.get(d.runId)?.service;
    if (!service) continue;
    criteria.set(service, { service, runId: d.runId, summary: d.payload.summary });
  }

  // Mutation scores: decision documents carry one per service; a mutation run's own report carries its counts.
  const mutation = new Map<string, Row>();
  for (const d of docs) {
    if (!d.payload) continue;
    if (d.schema === 'vgate.decision/1' && Array.isArray(d.payload.mutation))
      for (const m of d.payload.mutation)
        if (isRecord(m) && str(m.service))
          mutation.set(m.service as string, {
            service: m.service,
            runId: d.runId,
            state: str(m.state),
            score: typeof m.score === 'number' ? m.score : null,
            threshold: typeof m.threshold === 'number' ? m.threshold : null,
          });
  }

  // Audit entries about this change: its runs, their bundles and their jobs.
  const targets = [
    ...runIds.map((i) => `run:${i}`),
    ...bundleIds.map((i) => `bundle:${i}`),
    ...jobIds.map((i) => `job:${i}`),
  ];
  // Only for a reader who may read the audit log on its own (`audit.view`); for anyone else neither the log nor the
  // anchors are queried at all.
  const auditRes = includeAudit
    ? await db.query(
        `SELECT seq, at, actor_type, actor_id, actor_name, action, target, hash FROM audit_log
          WHERE project_id = $1 AND target = ANY($2::text[]) ORDER BY seq LIMIT $3`,
        [project.id, targets, MAX_AUDIT_ENTRIES],
      )
    : { rows: [] as Row[] };
  const entries = auditRes.rows.map((e: Row) => ({
    seq: Number(e.seq),
    at: iso(e.at),
    action: e.action as string,
    actor: {
      type: e.actor_type as string,
      ...(e.actor_name ? { name: e.actor_name as string } : {}),
    },
    target: e.target as string,
    hash: e.hash as string,
  }));
  const minSeq = entries.length > 0 ? entries[0].seq : 0;
  const maxSeq = entries.length > 0 ? entries[entries.length - 1].seq : 0;
  // The first and the newest anchor at or after the change's last entry, and the highest anchor at all: picked by the
  // database, so a change older than any number of anchors still finds the ones that cover it.
  const covering: Row[] = [];
  let highestAnchor = 0;
  if (entries.length > 0) {
    const first = await db.query(`SELECT * FROM audit_anchors WHERE seq >= $1 ORDER BY seq, reported_at LIMIT 1`, [
      maxSeq,
    ]);
    const last = await db.query(
      `SELECT * FROM audit_anchors WHERE seq >= $1 ORDER BY seq DESC, reported_at DESC LIMIT 1`,
      [maxSeq],
    );
    covering.push(...(first.rows as Row[]), ...(last.rows as Row[]));
    const top = await db.query(`SELECT MAX(seq) AS seq FROM audit_anchors WHERE seq >= $1`, [minSeq]);
    highestAnchor = Number((top.rows[0] as Row | undefined)?.seq ?? 0);
  }

  // Releases the change went into and who signed them off.
  const releases: Row[] = [];
  for (const rel of releasesRes.rows as Row[]) {
    const so = await db.query(
      `SELECT s.stage, s.role, s.decision, s.comment, s.at, u.name AS user_name FROM release_signoffs s
         JOIN users u ON u.id = s.user_id WHERE s.release_id = $1 ORDER BY s.at`,
      [rel.id],
    );
    releases.push({
      version: rel.version,
      commit: rel.commit_sha,
      signOffs: so.rows.map((s: Row) => ({
        stage: s.stage,
        decision: s.decision,
        role: s.role,
        by: 'human' as const,
        user: { name: s.user_name },
        comment: s.comment ?? null,
        at: iso(s.at),
      })),
    });
  }

  const humanApprovals = approvals.map((a) => approvalJson(a, runById.get(a.run_id)!));
  const verified = runItems.filter((r) => r.signature.signed).length;
  const runners = [
    ...new Map(
      runItems
        .filter((r) => r.origin.type !== 'manual')
        .map((r) => [(r.origin as { runner: string }).runner, r.agent?.family ?? null] as const),
    ),
  ].map(([name, agentFamily]) => ({ name, agentFamily }));
  const findingsApproved = guardFindings.filter((f) => f.status === 'approved').length;
  const approvers = [
    ...new Map(
      guardFindings.flatMap((f) => f.approvedBy as Row[]).map((a) => [`${a.name}|${a.role}`, a] as const),
    ).values(),
  ].map((a) => ({ name: a.name as string, role: a.role as string }));

  return {
    schema: RECEIPT_SCHEMA,
    generatedAt: now.toISOString(),
    project: { slug: project.slug, name: project.name },
    change: {
      ...changeSummaryJson(fact),
      headSha: head?.sha ?? fact.pullRequest?.headSha ?? null,
      head,
    },
    author,
    runs: runItems,
    guard: {
      findings: guardFindings,
      total: guardFindings.length,
      approved: findingsApproved,
      approvers,
    },
    approvals: humanApprovals,
    overrides: humanApprovals.filter((a) => a.overrulesAgent),
    releases,
    criteria: [...criteria.values()],
    mutation: [...mutation.values()],
    agentNotes,
    audit: {
      visible: includeAudit,
      entries,
      anchoredEntries: entries.filter((e) => e.seq <= highestAnchor).length,
      anchor: covering.length > 0 ? anchorJson(covering[covering.length - 1]) : null,
      firstAnchor: covering.length > 0 ? anchorJson(covering[0]) : null,
    },
    summary: {
      author: { kind: author.kind, family: author.family, model: author.model, attested: author.attested },
      runners,
      signatures: { verified, total: runItems.length },
      guardFindings: { total: guardFindings.length, approved: findingsApproved, approvers },
      overrides: humanApprovals.filter((a) => a.overrulesAgent).length,
      anchoredAt: covering.length > 0 ? iso(covering[0].anchored_at) : null,
    },
  };
}
