import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { JUDGE_SECRET, withoutJudgeSecrets } from './secrets.ts';

const ROOT = join(import.meta.dirname, '..', '..');

describe('JUDGE_SECRET', () => {
  it("names the judge's credentials and nothing a pull request's code needs", () => {
    for (const key of [
      'VGATE_SIGNING_KEY',
      'VGATE_SIGNING_PRIVATE_KEY',
      'VGATE_SIGNING_PUBLIC_KEY',
      'VGATE_RUNNER_KEY',
      'VGATE_RUNNER_KEY_ID',
      'VGATE_ENROLL_TOKEN',
      'VGATE_OIDC_ISSUER',
      'VGATE_OIDC_AUDIENCE',
      'VGATE_READ_TOKEN',
      'VGATE_ID_TOKEN',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'actions_id_token_request_token',
      'VGATE_FACTORY_TOKEN',
      'VGATE_WEBHOOK_SECRET',
      'VGATE_WEBHOOK_SECRET_GITHUB',
      'VGATE_ALLOW_AUTONOMY',
      'vgate_signing_key',
    ])
      assert.ok(JUDGE_SECRET.test(key), key);
    for (const key of [
      'VGATE_PROJECT',
      'VGATE_SERVER',
      'VGATE_STAGE',
      'VGATE_PROJECT_SLUG',
      'ACTIONS_ID_TOKEN_REQUEST_URL',
      'PATH',
      'HOME',
      'SERVICE',
    ])
      assert.ok(!JUDGE_SECRET.test(key), key);
  });
  it('withoutJudgeSecrets keeps everything else', () => {
    assert.deepEqual(withoutJudgeSecrets({ PATH: '/bin', VGATE_RUNNER_KEY: 'k', VGATE_SERVER: 'https://x' }), {
      PATH: '/bin',
      VGATE_SERVER: 'https://x',
    });
  });
  it('withoutJudgeSecrets drops the CI tokens: a read token, a GitLab ID token, the GitHub OIDC request bearer', () => {
    assert.deepEqual(
      withoutJudgeSecrets({
        PATH: '/bin',
        VGATE_READ_TOKEN: 'vgr_x',
        VGATE_ID_TOKEN: 'a.b.c',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'bearer',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://pipelines.actions.githubusercontent.com/x?api-version=2.0',
      }),
      {
        PATH: '/bin',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://pipelines.actions.githubusercontent.com/x?api-version=2.0',
      },
    );
  });
});

/**
 * Calls to child_process that do not pass an environment stripped of the judge's secrets, and why each is safe. A
 * new spawn that runs anything the pull request controls (its code, its config, a tool that loads either) must pass
 * `env: withoutJudgeSecrets(...)` or `toolEnv()` instead of being added here.
 */
