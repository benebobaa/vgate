import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DASHBOARD, STATE_FILE, startStack } from './support/stack.ts';

export default async function globalSetup(): Promise<void> {
  // The server serves the dashboard as built now.
  if (process.env.VGATE_E2E_REAL_SKIP_BUILD !== '1')
    execFileSync('bun', ['run', 'build'], { cwd: DASHBOARD, stdio: ['ignore', 'ignore', 'inherit'] });
  const state = await startStack();
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  process.env.VGATE_E2E_REAL_URL = state.url;
  console.log(`[e2e-real] server ${state.url}  postgres ${state.databaseUrl}  log ${state.serverLog}`);
}
