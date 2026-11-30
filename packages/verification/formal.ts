import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { withoutJudgeSecrets } from './secrets.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { isMap, isScalar, isSeq, parseDocument, type Scalar } from 'yaml';
import { matchesGlob } from '../../cli/glob.ts';

export type FormalEngine = 'tla+' | 'lean' | 'bombadil' | 'smt';

export interface FormalSpecConfig {
  id: string;
  engine: FormalEngine;
  specFile: string;
  configFile?: string;
  coveredFiles: string[];
  /**
   * `sha256:<hex>` over the covered files' contents (coveredContent): what the model was last re-read against. A
   * content binding survives squash merges and rebases. `vgate formal --resync` writes it.
   */
  syncHash?: string;
  /** Legacy binding to a commit (stale when a covered file changed since it); ignored when `syncHash` is set. */
  syncCommit?: string;
  invariant?: string;
  scratchMutation?: { file: string; find: string; replace: string };
  command?: string;
  args?: string[];
  timeoutMs?: number;
}

export interface FormalCheckResult {
  id: string;
  engine: FormalEngine;
  ok: boolean;
  stale: boolean;
  staleFiles: string[];
  /** Why the spec is stale, when it is. */
  staleReason?: string;
  syncCommit?: string;
  headCommit?: string;
  syncHash?: string;
  /** The covered files' content hash now (with `syncHash`): what `--resync` would write. */
  currentHash?: string;
  /** The engine itself passed (staleness aside). */
  engineOk: boolean;
  mutationProven?: boolean;
  detail: string;
  durationMs: number;
}

export interface FormalReport {
  schema: 'vgate.formal/1';
  ok: boolean;
  results: FormalCheckResult[];
}

export interface FormalGuardFinding {
  rule: 'formal-weakened' | 'machinery-changed';
  file: string;
  detail: string;
}

