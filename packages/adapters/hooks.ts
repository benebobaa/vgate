/**
 * Hook adapter registry: what each harness can do at a lifecycle point, how its own config carries that, and the
 * install/uninstall/status logic that merges vgate into it without clobbering anything the user already holds.
 *
 * Three transports, because harnesses do not agree on a mechanism:
 * - `command`: the harness runs a shell command at a lifecycle point; we merge one entry into its config.
 * - `plugin`: the harness loads source we generate (an in-process plugin), not a config merge.
 * - `none`: no hook surface we can verify; the user follows `instructions` (MCP server, projected skills, CI).
 *
 * Every adapter says whether its format was verified against a primary source actually read on this machine. An
 * unverified adapter plans no writes and refuses `applyHookInstall` unless the caller opts in: writing a config the
 * harness then ignores is a silent no-op, worse than an honest refusal.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HOOK_EVENTS, type HookEvent } from './hook-protocol.ts';

export type HookTransport = 'command' | 'plugin' | 'none';

/** How a `command` adapter's config stores one hook: Claude/Codex group handlers, Cursor stores them flat. */
export type HookMerge = 'grouped' | 'flat';

/** Capability level a harness buys: hooks+claims, MCP/CI only, or advisory skills only. */
export type EnforcementLevel = 'full' | 'gate-only' | 'advisory';

export type HookInstallState = 'installed' | 'missing' | 'outdated' | 'unsupported';

/** The marker that identifies our entries: only a command containing it is ever removed. */
export const HOOK_COMMAND_MARKER = 'vgate hook';

/** Where `applyHookInstall` records the files vgate itself created (so removal never deletes a user's file). */
export const HOOK_INSTALL_STATE_FILE = '.vgate/hook-installs.json';

export interface HarnessHookEvent {
  /** Native matcher for this event when one entry is enough (tool name, `*`, or a regex the harness accepts). */
  matcher?: string;
  /** Several native matchers (one entry each) when an event spans more than one tool. */
  matchers?: string[];
}

export interface HarnessHookSpec {
  /** Harness id; a builtin from harnesses.ts, or one this module supports ahead of the builtin list (`dsh`). */
  harness: string;
  /** Whether a real hook mechanism exists for this harness. */
  supported: boolean;
  /** True only when the install format was verified against a primary source that was actually read. */
  verified: boolean;
  transport: HookTransport;
  /** Per-format merge strategy; required for `command`, absent otherwise. */
  merge?: HookMerge;
  /** Where the hook config lives, project-relative (e.g. '.claude/settings.json'). */
  configPath?: string;
  /** Where the generated plugin module goes, project-relative; `plugin` transport only. */
  pluginPath?: string;
  /** How the harness invokes us, and which of our events it can deliver. */
  events: Partial<Record<HookEvent, HarnessHookEvent>>;
  enforcement: EnforcementLevel;
  /** Human-readable install note shown by `--dry-run`, by unverified adapters, and by `plugin`/`none` ones. */
  instructions?: string;
  /** The primary source this format was read from, so the claim is checkable rather than remembered. */
  verifiedSource?: string;
  /** Whether the generated plugin's registration API was verified too (a `plugin` adapter's second claim). */
  pluginApiVerified?: boolean;
}

/**
 * Native event names per harness. Claude and Codex share the grouped vocabulary; Cursor's are camelCase and its
 * entries are flat (`{command, matcher}`), which is why the merge strategy lives in the spec instead of one generic
 * deep-merge.
 */
const NATIVE_EVENTS: Record<string, Partial<Record<HookEvent, string>>> = {
  claude: {
    'session-start': 'SessionStart',
    'pre-write': 'PreToolUse',
    'pre-commit': 'PreToolUse',
    'post-tool': 'PostToolUse',
    stop: 'Stop',
  },
  codex: {
    'session-start': 'SessionStart',
    'pre-write': 'PreToolUse',
    'pre-commit': 'PreToolUse',
    'post-tool': 'PostToolUse',
    stop: 'Stop',
  },
  cursor: {
    'session-start': 'sessionStart',
    'pre-write': 'preToolUse',
    'pre-commit': 'beforeShellExecution',
    'post-tool': 'postToolUse',
    stop: 'stop',
  },
};

