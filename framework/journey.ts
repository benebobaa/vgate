/**
 * Playwright fixtures for cross-service journeys (docs/journeys.md). Journey specs in `<servicesDir>/<journey>/tests/`
 * build their `test` from `createJourneyTest()` (`@vgate/framework/journey.ts`):
 *
 *   members.<name>.api     everywhere  HTTP client for that member, held to its own contract, with its users
 *   members.<name>.db      sealed      the member's Postgres database (prefixed container)
 *   events                 sealed      shared Kafka broker: expect(topic, predicate), schema-checked
 *   mail                   sealed      the journey's Mailpit inbox, when a member declares one
 *   stubs.<member>.<dep>   sealed      unwired third-party HTTP stubs (held to their provider contracts)
 *   faults                 sealed      latency(proxy, ms) and down(proxy) on edge proxies, undone after each test
 *   eventually(fn, opts)   everywhere  polls an async outcome until it stops throwing or the deadline expires
 *   unique(prefix)         everywhere  run-unique identifiers for parallel and shared-env isolation
 *
 * Selected by JOURNEY and TEST_ENV (default `local`). Any sealed-only fixture used when TEST_ENV != local throws
 * `<fixture> needs the sealed environment (tag the test @sealed)`.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { test as base, expect, type APIRequestContext } from '@playwright/test';
import { withoutJudgeSecrets } from '../packages/verification/secrets.ts';
import { Auth } from './auth/auth.ts';
import type { EnvironmentConfig, SeededUser, ServiceConfig } from './config.ts';
import { newRunId, uniqueFactory } from './data/unique.ts';
import { Db } from './db/postgres.ts';
import type { HttpStubDependency, KafkaDependency } from './deps/config.ts';
import { Inbox } from './deps/email.ts';
import { KafkaEvents } from './deps/kafka.ts';
import { HttpStub, type StubRecord } from './deps/stubs.ts';
import { Toxiproxy } from './deps/toxiproxy.ts';
import { hasPlaceholders, resolveDeep } from './env/placeholders.ts';
import { ApiClient, CallRecorder, type PathParams, type QueryParams, type TypedMethod } from './http/client.ts';
import { loadContract, OpenApiContract } from './http/openapi.ts';
import { guardWrite } from './http/write-guard.ts';
import {
  interpolateShared,
  LOCAL,
  readJourney,
  type JourneyConfig,
  type JourneyEnvironment,
  type JourneyMember,
} from './journey/config.ts';
import { readJourneyState, type JourneyEnvState } from './journey/env.ts';
import { readProject, runtimeRoot, type ProjectConfig } from './project.ts';

/** Fallback OpenAPI paths shape when `createJourneyTest()` is called without member path types. */
type UntypedOp = {
  parameters?: { path?: PathParams; query?: QueryParams };
  requestBody?: { content: { 'application/json': unknown } };
  responses: Record<number, { content: { 'application/json': unknown } }>;
};
export type UntypedPaths = Record<string, Record<TypedMethod, UntypedOp>>;

export interface EventuallyOptions {
  /** Maximum time to keep polling before failing. Default 10_000 ms. */
  timeoutMs?: number;
  /** Delay between failed attempts. Default 200 ms. */
  intervalMs?: number;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Polls `fn` until it resolves without throwing or `timeoutMs` elapses, returning its value. */
export async function eventually<T>(fn: () => Promise<T> | T, options: EventuallyOptions = {}): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 200;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const detail = lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(`eventually() timed out after ${timeoutMs}ms: ${detail}`, { cause: lastError });
    }
    await sleep(Math.min(intervalMs, remaining));
  }
}

/** Exact error required when a sealed-only fixture is used outside the sealed (`local`) environment. */
export function sealedOnlyError(fixture: string): Error {
  return new Error(`${fixture} needs the sealed environment (tag the test @sealed)`);
}

/** Fault injection on any proxy of the journey's edge (wiring edges, faulted deps, front proxies). */
export class JourneyFaults {
  private readonly toxiproxy: Toxiproxy;
  private readonly knownProxies: Set<string>;

