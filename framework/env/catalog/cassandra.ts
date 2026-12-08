/**
 * Apache Cassandra 5.0 (native arm64 and amd64).
 *
 * Options: `keyspace` (default `app`, created once healthy with SimpleStrategy RF=1), `datacenter` (default
 * `datacenter1`), `init: file.cql` (run once healthy via `cqlsh -k <keyspace> -f`, failing setup on any CQL error).
 *
 * JVM heap is kept small (`MAX_HEAP_SIZE=512M`, `HEAP_NEWSIZE=128M`) — the smallest heap Cassandra 5.0 boots cleanly
 * with so several dependencies fit on a 7 GB CI runner.
 */
import { basename } from 'node:path';
import type { DependencyKind, KindContext } from './types.ts';

export const CASSANDRA_DEFAULT_KEYSPACE = 'app';
export const CASSANDRA_DEFAULT_DATACENTER = 'datacenter1';

const ALLOWED_OPTIONS = new Set(['keyspace', 'datacenter', 'init', 'migrate']);
const KEYSPACE = /^[a-z][a-z0-9_]{0,47}$/;
const DATACENTER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

export interface CassandraKindOptions {
  keyspace: string;
  datacenter: string;
  init?: string;
}

function rejectUnknownOptions(ctx: KindContext): void {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) throw new Error(`${ctx.name}: unknown option(s) ${unknown.join(', ')}`);
}

export function cassandraOptions(ctx: KindContext): CassandraKindOptions {
  rejectUnknownOptions(ctx);
  const rawKeyspace = ctx.options.keyspace;
  const keyspace = rawKeyspace === undefined ? CASSANDRA_DEFAULT_KEYSPACE : rawKeyspace;
  if (typeof keyspace !== 'string' || !KEYSPACE.test(keyspace))
    throw new Error(`${ctx.name}.keyspace must be a lower-case CQL identifier (1-48 of a-z 0-9 _)`);
  if (keyspace === 'system' || keyspace.startsWith('system_'))
    throw new Error(`${ctx.name}: keyspace ${keyspace} is reserved by Cassandra; name an application keyspace`);

  const rawDc = ctx.options.datacenter;
  const datacenter = rawDc === undefined ? CASSANDRA_DEFAULT_DATACENTER : rawDc;
  if (typeof datacenter !== 'string' || !DATACENTER.test(datacenter))
    throw new Error(`${ctx.name}.datacenter must be a valid datacenter name (letters, digits, _ or -)`);

  const rawInit = ctx.options.init;
  if (rawInit !== undefined && (typeof rawInit !== 'string' || rawInit === ''))
    throw new Error(`${ctx.name}: init must be a non-empty file path`);

  return { keyspace, datacenter, init: rawInit };
}

export const cassandra: DependencyKind = {
  kind: 'cassandra',
  defaultImage: 'cassandra:5.0.8',
  ports: { main: 9042 },
  pathOptions: ['init'],
  environment: (ctx) => {
    const opts = cassandraOptions(ctx);
    return {
      // Smallest JVM heap Cassandra 5.0 reliably boots with so several dependencies fit on a 7 GB CI runner.
      MAX_HEAP_SIZE: '512M',
      HEAP_NEWSIZE: '128M',
      CASSANDRA_DC: opts.datacenter,
      CASSANDRA_CLUSTER_NAME: 'vgate',
      CASSANDRA_ENDPOINT_SNITCH: 'GossipingPropertyFileSnitch',
    };
  },
  mounts: (ctx) => {
    const opts = cassandraOptions(ctx);
    return opts.init ? { [opts.init]: `/vgate/init/${basename(opts.init)}` } : {};
  },
  // Proves the native CQL transport on 9042 answers queries, not merely that the port is open.
  health: {
    exec: ['sh', '-c', 'cqlsh 127.0.0.1 9042 -e "SELECT release_version FROM system.local" >/dev/null'],
  },
  healthTimeout: 420,
  setup: (ctx) => {
    const opts = cassandraOptions(ctx);
    const commands: string[][] = [
      [
        'cqlsh',
        '127.0.0.1',
        '9042',
        '-e',
        `CREATE KEYSPACE IF NOT EXISTS ${opts.keyspace} WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}`,
      ],
    ];
    if (opts.init) {
      commands.push(['cqlsh', '127.0.0.1', '9042', '-k', opts.keyspace, '-f', `/vgate/init/${basename(opts.init)}`]);
    }
    return commands;
  },
  exports: (endpoint, ctx) => {
    const opts = cassandraOptions(ctx);
    const port = String(endpoint.ports.main);
    // A non-default datacenter travels in the URL, which is where CassandraDb reads `localDataCenter` from.
    const dc =
      opts.datacenter === CASSANDRA_DEFAULT_DATACENTER ? '' : `?localDataCenter=${encodeURIComponent(opts.datacenter)}`;
    return {
      url: `cassandra://${endpoint.host}:${port}/${opts.keyspace}${dc}`,
      contactPoints: `${endpoint.host}:${port}`,
      host: endpoint.host,
      port,
      keyspace: opts.keyspace,
      datacenter: opts.datacenter,
    };
  },
};
