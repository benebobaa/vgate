/**
 * Pure planning for a cross-service journey's sealed environment (docs/journeys.md): one Compose project, one sealed
 * network, one `dns` and one `edge` (Toxiproxy with `-proxy-metrics`), built on top of framework/env/generate.ts.
 *
 * Pure (no Docker, no network), so every rule is self-tested without containers; framework/journey/env.ts executes it.
 */
import { resolve } from 'node:path';
import { kindOf } from '../env/catalog/index.ts';
import { appPortKeys, type DependencyDecl } from '../env/declare.ts';
import {
  planEnvironment,
  type AppUnit,
  type DependencyUnit,
  type PlannedDependency,
  type PlannedMigration,
} from '../env/generate.ts';
import { migrateConfigs, type MigrateConfig } from '../env/migrate.ts';
import type { Values } from '../env/placeholders.ts';
import type { JourneyConfig, JourneyMember, SharedGroup } from './config.ts';
import type { JourneyEdgeState } from './env.ts';

export interface JourneyPlanInput {
  journey: JourneyConfig;
  runId: string;
  /** Host port for a published endpoint (`edge.api`, `<member>-app`, `<dep>.<port>`), chosen per run. */
  hostPort: (key: string) => number;
  /** The sealed network's subnet, `a.b.c.0/24`, chosen per run. */
  subnet: string;
  /** Absolute directory of this run's generated files (mounted into dns and edge). */
  envDir: string;
  /** Built app image names for in-project members (`vgate/<service>-<owner>-app:<hash>`), keyed by member name. */
  appImages?: Record<string, string>;
  /** Labels on every container and network of the run, so `down` finds them even without the state file. */
  labels?: Record<string, string>;
  /** Project root (vgate.yaml's directory): a dependency's `migrate.dir` resolves against it. */
  projectRoot?: string;
}

export interface PlannedJourneyMember {
  name: string;
  service: string | null;
  composeName: string;
  image: string;
  digest: string | null;
  external: Values;
  appEnv: Record<string, string>;
  appHealthUrl: string;
  build: boolean;
}

export interface JourneyPlan {
  project: string;
  runId: string;
  compose: Record<string, unknown>;
  edgeConfig: Array<{ name: string; listen: string; upstream: string; enabled: boolean }>;
  corefile: string;
  /** Files the catalog's kinds asked for: path relative to the environment directory -> contents. */
  files: Record<string, string>;
  published: Array<{ key: string; hostPort: number; edgePort: number; upstream: string }>;
  edgeApi: string;
  members: Record<string, PlannedJourneyMember>;
  edges: JourneyEdgeState[];
  dependencies: PlannedDependency[];
  migrations: PlannedMigration[];
  /** Compose service name -> owning member name, or null for shared/dns/edge containers. */
  serviceMember: Record<string, string | null>;
  dnsIp: string;
}

/**
 * `vgate-journey_<journey>_<runId>`, lower-case and compose-safe. Uses `_` separators that valid service slugs
 * (`[a-z0-9-]`) cannot contain, so a journey can never collide with a service such as `j-checkout` or `journey-checkout`,
 * and journey `a`'s orphan prefix (`vgate-journey_a_`) never matches journey `a-b`.
 */
export function journeyProjectPrefix(journey: string): string {
  return `vgate-journey_${journey.toLowerCase().replace(/[^a-z0-9-]/g, '-')}_`;
}

export function journeyProjectName(journey: string, runId: string): string {
  const safeRun = runId.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  return `${journeyProjectPrefix(journey)}${safeRun}`;
}

