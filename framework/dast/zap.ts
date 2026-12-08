/**
 * OWASP ZAP as `vgate dast` runs it: the pinned official image as one container on the sealed environment's network.
 * Only pure functions here (the command line it is started with, the files mounted into it), so the isolation can be
 * tested without Docker; cli/dast.ts starts it.
 *
 * Nothing but the app is reachable from that container: the network is Docker's `internal` one (no gateway), its
 * resolver is the environment's own (a name outside the environment is refused and logged), and ZAP itself is told not
 * to look for updates, news or add-ons (ISOLATION).
 */

/** The ZAP release. A tag at least two weeks old when pinned (2.17.0: 2026-11-03), built for amd64 and arm64. */
export const ZAP_VERSION = '2.17.0';
/** The official image (Apache-2.0), by tag and by the digest of its multi-arch index: the tag cannot move under us. */
export const ZAP_IMAGE = `zaproxy/zap-stable:${ZAP_VERSION}@sha256:9624669db72f54d86c4b46a7064518bd9bf79d8c61a4c31befa9923489f328af`;
/** ZAP's heap and the container's limit: the Docker VM is shared with the environment being scanned. */
export const ZAP_HEAP = '-Xmx1g';
export const ZAP_MEMORY = '1536m';

/**
 * What ZAP is told through `-z`. Each line is a ZAP option that keeps it from making a request of its own:
 * `-silent` (no unsolicited request, no check for updates) and the five update switches of ZAP's own options
 * (`start.*`: new release, add-on updates, scanner rules). They are belts: the network has no route out in any case.
 */
export const ISOLATION: readonly string[] = [
  '-silent',
  '-config',
  'start.checkForUpdates=false',
  '-config',
  'start.checkAddonUpdates=false',
  '-config',
  'start.installAddonUpdates=false',
  '-config',
  'start.installScannerRules=false',
  '-config',
  'start.downloadNewRelease=false',
  // The heap: zap.sh would take a quarter of the machine's memory, which is the Docker VM's, shared with the app.
  ZAP_HEAP,
];

/** Where the files vgate mounts into the container live. */
export const ZAP_PATHS = {
  out: '/zap/wrk',
  spec: '/zap/spec/openapi.json',
  hook: '/zap/hook/hook.py',
  auth: '/zap/auth/auth.json',
} as const;

export type ScanKind = 'api' | 'baseline';

export interface ZapScanPlan {
  kind: ScanKind;
  /** The container's name. */
  name: string;
  /** The sealed network of the environment (`<compose project>_sealed`). */
  network: string;
  /** The environment's resolver. */
  dns: string;
  /** The app inside the environment, e.g. `http://10.64.3.4:8092`. */
  target: string;
  /** Host paths mounted into the container. */
  host: { out: string; hook: string; spec?: string; auth?: string };
  labels: Record<string, string>;
  /** Minutes the spider may crawl (baseline only). */
  spiderMinutes?: number;
  image?: string;
}

/** The arguments of the scan script (`zap-api-scan.py` or `zap-baseline.py`) inside the container. */
export function zapScriptArgs(plan: Pick<ZapScanPlan, 'kind' | 'target' | 'spiderMinutes'>): string[] {
  const common = [
    '-J',
    'zap.json',
    '-r',
    'zap.html',
    '-w',
    'zap.md',
    // Warnings are results, not failures of the script: the verdict is vgate's, from the alerts.
    '-I',
    '--hook',
    ZAP_PATHS.hook,
    '-z',
    ISOLATION.join(' '),
  ];
  if (plan.kind === 'api') return ['zap-api-scan.py', '-t', ZAP_PATHS.spec, '-f', 'openapi', ...common];
  return ['zap-baseline.py', '-t', `${plan.target}/`, '-m', String(plan.spiderMinutes ?? 1), ...common];
}

/**
 * One bind mount as `--mount` writes it. Unlike `-v host:container:mode`, a path with a colon in it cannot be taken
 * for the separator, and a missing host path is an error instead of a directory Docker creates as root.
 */
