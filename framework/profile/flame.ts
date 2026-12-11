/**
 * A differential flame graph (https://www.brendangregg.com/blog/2014-11-09/differential-flame-graphs.html) as one
 * self-contained HTML file: inline SVG, inline CSS, no script and no external resource, so it opens from a download
 * and cannot run anything. Width is what the head spends per call; colour is the change against the base: red where
 * the head spends more, blue where it spends less, white where nothing changed. Hover (a native tooltip) shows the
 * function and its numbers. The root is at the bottom, the leaf frames on top.
 */
import { functionKey, type Profile, type ProfileKind } from './model.ts';

const WIDTH = 1200;
const ROW = 17;
/** A frame narrower than this share of the root is folded away (it would not be legible, and the file would be huge). */
const MIN_WIDTH_PCT = 0.15;
const MAX_DEPTH = 120;

interface Node {
  fn: string;
  file?: string;
  base: number;
  head: number;
  children: Map<string, Node>;
}

const node = (fn: string, file?: string): Node => ({
  fn,
  ...(file !== undefined ? { file } : {}),
  base: 0,
  head: 0,
  children: new Map(),
});

function insert(root: Node, profile: Profile, side: 'base' | 'head', divisor: number): void {
  for (const sample of profile.samples) {
    const value = sample.value / divisor;
    let at = root;
    at[side] += value;
    for (let i = sample.stack.length - 1; i >= 0; i--) {
      const frame = sample.stack[i];
      const key = functionKey(frame);
      let child = at.children.get(key);
      if (!child) {
        child = node(frame.fn, frame.file);
        at.children.set(key, child);
      }
      child[side] += value;
      at = child;
    }
  }
}

const escape = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** White at no change, towards red for more and blue for less; `scale` is the change that is fully saturated. */
function colour(change: number, scale: number): string {
  if (change === 0 || scale <= 0) return 'rgb(245,245,245)';
  const strength = Math.min(1, Math.abs(change) / scale);
  const fade = Math.round(235 - 190 * Math.max(0.12, strength));
  return change > 0 ? `rgb(235,${fade},${fade})` : `rgb(${fade},${fade + 8},235)`;
}

const number = (value: number): string => (Math.abs(value) >= 100 ? value.toFixed(0) : value.toFixed(2));

export interface FlameInput {
  kind: ProfileKind;
  title: string;
  base: Profile;
  head: Profile;
  /** Test calls of each side's profiling round (the per-call divisor); 0 or less: raw values. */
  calls: { base: number; head: number };
}

/** The HTML text of the differential flame graph. Names are escaped; nothing in it is executable. */
export function flameGraph(input: FlameInput): string {
  const normalised = input.calls.base > 0 && input.calls.head > 0;
  const root = node('all');
  insert(root, input.base, 'base', normalised ? input.calls.base : 1);
  insert(root, input.head, 'head', normalised ? input.calls.head : 1);
  const unit = input.kind === 'cpu' ? 'samples' : 'bytes';
  const per = normalised ? ' per call' : '';
  const scale = Math.max(root.base, root.head) * 0.1;
  const rects: string[] = [];
  let depth = 0;
  const place = (n: Node, x: number, level: number): void => {
    if (level > MAX_DEPTH) return;
    depth = Math.max(depth, level);
    const width = root.head > 0 ? (n.head / root.head) * WIDTH : 0;
    if (width < (WIDTH * MIN_WIDTH_PCT) / 100) return;
    const change = n.head - n.base;
    const label = `${n.fn}${n.file ? ` (${n.file})` : ''}: ${number(n.head)} ${unit}${per} now, ${number(n.base)} before (${change >= 0 ? '+' : ''}${number(change)})`;
    rects.push(
      `<g data-level="${level}"><title>${escape(label)}</title><rect x="${x.toFixed(2)}" y="@Y${level}@" width="${width.toFixed(2)}" height="${ROW - 1}" fill="${colour(change, scale)}" stroke="rgb(190,190,190)" stroke-width="0.5"/>` +
        (width > 40
          ? `<text x="${(x + 3).toFixed(2)}" y="@T${level}@" clip-path="inset(0 0 0 0)">${escape(n.fn.slice(0, Math.floor(width / 6.5)))}</text>`
          : '') +
        '</g>',
    );
    let at = x;
    for (const child of [...n.children.values()].sort((a, b) => (a.fn < b.fn ? -1 : a.fn > b.fn ? 1 : 0))) {
      place(child, at, level + 1);
      at += root.head > 0 ? (child.head / root.head) * WIDTH : 0;
    }
  };
  place(root, 0, 0);
  const height = (depth + 1) * ROW;
  const body = rects
    .join('\n')
    .replace(/@Y(\d+)@/g, (_, l: string) => String(height - (Number(l) + 1) * ROW))
    .replace(/@T(\d+)@/g, (_, l: string) => String(height - (Number(l) + 1) * ROW + 12));
  const total = `${number(root.base)} ${unit}${per} before, ${number(root.head)} now`;
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${escape(input.title)}</title>`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<style>body{font:13px system-ui,sans-serif;margin:16px;color:#222;background:#fff}h1{font-size:16px;margin:0 0 4px}',
    'p{margin:2px 0 10px;color:#555}svg{max-width:100%;height:auto;border:1px solid #ddd}text{font:11px monospace;fill:#111;pointer-events:none}',
    '.key span{display:inline-block;padding:1px 8px;margin-right:6px;border:1px solid #bbb}</style>',
    '</head><body>',
    `<h1>${escape(input.title)}</h1>`,
    `<p>${escape(total)}. Width: what the change spends${escape(per)}. Colour: change against the base.</p>`,
    '<p class="key"><span style="background:rgb(235,45,45)">spends more</span><span style="background:rgb(245,245,245)">same</span><span style="background:rgb(45,53,235)">spends less</span></p>',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" width="${WIDTH}" height="${height}" role="img" aria-label="${escape(input.title)}">`,
    body,
    '</svg>',
    '</body></html>',
    '',
  ].join('\n');
}
