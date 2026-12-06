/**
 * The sealed environment of a cross-service journey (docs/journeys.md): every member's environment in one Compose
 * project, on one sealed network with one `dns` and one `edge`, each member's dependencies prefixed by the member
 * (`orders-postgres`), wired dependencies replaced by the target member's app through an edge proxy named
 * `<consumer>-<dependency>`, shared dependencies served by one container.
 *
 * INTERFACE OWNED BY THE DIRECTOR. The environment builder implements the bodies (reusing framework/env/generate.ts and
 * lifecycle.ts, generalised, never forked); the journey gate (cli/journey-gate.ts) only calls these functions. Change a
 * signature only with the director.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stringify } from 'yaml';
import {
  appImageName,
  chooseRunId,
  collectAddresses,
  compose,
  contextHash,
  freePort,
  httpOk,
  imageExists,
  labelledProjectsBy,
  parseOutbound,
  randomSubnet,
  removeProject,
  removeSupersededImages,
  statusOfProject,
  tailOf,
  until,
  waitAndSetUpDependencies,
  type EnvStatus,
  type Outbound,
} from '../env/lifecycle.ts';
import type { Values } from '../env/placeholders.ts';
import { frameworkFetch } from '../http/write-guard.ts';
import type { JourneyConfig } from './config.ts';
import { journeyLabels, journeyPortKeys, parseToxiproxyMetrics, planJourney, startupWaves } from './plan.ts';

export interface JourneyMemberState {
  /** The image run: `vgate/<service>-app:<hash>` for an in-project member, the pinned ref for an external one. */
  image: string;
  /** The external member's pinned digest; null for a local build. */
  digest: string | null;
  /** Placeholder values from the tests' side for this member (`app.url`, `<dependency>.<export>`). */
  external: Values;
}

export interface JourneyEdgeState {
  from: string;
  dependency: string;
  to: string;
  /** The edge proxy carrying it: `<consumer>-<dependency>`. */
  proxy: string;
}

export interface JourneyEnvState {
  schema: 'vgate.journey-env/1';
  journey: string;
  runId: string;
  /** The Compose project name. */
  project: string;
  composeFile: string;
  members: Record<string, JourneyMemberState>;
  edges: JourneyEdgeState[];
  /** The edge's admin API on the host (`{edge.api}`), for the faults fixture and the byte counters. */
  edgeApi: string;
  startedAt: string;
}

export interface JourneyEnvOptions {
  journey: JourneyConfig;
  reportsDir: string;
  projectRoot: string;
  /** Streams Docker's output (stderr). */
  live?: boolean;
}

interface JourneyRuntimeMeta {
  addresses: Record<string, string>;
  serviceMember: Record<string, string | null>;
  edgeBaseline: Record<string, number>;
  builtImages: string[];
}

/** `<reports>/env/journey-<name>.json`: what the journey fixtures read to resolve each member's placeholders. */
export const journeyStatePath = (reportsDir: string, journey: string) => `${reportsDir}/env/journey-${journey}.json`;

const journeyEnvDir = (reportsDir: string, journey: string) => join(reportsDir, 'env', `journey-${journey}`);
const runtimeMetaPath = (composeFile: string) => join(dirname(composeFile), 'runtime.json');

function readRuntimeMeta(composeFile: string): JourneyRuntimeMeta | undefined {
  const file = runtimeMetaPath(composeFile);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as JourneyRuntimeMeta;
  } catch {
    return undefined;
  }
}

function trackedProxyNames(state: JourneyEnvState): string[] {
  const names = new Set<string>();
  for (const edge of state.edges) names.add(edge.proxy);
  for (const member of Object.keys(state.members)) names.add(`${member}-app`);
  return [...names];
}

async function healthOkClose(url: string): Promise<boolean> {
  const response = await frameworkFetch(url, {
    headers: { Connection: 'close' },
    signal: AbortSignal.timeout(3000),
  });
  await response.arrayBuffer().catch(() => undefined);
  return response.ok;
}

