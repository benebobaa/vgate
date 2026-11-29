/**
 * Which changed files can change how a service behaves at run time: its CPU, memory, handles and latency. Broader than
 * what `vgate mutate` can plant bugs in (mutationSources): a dependency bump (go.sum, requirements.txt), a Dockerfile,
 * a migration that drops an index, a config file or a deleted module are exactly how leaks and slowdowns arrive, and
 * none of them is mutable source. `vgate resources` (not-applicable when this is empty; which files of the service's
 * directory the base keeps as its own) and `vgate decide` (when to require its evidence) both use it, so they can
 * never disagree. When unsure, a file counts: a needless measurement costs minutes, a skipped one lets a leak merge.
 */
import type { ProjectConfig } from '../framework/project.ts';
import type { ChangeSet } from './affected.ts';
import { matchesGlob } from './glob.ts';

/** Prose: Markdown-like files, wherever they are. Never by directory (`docs/docs.go` is compiled in), never `.txt`. */
const PROSE_FILE = /\.(md|mdx|markdown|rst|adoc)$/i;
/**
 * Test code only where the toolchain itself keeps it out of the build: Go's `_test.go`, files in `__tests__/`, and the
 * JavaScript/TypeScript `.test.`/`.spec.` suffixes. Other languages' conventions (`ab_test.py`, `LoadTest.java`,
 * `split_test.rb`) are also legitimate app names, and a miss here lets a leak merge unmeasured, so they count.
 */
const TEST_CODE = /_test\.go$|(^|\/)__tests__\/|\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

/** A service directory's verification subdirectories: the tests and what only they use. */
const VERIFICATION_DIRS = new Set(['tests', 'support', 'deps', 'perf', 'generated', 'node_modules']);
/**
 * A service directory's own top-level verification files: its config, contract, plan, registries, seed data and
 * notes. Everything else at its top level (a Dockerfile, package.json, go.mod, main.go, stack.sh) is the app's.
 */
const VERIFICATION_FILE =
  /^(service\.ya?ml|openapi\.(ya?ml|json)|asyncapi\.(ya?ml|json)|inventory\.ya?ml|known-failures\.ya?ml|incidents\.ya?ml|seed[^/]*|tsconfig\.json|[^/]*\.(md|mdx|markdown|rst|adoc))$/i;

/**
 * Whether a path relative to a service's directory (`tests/a.spec.ts`, `Dockerfile`, `app/server.ts`) is the app's
 * own (true) or the service's verification (false). The base side of `vgate resources` keeps its own copy of the
 * app's files and takes HEAD's verification files.
 */
export function isServiceAppPath(relative: string): boolean {
  const parts = relative.split('/');
  if (parts.length === 1) return !VERIFICATION_FILE.test(parts[0]);
  return !VERIFICATION_DIRS.has(parts[0]);
}

/**
 * The changed files (top-relative, deletions included) that can affect the running service `svc`. With `paths:`, the
 * files those globs match; without, every file outside the services directory. Inside the services directory, the
 * service's own app files (isServiceAppPath) and whatever `paths:` names; never another service's files. Prose and
 * unambiguous test code never count; everything else (dependencies, build files, migrations, config) does.
 */
export function resourceSources(
  project: Pick<ProjectConfig, 'servicesDirName'>,
  change: Pick<ChangeSet, 'prefix' | 'files'>,
  svc: { name: string; paths?: string[] },
): string[] {
  const servicesDir = `${change.prefix}${project.servicesDirName}/`;
  const own = `${servicesDir}${svc.name}/`;
  const declared = (file: string) => (svc.paths ?? []).some((glob) => matchesGlob(file, glob));
  return change.files.filter((file) => {
    if (PROSE_FILE.test(file) || TEST_CODE.test(file)) return false;
    if (declared(file)) return true;
    if (file.startsWith(own)) return isServiceAppPath(file.slice(own.length));
    if (file.startsWith(servicesDir)) return false;
    return svc.paths === undefined;
  });
}
