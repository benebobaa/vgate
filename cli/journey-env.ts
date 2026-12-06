/**
 * `up`, `down`, `status` for a cross-service journey's sealed environment (`vgate up|down|status --journey <name>`),
 * mirroring cli/stack.ts for a single service. Wired into cli/main.ts by the judge builder.
 */
import type { EnvStatus } from '../framework/env/lifecycle.ts';
import { readJourney, type JourneyConfig } from '../framework/journey/config.ts';
import {
  journeyDown,
  journeyStatus,
  journeyUp,
  readJourneyState,
  type JourneyEnvOptions,
  type JourneyEnvState,
} from '../framework/journey/env.ts';
import type { ProjectConfig } from '../framework/project.ts';
import { CLI, EXIT, tail, type Result } from './output.ts';

export interface JourneyEnvOps {
  readJourney?: (root: string, name: string) => JourneyConfig;
  up?: (options: JourneyEnvOptions) => Promise<JourneyEnvState>;
  down?: (reportsDir: string, journey: string, live?: boolean) => Promise<boolean>;
  status?: (reportsDir: string, journey: string) => Promise<EnvStatus>;
  readState?: (reportsDir: string, journey: string) => JourneyEnvState | undefined;
}

export interface JourneyEnvCommandOptions {
  live?: boolean;
  /** Tests only: injectable lifecycle operations. */
  ops?: JourneyEnvOps;
}

/** Starts the journey's sealed environment (every member + wiring + shared dependencies). */
export async function journeyUpCommand(
  project: ProjectConfig,
  journeyName: string,
  options: JourneyEnvCommandOptions = {},
): Promise<Result> {
  const live = options.live === true;
  const load = options.ops?.readJourney ?? readJourney;
  const up = options.ops?.up ?? journeyUp;
  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

  try {
    const journey = load(project.root, journeyName);
    const state = await up({ journey, reportsDir: project.reportsDir, projectRoot: project.root, live });
    const memberCount = Object.keys(state.members).length;
    const edgeCount = state.edges.length;
    return {
      command: 'up',
      ok: true,
      exitCode: EXIT.ok,
      summary: `${journeyName}: sealed journey environment ${state.project} up in ${elapsed()} (${memberCount} members, ${edgeCount} edges)`,
      data: {
        journey: journeyName,
        action: 'up',
        project: state.project,
        runId: state.runId,
        sealed: true,
        members: state.members,
        edges: state.edges,
        edgeApi: state.edgeApi,
      },
      next: [`${CLI} gate --journey ${journeyName}`, `${CLI} down --journey ${journeyName}`],
    };
  } catch (error) {
    const message = (error as Error).message;
    return {
      command: 'up',
      ok: false,
      exitCode: EXIT.notReady,
      summary: `${journeyName}: up failed: ${(message.split('\n')[0] ?? '').slice(0, 300)}`,
      data: { journey: journeyName, action: 'up', error: tail(message, 60) },
      next: [`${CLI} doctor`],
      text: live ? [] : tail(message, 60),
    };
  }
}

/** Stops and removes the journey's sealed environment (containers, networks, volumes, and labelled orphans). */
export async function journeyDownCommand(
  project: ProjectConfig,
  journeyName: string,
  options: JourneyEnvCommandOptions = {},
): Promise<Result> {
  const live = options.live === true;
  const down = options.ops?.down ?? journeyDown;
  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

  try {
    const removed = await down(project.reportsDir, journeyName, live);
    return {
      command: 'down',
      ok: true,
      exitCode: EXIT.ok,
      summary: removed
        ? `${journeyName}: journey environment removed (containers, networks, volumes) in ${elapsed()}`
        : `${journeyName}: no journey environment of this project was running`,
      data: { journey: journeyName, action: 'down', removed },
      next: [],
    };
  } catch (error) {
    const message = (error as Error).message;
    return {
      command: 'down',
      ok: false,
      exitCode: EXIT.notReady,
      summary: `${journeyName}: down failed: ${(message.split('\n')[0] ?? '').slice(0, 300)}`,
      data: { journey: journeyName, action: 'down', error: tail(message, 60) },
      next: [`${CLI} doctor`],
      text: live ? [] : tail(message, 60),
    };
  }
}

/** Reports whether the journey's sealed environment is up, its containers, members, edges and edge API. */
export async function journeyStatusCommand(
  project: ProjectConfig,
  journeyName: string,
  options: JourneyEnvCommandOptions = {},
): Promise<Result> {
  const statusFn = options.ops?.status ?? journeyStatus;
  const readStateFn = options.ops?.readState ?? readJourneyState;

  try {
    const status = await statusFn(project.reportsDir, journeyName);
    const state = readStateFn(project.reportsDir, journeyName);
    return {
      command: 'status',
      ok: true,
      exitCode: EXIT.ok,
      summary: `${journeyName}: ${status.up ? `UP (${status.project})` : 'DOWN'}`,
      data: {
        journey: journeyName,
        action: 'status',
        up: status.up,
        project: status.project,
        containers: status.containers,
        members: state?.members ?? {},
        edges: state?.edges ?? [],
        edgeApi: state?.edgeApi ?? null,
      },
      next: status.up ? [] : [`${CLI} up --journey ${journeyName}`],
      text: status.containers.map((c) => `${c.state.padEnd(8)}  ${c.service}`),
    };
  } catch (error) {
    const message = (error as Error).message;
    return {
      command: 'status',
      ok: false,
      exitCode: EXIT.notReady,
      summary: `${journeyName}: status failed: ${(message.split('\n')[0] ?? '').slice(0, 300)}`,
      data: { journey: journeyName, action: 'status', error: tail(message, 60) },
      next: [`${CLI} doctor`],
      text: tail(message, 60),
    };
  }
}
