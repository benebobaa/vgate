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

/**
 * The verdict's `mobile` facts (cli/gate.ts Verdict.mobile, framework/mobile/types.ts MobileFacts), mirrored loosely.
 * The dashboard image is built from apps/dashboard and packages/schema only, so it cannot import the framework's
 * types; evidence.test.ts keeps the words below in step with them when the framework is present.
 */
export interface MobileDeviceFact {
  platform?: Loose<'android' | 'ios'>;
  name?: string;
  model?: string;
  os?: string;
  ran?: boolean;
  /** Not run because the platform is unsupported or unselected on that machine (not a failure). */
  skipped?: boolean;
  reason?: string;
  /** A real device (M8), not an emulator or simulator. */
  hardware?: boolean;
  manufacturer?: string;
  /** The build fingerprint of a real device that ran. */
  build?: string;
  /** The first 12 hex digits of the serial's SHA-256, never the serial. */
  serial?: string;
  api?: number;
}
export interface MobileFlowFact {
  platform?: Loose<'android' | 'ios'>;
  device?: string;
  flow?: string;
  result?: Loose<'pass' | 'fail' | 'error'>;
  screenshots?: number;
}
export interface MobileFindingFact {
  platform?: Loose<'android' | 'ios'>;
  device?: string;
  flow?: string;
  kind?: Loose<'crash' | 'anr' | 'a11y'>;
  rule?: Loose<'labels' | 'touchTargets'>;
  message?: string;
  element?: { id?: string; text?: string; className?: string; bounds?: number[] };
}
export interface MobileFactsDoc {
  devices?: MobileDeviceFact[];
  flows?: MobileFlowFact[];
  crashes?: number;
  anrs?: number;
  a11y?: number;
  findings?: MobileFindingFact[];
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
  /** What the app wrote to its logs (docs/logs.md): the log check's facts, every line shown masked. */
  logs?: {
    declared?: boolean;
    captured?: number;
    attributed?: number;
    windowed?: number;
    findings?: { total?: number; sensitive?: number; contract?: number; byDetector?: Record<string, number> };
    first?: Array<{
      kind?: string;
      detector?: string;
      name?: string;
      line?: number;
      tests?: string[];
      message?: string;
      masked?: string;
    }>;
    unmeasured?: string;
    skippedKnown?: string[];
  };
  mobile?: MobileFactsDoc;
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
  signal?: Loose<
    | 'fds'
    | 'tcp'
    | 'threads'
    | 'memory'
    | 'latency'
    | 'cpu'
    | 'workload'
    | 'queries'
    | 'calls'
    | 'bytes'
    | 'sizing'
    | 'profile'
  >;
  kind?: string;
  severity?: Loose<'block' | 'approve' | 'note'>;
  operation?: string;
  detail?: string;
  base?: number | null;
  head?: number | null;
  limit?: number | null;
  /** The functions the profile diff blames, one line each (vgate resources --profile). */
  explainedBy?: string[];
}

/** One function of a profile diff (framework/profile/diff.ts DiffEntry), loosely. */
export interface ProfileEntry {
  fn?: string;
  file?: string;
  line?: number;
  new?: boolean;
  significant?: boolean;
  self?: { sharePct?: number | null };
}

/** The profile section of a resources report (framework/resources/types.ts ProfileFacts), loosely. */
export interface ProfileSection {
  runtime?: string;
  status?: Loose<'compared' | 'partial' | 'not-captured'>;
  cpu?: { top?: ProfileEntry[] };
  alloc?: { top?: ProfileEntry[] };
  notes?: string[];
  files?: string[];
}

export interface ResourcesReport {
  schema: 'vgate.resources/1';
  service?: string;
  verdict?: Loose<'pass' | 'regressed' | 'breach' | 'inconclusive' | 'not-applicable'>;
  mergeBase?: string;
  durationMs?: number;
  findings?: ResourceFinding[];
  reasons?: string[];
  profile?: ProfileSection;
}

/**
 * `vgate load`, `vgate dast` and `vgate invariants` share one report shape (packages/schema/checks.ts CheckReport),
 * mirrored loosely. `details` is each kind's own measurements: it is rendered generically (checkTables).
 */
export interface CheckFinding {
  severity?: Loose<'block' | 'approve' | 'note'>;
  id?: string;
  detail?: string;
}