  constructor(edgeApi: string, knownProxies: Iterable<string>) {
    this.toxiproxy = new Toxiproxy({ kind: 'toxiproxy', url: edgeApi });
    this.knownProxies = new Set(knownProxies);
  }

  private assertProxy(proxy: string): void {
    if (!this.knownProxies.has(proxy)) {
      throw new Error(`Unknown edge proxy "${proxy}" (have: ${[...this.knownProxies].sort().join(', ') || 'none'})`);
    }
  }

  /** Delays every response passing through `proxy` by `ms` (+ optional jitter). Undone when the test ends. */
  async latency(proxy: string, ms: number, jitterMs = 0): Promise<void> {
    this.assertProxy(proxy);
    await this.toxiproxy.latency(proxy, ms, jitterMs);
  }

  /** Cuts `proxy`: new connections are refused and open ones closed. Undone when the test ends. */
  async down(proxy: string): Promise<void> {
    this.assertProxy(proxy);
    await this.toxiproxy.down(proxy);
  }

  /** Undoes every fault injected by this instance. */
  restore(): Promise<void> {
    return this.toxiproxy.restore();
  }
}

export interface JourneyMemberFixture<P = UntypedPaths> {
  /** HTTP client for this member, checked against its own contract, with its configured users. */
  api: ApiClient<P>;
  /** The member's Postgres database (sealed environment only; throws on a shared environment). */
  readonly db: Db;
}

export type JourneyMembersFixture<M extends Record<string, unknown>> = {
  [K in keyof M]: JourneyMemberFixture<M[K]>;
};

export interface JourneyTestFixtures<M extends Record<string, unknown>> {
  members: JourneyMembersFixture<M>;
  /** Third-party HTTP stubs that stay stubs, keyed as `stubs.<member>.<dependency>`. Sealed only. */
  stubs: Record<string, Record<string, HttpStub>>;
  /** Automatic: undoes any faults injected during the test. */
  restoreJourneyFaults: void;
}

export interface JourneyWorkerFixtures {
  journey: JourneyConfig;
  events: KafkaEvents;
  mail: Inbox;
  faults: JourneyFaults;
  eventually: typeof eventually;
  unique: (prefix: string) => string;
  // Internal worker fixtures (not for tests to touch directly).
  _journeyRuntime: JourneyRuntimeContext;
  _journeyFaultsController: JourneyFaults | null;
  _journeyStubContracts: Map<string, OpenApiContract>;
  _journeyMemberContracts: Map<string, OpenApiContract>;
  _journeyDbs: Map<string, Db>;
}

export interface JourneyRuntimeContext {
  project: ProjectConfig;
  journey: JourneyConfig;
  env: JourneyEnvironment;
  sealed: boolean;
  state: JourneyEnvState | undefined;
}

/** Permissive contract used only for an external member that declared no `spec:` in journey.yaml. */
class UnspecifiedContract extends OpenApiContract {
  constructor() {
    super({});
  }
  override validateResponse(): string[] {
    return [];
  }
}

/** Loads the active journey config, target environment, and (when sealed) its running state. Exported for tests. */
export function loadJourneyRuntime(options?: {
  journeyName?: string;
  envName?: string;
  projectRoot?: string;
}): JourneyRuntimeContext {
  const project = readProject(options?.projectRoot ?? process.env.VGATE_PROJECT ?? runtimeRoot);
  const journeyName = options?.journeyName ?? process.env.JOURNEY;
  if (!journeyName) {
    throw new Error('Set JOURNEY to the journey under test, e.g. JOURNEY=example-checkout');
  }
  const envName = options?.envName ?? process.env.TEST_ENV ?? LOCAL;
  const journey = readJourney(project.root, journeyName);
  const env = journey.environments[envName];
  if (!env) {
    throw new Error(
      `journey.yaml of ${journeyName} has no environment "${envName}" (have: ${Object.keys(journey.environments).join(', ')})`,
    );
  }
  const sealed = env.sealed;
  let state: JourneyEnvState | undefined;
  if (sealed) {
    state = readJourneyState(project.reportsDir, journeyName);
    if (!state) {
      throw new Error(
        `Journey "${journeyName}" sealed environment is not up. Start it with: vgate up --journey ${journeyName}`,
      );
    }
  }
  return { project, journey, env, sealed, state };
}