export function mountArg(source: string, target: string, readonly: boolean): string {
  if (/["\r\n]/.test(source)) throw new Error(`the path ${JSON.stringify(source)} cannot be mounted`);
  const field = source.includes(',') ? `"source=${source}"` : `source=${source}`;
  return `type=bind,${field},target=${target}${readonly ? ',readonly' : ''}`;
}

/** The whole `docker run` command line (without the leading `docker`). */
export function zapDockerArgs(plan: ZapScanPlan): string[] {
  const mounts = [mountArg(plan.host.out, ZAP_PATHS.out, false), mountArg(plan.host.hook, ZAP_PATHS.hook, true)];
  if (plan.host.spec) mounts.push(mountArg(plan.host.spec, ZAP_PATHS.spec, true));
  if (plan.host.auth) mounts.push(mountArg(plan.host.auth, ZAP_PATHS.auth, true));
  return [
    'run',
    '--rm',
    '--name',
    plan.name,
    ...Object.entries(plan.labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
    '--network',
    plan.network,
    '--dns',
    plan.dns,
    '--dns-search',
    '.',
    '--memory',
    ZAP_MEMORY,
    '--memory-swap',
    ZAP_MEMORY,
    '--pids-limit',
    '1024',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    ...mounts.flatMap((mount) => ['--mount', mount]),
    plan.image ?? ZAP_IMAGE,
    ...zapScriptArgs(plan),
  ];
}

/**
 * The hook ZAP's scan scripts load (`--hook`). It does two things the scripts cannot: it sets the identity's headers
 * through ZAP's replacer, read from a mounted file so no credential is ever on a command line or in an option string,
 * and it writes what ZAP did (requests, URLs) next to its report, so a scan that sent nothing cannot read as clean.
 * The credential is never written out by it.
 */
export const HOOK_PY = `import json
import os

AUTH = ${JSON.stringify(ZAP_PATHS.auth)}
STATS = ${JSON.stringify(ZAP_PATHS.out + '/stats.json')}


def zap_started(zap, target):
    if not os.path.exists(AUTH):
        return
    with open(AUTH) as handle:
        headers = json.load(handle).get('headers', {})
    for index, (name, value) in enumerate(headers.items()):
        zap.replacer.add_rule(
            description='vgate-identity-%d' % index,
            enabled='true',
            matchtype='REQ_HEADER',
            matchregex='false',
            matchstring=name,
            replacement=value,
            initiators='',
        )


def status_counts(zap):
    counts = {}
    start = 0
    page = 500
    while start < 50000:
        messages = zap.core.messages(start=str(start), count=str(page))
        if not messages:
            break
        for message in messages:
            header = message.get('responseHeader', '') if isinstance(message, dict) else ''
            first = header.split(' ', 2)
            code = first[1] if len(first) > 1 and first[1].isdigit() and len(first[1]) == 3 else 'none'
            counts[code] = counts.get(code, 0) + 1
        if len(messages) < page:
            break
        start += page
    return counts


def zap_pre_shutdown(zap):
    stats = {}
    try:
        stats['requests'] = int(zap.core.number_of_messages())
    except Exception as error:
        stats['requestsError'] = str(error)
    try:
        stats['urls'] = len(zap.core.urls())
    except Exception as error:
        stats['urlsError'] = str(error)
    try:
        stats['statuses'] = status_counts(zap)
    except Exception as error:
        stats['statusesError'] = str(error)
    with open(STATS, 'w') as handle:
        json.dump(stats, handle)
`;

/** What the hook wrote; undefined when it did not run or wrote something else (the scan then proves nothing). */
export function parseStats(
  text: string | undefined,
): { requests: number; urls: number; statuses: Record<string, number> | undefined } | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as { requests?: unknown; urls?: unknown; statuses?: unknown };
    if (typeof value.requests !== 'number' || !Number.isInteger(value.requests) || value.requests < 0) return undefined;
    const urls = typeof value.urls === 'number' && Number.isInteger(value.urls) && value.urls >= 0 ? value.urls : 0;
    let statuses: Record<string, number> | undefined;
    if (typeof value.statuses === 'object' && value.statuses !== null && !Array.isArray(value.statuses)) {
      const counts: Record<string, number> = {};
      for (const [code, n] of Object.entries(value.statuses)) {
        if (!/^(\d{3}|none)$/.test(code) || typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
          counts[code] = Number.NaN;
          break;
        }
        counts[code] = n;
      }
      if (!Object.values(counts).some(Number.isNaN)) statuses = counts;
    }
    return { requests: value.requests, urls, statuses };
  } catch {
    return undefined;
  }
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** The headers of an identity, checked: a name that is not a header name or a value with a line break is refused. */
export function authFile(headers: Record<string, string>): string {
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME.test(name)) throw new Error(`"${name}" is not a header name`);
    if (/[\r\n\0]/.test(value)) throw new Error(`the value of ${name} holds a line break`);
  }
  return JSON.stringify({ headers });
}
