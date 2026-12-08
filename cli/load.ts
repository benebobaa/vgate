/**
 * `vgate load --service <name> [--scenario a,b] [--env <env>] [--json]`: does the service still hold its latency and
 * error budget at the traffic it must carry? (docs/load.md)
 *
 * `vgate resources` compares against the merge base with the test suite as the workload; this is absolute: the
 * scenarios of `load.yaml`, each at its declared arrival rate for its declared window, against its declared budgets.
 * k6 runs from the pinned official image as a container of its own (framework/load/k6.ts) on a private, internal
 * network that holds nothing but a measuring proxy; the proxy (framework/load/proxy/, a pinned Node image running
 * vgate's own files) is the only thing that reaches the app, on a second private network. Every latency, count and
 * error is measured by the proxy, outside the script's reach; k6's own summary is a health signal that can only make a
 * result worse.
 *
 * Judged by framework/load/analyze.ts, fail-closed: a run that could not produce the load is `inconclusive`, never a
 * pass. Writes <reports>/load.json (`vgate.load/1`, a packages/schema/checks.ts CheckReport, bound to the commit,
 * signed when a key is configured) and load.md; k6's output, the proxy's record and the app's logs go to
 * <reports>/load/ for a person. Exit 0 pass or not-applicable, 1 breach or inconclusive, 2 a run that is not sealed
 * without `allowLoad: true`, 3 not ready.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { Auth } from '../framework/auth/auth.ts';
import { loadService, type ServiceConfig } from '../framework/config.ts';
import { envDown, envStatus, envUp, runLabels, run as dockerRun, type EnvState } from '../framework/env/lifecycle.ts';
import {
  judgeScenario,
  judgeScenarios,
  notRun,
  parseProxyResult,
  type Judgement,
  type LoadDetails,
  type Measurement,
  type ScenarioResult,
} from '../framework/load/analyze.ts';
import { LOAD_FILE, readLoadConfig, WARMUP_S, type LoadConfig, type LoadScenario } from '../framework/load/config.ts';
import { unsealedRefusal } from '../framework/load/refusal.ts';
import { redact } from '../framework/load/redact.ts';
import {
  containerUrl,
  ENTRY_FILE,
  entryScript,
  extractSummary,
  K6_IMAGE,
  PROXY_ALIAS,
  PROXY_PORT,
  PROXY_URL,
  runArgs,
  runDocker,
  SCRIPTS_DIR,
  type DockerRun,
  type K6Container,
} from '../framework/load/k6.ts';
import {
  proxyArgs,
  proxyFiles,
  PROXY_IMAGE,
  RESULT_FILE,
  UPSTREAM_ALIAS,
  type ProxyContainer,
} from '../framework/load/measure.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { CHECKS, type CheckReport } from '../packages/schema/checks.ts';
import { writeSignedOrPlainJson } from '../packages/verification/signing.ts';
import { treeState } from './commit.ts';
import { CLI, EXIT, UsageError, type Result } from './output.ts';
import { VERSION } from './version.ts';

export const LOAD_SUMMARY_FILE = CHECKS.load.summary;

export interface LoadOptions {
  service: string;
  /** Only these scenarios (names); the rest are reported as not run, which is never a pass. */
  scenarios?: string[];
  env: string;
  live: boolean;
  /** Overrides each scenario's time limit (warm-up + window + 90 s). */
  timeoutMs?: number;
}

/** Where the load goes and what it reaches: the environment as the run found or started it. */
export interface Target {
  /** The environment as the report names it. */
  environment: string;
  /** A disposable environment this run started itself, sealed (`vgate up`'s own meaning). */
  sealed: boolean;
  /** The app as the measuring proxy reaches it. */
  upstream: string;
  /** The private network the app is on (a started environment), or none: the proxy then uses Docker's default bridge. */
  upstreamNetwork?: string;
  /** Whether the proxy needs the host alias (a host-run app, or a loopback base URL). */
  addHost: boolean;
  /** The internal network k6 runs on, with the proxy and nothing else. */
  generatorNetwork: string;
  /** The service as resolved against the running environment (the placeholders filled in). */
  service: ServiceConfig;
  appLogs(): Promise<string>;
  stop(): Promise<void>;
}

