/**
 * How the dashboard shows a run's file. The server decides what it serves inline (servedAs in
 * packages/schema/bundle.ts); the dashboard follows the same rule and is stricter still: only images and video are
 * rendered as media, text/plain and JSON may be fetched and shown as text, and every other type (HTML reports, SVG,
 * XML, PDF, archives) is a download link only.
 */
import { servedAs } from '@vgate/schema';
import type { RunFile } from '../api/types.ts';

export type Display = 'image' | 'video' | 'text' | 'download';

export function displayOf(mediaType: string): Display {
  const served = servedAs(mediaType);
  if (!served.inline) return 'download';
  const base = served.contentType.split(';')[0] ?? '';
  if (base.startsWith('image/')) return 'image';
  if (base.startsWith('video/')) return 'video';
  if (base === 'text/plain' || base === 'application/json') return 'text';
  return 'download';
}

/** Text files larger than this are offered as downloads only. */
export const MAX_TEXT_PREVIEW = 512 * 1024;

export interface Gallery {
  images: RunFile[];
  videos: RunFile[];
  others: RunFile[];
}

/** The run's artifacts by how they are shown; documents are rendered elsewhere (the Summary and Documents tabs). */
export function gallery(files: RunFile[]): Gallery {
  const out: Gallery = { images: [], videos: [], others: [] };
  for (const file of files) {
    if (file.role !== 'artifact') continue;
    const display = displayOf(file.mediaType);
    if (display === 'image') out.images.push(file);
    else if (display === 'video') out.videos.push(file);
    else out.others.push(file);
  }
  return out;
}

export function fileName(path: string): string {
  return path.split('/').pop() ?? path;
}

/**
 * What to call an artifact: its test when the bundle names one; else, for Playwright's generic names
 * (`test-failed-1.png`, `video.webm`, `trace.zip`), the test's output folder, which Playwright names after the test.
 */
export function artifactLabel(file: { path: string; test?: string }): string {
  if (file.test) return file.test;
  const parts = file.path.split('/');
  const name = parts.at(-1) ?? file.path;
  const folder = parts.at(-2);
  if (folder && /^(test-(failed|finished)-\d+\.\w+|video\.\w+|trace\.zip)$/.test(name)) return `${folder}/${name}`;
  return name;
}

/** The mobile platforms a screenshot label may name (framework/mobile/types.ts MOBILE_PLATFORMS). */
const LABEL_PLATFORMS = ['android', 'ios'];
const LABEL_DEVICE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * The device a mobile screenshot was taken on: its artifact test label ends with `[<platform> <device>]`
 * (docs/mobile.md, Evidence), e.g. `checkout [android pixel-34]`. Any other label is not a device label.
 */
export function deviceOfLabel(
  test: string | undefined,
): { flow: string; platform: string; device: string } | undefined {
  if (!test || test.length > 400) return undefined;
  const match = /^(.*?)\s*\[([a-z]+) ([a-z0-9-]+)\]$/.exec(test);
  const [, flow, platform, device] = match ?? [];
  if (flow === undefined || !platform || !device) return undefined;
  if (!LABEL_PLATFORMS.includes(platform) || !LABEL_DEVICE.test(device)) return undefined;
  return { flow, platform, device };
}

export interface ShotGroup {
  /** `<platform> <device>`, or null for the screenshots that name no device. */
  key: string | null;
  platform?: string;
  device?: string;
  files: RunFile[];
}

/**
 * The run's screenshots grouped by device, android before ios, then by device name; the screenshots that name no
 * device come last (and are the only group when no label names one). Files keep their order within a group.
 */
export function groupShots(images: RunFile[]): ShotGroup[] {
  const byDevice = new Map<string, ShotGroup>();
  const plain: RunFile[] = [];
  for (const file of images) {
    const of = deviceOfLabel(file.test);
    if (!of) {
      plain.push(file);
      continue;
    }
    const key = `${of.platform} ${of.device}`;
    const group = byDevice.get(key) ?? { key, platform: of.platform, device: of.device, files: [] };
    group.files.push(file);
    byDevice.set(key, group);
  }
  const groups = [...byDevice.values()].sort(
    (a, b) =>
      LABEL_PLATFORMS.indexOf(a.platform ?? '') - LABEL_PLATFORMS.indexOf(b.platform ?? '') ||
      (a.device ?? '').localeCompare(b.device ?? ''),
  );
  if (plain.length > 0) groups.push({ key: null, files: plain });
  return groups;
}
