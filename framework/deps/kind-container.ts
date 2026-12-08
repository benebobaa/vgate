/**
 * For the Docker-gated tests of the catalog's kinds: starts a kind the way an environment does (its image, platform,
 * environment variables, command, files and mounts, then its `exec` health check and its setup commands), so a test
 * proves the kind and not a hand-written `docker run`. Not used outside tests.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { withoutJudgeSecrets } from '../../packages/verification/secrets.ts';
import type { DependencyKind, Endpoint, KindContext } from '../env/catalog/types.ts';

export const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';

export const docker = (...args: string[]) =>
  spawnSync('docker', args, { encoding: 'utf8', env: withoutJudgeSecrets(process.env) });

export async function until(what: string, seconds: number, probe: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`timed out after ${seconds} s waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

export interface RunningKind {
  container: string;
  ctx: KindContext;
  /** How the tests on the host reach the container: every kind port, published on 127.0.0.1. */
  external: Endpoint;
  /** Seconds from `docker run` to the health check passing. */
  healthySeconds: number;
  /** Seconds the setup commands took after that. */
  setupSeconds: number;
  /** The kind's exports as the host sees them (placeholders `{name.export}` in the environments block). */
  exports: Record<string, string>;
  /** The kind's exports as the app inside the environment sees them. */
  internalExports: Record<string, string>;
  /** Runs a command in the container. */
  exec(...command: string[]): { status: number | null; stdout: string; stderr: string };
  stop(): void;
}

/** Starts `kind` in a container named `container` (a name with the builder's prefix, so it is never anyone else's). */
export async function startKind(
  kind: DependencyKind,
  container: string,
  options: Record<string, unknown> = {},
  { image = kind.defaultImage }: { image?: string } = {},
): Promise<RunningKind> {
  docker('rm', '-f', container);
  const envDir = mkdtempSync(join(tmpdir(), 'vgate-kind-'));
  const ctx: KindContext = {
    name: container,
    options,
    internal: { host: container, ports: { ...kind.ports } },
    external: { host: '127.0.0.1', ports: Object.fromEntries(Object.keys(kind.ports).map((name) => [name, 0])) },
    envDir,
  };
  const started = Date.now();
  try {
    for (const [path, contents] of Object.entries(kind.files?.(ctx) ?? {})) {
      const file = join(envDir, container, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    }
    const args = ['run', '-d', '--name', container];
    if (kind.platform) args.push('--platform', kind.platform);
    for (const [key, value] of Object.entries(kind.environment?.(ctx) ?? {})) args.push('-e', `${key}=${value}`);
    for (const [host, inside] of Object.entries(kind.mounts?.(ctx) ?? {})) args.push('-v', `${host}:${inside}:ro`);
    for (const port of Object.values(kind.ports)) args.push('-p', `127.0.0.1:0:${port}`);
    args.push(image, ...(kind.command?.(ctx) ?? []));
    const run = docker(...args);
    if (run.status !== 0) throw new Error(`docker run failed: ${run.stderr}`);
    for (const [name, port] of Object.entries(kind.ports)) {
      const mapped = docker('port', container, `${port}/tcp`).stdout.trim().split('\n')[0];
      const hostPort = Number(mapped.split(':').pop());
      if (!(hostPort > 0)) throw new Error(`no host port for ${name} (${port}): ${JSON.stringify(mapped)}`);
      ctx.external.ports[name] = hostPort;
    }
    const exec = (...command: string[]) => docker('exec', container, ...command);
    if (!('exec' in kind.health)) throw new Error(`${kind.kind}: a kind's health check is an exec command`);
    const check = kind.health.exec;
    await until(`${kind.kind} health`, kind.healthTimeout ?? 60, () => {
      if (docker('inspect', '-f', '{{.State.Running}}', container).stdout.trim() !== 'true')
        throw new Error(
          `${kind.kind} exited before it was healthy: ${docker('logs', '--tail', '15', container).stderr}`,
        );
      return exec(...check).status === 0;
    });
    const healthySeconds = (Date.now() - started) / 1000;
    for (const command of kind.setup?.(ctx) ?? []) {
      let last = '';
      await until(`setup ${command.slice(0, 2).join(' ')}`, 60, () => {
        const result = exec(...command);
        last = `${result.stdout}${result.stderr}`;
        return result.status === 0;
      }).catch((error: Error) => {
        throw new Error(`${error.message}: ${last.slice(0, 300)}`);
      });
    }
    return {
      container,
      ctx,
      external: ctx.external,
      healthySeconds,
      setupSeconds: (Date.now() - started) / 1000 - healthySeconds,
      exports: kind.exports(ctx.external, ctx),
      internalExports: kind.exports(ctx.internal, ctx),
      exec,
      stop: () => {
        docker('rm', '-f', container);
        rmSync(envDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    docker('rm', '-f', container);
    rmSync(envDir, { recursive: true, force: true });
    throw error;
  }
}
