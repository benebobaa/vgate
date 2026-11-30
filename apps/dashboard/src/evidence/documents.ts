/**
 * The vgate evidence documents a run can carry (RunDetail.documents, keyed by path), mirrored from the CLI:
 * cli/gate.ts (Verdict), cli/decide.ts (Decision), framework/resources/types.ts (ResourcesReport), cli/guard.ts
 * (GuardReport), cli/mutate.ts (MutationReport). They arrive as untrusted JSON, so every field is optional here and
 * the renderers check before they read: an older or newer CLI must never break the page.
 */

/** Known words plus any other string a newer vgate may write. */
type Loose<T extends string> = T | (string & Record<never, never>);

export interface TestFailure {
  id?: string;
  title?: string;
  file?: string;
  line?: number;
  message?: string;
}
export interface KnownFailureHit {
  id?: string;
  ticket?: string;
  title?: string;
  file?: string;
  service?: string;
}

export interface GateVerdict {
  schema: 'vgate.verdict/1';
  service?: string;
  environment?: string;
  verdict?: Loose<'pass' | 'fail'>;
  complete?: boolean;
  startedAt?: string;
  durationMs?: number;
  build?: string;
  steps?: Array<{
    name?: string;
    status?: Loose<'pass' | 'fail'>;
    exitCode?: number | null;
    durationMs?: number;
    log?: string;
    tail?: string[];
  }>;
  tests?: {
    total?: number;
    failed?: number;
    skipped?: number;
    failures?: TestFailure[];
    knownFailures?: KnownFailureHit[];
  };
  registry?: { file?: string; entries?: number; expired?: string[]; stale?: string[]; error?: string };
  coverage?: {
    covered?: number;
    demanded?: number;
    excluded?: number;
    percent?: number;
    gaps?: string[];
    undocumented?: string[];
    untested?: string[];
    unguarded?: string[];
    uncomparedBaselines?: string[];
  };
  sandbox?: {
    kind?: Loose<'declared' | 'script'>;
    sealed?: boolean;
    project?: string;
    outbound?: Array<{ from?: string; host?: string; port?: number | null; blocked?: boolean }>;
  };
  ui?: {
    tests?: number;
    pages?: number;
    outbound?: string[];
    consoleErrors?: number;
    a11y?: string[];
    budgetBreaches?: string[];
    baselinesWritten?: string[];
  };
}

export interface GuardFinding {
  rule?: string;
  file?: string;
  detail?: string;
}

export interface GuardReport {
  schema: 'vgate.guard/1';
  service?: string;
  base?: string;
  decision?: Loose<'auto' | 'needs-human'>;
  findings?: GuardFinding[];
  info?: GuardFinding[];
}

export interface ResourceFinding {
  signal?: Loose<'fds' | 'tcp' | 'threads' | 'memory' | 'latency' | 'cpu' | 'workload'>;
  kind?: string;
  severity?: Loose<'block' | 'approve' | 'note'>;
  operation?: string;
  detail?: string;
  base?: number | null;
  head?: number | null;
  limit?: number | null;
}

export interface ResourcesReport {
  schema: 'vgate.resources/1';
  service?: string;
  verdict?: Loose<'pass' | 'regressed' | 'breach' | 'inconclusive' | 'not-applicable'>;
  mergeBase?: string;
  durationMs?: number;
  findings?: ResourceFinding[];
  reasons?: string[];
}

export interface MutationSurvivor {
  id?: string;
  file?: string;
  line?: number;
  original?: string;
  replacement?: string;
  before?: string;
  after?: string;
  hint?: string;
  status?: string;
}

export interface MutationReport {
  schema: 'vgate.mutation/1';
  service?: string;
  verdict?: Loose<'pass' | 'below' | 'unmeasured' | 'not-applicable'>;
  threshold?: number;
  counts?: {
    total?: number;
    killed?: number;
    survived?: number;
    timeout?: number;
    buildError?: number;
    notRun?: number;
    flaky?: number;
    score?: number | null;
  };
  mutants?: MutationSurvivor[];
  reasons?: string[];
}

