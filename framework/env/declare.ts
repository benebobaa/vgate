/**
 * The `environment` block of service.yaml: the system a verification run starts for itself and destroys afterwards.
 * Pure parsing and checks, so the rules are self-tested without Docker.
 *
 *   environment:
 *     sealed: true                       # default; the app is a container with no route out of the environment
 *     app:
 *       build: { context: services/orders, dockerfile: Dockerfile }   # or image: <ref>, or command: <host command>
 *       port: 8080
 *       env: { DATABASE_URL: '{db.url}' }   # placeholders: {<dependency>.<export>}
 *       health: /health
 *     dependencies:
 *       db: { kind: postgres, options: { database: orders }, seed: seed.sql }
 *       payments: { kind: wiremock, faults: true }
 *
 * Paths: `build.context` and `build.dockerfile` resolve against the project root (where vgate.yaml is); a kind's file
 * options (`pathOptions`: postgres `seed`, mysql and mongodb `init`, keycloak `realmFile`) against the service directory.
 */
import { isAbsolute, resolve } from 'node:path';
import { catalogKinds, kindOf } from './catalog/index.ts';

export interface AppDecl {
  build?: { context: string; dockerfile?: string; target?: string };
  image?: string;
  /** A host command: the app runs outside any container, so the environment cannot be sealed. */
  command?: string;
  port: number;
  /**
   * Further TCP ports of the app that the tests reach, by name (an ISO 8583 listener: `ports: { iso8583: 8583 }`).
   * Each is published through the edge like the HTTP port and exported as `{app.<name>}` = `127.0.0.1:<host port>`.
   */
  ports: Record<string, number>;
  env: Record<string, string>;
  health: string;
}

/** The names `app.ports` may not use: they are the other `{app.<key>}` placeholders. */
const APP_PORT_RESERVED = ['url', 'port'];

/** The per-run host port keys of an app's named ports (`app.iso8583`), as `hostPort(key)` is asked for them. */
export const appPortKeys = (app: Pick<AppDecl, 'ports'>, publishKey = 'app'): string[] =>
  Object.keys(app.ports).map((name) => `${publishKey}.${name}`);

export interface DependencyDecl {
  kind: string;
  image?: string;
  /** Everything else written on the dependency (options, topics, seed, migrate...), handed to its kind. */
  options: Record<string, unknown>;
  /** Route the app's calls to it through the edge, so the tests can slow or cut it. */
  faults: boolean;
}

export interface EnvironmentDecl {
  sealed: boolean;
  app: AppDecl;
  dependencies: Record<string, DependencyDecl>;
}

/** Names the generator uses itself. */
export const RESERVED = ['app', 'edge', 'dns'] as const;
const NAME = /^[a-z][a-z0-9-]{0,30}$/;

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value);

