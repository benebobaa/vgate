/** `up`, `down`, `status`, `reset`: the service's local stack, through its own `stack.sh`. */
import { spawn } from 'node:child_process';
import { existsSync, type WriteStream } from 'node:fs';
import { join, relative } from 'node:path';
import { loadService, type ServiceConfig } from '../framework/config.ts';
import { envDown, envStatus, envUp, readState } from '../framework/env/lifecycle.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { mobileDown, mobileUp, readMobileState } from '../framework/mobile/lifecycle.ts';
import { stackUp } from './doctor.ts';
import { declaresHardware, mobileKit, type MobileHooks } from './mobile.ts';
import { CLI, EXIT, UsageError, tail, type Result } from './output.ts';
import { prepare, stepEnv, withoutJudgeSecrets, type Runtime } from './runtime.ts';
import { sweepMutate } from './mutate.ts';
import { sweepResources } from './resources.ts';

export interface Streamed {
  /** Exit code; null when the program could not be started or was killed. */
  code: number | null;
  /** stdout and stderr, in the order they arrived. */
  output: string;
  durationMs: number;
}

export interface StreamOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Copy the output to stderr as it arrives. stdout stays reserved for the command's result. */
  live: boolean;
  /** Also write the output here. */
  log?: WriteStream;
}

/** Runs a program to the end without blocking, keeping what it printed. */
export function runStreamed(command: string, args: string[], options: StreamOptions): Promise<Streamed> {
  const started = Date.now();
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? withoutJudgeSecrets(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const take = (chunk: Buffer) => {
      chunks.push(chunk);
      options.log?.write(chunk);
      if (options.live) process.stderr.write(chunk);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const finish = (code: number | null, note = '') =>
      done({ code, output: Buffer.concat(chunks).toString('utf8') + note, durationMs: Date.now() - started });
    child.on('error', (error) => finish(null, `\n${command}: ${error.message}\n`));
    child.on('close', (code) => finish(code));
  });
}

export const STACK_ACTIONS = ['up', 'down', 'status', 'reset'] as const;
export type StackAction = (typeof STACK_ACTIONS)[number];

export interface StackOptions {
  service: string;
  env: string;
  action: StackAction;
  /** Consent to `reset`, which wipes the service's local test data. */
  yes: boolean;
  live: boolean;
  /** Tests only: fake adb/simctl/Maestro for a mobile service (cli/mobile.ts). */
  mobile?: MobileHooks;
  /** `--hardware`: the service's real devices (`mobile.android.hardware`) are used too (docs/mobile.md). */
  hardware?: boolean;
}

/**
 * up / down / status / reset; `down` also removes what an interrupted `vgate mutate` or `vgate resources` of the
 * service left behind.
 */
export async function stack(project: ProjectConfig, runtime: Runtime, options: StackOptions): Promise<Result> {
  let result = await mobileAwareStackAction(project, runtime, options);
  if (options.action !== 'down') return result;
  for (const [what, key, sweep] of [
    ['vgate mutate', 'mutateLeftovers', sweepMutate],
    ['vgate resources', 'resourcesLeftovers', sweepResources],
  ] as const) {
    const swept = await sweep(project, options.service);
    if (swept.busy !== undefined)
      result = {
        ...result,
        summary: `${result.summary}; a ${what} run (pid ${swept.busy}) is still going: left alone`,
      };
    else if (swept.removed.length > 0)
      result = {
        ...result,
        summary: `${result.summary}; removed what an interrupted ${what} left: ${swept.removed.join(', ')}`,
        data: { ...(result.data as object), [key]: swept.removed },
      };
  }
  return result;
}

/**
 * A mobile service (docs/mobile.md) has devices besides the backend its app talks to. `up` starts the backend (its
 * declared environment or stack.sh, when it has one), then the devices; `down` removes the devices, then the backend.
 */
