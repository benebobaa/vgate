/**
 * `vgate push`: send the evidence in the project's reports directory to a vgate server, one signed bundle per
 * evidence document (docs/push.md, docs/architecture-platform.md "Upload protocol").
 *
 * The runner signs each manifest with its own Ed25519 key; the manifest binds every file by SHA-256 and size, so the
 * server stores exactly these bytes or nothing. Files are read only from inside the reports directory, symlinks are
 * never followed, and a path the bundle schema would refuse is left out with a warning.
 */
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { ProjectConfig } from '../framework/project.ts';
import type { ResourcesReport } from '../framework/resources/types.ts';
import {
  CHECK_KINDS,
  CHECKS,
  checkHeadline,
  checkOutcome,
  checkVerdict,
  type CheckKind,
} from '../packages/schema/checks.ts';
import { headlineOf } from './resources.ts';
import { summarise, type Verdict } from './gate.ts';
import { summariseJourney, type JourneyVerdict } from './journey-gate.ts';
import { git } from './guard.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import {
  AbortedError,
  API_PREFIX,
  BodyError,
  DEFAULT_RETRY,
  errorText,
  fetchSelf,
  httpRequest,
  loadCredentials,
  NetworkError,
  normalizeServer,
  parseJson,
  printable,
  signedRequestHeaders,
  type HttpResponse,
  type LoadedCredentials,
  type RetryPolicy,
  type RunnerCredentials,
  type RunnerInfo,
  withRetry,
} from './runner.ts';
import { VERSION } from './version.ts';
import { exchangeOidc, OidcError, parseOidcProvider, type OidcProvider } from './ci-oidc.ts';
import { ciOidcClaims, signEvidence } from '../packages/verification/signing.ts';
import {
  CRITERIA_SCHEMA,
  sameSummary,
  validateCriteriaDocument,
  type CriteriaDocument,
  type CriteriaSummary,
} from '../packages/schema/criteria.ts';
import {
  isPartial,
  journeyMismatch,
  manifestJourney,
  validateJourneyBlock,
  type JourneyVerdictBlock,
} from '../packages/schema/journey.ts';
import {
  BUNDLE_SCHEMA,
  CHANGE_ID,
  changeIdOf,
  isRevertMessage,
  LIMITS,
  outcomeOf,
  safeRelativePath,
  validateManifest,
  type ArtifactKind,
  type BundleArtifact,
  type BundleDocument,
  type BundleKind,
  type BundleManifest,
  type Outcome,
} from '../packages/schema/bundle.ts';

/** The evidence documents vgate writes, by file name, with the schema each must carry. */
const DOCUMENTS: Record<string, { kind: BundleKind; schema: string }> = {
  'verdict.json': { kind: 'gate', schema: 'vgate.verdict/1' },
  'smoke.json': { kind: 'smoke', schema: 'vgate.verdict/1' },
  'guard.json': { kind: 'guard', schema: 'vgate.guard/1' },
  'decision.json': { kind: 'decision', schema: 'vgate.decision/1' },
  'resources.json': { kind: 'resources', schema: 'vgate.resources/1' },
  // `vgate load`, `vgate dast`, `vgate invariants` (packages/schema/checks.ts): one report shape, judged alike.
  'load.json': { kind: 'load', schema: CHECKS.load.schema },
  'dast.json': { kind: 'dast', schema: CHECKS.dast.schema },
  'invariants.json': { kind: 'invariants', schema: CHECKS.invariants.schema },
  'mutation.json': { kind: 'mutation', schema: 'vgate.mutation/1' },
  'migrations.json': { kind: 'migrations', schema: 'vgate.migrations/1' },
  'canary.json': { kind: 'canary', schema: 'vgate.canary/1' },
  // An agent runner's own documents (docs/agents.md): written by the runner after its deterministic re-check.
  'verification.json': { kind: 'verification', schema: 'vgate.verification/1' },
  'reproduction.json': { kind: 'reproduction', schema: 'vgate.reproduction/1' },
};

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const VIDEO = /\.(webm|mp4)$/i;

/** The media type recorded for a file, by its extension only (never sniffed). */
export function mediaTypeOf(path: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'webm':
      return 'video/webm';
    case 'mp4':
      return 'video/mp4';
    case 'zip':
      return 'application/zip';
    case 'json':
      return 'application/json';
    case 'xml':
      return 'application/xml';
    case 'txt':
    case 'log':
    case 'jsonl':
      return 'text/plain; charset=utf-8';
    case 'html':
    case 'htm':
      return 'text/html';
    case 'md':
      return 'text/markdown';
    default:
      return 'application/octet-stream';
  }
}

/** What a Playwright output file is, for the gallery. */
export function testResultKind(path: string): ArtifactKind {
  if (IMAGE.test(path)) return 'screenshot';
  if (VIDEO.test(path)) return 'video';
  if (/(^|\/|-)trace\.zip$/i.test(path)) return 'trace';
  return 'other';
}

// ---------------------------------------------------------------------------------------------------------------
// Reading the reports directory

interface FileEntry {
  /** Relative to the reports directory, `/`-separated. */
  rel: string;
  abs: string;
  size: number;
  mtimeMs: number;
}

/** The directories (directly under the reports directory) that hold the artifacts vgate's commands write. */
const ARTIFACT_DIRS = [
  'junit',
  'test-results',
  'gate',
  'ui',
  'coverage',
  'mobile',
  'smoke',
  'agent',
  'logs',
  'resources',
];

/** Companion files vgate writes beside a document. */
const COMPANIONS = ['decision.md', 'resources.md', ...CHECK_KINDS.map((kind) => CHECKS[kind].summary)];

/** The three quality checks' kinds: their verdict is checkVerdict's, never the document's verdict word alone. */
const isCheckKind = (kind: BundleKind): kind is CheckKind => (CHECK_KINDS as readonly string[]).includes(kind);

interface Walk {
  files: FileEntry[];
  /** Left out, and why: symlinks, special files, files that vanished or cannot be read. */
  skipped: string[];
}

/**
 * The files vgate writes into the reports directory, and nothing else: the evidence documents and their companions at
 * its top, and everything under the artifact directories. A symlink (file or directory) is never followed; a file
 * that vanishes while it is read is skipped.
 */
export function walkReports(root: string): Walk {
  const out: Walk = { files: [], skipped: [] };
  const relOf = (abs: string) => relative(root, abs).split(sep).join('/');
  const entry = (abs: string): Stats | undefined => {
    try {
      return lstatSync(abs);
    } catch {
      out.skipped.push(`${printable(relOf(abs))} (vanished while it was read)`);
      return undefined;
    }
  };
  const visit = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      out.skipped.push(`${printable(relOf(dir))}/ (unreadable)`);
      return;
    }
    for (const name of names) {
      const abs = join(dir, name);
      const stat = entry(abs);
      if (!stat) continue;
      if (stat.isSymbolicLink()) out.skipped.push(`${printable(relOf(abs))} (a symlink: never followed)`);
      else if (stat.isDirectory()) visit(abs);
      else if (stat.isFile()) out.files.push({ rel: relOf(abs), abs, size: stat.size, mtimeMs: stat.mtimeMs });
      else out.skipped.push(`${printable(relOf(abs))} (not a regular file)`);
    }
  };
  for (const name of [...Object.keys(DOCUMENTS), ...COMPANIONS].sort()) {
    const abs = join(root, name);
    if (!existsSync(abs) && !isLink(abs)) continue;
    const stat = entry(abs);
    if (!stat) continue;
    if (stat.isSymbolicLink()) out.skipped.push(`${name} (a symlink: never followed)`);
    else if (stat.isFile()) out.files.push({ rel: name, abs, size: stat.size, mtimeMs: stat.mtimeMs });
    else out.skipped.push(`${name} (not a regular file)`);
  }
  for (const name of ARTIFACT_DIRS) {
    const abs = join(root, name);
    if (!existsSync(abs) && !isLink(abs)) continue;
    const stat = entry(abs);
    if (!stat) continue;
    if (stat.isSymbolicLink()) out.skipped.push(`${name}/ (a symlink: never followed)`);
    else if (stat.isDirectory()) visit(abs);
  }
  return out;
}

function isLink(abs: string): boolean {
  try {
    return lstatSync(abs).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The files under `reportsDir` that git tracks. Evidence is what this run wrote: a file committed to the repository
 * (by the pull request itself, say) is never pushed as if vgate had produced it.
 */
export function trackedReports(reportsDir: string): Set<string> {
  const listed = git(reportsDir, ['ls-files', '-z', '--', '.']);
  if (listed.code !== 0) return new Set();
  return new Set(listed.out.split('\0').filter((path) => path !== ''));
}

/** An evidence document found in the reports directory, with the files that belong to it. */
export interface Candidate {
  kind: BundleKind;
  document: FileEntry;
  /** The bytes as they are on disk: what is hashed and uploaded. */
  bytes: Buffer;
  /** The document itself: the envelope's payload when it is a signed `{payload, signature}` envelope. */
  payload: Record<string, unknown>;
  signed: boolean;
  /** When the envelope was signed, for a signed document. */
  signedAt?: string;
  /** Gate bundles only: `coverage/criteria.json` when present on disk (untracked, regular file) and bound by verdict.json. */
  criteriaFile?: FileEntry;
  artifacts: Array<FileEntry & { kind: ArtifactKind; test?: string }>;
  /** What was noticed while its artifacts were gathered (a JUnit report that could not be read). */
  warnings: string[];
}

function parseDocument(
  bytes: Buffer,
): { payload: Record<string, unknown>; signed: boolean; signedAt?: string } | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const p = obj.payload;
  const signature = obj.signature as Record<string, unknown> | null | undefined;
  if (typeof p === 'object' && p !== null && !Array.isArray(p) && typeof signature === 'object' && signature !== null)
    return {
      payload: p as Record<string, unknown>,
      signed: true,
      ...(typeof signature.signedAt === 'string' ? { signedAt: signature.signedAt } : {}),
    };
  return { payload: obj, signed: false };
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
/** A code point an XML character reference may name; anything else (out of range, a surrogate) becomes U+FFFD. */
const codePoint = (n: number) =>
  Number.isInteger(n) && n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '\ufffd';
const unescapeXml = (text: string) =>
  text.replace(/&(amp|lt|gt|quot|apos|#\d{1,8}|#x[0-9a-f]{1,8});/gi, (whole, e: string) =>
    e[1] === 'x' || e[1] === 'X'
      ? codePoint(parseInt(e.slice(2), 16))
      : e.startsWith('#')
        ? codePoint(Number(e.slice(1)))
        : (XML_ENTITIES[e.toLowerCase()] ?? whole),
  );

// eslint-disable-next-line no-control-regex
const UNPRINTABLE_TITLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** A test title fit to show: control and direction characters become spaces, whitespace collapses, 500 at most. */
export function cleanTitle(title: string): string | undefined {
  const clean = title.replace(UNPRINTABLE_TITLE, ' ').replace(/\s+/g, ' ').trim().slice(0, 500).trim();
  return clean === '' ? undefined : clean;
}

/**
 * Which test each Playwright output file belongs to, from the JUnit reports: Playwright lists a test's attachments
 * (its screenshot, video, trace) as `[[ATTACHMENT|<path>]]` in the test case's output. Keyed by the path from
 * `test-results/` on, so it does not matter which directory the reporter made the paths relative to.
 */
export function testsOfAttachments(junitXml: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const xml of junitXml)
    for (const m of xml.matchAll(/<testcase\b([^>]*)>([\s\S]*?)<\/testcase>/g)) {
      const name = /\bname="([^"]*)"/.exec(m[1])?.[1];
      const title = name === undefined ? undefined : cleanTitle(unescapeXml(name));
      if (!title) continue;
      for (const a of m[2].matchAll(/\[\[ATTACHMENT\|([^\]\r\n]+)\]\]/g)) {
        const path = a[1].trim().split('\\').join('/');
        const at = path.lastIndexOf('test-results/');
        if (at >= 0) out.set(path.slice(at), title);
      }
    }
  return out;
}

