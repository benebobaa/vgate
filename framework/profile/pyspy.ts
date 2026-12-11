/**
 * py-spy's output formats (https://github.com/benfred/py-spy, `py-spy record --format ...`):
 *
 *   speedscope  the speedscope file format: `shared.frames[] {name, file, line}` and `profiles[]` of type `sampled`,
 *               each sample a list of frame indexes from the root to the leaf
 *               (https://github.com/jlfwong/speedscope/blob/main/src/lib/file-format-spec.ts)
 *   raw         Brendan Gregg's collapsed stacks, `frame;frame;frame count`, root first; a frame is
 *               `function (file.py:line)`
 *
 * py-spy puts more than functions in a profile: thread names (the speedscope profile `name`, a raw `thread (0x...)`
 * frame) and, with `--subprocesses`, the process's command line (a raw `process 12:"gunicorn ..."` frame). A command line
 * can hold a token: those are dropped here and never reach a Profile. Only function names, files and lines are kept.
 */
import type { Frame, Profile, Sample } from './model.ts';
import { mergeProfiles } from './model.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The CPU profile of a py-spy speedscope file. An `evented` profile (not what py-spy writes) is refused. */
export function parseSpeedscope(text: string): Profile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('the py-spy speedscope file is not JSON');
  }
  if (!isRecord(raw) || !isRecord(raw.shared) || !Array.isArray(raw.shared.frames) || !Array.isArray(raw.profiles))
    throw new Error('the file is not a speedscope profile (no shared.frames or profiles)');
  const frames: Frame[] = raw.shared.frames.map((f): Frame => {
    const frame = isRecord(f) ? f : {};
    const line = typeof frame.line === 'number' && frame.line > 0 ? frame.line : undefined;
    return {
      fn: typeof frame.name === 'string' && frame.name !== '' ? frame.name : '(unknown)',
      ...(typeof frame.file === 'string' && frame.file !== '' ? { file: frame.file } : {}),
      ...(line ? { line } : {}),
    };
  });
  const samples: Sample[] = [];
  for (const profile of raw.profiles) {
    if (!isRecord(profile)) continue;
    if (profile.type !== 'sampled') throw new Error(`a speedscope profile of type ${String(profile.type)} is not read`);
    if (!Array.isArray(profile.samples)) continue;
    const weights = Array.isArray(profile.weights) ? profile.weights : [];
    const positive = weights.filter((w): w is number => typeof w === 'number' && w > 0);
    // Every py-spy sample weighs the same: one sample is the smallest weight.
    const unit = positive.length > 0 ? Math.min(...positive) : 1;
    profile.samples.forEach((stack, i) => {
      if (!Array.isArray(stack)) return;
      const leafFirst = stack
        .map((index) => (typeof index === 'number' ? frames[index] : undefined))
        .filter((f): f is Frame => f !== undefined)
        .reverse();
      const w = typeof weights[i] === 'number' && weights[i] > 0 ? weights[i] : unit;
      if (leafFirst.length > 0) samples.push({ stack: leafFirst, value: Math.max(1, Math.round(w / unit)) });
    });
  }
  return mergeProfiles('cpu', [{ kind: 'cpu', unit: 'samples', samples }]);
}

/** `function (file.py:12)` as a frame; text that is not one is the function name alone. */
function rawFrame(text: string): Frame {
  const m = /^(.*) \((.*):(\d+)\)$/.exec(text);
  return m ? { fn: m[1], file: m[2], line: Number(m[3]) } : { fn: text };
}

/** The CPU profile of py-spy's `--format raw`. */
export function parseRaw(text: string): Profile {
  const samples: Sample[] = [];
  for (const line of text.split('\n')) {
    const m = /^(.*) (\d+)$/.exec(line.trim());
    if (!m) continue;
    const frames = m[1]
      .split(';')
      // py-spy's own pseudo frames: `process 12:"cmd args"` and `thread (0x7f...)` / `thread 1234 (idle)`.
      .filter((f) => !/^(process \d+:|thread \(|thread \d+ )/.test(f.trim()))
      .map((f) => rawFrame(f.trim()))
      .reverse();
    if (frames.length > 0) samples.push({ stack: frames, value: Number(m[2]) });
  }
  return mergeProfiles('cpu', [{ kind: 'cpu', unit: 'samples', samples }]);
}
