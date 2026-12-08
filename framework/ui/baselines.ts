/**
 * Visual baselines no test compares any more. A committed baseline is an expectation only while a test compares the
 * page with it: a test that stops taking one of its screenshots (a viewport dropped from its loop, a screenshot
 * renamed) leaves the old image in the tree, unchanged, so the guard sees nothing; the coverage step names it instead.
 * The fixtures (fixtures.ts) record the baselines each test compared in <reports>/ui/<run>-w<n>.jsonl.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { BROWSERS } from './config.ts';

/**
 * The committed baselines of one platform, every browser's: `<tests>/__screenshots__/<platform>/<browser>/**\/*.png`
 * (playwright.config.ts; a baseline of a browser the service no longer declares is still listed, so it is named as
 * uncompared instead of staying behind unseen).
 */
export function committedBaselines(serviceDir: string, platform: string = process.platform): string[] {
  const root = join(serviceDir, 'tests', '__screenshots__', platform);
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.png')) out.push(path);
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

/**
 * A baseline in the layout from before browsers were declared: `<platform>/<spec>/<name>.png`, no browser directory.
 * No test compares it any more (every browser has its own directory now), and nothing else says why: the coverage
 * step names it with the one-time move that fixes it.
 */
export function legacyBaseline(serviceDir: string, path: string, platform: string = process.platform): boolean {
  const first = relative(join(serviceDir, 'tests', '__screenshots__', platform), path).split(sep)[0];
  return !(BROWSERS as readonly string[]).includes(first);
}

/**
 * Where the old layout kept a baseline the per-browser layout expects at `path`
 * (`.../__screenshots__/<platform>/<browser>/<rest>` -> `.../__screenshots__/<platform>/<rest>`); undefined for a
 * path that is not in the per-browser layout.
 */
export function legacyPathOf(path: string): string | undefined {
  const parts = path.split(sep);
  const at = parts.lastIndexOf('__screenshots__');
  if (at === -1 || parts.length < at + 4 || !(BROWSERS as readonly string[]).includes(parts[at + 2])) return undefined;
  return [...parts.slice(0, at + 2), ...parts.slice(at + 3)].join(sep);
}

/**
 * The one-time move of baselines made before browsers were declared (they were Chromium's) into the per-browser
 * layout, run inside `<service>/tests/__screenshots__`: everything under a platform that is not a browser directory
 * moves into `<platform>/chromium/`. A human reviews the move: the guard sees deletions and new images.
 */
export const LEGACY_MOVE_COMMAND = [
  'for platform in */; do',
  '  platform=${platform%/}; mkdir -p "$platform/chromium"',
  '  find "$platform" -mindepth 1 -maxdepth 1 ! -name chromium ! -name firefox ! -name webkit -exec mv {} "$platform/chromium/" \\;',
  'done',
].join('\n');

/** The baselines the last test run compared (its global setup removes the findings of earlier runs). */
export function comparedBaselines(reportsDir: string): string[] {
  const dir = join(reportsDir, 'ui');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) =>
      readFileSync(join(dir, name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => (JSON.parse(line) as { screenshots?: string[] }).screenshots ?? []),
    );
}

/** The committed baselines no compared path names (paths are compared after resolving links: /var vs /private/var). */
export function uncomparedBaselines(committed: readonly string[], compared: readonly string[]): string[] {
  const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);
  const seen = new Set(compared.map(real));
  return committed.filter((path) => !seen.has(real(path)));
}
