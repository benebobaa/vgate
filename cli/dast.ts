/**
 * `vgate dast --service <s>`: does the running service give an attacker anything ZAP can find? (docs/dast.md)
 *
 * Starts the service's SEALED environment (the app as a container, its dependencies, no route out), runs OWASP ZAP
 * from a pinned image as one more container on that network, and judges the alerts: the API scan from the service's
 * vendored OpenAPI contract (anonymous, and as each user of dast.yaml), and for a service with a `ui:` block the
 * baseline scan (spider and passive rules) of its pages. Active scanning happens only here, in an environment that
 * is disposable and sealed: any other environment is refused, with no override.
 *
 * Writes <reports>/dast.json (`vgate.dast/1`, packages/schema/checks.ts CheckReport kind `dast`, bound to the commit
 * like a gate verdict, signed when a key is configured), dast.md, and ZAP's own reports under <reports>/dast/.
 * Exit 0 pass or not-applicable, 1 otherwise, 3 not ready (Docker, the image, the environment).
 */
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Auth } from '../framework/auth/auth.ts';
import { loadService, type ServiceConfig } from '../framework/config.ts';
import {
  ANONYMOUS,
  judge,
  maskEvidence,
  parseZapReport,
  statusShares,
  type AlertRow,
  type ScanOutcome,
  type ScanRecord,
} from '../framework/dast/alerts.ts';
import { DAST_FILE, parseDast, type DastConfig } from '../framework/dast/config.ts';
import { rewriteServers, SpecRefused } from '../framework/dast/spec.ts';
import {
  authFile,
  HOOK_PY,
  parseStats,
  ZAP_IMAGE,
  ZAP_VERSION,
  zapDockerArgs,
  type ScanKind,
} from '../framework/dast/zap.ts';
import { envOutbound, readState, runLabels } from '../framework/env/lifecycle.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { withoutJudgeSecrets } from '../packages/verification/secrets.ts';
import { CHECKS, checkHeadline, checkVerdict, type CheckReport } from '../packages/schema/checks.ts';
import { writeSignedOrPlainJson } from '../packages/verification/signing.ts';
import { treeState } from './commit.ts';
import { CLI, EXIT, tail, UsageError, type Result } from './output.ts';
import type { Runtime } from './runtime.ts';
import { startStack, type Stack } from './scratch.ts';
import { VERSION } from './version.ts';

export const DAST_DIR = 'dast';
const MINUTE = 60_000;
/** A scan that has less time than this left is not started: ZAP needs about this long to come up at all. */
export const MIN_SCAN_MS = 8_000;

export interface DastOptions {
  service: string;
  env: string;
  live: boolean;
  /** Prefix of the containers this run starts (default `vgate-dast`); tests use their own to find them again. */
  namePrefix?: string;
  /** Overrides the pinned ZAP image: tests only. */
  zapImage?: string;
  /**
   * Test seams: a stand-in for starting the environment, a time limit that can only be shorter than maxMinutes, the
   * least time a scan needs to be worth starting, and where the headers of a user come from.
   */
  seams?: {
    startStack?: typeof startStack;
    maxMs?: number;
    minScanMs?: number;
    headersFor?: (svc: ServiceConfig, user: string) => Promise<Record<string, string>>;
  };
}

export interface DastDetails {
  zap: string;
  scans: ScanRecord[];
  alerts: AlertRow[];
}

export type DastReport = CheckReport<DastDetails>;

// ---------------------------------------------------------------------------------------------------------------
// Pure parts
// ---------------------------------------------------------------------------------------------------------------

export interface Applicability {
  api: boolean;
  baseline: boolean;
}

/** Which scans a service gets: the API scan needs its contract, the baseline scan a `ui:` block. */
export function applicability(svc: Pick<ServiceConfig, 'ui' | 'mobile'>, specExists: boolean): Applicability {
  return { api: specExists && svc.mobile === undefined, baseline: svc.ui !== undefined };
}

