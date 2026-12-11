/**
 * A kind of dependency a sealed environment can start: its image, ports, configuration, health check and the values
 * it exports to the app (inside the environment) and to the tests (on the host). One file per kind under
 * framework/env/catalog/, registered in index.ts. This contract is stable: kinds are added, the shape does not change.
 */

/** Where something is reached: a host name and its named ports. */
export interface Endpoint {
  /** Inside the environment: the dependency's service name. From the tests: 127.0.0.1. */
  host: string;
  /** Port name -> port number as seen from that side. */
  ports: Record<string, number>;
}

/** What a kind may read of another dependency of the same environment. */
export interface SiblingDependency {
  kind: string;
  /** `options:` of that dependency, as written. */
  options: Record<string, unknown>;
}

/** Options given to every hook of a kind. */
export interface KindContext {
  /** The dependency's name in service.yaml, which is also its host name inside the environment. */
  name: string;
  /** `options:` of the dependency in service.yaml, as written. */
  options: Record<string, unknown>;
  /**
   * Every dependency of the environment by name, this one included, for a kind that names another (the Service Bus
   * emulator names its SQL Server). Set when an environment is declared and planned; absent in a hook called on its own.
   */
  dependencies?: Record<string, SiblingDependency>;
  /** How the tests on the host reach the dependency (through the edge). Known before any container starts. */
  external: Endpoint;
  /** How the app reaches the dependency inside the environment. */
  internal: Endpoint;
  /** The run's environment directory (absolute): files from `files` are written under `<envDir>/<name>/`. */
  envDir?: string;
  /**
   * Set for a `vgate resources` run only: a kind that can count the work it does (Postgres: pg_stat_statements) turns
   * its counter on, which every other run leaves off (docs/resources.md).
   */
  measure?: boolean;
}

export type HealthCheck =
  /** A command run inside the container (`docker compose exec`); healthy when it exits 0. */
  | { exec: string[] }
  /** An HTTP GET from the host through the edge; healthy on 2xx. */
  | { http: { port: string; path: string } }
  /**
   * A TCP connection from the host through the edge. Proves nothing in a sealed environment: the edge accepts the
   * connection before the dependency is up. No built-in kind uses it (framework/deps/catalog.test.ts); use `exec`.
   */
  | { tcp: { port: string } };

export interface DependencyKind {
  kind: string;
  /** A pinned image that exists (`name:version`, never `latest`). service.yaml may override it with `image:`. */
  defaultImage: string;
  /**
   * Port name -> container port. Every port is reachable inside the environment; the ones listed in `published` are
   * also reachable from the tests on the host, through the edge, on a host port chosen per run.
   */
  ports: Record<string, number>;
  /** The port names the tests need from the host. Default: all of them. */
  published?: string[];
  /**
   * Checks this dependency against the others of its environment, when the environment is declared (before anything is
   * planned or started): throw to refuse it. For options that name another dependency.
   */
  validate?(ctx: Pick<KindContext, 'name' | 'options'> & { dependencies: Record<string, SiblingDependency> }): void;
  /** Container environment variables. */
  environment?(ctx: KindContext): Record<string, string>;
  /** Container command (overrides the image's). */
  command?(ctx: KindContext): string[];
  /**
   * Options that name files (a seed script, init scripts, a realm export). vgate resolves them against the service
   * directory before any hook sees them, so hooks always get absolute paths. Default: none.
   */
  pathOptions?: string[];
  /**
   * The option that vgate fills with the absolute path of the service directory, for a kind whose file options must stay
   * inside a directory of the service (grpc-sim: `<service>/deps`). Writing that option in service.yaml is refused.
   */
  serviceDirOption?: string;
  /** Files mounted read-only into the container: absolute host path -> container path. */
  mounts?(ctx: KindContext): Record<string, string>;
  /**
   * Files vgate writes under `<envDir>/<name>/` before the environment starts (relative path -> contents), for a kind
   * that needs generated configuration or vgate's own code inside its container. Mount them with `mounts`, from
   * `${ctx.envDir}/${ctx.name}/<path>`: the environment directory is visible to the Docker daemon wherever the
   * environment's other files are (a cache directory outside the project may not be). Default: none.
   */
  files?(ctx: KindContext): Record<string, string>;
  /** The image's platform when it is not published for the host's (e.g. `linux/amd64`, run under emulation). */
  platform?: string;
  health: HealthCheck;
  /** Seconds to wait for health; default 60. */
  healthTimeout?: number;
  /** Commands run inside the container once healthy (create topics, buckets, users...), in order. */
  setup?(ctx: KindContext): string[][];
  /**
   * Named values for placeholders (`{name.url}`), from one side: called once with the internal endpoint (values for the
   * app's env) and once with the external one (values for service.yaml's environments block, read by the tests).
   */
  exports(endpoint: Endpoint, ctx: KindContext): Record<string, string>;
}
