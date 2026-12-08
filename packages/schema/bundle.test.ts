import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  BUNDLE_SCHEMA,
  CHANGE_ID,
  changeIdOf,
  isRevertMessage,
  INLINE_MEDIA_TYPES,
  LIMITS,
  outcomeOf,
  safeRelativePath,
  servedAs,
  validateManifest,
  type BundleManifest,
} from './bundle.ts';

const SHA = 'a'.repeat(64);
const SHA2 = 'b'.repeat(64);

function good(): BundleManifest {
  return {
    schema: BUNDLE_SCHEMA,
    id: '0f8fad5b-d9cb-469f-a165-70867728950e',
    project: 'example-shop',
    service: 'example-orders',
    stage: 'pr',
    kind: 'gate',
    title: 'gate example-orders/local',
    outcome: 'passed',
    verdict: 'pass',
    summary: 'GATE PASSED example-orders/local: 6 steps passed',
    commit: { sha: '3e895a6f00c1', branch: 'feat/x', dirty: false },
    pullRequest: { number: 42, url: 'https://github.com/o/r/pull/42' },
    build: { digest: 'sha256:' + 'c'.repeat(64) },
    ci: { provider: 'github', runUrl: 'https://github.com/o/r/actions/runs/1', job: 'gate' },
    startedAt: '2026-11-29T10:00:00.000Z',
    finishedAt: '2026-11-29T10:01:00.000Z',
    vgateVersion: 'dev',
    documents: [
      { path: 'verdict.json', sha256: SHA, size: 10, mediaType: 'application/json', schema: 'vgate.verdict/1' },
    ],
    artifacts: [
      { path: 'junit/playwright-api.xml', sha256: SHA2, size: 20, mediaType: 'application/xml', kind: 'junit' },
      {
        path: 'test-results/orders-create/test-failed-1.png',
        sha256: SHA2,
        size: 20,
        mediaType: 'image/png',
        kind: 'screenshot',
        test: '[ORD-201] creates an order',
      },
      { path: 'gate/test.log', sha256: SHA, size: 5, mediaType: 'text/plain; charset=utf-8', kind: 'log' },
    ],
  };
}

/** The manifest with `edit` applied to a copy. */
function with_(edit: (m: Record<string, unknown> & BundleManifest) => void): unknown {
  const m = structuredClone(good()) as Record<string, unknown> & BundleManifest;
  edit(m);
  return m;
}

const problems = (value: unknown) => validateManifest(value);
const mentions = (value: unknown, pattern: RegExp) => {
  const found = problems(value);
  assert.ok(
    found.some((p) => pattern.test(p)),
    `expected a problem matching ${String(pattern)}, got ${JSON.stringify(found)}`,
  );
};

