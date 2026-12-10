import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { readProject } from '../framework/project.ts';
import { signEvidence } from '../packages/verification/signing.ts';
import { changeIdOf, type BundleManifest } from '../packages/schema/bundle.ts';
import { CRITERIA_SCHEMA, type CriteriaDocument } from '../packages/schema/criteria.ts';
import { manifestJourney, type JourneyVerdictBlock } from '../packages/schema/journey.ts';
import { startFakeServer, type FakeServer } from './fake-vgate-server.ts';
import { EXIT, UsageError } from './output.ts';
import {
  bundleId,
  changeContext,
  ciContext,
  cleanTitle,
  fullSha,
  githubEvent,
  isJunit,
  outcomeFor,
  parseCost,
  revertOf,
  testOfFolder,
  testsOfAttachments,
  collect,
  mediaTypeOf,
  prepare,
  push,
  testResultKind,
  upload,
  verifiedStream,
  type PushedBundle,
} from './push.ts';
import { BodyError, enroll, httpRequest, loadCredentials, signedRequestHeaders } from './runner.ts';

const FAST = { attempts: 3, baseMs: 1, maxMs: 5 };
const dirs: string[] = [];
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

let server: FakeServer;
before(async () => {
  server = await startFakeServer();
});
after(() => server.close());
beforeEach(() => {
  // Every test starts from a server that holds no blobs, so each one shows what it uploads.
  server.faults.length = 0;
  server.blobs.clear();
  server.puts.clear();
  // Bundle ids are derived from the document: the same fixture in two tests names the same bundle.
  server.bundles.clear();
});

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const COMMIT = '3e895a6f00c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5';
/** What GITHUB_SHA / CI_COMMIT_SHA hold: a full commit id. */
const CI_SHA = `abcdef1234567${'0'.repeat(27)}`;

function verdict(word: 'pass' | 'fail' = 'pass') {
  return {
    schema: 'vgate.verdict/1',
    service: 'example-orders',
    environment: 'local',
    verdict: word,
    complete: true,
    startedAt: '2026-11-29T10:00:00.000Z',
    durationMs: 61_500,
    expectations: {},
    commit: { sha: COMMIT, dirty: true, fingerprint: 'f'.repeat(64) },
    steps: [
      {
        name: 'test',
        status: word,
        exitCode: word === 'pass' ? 0 : 1,
        durationMs: 60_000,
        log: 'reports/gate/test.log',
      },
      { name: 'lint', status: 'pass', exitCode: 0, durationMs: 1_000, log: 'reports/gate/lint.log' },
    ],
    tests: { total: 12, failed: word === 'pass' ? 0 : 2, skipped: 0, knownFailures: [], failures: [] },
    sandbox: { kind: 'script', sealed: false, outbound: [] },
    evidence: {},
  };
}

