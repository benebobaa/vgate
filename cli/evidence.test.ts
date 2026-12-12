/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { BUNDLE_SCHEMA, type BundleManifest } from '../packages/schema/bundle.ts';
import { signEvidence } from '../packages/verification/signing.ts';
import {
  evidenceVerify,
  factsOf,
  keyProblem,
  loadKeys,
  type FactSource,
  type KeyEntry,
  type Replayer,
} from './evidence.ts';
import { READ_TOKEN, startTrustServer, type FakeKey, type TrustServer } from './fake-trust-server.ts';
import { EXIT, UsageError, type Result } from './output.ts';

const FAST = { attempts: 2, baseMs: 1, maxMs: 2 };
const COMMIT = 'c0ffee0000000000000000000000000000000000';
const dirs: string[] = [];
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const pair = () =>
  generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
const text = (r: Result) => `${r.summary}\n${(r.text ?? []).join('\n')}`;
const status = (r: Result, id: string) => (r.data as any).checks.find((c: any) => c.id === id)?.status;

let server: TrustServer;
const runner = pair();
const KEY_ID = 'ed25519:runner-one';
const RECEIVED = '2026-12-10T10:00:00.000Z';
const SIGNED = '2026-12-10T09:59:00.000Z';
const runnerKey = (extra: Partial<KeyEntry> = {}): KeyEntry => ({
  keyId: KEY_ID,
  algorithm: 'ed25519',
  publicKey: runner.publicKey,
  notBefore: '2026-01-01T00:00:00.000Z',
  notAfter: null,
  revokedAt: null,
  ...extra,
});

interface Built {
  runId: string;
  manifest: BundleManifest;
  files: Map<string, Buffer>;
  bundle: any;
}

