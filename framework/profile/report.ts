/**
 * From two sides' captured profiles to what `vgate resources` reports (docs/resources.md, "Profiles"): the facts in
 * resources.json, the whole diff, the flame graphs and each side's profile as pprof. Pure: it returns the files, the
 * caller writes them. And `explainFindings`: the top functions of the diff, attached to the findings they explain.
 */
import type { ProfileFacts, ProfileSettings, ResourceFinding } from '../resources/types.ts';
import {
  diffProfiles,
  explanation,
  topDecreases,
  topIncreases,
  topTotals,
  FACT_ENTRIES,
  type KindDiff,
} from './diff.ts';
import { flameGraph } from './flame.ts';
import { scrubProfile, type Profile, type ProfileKind } from './model.ts';
import { encodePprof } from './pprof.ts';

/** Where the profile evidence goes, below the reports directory. */
export const PROFILE_DIR = 'resources';
export const PROFILE_DIFF_FILE = `${PROFILE_DIR}/profile-diff.json`;
export const PROFILE_DIFF_SCHEMA = 'vgate.profile-diff/1';

/** What one side's profiling round gave. */
export interface SideCapture {
  cpu?: Profile;
  alloc?: Profile;
  /** Test calls the round made (the per-call divisor). */
  calls: number;
}

export interface ProfileInput {
  settings: ProfileSettings;
  base?: SideCapture;
  head?: SideCapture;
  /** Notes gathered while capturing (a profile that failed to capture is a note, never an error). */
  notes: string[];
  /** Values to mask in every name (secrets of the app's environment). */
  secrets: readonly string[];
  /** Entries in the whole diff file: at most this many (a hand-sized limit for a pathological profile). */
  maxEntries?: number;
}

export interface OutFile {
  /** Relative to the reports directory, `/`-separated. */
  path: string;
  content: Buffer | string;
}

export interface ProfileOutput {
  facts: ProfileFacts;
  diffs: { cpu?: KindDiff; alloc?: KindDiff };
  files: OutFile[];
}

const KINDS: ProfileKind[] = ['cpu', 'alloc'];

/** Limits that apply to what was captured, said once in the facts so a reader of the numbers sees them. */
function limitsOf(settings: ProfileSettings): string[] {
  const common =
    'profiles sample: a function that ran for a few milliseconds may be missing, and a small difference between the sides is noise';
  switch (settings.runtime) {
    case 'jvm':
      return [
        common,
        'JIT warm-up and inlining move cost between functions: an inlined function is charged to its caller',
      ];
    case 'node':
      return [common, 'only the main thread is profiled for allocation; V8 inlines small functions into their callers'];
    case 'go':
      return [common, 'the allocs profile reflects the heap as of the last completed garbage collection'];
    case 'python':
      return [
        common,
        'native code (C extensions) is shown as the Python call that entered it; allocation is not profiled',
      ];
  }
}

