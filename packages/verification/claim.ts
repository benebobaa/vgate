/**
 * Attested authorship (`vgate.claim/1`): who wrote a change, recorded by that agent's own hook invocation in the
 * environment the agent runs in, bound to the git tree it describes, and signed so `vgate decide` does not have to be
 * told the author's identity by a command-line flag a caller can simply set to something else.
 *
 * A claim travels with the evidence like every other artifact: the authoring side writes it where the evidence is
 * collected (`reports/`, the directory `vgate decide --evidence` reads), signed with a `vgate.signature/1` envelope, and
 * `vgate decide` trusts it only when the signature verifies against the verification key and the tree it describes is the
 * tree being judged. A claim that cannot be verified, or that names another commit or another working tree, is *absent*:
 * never trusted, never "probably right".
 *
 * Every function in this module is pure with respect to its arguments: none of them reads `process.env`, a file it was
 * not handed, or a key from disk. The caller passes the environment to inspect and the signing/verification key
 * explicitly — `cli/decide.ts` resolves the key with the same `VGATE_SIGNING_*` mechanism as `writeSignedOrPlainJson`
 * and `readEvidence`. `detectAuthor()` never throws on a missing or unexpected variable: it answers `'unknown'`.
 *
 * The trail is an append-only hash chain (`trail.jsonl`) of what the authoring agent did, so the claim can carry a
 * digest of it: deleting, reordering or editing a row breaks the chain, and the signed claim records the digest the
 * chain had when the claim was made.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inferFamily } from '../verifier/roles.ts';
import { canonicalJson, signEvidence, verifyEvidenceSignature, type EvidenceSignature } from './signing.ts';

export const CLAIM_SCHEMA = 'vgate.claim/1';

/** The author as the environment attests it, with the variables that produced the answer kept for a reviewer. */
export interface DetectedAuthor {
  harness: string;
  family: string;
  model?: string;
  sessionId?: string;
  /** The env vars that produced the detection, recorded verbatim so a reviewer can audit it. */
  evidence: Record<string, string>;
}

export interface AuthorClaim {
  schema: typeof CLAIM_SCHEMA;
  at: string;
  detected: DetectedAuthor;
  /** What the caller declared on the command line, when it did. Kept only to expose disagreements. */
  declared?: { harness?: string; model?: string };
  tree: { headSha: string | null; fingerprint: string };
  trail: { events: number; digest: string; firstAt?: string; lastAt?: string };
  signature?: EvidenceSignature;
}

interface HarnessProbe {
  /** The harness name recorded in the claim (`inferFamily()` resolves its vendor family from this and the model). */
  harness: string;
  /** Variable names that mark the environment as this harness: any variable with one of these prefixes matches. */
  prefixes: string[];
  /** Exact variable names that mark the environment as this harness (names the prefixes would not catch). */
  markers: string[];
  /** Variables that may name the model, in priority order. */
  models: string[];
  /** Variables that may name the session, in priority order. */
  sessions: string[];
}

/**
 * The detection table, in detection order: the first harness whose variables are present wins, so an environment that
 * carries markers of two harnesses (one agent launched from another) is recorded as the earlier one — Claude Code, then
 * Codex, DSH, Cursor, OpenCode, Amp, Agy. A variable with an empty value never counts: an exported-but-empty `CLAUDE_*`
 * must not make an unrelated process look like a Claude Code session.
 */