export const HOOK_SPECS: Record<string, HarnessHookSpec> = {
  claude: {
    harness: 'claude',
    supported: true,
    verified: true,
    transport: 'command',
    merge: 'grouped',
    configPath: '.claude/settings.json',
    events: {
      'session-start': {},
      'pre-write': { matchers: ['Write', 'Edit'] },
      'pre-commit': { matcher: 'Bash' },
      'post-tool': { matcher: '*' },
      stop: {},
    },
    enforcement: 'full',
    verifiedSource:
      'live ~/.claude/settings.json with third-party hooks installed; claude --help (settings hooks, --bare skips them)',
    instructions: "Merged into .claude/settings.json; every unrelated key and other tools' hook groups are preserved.",
  },
  codex: {
    harness: 'codex',
    supported: true,
    verified: true,
    transport: 'command',
    merge: 'grouped',
    configPath: '.codex/hooks.json',
    events: {
      'session-start': {},
      'pre-write': {},
      'pre-commit': {},
      'post-tool': { matcher: '*' },
      stop: {},
    },
    enforcement: 'full',
    verifiedSource:
      'live ~/.codex/hooks.json; codex 0.155.1 binary names .codex/hooks.json, the PreToolUse/PostToolUse/Stop vocabulary and per-hook trust state',
    instructions:
      'Codex tracks per-hook trust (state enabled/trusted_hash; allow_managed_hooks_only): a newly merged hook may need to be trusted once before it runs, and is ignored until then.',
  },
  cursor: {
    harness: 'cursor',
    supported: true,
    verified: true,
    transport: 'command',
    merge: 'flat',
    configPath: '.cursor/hooks.json',
    events: {
      'session-start': {},
      'pre-write': {},
      'pre-commit': {},
      'post-tool': {},
      stop: {},
    },
    enforcement: 'full',
    verifiedSource:
      'live ~/.cursor/hooks.json (flat entries, version: 1) and cursor.com/docs/hooks for project-level .cursor/hooks.json',
    instructions:
      'Cursor stores entries flat ({command, matcher}), unlike Claude/Codex; preToolUse fires for every tool and can deny.',
  },
  dsh: {
    harness: 'dsh',
    supported: true,
    verified: true,
    transport: 'plugin',
    pluginPath: '.dsh/vgate-hook.js',
    events: {
      'pre-write': {},
      'pre-commit': {},
    },
    enforcement: 'full',
    verifiedSource:
      '@deepseek-ai/dsh docs/cookbook/extension-cookbook.md (tools/pre-execute gate), docs/subsystems/approval.md (approval/request seam), packages/core/tools/src/index.ts (ToolExecution, PreToolDecision)',
    pluginApiVerified: true,
    instructions:
      'Generate the module, then mount it from the DSH profile patch ($DSH_HOME/profiles/<profile>/cordis.patch.yml), as a row of its top-level array: - insert: [ { id: vgate-hook, name: <absolute path to .dsh/vgate-hook.js> } ]. Restart the profile. tools/pre-execute denies write/edit tools (pre-write) and shell calls matching `git commit` (pre-commit); every other call passes through.',
  },
  opencode: {
    harness: 'opencode',
    supported: true,
    verified: false,
    transport: 'plugin',
    pluginPath: '.opencode/plugins/vgate.ts',
    events: {},
    enforcement: 'gate-only',
    instructions:
      'OpenCode exposes a TypeScript plugin API and an mcp config, not a command hook: add `vgate mcp` to opencode.json ("mcp") and keep the projected vgate-* skills. This adapter writes nothing.',
  },
  pi: {
    harness: 'pi',
    supported: true,
    verified: false,
    transport: 'none',
    events: {},
    enforcement: 'gate-only',
    instructions:
      'pi extensions observe only (pi.on("session_start" | "tool_execution_end" | "agent_end")); there is no verified blocking surface, so use `vgate mcp`, the projected vgate-* skills, and `vgate gate` in AGENTS.md.',
  },
  omp: {
    harness: 'omp',
    supported: false,
    verified: false,
    transport: 'none',
    events: {},
    enforcement: 'gate-only',
    instructions:
      'omp ships no hook config this adapter can verify: use the projected .agents/skills and `vgate mcp`, and run `vgate gate` before finishing.',
  },
  agy: {
    harness: 'agy',
    supported: false,
    verified: false,
    transport: 'none',
    events: {},
    enforcement: 'gate-only',
    instructions:
      'Antigravity has no hook config this adapter can verify: wire `vgate mcp` into its MCP settings, keep `vgate gate` in AGENTS.md, and gate merges in CI.',
  },
  grokbot: {
    harness: 'grokbot',
    supported: false,
    verified: false,
    transport: 'none',
    events: {},
    enforcement: 'advisory',
    instructions:
      'Grokbot exposes no hook config this adapter can verify: the projected .grokbot/skills are advisory, so run `vgate gate` by hand or in CI before finishing.',
  },
};

