/**
 * The evidence bundle (`vgate.bundle/1`): what one vgate command proved about one service at one commit, as the
 * server stores it (docs/architecture-platform.md). The manifest binds every file by SHA-256 and size; a runner signs
 * the manifest's canonical JSON (packages/verification/signing.ts, `vgate.signature/1`, Ed25519).
 *
 * This module is shared by the CLI (`vgate push`), the server and the dashboard. It is part of the CLI runtime, so it
 * has no dependencies: plain types and plain validation.
 */

export const BUNDLE_SCHEMA = 'vgate.bundle/1';

/** Which vgate command produced the bundle; `manual` is a person's own test result, uploaded in the dashboard. */
export const BUNDLE_KINDS = [
  'gate',
  'guard',
  'decision',
  'resources',
  'load',
  'dast',
  'invariants',
  'mutation',
  'migrations',
  'smoke',
  'canary',
  'verification',
  'reproduction',
  'manual',
  'journey',
  'other',
] as const;
export type BundleKind = (typeof BUNDLE_KINDS)[number];

/**
 * What the evidence concluded, normalised across kinds so a dashboard can colour and count it:
 * passed (gate pass, decision merge, resources pass), failed (gate fail, decision blocked, resources breach),
 * attention (a person must look: needs-approval, regressed, needs-review, inconclusive, below a mutation threshold),
 * neutral (nothing to judge: not-applicable, informational).
 */
