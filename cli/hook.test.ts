/**
 * `vgate hook` answers a harness from evidence already on disk, so the tests are about the two things that can go
 * wrong: trusting a verdict that describes another tree, and letting a denial through as a non-blocking exit.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readProject, type ProjectConfig } from '../framework/project.ts';
import { freshVerdict, hook, hooks, parseHookEvent } from './hook.ts';
import { readAuthorClaim } from './decide.ts';
import { detectAuthor } from '../packages/verification/claim.ts';
import { treeState, type TreeState } from './commit.ts';

/** A project on a real git repository, because a verdict is judged against the commit it was computed on. */
function project(): { project: ProjectConfig; tree: TreeState } {
  const root = mkdtempSync(join(tmpdir(), 'vgate-hook-'));
  writeFileSync(join(root, 'vgate.yaml'), 'version: 0.1.1\nservicesDir: services\n');
  mkdirSync(join(root, 'services', 'api'), { recursive: true });
  writeFileSync(join(root, 'services', 'api', 'service.yaml'), 'name: api\n');
  const run = (args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  run(['init', '--quiet']);
  run(['add', '-A']);
  run(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '--quiet', '-m', 'init']);
  const config = readProject(root);
  return { project: config, tree: treeState(config) };
}

function writeVerdict(config: ProjectConfig, verdict: Record<string, unknown>): void {
  mkdirSync(config.reportsDir, { recursive: true });
  writeFileSync(join(config.reportsDir, 'verdict.json'), JSON.stringify(verdict, null, 2));
}

function passing(config: ProjectConfig, tree: TreeState, overrides: Record<string, unknown> = {}): void {
  writeVerdict(config, {
    schema: 'vgate.verdict/1',
    service: 'api',
    verdict: 'pass',
    complete: true,
    commit: { sha: tree.sha, dirty: tree.dirty, fingerprint: tree.fingerprint },
    ...overrides,
  });
}

function readJsonLines(file: string): Record<string, unknown>[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Every `author-claim-<sha>.json` the reports directory holds (packages/verification/claim.ts:claimPath). */
function claimsOf(config: ProjectConfig): Record<string, unknown>[] {
  if (!existsSync(config.reportsDir)) return [];
  return readdirSync(config.reportsDir)
    .filter((name) => name.startsWith('author-claim-') && name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(join(config.reportsDir, name), 'utf8')) as Record<string, unknown>);
}