export function hookSpec(harness: string): HarnessHookSpec | undefined {
  const key = harness.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(HOOK_SPECS, key) ? HOOK_SPECS[key] : undefined;
}

/** The capability level a harness actually buys; an unknown harness is never better than advisory. */
export function enforcementLevel(harness: string): EnforcementLevel {
  const spec = hookSpec(harness);
  if (spec === undefined) return 'advisory';
  if (spec.transport === 'none' && spec.enforcement === 'full') return 'gate-only';
  return spec.enforcement;
}

export interface HookPlanWrite {
  path: string;
  content: string;
  action: 'create' | 'update' | 'unchanged';
}

export interface HookInstallPlan {
  harness: string;
  path?: string;
  writes: HookPlanWrite[];
  instructions?: string;
  transport: HookTransport;
  verified: boolean;
  /** Absolute project root the plan was computed for; `applyHookInstall` records created files under it. */
  root: string;
  /** The exact command a `command` adapter should run; kept so `apply` can re-merge against the file on disk. */
  command?: string;
}

export interface HookPlanOptions {
  /** The exact shell command the harness should run, e.g. `/path/to/vgate hook --event pre-commit`. */
  command: string;
  root: string;
  /**
   * Current content of each project-relative file the plan may write. Pure planning cannot read the disk, so the
   * caller passes what it read; absent means "not on disk yet".
   */
  existing?: Record<string, string>;
}

/**
 * Plans an install without touching the disk. A `command` adapter gets one merged config write; a `plugin` adapter
 * gets the generated module; an unverified, unsupported or `none` adapter gets `writes: []` and instructions.
 */
export function planHookInstall(harness: string, opts: HookPlanOptions): HookInstallPlan {
  const spec = hookSpec(harness);
  if (spec === undefined) {
    throw new Error(`Unknown harness "${harness}". Hook adapters: ${Object.keys(HOOK_SPECS).sort().join(', ')}`);
  }
  const base = { harness: spec.harness, transport: spec.transport, verified: spec.verified, root: opts.root };

  if (spec.transport === 'none' || !spec.supported) {
    return { ...base, writes: [], ...(spec.instructions !== undefined ? { instructions: spec.instructions } : {}) };
  }
  if (!spec.verified) {
    const refusal = `Refusing to write an unverified install format for ${spec.harness}.`;
    return {
      ...base,
      writes: [],
      instructions: [refusal, spec.instructions].filter((line): line is string => line !== undefined).join(' '),
    };
  }

  if (spec.transport === 'plugin') {
    const relative = spec.pluginPath;
    if (relative === undefined) return { ...base, writes: [], ...instructionsOf(spec) };
    const content = pluginSource(spec.harness, opts.command);
    const existing = opts.existing?.[relative];
    const action = existing === undefined ? 'create' : existing === content ? 'unchanged' : 'update';
    const path = join(opts.root, relative);
    return {
      ...base,
      path,
      command: opts.command,
      writes: [{ path, content, action }],
      ...instructionsOf(spec),
    };
  }

  const relative = spec.configPath;
  if (relative === undefined) return { ...base, writes: [], ...instructionsOf(spec) };
  const merged = mergeHookConfig(spec.harness, opts.existing?.[relative], opts.command);
  const path = join(opts.root, relative);
  return {
    ...base,
    path,
    command: opts.command,
    writes: [{ path, content: merged.content, action: merged.action }],
    ...instructionsOf(spec),
  };
}

/**
 * Writes a plan. A plan whose adapter is unverified throws unless the caller opts in: a harness that ignores what we
 * wrote would leave the user believing a gate exists. Command configs are re-merged against the file as it is now, so
 * a concurrent edit is preserved rather than overwritten by a stale plan.
 */