export const OUTCOMES = ['passed', 'failed', 'attention', 'neutral'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** What a person looks at, beside vgate's own JSON documents. */
export const ARTIFACT_KINDS = ['screenshot', 'video', 'trace', 'log', 'junit', 'report', 'other'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface BundleFile {
  /** Where the file was, relative to the project's reports directory, `/`-separated (`ui/home.png`). */
  path: string;
  /** Lower-case hex SHA-256 of the bytes. */
  sha256: string;
  /** Bytes. */
  size: number;
  /**
   * As recorded at push time. It is a claim by the pusher, never trusted for rendering: the server serves a file
   * inline only when this is in INLINE_MEDIA_TYPES, and everything else as an `application/octet-stream`
   * attachment (see servedAs).
   */
  mediaType: string;
}

export interface BundleDocument extends BundleFile {
  /** The document's own `schema` field (`vgate.verdict/1`, ...). */
  schema: string;
}

export interface BundleArtifact extends BundleFile {
  kind: ArtifactKind;
  /** Optional: the test or scenario it belongs to (`[ORD-201] creates an order`). */
  test?: string;
}

export interface BundleManifest {
  schema: typeof BUNDLE_SCHEMA;
  /** A UUID chosen by the pusher: re-sending the same bundle is idempotent. */
  id: string;
  /** The project's slug on the server. */
  project: string;
  /** The service the evidence is about; absent for project-wide evidence (a decision). */
  service?: string;
  /** Where in the ladder it ran: `pr`, `sit`, `uat`, `production`, or a project's own stage name. */
  stage: string;
  kind: BundleKind;
  /** A short title for lists (`gate example-orders/local`). */
  title: string;
  outcome: Outcome;
  /** The evidence's own verdict word, as vgate wrote it (`pass`, `blocked`, `breach`, ...). */
  verdict: string;
  /** One-line summary, as vgate printed it. */
  summary: string;
  commit: { sha: string | null; branch?: string; dirty: boolean };
  /**
   * The pull or merge request. `headSha` is its head commit, full length: the commit a code host shows on the request
   * (on GitHub, CI checks out a synthetic merge commit instead), so a status set for sign-off must go there.
   */
  pullRequest?: { number: number; url?: string; headSha?: string };
  /** The build under test, when known (an image digest): what M2's stage ladder binds promotions to. */
  build?: { digest: string };
  /**
   * Where it ran. `sha` is the commit the CI checked out (GITHUB_SHA, CI_COMMIT_SHA): it differs from `commit.sha` when
   * the document judged another commit than the job checked out (a planted or carried-over file, a merge ref).
   */
  ci?: { provider: string; runUrl?: string; job?: string; sha?: string };
  /**
   * The change the evidence belongs to, for change-level numbers (accepted changes, rework, reverts): `id` groups every
   * run of one pull request (`pr-123`), merge request (`mr-45`) or branch (`branch-<slug>-<hash>`, see changeIdOf);
   * `revert` marks a change that undoes an earlier one.
   */
  change?: { id: string; revert?: boolean };
  /** The agent job this evidence answers (docs/agents.md): the server checks the job is claimed by the pushing runner. */
  job?: { id: string };
  /**
   * What producing this evidence cost, when an agent did the work (a runner's claim, summed per change into cost per
   * accepted change). Absent: not measured, never zero.
   */
  cost?: { usd?: number; inputTokens?: number; outputTokens?: number; agent?: string };
  /**
   * `kind: manual` only: the manual acceptance criteria this person's run evidences (docs/criteria.md). Automated
   * evidence about criteria travels as a `vgate.criteria/1` document instead.
   */
  criteria?: string[];
  /**
   * `kind: journey` only, and required there: the cross-service journey this run judged (docs/journeys.md). `service`
   * is then the journey's name; `members` names every service the journey ran with and its build digest (null for a
   * local build in a sealed run).
   */
  journey?: ManifestJourney;
  startedAt: string;
  finishedAt: string;
  /** The vgate version that produced it. */
  vgateVersion: string;
  documents: BundleDocument[];
  artifacts: BundleArtifact[];
}

export interface ManifestJourney {
  name: string;
  /** `local` (sealed) or the stage environment it ran against. */
  env: string;
  members: Array<{ name: string; service: string | null; digest: string | null }>;
}

/** Per-file limits the server enforces; the CLI checks them first so a push fails fast and says why. */
export const LIMITS = {
  maxFiles: 2000,
  maxFileBytes: 512 * 1024 * 1024,
  maxDocumentBytes: 16 * 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024 * 1024,
  maxPathLength: 512,
} as const;

const SHA256 = /^[0-9a-f]{64}$/;
/** packages/schema/criteria.ts CRITERION_ID, repeated so this module stays a single file with no imports. */
const CRITERION_ID = /^[A-Z][A-Z0-9]*(-[A-Z0-9]+)*-AC[1-9][0-9]{0,3}$/;
/** `pr-123`, `mr-45`, `branch-<slug>-<8 hex>`: see changeIdOf. */
export const CHANGE_ID = /^(pr-[1-9][0-9]{0,9}|mr-[1-9][0-9]{0,9}|branch-[a-z0-9][a-z0-9-]{0,80}-[0-9a-f]{8})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const STAGE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** An OCI content digest: `algorithm:encoded` (the OCI image spec grammar); a release binds `sha256:<64 hex>` ones. */
const BUILD_DIGEST = /^[a-z0-9]+(?:[+._-][a-z0-9]+)*:[a-zA-Z0-9=_-]+$/;
/** The digest a release binds (packages/schema: BuildDigest in the API contract). */
const RELEASE_DIGEST = /^sha256:[0-9a-f]{64}$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(;\s*[a-z0-9-]+=[a-z0-9._-]+)?$/i;

/**
 * Whether a relative path is safe to store and show: no absolute paths, no `..`, no backslashes, no control
 * characters (C0, DEL, C1), no Unicode bidirectional or line-separator controls (a name with U+202E can show
 * `gnp.exe` as `exe.png`), no empty segments.
 */
export function safeRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > LIMITS.maxPathLength) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(path)) return false;
  if (path.startsWith('/')) return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/**
 * The problems with a manifest, in plain words; empty when it is valid. Validates shape, limits and internal
 * consistency (unique paths, hashes, the outcome/verdict pairing is left to the producer). Never throws.
 */
