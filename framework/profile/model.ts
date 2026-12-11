/**
 * The profile model every runtime's capture is converted to (docs/resources.md, "Profiles"): a list of stacks, each
 * with a value (samples for CPU, bytes for allocation), and nothing else. A profile holds function names, source file
 * names and line numbers only: no thread names, command lines, event fields, strings or heap contents. A format
 * reader that carries anything else drops it before it builds a Profile (and `scrub` masks what is left).
 */

export type ProfileKind = 'cpu' | 'alloc';

/** One frame of a stack. */
export interface Frame {
  /** `package.Class.method` (jvm), `pkg.func` (go), `functionName` (node), `function` (python). */
  fn: string;
  /** Source file (path or URL as the runtime reports it, with no query or scheme), when known. */
  file?: string;
  /** The line being executed (or the function's first line when the runtime gives only that). */
  line?: number;
}

export interface Sample {
  /** Leaf (the function that was running or allocating) first, the root last. */
  stack: Frame[];
  /** Samples (cpu) or bytes (alloc): never negative. */
  value: number;
}

export interface Profile {
  kind: ProfileKind;
  unit: 'samples' | 'bytes';
  samples: Sample[];
}

export const unitOf = (kind: ProfileKind): Profile['unit'] => (kind === 'cpu' ? 'samples' : 'bytes');

/** The identity of a function across stacks: its name and file, never its line (a line is where in it). */
export const functionKey = (frame: Pick<Frame, 'fn' | 'file'>): string => `${frame.fn}\u0000${frame.file ?? ''}`;

export const totalOf = (profile: Pick<Profile, 'samples'>): number =>
  profile.samples.reduce((sum, s) => sum + s.value, 0);

/** The stack as one string, for merging samples of the same stack. */
const stackKey = (stack: Frame[]): string => stack.map((f) => `${functionKey(f)}\u0000${f.line ?? ''}`).join('\u0001');

/** Several profiles of one kind as one: samples with the same stack add up. Order of first appearance is kept. */
export function mergeProfiles(kind: ProfileKind, profiles: Profile[]): Profile {
  const merged = new Map<string, Sample>();
  for (const profile of profiles)
    for (const sample of profile.samples) {
      if (sample.value <= 0 || sample.stack.length === 0) continue;
      const key = stackKey(sample.stack);
      const have = merged.get(key);
      if (have) have.value += sample.value;
      else merged.set(key, { stack: sample.stack, value: sample.value });
    }
  return { kind, unit: unitOf(kind), samples: [...merged.values()] };
}

/**
 * `after` minus `before`, stack by stack, never below zero (a cumulative counter read twice). Samples with the same
 * stack (pprof keeps one per distinct allocation size or label) are summed first on both sides.
 */
export function subtractProfiles(after: Profile, before: Profile): Profile {
  const sum = (profile: Profile) => {
    const out = new Map<string, { stack: Frame[]; value: number }>();
    for (const s of profile.samples) {
      const key = stackKey(s.stack);
      const have = out.get(key);
      if (have) have.value += s.value;
      else out.set(key, { stack: s.stack, value: s.value });
    }
    return out;
  };
  const had = sum(before);
  const samples = [...sum(after)].map(([key, s]) => ({
    stack: s.stack,
    value: Math.max(0, s.value - (had.get(key)?.value ?? 0)),
  }));
  return { kind: after.kind, unit: after.unit, samples: samples.filter((s) => s.value > 0) };
}

const MAX_NAME = 300;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** A name that is safe to print and to put in a report: control characters gone, long names cut, secrets masked. */
export function scrubName(text: string, secrets: readonly string[] = []): string {
  let out = text.replace(CONTROL, ' ');
  for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join('***');
  return out.length > MAX_NAME ? `${out.slice(0, MAX_NAME)}...` : out;
}

/**
 * A profile whose every name went through scrubName and which holds at most `maxSamples` distinct stacks (the
 * heaviest kept, the rest folded into one `(other)` stack) so a huge capture cannot make a huge report.
 */
export function scrubProfile(profile: Profile, secrets: readonly string[] = [], maxSamples = 20_000): Profile {
  const clean = (f: Frame): Frame => ({
    fn: scrubName(f.fn, secrets),
    ...(f.file !== undefined ? { file: scrubName(f.file, secrets) } : {}),
    ...(f.line !== undefined && Number.isInteger(f.line) && f.line > 0 ? { line: f.line } : {}),
  });
  let samples = profile.samples
    .filter((s) => s.stack.length > 0 && Number.isFinite(s.value) && s.value > 0)
    .map((s) => ({ stack: s.stack.slice(0, 512).map(clean), value: s.value }));
  if (samples.length > maxSamples) {
    samples = samples.sort((a, b) => b.value - a.value);
    const rest = samples.slice(maxSamples).reduce((sum, s) => sum + s.value, 0);
    samples = [...samples.slice(0, maxSamples), { stack: [{ fn: '(other)' }], value: rest }];
  }
  return { kind: profile.kind, unit: profile.unit, samples };
}