/** What touches Docker and the environment; the tests replace it. */
export interface LoadOps {
  dockerReady(): Promise<string | undefined>;
  /** Makes sure the image is here (pulled before the timed run, never during it); an error text, or undefined. */
  pull(image: string): Promise<string | undefined>;
  /** Starts the environment (or checks the running one); throws an Error whose message says why not. */
  start(project: ProjectConfig, svc: ServiceConfig, options: LoadOptions): Promise<Target>;
  /** Starts the measuring proxy, puts it on the generator network and waits until it answers; an error text, or undefined. */
  proxyStart(proxy: ProxyContainer, generatorNetwork: string): Promise<string | undefined>;
  /** Stops the proxy (it writes its result as it stops) and removes it. */
  proxyStop(proxy: ProxyContainer): Promise<void>;
  /** Runs one k6 container to the end. */
  k6(container: K6Container, secrets: Record<string, string>, timeoutMs: number): Promise<DockerRun>;
  /** Removes a container whatever state it is in. */
  removeContainer(name: string): Promise<void>;
  /** The seeded user's credential, and the header the service expects it in (empty for an anonymous user). */
  credential(target: Target, user: string): Promise<{ token: string; header: string; value: string }>;
}

const sweepLabels = (reportsDir: string, service: string) => ({
  ...runLabels(reportsDir, service),
  'dev.vgate.load': 'k6',
});

/** Containers and networks a killed `vgate load` left behind (they carry this project's labels). */
async function sweep(reportsDir: string, service: string): Promise<void> {
  const filters = Object.entries(sweepLabels(reportsDir, service)).flatMap(([k, v]) => ['--filter', `label=${k}=${v}`]);
  const containers = (await dockerRun('docker', ['ps', '-aq', ...filters])).out.split('\n').filter((id) => id !== '');
  if (containers.length > 0) await dockerRun('docker', ['rm', '-f', ...containers]);
  const networks = (await dockerRun('docker', ['network', 'ls', '-q', ...filters])).out
    .split('\n')
    .filter((id) => id !== '');
  for (const network of networks) await dockerRun('docker', ['network', 'rm', network]);
}

async function privateNetwork(name: string, labels: Record<string, string>): Promise<void> {
  const created = await dockerRun('docker', [
    'network',
    'create',
    '--internal',
    ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]),
    name,
  ]);
  if (created.code !== 0) throw new Error(`could not create the private network ${name}: ${created.out.trim()}`);
}