/** A run as a runner uploads it: a signed verdict and criteria, JUnit, a manifest signed Ed25519, an upload signature. */
function build(
  over: {
    verdict?: Record<string, unknown>;
    hmacVerdict?: boolean;
    manifest?: Partial<BundleManifest>;
    kind?: string;
    origin?: 'runner' | 'manual';
    withUpload?: boolean;
    withGuard?: boolean;
    junit?: string;
  } = {},
): Built {
  const runId = randomUUID();
  const at = over.manifest?.commit?.sha ?? COMMIT;
  const criteria = {
    schema: 'vgate.criteria/1',
    service: 'orders',
    commit: at,
    startedAt: SIGNED,
    summary: { accepted: 1, passed: 1, failed: 0, untested: 0, manual: 0, draft: 0, retired: 0 },
    stories: [{ story: 'CHECKOUT', criteria: [{ id: 'CHECKOUT-AC1', state: 'passed' }] }],
    unknown: [],
  };
  const criteriaBytes = Buffer.from(JSON.stringify(criteria));
  const verdict = {
    schema: 'vgate.verdict/1',
    service: 'orders',
    environment: 'local',
    verdict: 'pass',
    complete: true,
    commit: { sha: COMMIT, dirty: false, fingerprint: 'f'.repeat(64) },
    steps: [
      { name: 'test', status: 'pass' },
      { name: 'coverage', status: 'pass' },
    ],
    criteria: { sha256: sha(criteriaBytes), summary: criteria.summary },
    ...over.verdict,
  };
  const signedVerdict = over.hmacVerdict
    ? signEvidence(verdict, { key: 'a shared secret', keyId: 'ci-verdict', signedAt: SIGNED })
    : signEvidence(verdict, { key: runner.privateKey, keyId: KEY_ID, signedAt: SIGNED });
  const verdictBytes = Buffer.from(JSON.stringify(signedVerdict));
  const guard = {
    schema: 'vgate.guard/1',
    service: 'orders',
    base: 'origin/main',
    head: { sha: at, dirty: false, fingerprint: 'f'.repeat(64) },
    decision: 'needs-human',
    findings: [{ rule: 'test-deleted', file: 'services/orders/tests/a.spec.ts', detail: 'removed' }],
    info: [],
  };
  const guardBytes = Buffer.from(
    JSON.stringify(signEvidence(guard, { key: runner.privateKey, keyId: KEY_ID, signedAt: SIGNED })),
  );
  const junitText =
    over.junit ??
    '<testsuites><testsuite name="x"><testcase classname="orders.spec.ts" name="creates an order"/><testcase classname="orders.spec.ts" name="refunds twice"/></testsuite></testsuites>';
  const junit = Buffer.from(junitText);
  const files = new Map<string, Buffer>();
  const put = (bytes: Buffer) => (files.set(sha(bytes), bytes), sha(bytes));
  const documents = [
    {
      path: 'verdict.json',
      schema: 'vgate.verdict/1',
      sha256: put(verdictBytes),
      size: verdictBytes.length,
      mediaType: 'application/json',
    },
    {
      path: 'coverage/criteria.json',
      schema: 'vgate.criteria/1',
      sha256: put(criteriaBytes),
      size: criteriaBytes.length,
      mediaType: 'application/json',
    },
    ...(over.withGuard
      ? [
          {
            path: 'guard.json',
            schema: 'vgate.guard/1',
            sha256: put(guardBytes),
            size: guardBytes.length,
            mediaType: 'application/json',
          },
        ]
      : []),
  ];
  const manifest: BundleManifest = {
    schema: BUNDLE_SCHEMA,
    id: randomUUID(),
    project: 'shop',
    service: 'orders',
    stage: 'pr',
    kind: (over.kind ?? 'gate') as BundleManifest['kind'],
    title: 'gate orders/local',
    outcome: 'passed',
    verdict: 'pass',
    summary: 'GATE pass',
    commit: { sha: COMMIT, branch: 'main', dirty: false },
    startedAt: SIGNED,
    finishedAt: SIGNED,
    vgateVersion: '1.9.0',
    documents,
    artifacts: [
      {
        path: 'junit/playwright-api.xml',
        sha256: put(junit),
        size: junit.length,
        mediaType: 'application/xml',
        kind: 'junit',
      },
    ],
    ...over.manifest,
  };
  const manual = over.origin === 'manual';
  const envelope = manual
    ? undefined
    : signEvidence(manifest, { key: runner.privateKey, keyId: KEY_ID, signedAt: SIGNED });
  const date = RECEIVED;
  const bodySha = sha(JSON.stringify(envelope ?? null));
  const upload =
    manual || over.withUpload === false
      ? null
      : {
          keyId: KEY_ID,
          date,
          bodySha256: bodySha,
          signature: sign(null, Buffer.from(`POST /api/v1/bundles ${date} ${bodySha}`), runner.privateKey).toString(
            'base64',
          ),
        };
  const bundle = {
    project: 'shop',
    bundleId: manifest.id,
    origin: manual ? 'manual' : 'runner',
    receivedAt: RECEIVED,
    manifest,
    signature: envelope?.signature ?? null,
    upload,
  };
  return { runId, manifest, files, bundle };
}

const publish = (b: Built) => server.runs.set(b.runId, { bundle: b.bundle, files: b.files });
const verify = (target: string, extra: Record<string, unknown> = {}) =>
  evidenceVerify({ target, server: server.url, token: READ_TOKEN, env: {}, retry: FAST, ...extra });

let keysFile: string;
beforeEach(async () => {
  server = await startTrustServer();
  server.keys.set('shop', [{ ...runnerKey(), algorithm: 'ed25519', runner: 'ci', ci: false } as FakeKey]);
  keysFile = join(tmp('keys-'), 'keys.json');
  writeFileSync(keysFile, JSON.stringify({ schema: 'vgate.keys/1', keys: [runnerKey()] }));
});
afterEach(() => server.close());

