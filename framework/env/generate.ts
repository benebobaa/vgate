/**
 * Plans one run's environment from its declaration: a compose project of its own, sealed from the outside world.
 * Pure (no Docker, no network), so the plan is self-tested; framework/env/lifecycle.ts carries it out.
 *
 *   network sealed (internal: no route to the internet, the host or other runs)
 *     app ──────────────► dependencies (by name)        every container resolves names through `dns`
 *     app ──► edge:3xxxx ──► a dependency with faults    (the tests slow or cut it through the edge's API)
 *     dns: answers nothing outside the environment and logs every name asked (the outbound watch)
 *   network edge (an ordinary bridge)
 *     edge: Toxiproxy, the only container with published ports, on 127.0.0.1 and ports chosen per run
 *   tests on the host ──► 127.0.0.1:<port> ──► edge ──► app or dependency
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DependencyKind, Endpoint, KindContext } from './catalog/index.ts';
import { kindOf } from './catalog/index.ts';
import type { AppDecl, DependencyDecl, EnvironmentDecl } from './declare.ts';
import { migrateConfigs, migrateService, type MigrateConfig } from './migrate.ts';
import { resolvePlaceholders, type Values } from './placeholders.ts';

export const EDGE_IMAGE = 'ghcr.io/shopify/toxiproxy:2.12.0';
export const DNS_IMAGE = 'coredns/coredns:1.12.1';
const EDGE_API = 8474;
const LOOPBACK = '127.0.0.1';

export interface PlanInput {
  service: string;
  runId: string;
  decl: EnvironmentDecl;
  /** Host port for a published endpoint (`app`, `edge.api`, `<dependency>.<port name>`), chosen per run. */
  hostPort: (key: string) => number;
  /** The sealed network's subnet, `a.b.c.0/24`, chosen per run. */
  subnet: string;
  /** Absolute directory of this run's generated files (mounted into dns and edge). */
  envDir: string;
  /**
   * The name a built app image gets (`vgate/<service>-app:<hash of its build context>`): stable across runs, so an
   * unchanged app is built once and reused, and a superseded build can be found and removed. Without it compose would
   * name the image after the per-run project and leave one behind on every run.
   */
  appImage?: string;
  /** Labels on every container and network of the run, so `down` finds them even when the state file is gone. */
  labels?: Record<string, string>;
  /** The project root (vgate.yaml's directory): a dependency's `migrate.dir` resolves against it. */
  projectRoot?: string;
  /** A `vgate resources` run: kinds that can count their work turn their counters on (KindContext.measure). */
  measure?: boolean;
  /** What a profiling round adds to the app container only (framework/profile/capture.ts): never anything else. */
  appExtra?: AppExtra;
}

/** Environment variables and bind mounts added to the app's container for one profiling round. */
export interface AppExtra {
  env: Record<string, string>;
  /** `host-path:container-path` bind mounts (read-write). */
  volumes: string[];
}

/** Options variables that hold several flags: an extra flag is appended to what the team set, never replaces it. */
const FLAG_VARIABLES = new Set(['JAVA_TOOL_OPTIONS', 'NODE_OPTIONS']);

/** The app's environment with the extra variables added: flag lists are appended to, anything else is replaced. */
export function mergeAppEnv(existing: Record<string, unknown>, extra: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...existing };
  for (const [name, value] of Object.entries(extra)) {
    const had = out[name];
    out[name] = FLAG_VARIABLES.has(name) && typeof had === 'string' && had.trim() !== '' ? `${had} ${value}` : value;
  }
  return out;
}

/** A dependency's migrations: run by `docker compose run` on its tool service, between readiness and the seed. */
export interface PlannedMigration {
  dependency: string;
  /** The compose service that runs them (profile `tools`: `up` never starts it on its own). */
  service: string;
  config: MigrateConfig;
}

