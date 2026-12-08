/**
 * The Playwright projects a service's tests run in. An API service has `api` and `faults`. A UI service has one main
 * project per browser of `ui.browsers`, named after the browser (`chromium`, `firefox`, `webkit`), and one faults project
 * per browser (`faults-chromium`, ...), each driving its own engine: every test runs once in each, the JUnit name of a
 * test carries the browser (`[webkit] [UI-SIGNIN-200] ...`, playwright.config.ts), and each browser has its own visual
 * baselines. They come from the service's own service.yaml through the runtime's config, never from the tests under
 * judgement, so a pull request cannot drop a browser by editing a test.
 *
 * Everything that runs tests by project name takes the names from here (`mainProjectArgs`), never a literal.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { parseUi, type BrowserName } from './config.ts';

export interface ProjectDef {
  name: string;
  testIgnore?: string;
  testMatch?: string;
  dependencies?: string[];
  fullyParallel?: boolean;
  snapshotPathTemplate?: string;
  use?: { browserName: BrowserName };
}

type UiBrowsers = { browsers: readonly BrowserName[] };

/** Where a visual baseline lives: per platform (fonts), and for a UI service per browser (rendering). */
export function snapshotPathTemplate(browser?: BrowserName): string {
  return browser
    ? `{testDir}/__screenshots__/{platform}/${browser}/{testFilePath}/{arg}{ext}`
    : '{testDir}/__screenshots__/{platform}/{testFilePath}/{arg}{ext}';
}

/** The browser a project drives, from its name (`webkit`, `faults-webkit`); undefined for `api`, `faults`, `journey`. */
export function browserOfProject(name: string): BrowserName | undefined {
  const hit = /^(?:faults-)?(chromium|firefox|webkit)$/.exec(name);
  return hit ? (hit[1] as BrowserName) : undefined;
}

/** The projects of the main suite: `api`, or one per declared browser for a UI service. */
export function apiProjects(ui?: UiBrowsers): ProjectDef[] {
  if (!ui) return [{ name: 'api', testIgnore: '**/faults/**' }];
  return ui.browsers.map((browserName) => ({
    name: browserName,
    testIgnore: '**/faults/**',
    snapshotPathTemplate: snapshotPathTemplate(browserName),
    use: { browserName },
  }));
}

/**
 * The dependency-fault projects: `faults`, or `faults-<browser>` per declared browser for a UI service, each in its
 * browser and after that browser's main project. They pause shared containers, so they never run beside other tests.
 */
export function faultsProjects(ui?: UiBrowsers): ProjectDef[] {
  const base = { testMatch: '**/faults/**/*.spec.ts', fullyParallel: false };
  if (!ui) return [{ name: 'faults', ...base, dependencies: ['api'] }];
  return ui.browsers.map((browserName) => ({
    name: `faults-${browserName}`,
    ...base,
    dependencies: [browserName],
    snapshotPathTemplate: snapshotPathTemplate(browserName),
    use: { browserName },
  }));
}

/** `--project <name>` for each. */
export const projectArgs = (names: readonly string[]): string[] => names.flatMap((name) => ['--project', name]);

/**
 * The `ui:` block of a service directory's service.yaml, parsed as the runtime does. Throws when it cannot be read or
 * does not parse: a caller that cannot tell which projects to run must not guess.
 */
export function serviceUi(serviceDir: string): ReturnType<typeof parseUi> {
  const file = join(serviceDir, 'service.yaml');
  if (!existsSync(file)) throw new Error(`${file} does not exist`);
  const raw = parse(readFileSync(file, 'utf8')) as { ui?: unknown } | null;
  return parseUi(raw?.ui, `${file} ui`);
}

/** The `--project` arguments that run a service's main suite (api, or one project per declared browser). */
export function mainProjectArgs(serviceDir: string): string[] {
  return projectArgs(apiProjects(serviceUi(serviceDir)).map((p) => p.name));
}

/** The `[browser] ` prefix JUnit puts before a test's title (Playwright's includeProjectInTestName). */
export const browserPrefix = (browser: string): string => `[${browser}] `;

/** Both projects of a browser put their own prefix: `[webkit] ` for the main suite, `[faults-webkit] ` for faults. */
export const browserPrefixes = (browser: string): string[] => [
  browserPrefix(browser),
  browserPrefix(`faults-${browser}`),
];
