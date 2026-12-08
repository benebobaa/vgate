/**
 * Guard rule `invariants-changed` (docs/invariants.md, docs/guard.md): compares `<service>/invariants.yaml`, and what
 * its dependencies point at in `<service>/service.yaml`, between base and head. An agent may add invariants where they
 * run on vgate's own disposable data; it cannot make the data checks easier to pass, or point them at shared data,
 * without a person seeing it.
 *
 * Needs a human:
 * - an invariant is removed (or the file is deleted, which removes them all);
 * - an existing invariant's `dependency`, `query` or `timeoutMs` changes (the effective timeout: a missing value is
 *   the default);
 * - the head file does not parse or validate (a gate on a file it cannot read is a gate that checks nothing);
 * - an invariant is ADDED whose dependency resolves in any non-disposable environment of the service: it would run
 *   against shared data (staging, production), and a query nobody reviewed would read it;
 * - what an invariant's dependency resolves to changes in any environment: its `db` url or schema, the
 *   `dependencies` entry, the declared dependency (kind, options), or the app's variable that maps to that database
 *   (an invariant that still passes against a database the app no longer writes to checks nothing).
 *
 * Info: a new invariant in a service whose environments are all disposable, a new file of such invariants, a
 * `description` edit, an unreadable base file whose head is valid.
 *
 * Pure function over the file texts, like the other rules in `cli/guard.ts`.
 */
import { parse } from 'yaml';
import { parseInvariants, type Invariant } from '../framework/invariants/config.ts';
import { ADAPTERS } from '../framework/invariants/adapters.ts';
import { isSealed, resolveTarget } from '../framework/invariants/runner.ts';
import type { ServiceConfig } from '../framework/config.ts';
import type { RuleOutcome } from './guard.ts';

const RULE = 'invariants-changed' as const;