describe('evidence verify: a run that is what it says', () => {
  it('verifies every check with a published key file: files, signatures, upload, binding', async () => {
    const b = build({ withGuard: true });
    publish(b);
    const r = await verify(b.runId, { keys: keysFile });
    assert.equal(r.exitCode, EXIT.ok, text(r));
    assert.match(r.summary, /EVIDENCE VERIFIED: \d+ checks, all verified/);
    for (const id of [
      'manifest',
      'files',
      'manifest signature',
      'upload signature',
      'signature verdict.json',
      'signature guard.json',
      'binding verdict.json',
      'binding guard.json',
    ])
      assert.equal(status(r, id), 'verified', `${id}\n${text(r)}`);
    assert.ok(!text(r).includes('server is honest'), 'a key from the operator’s own file carries no caveat');
    assert.equal(
      server.requests.filter((q) => q.includes('runner-keys')).length,
      0,
      'the registry is not consulted when --keys is given',
    );
  });

  it('with only the server’s registry it verifies, and says what that does not prove', async () => {
    const b = build();
    publish(b);
    const r = await verify(b.runId);
    assert.equal(r.exitCode, EXIT.ok, text(r));
    assert.match(
      text(r),
      /the server's own registry: this shows the evidence is intact, not that the server is honest/,
    );
    assert.ok(server.requests.some((q) => q.includes('/projects/shop/runner-keys?keyId=')));
  });

  it('saves the bundle, and the saved directory verifies offline with the same key file', async () => {
    const b = build();
    publish(b);
    const dir = join(tmp('saved-'), 'run');
    const online = await verify(b.runId, { keys: keysFile, save: dir });
    assert.equal(online.exitCode, EXIT.ok, text(online));
    server.requests.length = 0;
    const offline = await evidenceVerify({ target: dir, keys: keysFile, env: {} });
    assert.equal(offline.exitCode, EXIT.ok, text(offline));
    assert.equal(server.requests.length, 0, 'nothing was asked of the server');
    // A file edited in the saved directory is found.
    const verdictSha = b.manifest.documents[0].sha256;
    writeFileSync(join(dir, 'files', verdictSha), '{"verdict":"pass","edited":true}');
    const edited = await evidenceVerify({ target: dir, keys: keysFile, env: {} });
    assert.equal(edited.exitCode, EXIT.failed);
    assert.match(text(edited), /file verdict\.json.*the file was changed/);
  });
});