const HARNESSES: readonly HarnessProbe[] = [
  {
    harness: 'claude',
    prefixes: ['CLAUDE'],
    markers: [],
    models: ['ANTHROPIC_MODEL', 'CLAUDE_MODEL'],
    sessions: ['CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID'],
  },
  {
    harness: 'codex',
    prefixes: ['CODEX_'],
    markers: ['CODEX'],
    models: ['CODEX_MODEL', 'OPENAI_MODEL'],
    sessions: ['CODEX_SESSION_ID', 'CODEX_THREAD_ID'],
  },
  {
    harness: 'dsh',
    prefixes: ['DSH_'],
    markers: ['DSH'],
    models: ['DSH_MODEL', 'DEEPSEEK_MODEL'],
    sessions: ['DSH_SESSION_ID'],
  },
  {
    harness: 'cursor',
    prefixes: ['CURSOR_'],
    markers: ['CURSOR'],
    models: ['CURSOR_MODEL'],
    sessions: ['CURSOR_SESSION_ID', 'CURSOR_TRACE_ID'],
  },
  {
    harness: 'opencode',
    prefixes: ['OPENCODE_'],
    markers: ['OPENCODE'],
    models: ['OPENCODE_MODEL'],
    sessions: ['OPENCODE_SESSION_ID', 'OPENCODE_SESSION'],
  },
  {
    harness: 'amp',
    prefixes: ['AMP_'],
    markers: ['AMP'],
    models: ['AMP_MODEL'],
    sessions: ['AMP_SESSION_ID'],
  },
  {
    harness: 'agy',
    prefixes: ['AGY_'],
    markers: ['AGY'],
    models: ['AGY_MODEL', 'GEMINI_MODEL'],
    sessions: ['AGY_SESSION_ID'],
  },
];