async function dockerStart(project: ProjectConfig, svc: ServiceConfig, options: LoadOptions): Promise<Target> {
  const reports = project.reportsDir;
  const decl = svc.environment;
  const labels = sweepLabels(reports, svc.name);
  const networks: string[] = [];
  const removeNetworks = async () => {
    for (const network of networks.splice(0))
      await dockerRun('docker', ['network', 'rm', network]).catch(() => undefined);
  };
  if (decl && svc.env.disposable) {
    // An environment that is up already is the person's: starting ours would replace it, and tearing ours down
    // would remove it. Never adopted, never replaced.
    if ((await envStatus(reports, svc.name)).up)
      throw new NotReady(
        `an environment of ${svc.name} is already running in this project (vgate up): stop it with ${CLI} down --service ${svc.name} first; vgate load starts a fresh one of its own`,
      );
    // What an interrupted run left (the project's containers by label, then its k6 and proxy containers and networks).
    await envDown(reports, svc.name, false);
    await sweep(reports, svc.name);
    const state: EnvState = await envUp({
      service: svc.name,
      decl,
      reportsDir: reports,
      live: options.live,
      projectRoot: project.root,
    });
    const stop = async () => {
      // The environment first: the app is still on the private networks until its container is gone.
      await envDown(reports, svc.name, false).catch(() => undefined);
      await removeNetworks();
    };
    try {
      const resolved = loadService(svc.name, options.env, project.root);
      const appLogs = async () =>
        (
          await dockerRun('docker', [
            'compose',
            '-p',
            state.project,
            '-f',
            state.composeFile,
            'logs',
            '--no-color',
            '--no-log-prefix',
            '--tail',
            '500',
            'app',
          ])
        ).out;
      const suffix = `${state.runId}-${randomBytes(2).toString('hex')}`;
      const generatorNetwork = `vgate-load-${suffix}`;
      networks.push(generatorNetwork);
      await privateNetwork(generatorNetwork, labels);
      if (!state.appInside) {
        // The app runs as a host command: not sealed, reached through the host.
        const { url } = containerUrl(resolved.env.baseUrl);
        return {
          environment: options.env,
          sealed: false,
          upstream: url,
          addHost: true,
          generatorNetwork,
          service: resolved,
          appLogs,
          stop,
        };
      }
      const app = (
        await dockerRun('docker', ['compose', '-p', state.project, '-f', state.composeFile, 'ps', '-q', 'app'])
      ).out.trim();
      if (app === '') throw new Error(`the app container of ${svc.name} was not found`);
      // The app's own private network: the proxy is the only other thing on it, so k6 never reaches the app, a
      // dependency, the edge or the host except through the proxy.
      const upstreamNetwork = `vgate-loadup-${suffix}`;
      networks.push(upstreamNetwork);
      await privateNetwork(upstreamNetwork, labels);
      const joined = await dockerRun('docker', ['network', 'connect', '--alias', UPSTREAM_ALIAS, upstreamNetwork, app]);
      if (joined.code !== 0) throw new Error(`could not put the app on the private network: ${joined.out.trim()}`);
      return {
        environment: options.env,
        sealed: state.sealed,
        upstream: `http://${UPSTREAM_ALIAS}:${decl.app.port}`,
        upstreamNetwork,
        addHost: false,
        generatorNetwork,
        service: resolved,
        appLogs,
        stop,
      };
    } catch (error) {
      await stop();
      throw error;
    }
  }

  // A shared environment (allowLoad: true) or a stack the person started: used as it is, never started or stopped.
  const { url, viaHost } = containerUrl(svc.env.baseUrl);
  const health = `${svc.env.baseUrl}${svc.env.healthPath ?? ''}`;
  const answered = await fetch(health, { signal: AbortSignal.timeout(10_000) }).then(
    (response) => response.status < 500,
    () => false,
  );
  if (!answered)
    throw new NotReady(
      `${svc.name} does not answer at ${health} (${options.env}): there is nothing to load. ${
        svc.environment
          ? ''
          : 'A service without an `environment:` block is not started by vgate load; start its stack first.'
      }`.trim(),
    );
  const generatorNetwork = `vgate-load-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  networks.push(generatorNetwork);
  try {
    await privateNetwork(generatorNetwork, labels);
  } catch (error) {
    await removeNetworks();
    throw error;
  }
  return {
    environment: options.env,
    sealed: false,
    upstream: url,
    addHost: viaHost,
    generatorNetwork,
    service: svc,
    appLogs: () => Promise.resolve(''),
    stop: removeNetworks,
  };
}

/** The environment is not ready to take load (exit 3): not a verdict. */
class NotReady extends Error {}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export const dockerOps: LoadOps = {
  async dockerReady() {
    const info = await dockerRun('docker', ['info', '--format', '{{.ServerVersion}}']);
    return info.code === 0 ? undefined : `Docker is not running or not installed: ${info.out.trim().slice(0, 200)}`;
  },
  async pull(image) {
    if ((await dockerRun('docker', ['image', 'inspect', image])).code === 0) return undefined;
    const pulled = await dockerRun('docker', ['pull', '--quiet', image]);
    return pulled.code === 0 ? undefined : `could not pull ${image}: ${pulled.out.trim().slice(0, 300)}`;
  },
  start: dockerStart,
  async proxyStart(proxy, generatorNetwork) {
    const started = await dockerRun('docker', proxyArgs(proxy));
    if (started.code !== 0) return `could not start the measuring proxy: ${started.out.trim().slice(0, 300)}`;
    const joined = await dockerRun('docker', [
      'network',
      'connect',
      '--alias',
      PROXY_ALIAS,
      generatorNetwork,
      proxy.name,
    ]);
    if (joined.code !== 0)
      return `could not put the measuring proxy on its network: ${joined.out.trim().slice(0, 300)}`;
    for (let attempt = 0; attempt < 60; attempt++) {
      const ready = await dockerRun('docker', [
        'exec',
        proxy.name,
        'wget',
        '-q',
        '-O',
        '-',
        `http://127.0.0.1:${PROXY_PORT}/__vgate/ready`,
      ]);
      if (ready.code === 0) return undefined;
      await sleep(250);
    }
    const logs = await dockerRun('docker', ['logs', '--tail', '10', proxy.name]);
    return `the measuring proxy did not answer: ${logs.out.trim().split('\n').slice(-3).join(' / ').slice(0, 300)}`;
  },
  async proxyStop(proxy) {
    // SIGTERM makes the proxy write what it has; Docker kills it after ten seconds if it does not stop.
    await dockerRun('docker', ['stop', '--time', '10', proxy.name]);
    await dockerRun('docker', ['rm', '-f', proxy.name]);
  },
  k6: (container, secrets, timeoutMs) => runDocker(runArgs(container), { secrets, timeoutMs }),
  async removeContainer(name) {
    await dockerRun('docker', ['rm', '-f', name]);
  },
  async credential(target, user) {
    const auth = new Auth(target.service.env);
    const token = (await auth.credential(user)) ?? '';
    const [header, value] = Object.entries(await auth.forUser(user)())[0] ?? ['', ''];
    return { token, header, value };
  },
};

