/**
 * `vgate sim-agent serve|check` (docs/otp.md, "The SIM agent"): the small agent that runs on a Linux box next to USB
 * modems, reads the SMS that reach their SIMs through ModemManager's `mmcli`, and leases a SIM to one test at a time.
 * A machine's tool, not a project's: it needs no vgate.yaml.
 *
 * `serve` runs until SIGINT/SIGTERM. `check` is `doctor` for the agent: mmcli present, modems found, each configured
 * SIM's modem present and registered, the token set. Exit codes as output.ts: 0 ok, 1 never, 2 a wrong call, 3 not ready.
 */
import { readFileSync } from 'node:fs';
import { SimAgent } from '../framework/sms/agent/agent.ts';
import { parseSims } from '../framework/sms/agent/config.ts';
import { Mmcli, MmcliError, modemIndex, type ModemInfo } from '../framework/sms/agent/mmcli.ts';
import { MIN_TOKEN_LENGTH, startAgentServer } from '../framework/sms/agent/server.ts';
import { maskNumber, serialHash } from '../framework/sms/mask.ts';
import { defaultExecutor, type Executor } from '../framework/mobile/exec.ts';
import type { Check } from './doctor.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';

export const TOKEN_ENV = 'VGATE_SIM_AGENT_TOKEN';
export const DEFAULT_LISTEN = '127.0.0.1:8737';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface SimAgentOptions {
  /** `sims.yaml`'s path. */
  config: string | undefined;
  env?: NodeJS.ProcessEnv;
  /** Runs mmcli; replaced by the tests. */
  exec?: Executor;
}

export interface ServeOptions extends SimAgentOptions {
  listen?: string;
  pollMs?: string;
  /** SIGINT/SIGTERM. */
  signal: AbortSignal;
  /** Progress lines (stderr). Never a message, a sender or the token. */
  log?: (line: string) => void;
  /** Always shown: exposing the agent beyond this host. */
  warn?: (line: string) => void;
  /** Called with the address once the agent listens (tests use port 0). */
  onListening?: (url: string) => void;
}

function readConfig(path: string | undefined): ReturnType<typeof parseSims> {
  if (path === undefined) throw new UsageError(`--config <sims.yaml> is required (see ${CLI} help)`);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new UsageError(`cannot read --config ${path}: ${(error as NodeJS.ErrnoException).code ?? 'unreadable'}`);
  }
  try {
    return parseSims(text, path);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

/** `host:port` or `[v6]:port`. */
export function parseListen(value: string): { host: string; port: number } {
  const match = /^(\[[^\]]+\]|[^:\s]+):(\d{1,5})$/.exec(value);
  if (!match || Number(match[2]) > 65535)
    throw new UsageError(`--listen must be host:port, e.g. ${DEFAULT_LISTEN} (got ${JSON.stringify(value)})`);
  return { host: match[1].replace(/^\[|\]$/g, ''), port: Number(match[2]) };
}

function parsePollMs(value: string | undefined): number {
  if (value === undefined) return 1000;
  if (!/^\d{1,5}$/.test(value) || Number(value) < 100 || Number(value) > 60_000)
    throw new UsageError('--poll-ms must be a whole number of milliseconds from 100 to 60000');
  return Number(value);
}

function tokenProblem(env: NodeJS.ProcessEnv): string | undefined {
  const token = env[TOKEN_ENV];
  if (token === undefined || token === '') return `${TOKEN_ENV} is not set`;
  if (token.length < MIN_TOKEN_LENGTH)
    return `${TOKEN_ENV} is ${token.length} characters; it must be at least ${MIN_TOKEN_LENGTH}`;
  return undefined;
}

const TOKEN_FIX = `export ${TOKEN_ENV}="$(openssl rand -hex 32)"   # at least ${MIN_TOKEN_LENGTH} characters; give the same value to the tests (sms.simFarm.tokenEnv)`;

const REGISTERED = new Set(['registered', 'connected']);