/** `migrate-<dependency>`: the tool service that applies a dependency's migrations. */
export const migrateServiceName = (dependency: string) => `migrate-${dependency}`;

export interface PlannedDependency {
  name: string;
  kind: DependencyKind;
  ctx: KindContext;
  /** Host URL or port the lifecycle uses for http/tcp health checks. */
  hostPorts: Record<string, number>;
}

export interface PlannedApp {
  composeName: string;
  external: Values;
  appEnv: Record<string, string>;
  appInside: boolean;
  appHealthUrl: string;
  sealed: boolean;
}

export interface DependencyUnit {
  /** Compose service name (`db` for one service, `<member>-<dep>` or shared `<first>-<dep>` for a journey). */
  composeName: string;
  decl: DependencyDecl;
  /** Edge proxy name when `decl.faults` is true; defaults to `composeName`. */
  faultProxyName?: string;
  /** Migration config for this container, when `migrate:` is declared. */
  migrate?: MigrateConfig;
}

export interface PlannedUnit {
  composeName: string;
  dep: PlannedDependency;
  internal: Record<string, string>;
  external: Record<string, string>;
}

export interface WiringProxySpec {
  /** Edge proxy name (`<consumer>-<dependency>`). */
  name: string;
  /** Target upstream on the sealed network (`<target>-app:<port>`). */
  upstream: string;
}

export interface AppUnit {
  composeName: string;
  decl: AppDecl;
  sealed: boolean;
  appImage?: string;
  publishKey: string;
  /** Explicit front proxy name on the edge (`<member>-app` for journeys); defaults to `pub-<publishKey>`. */
  frontProxyName?: string;
  dependsOn: string[];
  internal: Values;
  external: Values;
  envWhere: string;
}

export interface MultiPlanInput {
  project: string;
  subnet: string;
  envDir: string;
  hostPort: (key: string) => number;
  labels?: Record<string, string>;
  /** Pass `-proxy-metrics` to Toxiproxy so `/metrics` exposes per-proxy byte counters. */
  proxyMetrics?: boolean;
  /** A `vgate resources` run (KindContext.measure). */
  measure?: boolean;
  dependencies: DependencyUnit[];
  buildApps: (ctx: {
    edgeApi: string;
    units: Map<string, PlannedUnit>;
    addWiringProxy: (spec: WiringProxySpec) => number;
  }) => AppUnit[];
}

export interface MultiPlan {
  project: string;
  compose: Record<string, unknown>;
  edgeConfig: Array<{ name: string; listen: string; upstream: string; enabled: boolean }>;
  corefile: string;
  /** Files the catalog's kinds asked for: path relative to the environment directory -> contents. */
  files: Record<string, string>;
  published: Array<{ key: string; hostPort: number; edgePort: number; upstream: string }>;
  edgeApi: string;
  apps: PlannedApp[];
  dependencies: PlannedDependency[];
  dnsIp: string;
  sealed: boolean;
  migrations: PlannedMigration[];
}

export interface Plan {
  project: string;
  compose: Record<string, unknown>;
  edgeConfig: Array<{ name: string; listen: string; upstream: string; enabled: boolean }>;
  corefile: string;
  /** Files the catalog's kinds asked for: path relative to the environment directory -> contents. */
  files: Record<string, string>;
  /** host port -> what it reaches; every port the run publishes. */
  published: Array<{ key: string; hostPort: number; edgePort: number; upstream: string }>;
  /** Values for placeholders from the tests' side (service.yaml's environments block). */
  external: Values;
  /** The app's environment, placeholders resolved from inside. */
  appEnv: Record<string, string>;
  /** Containerized app; false for a host command. */
  appInside: boolean;
  appHealthUrl: string;
  dependencies: PlannedDependency[];
  dnsIp: string;
  sealed: boolean;
  /** Dependencies with `migrate:`, in declaration order. */
  migrations: PlannedMigration[];
}

