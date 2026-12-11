/**
 * V8's profile formats, as Node writes them:
 *
 *   `.cpuprofile`   `--cpu-prof` (and the inspector's `Profiler.stop`): a tree of call frames with the samples taken
 *   `.heapprofile`  `--heap-prof` (and `HeapProfiler.stopSampling`): a tree of allocation sites with the bytes sampled
 *
 * Both are the Chrome DevTools Protocol's `Profiler.Profile` and `HeapProfiler.SamplingHeapProfile`
 * (https://chromedevtools.github.io/devtools-protocol/tot/Profiler/#type-Profile and
 * https://chromedevtools.github.io/devtools-protocol/tot/HeapProfiler/#type-SamplingHeapProfile), JSON files. Node's
 * own documentation: https://nodejs.org/api/cli.html#--cpu-prof and #--heap-prof.
 *
 * Kept: function names, urls (as file paths) and line numbers. Everything else is dropped. Line numbers in V8 are 0-based:
 * they are shown as editors show them (1-based).
 */
import type { Frame, Profile, Sample } from './model.ts';
import { mergeProfiles } from './model.ts';

interface CallFrame {
  functionName?: unknown;
  url?: unknown;
  lineNumber?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `file:///app/x.js?v=1` -> `/app/x.js`; `node:fs` stays. */
export function fileOf(url: string): string | undefined {
  if (url === '') return undefined;
  const noQuery = url.split(/[?#]/)[0];
  return noQuery.startsWith('file://') ? decodeUri(noQuery.slice('file://'.length)) : noQuery;
}

function decodeUri(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The frame of a V8 call frame; undefined for the root, which is no function. */
function frameOf(raw: unknown): Frame | undefined {
  if (!isRecord(raw)) return undefined;
  const callFrame = raw as CallFrame;
  const name = typeof callFrame.functionName === 'string' ? callFrame.functionName : '';
  if (name === '(root)') return undefined;
  const file = typeof callFrame.url === 'string' ? fileOf(callFrame.url) : undefined;
  const line =
    typeof callFrame.lineNumber === 'number' && callFrame.lineNumber >= 0 ? callFrame.lineNumber + 1 : undefined;
  return { fn: name === '' ? '(anonymous)' : name, ...(file ? { file } : {}), ...(line ? { line } : {}) };
}

const MAX_NODES = 2_000_000;

/** Walks a tree of `{callFrame, children}` nodes; calls `leaf` with each node and its stack (leaf first). */
function walk(
  root: unknown,
  children: (node: Record<string, unknown>) => unknown[],
  visit: (node: Record<string, unknown>, stack: Frame[]) => void,
): void {
  let seen = 0;
  const stackOf: Frame[] = [];
  const go = (node: unknown, depth: number) => {
    if (!isRecord(node) || depth > 4096 || ++seen > MAX_NODES) return;
    const frame = frameOf(node.callFrame);
    if (frame) stackOf.push(frame);
    visit(node, [...stackOf].reverse());
    for (const child of children(node)) go(child, depth + 1);
    if (frame) stackOf.pop();
  };
  go(root, 0);
}

/**
 * The CPU profile of a `.cpuprofile`. Samples come from the `samples` array (one node id per sample), else from the
 * nodes' `hitCount`. `(idle)` samples are the process waiting, not working: left out.
 */
export function parseCpuProfile(text: string): Profile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('the .cpuprofile is not JSON');
  }
  if (!isRecord(raw) || !Array.isArray(raw.nodes)) throw new Error('the .cpuprofile has no `nodes`');
  const nodes = new Map<number, Record<string, unknown>>();
  for (const node of raw.nodes) if (isRecord(node) && typeof node.id === 'number') nodes.set(node.id, node);
  const parent = new Map<number, number>();
  for (const node of nodes.values())
    if (Array.isArray(node.children))
      for (const child of node.children) if (typeof child === 'number') parent.set(child, node.id as number);
  const hits = new Map<number, number>();
  if (Array.isArray(raw.samples))
    for (const id of raw.samples)
      if (typeof id === 'number') hits.set(id, (hits.get(id) ?? 0) + 1);
      else
        for (const node of nodes.values())
          if (typeof node.hitCount === 'number' && node.hitCount > 0) hits.set(node.id as number, node.hitCount);
  const samples: Sample[] = [];
  for (const [id, count] of hits) {
    const stack: Frame[] = [];
    let at: number | undefined = id;
    for (let guard = 0; at !== undefined && guard < 4096; guard++) {
      const frame = frameOf(nodes.get(at)?.callFrame);
      if (frame) stack.push(frame);
      at = parent.get(at);
    }
    if (stack.length === 0 || stack[0].fn === '(idle)') continue;
    samples.push({ stack, value: count });
  }
  return mergeProfiles('cpu', [{ kind: 'cpu', unit: 'samples', samples }]);
}

/** The allocation profile of a `.heapprofile`: each site's `selfSize` in bytes. */
export function parseHeapProfile(text: string): Profile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('the .heapprofile is not JSON');
  }
  const head = isRecord(raw) ? (isRecord(raw.profile) ? raw.profile.head : raw.head) : undefined;
  if (!isRecord(head)) throw new Error('the .heapprofile has no `head`');
  const samples: Sample[] = [];
  walk(
    head,
    (node) => (Array.isArray(node.children) ? node.children : []),
    (node, stack) => {
      const size = node.selfSize;
      if (typeof size === 'number' && size > 0 && stack.length > 0) samples.push({ stack, value: size });
    },
  );
  return mergeProfiles('alloc', [{ kind: 'alloc', unit: 'bytes', samples }]);
}
