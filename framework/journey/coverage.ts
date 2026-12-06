/**
 * Cross-service journey coverage check (docs/journeys.md, step "coverage"):
 * - Sealed runs: every wiring edge's proxy (`<from>-<dependency>`) carried > 0 bytes during THIS run (else
 *   `UNEXERCISED <from> -> <to>`), and every member was called: its front proxy (`<member>-app`) or a wiring edge into
 *   it carried > 0 bytes (else `UNCALLED <member>`).
 * - Shared runs: edges carry `bytes: null` and byte checks do not apply.
 * - Both: acceptance criteria under `<journey>/criteria/` are judged from `<reports>/junit/playwright-journey.xml`
 *   written in THIS run via `framework/criteria-evidence.ts` `writeCriteriaEvidence`; unknown criterion ids fail.
 */
import { join } from 'node:path';
import { headCommit, runFromEnv, writeCriteriaEvidence, type CriteriaEvidence } from '../criteria-evidence.ts';
import type { JourneyConfig } from './config.ts';

export const JOURNEY_JUNIT_REL = join('junit', 'playwright-journey.xml');

export interface EdgeTraffic {
  from: string;
  dependency: string;
  to: string;
  proxy: string;
  /** Bytes carried during this run, or null on a shared environment. */
  bytes: number | null;
}

export interface JourneyCoverageOptions {
  journey: JourneyConfig;
  projectRoot: string;
  reportsDir: string;
  sealed: boolean;
  /** Sealed only: proxy name -> bytes carried since the sealed environment started. */
  edgeBytes?: Record<string, number>;
  /** ISO start time of THIS run; defaults to `runFromEnv().runStarted`. */
  runStarted?: string;
  /** Whether THIS run included the test step; defaults to `runFromEnv().testsRan`. */
  testsRan?: boolean;
  /** Full commit SHA or null; defaults to `headCommit(projectRoot)`. */
  commit?: string | null;
  /** Optional process env for `runFromEnv` when `runStarted`/`testsRan` are omitted. */
  env?: NodeJS.ProcessEnv;
}

export interface JourneyCoverageResult {
  edges: EdgeTraffic[];
  unexercised: Array<{ from: string; dependency: string; to: string; proxy: string }>;
  uncalled: string[];
  criteria: CriteriaEvidence | undefined;
  lines: string[];
  failed: boolean;
}

function wholeBytes(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** Evaluates edge traffic, member front-proxy traffic (sealed only) and acceptance criteria for this run. */
export function checkJourneyCoverage(options: JourneyCoverageOptions): JourneyCoverageResult {
  const { journey, projectRoot, reportsDir, sealed } = options;
  const fromEnv = runFromEnv(options.env);
  const runStarted = options.runStarted !== undefined ? options.runStarted : fromEnv.runStarted;
  const testsRan = options.testsRan !== undefined ? options.testsRan : fromEnv.testsRan;
  const commit = options.commit !== undefined ? options.commit : headCommit(projectRoot);

  // Fail closed: traffic counters only count when this run actually executed the test step.
  const counters = sealed && testsRan ? (options.edgeBytes ?? {}) : {};

  const edges: EdgeTraffic[] = [];
  const unexercised: JourneyCoverageResult['unexercised'] = [];
  const uncalled: string[] = [];
  const lines: string[] = [];

  if (sealed) {
    for (const edge of journey.wiring) {
      const proxy = `${edge.from}-${edge.dependency}`;
      const bytes = wholeBytes(counters[proxy]);
      edges.push({ from: edge.from, dependency: edge.dependency, to: edge.to, proxy, bytes });
      if (bytes <= 0) {
        unexercised.push({ from: edge.from, dependency: edge.dependency, to: edge.to, proxy });
        lines.push(`UNEXERCISED  ${edge.from} -> ${edge.to}`);
      }
    }
    // A member is called when the tests reached it directly (its front proxy) or another member reached it over a
    // wiring edge: a provider only other members call (payments behind orders) is still exercised.
    const reachedByEdge = new Set(edges.filter((edge) => (edge.bytes ?? 0) > 0).map((edge) => edge.to));
    for (const member of journey.members) {
      const proxy = `${member.name}-app`;
      const bytes = wholeBytes(counters[proxy]);
      if (bytes <= 0 && !reachedByEdge.has(member.name)) {
        uncalled.push(member.name);
        lines.push(`UNCALLED  ${member.name}`);
      }
    }
  } else {
    for (const edge of journey.wiring) {
      const proxy = `${edge.from}-${edge.dependency}`;
      edges.push({ from: edge.from, dependency: edge.dependency, to: edge.to, proxy, bytes: null });
    }
  }

  const criteria = writeCriteriaEvidence({
    service: { name: journey.name, dir: journey.dir },
    projectRoot,
    reportsDir,
    junitFiles: [join(reportsDir, JOURNEY_JUNIT_REL)],
    runStarted,
    testsRan,
    commit,
  });

  if (criteria) {
    for (const problem of criteria.problems) lines.push(`CRITERIA FILE  ${problem}`);
    for (const failure of criteria.judgement.failures) lines.push(`CRITERION  ${failure}`);
  }

  const failed = unexercised.length > 0 || uncalled.length > 0 || criteria?.failed === true;
  return { edges, unexercised, uncalled, criteria, lines, failed };
}