function text(value: unknown, at: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${at} must be a non-empty string`);
  return value;
}

function parseAppPorts(raw: unknown, httpPort: number, at: string): Record<string, number> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw new Error(`${at} must be a map of name -> port (e.g. { iso8583: 8583 })`);
  const out: Record<string, number> = {};
  const seen = new Map<number, string>([[httpPort, 'port']]);
  for (const [name, value] of Object.entries(raw)) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name))
      throw new Error(
        `${at}.${name}: a name is letters and digits only, starting with a letter (it becomes {app.${name}})`,
      );
    if (APP_PORT_RESERVED.includes(name))
      throw new Error(`${at}.${name}: "${name}" is the name of another {app.${name}} placeholder`);
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535)
      throw new Error(`${at}.${name} must be the port the app listens on (1-65535)`);
    const clash = seen.get(value);
    if (clash !== undefined)
      throw new Error(
        `${at}.${name}: port ${value} is already ${clash === 'port' ? 'app.port' : `app.ports.${clash}`}`,
      );
    seen.set(value, name);
    out[name] = value;
  }
  return out;
}

/** Parses `environment`; undefined when service.yaml declares none (the service then uses its stack.sh). */
export function parseEnvironment(
  raw: unknown,
  dirs: { service: string; project: string },
  where = 'environment',
): EnvironmentDecl | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new Error(`${where} must be a map`);
  const unknownKeys = Object.keys(raw).filter((key) => !['sealed', 'app', 'dependencies'].includes(key));
  if (unknownKeys.length > 0) throw new Error(`${where}: unknown key(s) ${unknownKeys.join(', ')}`);

  const app = raw.app;
  if (!isRecord(app)) throw new Error(`${where}.app is required: how to run the service under test`);
  const sources = ['build', 'image', 'command'].filter((key) => app[key] !== undefined);
  if (sources.length !== 1) throw new Error(`${where}.app needs exactly one of build, image or command`);
  const port = app.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(`${where}.app.port must be the port the app listens on`);
  let build: AppDecl['build'];
  if (app.build !== undefined) {
    const b = typeof app.build === 'string' ? { context: app.build } : app.build;
    if (!isRecord(b)) throw new Error(`${where}.app.build must be a path or { context, dockerfile?, target? }`);
    const context = resolve(dirs.project, text(b.context, `${where}.app.build.context`));
    build = {
      context,
      dockerfile: b.dockerfile === undefined ? undefined : text(b.dockerfile, `${where}.app.build.dockerfile`),
      target: b.target === undefined ? undefined : text(b.target, `${where}.app.build.target`),
    };
  }
  const ports = parseAppPorts(app.ports, port, `${where}.app.ports`);
  const env = app.env ?? {};
  if (!isRecord(env)) throw new Error(`${where}.app.env must be a map of name -> value`);
  const command = app.command === undefined ? undefined : text(app.command, `${where}.app.command`);

  const sealedRaw = raw.sealed ?? true;
  if (typeof sealedRaw !== 'boolean') throw new Error(`${where}.sealed must be true or false`);
  if (sealedRaw && command)
    throw new Error(
      `${where}: an app run as a host command cannot be sealed; build it as a container (app.build or app.image) or set sealed: false`,
    );

  const deps = raw.dependencies ?? {};
  if (!isRecord(deps)) throw new Error(`${where}.dependencies must be a map of name -> dependency`);
  const dependencies: Record<string, DependencyDecl> = {};
  for (const [name, value] of Object.entries(deps)) {
    const at = `${where}.dependencies.${name}`;
    if (!NAME.test(name)) throw new Error(`${at}: a name is a lower-case DNS label (it is the host name inside)`);
    if ((RESERVED as readonly string[]).includes(name)) throw new Error(`${at}: "${name}" is reserved`);
    if (!isRecord(value)) throw new Error(`${at} must be a map`);
    const kind = text(value.kind, `${at}.kind`);
    if (!kindOf(kind)) throw new Error(`${at}.kind "${kind}" is not in the catalog (${catalogKinds().join(', ')})`);
    if (value.ports !== undefined)
      throw new Error(`${at}: host ports are chosen per run and never fixed, so runs cannot collide; remove ports`);
    const options: Record<string, unknown> = isRecord(value.options) ? { ...value.options } : {};
    for (const [key, item] of Object.entries(value))
      if (!['kind', 'image', 'options', 'faults'].includes(key)) options[key] = item;
    // The kind names which options are files: those resolve against the service directory, the others stay as
    // written. A file option the kind does not take is refused rather than mounted nowhere.
    const pathOptions = kindOf(kind)?.pathOptions ?? [];
    if (options.seed !== undefined && !pathOptions.includes('seed'))
      throw new Error(
        `${at}.seed: kind ${kind} takes ${pathOptions.length ? pathOptions.join(', ') : 'no file options'} instead`,
      );
    for (const key of pathOptions) {
      const value = options[key];
      if (value === undefined) continue;
      if (typeof value !== 'string' || value === '') throw new Error(`${at}.${key} must be a file path`);
      options[key] = isAbsolute(value) ? value : resolve(dirs.service, value);
    }
    const serviceDirOption = kindOf(kind)?.serviceDirOption;
    if (serviceDirOption !== undefined) {
      if (options[serviceDirOption] !== undefined)
        throw new Error(`${at}.${serviceDirOption} is set by vgate (the service's directory); remove it`);
      options[serviceDirOption] = dirs.service;
    }
    if (value.faults !== undefined && typeof value.faults !== 'boolean')
      throw new Error(`${at}.faults must be true or false`);
    dependencies[name] = {
      kind,
      image: value.image === undefined ? undefined : text(value.image, `${at}.image`),
      options,
      faults: value.faults === true,
    };
  }

  // Options that name another dependency (the Service Bus emulator's SQL Server) are checked against the others now,
  // when the whole block is known.
  const siblings = Object.fromEntries(
    Object.entries(dependencies).map(([name, dep]) => [name, { kind: dep.kind, options: dep.options }]),
  );
  for (const [name, dep] of Object.entries(dependencies)) {
    try {
      kindOf(dep.kind)?.validate?.({ name, options: dep.options, dependencies: siblings });
    } catch (error) {
      throw new Error(`${where}.dependencies.${name}: ${(error as Error).message}`, { cause: error });
    }
  }

  const health = app.health === undefined ? '/' : text(app.health, `${where}.app.health`);
  return {
    sealed: sealedRaw,
    app: {
      build,
      image: app.image === undefined ? undefined : text(app.image, `${where}.app.image`),
      command,
      port,
      ports,
      env: Object.fromEntries(Object.entries(env).map(([key, item]) => [key, String(item)])),
      health: health.startsWith('/') ? health : `/${health}`,
    },
    dependencies,
  };
}