/** Labels on every container and network of a journey run: project (reportsDir) and journey name. */
export function journeyLabels(reportsDir: string, journey: string): Record<string, string> {
  return { 'dev.vgate.reports': resolve(reportsDir), 'dev.vgate.journey': journey };
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Normalizes a topic's settings for conflict detection (Kafka defaults omitted partitions to 3, matching catalog/kafka.ts). */
function normalizeTopicSettings(kind: string, value: unknown): Record<string, unknown> {
  const base = isRecord(value) ? { ...value } : {};
  if (kind === 'kafka') {
    const p = base.partitions;
    base.partitions = typeof p === 'number' && p > 0 ? p : 3;
  }
  return base;
}

/**
 * Merges a `shared` group into one DependencyDecl, named after its first entry (`<member>-<dependency>`).
 * Topics are merged across entries; conflicting topic settings, images, or non-topic options are refused.
 */
export function mergeSharedGroup(
  group: SharedGroup,
  byMember: Map<string, JourneyMember>,
): { composeName: string; decl: DependencyDecl } {
  const first = group.entries[0];
  const composeName = `${first.member}-${first.dependency}`;
  const label = `[${group.entries.map((e) => `${e.member}.${e.dependency}`).join(', ')}]`;
  const kind = kindOf(group.kind);
  if (!kind) throw new Error(`shared ${label}: unknown kind ${group.kind}`);

  const resolved = group.entries.map((entry) => {
    const member = byMember.get(entry.member);
    const dep = member?.environment.dependencies[entry.dependency];
    if (!dep) throw new Error(`shared ${label}: ${entry.member} has no dependency ${entry.dependency}`);
    return { entry, ref: `${entry.member}.${entry.dependency}`, dep };
  });

  // Images must agree across every entry of the shared group.
  const firstImage = resolved[0].dep.image ?? kind.defaultImage;
  for (const item of resolved.slice(1)) {
    const img = item.dep.image ?? kind.defaultImage;
    if (img !== firstImage)
      throw new Error(
        `shared ${label}: conflicting images (${resolved[0].ref} uses ${firstImage}, ${item.ref} uses ${img})`,
      );
  }

  // Non-topic options must agree across every entry.
  const otherKeys = new Set<string>();
  for (const item of resolved) {
    for (const key of Object.keys(item.dep.options)) if (key !== 'topics') otherKeys.add(key);
  }
  const mergedOptions: Record<string, unknown> = {};
  for (const key of otherKeys) {
    const baseVal = resolved[0].dep.options[key];
    const baseNorm = canonical(baseVal);
    for (const item of resolved.slice(1)) {
      const val = item.dep.options[key];
      if (canonical(val) !== baseNorm)
        throw new Error(
          `shared ${label}: conflicting option "${key}" (${resolved[0].ref} has ${baseNorm}, ${item.ref} has ${canonical(val)})`,
        );
    }
    if (baseVal !== undefined) mergedOptions[key] = baseVal;
  }

  // Merge topics across entries; refuse the same topic with different settings.
  const mergedTopics: Record<string, Record<string, unknown>> = {};
  const topicOwner = new Map<string, { ref: string; norm: string }>();
  let anyTopics = false;
  for (const item of resolved) {
    const rawTopics = item.dep.options.topics;
    if (rawTopics === undefined) continue;
    if (!isRecord(rawTopics)) throw new Error(`shared ${label}: ${item.ref}.topics must be a map`);
    anyTopics = true;
    for (const [topic, rawSettings] of Object.entries(rawTopics)) {
      const normalized = normalizeTopicSettings(group.kind, rawSettings);
      const norm = canonical(normalized);
      const prev = topicOwner.get(topic);
      if (prev && prev.norm !== norm) {
        throw new Error(
          `shared ${label}: topic "${topic}" has conflicting settings (${prev.ref} has ${prev.norm}, ${item.ref} has ${norm})`,
        );
      }
      if (!prev) {
        topicOwner.set(topic, { ref: item.ref, norm });
        mergedTopics[topic] = normalized;
      }
    }
  }
  if (anyTopics) mergedOptions.topics = mergedTopics;

  const faults = resolved.some((item) => item.dep.faults);
  const explicitImage = resolved.find((item) => item.dep.image !== undefined)?.dep.image;
  return {
    composeName,
    decl: {
      kind: group.kind,
      ...(explicitImage !== undefined ? { image: explicitImage } : {}),
      options: mergedOptions,
      faults,
    },
  };
}

/** Host port keys that must be allocated before calling planJourney(). */
export function journeyPortKeys(journey: JourneyConfig): string[] {
  const keys = ['edge.api'];
  const wired = new Set(journey.wiring.map((e) => `${e.from}.${e.dependency}`));
  const inShared = new Set<string>();

  const pushDepPorts = (composeName: string, kindName: string) => {
    const k = kindOf(kindName);
    for (const port of k?.published ?? Object.keys(k?.ports ?? {})) keys.push(`${composeName}.${port}`);
  };

  for (const group of journey.shared) {
    const first = group.entries[0];
    pushDepPorts(`${first.member}-${first.dependency}`, group.kind);
    for (const e of group.entries) inShared.add(`${e.member}.${e.dependency}`);
  }
  for (const member of journey.members) {
    for (const [depName, dep] of Object.entries(member.environment.dependencies)) {
      const ref = `${member.name}.${depName}`;
      if (wired.has(ref) || inShared.has(ref)) continue;
      pushDepPorts(`${member.name}-${depName}`, dep.kind);
    }
  }
  for (const member of journey.members) {
    keys.push(`${member.name}-app`);
    keys.push(...appPortKeys(member.environment.app, `${member.name}-app`));
  }
  return keys;
}

/** Plans the sealed multi-member environment for a journey using framework/env/generate.ts. */
export function planJourney(input: JourneyPlanInput): JourneyPlan {
  const { journey, runId } = input;
  const project = journeyProjectName(journey.name, runId);
  const projectRoot = input.projectRoot ?? '/';
  const byMember = new Map(journey.members.map((m) => [m.name, m]));

  const wiringByRef = new Map(journey.wiring.map((edge) => [`${edge.from}.${edge.dependency}`, edge]));
  const sharedContainerByRef = new Map<string, string>();
  const serviceMember: Record<string, string | null> = { dns: null, edge: null };

  // Refuse any compose service or edge proxy name collision (e.g. member `a` dep `b-c` vs member `a-b` dep `c`).
  const claimedServices = new Map<string, string>([
    ['dns', 'reserved service "dns"'],
    ['edge', 'reserved service "edge"'],
  ]);
  const claimedProxies = new Map<string, string>();
  const claimService = (name: string, owner: string) => {
    const prev = claimedServices.get(name);
    if (prev) {
      throw new Error(`journey ${journey.name}: compose service name "${name}" collides between ${prev} and ${owner}`);
    }
    claimedServices.set(name, owner);
  };
  const claimProxy = (name: string, owner: string) => {
    const prev = claimedProxies.get(name);
    if (prev) {
      throw new Error(`journey ${journey.name}: edge proxy name "${name}" collides between ${prev} and ${owner}`);
    }
    claimedProxies.set(name, owner);
  };

  const dependencies: DependencyUnit[] = [];
  const migByMemberDep = new Map<string, MigrateConfig>();
  for (const m of journey.members) {
    for (const cfg of migrateConfigs(m.environment, projectRoot)) {
      migByMemberDep.set(`${m.name}.${cfg.dependency}`, cfg);
    }
  }

  // 1. Shared dependency groups: one container per group, named after its first entry.
  for (const group of journey.shared) {
    const { composeName, decl } = mergeSharedGroup(group, byMember);
    const groupOwner = `shared [${group.entries.map((e) => `${e.member}.${e.dependency}`).join(', ')}]`;
    claimService(composeName, groupOwner);
    if (decl.faults) claimProxy(composeName, `${groupOwner} fault proxy`);
    const firstRef = `${group.entries[0].member}.${group.entries[0].dependency}`;
    const migrate = migByMemberDep.get(firstRef);
    if (migrate) claimService(`migrate-${composeName}`, `${groupOwner} migration`);
    dependencies.push({
      composeName,
      decl,
      faultProxyName: decl.faults ? composeName : undefined,
      migrate: migrate ? { ...migrate, dependency: composeName } : undefined,
    });
    serviceMember[composeName] = null;
    for (const entry of group.entries) sharedContainerByRef.set(`${entry.member}.${entry.dependency}`, composeName);
  }

  // 2. Private (unwired, unshared) dependencies per member, prefixed `<member>-<dependency>`.
  for (const member of journey.members) {
    for (const [depName, dep] of Object.entries(member.environment.dependencies)) {
      const ref = `${member.name}.${depName}`;
      if (wiringByRef.has(ref) || sharedContainerByRef.has(ref)) continue;
      const composeName = `${member.name}-${depName}`;
      const owner = `member "${member.name}" dependency "${depName}"`;
      claimService(composeName, owner);
      if (dep.faults) claimProxy(composeName, `${owner} fault proxy`);
      const migrate = migByMemberDep.get(ref);
      if (migrate) claimService(`migrate-${composeName}`, `${owner} migration`);
      dependencies.push({
        composeName,
        decl: dep,
        faultProxyName: dep.faults ? composeName : undefined,
        migrate: migrate ? { ...migrate, dependency: composeName } : undefined,
      });
      serviceMember[composeName] = member.name;
    }
  }

  for (const edge of journey.wiring) {
    claimProxy(`${edge.from}-${edge.dependency}`, `wiring "${edge.from}.${edge.dependency} -> ${edge.to}"`);
  }
  for (const member of journey.members) {
    const appName = `${member.name}-app`;
    claimService(appName, `member "${member.name}" app`);
    claimProxy(appName, `member "${member.name}" front proxy`);
  }

  const edges: JourneyEdgeState[] = [];
  const multi = planEnvironment({
    project,
    subnet: input.subnet,
    envDir: input.envDir,
    hostPort: input.hostPort,
    labels: input.labels,
    proxyMetrics: true,
    dependencies,
    buildApps: ({ edgeApi, units, addWiringProxy }) => {
      // Allocate one edge proxy per wiring edge: `<consumer>-<dependency>` -> `<target>-app:<targetPort>`.
      const wiredExportsByRef = new Map<string, Record<string, string>>();
      for (const edge of journey.wiring) {
        const ref = `${edge.from}.${edge.dependency}`;
        const consumer = byMember.get(edge.from);
        const target = byMember.get(edge.to);
        if (!consumer || !target) throw new Error(`journey ${journey.name}: invalid wiring ${ref} -> ${edge.to}`);
        const dep = consumer.environment.dependencies[edge.dependency];
        const kind = dep ? kindOf(dep.kind) : undefined;
        if (!dep || !kind) throw new Error(`journey ${journey.name}: unknown dependency kind for ${ref}`);
        const proxy = `${edge.from}-${edge.dependency}`;
        const edgePort = addWiringProxy({ name: proxy, upstream: `${edge.to}-app:${target.environment.app.port}` });
        const firstPort = Object.keys(kind.ports)[0];
        const endpoint = { host: 'edge', ports: { ...kind.ports, [firstPort]: edgePort } };
        wiredExportsByRef.set(
          ref,
          kind.exports(endpoint, { name: proxy, options: dep.options, internal: endpoint, external: endpoint }),
        );
        edges.push({ from: edge.from, dependency: edge.dependency, to: edge.to, proxy });
      }

      return journey.members.map((member): AppUnit => {
        const composeName = `${member.name}-app`;
        serviceMember[composeName] = member.name;
        const internal: Values = {};
        const external: Values = { edge: { api: edgeApi } };
        const dependsOn: string[] = [];

        for (const [depName] of Object.entries(member.environment.dependencies)) {
          const ref = `${member.name}.${depName}`;
          const wiredExports = wiredExportsByRef.get(ref);
          if (wiredExports) {
            // Wired dependency: no container, resolves to target member's app through the edge proxy.
            internal[depName] = wiredExports;
            continue;
          }
          const sharedName = sharedContainerByRef.get(ref);
          const containerName = sharedName ?? `${member.name}-${depName}`;
          const unit = units.get(containerName);
          if (!unit) throw new Error(`journey ${journey.name}: missing planned container ${containerName}`);
          internal[depName] = unit.internal;
          external[depName] = unit.external;
          if (!dependsOn.includes(containerName)) dependsOn.push(containerName);
        }

        return {
          composeName,
          decl: member.environment.app,
          sealed: member.environment.sealed,
          appImage: input.appImages?.[member.name],
          publishKey: composeName,
          frontProxyName: composeName,
          dependsOn,
          internal,
          external,
          envWhere: `journey ${journey.name} ${member.name} app.env`,
        };
      });
    },
  });

  const members: Record<string, PlannedJourneyMember> = {};
  journey.members.forEach((member, i) => {
    const plannedApp = multi.apps[i];
    const image = input.appImages?.[member.name] ?? member.image ?? member.environment.app.image ?? '';
    members[member.name] = {
      name: member.name,
      service: member.service,
      composeName: plannedApp.composeName,
      image,
      digest: member.digest,
      external: plannedApp.external,
      appEnv: plannedApp.appEnv,
      appHealthUrl: plannedApp.appHealthUrl,
      build: member.environment.app.build !== undefined,
    };
  });

  return {
    project: multi.project,
    runId,
    compose: multi.compose,
    edgeConfig: multi.edgeConfig,
    corefile: multi.corefile,
    files: multi.files,
    published: multi.published,
    edgeApi: multi.edgeApi,
    members,
    edges,
    dependencies: multi.dependencies,
    migrations: multi.migrations,
    serviceMember,
    dnsIp: multi.dnsIp,
  };
}

/**
 * Orders member apps into startup waves (providers before consumers when wiring is acyclic; any cycle starts together).
 * Ensures a consumer that probes its provider on boot sees the provider already healthy.
 */
export function startupWaves(members: string[], edges: Array<{ from: string; to: string }>): string[][] {
  const remaining = new Set(members);
  const waves: string[][] = [];
  while (remaining.size > 0) {
    const ready = [...remaining].filter((m) => !edges.some((e) => e.from === m && e.to !== m && remaining.has(e.to)));
    if (ready.length === 0) {
      waves.push([...remaining]);
      break;
    }
    waves.push(ready);
    for (const m of ready) remaining.delete(m);
  }
  return waves;
}

/**
 * Parses Prometheus text exposition output from Toxiproxy's `/metrics` (`-proxy-metrics`) into per-proxy total bytes
 * across both directions (`upstream` + `downstream`). Uses `toxiproxy_proxy_received_bytes_total` rather than
 * `sent_bytes_total`: in Toxiproxy's link.go, `read()` updates `ReceivedBytesTotal` even when a connection is cut
 * mid-flight (`faults.down`, TCP RST), whereas `write()` only updates `SentBytesTotal` when `io.Copy` exits cleanly.
 * Every proxy in `proxyNames` is present in the output (0 when no traffic flowed).
 */
export function parseToxiproxyMetrics(metricsText: string, proxyNames: string[]): Record<string, number> {
  const tracked = new Set(proxyNames);
  const out: Record<string, number> = Object.fromEntries(proxyNames.map((name) => [name, 0]));
  const sampleRe = /^toxiproxy_proxy_received_bytes_total\{([^}]*)\}\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/;
  const labelRe = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

  for (const rawLine of metricsText.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = sampleRe.exec(line);
    if (!match) continue;
    const labelsText = match[1];
    const value = Number(match[2]);
    if (!Number.isFinite(value) || value < 0) continue;
    let proxy: string | undefined;
    for (const lm of labelsText.matchAll(labelRe)) {
      if (lm[1] === 'proxy') {
        proxy = lm[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        break;
      }
    }
    if (proxy !== undefined && tracked.has(proxy)) {
      out[proxy] = Math.round((out[proxy] ?? 0) + value);
    }
  }
  return out;
}