const SAME = 'the same bytes in two places';
/** A project whose reports hold a gate run (verdict, JUnit, screenshots, video, trace, logs, UI, coverage) and a guard report. */
function fixture(options: { signedVerdict?: boolean; word?: 'pass' | 'fail' } = {}) {
  const root = tmp('vgate-push-');
  writeFileSync(join(root, 'vgate.yaml'), 'version: 0.3.0\nservicesDir: services\n');
  const reports = join(root, 'reports');
  const put = (rel: string, content: string | Buffer) => {
    mkdirSync(dirname(join(reports, rel)), { recursive: true });
    writeFileSync(join(reports, rel), content);
  };
  const doc = verdict(options.word);
  put(
    'verdict.json',
    `${JSON.stringify(options.signedVerdict ? signEvidence(doc, { key: 'hmac-secret-of-the-ci', keyId: 'ci-verdict' }) : doc, null, 2)}\n`,
  );
  put('junit/playwright-api.xml', '<testsuites tests="12"/>');
  put('junit/notes.txt', 'not junit');
  put('test-results/orders-create-chromium/test-failed-1.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]));
  put('test-results/orders-create-chromium/video.webm', Buffer.from('webm'));
  put('test-results/orders-create-chromium/trace.zip', Buffer.from('PK trace'));
  put('test-results/orders-create-chromium/error-context.md', '# context');
  put('gate/test.log', SAME);
  put('gate/lint.log', 'lint ok');
  put('ui/home.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]));
  put('ui/findings.jsonl', '{}');
  put('coverage/coverage.md', SAME);
  // The log check's masked findings go; the raw capture and the values it searches for never do (docs/logs.md).
  put('logs/findings.jsonl', '{"service":"example-orders","detector":"pan","masked":"411111******1111"}\n');
  put('logs/example-orders/app.log', 'raw capture: 4111111111111111\n');
  put('logs/example-orders/secrets.json', '{"values":[]}');
  put('stack/example-orders.build', 'not evidence');
  put(
    'guard.json',
    JSON.stringify({
      schema: 'vgate.guard/1',
      service: 'example-orders',
      base: 'origin/main',
      head: { sha: COMMIT, dirty: false, fingerprint: 'e'.repeat(64) },
      decision: 'needs-human',
      findings: [{ rule: 'tests', file: 'x' }],
      info: [],
    }),
  );
  // Symlinks are never followed: neither to a file outside nor to a directory outside.
  const outside = tmp('vgate-outside-');
  writeFileSync(join(outside, 'secret.png'), 'outside the reports');
  symlinkSync(join(outside, 'secret.png'), join(reports, 'test-results', 'orders-create-chromium', 'link.png'));
  symlinkSync(outside, join(reports, 'ui', 'outside'));
  return { root, reports, project: readProject(root) };
}

async function enrolled(project = 'example-shop') {
  const configDir = tmp('vgate-push-cfg-');
  const token = `tok-${Math.random().toString(36).slice(2)}`;
  server.tokens.set(token, project);
  const result = await enroll({ server: server.url, token, printEnv: false, configDir, env: {}, retry: FAST });
  assert.equal(result.exitCode, EXIT.ok, result.summary);
  return configDir;
}

const GITHUB_PR = {
  GITHUB_ACTIONS: 'true',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'acme/shop',
  GITHUB_RUN_ID: '777',
  GITHUB_JOB: 'gate',
  GITHUB_REF: 'refs/pull/42/merge',
  GITHUB_HEAD_REF: 'feat/orders',
  GITHUB_SHA: CI_SHA,
};

const bundlesOf = (data: unknown) => (data as { bundles: PushedBundle[] }).bundles;
const manifestOf = (id: string) => server.bundles.get(id)!.manifest;

describe('push: a gate run and a guard report', () => {
  it('sends one signed bundle per document, with exactly its files, each blob once', async () => {
    const { project, reports } = fixture();
    const configDir = await enrolled();
    const result = await push(project, {
      dryRun: false,
      configDir,
      env: GITHUB_PR,
      retry: FAST,
      buildDigest: 'sha256:' + 'd'.repeat(64),
    });
    assert.equal(result.exitCode, EXIT.ok, `${result.summary}\n${(result.text ?? []).join('\n')}`);
    const bundles = bundlesOf(result.data);
    assert.deepEqual(bundles.map((b) => b.kind).sort(), ['gate', 'guard']);

    const gate = bundles.find((b) => b.kind === 'gate')!;
    assert.equal(gate.url, `${server.url}/projects/example-shop/runs/${gate.runId}`);
    const m = manifestOf(gate.id);
    assert.equal(server.bundles.get(gate.id)!.state, 'complete');
    const { documents, artifacts, id, ...head } = m;
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(head, {
      schema: 'vgate.bundle/1',
      project: 'example-shop',
      service: 'example-orders',
      stage: 'pr',
      kind: 'gate',
      title: 'gate example-orders/local',
      outcome: 'passed',
      verdict: 'pass',
      summary: 'GATE PASSED example-orders/local: 2 steps passed; 12 tests passed (61.5s)',
      commit: { sha: COMMIT, dirty: true, branch: 'feat/orders' },
      change: { id: 'pr-42' },
      pullRequest: { number: 42, url: 'https://github.com/acme/shop/pull/42' },
      build: { digest: 'sha256:' + 'd'.repeat(64) },
      ci: {
        provider: 'github',
        runUrl: 'https://github.com/acme/shop/actions/runs/777',
        job: 'gate',
        sha: CI_SHA,
      },
      startedAt: '2026-11-29T10:00:00.000Z',
      finishedAt: '2026-11-29T10:01:01.500Z',
      vgateVersion: 'dev',
    } satisfies Omit<BundleManifest, 'documents' | 'artifacts' | 'id'>);
    const verdictBytes = readFileSync(join(reports, 'verdict.json'));
    assert.deepEqual(documents, [
      {
        path: 'verdict.json',
        sha256: sha(verdictBytes),
        size: verdictBytes.length,
        mediaType: 'application/json',
        schema: 'vgate.verdict/1',
      },
    ]);
    assert.deepEqual(
      artifacts.map((a) => [a.path, a.kind, a.mediaType]),
      [
        ['junit/playwright-api.xml', 'junit', 'application/xml'],
        ['test-results/orders-create-chromium/error-context.md', 'other', 'text/markdown'],
        ['test-results/orders-create-chromium/test-failed-1.png', 'screenshot', 'image/png'],
        ['test-results/orders-create-chromium/trace.zip', 'trace', 'application/zip'],
        ['test-results/orders-create-chromium/video.webm', 'video', 'video/webm'],
        ['gate/lint.log', 'log', 'text/plain; charset=utf-8'],
        ['gate/test.log', 'log', 'text/plain; charset=utf-8'],
        ['ui/findings.jsonl', 'other', 'text/plain; charset=utf-8'],
        ['ui/home.png', 'screenshot', 'image/png'],
        ['coverage/coverage.md', 'report', 'text/markdown'],
        ['logs/findings.jsonl', 'report', 'text/plain; charset=utf-8'],
      ],
    );
    for (const a of artifacts) {
      const bytes = readFileSync(join(reports, a.path));
      assert.equal(a.sha256, sha(bytes), a.path);
      assert.equal(a.size, bytes.length, a.path);
      assert.deepEqual(server.blobs.get(a.sha256), bytes, `${a.path} stored byte for byte`);
    }
    // Two files with the same bytes are one blob, uploaded once.
    assert.equal(server.puts.get(sha(SAME)), 1);
    for (const [hash, count] of server.puts) assert.equal(count, 1, `blob ${hash} uploaded ${count} times`);

    const guard = manifestOf(bundles.find((b) => b.kind === 'guard')!.id);
    assert.equal(guard.title, 'guard example-orders');
    assert.equal(guard.verdict, 'needs-human');
    assert.equal(guard.outcome, 'attention');
    assert.deepEqual(guard.commit, { sha: COMMIT, dirty: false, branch: 'feat/orders' });
    assert.deepEqual(guard.artifacts, []);
    assert.match(guard.summary, /GUARD needs-human example-orders vs origin\/main: 1 finding/);
  });

  it('never follows a symlink: neither the linked file nor the linked directory is read', async () => {
    const { project } = fixture();
    const configDir = await enrolled();
    const result = await push(project, { dryRun: false, configDir, env: {}, retry: FAST });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    const all = bundlesOf(result.data).flatMap((b) => [...manifestOf(b.id).documents, ...manifestOf(b.id).artifacts]);
    assert.ok(!all.some((f) => /link\.png|outside|secret/.test(f.path)), JSON.stringify(all.map((f) => f.path)));
    assert.ok(![...server.blobs.values()].some((b) => b.toString() === 'outside the reports'));
    const skipped = (result.data as { skipped: string[] }).skipped;
    assert.ok(skipped.some((s) => s.startsWith('test-results/orders-create-chromium/link.png (a symlink')));
    assert.ok(skipped.some((s) => s.startsWith('ui/outside (a symlink')));
  });

  it('uploads only the blobs the server lacks', async () => {
    const { project, reports } = fixture();
    const configDir = await enrolled();
    // The server already holds the screenshot from an earlier run.
    const shot = readFileSync(join(reports, 'test-results/orders-create-chromium/test-failed-1.png'));
    server.blobs.set(sha(shot), shot);
    const logBefore = server.log.length;
    const result = await push(project, { dryRun: false, configDir, env: {}, retry: FAST, kind: 'gate' });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    assert.equal(server.puts.has(sha(shot)), false, 'the screenshot the server holds is not sent again');
    const putPaths = server.log.slice(logBefore).filter((r) => r.method === 'PUT');
    assert.ok(!putPaths.some((r) => r.path.endsWith(sha(shot))));
    const [gate] = bundlesOf(result.data);
    const distinct = new Set([...manifestOf(gate.id).documents, ...manifestOf(gate.id).artifacts].map((f) => f.sha256));
    assert.ok((gate.uploaded ?? 0) < distinct.size);
    assert.equal(putPaths.length, gate.uploaded);
  });
});

describe('push: the server refuses, fails or is gone', () => {
  it('retries a 5xx and a dropped connection, then succeeds', async () => {
    const { project } = fixture();
    const configDir = await enrolled();
    server.faults.push({ method: 'POST', path: '/api/v1/bundles', status: 503, times: 1 });
    server.faults.push({ method: 'PUT', path: '/blobs/', drop: true, times: 1 });
    server.faults.push({ method: 'POST', path: '/complete', status: 502, times: 1 });
    const logBefore = server.log.length;
    const result = await push(project, { dryRun: false, configDir, env: {}, retry: FAST, kind: 'gate' });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    const log = server.log.slice(logBefore);
    assert.deepEqual(
      log.filter((r) => r.path === '/api/v1/bundles').map((r) => r.status),
      [503, 201],
    );
    assert.ok(log.some((r) => r.method === 'PUT' && r.status === 0));
    assert.deepEqual(
      log.filter((r) => r.path.endsWith('/complete')).map((r) => r.status),
      [502, 200],
    );
    assert.equal(server.faults.length, 0);
  });

  it('a 4xx is the answer: not retried, exit 1, naming the bundle and the reason', async () => {
    const { project } = fixture();
    const configDir = await enrolled();
    server.faults.push({
      method: 'POST',
      path: '/api/v1/bundles',
      status: 422,
      body: { error: 'unprocessable', message: 'the manifest is not valid', details: ['stage is not valid'] },
    });
    const logBefore = server.log.length;
    const result = await push(project, { dryRun: false, configDir, env: {}, retry: FAST, kind: 'gate' });
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(
      result.summary,
      /gate example-orders\/local: the server refused the manifest: HTTP 422: the manifest is not valid \(unprocessable\): stage is not valid/,
    );
    assert.equal(server.log.slice(logBefore).filter((r) => r.path === '/api/v1/bundles').length, 1);
    const [gate] = bundlesOf(result.data);
    assert.ok(gate.error);
    assert.ok((result.text ?? []).some((l) => l.includes(`bundle ${gate.id}`)));
  });

  it('a manifest for another project is refused by the server (exit 1)', async () => {
    const { project } = fixture();
    const configDir = await enrolled('example-shop');
    const result = await push(project, {
      dryRun: false,
      configDir,
      env: {},
      retry: FAST,
      project: 'someone-else',
      kind: 'guard',
    });
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(
      result.summary,
      /HTTP 403: this runner belongs to project example-shop, not someone-else \(forbidden\)/,
    );
  });

  it('an unreachable server is exit 3, after the retries', async () => {
    const { project } = fixture();
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const result = await push(project, {
      dryRun: false,
      configDir: tmp('vgate-push-cfg-'),
      env: {
        VGATE_SERVER: 'http://127.0.0.1:1',
        VGATE_RUNNER_KEY_ID: 'k',
        VGATE_RUNNER_KEY: key,
        VGATE_PROJECT_SLUG: 'example-shop',
      },
      retry: FAST,
    });
    assert.equal(result.exitCode, EXIT.notReady);
    assert.match(result.summary, /cannot be reached/);
  });

  it('without credentials nothing is sent (exit 3)', async () => {
    const { project } = fixture();
    const logBefore = server.log.length;
    const result = await push(project, { dryRun: false, configDir: tmp('vgate-push-cfg-'), env: {}, retry: FAST });
    assert.equal(result.exitCode, EXIT.notReady);
    assert.match(result.summary, /no runner credentials/);
    assert.equal(server.log.length, logBefore);
  });
});

describe('push: what it reads', () => {
  it('a signed-envelope document is read through its payload, and uploaded byte for byte', async () => {
    const { project, reports } = fixture({ signedVerdict: true, word: 'fail' });
    const configDir = await enrolled();
    const result = await push(project, { dryRun: false, configDir, env: {}, retry: FAST, kind: 'gate' });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    const m = manifestOf(bundlesOf(result.data)[0].id);
    assert.equal(m.verdict, 'fail');
    assert.equal(m.outcome, 'failed');
    assert.equal(m.service, 'example-orders');
    assert.match(m.summary, /^GATE FAILED example-orders\/local: test failed; 2 of 12 tests failed/);
    const bytes = readFileSync(join(reports, 'verdict.json'));
    assert.match(bytes.toString(), /"signature"/);
    assert.equal(m.documents[0].sha256, sha(bytes));
    assert.deepEqual(server.blobs.get(m.documents[0].sha256), bytes);
  });

  it('--dry-run shows every manifest and contacts no server, with no credentials at all', async () => {
    const { project } = fixture();
    const logBefore = server.log.length;
    const result = await push(project, {
      dryRun: true,
      configDir: tmp('vgate-push-cfg-'),
      env: {},
      project: 'example-shop',
    });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    assert.equal(server.log.length, logBefore);
    assert.match(result.summary, /Dry run: 2 bundles would be pushed to project example-shop; nothing was sent/);
    const { manifests } = result.data as { manifests: Array<{ manifest: BundleManifest; problems: string[] }> };
    assert.deepEqual(
      manifests.map((x) => x.problems),
      [[], []],
    );
    const text = (result.text ?? []).join('\n');
    assert.match(text, /gate example-orders\/local: passed \(pass\), 12 files/);
    assert.match(text, /screenshot\s+test-results\/orders-create-chromium\/test-failed-1\.png/);
    assert.match(text, /guard example-orders: attention \(needs-human\), 1 file/);
  });

  it('--kind and --service select the documents; nothing left is exit 0 with a message', async () => {
    const { project } = fixture();
    const guardOnly = await push(project, { dryRun: true, env: {}, configDir: tmp('c-'), kind: 'guard' });
    assert.deepEqual(
      (guardOnly.data as { manifests: Array<{ manifest: BundleManifest }> }).manifests.map((x) => x.manifest.kind),
      ['guard'],
    );
    const none = await push(project, { dryRun: true, env: {}, configDir: tmp('c-'), service: 'example-payments' });
    assert.equal(none.exitCode, EXIT.ok);
    assert.match(none.summary, /Nothing to push: no vgate evidence for example-payments/);
    await assert.rejects(push(project, { dryRun: true, env: {}, kind: 'deploy' }), UsageError);
    await assert.rejects(push(project, { dryRun: true, env: {}, stage: 'Prod' }), UsageError);
  });

  it("credentials from the environment carry no project: the server names the runner's", async () => {
    const { project } = fixture();
    const configDir = await enrolled('acme-web');
    const stored = JSON.parse(readFileSync(join(configDir, `${new URL(server.url).host}.json`), 'utf8')) as Record<
      string,
      string
    >;
    const result = await push(project, {
      dryRun: false,
      configDir: tmp('vgate-push-cfg-'),
      env: {
        VGATE_SERVER: server.url,
        VGATE_RUNNER_KEY_ID: stored.keyId,
        VGATE_RUNNER_KEY: Buffer.from(stored.privateKeyPem).toString('base64'),
        VGATE_STAGE: 'sit',
      },
      retry: FAST,
      kind: 'guard',
    });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    const m = manifestOf(bundlesOf(result.data)[0].id);
    assert.equal(m.project, 'acme-web');
    assert.equal(m.stage, 'sit');
  });

  it('documents of every kind, exactly where vgate writes them, with their companion reports', () => {
    const root = tmp('vgate-push-kinds-');
    const write = (rel: string, value: unknown) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), typeof value === 'string' ? value : JSON.stringify(value));
    };
    const tree = { sha: COMMIT, dirty: false, fingerprint: null };
    write('decision.json', {
      schema: 'vgate.decision/1',
      decision: 'blocked',
      reasons: ['gate failed'],
      base: 'origin/main',
      head: COMMIT,
    });
    write('decision.md', '# decision');
    write('resources.json', {
      schema: 'vgate.resources/1',
      service: 'api',
      verdict: 'regressed',
      reasons: ['p95 up'],
      commit: tree,
      startedAt: '2026-11-29T10:00:00Z',
      durationMs: 1,
    });
    write('resources.md', '# resources');
    for (const kind of ['load', 'dast', 'invariants'] as const) {
      write(`${kind}.json`, {
        schema: `vgate.${kind}/1`,
        kind,
        service: 'api',
        environment: 'local',
        sealed: true,
        verdict: 'pass',
        reasons: [],
        findings: [],
        details: {},
        commit: tree,
        startedAt: '2026-11-29T10:00:00Z',
        durationMs: 1,
      });
      write(`${kind}.md`, `# ${kind}`);
    }
    write('mutation.json', {
      schema: 'vgate.mutation/1',
      service: 'api',
      verdict: 'below',
      reasons: [],
      counts: { score: 0.5 },
      commit: tree,
      startedAt: '2026-11-29T10:00:00Z',
      durationMs: 1,
    });
    write('migrations.json', {
      schema: 'vgate.migrations/1',
      service: 'api',
      verdict: 'safe',
      reasons: [],
      commit: tree,
      startedAt: '2026-11-29T10:00:00Z',
      durationMs: 1,
    });
    write('smoke.json', {
      schema: 'vgate.verdict/1',
      kind: 'deployed',
      service: 'api',
      environment: 'staging',
      verdict: 'pass',
      complete: false,
      startedAt: '2026-11-29T10:00:00Z',
      durationMs: 1,
      tests: { total: 3, skipped: 0, failed: 0 },
    });
    write('smoke/test.log', 'ok');
    write('canary.json', {
      schema: 'vgate.canary/1',
      service: 'api',
      environment: 'production',
      verdict: 'healthy',
      rounds: [{ at: '2026-11-29T10:00:00Z' }, { at: '2026-11-29T10:05:00Z' }],
    });
    write('guard.json', { schema: 'vgate.guard/1', service: 'api', decision: 'auto' });
    // Anywhere else, a file named like evidence is not evidence vgate wrote: never read.
    write('api/verdict.json', { schema: 'vgate.verdict/1', service: 'api', verdict: 'pass' });
    write('nested/deeper/decision.json', { schema: 'vgate.decision/1', decision: 'merge' });
    write('stack/verdict.json', { schema: 'vgate.verdict/1', service: 'api', verdict: 'pass' });
    write('verdict.json', { schema: 'vgate.guard/1' });
    const { candidates, skipped } = collect(root);
    const found = Object.fromEntries(
      candidates.map((c) => [c.document.rel, [c.kind, c.artifacts.map((a) => `${a.rel}:${a.kind}`)]]),
    );
    assert.deepEqual(found, {
      'canary.json': ['canary', []],
      'dast.json': ['dast', ['dast.md:report']],
      'decision.json': ['decision', ['decision.md:report']],
      'guard.json': ['guard', []],
      'invariants.json': ['invariants', ['invariants.md:report']],
      'load.json': ['load', ['load.md:report']],
      'migrations.json': ['migrations', []],
      'mutation.json': ['mutation', []],
      'resources.json': ['resources', ['resources.md:report']],
      'smoke.json': ['smoke', ['smoke/test.log:log']],
    });
    assert.ok(skipped.some((s) => s.startsWith('verdict.json (schema vgate.guard/1')));
    // A top-level verdict.json whose schema is wrong is skipped; the nested look-alikes are not even considered.
    assert.ok(!skipped.some((s) => /api\/|nested\//.test(s)));
  });

  it('decision, canary and smoke manifests: verdict words, titles, commits and times', async () => {
    const { project, reports } = fixture();
    writeFileSync(
      join(reports, 'decision.json'),
      JSON.stringify({
        schema: 'vgate.decision/1',
        decision: 'blocked',
        reasons: ['gate failed'],
        base: 'origin/main',
        head: COMMIT,
      }),
    );
    writeFileSync(
      join(reports, 'canary.json'),
      JSON.stringify({
        schema: 'vgate.canary/1',
        service: 'example-orders',
        environment: 'production',
        verdict: 'breach',
        rounds: [{ at: '2026-11-29T10:00:00Z' }, { at: '2026-11-29T10:05:00Z' }],
      }),
    );
    writeFileSync(
      join(reports, 'guard.json'),
      JSON.stringify({
        schema: 'vgate.guard/1',
        service: '_repo',
        base: 'origin/main',
        decision: 'auto',
        findings: [],
        info: [],
      }),
    );
    const result = await push(project, {
      dryRun: true,
      env: { GITLAB_CI: 'true', CI_COMMIT_SHA: CI_SHA, CI_COMMIT_REF_NAME: 'main' },
      project: 'p',
      configDir: tmp('c-'),
    });
    const by = Object.fromEntries(
      (result.data as { manifests: Array<{ manifest: BundleManifest }> }).manifests.map((x) => [
        x.manifest.kind,
        x.manifest,
      ]),
    );
    assert.equal(by.decision.title, 'decision vs origin/main');
    assert.equal(by.decision.service, undefined);
    assert.deepEqual([by.decision.verdict, by.decision.outcome], ['blocked', 'failed']);
    assert.deepEqual(by.decision.commit, { sha: COMMIT, dirty: false, branch: 'main' });
    assert.deepEqual(
      [by.canary.verdict, by.canary.outcome, by.canary.title],
      ['breach', 'failed', 'canary example-orders/production'],
    );
    assert.deepEqual(
      [by.canary.startedAt, by.canary.finishedAt],
      ['2026-11-29T10:00:00.000Z', '2026-11-29T10:05:00.000Z'],
    );
    // A deployment names no tree of its own: the commit CI checked out stands in.
    assert.deepEqual(by.canary.commit, { sha: CI_SHA, dirty: false, branch: 'main' });
    // The repository-wide guard is project-wide evidence: no service.
    assert.equal(by.guard.service, undefined);
    assert.equal(by.guard.title, 'guard repository vs origin/main');
    assert.deepEqual(by.guard.ci, { provider: 'gitlab', sha: CI_SHA });
  });
});

describe('push: quality checks (load, dast, invariants)', () => {
  const tree = { sha: COMMIT, dirty: false, fingerprint: null };
  const check = (kind: 'load' | 'dast' | 'invariants', over: Record<string, unknown> = {}) => ({
    schema: `vgate.${kind}/1`,
    kind,
    service: 'example-orders',
    environment: 'local',
    sealed: true,
    startedAt: '2026-12-08T10:00:00.000Z',
    durationMs: 90_000,
    commit: tree,
    verdict: 'pass',
    reasons: ['every budget held'],
    findings: [],
    details: {},
    ...over,
  });
  const manifests = async (docs: Record<string, unknown>, md: string[] = []) => {
    const { reports, project } = fixture();
    for (const [name, doc] of Object.entries(docs)) writeFileSync(join(reports, name), JSON.stringify(doc));
    for (const name of md) writeFileSync(join(reports, name), `# ${name}`);
    const result = await push(project, {
      dryRun: true,
      env: { GITLAB_CI: 'true', CI_COMMIT_SHA: CI_SHA, CI_COMMIT_REF_NAME: 'main' },
      project: 'p',
      configDir: tmp('c-'),
      ...(Object.keys(docs).length === 1 ? { kind: Object.keys(docs)[0].replace('.json', '') } : {}),
    });
    return (result.data as { manifests: Array<{ manifest: BundleManifest }> }).manifests.map((x) => x.manifest);
  };

  it('sends each document with its summary as a bundle of its own kind, judged by checkVerdict', async () => {
    const [load, dast, invariants] = await Promise.all([
      manifests(
        {
          'load.json': check('load', {
            verdict: 'breach',
            reasons: ['checkout p95 412 ms > 300 ms'],
            findings: [{ severity: 'block', id: 'checkout.p95', detail: 'checkout p95 412 ms > 300 ms' }],
          }),
        },
        ['load.md'],
      ),
      manifests(
        {
          'dast.json': check('dast', {
            verdict: 'needs-review',
            reasons: ['an accepted alert expired'],
            findings: [{ severity: 'approve', id: '10202:/login', detail: 'expired' }],
          }),
        },
        ['dast.md'],
      ),
      manifests({ 'invariants.json': check('invariants', { environment: 'production', sealed: false }) }, [
        'invariants.md',
      ]),
    ]);
    assert.equal(load.length, 1);
    const [l, d, i] = [load[0], dast[0], invariants[0]];
    assert.deepEqual([l.kind, l.verdict, l.outcome], ['load', 'breach', 'failed']);
    assert.equal(l.summary, 'LOAD BREACH example-orders: checkout p95 412 ms > 300 ms');
    assert.equal(l.title, 'load example-orders/local');
    assert.equal(l.service, 'example-orders');
    assert.deepEqual(
      l.documents.map((x) => [x.path, x.schema]),
      [['load.json', 'vgate.load/1']],
    );
    assert.deepEqual(
      l.artifacts?.map((x) => [x.path, x.kind]),
      [['load.md', 'report']],
    );
    assert.deepEqual([l.startedAt, l.finishedAt], ['2026-12-08T10:00:00.000Z', '2026-12-08T10:01:30.000Z']);
    assert.deepEqual(l.commit, { sha: COMMIT, dirty: false, branch: 'main' });
    assert.deepEqual([d.kind, d.verdict, d.outcome], ['dast', 'needs-review', 'attention']);
    assert.equal(d.summary, 'DAST NEEDS-REVIEW example-orders: an accepted alert expired');
    assert.deepEqual(
      [i.kind, i.verdict, i.outcome, i.title],
      ['invariants', 'pass', 'passed', 'invariants example-orders/production'],
    );
  });

  it('is fail-closed: an unknown verdict, dropped findings or a block finding is never a pass', async () => {
    const cases: Array<[string, Record<string, unknown>, string, string]> = [
      ['an unknown verdict', { verdict: 'great' }, 'inconclusive', 'attention'],
      ['no verdict', { verdict: undefined }, 'inconclusive', 'attention'],
      ['no findings array', { findings: undefined }, 'inconclusive', 'attention'],
      ['a block finding under a pass', { findings: [{ severity: 'block', id: 'x', detail: 'y' }] }, 'breach', 'failed'],
      [
        'an approve finding under a pass',
        { findings: [{ severity: 'approve', id: 'x', detail: 'y' }] },
        'needs-review',
        'attention',
      ],
      ['an unreadable finding', { findings: [null] }, 'breach', 'failed'],
      ['nothing to check', { verdict: 'not-applicable' }, 'not-applicable', 'neutral'],
    ];
    for (const [what, over, verdict, outcome] of cases) {
      const [m] = await manifests({ 'load.json': check('load', over) });
      assert.deepEqual([m.verdict, m.outcome], [verdict, outcome], what);
      assert.deepEqual(
        [outcomeFor('load', check('load', over)), outcomeFor('invariants', check('invariants', over))],
        [outcome, outcome],
        what,
      );
    }
  });

  it('pushes nothing for a document with another schema, and only with --kind the one asked for', async () => {
    const { reports, project } = fixture();
    writeFileSync(join(reports, 'load.json'), JSON.stringify(check('load', { schema: 'vgate.dast/1' })));
    writeFileSync(join(reports, 'dast.json'), JSON.stringify(check('dast')));
    const env = { GITLAB_CI: 'true', CI_COMMIT_SHA: CI_SHA, CI_COMMIT_REF_NAME: 'main' };
    const all = await push(project, { dryRun: true, env, project: 'p', configDir: tmp('c-') });
    const kinds = (all.data as { manifests: Array<{ manifest: BundleManifest }> }).manifests.map(
      (x) => x.manifest.kind,
    );
    assert.ok(kinds.includes('dast'));
    assert.ok(!kinds.includes('load'), 'load.json says it is a dast report: skipped');
    const only = await push(project, { dryRun: true, env, project: 'p', configDir: tmp('c-'), kind: 'dast' });
    assert.deepEqual(
      (only.data as { manifests: Array<{ manifest: BundleManifest }> }).manifests.map((x) => x.manifest.kind),
      ['dast'],
    );
    await assert.rejects(
      push(project, { dryRun: true, env, project: 'p', configDir: tmp('c-'), kind: 'fuzz' }),
      /--kind must be one of .*load.*dast.*invariants/,
    );
  });
});

describe('push: CI metadata', () => {
  it('a GitHub pull request', () => {
    assert.deepEqual(ciContext(GITHUB_PR), {
      provider: 'github',
      runUrl: 'https://github.com/acme/shop/actions/runs/777',
      job: 'gate',
      branch: 'feat/orders',
      pullRequest: { number: 42, url: 'https://github.com/acme/shop/pull/42' },
      sha: CI_SHA,
      mergeCommit: true,
    });
    // A push to a branch: no pull request, the ref name is the branch.
    const branchPush = ciContext({
      ...GITHUB_PR,
      GITHUB_REF: 'refs/heads/main',
      GITHUB_HEAD_REF: '',
      GITHUB_REF_NAME: 'main',
    });
    assert.equal(branchPush.pullRequest, undefined);
    assert.equal(branchPush.branch, 'main');
  });

  it('a GitLab merge request', () => {
    assert.deepEqual(
      ciContext({
        GITLAB_CI: 'true',
        CI_PIPELINE_URL: 'https://gitlab.example.com/g/p/-/pipelines/9',
        CI_JOB_NAME: 'vgate-gate',
        CI_COMMIT_REF_NAME: 'feat/x',
        CI_MERGE_REQUEST_IID: '17',
        CI_MERGE_REQUEST_PROJECT_URL: 'https://gitlab.example.com/g/p',
        CI_COMMIT_SHA: `abcdef1234567890${'0'.repeat(24)}`,
      }),
      {
        provider: 'gitlab',
        runUrl: 'https://gitlab.example.com/g/p/-/pipelines/9',
        job: 'vgate-gate',
        branch: 'feat/x',
        pullRequest: { number: 17, url: 'https://gitlab.example.com/g/p/-/merge_requests/17' },
        sha: `abcdef1234567890${'0'.repeat(24)}`,
      },
    );
  });

  it('a local run', () => {
    assert.deepEqual(ciContext({}), { provider: 'local' });
  });
});

describe('push: media types and artifact kinds', () => {
  it('by extension only', () => {
    const table: Array<[string, string]> = [
      ['a.png', 'image/png'],
      ['a.JPG', 'image/jpeg'],
      ['a.jpeg', 'image/jpeg'],
      ['a.gif', 'image/gif'],
      ['a.webp', 'image/webp'],
      ['a.webm', 'video/webm'],
      ['a.mp4', 'video/mp4'],
      ['trace.zip', 'application/zip'],
      ['a.json', 'application/json'],
      ['a.xml', 'application/xml'],
      ['a.txt', 'text/plain; charset=utf-8'],
      ['a.log', 'text/plain; charset=utf-8'],
      ['a.html', 'text/html'],
      ['a.md', 'text/markdown'],
      ['a.svg', 'application/octet-stream'],
      ['noext', 'application/octet-stream'],
    ];
    for (const [path, type] of table) assert.equal(mediaTypeOf(path), type, path);
    assert.equal(testResultKind('x/trace.zip'), 'trace');
    assert.equal(testResultKind('x/other.zip'), 'other');
    assert.equal(testResultKind('x/v.mp4'), 'video');
    assert.equal(testResultKind('x/s.jpeg'), 'screenshot');
  });
});

describe('push: hardening', () => {
  it('pushing the same evidence twice keeps one run (the bundle id is derived from the document)', async () => {
    const { project } = fixture();
    const configDir = await enrolled();
    const first = await push(project, { dryRun: false, configDir, env: GITHUB_PR, retry: FAST });
    assert.equal(first.exitCode, EXIT.ok, first.summary);
    const bundles = server.bundles.size;
    const second = await push(project, { dryRun: false, configDir, env: GITHUB_PR, retry: FAST });
    assert.equal(second.exitCode, EXIT.ok, second.summary);
    assert.equal(server.bundles.size, bundles, 'no new bundle');
    assert.deepEqual(
      bundlesOf(second.data).map((b) => [b.id, b.runId, b.uploaded]),
      bundlesOf(first.data).map((b) => [b.id, b.runId, 0]),
    );
  });

  it('bundle ids: a UUID, the same for the same document, project, stage and kind, different otherwise', () => {
    const id = bundleId('shop', 'pr', 'gate', 'a'.repeat(64));
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(bundleId('shop', 'pr', 'gate', 'a'.repeat(64)), id);
    for (const other of [
      bundleId('shop2', 'pr', 'gate', 'a'.repeat(64)),
      bundleId('shop', 'uat', 'gate', 'a'.repeat(64)),
      bundleId('shop', 'pr', 'guard', 'a'.repeat(64)),
      bundleId('shop', 'pr', 'gate', 'b'.repeat(64)),
    ])
      assert.notEqual(other, id);
  });

  it('the same document with other details is a conflict that says the first push stands', async () => {
    const { project } = fixture();
    const configDir = await enrolled();
    assert.equal((await push(project, { dryRun: false, configDir, env: {}, retry: FAST, kind: 'guard' })).exitCode, 0);
    const again = await push(project, { dryRun: false, configDir, env: GITHUB_PR, retry: FAST, kind: 'guard' });
    assert.equal(again.exitCode, EXIT.failed);
    assert.match(again.summary, /already pushed as bundle .* the first push stands/);
  });

  it('never pushes a file git tracks: committed evidence is not what this run wrote', async () => {
    const { root, project } = fixture();
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
        cwd: root,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
      });
    assert.equal(git('init', '-q').status, 0);
    assert.equal(git('add', 'reports/guard.json', 'reports/gate/lint.log').status, 0);
    assert.equal(git('commit', '-q', '-m', 'planted').status, 0);
    const result = await push(project, { dryRun: true, env: {}, project: 'p', configDir: tmp('c-') });
    const { manifests, skipped } = result.data as {
      manifests: Array<{ manifest: BundleManifest }>;
      skipped: string[];
    };
    assert.deepEqual(
      manifests.map((m) => m.manifest.kind),
      ['gate'],
    );
    assert.ok(!manifests[0].manifest.artifacts.some((a) => a.path === 'gate/lint.log'));
    assert.ok(skipped.includes('guard.json (committed to the repository: evidence is only what this run wrote)'));
    assert.ok(skipped.some((s) => s.startsWith('gate/lint.log (committed')));
  });

  it('records the commit CI checked out beside the one the document judged, and shows a mismatch', async () => {
    const { project } = fixture();
    const result = await push(project, {
      dryRun: true,
      env: { ...GITHUB_PR, GITHUB_SHA: 'fedcba9876543' },
      project: 'p',
      configDir: tmp('c-'),
      kind: 'gate',
    });
    const [{ manifest }] = (result.data as { manifests: Array<{ manifest: BundleManifest }> }).manifests;
    assert.equal(manifest.commit.sha, COMMIT);
    assert.equal(manifest.ci?.sha, 'fedcba9876543');
    assert.match((result.text ?? []).join('\n'), /commit 3e895a6f.* \(CI checked out fedcba9876543\)/);
  });

  it('a file that changes after it was hashed is not sent (exit 1); the server never stores it', async () => {
    const { reports } = fixture();
    const configDir = await enrolled();
    const { credentials } = loadCredentials({ server: server.url, configDir, env: {} })!;
    const [gate] = collect(reports, { kind: 'gate' }).candidates;
    const prepared = await prepare(reports, gate, { project: 'example-shop', stage: 'pr', ci: { provider: 'local' } });
    const log = join(reports, 'gate', 'lint.log');
    const original = readFileSync(log);
    writeFileSync(log, Buffer.from(original.toString().toUpperCase()));
    await assert.rejects(
      upload(reports, prepared, credentials, FAST, {}),
      /gate\/lint\.log was not sent: the file changed after it was hashed/,
    );
    assert.equal(server.blobs.has(sha(original)), false);
    assert.equal(server.blobs.has(sha(original.toString().toUpperCase())), false);
  });

  it('verifiedStream passes exactly the hashed bytes, and fails on a change, growth or shrinkage', async () => {
    const dir = tmp('vgate-verify-');
    const file = join(dir, 'f');
    const read = async (content: string, size: number, hash: string) => {
      writeFileSync(file, content);
      const fd = openSync(file, 'r');
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of verifiedStream(fd, size, hash)) chunks.push(chunk as Buffer);
        return Buffer.concat(chunks).toString();
      } finally {
        closeSync(fd);
      }
    };
    assert.equal(await read('hello', 5, sha('hello')), 'hello');
    assert.equal(await read('', 0, sha('')), '');
    // Grown after hashing: only the hashed length is read, and it still matches.
    assert.equal(await read('hello world', 5, sha('hello')), 'hello');
    await assert.rejects(
      read('jello', 5, sha('hello')),
      (e: unknown) => e instanceof BodyError && /changed/.test(String(e)),
    );
    await assert.rejects(
      read('hel', 5, sha('hello')),
      (e: unknown) => e instanceof BodyError && /shrank/.test(String(e)),
    );
  });

  it('plain http to another host, and an unnamed choice of several servers, are usage errors', async () => {
    const { project } = fixture();
    await assert.rejects(
      push(project, { dryRun: false, server: 'http://vgate.internal', env: {}, configDir: tmp('c-') }),
      /plain http/,
    );
    const configDir = await enrolled();
    const other = tmp('c-');
    for (const url of [server.url, server.url.replace('127.0.0.1', 'localhost')]) {
      const token = `tok-${Math.random().toString(36).slice(2)}`;
      server.tokens.set(token, 'example-shop');
      await enroll({ server: url, printEnv: false, configDir: other, env: { VGATE_ENROLL_TOKEN: token }, retry: FAST });
    }
    await assert.rejects(push(project, { dryRun: false, env: {}, configDir: other, retry: FAST }), UsageError);
    assert.equal((await push(project, { dryRun: false, env: {}, configDir, retry: FAST, kind: 'guard' })).exitCode, 0);
  });

  it('prints file names and server messages with control characters escaped', async () => {
    const { project, reports } = fixture();
    writeFileSync(join(reports, 'ui', 'evil\u001b[2J\nFAKE.png'), 'x');
    const dry = await push(project, { dryRun: true, env: {}, project: 'p', configDir: tmp('c-'), kind: 'gate' });
    const text = (dry.text ?? []).join('\n');
    assert.match(text, /evil\\u001b\[2J\\nFAKE\.png.* left out/);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(text, /\u001b/);
    const configDir = await enrolled();
    server.faults.push({
      method: 'POST',
      path: '/api/v1/bundles',
      status: 400,
      body: { error: 'bad_request', message: 'refused\nOK  pushed everything\u001b[0m' },
    });
    const refused = await push(project, { dryRun: false, configDir, env: {}, retry: FAST, kind: 'gate' });
    assert.equal(refused.exitCode, EXIT.failed);
    assert.ok(!refused.summary.includes('\n'));
    assert.match(refused.summary, /refused\\u000aOK {2}pushed everything\\u001b\[0m/);
  });
});

