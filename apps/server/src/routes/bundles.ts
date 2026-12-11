/** The upload protocol: signed runner bundles and session-authenticated manual bundles, blobs, completion. */
import { verify } from 'node:crypto';
import type { Hono } from 'hono';
import { validateManifest, type BundleManifest } from '../../../../packages/schema/bundle.ts';
import { verifyEvidenceSignature, type SignedEnvelope } from '../../../../packages/verification/signing.ts';
import { loadPolicy } from '../agents.ts';
import type { Actor } from '../audit.ts';
import { projectAccess, projectFor, requireUser } from '../auth.ts';
import {
  blobProven,
  bundleState,
  completeBundle,
  createBundle,
  documentProblems,
  receiveBlob,
  REPRODUCTION_SCHEMA,
  VERIFICATION_SCHEMA,
  type BundleRow,
} from '../bundles.ts';
import { badRequest, forbidden, HttpError, notFound, unauthorized, unprocessable } from '../errors.ts';
import {
  KeyedSemaphore,
  Semaphore,
  MANIFEST_LIMIT,
  readJson,
  SHA_RE,
  slugParam,
  uuidParam,
  type AppEnv,
  type Ctx,
  type Deps,
} from '../http.ts';
import { runnerByKeyId, SELF_CHECK_WINDOW_MS } from './runners.ts';

const MANUAL_OUTCOMES = ['passed', 'failed', 'attention'];

/** Manual manifests one person may be sending at once. */
export const MANUAL_SLOTS = new KeyedSemaphore(2);

/**
 * Blob uploads and completions in progress at once: well below the database pool (20), since each ends in short
 * transactions, and per client address for uploads, which need no credential for a runner bundle.
 */
export const BLOB_SLOTS = new Semaphore(8);
export const BLOB_SLOTS_PER_ADDRESS = new KeyedSemaphore(4);
export const COMPLETE_SLOTS = new Semaphore(4);

const busy = (what: string) => new HttpError('rate_limited', `Too many ${what} in progress; retry in a few seconds.`);

/** Long uploads and completions run on their own deadlines, not Bun's idle timeout (which would cut them off). */
function noIdleTimeout(c: Ctx): void {
  (c.env as { timeout?: (request: Request, seconds: number) => void } | undefined)?.timeout?.(c.req.raw, 0);
}

/**
 * What a runner signs to send a bundle, before the server reads a byte of it: the method and path, the date, and the
 * body's SHA-256 (all from headers). The body's own `vgate.signature/1` envelope is verified after.
 */
export const bundleRequestString = (date: string, bodySha256: string): string =>
  `POST /api/v1/bundles ${date} ${bodySha256}`;