describe('validateManifest', () => {
  it('accepts a complete manifest, and one without the optional fields', () => {
    assert.deepEqual(problems(good()), []);
    assert.deepEqual(
      problems(
        with_((m) => {
          delete m.service;
          delete m.pullRequest;
          delete m.build;
          delete m.ci;
          m.commit = { sha: null, dirty: true };
          m.artifacts = [];
        }),
      ),
      [],
    );
  });

  it('accepts the quality checks as bundle kinds, and a kind it does not know as a problem', () => {
    for (const kind of ['load', 'dast', 'invariants'] as const)
      assert.deepEqual(problems(with_((m) => (m.kind = kind))), [], kind);
    assert.match(
      problems(with_((m) => (m.kind = 'fuzz' as BundleManifest['kind']))).join('; '),
      /kind must be one of .*load, dast, invariants/,
    );
  });

  it('refuses what is not an object', () => {
    for (const value of [null, undefined, 'x', 3, []])
      assert.deepEqual(problems(value), ['the manifest is not an object']);
  });

  it('refuses traversal, absolute, backslash, control characters and empty segments in paths', () => {
    for (const path of [
      '../x',
      'a/../../x',
      '/etc/passwd',
      'a\\b.png',
      '..\\x',
      'a\u0000b',
      'a\nb',
      'a\u007fb',
      'a//b',
      './a',
      'a/.',
      '',
    ])
      mentions(
        with_((m) => {
          m.artifacts[0].path = path;
        }),
        /artifacts\[0\]\.path is not a safe relative path/,
      );
    mentions(
      with_((m) => {
        m.documents[0].path = '../verdict.json';
      }),
      /documents\[0\]\.path is not a safe relative path/,
    );
  });

  it('refuses a path that appears twice, across documents and artifacts too', () => {
    mentions(
      with_((m) => {
        m.artifacts[1].path = m.artifacts[0].path;
      }),
      /appears twice/,
    );
    mentions(
      with_((m) => {
        m.artifacts[0].path = 'verdict.json';
      }),
      /artifacts\[0\]\.path verdict\.json appears twice/,
    );
  });

  it('refuses a hash that is not lower-case hex SHA-256', () => {
    for (const sha of ['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64), '', 42])
      mentions(
        with_((m) => {
          (m.artifacts[0] as unknown as Record<string, unknown>).sha256 = sha;
        }),
        /artifacts\[0\]\.sha256 must be lower-case hex/,
      );
  });

  it('refuses a media type that is not type/subtype with at most one parameter', () => {
    for (const mediaType of ['png', 'image/', '/png', 'text/html; charset=utf-8; x=y', 'text/plain\r\nX-Evil: 1', ''])
      mentions(
        with_((m) => {
          m.artifacts[0].mediaType = mediaType;
        }),
        /artifacts\[0\]\.mediaType is not valid/,
      );
  });

  it('refuses unknown kinds, outcomes and artifact kinds', () => {
    mentions(
      with_((m) => {
        (m as Record<string, unknown>).kind = 'deploy';
      }),
      /^kind must be one of/,
    );
    mentions(
      with_((m) => {
        (m as Record<string, unknown>).outcome = 'green';
      }),
      /^outcome must be one of/,
    );
    mentions(
      with_((m) => {
        (m.artifacts[0] as unknown as Record<string, unknown>).kind = 'pdf';
      }),
      /artifacts\[0\]\.kind must be one of/,
    );
    mentions(
      with_((m) => {
        m.documents[0].schema = 'verdict';
      }),
      /documents\[0\]\.schema must be a vgate schema name/,
    );
  });

  it('refuses a wrong schema, id, project slug, service slug or stage', () => {
    mentions(
      with_((m) => {
        (m as Record<string, unknown>).schema = 'vgate.bundle/2';
      }),
      /schema must be vgate\.bundle\/1/,
    );
    mentions(
      with_((m) => {
        m.id = 'not-a-uuid';
      }),
      /^id is not valid/,
    );
    mentions(
      with_((m) => {
        m.project = 'Example Shop';
      }),
      /^project is not valid/,
    );
    mentions(
      with_((m) => {
        m.service = '_repo';
      }),
      /^service is not valid/,
    );
    mentions(
      with_((m) => {
        m.stage = 'PROD';
      }),
      /^stage is not valid/,
    );
  });

  it('refuses a malformed commit, pull request, build or date', () => {
    mentions(
      with_((m) => {
        m.commit = { sha: 'main', dirty: false };
      }),
      /commit\.sha must be a hex commit id or null/,
    );
    mentions(
      with_((m) => {
        (m.commit as unknown as Record<string, unknown>).dirty = 'no';
      }),
      /commit\.dirty must be a boolean/,
    );
    mentions(
      with_((m) => {
        (m as Record<string, unknown>).commit = undefined;
      }),
      /commit must be an object/,
    );
    mentions(
      with_((m) => {
        (m.pullRequest as unknown as Record<string, unknown>).number = '42';
      }),
      /pullRequest\.number must be an integer/,
    );
    mentions(
      with_((m) => {
        (m as Record<string, unknown>).build = { digest: 1 };
      }),
      /build\.digest must be a string/,
    );
    // Bounded: an unbounded digest once made the runs index refuse the row (a 500 at completion).
    for (const digest of ['sha256:' + 'f'.repeat(6000), 'not a digest', 'sha256:', ':abc', 'SHA256:abc'])
      mentions(
        with_((m) => {
          (m as Record<string, unknown>).build = { digest };
        }),
        /build\.digest must be an image digest/,
      );
    mentions(
      with_((m) => {
        m.finishedAt = 'yesterday';
      }),
      /finishedAt must be an ISO date/,
    );
  });

  it('refuses files over the per-file, per-document and per-bundle size limits', () => {
    mentions(
      with_((m) => {
        m.documents[0].size = LIMITS.maxDocumentBytes + 1;
      }),
      new RegExp(`documents\\[0\\]\\.size must be an integer from 0 to ${LIMITS.maxDocumentBytes}`),
    );
    mentions(
      with_((m) => {
        m.artifacts[0].size = LIMITS.maxFileBytes + 1;
      }),
      new RegExp(`artifacts\\[0\\]\\.size must be an integer from 0 to ${LIMITS.maxFileBytes}`),
    );
    for (const size of [-1, 1.5, '10'])
      mentions(
        with_((m) => {
          (m.artifacts[0] as unknown as Record<string, unknown>).size = size;
        }),
        /artifacts\[0\]\.size must be an integer/,
      );
    // Each file within its limit, the bundle over its total.
    const count = Math.floor(LIMITS.maxTotalBytes / LIMITS.maxFileBytes) + 1;
    mentions(
      with_((m) => {
        m.artifacts = Array.from({ length: count }, (_, i) => ({
          path: `test-results/v${i}.webm`,
          sha256: SHA,
          size: LIMITS.maxFileBytes,
          mediaType: 'video/webm',
          kind: 'video' as const,
        }));
      }),
      new RegExp(`a bundle holds at most ${LIMITS.maxTotalBytes} bytes`),
    );
  });

  it('refuses more files than a bundle holds', () => {
    const files = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        path: `ui/shot-${i}.png`,
        sha256: SHA,
        size: 1,
        mediaType: 'image/png',
        kind: 'screenshot' as const,
      }));
    assert.deepEqual(
      problems(
        with_((m) => {
          m.artifacts = files(LIMITS.maxFiles - 1);
        }),
      ),
      [],
    );
    mentions(
      with_((m) => {
        m.artifacts = files(LIMITS.maxFiles);
      }),
      new RegExp(`a bundle holds at most ${LIMITS.maxFiles} files`),
    );
  });

  it('refuses documents and artifacts that are not arrays of objects', () => {
    mentions(
      with_((m) => {
        (m as Record<string, unknown>).artifacts = {};
      }),
      /artifacts must be an array/,
    );
    mentions(
      with_((m) => {
        (m as Record<string, unknown>).documents = [null];
      }),
      /documents\[0\] must be an object/,
    );
  });

  it('never throws, whatever it is given', () => {
    const weird: unknown[] = [
      { documents: [1, 'x', []], artifacts: [{ path: 5 }] },
      { commit: null, pullRequest: null, build: null },
      Object.create(null) as unknown,
    ];
    for (const value of weird) assert.ok(Array.isArray(validateManifest(value)));
  });
});