/** A variable's value when it carries one; an exported-but-empty variable says nothing about who is running. */
function valueOf(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = env[name];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function marksHarness(env: Record<string, string | undefined>, probe: HarnessProbe, name: string): boolean {
  if (valueOf(env, name) === undefined) return false;
  return probe.markers.includes(name) || probe.prefixes.some((prefix) => name.startsWith(prefix));
}

function firstValue(
  env: Record<string, string | undefined>,
  names: string[],
): { name: string; value: string } | undefined {
  for (const name of names) {
    const value = valueOf(env, name);
    if (value !== undefined) return { name, value };
  }
  return undefined;
}

/**
 * Who is running this process, from the environment alone. Records every variable the answer rests on, so a reviewer
 * can audit the detection instead of taking the harness name on faith. `'unknown'` with empty evidence when nothing
 * recognizable is set: a missing variable is never an error.
 */
export function detectAuthor(input: Record<string, string | undefined>): DetectedAuthor {
  for (const probe of HARNESSES) {
    const matched = Object.keys(input)
      .filter((name) => marksHarness(input, probe, name))
      .sort();
    if (matched.length === 0) continue;
    const model = firstValue(input, probe.models);
    const session = firstValue(input, probe.sessions);
    const evidence: Record<string, string> = {};
    for (const name of matched) evidence[name] = String(input[name]);
    if (model) evidence[model.name] = model.value;
    if (session) evidence[session.name] = session.value;
    return {
      harness: probe.harness,
      family: inferFamily(probe.harness, model?.value),
      ...(model ? { model: model.value } : {}),
      ...(session ? { sessionId: session.value } : {}),
      evidence,
    };
  }
  return { harness: 'unknown', family: 'unknown', evidence: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * A claim for this tree, from the environment this process runs in. `declared` is not used to detect anything: it is
 * kept beside the detection so a disagreement between what a caller said and what the environment shows stays visible.
 */
export function buildClaim(input: {
  env: Record<string, string | undefined>;
  tree: { headSha: string | null; fingerprint: string };
  trail: { events: number; digest: string; firstAt?: string; lastAt?: string };
  declared?: { harness?: string; model?: string };
  now?: Date;
}): AuthorClaim {
  const fingerprint = nonEmpty(input.tree.fingerprint);
  if (!fingerprint) throw new Error('An author claim needs a tree fingerprint (treeState() answers one inside git)');
  if (input.tree.headSha !== null && typeof input.tree.headSha !== 'string')
    throw new Error('An author claim needs the head sha it describes, or null outside git');
  if (!Number.isInteger(input.trail.events) || input.trail.events < 0)
    throw new Error('An author claim needs a trail event count (0 when the trail is empty)');
  if (!nonEmpty(input.trail.digest)) throw new Error('An author claim needs a trail digest');
  const declared = input.declared
    ? {
        ...(nonEmpty(input.declared.harness) ? { harness: String(input.declared.harness) } : {}),
        ...(nonEmpty(input.declared.model) ? { model: String(input.declared.model) } : {}),
      }
    : undefined;
  return {
    schema: CLAIM_SCHEMA,
    at: (input.now ?? new Date()).toISOString(),
    detected: detectAuthor(input.env),
    ...(declared && Object.keys(declared).length > 0 ? { declared } : {}),
    tree: { headSha: input.tree.headSha, fingerprint },
    trail: {
      events: input.trail.events,
      digest: input.trail.digest,
      ...(nonEmpty(input.trail.firstAt) ? { firstAt: String(input.trail.firstAt) } : {}),
      ...(nonEmpty(input.trail.lastAt) ? { lastAt: String(input.trail.lastAt) } : {}),
    },
  };
}

/** The signed body: exactly the fields `signClaim()` signs and `verifyClaim()` re-derives, never anything else. */
function claimBody(claim: AuthorClaim): Omit<AuthorClaim, 'signature'> {
  return {
    schema: CLAIM_SCHEMA,
    at: claim.at,
    detected: claim.detected,
    ...(claim.declared ? { declared: claim.declared } : {}),
    tree: claim.tree,
    trail: claim.trail,
  };
}

/** Signs a claim with the same `vgate.signature/1` envelope as evidence; the caller supplies the key. */
export function signClaim(claim: AuthorClaim, key: string, opts?: { keyId?: string }): AuthorClaim {
  if (!key || key.trim().length === 0) throw new Error('Signing key must be non-empty');
  const body = claimBody(claim);
  const { signature } = signEvidence(body, { key, keyId: opts?.keyId ?? 'author-claim' });
  return { ...body, signature };
}

function asSignature(value: unknown): EvidenceSignature | undefined {
  if (!isRecord(value)) return undefined;
  if (value.schema !== 'vgate.signature/1') return undefined;
  if (value.algorithm !== 'hmac-sha256' && value.algorithm !== 'ed25519') return undefined;
  const keyId = nonEmpty(value.keyId);
  const signedAt = nonEmpty(value.signedAt);
  const digest = nonEmpty(value.digest);
  if (!keyId || !signedAt || !digest) return undefined;
  return {
    schema: 'vgate.signature/1',
    algorithm: value.algorithm,
    keyId,
    signedAt,
    digest,
    ...(isRecord(value.oidc) ? { oidc: value.oidc } : {}),
  };
}

/** A claim the file could hold, or undefined: tolerant of garbage, but never half a claim. */
function asClaim(raw: unknown): AuthorClaim | undefined {
  if (!isRecord(raw) || raw.schema !== CLAIM_SCHEMA) return undefined;
  const at = nonEmpty(raw.at);
  const detected = isRecord(raw.detected) ? raw.detected : undefined;
  const harness = nonEmpty(detected?.harness);
  const family = nonEmpty(detected?.family);
  const tree = isRecord(raw.tree) ? raw.tree : undefined;
  const fingerprint = nonEmpty(tree?.fingerprint);
  const trail = isRecord(raw.trail) ? raw.trail : undefined;
  const digest = nonEmpty(trail?.digest);
  const events = typeof trail?.events === 'number' && Number.isInteger(trail.events) ? trail.events : undefined;
  if (!at || !detected || !harness || !family || !tree || !fingerprint || !digest) return undefined;
  if (events === undefined || events < 0) return undefined;
  if (tree.headSha !== null && typeof tree.headSha !== 'string') return undefined;
  const evidence: Record<string, string> = {};
  if (isRecord(detected.evidence))
    for (const [name, value] of Object.entries(detected.evidence))
      if (typeof value === 'string') evidence[name] = value;
  const model = nonEmpty(detected.model);
  const sessionId = nonEmpty(detected.sessionId);
  const declared = isRecord(raw.declared)
    ? {
        ...(nonEmpty(raw.declared.harness) ? { harness: String(raw.declared.harness) } : {}),
        ...(nonEmpty(raw.declared.model) ? { model: String(raw.declared.model) } : {}),
      }
    : undefined;
  const signature = asSignature(raw.signature);
  const firstAt = nonEmpty(trail?.firstAt);
  const lastAt = nonEmpty(trail?.lastAt);
  return {
    schema: CLAIM_SCHEMA,
    at,
    detected: {
      harness,
      family,
      ...(model ? { model } : {}),
      ...(sessionId ? { sessionId } : {}),
      evidence,
    },
    ...(declared && Object.keys(declared).length > 0 ? { declared } : {}),
    tree: { headSha: tree.headSha, fingerprint },
    trail: {
      events,
      digest,
      ...(firstAt ? { firstAt } : {}),
      ...(lastAt ? { lastAt } : {}),
    },
    ...(signature ? { signature } : {}),
  };
}

/**
 * Verifies a claim parsed from an untrusted file. An unsigned claim is rejected (a claim nobody signed attest nothing),
 * and a claim whose body was edited after signing fails exactly as tampered evidence does. The algorithm is derived
 * from the key, never from the claim (see `verifyEvidenceSignature`).
 */
export function verifyClaim(raw: unknown, key: string): { ok: boolean; claim?: AuthorClaim; reason?: string } {
  const claim = asClaim(raw);
  if (!claim) return { ok: false, reason: `Not a ${CLAIM_SCHEMA} claim (fail-closed).` };
  if (!claim.signature) return { ok: false, reason: 'The author claim carries no signature (fail-closed).' };
  if (!key || key.trim().length === 0) return { ok: false, reason: 'Verification key is empty (fail-closed).' };
  const check = verifyEvidenceSignature({ payload: claimBody(claim), signature: claim.signature }, { key });
  if (!check.ok) return { ok: false, reason: check.reason ?? 'Author claim signature verification failed.' };
  return { ok: true, claim };
}

/** The author's vendor family, for separation-of-powers reasoning; `'unknown'` whenever there is no claim. */
export function claimAuthorFamily(claim: AuthorClaim | undefined): string {
  if (!claim) return 'unknown';
  const family = nonEmpty(claim.detected?.family);
  return family ? family : 'unknown';
}

/**
 * Where a claim for a commit lives inside an evidence directory. Both sides must name the same commit: pass
 * `treeState().sha` (the full HEAD sha) when writing and when reading.
 */
export function claimPath(reportsDir: string, headSha: string | null): string {
  const token = nonEmpty(headSha)
    ? String(headSha)
        .trim()
        .replace(/[^A-Za-z0-9._-]/g, '-')
    : 'unknown';
  return join(reportsDir, `author-claim-${token}.json`);
}

export function writeClaim(file: string, claim: AuthorClaim): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(claim, null, 2)}\n`);
}

/** The claim at `file`, or undefined: a missing file, invalid JSON, or anything that is not a whole claim. */
export function readClaim(file: string): AuthorClaim | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return asClaim(JSON.parse(readFileSync(file, 'utf8')) as unknown);
  } catch {
    return undefined;
  }
}

/** One row of the authoring trail; `prev` and `digest` are the hash chain. */
export interface TrailRow {
  at: string;
  event: string;
  tool?: string;
  command?: string;
  paths?: string[];
  /** What the hook answered, when the row records a hook decision: the trail is also the audit of refusals. */
  allow?: boolean;
  /** Why, in one sentence, so a reader can audit a denial without the harness's own logs. */
  reason?: string;
  prev: string;
  digest: string;
}

/** The `prev` of the first row of a chain: a row that links to anything else means the head was cut off. */
export const TRAIL_GENESIS = 'genesis';

function trailDigest(row: Omit<TrailRow, 'digest'>): string {
  return createHash('sha256').update(canonicalJson(row), 'utf8').digest('hex');
}

function asTrailRow(raw: unknown): TrailRow | undefined {
  if (!isRecord(raw)) return undefined;
  const at = nonEmpty(raw.at);
  const event = nonEmpty(raw.event);
  const prev = typeof raw.prev === 'string' ? raw.prev : undefined;
  const digest = nonEmpty(raw.digest);
  if (!at || !event || prev === undefined || !digest) return undefined;
  const tool = nonEmpty(raw.tool);
  const command = nonEmpty(raw.command);
  const reason = nonEmpty(raw.reason);
  const allow = typeof raw.allow === 'boolean' ? raw.allow : undefined;
  const paths =
    Array.isArray(raw.paths) && raw.paths.every((p): p is string => typeof p === 'string') ? [...raw.paths] : undefined;
  return {
    at,
    event,
    ...(tool ? { tool } : {}),
    ...(command ? { command } : {}),
    ...(paths ? { paths } : {}),
    ...(allow !== undefined ? { allow } : {}),
    ...(reason ? { reason } : {}),
    prev,
    digest,
  };
}

/**
 * Appends one row to the hash-chain file, linking it to the last row's digest. The file is only ever appended to: a
 * trail that cannot be read is an error rather than a reason to start again (a rewritten chain would hide exactly the
 * edit it is here to expose).
 */
export function appendTrail(file: string, row: Omit<TrailRow, 'prev' | 'digest'>): TrailRow {
  if (!nonEmpty(row.at)) throw new Error('A trail row needs a timestamp');
  if (!nonEmpty(row.event)) throw new Error('A trail row needs an event');
  const rows = readTrail(file);
  // A line that cannot be read means the chain is not whole (a reader would silently skip it): refuse to extend it.
  const lines = existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '').length
    : 0;
  if (lines !== rows.length) throw new Error(`${file}: the trail cannot be read, so it is not extended (fail-closed)`);
  const prev = rows.length > 0 ? rows[rows.length - 1].digest : TRAIL_GENESIS;
  const body: Omit<TrailRow, 'digest'> = {
    at: row.at,
    event: row.event,
    ...(row.tool ? { tool: row.tool } : {}),
    ...(row.command ? { command: row.command } : {}),
    ...(row.paths ? { paths: row.paths } : {}),
    ...(typeof row.allow === 'boolean' ? { allow: row.allow } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
    prev,
  };
  const full: TrailRow = { ...body, digest: trailDigest(body) };
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(full)}\n`, 'utf8');
  return full;
}

