/**
 * Maestro (https://maestro.mobile.dev): the flow runner. vgate pins one version and uses only that one: the copy
 * `vgate doctor --fix` installs into `~/.cache/vgate/maestro/<version>`, or a Maestro on PATH that reports exactly
 * the pinned version. Each call runs ONE flow on ONE device, so every flow is judged on its own.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { vgateHome } from '../../cli/runtime.ts';
import { firstLine, outputOf, type ExecResult, type Executor } from './exec.ts';

/** The Maestro version vgate runs flows with. Bump deliberately: a new version can change what a flow does. */
export const MAESTRO_VERSION = '2.12.1';

/**
 * sha256 of that release's maestro.zip (GitHub's asset digest for cli-2.12.1, released 2026-11-02). Bump it with the
 * version: `doctor --fix` refuses a download that does not match.
 */
export const MAESTRO_ZIP_SHA256 = '54dbb0716425626604973cbb374c585ca30272375d9ce15177a1152765ddd9d7';

export const maestroZipUrl = (version = MAESTRO_VERSION): string =>
  `https://github.com/mobile-dev-inc/maestro/releases/download/cli-${version}/maestro.zip`;

/** `~/.cache/vgate/maestro/<version>` (VGATE_HOME moves the cache). */
export const maestroDir = (version = MAESTRO_VERSION, home = vgateHome()): string => join(home, 'maestro', version);

/** The launcher inside the unpacked release. */
export const maestroBinary = (version = MAESTRO_VERSION, home = vgateHome()): string =>
  join(maestroDir(version, home), 'maestro', 'bin', 'maestro');

export interface MaestroInstall {
  /** The program to run. */
  path: string;
  source: 'cache' | 'path';
  version: string;
}

/** The version a Maestro launcher prints: the last standalone `x.y.z` line of stdout. */
export function parseMaestroVersion(output: string): string | undefined {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\d+\.\d+\.\d+$/.test(lines[i])) return lines[i];
  }
  return undefined;
}

const maestroEnv = (): NodeJS.ProcessEnv => ({
  MAESTRO_CLI_NO_ANALYTICS: '1',
  MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: 'true',
});

/**
 * The Maestro to run: the cached install of the pinned version, else a `maestro` on PATH that reports exactly that
 * version. A Maestro of another version is never used. Undefined when there is none.
 */
export async function findMaestro(
  exec: Executor,
  version = MAESTRO_VERSION,
  home = vgateHome(),
): Promise<MaestroInstall | undefined> {
  const cached = maestroBinary(version, home);
  if (existsSync(cached)) {
    const ran = await exec.run(cached, ['--version'], { env: maestroEnv(), timeoutMs: 60_000 });
    if (ran.code === 0 && parseMaestroVersion(ran.stdout) === version)
      return { path: cached, source: 'cache', version };
  }
  const onPath = await exec.run('maestro', ['--version'], { env: maestroEnv(), timeoutMs: 60_000 });
  if (onPath.code === 0 && parseMaestroVersion(onPath.stdout) === version)
    return { path: 'maestro', source: 'path', version };
  return undefined;
}

/** What `findMaestro` found, for the doctor: the version of any Maestro on PATH, even a wrong one. */
export async function maestroOnPathVersion(exec: Executor): Promise<{ missing: boolean; version?: string }> {
  const run = await exec.run('maestro', ['--version'], { env: maestroEnv(), timeoutMs: 60_000 });
  if (run.missing) return { missing: true };
  return { missing: false, version: run.code === 0 ? parseMaestroVersion(run.stdout) : undefined };
}

export interface InstallResult {
  ok: boolean;
  error?: string;
  /** Always false: unverified downloads are refused. */
  unverified?: boolean;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Downloads the pinned release and unpacks it into the cache, atomically: a failed install leaves nothing behind. */
export async function installMaestro(
  exec: Executor,
  version = MAESTRO_VERSION,
  home = vgateHome(),
  sha256 = MAESTRO_ZIP_SHA256,
): Promise<InstallResult> {
  if (!SHA256_HEX.test(sha256))
    return {
      ok: false,
      error: `Maestro ${version}: invalid sha256 "${sha256}" (must be 64 lowercase hex characters)`,
    };
  const target = maestroDir(version, home);
  mkdirSync(dirname(target), { recursive: true });
  const partial = mkdtempSync(`${target}.partial-`);
  const fail = (error: string): InstallResult => {
    rmSync(partial, { recursive: true, force: true });
    return { ok: false, error };
  };
  const zip = join(partial, 'maestro.zip');
  const download = await exec.run('curl', ['-fsSL', '--retry', '3', '-o', zip, maestroZipUrl(version)], {
    timeoutMs: 600_000,
  });
  if (download.code !== 0) return fail(`downloading Maestro ${version} failed: ${firstLine(outputOf(download))}`);
  const actual = createHash('sha256').update(readFileSync(zip)).digest('hex');
  if (actual !== sha256) return fail(`Maestro ${version}: the download's sha256 is ${actual}, expected ${sha256}`);
  const unzip = await exec.run('unzip', ['-q', '-o', zip, '-d', partial], { timeoutMs: 300_000 });
  if (unzip.code !== 0) return fail(`unzipping Maestro ${version} failed: ${firstLine(outputOf(unzip))}`);
  rmSync(zip, { force: true });
  const launcher = join(partial, 'maestro', 'bin', 'maestro');
  if (!existsSync(launcher)) return fail(`Maestro ${version}: the release holds no maestro/bin/maestro`);
  chmodSync(launcher, 0o755);
  rmSync(target, { recursive: true, force: true });
  renameSync(partial, target);
  return { ok: true, unverified: false };
}

export interface FlowRunOptions {
  /** Android serial or iOS UDID. */
  device: string;
  /** Absolute path of the flow file. */
  flow: string;
  /** Where Maestro writes its JUnit report. */
  junit: string;
  /** Maestro's output directory for this flow (screenshots, logs, command traces). */
  outputDir: string;
  /** Flow environment variables (`-e KEY=VALUE`), e.g. VGATE_BASE_URL. */
  vars?: Record<string, string>;
  timeoutMs?: number;
  cwd?: string;
}

/** The arguments of one flow run, exactly as docs/mobile.md gives them. */
export function flowArgs(o: FlowRunOptions): string[] {
  return [
    '--device',
    o.device,
    'test',
    o.flow,
    ...Object.entries(o.vars ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    '--format',
    'junit',
    '--output',
    o.junit,
    '--test-output-dir',
    o.outputDir,
  ];
}

export function runFlow(exec: Executor, maestro: MaestroInstall, o: FlowRunOptions): Promise<ExecResult> {
  return exec.run(maestro.path, flowArgs(o), {
    cwd: o.cwd,
    env: maestroEnv(),
    timeoutMs: o.timeoutMs ?? 10 * 60_000,
  });
}

/** `maestro --device <id> hierarchy`: the view hierarchy of the screen the device shows now, as JSON text. */
export async function viewHierarchy(exec: Executor, maestro: MaestroInstall, device: string): Promise<ExecResult> {
  return exec.run(maestro.path, ['--device', device, 'hierarchy'], { env: maestroEnv(), timeoutMs: 120_000 });
}
