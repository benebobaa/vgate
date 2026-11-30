import { copyFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DASHBOARD, STATE_FILE, readState, stopStack } from './support/stack.ts';

export default function globalTeardown(): void {
  if (!existsSync(STATE_FILE)) return;
  const state = readState();
  stopStack(state);
  // Keep the server's log next to the test results; the rest of the temp dir (blobs, CLI home) goes.
  if (existsSync(state.serverLog))
    copyFileSync(state.serverLog, join(DASHBOARD, 'test-results', 'e2e-real-server.log'));
  if (process.env.VGATE_E2E_REAL_KEEP !== '1') rmSync(state.tmp, { recursive: true, force: true });
  rmSync(STATE_FILE, { force: true });
}
