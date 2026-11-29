/**
 * Attested authorship: the detection table, the claim↔tree binding, the signature round trip, and the hash-chained
 * trail that makes deleting or reordering a row visible.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  CLAIM_SCHEMA,
  TRAIL_GENESIS,
  appendTrail,
  buildClaim,
  claimAuthorFamily,
  claimPath,
  detectAuthor,
  readClaim,
  readTrail,
  signClaim,
  trailSummary,
  verifyClaim,
  verifyTrail,
  writeClaim,
  type AuthorClaim,
  type TrailRow,
} from './claim.ts';

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const KEY = 'test-signing-key';
const OTHER_KEY = 'another-signing-key';
const TREE = { headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', fingerprint: 'f'.repeat(64) };
const EMPTY_TRAIL = { events: 0, digest: 'e'.repeat(64) };

function claimFor(env: Record<string, string | undefined>, overrides: Partial<AuthorClaim> = {}): AuthorClaim {
  return {
    ...buildClaim({ env, tree: TREE, trail: EMPTY_TRAIL, now: new Date('2026-11-29T00:00:00.000Z') }),
    ...overrides,
  };
}

function writeLines(file: string, rows: unknown[]): void {
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

describe('detectAuthor: harness -> env vars -> family', () => {
  const cases: Array<[string, Record<string, string>, string, string]> = [
    ["Claude Code's CLAUDECODE", { CLAUDECODE: '1' }, 'claude', 'anthropic'],
    ['Claude Code without CLAUDECODE', { CLAUDE_CODE_ENTRYPOINT: 'cli' }, 'claude', 'anthropic'],
    ["Codex's CODEX_*", { CODEX_HOME: '/home/u/.codex' }, 'codex', 'openai'],
    // DeepSeek Harness is one vendor whatever the model says: `dsh` is a DeepSeek product, so separation of powers
    // catches a DSH author verified by a DSH verifier even when no model variable is set.
    ["DSH's DSH_*", { DSH_SESSION_ID: 'sess-1' }, 'dsh', 'deepseek'],
    ["Cursor's CURSOR_*", { CURSOR_TRACE_ID: 'trace-1' }, 'cursor', 'cursor'],
    ["OpenCode's OPENCODE_*", { OPENCODE_SESSION: 'open-1' }, 'opencode', 'opencode'],
    ["Amp's AMP_*", { AMP_HOME: '/home/u/.amp' }, 'amp', 'amp'],
    ["Agy's AGY_*", { AGY_SESSION_ID: 'agy-1' }, 'agy', 'google'],
  ];

  for (const [what, env, harness, family] of cases) {
    it(`detects ${what} as ${harness} (family ${family})`, () => {
      const detected = detectAuthor(env);
      assert.equal(detected.harness, harness);
      assert.equal(detected.family, family);
      assert.deepEqual(detected.evidence, env, 'every variable the detection used is recorded verbatim');
    });
  }

  it('resolves the vendor family from the model when the harness is multi-model', () => {
    const detected = detectAuthor({ DSH_SESSION_ID: 's', DSH_MODEL: 'deepseek-v4.1-flash' });
    assert.equal(detected.harness, 'dsh');
    assert.equal(detected.family, 'deepseek');
    assert.equal(detected.model, 'deepseek-v4.1-flash');
    assert.equal(detected.sessionId, 's');
    assert.equal(detectAuthor({ CURSOR_TRACE_ID: 't', CURSOR_MODEL: 'claude-opus-4' }).family, 'anthropic');
  });

  it('records the model variable it read, even when it is not one of the harness markers', () => {
    const detected = detectAuthor({ CLAUDECODE: '1', ANTHROPIC_MODEL: 'claude-opus-4' });
    assert.equal(detected.model, 'claude-opus-4');
    assert.deepEqual(detected.evidence, { ANTHROPIC_MODEL: 'claude-opus-4', CLAUDECODE: '1' });
  });

  it('answers unknown with empty evidence instead of throwing', () => {
    assert.deepEqual(detectAuthor({}), { harness: 'unknown', family: 'unknown', evidence: {} });
    assert.deepEqual(detectAuthor({ PATH: '/usr/bin', HOME: '/root' }), {
      harness: 'unknown',
      family: 'unknown',
      evidence: {},
    });
    assert.equal(detectAuthor({ ANTHROPIC_MODEL: 'claude-opus-4' }).harness, 'unknown', 'a model var alone is nobody');
  });

  it('ignores variables that are exported but empty', () => {
    assert.equal(detectAuthor({ CLAUDE_CODE_ENTRYPOINT: '', DSH_SESSION_ID: 'x' }).harness, 'dsh');
    assert.equal(detectAuthor({ CLAUDE_CODE_ENTRYPOINT: '   ' }).harness, 'unknown');
    assert.equal(
      detectAuthor({ DSH_SESSION_ID: 'x', DSH_HOME: undefined }).harness,
      'dsh',
      'an unset var is not a marker',
    );
  });

  it('follows the documented priority order when several harnesses are nested', () => {
    // Two harnesses' markers in one environment (an agent launched from another): the table order decides.
    assert.equal(detectAuthor({ CLAUDECODE: '1', DSH_SESSION_ID: 's', CODEX_HOME: '/c' }).harness, 'claude');
    assert.equal(detectAuthor({ CODEX_HOME: '/c', DSH_SESSION_ID: 's' }).harness, 'codex');
  });
});

describe('buildClaim', () => {
  it('keeps a declared harness that disagrees with the detected one, so the disagreement stays visible', () => {
    const claim = buildClaim({
      env: { CLAUDECODE: '1' },
      tree: TREE,
      trail: EMPTY_TRAIL,
      declared: { harness: 'codex', model: 'gpt-5' },
      now: new Date('2026-11-29T12:00:00.000Z'),
    });
    assert.equal(claim.schema, CLAIM_SCHEMA);
    assert.equal(claim.at, '2026-11-29T12:00:00.000Z');
    assert.equal(claim.detected.harness, 'claude');
    assert.equal(claim.detected.family, 'anthropic');
    assert.deepEqual(claim.declared, { harness: 'codex', model: 'gpt-5' });
    assert.ok(!('signature' in claim), 'a built claim is unsigned until signClaim() is asked for a signature');
  });

  it('omits declared entirely when nothing was declared', () => {
    const claim = buildClaim({ env: {}, tree: TREE, trail: EMPTY_TRAIL });
    assert.ok(!('declared' in claim));
    assert.equal(claim.detected.harness, 'unknown');
  });

  it('binds the claim to the tree it describes', () => {
    const trail = {
      events: 3,
      digest: 'd'.repeat(64),
      firstAt: '2026-11-29T10:00:00.000Z',
      lastAt: '2026-11-29T10:05:00.000Z',
    };
    const claim = buildClaim({ env: { DSH_SESSION_ID: 's' }, tree: TREE, trail });
    assert.deepEqual(claim.tree, { headSha: TREE.headSha, fingerprint: TREE.fingerprint });
    assert.deepEqual(claim.trail, trail);
  });

  it('refuses a claim that describes no tree', () => {
    assert.throws(
      () => buildClaim({ env: {}, tree: { headSha: null, fingerprint: '' }, trail: EMPTY_TRAIL }),
      /fingerprint/,
    );
    assert.throws(
      () => buildClaim({ env: {}, tree: TREE, trail: { ...EMPTY_TRAIL, events: -1 } }),
      /trail event count/,
    );
    assert.throws(() => buildClaim({ env: {}, tree: TREE, trail: { events: 0, digest: '' } }), /trail digest/);
  });
});

describe('signClaim and verifyClaim (HMAC)', () => {
  const signed = () => signClaim(claimFor({ CLAUDECODE: '1', CLAUDE_SESSION_ID: 'sess-9' }), KEY);

  it('round-trips a signed claim', () => {
    const claim = signed();
    assert.equal(claim.signature?.schema, 'vgate.signature/1');
    assert.equal(claim.signature?.algorithm, 'hmac-sha256');
    const checked = verifyClaim(claim, KEY);
    assert.equal(checked.ok, true, checked.reason ?? '');
    assert.equal(checked.claim?.detected.harness, 'claude');
    assert.equal(checked.claim?.detected.sessionId, 'sess-9');
  });

  it('rejects a claim whose body was edited after signing', () => {
    for (const tampered of [
      { ...signed(), at: '2027-01-01T00:00:00.000Z' },
      { ...signed(), tree: { ...TREE, fingerprint: 'b'.repeat(64) } },
      { ...signed(), tree: { ...TREE, headSha: 'b'.repeat(40) } },
      { ...signed(), detected: { ...signed().detected, harness: 'codex', family: 'openai' } },
      { ...signed(), declared: { harness: 'codex' } },
      { ...signed(), trail: { events: 99, digest: EMPTY_TRAIL.digest } },
    ]) {
      const checked = verifyClaim(tampered, KEY);
      assert.equal(checked.ok, false);
      assert.match(checked.reason ?? '', /signature verification failed|algorithm/i);
    }
  });

  it('rejects the wrong key and a replaced digest', () => {
    assert.equal(verifyClaim(signed(), OTHER_KEY).ok, false);
    const forged = signed();
    const replaced = { ...forged, signature: { ...forged.signature!, digest: 'c'.repeat(64) } };
    assert.equal(verifyClaim(replaced, KEY).ok, false);
  });

  it('rejects a claim that carries no signature at all', () => {
    const checked = verifyClaim(claimFor({ CLAUDECODE: '1' }), KEY);
    assert.equal(checked.ok, false);
    assert.match(checked.reason ?? '', /no signature/);
  });

  it('rejects garbage, a foreign schema and an empty key', () => {
    assert.equal(verifyClaim(undefined, KEY).ok, false);
    assert.equal(verifyClaim('{}', KEY).ok, false);
    assert.equal(verifyClaim({ schema: 'vgate.decision/1' }, KEY).ok, false);
    assert.equal(verifyClaim(signed(), '  ').ok, false);
  });

  it('signs with an explicit key id and still verifies', () => {
    const claim = signClaim(claimFor({ DSH_SESSION_ID: 's' }), KEY, { keyId: 'author-claim:ci' });
    assert.equal(claim.signature?.keyId, 'author-claim:ci');
    assert.equal(verifyClaim(claim, KEY).ok, true);
  });
});

describe('claim files', () => {
  it('writes and reads a signed claim back unchanged', () => {
    const dir = makeTempDir('vgate-claim-');
    const claim = signClaim(claimFor({ CODEX_HOME: '/c', CODEX_SESSION_ID: 's-1' }), KEY);
    const file = claimPath(dir, claim.tree.headSha);
    writeClaim(file, claim);
    assert.deepEqual(readClaim(file), claim);
    assert.equal(verifyClaim(readClaim(file), KEY).ok, true);
  });

  it('is tolerant of a missing file, invalid JSON and a partial claim', () => {
    const dir = makeTempDir('vgate-claim-');
    assert.equal(readClaim(claimPath(dir, null)), undefined);
    const file = join(dir, 'garbage.json');
    writeFileSync(file, '{not json');
    assert.equal(readClaim(file), undefined);
    writeFileSync(file, JSON.stringify({ schema: CLAIM_SCHEMA, at: '2026-11-29T00:00:00.000Z' }));
    assert.equal(readClaim(file), undefined, 'a claim without a tree or a trail is not a claim');
    writeFileSync(file, JSON.stringify({ ...claimFor({}), schema: 'vgate.claim/2' }));
    assert.equal(readClaim(file), undefined, 'another schema is another artifact');
  });

  /** A claim file is untrusted input: editing it must not let a claim through. */
  it('does not trust a claim file whose payload was edited', () => {
    const dir = makeTempDir('vgate-claim-');
    const claim = signClaim(claimFor({ CLAUDECODE: '1' }), KEY);
    const file = claimPath(dir, claim.tree.headSha);
    writeClaim(file, claim);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as AuthorClaim;
    writeClaim(file, { ...raw, detected: { ...raw.detected, harness: 'codex', family: 'openai' } });
    const checked = verifyClaim(readClaim(file), KEY);
    assert.equal(checked.ok, false);
  });

  it('names the claim file after the commit it describes', () => {
    const dir = '/evidence';
    assert.equal(claimPath(dir, TREE.headSha), join(dir, `author-claim-${TREE.headSha}.json`));
    assert.equal(claimPath(dir, null), join(dir, 'author-claim-unknown.json'));
    assert.equal(claimPath(dir, 'HEAD~1'), join(dir, 'author-claim-HEAD-1.json'), 'nothing escapes the directory');
    assert.notEqual(claimPath(dir, TREE.headSha), claimPath(dir, 'b'.repeat(40)));
  });
});