/** Why a service cannot be scanned with the contract it names, or undefined. */
export function refusal(
  svc: Pick<ServiceConfig, 'environment' | 'env'>,
  service: string,
  envName: string,
): string | undefined {
  if (!svc.env.disposable)
    return (
      `vgate dast runs active attacks (it sends hostile requests and creates data): environment ${envName} of ` +
      `${service} is not disposable, and no option changes that`
    );
  if (!svc.environment)
    return (
      `${service} declares no environment: block (docs/environments.md), so there is no sealed environment to ` +
      `scan. A service started by its stack.sh is never attacked`
    );
  if (svc.environment.sealed === false) return `${service}'s environment is not sealed (environment.sealed: false)`;
  return undefined;
}

/** The users a scan runs as (besides anonymous): dast.yaml's, or the first seeded user that has a credential. */
export function scanUsers(config: DastConfig, svc: Pick<ServiceConfig, 'env'>): string[] {
  const seeded = svc.env.users;
  const credential = (name: string) => seeded[name]?.token !== undefined || seeded[name]?.password !== undefined;
  if (config.users) {
    for (const user of config.users) {
      if (user.toLowerCase() === ANONYMOUS)
        throw new UsageError(`dast.yaml names user "${user}": that name is the scan with no identity, pick another`);
      if (seeded[user] === undefined)
        throw new UsageError(`dast.yaml names user "${user}", which environments.${svc.env.name}.users does not have`);
      if (!credential(user))
        throw new UsageError(`dast.yaml names user "${user}", which has no token or password to scan as`);
    }
    return config.users;
  }
  const first = Object.keys(seeded).find(credential);
  if (first?.toLowerCase() === ANONYMOUS)
    throw new UsageError(
      `the first seeded user is named "${first}", which is the name of the scan with no identity: name the users to scan in dast.yaml`,
    );
  return first === undefined ? [] : [first];
}

/** A name safe in a path and a container name. */
export const slug = (text: string) => text.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'x';

/**
 * Where the baseline scan starts: the app inside the environment, under the path of `ui.baseUrl` (a UI served below
 * `/app` is scanned from `/app/`). A `ui.baseUrl` on another host than the environment's is refused, never followed.
 */
export function baselineTarget(
  svc: Pick<ServiceConfig, 'ui' | 'env'>,
  target: string,
): { url: string } | { refused: string } {
  const uiBase = svc.ui?.baseUrl;
  if (uiBase === undefined) return { url: `${target}/` };
  let ui: URL;
  let env: URL;
  try {
    ui = new URL(uiBase);
    env = new URL(svc.env.baseUrl);
  } catch {
    return { refused: `ui.baseUrl ${uiBase} is not a URL the baseline scan can follow` };
  }
  if (ui.origin !== env.origin)
    return {
      refused: `ui.baseUrl (${ui.origin}) is not the app's own address (${env.origin}): the baseline scan only goes to the app inside the sealed environment`,
    };
  return { url: `${target}${ui.pathname.replace(/\/+$/, '')}/` };
}