export function applyHookInstall(
  plan: HookInstallPlan,
  opts?: { allowUnverified?: boolean },
): { written: string[]; unchanged: string[] } {
  if (!plan.verified && opts?.allowUnverified !== true) {
    throw new Error(
      `Refusing to install hooks for "${plan.harness}": its install format is unverified. Pass allowUnverified to proceed.`,
    );
  }
  const written: string[] = [];
  const unchanged: string[] = [];
  const created: string[] = [];

  for (const write of plan.writes) {
    const current = readIfExists(write.path);
    const content =
      plan.transport === 'command' && plan.command !== undefined
        ? mergeHookConfig(plan.harness, current ?? undefined, plan.command).content
        : write.content;
    if (current === content) {
      unchanged.push(write.path);
      continue;
    }
    mkdirSync(dirname(write.path), { recursive: true });
    writeFileSync(write.path, content, 'utf8');
    if (current === undefined) created.push(write.path);
    written.push(write.path);
  }

  if (created.length > 0) recordCreated(plan.root, created);
  return { written, unchanged };
}

/**
 * Removes only what a marker identifies as ours, then deletes a config file only when it became empty and vgate
 * created it. A user's own hooks, unrelated keys, and hand-written files survive untouched.
 */
export function removeHookInstall(harness: string, root: string): { removed: string[]; skipped: string[] } {
  const spec = hookSpec(harness);
  const removed: string[] = [];
  const skipped: string[] = [];
  if (spec === undefined || !spec.supported || spec.transport === 'none') return { removed, skipped };

  if (spec.transport === 'plugin') {
    if (spec.pluginPath === undefined) return { removed, skipped };
    const path = join(root, spec.pluginPath);
    const current = readIfExists(path);
    if (current === undefined || !current.includes(HOOK_COMMAND_MARKER)) {
      skipped.push(path);
      return { removed, skipped };
    }
    rmSync(path, { force: true });
    dropCreated(root, [path]);
    removed.push(path);
    return { removed, skipped };
  }

  const relative = spec.configPath;
  if (relative === undefined) return { removed, skipped };
  const path = join(root, relative);
  const current = readIfExists(path);
  if (current === undefined) {
    skipped.push(path);
    return { removed, skipped };
  }
  let doc: JsonObject;
  try {
    doc = parseHookConfig(harness, current);
  } catch {
    skipped.push(path);
    return { removed, skipped };
  }
  if (coveredNativeEvents(doc).size === 0) {
    skipped.push(path);
    return { removed, skipped };
  }

  const { doc: stripped, empty } = stripVgateEntries(spec, doc);
  if (empty && readCreated(root).has(path)) {
    rmSync(path, { force: true });
    dropCreated(root, [path]);
    removed.push(path);
    return { removed, skipped };
  }
  const content = `${JSON.stringify(stripped, null, 2)}\n`;
  if (content === current) {
    skipped.push(path);
    return { removed, skipped };
  }
  writeFileSync(path, content, 'utf8');
  removed.push(path);
  return { removed, skipped };
}

/** The project-relative file a harness's hooks live in (its config, or the generated plugin), when it has one. */
export function hookTargetPath(harness: string): string | undefined {
  const spec = hookSpec(harness);
  if (spec === undefined || !spec.supported || spec.transport === 'none') return undefined;
  return spec.transport === 'plugin' ? spec.pluginPath : spec.configPath;
}

/**
 * The `existing` map `planHookInstall` needs for accurate `create`/`update`/`unchanged` actions: planning itself is
 * pure, so the caller reads the target file and hands it over.
 */
export function readHookTarget(harness: string, root: string): Record<string, string> {
  const relative = hookTargetPath(harness);
  if (relative === undefined) return {};
  const current = readIfExists(join(root, relative));
  return current === undefined ? {} : { [relative]: current };
}

