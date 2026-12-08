import { incidentCoverage, type Incident, type IncidentState } from '../incidents.ts';
import { browserPrefixes } from './projects.ts';

/**
 * Plan coverage of a UI service: every scenario of its inventory.yaml has a test the run collected (by its id in the
 * title). A UI service with no contract has no documented responses to cover; its plan is the whole expectation.
 */

/** Every `scenarios: [{ id }]` id anywhere in the plan (pages, flows, conventions). */
export function scenarioIds(node: unknown): string[] {
  const walk = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.flatMap(walk);
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([key, child]) =>
      key === 'scenarios' && Array.isArray(child)
        ? child.flatMap((s: unknown) =>
            s && typeof s === 'object' && typeof (s as { id?: unknown }).id === 'string'
              ? [(s as { id: string }).id, ...walk(s)]
              : [],
          )
        : walk(child),
    );
  };
  return [...new Set(walk(node))];
}

/** The planned ids no collected test title names (a whole id: `UI-A` is not tested by a `[UI-A-B]` test). */
export function untestedScenarios(ids: readonly string[], titles: readonly string[]): string[] {
  const text = titles.join('\n');
  const escape = (id: string) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return ids.filter((id) => !new RegExp(`(?<![A-Za-z0-9-])${escape(id)}(?![A-Za-z0-9-])`).test(text));
}

/** A collected test as JUnit reports it: its title (`[webkit] [UI-A] ...`) and what became of it. */
export interface CollectedTest {
  title: string;
  result: 'pass' | 'fail' | 'skipped';
}

/**
 * The browsers each planned id has no test in: a scenario is covered only when a test of it ran in EVERY declared
 * browser (a test the browser skipped did not run; a title without the browser's prefix is not that browser's). Ids
 * covered everywhere are absent from the result.
 */
export function untestedByBrowser(
  ids: readonly string[],
  tests: readonly CollectedTest[],
  browsers: readonly string[],
): Record<string, string[]> {
  const ran = new Map(
    browsers.map((browser) => [
      browser,
      tests
        .filter((t) => t.result !== 'skipped' && browserPrefixes(browser).some((prefix) => t.title.startsWith(prefix)))
        .map((t) => t.title),
    ]),
  );
  const out: Record<string, string[]> = {};
  for (const id of ids) {
    const missing = browsers.filter((browser) => untestedScenarios([id], ran.get(browser) ?? []).length > 0);
    if (missing.length > 0) out[id] = missing;
  }
  return out;
}

export interface UiCoverage {
  /**
   * Planned scenario ids no collected test names; with several browsers one entry per id that lacks a test in some of
   * them (`UI-A [webkit, firefox]`, or the bare id when no browser has one).
   */
  untested: string[];
  /** Per planned id, the browsers it has no test in (only when the plan is judged per browser). */
  untestedIn?: Record<string, string[]>;
  /** Every incident with its state, as the contract coverage report keeps them. */
  incidents: IncidentState[];
  /** The incidents not guarded by a scenario and a collected test: each one fails the coverage step. */
  unguarded: IncidentState[];
}

/**
 * The whole coverage judgement of a UI service: the plan's scenarios, and every incident that escaped to production
 * guarded exactly as for an API service (framework/incidents.ts), so a UI service cannot drop the learning loop.
 */
export function uiCoverage(
  ids: readonly string[],
  titles: readonly string[],
  incidents: Incident[],
  perBrowser?: { tests: readonly CollectedTest[]; browsers: readonly string[] },
): UiCoverage {
  const states = incidentCoverage(incidents, new Set(ids), titles.join('\n'));
  const untestedIn = perBrowser ? untestedByBrowser(ids, perBrowser.tests, perBrowser.browsers) : undefined;
  return {
    untested: untestedIn
      ? Object.entries(untestedIn).map(([id, missing]) =>
          missing.length === perBrowser!.browsers.length ? id : `${id} [${missing.join(', ')}]`,
        )
      : untestedScenarios(ids, titles),
    ...(untestedIn ? { untestedIn } : {}),
    incidents: states,
    unguarded: states.filter((i) => i.state === 'no-scenario' || i.state === 'no-test'),
  };
}