export function validateManifest(value: unknown): string[] {
  const problems: string[] = [];
  const add = (problem: string) => problems.push(problem);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return ['the manifest is not an object'];
  const m = value as Record<string, unknown>;
  const str = (key: string, test?: RegExp, optional = false) => {
    const v = m[key];
    if (v === undefined && optional) return;
    if (typeof v !== 'string' || v.length === 0 || v.length > 2000) add(`${key} must be a non-empty string`);
    else if (test && !test.test(v)) add(`${key} is not valid: ${JSON.stringify(v.slice(0, 80))}`);
  };
  if (m.schema !== BUNDLE_SCHEMA) add(`schema must be ${BUNDLE_SCHEMA}`);
  str('id', UUID);
  str('project', SLUG);
  str('service', SLUG, true);
  str('stage', STAGE);
  if (!BUNDLE_KINDS.includes(m.kind as BundleKind)) add(`kind must be one of ${BUNDLE_KINDS.join(', ')}`);
  str('title');
  if (!OUTCOMES.includes(m.outcome as Outcome)) add(`outcome must be one of ${OUTCOMES.join(', ')}`);
  str('verdict');
  if (typeof m.summary !== 'string' || m.summary.length > 4000) add('summary must be a string of at most 4000');
  for (const key of ['startedAt', 'finishedAt'])
    if (typeof m[key] !== 'string' || Number.isNaN(Date.parse(m[key]))) add(`${key} must be an ISO date`);
  str('vgateVersion');

  const commit = m.commit as Record<string, unknown> | undefined;
  if (typeof commit !== 'object' || commit === null) add('commit must be an object');
  else {
    if (commit.sha !== null && (typeof commit.sha !== 'string' || !/^[0-9a-f]{7,64}$/.test(commit.sha)))
      add('commit.sha must be a hex commit id or null');
    if (typeof commit.dirty !== 'boolean') add('commit.dirty must be a boolean');
    if (commit.branch !== undefined && (typeof commit.branch !== 'string' || commit.branch.length > 255))
      add('commit.branch must be a string');
  }
  const pr = m.pullRequest as Record<string, unknown> | undefined;
  if (pr !== undefined && (typeof pr !== 'object' || pr === null || !Number.isInteger(pr.number)))
    add('pullRequest.number must be an integer');
  else if (
    pr !== undefined &&
    pr.headSha !== undefined &&
    (typeof pr.headSha !== 'string' || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(pr.headSha))
  )
    add('pullRequest.headSha must be a full commit id (40 or 64 lower-case hex)');
  const build = m.build as Record<string, unknown> | undefined;
  if (build !== undefined && (typeof build !== 'object' || build === null || typeof build.digest !== 'string'))
    add('build.digest must be a string');
  else if (build !== undefined && (String(build.digest).length > 256 || !BUILD_DIGEST.test(String(build.digest))))
    add('build.digest must be an image digest (algorithm:encoded, at most 256 characters), e.g. sha256:<64 hex>');
  const ci = m.ci as Record<string, unknown> | undefined;
  if (ci !== undefined) {
    if (typeof ci !== 'object' || ci === null || typeof ci.provider !== 'string' || ci.provider.length > 50)
      add('ci.provider must be a string');
    else {
      for (const key of ['runUrl', 'job'])
        if (ci[key] !== undefined && (typeof ci[key] !== 'string' || ci[key].length > 2000))
          add(`ci.${key} must be a string`);
      if (ci.sha !== undefined && (typeof ci.sha !== 'string' || !/^[0-9a-f]{7,64}$/.test(ci.sha)))
        add('ci.sha must be a hex commit id');
    }
  }

  const change = m.change as Record<string, unknown> | undefined;
  if (change !== undefined) {
    if (typeof change !== 'object' || change === null || typeof change.id !== 'string' || !CHANGE_ID.test(change.id))
      add('change.id must match pr-<n>, mr-<n> or branch-<slug>-<hash> (see changeIdOf)');
    else if (change.revert !== undefined && typeof change.revert !== 'boolean') add('change.revert must be a boolean');
  }
  const job = m.job as Record<string, unknown> | undefined;
  if (
    job !== undefined &&
    (typeof job !== 'object' || job === null || typeof job.id !== 'string' || !UUID.test(job.id))
  )
    add('job.id must be a UUID');
  const cost = m.cost as Record<string, unknown> | undefined;
  if (cost !== undefined) {
    if (typeof cost !== 'object' || cost === null) add('cost must be an object');
    else {
      const amount = (key: string, max: number) => {
        const v = cost[key];
        if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > max))
          add(`cost.${key} must be a number from 0 to ${max}`);
      };
      amount('usd', 100_000);
      amount('inputTokens', 1e12);
      amount('outputTokens', 1e12);
      if (
        cost.agent !== undefined &&
        (typeof cost.agent !== 'string' || cost.agent.length === 0 || cost.agent.length > 100)
      )
        add('cost.agent must be a short string');
      if (cost.usd === undefined && cost.inputTokens === undefined && cost.outputTokens === undefined)
        add('cost must name usd or tokens');
    }
  }

  const criteria = m.criteria;
  if (criteria !== undefined) {
    if (m.kind !== 'manual') add('criteria is only for manual bundles');
    else if (!Array.isArray(criteria) || criteria.length === 0 || criteria.length > 200)
      add('criteria must list 1 to 200 criterion ids');
    else if (criteria.some((id) => typeof id !== 'string' || !CRITERION_ID.test(id)))
      add('criteria must hold criterion ids (<STORY>-AC<n>)');
    else if (new Set(criteria).size !== criteria.length) add('criteria must not repeat an id');
  }

  const journey = m.journey;
  if (m.kind === 'journey' && journey === undefined) add('a journey bundle needs journey');
  if (journey !== undefined) {
    if (m.kind !== 'journey') add('journey is only for journey bundles');
    else problems.push(...journeyProblems(journey, m.service as string | undefined));
  }

  const seen = new Set<string>();
  let total = 0;
  let count = 0;
  const files = (key: 'documents' | 'artifacts') => {
    const list = m[key];
    if (!Array.isArray(list)) {
      add(`${key} must be an array`);
      return;
    }
    list.forEach((raw, i) => {
      count++;
      const where = `${key}[${i}]`;
      if (typeof raw !== 'object' || raw === null) return add(`${where} must be an object`);
      const f = raw as Record<string, unknown>;
      if (typeof f.path !== 'string' || !safeRelativePath(f.path)) add(`${where}.path is not a safe relative path`);
      else if (seen.has(f.path)) add(`${where}.path ${f.path} appears twice`);
      else seen.add(f.path);
      if (typeof f.sha256 !== 'string' || !SHA256.test(f.sha256)) add(`${where}.sha256 must be lower-case hex`);
      const limit = key === 'documents' ? LIMITS.maxDocumentBytes : LIMITS.maxFileBytes;
      if (!Number.isInteger(f.size) || (f.size as number) < 0 || (f.size as number) > limit)
        add(`${where}.size must be an integer from 0 to ${limit}`);
      else total += f.size as number;
      if (typeof f.mediaType !== 'string' || !MEDIA_TYPE.test(f.mediaType)) add(`${where}.mediaType is not valid`);
      if (key === 'documents' && (typeof f.schema !== 'string' || !/^vgate\.[a-z-]+\/\d+$/.test(f.schema)))
        add(`${where}.schema must be a vgate schema name`);
      if (key === 'artifacts' && !ARTIFACT_KINDS.includes(f.kind as ArtifactKind))
        add(`${where}.kind must be one of ${ARTIFACT_KINDS.join(', ')}`);
      // A test's title is shown to people: printable, short, no direction overrides.
      if (
        key === 'artifacts' &&
        f.test !== undefined &&
        (typeof f.test !== 'string' ||
          f.test.length === 0 ||
          f.test.length > 500 ||
          // eslint-disable-next-line no-control-regex
          /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/.test(f.test))
      )
        add(`${where}.test must be a printable string of at most 500 characters`);
    });
  };
  files('documents');
  files('artifacts');
  if (count > LIMITS.maxFiles) add(`a bundle holds at most ${LIMITS.maxFiles} files`);
  if (total > LIMITS.maxTotalBytes) add(`a bundle holds at most ${LIMITS.maxTotalBytes} bytes`);
  return problems;
}