/** Whether a harness's hooks are installed for every event its adapter delivers. */
export function hookInstallStatus(harness: string, root: string): HookInstallState {
  const spec = hookSpec(harness);
  if (spec === undefined || !spec.supported || spec.transport === 'none') return 'unsupported';

  if (spec.transport === 'plugin') {
    if (spec.pluginPath === undefined) return 'unsupported';
    const current = readIfExists(join(root, spec.pluginPath));
    if (current === undefined) return 'missing';
    return current.includes(HOOK_COMMAND_MARKER) ? 'installed' : 'outdated';
  }

  const relative = spec.configPath;
  if (relative === undefined) return 'unsupported';
  const current = readIfExists(join(root, relative));
  if (current === undefined) return 'missing';
  let doc: JsonObject;
  try {
    doc = parseHookConfig(harness, current);
  } catch {
    return 'outdated';
  }
  const covered = coveredNativeEvents(doc);
  if (covered.size === 0) return 'missing';
  const expected = new Set(mergeTargets(spec).map((target) => target.native));
  return [...expected].every((native) => covered.has(native)) ? 'installed' : 'outdated';
}

/**
 * The pure merge behind `planHookInstall`: vgate's entry for every event its adapter delivers, added to `existing`
 * and nothing else. An entry that already carries the same command is left alone, so a re-install is a no-op.
 */
export function mergeHookConfig(
  harness: string,
  existing: string | undefined,
  command: string,
): { content: string; action: 'create' | 'update' | 'unchanged' } {
  const spec = hookSpec(harness);
  if (spec === undefined) throw new Error(`Unknown harness "${harness}" has no hook adapter`);
  if (spec.transport !== 'command' || spec.merge === undefined) {
    throw new Error(`Harness "${harness}" has no command hook config to merge (transport: ${spec.transport})`);
  }

  const base = existing === undefined || existing.trim() === '' ? undefined : existing;
  const baseCommand = command;
  const doc: JsonObject = base === undefined ? {} : parseHookConfig(harness, base);
  if (base === undefined && spec.merge === 'flat') doc['version'] = 1;
  const hooks = ensureChildObject(doc, 'hooks');

  for (const target of mergeTargets(spec)) {
    // One command per event: a hook that is handed no event name cannot decide what to check.
    const command = commandForEvent(target.event, baseCommand);
    if (spec.merge === 'grouped') addGroupedHook(hooks, target, command);
    else addFlatHook(hooks, target, command);
  }

  const content = `${JSON.stringify(doc, null, 2)}\n`;
  if (base === undefined) return { content, action: 'create' };
  return { content, action: content === base ? 'unchanged' : 'update' };
}

type JsonObject = Record<string, unknown>;

interface MergeTarget {
  /** vgate's own event: the harness is told which one to report by the `--event` in its command. */
  event: HookEvent;
  native: string;
  matcher?: string;
}

function mergeTargets(spec: HarnessHookSpec): MergeTarget[] {
  const native = NATIVE_EVENTS[spec.harness] ?? {};
  const targets: MergeTarget[] = [];
  for (const event of HOOK_EVENTS) {
    const eventSpec = spec.events[event];
    const key = native[event];
    if (eventSpec === undefined || key === undefined) continue;
    const matchers = eventSpec.matchers ?? [eventSpec.matcher];
    for (const matcher of matchers) targets.push({ event, native: key, ...(matcher !== undefined ? { matcher } : {}) });
  }
  return targets;
}

/** `base` names the binary and `hook`; each event appends its own `--event`, once. */
export function commandForEvent(event: HookEvent, base: string): string {
  const trimmed = base.trim();
  if (/(^|\s)--event(\s|$)/.test(trimmed)) return trimmed;
  return `${trimmed} --event ${event}`;
}