/** Whether a file reads as a JUnit report at all (a `<testsuites>` or `<testsuite>` element). */
export const isJunit = (xml: string) => /<testsuites?[\s>/]/.test(xml);

/**
 * A test's title as well as its Playwright output folder tells it, when no JUnit report names it: the folder is the
 * spec file, the test's title and the project, dashed (`home-spec-ts-renders-the-home-page-chromium`), maybe with
 * `-retry<n>`. The best that can be done is the words back.
 */
export function testOfFolder(folder: string): string | undefined {
  return cleanTitle(
    folder
      .replace(/-retry\d+$/, '')
      .replace(/-(chromium|firefox|webkit|mobile-[a-z0-9-]+)$/, '')
      .replace(/-/g, ' '),
  );
}

/**
 * `<flow> [<platform> <device>]` for a mobile flow's output (`test-results/mobile/<platform>-<device>/<flow>/...`,
 * framework/mobile/run.ts), which JUnit does not name per file; undefined for any other path. Device names are
 * `[a-z0-9-]` and a platform is `android` or `ios`, so the first dash splits them.
 */
export function mobileTestOf(rel: string): string | undefined {
  const hit = /^test-results\/mobile\/(android|ios)-([^/]+)\/([^/]+)\/.+/.exec(rel);
  return hit ? cleanTitle(`${hit[3]} [${hit[1]} ${hit[2]}]`) : undefined;
}

/** The artifacts of a document, from the directories vgate writes them to. */
function artifactsOf(
  kind: BundleKind,
  payload: Record<string, unknown>,
  files: FileEntry[],
  reportsDir: string,
  warnings: string[],
) {
  const under = (sub: string) => files.filter((f) => f.rel.startsWith(`${sub}/`));
  const directly = (sub: string, ext: RegExp) =>
    under(sub).filter((f) => !f.rel.slice(sub.length + 1).includes('/') && ext.test(f.rel));
  const named = (name: string) => files.filter((f) => f.rel === name);
  const out: Array<FileEntry & { kind: ArtifactKind; test?: string }> = [];
  // Playwright's output files are labelled with the test that wrote them: from JUnit when it says, else the folder.
  let labels: Map<string, string> | undefined;
  const testOf = (f: FileEntry): string | undefined => {
    if (!f.rel.startsWith('test-results/')) return undefined;
    const mobile = mobileTestOf(f.rel);
    if (mobile) return mobile;
    if (labels === undefined) {
      // One report at a time: an unreadable or malformed one is skipped with a warning, never the evidence with it.
      const reports: string[] = [];
      for (const j of directly('junit', /\.xml$/i)) {
        let xml: string;
        try {
          xml = readInside(reportsDir, j.abs).toString('utf8');
        } catch (error) {
          warnings.push(`${printable(j.rel)} not read for test names: ${printable((error as Error).message)}`);
          continue;
        }
        if (isJunit(xml)) reports.push(xml);
        else warnings.push(`${printable(j.rel)} is not a JUnit report: its tests do not name the screenshots`);
      }
      labels = testsOfAttachments(reports);
    }
    // test-results/<suite>/<test folder>/<file> (or, from older runs, test-results/<test folder>/<file>).
    const parts = f.rel.split('/');
    return labels.get(f.rel) ?? (parts.length > 2 ? testOfFolder(parts[parts.length - 2]) : undefined);
  };
  const add = (list: FileEntry[], as: ArtifactKind | ((f: FileEntry) => ArtifactKind)) =>
    list.forEach((f) => {
      const test = testOf(f);
      out.push({ ...f, kind: typeof as === 'function' ? as(f) : as, ...(test ? { test } : {}) });
    });
  // Playwright's output of this run only: a file older than the run (a screenshot an earlier run left behind) is not
  // its evidence. A second of slack for file systems that round modification times.
  const since = Date.parse(String(payload.startedAt)) - 1000;
  const fresh = (f: FileEntry) => Number.isNaN(since) || f.mtimeMs >= since;
  switch (kind) {
    case 'journey': {
      // Only what this journey run wrote: the JUnit its verdict names, its logs and Playwright output. A service
      // gate's JUnit, coverage reports or screenshots left in the same reports directory are not its evidence.
      const listed = new Set(
        Array.isArray((payload.evidence as Record<string, unknown> | undefined)?.junit)
          ? ((payload.evidence as Record<string, unknown>).junit as unknown[]).filter(
              (j): j is string => typeof j === 'string',
            )
          : [],
      );
      add(
        directly('junit', /\.xml$/i).filter(
          (f) => fresh(f) && [...listed].some((n) => n === f.rel || n.endsWith(`/${f.rel}`)),
        ),
        'junit',
      );
      add(under('test-results').filter(fresh), (f) => testResultKind(f.rel));
      add(directly('gate', /\.log$/i).filter(fresh), 'log');
      break;
    }
    case 'gate':
      add(directly('junit', /\.xml$/i), 'junit');
      add(under('test-results').filter(fresh), (f) => testResultKind(f.rel));
      add(directly('gate', /\.log$/i), 'log');
      add(under('ui'), (f) => (IMAGE.test(f.rel) ? 'screenshot' : 'other'));
      // coverage/criteria.json is never an artifact: it travels as a vgate.criteria/1 document only when verdict.json binds it.
      add(
        under('coverage').filter((f) => f.rel !== 'coverage/criteria.json'),
        'report',
      );
      // A mobile service's findings (crashes, ANRs, accessibility): one JSON object per line.
      add(
        under('mobile').filter((f) => f.rel.endsWith('.jsonl') && fresh(f)),
        'report',
      );
      // What the app logged that it must not (docs/logs.md): the masked findings only. The raw capture beside it
      // (logs/<service>/app.log) can hold the values themselves and never leaves the machine.
      add(
        under('logs').filter((f) => f.rel === 'logs/findings.jsonl' && fresh(f)),
        'report',
      );
      break;
    case 'smoke': {
      // junit/ and test-results/ are shared with the gate: only what this smoke run wrote belongs to it.
      add(under('smoke'), (f) => (/\.(log|txt)$/i.test(f.rel) ? 'log' : 'other'));
      add(directly('junit', /\.xml$/i).filter(fresh), 'junit');
      add(under('test-results').filter(fresh), (f) => testResultKind(f.rel));
      break;
    }
    case 'decision':
      add(named('decision.md'), 'report');
      break;
    case 'resources':
      add(named('resources.md'), 'report');
      // The profile evidence of this run (vgate resources --profile): the diff, the flame graphs, each side's pprof. The
      // run's marker (`<service>.run.json`) is vgate's bookkeeping, and a file older than the run is an earlier run's.
      add(
        under('resources').filter((f) => !f.rel.endsWith('.run.json') && fresh(f)),
        (f) => (/\.(json|html)$/i.test(f.rel) ? 'report' : 'other'),
      );
      break;
    case 'load':
    case 'dast':
    case 'invariants':
      add(named(CHECKS[kind].summary), 'report');
      break;
    case 'verification':
    case 'reproduction':
      // What an agent runner wrote (cli/runner-serve.ts): the agent's tests as reports, its transcript and the
      // runner's own test logs as logs, and the JUnit and Playwright output of the runner's re-check.
      add(under('agent'), (f) =>
        /\.(log|txt)$/i.test(f.rel) ? 'log' : /\.xml$/i.test(f.rel) && f.rel.includes('/junit/') ? 'junit' : 'report',
      );
      add(directly('junit', /\.xml$/i).filter(fresh), 'junit');
      add(under('test-results').filter(fresh), (f) => testResultKind(f.rel));
      add(directly('gate', /\.log$/i).filter(fresh), 'log');
      break;
    default:
      break;
  }
  return out;
}

export interface Collected {
  candidates: Candidate[];
  skipped: string[];
}

/**
 * The evidence documents at the top of the reports directory (exactly where vgate's commands write them), each with
 * its artifacts. Files git tracks are skipped: `tracked` lists them (relative to the reports directory).
 */