/** Builds a synthetic ServiceConfig for one journey member so ApiClient, Auth and contract checking work identically. */
export function memberServiceConfig(
  ctx: JourneyRuntimeContext,
  member: JourneyMember,
  envVars: NodeJS.ProcessEnv = withoutJudgeSecrets(process.env),
): ServiceConfig {
  const where = `journey ${ctx.journey.name} environments.${ctx.env.name}.members.${member.name}`;
  let baseUrl: string;
  let users: Record<string, SeededUser>;
  let origin: string | undefined;
  let auth: EnvironmentConfig['auth'];
  let keycloak: EnvironmentConfig['keycloak'];
  let allowWrites: string[] | undefined;

  if (ctx.sealed) {
    const external = ctx.state?.members[member.name]?.external;
    const url = external?.app?.url;
    if (!external || !url) {
      throw new Error(`Journey state for ${ctx.journey.name} has no app.url for member "${member.name}"`);
    }
    baseUrl = url.replace(/\/$/, '');
    // Resolve every raw local placeholder against THIS journey's state (never any single-service state file).
    const rawLocal = member.config?.env;
    users = rawLocal?.users
      ? (resolveDeep(rawLocal.users, external, `${where}.users`) as Record<string, SeededUser>)
      : {};
    origin = rawLocal?.origin ? (resolveDeep(rawLocal.origin, external, `${where}.origin`) as string) : undefined;
    auth = rawLocal?.auth
      ? (resolveDeep(rawLocal.auth, external, `${where}.auth`) as EnvironmentConfig['auth'])
      : undefined;
    if (rawLocal?.keycloak) {
      const resolvedKc = resolveDeep(rawLocal.keycloak, external, `${where}.keycloak`) as NonNullable<
        EnvironmentConfig['keycloak']
      >;
      keycloak = { ...resolvedKc, url: resolvedKc.url.replace(/\/$/, '') };
    }
  } else {
    const shared = ctx.env.members[member.name];
    if (!shared) throw new Error(`${where} is missing`);
    baseUrl = interpolateShared(shared.baseUrl, `${where}.baseUrl`, envVars).replace(/\/$/, '');
    users = interpolateShared(shared.users, `${where}.users`, envVars);
    allowWrites = shared.allowWrites;
    if (hasPlaceholders(baseUrl)) {
      throw new Error(`${where}.baseUrl cannot use sealed placeholders on shared environment ${ctx.env.name}`);
    }
    if (hasPlaceholders(users)) {
      throw new Error(`${where}.users cannot use sealed placeholders on shared environment ${ctx.env.name}`);
    }
    // Never carry placeholder-bearing values from the local config into a shared environment.
    const rawOrigin = member.config?.env.origin;
    if (rawOrigin !== undefined && !hasPlaceholders(rawOrigin)) {
      origin = rawOrigin;
    }
    const rawAuth = member.config?.env.auth;
    if (rawAuth !== undefined) {
      if (hasPlaceholders(rawAuth)) {
        throw new Error(
          `${where}: member ${member.name}'s local auth config uses a sealed placeholder and cannot be used on shared environment ${ctx.env.name}`,
        );
      }
      auth = rawAuth;
    }
  }

  const baseEnv: EnvironmentConfig = {
    name: ctx.env.name,
    baseUrl,
    healthPath: member.environment.app.health,
    origin,
    auth,
    keycloak,
    users,
    // Shared environments are never disposable: the write guard refuses every non-read-only call unless allowWrites lists it.
    disposable: ctx.sealed,
    ...(allowWrites ? { allowWrites } : {}),
  };

  if (member.config) {
    return { ...member.config, env: baseEnv };
  }
  return {
    name: member.name,
    dir: ctx.journey.dir,
    specPath: member.specPath ?? resolve(ctx.journey.dir, `${member.name}.openapi.yaml`),
    rules: {},
    coverage: { exclude: [] },
    schemathesis: {},
    env: baseEnv,
    environment: member.environment,
  };
}