function instructionsOf(spec: HarnessHookSpec): { instructions?: string } {
  return spec.instructions !== undefined ? { instructions: spec.instructions } : {};
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether a configured command is one of ours. Two shapes exist: the compiled binary (`vgate hook --event …`) and a
 * source checkout (`… <binary> main.ts hook --event …`). Both must be recognised, or `status` reports `missing` for an
 * install that is there and `uninstall` leaves it behind.
 */
function isVgateCommand(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (value.includes(HOOK_COMMAND_MARKER)) return true;
  // A source checkout installs `<runner> <entry> hook --event <event>`, where the entry and the runner are whatever
  // checkout wrote it. Recognise our own shape by the subcommand and the event names, never by a path: a marker tied
  // to one filename leaves an install that `status` reports missing and `uninstall` cannot remove.
  const events = HOOK_EVENTS.join('|');
  return new RegExp(`(^|\\s)hook\\s+.*--event\\s+(${events})(\\s|$)`).test(value);
}

function parseHookConfig(harness: string, text: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${harness} hook config is not valid JSON: ${(error as Error).message}`, { cause: error });
  }
  if (!isJsonObject(parsed)) throw new Error(`${harness} hook config must be a JSON object`);
  return parsed;
}

function ensureChildObject(parent: JsonObject, key: string): JsonObject {
  const existing = parent[key];
  if (isJsonObject(existing)) return existing;
  const created: JsonObject = {};
  parent[key] = created;
  return created;
}

function ensureChildArray(parent: JsonObject, key: string): unknown[] {
  const existing = parent[key];
  if (Array.isArray(existing)) return existing;
  const created: unknown[] = [];
  parent[key] = created;
  return created;
}

function addGroupedHook(hooks: JsonObject, target: MergeTarget, command: string): void {
  const groups = ensureChildArray(hooks, target.native);
  const group = groups.find(
    (candidate): candidate is JsonObject => isJsonObject(candidate) && candidate['matcher'] === target.matcher,
  );
  if (group !== undefined) {
    const handlers = ensureChildArray(group, 'hooks');
    if (handlers.some((handler) => isJsonObject(handler) && handler['command'] === command)) return;
    handlers.push({ type: 'command', command });
    return;
  }
  groups.push({
    ...(target.matcher !== undefined ? { matcher: target.matcher } : {}),
    hooks: [{ type: 'command', command }],
  });
}

function addFlatHook(hooks: JsonObject, target: MergeTarget, command: string): void {
  const entries = ensureChildArray(hooks, target.native);
  const present = entries.some(
    (entry) => isJsonObject(entry) && entry['command'] === command && entry['matcher'] === target.matcher,
  );
  if (present) return;
  entries.push({ command, ...(target.matcher !== undefined ? { matcher: target.matcher } : {}) });
}

function stripVgateEntries(spec: HarnessHookSpec, doc: JsonObject): { doc: JsonObject; empty: boolean } {
  const working = parseHookConfig(spec.harness, JSON.stringify(doc));
  const hooks = working['hooks'];
  if (isJsonObject(hooks)) {
    for (const key of Object.keys(hooks)) {
      const raw: unknown = hooks[key];
      if (!Array.isArray(raw)) continue;
      const entries: unknown[] = raw;
      const kept =
        spec.merge === 'grouped'
          ? entries
              .map((entry) => (isJsonObject(entry) ? stripGroup(entry) : entry))
              .filter((entry) => entry !== undefined)
          : entries.filter((entry) => !(isJsonObject(entry) && isVgateCommand(entry['command'])));
      if (kept.length === 0) delete hooks[key];
      else hooks[key] = kept;
    }
    if (Object.keys(hooks).length === 0) delete working['hooks'];
  }
  return { doc: working, empty: Object.keys(working).every((key) => key === 'version') };
}

function stripGroup(group: JsonObject): JsonObject | undefined {
  const handlers = group['hooks'];
  if (!Array.isArray(handlers)) return group;
  const kept = handlers.filter((handler) => !(isJsonObject(handler) && isVgateCommand(handler['command'])));
  if (kept.length === handlers.length) return group;
  if (kept.length === 0) return undefined;
  return { ...group, hooks: kept };
}

function coveredNativeEvents(doc: JsonObject): Set<string> {
  const covered = new Set<string>();
  const hooks = doc['hooks'];
  if (!isJsonObject(hooks)) return covered;
  for (const [key, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    const hasOurs = entries.some((entry) => {
      if (!isJsonObject(entry)) return false;
      if (isVgateCommand(entry['command'])) return true;
      return (
        Array.isArray(entry['hooks']) && entry['hooks'].some((h) => isJsonObject(h) && isVgateCommand(h['command']))
      );
    });
    if (hasOurs) covered.add(key);
  }
  return covered;
}

function readIfExists(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

function stateFilePath(root: string): string {
  return join(root, HOOK_INSTALL_STATE_FILE);
}

function readCreated(root: string): Set<string> {
  const current = readIfExists(stateFilePath(root));
  if (current === undefined) return new Set();
  try {
    const parsed: unknown = JSON.parse(current);
    if (!isJsonObject(parsed) || !Array.isArray(parsed['created'])) return new Set();
    return new Set(parsed['created'].filter((value): value is string => typeof value === 'string'));
  } catch {
    return new Set();
  }
}

function writeCreated(root: string, created: Set<string>): void {
  const file = stateFilePath(root);
  if (created.size === 0) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ created: [...created].sort() }, null, 2)}\n`, 'utf8');
}