export function renderMarkdown(report: DastReport): string {
  const lines = [`# ${checkHeadline(report)}`, ''];
  lines.push(
    `ZAP ${report.details.zap || ZAP_VERSION}, environment \`${report.environment}\` (${report.sealed ? 'sealed' : 'shared'}), ` +
      `${(report.durationMs / 1000).toFixed(0)} s.`,
    '',
  );
  if (report.details.scans.length > 0) {
    lines.push(
      '## Scans',
      '',
      '| Scan | As | URLs | Requests | 401/403 | 404 | Seconds |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
    );
    const share = (value: number | undefined) => (value === undefined ? '?' : `${Math.round(value * 100)} %`);
    for (const s of report.details.scans)
      lines.push(
        `| ${s.kind} | ${s.as} | ${s.urls} | ${s.requests} | ${share(s.rejectedShare)} | ${share(s.notFoundShare)} | ${s.durationS} |`,
      );
    lines.push('');
  }
  const flagged = report.findings.filter((f) => f.severity !== 'note');
  if (report.reasons.length > 0) lines.push('## Why', '', ...report.reasons.map((r) => `- ${r}`), '');
  if (flagged.length > 0)
    lines.push('## Findings', '', ...flagged.map((f) => `- **${f.severity}** \`${f.id}\`: ${f.detail}`), '');
  const notes = report.findings.filter((f) => f.severity === 'note');
  if (notes.length > 0) lines.push('## Notes', '', ...notes.map((f) => `- \`${f.id}\`: ${f.detail}`), '');
  if (report.details.alerts.length > 0) {
    lines.push(
      '## Alerts',
      '',
      '| Plugin | Alert | Risk | Method | Path | Param | Accepted |',
      '| --- | --- | --- | --- | --- | --- | --- |',
    );
    const cell = (text: string) => text.replace(/\|/g, '\\|');
    for (const a of report.details.alerts)
      lines.push(
        `| ${a.pluginId} | ${cell(a.name)} | ${a.risk} (${a.confidence}) | ${a.method} | ${cell(a.path)} | ${cell(a.param)} | ${a.accepted ? `until ${a.acceptedUntil}` : a.acceptedUntil ? `expired ${a.acceptedUntil}` : 'no'} |`,
      );
    lines.push('');
  }
  lines.push("ZAP's own reports, for a person: `reports/dast/`.", '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// Docker
// ---------------------------------------------------------------------------------------------------------------

interface Ran {
  code: number | null;
  out: string;
}

function docker(
  args: string[],
  options: { timeoutMs?: number; onTimeout?: () => void } = {},
): Promise<Ran & { timedOut: boolean }> {
  return new Promise((done) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], env: withoutJudgeSecrets(process.env) });
    let out = '';
    let timedOut = false;
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            options.onTimeout?.();
            child.kill('SIGKILL');
          }, options.timeoutMs);
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      done({ code: null, out: `${out}${error.message}`, timedOut });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      done({ code, out, timedOut });
    });
  });
}

const dockerQuiet = (args: string[]) => docker(args, { timeoutMs: 60_000, onTimeout: () => undefined });

/** Removes every ZAP container this project started for the service (an interrupted run's); returns their names. */
export async function sweepZap(project: ProjectConfig, service: string): Promise<string[]> {
  const labels = runLabels(project.reportsDir, service);
  const filters = Object.entries({ ...labels, 'dev.vgate.dast': 'zap' }).flatMap(([k, v]) => [
    '--filter',
    `label=${k}=${v}`,
  ]);
  const listed = await dockerQuiet(['ps', '-a', '--format', '{{.Names}}', ...filters]);
  const names = listed.out
    .split('\n')
    .map((n) => n.trim())
    .filter(Boolean);
  if (names.length > 0) await dockerQuiet(['rm', '-f', ...names]);
  return names;
}

// ---------------------------------------------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------------------------------------------

function notReady(service: string, why: string, next: string[] = [`${CLI} doctor --service ${service}`]): Result {
  return { command: 'dast', ok: false, exitCode: EXIT.notReady, summary: `Cannot scan ${service}: ${why}`, next };
}

