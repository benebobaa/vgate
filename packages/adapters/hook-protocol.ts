/**
 * The normalized hook contract every harness adapter speaks. A harness calls vgate at one of five lifecycle points;
 * vgate answers with a decision the harness can act on without parsing prose: `allow`, a `reason`, and the exit code
 * that names why. This module stays dependency-free (no fs, no child_process) so it is pure and testable anywhere.
 */

/** The lifecycle points a harness can hand to vgate. */
export const HOOK_EVENTS = ['session-start', 'pre-write', 'pre-commit', 'post-tool', 'stop'] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookRequest {
  event: HookEvent;
  /** Resolved harness id, e.g. 'claude'. */
  harness: string;
  sessionId?: string;
  cwd: string;
  /** Harness tool name, e.g. 'Bash' | 'Write' | 'shell'. */
  tool?: string;
  /** Shell command about to run / being run (pre-write, pre-commit, post-tool). */
  command?: string;
  /** File paths the harness reports for this event. */
  paths?: string[];
  /** Untouched harness payload. */
  raw: unknown;
}

export interface HookDecision {
  allow: boolean;
  reason?: string;
  /** 0 allow, 1 deny, 2 usage, 3 not-ready (see cli/output.ts EXIT). */
  exitCode: 0 | 1 | 2 | 3;
  /** Protocol-shaped output for the harness: Model Context Protocol / JSON or plain text. */
  output: { stdout?: string; stderr?: string };
}

/** Narrowing guard for the event names a harness may send us. */
export function isHookEvent(value: unknown): value is HookEvent {
  return typeof value === 'string' && (HOOK_EVENTS as readonly string[]).includes(value);
}

/** The decision that lets the harness continue. */
export function allow(): HookDecision {
  return { allow: true, exitCode: 0, output: {} };
}

/** The decision that stops the harness, carrying the one line the agent must read. */
export function deny(reason: string, exitCode: 1 | 2 | 3 = 1): HookDecision {
  return { allow: false, reason, exitCode, output: { stderr: reason } };
}