export function collect(
  reportsDir: string,
  filter: { kind?: string; service?: string } = {},
  tracked: Set<string> = new Set(),
): Collected {
  const walk = walkReports(reportsDir);
  const skipped = [...walk.skipped];
  const committed = walk.files.filter((f) => tracked.has(f.rel));
  for (const f of committed)
    skipped.push(`${printable(f.rel)} (committed to the repository: evidence is only what this run wrote)`);
  const files = walk.files.filter((f) => !tracked.has(f.rel));
  const candidates: Candidate[] = [];
  for (const file of files) {
    const known = DOCUMENTS[file.rel];
    if (!known) continue;
    if (
      filter.kind !== undefined &&
      filter.kind !== known.kind &&
      !(file.rel === 'verdict.json' && filter.kind === 'journey')
    )
      continue;
    if (file.size > LIMITS.maxDocumentBytes) {
      skipped.push(`${file.rel} (a document of ${file.size} bytes; the limit is ${LIMITS.maxDocumentBytes})`);
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = readInside(reportsDir, file.abs);
    } catch (error) {
      skipped.push(`${file.rel} (${printable((error as Error).message)})`);
      continue;
    }
    const parsed = parseDocument(bytes);
    if (!parsed) {
      skipped.push(`${file.rel} (not a JSON object)`);
      continue;
    }
    if (parsed.payload.schema !== known.schema) {
      skipped.push(`${file.rel} (schema ${printable(String(parsed.payload.schema))}, expected ${known.schema})`);
      continue;
    }
    const kind: BundleKind = known.kind === 'gate' && parsed.payload.journey !== undefined ? 'journey' : known.kind;
    if (filter.kind !== undefined && filter.kind !== kind) continue;
    const service = typeof parsed.payload.service === 'string' ? parsed.payload.service : undefined;
    if (filter.service !== undefined && service !== filter.service) continue;
    const warnings: string[] = [];
    const criteriaFile =
      (kind === 'gate' || kind === 'journey') && parsed.payload.criteria !== undefined
        ? files.find((f) => f.rel === 'coverage/criteria.json')
        : undefined;
    candidates.push({
      kind,
      document: { ...file, size: bytes.length },
      bytes,
      ...parsed,
      ...(criteriaFile ? { criteriaFile } : {}),
      artifacts: artifactsOf(kind, parsed.payload, files, reportsDir, warnings),
      warnings,
    });
  }
  return { candidates, skipped };
}

/**
 * Reads a file only if it is still a regular file inside `root`: opened without following a final symlink, and its
 * real path checked to be under the real reports directory (a directory swapped for a symlink after the walk).
 */
function openInside(root: string, abs: string): number {
  const real = realpathSync(abs);
  const top = realpathSync(root);
  if (!real.startsWith(`${top}${sep}`)) throw new Error(`${abs} is outside the reports directory`);
  const fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    throw new Error(`${abs} is not a regular file`);
  }
  return fd;
}

function readInside(root: string, abs: string): Buffer {
  const fd = openInside(root, abs);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function hashInside(root: string, abs: string): Promise<{ sha256: string; size: number }> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let size = 0;
    const stream = createReadStream('', { fd: openInside(root, abs) });
    stream.on('data', (chunk: Buffer) => {
      hash.update(chunk);
      size += chunk.length;
    });
    stream.on('error', reject);
    stream.on('end', () => resolve({ sha256: hash.digest('hex'), size }));
  });
}

/**
 * A stream of exactly `size` bytes of an already open file, from its start, that fails (before passing on the last
 * bytes) unless they hash to `sha256`: a file that changed, grew or shrank after it was hashed is never sent as if it
 * were the one the manifest names.
 */
export function verifiedStream(fd: number, size: number, sha256: string): Transform {
  const hash = createHash('sha256');
  let seen = 0;
  // The latest chunk is held back until the next one arrives, and the last one until the hash is known: a mismatch
  // fails the stream before the request's body is complete, so the server never receives the whole wrong file.
  let held: Buffer | undefined;
  const check = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length;
      hash.update(chunk);
      if (seen > size) return done(new BodyError('the file grew after it was hashed'));
      const previous = held;
      held = chunk;
      done(null, previous);
    },
    flush(done) {
      if (seen !== size) return done(new BodyError(`the file shrank after it was hashed (${seen} of ${size} bytes)`));
      if (hash.digest('hex') !== sha256) return done(new BodyError('the file changed after it was hashed'));
      done(null, held);
    },
  });
  if (size === 0) {
    check.end();
    return check;
  }
  const source = createReadStream('', { fd, start: 0, end: size - 1, autoClose: false });
  source.on('error', (error) => check.destroy(new BodyError(error.message)));
  return source.pipe(check);
}

/**
 * The bundle id: a UUID (version 5 layout) from the project, stage, kind and the document's own SHA-256. Pushing the
 * same document again (a retried job, a re-run) names the same bundle, so the server's idempotency keeps one run.
 */
export function bundleId(project: string, stage: string, kind: string, documentSha256: string): string {
  const h = createHash('sha256').update(`vgate.bundle/1\0${project}\0${stage}\0${kind}\0${documentSha256}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// The manifest

export interface CiContext {
  provider: 'github' | 'gitlab' | 'local';
  runUrl?: string;
  job?: string;
  branch?: string;
  /** The pull or merge request; `headSha` is its head commit, full length, when the CI says which. */
  pullRequest?: { number: number; url?: string; headSha?: string };
  /** The commit CI checked out, for evidence that names none of its own (smoke, canary). */
  sha?: string;
  /** Whether the checked-out commit is one the CI made up: GitHub's refs/pull/<n>/merge, GitLab's merged results. */
  mergeCommit?: true;
  /** A push to the repository's default branch: not a change under review. */
  defaultBranch?: true;
}

const FULL_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

export interface GithubEvent {
  pullRequest: { headSha?: string; title?: string; body?: string };
  /** repository.default_branch. */
  defaultBranch?: string;
}

/** What the GitHub event file says, read defensively (a bounded, regular file of JSON); empty outside GitHub. */
export function githubEvent(env: NodeJS.ProcessEnv): GithubEvent {
  const path = env.GITHUB_ACTIONS === 'true' ? env.GITHUB_EVENT_PATH : undefined;
  if (!path) return { pullRequest: {} };
  let event: { pull_request?: unknown; repository?: unknown };
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 5 * 1024 * 1024) return { pullRequest: {} };
    event = JSON.parse(readFileSync(path, 'utf8')) as typeof event;
  } catch {
    return { pullRequest: {} };
  }
  if (typeof event !== 'object' || event === null) return { pullRequest: {} };
  const pr = (
    typeof event.pull_request === 'object' && event.pull_request !== null ? event.pull_request : {}
  ) as Record<string, unknown>;
  const head = (pr.head as Record<string, unknown> | undefined)?.sha;
  const repo = (typeof event.repository === 'object' && event.repository !== null ? event.repository : {}) as Record<
    string,
    unknown
  >;
  return {
    pullRequest: {
      ...(typeof head === 'string' && FULL_SHA.test(head) ? { headSha: head } : {}),
      ...(typeof pr.title === 'string' ? { title: pr.title.slice(0, 1000) } : {}),
      ...(typeof pr.body === 'string' ? { body: pr.body.slice(0, 65_536) } : {}),
    },
    ...(typeof repo.default_branch === 'string' && repo.default_branch !== ''
      ? { defaultBranch: repo.default_branch }
      : {}),
  };
}

/**
 * Where this push runs: provider, run URL, job, branch and pull/merge request (with its head commit), from the CI's own
 * variables and, on GitHub, the event file.
 *
 * The merge request's head on GitLab: CI_MERGE_REQUEST_SOURCE_BRANCH_SHA (set in merged-results and merge-train
 * pipelines, where CI_COMMIT_SHA is a merge GitLab made), else CI_COMMIT_SHA only in a detached merge-request
 * pipeline, where it is the source branch's head. Otherwise none is claimed.
 */
export function ciContext(env: NodeJS.ProcessEnv, cwd?: string): CiContext {
  const gitlab = env.GITLAB_CI === 'true';
  const github = env.GITHUB_ACTIONS === 'true';
  const event = github ? githubEvent(env) : { pullRequest: {} as GithubEvent['pullRequest'] };
  const mergeResults = ['merged_result', 'merge_train'].includes(env.CI_MERGE_REQUEST_EVENT_TYPE ?? '');
  const ctx: CiContext = { provider: github ? 'github' : gitlab ? 'gitlab' : 'local' };
  if ((github && /^refs\/pull\/\d+\/merge$/.test(env.GITHUB_REF ?? '')) || (gitlab && mergeResults))
    ctx.mergeCommit = true;
  if (
    (github &&
      env.GITHUB_EVENT_NAME === 'push' &&
      event.defaultBranch !== undefined &&
      env.GITHUB_REF === `refs/heads/${event.defaultBranch}`) ||
    (gitlab && !!env.CI_COMMIT_BRANCH && env.CI_COMMIT_BRANCH === env.CI_DEFAULT_BRANCH)
  )
    ctx.defaultBranch = true;
  if (github && env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID)
    ctx.runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  else if (gitlab && env.CI_PIPELINE_URL) ctx.runUrl = env.CI_PIPELINE_URL;
  const job = github ? env.GITHUB_JOB : gitlab ? env.CI_JOB_NAME : undefined;
  if (job) ctx.job = job;

  const branch =
    env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || env.CI_COMMIT_REF_NAME;
  if (branch) ctx.branch = branch;
  else if (cwd) {
    const head = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (head.code === 0 && head.out.trim() !== '' && head.out.trim() !== 'HEAD') ctx.branch = head.out.trim();
  }

  const pr = /^refs\/pull\/(\d+)\/(merge|head)$/.exec(env.GITHUB_REF ?? '');
  if (pr) {
    const number = Number(pr[1]);
    ctx.pullRequest = {
      number,
      ...(env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY
        ? { url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/pull/${number}` }
        : {}),
      ...(event.pullRequest.headSha ? { headSha: event.pullRequest.headSha } : {}),
    };
  } else if (env.CI_MERGE_REQUEST_IID && /^\d+$/.test(env.CI_MERGE_REQUEST_IID)) {
    const number = Number(env.CI_MERGE_REQUEST_IID);
    const project = env.CI_MERGE_REQUEST_PROJECT_URL || env.CI_PROJECT_URL;
    const source = env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA;
    const headSha =
      source && FULL_SHA.test(source)
        ? source
        : env.CI_MERGE_REQUEST_EVENT_TYPE === 'detached' && env.CI_COMMIT_SHA && FULL_SHA.test(env.CI_COMMIT_SHA)
          ? env.CI_COMMIT_SHA
          : undefined;
    ctx.pullRequest = {
      number,
      ...(project ? { url: `${project}/-/merge_requests/${number}` } : {}),
      ...(headSha ? { headSha } : {}),
    };
  }
  const sha = env.GITHUB_SHA || env.CI_COMMIT_SHA;
  if (sha && /^[0-9a-f]{7,64}$/.test(sha)) ctx.sha = sha;
  return ctx;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/**
 * A commit id at full length: as given when it is, resolved in the checkout at `cwd` when it is short, null when it
 * cannot be resolved (a short id says too little to bind evidence to).
 */
