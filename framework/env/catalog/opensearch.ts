/**
 * OpenSearch 3.x single-node (Apache-2.0).
 *
 * Image note: uses OpenSearch's official AWS ECR Public registry (`public.ecr.aws/opensearchproject/opensearch:3.5.0`)
 * instead of Docker Hub to avoid anonymous pull rate limits on CI runners; identical multi-arch image (amd64 + arm64).
 *
 * The security plugin is disabled inside the sealed environment (`DISABLE_SECURITY_PLUGIN=true`,
 * `plugins.security.disabled=true`): the container is isolated on an internal Docker network and reachable only from
 * the app and the test runner on loopback. A shared environment points `SearchIndex` at its own URL and credentials.
 *
 * Options:
 * - `indices`: list of index names or `{ name, mappings?, settings? }` specs created once healthy.
 * - `heap` (default `-Xms256m -Xmx512m`): `OPENSEARCH_JAVA_OPTS` heap cap, kept small for a 7 GB CI runner.
 */
import { buildIndexSetupCommands, parseSearchKindOptions } from './elasticsearch.ts';
import type { DependencyKind } from './types.ts';

export const opensearch: DependencyKind = {
  kind: 'opensearch',
  defaultImage: 'public.ecr.aws/opensearchproject/opensearch:3.5.0',
  ports: { main: 9200 },
  environment: (ctx) => {
    const opts = parseSearchKindOptions(ctx, 'opensearch');
    return {
      'discovery.type': 'single-node',
      // Security plugin off inside the sealed environment; shared environments pass their own URL and credentials.
      DISABLE_SECURITY_PLUGIN: 'true',
      DISABLE_INSTALL_DEMO_CONFIG: 'true',
      // A nearly full CI disk must not make the indices read-only (the flood-stage watermark would, and every write
      // after it would fail with a 403 that has nothing to do with the test).
      'cluster.routing.allocation.disk.threshold_enabled': 'false',
      // Small JVM heap so OpenSearch runs alongside other dependencies on a 7 GB CI runner.
      OPENSEARCH_JAVA_OPTS: opts.heap,
    };
  },
  health: {
    exec: ['curl', '-sf', 'http://127.0.0.1:9200/_cluster/health?wait_for_status=yellow&timeout=1s'],
  },
  healthTimeout: 360,
  setup: (ctx) => buildIndexSetupCommands(parseSearchKindOptions(ctx, 'opensearch').indices),
  exports: (endpoint, ctx) => {
    parseSearchKindOptions(ctx, 'opensearch');
    return {
      url: `http://${endpoint.host}:${endpoint.ports.main}`,
      host: endpoint.host,
      port: String(endpoint.ports.main),
    };
  },
};
