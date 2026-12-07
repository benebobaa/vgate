/**
 * A cross-service journey's `journey.yaml` (docs/journeys.md): a directory in `<servicesDir>` with a `journey.yaml`
 * instead of a `service.yaml`. Parsing and every rule that needs no Docker live here, so they are self-tested; the
 * sealed environment (framework/journey/env.ts), the journey gate (cli/journey-gate.ts) and the guard read it.
 *
 * Every problem is collected and reported at once, in plain words; a journey with any problem is refused whole.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { loadService, parseAllowWrites, type SeededUser, type ServiceConfig } from '../config.ts';
import { parseEnvironment, type EnvironmentDecl } from '../env/declare.ts';
import { readProject } from '../project.ts';
import { JOURNEY_NAME, RELEASE_DIGEST } from '../../packages/schema/journey.ts';
import { JUDGE_SECRET, withoutJudgeSecrets } from '../../packages/verification/secrets.ts';

export const JOURNEY_FILE = 'journey.yaml';
/** The environment name of the sealed run. */
export const LOCAL = 'local';
/** Dependency kinds a wiring edge may replace: an HTTP stub of a sibling. */
export const WIRABLE_KINDS = ['wiremock'] as const;
/** A pinned image: `<repository>@sha256:<64 hex>` (a tag may come before the digest). */
const PINNED = /^[^\s@]+@(sha256:[0-9a-f]{64})$/;
const ENV_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export class JourneyConfigError extends Error {
  constructor(
    readonly journey: string,
    readonly problems: string[],
  ) {
    super(`journey ${journey}: ${problems.length} problem(s)\n  ${problems.join('\n  ')}`);
  }
}

export interface JourneyMember {
  name: string;
  /** The project's service, or null for a member from outside the project. */
  service: string | null;
  /** The in-project service's config (environment `local`); null for an external member. */
  config: ServiceConfig | null;
  /** The sealed environment of this member: its service.yaml `environment`, or the external declaration. */
  environment: EnvironmentDecl;
  /** An external member's pinned image and its digest; null for an in-project member (built from the code). */
  image: string | null;
  digest: string | null;
  /** The member's own contract (absolute path), when it has one: the provider side of the wiring check. */
  specPath: string | null;
}

export interface WiringEdge {
  /** The consumer member. */
  from: string;
  /** The consumer's dependency (an HTTP stub) the edge replaces. */
  dependency: string;
  /** The provider member. */
  to: string;
  /** The consumer's vendored copy of the provider's contract (absolute path), from its stub's `contract:`; null if none. */
  consumerContract: string | null;
}

export interface SharedGroup {
  /** `<member>.<dependency>` entries one container serves. */
  entries: Array<{ member: string; dependency: string }>;
  kind: string;
}

export interface SharedMemberEnv {
  baseUrl: string;
  users: Record<string, SeededUser>;
  /** A path that answers the deployed build's digest (JSON `{ "digest": … }` or the digest as text). */
  versionPath?: string;
  /**
   * Non-read-only operations the journey may send to this member on this shared environment (`METHOD /path/template`
   * or `/path/template`, same grammar as service.yaml `allowWrites`, docs/after-deploy.md). Every other write is
   * refused by the write guard before leaving the machine.
   */
  allowWrites?: string[];
}

export interface JourneyEnvironment {
  name: string;
  /** `local` only: the sealed run. */
  sealed: boolean;
  /** Shared environments only: how the tests reach each member there. */
  members: Record<string, SharedMemberEnv>;
}

export interface JourneyConfig {
  name: string;
  title: string;
  /** Absolute path of `<servicesDir>/<name>`. */
  dir: string;
  members: JourneyMember[];
  wiring: WiringEdge[];
  shared: SharedGroup[];
  environments: Record<string, JourneyEnvironment>;
}

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);

/** The project's journeys: directories of `<servicesDir>` with a journey.yaml. */
export function listJourneys(root: string): string[] {
  const dir = readProject(root).servicesDir;
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, JOURNEY_FILE)))
    .map((e) => e.name)
    .sort();
}

/** `<member>.<dependency>` into its parts, or null. */
function ref(value: unknown): { member: string; dependency: string } | null {
  if (typeof value !== 'string') return null;
  const m = /^([a-z0-9][a-z0-9-]{0,62})\.([a-z][a-z0-9-]{0,30})$/.exec(value);
  return m ? { member: m[1], dependency: m[2] } : null;
}

