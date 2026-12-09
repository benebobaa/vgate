/**
 * `doctor`: is this machine and this project ready to run the gate? Every check that is not ok names the command
 * that repairs it, so the caller can fix the environment without knowing the toolchain.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { loadService, type ServiceConfig } from '../framework/config.ts';
import { BROWSERS, type BrowserName } from '../framework/ui/config.ts';
import { PROJECT_FILE, type ProjectConfig } from '../framework/project.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import { detectInstaller, dockerInstallHint, installCommand, onPath, pnpmInstallHint } from './packages.ts';
import { capture, listServices } from './project.ts';
import {
  ensureRuntime,
  installBrowsers,
  linkProject,
  runtimeState,
  stepEnv,
  toolEnv,
  withoutJudgeSecrets,
  type Runtime,
} from './runtime.ts';
import { checkPin, VERSION } from './version.ts';
import { fixAndroidImages, fixMaestro, mobileChecks, type MobileDoctorContext } from './doctor-mobile.ts';
import { declaresHardware, hardwareSelected, type MobileHooks } from './mobile.ts';
import { defaultExecutor } from '../framework/mobile/exec.ts';

/** `skipped`: the check does not apply on this machine (iOS on Linux); it is not a failure. */
export type Status = 'ok' | 'warn' | 'fail' | 'skipped';

export interface Check {
  id: string;
  status: Status;
  detail: string;
  /** The command (or, where no single command exists, the instruction) that repairs it. */
  fix?: string;
  /** `doctor --fix` runs the fix itself: it only touches this project. */
  autofix?: boolean;
}

/** The first version in a tool's output. A digit inside a word (`k6`, `go1.24`) is a name, not a version. */
export function parseVersion(text: string): number[] | undefined {
  const match = /(?<![A-Za-z0-9.])v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text);
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : undefined;
}

export function atLeast(found: number[], min: number[]): boolean {
  for (let i = 0; i < 3; i++) {
    const have = found[i] ?? 0;
    const need = min[i] ?? 0;
    if (have !== need) return have > need;
  }
  return true;
}

export interface ToolSpec {
  id: string;
  command: string;
  args: string[];
  /** Lowest version that works. */
  min?: string;
  /** Why the gate works without it; makes a missing tool a warning. */
  optional?: string;
  fix: string;
}

export function checkTool(spec: ToolSpec): Check {
  // Asked from a neutral directory: a version check run inside the project would read the project's package manager
  // (corepack refuses pnpm in a bun or yarn project), which says nothing about the tool vgate will use.
  const run = capture(spec.command, spec.args, tmpdir(), 15_000, toolEnv());
  if (run.missing || run.code === null) {
    return {
      id: spec.id,
      status: spec.optional ? 'warn' : 'fail',
      detail: spec.optional ? `not installed (${spec.optional})` : 'not installed',
      fix: spec.fix,
    };
  }
  // A tool with a minimum version is read from its first line only: a later line (a copyright year) must not pass for
  // its version. Others are shown by the first line that carries one, past a heading (lsof -v: "lsof version ...").
  const lines = run.out.split('\n').map((l) => l.trim());
  const line = (spec.min ? undefined : lines.find((l) => parseVersion(l) !== undefined)) ?? lines[0] ?? '';
  if (spec.min) {
    const found = parseVersion(line);
    const min = parseVersion(spec.min);
    if (!found || (min && !atLeast(found, min)))
      return { id: spec.id, status: 'fail', detail: `found ${line || 'unknown'}, need >= ${spec.min}`, fix: spec.fix };
  }
  return { id: spec.id, status: 'ok', detail: line };
}

/** How a check runs a command: exit code (null when it could not run) and output. */
export type Probe = (command: string, args: string[]) => { code: number | null; missing: boolean; out: string };

const probe: Probe = (command, args) => capture(command, args, tmpdir(), 10_000);