export interface ServiceDecision {
  name?: string;
  change?: Loose<'affected' | 'deleted'>;
  gate?: Loose<'pass' | 'fail' | 'missing'>;
  gateDetail?: string;
  guard?: Loose<'auto' | 'needs-human' | 'missing'>;
  guardDetail?: string;
  tests?: { total?: number; failed?: number; knownFailures?: number };
  coverage?: { covered?: number; demanded?: number };
  failures?: TestFailure[];
  guardFindings?: GuardFinding[];
}

export interface Decision {
  schema: 'vgate.decision/1';
  decision?: Loose<'merge' | 'needs-approval' | 'blocked'>;
  reasons?: string[];
  base?: string;
  mergeBase?: string;
  head?: string;
  services?: ServiceDecision[];
  migrations?: Array<{ service?: string; state?: string; reasons?: string[] }>;
  mutation?: Array<{ service?: string; state?: string; score?: number | null; threshold?: number; reasons?: string[] }>;
  resources?: Array<{ service?: string; state?: string; reasons?: string[]; blocking?: boolean }>;
  author?: { harness?: string; family?: string; model?: string };
  knownFailures?: KnownFailureHit[];
  changedFiles?: number;
}

export type KnownDocument = GateVerdict | GuardReport | ResourcesReport | MutationReport | Decision;

export type DocumentKind = 'verdict' | 'decision' | 'resources' | 'guard' | 'mutation' | 'unknown';

const SCHEMAS: Record<string, Exclude<DocumentKind, 'unknown'>> = {
  'vgate.verdict/1': 'verdict',
  'vgate.decision/1': 'decision',
  'vgate.resources/1': 'resources',
  'vgate.guard/1': 'guard',
  'vgate.mutation/1': 'mutation',
};

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Which renderer a parsed document gets: by its own `schema` field; anything else is shown as data. */
export function documentKind(doc: unknown): DocumentKind {
  if (!isObject(doc) || typeof doc.schema !== 'string') return 'unknown';
  return SCHEMAS[doc.schema] ?? 'unknown';
}

export function schemaOf(doc: unknown): string {
  return isObject(doc) && typeof doc.schema === 'string' ? doc.schema : 'JSON';
}

/** Summary first: a decision, then gate verdicts, resources, guard, mutation, then anything else; stable by path. */
const RANK: Record<DocumentKind, number> = { decision: 0, verdict: 1, resources: 2, guard: 3, mutation: 4, unknown: 5 };

export function orderedDocuments(
  documents: Record<string, unknown>,
): Array<{ path: string; doc: unknown; kind: DocumentKind }> {
  return Object.entries(documents)
    .map(([path, doc]) => ({ path, doc, kind: documentKind(doc) }))
    .sort((a, b) => RANK[a.kind] - RANK[b.kind] || a.path.localeCompare(b.path));
}

/** Strings only: a list that is not an array of strings (an unexpected shape) becomes empty, never a crash. */
export function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function list<T>(value: T[] | undefined | null): T[] {
  return Array.isArray(value) ? value.filter((item) => isObject(item)) : [];
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Documents larger than this many bytes are only offered as a download, never fetched and parsed in the page. */
export const MAX_DOCUMENT_RENDER = 4 * 1024 * 1024;

/** The kind a document will be rendered as, from the schema its manifest entry names (before it is fetched). */
export function kindOfSchema(schema: string | undefined): DocumentKind {
  return schema ? (SCHEMAS[schema] ?? 'unknown') : 'unknown';
}

/**
 * The run's documents the server did not inline (larger than 256 KiB): their file entries, in the order the
 * Summary renders documents. A path the files list does not hold is still returned, without a sha (download-less).
 */
export function truncatedDocuments(
  paths: string[],
  files: Array<{ path: string; sha256: string; size: number; mediaType: string; role: string; schema?: string }>,
): Array<{ path: string; sha256?: string; size?: number; schema?: string; kind: DocumentKind }> {
  return paths
    .map((path) => {
      const file = files.find((f) => f.path === path && f.role === 'document');
      return { path, sha256: file?.sha256, size: file?.size, schema: file?.schema, kind: kindOfSchema(file?.schema) };
    })
    .sort((a, b) => RANK[a.kind] - RANK[b.kind] || a.path.localeCompare(b.path));
}

/** Survivors of a mutation report: its mutants whose status is `survived`. */
export function survivors(report: MutationReport): MutationSurvivor[] {
  return list(report.mutants).filter((m) => m.status === 'survived');
}