/**
 * Toxiproxy 2.12.0 updates `toxiproxy_proxy_sent_bytes_total` / `received_bytes_total` when a link's `io.Copy`
 * completes (when the TCP connection closes). HTTP/1.1 keep-alive connections stay open across calls, so disabling
 * and immediately re-enabling each currently-enabled tracked proxy closes idle keep-alive sockets and flushes their
 * exact byte counters to `/metrics` without resetting the monotonic counters or touching already-disabled proxies.
 */
async function flushProxyCounters(edgeApi: string, proxyNames: string[]): Promise<void> {
  const base = edgeApi.replace(/\/$/, '');
  const listRes = await frameworkFetch(`${base}/proxies`, { signal: AbortSignal.timeout(10_000) });
  if (!listRes.ok) return;
  const proxies = (await listRes.json()) as Record<string, { enabled?: boolean }>;
  const enabled = proxyNames.filter((name) => proxies[name]?.enabled === true);
  await Promise.all(
    enabled.map(async (name) => {
      const path = `${base}/proxies/${encodeURIComponent(name)}`;
      const headers = { 'Content-Type': 'application/json' };
      await frameworkFetch(path, {
        method: 'POST',
        headers,
        body: JSON.stringify({ enabled: false }),
        signal: AbortSignal.timeout(5000),
      });
      await frameworkFetch(path, {
        method: 'POST',
        headers,
        body: JSON.stringify({ enabled: true }),
        signal: AbortSignal.timeout(5000),
      });
    }),
  );
}

async function fetchRawEdgeBytes(edgeApi: string, proxyNames: string[]): Promise<Record<string, number>> {
  await flushProxyCounters(edgeApi, proxyNames);
  const url = `${edgeApi.replace(/\/$/, '')}/metrics`;
  const response = await frameworkFetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    throw new Error(`Toxiproxy metrics GET ${url} failed with status ${response.status}`);
  }
  return parseToxiproxyMetrics(await response.text(), proxyNames);
}