const JOURNEY_UNGUARDED = Symbol('unguarded journey request context');
const REQUEST_VERBS: Record<string, string> = {
  get: 'GET',
  head: 'HEAD',
  post: 'POST',
  put: 'PUT',
  patch: 'PATCH',
  delete: 'DELETE',
};

/**
 * Guards Playwright's `request` fixture on a shared journey environment: writes to a member's baseUrl are judged
 * against that member's `allowWrites` and `schemathesis` read-only rules; writes to any other host are always refused.
 */
export function guardJourneyRequest(
  request: APIRequestContext,
  ctx: JourneyRuntimeContext,
  memberConfigs: ServiceConfig[],
): APIRequestContext {
  if (ctx.sealed) return request;
  const targets = memberConfigs.map((svc) => {
    const base = new URL(svc.env.baseUrl);
    return { svc, base, basePath: base.pathname.replace(/\/$/, '') };
  });
  const check = (method: string, rawUrl: string, headers?: Record<string, string>) => {
    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      // Relative or invalid URL without a matching member baseUrl: refuse non-read-only writes fail-closed.
      guardWrite({ name: ctx.env.name, disposable: false }, method, rawUrl, undefined, { headers });
      return;
    }
    const matched = targets.find(
      ({ base, basePath }) => target.origin === base.origin && `${target.pathname}/`.startsWith(`${basePath}/`),
    );
    if (matched) {
      const path = target.pathname.slice(matched.basePath.length) || '/';
      guardWrite(matched.svc.env, method, path, matched.svc.schemathesis, { headers });
    } else {
      guardWrite({ name: ctx.env.name, disposable: false }, method, target.href, undefined, { headers });
    }
  };
  return new Proxy(request, {
    get(target, prop) {
      if (prop === JOURNEY_UNGUARDED) return target;
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const fn = value as (...args: unknown[]) => unknown;
      if (typeof prop !== 'string' || (!Object.hasOwn(REQUEST_VERBS, prop) && prop !== 'fetch')) {
        return fn.bind(target);
      }
      return async (
        urlOrRequest: string | { url(): string; method(): string },
        options?: { method?: string; headers?: Record<string, string> },
      ) => {
        const url = typeof urlOrRequest === 'string' ? urlOrRequest : urlOrRequest.url();
        const method =
          REQUEST_VERBS[prop] ?? options?.method ?? (typeof urlOrRequest === 'string' ? 'GET' : urlOrRequest.method());
        check(method, url, options?.headers);
        return await fn.call(target, urlOrRequest, options);
      };
    },
  });
}

function unguardedJourneyRequest(request: APIRequestContext): APIRequestContext {
  return (request as unknown as Record<symbol, APIRequestContext | undefined>)[JOURNEY_UNGUARDED] ?? request;
}

/** Resolves a member's Postgres connection config from the journey's sealed state (never from a stale service state). */
export function memberDbConfig(ctx: JourneyRuntimeContext, member: JourneyMember): { url: string; schema?: string } {
  if (!ctx.sealed || !ctx.state) throw sealedOnlyError(`members.${member.name}.db`);
  const pgDeps = Object.entries(member.environment.dependencies).filter(([, dep]) => dep.kind === 'postgres');
  if (pgDeps.length === 0) {
    throw new Error(`Member "${member.name}" has no postgres dependency in journey ${ctx.journey.name}`);
  }
  if (pgDeps.length > 1) {
    throw new Error(
      `Member "${member.name}" has multiple postgres dependencies (${pgDeps.map(([n]) => n).join(', ')})`,
    );
  }
  const [depName] = pgDeps[0];
  const url = ctx.state.members[member.name]?.external[depName]?.url;
  if (!url) {
    throw new Error(`Journey state for ${ctx.journey.name} has no url for ${member.name}.${depName}`);
  }
  return { url, schema: member.config?.env.db?.schema };
}

