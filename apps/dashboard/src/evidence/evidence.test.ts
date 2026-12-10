import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { RunFile } from '../api/types.ts';
import {
  elementText,
  mobileDeviceGroups,
  mobileFindings,
  mobileOf,
  mobileTone,
  orderedDocuments,
  documentKind,
  strings,
  survivors,
  type GateVerdict,
  type MobileFactsDoc,
} from './documents.ts';
import { artifactLabel, deviceOfLabel, displayOf, gallery, groupShots } from './files.ts';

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

const shot = (path: string, test?: string): RunFile => ({
  path,
  mediaType: 'image/png',
  role: 'artifact',
  kind: 'screenshot',
  sha256: path.padEnd(64, 'a').slice(0, 64),
  size: 1,
  ...(test ? { test } : {}),
});

describe('deviceOfLabel', () => {
  it('reads the device a mobile screenshot label ends with', () => {
    expect(deviceOfLabel('checkout [android pixel-34]')).toEqual({
      flow: 'checkout',
      platform: 'android',
      device: 'pixel-34',
    });
    expect(deviceOfLabel('login: wrong password [ios iphone-15]')).toEqual({
      flow: 'login: wrong password',
      platform: 'ios',
      device: 'iphone-15',
    });
  });
  it('ignores every other label, and platforms or devices the contract does not allow', () => {
    for (const label of [
      undefined,
      '',
      '[SF-101] home shows the menu',
      'checkout [android]',
      'checkout [windows pixel-34]',
      'checkout [android Pixel 34]',
      'checkout [android pixel-34] and more',
      'checkout [android -pixel]',
      `${'x'.repeat(500)} [android pixel-34]`,
    ])
      expect(deviceOfLabel(label), String(label)).toBeUndefined();
  });
});

describe('groupShots', () => {
  it('groups by device, android before ios, with the unlabelled ones last', () => {
    const groups = groupShots([
      shot('a.png', 'cart [ios iphone-15]'),
      shot('b.png', 'home'),
      shot('c.png', 'cart [android pixel-34]'),
      shot('d.png', 'login [android pixel-34]'),
      shot('e.png', 'cart [android a-small]'),
    ]);
    expect(groups.map((g) => g.key)).toEqual(['android a-small', 'android pixel-34', 'ios iphone-15', null]);
    expect(groups[1]?.files.map((f) => f.path)).toEqual(['c.png', 'd.png']);
    expect(groups[3]?.files.map((f) => f.path)).toEqual(['b.png']);
  });
  it('is one ungrouped list when no label names a device', () => {
    const groups = groupShots([shot('a.png', '[SF-101] home'), shot('b.png')]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.key).toBeNull();
  });
});

const facts: MobileFactsDoc = {
  devices: [
    { platform: 'android', name: 'pixel-34', model: 'sdk_gphone64_x86_64', os: '14', ran: true },
    { platform: 'ios', name: 'iphone-15', model: '', os: '', ran: false, reason: 'iOS simulators need macOS' },
  ],
  flows: [
    { platform: 'android', device: 'pixel-34', flow: 'login', result: 'pass', screenshots: 2 },
    { platform: 'android', device: 'pixel-34', flow: 'checkout', result: 'fail', screenshots: 1 },
    { platform: 'android', device: 'tablet', flow: 'login', result: 'pass', screenshots: 1 },
  ],
  crashes: 1,
  anrs: 0,
  a11y: 1,
  findings: [{ kind: 'crash', flow: 'checkout', device: 'pixel-34', platform: 'android', message: 'boom' }],
};