/**
 * The outcome of a vgate evidence document's verdict word. Used by `vgate push` to fill the manifest and by the
 * server to cross-check it against the documents it receives: a manifest may not call a failed gate `passed`.
 */
export function outcomeOf(verdict: string): Outcome {
  const v = verdict.toLowerCase();
  if (['pass', 'passed', 'merge', 'auto', 'safe', 'healthy', 'ok'].includes(v)) return 'passed';
  if (['fail', 'failed', 'blocked', 'breach', 'breached'].includes(v)) return 'failed';
  if (['not-applicable', 'not-configured', 'skipped', 'info'].includes(v)) return 'neutral';
  return 'attention';
}

/**
 * The only media types a file may be shown inline with: raster images, video, and plain text or JSON (rendered as
 * text). Never HTML, SVG, XML, PDF or script: an uploaded file must not run in the dashboard's origin.
 */
export const INLINE_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'video/mp4',
  'video/webm',
  'text/plain',
  'application/json',
] as const;

/**
 * How the server serves a stored file: inline with its own type only when the type (without parameters) is in
 * INLINE_MEDIA_TYPES; otherwise as an attachment of type `application/octet-stream`. Text is always served with an
 * explicit UTF-8 charset. Callers must also send `X-Content-Type-Options: nosniff` and
 * `Content-Security-Policy: sandbox; default-src 'none'` on every file response.
 */