const lines = (text: string) => text.replace(/\r\n/g, '\n').trim();

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);
const record = (value: unknown): Raw => (isRecord(value) ? value : {});

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${key}:${stable(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

/** A service.yaml as the pieces `resolveTarget` reads; `unreadable` when it exists but does not parse. */
type Service = { doc: Raw } | 'unreadable';

function service(text: string | undefined): Service {
  if (text === undefined) return { doc: {} };
  try {
    return { doc: record(parse(text)) };
  } catch {
    return 'unreadable';
  }
}

type Source = Pick<ServiceConfig, 'env' | 'environment'>;

/** What `resolveTarget` and `isSealed` see for `environments.<name>`, built from the raw YAML. */
function sourceOf(doc: Raw, name: string): Source {
  const env = record(record(doc.environments)[name]);
  const declared = isRecord(doc.environment) ? doc.environment : undefined;
  return {
    env: {
      name,
      disposable: env.disposable === true,
      db: isRecord(env.db) ? (env.db as { url: string; schema?: string }) : undefined,
      dependencies: isRecord(env.dependencies) ? (env.dependencies as never) : undefined,
    },
    environment:
      declared === undefined
        ? undefined
        : ({
            sealed: declared.sealed !== false,
            app: record(declared.app),
            dependencies: Object.fromEntries(
              Object.entries(record(declared.dependencies)).map(([key, dep]) => [key, { kind: record(dep).kind }]),
            ),
          } as unknown as Source['environment']),
  } as unknown as Source;
}

/**
 * Everything that decides which database `dependency` is in environment `name` and what a run may show of it, as one
 * string; undefined when it does not resolve there.
 */
function fingerprint(doc: Raw, name: string, dependency: string): string | undefined {
  const source = sourceOf(doc, name);
  let target;
  try {
    target = resolveTarget(source, dependency, ADAPTERS, { lenient: true });
  } catch {
    return undefined;
  }
  const env = record(record(doc.environments)[name]);
  const declared = record(record(doc.environment).dependencies);
  const app = record(record(doc.environment).app);
  const referenced = [...target.url.matchAll(/\{([A-Za-z0-9_-]+)\.[A-Za-z0-9_.-]+\}/g)].map((m) => m[1]);
  return stable({
    target,
    disposable: env.disposable === true,
    sealed: isSealed(source),
    entry: record(env.dependencies)[dependency],
    declared: declared[dependency],
    db: env.db,
    referenced: referenced.map((ref) => ({
      ref,
      dependency: declared[ref],
      appEnv: Object.entries(record(app.env)).filter(
        ([, value]) => typeof value === 'string' && value.includes(`{${ref}.`),
      ),
    })),
    appCommand: app.command,
  });
}

const environmentsOf = (doc: Raw) => Object.keys(record(doc.environments));

export function invariantsRule(
  file: string,
  base: string | undefined,
  head: string | undefined,
  baseService?: string,
  headService?: string,
): RuleOutcome {
  const result: RuleOutcome = { findings: [], info: [] };
  const find = (detail: string) => result.findings.push({ rule: RULE, file, detail });
  const note = (detail: string) => result.info.push({ rule: RULE, file, detail });
  if (base === undefined && head === undefined) return result;

  let before: Invariant[] | undefined;
  let baseProblem: string | undefined;
  if (base !== undefined) {
    try {
      before = parseInvariants(base, file);
    } catch (error) {
      baseProblem = (error as Error).message.split('\n')[0];
    }
  }
  let after: Invariant[] | undefined;
  if (head !== undefined) {
    try {
      after = parseInvariants(head, file);
    } catch (error) {
      find(`invariants.yaml no longer parses or validates: ${(error as Error).message.split('\n')[0]}`);
    }
  }

  if (head === undefined) {
    find(
      before === undefined
        ? 'invariants.yaml deleted (the base file did not parse, so what it held is unknown)'
        : `invariants.yaml deleted: ${before.length} invariant${before.length === 1 ? '' : 's'} removed (${before.map((i) => i.id).join(', ')})`,
    );
    return result;
  }
  if (after === undefined) return result;

  const headDoc = service(headService);
  /** Where a new invariant would run against shared data, or a reason it cannot be told. */
  const shared = (dependency: string): string[] | string => {
    if (headDoc === 'unreadable') return 'service.yaml does not parse';
    return environmentsOf(headDoc.doc).filter(
      (name) =>
        record(record(headDoc.doc.environments)[name]).disposable !== true &&
        fingerprint(headDoc.doc, name, dependency) !== undefined,
    );
  };
  const added = (invariant: Invariant) => {
    const where = shared(invariant.dependency);
    if (typeof where === 'string')
      find(`invariant ${invariant.id} added, and ${where}: it cannot be told whether it would run against shared data`);
    else if (where.length > 0)
      find(
        `invariant ${invariant.id} added, and its dependency ${invariant.dependency} resolves in ${where.join(', ')}, ` +
          'which is not disposable: it would run against shared data, so a person approves the query',
      );
    else note(`invariant ${invariant.id} added`);
  };

  if (base === undefined) {
    const shown = after.filter((i) => {
      const where = shared(i.dependency);
      return typeof where === 'string' || where.length > 0;
    });
    if (shown.length === 0) note(`new invariants.yaml with ${after.length} invariant${after.length === 1 ? '' : 's'}`);
    else after.forEach(added);
    return result;
  }
  if (before === undefined) {
    note(`invariants.yaml did not parse at the base (${baseProblem ?? 'unknown'}); the head's ${after.length} are new`);
    for (const invariant of after) {
      const where = shared(invariant.dependency);
      if (typeof where === 'string' || where.length > 0) added(invariant);
    }
    return result;
  }

  const now = new Map(after.map((i) => [i.id, i]));
  for (const was of before) {
    const is = now.get(was.id);
    if (!is) {
      find(`invariant ${was.id} removed`);
      continue;
    }
    if (is.dependency !== was.dependency)
      find(`invariant ${was.id}: dependency changed ${was.dependency} -> ${is.dependency}`);
    if (lines(is.query) !== lines(was.query)) find(`invariant ${was.id}: query changed`);
    if (is.timeoutMs !== was.timeoutMs)
      find(`invariant ${was.id}: timeoutMs changed ${was.timeoutMs} -> ${is.timeoutMs}`);
    if (is.description !== was.description) note(`invariant ${was.id}: description edited`);
  }
  const had = new Set(before.map((i) => i.id));
  for (const is of after) if (!had.has(is.id)) added(is);

  // What each dependency points at, in every environment, base against head.
  const baseDoc = service(baseService);
  if (baseDoc === 'unreadable' || headDoc === 'unreadable') {
    if (baseService !== headService)
      find('service.yaml does not parse at the base or the head: where the invariants run cannot be compared');
    return result;
  }
  const envs = new Set([...environmentsOf(baseDoc.doc), ...environmentsOf(headDoc.doc)]);
  for (const dependency of new Set([...before, ...after].map((i) => i.dependency))) {
    const users = [...before, ...after].filter((i) => i.dependency === dependency).map((i) => i.id);
    for (const env of envs) {
      const was = fingerprint(baseDoc.doc, env, dependency);
      const is = fingerprint(headDoc.doc, env, dependency);
      if (was !== is && (was !== undefined || is !== undefined))
        find(
          `environment ${env}: what dependency ${dependency} resolves to changed (db url or schema, the dependencies ` +
            `entry, the declared dependency, or the app's variable that maps to it): invariants ${[...new Set(users)].join(', ')} would check another database`,
        );
    }
  }
  return result;
}