/** Every readable row, in file order; missing file or unreadable lines are skipped, never thrown on. */
export function readTrail(file: string): TrailRow[] {
  if (!existsSync(file)) return [];
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows: TrailRow[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    const row = asTrailRow(parsed);
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * Re-derives the hash chain: every row's digest must cover its own content plus the previous digest, and the chain must
 * start at `TRAIL_GENESIS`. Editing a row's content, deleting a row or reordering two rows all fail here.
 */
export function verifyTrail(rows: TrailRow[]): { ok: boolean; reason?: string } {
  for (const [index, row] of rows.entries()) {
    const { digest, ...body } = row;
    const expected = trailDigest(body);
    if (expected !== digest)
      return { ok: false, reason: `Trail row ${index} was edited (its digest no longer covers it).` };
    const prev = index === 0 ? TRAIL_GENESIS : rows[index - 1].digest;
    if (row.prev !== prev)
      return {
        ok: false,
        reason:
          index === 0
            ? 'The trail does not start at the beginning of the chain (rows were removed from the front).'
            : `Trail row ${index} does not follow row ${index - 1} (a row was removed or reordered).`,
      };
  }
  return { ok: true };
}

/** What a claim carries about the trail: how much happened, and one digest over all of it. */
export function trailSummary(rows: TrailRow[]): {
  events: number;
  digest: string;
  firstAt?: string;
  lastAt?: string;
} {
  const first = rows[0];
  const last = rows[rows.length - 1];
  return {
    events: rows.length,
    digest: createHash('sha256').update(canonicalJson(rows), 'utf8').digest('hex'),
    ...(first ? { firstAt: first.at } : {}),
    ...(last ? { lastAt: last.at } : {}),
  };
}