describe('vgate hook', () => {
  it('a verdict for this commit and this tree is the only one a hook accepts', () => {
    const { project: config, tree } = project();
    const none = freshVerdict(config, tree);
    assert.equal(none.ok, false);
    assert.match(none.reason, /has not run/);

    passing(config, tree);
    assert.equal(freshVerdict(config, tree).ok, true);

    // Another commit: the gate answered a different question.
    passing(config, tree, { commit: { sha: 'a'.repeat(40), dirty: false, fingerprint: null } });
    assert.equal(freshVerdict(config, tree).ok, false);

    // The same commit with a tree edited after the gate ran.
    passing(config, tree, { commit: { sha: tree.sha, dirty: true, fingerprint: 'not-this-tree' } });
    const changed = freshVerdict(config, tree);
    assert.equal(changed.ok, false);
    assert.match(changed.reason, /changed after the gate ran/);

    // A `--steps` subset is not a gate result.
    passing(config, tree, { complete: false });
    assert.match(freshVerdict(config, tree).reason, /partial run/);

    // A failing verdict is never a pass, whatever else it says.
    passing(config, tree, { verdict: 'fail' });
    assert.equal(freshVerdict(config, tree).ok, false);
  });

  it('pre-commit denies without a fresh verdict and names the command that produces one', () => {
    const { project: config } = project();
    const denied = hook(config, { event: 'pre-commit', harness: 'codex', stdin: '{"tool_name":"Bash"}' });
    assert.equal(denied.ok, false);
    assert.equal(denied.exitCode, 1);
    assert.equal(denied.next[0], 'vgate gate --service api');
    const data = denied.data as { decision: { allow: boolean; output: { stderr?: string } } };
    assert.equal(data.decision.allow, false);
    assert.match(data.decision.output.stderr ?? '', /vgate gate/);
  });

  it('a denial blocks Claude Code, which ignores a non-zero exit it does not recognise as blocking', () => {
    const { project: config } = project();
    assert.equal(hook(config, { event: 'pre-commit', harness: 'claude' }).exitCode, 2);
    assert.equal(hook(config, { event: 'pre-commit', harness: 'codex' }).exitCode, 1);
    assert.equal(hook(config, { event: 'pre-commit', harness: 'dsh' }).exitCode, 1);
  });

  it('a passing verdict lets the same call through', () => {
    const { project: config, tree } = project();
    passing(config, tree);
    const allowed = hook(config, {
      event: 'pre-write',
      harness: 'claude',
      stdin: '{"tool_input":{"file_path":"a.ts"}}',
    });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.exitCode, 0);
    assert.deepEqual(allowed.next, []);
  });

  it('records every call in the trail, including a refusal and the tool it refused', () => {
    const { project: config } = project();
    hook(config, { event: 'session-start', harness: 'claude', stdin: '{"session_id":"s-1"}' });
    const denied = hook(config, {
      event: 'post-tool',
      harness: 'claude',
      stdin: '{"tool_name":"Bash","tool_input":{"command":"git commit -m wip"}}',
    });
    assert.equal(denied.ok, true, 'post-tool never decides');
    const rows = readJsonLines(join(config.root, '.vgate', 'trail.jsonl'));
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.['event'], 'session-start');
    assert.equal(rows[1]?.['tool'], 'Bash');
    assert.equal(rows[1]?.['command'], 'git commit -m wip');
    assert.equal(typeof rows[1]?.['digest'], 'string', 'the chain is intact');
    // The refusal itself is in the trail, because the trail is also the audit of enforcement.
    hook(config, { event: 'pre-commit', harness: 'claude' });
    const refused = readJsonLines(join(config.root, '.vgate', 'trail.jsonl'))[2];
    assert.equal(refused?.['allow'], false);
    assert.match(String(refused?.['reason']), /the gate has not run/);
  });

  it('session-start writes a claim bound to this tree, and keeps one per commit', () => {
    const { project: config, tree } = project();
    hook(config, { event: 'session-start', harness: 'claude', stdin: '{"session_id":"s-1"}' });
    hook(config, { event: 'post-tool', harness: 'claude', stdin: '{"tool_name":"Read"}' });
    const claims = claimsOf(config);
    assert.equal(claims.length, 1, 'one claim per commit: it is replaced, not duplicated');
    const claim = claims[0] as {
      schema: string;
      tree: { headSha: string | null };
      detected: { harness: string };
      declared?: { harness?: string };
    };
    assert.equal(claim.schema, 'vgate.claim/1');
    assert.equal(claim.tree.headSha, tree.sha);
    // The attestation is what the environment says, never what the caller asked for: a claim that echoed
    // `--harness` would be exactly as forgeable as the flag it replaces.
    assert.equal(claim.detected.harness, detectAuthor(process.env).harness);
    assert.equal(claim.declared?.harness, 'claude');
  });

  it('stop lets a clean tree end and holds a changed one to the gate', () => {
    const { project: config } = project();
    const clean = hook(config, { event: 'stop', harness: 'claude' });
    assert.equal(clean.ok, true, 'a clean tree has nothing to prove');

    // Change a tracked file: now the session ends with work that no gate verified.
    writeFileSync(join(config.root, 'vgate.yaml'), 'version: 0.1.1\nservicesDir: services\n# edited\n');
    const dirty = hook(config, { event: 'stop', harness: 'claude' });
    assert.equal(dirty.ok, false);
    assert.equal(dirty.exitCode, 2, 'claude blocks on 2');
    assert.match(dirty.summary, /the gate has not run/);
    assert.equal((dirty.data as { decision: { allow: boolean } }).decision.allow, false);
  });

  it('installs one command per event, pinned to the harness, and removes only that', () => {
    const { project: config } = project();
    assert.equal(hooks(config, 'install', { harness: 'claude' }).ok, true);

    const settings = JSON.parse(readFileSync(join(config.root, '.claude', 'settings.json'), 'utf8')) as {
      hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
    };
    const bash = settings.hooks['PreToolUse']?.find((group) => group.matcher === 'Bash');
    const command = bash?.hooks[0]?.command ?? '';
    // The event must be in the command: a hook handed no event cannot decide what to check.
    assert.match(command, /--event pre-commit/);
    // The harness must be pinned: detection alone picks the wrong exit code in the wrong environment, and a denial
    // Claude Code reads as a non-blocking error is a fail-open.
    assert.match(command, /--harness claude/);

    const status = hooks(config, 'status', {});
    const rows = (status.data as { harnesses: { harness: string; status: string }[] }).harnesses;
    assert.equal(rows.find((row) => row.harness === 'claude')?.status, 'installed');

    assert.equal(hooks(config, 'uninstall', { harness: 'claude' }).ok, true);
    assert.equal(existsSync(join(config.root, '.claude', 'settings.json')), false, 'a file vgate created is removed');
    const after = (hooks(config, 'status', {}).data as { harnesses: { harness: string; status: string }[] }).harnesses;
    assert.equal(after.find((row) => row.harness === 'claude')?.status, 'missing');
  });

  it('a verdict stands on a tree that carries a trail, and the claim verifies for that same tree', () => {
    const { project: config } = project();
    process.env['VGATE_SIGNING_KEY'] = 'test-key-0123456789';
    try {
      hook(config, { event: 'session-start', harness: 'claude', stdin: '{}' });
      assert.ok(existsSync(join(config.root, '.vgate', 'trail.jsonl')), 'the trail is on disk');

      // cli/commit.ts owns the exclusion of `.vgate/`, so the fingerprint the gate would record and the one the hook
      // compares describe the same tree. Excluding it in only one of them made every gated tree look changed.
      const tree = treeState(config);
      passing(config, tree);
      assert.equal(freshVerdict(config, tree).ok, true, 'the trail is vgate state, not part of the judged tree');
      assert.equal(hook(config, { event: 'pre-commit', harness: 'claude' }).ok, true);

      const verified = readAuthorClaim(config.reportsDir, tree, 'test-key-0123456789');
      // Attested by the environment (this session is DSH), not by what the caller declared.
      assert.equal(verified.claim?.detected.harness, detectAuthor(process.env).harness);
      assert.equal(verified.claim?.declared?.harness, 'claude');
      assert.equal(readAuthorClaim(config.reportsDir, tree, 'another-key').claim, undefined, 'a wrong key is absent');
      assert.equal(
        readAuthorClaim(config.reportsDir, { ...tree, fingerprint: 'another-tree' }, 'test-key-0123456789').claim,
        undefined,
        'a claim for another tree is absent',
      );
    } finally {
      delete process.env['VGATE_SIGNING_KEY'];
    }
  });

  it('--event is required and must be one of the five', () => {
    assert.throws(() => parseHookEvent(undefined), /--event needs one of/);
    assert.throws(() => parseHookEvent('pre-flight'), /Unknown --event/);
    assert.equal(parseHookEvent('post-tool'), 'post-tool');
  });
});