/** Resolves the journey's Kafka broker(s) and merged topic schemas from the sealed journey state. */
export function journeyKafkaDeps(ctx: JourneyRuntimeContext): Record<string, KafkaDependency> {
  if (!ctx.sealed || !ctx.state) throw sealedOnlyError('events');
  const out: Record<string, KafkaDependency> = {};
  const inShared = new Set<string>();
  const byMember = new Map(ctx.journey.members.map((m) => [m.name, m]));

  const topicsOf = (memberName: string, depName: string): Record<string, { schema: string }> => {
    const dep = byMember.get(memberName)?.config?.env.dependencies?.[depName];
    return dep?.kind === 'kafka' ? dep.topics : {};
  };

  for (const group of ctx.journey.shared) {
    if (group.kind !== 'kafka') continue;
    const first = group.entries[0];
    const container = `${first.member}-${first.dependency}`;
    const brokers = ctx.state.members[first.member]?.external[first.dependency]?.brokers;
    if (!brokers) throw new Error(`Journey state has no brokers for shared kafka ${container}`);
    const topics: Record<string, { schema: string }> = {};
    for (const entry of group.entries) {
      inShared.add(`${entry.member}.${entry.dependency}`);
      Object.assign(topics, topicsOf(entry.member, entry.dependency));
    }
    if (Object.keys(topics).length > 0) out[container] = { kind: 'kafka', brokers: [brokers], topics };
  }

  for (const member of ctx.journey.members) {
    for (const [depName, dep] of Object.entries(member.environment.dependencies)) {
      if (dep.kind !== 'kafka') continue;
      if (inShared.has(`${member.name}.${depName}`)) continue;
      const brokers = ctx.state.members[member.name]?.external[depName]?.brokers;
      if (!brokers) continue;
      const topics = topicsOf(member.name, depName);
      if (Object.keys(topics).length > 0) {
        out[`${member.name}-${depName}`] = { kind: 'kafka', brokers: [brokers], topics };
      }
    }
  }

  if (Object.keys(out).length === 0) {
    throw new Error(`Journey "${ctx.journey.name}" has no kafka dependency with topic schemas`);
  }
  return out;
}

/** Resolves the journey's sole Mailpit API URL from the sealed journey state. */
export function journeyMailApiUrl(ctx: JourneyRuntimeContext): string {
  if (!ctx.sealed || !ctx.state) throw sealedOnlyError('mail');
  const found = new Map<string, string>();
  const sharedByRef = new Map<string, string>();
  for (const group of ctx.journey.shared) {
    if (group.kind !== 'mailpit') continue;
    const container = `${group.entries[0].member}-${group.entries[0].dependency}`;
    for (const entry of group.entries) sharedByRef.set(`${entry.member}.${entry.dependency}`, container);
  }
  for (const member of ctx.journey.members) {
    for (const [depName, dep] of Object.entries(member.environment.dependencies)) {
      if (dep.kind !== 'mailpit') continue;
      const ref = `${member.name}.${depName}`;
      const container = sharedByRef.get(ref) ?? `${member.name}-${depName}`;
      const apiUrl = ctx.state.members[member.name]?.external[depName]?.apiUrl;
      if (apiUrl && !found.has(container)) found.set(container, apiUrl);
    }
  }
  if (found.size === 0) throw new Error(`Journey "${ctx.journey.name}" has no mailpit dependency`);
  if (found.size > 1) {
    throw new Error(
      `Journey "${ctx.journey.name}" has multiple mailpit dependencies (${[...found.keys()].join(', ')}); share them in journey.yaml to use mail`,
    );
  }
  return [...found.values()][0];
}