/**
 * `value` with every `$` in every string doubled. Compose interpolates `$VAR` and `${VAR}` in a compose file from the
 * caller's environment, and the file holds the pull request's own text (app env values, image names, build paths,
 * labels): a value such as `${VGATE_SIGNING_KEY}` must reach the container as written, never as the judge's key. vgate
 * relies on no interpolation of its own in these files, so every string is literal. Keys are left alone (compose does
 * not interpolate them). Pure; exported for tests.
 */
export function composeLiteral<T>(value: T): T {
  if (typeof value === 'string') return value.replaceAll('$', '$$$$') as T;
  if (Array.isArray(value)) return value.map((item: unknown) => composeLiteral(item)) as T;
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, composeLiteral(item)])) as T;
  return value;
}

/** `vgate-<service>-<run id>`, lower-case and compose-safe. */
export function projectName(service: string, runId: string): string {
  return `vgate-${service}-${runId}`.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
}

export function dnsAddress(subnet: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)\.0\/24$/.exec(subnet);
  if (!match) throw new Error(`environment subnet must be a.b.c.0/24, not ${subnet}`);
  return `${match[1]}.${match[2]}.${match[3]}.53`;
}

/**
 * The edge network's subnet, paired with the sealed one (second octet + 64, so it never equals another run's sealed
 * subnet), and the edge's fixed address on it: the edge API listens there only. The sealed network has no route to
 * it, so the app cannot reach the API and create a proxy to an address outside (the edge network has a gateway).
 */
export function edgeAddress(subnet: string): { subnet: string; ip: string } {
  const [a, b, c] = dnsAddress(subnet).split('.').map(Number);
  const base = `${a}.${(b + 64) % 256}.${c}`;
  return { subnet: `${base}.0/24`, ip: `${base}.2` };
}

/**
 * No search domain in any container: the host's (`home.lan`, a CI runner's cloud domain) would turn a lookup of an
 * outside name into one that looks like a name of the environment (`s3.home.lan`), and a failed lookup of `db` into
 * one the watch must guess about. With none, every name the DNS log shows is exactly what was asked.
 */
export const NO_SEARCH = ['.'];

export const COREFILE = `# Every name not answered inside the environment is logged and refused: the outbound watch.
.:53 {
    log
    template ANY ANY {
        rcode NXDOMAIN
    }
}
`;

