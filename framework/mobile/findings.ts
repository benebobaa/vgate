/**
 * What a flow leaves behind besides its result: crashes and ANRs (collected by the device driver) and the
 * accessibility problems of the screen the flow ended on, read from Maestro's view hierarchy (docs/mobile.md).
 */
import { oneLine } from './driver.ts';
import type { A11yRule, MobileFinding, MobilePlatform } from './types.ts';

export interface FindingContext {
  platform: MobilePlatform;
  device: string;
  flow: string;
}

export function crashFindings(ctx: FindingContext, report: { crashes: string[]; anrs: string[] }): MobileFinding[] {
  return [
    ...report.crashes.map((message): MobileFinding => ({ ...ctx, kind: 'crash', message: oneLine(message) })),
    ...report.anrs.map((message): MobileFinding => ({ ...ctx, kind: 'anr', message: oneLine(message) })),
  ];
}

export interface HierarchyNode {
  attributes?: Record<string, unknown>;
  children?: HierarchyNode[];
}

/** The hierarchy JSON in `maestro hierarchy`'s output, which may carry banner lines around it. */
export function parseHierarchy(output: string): HierarchyNode | undefined {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(output.slice(start, end + 1)) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** `[x1,y1][x2,y2]` -> the rectangle. */
export function parseBounds(value: unknown): [number, number, number, number] | undefined {
  const hit = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(typeof value === 'string' ? value.trim() : '');
  return hit ? [Number(hit[1]), Number(hit[2]), Number(hit[3]), Number(hit[4])] : undefined;
}

const attr = (node: HierarchyNode, key: string): string => {
  const value = node.attributes?.[key];
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value).trim()
    : '';
};

const TAPPABLE_CLASS = /Button|Switch|Toggle|CheckBox|RadioButton|Link|Stepper|Slider|Tab(?:Bar)?Button|Cell/i;

/**
 * Can a person tap it? Android marks `clickable` (and `checkable`); an iOS hierarchy has no such flag, so its element
 * type (a button, switch, link) says it.
 */
export function isTappable(node: HierarchyNode): boolean {
  if (attr(node, 'enabled') === 'false') return false;
  if (attr(node, 'clickable') === 'true' || attr(node, 'checkable') === 'true') return true;
  return TAPPABLE_CLASS.test(`${attr(node, 'class')} ${attr(node, 'elementType')}`);
}

const ownLabel = (node: HierarchyNode): string =>
  attr(node, 'text') || attr(node, 'accessibilityText') || attr(node, 'title') || attr(node, 'content-desc');

/** Any label in the subtree: a tappable container is announced by the labels of what it holds. */
function hasLabel(node: HierarchyNode): boolean {
  return ownLabel(node) !== '' || (node.children ?? []).some(hasLabel);
}

export interface A11yOptions {
  rules: Record<A11yRule, boolean>;
  /** The smallest touch target, in the unit of the hierarchy's bounds (px on Android, points on iOS). */
  minSize: number;
  /** Bounds units per dp/pt: density / 160 on Android, 1 on iOS. */
  perUnit: number;
  /** `dp` or `pt`, for the message. */
  unit: 'dp' | 'pt';
}

/** The most findings one rule reports per screen: a list of 200 unlabeled rows is one problem, not 200 lines. */
export const MAX_PER_RULE = 50;

export function a11yFindings(
  ctx: FindingContext,
  root: HierarchyNode,
  options: A11yOptions,
): { findings: MobileFinding[]; capped: boolean } {
  const findings: MobileFinding[] = [];
  const seen = new Set<string>();
  const counts: Record<A11yRule, number> = { labels: 0, touchTargets: 0 };
  let capped = false;
  const add = (rule: A11yRule, node: HierarchyNode, bounds: [number, number, number, number], message: string) => {
    const key = `${rule}:${attr(node, 'resource-id')}:${bounds.join(',')}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (counts[rule] >= MAX_PER_RULE) {
      capped = true;
      return;
    }
    counts[rule]++;
    const element: NonNullable<MobileFinding['element']> = { bounds };
    const id = attr(node, 'resource-id');
    const text = ownLabel(node);
    const className = attr(node, 'class') || attr(node, 'elementType');
    if (id) element.id = id;
    if (text) element.text = oneLine(text, 120);
    if (className) element.className = className;
    findings.push({ ...ctx, kind: 'a11y', rule, message: oneLine(message), element });
  };
  const walk = (node: HierarchyNode) => {
    const bounds = parseBounds(attr(node, 'bounds'));
    if (bounds && isTappable(node)) {
      const [x1, y1, x2, y2] = bounds;
      const width = x2 - x1;
      const height = y2 - y1;
      // An element with no area is not on screen: nobody can tap it.
      if (width > 0 && height > 0) {
        const name = attr(node, 'resource-id') || attr(node, 'class') || attr(node, 'elementType') || 'element';
        if (options.rules.labels && !hasLabel(node))
          add('labels', node, bounds, `${name} can be tapped but has no text or accessibility label`);
        if (options.rules.touchTargets && (width < options.minSize || height < options.minSize)) {
          const dim = (px: number) => Math.round(px / options.perUnit);
          const min = Math.round(options.minSize / options.perUnit);
          add(
            'touchTargets',
            node,
            bounds,
            `${name} is ${dim(width)}x${dim(height)} ${options.unit}, below the ${min} ${options.unit} touch target`,
          );
        }
      }
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return { findings, capped };
}