async function mobileAwareStackAction(
  project: ProjectConfig,
  runtime: Runtime,
  options: StackOptions,
): Promise<Result> {
  let svc: ServiceConfig | undefined;
  try {
    svc = loadService(options.service, options.env, project.root);
  } catch {
    // The generic path reports an unreadable service.yaml.
  }
  if (options.hardware === true && !svc?.mobile)
    throw new UsageError(`--hardware: ${options.service} is not a mobile service`);
  if (!svc?.mobile) return stackAction(project, runtime, options);
  const { action, service } = options;
  if (options.hardware === true && !declaresHardware(svc))
    throw new UsageError(
      `--hardware: ${service} declares no real device (mobile.android.hardware in its service.yaml): there is nothing to select`,
    );
  if (action === 'reset')
    throw new UsageError(
      `${service} is a mobile service: its devices are wiped by every \`${CLI} up\`, and reset has no other data to wipe`,
    );
  const kit = mobileKit(options.mobile, options.hardware === true);
  const hasBackend = svc.environment !== undefined || existsSync(join(project.servicesDir, service, 'stack.sh'));
  const log = (line: string) => {
    if (options.live) process.stderr.write(`${line}\n`);
  };
  const devices = { svc, reportsDir: project.reportsDir, driver: kit.driver, log };

  if (action === 'status') {
    const state = readMobileState(project.reportsDir, service);
    const backend = hasBackend ? await stackAction(project, runtime, options) : undefined;
    const lines = (state?.devices ?? []).map(
      (d) =>
        `${d.platform.padEnd(7)} ${d.name}  ${d.hardware ? `device ${d.serial}` : d.id}  ${d.hardware ? 'real device, leased' : d.created ? 'created by vgate' : 'attached'}`,
    );
    return {
      command: action,
      ok: backend?.ok ?? true,
      exitCode: backend?.exitCode ?? EXIT.ok,
      summary: `${service}: ${state ? `${state.devices.length} devices up` : 'devices DOWN'}${backend ? `; backend: ${backend.summary.replace(`${service}: `, '')}` : ''}`,
      data: { service, action, devices: state?.devices ?? [], backend: backend?.data },
      next: state ? [] : [`${CLI} up --service ${service}`],
      text: lines,
    };
  }

  if (action === 'down') {
    const down = await mobileDown(devices);
    const backend = hasBackend ? await stackAction(project, runtime, options) : undefined;
    const ok = down.errors.length === 0 && (backend?.ok ?? true);
    return {
      command: action,
      ok,
      exitCode: ok ? EXIT.ok : EXIT.notReady,
      summary:
        `${service}: devices ${down.removed.length > 0 ? `removed (${down.removed.join(', ')})` : 'nothing of vgate to remove'}` +
        (down.restored.length > 0
          ? `; real devices given back, settings restored, locks released (${down.restored.join(', ')})`
          : '') +
        (down.kept.length > 0 ? `; left alone: ${down.kept.join(', ')}` : '') +
        (down.errors.length > 0 ? `; ${down.errors.length} problems: ${down.errors.join('; ')}` : '') +
        (backend ? `; backend: ${backend.summary.replace(`${service}: `, '')}` : ''),
      data: { service, action, ...down, backend: backend?.data },
      next: [],
    };
  }

  // up
  const started = Date.now();
  if (hasBackend) {
    const backend = await stackAction(project, runtime, options);
    if (!backend.ok) return backend;
  }
  const up = await mobileUp({
    ...devices,
    exec: kit.exec,
    env: kit.env,
    hardware: kit.hardware,
    signals: kit.signals,
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const failedKeys = new Set(up.state.failed.map((f) => `${f.platform}/${f.name}`));
  const ran = up.state.devices.filter((d) => !failedKeys.has(`${d.platform}/${d.name}`)).length;
  return {
    command: action,
    ok: up.ok,
    exitCode: up.ok ? EXIT.ok : EXIT.notReady,
    summary: up.ok
      ? `${service}: ${ran} device${ran === 1 ? '' : 's'} up${up.state.skipped.length > 0 ? `, ${up.state.skipped.length} skipped (${[...new Set(up.state.skipped.map((s) => s.reason))].join('; ')})` : ''} in ${seconds}s`
      : `${service}: up failed: ${up.errors[0]}${up.errors.length > 1 ? ` (+${up.errors.length - 1} more)` : ''}`,
    data: {
      service,
      action,
      devices: up.state.devices,
      skipped: up.state.skipped,
      failed: up.state.failed,
      errors: up.errors,
      notes: up.notes,
      replaced: up.replaced,
    },
    next: up.ok
      ? [`${CLI} gate --service ${service}`, `${CLI} down --service ${service}`]
      : [`${CLI} doctor --service ${service}`],
    text: [...up.errors.map((e) => `ERROR  ${e}`), ...up.notes.map((n) => `NOTE   ${n}`)],
  };
}

async function stackAction(project: ProjectConfig, runtime: Runtime, options: StackOptions): Promise<Result> {
  const { service, action } = options;
  const root = project.root;
  // The CLI never prompts (its caller may be an agent with no terminal): the flag is the consent.
  if (action === 'reset' && !options.yes)
    throw new UsageError(`reset wipes the local test data of ${service}: pass --yes to confirm`);

  // A declared environment (service.yaml `environment:`) is started by vgate itself, sealed and per run.
  let declared: ServiceConfig | undefined;
  let loaded: ServiceConfig | undefined;
  try {
    const svc = (loaded = loadService(service, options.env, root));
    if (svc.environment) declared = svc;
  } catch (error) {
    if (!existsSync(join(project.servicesDir, service, 'stack.sh'))) {
      return {
        command: action,
        ok: false,
        exitCode: EXIT.notReady,
        summary: (error as Error).message,
        data: { service, action },
        next: [`${CLI} doctor --service ${service}`],
      };
    }
  }
  // A shared environment (staging, production) is never wiped, whatever its stack.sh would do with TEST_ENV.
  if (action === 'reset' && loaded?.env.disposable !== true)
    throw new UsageError(
      `reset wipes data: environment ${options.env} of ${service} is not disposable` +
        (loaded ? '' : ' (its service.yaml did not load)'),
    );
  if (declared) return declaredStack(project, declared, options);

  const script = relative(root, join(project.servicesDir, service, 'stack.sh'));
  if (!existsSync(join(root, script))) {
    return {
      command: action,
      ok: false,
      exitCode: EXIT.notReady,
      summary: `${service} has no ${script}: nothing knows how to start it`,
      data: { service, action },
      next: [`${CLI} doctor --service ${service}`],
    };
  }

  // A stack script runs the service's code with the runtime's tools (tsx), reached through the project's links.
  const ready = prepare(project, runtime, options.live);
  if (!ready.ok) {
    return {
      command: action,
      ok: false,
      exitCode: EXIT.notReady,
      summary: ready.error ?? 'the vgate runtime is not ready',
      data: { service, action, runtime: runtime.root },
      next: [`${CLI} doctor --fix`],
    };
  }

  const run = await runStreamed('bash', [script, action], {
    cwd: root,
    env: { ...withoutJudgeSecrets(process.env), ...stepEnv(project, runtime), SERVICE: service, TEST_ENV: options.env },
    live: options.live,
  });
  const ok = run.code === 0;
  const data: Record<string, unknown> = {
    service,
    action,
    exitCode: run.code,
    durationMs: run.durationMs,
    output: tail(run.output, 30),
  };
  if (action === 'status') {
    try {
      data.up = (await stackUp(loadService(service, options.env, root))) ?? null;
    } catch {
      data.up = null;
    }
  }

  const next: string[] = [];
  if (!ok) next.push(`${CLI} doctor --service ${service}`);
  else if (action === 'up' || action === 'reset') next.push(`${CLI} gate --service ${service}`);
  else if (action === 'status' && data.up === false) next.push(`${CLI} up --service ${service}`);

  return {
    command: action,
    ok,
    exitCode: ok ? EXIT.ok : EXIT.notReady,
    summary: ok
      ? action === 'status'
        ? `${service}: ${data.up === null ? 'status printed (no healthPath to probe)' : data.up ? 'UP' : 'DOWN'}`
        : `${service}: ${action} done in ${(run.durationMs / 1000).toFixed(1)}s`
      : `${service}: ${action} failed (exit ${run.code ?? 'none'})`,
    data,
    next,
    // Live runs already showed the output on stderr.
    text: options.live ? [] : tail(run.output, 30),
  };
}

/** up / down / status / reset of a declared environment: vgate starts it from service.yaml, sealed, for this run. */
async function declaredStack(project: ProjectConfig, svc: ServiceConfig, options: StackOptions): Promise<Result> {
  const { action } = options;
  const service = svc.name;
  const decl = svc.environment!;
  const reports = project.reportsDir;
  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
  try {
    if (action === 'down') {
      // With what a killed `vgate migrations` left behind (its environment is labelled `<service>-mig`).
      const removed = await envDown(reports, service, options.live);
      const leftover = await envDown(reports, `${service}-mig`, options.live);
      return {
        command: action,
        ok: true,
        exitCode: EXIT.ok,
        summary:
          removed || leftover
            ? `${service}: environment removed (containers, networks, volumes) in ${elapsed()}`
            : `${service}: no environment of this project was running`,
        data: { service, action, removed: removed || leftover },
        next: [],
      };
    }
    if (action === 'status') {
      const status = await envStatus(reports, service);
      const state = readState(reports, service);
      return {
        command: action,
        ok: true,
        exitCode: EXIT.ok,
        summary: `${service}: ${status.up ? `UP (${status.project})` : 'DOWN'}`,
        data: {
          service,
          action,
          up: status.up,
          project: status.project,
          containers: status.containers,
          published: state?.published ?? [],
        },
        next: status.up ? [] : [`${CLI} up --service ${service}`],
        text: status.containers.map((c) => `${c.state.padEnd(8)}  ${c.service}`),
      };
    }
    // up and reset: a declared environment is disposable, so a reset is a fresh environment.
    const state = await envUp({ service, decl, reportsDir: reports, live: options.live, projectRoot: project.root });
    return {
      command: action,
      ok: true,
      exitCode: EXIT.ok,
      summary: `${service}: ${state.sealed ? 'sealed ' : ''}environment ${state.project} up in ${elapsed()} (app at ${state.external.app?.url ?? '?'})`,
      data: {
        service,
        action,
        project: state.project,
        runId: state.runId,
        sealed: state.sealed,
        published: state.published,
        app: state.external.app,
      },
      next: [`${CLI} gate --service ${service}`, `${CLI} down --service ${service}`],
    };
  } catch (error) {
    return {
      command: action,
      ok: false,
      exitCode: EXIT.notReady,
      summary: `${service}: ${action} failed: ${((error as Error).message.split('\n')[0] ?? '').slice(0, 300)}`,
      data: { service, action, error: tail((error as Error).message, 60) },
      next: [`${CLI} doctor --service ${service}`],
      text: options.live ? [] : tail((error as Error).message, 60),
    };
  }
}
