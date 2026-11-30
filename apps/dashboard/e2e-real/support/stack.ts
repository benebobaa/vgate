/**
 * The real stack for phase C: a throwaway postgres:17-alpine container on a random port, the vgate server run from
 * its sources (apps/server/src/main.ts, with Bun; see serverCommand) with the built dashboard, and helpers to run the
 * real CLI.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DASHBOARD = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const REPO = resolve(DASHBOARD, '../..');
export const SERVER = join(REPO, 'apps/server');
export const STATE_FILE = join(DASHBOARD, 'test-results', 'e2e-real-stack.json');

export interface StackState {
  url: string;
  port: number;
  container: string;
  databaseUrl: string;
  serverPid: number;
  tmp: string;
  serverLog: string;
  /** The fake GitHub API the server posts commit statuses to; each request is a JSON line in githubLog. */
  githubUrl: string;
  githubLog: string;
}

export interface GithubRequest {
  method: string;
  path: string;
  authorization: string;
  apiVersion: string;
  body: { state?: string; context?: string; description?: string; target_url?: string };
}

/**
 * A stand-in for api.github.com: answers POST /repos/<owner>/<repo>/statuses/<sha> with 201 and records the
 * request. Started by global-setup in the runner's process, so it lives as long as the run.
 */
export async function startFakeGithub(log: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body: GithubRequest['body'] = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as GithubRequest['body'];
      } catch {
        // not JSON: recorded with an empty body
      }
      const entry: GithubRequest = {
        method: req.method ?? '',
        path: req.url ?? '',
        authorization: String(req.headers.authorization ?? ''),
        apiVersion: String(req.headers['x-github-api-version'] ?? ''),
        body,
      };
      appendFileSync(log, `${JSON.stringify(entry)}\n`);
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 1, state: body.state }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/** What the fake GitHub received so far. */
export function githubRequests(state: StackState): GithubRequest[] {
  if (!existsSync(state.githubLog)) return [];
  return readFileSync(state.githubLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as GithubRequest);
}

export function readState(): StackState {
  return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as StackState;
}

/** A free TCP port on loopback. */
export async function freePort(): Promise<number> {
  const server: Server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  await new Promise<void>((done) => server.close(() => done()));
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await check()) return;
    } catch {
      // not yet
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

/**
 * How to run the server from its sources: with Bun when the server is a Bun package (apps/server/bun.lock), else with
 * tsx under Node (the server before its Bun migration). VGATE_E2E_SERVER_CMD overrides both (`bun dist/server.js`).
 */
export function serverCommand(): [string, string[]] {
  const override = process.env.VGATE_E2E_SERVER_CMD?.trim();
  if (override) {
    const [cmd = '', ...rest] = override.split(/\s+/);
    return [cmd, rest];
  }
  if (existsSync(join(SERVER, 'bun.lock'))) return ['bun', [join(SERVER, 'src/main.ts')]];
  return [join(SERVER, 'node_modules/.bin/tsx'), [join(SERVER, 'src/main.ts')]];
}

export async function startStack(github: { url: string; log: string }): Promise<StackState> {
  const tmp = mkdtempSync(join(tmpdir(), 'vgate-e2e-real-'));
  mkdirSync(join(tmp, 'blobs'));

  const container = execFileSync(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--label',
      'vgate-e2e-real=1',
      // Data in memory: no anonymous volume is left behind.
      '--tmpfs',
      '/var/lib/postgresql/data',
      '-e',
      'POSTGRES_USER=vgate',
      '-e',
      'POSTGRES_PASSWORD=vgate',
      '-e',
      'POSTGRES_DB=vgate',
      '-p',
      '127.0.0.1::5432',
      'postgres:17-alpine',
    ],
    { encoding: 'utf8' },
  ).trim();
  const mapped =
    execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split('\n')[0] ?? '';
  const pgPort = Number(mapped.split(':').pop());
  const databaseUrl = `postgres://vgate:vgate@127.0.0.1:${pgPort}/vgate`;
  // pg_isready answers during the init script's temporary server too: wait for the real one (it logs twice).
  await until(
    'postgres',
    () =>
      execFileSync('sh', ['-c', `docker logs ${container} 2>&1`], { encoding: 'utf8' }).split(
        'database system is ready to accept connections',
      ).length > 2,
    60_000,
  );

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const serverLog = join(tmp, 'server.log');
  const logFd = openSync(serverLog, 'a');
  const [command, args] = serverCommand();
  const child: ChildProcess = spawn(command, args, {
    cwd: SERVER,
    env: {
      ...process.env,
      PORT: String(port),
      VGATE_PUBLIC_URL: url,
      VGATE_DATABASE_URL: databaseUrl,
      VGATE_STORAGE: 'fs',
      VGATE_STORAGE_DIR: join(tmp, 'blobs'),
      VGATE_DASHBOARD_DIR: join(DASHBOARD, 'dist'),
      VGATE_ALLOW_PRIVATE_WEBHOOKS: '1',
      VGATE_GITHUB_API_URL: github.url,
      // A throwaway key: GitHub tokens are stored encrypted with it.
      VGATE_SECRET_KEY: randomBytes(32).toString('hex'),
      VGATE_WORKER_INTERVAL_MS: '300',
      VGATE_LOG_LEVEL: 'info',
    },
    // The child writes its log straight to the file: nothing in this process holds the stream.
    stdio: ['ignore', logFd, logFd],
    detached: true,
  });
  closeSync(logFd);
  child.unref();
  await until('the vgate server (/readyz)', async () => (await fetch(`${url}/readyz`)).ok, 60_000).catch(
    (error: Error) => {
      throw new Error(`${error.message}\n${readFileSync(serverLog, 'utf8').slice(-4000)}`);
    },
  );
  return {
    url,
    port,
    container,
    databaseUrl,
    serverPid: child.pid ?? 0,
    tmp,
    serverLog,
    githubUrl: github.url,
    githubLog: github.log,
  };
}

export function stopStack(state: StackState): void {
  try {
    process.kill(-state.serverPid, 'SIGTERM');
  } catch {
    try {
      process.kill(state.serverPid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
  try {
    execFileSync('docker', ['rm', '-fv', state.container], { stdio: 'ignore' });
  } catch {
    // already gone
  }
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  json?: { ok: boolean; exitCode: number; summary: string; data?: unknown };
}

/** Runs the real vgate CLI from the repository (tsx cli/main.ts), with HOME and XDG_CONFIG_HOME in a temp dir. */
export function vgate(args: string[], home: string, env: Record<string, string> = {}, timeoutMs = 120_000): CliResult {
  const run = (): CliResult => {
    try {
      const stdout = execFileSync(join(REPO, 'node_modules/.bin/tsx'), [join(REPO, 'cli/main.ts'), ...args, '--json'], {
        cwd: REPO,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          XDG_CONFIG_HOME: join(home, '.config'),
          TMPDIR: process.env.TMPDIR ?? tmpdir(),
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
      });
      return { code: 0, stdout, stderr: '' };
    } catch (error) {
      const e = error as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  };
  const result = run();
  try {
    result.json = JSON.parse(result.stdout) as CliResult['json'];
  } catch {
    // not JSON
  }
  return result;
}

export interface Delivery {
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** A local webhook receiver; the server reaches it because the stack runs with VGATE_ALLOW_PRIVATE_WEBHOOKS=1. */
export async function webhookReceiver(): Promise<{ url: string; deliveries: Delivery[]; close: () => Promise<void> }> {
  const deliveries: Delivery[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      deliveries.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${address.port}/hooks/vgate`,
    deliveries,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
