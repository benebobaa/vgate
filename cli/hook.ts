/**
 * `vgate hook` is the entry point a coding-agent harness calls at its own lifecycle points, and `vgate hooks` is how
 * that call gets wired into a harness in the first place.
 *
 * The boundary this file respects: a hook runs inside the agent's own runtime, so the agent can remove or bypass it.
 * It exists for fast feedback and to stop wasted work. The trust decision is `vgate decide` over signed evidence, in
 * CI, with the judge installed outside the repository (docs/hooks.md).
 *
 * A hook never prompts, never starts a stack and never runs the gate: it answers "may this proceed?" from evidence
 * that is already there, and names the command that produces it.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  HOOK_EVENTS,
  isHookEvent,
  type HookDecision,
  type HookEvent,
  type HookRequest,
} from '../packages/adapters/hook-protocol.ts';
import {
  HOOK_SPECS,
  applyHookInstall,
  hookInstallStatus,
  hookSpec,
  planHookInstall,
  readHookTarget,
  removeHookInstall,
} from '../packages/adapters/hooks.ts';
import {
  appendTrail,
  buildClaim,
  claimPath,
  detectAuthor,
  readTrail,
  signClaim,
  trailSummary,
  writeClaim,
  type TrailRow,
} from '../packages/verification/claim.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { DEFAULT_HOOKS } from '../framework/project.ts';
import { treeState, type TreeState } from './commit.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import { listServices } from './project.ts';
import { VERSION } from './version.ts';

/** The trail lives beside the other local state, never in the reports a decision reads as evidence. */
const TRAIL_FILE = join('.vgate', 'trail.jsonl');

/**
 * How a denial leaves the process, per harness. Claude Code blocks a tool call on exit 2 and shows stderr to the
 * model; 1 would be a non-blocking error it would ignore and keep going. Every other harness we wire today reads a
 * non-zero exit as "do not proceed".
 */
function harnessExit(harness: string, decision: HookDecision): number {
  if (decision.allow) return EXIT.ok;
  return harness === 'claude' || harness === 'cursor' ? 2 : EXIT.failed;
}

/** The signing key, from the same variables every other signed artifact uses. Absent: the claim is unsigned. */
function signingKey(): string | undefined {
  const key = process.env.VGATE_SIGNING_PRIVATE_KEY ?? process.env.VGATE_SIGNING_KEY;
  return key !== undefined && key.trim() !== '' ? key : undefined;
}

/**
 * How this vgate runs a command, as argv: the compiled binary runs itself, a source checkout goes through the
 * runtime's `tsx` (a bare `node cli/main.ts` cannot parse the parameter properties this codebase uses).
 */
export function invocation(): string[] {
  const entry = process.argv[1];
  const source = VERSION === 'dev' && entry !== undefined && entry.endsWith('.ts');
  if (!source) return [process.execPath];
  const entryScript = resolve(entry);
  // The runtime's own `tsx`, not the project's: a project needs no node_modules of its own (docs/project-layout.md),
  // so `<project>/node_modules/.bin/tsx` usually does not exist.
  const runtimeRoot = resolve(dirname(entryScript), '..');
  const tsxBin = join(runtimeRoot, 'node_modules', '.bin', 'tsx');
  if (existsSync(tsxBin)) return [tsxBin, entryScript];
  return ['pnpm', 'exec', 'tsx', entryScript];
}