export async function simAgentCheck(options: SimAgentOptions): Promise<Result> {
  const sims = readConfig(options.config);
  const env = options.env ?? process.env;
  const mmcli = new Mmcli(options.exec ?? defaultExecutor);
  const checks: Check[] = [];

  const problem = tokenProblem(env);
  checks.push(
    problem === undefined
      ? { id: 'token', status: 'ok', detail: `${TOKEN_ENV} is set` }
      : { id: 'token', status: 'fail', detail: problem, fix: TOKEN_FIX },
  );
  checks.push({ id: 'config', status: 'ok', detail: `${sims.length} SIM${sims.length === 1 ? '' : 's'} configured` });

  let paths: string[] | undefined;
  try {
    const version = await mmcli.version();
    checks.push({ id: 'mmcli', status: 'ok', detail: version });
    paths = await mmcli.listModems();
    checks.push({
      id: 'modems',
      status: paths.length > 0 ? 'ok' : 'fail',
      detail:
        paths.length > 0
          ? `${paths.length} modem${paths.length === 1 ? '' : 's'} found`
          : 'ModemManager manages no modem',
      ...(paths.length > 0
        ? {}
        : {
            fix: 'plug the modem in and check `mmcli -L`; ModemManager must be running (systemctl status ModemManager)',
          }),
    });
  } catch (error) {
    const missing = error instanceof MmcliError && error.kind === 'missing';
    const id = paths === undefined && !missing && checks.some((c) => c.id === 'mmcli') ? 'modems' : 'mmcli';
    checks.push({
      id,
      status: 'fail',
      detail: error instanceof Error ? error.message : String(error),
      fix: missing
        ? 'install ModemManager (apt-get install modemmanager) so that `mmcli` is on PATH'
        : 'check that ModemManager is running: systemctl status ModemManager',
    });
  }

  if (paths !== undefined) {
    const infos = new Map<number, ModemInfo | string>();
    for (const path of paths) {
      const index = modemIndex(path);
      if (index === undefined) continue;
      try {
        infos.set(index, await mmcli.modem(index));
      } catch (error) {
        infos.set(index, error instanceof Error ? error.message : String(error));
      }
    }
    for (const sim of sims) {
      const id = `sim ${maskNumber(sim.number)}`;
      let found: ModemInfo | string | undefined;
      if ('index' in sim.modem) found = infos.get(sim.modem.index);
      else {
        const wanted = sim.modem.equipmentId;
        found = [...infos.values()].find(
          (info): info is ModemInfo => typeof info !== 'string' && info.equipmentId === wanted,
        );
      }
      const where = 'index' in sim.modem ? `modem ${sim.modem.index}` : `modem ${serialHash(sim.modem.equipmentId)}`;
      if (found === undefined) {
        checks.push({
          id,
          status: 'fail',
          detail: `${where} is not there`,
          fix: 'check `mmcli -L`, and the modem in sims.yaml (an index changes when a modem moves to another port; an equipment identifier does not)',
        });
      } else if (typeof found === 'string') {
        checks.push({ id, status: 'fail', detail: `${where} could not be read: ${found}` });
      } else if (found.unlockRequired !== undefined) {
        checks.push({
          id,
          status: 'fail',
          detail: `${where}: the SIM is locked (${found.unlockRequired})`,
          fix: 'unlock the SIM (mmcli -i <sim> --pin=...) or use a SIM without a PIN',
        });
      } else if (!REGISTERED.has(found.state)) {
        checks.push({
          id,
          status: 'fail',
          detail: `${where} is ${found.state}${found.registration ? ` (registration: ${found.registration})` : ''}, not registered on a network`,
          fix: 'check the SIM, the antenna and the signal (`mmcli -m <n>`); enable the modem with `mmcli -m <n> -e`',
        });
      } else {
        checks.push({
          id,
          status: 'ok',
          detail: `${where} is ${found.state}${found.registration ? ` (${found.registration})` : ''}`,
        });
      }
    }
  }

  const failed = checks.filter((check) => check.status === 'fail');
  const width = Math.max(...checks.map((check) => check.id.length));
  return {
    command: 'sim-agent check',
    ok: failed.length === 0,
    exitCode: failed.length === 0 ? EXIT.ok : EXIT.notReady,
    summary:
      failed.length === 0
        ? `Ready: ${checks.length} checks passed`
        : `Not ready: ${failed.length} of ${checks.length} checks failed (${failed.map((c) => c.id).join(', ')})`,
    data: { checks },
    next: [
      ...failed.map((check) => check.fix ?? ''),
      ...(failed.length === 0 ? [`${CLI} sim-agent serve --config ${options.config}`] : []),
    ].filter((fix, index, all) => fix !== '' && all.indexOf(fix) === index),
    text: checks.map((check) => `${check.status.padEnd(4)}  ${check.id.padEnd(width)}  ${check.detail}`),
  };
}

export async function simAgentServe(options: ServeOptions): Promise<Result> {
  const sims = readConfig(options.config);
  const { host, port } = parseListen(options.listen ?? DEFAULT_LISTEN);
  const pollMs = parsePollMs(options.pollMs);
  const env = options.env ?? process.env;
  const notReady = (summary: string, next: string[]): Result => ({
    command: 'sim-agent serve',
    ok: false,
    exitCode: EXIT.notReady,
    summary,
    next,
  });

  const problem = tokenProblem(env);
  if (problem !== undefined) return notReady(`Not ready: ${problem}`, [TOKEN_FIX]);
  const mmcli = new Mmcli(options.exec ?? defaultExecutor);
  try {
    await mmcli.version();
  } catch (error) {
    return notReady(`Not ready: ${(error as Error).message}`, [`${CLI} sim-agent check --config ${options.config}`]);
  }

  const log = options.log ?? (() => undefined);
  const agent = new SimAgent({ sims, mmcli, pollMs, log: (line) => log(`sim-agent: ${line}`) });
  let server: Awaited<ReturnType<typeof startAgentServer>>;
  try {
    server = await startAgentServer({ agent, token: env[TOKEN_ENV] as string, host, port });
  } catch (error) {
    return notReady(
      `Not ready: cannot listen on ${host}:${port}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`,
      [],
    );
  }
  if (!LOOPBACK.has(host))
    options.warn?.(
      `sim-agent: listening on ${host}, not only this machine: the API is plain HTTP, so the token and every code cross the ` +
        'network unencrypted. Put a TLS proxy in front of it, or keep it on 127.0.0.1',
    );
  agent.start();
  log(`sim-agent: ${sims.length} SIM${sims.length === 1 ? '' : 's'}, listening on ${server.url}`);
  options.onListening?.(server.url);

  await new Promise<void>((done) => {
    if (options.signal.aborted) done();
    else options.signal.addEventListener('abort', () => done(), { once: true });
  });
  await agent.stop();
  await server.close();
  return {
    command: 'sim-agent serve',
    ok: true,
    exitCode: EXIT.ok,
    summary: 'sim-agent stopped',
    data: { listen: server.url, sims: sims.length },
    next: [],
  };
}