describe('safeRelativePath', () => {
  it('accepts ordinary nested paths', () => {
    for (const path of ['verdict.json', 'ui/home.png', 'test-results/a-b_c/trace.zip', 'a/b/c/d.e.f', '..x/y', 'x..'])
      assert.equal(safeRelativePath(path), true, path);
  });
  it('refuses absolute, traversal, backslashes, control characters, empty segments and over-long paths', () => {
    for (const path of [
      '/a',
      '..',
      '../a',
      'a/..',
      'a/./b',
      'a\\b',
      'a\tb',
      'a\u001bb',
      'a/',
      '',
      'x'.repeat(LIMITS.maxPathLength + 1),
    ])
      assert.equal(safeRelativePath(path), false, JSON.stringify(path));
    assert.equal(safeRelativePath('x'.repeat(LIMITS.maxPathLength)), true);
  });
  it('refuses Unicode controls that change how a name is shown (bidi overrides, C1, line separators)', () => {
    for (const ch of [
      '\u202e',
      '\u202a',
      '\u2066',
      '\u2069',
      '\u200e',
      '\u200f',
      '\u061c',
      '\u0085',
      '\u009f',
      '\u2028',
      '\u2029',
    ])
      assert.equal(safeRelativePath(`ui/shot${ch}gnp.exe`), false, JSON.stringify(ch));
    // Ordinary non-ASCII names are fine.
    assert.equal(safeRelativePath('ui/pembayaran-berhasil-ü-日本.png'), true);
  });
});