function readIf(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * What a container left in its output directory that is not a plain file (a link to somewhere on this machine, a
 * directory, a device) is removed before anything is read or written there: a link would make `readFileSync` or
 * `writeFileSync` act on a file outside the directory. Returns the names it removed.
 */
export function dropNonFiles(dir: string): string[] {
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      if (lstatSync(file).isFile()) continue;
    } catch {
      /* gone already */
    }
    rmSync(file, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/**
 * Takes a credential, or anything that looks like one, out of every file of ZAP's output directory. A file is cleaned
 * through a temporary file and a rename, never rewritten in place: on Linux the container's user owns the file and
 * the host user cannot open it for writing, but can replace it in the directory. A file that cannot be read or cleaned
 * is deleted, and its name returned (a person must not be handed a file that may still hold the credential). The
 * directory is closed to other users afterwards.
 */
export function scrubDir(dir: string, secrets: readonly string[]): string[] {
  const lost: string[] = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      if (!lstatSync(file).isFile()) throw new Error('not a plain file');
      const text = readFileSync(file, 'utf8');
      const clean = text.length > 0 ? maskEvidence(text, secrets, Number.POSITIVE_INFINITY, false) : text;
      if (clean !== text) {
        const temp = join(dir, `.${name}.${process.pid}.scrub`);
        try {
          writeFileSync(temp, clean, { mode: 0o644 });
          renameSync(temp, file);
        } finally {
          rmSync(temp, { force: true });
        }
      }
    } catch {
      try {
        rmSync(file, { recursive: true, force: true });
        lost.push(name);
      } catch {
        lost.push(`${name} (could not be removed)`);
      }
    }
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* not ours to close */
  }
  return lost;
}