export interface CheckDocument {
  schema: 'vgate.load/1' | 'vgate.dast/1' | 'vgate.invariants/1';
  kind?: string;
  service?: string;
  environment?: string;
  sealed?: boolean;
  durationMs?: number;
  verdict?: Loose<'pass' | 'needs-review' | 'breach' | 'inconclusive' | 'not-applicable'>;
  findings?: CheckFinding[];
  reasons?: string[];
  details?: unknown;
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
  load?: Array<{ service?: string; state?: string; reasons?: string[]; blocking?: boolean }>;
  dast?: Array<{ service?: string; state?: string; reasons?: string[]; blocking?: boolean }>;
  author?: { harness?: string; family?: string; model?: string };
  knownFailures?: KnownFailureHit[];
  changedFiles?: number;
}

/** The agent that did the work, as its runner reported it (never the runner's own key). */
export interface AgentInfo {
  harness?: string;
  family?: string;
  model?: string;
}

/** One test the agent wrote, run by the runner itself on the head commit and on its base (`base: null`: not run). */
export interface VerificationTest {
  id?: string;
  title?: string;
  file?: string;
  head?: Loose<'pass' | 'fail' | 'error'>;
  base?: Loose<'pass' | 'fail' | 'error'> | null;
  message?: string;
}

/**
 * A verify-pr job's finding (docs/agents.md, "Evidence documents"): the runner re-ran every test the agent added on
 * head and base. `FAIL` stands only when evidence-backed (a test failing on the head and passing on the base);
 * `PASS+NOTES` waits for a person; `PASS` adds nothing.
 */
export interface Verification {
  schema: 'vgate.verification/1';
  /** The job it answers, as in the manifest. */
  job?: { id?: string };
  verdict?: Loose<'PASS' | 'PASS+NOTES' | 'FAIL'>;
  evidenceBacked?: boolean;
  summary?: string;
  headSha?: string;
  baseSha?: string;
  pullRequest?: number | { number?: number };
  /** The runner's own gate per service: `{ service: verdict }`, a list, or one `{ verdict }`. */
  gate?: unknown;
  tests?: VerificationTest[];
  notes?: string[];
  agent?: AgentInfo;
  costUsd?: number;
}

/** A reproduce-bug job's finding: the agent's reproduction test, run by the runner on the target commit. */
export interface Reproduction {
  schema: 'vgate.reproduction/1';
  job?: { id?: string };
  verdict?: Loose<'REPRODUCED' | 'NOT-REPRODUCED' | 'ERROR'>;
  reproduced?: boolean;
  summary?: string;
  commitSha?: string;
  test?: { id?: string; title?: string; file?: string } | null;
  result?: Loose<'fail' | 'pass' | 'error'>;
  message?: string;
  /** Every test the runner ran for it. */
  tests?: Array<{ title?: string; file?: string; result?: string; head?: string }>;
  notes?: string[];
  agent?: AgentInfo;
  costUsd?: number;
}

/** A gate verdict per service, from whichever shape the runner wrote. */
export function gateVerdicts(gate: unknown): Array<{ service?: string; verdict: string }> {
  if (typeof gate === 'string') return [{ verdict: gate }];
  if (Array.isArray(gate))
    return gate
      .filter(isObject)
      .map((g) => ({ service: str(g.service), verdict: str(g.verdict) ?? '' }))
      .filter((g) => g.verdict);
  if (!isObject(gate)) return [];
  if (typeof gate.verdict === 'string') return [{ service: str(gate.service), verdict: gate.verdict }];
  return Object.entries(gate)
    .map(([service, v]) => ({
      service,
      verdict: typeof v === 'string' ? v : isObject(v) ? (str(v.verdict) ?? '') : '',
    }))
    .filter((g) => g.verdict);
}

export type KnownDocument =
  GateVerdict | GuardReport | ResourcesReport | CheckDocument | MutationReport | Decision | Verification | Reproduction;

export type DocumentKind =
  'verdict' | 'decision' | 'verification' | 'reproduction' | 'resources' | 'check' | 'guard' | 'mutation' | 'unknown';

const SCHEMAS: Record<string, Exclude<DocumentKind, 'unknown'>> = {
  'vgate.verdict/1': 'verdict',
  'vgate.decision/1': 'decision',
  'vgate.resources/1': 'resources',
  'vgate.load/1': 'check',
  'vgate.dast/1': 'check',
  'vgate.invariants/1': 'check',
  'vgate.guard/1': 'guard',
  'vgate.mutation/1': 'mutation',
  'vgate.verification/1': 'verification',
  'vgate.reproduction/1': 'reproduction',
};

