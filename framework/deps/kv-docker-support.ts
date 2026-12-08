/**
 * Shared by the Docker-gated tests of the key-value, directory and secrets kinds (valkey, memcached, nats, ldap, vault,
 * openbao): starts a REAL image through the kind's own definition (image, platform, environment, command, files,
 * mounts, health, setup), the way an environment does, so a test proves the kind and not a hand-written `docker run`.
 * Not imported by any code that ships: only by `*-docker.test.ts`.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DependencyKind, KindContext } from '../env/catalog/types.ts';
import { withoutJudgeSecrets } from '../../packages/verification/secrets.ts';

export const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';

/** The kind's health timeout is for a CI runner; a busy developer machine gets this many times as long (the measured start time is reported). */
const SLACK = 3;

export const docker = (...args: string[]) =>
  spawnSync('docker', args, { encoding: 'utf8', env: withoutJudgeSecrets(process.env) });

export async function until(what: string, seconds: number, probe: () => boolean | Promise<boolean>): Promise<number> {
  const started = Date.now();
  const deadline = started + seconds * 1000;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`timed out after ${seconds} s waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return Date.now() - started;
}

/** The kind's own health check, run the way the environment runs it: inside the container. */
export function healthy(kind: DependencyKind, container: string): boolean {
  if (!('exec' in kind.health)) throw new Error(`${kind.kind}: health is not an exec check`);
  return docker('exec', container, ...kind.health.exec).status === 0;
}

export interface StartedKind {
  container: string;
  ctx: KindContext;
  /** Port name -> host port. */
  hostPorts: Record<string, number>;
  /** Milliseconds from `docker run` until the kind's health check passed. */
  healthyAfterMs: number;
  /** Resident memory of the container once healthy, as `docker stats` prints it. */
  memory: string;
  /** The context as the tests see it: external ports filled in. */
  external: KindContext['external'];
  stop(): void;
}

/** Starts `kind` (with `options`) in container `container`, waits for health, runs its setup. Removes any leftover. */
export async function startKind(
  kind: DependencyKind,
  container: string,
  options: Record<string, unknown> = {},
  image = kind.defaultImage,
): Promise<StartedKind> {
  docker('rm', '-f', container);
  const envDir = mkdtempSync(join(tmpdir(), `${container}-`));
  const ctx: KindContext = {
    name: container,
    options,
    internal: { host: container, ports: { ...kind.ports } },
    external: { host: '127.0.0.1', ports: Object.fromEntries(Object.keys(kind.ports).map((name) => [name, 0])) },
    envDir,
  };
  const stop = () => {
    docker('rm', '-f', container);
    rmSync(envDir, { recursive: true, force: true });
  };
  try {
    for (const [path, contents] of Object.entries(kind.files?.(ctx) ?? {})) {
      const target = join(envDir, container, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents);
    }
    const published = kind.published ?? Object.keys(kind.ports);
    const args = ['run', '-d', '--name', container];
    if (kind.platform) args.push('--platform', kind.platform);
    for (const name of published) args.push('-p', `127.0.0.1:0:${kind.ports[name]}`);
    for (const [key, value] of Object.entries(kind.environment?.(ctx) ?? {})) args.push('-e', `${key}=${value}`);
    for (const [host, inContainer] of Object.entries(kind.mounts?.(ctx) ?? {}))
      args.push('-v', `${host}:${inContainer}:ro`);
    args.push(image, ...(kind.command?.(ctx) ?? []));
    const started = Date.now();
    const run = docker(...args);
    if (run.status !== 0) throw new Error(`docker run failed: ${run.stderr}`);
    const hostPorts: Record<string, number> = {};
    for (const name of published) {
      const mapped = docker('port', container, `${kind.ports[name]}/tcp`).stdout.trim().split('\n')[0];
      const port = Number(mapped.split(':').pop());
      if (!(port > 0)) throw new Error(`no mapped port for ${name} in ${JSON.stringify(mapped)}`);
      hostPorts[name] = port;
    }
    await until(`${kind.kind} health (${JSON.stringify(kind.health)})`, (kind.healthTimeout ?? 60) * SLACK, () =>
      healthy(kind, container),
    );
    const healthyAfterMs = Date.now() - started;
    for (const command of kind.setup?.(ctx) ?? [])
      await until(`setup ${command[0]}`, 30 * SLACK, () => docker('exec', container, ...command).status === 0);
    const external = { host: '127.0.0.1', ports: { ...ctx.external.ports, ...hostPorts } };
    ctx.external = external;
    const memory = docker('stats', '--no-stream', '--format', '{{.MemUsage}}', container).stdout.trim();
    return { container, ctx, hostPorts, healthyAfterMs, memory, external, stop };
  } catch (error) {
    const logs = docker('logs', '--tail', '30', container);
    stop();
    throw new Error(`${(error as Error).message}\n--- container log ---\n${logs.stdout}${logs.stderr}`, {
      cause: error,
    });
  }
}

/** A container of the kind's image that never starts the product: its health check must fail there. */
export function healthRefusesIdleContainer(kind: DependencyKind, container: string): boolean {
  docker('rm', '-f', container);
  try {
    const args = ['run', '-d', '--name', container, '--entrypoint', 'sleep'];
    if (kind.platform) args.push('--platform', kind.platform);
    const run = docker(...args, kind.defaultImage, '120');
    if (run.status !== 0) throw new Error(run.stderr);
    return !healthy(kind, container);
  } finally {
    docker('rm', '-f', container);
  }
}