/** The whole report of one profiling run. */
export function buildProfileReport(input: ProfileInput): ProfileOutput {
  const { settings } = input;
  const notes = [...input.notes];
  const files: OutFile[] = [];
  const diffs: ProfileOutput['diffs'] = {};
  const wanted = KINDS.filter((k) => settings[k]);
  const calls = { base: input.base?.calls ?? 0, head: input.head?.calls ?? 0 };
  let compared = 0;
  const kinds: Partial<Record<ProfileKind, ProfileFacts['cpu']>> = {};
  const clean = (profile: Profile | undefined): Profile | undefined =>
    profile ? scrubProfile(profile, input.secrets) : undefined;
  for (const kind of wanted) {
    const base = clean(input.base?.[kind]);
    const head = clean(input.head?.[kind]);
    if (!base || !head) {
      if (input.base && input.head)
        notes.push(
          `no ${kind === 'cpu' ? 'CPU' : 'allocation'} profile of the ${!base ? 'base' : 'change'}: that kind is not compared`,
        );
      continue;
    }
    if (base.samples.length === 0 || head.samples.length === 0) {
      notes.push(
        `the ${kind === 'cpu' ? 'CPU' : 'allocation'} profile of the ${base.samples.length === 0 ? 'base' : 'change'} holds no samples: that kind is not compared`,
      );
      continue;
    }
    if (calls.base <= 0 || calls.head <= 0)
      notes.push(
        'a profiling round made no test call through vgate’s client: the profiles are compared as they are, not per call',
      );
    const diff = diffProfiles(base, head, calls);
    diffs[kind] = diff;
    compared++;
    kinds[kind] = {
      unit: diff.unit,
      baseTotal: diff.baseTotal,
      headTotal: diff.headTotal,
      perCall: diff.perCall,
      normalised: diff.normalised,
      top: topIncreases(diff, FACT_ENTRIES),
    };
    for (const side of ['base', 'head'] as const)
      files.push({
        path: `${PROFILE_DIR}/profile-${side}-${kind}.pb.gz`,
        content: encodePprof(side === 'base' ? base : head),
      });
    files.push({
      path: `${PROFILE_DIR}/flame-${kind}.html`,
      content: flameGraph({
        kind,
        title: `${kind === 'cpu' ? 'CPU' : 'Allocation'} profile: the change against the base`,
        base,
        head,
        calls,
      }),
    });
  }
  if (compared > 0) {
    const maxEntries = input.maxEntries ?? 5000;
    const section = (diff: KindDiff) => ({
      unit: diff.unit,
      baseTotal: diff.baseTotal,
      headTotal: diff.headTotal,
      calls: diff.calls,
      normalised: diff.normalised,
      perCall: diff.perCall,
      topIncreases: topIncreases(diff),
      topTotals: topTotals(diff),
      topDecreases: topDecreases(diff),
      entries: diff.entries.slice(0, maxEntries),
      ...(diff.entries.length > maxEntries ? { entriesCut: diff.entries.length - maxEntries } : {}),
    });
    files.push({
      path: PROFILE_DIFF_FILE,
      content: `${JSON.stringify(
        {
          schema: PROFILE_DIFF_SCHEMA,
          runtime: settings.runtime,
          explains: 'per call of the workload; sharePct is the change as a percentage of the base’s cost of one call',
          ...(diffs.cpu ? { cpu: section(diffs.cpu) } : {}),
          ...(diffs.alloc ? { alloc: section(diffs.alloc) } : {}),
        },
        null,
        2,
      )}\n`,
    });
  }
  if (compared > 0) notes.push(...limitsOf(settings));
  const status: ProfileFacts['status'] =
    compared === 0
      ? 'not-captured'
      : compared < wanted.length || notes.some((n) => /did not|no .* profile|wrote no/.test(n))
        ? 'partial'
        : 'compared';
  return {
    facts: {
      runtime: settings.runtime,
      status,
      calls,
      ...(kinds.cpu ? { cpu: kinds.cpu } : {}),
      ...(kinds.alloc ? { alloc: kinds.alloc } : {}),
      notes,
      files: files.map((f) => f.path),
    },
    diffs,
    files,
  };
}

/** Findings of these signals are explained by this kind of profile. */
const EXPLAINED_BY: Partial<Record<ResourceFinding['signal'], ProfileKind>> = {
  latency: 'cpu',
  cpu: 'cpu',
  memory: 'alloc',
};

/**
 * The findings, with `explainedBy` on every regression or ceiling of latency or CPU (the CPU diff) and of memory's peak
 * (the allocation diff): the top 3 significant functions of the matching kind, one line each. A leak is not explained
 * (an allocation profile shows what allocates, not what is kept), and a finding the diff has nothing to say about is left
 * as it is. Verdicts, severities and details are never touched.
 */
export function explainFindings(
  findings: ResourceFinding[],
  diffs: ProfileOutput['diffs'],
  runtime: string,
): ResourceFinding[] {
  return findings.map((f) => {
    const kind = EXPLAINED_BY[f.signal];
    if (!kind || (f.kind !== 'regression' && f.kind !== 'ceiling')) return f;
    const diff = diffs[kind];
    const lines = diff ? explanation(diff, runtime, 3) : [];
    return lines.length > 0 ? { ...f, explainedBy: lines } : f;
  });
}
