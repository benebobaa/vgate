/**
 * Apache Pulsar 4.x standalone (`bin/pulsar standalone`) with function worker and stream storage off.
 *
 * Options:
 * - `topics`: list of topic names created once healthy via the admin REST API. Short names like `orders.events`
 *   default to `persistent://public/default/<name>`; full `persistent://tenant/namespace/topic` and
 *   `non-persistent://tenant/namespace/topic` names are also accepted.
 * - `mem` (default `-Xms256m -Xmx512m -XX:MaxDirectMemorySize=256m`): `PULSAR_MEM` JVM memory options, kept small so
 *   standalone Pulsar fits alongside other dependencies on a 7 GB CI runner.
 *
 * Exports: `url` / `serviceUrl` (`pulsar://host:6650` for apps), `httpUrl` (admin REST API), `wsUrl` (WebSocket API
 * used by the `PulsarTopics` helper), `host`, `port`, `httpPort`.
 */
import type { DependencyKind, KindContext } from './types.ts';

export const PULSAR_DEFAULT_MEM = '-Xms256m -Xmx512m -XX:MaxDirectMemorySize=256m';

const ALLOWED_OPTIONS = new Set(['topics', 'mem']);
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FULL_TOPIC =
  /^(persistent|non-persistent):\/\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
const MEM_FLAG = /^(-Xm[sx][1-9]\d*[mMgG]|-XX:MaxDirectMemorySize=[1-9]\d*[mMgG])$/;

export interface ParsedPulsarTopic {
  domain: 'persistent' | 'non-persistent';
  tenant: string;
  namespace: string;
  name: string;
  full: string;
}

export interface PulsarOptions {
  topics: ParsedPulsarTopic[];
  mem: string;
}

/** Parses either a short topic name (`orders.events`) or a full Pulsar topic URI (`persistent://tenant/ns/name`). */
export function parsePulsarTopic(raw: string, where = 'topic'): ParsedPulsarTopic {
  if (SEGMENT.test(raw)) {
    return {
      domain: 'persistent',
      tenant: 'public',
      namespace: 'default',
      name: raw,
      full: `persistent://public/default/${raw}`,
    };
  }
  const match = FULL_TOPIC.exec(raw);
  if (!match) {
    throw new Error(
      `${where}: invalid Pulsar topic ${JSON.stringify(raw)} (use a plain name like "orders.events" or "(non-)persistent://tenant/namespace/topic")`,
    );
  }
  const [, domain, tenant, namespace, name] = match;
  return {
    domain: domain as 'persistent' | 'non-persistent',
    tenant,
    namespace,
    name,
    full: `${domain}://${tenant}/${namespace}/${name}`,
  };
}

function assertKnownOptions(ctx: KindContext): void {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `${ctx.name}: unknown pulsar option(s): ${unknown.join(', ')} (allowed: ${[...ALLOWED_OPTIONS].join(', ')})`,
    );
  }
}

function readTopics(ctx: KindContext): ParsedPulsarTopic[] {
  const raw = ctx.options.topics;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string')) {
    throw new Error(`${ctx.name}.topics must be a list of Pulsar topic names`);
  }
  const seen = new Set<string>();
  const out: ParsedPulsarTopic[] = [];
  for (const item of raw) {
    const parsed = parsePulsarTopic(item, `${ctx.name}.topics`);
    if (seen.has(parsed.full)) throw new Error(`${ctx.name}.topics: duplicate topic ${JSON.stringify(item)}`);
    seen.add(parsed.full);
    out.push(parsed);
  }
  return out;
}

function readMem(ctx: KindContext): string {
  const raw = ctx.options.mem;
  if (raw === undefined) return PULSAR_DEFAULT_MEM;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`${ctx.name}: mem must be JVM memory flags (e.g. "${PULSAR_DEFAULT_MEM}")`);
  }
  const parts = raw.trim().split(/\s+/);
  if (!parts.every((part) => MEM_FLAG.test(part))) {
    throw new Error(
      `${ctx.name}: mem ${JSON.stringify(raw)} may contain only -Xms, -Xmx, or -XX:MaxDirectMemorySize flags`,
    );
  }
  return parts.join(' ');
}

/** Validates and resolves `pulsar` options. */
export function pulsarOptions(ctx: KindContext): PulsarOptions {
  assertKnownOptions(ctx);
  return {
    topics: readTopics(ctx),
    mem: readMem(ctx),
  };
}

export const pulsar: DependencyKind = {
  kind: 'pulsar',
  defaultImage: 'apachepulsar/pulsar:4.2.5',
  ports: { main: 6650, http: 8080 },
  environment: (ctx) => {
    const opts = pulsarOptions(ctx);
    return {
      // Keep JVM heap + Netty direct memory small so standalone Pulsar fits on a 7 GB CI runner.
      PULSAR_MEM: opts.mem,
    };
  },
  // Standalone broker with the function worker and BookKeeper stream storage switched off to cut startup time and RAM.
  command: () => ['bin/pulsar', 'standalone', '--no-functions-worker', '--no-stream-storage'],
  // Proves the broker admin API is up and answering `ok` (the WebSocket service runs on the same 8080 HTTP server), and
  // that the default namespace exists: standalone creates `public/default` a moment after the broker reports healthy,
  // and a topic or reader on it fails until then.
  health: {
    exec: [
      'sh',
      '-c',
      'curl -sf http://127.0.0.1:8080/admin/v2/brokers/health | grep -qx ok && curl -sf -o /dev/null http://127.0.0.1:8080/admin/v2/namespaces/public/default',
    ],
  },
  healthTimeout: 180,
  // Idempotent (each is retried until it succeeds): a tenant, a namespace or a topic that exists answers 409. Tenants and
  // namespaces other than public/default must exist before a topic in them (the admin API answers 404 otherwise).
  setup: (ctx) => {
    const { topics } = pulsarOptions(ctx);
    const put = (path: string, body?: object): string[] => [
      'sh',
      '-c',
      'status=$(curl -s -o /dev/null -w "%{http_code}" -X PUT -H "Content-Type: application/json" ${2:+-d "$2"} "$1") && (test "$status" = 204 || test "$status" = 200 || test "$status" = 409)',
      'sh',
      `http://127.0.0.1:8080/admin/v2/${path}`,
      ...(body ? [JSON.stringify(body)] : []),
    ];
    const tenants = [...new Set(topics.map((t) => t.tenant))].filter((tenant) => tenant !== 'public');
    const namespaces = [...new Set(topics.map((t) => `${t.tenant}/${t.namespace}`))].filter(
      (namespace) => namespace !== 'public/default',
    );
    return [
      // `standalone` is the cluster name `pulsar standalone` runs as.
      ...tenants.map((tenant) => put(`tenants/${tenant}`, { allowedClusters: ['standalone'], adminRoles: [] })),
      ...namespaces.map((namespace) => put(`namespaces/${namespace}`)),
      ...topics.map((t) => put(`${t.domain}/${t.tenant}/${t.namespace}/${t.name}`)),
    ];
  },
  exports: (endpoint, ctx) => {
    pulsarOptions(ctx);
    const serviceUrl = `pulsar://${endpoint.host}:${endpoint.ports.main}`;
    return {
      url: serviceUrl,
      serviceUrl,
      httpUrl: `http://${endpoint.host}:${endpoint.ports.http}`,
      wsUrl: `ws://${endpoint.host}:${endpoint.ports.http}`,
      host: endpoint.host,
      port: String(endpoint.ports.main),
      httpPort: String(endpoint.ports.http),
    };
  },
};