const ALLOWED: Array<{ file: string; call: RegExp; why: string }> = [
  {
    file: 'cli/build.ts',
    call: /^\(command, argv/,
    why: "release tooling, run on vgate's own checkout, never in a project",
  },
  { file: 'cli/scratch.ts', call: /^\('git'/, why: "git diff/apply into vgate's own scratch copy" },
  { file: 'cli/scratch.ts', call: /^\('ps'/, why: 'ps reading a process start time' },
  {
    file: 'cli/project.ts',
    call: /^\(command, args, \{ cwd, encoding: 'utf8', timeout: timeoutMs, env: env \?\? process\.env/,
    why: 'capture(): a wrapper; callers running project code pass toolEnv(), the rest run git, docker info, or vgate itself',
  },
  {
    file: 'packages/verification/formal.ts',
    call: /^\('git'/,
    why: 'git log / ls-files for sync drift (syncCommit, syncHash)',
  },
  { file: 'packages/verification/patch-id.ts', call: /^\('git'/, why: 'git diff / patch-id' },
  {
    file: 'packages/adapters/hooks.ts',
    call: /^\(VGATE_ARGV\[0\]/,
    why: 'runs vgate itself (the judge), which may need its own key',
  },
  {
    file: 'framework/cli/perf.ts',
    call: /^\(\s*'k6'/,
    why: 'runs as a gate step, whose environment the gate already stripped (cli/gate.ts)',
  },
  {
    file: 'framework/cli/schemathesis.ts',
    call: /^\('uvx'/,
    why: 'runs as a gate step, whose environment the gate already stripped (cli/gate.ts)',
  },
];

function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith('.ts') && !path.endsWith('.test.ts') && !path.endsWith('.d.ts')) out.push(path);
    }
  };
  for (const dir of ['cli', 'framework', 'packages']) walk(join(ROOT, dir));
  return out;
}

/** The names a file binds to child_process functions: `spawn`, `run` (for `spawn as run`), `cp.spawn`. */
function childProcessNames(source: string): string[] {
  const names: string[] = [];
  for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](?:node:)?child_process['"]/g))
    for (const part of m[1].split(',')) {
      const binding = part.trim().replace(/^type\s+/, '');
      if (binding === '' || part.trim().startsWith('type ')) continue;
      const [imported, local] = binding.split(/\s+as\s+/);
      if (/^(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)$/.test(imported)) names.push(local ?? imported);
    }
  for (const m of source.matchAll(/import\s+(?:\*\s+as\s+)?(\w+)\s+from\s*['"](?:node:)?child_process['"]/g))
    for (const fn of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'])
      names.push(`${m[1]}.${fn}`);
  return names;
}

/** The call's argument list, from `(` to its matching `)`, without comments; string literals kept, not parsed. */
function argumentsAt(source: string, open: number): string {
  let depth = 0;
  let out = '';
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (c === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i = source.indexOf('*/', i + 2) + 1;
      out += ' ';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const start = i;
      for (i++; i < source.length && source[i] !== c; i++) if (source[i] === '\\') i++;
      out += source.slice(start, i + 1);
      continue;
    }
    out += c;
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return out;
  }
  return out;
}

describe("every program vgate starts gets an environment without the judge's secrets", () => {
  it('no child_process call in cli/, framework/ or packages/ inherits or forwards the full environment', () => {
    const offenders: string[] = [];
    const used = new Set<(typeof ALLOWED)[number]>();
    let calls = 0;
    for (const file of sources()) {
      const source = readFileSync(file, 'utf8');
      const rel = relative(ROOT, file).split('\\').join('/');
      for (const name of childProcessNames(source)) {
        const pattern = new RegExp(`(?<![\\w.$])${name.replace('.', '\\.')}\\s*\\(`, 'g');
        for (const m of source.matchAll(pattern)) {
          calls++;
          const args = argumentsAt(source, m.index + m[0].length - 1);
          const flat = args.replace(/\s+/g, ' ');
          const hasEnv = /[{,]\s*env\s*[:,}]/.test(flat);
          const fullEnv =
            /[{,]\s*env\s*:\s*(?:process\.env(?![.[\w])|[\w.]+\s*\?\?\s*process\.env(?![.[\w])|\{\s*\.\.\.process\.env(?![.[\w]))/.test(
              flat,
            );
          if (hasEnv && !fullEnv) continue;
          const allowed = ALLOWED.find((a) => a.file === rel && a.call.test(flat));
          if (allowed) {
            used.add(allowed);
            continue;
          }
          const line = source.slice(0, m.index).split('\n').length;
          offenders.push(
            `${rel}:${line} ${name}${flat.slice(0, 100)}${hasEnv ? ' (forwards process.env)' : ' (no env:)'}`,
          );
        }
      }
    }
    assert.ok(calls > 20, `the scan found only ${calls} calls: is it still reading the sources?`);
    assert.deepEqual(
      offenders,
      [],
      'pass env: withoutJudgeSecrets(process.env) (or toolEnv()), or allowlist it with a reason',
    );
    const stale = ALLOWED.filter((a) => !used.has(a)).map((a) => `${a.file} ${String(a.call)}`);
    assert.deepEqual(stale, [], 'allowlist entries that no longer match a call: remove them');
  });
});