export function servedAs(mediaType: string): { contentType: string; inline: boolean } {
  const base = (mediaType.split(';')[0] ?? '').trim().toLowerCase();
  if (!(INLINE_MEDIA_TYPES as readonly string[]).includes(base))
    return { contentType: 'application/octet-stream', inline: false };
  if (base === 'text/plain' || base === 'application/json')
    return { contentType: `${base}; charset=utf-8`, inline: true };
  return { contentType: base, inline: true };
}

/**
 * The change id of a pull request, a merge request or a branch. A branch's id keeps a readable slug and adds 8 hex of
 * the SHA-256 of the exact branch name, so `feature/x` and `feature-x` never collide. `sha256Hex` is injected so this
 * module stays dependency-free and usable in the browser (SubtleCrypto) and in Node/Bun (node:crypto).
 */
export function changeIdOf(
  ref: { pullRequest?: number; mergeRequest?: number; branch?: string },
  sha256Hex: (text: string) => string,
): string | undefined {
  if (ref.pullRequest !== undefined && Number.isInteger(ref.pullRequest) && ref.pullRequest > 0)
    return `pr-${ref.pullRequest}`;
  if (ref.mergeRequest !== undefined && Number.isInteger(ref.mergeRequest) && ref.mergeRequest > 0)
    return `mr-${ref.mergeRequest}`;
  if (!ref.branch) return undefined;
  const slug =
    ref.branch
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80)
      .replace(/-+$/, '') || 'branch';
  return `branch-${slug}-${sha256Hex(ref.branch).slice(0, 8)}`;
}

/** Whether a commit message undoes an earlier commit (`git revert`'s own wording, as GitHub and GitLab keep it). */
export function isRevertMessage(message: string): boolean {
  return /^Revert "/.test(message) || /^This reverts commit [0-9a-f]{7,64}/m.test(message);
}

/** The problems with a manifest's `journey` block (docs/journeys.md), in plain words. */
function journeyProblems(value: unknown, service: string | undefined): string[] {
  const out: string[] = [];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return ['journey must be an object'];
  const j = value as Record<string, unknown>;
  const allowed = new Set(['name', 'env', 'members']);
  for (const key of Object.keys(j)) if (!allowed.has(key)) out.push(`journey.${key} is not a known field`);
  if (typeof j.name !== 'string' || !SLUG.test(j.name)) out.push('journey.name must be a journey name');
  else if (service !== j.name) out.push('service must be the journey name for a journey bundle');
  if (typeof j.env !== 'string' || !STAGE.test(j.env)) out.push('journey.env must be an environment name');
  if (!Array.isArray(j.members) || j.members.length < 2 || j.members.length > 30)
    return [...out, 'journey.members must list 2 to 30 members'];
  const names = new Set<string>();
  j.members.forEach((raw, i) => {
    const at = `journey.members[${i}]`;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out.push(`${at} must be an object`);
    const mem = raw as Record<string, unknown>;
    for (const key of Object.keys(mem))
      if (!['name', 'service', 'digest'].includes(key)) out.push(`${at}.${key} is not a known field`);
    if (typeof mem.name !== 'string' || !SLUG.test(mem.name)) out.push(`${at}.name must be a member name`);
    else if (names.has(mem.name)) out.push(`${at}.name ${mem.name} appears twice`);
    else names.add(mem.name);
    if (mem.service !== null && (typeof mem.service !== 'string' || !SLUG.test(mem.service)))
      out.push(`${at}.service must be a service name or null`);
    if (mem.digest !== null && (typeof mem.digest !== 'string' || !RELEASE_DIGEST.test(mem.digest)))
      out.push(`${at}.digest must be sha256:<64 hex> or null`);
    return undefined;
  });
  return out;
}
