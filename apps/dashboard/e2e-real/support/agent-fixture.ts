/**
 * What a real agent job needs (docs/agents.md): a git repository the runner checks out, and a harness. The repository
 * is a vgate project with one tiny HTTP service whose `GET /value` answers the content of app/value.txt: 1 on main (the
 * base), 2 on the pull request's head. The FAKE HARNESS (registered with --harness-file, as cli/runner-serve.test.ts
 * does) writes one Playwright test, `[AGENT-<job>] the value stays 1`, into its checkout and prints a JSON summary:
 * the runner's own re-check then finds it failing on the head and passing on the base, an evidence-backed regression.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=ada@example.test', '-c', 'user.name=Ada', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export interface AgentFixture {
  repo: string;
  base: string;
  head: string;
  harnessFile: string;
  port: number;
}

/** The repository (base on main, head on a branch) and the fake harness, under `dir`. The port is baked in. */
export function agentFixture(dir: string, port: number): AgentFixture {
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '--quiet', '--initial-branch=main');
  write(repo, 'vgate.yaml', 'servicesDir: services\n');
  write(repo, '.gitignore', 'reports/\nnode_modules\ntest-results/\n');
  write(repo, 'app/value.txt', '1\n');
  write(
    repo,
    'services/tiny/service.yaml',
    [
      'name: tiny',
      'spec: openapi.yaml',
      'environments:',
      '  local:',
      '    disposable: true',
      `    baseUrl: http://localhost:${port}`,
      '    healthPath: /health',
      '',
    ].join('\n'),
  );
  write(
    repo,
    'services/tiny/openapi.yaml',
    "openapi: 3.1.0\ninfo: { title: tiny, version: '1' }\npaths:\n  /health:\n    get: { responses: { '200': { description: ok } } }\n",
  );
  write(
    repo,
    'services/tiny/server.mjs',
    [
      "import { createServer } from 'node:http';",
      "import { readFileSync } from 'node:fs';",
      "const value = readFileSync(new URL('../../app/value.txt', import.meta.url), 'utf8').trim();",
      `createServer((req, res) => res.end(req.url === '/value' ? value : 'ok')).listen(${port});`,
      '',
    ].join('\n'),
  );
  write(
    repo,
    'services/tiny/stack.sh',
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'HERE="$(cd "$(dirname "$0")" && pwd)"',
      'source "$VGATE_STACK_LIB"',
      'stack_init tiny',
      `TINY_PORT=${port}`,
      'up() { app_up "http://localhost:$TINY_PORT/health" "$TINY_PORT" 30 "$STACK_ROOT" node "$HERE/server.mjs"; }',
      'down() { app_stop; }',
      'status() { app_status "http://localhost:$TINY_PORT/health" "$STACK_ROOT" "$TINY_PORT"; }',
      'case "${1:-}" in up) up ;; down) down ;; status) status ;; *) exit 2 ;; esac',
      '',
    ].join('\n'),
  );
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'tiny value service');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '--quiet', '-b', 'feat/value-two');
  write(repo, 'app/value.txt', '2\n');
  git(repo, 'commit', '--quiet', '-am', 'the value becomes 2');
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '--quiet', 'main');

  const agent = join(dir, 'fake-agent.mjs');
  writeFileSync(
    agent,
    [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      "const id = (process.env.VGATE_AGENT_JOB ?? 'unknown').slice(0, 8);",
      "mkdirSync('services/tiny/tests', { recursive: true });",
      'writeFileSync(`services/tiny/tests/agent-${id}-value.spec.ts`, [',
      '  "import { expect, test } from \'@playwright/test\';",',
      "  `test('[AGENT-${id}] the value stays 1', async ({ request }) => {`,",
      `  "  const res = await request.get('http://localhost:${port}/value');",`,
      '  "  expect(await res.text()).toBe(\'1\');",',
      "  '});',",
      "  '',",
      "].join('\\n'));",
      "console.log(JSON.stringify({ summary: 'GET /value changed from 1 to 2; a test pins it', tests: [], concerns: [] }));",
      '',
    ].join('\n'),
  );
  const harnessFile = join(dir, 'harnesses.yaml');
  writeFileSync(
    harnessFile,
    `fake:\n  command: ${JSON.stringify(process.execPath)}\n  args: [${JSON.stringify(agent)}, '{{prompt}}']\n  vendorFamily: openai\n`,
  );
  return { repo, base, head, harnessFile, port };
}
