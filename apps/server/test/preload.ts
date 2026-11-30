/**
 * Loaded once before every test file (bunfig.toml): a throwaway `postgres:17-alpine` container on a random port, or
 * VGATE_TEST_DATABASE_URL when set (e.g. in CI). Each test file then creates its own database in it.
 */
import { afterAll } from 'bun:test';
import { execFileSync } from 'node:child_process';

process.env.VGATE_LOG_LEVEL ??= 'error';

if (!process.env.VGATE_TEST_DATABASE_URL) {
  const container = execFileSync('docker', [
    'run',
    '-d',
    '--rm',
    '--label',
    'vgate-server-test=1',
    // Data in memory: no anonymous volume is left behind, even when the container is killed.
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-e',
    'POSTGRES_USER=vgate',
    '-e',
    'POSTGRES_PASSWORD=vgate-test',
    '-p',
    '127.0.0.1::5432',
    'postgres:17-alpine',
    '-c',
    'fsync=off',
    '-c',
    'synchronous_commit=off',
    '-c',
    'full_page_writes=off',
    '-c',
    'max_connections=400',
  ])
    .toString()
    .trim();
  const stop = () => {
    try {
      execFileSync('docker', ['rm', '-fv', container], { stdio: 'ignore' });
    } catch {
      // already gone
    }
  };
  // bun test does not emit 'exit' for preload listeners reliably: a top-level afterAll here runs once, after every file.
  afterAll(stop);
  process.on('exit', stop);
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
      stop();
      process.exit(130);
    });
  const mapping = execFileSync('docker', ['port', container, '5432/tcp']).toString().trim().split('\n')[0];
  const port = mapping.split(':').pop();
  // The image's init runs a socket-only server first; ready over TCP means the real one is up.
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) {
    try {
      execFileSync('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'vgate'], { stdio: 'ignore' });
      ready = true;
    } catch {
      Bun.sleepSync(250);
    }
  }
  if (!ready) throw new Error('postgres did not become ready');
  process.env.VGATE_TEST_DATABASE_URL = `postgres://vgate:vgate-test@127.0.0.1:${port}/postgres`;
}
