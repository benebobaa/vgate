/**
 * A manual result as a `vgate.bundle/1` manifest: the same contract a runner pushes, with `kind: manual`, no vgate
 * documents and the person's files as artifacts, each bound by its SHA-256 computed here in the browser. The server
 * records the uploader as the origin; validation is packages/schema/bundle.ts's own.
 */
import {
  BUNDLE_SCHEMA,
  LIMITS,
  safeRelativePath,
  validateManifest,
  type ArtifactKind,
  type BundleArtifact,
} from '@vgate/schema';
import type { BundleManifest, Outcome } from '../api/types.ts';

export const MANUAL_OUTCOMES = ['passed', 'failed', 'attention'] as const satisfies readonly Outcome[];
export type ManualOutcome = (typeof MANUAL_OUTCOMES)[number];

/** Lower-case hex SHA-256 of some bytes (SubtleCrypto). */
export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256OfBlob(blob: Blob): Promise<string> {
  return sha256Hex(await blob.arrayBuffer());
}

const BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  txt: 'text/plain',
  log: 'text/plain',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  pdf: 'application/pdf',
  zip: 'application/zip',
  har: 'application/json',
  csv: 'text/csv',
  md: 'text/markdown',
};

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

/** The browser's type for a file when it is a plain valid one, else one from the extension, else octet-stream. */
export function mediaTypeOf(name: string, browserType: string): string {
  const base = browserType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base && MEDIA_TYPE.test(base)) return base;
  const ext = name.toLowerCase().split('.').pop() ?? '';
  return BY_EXTENSION[ext] ?? 'application/octet-stream';
}

/** What kind of evidence a file is, from its media type and name. */
export function artifactKindOf(name: string, mediaType: string): ArtifactKind {
  const lower = name.toLowerCase();
  if (mediaType.startsWith('image/')) return 'screenshot';
  if (mediaType.startsWith('video/')) return 'video';
  if (lower.endsWith('.zip') && lower.includes('trace')) return 'trace';
  if (lower.endsWith('.har')) return 'trace';
  if (/junit.*\.xml$|\.junit\.xml$/.test(lower) || (mediaType.includes('xml') && lower.includes('junit')))
    return 'junit';
  if (mediaType === 'text/plain' || lower.endsWith('.log')) return 'log';
  if (mediaType === 'text/html' || mediaType === 'application/pdf') return 'report';
  return 'other';
}

/** A file name as a safe, unique relative path (`manual/<name>`), keeping the extension. */
/**
 * Characters a stored path may never hold (packages/schema safeRelativePath refuses them): separators, C0 and C1
 * controls, DEL, bidirectional controls and the Unicode line and paragraph separators.
 */
// eslint-disable-next-line no-control-regex
const UNSAFE_NAME = /[\\/\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;

/**
 * A file name as a safe, unique relative path (`manual/<name>`), keeping the extension. The name is cleaned, then
 * checked with the schema's own safeRelativePath; anything it still refuses gets a generated name (`manual/file-N.ext`).
 */
export function safePathFor(name: string, taken: Set<string>): string {
  let base =
    name
      .normalize('NFC')
      .replace(UNSAFE_NAME, '-')
      .replace(/^[.\s]+/, '')
      .trim() || 'file';
  if (base.length > 200) base = base.slice(base.length - 200);
  const dot = base.lastIndexOf('.');
  const rawExt = dot > 0 ? base.slice(dot) : '';
  const ext = /^\.[A-Za-z0-9]{1,12}$/.test(rawExt) ? rawExt.toLowerCase() : '';
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const candidates = function* () {
    yield `manual/${base}`;
    for (let i = 2; i <= 1000; i++) yield `manual/${stem}-${i}${ext}`;
    for (let i = 1; ; i++) yield `manual/file-${i}${ext}`;
  };
  for (const path of candidates()) {
    if (!taken.has(path) && safeRelativePath(path)) {
      taken.add(path);
      return path;
    }
  }
  throw new Error('unreachable');
}

export interface ManualFile {
  name: string;
  size: number;
  type: string;
  sha256: string;
  test?: string;
}

export interface ManualForm {
  project: string;
  service?: string;
  stage: string;
  title: string;
  outcome: ManualOutcome;
  summary: string;
  commitSha?: string;
  branch?: string;
  /** The change the result belongs to (`pr-12`, ...): it then joins that change's story. A manual result never names a cost. */
  changeId?: string;
  /** The manual acceptance criteria this run evidences (docs/criteria.md); left out of the manifest when empty. */
  criteria?: readonly string[];
  /**
   * The build tested (an image digest). Manual evidence counts for a release only on the release's own digest of the
   * service, so a run that names criteria should name it; left out of the manifest when empty.
   */
  buildDigest?: string;
}

export interface BuildOptions {
  id?: string;
  now?: Date;
  vgateVersion?: string;
}

/** The manifest for a manual result; throws with the schema's own problems when it would be rejected. */
export function buildManualManifest(form: ManualForm, files: ManualFile[], options: BuildOptions = {}): BundleManifest {
  const taken = new Set<string>();
  const now = (options.now ?? new Date()).toISOString();
  const artifacts: BundleArtifact[] = files.map((file) => {
    const mediaType = mediaTypeOf(file.name, file.type);
    const artifact: BundleArtifact = {
      path: safePathFor(file.name, taken),
      sha256: file.sha256,
      size: file.size,
      mediaType,
      kind: artifactKindOf(file.name, mediaType),
    };
    const test = file.test?.trim();
    if (test) artifact.test = test.slice(0, 500);
    return artifact;
  });
  const sha = form.commitSha?.trim().toLowerCase() || null;
  const branch = form.branch?.trim();
  const service = form.service?.trim();
  const manifest: BundleManifest = {
    schema: BUNDLE_SCHEMA,
    id: options.id ?? crypto.randomUUID(),
    project: form.project,
    ...(service ? { service } : {}),
    stage: form.stage.trim(),
    kind: 'manual',
    title: form.title.trim(),
    outcome: form.outcome,
    // A person's result has no vgate verdict word of its own: the outcome is the verdict (outcomeOf maps it back).
    verdict: form.outcome,
    summary: form.summary.trim(),
    commit: { sha, ...(branch ? { branch } : {}), dirty: false },
    ...(form.changeId ? { change: { id: form.changeId } } : {}),
    ...(form.buildDigest?.trim() ? { build: { digest: form.buildDigest.trim() } } : {}),
    ...(form.criteria && form.criteria.length > 0 ? { criteria: [...form.criteria] } : {}),
    startedAt: now,
    finishedAt: now,
    vgateVersion: options.vgateVersion ?? 'dashboard',
    documents: [],
    artifacts,
  };
  const problems = validateManifest(manifest);
  if (problems.length > 0) throw new ManifestError(problems);
  return manifest;
}

export class ManifestError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join('; '));
    this.name = 'ManifestError';
    this.problems = problems;
  }
}

export const MANUAL_LIMITS = { maxFiles: LIMITS.maxFiles, maxFileBytes: LIMITS.maxFileBytes } as const;
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const STAGE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** An OCI content digest (`algorithm:encoded`, at most 256 characters): packages/schema/bundle.ts's own grammar. */
export const BUILD_DIGEST_PATTERN = /^[a-z0-9]+(?:[+._-][a-z0-9]+)*:[a-zA-Z0-9=_-]+$/;
export const isBuildDigest = (value: string): boolean => value.length <= 256 && BUILD_DIGEST_PATTERN.test(value);
export const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/;