// ---------------------------------------------------------------------------------------------------------------
// The report (pure)
// ---------------------------------------------------------------------------------------------------------------

type LoadReport = CheckReport<LoadDetails>;

const cell = (value: number | null, unit = '') => (value === null ? 'n/a' : `${value}${unit}`);

/** The report as Markdown: the headline, then one row per scenario, then why for each that did not pass. */
export function renderMarkdown(report: LoadReport): string {
  const head = `# Load: ${report.service}`;
  const lines = [
    head,
    '',
    `Verdict: **${report.verdict}**${report.sealed ? '' : ` (environment ${report.environment}, not sealed: \`vgate decide\` does not count it)`}`,
    '',
    ...report.reasons.map((reason) => `- ${reason}`),
  ];
  if (report.details.scenarios.length > 0) {
    lines.push(
      '',
      '| Scenario | Rate | Achieved | Window | Requests | p50 | p95 | p99 | max | Error rate | State |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      ...report.details.scenarios.map(
        (s) =>
          `| ${s.name} | ${s.rate}/s | ${cell(s.achievedRate, '/s')} | ${s.durationS}s | ${cell(s.requests)} | ${cell(s.p50Ms, ' ms')} | ${cell(s.p95Ms, ' ms')} | ${cell(s.p99Ms, ' ms')} | ${cell(s.maxMs, ' ms')} | ${cell(s.errorRate === null ? null : Math.round(s.errorRate * 10000) / 100, ' %')} | ${s.state} |`,
      ),
      '',
      'Budgets: ' +
        report.details.scenarios
          .map(
            (s) =>
              `${s.name} (${[
                s.budgets.p95Ms !== undefined ? `p95 ${s.budgets.p95Ms} ms` : '',
                s.budgets.p99Ms !== undefined ? `p99 ${s.budgets.p99Ms} ms` : '',
                s.budgets.errorRate !== undefined ? `errors ${Math.round(s.budgets.errorRate * 10000) / 100} %` : '',
              ]
                .filter((b) => b !== '')
                .join(', ')})`,
          )
          .join('; '),
    );
  }
  lines.push('', `Load came from ${report.details.k6}, run unmodified as a separate program.`, '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------------------------

/** Why a scenario cannot be run at all (its script or user), or undefined: checked before anything is started. */
export function preflight(scenario: LoadScenario, svc: ServiceConfig): { problem?: string; scriptHost?: string } {
  let serviceDir: string;
  try {
    serviceDir = realpathSync(svc.dir);
  } catch {
    return { problem: `the service directory ${svc.dir} does not exist` };
  }
  const path = join(serviceDir, scenario.script);
  if (!existsSync(path)) return { problem: `the script ${scenario.script} does not exist` };
  const real = realpathSync(path);
  if (!real.startsWith(serviceDir + sep) || !statSync(real).isFile())
    return {
      problem: `the script ${scenario.script} is not a file inside the service directory (a symbolic link out of it is refused)`,
    };
  const dir = dirname(real);
  if (/[:,]/.test(real) || /[:,]/.test(dir))
    return { problem: `the path of ${scenario.script} has a ":" or "," docker cannot mount` };
  if (scenario.user !== undefined && svc.env.users[scenario.user] === undefined)
    return {
      problem: `user ${scenario.user} is not in service.yaml environments.${svc.env.name}.users (have: ${Object.keys(svc.env.users).join(', ') || 'none'})`,
    };
  return { scriptHost: real };
}

/** The proxy's result in its output directory: the value, or why there is none. */
function readProxy(outDir: string): Pick<Measurement, 'proxy' | 'proxyProblem'> {
  const file = join(outDir, RESULT_FILE);
  if (!existsSync(file)) return { proxy: undefined, proxyProblem: 'no result file' };
  const proxy = parseProxyResult(readFileSync(file, 'utf8'));
  return proxy === undefined ? { proxy: undefined, proxyProblem: 'its result file is not a result' } : { proxy };
}

export async function load(project: ProjectConfig, options: LoadOptions, ops: LoadOps = dockerOps): Promise<Result> {
  const started = Date.now();
  const service = options.service;
  const outFile = join(project.reportsDir, CHECKS.load.file);
  const mdFile = join(project.reportsDir, LOAD_SUMMARY_FILE);
  const logDir = join(project.reportsDir, 'load');
  rmSync(outFile, { force: true });
  rmSync(mdFile, { force: true });
  rmSync(logDir, { recursive: true, force: true });

  const notReady = (why: string, next: string[] = [`${CLI} doctor --service ${service}`]): Result => ({
    command: 'load',
    ok: false,
    exitCode: EXIT.notReady,
    summary: `${service}: nothing was loaded: ${why}`,
    data: { service, environment: options.env },
    next,
  });

  let svc: ServiceConfig;
  try {
    svc = loadService(service, options.env, project.root);
  } catch (error) {
    return notReady((error as Error).message);
  }
  const commit = treeState(project);
  // vgate starts a sealed environment of its own when the service declares one and the environment is disposable.
  // Anything else (a shared environment, a stack the person started) is load on something vgate does not own.
  const sealedPath = svc.environment !== undefined && svc.env.disposable;
  const refusal = sealedPath ? undefined : unsealedRefusal(svc, 'it is not an environment vgate starts and seals');
  if (refusal) throw new UsageError(refusal);

  const report: LoadReport = {
    schema: CHECKS.load.schema,
    kind: 'load',
    service,
    environment: sealedPath ? 'local' : options.env,
    sealed: sealedPath,
    startedAt: new Date(started).toISOString(),
    durationMs: 0,
    commit,
    verdict: 'not-applicable',
    reasons: [],
    findings: [],
    details: { scenarios: [], k6: K6_IMAGE, proxy: PROXY_IMAGE },
    vgate: VERSION,
  };
  const write = (): Result => {
    report.durationMs = Date.now() - started;
    mkdirSync(project.reportsDir, { recursive: true });
    writeSignedOrPlainJson(outFile, report);
    writeFileSync(mdFile, renderMarkdown(report));
    return toResult(report, relative(process.cwd(), outFile) || outFile);
  };

  let config: LoadConfig | undefined;
  try {
    config = readLoadConfig(svc.dir);
  } catch (error) {
    // A load.yaml that does not load is never "no scenarios": a person fixes it.
    const message = (error as Error).message;
    Object.assign(report, {
      verdict: 'inconclusive',
      reasons: [message],
      findings: [{ severity: 'approve', id: 'load.yaml', detail: message }],
    });
    return write();
  }
  if (config === undefined) {
    report.reasons = [`${service} declares no load scenarios (no ${LOAD_FILE})`];
    return write();
  }

  const wanted = options.scenarios;
  const declared = config.scenarios.map((s) => s.name);
  for (const name of wanted ?? [])
    if (!declared.includes(name))
      throw new UsageError(`${service} has no load scenario "${name}" (has: ${declared.join(', ')})`);
  const selected = config.scenarios.filter((s) => wanted === undefined || wanted.includes(s.name));
  const partial = selected.length < config.scenarios.length;

  const judgements = new Map<string, Judgement>();
  const runnable: Array<{ scenario: LoadScenario; scriptHost: string }> = [];
  for (const scenario of config.scenarios) {
    if (!selected.includes(scenario)) {
      judgements.set(scenario.name, notRun(scenario, 'not run: --scenario left it out, so this run does not cover it'));
      continue;
    }
    const checked = preflight(scenario, svc);
    if (checked.problem !== undefined) judgements.set(scenario.name, notRun(scenario, checked.problem));
    else runnable.push({ scenario, scriptHost: checked.scriptHost! });
  }

  if (runnable.length > 0) {
    const docker = await ops.dockerReady();
    if (docker)
      return notReady(docker, [
        'start Docker (Docker Desktop, OrbStack, Colima or the docker daemon), then run vgate load again',
      ]);

    for (const image of [K6_IMAGE, PROXY_IMAGE]) {
      const problem = await ops.pull(image);
      if (problem) return notReady(problem, ['check the network and the registry, then run vgate load again']);
    }

    let target: Target | undefined;
    const containers = new Set<string>();
    const allSecrets: string[] = [];
    let cleaning: Promise<void> | undefined;
    const cleanup = () =>
      (cleaning ??= (async () => {
        for (const name of containers) await ops.removeContainer(name).catch(() => undefined);
        await target?.stop().catch(() => undefined);
      })());
    let interrupted = false;
    const onSignal = (signal: NodeJS.Signals) => {
      if (interrupted) return;
      interrupted = true;
      process.stderr.write(`load: ${signal}: stopping k6 and removing the environment\n`);
      void cleanup().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    try {
      try {
        target = await ops.start(project, svc, options);
      } catch (error) {
        if (error instanceof NotReady) return notReady(error.message, []);
        return notReady(
          `the environment did not start: ${(error as Error).message.split('\n').slice(0, 6).join(' / ')}`,
        );
      }
      report.sealed = target.sealed;
      report.environment = target.sealed ? 'local' : target.environment;
      // The environment came up and turned out not to be sealed (the app runs as a host command): load on it is the
      // same decision as load on a shared one.
      const unsealed = target.sealed ? undefined : unsealedRefusal(svc, 'the app runs outside a sealed environment');
      if (unsealed) throw new UsageError(unsealed);
      mkdirSync(logDir, { recursive: true });

      for (const { scenario, scriptHost } of runnable) {
        let credentials = { token: '', header: '', value: '' };
        if (scenario.user !== undefined) {
          try {
            credentials = await ops.credential(target, scenario.user);
          } catch (error) {
            judgements.set(
              scenario.name,
              notRun(
                scenario,
                `no credential for user ${scenario.user}: ${redact((error as Error).message.split('\n')[0] ?? '')}`,
              ),
            );
            continue;
          }
        }
        const secrets = [credentials.token, credentials.value].filter((v) => v !== '');
        allSecrets.push(...secrets);
        const runDir = join(logDir, scenario.name);
        // Three directories with three audiences: k6 sees only `entry/` (and the service's scripts), the proxy sees its
        // own sources and writes only to `proxy-out/`.
        const entryDir = join(runDir, 'entry');
        const sourceDir = join(runDir, 'proxy-src');
        const outDir = join(runDir, 'proxy-out');
        for (const dir of [entryDir, sourceDir, outDir]) mkdirSync(dir, { recursive: true });
        for (const [file, text] of Object.entries(proxyFiles())) writeFileSync(join(sourceDir, file), text);
        const scriptName = basename(scriptHost);
        const single = dirname(scenario.script) === '.';
        writeFileSync(
          join(entryDir, ENTRY_FILE),
          entryScript({
            scriptPath: `${SCRIPTS_DIR}/${scriptName}`,
            rate: scenario.rate,
            durationS: scenario.durationS,
          }),
        );
        const base = `vgate-load-${target.generatorNetwork.slice('vgate-load-'.length)}-${scenario.name}`;
        const name = base;
        const proxy: ProxyContainer = {
          name: `${base}-proxy`,
          sourceDir,
          outDir,
          upstream: target.upstream,
          ...(target.upstreamNetwork ? { upstreamNetwork: target.upstreamNetwork } : {}),
          addHost: target.addHost,
          windowMs: scenario.durationS * 1000,
          ...(scenario.expectStatus ? { expectStatus: scenario.expectStatus } : {}),
          labels: sweepLabels(project.reportsDir, svc.name),
          user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
        };
        if (options.live)
          process.stderr.write(
            `load ${scenario.name}: ${scenario.rate}/s for ${scenario.durationS}s (after a ${WARMUP_S}s warm-up) against ${target.upstream}\n`,
          );
        containers.add(proxy.name);
        const proxyProblem = await ops.proxyStart(proxy, target.generatorNetwork);
        if (proxyProblem !== undefined) {
          await ops.proxyStop(proxy).catch(() => undefined);
          containers.delete(proxy.name);
          judgements.set(
            scenario.name,
            notRun(scenario, `the measuring proxy did not start: ${redact(proxyProblem, secrets)}`),
          );
          continue;
        }
        containers.add(name);
        // Anonymous scenarios get no credential variables at all: an empty header name or value would reach the script
        // as a header with nothing in it. A script reads `__ENV.AUTH_HEADER ? {...} : {}`.
        const container: K6Container = {
          name,
          scriptHost: single ? scriptHost : dirname(scriptHost),
          scriptTarget: single ? `${SCRIPTS_DIR}/${scriptName}` : SCRIPTS_DIR,
          entryDir,
          network: target.generatorNetwork,
          plainEnv: { BASE_URL: PROXY_URL, ...(credentials.header !== '' ? { AUTH_HEADER: credentials.header } : {}) },
          secretEnv: [
            ...(credentials.token !== '' ? ['TOKEN'] : []),
            ...(credentials.value !== '' ? ['AUTH_VALUE'] : []),
          ],
          labels: sweepLabels(project.reportsDir, svc.name),
        };
        const ran = await ops.k6(
          container,
          {
            ...(credentials.token !== '' ? { TOKEN: credentials.token } : {}),
            ...(credentials.value !== '' ? { AUTH_VALUE: credentials.value } : {}),
          },
          options.timeoutMs ?? (WARMUP_S + scenario.durationS + 90) * 1000,
        );
        await ops.removeContainer(name).catch(() => undefined);
        containers.delete(name);
        await ops.proxyStop(proxy).catch(() => undefined);
        containers.delete(proxy.name);
        const logText = redact(
          `${ran.stderr}\n[k6 exited ${ran.code === null ? 'abnormally' : ran.code}${ran.timedOut ? ' (stopped after its time limit)' : ''}]\n`,
          secrets,
        );
        writeFileSync(join(logDir, `${scenario.name}.k6.log`), logText);
        const summary = extractSummary(ran.stdout);
        if (summary !== undefined)
          writeFileSync(
            join(logDir, `${scenario.name}.summary.json`),
            redact(`${JSON.stringify(summary, null, 2)}\n`, secrets),
          );
        const measurement: Measurement = { ...readProxy(outDir), k6: ran };
        if (measurement.proxy !== undefined)
          writeFileSync(join(logDir, `${scenario.name}.proxy.json`), `${JSON.stringify(measurement.proxy, null, 2)}\n`);
        const judged = judgeScenario(scenario, measurement, secrets);
        judgements.set(scenario.name, judged);
        if (options.live)
          process.stderr.write(
            `load ${scenario.name}: ${judged.row.state}${judged.row.why ? `: ${judged.row.why}` : ''} (p95 ${cell(judged.row.p95Ms, ' ms')}, ${cell(judged.row.achievedRate, '/s')})\n`,
          );
      }
      const logs = redact(await target.appLogs().catch(() => ''), allSecrets);
      if (logs !== '') writeFileSync(join(logDir, 'app.log'), logs);
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await cleanup();
    }
  }

  const ordered = config.scenarios.map((s) => judgements.get(s.name)!);
  const judged = judgeScenarios(ordered);
  // A partial run is never a pass: the scenarios it left out are inconclusive rows, each with its own finding.
  Object.assign(report, {
    verdict: judged.verdict,
    reasons: judged.reasons,
    findings: judged.findings,
    details: {
      scenarios: ordered.map((j) => j.row),
      k6: K6_IMAGE,
      proxy: PROXY_IMAGE,
      ...(partial ? { partial: true } : {}),
    },
  });
  return write();
}

/** The command's result: the headline as the summary, exit 0 for pass and not-applicable, 1 for the rest. */
export function toResult(report: LoadReport, file: string): Result {
  const ok = report.verdict === 'pass' || report.verdict === 'not-applicable';
  const rows: ScenarioResult[] = report.details.scenarios;
  const first = report.reasons[0] ? `: ${report.reasons[0]}` : '';
  return {
    command: 'load',
    ok,
    exitCode: ok ? EXIT.ok : EXIT.failed,
    summary: `LOAD ${report.verdict.toUpperCase()} ${report.service}${first}`,
    data: report,
    next: ok
      ? []
      : [
          `read ${file} and ${relative(process.cwd(), join(dirname(file), 'load')) || 'reports/load'}/ for each scenario`,
          `${CLI} load --service ${report.service}`,
        ],
    text: [
      ...rows.map(
        (r) =>
          `${r.state.toUpperCase().padEnd(12)} ${r.name}: ${r.rate}/s for ${r.durationS}s, achieved ${cell(r.achievedRate, '/s')}, p95 ${cell(r.p95Ms, ' ms')}, p99 ${cell(r.p99Ms, ' ms')}, errors ${cell(r.errorRate === null ? null : Math.round(r.errorRate * 10000) / 100, ' %')}${r.why ? `  (${r.why})` : ''}`,
      ),
      `Report: ${file}`,
    ],
  };
}