describe('outcomeOf', () => {
  const table: Array<[string, string]> = [
    // gate, smoke
    ['pass', 'passed'],
    ['fail', 'failed'],
    // guard
    ['auto', 'passed'],
    ['needs-human', 'attention'],
    // decision
    ['merge', 'passed'],
    ['needs-approval', 'attention'],
    ['blocked', 'failed'],
    // resources
    ['regressed', 'attention'],
    ['breach', 'failed'],
    ['inconclusive', 'attention'],
    ['not-applicable', 'neutral'],
    // load, dast, invariants (packages/schema/checks.ts)
    ['needs-review', 'attention'],
    // mutation
    ['below', 'attention'],
    ['unmeasured', 'attention'],
    // migrations
    ['safe', 'passed'],
    ['not-configured', 'neutral'],
    // canary
    ['healthy', 'passed'],
    ['unknown', 'attention'],
    // case, and words it has never seen: a person looks
    ['PASS', 'passed'],
    ['Blocked', 'failed'],
    ['something-new', 'attention'],
    ['', 'attention'],
  ];
  for (const [verdict, outcome] of table)
    it(`${JSON.stringify(verdict)} -> ${outcome}`, () => assert.equal(outcomeOf(verdict), outcome));
});

describe('servedAs', () => {
  it('serves active or document formats as an octet-stream attachment, never inline', () => {
    for (const type of [
      'image/svg+xml',
      'text/html',
      'text/html; charset=utf-8',
      'application/xhtml+xml',
      'application/xml',
      'text/xml',
      'application/pdf',
      'application/javascript',
      'text/javascript',
      'text/markdown',
      'application/zip',
      'application/octet-stream',
      'nonsense',
      '',
    ])
      assert.deepEqual(servedAs(type), { contentType: 'application/octet-stream', inline: false }, type);
  });
  it('serves raster images and video inline with their own type', () => {
    assert.deepEqual(servedAs('image/png'), { contentType: 'image/png', inline: true });
    assert.deepEqual(servedAs('image/jpeg'), { contentType: 'image/jpeg', inline: true });
    assert.deepEqual(servedAs('video/webm'), { contentType: 'video/webm', inline: true });
  });
  it('serves text and JSON inline with an explicit UTF-8 charset, whatever charset was claimed', () => {
    assert.deepEqual(servedAs('text/plain'), { contentType: 'text/plain; charset=utf-8', inline: true });
    assert.deepEqual(servedAs('text/plain; charset=latin1'), {
      contentType: 'text/plain; charset=utf-8',
      inline: true,
    });
    assert.deepEqual(servedAs('application/json'), { contentType: 'application/json; charset=utf-8', inline: true });
  });
  it('ignores parameters and case when deciding, and drops the claimed parameters', () => {
    assert.deepEqual(servedAs('IMAGE/PNG'), { contentType: 'image/png', inline: true });
    assert.deepEqual(servedAs(' Image/Png ; name=x'), { contentType: 'image/png', inline: true });
    assert.deepEqual(servedAs('TEXT/HTML; charset=utf-8'), { contentType: 'application/octet-stream', inline: false });
    assert.deepEqual(servedAs('Image/SVG+XML'), { contentType: 'application/octet-stream', inline: false });
  });
  it('allows inline only image, video, plain text and JSON', () => {
    for (const type of INLINE_MEDIA_TYPES)
      assert.match(type, /^(image\/(png|jpeg|gif|webp|avif)|video\/(mp4|webm)|text\/plain|application\/json)$/);
  });
});