export function bundleRoutes(api: Hono<AppEnv>, deps: Deps): void {
  const { db, storage, notifier, config } = deps;

  /**
   * Agent evidence (docs/agents.md): a manifest naming `job.id` is accepted only while that job of the runner's project
   * is running under this runner's claim. A verification or reproduction bundle must answer a job of its kind and carry
   * exactly one document of its schema; a verification must be about the job's pull request head.
   */
  async function jobProblems(m: BundleManifest, runner: Record<string, any>): Promise<string[]> {
    const agentKind = m.kind === 'verification' || m.kind === 'reproduction';
    if (!m.job) return agentKind ? [`a ${m.kind} bundle must name the job it answers (job.id)`] : [];
    const job = (
      await db.query(
        `SELECT kind, state, runner_id, input, (lease_until IS NOT NULL AND lease_until >= now()) AS lease_active
           FROM jobs WHERE id = $1 AND project_id = $2`,
        [m.job.id, runner.project_id],
      )
    ).rows[0];
    if (!job) return [`job ${m.job.id} is not a job of ${runner.project_slug}`];
    if (job.state !== 'running') return [`job ${m.job.id} is ${job.state}, not running`];
    if (job.runner_id !== runner.id) return [`job ${m.job.id} is claimed by another runner`];
    if (!job.lease_active) return [`job ${m.job.id}'s lease has expired`];
    const policy = await loadPolicy(db, runner.project_id);
    if (!policy.enabled) return [`agent work is disabled for ${runner.project_slug}`];
    if (policy.stopped) return [`agent work is stopped for ${runner.project_slug}`];
    const problems: string[] = [];
    const want = { verification: 'verify-pr', reproduction: 'reproduce-bug' } as Record<string, string>;
    if (agentKind && want[m.kind] !== job.kind) problems.push(`a ${m.kind} bundle cannot answer a ${job.kind} job`);
    if (agentKind) {
      const schema = m.kind === 'verification' ? VERIFICATION_SCHEMA : REPRODUCTION_SCHEMA;
      const n = m.documents.filter((d) => d.schema === schema).length;
      if (n !== 1) problems.push(`a ${m.kind} bundle carries exactly one ${schema} document (found ${n})`);
    }
    if (m.kind === 'verification') {
      const input = job.input as { pullRequest: number; headSha: string };
      if (m.pullRequest?.number !== input.pullRequest || m.pullRequest?.headSha !== input.headSha)
        problems.push(
          `a verification is about the job's pull request: pullRequest.number ${input.pullRequest} and pullRequest.headSha ${input.headSha}`,
        );
    }
    return problems;
  }
  const limits = { projectQuotaBytes: config.projectQuotaBytes, maxPendingBundles: config.maxPendingBundles };

  api.post('/bundles', async (c) => {
    // 1. Authenticate from headers alone: an unknown or revoked key never gets its body read.
    const keyId = c.req.header('x-vgate-runner') ?? '';
    const date = c.req.header('x-vgate-date') ?? '';
    const bodySha = (c.req.header('x-vgate-content-sha256') ?? '').toLowerCase();
    const requestSignature = c.req.header('x-vgate-runner-signature') ?? '';
    const refused = (why: string) => unauthorized(`The bundle was refused: ${why}`);
    if (!keyId || !date || !bodySha || !requestSignature)
      throw refused(
        'send X-Vgate-Runner, X-Vgate-Date, X-Vgate-Content-SHA256 and X-Vgate-Runner-Signature (see openapi.yaml).',
      );
    if (keyId.length > 200 || date.length > 100 || requestSignature.length > 200 || !SHA_RE.test(bodySha))
      throw refused('malformed authentication headers.');
    const at = Date.parse(date);
    if (Number.isNaN(at) || Math.abs(Date.now() - at) > SELF_CHECK_WINDOW_MS)
      throw refused('X-Vgate-Date is not within 5 minutes of the server clock.');
    const runner = await runnerByKeyId(db, keyId);
    if (!runner) throw refused('unknown key.');
    if (runner.revoked_at) throw refused('the runner has been revoked or has expired.');
    let headerOk = false;
    try {
      headerOk = verify(
        null,
        Buffer.from(bundleRequestString(date, bodySha), 'utf8'),
        runner.public_key,
        Buffer.from(requestSignature, 'base64'),
      );
    } catch {
      headerOk = false;
    }
    if (!headerOk) throw refused('X-Vgate-Runner-Signature does not verify.');

    // 2. Read the (bounded) body, which must hash to what was signed.
    const raw = await readJson(c, {
      limit: MANIFEST_LIMIT,
      expectSha256: bodySha,
      authenticatedAs: `runner:${runner.id}`,
    });
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      throw badRequest('The body must be a vgate.signature/1 envelope {payload, signature}.');
    const envelope = raw as Partial<SignedEnvelope<unknown>>;
    const signature = envelope.signature as Record<string, unknown> | undefined;
    if (!('payload' in envelope) || typeof signature !== 'object' || signature === null)
      throw badRequest('The body must be a vgate.signature/1 envelope {payload, signature}.');
    if (signature.keyId !== keyId) throw refused('the envelope names a different key than X-Vgate-Runner.');
    // Ed25519 only: the envelope's own `algorithm` never chooses how it is verified.
    const verified = verifyEvidenceSignature(envelope as SignedEnvelope<unknown>, {
      key: runner.public_key,
      expectedAlgorithm: 'ed25519',
    });
    if (!verified.ok) throw refused(verified.reason ?? 'the envelope signature does not verify.');
    await db.query('UPDATE runners SET last_seen_at = now() WHERE id = $1', [runner.id]);

    const problems = validateManifest(envelope.payload);
    if (problems.length > 0) throw unprocessable('The manifest is not valid.', problems);
    const manifest = envelope.payload as BundleManifest;
    if (manifest.project !== runner.project_slug)
      throw forbidden(`This runner is enrolled in ${runner.project_slug}, not ${manifest.project}.`);
    if (manifest.kind === 'manual') throw unprocessable('A runner cannot push a manual bundle.');
    // A CI credential pushes only to the stages its identity names (docs/stages.md).
    if (runner.ci_identity_id) {
      const identity = (
        await db.query('SELECT push_stages, deleted_at FROM ci_identities WHERE id = $1', [runner.ci_identity_id])
      ).rows[0];
      if (!identity || identity.deleted_at) throw refused('the CI identity was removed.');
      if (!(identity.push_stages as string[]).includes(manifest.stage))
        throw unprocessable(`This CI credential may not push to the stage ${manifest.stage}.`, [
          `its identity may push to: ${(identity.push_stages as string[]).join(', ') || 'no stage'}`,
        ]);
    }
    const more = [...documentProblems(manifest), ...(await jobProblems(manifest, runner))];
    if (more.length > 0) throw unprocessable('The manifest is not valid.', more);

    const { created, state } = await createBundle(
      db,
      {
        manifest,
        projectId: runner.project_id,
        signature,
        runnerId: runner.id,
        uploaderId: null,
        upload: { keyId, date, bodySha256: bodySha, signature: requestSignature },
      },
      limits,
      { type: 'runner', id: runner.id, name: runner.name },
    );
    return c.json(state, created ? 201 : 200);
  });

  api.post('/projects/:slug/manual-bundles', async (c) => {
    const slug = slugParam(c);
    const user = requireUser(c);
    const project = await projectFor(c, db, slug, 'runs.upload_manual');
    const release = MANUAL_SLOTS.tryAcquire(user.id);
    if (!release) throw new HttpError('rate_limited', 'You are already sending manual results; wait for them first.');
    let manifest: unknown;
    try {
      manifest = await readJson(c, { limit: MANIFEST_LIMIT });
    } finally {
      release();
    }
    const problems = validateManifest(manifest);
    if (problems.length > 0) throw unprocessable('The manifest is not valid.', problems);
    const m = manifest as BundleManifest;
    if (m.kind !== 'manual') throw unprocessable('A manual bundle must have kind manual.');
    // Agent cost is a runner's measurement; a person typing one in would only distort cost per accepted change.
    if (m.cost !== undefined) throw unprocessable('A manual result cannot report an agent cost.');
    if (m.job !== undefined) throw unprocessable('A manual result cannot answer an agent job.');
    if (!MANUAL_OUTCOMES.includes(m.outcome))
      throw unprocessable('A manual result must be passed, failed or attention.');
    if (m.project !== project.slug) throw unprocessable(`manifest.project must be ${project.slug}.`);
    const more = documentProblems(m);
    if (more.length > 0) throw unprocessable('The manifest is not valid.', more);
    const { created, state } = await createBundle(
      db,
      { manifest: m, projectId: project.id, signature: null, runnerId: null, uploaderId: user.id },
      limits,
      { type: 'user', id: user.id, name: user.name },
    );
    return c.json(state, created ? 201 : 200);
  });

  /**
   * A bundle as the caller may touch it: a manual bundle only through its uploader's session, and only while they
   * may still upload manual results to its project (a removed member cannot finish one).
   */
  async function bundleFor(c: Ctx): Promise<BundleRow> {
    const bundleId = uuidParam(c, 'bundleId');
    const { rows } = await db.query<BundleRow>('SELECT * FROM bundles WHERE id = $1', [bundleId]);
    const bundle = rows[0];
    if (!bundle) throw notFound('No such bundle.');
    if (bundle.uploader_id) {
      const user = requireUser(c);
      if (user.id !== bundle.uploader_id) throw notFound('No such bundle.');
      const project = (await db.query('SELECT slug FROM projects WHERE id = $1', [bundle.project_id])).rows[0];
      try {
        await projectAccess(db, user, project.slug, 'runs.upload_manual');
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) throw notFound('No such bundle.');
        throw error;
      }
    }
    return bundle;
  }

  api.put('/bundles/:bundleId/blobs/:sha256', async (c) => {
    const sha256 = c.req.param('sha256');
    if (!SHA_RE.test(sha256)) throw notFound('No such blob in this bundle.');
    const bundle = await bundleFor(c);
    if (bundle.state !== 'pending') throw new HttpError('conflict', 'The bundle is already complete.');
    const listed = (
      await db.query('SELECT size FROM bundle_blobs WHERE bundle_id = $1 AND sha256 = $2', [bundle.id, sha256])
    ).rows[0];
    if (!listed) throw notFound('The bundle does not list this blob.');
    // Proven already (uploaded to this bundle, or held by a run of the same project): nothing to receive. Presence
    // in storage for another project never counts: those bytes must be uploaded and hashed here.
    if (await blobProven(db, bundle.id, sha256)) {
      await c.req.raw.body?.cancel().catch(() => undefined);
      return c.body(null, 204);
    }
    const expected = Number(listed.size);
    if (expected > config.maxBlobBytes)
      throw new HttpError('too_large', `This server stores blobs of at most ${config.maxBlobBytes} bytes.`);
    const length = c.req.header('content-length');
    if (length !== undefined && Number(length) > expected)
      throw new HttpError('too_large', `The blob is larger than the ${expected} bytes the manifest lists.`);
    const perAddress = BLOB_SLOTS_PER_ADDRESS.tryAcquire(c.get('clientIp'));
    if (!perAddress) throw busy('uploads from this address');
    const global = BLOB_SLOTS.tryAcquire();
    if (!global) {
      perAddress();
      throw busy('uploads');
    }
    try {
      noIdleTimeout(c);
      await receiveBlob(db, storage, bundle.id, bundle.project_id, sha256, expected, c.req.raw.body);
    } finally {
      global();
      perAddress();
    }
    return c.body(null, 204);
  });

  api.post('/bundles/:bundleId/complete', async (c) => {
    const bundle = await bundleFor(c);
    let actor: Actor;
    if (bundle.uploader_id) {
      const user = requireUser(c);
      actor = { type: 'user', id: user.id, name: user.name };
    } else {
      // Completion carries no credential (the signed manifest authorised it), so it does not count as the runner
      // being seen.
      const runner = (await db.query('SELECT id, name FROM runners WHERE id = $1', [bundle.runner_id])).rows[0];
      actor = { type: 'runner', id: runner.id, name: runner.name };
    }
    if (bundle.state === 'complete') return c.json(await bundleState(db, bundle.id));
    const release = COMPLETE_SLOTS.tryAcquire();
    if (!release) throw busy('completions');
    try {
      noIdleTimeout(c);
      return c.json(await completeBundle(db, storage, notifier, config.publicUrl, bundle, actor));
    } finally {
      release();
    }
  });
}