/**
 * ps and pgrep: the stack library tells its own app by pid, parent and start time, and stops it with its children;
 * mutate checks a recorded pid the same way. Minimal images (fedora, debian-slim) come without them, and busybox's
 * (Alpine) are there but lack the options vgate uses (`ps -p`), so each is run the way vgate runs it.
 */
export function processToolsCheck(run: Probe = probe, pid = process.pid): Check {
  const problems: string[] = [];
  // Our own pid, as vgate only ever asks about its own processes: pid 1 is hidden from users where /proc has hidepid=2.
  // The pid is matched as a line of its own, because the output holds stderr too (an LD_PRELOAD warning, say).
  const ps = run('ps', ['-o', 'pid=', '-p', String(pid)]);
  if (ps.missing) problems.push('ps is not installed');
  else if (ps.code !== 0 || !new RegExp(`^\\s*${pid}\\s*$`, 'm').test(ps.out))
    problems.push('ps does not take `-o pid= -p <pid>` (busybox?)');
  // pgrep exits 1 when no process matches; anything else is an error.
  const pgrep = run('pgrep', ['-P', String(pid)]);
  if (pgrep.missing) problems.push('pgrep is not installed');
  else if (pgrep.code !== 0 && pgrep.code !== 1) problems.push('pgrep does not take `-P <pid>`');
  if (problems.length === 0) return { id: 'procps', status: 'ok', detail: 'ps and pgrep' };
  return {
    id: 'procps',
    status: 'fail',
    detail: `${problems.join('; ')} (vgate tells its own processes by pid and start time)`,
    fix: install('procps'),
  };
}