/**
 * Reads and checks `<servicesDir>/<name>/journey.yaml`. In-project members are loaded with their raw `local`
 * environment (never reading single-service state; their service.yaml must declare an `environment`). Throws
 * JourneyConfigError listing every problem.
 */
export function readJourney(root: string, name: string): JourneyConfig {
  const project = readProject(root);
  const dir = resolve(project.servicesDir, name);
  const file = join(dir, JOURNEY_FILE);
  const problems: string[] = [];
  const add = (p: string) => problems.push(p);
  if (!JOURNEY_NAME.test(name)) throw new JourneyConfigError(name, ['a journey name is a lower-case slug']);
  if (!existsSync(file)) throw new JourneyConfigError(name, [`no ${JOURNEY_FILE} at ${file}`]);
  if (existsSync(join(dir, 'service.yaml'))) add('a directory holds a service.yaml or a journey.yaml, never both');

  let raw: unknown;
  try {
    raw = parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new JourneyConfigError(name, [`${JOURNEY_FILE} is not YAML: ${(error as Error).message}`]);
  }
  if (!isRecord(raw)) throw new JourneyConfigError(name, [`${JOURNEY_FILE} must be a map`]);
  const known = ['name', 'title', 'members', 'wiring', 'shared', 'environments'];
  for (const key of Object.keys(raw)) if (!known.includes(key)) add(`unknown key ${key}`);
  if (raw.name !== name) add(`name must be ${name} (the directory's name)`);
  const title = typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title.trim() : '';
  if (!title) add('title is required: one line saying what the journey proves');

  // ---- members
  const members: JourneyMember[] = [];
  const rawMembers = raw.members;
  if (!isRecord(rawMembers) || Object.keys(rawMembers).length < 2)
    add('members must name at least 2 members (a journey crosses services)');
  else if (Object.keys(rawMembers).length > 30) add('members: at most 30');
  else
    for (const [member, value] of Object.entries(rawMembers)) {
      const at = `members.${member}`;
      if (!JOURNEY_NAME.test(member)) {
        add(`${at}: a member name is a lower-case slug`);
        continue;
      }
      if (!isRecord(value)) {
        add(`${at} must be a map`);
        continue;
      }
      if (value.service !== undefined) {
        const others = Object.keys(value).filter((k) => k !== 'service');
        if (others.length > 0) add(`${at}: a project service takes only service (got ${others.join(', ')})`);
        const service = value.service;
        if (typeof service !== 'string' || !JOURNEY_NAME.test(service)) {
          add(`${at}.service must name a service of this project`);
          continue;
        }
        if (!existsSync(join(project.servicesDir, service, 'service.yaml'))) {
          add(`${at}.service: no service ${service} in ${project.servicesDir}`);
          continue;
        }
        let config: ServiceConfig;
        try {
          // Never the single-service state: placeholders stay raw for the journey's own environment.
          config = loadService(service, LOCAL, root, { state: false });
        } catch (error) {
          add(`${at}: ${(error as Error).message}`);
          continue;
        }
        if (!config.environment) {
          add(
            `${at}: service ${service} declares no environment, so it cannot join a sealed journey (docs/environments.md)`,
          );
          continue;
        }
        if (!config.environment.sealed) add(`${at}: service ${service} is not sealed (an app run as a host command)`);
        members.push({
          name: member,
          service,
          config,
          environment: config.environment,
          image: null,
          digest: null,
          specPath: existsSync(config.specPath) ? config.specPath : null,
        });
      } else {
        // A member from outside the project: pinned by digest, its environment declared here.
        const image = value.image;
        const pinned = typeof image === 'string' ? PINNED.exec(image) : null;
        if (!pinned || typeof image !== 'string') {
          add(`${at}.image must be pinned by digest (<repository>@sha256:<64 hex>), or name a service`);
          continue;
        }
        const { dependencies, spec, ...app } = value;
        let environment: EnvironmentDecl | undefined;
        try {
          environment = parseEnvironment(
            { app, dependencies },
            { service: dir, project: project.root },
            `${name} ${at}`,
          );
        } catch (error) {
          add((error as Error).message);
          continue;
        }
        let specPath: string | null = null;
        if (spec !== undefined) {
          if (typeof spec !== 'string' || spec === '') add(`${at}.spec must be a path to its contract`);
          else {
            specPath = resolve(dir, spec);
            // Kept inside the journey directory, where the guard reads every edit to it as a contract change.
            if (relative(dir, specPath).startsWith('..') || isAbsolute(spec))
              add(`${at}.spec must be a file inside the journey directory, not ${spec}`);
            else if (!existsSync(specPath)) add(`${at}.spec: no file at ${specPath}`);
          }
        }
        if (!environment) continue;
        if (!RELEASE_DIGEST.test(pinned[1])) add(`${at}.image: the digest must be sha256:<64 hex>`);
        members.push({
          name: member,
          service: null,
          config: null,
          environment,
          image,
          digest: pinned[1],
          specPath,
        });
      }
    }
  const byName = new Map(members.map((m) => [m.name, m]));
  const services = members.filter((m) => m.service).map((m) => m.service);
  if (new Set(services).size !== services.length) add('members: a service joins a journey once');

  // ---- wiring
  const wiring: WiringEdge[] = [];
  const replaced = new Set<string>();
  if (raw.wiring !== undefined && !isRecord(raw.wiring)) add('wiring must be a map of <member>.<dependency>: <member>');
  for (const [key, target] of Object.entries(isRecord(raw.wiring) ? raw.wiring : {})) {
    const at = `wiring.${key}`;
    const r = ref(key);
    if (!r) {
      add(`${at}: a key is <member>.<dependency>`);
      continue;
    }
    const consumer = byName.get(r.member);
    if (!consumer) {
      if (!problems.some((p) => p.startsWith(`members.${r.member}`))) add(`${at}: no member ${r.member}`);
      continue;
    }
    const dep = consumer.environment.dependencies[r.dependency];
    if (!dep) {
      add(`${at}: ${r.member} has no dependency ${r.dependency}`);
      continue;
    }
    if (!(WIRABLE_KINDS as readonly string[]).includes(dep.kind))
      add(`${at}: only an HTTP stub (${WIRABLE_KINDS.join(', ')}) can be wired, ${r.dependency} is ${dep.kind}`);
    if (typeof target !== 'string' || !byName.has(target)) {
      add(`${at}: the target must be a member`);
      continue;
    }
    if (target === r.member) add(`${at}: a member cannot be wired to itself`);
    // The consumer's copy of the provider's contract: its stub's `contract:` on the tests' side (deps/config.ts).
    const stub = consumer.config?.env.dependencies?.[r.dependency];
    const contract = stub && 'contract' in stub && typeof stub.contract === 'string' ? stub.contract : null;
    wiring.push({ from: r.member, dependency: r.dependency, to: target, consumerContract: contract });
    replaced.add(key);
  }

  // ---- shared
  const shared: SharedGroup[] = [];
  const inGroup = new Set<string>();
  if (raw.shared !== undefined && !Array.isArray(raw.shared))
    add('shared must be a list of groups: - [<member>.<dependency>, ...]');
  for (const [i, group] of (Array.isArray(raw.shared) ? raw.shared : []).entries()) {
    const at = `shared[${i}]`;
    if (!Array.isArray(group) || group.length < 2) {
      add(`${at} must list at least 2 <member>.<dependency> entries`);
      continue;
    }
    const entries: SharedGroup['entries'] = [];
    const kinds = new Set<string>();
    for (const item of group) {
      const r = ref(item);
      if (!r) {
        add(`${at}: ${String(item)} is not <member>.<dependency>`);
        continue;
      }
      const dep = byName.get(r.member)?.environment.dependencies[r.dependency];
      if (!byName.has(r.member)) {
        add(`${at}: no member ${r.member}`);
        continue;
      }
      if (!dep) {
        add(`${at}: ${r.member} has no dependency ${r.dependency}`);
        continue;
      }
      const key = `${r.member}.${r.dependency}`;
      if (inGroup.has(key)) add(`${at}: ${key} is already shared in another group`);
      if (replaced.has(key)) add(`${at}: ${key} is wired to a member, it cannot also be shared`);
      inGroup.add(key);
      kinds.add(dep.kind);
      entries.push(r);
    }
    if (kinds.size > 1) add(`${at}: shared dependencies must be one kind (got ${[...kinds].join(', ')})`);
    if (entries.length >= 2 && kinds.size === 1) shared.push({ entries, kind: [...kinds][0] });
  }

  // ---- environments
  const environments: Record<string, JourneyEnvironment> = {
    [LOCAL]: { name: LOCAL, sealed: true, members: {} },
  };
  const rawEnvs = raw.environments ?? {};
  if (!isRecord(rawEnvs)) add('environments must be a map');
  for (const [envName, value] of Object.entries(isRecord(rawEnvs) ? rawEnvs : {})) {
    const at = `environments.${envName}`;
    if (!ENV_NAME.test(envName)) {
      add(`${at}: an environment name is a lower-case slug`);
      continue;
    }
    if (envName === LOCAL) {
      if (value !== null && !(isRecord(value) && Object.keys(value).length === 0))
        add(`${at}: the sealed environment takes no settings (every placeholder resolves per run)`);
      continue;
    }
    if (!isRecord(value) || !isRecord(value.members)) {
      add(`${at}.members must say how the tests reach each member there`);
      continue;
    }
    const envMembers: Record<string, SharedMemberEnv> = {};
    for (const m of members) {
      const mv = value.members[m.name];
      if (!isRecord(mv)) {
        add(`${at}.members.${m.name} is missing: every member must be reachable`);
        continue;
      }
      for (const extraKey of Object.keys(mv)) {
        if (!['baseUrl', 'users', 'versionPath', 'allowWrites'].includes(extraKey))
          add(`${at}.members.${m.name}: unknown key ${extraKey}`);
      }
      const baseUrl = mv.baseUrl;
      if (typeof baseUrl !== 'string' || !/^https?:\/\/[^\s]+$/.test(baseUrl)) {
        add(`${at}.members.${m.name}.baseUrl must be an http(s) URL`);
        continue;
      }
      const users: Record<string, SeededUser> = {};
      if (mv.users !== undefined && !isRecord(mv.users)) add(`${at}.members.${m.name}.users must be a map`);
      for (const [u, uv] of Object.entries(isRecord(mv.users) ? mv.users : {}))
        if (isRecord(uv)) users[u] = uv;
        else add(`${at}.members.${m.name}.users.${u} must be a map`);
      const versionPath = mv.versionPath;
      if (versionPath !== undefined && (typeof versionPath !== 'string' || !versionPath.startsWith('/')))
        add(`${at}.members.${m.name}.versionPath must be a path starting with /`);
      let allowWrites: string[] | undefined;
      try {
        allowWrites = parseAllowWrites(mv.allowWrites, `${at}.members.${m.name}.allowWrites`);
      } catch (error) {
        add((error as Error).message);
      }
      envMembers[m.name] = {
        baseUrl,
        users,
        ...(typeof versionPath === 'string' ? { versionPath } : {}),
        ...(allowWrites ? { allowWrites } : {}),
      };
    }
    for (const extra of Object.keys(value.members))
      if (!byName.has(extra)) add(`${at}.members.${extra}: not a member of this journey`);
    environments[envName] = { name: envName, sealed: false, members: envMembers };
  }

  if (problems.length > 0) throw new JourneyConfigError(name, problems);
  return { name, title, dir, members, wiring, shared, environments };
}

const VAR = /\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g;

/**
 * Resolves `${VAR}` and `${VAR:-fallback}` in a shared environment's member settings (journey.yaml) from the process
 * environment without the judge's secrets; a judge secret or a missing variable is an error naming where it was used.
 */
export function interpolateShared<T>(
  value: T,
  where: string,
  env: NodeJS.ProcessEnv = withoutJudgeSecrets(process.env),
): T {
  if (typeof value === 'string') {
    return value.replace(VAR, (_m, name: string, fallback: string | undefined) => {
      if (JUDGE_SECRET.test(name))
        throw new Error(`${where}: environment variable ${name} is a judge secret and cannot be used in journey.yaml`);
      const found = env[name] ?? fallback;
      if (found === undefined) throw new Error(`${where}: environment variable ${name} is required`);
      return found;
    }) as T;
  }
  if (Array.isArray(value)) return value.map((item: unknown) => interpolateShared(item, where, env)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolateShared(v, where, env)])) as T;
  }
  return value;
}
