import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';
import {
  BUILTIN_HARNESSES,
  HOOK_EVENTS,
  HOOK_SPECS,
  allow,
  applyHookInstall,
  deny,
  enforcementLevel,
  hookInstallStatus,
  hookSpec,
  hookTargetPath,
  isHookEvent,
  planHookInstall,
  readHookTarget,
  removeHookInstall,
  splitHookCommand,
  type HookInstallPlan,
} from './index.ts';

const scratch = mkdtempSync(join(tmpdir(), 'vgate-hooks-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** The command a harness is told to run; it carries the marker removal keys on. */
const COMMAND = '/opt/vgate/bin/vgate hook --event pre-commit';

function root(name: string): string {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function write(rootDir: string, relative: string, content: string): void {
  const path = join(rootDir, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function readFile(rootDir: string, relative: string): string {
  return readFileSync(join(rootDir, relative), 'utf8');
}

function readJson(rootDir: string, relative: string): Record<string, unknown> {
  return JSON.parse(readFile(rootDir, relative)) as Record<string, unknown>;
}

/** The plan a CLI would build after reading the target file, as `vgate hooks install` does. */
function planFromDisk(
  harness: string,
  rootDir: string,
  relative: string | undefined,
  command = COMMAND,
): HookInstallPlan {
  const existing =
    relative !== undefined && existsSync(join(rootDir, relative))
      ? { [relative]: readFile(rootDir, relative) }
      : undefined;
  return planHookInstall(harness, { command, root: rootDir, ...(existing !== undefined ? { existing } : {}) });
}

describe('hook protocol', () => {
  it('names the five lifecycle events and narrows unknown values away', () => {
    assert.deepEqual([...HOOK_EVENTS], ['session-start', 'pre-write', 'pre-commit', 'post-tool', 'stop']);
    assert.equal(isHookEvent('pre-commit'), true);
    assert.equal(isHookEvent('PreCommit'), false);
    assert.equal(isHookEvent(42), false);
    assert.equal(isHookEvent(undefined), false);
  });

  it('builds allow and deny decisions with exit codes a caller can branch on', () => {
    assert.deepEqual(allow(), { allow: true, exitCode: 0, output: {} });
    assert.deepEqual(deny('no evidence'), {
      allow: false,
      reason: 'no evidence',
      exitCode: 1,
      output: { stderr: 'no evidence' },
    });
    assert.equal(deny('bad event', 2).exitCode, 2);
    assert.equal(deny('stack down', 3).exitCode, 3);
  });
});

describe('hook registry', () => {
  it('declares a spec for every builtin harness and for dsh', () => {
    for (const id of BUILTIN_HARNESSES) {
      const spec = hookSpec(id);
      assert.ok(spec !== undefined, `missing hook spec for ${id}`);
      assert.equal(spec.harness, id);
      assert.ok(['command', 'plugin', 'none'].includes(spec.transport));
    }
    // dsh is not in BUILTIN_HARNESSES yet (the integrator adds it); the adapter ships ahead of that row.
    const dsh = hookSpec('dsh');
    assert.ok(dsh !== undefined, 'dsh hook spec must exist');
    assert.equal(dsh.transport, 'plugin');
    assert.equal(dsh.verified, true);
    assert.equal(dsh.pluginApiVerified, true);
    assert.deepEqual(Object.keys(dsh.events).sort(), ['pre-commit', 'pre-write']);
  });

  it('keeps an unverified claim honest instead of inventing a format', () => {
    for (const [id, spec] of Object.entries(HOOK_SPECS)) {
      assert.equal(typeof spec.supported, 'boolean', `${id} supported`);
      assert.equal(typeof spec.verified, 'boolean', `${id} verified`);
      if (spec.transport === 'command') {
        assert.ok(spec.configPath !== undefined, `${id} command transport needs a configPath`);
        assert.ok(spec.merge === 'grouped' || spec.merge === 'flat', `${id} command transport needs a merge`);
      }
      if (!spec.verified) {
        assert.ok(
          spec.instructions !== undefined && spec.instructions.length > 0,
          `${id} unverified needs instructions`,
        );
      }
    }
  });

  it('derives the enforcement level from the adapter, never better than advisory for unknown ids', () => {
    assert.equal(enforcementLevel('claude'), 'full');
    assert.equal(enforcementLevel('codex'), 'full');
    assert.equal(enforcementLevel('cursor'), 'full');
    assert.equal(enforcementLevel('dsh'), 'full');
    assert.equal(enforcementLevel('pi'), 'gate-only');
    assert.equal(enforcementLevel('agy'), 'gate-only');
    assert.equal(enforcementLevel('opencode'), 'gate-only');
    assert.equal(enforcementLevel('grokbot'), 'advisory');
    assert.equal(enforcementLevel('not-a-harness'), 'advisory');
    for (const [id, spec] of Object.entries(HOOK_SPECS)) {
      if (spec.transport === 'none') assert.notEqual(enforcementLevel(id), 'full', `${id} cannot claim full`);
    }
  });
});

describe('planHookInstall (pure)', () => {
  it('writes nothing while planning', () => {
    const dir = root('pure');
    const claudePlan = planHookInstall('claude', { command: COMMAND, root: dir });
    const dshPlan = planHookInstall('dsh', { command: COMMAND, root: dir });

    assert.equal(claudePlan.writes.length, 1);
    assert.equal(dshPlan.writes.length, 1);
    assert.deepEqual(readdirSync(dir), []);
  });

  it('plans a generated plugin for a plugin adapter and no JSON merge', () => {
    const dir = root('plugin-plan');
    const plan = planHookInstall('dsh', { command: COMMAND, root: dir });

    assert.equal(plan.transport, 'plugin');
    assert.equal(plan.path, join(dir, '.dsh/vgate-hook.js'));
    assert.equal(plan.writes.length, 1);
    assert.equal(plan.writes[0].action, 'create');
    assert.ok(!plan.writes[0].path.endsWith('.json'));
    assert.match(plan.writes[0].content, /ctx\.on\('tools\/pre-execute'/);
    assert.match(plan.writes[0].content, /--event/);
    // The vgate path is one absolute argv token, never a shell string that needs quoting.
    assert.match(plan.writes[0].content, /const VGATE_ARGV = \["\/opt\/vgate\/bin\/vgate","hook"\]/);
    assert.match(plan.instructions ?? '', /cordis\.patch\.yml/);
  });

  it('exposes each adapter target and reads it back for accurate plan actions', () => {
    const dir = root('plan-inputs');
    assert.equal(hookTargetPath('claude'), '.claude/settings.json');
    assert.equal(hookTargetPath('dsh'), '.dsh/vgate-hook.js');
    assert.equal(hookTargetPath('agy'), undefined);
    assert.deepEqual(readHookTarget('claude', dir), {});

    applyHookInstall(planHookInstall('claude', { command: COMMAND, root: dir }));
    const inputs = readHookTarget('claude', dir);
    assert.deepEqual(Object.keys(inputs), ['.claude/settings.json']);

    const replan = planHookInstall('claude', { command: COMMAND, root: dir, existing: inputs });
    assert.equal(replan.writes[0].action, 'unchanged');
  });

  it('plans nothing for a none transport, and refuses an unverified format', () => {
    const dir = root('no-writes');

    const agy = planHookInstall('agy', { command: COMMAND, root: dir });
    assert.equal(agy.transport, 'none');
    assert.deepEqual(agy.writes, []);
    assert.ok((agy.instructions ?? '').length > 0);

    const pi = planHookInstall('pi', { command: COMMAND, root: dir });
    assert.deepEqual(pi.writes, []);

    const opencode = planHookInstall('opencode', { command: COMMAND, root: dir });
    assert.equal(opencode.verified, false);
    assert.deepEqual(opencode.writes, []);
    assert.match(opencode.instructions ?? '', /unverified/i);

    assert.throws(() => planHookInstall('not-a-harness', { command: COMMAND, root: dir }), /Unknown harness/);
    assert.deepEqual(readdirSync(dir), []);
  });
});

describe('merge semantics', () => {
  it('preserves unrelated keys and other tools hooks in a grouped config', () => {
    const dir = root('merge-grouped');
    write(
      dir,
      '.claude/settings.json',
      `${JSON.stringify(
        {
          permissions: { allow: ['Read'] },
          model: 'opus',
          hooks: {
            PreToolUse: [
              {
                matcher: 'Artifact',
                hooks: [{ type: 'command', command: '/usr/local/bin/other-tool.sh' }],
              },
            ],
            SessionStart: [{ hooks: [{ type: 'command', command: 'echo hello' }] }],
          },
        },
        null,
        2,
      )}\n`,
    );

    const result = applyHookInstall(planFromDisk('claude', dir, '.claude/settings.json'));
    assert.deepEqual(result.written, [join(dir, '.claude/settings.json')]);
    assert.deepEqual(result.unchanged, []);

    const settings = readJson(dir, '.claude/settings.json') as {
      permissions: { allow: string[] };
      model: string;
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>>;
    };
    assert.deepEqual(settings.permissions, { allow: ['Read'] });
    assert.equal(settings.model, 'opus');
    assert.deepEqual(Object.keys(settings.hooks).sort(), ['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop']);

    const preToolUse = settings.hooks.PreToolUse;
    assert.deepEqual(
      preToolUse.map((group) => group.matcher),
      ['Artifact', 'Write', 'Edit', 'Bash'],
    );
    assert.deepEqual(preToolUse[0].hooks, [{ type: 'command', command: '/usr/local/bin/other-tool.sh' }]);
    assert.equal(preToolUse[3].hooks.at(-1)?.command, COMMAND);
    // session-level events carry no matcher; the user's own handler stays first.
    assert.deepEqual(
      settings.hooks.SessionStart[0].hooks.map((handler) => handler.command),
      ['echo hello', COMMAND],
    );
  });

  it('merges into a flat cursor config without flattening grouped assumptions', () => {
    const dir = root('merge-flat');
    write(
      dir,
      '.cursor/hooks.json',
      `${JSON.stringify(
        {
          version: 1,
          hooks: { postToolUse: [{ command: '/Users/x/hook.sh Start', matcher: '^(Shell|MCP:.+)$' }] },
        },
        null,
        2,
      )}\n`,
    );

    applyHookInstall(planFromDisk('cursor', dir, '.cursor/hooks.json'));

    const config = readJson(dir, '.cursor/hooks.json') as {
      version: number;
      hooks: Record<string, Array<{ command: string; matcher?: string; hooks?: unknown }>>;
    };
    assert.equal(config.version, 1);
    assert.deepEqual(Object.keys(config.hooks).sort(), [
      'beforeShellExecution',
      'postToolUse',
      'preToolUse',
      'sessionStart',
      'stop',
    ]);
    assert.deepEqual(config.hooks.postToolUse[0], {
      command: '/Users/x/hook.sh Start',
      matcher: '^(Shell|MCP:.+)$',
    });
    assert.deepEqual(config.hooks.postToolUse[1], { command: COMMAND });
    // Cursor entries stay flat: our entry has no nested hooks array.
    assert.equal(config.hooks.preToolUse[0].hooks, undefined);
  });

  it('reports a re-install as unchanged and leaves the file byte-identical', () => {
    const dir = root('idempotent');
    applyHookInstall(planFromDisk('claude', dir, '.claude/settings.json'));
    const first = readFile(dir, '.claude/settings.json');

    const replan = planFromDisk('claude', dir, '.claude/settings.json');
    assert.equal(replan.writes[0].action, 'unchanged');

    const second = applyHookInstall(replan);
    assert.deepEqual(second.written, []);
    assert.deepEqual(second.unchanged, [join(dir, '.claude/settings.json')]);
    assert.equal(readFile(dir, '.claude/settings.json'), first);
  });
});

describe('removeHookInstall', () => {
  it('removes only vgate entries and leaves user hooks in place', () => {
    const dir = root('remove-user-hooks');
    write(
      dir,
      '.claude/settings.json',
      `${JSON.stringify(
        {
          permissions: { allow: ['Read'] },
          hooks: {
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/guard.sh' }] }],
            Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }],
          },
        },
        null,
        2,
      )}\n`,
    );
    applyHookInstall(planFromDisk('claude', dir, '.claude/settings.json'));
    assert.equal(hookInstallStatus('claude', dir), 'installed');

    const removal = removeHookInstall('claude', dir);
    assert.deepEqual(removal.removed, [join(dir, '.claude/settings.json')]);
    assert.deepEqual(removal.skipped, []);
    assert.ok(existsSync(join(dir, '.claude/settings.json')));

    const settings = readJson(dir, '.claude/settings.json') as {
      permissions: { allow: string[] };
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>>;
    };
    assert.deepEqual(settings.permissions, { allow: ['Read'] });
    assert.deepEqual(Object.keys(settings.hooks).sort(), ['PreToolUse', 'Stop']);
    assert.deepEqual(settings.hooks.PreToolUse, [
      { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/guard.sh' }] },
    ]);
    assert.deepEqual(settings.hooks.Stop, [{ hooks: [{ type: 'command', command: 'say done' }] }]);
    assert.equal(hookInstallStatus('claude', dir), 'missing');
  });

  it('deletes a config file it created, and never a file it did not', () => {
    const created = root('remove-created');
    applyHookInstall(planFromDisk('claude', created, '.claude/settings.json'));
    assert.ok(existsSync(join(created, '.claude/settings.json')));
    const removedFile = removeHookInstall('claude', created);
    assert.deepEqual(removedFile.removed, [join(created, '.claude/settings.json')]);
    assert.equal(existsSync(join(created, '.claude/settings.json')), false);

    const preexisting = root('remove-preexisting');
    write(preexisting, '.claude/settings.json', `${JSON.stringify({ model: 'sonnet' }, null, 2)}\n`);
    applyHookInstall(planFromDisk('claude', preexisting, '.claude/settings.json'));
    const removedEntries = removeHookInstall('claude', preexisting);
    assert.deepEqual(removedEntries.removed, [join(preexisting, '.claude/settings.json')]);
    assert.ok(existsSync(join(preexisting, '.claude/settings.json')));
    assert.deepEqual(readJson(preexisting, '.claude/settings.json'), { model: 'sonnet' });
  });

  it('leaves a file with nothing of ours untouched', () => {
    const dir = root('remove-nothing');
    write(dir, '.cursor/hooks.json', `${JSON.stringify({ version: 1, hooks: {} }, null, 2)}\n`);
    const removal = removeHookInstall('cursor', dir);
    assert.deepEqual(removal.removed, []);
    assert.deepEqual(removal.skipped, [join(dir, '.cursor/hooks.json')]);
  });
});

describe('status and round trips', () => {
  it('round-trips a command adapter: missing, installed, missing', () => {
    const dir = root('round-trip-command');
    assert.equal(hookInstallStatus('claude', dir), 'missing');
    applyHookInstall(planFromDisk('claude', dir, '.claude/settings.json'));
    assert.equal(hookInstallStatus('claude', dir), 'installed');
    removeHookInstall('claude', dir);
    assert.equal(hookInstallStatus('claude', dir), 'missing');
  });

  it('round-trips the dsh plugin: missing, installed, missing', () => {
    const dir = root('round-trip-plugin');
    assert.equal(hookInstallStatus('dsh', dir), 'missing');
    applyHookInstall(planFromDisk('dsh', dir, '.dsh/vgate-hook.js'));
    assert.equal(hookInstallStatus('dsh', dir), 'installed');
    const removal = removeHookInstall('dsh', dir);
    assert.deepEqual(removal.removed, [join(dir, '.dsh/vgate-hook.js')]);
    assert.equal(hookInstallStatus('dsh', dir), 'missing');
  });

  it('reports outdated when only some events are installed, and unsupported where nothing can be', () => {
    const dir = root('outdated');
    write(
      dir,
      '.claude/settings.json',
      `${JSON.stringify(
        {
          hooks: {
            SessionStart: [
              { hooks: [{ type: 'command', command: '/opt/vgate/bin/vgate hook --event session-start' }] },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );
    assert.equal(hookInstallStatus('claude', dir), 'outdated');
    assert.equal(hookInstallStatus('agy', dir), 'unsupported');
    assert.equal(hookInstallStatus('pi', dir), 'unsupported');
    assert.equal(hookInstallStatus('not-a-harness', dir), 'unsupported');
  });
});

describe('applyHookInstall', () => {
  it('refuses an unverified adapter unless the caller opts in', () => {
    const dir = root('unverified-apply');
    const plan = planHookInstall('opencode', { command: COMMAND, root: dir });

    assert.throws(() => applyHookInstall(plan), /unverified/);
    assert.deepEqual(applyHookInstall(plan, { allowUnverified: true }), { written: [], unchanged: [] });
    assert.deepEqual(readdirSync(dir), []);
  });

  it('splits the hook command into argv without shell quoting', () => {
    assert.deepEqual(splitHookCommand(COMMAND), { binary: '/opt/vgate/bin/vgate', args: ['hook'] });
    assert.deepEqual(splitHookCommand('  vgate   hooks  install '), {
      binary: 'vgate',
      args: ['hooks', 'install'],
    });
  });
});

describe('generated dsh plugin', () => {
  type PreToolHandler = (exec: { name: string; arguments?: unknown }, next: () => Promise<string>) => Promise<unknown>;
  type PluginModule = { apply: (ctx: { on: (name: string, handler: PreToolHandler) => void }) => void };

  it('registers tools/pre-execute and denies a write when vgate cannot run', async () => {
    const dir = root('plugin-runtime');
    const command = join(scratch, 'no-such-vgate hook --event pre-commit');
    applyHookInstall(planHookInstall('dsh', { command, root: dir }));

    const module = (await import(pathToFileURL(join(dir, '.dsh/vgate-hook.js')).href)) as PluginModule;
    const handlers: PreToolHandler[] = [];
    module.apply({
      on: (name, handler) => {
        assert.equal(name, 'tools/pre-execute');
        handlers.push(handler);
      },
    });
    assert.equal(handlers.length, 1);

    const next = () => Promise.resolve('next');
    assert.equal(await handlers[0]({ name: 'read', arguments: { path: 'a.ts' } }, next), 'next');

    const decision = (await handlers[0]({ name: 'write', arguments: { path: 'a.ts' } }, next)) as {
      kind?: string;
      reason?: string;
    };
    assert.equal(decision.kind, 'deny');
    assert.match(decision.reason ?? '', /vgate hook could not run/);
  });
});
