import { safeRelativePath, validateManifest } from '@vgate/schema';
import { describe, expect, it } from 'vitest';
import {
  ManifestError,
  artifactKindOf,
  buildManualManifest,
  isBuildDigest,
  mediaTypeOf,
  safePathFor,
  sha256Hex,
  type ManualFile,
} from './manifest.ts';

const file = (name: string, type = '', sha = 'a'.repeat(64), size = 10, test?: string): ManualFile => ({
  name,
  type,
  sha256: sha,
  size,
  test,
});

describe('sha256Hex', () => {
  it('matches the known test vectors', async () => {
    expect(await sha256Hex(new TextEncoder().encode(''))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('media types and kinds', () => {
  it('keeps a valid browser type and falls back to the extension', () => {
    expect(mediaTypeOf('a.png', 'image/png')).toBe('image/png');
    expect(mediaTypeOf('run.log', '')).toBe('text/plain');
    expect(mediaTypeOf('weird.bin', '')).toBe('application/octet-stream');
    expect(mediaTypeOf('x.webm', 'video/webm;codecs=vp9')).toBe('video/webm');
  });
  it('derives the artifact kind', () => {
    expect(artifactKindOf('home.png', 'image/png')).toBe('screenshot');
    expect(artifactKindOf('flow.mp4', 'video/mp4')).toBe('video');
    expect(artifactKindOf('trace-SF-204.zip', 'application/zip')).toBe('trace');
    expect(artifactKindOf('junit-results.xml', 'application/xml')).toBe('junit');
    expect(artifactKindOf('app.log', 'text/plain')).toBe('log');
    expect(artifactKindOf('report.html', 'text/html')).toBe('report');
    expect(artifactKindOf('data.csv', 'text/csv')).toBe('other');
  });
});

describe('safePathFor', () => {
  it('keeps names unique and safe', () => {
    const taken = new Set<string>();
    expect(safePathFor('Screen Shot.png', taken)).toBe('manual/Screen Shot.png');
    expect(safePathFor('Screen Shot.png', taken)).toBe('manual/Screen Shot-2.png');
    expect(safePathFor('../../etc/passwd', taken)).toBe('manual/-..-etc-passwd');
    expect(safePathFor('..', taken)).toBe('manual/file');
  });
  it('strips C1, bidirectional and line-separator characters, as the schema refuses them', () => {
    const taken = new Set<string>();
    expect(safePathFor('invoice\u202Egnp.exe', taken)).toBe('manual/invoice-gnp.exe');
    expect(safePathFor('a\u0085b\u2028c\u2066d.png', taken)).toBe('manual/a-b-c-d.png');
    expect(safePathFor('x\u200e\u061c.log', taken)).toBe('manual/x-.log');
    for (const p of taken) expect(safeRelativePath(p), p).toBe(true);
  });
  it('falls back to a generated name the schema accepts', () => {
    const taken = new Set<string>();
    const long = `${'a'.repeat(600)}.png`;
    const p = safePathFor(long, taken);
    expect(safeRelativePath(p)).toBe(true);
    expect(safePathFor('\u202E', taken)).toBe('manual/-');
  });
});

describe('buildManualManifest', () => {
  const form = {
    project: 'toko-kopi',
    service: 'orders',
    stage: 'uat',
    title: ' Checkout ',
    outcome: 'passed' as const,
    summary: 'ok',
  };

  it('builds a manifest the schema accepts', () => {
    const m = buildManualManifest(form, [file('a.png', 'image/png', 'b'.repeat(64), 1234, '[ORD-1] pays')], {
      id: '0b7a6a3e-1111-4c8f-9a51-000000000001',
      now: new Date('2026-11-27T00:00:00Z'),
    });
    expect(validateManifest(m)).toEqual([]);
    expect(m).toMatchObject({
      schema: 'vgate.bundle/1',
      kind: 'manual',
      title: 'Checkout',
      outcome: 'passed',
      verdict: 'passed',
      documents: [],
      commit: { sha: null, dirty: false },
      artifacts: [
        {
          path: 'manual/a.png',
          sha256: 'b'.repeat(64),
          size: 1234,
          mediaType: 'image/png',
          kind: 'screenshot',
          test: '[ORD-1] pays',
        },
      ],
    });
  });

  it('records the commit and branch tested, lower-cased', () => {
    const m = buildManualManifest({ ...form, commitSha: 'ABCDEF1', branch: 'release/1' }, [file('a.png', 'image/png')]);
    expect(m.commit).toEqual({ sha: 'abcdef1', branch: 'release/1', dirty: false });
  });

  it('names the change it belongs to, never a cost', () => {
    const m = buildManualManifest({ ...form, changeId: 'pr-318' }, [file('a.png', 'image/png')]);
    expect(m.change).toEqual({ id: 'pr-318' });
    expect('cost' in m).toBe(false);
    expect(() => buildManualManifest({ ...form, changeId: 'not a change' }, [file('a.png', 'image/png')])).toThrow(
      /change\.id/,
    );
  });

  it('leaves out an empty service and an empty test name', () => {
    const m = buildManualManifest({ ...form, service: '  ' }, [file('a.png', 'image/png', 'c'.repeat(64), 1, '  ')]);
    expect('service' in m).toBe(false);
    expect('test' in (m.artifacts[0] ?? {})).toBe(false);
  });

  it('names the manual criteria it evidences, and omits the field when there are none', () => {
    const m = buildManualManifest({ ...form, criteria: ['CHECKOUT-AC2', 'PAYMENT-AC2'] }, [file('a.png', 'image/png')]);
    expect(m.criteria).toEqual(['CHECKOUT-AC2', 'PAYMENT-AC2']);
    expect(validateManifest(m)).toEqual([]);
    for (const none of [undefined, []]) {
      const bare = buildManualManifest({ ...form, criteria: none }, [file('a.png', 'image/png')]);
      expect('criteria' in bare).toBe(false);
    }
  });

  it('names the build tested, which is what lets a run evidence a release’s criterion, and omits it when empty', () => {
    const digest = `sha256:${'d4'.repeat(32)}`;
    const m = buildManualManifest({ ...form, buildDigest: `  ${digest} `, criteria: ['CHECKOUT-AC2'] }, [
      file('a.png'),
    ]);
    expect(m.build).toEqual({ digest });
    expect(validateManifest(m)).toEqual([]);
    for (const none of [undefined, '', '  ']) {
      expect('build' in buildManualManifest({ ...form, buildDigest: none }, [file('a.png')])).toBe(false);
    }
    expect(() => buildManualManifest({ ...form, buildDigest: 'not a digest' }, [file('a.png')])).toThrow(/digest/);
  });

  it('checks a typed digest with the schema’s grammar', () => {
    expect(isBuildDigest(`sha256:${'a'.repeat(64)}`)).toBe(true);
    expect(isBuildDigest('sha512:AbC123_-=')).toBe(true);
    for (const bad of ['', 'sha256', 'sha256:', ':abc', 'SHA256:abc', 'sha256:abc def', `sha256:${'a'.repeat(300)}`])
      expect(isBuildDigest(bad), bad).toBe(false);
  });

  it('refuses a criterion id the schema refuses, and a repeated one', () => {
    expect(() => buildManualManifest({ ...form, criteria: ['checkout-ac2'] }, [file('a.png')])).toThrow(
      /criterion ids/,
    );
    expect(() => buildManualManifest({ ...form, criteria: ['CHECKOUT-AC2', 'CHECKOUT-AC2'] }, [file('a.png')])).toThrow(
      /repeat/,
    );
  });

  it('refuses what the schema refuses, with its reasons', () => {
    expect(() => buildManualManifest({ ...form, stage: 'UAT!' }, [file('a.png')])).toThrow(ManifestError);
    expect(() => buildManualManifest(form, [file('a.png', '', 'not-a-sha')])).toThrow(/sha256/);
  });
});