/** A runtime file: from the binary's embedded copy (before it is extracted) or from disk. */
function runtimeFile(runtime: Runtime, path: string): string | undefined {
  if (runtime.files) return runtime.files[path];
  const file = join(runtime.root, path);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

/** The Node and pnpm versions the runtime needs (its .nvmrc and packageManager). */
function runtimeVersions(runtime: Runtime): { node: string; pnpm: string } {
  const node = runtimeFile(runtime, '.nvmrc')?.trim().replace(/^v/, '') || '22';
  const manifest = JSON.parse(runtimeFile(runtime, 'package.json') ?? '{}') as { packageManager?: string };
  const pnpm = /^pnpm@(\d+)/.exec(manifest.packageManager ?? '')?.[1] ?? '10';
  return { node, pnpm };
}

const mac = process.platform === 'darwin';
const installer = detectInstaller();
const install = (tool: string) => installCommand(installer, tool);

/**
 * `uvNeeded`: some service runs the contract step (Schemathesis through uvx). A web frontend (`ui:`) has none, so a
 * project of UI services only does not need uv.
 */
function toolChecks(runtime: Runtime, dockerNeededBy: string[], uvNeeded = true): Check[] {
  const need = runtimeVersions(runtime);
  const specs: ToolSpec[] = [
    {
      id: 'node',
      command: 'node',
      args: ['--version'],
      min: need.node,
      fix: `fnm install ${need.node} && fnm use ${need.node}   # or: nvm install ${need.node}`,
    },
    {
      id: 'pnpm',
      command: 'pnpm',
      args: ['--version'],
      min: need.pnpm,
      fix: pnpmInstallHint(onPath('corepack')),
    },
    { id: 'git', command: 'git', args: ['--version'], fix: install('git') },
    { id: 'bash', command: 'bash', args: ['--version'], fix: 'Install bash: every stack.sh needs it' },
    { id: 'curl', command: 'curl', args: ['--version'], fix: install('curl') },
    {
      id: 'lsof',
      command: 'lsof',
      args: ['-v'],
      optional:
        "the stack library uses it to tell this project's app from another process on its port; without it `vgate up` " +
        'restarts the app every time and `vgate status` cannot vouch for the running build',
      fix: mac ? 'lsof ships with macOS' : install('lsof'),
    },
    ...(uvNeeded
      ? [
          {
            id: 'uv',
            command: 'uvx',
            args: ['--version'],
            fix: mac ? 'brew install uv' : 'curl -LsSf https://astral.sh/uv/install.sh | sh',
          },
        ]
      : []),
    {
      id: 'java',
      command: 'java',
      args: ['-version'],
      optional: 'only the Allure report needs it; the verdict does not',
      fix: install('java'),
    },
    {
      id: 'k6',
      command: 'k6',
      args: ['version'],
      optional: 'only `perf` needs it, which is outside the gate',
      fix: mac ? 'brew install k6' : 'See https://grafana.com/docs/k6/latest/set-up/install-k6/',
    },
  ];
  const checks = specs.map(checkTool);
  checks.push(processToolsCheck());

  if (dockerNeededBy.length > 0) {
    const docker = capture('docker', ['info', '--format', '{{.ServerVersion}}'], undefined, 15_000);
    const who = `needed by the compose stack of ${dockerNeededBy.join(', ')}`;
    if (docker.missing) {
      checks.push({
        id: 'docker',
        status: 'fail',
        detail: `not installed (${who})`,
        fix: dockerInstallHint(installer),
      });
    } else if (docker.code !== 0) {
      checks.push({
        id: 'docker',
        status: 'fail',
        detail: `installed, but the daemon does not answer (${who})`,
        fix: mac ? 'open -a Docker' : 'sudo systemctl start docker',
      });
    } else {
      checks.push({ id: 'docker', status: 'ok', detail: `server ${docker.out.split('\n')[0]}` });
    }
  }
  return checks;
}

/** The project: a vgate.yaml, and the vgate version it is pinned to. */
function projectCheck(project: ProjectConfig): Check {
  if (!project.declared)
    return {
      id: 'project',
      status: 'warn',
      detail: `no ${PROJECT_FILE}: the old layout (services/ next to the framework)`,
      fix: `${CLI} init`,
    };
  const pin = checkPin(project);
  const where = `${PROJECT_FILE}, services in ${relative(project.root, project.servicesDir) || '.'}/`;
  if (pin.state === 'ok') return { id: 'project', status: 'ok', detail: `${where}, ${pin.message}` };
  if (pin.state === 'mismatch') return { id: 'project', status: 'fail', detail: pin.message, fix: pin.fix };
  return { id: 'project', status: 'warn', detail: `${where}; ${pin.message}` };
}

function runtimeCheck(runtime: Runtime): Check {
  const state = runtimeState(runtime);
  const where = runtime.mode === 'source' ? `source checkout ${runtime.root}` : runtime.root;
  if (state.installed) return { id: 'runtime', status: 'ok', detail: `${where} (installed)` };
  return {
    id: 'runtime',
    status: 'fail',
    detail: state.extracted
      ? `${where}: dependencies not installed`
      : `${where}: not extracted yet (the binary carries it; it is unpacked once per version)`,
    fix: `${CLI} doctor --fix`,
    autofix: true,
  };
}

/** A separate project reaches the runtime through <servicesDir>/node_modules and a generated tsconfig.json. */
function linksCheck(project: ProjectConfig, runtime: Runtime): Check | undefined {
  if (project.root === runtime.root) return undefined;
  const link = join(project.servicesDir, 'node_modules');
  const tsconfig = join(project.servicesDir, 'tsconfig.json');
  const linked =
    existsSync(join(link, '@vgate', 'framework', 'config.ts')) &&
    existsSync(tsconfig) &&
    existsSync(join(project.servicesDir, 'package.json'));
  return linked
    ? { id: 'links', status: 'ok', detail: `${relative(project.root, link)} -> the runtime` }
    : {
        id: 'links',
        status: 'fail',
        detail: `${relative(project.root, link)} and ${relative(project.root, tsconfig)} do not lead to the runtime yet`,
        fix: `${CLI} doctor --fix`,
        autofix: true,
      };
}

async function healthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** The health URL of a service's stack; undefined when service.yaml names no health path. */
export function healthUrl(svc: ServiceConfig): string | undefined {
  return svc.env.healthPath ? `${svc.env.baseUrl}${svc.env.healthPath}` : undefined;
}

export async function stackUp(svc: ServiceConfig): Promise<boolean | undefined> {
  const url = healthUrl(svc);
  return url ? healthy(url) : undefined;
}

async function serviceChecks(
  project: ProjectConfig,
  name: string,
  envName: string,
  mobile: MobileDoctorContext,
): Promise<{ checks: Check[]; svc?: ServiceConfig }> {
  const id = (what: string) => `service:${name}:${what}`;
  const dir = relative(project.root, join(project.servicesDir, name));
  let svc: ServiceConfig;
  try {
    svc = loadService(name, envName, project.root);
  } catch (error) {
    return {
      checks: [
        {
          id: id('config'),
          status: 'fail',
          detail: (error as Error).message,
          fix: `Correct ${dir}/service.yaml, or export the variable it names`,
        },
      ],
    };
  }
  const checks: Check[] = [{ id: id('config'), status: 'ok', detail: `environment ${envName}, ${svc.env.baseUrl}` }];

  if (svc.mobile && !existsSync(svc.specPath)) {
    // A mobile service may have no contract of its own: its flows on devices verify it (docs/mobile.md).
    checks.push({ id: id('contract'), status: 'ok', detail: 'mobile service without a contract: verified on devices' });
  } else if (svc.ui && !existsSync(svc.specPath)) {
    // A UI service may have no contract of its own: the browser verifies it (docs/frontend.md).
    checks.push({ id: id('contract'), status: 'ok', detail: 'UI service without a contract: verified in the browser' });
  } else if (!existsSync(svc.specPath)) {
    checks.push({
      id: id('contract'),
      status: 'fail',
      detail: `${svc.specPath} does not exist`,
      fix: `Vendor the backend's OpenAPI contract to ${dir}/ (skill: generate-api-tests)`,
    });
    return { checks, svc };
  } else {
    checks.push({ id: id('contract'), status: 'ok', detail: 'vendored contract present' });
    const types = join(svc.dir, 'generated', 'openapi.ts');
    const stale = !existsSync(types) || statSync(types).mtimeMs < statSync(svc.specPath).mtimeMs;
    checks.push(
      stale
        ? {
            id: id('types'),
            status: 'fail',
            detail: existsSync(types) ? 'contract types are older than the contract' : 'contract types not generated',
            fix: `${CLI} doctor --fix`,
            autofix: true,
          }
        : { id: id('types'), status: 'ok', detail: 'contract types are current' },
    );
  }
  if (svc.mobile) checks.push(...(await mobileChecks(svc, mobile)));

  const up = await stackUp(svc);
  if (up === undefined) {
    checks.push({ id: id('stack'), status: 'ok', detail: 'no healthPath in service.yaml; not probed' });
  } else if (up) {
    checks.push({ id: id('stack'), status: 'ok', detail: `UP at ${healthUrl(svc)}` });
  } else {
    checks.push({
      id: id('stack'),
      status: 'warn',
      detail: `DOWN at ${healthUrl(svc)} (the gate needs it running)`,
      fix: `${CLI} up --service ${name}`,
    });
  }
  return { checks, svc };
}

/** The repairs `--fix` runs, by check kind; each touches only the runtime cache or the project's generated files. */
const AUTOFIX: Record<string, (project: ProjectConfig, runtime: Runtime) => boolean> = {
  runtime: (_project, runtime) => ensureRuntime(runtime, (line) => process.stderr.write(`${line}\n`)).ok,
  links: (project, runtime) => linkProject(project, runtime).ok,
  types: (project, runtime) =>
    capture(
      join(runtime.root, 'node_modules', '.bin', 'task'),
      ['--taskfile', join(runtime.root, 'Taskfile.yml'), 'spec:types'],
      runtime.root,
      600_000,
      { ...withoutJudgeSecrets(process.env), ...stepEnv(project, runtime) },
    ).code === 0,
};
/** Repairs depend on each other: the runtime first, then what leads to it, then what it generates. */
const FIX_ORDER = ['runtime', 'links', 'types', 'browser', 'maestro', 'android-sdk', 'android-images'];

/** A browser the runtime's Playwright drives, as it reports its executable; undefined when the runtime cannot say. */
function browserPath(runtime: Runtime, browser: BrowserName): string | undefined {
  const run = capture(
    process.execPath,
    ['-e', `process.stdout.write(require('@playwright/test')[${JSON.stringify(browser)}].executablePath())`],
    runtime.root,
    30_000,
    toolEnv(),
  );
  return run.code === 0 && run.out.trim() !== '' ? run.out.trim() : undefined;
}

const BROWSER_LABEL: Record<BrowserName, string> = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' };

/** A UI service and the browsers its service.yaml declares (`ui.browsers`). */
export interface UiBrowsers {
  service: string;
  browsers: readonly BrowserName[];
}

/** The browsers any of the UI services declares, each once, in the order vgate lists them. */
export function declaredBrowsers(uiServices: readonly UiBrowsers[]): BrowserName[] {
  return BROWSERS.filter((browser) => uiServices.some((s) => s.browsers.includes(browser)));
}

const names = (browsers: readonly BrowserName[]): string => {
  const labels = browsers.map((b) => BROWSER_LABEL[b]);
  return labels.length <= 1 ? (labels[0] ?? '') : `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`;
};

/**
 * Does any service run the contract step (Schemathesis through uvx)? Every service with a contract does, a UI service
 * with one too; only a UI service without a contract does not. A service whose config does not load counts as needing
 * it: never skip a check on missing information.
 */
export function uvNeeded(services: Array<ServiceConfig | undefined>): boolean {
  return services.length === 0 || services.some((svc) => !svc || (!svc.ui && !svc.mobile) || existsSync(svc.specPath));
}

/**
 * UI services drive real browsers: every browser any of them declares must be installed for the runtime's Playwright
 * (docs/frontend.md). `--fix` installs exactly those, not the others.
 */
export function browserCheck(
  runtime: Runtime,
  uiServices: readonly UiBrowsers[],
  find: (runtime: Runtime, browser: BrowserName) => string | undefined = browserPath,
): Check | undefined {
  if (uiServices.length === 0) return undefined;
  const who = `needed by the UI service${uiServices.length === 1 ? '' : 's'} ${uiServices
    .map((s) =>
      s.browsers.length > 1 || s.browsers[0] !== 'chromium' ? `${s.service} (${s.browsers.join(', ')})` : s.service,
    )
    .join(', ')}`;
  if (!existsSync(join(runtime.root, 'node_modules', '@playwright', 'test')))
    return {
      id: 'browser',
      status: 'fail',
      detail: `the runtime is not installed yet (${who})`,
      fix: `${CLI} doctor --fix`,
      autofix: true,
    };
  const needed = declaredBrowsers(uiServices);
  const found = needed.map((browser) => ({ browser, path: find(runtime, browser) }));
  const missing = found.filter(({ path }) => !path || !existsSync(path)).map(({ browser }) => browser);
  if (missing.length === 0)
    return {
      id: 'browser',
      status: 'ok',
      detail: found.map(({ browser, path }) => `${BROWSER_LABEL[browser]} at ${path}`).join('; '),
    };
  return {
    id: 'browser',
    status: 'fail',
    detail: `${names(missing)} ${missing.length === 1 ? 'is' : 'are'} not installed for the runtime's Playwright (${who})`,
    fix: `${CLI} doctor --fix`,
    autofix: true,
  };
}

/** Launches a browser headless and closes it: what a test run does first. Returns the failure's text, if any. */
function launchBrowser(runtime: Runtime, browser: BrowserName): string | undefined {
  const run = capture(
    process.execPath,
    [
      '-e',
      `const pw = require('@playwright/test');
       pw[${JSON.stringify(browser)}].launch().then((b) => b.close()).catch((e) => { process.stderr.write(String(e && e.message || e)); process.exit(1); });`,
    ],
    runtime.root,
    90_000,
    toolEnv(),
  );
  return run.code === 0 ? undefined : run.out || 'the browser did not start (no output)';
}

/** The shared libraries a failed Linux launch says are missing (`libgtk-4.so.1`, ...), each once. */
export function missingLibraries(text: string): string[] {
  return [...new Set([...text.matchAll(/\b(lib[\w.+-]*\.so(?:\.\d+)*)\b/g)].map((m) => m[1]))];
}

/**
 * Every declared browser that is installed must also start: WebKit and Firefox on Linux need system libraries that
 * `playwright install` does not bring. Says exactly what is missing and the one command that installs it. Not
 * autofixable: the libraries need root, and doctor never changes the system.
 */
export function browserLaunchCheck(
  runtime: Runtime,
  browsers: readonly BrowserName[],
  launch: (runtime: Runtime, browser: BrowserName) => string | undefined = launchBrowser,
): Check {
  const failures = browsers.flatMap((browser) => {
    const error = launch(runtime, browser);
    return error === undefined ? [] : [{ browser, error }];
  });
  if (failures.length === 0)
    return {
      id: 'browser-launch',
      status: 'ok',
      detail: `${names(browsers)} start${browsers.length === 1 ? 's' : ''}`,
    };
  const bin = join(runtime.root, 'node_modules', '.bin', 'playwright');
  const detail = failures.map(({ browser, error }) => {
    const libs = missingLibraries(error);
    const why =
      libs.length > 0
        ? `missing system libraries ${libs.join(', ')}`
        : (error.split('\n').find((line) => line.trim() !== '' && !/^\W+$/.test(line)) ?? error).trim().slice(0, 200);
    return `${BROWSER_LABEL[browser]} does not start: ${why}`;
  });
  return {
    id: 'browser-launch',
    status: 'fail',
    detail: detail.join('; '),
    fix: `On Linux install the browsers' system libraries (needs root): sudo ${bin} install-deps ${failures.map((f) => f.browser).join(' ')}`,
  };
}

async function collect(
  project: ProjectConfig,
  runtime: Runtime,
  services: string[],
  envName: string,
  mobile: MobileDoctorContext,
): Promise<Check[]> {
  const perService = await Promise.all(services.map((name) => serviceChecks(project, name, envName, mobile)));
  const dockerNeededBy = perService.flatMap(({ svc }) => (svc?.env.compose ? [svc.name] : []));
  const links = linksCheck(project, runtime);
  const uiServices = perService.flatMap(({ svc }) =>
    svc?.ui ? [{ service: svc.name, browsers: svc.ui.browsers }] : [],
  );
  const browser = browserCheck(runtime, uiServices);
  // Installed is not enough: each declared browser must start (a Linux WebKit without its libraries does not).
  const launch = browser?.status === 'ok' ? browserLaunchCheck(runtime, declaredBrowsers(uiServices)) : undefined;
  return [
    ...toolChecks(runtime, dockerNeededBy, uvNeeded(perService.map(({ svc }) => svc))),
    projectCheck(project),
    runtimeCheck(runtime),
    ...(links ? [links] : []),
    ...(browser ? [browser] : []),
    ...(launch ? [launch] : []),
    ...perService.flatMap(({ checks }) => checks),
  ];
}

export interface DoctorOptions {
  /** One service; all of them when absent. */
  service?: string;
  env: string;
  fix: boolean;
  /** Tests only: fake adb/simctl/Maestro for mobile services (cli/mobile.ts). */
  mobile?: MobileHooks;
  /** `--hardware`: also list the attached real Android devices and which hardware entry each would serve. */
  hardware?: boolean;
}

export async function doctor(project: ProjectConfig, runtime: Runtime, options: DoctorOptions): Promise<Result> {
  const services = options.service ? [options.service] : listServices(project.root);
  const mobile: MobileDoctorContext = {
    exec: options.mobile?.exec ?? defaultExecutor,
    env: options.mobile?.env ?? process.env,
    platform: options.mobile?.driver?.platform ?? process.platform,
    arch: options.mobile?.driver?.arch ?? process.arch,
    maestroHome: options.mobile?.maestroHome,
    maestroSha256: options.mobile?.maestroSha256,
    kvm: options.mobile?.kvm,
    hardware: hardwareSelected(options.mobile?.env ?? process.env, options.hardware === true),
    lockDir: options.mobile?.driver?.lockDir,
    alive: options.mobile?.driver?.alive,
  };
  if (options.hardware === true) {
    const declared = services.some((name) => {
      try {
        return declaresHardware(loadService(name, options.env, project.root));
      } catch {
        return false;
      }
    });
    if (!declared)
      throw new UsageError(
        '--hardware: no service declares a real device (mobile.android.hardware in a service.yaml): there is nothing to list',
      );
  }
  let checks = await collect(project, runtime, services, options.env, mobile);

  const fixed: string[] = [];
  if (options.fix) {
    const kindOf = (check: Check) => check.id.split(':').at(-1) ?? check.id;
    const failing = new Set(checks.filter((c) => c.autofix && c.status === 'fail').map(kindOf));
    let repaired = false;
    // Mobile repairs need the services' configs: the ones that load and have a `mobile:` block.
    const mobileServices = (): ServiceConfig[] =>
      services.flatMap((name) => {
        try {
          const svc = loadService(name, options.env, project.root);
          return svc.mobile ? [svc] : [];
        } catch {
          return [];
        }
      });
    // The browsers of the UI services whose config loads: only those are installed.
    const uiBrowsers = (): UiBrowsers[] =>
      services.flatMap((name) => {
        try {
          const svc = loadService(name, options.env, project.root);
          return svc.ui ? [{ service: name, browsers: svc.ui.browsers }] : [];
        } catch {
          return [];
        }
      });
    const log = (line: string) => process.stderr.write(`${line}\n`);
    const fixes: Record<string, () => Promise<boolean> | boolean> = {
      ...Object.fromEntries(Object.entries(AUTOFIX).map(([kind, fix]) => [kind, () => fix(project, runtime)] as const)),
      browser: () => installBrowsers(runtime, declaredBrowsers(uiBrowsers()), log).ok,
      maestro: () => fixMaestro(mobile, log),
      'android-images': () => fixAndroidImages(mobileServices(), mobile, log),
      // The same sdkmanager run installs missing SDK packages (platform-tools, emulator) before the images.
      'android-sdk': () => fixAndroidImages(mobileServices(), mobile, log),
    };
    for (const kind of FIX_ORDER.filter((k) => failing.has(k))) {
      repaired = true;
      if (await fixes[kind]()) fixed.push(kind);
      else break; // a later repair needs this one
    }
    if (repaired) checks = await collect(project, runtime, services, options.env, mobile);
  }

  const failed = checks.filter((check) => check.status === 'fail');
  const warned = checks.filter((check) => check.status === 'warn');
  const next = [
    ...(failed.some((check) => check.autofix) && !options.fix ? [`${CLI} doctor --fix`] : []),
    ...failed.filter((check) => !check.autofix || options.fix).map((check) => check.fix ?? ''),
    ...warned.filter((check) => check.id.endsWith(':stack')).map((check) => check.fix ?? ''),
  ].filter((command, index, all) => command !== '' && all.indexOf(command) === index);

  const width = Math.max(...checks.map((check) => check.id.length));
  return {
    command: 'doctor',
    ok: failed.length === 0,
    exitCode: failed.length === 0 ? EXIT.ok : EXIT.notReady,
    summary:
      failed.length === 0
        ? `Ready: ${checks.length} checks, ${warned.length} warning${warned.length === 1 ? '' : 's'}`
        : `Not ready: ${failed.length} of ${checks.length} checks failed (${failed.map((c) => c.id).join(', ')})`,
    data: {
      root: project.root,
      version: VERSION,
      runtime: { mode: runtime.mode, root: runtime.root },
      services,
      environment: options.env,
      checks,
      fixed,
    },
    next,
    text: checks.map((check) => `${check.status.padEnd(4)}  ${check.id.padEnd(width)}  ${check.detail}`),
  };
}