export function fullSha(cwd: string | undefined, sha: string | undefined): string | null {
  if (sha === undefined || !/^[0-9a-f]{7,64}$/.test(sha)) return null;
  if (FULL_SHA.test(sha)) return sha;
  if (!cwd) return null;
  const resolved = git(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
  const out = resolved.out.trim();
  return resolved.code === 0 && FULL_SHA.test(out) ? out : null;
}

/**
 * The commit the document says it judged: a TreeState (`commit`, or a guard's `head`), a decision's `head`, else (smoke,
 * canary: a deployment, not a tree) the commit CI checked out. Always full length or null.
 */
function commitOf(
  kind: BundleKind,
  payload: Record<string, unknown>,
  ci: CiContext,
  cwd?: string,
): BundleManifest['commit'] {
  const branch = ci.branch ? { branch: ci.branch } : {};
  const tree = (kind === 'guard' ? payload.head : payload.commit) as Record<string, unknown> | undefined;
  if (typeof tree === 'object' && tree !== null)
    return { sha: fullSha(cwd, str(tree.sha)), dirty: tree.dirty === true, ...branch };
  if (kind === 'decision' && str(payload.head))
    return { sha: fullSha(cwd, str(payload.head)), dirty: false, ...branch };
  // An agent runner's documents name the commit they judged: the pull request's head, or the reproduction's commit.
  if (kind === 'verification' && str(payload.headSha))
    return { sha: fullSha(cwd, str(payload.headSha)), dirty: false, ...branch };
  if (kind === 'reproduction' && str(payload.commitSha))
    return { sha: fullSha(cwd, str(payload.commitSha)), dirty: false, ...branch };
  return { sha: fullSha(cwd, ci.sha), dirty: false, ...branch };
}

/**
 * The outcome the manifest records for a document: its verdict word's (outcomeOf), except that a gate verdict that ran
 * only some steps is never `passed` (it says nothing about the others): a person looks. Exported for scripts/dogfood.ts.
 */
export function outcomeFor(kind: BundleKind, payload: Record<string, unknown>): Outcome {
  // An agent runner's documents (docs/agents.md "Evidence documents"): a FAIL blocks only when a test the runner re-ran
  // backs it; a reproduction is for a person to look at, never a verdict on a change.
  if (kind === 'verification') {
    const word = (typeof payload.verdict === 'string' ? payload.verdict : '').toUpperCase();
    if (word === 'PASS') return 'passed';
    return word === 'FAIL' && payload.evidenceBacked === true ? 'failed' : 'attention';
  }
  if (kind === 'reproduction')
    return payload.reproduced === false && payload.result === 'pass' ? 'neutral' : 'attention';
  // Fail-closed: a verdict word this version does not know, a dropped findings list or a `block` finding is never a pass.
  if (isCheckKind(kind)) return checkOutcome(checkVerdict(payload));
  const outcome = outcomeOf(verdictOf(kind, payload));
  if (kind === 'journey' && outcome === 'passed') {
    const partial =
      payload.complete === false ||
      (validateJourneyBlock(payload.journey).length === 0 && isPartial(payload.journey as JourneyVerdictBlock));
    if (partial) return 'attention';
  }
  return kind === 'gate' && payload.complete === false && outcome === 'passed' ? 'attention' : outcome;
}

/** The full message of a commit in the checkout at `cwd`, or undefined when it is not there (a shallow clone). */
function commitMessage(cwd: string | undefined, rev: string): string | undefined {
  if (!cwd || !/^([0-9a-f]{7,64}|HEAD)$/.test(rev)) return undefined;
  const shown = git(cwd, ['log', '-1', '--format=%B', rev]);
  return shown.code === 0 ? shown.out : undefined;
}

export interface ChangeContext {
  /** pr-<n>, mr-<n>, branch-<slug>-<hash>; undefined when there is none to tell, or on the default branch. */
  id?: string;
  /** Where the id came from, for the dry run. */
  idFrom: string;
  /** The pull or merge request's head commit, title and body, when the CI says. */
  request: { kind: 'pull request' | 'merge request'; headSha?: string; title?: string; body?: string } | undefined;
  /** The commit the CI made up (refs/pull/<n>/merge, merged results): its message says nothing about the change. */
  mergeCommit?: string;
  cwd?: string;
}

const sha256Hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * The change every bundle of this push belongs to: --change, else the pull/merge request, else the branch. A push to
 * the default branch (GitHub's push event on refs/heads/<default branch>, GitLab's CI_COMMIT_BRANCH ==
 * CI_DEFAULT_BRANCH) is not a change under review and records none.
 */
export function changeContext(
  ci: CiContext,
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
  override?: string,
): ChangeContext {
  const github = env.GITHUB_ACTIONS === 'true';
  const request: ChangeContext['request'] = ci.pullRequest
    ? github
      ? { kind: 'pull request', headSha: ci.pullRequest.headSha, ...pick(githubEvent(env).pullRequest) }
      : {
          kind: 'merge request',
          headSha: ci.pullRequest.headSha,
          ...(env.CI_MERGE_REQUEST_TITLE ? { title: env.CI_MERGE_REQUEST_TITLE } : {}),
          ...(env.CI_MERGE_REQUEST_DESCRIPTION ? { body: env.CI_MERGE_REQUEST_DESCRIPTION } : {}),
        }
    : undefined;
  const base = { request, ...(ci.mergeCommit && ci.sha ? { mergeCommit: ci.sha } : {}), cwd };
  if (override !== undefined) return { ...base, id: override, idFrom: '--change' };
  if (ci.defaultBranch) return { ...base, idFrom: 'none: a push to the default branch is not a change under review' };
  const mr =
    env.CI_MERGE_REQUEST_IID && /^\d+$/.test(env.CI_MERGE_REQUEST_IID) ? Number(env.CI_MERGE_REQUEST_IID) : undefined;
  const id = changeIdOf(
    { pullRequest: github ? ci.pullRequest?.number : undefined, mergeRequest: mr, branch: ci.branch },
    sha256Hex,
  );
  const idFrom =
    id === undefined
      ? 'none (no pull request, merge request or branch)'
      : id.startsWith('pr-')
        ? 'GITHUB_REF'
        : id.startsWith('mr-')
          ? 'CI_MERGE_REQUEST_IID'
          : `branch ${ci.branch ?? ''}`;
  return { ...base, ...(id !== undefined ? { id } : {}), idFrom };
}

function pick(pr: GithubEvent['pullRequest']): { title?: string; body?: string } {
  return {
    ...(pr.title !== undefined ? { title: pr.title } : {}),
    ...(pr.body !== undefined ? { body: pr.body } : {}),
  };
}

/**
 * Whether the change is a revert (isRevertMessage), and which message said so: the pull or merge request's head
 * commit, else (a shallow checkout lacks it) the request's title and body (GitHub's Revert button writes
 * `Revert "..."` there), else the judged commit, else HEAD. A merge commit the CI made up is never judged: its message
 * (`Merge <head> into <base>`) says nothing about the change.
 */
export function revertOf(ctx: ChangeContext, commitSha: string | null): { revert: boolean; from: string } {
  const judge = (message: string | undefined, from: string) =>
    message === undefined ? undefined : { revert: isRevertMessage(message), from };
  const request = ctx.request;
  const own = (sha: string | undefined) => (sha !== undefined && sha !== ctx.mergeCommit ? sha : undefined);
  const sha = own(commitSha ?? undefined);
  const found =
    (request?.headSha
      ? judge(commitMessage(ctx.cwd, request.headSha), `${request.kind} head ${request.headSha.slice(0, 12)}`)
      : undefined) ??
    (request?.title !== undefined
      ? judge(`${request.title}\n\n${request.body ?? ''}`, `${request.kind} title and body`)
      : undefined) ??
    (sha ? judge(commitMessage(ctx.cwd, sha), `commit ${sha.slice(0, 12)}`) : undefined) ??
    (ctx.mergeCommit === undefined ? judge(commitMessage(ctx.cwd, 'HEAD'), 'HEAD') : undefined);
  return found ?? { revert: false, from: 'no commit message available' };
}

export interface Cost {
  usd?: number;
  inputTokens?: number;
  outputTokens?: number;
  agent?: string;
}

/**
 * What the agent's work cost, from --cost-* or VGATE_AGENT_COST_USD / _INPUT_TOKENS / _OUTPUT_TOKENS and
 * VGATE_AGENT_NAME (a flag wins per field). Undefined when nothing is given: an unmeasured cost is never 0.
 */
export function parseCost(
  flags: { usd?: string; inputTokens?: string; outputTokens?: string; agent?: string },
  env: NodeJS.ProcessEnv,
): Cost | undefined {
  const pick = (flag: string | undefined, name: string) => flag ?? (env[name] === '' ? undefined : env[name]);
  const usd = pick(flags.usd, 'VGATE_AGENT_COST_USD');
  const input = pick(flags.inputTokens, 'VGATE_AGENT_INPUT_TOKENS');
  const output = pick(flags.outputTokens, 'VGATE_AGENT_OUTPUT_TOKENS');
  const agent = pick(flags.agent, 'VGATE_AGENT_NAME');
  const cost: Cost = {};
  if (usd !== undefined) {
    if (!/^\d{1,6}(\.\d{1,6})?$/.test(usd.trim()) || Number(usd) > 100_000)
      throw new UsageError(
        `--cost-usd (VGATE_AGENT_COST_USD) must be an amount in US dollars such as 0.42, not ${JSON.stringify(usd)}`,
      );
    cost.usd = Number(usd);
  }
  for (const [key, value, name] of [
    ['inputTokens', input, '--cost-input-tokens (VGATE_AGENT_INPUT_TOKENS)'],
    ['outputTokens', output, '--cost-output-tokens (VGATE_AGENT_OUTPUT_TOKENS)'],
  ] as const)
    if (value !== undefined) {
      if (!/^\d{1,12}$/.test(value.trim()))
        throw new UsageError(`${name} must be a whole number of tokens, not ${JSON.stringify(value)}`);
      cost[key] = Number(value);
    }
  if (agent !== undefined) {
    if (!/^[\w .:@/+-]{1,100}$/.test(agent))
      throw new UsageError(
        `--cost-agent (VGATE_AGENT_NAME) must be a short name such as claude-code, not ${JSON.stringify(agent)}`,
      );
    cost.agent = agent;
  }
  if (Object.keys(cost).length === 0) return undefined;
  if (cost.usd === undefined && cost.inputTokens === undefined && cost.outputTokens === undefined)
    throw new UsageError('--cost-agent needs an amount too: --cost-usd, --cost-input-tokens or --cost-output-tokens');
  return cost;
}

/**
 * When the evidence was produced: the document's own times, else (a guard or decision) when its envelope was signed,
 * else the file's modification time. The first two do not change when the file is copied, so a re-push of the same
 * document builds the same manifest.
 */
function timesOf(
  kind: BundleKind,
  payload: Record<string, unknown>,
  mtimeMs: number,
  signedAt?: string,
): { startedAt: string; finishedAt: string } {
  const started = Date.parse(String(payload.startedAt));
  const duration = Number(payload.durationMs);
  if (!Number.isNaN(started)) {
    const finished = Number.isFinite(duration) && duration >= 0 ? started + duration : mtimeMs;
    return {
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date(Math.max(started, finished)).toISOString(),
    };
  }
  if (kind === 'canary' && Array.isArray(payload.rounds) && payload.rounds.length > 0) {
    const at = (payload.rounds as Array<{ at?: unknown }>)
      .map((r) => Date.parse(String(r.at)))
      .filter((t) => !Number.isNaN(t));
    if (at.length > 0)
      return {
        startedAt: new Date(Math.min(...at)).toISOString(),
        finishedAt: new Date(Math.max(...at)).toISOString(),
      };
  }
  const signed = Date.parse(String(signedAt));
  const when = new Date(Number.isNaN(signed) ? mtimeMs : signed).toISOString();
  return { startedAt: when, finishedAt: when };
}

/** The document's own verdict word. */
function verdictOf(kind: BundleKind, payload: Record<string, unknown>): string {
  if (isCheckKind(kind)) return checkVerdict(payload);
  const word = kind === 'guard' || kind === 'decision' ? payload.decision : payload.verdict;
  return typeof word === 'string' && word !== '' ? word : 'unknown';
}

const first = (v: unknown) => (Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined);

/** The one-line summary vgate printed for the document (or the closest one it can be rebuilt as). */
export function summaryOf(kind: BundleKind, payload: Record<string, unknown>): string {
  const service = str(payload.service) ?? '';
  const verdict = verdictOf(kind, payload);
  try {
    switch (kind) {
      case 'gate':
        return summarise(payload as unknown as Verdict);
      case 'journey':
        return summariseJourney(payload as unknown as JourneyVerdict);
      case 'resources':
        return headlineOf(payload as unknown as ResourcesReport);
      case 'load':
      case 'dast':
      case 'invariants':
        return checkHeadline({ ...payload, kind, service, reasons: payload.reasons as string[] });
      case 'guard': {
        const findings = Array.isArray(payload.findings) ? payload.findings.length : 0;
        return verdict === 'auto'
          ? `GUARD auto ${service} vs ${String(payload.base)}: no expectation weakened`
          : `GUARD ${verdict} ${service} vs ${String(payload.base)}: ${findings} finding${findings === 1 ? '' : 's'}`;
      }
      case 'decision':
        return `DECISION ${verdict}${first(payload.reasons) ? `: ${first(payload.reasons)}` : ''}`;
      case 'mutation': {
        const counts = payload.counts as { score?: number | null; killed?: number; survived?: number } | undefined;
        const score = typeof counts?.score === 'number' ? ` score ${Math.round(counts.score * 100)}%` : '';
        return `MUTATION ${verdict} ${service}:${score}${first(payload.reasons) ? ` ${first(payload.reasons)}` : ''}`;
      }
      case 'migrations':
        return `MIGRATIONS ${verdict} ${service}${first(payload.reasons) ? `: ${first(payload.reasons)}` : ''}`;
      case 'smoke': {
        const tests = payload.tests as { total?: number; failed?: number; skipped?: number } | undefined;
        const ran = (tests?.total ?? 0) - (tests?.skipped ?? 0);
        return verdict === 'pass'
          ? `SMOKE PASSED ${service}/${String(payload.environment)}: ${ran} test${ran === 1 ? '' : 's'} passed`
          : `SMOKE FAILED ${service}/${String(payload.environment)}: ${str(payload.reason) ?? `${tests?.failed ?? 0} of ${ran} tests failed`}`;
      }
      case 'canary':
        return `CANARY ${verdict.toUpperCase()} ${service}/${String(payload.environment)}${str(payload.unknown) ? `: ${String(payload.unknown)}` : ''}`;
      case 'verification':
      case 'reproduction':
        return str(payload.summary) ?? `${kind.toUpperCase()} ${verdict}`;
      default:
        return `${kind} ${verdict}`;
    }
  } catch {
    return `${kind.toUpperCase()} ${verdict} ${service}`.trim();
  }
}

function titleOf(kind: BundleKind, payload: Record<string, unknown>): string {
  const service = str(payload.service);
  const env = str(payload.environment);
  if (kind === 'decision') return `decision vs ${str(payload.base) ?? 'base'}`;
  if (kind === 'verification' || kind === 'reproduction') {
    const agent = payload.agent as Record<string, unknown> | undefined;
    const by = agent && str(agent.harness) ? ` by ${String(agent.harness)}` : '';
    return `agent ${kind}${by}`;
  }
  if (kind === 'guard' && service === '_repo') return `guard repository vs ${str(payload.base) ?? 'base'}`;
  if (kind === 'journey') {
    const j =
      typeof payload.journey === 'object' && payload.journey !== null
        ? (payload.journey as Record<string, unknown>)
        : undefined;
    const name = str(j?.name) ?? service;
    const jEnv = str(j?.env) ?? env;
    return [kind, name && jEnv ? `${name}/${jEnv}` : name].filter(Boolean).join(' ');
  }
  return [kind, service && env ? `${service}/${env}` : service].filter(Boolean).join(' ');
}

export interface BundleContext {
  project: string;
  stage: string;
  ci: CiContext;
  buildDigest?: string;
  /** The change the bundles belong to; without it no `change` is recorded. */
  change?: ChangeContext;
  /** The checkout, to resolve a short commit id to its full length. */
  cwd?: string;
}

export interface Prepared {
  candidate: Candidate;
  manifest: BundleManifest;
  /** sha256 -> the file on disk to upload for it. */
  blobs: Map<string, string>;
  /** Files left out of this bundle, and why. */
  warnings: string[];
  /** Problems with secondary bound documents (e.g. coverage/criteria.json); preserved across manifest revalidation. */
  bindingProblems?: string[];
  /** Why this bundle cannot be pushed at all; empty when it can. */
  problems: string[];
  /** Which message decided `change.revert`. */
  revertFrom?: string;
}

function journeyConsistencyProblems(candidate: Candidate, manifest: BundleManifest): string[] {
  if (manifest.kind !== 'journey') return [];
  const blockProblems = validateJourneyBlock(candidate.payload.journey);
  if (blockProblems.length > 0) return blockProblems.map((p) => `verdict.json has an invalid journey block: ${p}`);
  if (!manifest.journey) return ['a journey bundle needs journey'];
  const mismatch = journeyMismatch(manifest.journey, candidate.payload.journey as JourneyVerdictBlock);
  return mismatch ? [mismatch] : [];
}

function revalidate(p: Prepared): void {
  p.problems = [
    ...(p.bindingProblems ?? []),
    ...journeyConsistencyProblems(p.candidate, p.manifest),
    ...validateManifest(p.manifest),
  ];
}

/** The bundle of one document: its files hashed, its manifest filled and validated. */
export async function prepare(reportsDir: string, candidate: Candidate, ctx: BundleContext): Promise<Prepared> {
  const { kind, payload } = candidate;
  const warnings: string[] = [...candidate.warnings];
  const blobs = new Map<string, string>();
  const documentSha = createHash('sha256').update(candidate.bytes).digest('hex');
  blobs.set(documentSha, candidate.document.abs);
  const documents: BundleDocument[] = [
    {
      path: candidate.document.rel,
      sha256: documentSha,
      size: candidate.bytes.length,
      mediaType: 'application/json',
      schema: String(payload.schema),
    },
  ];
  const artifacts: BundleArtifact[] = [];
  for (const file of candidate.artifacts) {
    if (!safeRelativePath(file.rel)) {
      warnings.push(
        `${printable(JSON.stringify(file.rel))} left out: not a path the server stores (control characters, a backslash, or over ${LIMITS.maxPathLength} characters)`,
      );
      continue;
    }
    if (file.size > LIMITS.maxFileBytes) {
      warnings.push(`${file.rel} left out: ${file.size} bytes, over the per-file limit of ${LIMITS.maxFileBytes}`);
      continue;
    }
    let hashed;
    try {
      hashed = await hashInside(reportsDir, file.abs);
    } catch (error) {
      warnings.push(`${printable(file.rel)} left out: ${printable((error as Error).message)}`);
      continue;
    }
    if (!blobs.has(hashed.sha256)) blobs.set(hashed.sha256, file.abs);
    artifacts.push({
      path: file.rel,
      sha256: hashed.sha256,
      size: hashed.size,
      mediaType: mediaTypeOf(file.rel),
      kind: file.kind,
      ...(file.test ? { test: file.test } : {}),
    });
  }

  const verdict = verdictOf(kind, payload);
  const service = str(payload.service);
  const commit = commitOf(kind, payload, ctx.ci, ctx.cwd);
  const bindingProblems: string[] = [];
  let manifestJourneyBlock: BundleManifest['journey'];
  if (kind === 'journey') {
    const jProblems = validateJourneyBlock(payload.journey);
    if (jProblems.length === 0) {
      const block = payload.journey as JourneyVerdictBlock;
      manifestJourneyBlock = manifestJourney(block);
      if (service !== block.name) {
        bindingProblems.push(`verdict.json service (${service ?? 'none'}) does not match journey.name (${block.name})`);
      }
      const payloadEnv = str(payload.environment);
      if (payloadEnv !== undefined && payloadEnv !== block.env) {
        bindingProblems.push(`verdict.json environment (${payloadEnv}) does not match journey.env (${block.env})`);
      }
    }
  }
  if ((kind === 'gate' || kind === 'journey') && payload.criteria !== undefined) {
    const rawBinding = payload.criteria as Record<string, unknown> | null;
    const expectedSha =
      typeof rawBinding === 'object' && rawBinding !== null && typeof rawBinding.sha256 === 'string'
        ? rawBinding.sha256
        : undefined;
    const expectedSummary =
      typeof rawBinding === 'object' &&
      rawBinding !== null &&
      typeof rawBinding.summary === 'object' &&
      rawBinding.summary !== null
        ? (rawBinding.summary as CriteriaSummary)
        : undefined;
    if (!expectedSha || !/^[0-9a-f]{64}$/.test(expectedSha) || !expectedSummary) {
      bindingProblems.push('verdict.json has an invalid criteria binding');
    } else if (!candidate.criteriaFile) {
      bindingProblems.push(
        'verdict.json binds coverage/criteria.json, but coverage/criteria.json is missing (or committed/symlinked)',
      );
    } else if (candidate.criteriaFile.size > LIMITS.maxDocumentBytes) {
      bindingProblems.push(
        `coverage/criteria.json is ${candidate.criteriaFile.size} bytes, over the document limit of ${LIMITS.maxDocumentBytes}`,
      );
    } else {
      let criteriaBytes: Buffer | undefined;
      try {
        criteriaBytes = readInside(reportsDir, candidate.criteriaFile.abs);
      } catch (error) {
        bindingProblems.push(`coverage/criteria.json cannot be read: ${printable((error as Error).message)}`);
      }
      if (criteriaBytes) {
        const actualSha = createHash('sha256').update(criteriaBytes).digest('hex');
        if (actualSha !== expectedSha) {
          bindingProblems.push(
            `coverage/criteria.json does not match verdict.json (sha256 ${actualSha.slice(0, 12)} != ${expectedSha.slice(0, 12)})`,
          );
        } else {
          let parsedCriteria: unknown;
          try {
            parsedCriteria = JSON.parse(criteriaBytes.toString('utf8'));
          } catch {
            bindingProblems.push('coverage/criteria.json is not valid JSON');
          }
          if (parsedCriteria !== undefined) {
            const docProblems = validateCriteriaDocument(parsedCriteria);
            if (docProblems.length > 0) {
              bindingProblems.push(`coverage/criteria.json is not valid: ${docProblems.join('; ')}`);
            } else {
              const doc = parsedCriteria as CriteriaDocument;
              if (!sameSummary(doc.summary, expectedSummary)) {
                bindingProblems.push('coverage/criteria.json summary does not match verdict.json');
              }
              if (doc.service !== service) {
                bindingProblems.push(
                  `coverage/criteria.json is for service ${printable(doc.service)}, not ${printable(service ?? 'none')}`,
                );
              }
              if (doc.commit !== commit.sha) {
                bindingProblems.push(
                  `coverage/criteria.json is for commit ${doc.commit ?? 'none'}, not ${commit.sha ?? 'none'}`,
                );
              }
              if (bindingProblems.length === 0) {
                if (!blobs.has(actualSha)) blobs.set(actualSha, candidate.criteriaFile.abs);
                documents.push({
                  path: 'coverage/criteria.json',
                  sha256: actualSha,
                  size: criteriaBytes.length,
                  mediaType: 'application/json',
                  schema: CRITERIA_SCHEMA,
                });
              }
            }
          }
        }
      }
    }
  }
  const reverted = ctx.change?.id !== undefined ? revertOf(ctx.change, commit.sha) : undefined;
  const manifest: BundleManifest = {
    schema: BUNDLE_SCHEMA,
    id: bundleId(ctx.project, ctx.stage, kind, documentSha),
    project: ctx.project,
    // `_repo` is the guard's name for repository-wide expectations: project-wide evidence, no service.
    ...(service && service !== '_repo' ? { service } : {}),
    stage: ctx.stage,
    kind,
    title: titleOf(kind, payload).slice(0, 200),
    outcome: outcomeFor(kind, payload),
    verdict,
    summary: summaryOf(kind, payload).slice(0, 4000),
    commit,
    ...(ctx.change?.id !== undefined
      ? { change: { id: ctx.change.id, ...(reverted?.revert ? { revert: true } : {}) } }
      : {}),
    ...(ctx.ci.pullRequest ? { pullRequest: ctx.ci.pullRequest } : {}),
    ...(ctx.buildDigest ? { build: { digest: ctx.buildDigest } } : {}),
    ...(manifestJourneyBlock ? { journey: manifestJourneyBlock } : {}),
    ci: {
      provider: ctx.ci.provider,
      ...(ctx.ci.runUrl ? { runUrl: ctx.ci.runUrl } : {}),
      ...(ctx.ci.job ? { job: ctx.ci.job } : {}),
      // What CI checked out, beside what the document says it judged (commit.sha): a mismatch is visible.
      ...(ctx.ci.sha ? { sha: ctx.ci.sha } : {}),
    },
    ...timesOf(kind, payload, candidate.document.mtimeMs, candidate.signedAt),
    vgateVersion: VERSION,
    documents,
    artifacts,
  };
  const problems = [
    ...bindingProblems,
    ...journeyConsistencyProblems(candidate, manifest),
    ...validateManifest(manifest),
  ];
  return {
    candidate,
    manifest,
    blobs,
    warnings,
    ...(bindingProblems.length > 0 ? { bindingProblems } : {}),
    problems,
    ...(reverted ? { revertFrom: reverted.from } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Upload

interface BundleState {
  bundleId: string;
  state: 'pending' | 'complete';
  missing: string[];
  runId?: string | null;
}

export interface PushedBundle {
  id: string;
  kind: BundleKind;
  title: string;
  outcome: string;
  verdict: string;
  files: number;
  bytes: number;
  uploaded?: number;
  runId?: string;
  url?: string;
  /** Why it was not pushed. */
  error?: string;
  warnings: string[];
}

class Refused extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

/** A 4xx is the server's answer about this bundle (exit 1); a 5xx/429 that outlived the retries means not ready (3). */
function check(response: HttpResponse, step: string, ok: number[]): HttpResponse {
  if (ok.includes(response.status)) return response;
  const why = `${step}: HTTP ${response.status}: ${errorText(response)}`;
  throw new Refused(why, response.status >= 500 || response.status === 429 ? EXIT.notReady : EXIT.failed);
}

async function call(
  fn: () => Promise<HttpResponse>,
  retry: RetryPolicy,
  server: string,
  signal?: AbortSignal,
): Promise<HttpResponse> {
  try {
    return await withRetry(fn, retry, undefined, signal);
  } catch (error) {
    if (error instanceof NetworkError)
      throw new Refused(`the server at ${server} cannot be reached: ${error.message}`, EXIT.notReady);
    throw error;
  }
}

/** Runs `work` over `items`, at most `limit` at a time; the first failure stops new work and is thrown. */
async function pool<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: Error | undefined;
  const lane = async () => {
    while (failure === undefined && next < items.length) {
      const item = items[next++];
      try {
        await work(item);
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure !== undefined) throw failure;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason: unknown = signal.reason;
  throw new AbortedError(reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : 'aborted');
}

export async function upload(
  reportsDir: string,
  prepared: Prepared,
  credentials: RunnerCredentials,
  retry: RetryPolicy,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ runId: string; uploaded: number }> {
  throwIfAborted(signal);
  const { manifest } = prepared;
  const journeyProblems = journeyConsistencyProblems(prepared.candidate, manifest);
  if (journeyProblems.length > 0)
    throw new Refused(`refused before sending: ${journeyProblems.join('; ')}`, EXIT.failed);
  const api = `${credentials.server}${API_PREFIX}`;
  const oidc = ciOidcClaims(env);
  const envelope = signEvidence(manifest, {
    algorithm: 'ed25519',
    key: credentials.privateKeyPem,
    keyId: credentials.keyId,
    ...(oidc ? { oidc } : {}),
  });
  // Serialized once: these exact bytes are hashed, signed in the request headers and sent, so the server can check
  // the key before it reads the body and then that the body is the one signed.
  const body = Buffer.from(JSON.stringify(envelope), 'utf8');
  const bodySha256 = createHash('sha256').update(body).digest('hex');
  const posted = await call(
    () =>
      httpRequest(`${api}/bundles`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // Signed per attempt: a retry after a back-off still carries a fresh date.
          ...signedRequestHeaders('POST', `${API_PREFIX}/bundles`, credentials, new Date(), bodySha256),
        },
        body,
        signal,
      }),
    retry,
    credentials.server,
    signal,
  );
  if (posted.status === 409)
    throw new Refused(
      `this document was already pushed as bundle ${manifest.id} with other details (another job, stage metadata or vgate version): the first push stands (HTTP 409: ${errorText(posted)})`,
      EXIT.failed,
    );
  const created = check(posted, 'the server refused the manifest', [200, 201]);
  const state = parseJson<BundleState>(created);
  if (!state || !Array.isArray(state.missing))
    throw new Refused('the server answered the manifest without a list of missing blobs', EXIT.notReady);
  const missing = [...new Set(state.missing)];
  const unknown = missing.filter((sha) => !prepared.blobs.has(sha));
  if (unknown.length > 0)
    throw new Refused(
      `the server asks for blobs this bundle does not list: ${unknown.slice(0, 3).join(', ')}`,
      EXIT.failed,
    );
  const sizes = new Map<string, number>();
  for (const f of [...manifest.documents, ...manifest.artifacts]) sizes.set(f.sha256, f.size);

  const pathOf = (sha: string) =>
    printable([...manifest.documents, ...manifest.artifacts].find((f) => f.sha256 === sha)?.path ?? sha);
  await pool(missing, 4, async (sha) => {
    throwIfAborted(signal);
    const abs = prepared.blobs.get(sha)!;
    const size = sizes.get(sha)!;
    // Opened once, inside the reports directory; every attempt streams the same descriptor from its start and checks
    // the bytes against the manifest while they go.
    let fd: number;
    try {
      fd = openInside(reportsDir, abs);
    } catch (error) {
      throw new Refused(`${pathOf(sha)} cannot be read any more: ${printable((error as Error).message)}`, EXIT.failed);
    }
    try {
      check(
        await call(
          () =>
            httpRequest(`${api}/bundles/${manifest.id}/blobs/${sha}`, {
              method: 'PUT',
              headers: { 'content-type': 'application/octet-stream', 'content-length': String(size) },
              stream: () => verifiedStream(fd, size, sha),
              timeoutMs: 120_000,
              signal,
            }),
          retry,
          credentials.server,
          signal,
        ),
        `the server refused ${pathOf(sha)}`,
        [200, 201, 204],
      );
    } catch (error) {
      if (error instanceof BodyError) throw new Refused(`${pathOf(sha)} was not sent: ${error.message}`, EXIT.failed);
      throw error;
    } finally {
      closeSync(fd);
    }
  });

  throwIfAborted(signal);
  const done = check(
    await call(
      () => httpRequest(`${api}/bundles/${manifest.id}/complete`, { method: 'POST', signal }),
      retry,
      credentials.server,
      signal,
    ),
    'the server refused to complete the bundle',
    [200, 201],
  );
  const final = parseJson<BundleState>(done);
  if (!final || final.state !== 'complete' || !final.runId)
    throw new Refused(
      `the bundle is still ${final?.state ?? 'unknown'} after complete (missing: ${(final?.missing ?? []).length})`,
      EXIT.failed,
    );
  return { runId: final.runId, uploaded: missing.length };
}

// ---------------------------------------------------------------------------------------------------------------
// The command

export interface PushOptions {
  server?: string;
  project?: string;
  stage?: string;
  kind?: string;
  service?: string;
  journey?: string;
  buildDigest?: string;
  /** --change: the change id, instead of the one the CI's variables give. */
  change?: string;
  /** --cost-*: what the agent's work cost (strings as given; validated). */
  cost?: { usd?: string; inputTokens?: string; outputTokens?: string; agent?: string };
  /** --reports: push from this directory (a downloaded CI artifact) instead of the project's reports directory. */
  reports?: string;
  /** --job: the agent job (a UUID) this evidence answers; the server checks the job is claimed by this runner. */
  job?: string;
  /**
   * Programmatic (an agent runner, cli/runner-serve.ts): the pull request the evidence is about, instead of the CI's
   * variables, and the checkout to resolve commits in.
   */
  pullRequest?: { number: number; headSha?: string; url?: string };
  cwd?: string;
  /** Programmatic: where the evidence comes from, instead of the CI's variables (an agent runner is no CI job). */
  ci?: CiContext;
  /** Programmatic: credentials already loaded (an agent runner holds them for its whole life). */
  credentials?: LoadedCredentials;
  /**
   * --oidc github|gitlab: sign with an ephemeral credential the server gave for this CI job's OIDC ID token
   * (cli/ci-oidc.ts) instead of an enrolled runner's key. Needs the server and the project's slug.
   */
  oidc?: string | true;
  /** --audience: the audience to request the GitHub ID token for (default VGATE_OIDC_AUDIENCE, else the server URL). */
  audience?: string;
  dryRun: boolean;
  allowInsecureHttp?: boolean;
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  retry?: RetryPolicy;
  /** Programmatic: aborts upload before completing the bundle when the caller stops. */
  signal?: AbortSignal;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAGE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SHOWN_FILES = 30;

function describe(p: Prepared): string[] {
  const m = p.manifest;
  const files = [...m.documents.map((d) => ({ ...d, kind: 'document' })), ...m.artifacts];
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  return [
    `${printable(m.title)}: ${m.outcome} (${printable(m.verdict)}), ${files.length} file${files.length === 1 ? '' : 's'}, ${bytes} bytes${p.candidate.signed ? ', signed document' : ''}`,
    `  ${printable(m.summary)}`,
    `  bundle ${m.id}; commit ${m.commit.sha ?? 'none'}${m.ci?.sha && m.ci.sha !== m.commit.sha ? ` (CI checked out ${m.ci.sha})` : ''}`,
    `  change ${m.change ? `${m.change.id}${m.change.revert ? ' (a revert' : ' (not a revert'}${p.revertFrom ? `, from ${p.revertFrom})` : ')'}` : 'none'}${m.cost ? `; cost ${JSON.stringify(m.cost)}` : ''}`,
    ...files
      .slice(0, SHOWN_FILES)
      .map((f) => `  ${String(f.size).padStart(10)}  ${f.kind.padEnd(10)}  ${printable(f.path)}`),
    ...(files.length > SHOWN_FILES ? [`  +${files.length - SHOWN_FILES} more`] : []),
    ...p.warnings.map((w) => `  warning: ${w}`),
    ...p.problems.map((problem) => `  cannot push: ${problem}`),
  ];
}

function summaryOfBundle(p: Prepared, extra: Partial<PushedBundle> = {}): PushedBundle {
  const m = p.manifest;
  const files = [...m.documents, ...m.artifacts];
  return {
    id: m.id,
    kind: m.kind,
    title: m.title,
    outcome: m.outcome,
    verdict: m.verdict,
    files: files.length,
    bytes: files.reduce((sum, f) => sum + f.size, 0),
    warnings: p.warnings,
    ...extra,
  };
}

/** --reports: a real directory (not a symlink to one), as an absolute path. */
function reportsDirOf(project: ProjectConfig | undefined, flag: string | undefined): string {
  if (flag === undefined) {
    if (!project)
      throw new UsageError(
        `Pass --reports <dir>, or run inside a vgate project (its reports directory is the default)`,
      );
    return project.reportsDir;
  }
  const dir = resolve(flag);
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch {
    throw new UsageError(`--reports ${dir} does not exist`);
  }
  if (stat.isSymbolicLink()) throw new UsageError(`--reports ${dir} is a symlink: pass the directory itself`);
  if (!stat.isDirectory()) throw new UsageError(`--reports ${dir} is not a directory`);
  return dir;
}

export async function push(project: ProjectConfig | undefined, options: PushOptions): Promise<Result> {
  const env = options.env ?? process.env;
  for (const [flag, value] of [
    ['--project', options.project],
    ['--stage', options.stage],
    ['--kind', options.kind],
    ['--service', options.service],
    ['--journey', options.journey],
    ['--build-digest', options.buildDigest],
    ['--server', options.server],
    ['--change', options.change],
    ['--reports', options.reports],
    ['--job', options.job],
    ['--audience', options.audience],
  ] as const)
    if (value === '') throw new UsageError(`${flag} needs a value`);
  const oidc: OidcProvider | undefined = parseOidcProvider(options.oidc);
  if (oidc === undefined && options.audience !== undefined) throw new UsageError('--audience goes with --oidc github');
  if (oidc === 'gitlab' && options.audience !== undefined)
    throw new UsageError(
      '--audience applies to GitHub only: on GitLab the pipeline sets the audience under `id_tokens:` (aud:)',
    );
  if (options.job !== undefined && !JOB_ID.test(options.job))
    throw new UsageError(`--job must be the agent job's id (a UUID), not ${JSON.stringify(options.job)}`);
  if (options.change !== undefined && !CHANGE_ID.test(options.change))
    throw new UsageError(
      `--change must be pr-<n>, mr-<n> or branch-<slug>-<8 hex>, not ${JSON.stringify(options.change)}`,
    );
  const cost = parseCost(options.cost ?? {}, env);
  const reportsDir = reportsDirOf(project, options.reports);
  if (options.journey !== undefined && options.service !== undefined)
    throw new UsageError('Pass --service or --journey, not both');
  if (options.journey !== undefined && options.kind !== undefined && options.kind !== 'journey')
    throw new UsageError(`--journey only pushes kind journey, not ${options.kind}`);
  const kinds = [...new Set([...Object.values(DOCUMENTS).map((d) => d.kind), 'journey'])];
  if (options.kind !== undefined && !kinds.includes(options.kind))
    throw new UsageError(`--kind must be one of ${kinds.join(', ')}`);
  const stage = options.stage ?? (env.VGATE_STAGE || 'pr');
  if (!STAGE.test(stage))
    throw new UsageError(
      `--stage must be a short lower-case name such as pr, sit, uat or production, not ${JSON.stringify(stage)}`,
    );
  let projectSlug = options.project ?? (env.VGATE_PROJECT_SLUG || undefined);
  if (projectSlug !== undefined && !SLUG.test(projectSlug))
    throw new UsageError(
      `--project must be the project's slug on the server (lower-case, digits, dashes), not ${JSON.stringify(projectSlug)}`,
    );

  const fail = (exitCode: number, summary: string, data?: unknown, next: string[] = []): Result => ({
    command: 'push',
    ok: false,
    exitCode,
    summary,
    data,
    next,
  });

  // --oidc: the credential is made from the job's ID token just before the first request (never for a dry run), so
  // the server and the project it is for must be known now.
  let oidcServer: string | undefined;
  if (oidc !== undefined && !options.dryRun) {
    const raw = options.server ?? (env.VGATE_SERVER || undefined);
    if (raw === undefined) throw new UsageError('--oidc needs the server: pass --server <url> or set VGATE_SERVER');
    if (projectSlug === undefined)
      throw new UsageError('--oidc needs the project: pass --project <slug> or set VGATE_PROJECT_SLUG');
    oidcServer = normalizeServer(raw, options.allowInsecureHttp === true);
  }

  // Credentials: required to push, optional for a dry run (which only borrows the enrolled project's slug).
  let loaded: LoadedCredentials | undefined = options.credentials;
  try {
    if (oidc === undefined)
      loaded ??= loadCredentials({
        server: options.server,
        env,
        configDir: options.configDir,
        allowInsecureHttp: options.allowInsecureHttp,
      });
  } catch (error) {
    if (!options.dryRun) {
      if (error instanceof UsageError) throw error;
      return fail(EXIT.notReady, (error as Error).message);
    }
  }
  if (!loaded && !options.dryRun && oidc === undefined)
    return fail(
      EXIT.notReady,
      'Nothing was pushed: no runner credentials. Set VGATE_SERVER, VGATE_RUNNER_KEY_ID and VGATE_RUNNER_KEY (CI), or enrol this machine',
      undefined,
      [`${CLI} runner enroll --server <url> --token <token>`, `${CLI} push --dry-run`],
    );
  projectSlug ??= loaded?.credentials.project;

  const filterKind = options.journey !== undefined ? 'journey' : options.kind;
  const filterService = options.journey ?? options.service;
  let collected: Collected;
  try {
    collected = lstatSync(reportsDir).isDirectory()
      ? collect(reportsDir, { kind: filterKind, service: filterService }, trackedReports(reportsDir))
      : { candidates: [], skipped: [] };
  } catch {
    collected = { candidates: [], skipped: [] };
  }
  if (collected.candidates.length === 0)
    return {
      command: 'push',
      ok: true,
      exitCode: EXIT.ok,
      summary: `Nothing to push: no vgate evidence${filterKind ? ` of kind ${filterKind}` : ''}${filterService ? ` for ${filterService}` : ''} in ${reportsDir}`,
      data: { reportsDir, bundles: [], skipped: collected.skipped },
      next: [],
      text: collected.skipped.map((s) => `skipped: ${s}`),
    };

  const cwd = options.cwd ?? project?.root ?? process.cwd();
  const ci = options.ci ?? ciContext(env, cwd);
  if (options.pullRequest) ci.pullRequest = options.pullRequest;
  const change = changeContext(ci, env, cwd, options.change);
  // A dry run without a known project still shows every manifest; the slug is filled in at push time.
  const ctx: BundleContext = {
    project: projectSlug ?? 'project',
    stage,
    ci,
    buildDigest: options.buildDigest,
    change,
    cwd,
  };
  const prepared: Prepared[] = [];
  for (const candidate of collected.candidates) prepared.push(await prepare(reportsDir, candidate, ctx));
  if (options.job !== undefined)
    for (const p of prepared) {
      p.manifest.job = { id: options.job.toLowerCase() };
      revalidate(p);
    }
  // The cost is the change's, not each document's: it goes on one bundle of the push (the decision's when there is
  // one, else the gate's, else the first), so summing per change counts it once per push.
  if (cost) {
    const carrier =
      prepared.find((p) => p.manifest.kind === 'verification' || p.manifest.kind === 'reproduction') ??
      prepared.find((p) => p.manifest.kind === 'decision') ??
      prepared.find((p) => p.manifest.kind === 'gate' || p.manifest.kind === 'journey') ??
      prepared[0];
    carrier.manifest.cost = cost;
    revalidate(carrier);
  }

  if (options.dryRun) {
    const blocked = prepared.filter((p) => p.problems.length > 0).length;
    return {
      command: 'push',
      ok: blocked === 0,
      exitCode: blocked === 0 ? EXIT.ok : EXIT.failed,
      summary: `Dry run: ${prepared.length} bundle${prepared.length === 1 ? '' : 's'} would be pushed${blocked > 0 ? `, ${blocked} refused here (see "cannot push")` : ''}${projectSlug ? ` to project ${projectSlug}` : " (project: the enrolled runner's)"}; nothing was sent`,
      data: {
        dryRun: true,
        reportsDir,
        project: projectSlug ?? null,
        manifests: prepared.map((p) => ({ manifest: p.manifest, warnings: p.warnings, problems: p.problems })),
        skipped: collected.skipped,
      },
      next: blocked === 0 ? [`${CLI} push`] : [],
      text: [...prepared.flatMap(describe), ...collected.skipped.map((s) => `skipped: ${s}`)],
    };
  }

  const retry = options.retry ?? DEFAULT_RETRY;
  let ciIdentity: string | undefined;
  if (oidc !== undefined) {
    try {
      const exchanged = await exchangeOidc({
        provider: oidc,
        server: oidcServer!,
        project: projectSlug!,
        audience: options.audience,
        env,
        retry,
        signal: options.signal,
      });
      loaded = exchanged.loaded;
      ciIdentity = exchanged.identity.name;
      // The job's identity may push only to the stages it was registered for; say so before sending anything.
      if (!exchanged.identity.pushStages.includes(stage))
        return fail(
          EXIT.failed,
          `Nothing was pushed: the CI identity "${printable(exchanged.identity.name)}" may push to ${exchanged.identity.pushStages.length > 0 ? exchanged.identity.pushStages.join(', ') : 'no stage'}, not ${stage}`,
          { server: oidcServer, project: projectSlug, stage },
          ['a project admin lists the stage in the CI identity pushStages (docs/stages.md)'],
        );
    } catch (error) {
      if (error instanceof OidcError)
        return fail(error.exitCode, `Nothing was pushed: ${error.message}`, { server: oidcServer }, error.next);
      throw error;
    }
  }
  const credentials = loaded!.credentials;
  if (options.signal?.aborted) {
    const reason: unknown = options.signal.reason;
    const msg = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : 'aborted';
    return fail(EXIT.failed, `Push aborted: ${printable(msg)}`, {
      server: credentials.server,
      project: projectSlug ?? null,
      stage,
      reportsDir,
      bundles: [],
      skipped: collected.skipped,
    });
  }
  // Credentials from the environment carry no project: the server knows the runner's.
  if (!projectSlug) {
    let self: HttpResponse;
    try {
      self = await fetchSelf(credentials, retry);
    } catch (error) {
      return fail(
        EXIT.notReady,
        `Nothing was pushed: the server at ${credentials.server} cannot be reached: ${(error as Error).message}`,
      );
    }
    const runner = parseJson<RunnerInfo>(self);
    if (self.status !== 200 || !runner || typeof runner.project !== 'string')
      return fail(
        self.status >= 500 || self.status === 429 ? EXIT.notReady : EXIT.failed,
        `Nothing was pushed: the server refused runner key ${credentials.keyId} (HTTP ${self.status}): ${errorText(self)}`,
        undefined,
        [`${CLI} runner status`],
      );
    projectSlug = runner.project;
    for (const p of prepared) {
      p.manifest.project = projectSlug;
      p.manifest.id = bundleId(projectSlug, stage, p.manifest.kind, p.manifest.documents[0].sha256);
      revalidate(p);
    }
  }

  const results: PushedBundle[] = [];
  let exitCode: number = EXIT.ok;
  for (const p of prepared) {
    if (options.signal?.aborted) {
      exitCode = Math.max(exitCode, EXIT.failed);
      break;
    }
    if (p.problems.length > 0) {
      results.push(summaryOfBundle(p, { error: `refused before sending: ${p.problems.join('; ')}` }));
      exitCode = Math.max(exitCode, EXIT.failed);
      continue;
    }
    try {
      const { runId, uploaded } = await upload(reportsDir, p, credentials, retry, env, options.signal);
      results.push(
        summaryOfBundle(p, { runId, uploaded, url: `${credentials.server}/projects/${projectSlug}/runs/${runId}` }),
      );
    } catch (error) {
      if (error instanceof AbortedError || options.signal?.aborted) {
        results.push(summaryOfBundle(p, { error: `aborted: ${(error as Error).message}` }));
        exitCode = Math.max(exitCode, EXIT.failed);
        break;
      }
      // Anything but the server's own answer (a file that vanished or changed since it was hashed) fails this bundle.
      const code = error instanceof Refused ? error.exitCode : EXIT.failed;
      results.push(summaryOfBundle(p, { error: (error as Error).message }));
      exitCode = Math.max(exitCode, code);
      // An unreachable server will not be reachable for the next bundle either.
      if (code === EXIT.notReady) break;
    }
  }
  const pushed = results.filter((r) => r.runId);
  const failed = results.filter((r) => r.error);
  const notTried = prepared.length - results.length;
  const text = [
    ...results.map((r) =>
      r.error
        ? `FAILED  ${printable(r.title)} (bundle ${r.id}): ${r.error}`
        : `pushed  ${printable(r.title)}: ${r.outcome} (${printable(r.verdict)}), ${r.files} file${r.files === 1 ? '' : 's'}, ${r.uploaded} uploaded -> ${r.url}`,
    ),
    ...results.flatMap((r) => r.warnings.map((w) => `warning: ${printable(r.title)}: ${w}`)),
    ...collected.skipped.map((s) => `skipped: ${s}`),
  ];
  const summary =
    failed.length > 0
      ? `${failed.length} of ${prepared.length} bundle${prepared.length === 1 ? '' : 's'} not pushed${notTried > 0 ? ` (${notTried} not tried)` : ''}: ${printable(failed[0].title)}: ${failed[0].error}`
      : options.signal?.aborted
        ? `Push aborted (${notTried} bundle${notTried === 1 ? '' : 's'} not tried)`
        : `Pushed ${pushed.length} bundle${pushed.length === 1 ? '' : 's'} to ${credentials.server} (project ${projectSlug}, stage ${stage})`;
  return {
    command: 'push',
    ok: exitCode === EXIT.ok,
    exitCode,
    summary,
    data: {
      server: credentials.server,
      project: projectSlug,
      stage,
      reportsDir,
      bundles: results,
      skipped: collected.skipped,
      ...(ciIdentity ? { ciIdentity } : {}),
    },
    next: exitCode === EXIT.notReady ? [`${CLI} runner status`] : [],
    text,
  };
}