describe('the verdict mobile facts', () => {
  it('groups flows under their device, then devices only a flow names', () => {
    const groups = mobileDeviceGroups(facts);
    expect(groups.map((g) => g.key)).toEqual(['android pixel-34', 'ios iphone-15', 'android tablet']);
    expect(groups[0]?.flows.map((f) => f.flow)).toEqual(['login', 'checkout']);
    expect(groups[1]?.flows).toEqual([]);
    expect(groups[2]?.device).toBeUndefined();
  });
  it('is marked as the verdict judged it: a11y and failed flows fail; a tolerated crash or a device that did not run needs attention', () => {
    const quiet = { flows: [], crashes: 0, anrs: 0, a11y: 0 };
    expect(mobileTone(facts, 'fail')).toBe('failed');
    expect(mobileTone({ ...facts, ...quiet, anrs: 1 }, 'fail')).toBe('failed');

    // Accessibility findings of enabled rules always fail the verdict.
    expect(mobileTone({ ...facts, ...quiet, a11y: 1 }, 'fail')).toBe('failed');
    // A device that failed to boot or install fails the verdict; one skipped (unsupported/unselected) is attention.
    expect(mobileTone({ ...facts, ...quiet }, 'fail')).toBe('failed');
    const skipped = {
      ...facts,
      ...quiet,
      devices: (facts.devices ?? []).map((d) => (d.ran ? d : { ...d, skipped: true })),
    };
    expect(mobileTone(skipped, 'pass')).toBe('attention');
    // failOn: [] (the verdict passed): the crash is recorded, not a failure.
    expect(mobileTone({ ...skipped, crashes: 1 }, 'pass')).toBe('attention');
    expect(mobileTone({ devices: [{ ran: true }], flows: [{ result: 'pass' }], crashes: 0, anrs: 0, a11y: 0 })).toBe(
      undefined,
    );
    // A real device that was not selected is opt-in: it does not need attention. One that was selected and did not run does.
    const real = { flows: [{ result: 'pass' as const }], crashes: 0, anrs: 0, a11y: 0 };
    expect(
      mobileTone({
        ...real,
        devices: [{ ran: true }, { ran: false, skipped: true, hardware: true, reason: 'hardware not selected' }],
      }),
    ).toBe(undefined);
    expect(mobileTone({ ...real, devices: [{ ran: true }, { ran: false, hardware: true }] }, 'fail')).toBe('failed');
  });
  it('never trusts shapes: junk entries are dropped, a non-object is not rendered', () => {
    expect(mobileOf({ schema: 'vgate.verdict/1', mobile: 'x' } as unknown as GateVerdict)).toBeUndefined();
    expect(mobileOf({ schema: 'vgate.verdict/1', mobile: facts })).toBe(facts);
    const junk = { devices: ['x', null, { name: 'a' }], flows: 7, findings: [1, { kind: 'anr' }] } as never;
    expect(mobileDeviceGroups(junk).map((g) => g.key)).toEqual(['? a']);
    expect(mobileFindings(junk)).toEqual([{ kind: 'anr' }]);
  });
  it('shows at most the first 20 findings', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ kind: 'a11y', message: String(i) }));
    expect(mobileFindings({ findings: many })).toHaveLength(20);
  });
  it('writes an element as plain text: id, text, class, bounds', () => {
    expect(elementText({ id: 'pay', text: 'Bayar', className: 'android.widget.Button', bounds: [0, 10, 40, 50] })).toBe(
      'id pay "Bayar" android.widget.Button [0, 10, 40, 50]',
    );
    expect(elementText({ className: 'View', bounds: [1, 2, 3] })).toBe('View');
    expect(elementText(undefined)).toBe('');
    expect(elementText('<img onerror=1>' as never)).toBe('');
  });
});

describe('the mirror of framework/mobile/types.ts', () => {
  const source = new URL('../../../../framework/mobile/types.ts', import.meta.url);
  // The dashboard image builds without the framework: the check runs wherever the repository is whole.
  it.skipIf(!existsSync(source))('uses the same platforms, finding kinds, rules and flow results', () => {
    const text = readFileSync(source, 'utf8');
    expect(text).toContain("MOBILE_PLATFORMS = ['android', 'ios']");
    expect(text).toContain("FINDING_KINDS = ['crash', 'anr', 'a11y']");
    expect(text).toContain("A11Y_RULES = ['labels', 'touchTargets']");
    expect(text).toContain("FlowResult = 'pass' | 'fail' | 'error'");
    for (const field of ['devices', 'flows', 'crashes', 'anrs', 'a11y', 'findings'])
      expect(text, field).toMatch(new RegExp(`\\b${field}\\b`));
  });
});
