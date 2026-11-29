import { describe, expect, it } from 'vitest';
import type { RunFile } from '../api/types.ts';
import { documentKind, orderedDocuments, strings, survivors } from './documents.ts';
import { artifactLabel, displayOf, gallery } from './files.ts';

describe('documentKind', () => {
  it('detects each vgate document by its schema', () => {
    expect(documentKind({ schema: 'vgate.verdict/1' })).toBe('verdict');
    expect(documentKind({ schema: 'vgate.decision/1' })).toBe('decision');
    expect(documentKind({ schema: 'vgate.resources/1' })).toBe('resources');
    expect(documentKind({ schema: 'vgate.guard/1' })).toBe('guard');
    expect(documentKind({ schema: 'vgate.mutation/1' })).toBe('mutation');
  });
  it('shows anything else as data', () => {
    expect(documentKind({ schema: 'vgate.smoke/1' })).toBe('unknown');
    expect(documentKind([1, 2])).toBe('unknown');
    expect(documentKind(null)).toBe('unknown');
    expect(documentKind('vgate.verdict/1')).toBe('unknown');
  });
  it('orders a decision first, then verdicts, then the rest', () => {
    const order = orderedDocuments({
      'x.json': { schema: 'vgate.smoke/1' },
      'b/verdict.json': { schema: 'vgate.verdict/1' },
      'a/verdict.json': { schema: 'vgate.verdict/1' },
      'decision.json': { schema: 'vgate.decision/1' },
      'guard.json': { schema: 'vgate.guard/1' },
    }).map((d) => d.path);
    expect(order).toEqual(['decision.json', 'a/verdict.json', 'b/verdict.json', 'guard.json', 'x.json']);
  });
  it('never trusts list shapes', () => {
    expect(strings(['a', 1, null, 'b'])).toEqual(['a', 'b']);
    expect(strings('a')).toEqual([]);
    expect(
      survivors({
        schema: 'vgate.mutation/1',
        mutants: [{ status: 'survived' }, { status: 'killed' }, 'junk' as never],
      }),
    ).toHaveLength(1);
  });
});

describe('artifactLabel', () => {
  it('prefers the test, then a Playwright folder for generic names, else the file name', () => {
    expect(artifactLabel({ path: 'a/b/home.png', test: '[SF-1] home' })).toBe('[SF-1] home');
    expect(artifactLabel({ path: 'test-results/checkout-SF-204-chromium/test-failed-1.png' })).toBe(
      'checkout-SF-204-chromium/test-failed-1.png',
    );
    expect(artifactLabel({ path: 'test-results/x/cart.png' })).toBe('cart.png');
  });
});

describe('displayOf', () => {
  it('renders only images and video as media', () => {
    expect(displayOf('image/png')).toBe('image');
    expect(displayOf('image/webp')).toBe('image');
    expect(displayOf('video/mp4')).toBe('video');
  });
  it('shows plain text and JSON as text', () => {
    expect(displayOf('text/plain')).toBe('text');
    expect(displayOf('application/json; charset=utf-8')).toBe('text');
  });
  it('makes everything else a download, HTML and SVG included', () => {
    for (const type of [
      'text/html',
      'image/svg+xml',
      'application/xml',
      'application/pdf',
      'application/zip',
      'video/quicktime',
      'text/csv',
    ])
      expect(displayOf(type), type).toBe('download');
  });
  it("sorts a run's artifacts into the gallery, leaving documents out", () => {
    const f = (path: string, mediaType: string, role: RunFile['role'] = 'artifact'): RunFile => ({
      path,
      mediaType,
      role,
      sha256: 'a'.repeat(64),
      size: 1,
    });
    const g = gallery([
      f('a.png', 'image/png'),
      f('b.mp4', 'video/mp4'),
      f('r.html', 'text/html'),
      f('verdict.json', 'application/json', 'document'),
    ]);
    expect(g.images.map((x) => x.path)).toEqual(['a.png']);
    expect(g.videos.map((x) => x.path)).toEqual(['b.mp4']);
    expect(g.others.map((x) => x.path)).toEqual(['r.html']);
  });
});