/**
 * A value of a plain-object map for an untrusted key: only the map's own entries (`__proto__`, `constructor` and
 * `toString` are words a document may carry, and a plain object answers them from its prototype).
 */
export function own<T>(map: Record<string, T>, key: string | undefined): T | undefined {
  return key !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Which renderer a parsed document gets: by its own `schema` field; anything else is shown as data. */
export function documentKind(doc: unknown): DocumentKind {
  if (!isObject(doc) || typeof doc.schema !== 'string') return 'unknown';
  return own(SCHEMAS, doc.schema) ?? 'unknown';
}

export function schemaOf(doc: unknown): string {
  return isObject(doc) && typeof doc.schema === 'string' ? doc.schema : 'JSON';
}

/** Summary first: a decision, then an agent's verification or reproduction, then gate verdicts, resources, guard, mutation, then anything else; stable by path. */
const RANK: Record<DocumentKind, number> = {
  decision: 0,
  verification: 1,
  reproduction: 1,
  verdict: 2,
  resources: 3,
  check: 3,
  guard: 4,
  mutation: 5,
  unknown: 6,
};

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

export type TestFinding = 'regression' | 'pre-existing' | 'passing' | 'unclear';

/**
 * What one re-run agent test proves (docs/agents.md rule 2): failing on the head and passing on the base is a
 * regression the change introduced; failing on both is a defect that already existed; passing on the head proves
 * nothing either way. Anything else (an error, a skip, a base that could not run it) is unclear: a note for a person.
 */
export function testFinding(test: VerificationTest): TestFinding {
  if (test.head === 'pass') return 'passing';
  if (test.head === 'fail' && test.base === 'pass') return 'regression';
  if (test.head === 'fail' && test.base === 'fail') return 'pre-existing';
  // A test that ran on neither (head error, base not run) proves nothing: a note.
  return 'unclear';
}

// ------------------------------------------------------------------------------------------------- mobile

/** How many findings a page shows at most: the verdict carries the first 20 (docs/mobile.md). */
export const MAX_MOBILE_FINDINGS = 20;

export interface MobileDeviceGroup {
  /** `<platform> <device>`: the same words the screenshot labels end with. */
  key: string;
  platform: string;
  name: string;
  /** The device's own facts; absent for a flow that names a device the verdict does not list. */
  device?: MobileDeviceFact;
  flows: MobileFlowFact[];
}

export function deviceKey(platform: string | undefined, name: string | undefined): string {
  return `${platform ?? '?'} ${name ?? '?'}`;
}

/** The verdict's `mobile` facts when they are an object; anything else is ignored, never a crash. */
export function mobileOf(doc: GateVerdict): MobileFactsDoc | undefined {
  return isObject(doc.mobile) ? doc.mobile : undefined;
}

/**
 * The verdict's devices, each with its flows: in the order the verdict lists the devices, then any device only a
 * flow names. Entries that are not objects are dropped.
 */
export function mobileDeviceGroups(mobile: MobileFactsDoc): MobileDeviceGroup[] {
  const groups = new Map<string, MobileDeviceGroup>();
  for (const device of list(mobile.devices)) {
    const key = deviceKey(str(device.platform), str(device.name));
    if (!groups.has(key))
      groups.set(key, { key, platform: str(device.platform) ?? '?', name: str(device.name) ?? '?', device, flows: [] });
  }
  for (const flow of list(mobile.flows)) {
    const key = deviceKey(str(flow.platform), str(flow.device));
    let group = groups.get(key);
    if (!group) {
      group = { key, platform: str(flow.platform) ?? '?', name: str(flow.device) ?? '?', flows: [] };
      groups.set(key, group);
    }
    group.flows.push(flow);
  }
  return [...groups.values()];
}

/**
 * How the mobile block is marked, consistent with the verdict (docs/mobile.md):
 * - failed: a flow did not pass, or an accessibility finding of an enabled rule (they always fail the verdict), or a
 *   crash or an ANR when the verdict failed (a crash kind left out of `failOn` is recorded without failing it);
 * - attention: a crash or an ANR the verdict tolerated, or a device that did not run (the gate is not complete);
 * - nothing when all is well.
 */
export function mobileTone(mobile: MobileFactsDoc, verdict?: string): 'failed' | 'attention' | undefined {
  const flowsFailed = list(mobile.flows).some((f) => f.result !== 'pass');
  const crashed = (num(mobile.crashes) ?? 0) > 0 || (num(mobile.anrs) ?? 0) > 0;
  // A device that should have run and did not (it failed to boot or install) fails the verdict; one skipped (an
  // unsupported or unselected platform) only makes the run partial.
  const deviceFailed = list(mobile.devices).some((d) => d.ran !== true && d.skipped !== true);
  if (flowsFailed || deviceFailed || (num(mobile.a11y) ?? 0) > 0 || (crashed && verdict !== 'pass')) return 'failed';
  // A real device that was not selected is opt-in (docs/mobile.md): it does not make the run look partial.
  if (crashed || list(mobile.devices).some((d) => d.ran !== true && !(d.hardware === true && d.skipped === true)))
    return 'attention';
  return undefined;
}

/** The first findings a page shows: objects only, at most MAX_MOBILE_FINDINGS. */
export function mobileFindings(mobile: MobileFactsDoc): MobileFindingFact[] {
  return list(mobile.findings).slice(0, MAX_MOBILE_FINDINGS);
}

/** An a11y finding's element as one line of plain text: its id, text, class and bounds, whichever the finding has. */
export function elementText(element: MobileFindingFact['element']): string {
  if (!isObject(element)) return '';
  const parts: string[] = [];
  if (str(element.id)) parts.push(`id ${str(element.id)}`);
  if (str(element.text)) parts.push(`"${str(element.text)}"`);
  if (str(element.className)) parts.push(str(element.className) as string);
  const bounds = Array.isArray(element.bounds) ? element.bounds.filter((n) => num(n) !== undefined) : [];
  if (bounds.length === 4) parts.push(`[${bounds.join(', ')}]`);
  return parts.join(' ');
}

/** The columns a check's tables lead with, in this order; any other column follows in the order it first appears. */
const CHECK_COLUMNS = [
  'name',
  'scenario',
  'id',
  'state',
  'risk',
  'confidence',
  'url',
  'accepted',
  'p50',
  'p95',
  'p99',
  'errorRate',
  'rate',
  'budget',
  'violations',
  'sample',
];
const MAX_CHECK_ROWS = 200;
const MAX_CHECK_COLUMNS = 10;

/** One value as text, never markup: numbers to at most two decimals, structures as short JSON. */
export function checkCell(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'number') return Number.isFinite(value) ? String(Math.round(value * 100) / 100) : '—';
  if (typeof value === 'string') return value.length > 200 ? `${value.slice(0, 200)}…` : value;
  if (typeof value === 'boolean') return String(value);
  try {
    const json = JSON.stringify(value) ?? '';
    return json.length > 200 ? `${json.slice(0, 200)}…` : json;
  } catch {
    return '—';
  }
}