/** Plans a sealed environment with one or many apps and shared/private/wired dependencies on one network, dns and edge. */
export function planEnvironment(input: MultiPlanInput): MultiPlan {
  const { project } = input;
  const dnsIp = dnsAddress(input.subnet);
  const edgeNet = edgeAddress(input.subnet);
  const edgeConfig: MultiPlan['edgeConfig'] = [];
  const published: MultiPlan['published'] = [];
  let nextPublished = 20000;
  let nextFault = 30000;

  const publish = (key: string, upstream: string, proxyName?: string): number => {
    const edgePort = nextPublished++;
    const hostPort = input.hostPort(key);
    if (!Number.isInteger(hostPort) || hostPort < 1024 || hostPort > 65535)
      throw new Error(`environment: host port for ${key} must be chosen per run (1024-65535), got ${hostPort}`);
    edgeConfig.push({
      name: proxyName ?? `pub-${key.replace(/\./g, '-')}`,
      listen: `0.0.0.0:${edgePort}`,
      upstream,
      enabled: true,
    });
    published.push({ key, hostPort, edgePort, upstream });
    return hostPort;
  };

  const apiHostPort = input.hostPort('edge.api');
  if (!Number.isInteger(apiHostPort) || apiHostPort < 1024 || apiHostPort > 65535)
    throw new Error(`environment: host port for edge.api must be chosen per run (1024-65535), got ${apiHostPort}`);
  published.push({ key: 'edge.api', hostPort: apiHostPort, edgePort: EDGE_API, upstream: 'edge API' });
  const edgeApi = `http://${LOOPBACK}:${apiHostPort}`;

  const dependencies: PlannedDependency[] = [];
  const units = new Map<string, PlannedUnit>();
  const services: Record<string, Record<string, unknown>> = {};
  const files: Record<string, string> = {};
  const labelled = input.labels && Object.keys(input.labels).length > 0 ? { labels: input.labels } : {};

  const siblings = Object.fromEntries(
    input.dependencies.map((unit) => [unit.composeName, { kind: unit.decl.kind, options: unit.decl.options }]),
  );
  for (const unit of input.dependencies) {
    const { composeName: name, decl: dep } = unit;
    const kind = kindOf(dep.kind);
    if (!kind) throw new Error(`environment.dependencies.${name}: unknown kind ${dep.kind}`);
    const portNames = Object.keys(kind.ports);
    const publishedNames = kind.published ?? portNames;
    const hostPorts: Record<string, number> = {};
    for (const portName of publishedNames) {
      if (kind.ports[portName] === undefined)
        throw new Error(`catalog ${kind.kind}: published port ${portName} is not in ports`);
      hostPorts[portName] = publish(`${name}.${portName}`, `${name}:${kind.ports[portName]}`);
    }
    const externalEndpoint: Endpoint = { host: LOOPBACK, ports: hostPorts };
    let internalEndpoint: Endpoint = { host: name, ports: { ...kind.ports } };
    const faultProxy = unit.faultProxyName ?? name;
    if (dep.faults) {
      // The app reaches a faulted dependency through the edge, on a proxy named after it. Every port keeps its
      // container number except the first, which becomes the edge's proxy port: kinds that tell clients where to
      // reconnect (Kafka's advertised listener) read ctx.internal, so they advertise the proxy too.
      const first = portNames[0];
      const edgePort = nextFault++;
      edgeConfig.push({
        name: faultProxy,
        listen: `0.0.0.0:${edgePort}`,
        upstream: `${name}:${kind.ports[first]}`,
        enabled: true,
      });
      internalEndpoint = { host: 'edge', ports: { ...kind.ports, [first]: edgePort } };
    }
    const ctx: KindContext = {
      name,
      options: dep.options,
      dependencies: siblings,
      external: externalEndpoint,
      internal: internalEndpoint,
      envDir: input.envDir,
      ...(input.measure ? { measure: true } : {}),
    };
    for (const [rel, contents] of Object.entries(kind.files?.(ctx) ?? {})) {
      if (rel.startsWith('/') || rel.split('/').includes('..'))
        throw new Error(`catalog kind ${kind.kind}: file ${rel} must be a relative path inside its own directory`);
      files[`${name}/${rel}`] = contents;
    }
    const internalExports = kind.exports(internalEndpoint, ctx);
    const externalExports = { ...kind.exports(externalEndpoint, ctx), ...(dep.faults ? { proxy: faultProxy } : {}) };
    const plannedDep: PlannedDependency = { name, kind, ctx, hostPorts };
    dependencies.push(plannedDep);
    units.set(name, { composeName: name, dep: plannedDep, internal: internalExports, external: externalExports });

    const mounts = kind.mounts?.(ctx) ?? {};
    services[name] = {
      image: dep.image ?? kind.defaultImage,
      ...(kind.platform ? { platform: kind.platform } : {}),
      ...(kind.environment ? { environment: kind.environment(ctx) } : {}),
      ...(kind.command && kind.command(ctx).length > 0 ? { command: kind.command(ctx) } : {}),
      ...(Object.keys(mounts).length > 0
        ? { volumes: Object.entries(mounts).map(([from, to]) => `${from}:${to}:ro`) }
        : {}),
      networks: ['sealed'],
      dns: [dnsIp],
      dns_search: NO_SEARCH,
      ...labelled,
    };
  }

  // `migrate:` on a dependency: a tool service on the sealed network, with the dependency's own image by default (a
  // database image has its client), started only by `compose run` before the seed (lifecycle.ts).
  const migrations: PlannedMigration[] = [];
  for (const unit of input.dependencies) {
    if (!unit.migrate) continue;
    const plannedUnit = units.get(unit.composeName);
    if (!plannedUnit) continue;
    const service = migrateServiceName(unit.composeName);
    services[service] = {
      ...migrateService(
        unit.migrate,
        unit.decl.image ?? plannedUnit.dep.kind.defaultImage,
        plannedUnit.dep.kind.exports(plannedUnit.dep.ctx.internal, plannedUnit.dep.ctx),
        dnsIp,
      ),
      ...labelled,
    };
    migrations.push({ dependency: unit.composeName, service, config: unit.migrate });
  }

  const addWiringProxy = (spec: WiringProxySpec): number => {
    const edgePort = nextFault++;
    edgeConfig.push({ name: spec.name, listen: `0.0.0.0:${edgePort}`, upstream: spec.upstream, enabled: true });
    return edgePort;
  };

  const appUnits = input.buildApps({ edgeApi, units, addWiringProxy });
  const apps: PlannedApp[] = [];

  for (const appUnit of appUnits) {
    const { decl } = appUnit;
    const appInside = decl.command === undefined;
    let appUrl: string;
    let appPort: string;
    if (appInside) {
      const hostPort = publish(appUnit.publishKey, `${appUnit.composeName}:${decl.port}`, appUnit.frontProxyName);
      appUrl = `http://${LOOPBACK}:${hostPort}`;
      appPort = String(hostPort);
    } else {
      // A host command listens on its own port, outside the environment; it reaches dependencies through the edge.
      appUrl = `http://${LOOPBACK}:${decl.port}`;
      appPort = String(decl.port);
    }
    const appValuesOut: Record<string, string> = { url: appUrl, port: appPort };
    for (const [name, port] of Object.entries(decl.ports ?? {})) {
      if (appInside) {
        const key = `${appUnit.publishKey}.${name}`;
        const hostPort = publish(
          key,
          `${appUnit.composeName}:${port}`,
          appUnit.frontProxyName ? `${appUnit.frontProxyName}-${name}` : undefined,
        );
        appValuesOut[name] = `${LOOPBACK}:${hostPort}`;
      } else {
        appValuesOut[name] = `${LOOPBACK}:${port}`;
      }
    }
    const external: Values = { ...appUnit.external, app: appValuesOut };
    // Inside, the app sees the dependencies by name; a host app sees them as the tests do.
    const appValues = appInside ? appUnit.internal : external;
    const appEnv = Object.fromEntries(
      Object.entries(decl.env).map(([key, value]) => [
        key,
        resolvePlaceholders(value, appValues, `${appUnit.envWhere}.${key}`),
      ]),
    );

    if (appInside) {
      services[appUnit.composeName] = {
        ...(decl.build
          ? {
              build: {
                context: decl.build.context,
                ...(decl.build.dockerfile ? { dockerfile: decl.build.dockerfile } : {}),
                ...(decl.build.target ? { target: decl.build.target } : {}),
                // The built image carries the run's labels too: a sweep finds it after a crash, even untagged.
                ...labelled,
              },
              ...(appUnit.appImage ? { image: appUnit.appImage } : {}),
            }
          : { image: decl.image }),
        environment: appEnv,
        networks: ['sealed'],
        dns: [dnsIp],
        dns_search: NO_SEARCH,
        depends_on: appUnit.dependsOn,
        ...labelled,
      };
    }

    apps.push({
      composeName: appUnit.composeName,
      external,
      appEnv,
      appInside,
      appHealthUrl: `${appUrl}${decl.health}`,
      sealed: appUnit.sealed && appInside,
    });
  }

  services.dns = {
    image: DNS_IMAGE,
    command: ['-conf', '/etc/coredns/Corefile'],
    volumes: [`${input.envDir}/Corefile:/etc/coredns/Corefile:ro`],
    networks: { sealed: { ipv4_address: dnsIp } },
    ...labelled,
  };
  services.edge = {
    image: EDGE_IMAGE,
    // The API on the edge network's address only: the tests reach it through the published port, the app cannot.
    command: [`-host=${edgeNet.ip}`, '-config=/config/edge.json', ...(input.proxyMetrics ? ['-proxy-metrics'] : [])],
    volumes: [`${input.envDir}/edge.json:/config/edge.json:ro`],
    networks: { sealed: {}, edge: { ipv4_address: edgeNet.ip } },
    ports: published.map((p) => `${LOOPBACK}:${p.hostPort}:${p.edgePort}`),
    dns: [dnsIp],
    dns_search: NO_SEARCH,
    ...labelled,
  };

  return {
    project,
    compose: composeLiteral({
      name: project,
      networks: {
        // internal: Docker gives the network no gateway, so nothing on it reaches anything off it.
        sealed: { internal: true, ipam: { config: [{ subnet: input.subnet }] }, ...labelled },
        edge: { ipam: { config: [{ subnet: edgeNet.subnet }] }, ...labelled },
      },
      services,
    }),
    edgeConfig,
    corefile: COREFILE,
    files,
    published,
    edgeApi,
    apps,
    dependencies,
    dnsIp,
    sealed: apps.every((a) => a.sealed),
    migrations,
  };
}

