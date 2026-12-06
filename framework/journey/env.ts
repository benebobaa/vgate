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
import type { Outbound } from '../env/lifecycle.ts';
import type { Values } from '../env/placeholders.ts';
import type { JourneyConfig } from './config.ts';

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

/** `<reports>/env/journey-<name>.json`: what the journey fixtures read to resolve each member's placeholders. */
export const journeyStatePath = (reportsDir: string, journey: string) => `${reportsDir}/env/journey-${journey}.json`;

const notYet = (what: string) => new Error(`${what} is not implemented yet (framework/journey/env.ts)`);

/** Starts the journey's sealed environment from nothing (never adopts one); removes everything started on failure. */
export function journeyUp(options: JourneyEnvOptions): Promise<JourneyEnvState> {
  void options;
  return Promise.reject(notYet('journeyUp'));
}

/** Removes the journey's containers, networks and volumes; also finds a run whose state file is gone (by label). */
export function journeyDown(reportsDir: string, journey: string, live = false): Promise<boolean> {
  void reportsDir;
  void journey;
  void live;
  return Promise.reject(notYet('journeyDown'));
}

/** The state of the journey's running environment, or undefined. */
export function readJourneyState(reportsDir: string, journey: string): JourneyEnvState | undefined {
  void reportsDir;
  void journey;
  throw notYet('readJourneyState');
}

/**
 * Bytes each edge proxy carried since the environment started (both directions), keyed by proxy name: every wiring
 * edge, and the front proxy of every member's app (`<member>-app`, the tests' way in). From the edge's own counters.
 */
export function journeyEdgeBytes(state: JourneyEnvState): Promise<Record<string, number>> {
  void state;
  return Promise.reject(notYet('journeyEdgeBytes'));
}

/** Every name a container of the journey tried to resolve outside it, with the member (or dependency) that asked. */
export function journeyOutbound(state: JourneyEnvState): Promise<Array<Outbound & { member: string | null }>> {
  void state;
  return Promise.reject(notYet('journeyOutbound'));
}