/** Unwired third-party HTTP stubs per member (`member -> dep -> HttpStubDependency`), from the sealed journey state. */
export function journeyStubSpecs(ctx: JourneyRuntimeContext): Record<string, Record<string, HttpStubDependency>> {
  if (!ctx.sealed || !ctx.state) throw sealedOnlyError('stubs');
  const wired = new Set(ctx.journey.wiring.map((e) => `${e.from}.${e.dependency}`));
  const result: Record<string, Record<string, HttpStubDependency>> = {};

  for (const member of ctx.journey.members) {
    const memberStubs: Record<string, HttpStubDependency> = {};
    for (const [depName, dep] of Object.entries(member.environment.dependencies)) {
      if (dep.kind !== 'wiremock') continue;
      if (wired.has(`${member.name}.${depName}`)) continue;
      const adminUrl = ctx.state.members[member.name]?.external[depName]?.adminUrl;
      if (!adminUrl) continue;
      const cfg = member.config?.env.dependencies?.[depName];
      if (!cfg || cfg.kind !== 'http-stub') {
        throw new Error(
          `Member "${member.name}" stub "${depName}" has no http-stub contract in service.yaml environments.local.dependencies`,
        );
      }
      const proxy = ctx.state.members[member.name]?.external[depName]?.proxy;
      memberStubs[depName] = { kind: 'http-stub', adminUrl, contract: cfg.contract, proxy };
    }
    result[member.name] = memberStubs;
  }
  return result;
}

/** All proxy names on the journey's edge that `faults` may address. */
export function journeyFaultProxies(state: JourneyEnvState): string[] {
  const names = new Set<string>();
  for (const edge of state.edges) names.add(edge.proxy);
  for (const [member, mState] of Object.entries(state.members)) {
    names.add(`${member}-app`);
    for (const values of Object.values(mState.external)) {
      if (values.proxy) names.add(values.proxy);
    }
  }
  return [...names];
}

/** Builds a guarded `stubs.<member>.<dep>` object for one test, returning created instances for cleanup. */
export function buildJourneyStubs(
  ctx: JourneyRuntimeContext,
  contracts: Map<string, OpenApiContract>,
  onStub: (record: StubRecord) => void = () => {},
): { proxy: Record<string, Record<string, HttpStub>>; created: HttpStub[] } {
  const specs = journeyStubSpecs(ctx);
  const wiredByRef = new Map(ctx.journey.wiring.map((e) => [`${e.from}.${e.dependency}`, e.to]));
  const created: HttpStub[] = [];
  const memberProxies: Record<string, Record<string, HttpStub>> = {};

  for (const [memberName, deps] of Object.entries(specs)) {
    const instances: Record<string, HttpStub> = {};
    for (const [depName, dep] of Object.entries(deps)) {
      const key = `${memberName}.${depName}`;
      let contract = contracts.get(key);
      if (!contract) {
        contract = OpenApiContract.load(dep.contract, { strictResponseProperties: true });
        contracts.set(key, contract);
      }
      const stub = new HttpStub(key, dep, contract, onStub);
      instances[depName] = stub;
      created.push(stub);
    }
    memberProxies[memberName] = new Proxy(instances, {
      get(target, dep) {
        if (typeof dep === 'string' && !(dep in target) && dep !== 'then') {
          const wiredTo = wiredByRef.get(`${memberName}.${dep}`);
          if (wiredTo) {
            throw new Error(
              `Dependency "${memberName}.${dep}" is wired to "${wiredTo}", not a stub (only unwired third-party stubs are in stubs)`,
            );
          }
          throw new Error(
            `Member "${memberName}" has no unwired http-stub dependency "${dep}" (have: ${Object.keys(target).join(', ') || 'none'})`,
          );
        }
        return target[dep as string];
      },
    });
  }

  const proxy = new Proxy(memberProxies, {
    get(target, member) {
      if (typeof member === 'string' && !(member in target) && member !== 'then') {
        throw new Error(`No journey member "${member}" (have: ${Object.keys(target).join(', ') || 'none'})`);
      }
      return target[member as string];
    },
  });
  return { proxy, created };
}