export async function dast(project: ProjectConfig, runtime: Runtime, options: DastOptions): Promise<Result> {
  const started = Date.now();
  const service = options.service;
  const reportsDir = project.reportsDir;
  const outFile = join(reportsDir, CHECKS.dast.file);
  const mdFile = join(reportsDir, CHECKS.dast.summary);
  const zapDir = join(reportsDir, DAST_DIR);
  // An earlier report must not outlive a run that stops before judging: decide would read it as this run's.
  rmSync(outFile, { force: true });
  rmSync(mdFile, { force: true });
  rmSync(zapDir, { recursive: true, force: true });

  let svc: ServiceConfig;
  try {
    svc = loadService(service, options.env, project.root);
  } catch (error) {
    return notReady(service, (error as Error).message);
  }
  let config: DastConfig;
  const dastPath = join(svc.dir, DAST_FILE);
  try {
    config = existsSync(dastPath)
      ? parseDast(readFileSync(dastPath, 'utf8'), `${service}/${DAST_FILE}`)
      : parseDast('');
  } catch (error) {
    return notReady(service, (error as Error).message, [`fix ${relative(process.cwd(), dastPath) || dastPath}`]);
  }

  const report: DastReport = {
    schema: CHECKS.dast.schema,
    kind: 'dast',
    service,
    environment: options.env,
    sealed: true,
    startedAt: new Date(started).toISOString(),
    durationMs: 0,
    commit: treeState(project),
    verdict: 'not-applicable',
    reasons: [],
    findings: [],
    details: { zap: ZAP_VERSION, scans: [], alerts: [] },
    vgate: VERSION,
  };
  const write = (): Result => {
    report.durationMs = Date.now() - started;
    writeSignedOrPlainJson(outFile, report);
    writeFileSync(mdFile, renderMarkdown(report));
    const verdict = checkVerdict(report);
    const ok = verdict === 'pass' || verdict === 'not-applicable';
    return {
      command: 'dast',
      ok,
      exitCode: ok ? EXIT.ok : EXIT.failed,
      summary: checkHeadline(report),
      data: report,
      next: ok ? [] : [`read ${relative(process.cwd(), mdFile) || mdFile}`, `${CLI} dast --service ${service}`],
    };
  };

  const specExists = existsSync(svc.specPath);
  const plan = applicability(svc, specExists);
  const refused = refusal(svc, service, options.env);
  if (!plan.api && !plan.baseline) {
    // Nothing to scan. The report says it ran in a sealed environment only when this service has one: a service that
    // would be refused anyway leaves no evidence decide could count.
    report.sealed = refused === undefined;
    report.reasons = [
      `not-applicable: ${service} has no OpenAPI contract and no ui: block, so there is nothing for ZAP to scan`,
    ];
    return write();
  }

  // Nothing is sent before this: a service that is scanned must be disposable and sealed, with no way round it.
  if (refused) throw new UsageError(refused);
  const users = scanUsers(config, svc);

  const probe = await docker(['info', '--format', '{{.ServerVersion}}'], {
    timeoutMs: 20_000,
    onTimeout: () => undefined,
  });
  if (probe.code !== 0)
    return notReady(service, `Docker is not running or not installed: ${tail(probe.out, 1).join(' ')}`, [
      'start Docker (Docker Desktop, OrbStack, Colima or the docker daemon), then run vgate dast again',
    ]);
  const image = options.zapImage ?? ZAP_IMAGE;
  if ((await docker(['image', 'inspect', image], { timeoutMs: 20_000, onTimeout: () => undefined })).code !== 0) {
    if (options.live) process.stderr.write(`dast: pulling ${image}\n`);
    const pulled = await docker(['pull', image], { timeoutMs: 15 * MINUTE, onTimeout: () => undefined });
    if (pulled.code !== 0) return notReady(service, `could not pull ${image}: ${tail(pulled.out, 2).join(' ')}`, []);
  }

  const swept = await sweepZap(project, service);
  if (swept.length > 0 && options.live)
    process.stderr.write(`dast: removed what an interrupted run left: ${swept.join(', ')}\n`);

  const progress = (line: string) => options.live && process.stderr.write(`${line}\n`);
  const prefix = slug(options.namePrefix ?? 'vgate-dast');
  const tmp = mkdtempSync(join(tmpdir(), 'vgate-dast-'));
  chmodSync(tmp, 0o700);
  const running = new Set<string>();
  // The environment this run is starting or has started. It is torn down through the handle `startStack` returned and
  // never otherwise: a run that did not start it (or whose start failed) must not take down an environment of someone else.
  let starting: Promise<Stack> | undefined;
  let cleaning: Promise<void> | undefined;
  const cleanup = () =>
    (cleaning ??= (async () => {
      if (running.size > 0) await dockerQuiet(['rm', '-f', ...running]);
      running.clear();
      rmSync(tmp, { recursive: true, force: true });
      const stack = await starting?.catch(() => undefined);
      await stack?.stop().catch(() => undefined);
    })());
  let interrupted: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    if (interrupted) return;
    interrupted = signal;
    process.stderr.write(`dast: ${signal}: removing ZAP and the sealed environment\n`);
    void cleanup().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
  };
  // Each handler knows its own signal: Node passes the name, but a handler must not depend on it.
  const onInt = () => onSignal('SIGINT');
  const onTerm = () => onSignal('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  const stopped = () =>
    interrupted === undefined ? undefined : notReady(service, `interrupted by ${interrupted}`, []);

  try {
    progress(`dast: starting the sealed environment of ${service}`);
    try {
      starting = (options.seams?.startStack ?? startStack)(project, runtime, service, options.env, false);
      await starting;
    } catch (error) {
      return notReady(service, `its environment did not start: ${tail((error as Error).message, 4).join(' | ')}`);
    }
    if (interrupted) return stopped() as Result;
    const state = readState(reportsDir, service);
    if (!state || !state.sealed || !state.appInside)
      throw new UsageError(
        `${service}'s environment is not sealed with the app in a container, so it is not scanned: nothing can be attacked ` +
          'outside a disposable, sealed environment',
      );
    const live = loadService(service, options.env, project.root);
    const decl = live.environment;
    if (!decl) return notReady(service, 'its environment declaration vanished while it started');

    const addressOf = (name: string) => Object.entries(state.addresses).find(([, who]) => who === name)?.[0];
    const appIp = addressOf('app');
    const dnsIp = addressOf('dns');
    if (!appIp || !dnsIp)
      return notReady(service, 'the sealed environment did not report the addresses of its app and resolver');
    const target = `http://${appIp}:${decl.app.port}`;
    const network = `${state.project}_sealed`;

    // The identities: anonymous, then each user. A user's headers are fetched again right before each of its scans
    // (a token lives minutes; a scan that waits behind others would carry one that has since expired).
    const problems: Array<{ id: string; detail: string }> = [];
    const headersFor =
      options.seams?.headersFor ?? ((service: ServiceConfig, user: string) => new Auth(service.env).forUser(user)());
    const secrets: string[] = [];

    let specFile: string | undefined;
    if (plan.api) {
      try {
        specFile = join(tmp, 'openapi.json');
        writeFileSync(specFile, rewriteServers(readFileSync(svc.specPath, 'utf8'), target));
      } catch (error) {
        if (!(error instanceof SpecRefused)) throw error;
        specFile = undefined;
        plan.api = false;
        problems.push({ id: 'scan:api', detail: `no API scan: ${error.message}` });
      }
    }
    const hookFile = join(tmp, 'hook.py');
    writeFileSync(hookFile, HOOK_PY);
    chmodSync(hookFile, 0o644);

    let baselineUrl: string | undefined;
    if (plan.baseline) {
      const where = baselineTarget(live, target);
      if ('refused' in where) {
        plan.baseline = false;
        problems.push({ id: 'scan:baseline', detail: `no baseline scan: ${where.refused}` });
      } else baselineUrl = where.url;
    }

    // The time limit counts the scans only: the image pull and the environment's start have their own limits.
    const scanStart = Date.now();
    const deadline = scanStart + Math.min(config.maxMinutes * MINUTE, options.seams?.maxMs ?? Infinity);
    const minScan = options.seams?.minScanMs ?? MIN_SCAN_MS;
    const outcomes: ScanOutcome[] = [];
    const records: ScanRecord[] = [];
    const identities = [ANONYMOUS, ...users];
    const scans: Array<{ kind: ScanKind; as: string }> = identities.flatMap((as) => [
      ...(plan.api ? [{ kind: 'api' as const, as }] : []),
      ...(plan.baseline ? [{ kind: 'baseline' as const, as }] : []),
    ]);
    const ids = new Set<string>();

    for (const scan of scans) {
      if (interrupted) return stopped() as Result;
      // One directory per scan: a name that slug() made the same as an earlier one gets a number.
      let id = `${scan.kind}-${slug(scan.as)}`;
      for (let n = 2; ids.has(id); n += 1) id = `${scan.kind}-${slug(scan.as)}-${n}`;
      ids.add(id);

      let headers: Record<string, string> = {};
      if (scan.as !== ANONYMOUS) {
        try {
          headers = await headersFor(live, scan.as);
          authFile(headers);
        } catch (error) {
          problems.push({
            id: `scan:identity:${scan.as}:${scan.kind}`,
            detail: `could not scan as ${scan.as}: ${(error as Error).message.split('\n')[0]?.slice(0, 160)}`,
          });
          continue;
        }
        secrets.push(...Object.values(headers));
      }
      if (interrupted) return stopped() as Result;

      const remaining = deadline - Date.now();
      if (remaining < minScan) {
        outcomes.push({
          kind: scan.kind,
          as: scan.as,
          timedOut: true,
          notStarted: true,
          exitCode: null,
          requests: undefined,
          report: undefined,
        });
        records.push({ kind: scan.kind, as: scan.as, urls: 0, requests: 0, durationS: 0 });
        continue;
      }
      const out = join(zapDir, id);
      mkdirSync(zapDir, { recursive: true });
      rmSync(out, { recursive: true, force: true });
      mkdirSync(out);
      // The container's user is not ours: it must be able to write here until the scan is over.
      chmodSync(out, 0o777);
      let authPath: string | undefined;
      if (Object.keys(headers).length > 0) {
        authPath = join(tmp, `auth-${id}.json`);
        writeFileSync(authPath, authFile(headers));
        chmodSync(authPath, 0o644);
      }
      const name = `${prefix}-${slug(service)}-${id}-${Date.now().toString(36)}`;
      running.add(name);
      progress(`dast: ${scan.kind} scan of ${service} as ${scan.as}`);
      const began = Date.now();
      let ran: Ran & { timedOut: boolean };
      try {
        ran = await docker(
          zapDockerArgs({
            kind: scan.kind,
            name,
            network,
            dns: dnsIp,
            target: scan.kind === 'baseline' && baselineUrl ? baselineUrl.replace(/\/$/, '') : target,
            host: {
              out,
              hook: hookFile,
              ...(scan.kind === 'api' && specFile ? { spec: specFile } : {}),
              ...(authPath ? { auth: authPath } : {}),
            },
            labels: { ...runLabels(reportsDir, service), 'dev.vgate.dast': 'zap' },
            image,
          }),
          { timeoutMs: remaining, onTimeout: () => void dockerQuiet(['rm', '-f', name]) },
        );
      } finally {
        running.delete(name);
        await dockerQuiet(['rm', '-f', name]);
        // The credential file goes as soon as its scan is over, not when the run is.
        if (authPath) rmSync(authPath, { force: true });
      }
      const durationS = Math.round((Date.now() - began) / 1000);
      // Order matters: what the container left that is not a plain file goes first, then ours is written, then read.
      const dropped = dropNonFiles(out);
      writeFileSync(join(out, 'zap.log'), ran.out);
      const stats = parseStats(readIf(join(out, 'stats.json')));
      const parsed = parseZapReport(readIf(join(out, 'zap.json')) ?? '', secrets);
      const lost = [...dropped.map((n) => `${n} (not a plain file)`), ...scrubDir(out, secrets)];
      if (lost.length > 0)
        problems.push({
          id: `scan:output:${id}`,
          detail: `${scan.kind} scan as ${scan.as}: could not clean ${lost.join(', ')} of credentials, so it was deleted`,
        });
      outcomes.push({
        kind: scan.kind,
        as: scan.as,
        timedOut: ran.timedOut,
        exitCode: ran.code,
        requests: stats?.requests,
        statuses: stats?.statuses,
        report: parsed,
      });
      const shares = statusShares(stats?.statuses);
      records.push({
        kind: scan.kind,
        as: scan.as,
        urls: stats?.urls ?? 0,
        requests: stats?.requests ?? 0,
        durationS,
        ...(shares && shares.total > 0
          ? { rejectedShare: shares.rejectedShare, notFoundShare: shares.notFoundShare }
          : {}),
      });
      progress(
        `dast: ${scan.kind} as ${scan.as}: exit ${ran.code}${ran.timedOut ? ' (time limit)' : ''}, ${stats?.requests ?? '?'} requests, ${parsed?.alerts.length ?? 'no'} alerts, ${durationS}s`,
      );
    }
    if (interrupted) return stopped() as Result;

    // What ZAP tried to reach outside the environment: refused by the network, listed here (an IP no service owns).
    const known = new Set(Object.values(state.addresses));
    const outbound = (await envOutbound(reportsDir, service).catch(() => [])).filter((o) => !known.has(o.from));
    for (const attempt of outbound)
      report.findings.push({
        severity: 'note',
        id: `outbound:${attempt.host}`,
        detail: `the scanner asked for ${attempt.host}, which the sealed network refused`,
      });

    const judged = judge({
      scans: outcomes,
      accepted: config.accepted,
      today: new Date().toISOString().slice(0, 10),
      problems,
    });
    report.verdict = judged.verdict;
    report.reasons = judged.reasons;
    report.findings = [...judged.findings, ...report.findings];
    report.details = {
      zap: outcomes.find((o) => o.report?.version)?.report?.version || ZAP_VERSION,
      scans: records,
      alerts: judged.rows,
    };
    return write();
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    await cleanup();
  }
}