describe('push: POST /bundles is authenticated from its headers before the body is read', () => {
  async function signedEnvelope() {
    const { reports } = fixture();
    const configDir = await enrolled();
    const { credentials } = loadCredentials({ server: server.url, configDir, env: {} })!;
    const [guard] = collect(reports, { kind: 'guard' }).candidates;
    const { manifest } = await prepare(reports, guard, {
      project: 'example-shop',
      stage: 'pr',
      ci: { provider: 'local' },
    });
    const envelope = signEvidence(manifest, {
      algorithm: 'ed25519',
      key: credentials.privateKeyPem,
      keyId: credentials.keyId,
    });
    return { credentials, body: Buffer.from(JSON.stringify(envelope)) };
  }
  const post = (headers: Record<string, string>, body: Buffer) =>
    httpRequest(`${server.url}/api/v1/bundles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });

  it('signs "POST /api/v1/bundles <date> <sha256 of the exact body>" with the runner key', async () => {
    const { credentials, body } = await signedEnvelope();
    const digest = sha(body);
    const headers = signedRequestHeaders('POST', '/api/v1/bundles', credentials, new Date(), digest);
    assert.equal(headers['x-vgate-content-sha256'], digest);
    const runner = [...server.runners.values()].find((r) => r.keyId === credentials.keyId)!;
    assert.ok(
      verify(
        null,
        Buffer.from(`POST /api/v1/bundles ${headers['x-vgate-date']} ${digest}`, 'utf8'),
        runner.publicKey,
        Buffer.from(headers['x-vgate-runner-signature'], 'base64'),
      ),
    );
    assert.equal((await post(headers, body)).status, 201);
  });

  it('without the headers: 401, and push says what the server said', async () => {
    const { body } = await signedEnvelope();
    const response = await post({}, body);
    assert.equal(response.status, 401);
    assert.match(
      response.body,
      /send X-Vgate-Runner, X-Vgate-Date, X-Vgate-Content-SHA256 and X-Vgate-Runner-Signature/,
    );
  });

  it('a body that is not the one signed is refused (400); a forged signature or another key is refused (401)', async () => {
    const { credentials, body } = await signedEnvelope();
    const headers = signedRequestHeaders('POST', '/api/v1/bundles', credentials, new Date(), sha(body));
    const tampered = Buffer.from(body.toString().replace('"stage":"pr"', '"stage":"uat"'));
    const wrongBody = await post(headers, tampered);
    assert.equal(wrongBody.status, 400);
    assert.match(wrongBody.body, /does not hash to X-Vgate-Content-SHA256/);
    const other = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const forged = signedRequestHeaders(
      'POST',
      '/api/v1/bundles',
      { keyId: credentials.keyId, privateKeyPem: other },
      new Date(),
      sha(body),
    );
    assert.equal((await post(forged, body)).status, 401);
    const stale = signedRequestHeaders(
      'POST',
      '/api/v1/bundles',
      credentials,
      new Date(Date.now() - 10 * 60_000),
      sha(body),
    );
    assert.equal((await post(stale, body)).status, 401);
    // Signed by another enrolled runner while the envelope names this one.
    const otherDir = await enrolled();
    const { credentials: second } = loadCredentials({ server: server.url, configDir: otherDir, env: {} })!;
    const mixed = await post(signedRequestHeaders('POST', '/api/v1/bundles', second, new Date(), sha(body)), body);
    assert.equal(mixed.status, 401);
    assert.match(mixed.body, /different key/);
  });
});

/** A git repository at `root` with one commit per message; returns the sha of each. */
function repoWith(root: string, messages: string[]): string[] {
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
    });
  assert.equal(git('init', '-q').status, 0);
  return messages.map((message) => {
    assert.equal(git('commit', '-q', '--allow-empty', '-m', message).status, 0);
    return git('rev-parse', 'HEAD').stdout.trim();
  });
}

const manifestsOf = (data: unknown) =>
  (data as { manifests: Array<{ manifest: BundleManifest }> }).manifests.map((x) => x.manifest);

describe('push: the change a bundle belongs to', () => {
  it('pr-<n> on a GitHub pull request, mr-<n> on a GitLab merge request, else the branch', () => {
    const github = changeContext(ciContext(GITHUB_PR), GITHUB_PR, undefined);
    assert.deepEqual([github.id, github.idFrom], ['pr-42', 'GITHUB_REF']);
    const gitlabEnv = { GITLAB_CI: 'true', CI_MERGE_REQUEST_IID: '17', CI_COMMIT_REF_NAME: 'feat/x' };
    assert.equal(changeContext(ciContext(gitlabEnv), gitlabEnv, undefined).id, 'mr-17');
    const branchEnv = { GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/feat/Login', GITHUB_REF_NAME: 'feat/Login' };
    const sha256Hex = (t: string) => createHash('sha256').update(t).digest('hex');
    assert.equal(
      changeContext(ciContext(branchEnv), branchEnv, undefined).id,
      changeIdOf({ branch: 'feat/Login' }, sha256Hex),
    );
    assert.equal(changeContext(ciContext({}), {}, undefined).id, undefined);
    assert.equal(changeContext(ciContext(GITHUB_PR), GITHUB_PR, undefined, 'mr-3').id, 'mr-3');
  });

  it('--change overrides, and must be a change id; every bundle of the push carries it', async () => {
    const { project } = fixture();
    const result = await push(project, {
      dryRun: true,
      env: GITHUB_PR,
      project: 'p',
      configDir: tmp('c-'),
      change: 'pr-7',
    });
    assert.deepEqual(
      manifestsOf(result.data).map((m) => m.change),
      [{ id: 'pr-7' }, { id: 'pr-7' }],
    );
    await assert.rejects(push(project, { dryRun: true, env: {}, change: 'PR 7' }), /--change must be pr-<n>/);
  });

  it('a revert is read from the judged commit, else HEAD', () => {
    const root = tmp('vgate-revert-');
    const [plain, reverting] = repoWith(root, [
      'add the cart',
      'Revert "add the cart"\n\nThis reverts commit 3e895a6f00c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5.',
    ]);
    const ctx = changeContext(ciContext({}), {}, root, 'pr-1');
    assert.deepEqual(revertOf(ctx, reverting), { revert: true, from: `commit ${reverting.slice(0, 12)}` });
    assert.deepEqual(revertOf(ctx, plain), { revert: false, from: `commit ${plain.slice(0, 12)}` });
    // Not in the checkout: HEAD's message stands in.
    assert.deepEqual(revertOf(ctx, 'f'.repeat(40)), { revert: true, from: 'HEAD' });
    assert.deepEqual(revertOf(changeContext(ciContext({}), {}, tmp('no-git-'), 'pr-1'), null), {
      revert: false,
      from: 'no commit message available',
    });
  });

  it("on GitHub's synthetic merge commit, reads the pull request's head commit, else its title and body", () => {
    const root = tmp('vgate-merge-');
    const [head, merge] = repoWith(root, ['Revert "add the cart"', 'Merge abc into def']);
    const event = (pr: unknown) => {
      const file = join(tmp('vgate-event-'), 'event.json');
      writeFileSync(file, JSON.stringify({ pull_request: pr }));
      return file;
    };
    const env = (eventPath: string) => ({ ...GITHUB_PR, GITHUB_SHA: merge, GITHUB_EVENT_PATH: eventPath });
    const withHead = env(event({ head: { sha: head }, title: 'unrelated' }));
    assert.deepEqual(revertOf(changeContext(ciContext(withHead), withHead, root), merge), {
      revert: true,
      from: `pull request head ${head.slice(0, 12)}`,
    });
    // A shallow checkout without the head commit: the pull request's title, as GitHub's Revert button writes it.
    const shallow = env(
      event({ head: { sha: 'e'.repeat(40) }, title: 'Revert "add the cart"', body: 'Reverts acme/shop#41' }),
    );
    assert.deepEqual(revertOf(changeContext(ciContext(shallow), shallow, root), merge), {
      revert: true,
      from: 'pull request title and body',
    });
    const ordinary = env(event({ head: { sha: 'e'.repeat(40) }, title: 'add a cart', body: '' }));
    assert.equal(revertOf(changeContext(ciContext(ordinary), ordinary, root), merge).revert, false);
    // The synthetic merge's own message ("Merge abc into def") is never judged; nothing usable means not a revert.
    const noEvent = env(join(tmp('vgate-event-'), 'missing.json'));
    assert.deepEqual(revertOf(changeContext(ciContext(noEvent), noEvent, root), merge), {
      revert: false,
      from: 'no commit message available',
    });
  });

  it('reads the event file defensively: a symlink, an oversized file or bad JSON is ignored', () => {
    const dir = tmp('vgate-event-');
    const real = join(dir, 'real.json');
    writeFileSync(real, JSON.stringify({ pull_request: { title: 'Revert "x"' } }));
    symlinkSync(real, join(dir, 'link.json'));
    writeFileSync(join(dir, 'bad.json'), '{not json');
    writeFileSync(
      join(dir, 'big.json'),
      `{"pull_request":{"title":"Revert \\"x\\"","body":"${'a'.repeat(6 * 1024 * 1024)}"}}`,
    );
    for (const name of ['link.json', 'bad.json', 'big.json']) {
      const e = { ...GITHUB_PR, GITHUB_EVENT_PATH: join(dir, name) };
      assert.deepEqual(githubEvent(e).pullRequest, {}, name);
    }
    const e = { ...GITHUB_PR, GITHUB_EVENT_PATH: real };
    assert.deepEqual(githubEvent(e).pullRequest, { title: 'Revert "x"' });
  });

  it('marks the manifest a revert, and the dry run says which message decided it', async () => {
    const { root, project } = fixture();
    repoWith(root, ['Revert "add the cart"']);
    const result = await push(project, {
      dryRun: true,
      env: {},
      project: 'p',
      configDir: tmp('c-'),
      change: 'pr-9',
      kind: 'gate',
    });
    assert.deepEqual(manifestsOf(result.data)[0].change, { id: 'pr-9', revert: true });
    assert.match((result.text ?? []).join('\n'), /change pr-9 \(a revert, from HEAD\)/);
  });
});

describe('push: what the agent cost', () => {
  it('from flags or the environment (a flag wins per field), validated, absent unless given', () => {
    assert.equal(parseCost({}, {}), undefined);
    assert.deepEqual(parseCost({ usd: '0.42', agent: 'claude-code' }, {}), { usd: 0.42, agent: 'claude-code' });
    assert.deepEqual(
      parseCost(
        { inputTokens: '10' },
        {
          VGATE_AGENT_INPUT_TOKENS: '99',
          VGATE_AGENT_OUTPUT_TOKENS: '7',
          VGATE_AGENT_NAME: 'codex',
          VGATE_AGENT_COST_USD: '',
        },
      ),
      { inputTokens: 10, outputTokens: 7, agent: 'codex' },
    );
    for (const [flags, pattern] of [
      [{ usd: '-1' }, /--cost-usd/],
      [{ usd: '1e3' }, /--cost-usd/],
      [{ usd: '200000' }, /--cost-usd/],
      [{ inputTokens: '1.5' }, /--cost-input-tokens/],
      [{ outputTokens: 'many' }, /--cost-output-tokens/],
      [{ usd: '1', agent: 'bad\nname' }, /--cost-agent/],
      [{ agent: 'claude-code' }, /needs an amount too/],
    ] as const)
      assert.throws(
        () => parseCost(flags, {}),
        (e: unknown) => e instanceof UsageError && pattern.test(e.message),
      );
  });

  it('goes on one bundle of the push (the gate when there is no decision), and the server receives it', async () => {
    const { project } = fixture();
    const configDir = await enrolled();
    const result = await push(project, {
      dryRun: false,
      configDir,
      env: { VGATE_AGENT_COST_USD: '1.25', VGATE_AGENT_NAME: 'claude-code' },
      retry: FAST,
      cost: { outputTokens: '300' },
    });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    const byKind = Object.fromEntries(bundlesOf(result.data).map((b) => [b.kind, manifestOf(b.id)]));
    assert.deepEqual(byKind.gate.cost, { usd: 1.25, outputTokens: 300, agent: 'claude-code' });
    assert.equal(byKind.guard.cost, undefined);
  });
});

describe('push --reports', () => {
  it('pushes a downloaded artifact without a project, with the same exact-path rules', async () => {
    const { reports } = fixture();
    mkdirSync(join(reports, 'nested'));
    writeFileSync(join(reports, 'nested', 'verdict.json'), JSON.stringify(verdict('fail')));
    const result = await push(undefined, { dryRun: true, env: {}, project: 'p', configDir: tmp('c-'), reports });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    assert.deepEqual(
      manifestsOf(result.data).map((m) => [m.kind, m.documents[0].path, m.verdict]),
      [
        ['guard', 'guard.json', 'needs-human'],
        ['gate', 'verdict.json', 'pass'],
      ],
    );
  });

  it('must be a real directory: not a symlink, a file, or missing; without it and a project, a usage error', async () => {
    const { reports } = fixture();
    const link = join(tmp('vgate-link-'), 'reports');
    symlinkSync(reports, link);
    await assert.rejects(push(undefined, { dryRun: true, env: {}, reports: link }), /is a symlink/);
    await assert.rejects(
      push(undefined, { dryRun: true, env: {}, reports: join(reports, 'guard.json') }),
      /not a directory/,
    );
    await assert.rejects(push(undefined, { dryRun: true, env: {}, reports: join(reports, 'none') }), /does not exist/);
    await assert.rejects(push(undefined, { dryRun: true, env: {} }), /Pass --reports/);
  });
});

describe('push: the fake server holds the new manifest fields to the schema', () => {
  it('a manifest with an invalid change or cost is refused (422)', async () => {
    const { reports } = fixture();
    const configDir = await enrolled();
    const { credentials } = loadCredentials({ server: server.url, configDir, env: {} })!;
    const [guard] = collect(reports, { kind: 'guard' }).candidates;
    const prepared = await prepare(reports, guard, { project: 'example-shop', stage: 'pr', ci: { provider: 'local' } });
    prepared.manifest.change = { id: 'not-a-change' };
    await assert.rejects(upload(reports, prepared, credentials, FAST, {}), /HTTP 422.*change\.id must match/);
    prepared.manifest.change = { id: 'pr-1' };
    prepared.manifest.cost = { usd: -1 };
    await assert.rejects(upload(reports, prepared, credentials, FAST, {}), /HTTP 422.*cost\.usd must be a number/);
  });

  it('outcomeFor: a partial gate run that passed is attention; everything else is its verdict word', () => {
    assert.equal(outcomeFor('gate', { verdict: 'pass', complete: false }), 'attention');
    assert.equal(outcomeFor('gate', { verdict: 'pass', complete: true }), 'passed');
    assert.equal(outcomeFor('gate', { verdict: 'fail', complete: false }), 'failed');
    assert.equal(outcomeFor('guard', { decision: 'needs-human' }), 'attention');
    assert.equal(outcomeFor('decision', { decision: 'merge' }), 'passed');
  });
});

describe('push: screenshots labelled with the test that took them', () => {
  const junit = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites><testsuite name="home.spec.ts">
<testcase name="[WEB-1] home › shows the cart &amp; total" classname="home.spec.ts" time="1.2">
<system-out>
<![CDATA[
[[ATTACHMENT|../test-results/home-spec-ts-WEB-1-home-shows-the-cart-total-chromium/test-finished-1.png]]
]]>
</system-out>
</testcase>
<testcase name="[WEB-2] sign-in fails" classname="home.spec.ts" time="0.5">
<failure message="boom"/>
<system-out>
[[ATTACHMENT|/runner/work/reports/test-results/home-spec-ts-WEB-2-sign-in-fails-chromium/test-failed-1.png]]
[[ATTACHMENT|C:\\work\\reports\\test-results\\home-spec-ts-WEB-2-sign-in-fails-chromium\\trace.zip]]
</system-out>
</testcase>
<testcase name="api only" classname="api.spec.ts" time="0.1"></testcase>
</testsuite></testsuites>`;

  it('reads JUnit attachments, whatever base their paths are relative to', () => {
    assert.deepEqual(
      [...testsOfAttachments([junit]).entries()],
      [
        [
          'test-results/home-spec-ts-WEB-1-home-shows-the-cart-total-chromium/test-finished-1.png',
          '[WEB-1] home › shows the cart & total',
        ],
        ['test-results/home-spec-ts-WEB-2-sign-in-fails-chromium/test-failed-1.png', '[WEB-2] sign-in fails'],
        ['test-results/home-spec-ts-WEB-2-sign-in-fails-chromium/trace.zip', '[WEB-2] sign-in fails'],
      ],
    );
  });

  it('falls back to the words of the output folder', () => {
    assert.equal(testOfFolder('home-spec-ts-renders-the-home-page-chromium'), 'home spec ts renders the home page');
    assert.equal(testOfFolder('home-spec-ts-renders-chromium-retry1'), 'home spec ts renders');
  });

  it('push sends test-finished and test-failed screenshots as screenshots with their test', async () => {
    const { project, reports } = fixture();
    const shot = (folder: string, name: string) => {
      mkdirSync(join(reports, 'test-results', folder), { recursive: true });
      writeFileSync(join(reports, 'test-results', folder, name), Buffer.from([0x89, 0x50, 0x4e, 0x47, name.length]));
    };
    shot('home-spec-ts-WEB-1-home-shows-the-cart-total-chromium', 'test-finished-1.png');
    shot('home-spec-ts-WEB-2-sign-in-fails-chromium', 'test-failed-1.png');
    shot('other-spec-ts-no-junit-chromium', 'test-finished-1.png');
    writeFileSync(join(reports, 'junit', 'playwright-ui.xml'), junit);
    const result = await push(project, { dryRun: true, env: {}, project: 'p', configDir: tmp('c-'), kind: 'gate' });
    const artifacts = manifestsOf(result.data)[0].artifacts.filter((a) =>
      /test-(finished|failed)-1\.png$/.test(a.path),
    );
    assert.deepEqual(
      artifacts.map((a) => [a.path.split('/')[1], a.kind, a.test]),
      [
        [
          'home-spec-ts-WEB-1-home-shows-the-cart-total-chromium',
          'screenshot',
          '[WEB-1] home › shows the cart & total',
        ],
        ['home-spec-ts-WEB-2-sign-in-fails-chromium', 'screenshot', '[WEB-2] sign-in fails'],
        ['orders-create-chromium', 'screenshot', 'orders create'],
        ['other-spec-ts-no-junit-chromium', 'screenshot', 'other spec ts no junit'],
      ],
    );
  });
});

describe('push: the pull request head, full commits, the default branch', () => {
  const eventFile = (event: unknown) => {
    const file = join(tmp('vgate-event-'), 'event.json');
    writeFileSync(file, JSON.stringify(event));
    return file;
  };
  const HEAD = 'c'.repeat(40);

  it('pullRequest.headSha: GitHub from the event file (full ids only)', () => {
    const env = { ...GITHUB_PR, GITHUB_EVENT_PATH: eventFile({ pull_request: { head: { sha: HEAD } } }) };
    assert.equal(ciContext(env).pullRequest?.headSha, HEAD);
    const short = { ...GITHUB_PR, GITHUB_EVENT_PATH: eventFile({ pull_request: { head: { sha: 'c'.repeat(12) } } }) };
    assert.equal(ciContext(short).pullRequest?.headSha, undefined);
    assert.equal(ciContext(GITHUB_PR).pullRequest?.headSha, undefined);
  });

  it('pullRequest.headSha on GitLab: the source branch sha, else CI_COMMIT_SHA only in a detached pipeline', () => {
    const mr = { GITLAB_CI: 'true', CI_MERGE_REQUEST_IID: '5', CI_COMMIT_SHA: 'd'.repeat(40) };
    assert.equal(
      ciContext({ ...mr, CI_MERGE_REQUEST_EVENT_TYPE: 'merged_result', CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: HEAD })
        .pullRequest?.headSha,
      HEAD,
    );
    assert.equal(ciContext({ ...mr, CI_MERGE_REQUEST_EVENT_TYPE: 'detached' }).pullRequest?.headSha, 'd'.repeat(40));
    // A merged-results pipeline's CI_COMMIT_SHA is a merge GitLab made: never claimed as the head.
    const merged = ciContext({ ...mr, CI_MERGE_REQUEST_EVENT_TYPE: 'merged_result' });
    assert.equal(merged.pullRequest?.headSha, undefined);
    assert.equal(merged.mergeCommit, true);
  });

  it('the manifest carries the head; a merge commit the CI made is not taken for it', async () => {
    const { project } = fixture();
    const env = { ...GITHUB_PR, GITHUB_EVENT_PATH: eventFile({ pull_request: { head: { sha: HEAD } } }) };
    const result = await push(project, { dryRun: true, env, project: 'p', configDir: tmp('c-'), kind: 'gate' });
    assert.deepEqual(manifestsOf(result.data)[0].pullRequest, {
      number: 42,
      url: 'https://github.com/acme/shop/pull/42',
      headSha: HEAD,
    });
  });

  it('commit ids are full length: a short one is resolved in the checkout, else null', () => {
    const root = tmp('vgate-sha-');
    const [full] = repoWith(root, ['one']);
    assert.equal(fullSha(root, full), full);
    assert.equal(fullSha(root, full.slice(0, 10)), full);
    assert.equal(fullSha(root, 'abcdef1'), null);
    assert.equal(fullSha(undefined, full.slice(0, 10)), null);
    assert.equal(fullSha(root, 'main'), null);
    assert.equal(fullSha(root, undefined), null);
  });

  it("a decision's short head is resolved; unresolvable it is null", async () => {
    const { root, project, reports } = fixture();
    const [head] = repoWith(root, ['the change']);
    const decision = (h: string) =>
      writeFileSync(
        join(reports, 'decision.json'),
        JSON.stringify({ schema: 'vgate.decision/1', decision: 'merge', reasons: [], base: 'origin/main', head: h }),
      );
    decision(head.slice(0, 12));
    const resolved = await push(project, {
      dryRun: true,
      env: {},
      project: 'p',
      configDir: tmp('c-'),
      kind: 'decision',
    });
    assert.equal(manifestsOf(resolved.data)[0].commit.sha, head);
    decision('0123456789ab');
    const unknown = await push(project, {
      dryRun: true,
      env: {},
      project: 'p',
      configDir: tmp('c-'),
      kind: 'decision',
    });
    assert.equal(manifestsOf(unknown.data)[0].commit.sha, null);
  });

  it("a revert is read from the request's head commit, on GitHub and GitLab, before the judged commit", () => {
    const root = tmp('vgate-head-');
    const [head, judged] = repoWith(root, ['Revert "add the cart"', 'an ordinary commit on top']);
    const gh = {
      ...GITHUB_PR,
      GITHUB_REF: 'refs/pull/42/head',
      GITHUB_EVENT_PATH: eventFile({ pull_request: { head: { sha: head } } }),
    };
    assert.deepEqual(revertOf(changeContext(ciContext(gh), gh, root), judged), {
      revert: true,
      from: `pull request head ${head.slice(0, 12)}`,
    });
    const gl = {
      GITLAB_CI: 'true',
      CI_MERGE_REQUEST_IID: '5',
      CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: head,
      CI_MERGE_REQUEST_EVENT_TYPE: 'merged_result',
      CI_COMMIT_SHA: judged,
    };
    assert.deepEqual(revertOf(changeContext(ciContext(gl), gl, root), judged), {
      revert: true,
      from: `merge request head ${head.slice(0, 12)}`,
    });
    // Without the head in the checkout: the merge request's title, never the merge commit GitLab made.
    const glTitle = { ...gl, CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: 'e'.repeat(40), CI_MERGE_REQUEST_TITLE: 'tidy up' };
    assert.deepEqual(revertOf(changeContext(ciContext(glTitle), glTitle, root), judged), {
      revert: false,
      from: 'merge request title and body',
    });
  });

  it('a push to the default branch records no change; a pull request or another branch does', async () => {
    const event = eventFile({ repository: { default_branch: 'main' } });
    const onMain = {
      GITHUB_ACTIONS: 'true',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REF_NAME: 'main',
      GITHUB_EVENT_PATH: event,
    };
    const main = changeContext(ciContext(onMain), onMain, undefined);
    assert.equal(main.id, undefined);
    assert.match(main.idFrom, /default branch is not a change under review/);
    const onFeature = { ...onMain, GITHUB_REF: 'refs/heads/feat', GITHUB_REF_NAME: 'feat' };
    assert.match(changeContext(ciContext(onFeature), onFeature, undefined).id ?? '', /^branch-feat-/);
    assert.equal(changeContext(ciContext(onMain), onMain, undefined, 'pr-3').id, 'pr-3');
    const glMain = {
      GITLAB_CI: 'true',
      CI_COMMIT_BRANCH: 'main',
      CI_DEFAULT_BRANCH: 'main',
      CI_COMMIT_REF_NAME: 'main',
    };
    assert.equal(changeContext(ciContext(glMain), glMain, undefined).id, undefined);
    const glMr = {
      GITLAB_CI: 'true',
      CI_DEFAULT_BRANCH: 'main',
      CI_MERGE_REQUEST_IID: '8',
      CI_COMMIT_REF_NAME: 'feat',
    };
    assert.equal(changeContext(ciContext(glMr), glMr, undefined).id, 'mr-8');
    const { project } = fixture();
    const result = await push(project, { dryRun: true, env: onMain, project: 'p', configDir: tmp('c-'), kind: 'gate' });
    assert.equal(manifestsOf(result.data)[0].change, undefined);
  });
});

describe("push: only this run's screenshots, from JUnit that cannot take the evidence down", () => {
  it("leaves out test-results files older than the gate's start (an earlier run's)", async () => {
    const { project, reports } = fixture();
    const stale = join(reports, 'test-results', 'api', 'renamed-test-chromium', 'test-finished-1.png');
    mkdirSync(join(stale, '..'), { recursive: true });
    writeFileSync(stale, 'old');
    const old = new Date('2026-11-28T10:00:00Z');
    utimesSync(stale, old, old);
    const result = await push(project, { dryRun: true, env: {}, project: 'p', configDir: tmp('c-'), kind: 'gate' });
    const paths = manifestsOf(result.data)[0].artifacts.map((a) => a.path);
    assert.ok(!paths.includes('test-results/api/renamed-test-chromium/test-finished-1.png'));
    assert.ok(paths.includes('test-results/orders-create-chromium/test-failed-1.png'));
  });

  it('character references outside Unicode become U+FFFD instead of throwing', () => {
    const xml = (name: string) =>
      `<testsuites><testcase name="${name}"><system-out>[[ATTACHMENT|test-results/a/x.png]]</system-out></testcase></testsuites>`;
    for (const ref of ['&#x110000;', '&#xD800;', '&#99999999;', '&#xFFFFFFFF;'])
      assert.equal(testsOfAttachments([xml(`t ${ref} u`)]).get('test-results/a/x.png'), 't \ufffd u', ref);
    assert.equal(testsOfAttachments([xml('a &#x41;&#66; &lt;b&gt;')]).get('test-results/a/x.png'), 'a AB <b>');
  });

  it('titles are printable: control, newline and direction characters become spaces; 500 at most', () => {
    assert.equal(cleanTitle('a\nb\tc\u001bd\u202ee  f'), 'a b c d e f');
    assert.equal(cleanTitle('\u0000\u2066 '), undefined);
    assert.equal(cleanTitle('x'.repeat(600))?.length, 500);
    assert.equal(testOfFolder('---'), undefined);
  });

  it('a malformed or unreadable JUnit report is skipped with a warning; the evidence still goes', async () => {
    const { project, reports } = fixture();
    writeFileSync(join(reports, 'junit', 'broken.xml'), 'this is not xml at all');
    writeFileSync(join(reports, 'junit', 'locked.xml'), '<testsuites></testsuites>');
    chmodSync(join(reports, 'junit', 'locked.xml'), 0o000);
    try {
      const result = await push(project, { dryRun: true, env: {}, project: 'p', configDir: tmp('c-'), kind: 'gate' });
      assert.equal(result.exitCode, EXIT.ok, result.summary);
      const [m] = (result.data as { manifests: Array<{ manifest: BundleManifest; warnings: string[] }> }).manifests;
      assert.ok(
        m.warnings.some((w) => /junit\/broken\.xml is not a JUnit report/.test(w)),
        JSON.stringify(m.warnings),
      );
      if (process.getuid?.() !== 0)
        assert.ok(
          m.warnings.some((w) => /junit\/locked\.xml not read for test names/.test(w)),
          JSON.stringify(m.warnings),
        );
      assert.ok(m.manifest.artifacts.some((a) => a.kind === 'screenshot'));
      assert.equal(isJunit('this is not xml at all'), false);
      assert.equal(isJunit('<?xml version="1.0"?>\n<testsuite name="x">'), true);
    } finally {
      chmodSync(join(reports, 'junit', 'locked.xml'), 0o644);
    }
  });
});

describe('push: acceptance criteria binding (vgate.criteria/1)', () => {
  function criteriaDoc(overrides: Partial<CriteriaDocument> = {}): CriteriaDocument {
    return {
      schema: CRITERIA_SCHEMA,
      service: 'example-orders',
      commit: COMMIT,
      startedAt: '2026-11-29T10:00:00.000Z',
      summary: { accepted: 1, passed: 1, failed: 0, untested: 0, manual: 0, draft: 0, retired: 0 },
      stories: [
        {
          story: 'ORDERS',
          title: 'Create orders',
          ticket: 'ORD-100',
          url: null,
          file: 'services/example-orders/criteria/ORDERS.yaml',
          criteria: [
            {
              id: 'ORDERS-AC1',
              status: 'accepted',
              verifiedBy: 'auto',
              reason: null,
              given: 'a clerk',
              when: 'submits POST /orders',
              then: 'order created',
              priority: 'high',
              state: 'passed',
              tests: [{ title: '[ORDERS-AC1] creates order', file: 'orders.spec.ts', outcome: 'passed' }],
            },
          ],
        },
      ],
      unknown: [],
      ...overrides,
    };
  }

  function gateOnlyFixture(
    doc: CriteriaDocument | undefined,
    binding?: { sha256: string; summary: CriteriaDocument['summary'] } | null,
  ) {
    const root = tmp('vgate-push-criteria-');
    writeFileSync(join(root, 'vgate.yaml'), 'version: 0.3.0\nservicesDir: services\n');
    const reports = join(root, 'reports');
    mkdirSync(join(reports, 'coverage'), { recursive: true });
    let criteriaBytes: Buffer | undefined;
    if (doc !== undefined) {
      criteriaBytes = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
      writeFileSync(join(reports, 'coverage', 'criteria.json'), criteriaBytes);
    }
    const v: Record<string, unknown> = verdict('pass');
    if (binding !== undefined) {
      v.criteria = binding;
    } else if (criteriaBytes && doc) {
      v.criteria = { sha256: sha(criteriaBytes), summary: doc.summary };
    }
    writeFileSync(join(reports, 'verdict.json'), `${JSON.stringify(v, null, 2)}\n`);
    writeFileSync(join(reports, 'coverage', 'coverage.md'), '# Coverage\n');
    return { root, reports, project: readProject(root), criteriaBytes };
  }

  it('attaches coverage/criteria.json as a second document (vgate.criteria/1) when bound and valid', async () => {
    const doc = criteriaDoc();
    const { project, criteriaBytes } = gateOnlyFixture(doc);
    const configDir = await enrolled();
    const result = await push(project, { dryRun: false, configDir, env: GITHUB_PR, retry: FAST });
    assert.equal(result.exitCode, EXIT.ok, `${result.summary}\n${(result.text ?? []).join('\n')}`);
    const [bundle] = bundlesOf(result.data);
    const m = manifestOf(bundle.id);
    assert.equal(server.bundles.get(bundle.id)!.state, 'complete');
    assert.equal(m.documents.length, 2);
    assert.deepEqual(m.documents[1], {
      path: 'coverage/criteria.json',
      sha256: sha(criteriaBytes!),
      size: criteriaBytes!.length,
      mediaType: 'application/json',
      schema: CRITERIA_SCHEMA,
    });
    // Must not also appear in artifacts.
    assert.equal(
      m.artifacts.some((a) => a.path === 'coverage/criteria.json'),
      false,
    );
    assert.deepEqual(server.blobs.get(m.documents[1].sha256), criteriaBytes);
  });

  it('never attaches a criteria.json lying around when verdict.json has no criteria binding', async () => {
    const doc = criteriaDoc();
    const { project } = gateOnlyFixture(doc, undefined);
    // Overwrite verdict.json without criteria binding, leaving coverage/criteria.json on disk.
    writeFileSync(join(project.reportsDir, 'verdict.json'), `${JSON.stringify(verdict('pass'), null, 2)}\n`);
    const configDir = await enrolled();
    const result = await push(project, { dryRun: false, configDir, env: GITHUB_PR, retry: FAST });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    const [bundle] = bundlesOf(result.data);
    const m = manifestOf(bundle.id);
    assert.equal(m.documents.length, 1);
    assert.equal(m.documents[0].path, 'verdict.json');
    assert.equal(
      m.artifacts.some((a) => a.path === 'coverage/criteria.json'),
      false,
      'stray criteria.json must never be attached as an artifact either',
    );
  });

  it('refuses push (exit 1, sends nothing) when criteria.json is missing, stale, forged, or mismatched', async () => {
    const configDir = await enrolled();
    const doc = criteriaDoc();

    const forged = structuredClone(doc);
    forged.stories[0].criteria[0].tests = []; // claims passed with no tests!
    const forgedBytes = Buffer.from(`${JSON.stringify(forged, null, 2)}\n`, 'utf8');

    const cases: Array<[string, () => ReturnType<typeof gateOnlyFixture>, RegExp]> = [
      ['missing file', () => gateOnlyFixture(undefined, { sha256: 'a'.repeat(64), summary: doc.summary }), /missing/],
      [
        'stale / hash mismatch',
        () => gateOnlyFixture(doc, { sha256: 'b'.repeat(64), summary: doc.summary }),
        /does not match verdict\.json/,
      ],
      [
        'forged state (fails validateCriteriaDocument even with matching sha256)',
        () => gateOnlyFixture(forged, { sha256: sha(forgedBytes), summary: forged.summary }),
        /not valid.*not what its status and tests imply/,
      ],
      [
        'summary mismatch vs verdict.json',
        () => {
          const bytes = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
          return gateOnlyFixture(doc, {
            sha256: sha(bytes),
            summary: { ...doc.summary, passed: 0, untested: 1 },
          });
        },
        /summary does not match verdict\.json/,
      ],
      [
        'service mismatch vs manifest',
        () => gateOnlyFixture(criteriaDoc({ service: 'other-service' })),
        /for service other-service, not example-orders/,
      ],
      ['commit mismatch vs manifest', () => gateOnlyFixture(criteriaDoc({ commit: '0'.repeat(40) })), /for commit 0+/],
    ];

    for (const [label, make, pattern] of cases) {
      const beforeCalls = server.log.length;
      const { project } = make();
      // Pass --job and --cost-usd too to prove revalidation preserves binding problems.
      const result = await push(project, {
        dryRun: false,
        configDir,
        env: GITHUB_PR,
        retry: FAST,
        job: '11111111-1111-4111-8111-111111111111',
        cost: { usd: '0.10' },
      });
      assert.equal(result.exitCode, EXIT.failed, label);
      assert.equal(server.log.length, beforeCalls, `${label}: nothing must be sent to the server`);
      const [bundle] = bundlesOf(result.data);
      assert.match(bundle.error ?? '', pattern, label);
    }
  });

  it('fake server enforces the same 422 criteria rules (non-gate, hash, summary, service, commit, missing doc)', async () => {
    const configDir = await enrolled();
    const creds = loadCredentials({ configDir, env: {} })!.credentials;

    const sendRaw = async (
      kind: BundleManifest['kind'],
      docs: Array<{ path: string; schema: string; body: Buffer }>,
      overrides: Partial<BundleManifest> = {},
    ) => {
      const manifest: BundleManifest = {
        schema: 'vgate.bundle/1',
        id: bundleId('example-shop', 'pr', kind, sha(docs[0].body) + Math.random()),
        project: 'example-shop',
        service: 'example-orders',
        stage: 'pr',
        kind,
        title: `${kind} example-orders`,
        outcome: 'passed',
        verdict: kind === 'guard' ? 'auto' : 'pass',
        summary: 'ok',
        commit: { sha: COMMIT, dirty: false },
        startedAt: '2026-11-29T10:00:00.000Z',
        finishedAt: '2026-11-29T10:00:01.000Z',
        vgateVersion: 'dev',
        documents: docs.map((d) => ({
          path: d.path,
          sha256: sha(d.body),
          size: d.body.length,
          mediaType: 'application/json',
          schema: d.schema,
        })),
        artifacts: [],
        ...overrides,
      };
      const env = signEvidence(manifest, { algorithm: 'ed25519', key: creds.privateKeyPem, keyId: creds.keyId });
      const body = Buffer.from(JSON.stringify(env), 'utf8');
      const post = await httpRequest(`${server.url}/api/v1/bundles`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...signedRequestHeaders('POST', '/api/v1/bundles', creds, new Date(), sha(body)),
        },
        body,
      });
      if (post.status !== 200 && post.status !== 201) return post;
      for (const d of docs) {
        const put = await httpRequest(`${server.url}/api/v1/bundles/${manifest.id}/blobs/${sha(d.body)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(d.body.length) },
          body: d.body,
        });
        assert.equal(put.status, 204);
      }
      return httpRequest(`${server.url}/api/v1/bundles/${manifest.id}/complete`, { method: 'POST' });
    };

    const goodCriteria = Buffer.from(JSON.stringify(criteriaDoc()), 'utf8');
    const goodSummary = criteriaDoc().summary;

    // 1. Non-gate bundle carrying vgate.criteria/1 -> 422
    const guardDoc = Buffer.from(
      JSON.stringify({ schema: 'vgate.guard/1', decision: 'auto', service: 'example-orders' }),
    );
    const nonGate = await sendRaw('guard', [
      { path: 'guard.json', schema: 'vgate.guard/1', body: guardDoc },
      { path: 'coverage/criteria.json', schema: CRITERIA_SCHEMA, body: goodCriteria },
    ]);
    assert.equal(nonGate.status, 422);

    // 2. Hash mismatch vs verdict.json -> 422
    const wrongHashVerdict = Buffer.from(
      JSON.stringify({ ...verdict('pass'), criteria: { sha256: 'f'.repeat(64), summary: goodSummary } }),
    );
    const badHash = await sendRaw('gate', [
      { path: 'verdict.json', schema: 'vgate.verdict/1', body: wrongHashVerdict },
      { path: 'coverage/criteria.json', schema: CRITERIA_SCHEMA, body: goodCriteria },
    ]);
    assert.equal(badHash.status, 422);

    // 3. Summary mismatch vs verdict.json -> 422
    const wrongSummaryVerdict = Buffer.from(
      JSON.stringify({
        ...verdict('pass'),
        criteria: { sha256: sha(goodCriteria), summary: { ...goodSummary, passed: 0, untested: 1 } },
      }),
    );
    const badSummary = await sendRaw('gate', [
      { path: 'verdict.json', schema: 'vgate.verdict/1', body: wrongSummaryVerdict },
      { path: 'coverage/criteria.json', schema: CRITERIA_SCHEMA, body: goodCriteria },
    ]);
    assert.equal(badSummary.status, 422);

    // 4. Service mismatch vs manifest -> 422
    const otherSvcCriteria = Buffer.from(JSON.stringify(criteriaDoc({ service: 'other' })), 'utf8');
    const otherSvcVerdict = Buffer.from(
      JSON.stringify({ ...verdict('pass'), criteria: { sha256: sha(otherSvcCriteria), summary: goodSummary } }),
    );
    const badSvc = await sendRaw('gate', [
      { path: 'verdict.json', schema: 'vgate.verdict/1', body: otherSvcVerdict },
      { path: 'coverage/criteria.json', schema: CRITERIA_SCHEMA, body: otherSvcCriteria },
    ]);
    assert.equal(badSvc.status, 422);

    // 5. Commit mismatch vs manifest -> 422
    const otherCommitCriteria = Buffer.from(JSON.stringify(criteriaDoc({ commit: '0'.repeat(40) })), 'utf8');
    const otherCommitVerdict = Buffer.from(
      JSON.stringify({ ...verdict('pass'), criteria: { sha256: sha(otherCommitCriteria), summary: goodSummary } }),
    );
    const badCommit = await sendRaw('gate', [
      { path: 'verdict.json', schema: 'vgate.verdict/1', body: otherCommitVerdict },
      { path: 'coverage/criteria.json', schema: CRITERIA_SCHEMA, body: otherCommitCriteria },
    ]);
    assert.equal(badCommit.status, 422);

    // 6. Verdict binds criteria.json, but bundle omits it -> 422
    const boundVerdict = Buffer.from(
      JSON.stringify({ ...verdict('pass'), criteria: { sha256: sha(goodCriteria), summary: goodSummary } }),
    );
    const missingDoc = await sendRaw('gate', [{ path: 'verdict.json', schema: 'vgate.verdict/1', body: boundVerdict }]);
    assert.equal(missingDoc.status, 422);
  });
});

describe('push: cross-service journey bundles', () => {
  const J_DIGEST = `sha256:${'d'.repeat(64)}`;
  const J_DIGEST_ALT = `sha256:${'e'.repeat(64)}`;

  function journeyBlock(overrides: Partial<JourneyVerdictBlock> = {}): JourneyVerdictBlock {
    return {
      name: 'checkout',
      env: 'local',
      sealed: true,
      members: [
        { name: 'orders', service: 'orders', image: 'vgate/orders-app:1a2b3c', digest: null },
        { name: 'payments', service: 'payments', image: 'vgate/payments-app:4d5e6f', digest: null },
      ],
      edges: [{ from: 'orders', dependency: 'payments', to: 'payments', contract: 'compatible', bytes: 18234 }],
      notRun: [],
      ...overrides,
    };
  }

  function journeyVerdictDoc(block: JourneyVerdictBlock, overrides: Record<string, unknown> = {}) {
    return {
      schema: 'vgate.verdict/1',
      service: block.name,
      environment: block.env,
      verdict: 'pass',
      complete: true,
      startedAt: '2026-12-07T08:00:00.000Z',
      durationMs: 12_000,
      expectations: {},
      commit: { sha: COMMIT, dirty: false, fingerprint: 'f'.repeat(64) },
      steps: [
        { name: 'wiring', status: 'pass', exitCode: 0, durationMs: 20, log: 'reports/gate/wiring.log' },
        { name: 'test', status: 'pass', exitCode: 0, durationMs: 10_000, log: 'reports/gate/test.log' },
      ],
      tests: { total: 4, failed: 0, skipped: 0, knownFailures: [], failures: [] },
      journey: block,
      sandbox: { kind: block.sealed ? 'declared' : 'script', sealed: block.sealed, outbound: [] },
      evidence: {},
      ...overrides,
    };
  }

  function makeJourneyCriteriaDoc(): CriteriaDocument {
    return {
      schema: CRITERIA_SCHEMA,
      service: 'checkout',
      commit: COMMIT,
      startedAt: '2026-12-07T08:00:00.000Z',
      summary: { accepted: 1, passed: 1, failed: 0, untested: 0, manual: 0, draft: 0, retired: 0 },
      stories: [
        {
          story: 'CHECKOUT',
          title: 'Checkout',
          ticket: null,
          url: null,
          file: 'services/checkout/criteria/CHECKOUT.yaml',
          criteria: [
            {
              id: 'CHECKOUT-AC1',
              status: 'accepted',
              verifiedBy: 'auto',
              reason: null,
              given: 'a cart',
              when: 'customer pays',
              then: 'payment captured',
              priority: null,
              state: 'passed',
              tests: [{ title: '[CHECKOUT-AC1] pays', file: 'checkout.spec.ts', outcome: 'passed' }],
            },
          ],
        },
      ],
      unknown: [],
    };
  }

  it('pushes a journey verdict as kind journey with manifest.journey, title journey <name>/<env>, and bound criteria.json', async () => {
    const configDir = tmp('vgate-jpush-cfg-');
    server.tokens.set('tok-journey-1', 'shop');
    const enrolled = await enroll({
      server: server.url,
      token: 'tok-journey-1',
      name: 'j-runner',
      configDir,
      printEnv: false,
      force: false,
    });
    assert.equal(enrolled.ok, true);

    const root = tmp('vgate-jpush-');
    writeFileSync(join(root, 'vgate.yaml'), 'version: 0.3.0\nservicesDir: services\n');
    const reports = join(root, 'reports');
    const put = (rel: string, content: string) => {
      mkdirSync(dirname(join(reports, rel)), { recursive: true });
      writeFileSync(join(reports, rel), content);
    };

    const crit = makeJourneyCriteriaDoc();
    const critJson = `${JSON.stringify(crit, null, 2)}\n`;
    put('coverage/criteria.json', critJson);
    const block = journeyBlock();
    // A service gate's JUnit and coverage report from an earlier run in the same reports directory.
    put('junit/playwright-api.xml', '<testsuites tests="9"/>');
    put('coverage/summary.json', '{}');
    const earlier = new Date(Date.now() - 3_600_000);
    utimesSync(join(reports, 'junit/playwright-api.xml'), earlier, earlier);
    const doc = journeyVerdictDoc(block, {
      criteria: { sha256: sha(critJson), summary: crit.summary },
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      evidence: { junit: ['reports/junit/playwright-journey.xml'] },
    });
    put('verdict.json', `${JSON.stringify(doc, null, 2)}\n`);
    put('junit/playwright-journey.xml', '<testsuites tests="4"/>');
    put('gate/test.log', '4 tests passed');

    // --journey and --service together is a UsageError
    await assert.rejects(
      () =>
        push(readProject(root), {
          journey: 'checkout',
          service: 'orders',
          dryRun: true,
          configDir,
          retry: FAST,
        }),
      UsageError,
    );

    const res = await push(readProject(root), {
      server: server.url,
      journey: 'checkout',
      stage: 'pr',
      dryRun: false,
      configDir,
      retry: FAST,
      env: {},
    });
    assert.equal(res.ok, true, res.summary);
    assert.equal(res.exitCode, EXIT.ok);
    const pushed = (res.data as { bundles: PushedBundle[] }).bundles;
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].kind, 'journey');
    assert.equal(pushed[0].title, 'journey checkout/local');
    assert.equal(pushed[0].outcome, 'passed');

    const stored = server.bundles.get(pushed[0].id);
    assert.ok(stored);
    assert.equal(stored.state, 'complete');
    assert.equal(stored.manifest.service, 'checkout');
    assert.deepEqual(stored.manifest.journey, manifestJourney(block));
    assert.deepEqual(
      stored.manifest.documents.map((d) => d.schema),
      ['vgate.verdict/1', CRITERIA_SCHEMA],
    );
    // Only this run's evidence: the journey's JUnit and log, never the service gate's leftovers.
    assert.deepEqual(stored.manifest.artifacts.map((a) => [a.path, a.kind]).sort(), [
      ['gate/test.log', 'log'],
      ['junit/playwright-journey.xml', 'junit'],
    ]);
  });

  it('pushes a partial shared-env journey with outcome attention', async () => {
    const configDir = tmp('vgate-jpush-partial-cfg-');
    server.tokens.set('tok-journey-partial', 'shop');
    await enroll({
      server: server.url,
      token: 'tok-journey-partial',
      name: 'j-runner',
      configDir,
      printEnv: false,
      force: false,
    });

    const root = tmp('vgate-jpush-partial-');
    writeFileSync(join(root, 'vgate.yaml'), 'version: 0.3.0\nservicesDir: services\n');
    const reports = join(root, 'reports');
    mkdirSync(reports, { recursive: true });
    const block = journeyBlock({
      env: 'sit',
      sealed: false,
      members: [
        { name: 'orders', service: 'orders', image: null, digest: J_DIGEST },
        { name: 'payments', service: 'payments', image: null, digest: null },
      ],
      edges: [{ from: 'orders', dependency: 'payments', to: 'payments', contract: 'compatible', bytes: null }],
      notRun: ['cut connection @sealed'],
    });
    writeFileSync(
      join(reports, 'verdict.json'),
      JSON.stringify(journeyVerdictDoc(block, { complete: false }), null, 2),
    );

    const res = await push(readProject(root), {
      server: server.url,
      stage: 'sit',
      dryRun: false,
      configDir,
      retry: FAST,
      env: {},
    });
    assert.equal(res.ok, true, res.summary);
    const pushed = (res.data as { bundles: PushedBundle[] }).bundles;
    assert.equal(pushed[0].kind, 'journey');
    assert.equal(pushed[0].title, 'journey checkout/sit');
    assert.equal(pushed[0].outcome, 'attention');
  });

  it('refuses to push when validateJourneyBlock fails or manifest/verdict disagree (client and fake server 422)', async () => {
    const configDir = tmp('vgate-jpush-bad-cfg-');
    server.tokens.set('tok-journey-bad', 'shop');
    await enroll({
      server: server.url,
      token: 'tok-journey-bad',
      name: 'j-runner',
      configDir,
      printEnv: false,
      force: false,
    });
    const loaded = loadCredentials({ server: server.url, configDir, env: {} });
    assert.ok(loaded);
    const creds = loaded.credentials;

    // 1. Invalid journey block in verdict.json (sealed run with notRun non-empty) -> refused before sending
    const root = tmp('vgate-jpush-bad-');
    writeFileSync(join(root, 'vgate.yaml'), 'version: 0.3.0\nservicesDir: services\n');
    const reports = join(root, 'reports');
    mkdirSync(reports, { recursive: true });
    const badBlock = journeyBlock({ notRun: ['skipped @sealed'] });
    writeFileSync(join(reports, 'verdict.json'), JSON.stringify(journeyVerdictDoc(badBlock), null, 2));

    const badRes = await push(readProject(root), {
      server: server.url,
      stage: 'pr',
      dryRun: false,
      configDir,
      retry: FAST,
      env: {},
    });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.exitCode, EXIT.failed);
    const badBundles = (badRes.data as { bundles: PushedBundle[] }).bundles;
    assert.match(badBundles[0].error ?? '', /invalid journey block/);

    // 2. Client upload() refuses mutated manifest with journeyMismatch
    const goodRoot = tmp('vgate-jpush-mismatch-');
    writeFileSync(join(goodRoot, 'vgate.yaml'), 'version: 0.3.0\nservicesDir: services\n');
    const goodReports = join(goodRoot, 'reports');
    mkdirSync(goodReports, { recursive: true });
    const goodBlock = journeyBlock({
      env: 'sit',
      sealed: false,
      members: [
        { name: 'orders', service: 'orders', image: null, digest: J_DIGEST },
        { name: 'payments', service: 'payments', image: null, digest: J_DIGEST },
      ],
      edges: [{ from: 'orders', dependency: 'payments', to: 'payments', contract: 'compatible', bytes: null }],
    });
    const goodBody = Buffer.from(JSON.stringify(journeyVerdictDoc(goodBlock), null, 2), 'utf8');
    writeFileSync(join(goodReports, 'verdict.json'), goodBody);
    const { candidates } = collect(goodReports);
    const prep = await prepare(goodReports, candidates[0], {
      project: 'shop',
      stage: 'sit',
      ci: { provider: 'local' },
    });
    prep.manifest.journey!.members[0] = { ...prep.manifest.journey!.members[0], digest: J_DIGEST_ALT };
    await assert.rejects(() => upload(goodReports, prep, creds, FAST, {}), /members do not match/);

    // 3. Fake server returns 422 when manifest.journey disagrees with verdict.json (journeyMismatch)
    const tamperedManifest: BundleManifest = {
      ...prep.manifest,
      id: bundleId('shop', 'sit', 'journey', sha(goodBody)),
    };
    const signed = signEvidence(tamperedManifest, {
      algorithm: 'ed25519',
      key: creds.privateKeyPem,
      keyId: creds.keyId,
    });
    const postBody = Buffer.from(JSON.stringify(signed), 'utf8');
    const post = await httpRequest(`${server.url}/api/v1/bundles`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...signedRequestHeaders('POST', '/api/v1/bundles', creds, new Date(), sha(postBody)),
      },
      body: postBody,
    });
    assert.equal(post.status, 201);
    const put = await httpRequest(`${server.url}/api/v1/bundles/${tamperedManifest.id}/blobs/${sha(goodBody)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(goodBody.length) },
      body: goodBody,
    });
    assert.equal(put.status, 204);
    const complete = await httpRequest(`${server.url}/api/v1/bundles/${tamperedManifest.id}/complete`, {
      method: 'POST',
    });
    assert.equal(complete.status, 422);
    assert.match(complete.body, /members do not match/);

    // 4. Fake server returns 422 when kind is journey without manifest.journey
    const { journey: _omit, ...noJourneyManifest } = tamperedManifest;
    const noJourneySigned = signEvidence(
      { ...noJourneyManifest, id: '11111111-1111-5111-8111-111111111111' },
      { algorithm: 'ed25519', key: creds.privateKeyPem, keyId: creds.keyId },
    );
    const noJourneyBody = Buffer.from(JSON.stringify(noJourneySigned), 'utf8');
    const missingJourneyRes = await httpRequest(`${server.url}/api/v1/bundles`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...signedRequestHeaders('POST', '/api/v1/bundles', creds, new Date(), sha(noJourneyBody)),
      },
      body: noJourneyBody,
    });
    assert.equal(missingJourneyRes.status, 422);
    assert.match(missingJourneyRes.body, /journey bundle needs journey/);
  });
});
