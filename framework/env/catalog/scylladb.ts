/**
 * ScyllaDB (CQL-compatible, native arm64 and amd64).
 *
 * Options: `keyspace` (default `app`, created once healthy with NetworkTopologyStrategy RF=1: Scylla 2026 creates tablet keyspaces,
 * which refuse SimpleStrategy), `datacenter` (only the default
 * `datacenter1`; another name is refused), `init: file.cql` (run once healthy via `cqlsh -k <keyspace> -f`, failing setup on any CQL error).
 *
 * Runs with `--smp 1 --memory 512M --overprovisioned 1 --developer-mode 1` so Seastar stays within 1 CPU and 512 MB
 * RAM and skips production I/O checks on a 7 GB CI runner.
 */
import { basename } from 'node:path';
import { CASSANDRA_DEFAULT_DATACENTER, cassandraOptions, type CassandraKindOptions } from './cassandra.ts';
import { CONTAINER_ADDRESS, shQuote } from './shell.ts';
import type { DependencyKind, KindContext } from './types.ts';

/** Same options as cassandra, except that Scylla's datacenter is fixed (`--developer-mode` names it datacenter1). */
function scyllaOptions(ctx: KindContext): CassandraKindOptions {
  const opts = cassandraOptions(ctx);
  if (opts.datacenter !== CASSANDRA_DEFAULT_DATACENTER)
    throw new Error(
      `${ctx.name}: ScyllaDB's datacenter is fixed to ${CASSANDRA_DEFAULT_DATACENTER}; datacenter ${opts.datacenter} would be ignored`,
    );
  return opts;
}

export const scylladb: DependencyKind = {
  kind: 'scylladb',
  defaultImage: 'scylladb/scylla:2026.3.6',
  ports: { main: 9042 },
  pathOptions: ['init'],
  // 1 shard + 512 MB memory + overprovisioned/developer-mode keeps Seastar lightweight on a 7 GB CI runner.
  command: (ctx) => {
    scyllaOptions(ctx);
    return ['--smp', '1', '--memory', '512M', '--overprovisioned', '1', '--developer-mode', '1'];
  },
  mounts: (ctx) => {
    const opts = scyllaOptions(ctx);
    return opts.init ? { [opts.init]: `/vgate/init/${basename(opts.init)}` } : {};
  },
  // Scylla's CQL server listens on the container's own address, not on 127.0.0.1, so cqlsh is pointed at that address
  // (`hostname -i`, the first address if it lists several). Answering a query proves the native CQL listener is up, not merely that the port is open.
  health: {
    exec: ['sh', '-c', `${CONTAINER_ADDRESS} cqlsh "$H" 9042 -e "SELECT release_version FROM system.local" >/dev/null`],
  },
  healthTimeout: 300,
  setup: (ctx) => {
    const opts = scyllaOptions(ctx);
    const commands: string[][] = [
      [
        'sh',
        '-c',
        `${CONTAINER_ADDRESS} cqlsh "$H" 9042 -e "CREATE KEYSPACE IF NOT EXISTS ${opts.keyspace} WITH replication = {'class': 'NetworkTopologyStrategy', '${opts.datacenter}': 1}"`,
      ],
    ];
    // cqlsh -f exits non-zero on a CQL error, so a broken init file fails the setup.
    if (opts.init)
      commands.push([
        'sh',
        '-c',
        `${CONTAINER_ADDRESS} cqlsh "$H" 9042 -k ${opts.keyspace} -f ${shQuote(`/vgate/init/${basename(opts.init)}`)}`,
      ]);
    return commands;
  },
  exports: (endpoint, ctx) => {
    const opts = scyllaOptions(ctx);
    const port = String(endpoint.ports.main);
    return {
      url: `cassandra://${endpoint.host}:${port}/${opts.keyspace}`,
      contactPoints: `${endpoint.host}:${port}`,
      host: endpoint.host,
      port,
      keyspace: opts.keyspace,
      datacenter: opts.datacenter,
    };
  },
};