describe('evidence verify: what is wrong is found, and named', () => {
  it('a file whose bytes changed fails with both hashes', async () => {
    const b = build();
    const sha256 = b.manifest.documents[1].sha256;
    b.files.set(sha256, Buffer.from('{"schema":"vgate.criteria/1","tampered":true}'));
    publish(b);
    const r = await verify(b.runId, { keys: keysFile });
    assert.equal(r.exitCode, EXIT.failed);
    assert.equal(status(r, 'file coverage/criteria.json'), 'failed');
    assert.equal(status(r, 'files'), 'failed');
    assert.match(text(r), /the manifest says [0-9a-f]{64}.*the file was changed/);
  });

  it('a file the server no longer serves fails', async () => {
    const b = build();
    b.files.delete(b.manifest.artifacts[0].sha256);
    publish(b);
    const r = await verify(b.runId, { keys: keysFile });
    assert.equal(r.exitCode, EXIT.failed);
    assert.match(text(r), /junit\/playwright-api\.xml: the file is not served/);
  });

  it('a manifest edited after it was signed fails its signature', async () => {
    const b = build();
    b.bundle.manifest = { ...b.manifest, title: 'gate orders/local (edited)' };
    publish(b);
    const r = await verify(b.runId, { keys: keysFile });
    assert.equal(r.exitCode, EXIT.failed);
    assert.equal(status(r, 'manifest signature'), 'failed');
    assert.match(text(r), /Ed25519 signature verification failed/);
  });

  it('a signature byte flipped fails', async () => {
    const b = build();
    const digest = Buffer.from(b.bundle.signature.digest, 'base64');
    digest[0] ^= 1;
    b.bundle.signature = { ...b.bundle.signature, digest: digest.toString('base64') };
    publish(b);
    const r = await verify(b.runId, { keys: keysFile });
    assert.equal(status(r, 'manifest signature'), 'failed');
  });

  it('a signed document whose payload was changed fails its own signature even when the manifest was rebuilt around it', async () => {
    const b = build();
    // The document is altered and re-listed in a manifest that is signed again: only the document's signature betrays it.
    const original = JSON.parse(b.files.get(b.manifest.documents[0].sha256)!.toString());
    original.payload.verdict = 'fail';
    const altered = Buffer.from(JSON.stringify(original));
    const doc = b.manifest.documents[0];
    b.files.delete(doc.sha256);
    b.files.set(sha(altered), altered);
    doc.sha256 = sha(altered);
    doc.size = altered.length;
    const resigned = signEvidence(b.manifest, { key: runner.privateKey, keyId: KEY_ID, signedAt: SIGNED });
    b.bundle.signature = resigned.signature;
    b.bundle.upload = null;
    publish(b);
    const r = await verify(b.runId, { keys: keysFile });
    assert.equal(r.exitCode, EXIT.failed);
    assert.equal(status(r, 'manifest signature'), 'verified');
    assert.equal(status(r, 'signature verdict.json'), 'failed');
  });

  it('a wrong key fails; no key at all is "not verifiable", never verified', async () => {
    const b = build();
    publish(b);
    const other = join(tmp('keys-'), 'other.json');
    writeFileSync(other, JSON.stringify({ keys: [runnerKey({ publicKey: pair().publicKey })] }));
    const wrong = await verify(b.runId, { keys: other });
    assert.equal(wrong.exitCode, EXIT.failed);
    assert.equal(status(wrong, 'manifest signature'), 'failed');
    const empty = join(tmp('keys-'), 'empty.json');
    writeFileSync(empty, JSON.stringify({ keys: [] }));
    const none = await verify(b.runId, { keys: empty });
    assert.equal(none.exitCode, EXIT.failed);
    assert.equal(status(none, 'manifest signature'), 'not verifiable');
    assert.equal(status(none, 'upload signature'), 'not verifiable');
    assert.match(text(none), /no public key for ed25519:runner-one in the --keys file/);
    // Offline without any key source, the same.
    const dir = join(tmp('saved-'), 'run');
    await verify(b.runId, { keys: keysFile, save: dir });
    const bare = await evidenceVerify({ target: dir, env: {} });
    assert.equal(status(bare, 'manifest signature'), 'not verifiable');
  });

  it('a revoked key fails when the evidence is from after the revocation, not when it is from before', async () => {
    const b = build();
    publish(b);
    const revokedBefore = join(tmp('keys-'), 'revoked.json');
    writeFileSync(revokedBefore, JSON.stringify({ keys: [runnerKey({ revokedAt: '2026-12-10T09:00:00.000Z' })] }));
    const r = await verify(b.runId, { keys: revokedBefore });
    assert.equal(r.exitCode, EXIT.failed);
    assert.match(text(r), /verifies with ed25519:runner-one, but the key was revoked at 2026-12-10T09:00:00.000Z/);
    const revokedAfter = join(tmp('keys-'), 'later.json');
    writeFileSync(revokedAfter, JSON.stringify({ keys: [runnerKey({ revokedAt: '2026-12-11T00:00:00.000Z' })] }));
    assert.equal((await verify(b.runId, { keys: revokedAfter })).exitCode, EXIT.ok);
    const expired = join(tmp('keys-'), 'expired.json');
    writeFileSync(expired, JSON.stringify({ keys: [runnerKey({ notAfter: '2026-12-10T09:30:00.000Z' })] }));
    assert.match(text(await verify(b.runId, { keys: expired })), /after the key expired/);
    const notYet = join(tmp('keys-'), 'notyet.json');
    writeFileSync(notYet, JSON.stringify({ keys: [runnerKey({ notBefore: '2026-12-11T00:00:00.000Z' })] }));
    assert.match(text(await verify(b.runId, { keys: notYet })), /before the key was valid/);
  });

  it('HMAC-signed evidence is not independently verifiable, and exits 1', async () => {
    const b = build({ hmacVerdict: true });
    publish(b);
    const r = await verify(b.runId, { keys: keysFile });
    assert.equal(r.exitCode, EXIT.failed);
    assert.equal(status(r, 'signature verdict.json'), 'not verifiable');
    assert.match(text(r), /HMAC-SHA256.*only the holder of the secret can check it/);
    assert.equal(status(r, 'manifest signature'), 'verified');
    assert.match(r.summary, /0 failed, 1 not verifiable/);
  });

  it('a verdict not bound to the commit, the service or a clean tree is not verified', async () => {
    const other = build({ verdict: { commit: { sha: 'd'.repeat(40), dirty: false, fingerprint: 'f'.repeat(64) } } });
    publish(other);
    const r1 = await verify(other.runId, { keys: keysFile });
    assert.equal(r1.exitCode, EXIT.failed);
    assert.match(text(r1), /computed on commit dddddddddddd, the bundle says c0ffee000000/);
    const wrongService = build({ verdict: { service: 'payments' } });
    publish(wrongService);
    assert.match(
      text(await verify(wrongService.runId, { keys: keysFile })),
      /about service payments, the bundle says orders/,
    );
    const dirty = build({ verdict: { commit: { sha: COMMIT, dirty: true, fingerprint: 'f'.repeat(64) } } });
    publish(dirty);
    const r3 = await verify(dirty.runId, { keys: keysFile });
    assert.equal(status(r3, 'binding verdict.json'), 'not verifiable');
    assert.match(text(r3), /uncommitted changes/);
    const outsideGit = build({ manifest: { commit: { sha: null, dirty: false } } });
    publish(outsideGit);
    assert.equal(status(await verify(outsideGit.runId, { keys: keysFile }), 'binding verdict.json'), 'not verifiable');
    const lies = build({ verdict: { verdict: 'fail' } });
    publish(lies);
    assert.match(
      text(await verify(lies.runId, { keys: keysFile })),
      /the document says fail \(failed\), the bundle was filed as passed/,
    );
  });

  it('the upload signature: kept and verified, absent, from another key, or forged', async () => {
    const none = build({ withUpload: false });
    publish(none);
    const r1 = await verify(none.runId, { keys: keysFile });
    assert.equal(status(r1, 'upload signature'), 'not verifiable');
    assert.match(text(r1), /did not keep the runner's upload signature/);
    const swapped = build();
    swapped.bundle.upload = { ...swapped.bundle.upload, keyId: 'ed25519:someone-else' };
    publish(swapped);
    assert.match(
      text(await verify(swapped.runId, { keys: keysFile })),
      /the upload was signed by ed25519:someone-else, the manifest by ed25519:runner-one/,
    );
    const forged = build();
    forged.bundle.upload = { ...forged.bundle.upload, date: '2026-12-10T10:05:00.000Z' };
    publish(forged);
    const r3 = await verify(forged.runId, { keys: keysFile });
    assert.equal(status(r3, 'upload signature'), 'failed');
  });

  it('a manual upload has no runner signature: not verifiable', async () => {
    const b = build({ origin: 'manual', kind: 'manual', manifest: { kind: 'manual' } });
    publish(b);
    const r = await verify(b.runId, { keys: keysFile });
    assert.equal(r.exitCode, EXIT.failed);
    assert.equal(status(r, 'manifest signature'), 'not verifiable');
    assert.match(text(r), /a person's upload, not signed by a runner/);
  });

  it('an invalid manifest fails at once', async () => {
    const b = build();
    b.bundle.manifest = { ...b.manifest, schema: 'something' };
    publish(b);
    const r = await verify(b.runId, { keys: keysFile });
    assert.equal(r.exitCode, EXIT.failed);
    assert.equal(status(r, 'manifest'), 'failed');
  });
});

describe('evidence verify: the call', () => {
  it('is not ready without a token or when the run is unknown, and never prints the token', async () => {
    const b = build();
    publish(b);
    const none = await evidenceVerify({ target: b.runId, server: server.url, env: {}, retry: FAST });
    assert.equal(none.exitCode, EXIT.notReady);
    assert.match(none.summary, /no read token/);
    const missing = await verify(randomUUID(), { keys: keysFile });
    assert.equal(missing.exitCode, EXIT.notReady);
    assert.match(missing.summary, /HTTP 404/);
    const bad = await verify(b.runId, { token: `vgr_${'X'.repeat(43)}` });
    assert.equal(bad.exitCode, EXIT.notReady);
    assert.equal(bad.summary.includes('vgr_XXXX'), false);
    const down = await evidenceVerify({
      target: b.runId,
      server: 'http://127.0.0.1:1',
      token: READ_TOKEN,
      env: {},
      retry: FAST,
    });
    assert.equal(down.exitCode, EXIT.notReady);
  });

  it('refuses a call that is wrong', async () => {
    await assert.rejects(evidenceVerify({ env: {} }), UsageError);
    await assert.rejects(evidenceVerify({ target: tmp('empty-'), env: {} }), /no bundle\.json/);
    await assert.rejects(evidenceVerify({ target: randomUUID(), replay: true, env: {} }), /--replay needs --repo/);
    await assert.rejects(evidenceVerify({ target: randomUUID(), repo: '/x', env: {} }), /--repo belongs to --replay/);
    const bad = join(tmp('keys-'), 'bad.json');
    writeFileSync(bad, '{"nothing":1}');
    await assert.rejects(evidenceVerify({ target: randomUUID(), keys: bad, env: {} }), /no "keys" list/);
    writeFileSync(bad, '{"keys":[{"keyId":"a","publicKey":"k","revokedAt":"never"}]}');
    await assert.rejects(evidenceVerify({ target: randomUUID(), keys: bad, env: {} }), /invalid revokedAt/);
    assert.deepEqual(
      loadKeys(keysFile).map((k) => k.keyId),
      [KEY_ID],
    );
  });

  it('keyProblem: validity window and revocation, by signing time and by receipt', () => {
    const k = runnerKey({
      notBefore: '2026-01-01T00:00:00.000Z',
      notAfter: '2026-06-01T00:00:00.000Z',
      revokedAt: '2026-03-01T00:00:00.000Z',
    });
    assert.equal(keyProblem(k, '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:01.000Z'), undefined);
    assert.match(keyProblem(k, '2026-02-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')!, /revoked/);
    assert.match(keyProblem(k, '2025-12-01T00:00:00.000Z', '2025-12-01T00:00:00.000Z')!, /before the key was valid/);
    assert.match(keyProblem(k, 'not a time', undefined)!, /no valid signing time/);
  });
});

describe('evidence verify --replay', () => {
  let repo: string;
  let commit: string;
  beforeEach(() => {
    repo = tmp('repo-');
    const git = (...args: string[]) =>
      spawnSync('git', ['-C', repo, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@e.test',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@e.test',
        },
      });
    git('init', '-q');
    writeFileSync(join(repo, 'README.md'), 'hello\n');
    git('add', '.');
    git('commit', '-q', '-m', 'one');
    commit = git('rev-parse', 'HEAD').stdout.trim();
  });

  const facts = (b: Built): FactSource => ({
    verdict: JSON.parse(b.files.get(b.manifest.documents[0].sha256)!.toString()).payload,
    criteria: JSON.parse(b.files.get(b.manifest.documents[1].sha256)!.toString()),
    junit: [b.files.get(b.manifest.artifacts[0].sha256)!.toString()],
  });
  const replayer =
    (make: (b: Built) => FactSource | Error, seen: { root?: string; service?: string; head?: string }[] = []) =>
    (b: Built): Replayer => ({
      // eslint-disable-next-line @typescript-eslint/require-await -- the Replayer interface is async
      async run(input) {
        seen.push({
          root: input.root,
          service: input.service,
          head: spawnSync('git', ['-C', input.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(),
        });
        const made = make(b);
        if (made instanceof Error) throw made;
        return made;
      },
    });
  const replayOf = (
    b: Built,
    make: (b: Built) => FactSource | Error,
    extra: Record<string, unknown> = {},
    seen?: any[],
  ) =>
    verify(b.runId, {
      keys: keysFile,
      replay: true,
      repo,
      version: '1.9.0',
      replayer: replayer(make, seen)(b),
      ...extra,
    });

  it('the same facts: every replay check verified, run in a clone at the run’s commit, the repo untouched', async () => {
    const b = build({
      manifest: { commit: { sha: commit, branch: 'main', dirty: false } },
      verdict: { commit: { sha: commit, dirty: false, fingerprint: 'f'.repeat(64) } },
    });
    publish(b);
    const seen: any[] = [];
    const r = await replayOf(b, facts, {}, seen);
    assert.equal(r.exitCode, EXIT.ok, text(r));
    for (const id of ['replay verdict', 'replay steps', 'replay tests', 'replay criteria'])
      assert.equal(status(r, id), 'verified', id);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].head, commit);
    assert.equal(seen[0].service, 'orders');
    assert.notEqual(seen[0].root, repo, 'the gate ran in a clone, never in the repository the user pointed to');
    assert.equal(spawnSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).stdout, '');
  });

  it('different facts: a test that failed in the replay, a criterion that is not passed, a step that fails', async () => {
    const b = build({
      manifest: { commit: { sha: commit, branch: 'main', dirty: false } },
      verdict: { commit: { sha: commit, dirty: false, fingerprint: 'f'.repeat(64) } },
    });
    publish(b);
    const r = await replayOf(b, (x) => {
      const f = facts(x);
      return {
        ...f,
        verdict: {
          ...f.verdict,
          verdict: 'fail',
          steps: [
            { name: 'test', status: 'fail' },
            { name: 'coverage', status: 'pass' },
          ],
        },
        criteria: { stories: [{ criteria: [{ id: 'CHECKOUT-AC1', state: 'failed' }] }] },
        junit: [
          '<testsuites><testsuite><testcase classname="orders.spec.ts" name="creates an order"/><testcase classname="orders.spec.ts" name="refunds twice"><failure message="x"/></testcase></testsuite></testsuites>',
        ],
      };
    });
    assert.equal(r.exitCode, EXIT.failed);
    assert.match(text(r), /tests orders\.spec\.ts::refunds twice: the evidence says pass, the replay fail/);
    assert.match(text(r), /criteria CHECKOUT-AC1: the evidence says passed, the replay failed/);
    assert.match(text(r), /steps test: the evidence says pass, the replay fail/);
    assert.match(text(r), /verdict verdict: the evidence says pass, the replay fail/);
    assert.equal(status(r, 'replay tests'), 'failed');
  });

  it('a guard finding that is missing from the replay is a difference', async () => {
    const b = build({
      withGuard: true,
      manifest: { commit: { sha: commit, branch: 'main', dirty: false } },
      verdict: { commit: { sha: commit, dirty: false, fingerprint: 'f'.repeat(64) } },
    });
    publish(b);
    const guarded = await replayOf(b, (x) => ({ ...facts(x), guard: { findings: [] } }));
    assert.equal(guarded.exitCode, EXIT.failed);
    assert.match(
      text(guarded),
      /guard finding test-deleted services\/orders\/tests\/a\.spec\.ts: the evidence says finding, the replay nothing/,
    );
  });

  it('a different vgate version, a commit the repository lacks, a failing gate: not verifiable, with the reason', async () => {
    const b = build({
      manifest: { commit: { sha: commit, branch: 'main', dirty: false } },
      verdict: { commit: { sha: commit, dirty: false, fingerprint: 'f'.repeat(64) } },
    });
    publish(b);
    const version = await replayOf(b, facts, { version: '1.8.0' });
    assert.equal(status(version, 'replay'), 'not verifiable');
    assert.match(text(version), /made by vgate 1\.9\.0, this is 1\.8\.0/);
    const lacking = build();
    publish(lacking);
    assert.match(text(await replayOf(lacking, facts)), /commit c0ffee000000 is not in/);
    const crashed = await replayOf(b, () => new Error('vgate up failed: no docker'));
    assert.equal(status(crashed, 'replay'), 'not verifiable');
    assert.match(text(crashed), /the gate could not be run again: vgate up failed: no docker/);
  });

  it('a repository with uncommitted changes, or that is not a repository, is refused (exit 3)', async () => {
    const b = build({ manifest: { commit: { sha: commit, branch: 'main', dirty: false } } });
    publish(b);
    writeFileSync(join(repo, 'README.md'), 'edited\n');
    const dirty = await replayOf(b, facts);
    assert.equal(dirty.exitCode, EXIT.notReady);
    assert.match(dirty.summary, /uncommitted changes: replay needs a clean checkout/);
    const plain = tmp('plain-');
    mkdirSync(join(plain, 'x'));
    const notGit = await replayOf(b, facts, { repo: join(plain, 'x') });
    assert.equal(notGit.exitCode, EXIT.notReady);
    assert.match(notGit.summary, /is not a git checkout/);
  });

  it('only a gate run on a commit can be replayed', async () => {
    const b = build({ kind: 'guard', manifest: { kind: 'guard' } });
    publish(b);
    assert.equal(status(await replayOf(b, facts), 'replay'), 'not verifiable');
  });

  it('factsOf reads steps, tests, criteria and guard findings and nothing timed', () => {
    const f = factsOf({
      verdict: {
        verdict: 'pass',
        complete: true,
        durationMs: 1234,
        steps: [{ name: 'test', status: 'pass', durationMs: 5 }],
      },
      criteria: { stories: [{ criteria: [{ id: 'A-AC1', state: 'passed' }] }] },
      guard: { findings: [{ rule: 'r', file: 'f', detail: 'varies' }] },
      junit: ['<testsuites><testsuite><testcase classname="a.spec.ts" name="t" time="9.1"/></testsuite></testsuites>'],
    });
    assert.deepEqual(f, {
      verdict: { verdict: 'pass', complete: 'true' },
      steps: { test: 'pass' },
      tests: { 'a.spec.ts::t': 'pass' },
      criteria: { 'A-AC1': 'passed' },
      guard: { 'r f': 'finding' },
    });
  });
});