export interface StateTransition {
  from: string;
  to: string;
  action: string;
  status?: 'ok' | 'breaks' | 'mayBreak';
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function matchesAnyCoveredFile(changedFile: string, coveredFiles: string[]): boolean {
  const normChanged = normalizeRelPath(changedFile);
  return coveredFiles.some((pattern) => {
    const normPattern = normalizeRelPath(pattern);
    return normChanged === normPattern || matchesGlob(normChanged, normPattern);
  });
}

function gitLines(repoRoot: string, args: string[]): { ok: boolean; lines: string[] } {
  const res = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', shell: false });
  if (res.error || res.status !== 0) {
    return { ok: false, lines: [] };
  }
  const lines = (res.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return { ok: true, lines };
}

/**
 * The covered files as they are in the working tree: every file git knows or would add (tracked, or untracked and not
 * ignored) that matches a `coveredFiles` entry, sorted, hashed as `path\0content\0` each. A pattern that matches no
 * file, and a listed file that cannot be read, are reported (either makes a spec stale).
 */
export function coveredContent(
  repoRoot: string,
  coveredFiles: string[],
): { hash: string; files: string[]; unmatched: string[]; unreadable: string[] } {
  const listed = gitLines(repoRoot, ['ls-files', '--cached', '--others', '--exclude-standard']);
  const all = [...new Set(listed.lines.map(normalizeRelPath))];
  const files = all.filter((file) => matchesAnyCoveredFile(file, coveredFiles)).sort();
  const unmatched = coveredFiles.filter((pattern) => !files.some((file) => matchesAnyCoveredFile(file, [pattern])));
  const unreadable: string[] = [];
  const hash = createHash('sha256');
  for (const file of files) {
    let content: Buffer;
    try {
      content = readFileSync(path.resolve(repoRoot, file));
    } catch {
      unreadable.push(file);
      continue;
    }
    hash.update(file).update('\0').update(content).update('\0');
  }
  return { hash: `sha256:${hash.digest('hex')}`, files, unmatched, unreadable };
}

/**
 * Whether a spec is stale. With `syncHash`: stale unless the covered files' contents hash to it (and every pattern
 * matches and every file reads). Otherwise, legacy: whether any covered file changed since `syncCommit` or has
 * uncommitted working-tree modifications.
 */
export function checkSyncDrift(
  repoRoot: string,
  spec: FormalSpecConfig,
): { stale: boolean; staleFiles: string[]; headCommit?: string; currentHash?: string; staleReason?: string } {
  const headRes = gitLines(repoRoot, ['rev-parse', 'HEAD']);
  const headCommit = headRes.ok && headRes.lines[0] ? headRes.lines[0] : undefined;

  if (spec.syncHash !== undefined) {
    const now = coveredContent(repoRoot, spec.coveredFiles);
    const reasons: string[] = [];
    if (now.unmatched.length > 0) reasons.push(`coveredFiles matching no file: ${now.unmatched.join(', ')}`);
    if (now.unreadable.length > 0) reasons.push(`unreadable covered files: ${now.unreadable.join(', ')}`);
    if (now.hash !== spec.syncHash)
      reasons.push(
        `the covered files changed since syncHash (now ${now.hash}): re-read the model against them, then vgate formal --resync`,
      );
    return {
      stale: reasons.length > 0,
      staleFiles:
        reasons.length > 0 ? [...now.unreadable, ...now.files.filter((f) => !now.unreadable.includes(f))] : [],
      ...(headCommit !== undefined ? { headCommit } : {}),
      currentHash: now.hash,
      ...(reasons.length > 0 ? { staleReason: reasons.join('; ') } : {}),
    };
  }

  if (!headCommit) {
    return { stale: false, staleFiles: [] };
  }

  const changed = new Set<string>();

  if (spec.syncCommit) {
    const diffRes = gitLines(repoRoot, ['diff', '--name-only', `${spec.syncCommit}..HEAD`]);
    if (!diffRes.ok) {
      // Unknown or unreachable syncCommit: conservatively flag all coveredFiles as stale.
      const staleFiles = [...spec.coveredFiles].map(normalizeRelPath).sort();
      return { stale: staleFiles.length > 0, staleFiles, headCommit };
    }
    for (const file of diffRes.lines) changed.add(normalizeRelPath(file));
  }

  // Uncommitted tracked changes (staged + unstaged)
  const trackedRes = gitLines(repoRoot, ['diff', '--name-only', 'HEAD']);
  if (trackedRes.ok) {
    for (const file of trackedRes.lines) changed.add(normalizeRelPath(file));
  }

  // Untracked files
  const untrackedRes = gitLines(repoRoot, ['ls-files', '--others', '--exclude-standard']);
  if (untrackedRes.ok) {
    for (const file of untrackedRes.lines) changed.add(normalizeRelPath(file));
  }

  const staleFiles = [...changed].filter((file) => matchesAnyCoveredFile(file, spec.coveredFiles)).sort();
  return {
    stale: staleFiles.length > 0,
    staleFiles,
    headCommit,
  };
}

function defaultEngineCommand(spec: FormalSpecConfig): { cmd: string; args: string[] } {
  if (spec.command) {
    return { cmd: spec.command, args: spec.args ?? [] };
  }

  switch (spec.engine) {
    case 'tla+': {
      // Without a `command`, `args` are extra TLC options (`-workers auto`, `-deadlock`), placed before the spec.
      const tlcArgs = [...(spec.args ?? []), ...(spec.configFile ? ['-config', spec.configFile] : []), spec.specFile];
      if (process.env.TLA2TOOLS_JAR) {
        return { cmd: 'java', args: ['-cp', process.env.TLA2TOOLS_JAR, 'tlc2.TLC', ...tlcArgs] };
      }
      return { cmd: 'tlc', args: tlcArgs };
    }
    case 'lean':
      return { cmd: 'lake', args: spec.args ?? ['build'] };
    case 'bombadil':
      return { cmd: 'npx', args: spec.args ?? ['@antithesishq/bombadil', spec.specFile] };
    case 'smt':
      return { cmd: 'z3', args: spec.args ?? [spec.specFile] };
  }
}

function defaultExecutor(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs?: number,
): { ok: boolean; output: string } {
  const res = spawnSync(cmd, args, {
    cwd,
    // The specs and their tool configuration come from the repository under judgement.
    env: withoutJudgeSecrets(process.env),
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
  });
  if (res.error) {
    return { ok: false, output: res.error.message };
  }
  const output = [(res.stdout ?? '').trim(), (res.stderr ?? '').trim()].filter(Boolean).join('\n');
  return { ok: res.status === 0, output };
}

/**
 * Runs formal verification specs, tracks sync-commit drift, and optionally proves
 * non-vacuity via scratch mutation (always restoring original file bytes in `finally`).
 */
export function runFormalChecks(
  repoRoot: string,
  specs: FormalSpecConfig[],
  options?: {
    verifyMutation?: boolean;
    executor?: (cmd: string, args: string[], cwd: string) => { ok: boolean; output: string };
  },
): FormalReport {
  const results: FormalCheckResult[] = [];
  // Entries that run the same command (one model checked against several scratch mutations) share one base run: the
  // files are the same, since every mutation is undone before the next entry.
  const baseRuns = new Map<string, { ok: boolean; output: string }>();

  for (const spec of specs) {
    const start = performance.now();
    const drift = checkSyncDrift(repoRoot, spec);
    const { cmd, args } = defaultEngineCommand(spec);
    const exec = options?.executor
      ? options.executor
      : (c: string, a: string[], d: string) => defaultExecutor(c, a, d, spec.timeoutMs);

    const key = JSON.stringify([cmd, args]);
    let baseRun = baseRuns.get(key);
    if (!baseRun) {
      try {
        baseRun = exec(cmd, args, repoRoot);
      } catch (err) {
        baseRun = { ok: false, output: `executor error: ${err instanceof Error ? err.message : String(err)}` };
      }
      baseRuns.set(key, baseRun);
    }

    let mutationProven: boolean | undefined;
    const details: string[] = [];

    if (!baseRun.ok) {
      details.push(baseRun.output || `${spec.engine} check failed`);
    }

    if (drift.stale) {
      details.push(
        drift.staleReason ? `stale spec: ${drift.staleReason}` : `stale spec (${drift.staleFiles.join(', ')})`,
      );
    }

    if (options?.verifyMutation && spec.scratchMutation && baseRun.ok) {
      const targetPath = path.resolve(repoRoot, spec.scratchMutation.file);
      let originalBytes: Buffer;
      try {
        originalBytes = readFileSync(targetPath);
      } catch (err) {
        mutationProven = false;
        details.push(`scratch mutation file unreadable: ${err instanceof Error ? err.message : String(err)}`);
        originalBytes = Buffer.alloc(0);
      }

      if (mutationProven === undefined) {
        const originalText = originalBytes.toString('utf8');
        if (!originalText.includes(spec.scratchMutation.find)) {
          mutationProven = false;
          details.push(`scratch mutation pattern not found in ${spec.scratchMutation.file}`);
        } else {
          const mutatedText = originalText.replace(spec.scratchMutation.find, spec.scratchMutation.replace);
          try {
            writeFileSync(targetPath, mutatedText, 'utf8');
            const mutatedRun = exec(cmd, args, repoRoot);
            if (!mutatedRun.ok) {
              mutationProven = true;
              details.push('mutation proven (scratch defect caught)');
            } else {
              mutationProven = false;
              details.push('vacuous formal check: passed even with scratch mutation injected');
            }
          } catch (err) {
            mutationProven = false;
            details.push(`mutation verification error: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            writeFileSync(targetPath, originalBytes);
          }
        }
      }
    }

    const ok = baseRun.ok && !drift.stale && mutationProven !== false;
    const detail = details.length > 0 ? details.join('; ') : baseRun.output || 'passed';
    const durationMs = Math.round(performance.now() - start);

    results.push({
      id: spec.id,
      engine: spec.engine,
      ok,
      stale: drift.stale,
      staleFiles: drift.staleFiles,
      ...(drift.staleReason !== undefined ? { staleReason: drift.staleReason } : {}),
      ...(spec.syncCommit !== undefined ? { syncCommit: spec.syncCommit } : {}),
      ...(drift.headCommit !== undefined ? { headCommit: drift.headCommit } : {}),
      ...(spec.syncHash !== undefined ? { syncHash: spec.syncHash } : {}),
      ...(drift.currentHash !== undefined ? { currentHash: drift.currentHash } : {}),
      engineOk: baseRun.ok,
      ...(mutationProven !== undefined ? { mutationProven } : {}),
      detail,
      durationMs,
    });
  }

  return {
    schema: 'vgate.formal/1',
    ok: results.every((r) => r.ok),
    results,
  };
}

/**
 * Guard rule that detects weakening of formal verification configuration between base and head: a removed spec, a
 * removed `coveredFiles` entry, a removed or changed `invariant` or `scratchMutation`. A re-sync (only `syncHash` or
 * `syncCommit` moved) is not weakening: it is reported as info (vgate.yaml is judge machinery, so a person still
 * reviews it).
 */
export function formalGuardRule(
  file: string,
  baseSpecs: FormalSpecConfig[],
  headSpecs: FormalSpecConfig[],
): { findings: FormalGuardFinding[]; info: FormalGuardFinding[] } {
  const findings: FormalGuardFinding[] = [];
  const info: FormalGuardFinding[] = [];

  const headById = new Map(headSpecs.map((s) => [s.id, s]));

  for (const base of baseSpecs) {
    const head = headById.get(base.id);
    if (!head) {
      findings.push({
        rule: 'formal-weakened',
        file,
        detail: `Formal spec "${base.id}" (${base.engine}) was removed`,
      });
      continue;
    }

    const headCovered = new Set(head.coveredFiles.map(normalizeRelPath));
    for (const covered of base.coveredFiles) {
      if (!headCovered.has(normalizeRelPath(covered))) {
        findings.push({
          rule: 'formal-weakened',
          file,
          detail: `Formal spec "${base.id}" removed coveredFile "${covered}"`,
        });
      }
    }

    const baseInv = base.invariant?.trim();
    const headInv = head.invariant?.trim();
    if (baseInv && !headInv) {
      findings.push({
        rule: 'formal-weakened',
        file,
        detail: `Formal spec "${base.id}" removed invariant "${baseInv}"`,
      });
    } else if (baseInv && headInv && baseInv !== headInv) {
      findings.push({
        rule: 'formal-weakened',
        file,
        detail: `Formal spec "${base.id}" modified invariant from "${baseInv}" to "${headInv}"`,
      });
    }

    const baseMutation = base.scratchMutation;
    const headMutation = head.scratchMutation;
    if (baseMutation && !headMutation) {
      findings.push({ rule: 'formal-weakened', file, detail: `Formal spec "${base.id}" removed its scratchMutation` });
    } else if (baseMutation && headMutation && JSON.stringify(baseMutation) !== JSON.stringify(headMutation)) {
      findings.push({ rule: 'formal-weakened', file, detail: `Formal spec "${base.id}" changed its scratchMutation` });
    }

    if (base.syncHash !== head.syncHash || base.syncCommit !== head.syncCommit) {
      info.push({
        rule: 'formal-weakened',
        file,
        detail: `Formal spec "${base.id}" re-synced: its model was re-read against the changed covered files`,
      });
    }
  }

  return { findings, info };
}

/**
 * The model files the judge runs (each spec's `specFile`, `configFile` and scratch mutation target) are judge files
 * like vgate.yaml: an edit to one, in base's specs or head's, needs a person.
 */
export function formalModelRule(
  changed: string[],
  baseSpecs: FormalSpecConfig[],
  headSpecs: FormalSpecConfig[],
): { findings: FormalGuardFinding[]; info: FormalGuardFinding[] } {
  const models = new Set<string>();
  for (const spec of [...baseSpecs, ...headSpecs]) {
    for (const file of [spec.specFile, spec.configFile, spec.scratchMutation?.file])
      if (typeof file === 'string' && file !== '') models.add(normalizeRelPath(file));
  }
  const findings = [...new Set(changed.map(normalizeRelPath))]
    .filter((file) => models.has(file))
    .sort()
    .map((file) => ({
      rule: 'machinery-changed' as const,
      file,
      detail: 'a formal model the judge runs changed: a person re-reads it',
    }));
  return { findings, info: [] };
}

/**
 * vgate.yaml with the given specs' `syncHash` values set, everything else byte for byte as it was: an existing value
 * is replaced in place, a missing one is added on the line after the spec's `id`.
 */
export function rewriteSyncHashes(text: string, hashes: Record<string, string>): string {
  const doc = parseDocument(text);
  const formal = doc.get('formal', true);
  if (!isSeq(formal)) throw new Error('vgate.yaml has no formal: list');
  const edits: { start: number; end: number; text: string }[] = [];
  for (const item of formal.items) {
    if (!isMap(item)) continue;
    const id = item.get('id');
    if (typeof id !== 'string' || !(id in hashes)) continue;
    const value = hashes[id];
    const keyed = (name: string) => item.items.find((pair) => isScalar(pair.key) && pair.key.value === name);
    const existing = keyed('syncHash');
    if (existing && isScalar(existing.value) && existing.value.range) {
      edits.push({ start: existing.value.range[0], end: existing.value.range[1], text: value });
      continue;
    }
    const idKey = keyed('id')?.key as Scalar | undefined;
    if (!idKey?.range) throw new Error(`formal spec "${id}": cannot locate its id in vgate.yaml`);
    const keyStart = idKey.range[0];
    const lineStart = text.lastIndexOf('\n', keyStart - 1) + 1;
    const newline = text.indexOf('\n', keyStart);
    const at = newline === -1 ? text.length : newline + 1;
    const line = `${' '.repeat(keyStart - lineStart)}syncHash: ${value}\n`;
    edits.push({ start: at, end: at, text: newline === -1 ? `\n${line}` : line });
  }
  let out = text;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

function extractSetValues(expr: string): string[] {
  const quoted = [...expr.matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter(Boolean);
  if (quoted.length > 0) return quoted;
  return expr
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s));
}

function parseDotStates(source: string): { states: string[]; transitions: StateTransition[]; invariants: string[] } {
  const states: string[] = [];
  const stateSet = new Set<string>();
  const transitions: StateTransition[] = [];

  const addState = (s: string): void => {
    if (!stateSet.has(s)) {
      stateSet.add(s);
      states.push(s);
    }
  };

  const edgeRe =
    /(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s*->\s*(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))(?:\s*\[([^\]]*)\])?/g;
  for (const match of source.matchAll(edgeRe)) {
    const from = (match[1] ?? match[2] ?? '').trim();
    const to = (match[3] ?? match[4] ?? '').trim();
    const attrs = match[5] ?? '';
    if (!from || !to) continue;
    const labelMatch = /label\s*=\s*"([^"]*)"/.exec(attrs);
    const action = labelMatch?.[1]?.trim() || 'step';
    let status: StateTransition['status'] = 'ok';
    if (/\bbreaks\b/i.test(attrs)) status = 'breaks';
    else if (/\bmayBreak\b/i.test(attrs)) status = 'mayBreak';

    addState(from);
    addState(to);
    transitions.push({ from, to, action, status });
  }

  return { states, transitions, invariants: [] };
}

/**
 * Parses TLA+ specs (`Init`, `Next`, action definitions, invariants) or DOT/TLC state-graph input
 * into states, transitions, and invariant names.
 */
export function parseTlaStates(tlaSource: string): {
  states: string[];
  transitions: StateTransition[];
  invariants: string[];
} {
  if (/\bdigraph\b/.test(tlaSource) || /\s->\s/.test(tlaSource)) {
    return parseDotStates(tlaSource);
  }

  const states: string[] = [];
  const stateSet = new Set<string>();
  const transitions: StateTransition[] = [];
  const invariants: string[] = [];
  const invariantSet = new Set<string>();

  const addState = (s: string): void => {
    if (s && !stateSet.has(s)) {
      stateSet.add(s);
      states.push(s);
    }
  };

  const addInvariant = (name: string): void => {
    if (name && !invariantSet.has(name)) {
      invariantSet.add(name);
      invariants.push(name);
    }
  };

  // Explicit `INVARIANT Foo` declarations (e.g., from TLC cfg or comments)
  for (const match of tlaSource.matchAll(/^\s*INVARIANT\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
    if (match[1]) addInvariant(match[1]);
  }

  // Split top-level `Name == body` definitions
  const lines = tlaSource.split(/\r?\n/);
  const defs = new Map<string, string>();
  let currentName: string | null = null;
  let currentLines: string[] = [];

  const flush = (): void => {
    if (currentName !== null) {
      defs.set(currentName, currentLines.join('\n').trim());
    }
  };

  for (const line of lines) {
    if (/^====+/.test(line.trim())) {
      flush();
      currentName = null;
      currentLines = [];
      break;
    }
    const defMatch = /^([A-Za-z_][A-Za-z0-9_]*)(?:\([^)]*\))?\s*==(.*)$/.exec(line);
    if (defMatch && defMatch[1]) {
      flush();
      currentName = defMatch[1];
      currentLines = [defMatch[2] ?? ''];
    } else if (currentName !== null) {
      currentLines.push(line);
    }
  }
  flush();

  // Extract initial state(s) from Init
  const initBody = defs.get('Init');
  const initStates: string[] = [];
  if (initBody) {
    for (const m of initBody.matchAll(/\bstate\s*=\s*"([^"]+)"/g)) {
      if (m[1]) {
        initStates.push(m[1]);
        addState(m[1]);
      }
    }
    for (const m of initBody.matchAll(/\bstate\s*\\in\s*\{([^}]+)\}/g)) {
      if (m[1]) {
        for (const s of extractSetValues(m[1])) {
          initStates.push(s);
          addState(s);
        }
      }
    }
  }

  // Determine Next actions (if Next is defined)
  const nextBody = defs.get('Next');
  const nextActions = new Set<string>();
  if (nextBody) {
    const cleaned = nextBody.replace(/\\\*.*$/gm, '');
    for (const token of cleaned.split(/\\\//)) {
      const m = /([A-Za-z_][A-Za-z0-9_]*)/.exec(token.trim());
      if (m && m[1] && defs.has(m[1])) {
        nextActions.add(m[1]);
      }
    }
  }

  const structuralNames = new Set(['Init', 'Next', 'Spec', 'vars', 'Vars']);

  for (const [name, body] of defs.entries()) {
    if (structuralNames.has(name)) continue;

    const isAction = nextActions.size > 0 ? nextActions.has(name) : body.includes("'");
    if (isAction) {
      // Find from-states (`state = "X"` or `state \in {"X", "Y"}`)
      const fromStates: string[] = [];
      for (const m of body.matchAll(/(?<!')\bstate\s*=\s*"([^"]+)"/g)) {
        if (m[1]) fromStates.push(m[1]);
      }
      for (const m of body.matchAll(/(?<!')\bstate\s*\\in\s*\{([^}]+)\}/g)) {
        if (m[1]) fromStates.push(...extractSetValues(m[1]));
      }

      // Find to-states (`state' = "Y"` or `state' \in {"Y", "Z"}`)
      const toStates: string[] = [];
      for (const m of body.matchAll(/\bstate'\s*=\s*"([^"]+)"/g)) {
        if (m[1]) toStates.push(m[1]);
      }
      for (const m of body.matchAll(/\bstate'\s*\\in\s*\{([^}]+)\}/g)) {
        if (m[1]) toStates.push(...extractSetValues(m[1]));
      }

      let status: StateTransition['status'] = 'ok';
      if (/\\\*.*\bbreaks\b/i.test(body)) status = 'breaks';
      else if (/\\\*.*\bmayBreak\b/i.test(body)) status = 'mayBreak';

      const effectiveFrom = fromStates.length > 0 ? fromStates : initStates.length > 0 ? initStates : ['*'];
      for (const from of effectiveFrom) {
        for (const to of toStates) {
          addState(from);
          addState(to);
          transitions.push({ from, to, action: name, status });
        }
      }
    } else if (!body.includes("'")) {
      // Non-primed predicate definition (TypeOK, Safety*, *Inv*, etc.)
      if (/^(?:TypeOK|.*Inv.*|Safety.*|No[A-Z].*)$/.test(name) || /(\\in|=>|\/\\|\\\/|>=|<=|=|~)/.test(body)) {
        addInvariant(name);
      }
    }
  }

  return { states, transitions, invariants };
}

function sanitizeMermaidId(label: string): string {
  const safe = label.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(safe) ? safe : `S_${safe}`;
}

/**
 * Renders state transitions as a Mermaid `stateDiagram-v2`, capping states and arrows
 * and highlighting `breaks` / `mayBreak` states via `classDef`.
 */
export function renderStatechart(input: {
  title?: string;
  transitions: StateTransition[];
  maxStates?: number;
  maxArrows?: number;
}): { mermaid: string; stateCount: number; arrowCount: number; truncated: boolean } {
  const maxStates = input.maxStates ?? 500;
  const maxArrows = input.maxArrows ?? 20;

  const allStates = new Set<string>();
  for (const t of input.transitions) {
    allStates.add(t.from);
    allStates.add(t.to);
  }

  const keptStates = new Set<string>();
  const keptTransitions: StateTransition[] = [];

  for (const t of input.transitions) {
    if (keptTransitions.length >= maxArrows) break;
    const needed = (keptStates.has(t.from) ? 0 : 1) + (keptStates.has(t.to) || t.to === t.from ? 0 : 1);
    if (keptStates.size + needed > maxStates) continue;
    keptStates.add(t.from);
    keptStates.add(t.to);
    keptTransitions.push(t);
  }

  const truncated = keptTransitions.length < input.transitions.length || keptStates.size < allStates.size;

  const lines: string[] = ['stateDiagram-v2'];
  if (input.title) {
    lines.push(`  %% ${input.title}`);
  }

  // Emit aliases for state names that contain non-identifier characters
  const idMap = new Map<string, string>();
  const usedIds = new Set<string>();
  for (const state of keptStates) {
    let id = sanitizeMermaidId(state);
    while (usedIds.has(id)) id = `${id}_`;
    usedIds.add(id);
    idMap.set(state, id);
    if (id !== state) {
      lines.push(`  state "${state.replace(/"/g, '\\"')}" as ${id}`);
    }
  }

  const breaksStates = new Set<string>();
  const mayBreakStates = new Set<string>();

  for (const t of keptTransitions) {
    const fromId = idMap.get(t.from) ?? sanitizeMermaidId(t.from);
    const toId = idMap.get(t.to) ?? sanitizeMermaidId(t.to);
    const suffix = t.status === 'breaks' ? ' [BREAKS]' : t.status === 'mayBreak' ? ' [MAY BREAK]' : '';
    lines.push(`  ${fromId} --> ${toId}: ${t.action}${suffix}`);

    if (t.status === 'breaks') {
      breaksStates.add(toId);
    } else if (t.status === 'mayBreak') {
      mayBreakStates.add(toId);
    }
  }

  if (breaksStates.size > 0) {
    lines.push('  classDef breaks fill:#fee2e2,stroke:#dc2626,color:#991b1b');
    for (const id of breaksStates) {
      lines.push(`  class ${id} breaks`);
    }
  }

  if (mayBreakStates.size > 0) {
    lines.push('  classDef mayBreak fill:#fef3c7,stroke:#d97706,color:#92400e');
    for (const id of mayBreakStates) {
      if (!breaksStates.has(id)) {
        lines.push(`  class ${id} mayBreak`);
      }
    }
  }

  if (truncated) {
    lines.push(
      `  %% Truncated: showing ${keptStates.size}/${allStates.size} states and ${keptTransitions.length}/${input.transitions.length} transitions`,
    );
  }

  return {
    mermaid: lines.join('\n'),
    stateCount: keptStates.size,
    arrowCount: keptTransitions.length,
    truncated,
  };
}