/** React keys for a check's facts: unique even when two names collide (`a.b` and `a` holding `b`). */
export const factKey = (index: number, name: string): string => `${index}:${name}`;

export interface CheckTable {
  name: string;
  columns: string[];
  rows: Array<Record<string, string>>;
  /** Rows beyond the cap, not shown. */
  more: number;
}

/**
 * A check's `details` (load scenarios, DAST alerts, invariants and their sample rows...) as facts and tables, whatever
 * its exact shape: a list of objects becomes a table, a scalar a fact, a small object its scalars as facts. Untrusted:
 * anything else is shown as short text, never trusted to have a field.
 */
export function checkTables(details: unknown): { facts: Array<[string, string]>; tables: CheckTable[] } {
  const facts: Array<[string, string]> = [];
  const tables: CheckTable[] = [];
  if (!isObject(details)) return { facts, tables };
  for (const [name, value] of Object.entries(details)) {
    if (Array.isArray(value) && value.length > 0 && value.every(isObject)) {
      const rows: Array<Record<string, unknown>> = value;
      const seen = [...new Set(rows.flatMap((r) => Object.keys(r)))];
      const columns = [
        ...CHECK_COLUMNS.filter((c) => seen.includes(c)),
        ...seen.filter((c) => !CHECK_COLUMNS.includes(c)),
      ].slice(0, MAX_CHECK_COLUMNS);
      tables.push({
        name,
        columns,
        rows: rows
          .slice(0, MAX_CHECK_ROWS)
          .map((r) => Object.fromEntries(columns.map((c) => [c, checkCell(Object.hasOwn(r, c) ? r[c] : undefined)]))),
        more: Math.max(0, rows.length - MAX_CHECK_ROWS),
      });
    } else if (isObject(value) && Object.values(value).every((v) => !isObject(v) && !Array.isArray(v))) {
      for (const [key, v] of Object.entries(value)) facts.push([`${name}.${key}`, checkCell(v)]);
    } else facts.push([name, checkCell(value)]);
  }
  return { facts, tables };
}
