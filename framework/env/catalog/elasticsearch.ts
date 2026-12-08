/**
 * Elasticsearch 9.x single-node.
 *
 * Security is switched off inside the sealed environment (`xpack.security.enabled=false`): the container is isolated
 * on an internal Docker network and reachable only from the app and the test runner on loopback. A shared environment
 * points the `SearchIndex` helper at its own URL and credentials.
 *
 * Licence note: Elasticsearch's default distribution is dual-licensed under Elastic License 2.0 / SSPL / AGPL-3.0; the
 * container requires no licence-acceptance flag at start.
 *
 * Options:
 * - `indices`: list of index names or `{ name, mappings?, settings? }` specs created once healthy.
 * - `heap` (default `-Xms256m -Xmx512m`): `ES_JAVA_OPTS` heap cap, kept small so Elasticsearch runs alongside other
 *   dependencies on a 7 GB CI runner.
 */
import type { DependencyKind, KindContext } from './types.ts';

export const SEARCH_DEFAULT_HEAP = '-Xms256m -Xmx512m';

const ALLOWED_OPTIONS = new Set(['indices', 'heap']);
const INDEX_NAME = /^[a-z0-9][a-z0-9._-]{0,254}$/;
const HEAP_FLAG = /^-Xm[sx][1-9]\d*[mMgG]$/;

export interface SearchIndexSpec {
  name: string;
  mappings?: Record<string, unknown>;
  settings?: Record<string, unknown>;
}

export interface SearchKindOptions {
  indices: SearchIndexSpec[];
  heap: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Validates `indices` and `heap` options shared by the `elasticsearch` and `opensearch` kinds. */
export function parseSearchKindOptions(ctx: KindContext, kindLabel: string): SearchKindOptions {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `${ctx.name}: unknown ${kindLabel} option(s): ${unknown.join(', ')} (allowed: ${[...ALLOWED_OPTIONS].join(', ')})`,
    );
  }
  const indices = readIndices(ctx);
  const heap = readHeap(ctx);
  return { indices, heap };
}

function readIndices(ctx: KindContext): SearchIndexSpec[] {
  const raw = ctx.options.indices;
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`${ctx.name}.indices must be a list of index names or { name, mappings?, settings? } entries`);
  }
  const seen = new Set<string>();
  const out: SearchIndexSpec[] = [];
  for (const item of raw) {
    let spec: SearchIndexSpec;
    if (typeof item === 'string') {
      spec = { name: item };
    } else if (isRecord(item)) {
      const badKeys = Object.keys(item).filter((k) => k !== 'name' && k !== 'mappings' && k !== 'settings');
      if (badKeys.length > 0) {
        throw new Error(
          `${ctx.name}.indices: unknown field(s) ${badKeys.join(', ')} (allowed: name, mappings, settings)`,
        );
      }
      if (typeof item.name !== 'string') throw new Error(`${ctx.name}.indices: each entry needs a string name`);
      if (item.mappings !== undefined && !isRecord(item.mappings)) {
        throw new Error(`${ctx.name}.indices (${item.name}): mappings must be an object`);
      }
      if (item.settings !== undefined && !isRecord(item.settings)) {
        throw new Error(`${ctx.name}.indices (${item.name}): settings must be an object`);
      }
      spec = {
        name: item.name,
        ...(item.mappings ? { mappings: item.mappings } : {}),
        ...(item.settings ? { settings: item.settings } : {}),
      };
    } else {
      throw new Error(`${ctx.name}.indices entries must be strings or { name, mappings?, settings? } objects`);
    }
    if (!INDEX_NAME.test(spec.name) || spec.name === '.' || spec.name === '..') {
      throw new Error(
        `${ctx.name}.indices: invalid index name ${JSON.stringify(spec.name)} (use lowercase letters, digits, . _ -)`,
      );
    }
    if (seen.has(spec.name)) throw new Error(`${ctx.name}.indices: duplicate index ${JSON.stringify(spec.name)}`);
    seen.add(spec.name);
    out.push(spec);
  }
  return out;
}

function readHeap(ctx: KindContext): string {
  const raw = ctx.options.heap;
  if (raw === undefined) return SEARCH_DEFAULT_HEAP;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`${ctx.name}: heap must be JVM memory flags such as "${SEARCH_DEFAULT_HEAP}"`);
  }
  const parts = raw.trim().split(/\s+/);
  if (!parts.every((part) => HEAP_FLAG.test(part))) {
    throw new Error(
      `${ctx.name}: heap ${JSON.stringify(raw)} may contain only -Xms/-Xmx flags (e.g. "${SEARCH_DEFAULT_HEAP}")`,
    );
  }
  return parts.join(' ');
}

/** Idempotent `curl` setup commands to create each declared index once the cluster is healthy. */
export function buildIndexSetupCommands(indices: SearchIndexSpec[]): string[][] {
  return indices.map((spec) => {
    const body = JSON.stringify({
      ...(spec.settings ? { settings: spec.settings } : {}),
      ...(spec.mappings ? { mappings: spec.mappings } : {}),
    });
    return [
      'sh',
      '-c',
      'out=$(curl -s -w "\\n%{http_code}" -X PUT -H "Content-Type: application/json" -d "$2" "$1"); code=$(printf "%s" "$out" | tail -n 1); test "$code" = 200 || printf "%s" "$out" | grep -q resource_already_exists_exception',
      'sh',
      `http://127.0.0.1:9200/${spec.name}`,
      body,
    ];
  });
}

export const elasticsearch: DependencyKind = {
  kind: 'elasticsearch',
  defaultImage: 'docker.elastic.co/elasticsearch/elasticsearch:9.2.6',
  ports: { main: 9200 },
  environment: (ctx) => {
    const opts = parseSearchKindOptions(ctx, 'elasticsearch');
    return {
      'discovery.type': 'single-node',
      // Security off inside the sealed environment; shared environments pass their own URL and credentials.
      'xpack.security.enabled': 'false',
      'xpack.security.http.ssl.enabled': 'false',
      'xpack.security.transport.ssl.enabled': 'false',
      // Nothing may leave the sealed environment: no geoip database download at start.
      'ingest.geoip.downloader.enabled': 'false',
      // A nearly full CI disk must not make the indices read-only (the flood-stage watermark would, and every write
      // after it would fail with a 403 that has nothing to do with the test).
      'cluster.routing.allocation.disk.threshold_enabled': 'false',
      // Small JVM heap so Elasticsearch runs alongside other dependencies on a 7 GB CI runner.
      ES_JAVA_OPTS: opts.heap,
    };
  },
  health: {
    exec: ['curl', '-sf', 'http://127.0.0.1:9200/_cluster/health?wait_for_status=yellow&timeout=1s'],
  },
  healthTimeout: 300,
  setup: (ctx) => buildIndexSetupCommands(parseSearchKindOptions(ctx, 'elasticsearch').indices),
  exports: (endpoint, ctx) => {
    parseSearchKindOptions(ctx, 'elasticsearch');
    return {
      url: `http://${endpoint.host}:${endpoint.ports.main}`,
      host: endpoint.host,
      port: String(endpoint.ports.main),
    };
  },
};