/** Builds the guarded `members` object for one test, reusing per-worker contracts and lazy DB pools. */
export function buildJourneyMembers<M extends Record<string, unknown> = Record<string, UntypedPaths>>(
  ctx: JourneyRuntimeContext,
  request: APIRequestContext,
  contracts: Map<string, OpenApiContract>,
  dbs: Map<string, Db>,
  recorderFor: (memberName: string) => CallRecorder,
): { members: JourneyMembersFixture<M>; recorders: Map<string, CallRecorder> } {
  const recorders = new Map<string, CallRecorder>();
  const map: Record<string, JourneyMemberFixture<UntypedPaths>> = {};

  for (const member of ctx.journey.members) {
    const svc = memberServiceConfig(ctx, member);
    let contract = contracts.get(member.name);
    if (!contract) {
      if (member.config && member.specPath) contract = loadContract(svc);
      else if (member.specPath) contract = OpenApiContract.load(member.specPath);
      else contract = new UnspecifiedContract();
      contracts.set(member.name, contract);
    }
    const auth = new Auth(svc.env);
    const recorder = recorderFor(member.name);
    recorders.set(member.name, recorder);
    const api = new ApiClient<UntypedPaths>(request, svc, contract, auth, recorder);

    const entry: JourneyMemberFixture<UntypedPaths> = {
      api,
      get db(): Db {
        if (!ctx.sealed || !ctx.state) throw sealedOnlyError(`members.${member.name}.db`);
        let existing = dbs.get(member.name);
        if (!existing) {
          existing = new Db(memberDbConfig(ctx, member));
          dbs.set(member.name, existing);
        }
        return existing;
      },
    };
    map[member.name] = entry;
  }

  const members = new Proxy(map, {
    get(target, name) {
      if (typeof name === 'string' && !(name in target) && name !== 'then') {
        throw new Error(`No journey member "${name}" (have: ${Object.keys(target).join(', ') || 'none'})`);
      }
      return target[name as string];
    },
  }) as JourneyMembersFixture<M>;

  return { members, recorders };
}

function stubRecorder(reportsDir: string, journeyName: string, workerIndex: number): (record: StubRecord) => void {
  const dir = resolve(reportsDir, 'observed', 'journey');
  const file = resolve(dir, `${journeyName}-${process.env.RUN_ID ?? 'run'}-w${workerIndex}.stubs.ndjson`);
  return (record) => {
    mkdirSync(dir, { recursive: true });
    appendFileSync(file, `${JSON.stringify(record)}\n`);
  };
}

/**
 * Playwright `test` for cross-service journeys. Pass optional member OpenAPI `paths` map for typed member clients:
 * `const test = createJourneyTest<{ orders: OrdersPaths; payments: PaymentsPaths }>();`
 */