/** One token as a harness should read it: harnesses run the command through a shell, so a space needs quoting. */
function token(value: string): string {
  return /[\s"'$`\\]/.test(value) ? `"${value.replace(/(["\\$`])/g, '\\$1')}"` : value;
}

/**
 * The command a harness should run for one event. Fixed at install time, so a moved binary or a different checkout
 * needs `vgate hooks install` again — which the generated config makes obvious, because the path is right there.
 */
export function hookCommand(event?: HookEvent): string {
  const argv = [...invocation(), 'hook'];
  if (event !== undefined) argv.push('--event', event);
  return argv.map(token).join(' ');
}

interface VerdictFile {
  schema?: string;
  service?: string;
  verdict?: string;
  complete?: boolean;
  commit?: { sha?: string | null; dirty?: boolean; fingerprint?: string | null };
}

/** Every verdict file a project may hold: the gate's own, and one per service in a CI evidence directory. */
function verdictFiles(reportsDir: string): string[] {
  const paths: string[] = [];
  const direct = join(reportsDir, 'verdict.json');
  if (existsSync(direct)) paths.push(direct);
  if (!existsSync(reportsDir)) return paths;
  for (const entry of readdirSync(reportsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = join(reportsDir, entry.name, 'verdict.json');
    if (existsSync(nested)) paths.push(nested);
  }
  return paths;
}

function parseVerdict(file: string): VerdictFile | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    // Every field of VerdictFile is optional, so `object` already satisfies it: no assertion needed.
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * A verdict this tree can stand on: it passed, it is not a `--steps` subset, and it was computed on the commit and
 * the uncommitted state in front of us. Anything older is the answer to a different question.
 */
export function freshVerdict(
  project: ProjectConfig,
  tree: TreeState,
): { ok: boolean; service?: string; file?: string; reason: string } {
  const files = verdictFiles(project.reportsDir);
  if (files.length === 0)
    return { ok: false, reason: `no verdict in ${project.reportsDir}: the gate has not run for this tree` };
  const stale: string[] = [];
  for (const file of files) {
    const verdict = parseVerdict(file);
    const name = verdict?.service ?? '(unknown service)';
    if (verdict === undefined) continue;
    if (verdict.verdict !== 'pass') stale.push(`${name}: verdict ${verdict.verdict ?? 'unknown'}`);
    else if (verdict.complete === false) stale.push(`${name}: a partial run (--steps) is not a gate result`);
    else if (verdict.commit?.sha !== tree.sha)
      stale.push(`${name}: ran on ${verdict.commit?.sha?.slice(0, 8) ?? 'no commit'}`);
    else if ((verdict.commit?.fingerprint ?? null) !== (tree.fingerprint ?? null))
      stale.push(`${name}: the working tree changed after the gate ran`);
    else return { ok: true, service: verdict.service, file, reason: `${name}: passed on this tree` };
  }
  return { ok: false, reason: stale.length > 0 ? stale.join('; ') : 'no verdict describes this tree' };
}

/** The harness payload, normalised. Harnesses disagree on names; the payload is otherwise theirs to define. */
function normaliseRequest(event: HookEvent, harness: string, payload: unknown, cwd: string): HookRequest {
  const raw = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
  const input =
    typeof raw['tool_input'] === 'object' && raw['tool_input'] !== null
      ? (raw['tool_input'] as Record<string, unknown>)
      : {};
  const filePath = text(input['file_path']) ?? text(input['path']);
  const paths = Array.isArray(raw['paths'])
    ? raw['paths'].filter((entry): entry is string => typeof entry === 'string')
    : filePath !== undefined
      ? [filePath]
      : [];
  return {
    event,
    harness,
    sessionId: text(raw['session_id']) ?? text(raw['sessionId']),
    cwd: text(raw['cwd']) ?? cwd,
    tool: text(raw['tool_name']) ?? text(raw['tool']),
    command: text(input['command']) ?? text(raw['command']),
    paths,
    raw: payload,
  };
}

/**
 * The harness's payload, when it sends one. A hook may be invoked with no stdin at all (a session event with nothing
 * to say), and fd 0 on a pipe with no data answers EAGAIN rather than EOF: an absent payload is empty, not a failure.
 */
function readPayload(stdin: string | undefined): unknown {
  let text = '';
  if (stdin !== undefined) text = stdin;
  else if (process.stdin.isTTY !== true) {
    try {
      text = readFileSync(0, 'utf8');
    } catch {
      text = '';
    }
  }
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

function appendRow(project: ProjectConfig, request: HookRequest, decision: HookDecision, now: Date): TrailRow[] {
  const file = join(project.root, TRAIL_FILE);
  appendTrail(file, {
    at: now.toISOString(),
    event: request.event,
    ...(request.tool !== undefined ? { tool: request.tool } : {}),
    ...(request.command !== undefined ? { command: request.command } : {}),
    ...(request.paths !== undefined && request.paths.length > 0 ? { paths: request.paths } : {}),
    allow: decision.allow,
    ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
  });
  return readTrail(file);
}

/** Writes (or refreshes) the claim for this tree: the evidence of who ran the hook, signed when a key is set. */
function recordClaim(
  project: ProjectConfig,
  request: HookRequest,
  tree: TreeState | undefined,
  rows: TrailRow[],
  now: Date,
): string {
  const built = buildClaim({
    env: process.env,
    tree: { headSha: tree?.sha ?? null, fingerprint: tree?.fingerprint ?? 'no-git' },
    trail: trailSummary(rows),
    now,
  });
  const declared = request.harness === 'unknown' ? undefined : { harness: request.harness };
  const claim = { ...built, ...(declared !== undefined ? { declared } : {}) };
  const key = signingKey();
  const signed = key !== undefined ? signClaim(claim, key) : claim;
  const file = claimPath(project.reportsDir, tree?.sha ?? null);
  writeClaim(file, signed);
  return file;
}

export interface HookOptions {
  event: HookEvent;
  harness?: string;
  stdin?: string;
  now?: Date;
}

/** What the hook answers for one event, from evidence already on disk. Pure: no writes, no process state. */
function decideEvent(
  event: HookEvent,
  tree: TreeState,
  pass: { ok: boolean; reason: string },
  gateCommand: string,
): HookDecision {
  const denyGate = (reason: string): HookDecision => ({
    allow: false,
    exitCode: EXIT.failed,
    reason: `${reason}. Run \`${gateCommand}\` (then \`vgate guard --base origin/main\`) before this.`,
    output: { stderr: `vgate: ${reason}\nrun: ${gateCommand}` },
  });
  switch (event) {
    case 'pre-write':
    case 'pre-commit':
      return pass.ok ? { allow: true, exitCode: EXIT.ok, reason: pass.reason, output: {} } : denyGate(pass.reason);
    case 'stop':
      // A clean tree has nothing to prove: the session may end. A changed tree needs the gate to have seen it.
      if (pass.ok) return { allow: true, exitCode: EXIT.ok, reason: pass.reason, output: {} };
      if (!tree.dirty && tree.sha !== null)
        return { allow: true, exitCode: EXIT.ok, reason: 'a clean tree: nothing to prove', output: {} };
      return denyGate(pass.reason);
    case 'session-start':
    case 'post-tool':
      // Neither decides anything: they open and feed the trail the other events answer from.
      return { allow: true, exitCode: EXIT.ok, reason: pass.ok ? pass.reason : 'recorded', output: {} };
    default:
      // Unreachable while HookEvent is closed; kept so a new event cannot be added without deciding what it means.
      return { allow: false, exitCode: EXIT.usage, reason: `unknown hook event "${String(event)}"`, output: {} };
  }
}

function outcome(
  event: HookEvent,
  harness: string,
  decision: HookDecision,
  request: HookRequest,
  tree: TreeState | undefined,
  pass: { ok: boolean; reason: string } | undefined,
  gateCommand: string,
): Result {
  return {
    command: 'hook',
    ok: decision.allow,
    exitCode: harnessExit(harness, decision),
    summary: `${event} (${harness}): ${decision.allow ? 'allow' : 'deny'} — ${decision.reason ?? ''}`.trim(),
    data: { decision, request: { ...request, raw: undefined }, tree, verdict: pass },
    next: decision.allow ? [] : [gateCommand],
    text: decision.output.stderr !== undefined ? [decision.output.stderr] : [],
  };
}

/**
 * One hook call. Returns the decision as a `Result` (so `--json` carries it), with the protocol-shaped answer the
 * harness reads in `data.decision.output`. Every call lands in the trail — including a denial and a failure — because
 * the trail is also the audit of what enforcement actually did.
 */
export function hook(project: ProjectConfig, options: HookOptions): Result {
  const now = options.now ?? new Date();
  const settings = project.hooks ?? DEFAULT_HOOKS;
  const detected = detectAuthor(process.env);
  const harness = options.harness ?? detected.harness;
  const services = listServices(project.root);
  const gateCommand = `vgate gate --service ${services[0] ?? '<service>'}`;
  const payload = readPayload(options.stdin);
  const request = normaliseRequest(options.event, harness, payload, project.root);

  try {
    // `.vgate/` is vgate's own state: cli/commit.ts excludes it for every caller, so the fingerprint the gate wrote
    // and the one compared here describe the same tree.
    const tree = treeState(project);
    const pass = freshVerdict(project, tree);
    const decision = decideEvent(options.event, tree, pass, gateCommand);
    const rows = appendRow(project, request, decision, now);
    const claim = recordClaim(project, request, tree, rows, now);
    const result = outcome(options.event, harness, decision, request, tree, pass, gateCommand);
    return {
      ...result,
      summary: `${result.summary} [trail ${rows.length}, claim ${claim.split('/').pop() ?? ''}]`,
    };
  } catch (error) {
    // An internal failure is not an answer. `hooks.failClosed` (default true) decides what it becomes; either way the
    // attempt is recorded, so a team that chose to keep working can see how often enforcement was skipped.
    const reason = `the hook could not decide: ${error instanceof Error ? error.message : String(error)}`;
    const decision: HookDecision = settings.failClosed
      ? { allow: false, exitCode: EXIT.failed, reason, output: { stderr: `vgate: ${reason}` } }
      : {
          allow: true,
          exitCode: EXIT.ok,
          reason: `${reason} (hooks.failClosed: false: enforcement skipped)`,
          output: {},
        };
    try {
      const rows = appendRow(project, request, decision, now);
      recordClaim(project, request, undefined, rows, now);
    } catch {
      // The trail is unreadable too. The decision above already says what failed; never throw out of a hook.
    }
    return outcome(options.event, harness, decision, request, undefined, undefined, gateCommand);
  }
}

export interface HooksOptions {
  harness?: string;
  dryRun?: boolean;
  allowUnverified?: boolean;
  uninstall?: boolean;
}

function knownHarnesses(): string {
  return Object.keys(HOOK_SPECS).sort().join(', ');
}

function resolveHarness(flag: string | undefined): string {
  const name = flag ?? detectAuthor(process.env).harness;
  if (hookSpec(name) === undefined) throw new UsageError(`Unknown harness "${name}". Harnesses: ${knownHarnesses()}`);
  return name;
}

/** `vgate hooks install|status|uninstall`: wire the hook into one harness, and say honestly what it bought. */
export function hooks(project: ProjectConfig, action: string | undefined, options: HooksOptions): Result {
  if (action === 'status') {
    const names = options.harness !== undefined ? [resolveHarness(options.harness)] : Object.keys(HOOK_SPECS).sort();
    const rows = names.map((harness) => {
      const spec = hookSpec(harness);
      return {
        harness,
        status: hookInstallStatus(harness, project.root),
        enforcement: spec?.enforcement ?? 'advisory',
        verified: spec?.verified ?? false,
        transport: spec?.transport ?? 'none',
      };
    });
    const installed = rows.filter((row) => row.status === 'installed');
    return {
      command: 'hooks',
      ok: true,
      exitCode: EXIT.ok,
      summary:
        installed.length === 0
          ? 'no harness has the vgate hook installed'
          : `${installed.map((row) => row.harness).join(', ')} installed`,
      data: { harnesses: rows },
      next: installed.length === 0 ? [`vgate hooks install --harness ${rows[0]?.harness ?? 'claude'}`] : [],
      text: rows.map(
        (row) =>
          `${row.status.padEnd(10)} ${row.harness.padEnd(10)} ${row.enforcement.padEnd(9)} ${row.verified ? 'verified' : 'unverified'} ${row.transport}`,
      ),
    };
  }

  const harness = resolveHarness(options.harness);
  const spec = hookSpec(harness);
  if (spec === undefined) throw new UsageError(`Unknown harness "${harness}". Harnesses: ${knownHarnesses()}`);

  if (action === 'uninstall') {
    const result = removeHookInstall(harness, project.root);
    return {
      command: 'hooks',
      ok: true,
      exitCode: EXIT.ok,
      summary:
        result.removed.length === 0
          ? `${harness}: nothing of vgate's to remove`
          : `${harness}: removed from ${result.removed.join(', ')}`,
      data: { harness, ...result },
      next: [],
      text: [...result.removed.map((file) => `removed  ${file}`), ...result.skipped.map((file) => `kept     ${file}`)],
    };
  }

  if (action !== 'install')
    throw new UsageError(`Usage: ${CLI} hooks install|status|uninstall [--harness <id>] [--dry-run]`);

  // The base invocation pins the harness that installs it. Without `--harness`, the hook would fall back to guessing
  // from the environment, and a wrong guess picks a wrong exit code — for Claude Code that turns a denial into a
  // non-blocking error it ignores, which is a fail-open path. `packages/adapters/hooks.ts` appends the `--event`
  // each adapter target needs.
  const command = `${hookCommand()} --harness ${harness}`;

  // Planning is pure, so hand it whatever the target files hold today: `--dry-run` must not report a clobber that
  // would not happen, and `apply` re-merges against the disk anyway.
  const plan = planHookInstall(harness, {
    command,
    root: project.root,
    existing: readHookTarget(harness, project.root),
  });
  const changes = plan.writes.filter((write) => write.action !== 'unchanged');
  if (options.dryRun === true) {
    return {
      command: 'hooks',
      ok: true,
      exitCode: EXIT.ok,
      summary: `${harness}: ${changes.length} file(s) would change (${spec.enforcement}${spec.verified ? '' : ', unverified format'})`,
      data: { harness, plan },
      next: changes.length === 0 ? [] : [`vgate hooks install --harness ${harness}`],
      text: [
        ...plan.writes.map((write) => `${write.action.padEnd(9)} ${write.path}`),
        ...(plan.instructions !== undefined ? ['', plan.instructions] : []),
      ],
    };
  }
  const applied = applyHookInstall(plan, { allowUnverified: options.allowUnverified === true });
  return {
    command: 'hooks',
    ok: true,
    exitCode: EXIT.ok,
    summary: `${harness}: ${applied.written.length} written, ${applied.unchanged.length} unchanged (${spec.enforcement})`,
    data: { harness, plan, ...applied },
    next:
      spec.enforcement === 'full'
        ? [`vgate hooks status --harness ${harness}`]
        : ['read the printed steps: this harness has no verified hook format'],
    text: [
      ...applied.written.map((file) => `written  ${file}`),
      ...(spec.instructions !== undefined ? ['', spec.instructions] : []),
    ],
  };
}

/** `vgate hooks install` without a project cannot know where configs belong; keep the error actionable. */
export function requireHookProject(
  root: string | undefined,
  find: (flag: string | undefined) => ProjectConfig,
): ProjectConfig {
  return find(root);
}

/** Both `hook` and `hooks` take their event from a flag; anything else is a wrong call, not a default. */
export function parseHookEvent(flag: string | undefined): HookEvent {
  if (flag === undefined) throw new UsageError(`--event needs one of: ${HOOK_EVENTS.join(', ')}`);
  if (!isHookEvent(flag)) throw new UsageError(`Unknown --event "${flag}". Events: ${HOOK_EVENTS.join(', ')}`);
  return flag;
}