/** Starts the journey's sealed environment from nothing (never adopts one); removes everything started on failure. */
export async function journeyUp(options: JourneyEnvOptions): Promise<JourneyEnvState> {
  const { journey, reportsDir, projectRoot } = options;
  const live = options.live ?? false;

  // Never adopt a leftover environment: remove any prior run of this journey (state file or labelled orphans).
  await journeyDown(reportsDir, journey.name, live);

  const dir = journeyEnvDir(reportsDir, journey.name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const runId = chooseRunId();
  const labels = journeyLabels(reportsDir, journey.name);

  // Build image names for in-project members identically to `vgate up --service`, so builds are shared and reused.
  const appImages: Record<string, string> = {};
  const builtImages: string[] = [];
  for (const member of journey.members) {
    const build = member.environment.app.build;
    if (build && member.service) {
      const img = appImageName(member.service, contextHash(build.context, build.dockerfile, build.target), reportsDir);
      appImages[member.name] = img;
      builtImages.push(img);
    }
  }

  let lastError = '';
  const portKeys = journeyPortKeys(journey);

  for (let attempt = 1; attempt <= 3; attempt++) {
    const ports = new Map<string, number>();
    for (const key of portKeys) ports.set(key, await freePort());

    const planned = planJourney({
      journey,
      runId: attempt === 1 ? runId : `${runId}${attempt}`,
      hostPort: (key) => ports.get(key) ?? 0,
      subnet: randomSubnet(),
      envDir: dir,
      appImages,
      labels,
      projectRoot,
    });

    const composeFile = join(dir, 'compose.yaml');
    writeFileSync(composeFile, stringify(planned.compose));
    writeFileSync(join(dir, 'edge.json'), JSON.stringify(planned.edgeConfig, null, 2));
    writeFileSync(join(dir, 'Corefile'), planned.corefile);

    const membersState: Record<string, JourneyMemberState> = Object.fromEntries(
      Object.entries(planned.members).map(([name, m]) => [
        name,
        { image: m.image, digest: m.digest, external: m.external },
      ]),
    );

    const state: JourneyEnvState = {
      schema: 'vgate.journey-env/1',
      journey: journey.name,
      runId: planned.runId,
      project: planned.project,
      composeFile,
      members: membersState,
      edges: planned.edges,
      edgeApi: planned.edgeApi,
      startedAt: new Date().toISOString(),
    };

    // Written before starting containers so `journeyDown` can always find what to remove.
    mkdirSync(dirname(journeyStatePath(reportsDir, journey.name)), { recursive: true });
    writeFileSync(journeyStatePath(reportsDir, journey.name), JSON.stringify(state, null, 2));
    writeFileSync(
      runtimeMetaPath(composeFile),
      JSON.stringify(
        {
          addresses: {},
          serviceMember: planned.serviceMember,
          edgeBaseline: {},
          builtImages,
        } satisfies JourneyRuntimeMeta,
        null,
        2,
      ),
    );

    // Build each in-project member app that does not already have a matching context-hashed image.
    for (const member of journey.members) {
      const plannedMember = planned.members[member.name];
      if (!plannedMember.build) continue;
      const img = appImages[member.name];
      if (img && (await imageExists(img))) continue;
      const built = await compose(state, ['build', plannedMember.composeName], live);
      if (built.code !== 0) {
        await journeyDown(reportsDir, journey.name);
        throw new Error(
          `The app of ${member.name} in journey ${journey.name} did not build:\n${tailOf(built.out, 40)}`,
        );
      }
      if (img) await removeSupersededImages(img);
    }

    const infrastructure = ['dns', 'edge', ...planned.dependencies.map((d) => d.name)];
    const started = await compose(state, ['up', '-d', '--remove-orphans', ...infrastructure], live);
    if (started.code !== 0) {
      lastError = started.out;
      await journeyDown(reportsDir, journey.name);
      mkdirSync(dir, { recursive: true });
      if (/overlap|address already in use|port is already allocated|Pool overlaps/i.test(started.out)) continue;
      throw new Error(`The environment of journey ${journey.name} did not start:\n${tailOf(started.out, 30)}`);
    }

    try {
      await until(30, `journey ${journey.name} edge at ${state.edgeApi}`, () => httpOk(`${state.edgeApi}/version`));
      await waitAndSetUpDependencies(planned.dependencies, planned.migrations, state, live);

      // Start member apps in topological waves (providers before consumers) and wait until every app is healthy.
      const waves = startupWaves(
        journey.members.map((m) => m.name),
        journey.wiring,
      );
      for (const wave of waves) {
        const services = wave.map((name) => planned.members[name].composeName);
        const up = await compose(state, ['up', '-d', '--no-deps', ...services], live);
        if (up.code !== 0) {
          throw new Error(
            `Member app(s) ${wave.join(', ')} of journey ${journey.name} did not start:\n${tailOf(up.out, 30)}`,
          );
        }
        await Promise.all(
          wave.map((name) => {
            const pm = planned.members[name];
            return until(180, `${name} at ${pm.appHealthUrl}`, () => healthOkClose(pm.appHealthUrl));
          }),
        );
      }

      const addresses = await collectAddresses(state);
      // Record Toxiproxy byte counters right after health checks so startup probes never count as test traffic.
      const edgeBaseline = await fetchRawEdgeBytes(state.edgeApi, trackedProxyNames(state));
      const meta: JourneyRuntimeMeta = {
        addresses,
        serviceMember: planned.serviceMember,
        edgeBaseline,
        builtImages,
      };
      writeFileSync(runtimeMetaPath(composeFile), JSON.stringify(meta, null, 2));
      return state;
    } catch (error) {
      const logs = await compose(state, ['logs', '--no-color', '--tail', '40']);
      await journeyDown(reportsDir, journey.name);
      throw new Error(`${(error as Error).message}\n${tailOf(logs.out, 60)}`, { cause: error });
    }
  }

  throw new Error(
    `The environment of journey ${journey.name} did not start after 3 attempts:\n${tailOf(lastError, 30)}`,
  );
}

/** Removes the journey's containers, networks and volumes; also finds a run whose state file is gone (by label). */
export async function journeyDown(reportsDir: string, journey: string, live = false): Promise<boolean> {
  const state = readJourneyState(reportsDir, journey);
  const prefix = `vgate-j-${journey.toLowerCase()}-`;
  const orphans = (await labelledProjectsBy(journeyLabels(reportsDir, journey), prefix)).filter(
    (p) => p !== state?.project,
  );
  for (const project of orphans) await removeProject(project, live);

  if (!state) {
    rmSync(journeyEnvDir(reportsDir, journey), { recursive: true, force: true });
    return orphans.length > 0;
  }

  const meta = readRuntimeMeta(state.composeFile);
  if (existsSync(state.composeFile)) {
    await compose(state, ['--profile', 'tools', 'down', '--volumes', '--remove-orphans', '--timeout', '5'], live);
  } else {
    await removeProject(state.project, live);
  }
  for (const img of meta?.builtImages ?? []) await removeSupersededImages(img);
  rmSync(journeyStatePath(reportsDir, journey), { force: true });
  rmSync(journeyEnvDir(reportsDir, journey), { recursive: true, force: true });
  return true;
}

/** The state of the journey's running environment, or undefined. */
export function readJourneyState(reportsDir: string, journey: string): JourneyEnvState | undefined {
  const file = journeyStatePath(reportsDir, journey);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<JourneyEnvState>;
    if (parsed?.schema !== 'vgate.journey-env/1') return undefined;
    return parsed as JourneyEnvState;
  } catch {
    return undefined;
  }
}