export function plan(input: PlanInput): Plan {
  const { decl, service, runId } = input;
  const project = projectName(service, runId);
  const migByDep = new Map(migrateConfigs(decl, input.projectRoot ?? '/').map((m) => [m.dependency, m]));
  const dependencies: DependencyUnit[] = Object.entries(decl.dependencies).map(([name, dep]) => ({
    composeName: name,
    decl: dep,
    faultProxyName: dep.faults ? name : undefined,
    migrate: migByDep.get(name),
  }));

  const multi = planEnvironment({
    project,
    subnet: input.subnet,
    envDir: input.envDir,
    hostPort: input.hostPort,
    labels: input.labels,
    measure: input.measure,
    dependencies,
    buildApps: ({ edgeApi, units }) => {
      const internal: Values = {};
      const external: Values = { edge: { api: edgeApi } };
      for (const [name, unit] of units) {
        internal[name] = unit.internal;
        external[name] = unit.external;
      }
      return [
        {
          composeName: 'app',
          decl: decl.app,
          sealed: decl.sealed,
          appImage: input.appImage,
          publishKey: 'app',
          dependsOn: Object.keys(decl.dependencies),
          internal,
          external,
          envWhere: 'environment.app.env',
        },
      ];
    },
  });

  const app = multi.apps[0];
  if (input.appExtra && app.appInside) {
    const services = multi.compose.services as Record<string, Record<string, unknown>>;
    const appService = services.app;
    appService.environment = mergeAppEnv((appService.environment ?? {}) as Record<string, unknown>, input.appExtra.env);
    if (input.appExtra.volumes.length > 0)
      appService.volumes = [...((appService.volumes as string[] | undefined) ?? []), ...input.appExtra.volumes];
  }
  return {
    project: multi.project,
    compose: multi.compose,
    edgeConfig: multi.edgeConfig,
    corefile: multi.corefile,
    files: multi.files,
    published: multi.published,
    external: app.external,
    appEnv: app.appEnv,
    appInside: app.appInside,
    appHealthUrl: app.appHealthUrl,
    dependencies: multi.dependencies,
    dnsIp: multi.dnsIp,
    sealed: multi.sealed,
    migrations: multi.migrations,
  };
}

/** Writes the files the catalog's kinds asked for into the environment directory, before `docker compose up`. */
export function writeKindFiles(envDir: string, files: Record<string, string>): void {
  for (const [rel, contents] of Object.entries(files)) {
    const path = join(envDir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
}