function recordCreated(root: string, paths: string[]): void {
  writeCreated(root, new Set([...readCreated(root), ...paths]));
}

function dropCreated(root: string, paths: string[]): void {
  writeCreated(root, new Set([...readCreated(root)].filter((path) => !paths.includes(path))));
}

/**
 * Splits the harness command into `argv`. The vgate path is a single absolute token fixed at install time, so no
 * shell quoting is involved and a moved binary needs a re-install.
 */
export function splitHookCommand(command: string): { binary: string; args: string[] } {
  const tokens = command
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  const binary = tokens[0] ?? 'vgate';
  const args: string[] = [];
  for (let index = 1; index < tokens.length; index += 1) {
    if (tokens[index] === '--event') {
      index += 1;
      continue;
    }
    args.push(tokens[index]);
  }
  return { binary, args };
}

function pluginSource(harness: string, command: string): string {
  switch (harness) {
    case 'dsh':
      return dshPluginSource(command);
    default:
      throw new Error(`No generated plugin module exists for "${harness}"`);
  }
}

function dshPluginSource(command: string): string {
  const { binary, args } = splitHookCommand(command);
  const argv = JSON.stringify([binary, ...args]);
  return `// vgate hook adapter for DeepSeek Harness (dsh) - generated by vgate; re-run the install to update it.
// The vgate path below was fixed at install time: a moved binary needs the install run again.
// Mount it in the DSH profile patch ($DSH_HOME/profiles/<profile>/cordis.patch.yml), as a row of its array:
//   - insert:
//       - id: vgate-hook
//         name: '/absolute/path/to/.dsh/vgate-hook.js'
// Targets @deepseek-ai/dsh 'tools/pre-execute' (return {kind:'deny', reason} or next()); see
// docs/cookbook/extension-cookbook.md. 'ctx.approval.request' is the secondary seam this module does not use.
import { spawnSync } from 'node:child_process'

export const name = 'vgate-hook'

// vgate binary + args with any --event pair removed; the event is appended per call.
const VGATE_ARGV = ${argv}
const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'str_replace_editor', 'apply_patch'])
const SHELL_TOOLS = new Set(['bash', 'shell', 'exec_command', 'pwsh', 'powershell', 'terminal'])
const COMMIT_COMMAND = /\\bgit\\s+commit\\b/

function eventFor(tool, args) {
  const name = String(tool ?? '').toLowerCase()
  if (WRITE_TOOLS.has(name)) return 'pre-write'
  if (!SHELL_TOOLS.has(name)) return undefined
  const command = args && typeof args === 'object' && typeof args.command === 'string' ? args.command : ''
  return COMMIT_COMMAND.test(command) ? 'pre-commit' : undefined
}

function pathsFor(args) {
  if (!args || typeof args !== 'object') return []
  return [args.path, args.file_path, args.filePath].filter((value) => typeof value === 'string')
}

function askVgate(event, exec) {
  const args = exec.arguments
  const command = args && typeof args === 'object' && typeof args.command === 'string' ? args.command : undefined
  const request = {
    event,
    harness: 'dsh',
    tool: typeof exec.name === 'string' ? exec.name : undefined,
    cwd: process.cwd(),
    command,
    paths: pathsFor(args),
    raw: { callId: exec.callId, name: exec.name, arguments: args },
  }
  const result = spawnSync(VGATE_ARGV[0], [...VGATE_ARGV.slice(1), '--event', event], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    shell: false,
  })
  // Fail closed: a gate that cannot run has not allowed anything.
  if (result.error) return { allow: false, reason: 'vgate hook could not run: ' + result.error.message }
  if (result.status === 0) return { allow: true }
  const reason = String(result.stderr || result.stdout || '').trim()
  return { allow: false, reason: reason.length > 0 ? reason : 'vgate denied this action (exit ' + result.status + ')' }
}

export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    const event = eventFor(exec.name, exec.arguments)
    if (event === undefined) return next()
    const decision = askVgate(event, exec)
    return decision.allow ? next() : { kind: 'deny', reason: decision.reason }
  })
}
`;
}
