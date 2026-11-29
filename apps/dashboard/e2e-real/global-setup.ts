import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DASHBOARD, STATE_FILE, startFakeGithub, startStack } from './support/stack.ts';

export default async function globalSetup(): Promise<() => Promise<void>> {
  // The server serves the dashboard as built now.
  if (process.env.VGATE_E2E_REAL_SKIP_BUILD !== '1')
    execFileSync('bun', ['run', 'build'], { cwd: DASHBOARD, stdio: ['ignore', 'ignore', 'inherit'] });
  const githubLog = join(mkdtempSync(join(tmpdir(), 'vgate-e2e-github-')), 'requests.jsonl');
  const github = await startFakeGithub(githubLog);
  const state = await startStack({ url: github.url, log: githubLog });
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  process.env.VGATE_E2E_REAL_URL = state.url;
  console.log(
    `[e2e-real] server ${state.url}  postgres ${state.databaseUrl}  github ${github.url}  log ${state.serverLog}`,
  );
  return () => github.close();
}
