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