export function createJourneyTest<M extends Record<string, unknown> = Record<string, UntypedPaths>>() {
  return base.extend<JourneyTestFixtures<M>, JourneyWorkerFixtures>({
    _journeyRuntime: [
      async ({}, use) => {
        await use(loadJourneyRuntime());
      },
      { scope: 'worker' },
    ],
    journey: [
      async ({ _journeyRuntime }, use) => {
        await use(_journeyRuntime.journey);
      },
      { scope: 'worker' },
    ],
    _journeyMemberContracts: [
      async ({}, use) => {
        await use(new Map<string, OpenApiContract>());
      },
      { scope: 'worker' },
    ],
    _journeyStubContracts: [
      async ({}, use) => {
        await use(new Map<string, OpenApiContract>());
      },
      { scope: 'worker' },
    ],
    _journeyDbs: [
      async ({}, use) => {
        const dbs = new Map<string, Db>();
        await use(dbs);
        await Promise.all([...dbs.values()].map((db) => db.close().catch(() => undefined)));
      },
      { scope: 'worker' },
    ],
    _journeyFaultsController: [
      async ({ _journeyRuntime }, use) => {
        if (!_journeyRuntime.sealed || !_journeyRuntime.state) {
          await use(null);
          return;
        }
        const controller = new JourneyFaults(_journeyRuntime.state.edgeApi, journeyFaultProxies(_journeyRuntime.state));
        await use(controller);
      },
      { scope: 'worker' },
    ],
    faults: [
      async ({ _journeyRuntime, _journeyFaultsController }, use) => {
        if (!_journeyRuntime.sealed || !_journeyFaultsController) throw sealedOnlyError('faults');
        await use(_journeyFaultsController);
      },
      { scope: 'worker' },
    ],
    restoreJourneyFaults: [
      async ({ _journeyFaultsController }, use) => {
        await use();
        await _journeyFaultsController?.restore();
      },
      { auto: true },
    ],
    events: [
      async ({ _journeyRuntime }, use, workerInfo) => {
        const deps = journeyKafkaDeps(_journeyRuntime);
        const run = process.env.RUN_ID ?? 'run';
        const events = await KafkaEvents.start(
          deps,
          `vgate.journey.${_journeyRuntime.journey.name}.${run}.w${workerInfo.workerIndex}.${Date.now()}`,
        );
        await use(events);
        await events.close();
      },
      { scope: 'worker' },
    ],
    mail: [
      async ({ _journeyRuntime }, use) => {
        const apiUrl = journeyMailApiUrl(_journeyRuntime);
        await use(new Inbox(apiUrl));
      },
      { scope: 'worker' },
    ],
    eventually: [
      async ({}, use) => {
        await use(eventually);
      },
      { scope: 'worker' },
    ],
    unique: [
      async ({}, use, workerInfo) => {
        await use(uniqueFactory(process.env.RUN_ID ?? newRunId(), workerInfo.workerIndex, 50, workerInfo.project.name));
      },
      { scope: 'worker' },
    ],
    request: async ({ request, _journeyRuntime }, use) => {
      const configs = _journeyRuntime.journey.members.map((m) => memberServiceConfig(_journeyRuntime, m));
      await use(guardJourneyRequest(request, _journeyRuntime, configs));
    },
    members: async ({ request, _journeyRuntime, _journeyMemberContracts, _journeyDbs }, use, testInfo) => {
      const title = testInfo.titlePath.slice(1).join(' > ');
      const { members, recorders } = buildJourneyMembers<M>(
        _journeyRuntime,
        unguardedJourneyRequest(request),
        _journeyMemberContracts,
        _journeyDbs,
        (memberName) => {
          const observed = resolve(
            _journeyRuntime.project.reportsDir,
            'observed',
            'journey',
            `${_journeyRuntime.journey.name}-${memberName}-${process.env.RUN_ID ?? 'run'}-w${testInfo.workerIndex}.jsonl`,
          );
          return new CallRecorder(observed, title);
        },
      );
      await use(members);
      if (testInfo.status !== testInfo.expectedStatus) {
        const allCalls = Object.fromEntries(
          [...recorders.entries()].filter(([, r]) => r.calls.length > 0).map(([name, r]) => [name, r.calls]),
        );
        if (Object.keys(allCalls).length > 0) {
          await testInfo.attach('journey-http-calls.json', {
            body: JSON.stringify(allCalls, null, 2),
            contentType: 'application/json',
          });
        }
      }
    },
    stubs: async ({ _journeyRuntime, _journeyStubContracts }, use, testInfo) => {
      const record = stubRecorder(
        _journeyRuntime.project.reportsDir,
        _journeyRuntime.journey.name,
        testInfo.workerIndex,
      );
      const { proxy, created } = buildJourneyStubs(_journeyRuntime, _journeyStubContracts, record);
      await use(proxy);
      await Promise.all(created.map((stub) => stub.cleanup()));
    },
  });
}

export { expect };