describe('trail: append-only hash chain', () => {
  function threeRows(): { file: string; rows: TrailRow[] } {
    const file = join(makeTempDir('vgate-trail-'), 'trail.jsonl');
    appendTrail(file, { at: '2026-11-29T10:00:00.000Z', event: 'start', tool: 'claude', paths: ['a.ts'] });
    appendTrail(file, { at: '2026-11-29T10:01:00.000Z', event: 'edit', tool: 'claude', command: 'apply_patch' });
    appendTrail(file, { at: '2026-11-29T10:02:00.000Z', event: 'commit', tool: 'git', command: 'git commit' });
    return { file, rows: readTrail(file) };
  }

  it('chains each row to the one before it and starts at genesis', () => {
    const { rows } = threeRows();
    assert.equal(rows.length, 3);
    assert.equal(rows[0].prev, TRAIL_GENESIS);
    assert.equal(rows[1].prev, rows[0].digest);
    assert.equal(rows[2].prev, rows[1].digest);
    assert.notEqual(rows[0].digest, rows[1].digest);
    assert.deepEqual(verifyTrail(rows), { ok: true });
  });

  it('summarizes an unmodified chain the same way every time it is read', () => {
    const { file, rows } = threeRows();
    const summary = trailSummary(rows);
    assert.equal(summary.events, 3);
    assert.equal(summary.firstAt, '2026-11-29T10:00:00.000Z');
    assert.equal(summary.lastAt, '2026-11-29T10:02:00.000Z');
    assert.deepEqual(trailSummary(readTrail(file)), summary, 're-reading does not change the digest');
    assert.equal(trailSummary([]).digest, trailSummary([]).digest);
    assert.equal(trailSummary([]).events, 0);
    assert.equal(trailSummary([]).firstAt, undefined);
  });

  it('detects a row edited in place', () => {
    const { file, rows } = threeRows();
    const before = trailSummary(rows).digest;
    const edited = rows.map((row, index) => (index === 1 ? { ...row, command: 'git push --force' } : row));
    writeLines(file, edited);
    const after = readTrail(file);
    assert.deepEqual(verifyTrail(after), {
      ok: false,
      reason: 'Trail row 1 was edited (its digest no longer covers it).',
    });
    assert.notEqual(trailSummary(after).digest, before, 'the claim carries this digest, so the edit is visible');
  });

  it('detects a row removed from the middle and from the front', () => {
    const { file, rows } = threeRows();
    const before = trailSummary(rows).digest;
    writeLines(file, [rows[0], rows[2]]);
    const missingMiddle = readTrail(file);
    const middleCheck = verifyTrail(missingMiddle);
    assert.equal(middleCheck.ok, false);
    assert.match(middleCheck.reason ?? '', /removed or reordered/);
    assert.notEqual(trailSummary(missingMiddle).digest, before);

    writeLines(file, [rows[1], rows[2]]);
    const missingFirst = verifyTrail(readTrail(file));
    assert.equal(missingFirst.ok, false);
    assert.match(missingFirst.reason ?? '', /beginning of the chain/);
  });

  it('detects rows reordered', () => {
    const { file, rows } = threeRows();
    writeLines(file, [rows[1], rows[0], rows[2]]);
    assert.equal(verifyTrail(readTrail(file)).ok, false);
  });

  it('reads tolerantly, and refuses to extend a chain it cannot read', () => {
    const dir = makeTempDir('vgate-trail-');
    assert.deepEqual(readTrail(join(dir, 'missing.jsonl')), []);
    const file = join(dir, 'trail.jsonl');
    appendTrail(file, { at: '2026-11-29T10:00:00.000Z', event: 'start' });
    writeFileSync(file, '{not json}\n', { flag: 'a' });
    assert.equal(readTrail(file).length, 1, 'an unreadable line is skipped, not thrown on');
    assert.throws(
      () => appendTrail(file, { at: '2026-11-29T10:01:00.000Z', event: 'edit' }),
      /not extended/,
      'a chain with an unreadable line is not extended either',
    );

    const broken = join(dir, 'broken.jsonl');
    writeFileSync(broken, '{not json\n');
    assert.deepEqual(readTrail(broken), []);
    assert.throws(() => appendTrail(broken, { at: '2026-11-29T10:00:00.000Z', event: 'start' }), /not extended/);
    assert.equal(readFileSync(broken, 'utf8'), '{not json\n', 'the unreadable trail is left untouched');
  });

  it('refuses rows without a timestamp or an event', () => {
    const file = join(makeTempDir('vgate-trail-'), 'trail.jsonl');
    assert.throws(() => appendTrail(file, { at: '', event: 'start' }), /timestamp/);
    assert.throws(() => appendTrail(file, { at: '2026-11-29T10:00:00.000Z', event: '' }), /event/);
  });

  it('carries the trail digest into a claim that then verifies', () => {
    const { file } = threeRows();
    const claim = signClaim(
      buildClaim({ env: { DSH_SESSION_ID: 's' }, tree: TREE, trail: trailSummary(readTrail(file)) }),
      KEY,
    );
    assert.equal(claim.trail.events, 3);
    const checked = verifyClaim(claim, KEY);
    assert.equal(checked.ok, true, checked.reason ?? '');
    assert.equal(checked.claim?.trail.digest, claim.trail.digest);
  });
});

describe('claimAuthorFamily', () => {
  it("answers 'unknown' without a claim, and the detected family with one", () => {
    assert.equal(claimAuthorFamily(undefined), 'unknown');
    assert.equal(claimAuthorFamily(claimFor({ CLAUDECODE: '1' })), 'anthropic');
    assert.equal(claimAuthorFamily(claimFor({})), 'unknown');
  });
});