describe('validateManifest: change and cost', () => {
  it('accepts a change and a cost, each optional', () => {
    assert.deepEqual(
      problems(
        with_((m) => {
          m.change = { id: 'pr-42', revert: true };
          m.cost = { usd: 0.42, inputTokens: 1200, outputTokens: 300, agent: 'claude-code' };
        }),
      ),
      [],
    );
    for (const cost of [{ usd: 0 }, { inputTokens: 5 }, { outputTokens: 5, agent: 'codex' }])
      assert.deepEqual(problems(with_((m) => void (m.cost = cost))), [], JSON.stringify(cost));
    assert.deepEqual(problems(with_((m) => void (m.change = { id: 'branch-main-0123abcd' }))), []);
  });

  it('refuses a change id that is not pr-<n>, mr-<n> or branch-<slug>-<hash>, and a non-boolean revert', () => {
    for (const id of [
      'pr-0',
      'pr-',
      'PR-1',
      'mr-01',
      'branch-main',
      'branch-Main-0123abcd',
      'branch-x-0123ABCD',
      '42',
      '',
    ])
      mentions(
        with_((m) => void (m.change = { id })),
        /change\.id must match/,
      );
    mentions(
      with_((m) => void ((m as Record<string, unknown>).change = { id: 'pr-1', revert: 'yes' })),
      /change\.revert must be a boolean/,
    );
    mentions(
      with_((m) => void ((m as Record<string, unknown>).change = 'pr-1')),
      /change\.id must match/,
    );
  });

  it('refuses a cost that is negative, not finite, too large, empty or names only an agent', () => {
    for (const [cost, pattern] of [
      [{ usd: -1 }, /cost\.usd must be a number from 0 to 100000/],
      [{ usd: Number.NaN }, /cost\.usd must be a number/],
      [{ usd: Infinity }, /cost\.usd must be a number/],
      [{ usd: 100_001 }, /cost\.usd must be a number/],
      [{ usd: '1' }, /cost\.usd must be a number/],
      [{ inputTokens: -5 }, /cost\.inputTokens must be a number/],
      [{ outputTokens: 2e12 }, /cost\.outputTokens must be a number/],
      [{}, /cost must name usd or tokens/],
      [{ agent: 'claude' }, /cost must name usd or tokens/],
      [{ usd: 1, agent: '' }, /cost\.agent must be a short string/],
      [{ usd: 1, agent: 'x'.repeat(101) }, /cost\.agent must be a short string/],
      [null, /cost must be an object/],
    ] as const)
      mentions(
        with_((m) => void ((m as Record<string, unknown>).cost = cost)),
        pattern,
      );
  });
});