/** Status of the journey's running containers, mirroring framework/env/lifecycle.ts `envStatus`. */
export async function journeyStatus(reportsDir: string, journey: string): Promise<EnvStatus> {
  const state = readJourneyState(reportsDir, journey);
  if (!state) return { up: false, containers: [] };
  return statusOfProject(state);
}

/**
 * Bytes each edge proxy carried since the environment started (both directions), keyed by proxy name: every wiring
 * edge, and the front proxy of every member's app (`<member>-app`, the tests' way in). From the edge's own counters.
 */
export async function journeyEdgeBytes(state: JourneyEnvState): Promise<Record<string, number>> {
  const names = trackedProxyNames(state);
  const raw = await fetchRawEdgeBytes(state.edgeApi, names);
  const baseline = readRuntimeMeta(state.composeFile)?.edgeBaseline ?? {};
  const out: Record<string, number> = {};
  for (const name of names) {
    out[name] = Math.max(0, (raw[name] ?? 0) - (baseline[name] ?? 0));
  }
  return out;
}

function memberForService(
  from: string,
  serviceMember: Record<string, string | null>,
  state: JourneyEnvState,
): string | null {
  if (from in serviceMember) return serviceMember[from];
  if (from === 'dns' || from === 'edge') return null;
  if (from.endsWith('-app')) {
    const candidate = from.slice(0, -'-app'.length);
    if (candidate in state.members) return candidate;
  }
  return null;
}

/** Every name a container of the journey tried to resolve outside it, with the member (or dependency) that asked. */
export async function journeyOutbound(state: JourneyEnvState): Promise<Array<Outbound & { member: string | null }>> {
  const meta = readRuntimeMeta(state.composeFile);
  const liveAddresses = await collectAddresses(state);
  const addresses: Record<string, string> = { ...(meta?.addresses ?? {}), ...liveAddresses };
  const serviceMember: Record<string, string | null> = meta?.serviceMember ?? {};
  const logs = await compose(state, ['logs', '--no-color', '--no-log-prefix', 'dns']);
  const own = [
    ...new Set([
      'edge',
      'dns',
      ...Object.values(addresses),
      ...Object.keys(serviceMember),
      ...Object.keys(state.members).map((m) => `${m}-app`),
    ]),
  ];
  return parseOutbound(logs.out, addresses, own).map((entry) => ({
    ...entry,
    member: memberForService(entry.from, serviceMember, state),
  }));
}