describe('changeIdOf', () => {
  const sha256Hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  it('a pull request wins over a merge request, which wins over a branch', () => {
    assert.equal(changeIdOf({ pullRequest: 42, mergeRequest: 7, branch: 'x' }, sha256Hex), 'pr-42');
    assert.equal(changeIdOf({ mergeRequest: 7, branch: 'x' }, sha256Hex), 'mr-7');
    assert.equal(changeIdOf({}, sha256Hex), undefined);
    assert.equal(changeIdOf({ pullRequest: 0, mergeRequest: -1 }, sha256Hex), undefined);
    assert.equal(changeIdOf({ pullRequest: 1.5, branch: 'main' }, sha256Hex)?.startsWith('branch-main-'), true);
  });
  it('a branch keeps a readable slug and 8 hex of its exact name, so look-alikes differ', () => {
    const a = changeIdOf({ branch: 'feature/X' }, sha256Hex)!;
    const b = changeIdOf({ branch: 'feature-x' }, sha256Hex)!;
    assert.equal(a, `branch-feature-x-${sha256Hex('feature/X').slice(0, 8)}`);
    assert.notEqual(a, b);
    assert.match(a, CHANGE_ID);
    for (const branch of ['main', '---', '日本語', 'a'.repeat(300), 'fix/ünïcode-ß', '-lead/trail-'])
      assert.match(changeIdOf({ branch }, sha256Hex)!, CHANGE_ID, branch);
    assert.equal(changeIdOf({ branch: '日本語' }, sha256Hex)!.startsWith('branch-branch-'), true);
  });
  it('CHANGE_ID accepts exactly the shapes changeIdOf makes', () => {
    for (const id of ['pr-1', 'pr-9999999999', 'mr-3', 'branch-a-0123abcd']) assert.match(id, CHANGE_ID);
    for (const id of ['pr-10000000000', 'branch--0123abcd', 'branch-a-0123abc', 'pr-1\n'])
      assert.doesNotMatch(id, CHANGE_ID);
  });
});

describe('isRevertMessage', () => {
  it("recognises git revert's own wording, as GitHub and GitLab keep it", () => {
    assert.equal(isRevertMessage('Revert "add the cart"\n\nThis reverts commit 3e895a6f00c1.'), true);
    assert.equal(isRevertMessage('Revert "Revert "add the cart""'), true);
    assert.equal(
      isRevertMessage('fix the cart\n\nThis reverts commit 3e895a6f00c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5.'),
      true,
    );
    assert.equal(isRevertMessage('Revert "add the cart"'), true);
  });
  it('does not take an ordinary message for one', () => {
    for (const message of [
      'revert "lower case is not git\'s wording"',
      'Reverting the cart',
      'Revert the cart change',
      'mention: This reverts commit nothing',
      'see "This reverts commit 3e895a6" in the docs',
      '',
    ])
      assert.equal(isRevertMessage(message), false, message);
  });
});

describe('validateManifest: pullRequest.headSha and artifacts[].test', () => {
  it('accepts a full head commit (40 or 64 hex) and a printable test title', () => {
    for (const headSha of ['a'.repeat(40), 'b'.repeat(64)])
      assert.deepEqual(problems(with_((m) => void (m.pullRequest = { number: 1, headSha }))), [], headSha);
    assert.deepEqual(
      problems(with_((m) => void (m.artifacts[0].test = 'notes › [UI-LIST-200] shows notes (rule 3)'))),
      [],
    );
    assert.deepEqual(problems(with_((m) => void (m.artifacts[0].test = 'x'.repeat(500)))), []);
  });
  it('refuses a short, upper-case or odd-length head commit', () => {
    for (const headSha of ['a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'a'.repeat(12), '', 42])
      mentions(
        with_((m) => void ((m.pullRequest as unknown as Record<string, unknown>) = { number: 1, headSha })),
        /pullRequest\.headSha must be a full commit id/,
      );
  });
  it('refuses a test title that is empty, over 500, not a string, or carries control or direction characters', () => {
    for (const test of ['', 'x'.repeat(501), 7, 'a\nb', 'a\u001bb', 'a‮b', 'a⁦b', 'a\u0085b', 'a b'])
      mentions(
        with_((m) => void ((m.artifacts[0] as unknown as Record<string, unknown>).test = test)),
        /artifacts\[0\]\.test must be a printable string of at most 500 characters/,
      );
  });
});
