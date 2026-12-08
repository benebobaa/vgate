/**
 * Valkey (the Linux Foundation fork of Redis, BSD-3-Clause). Wire-compatible with Redis; same exports as the `redis`
 * kind so any Redis client and both the `cache` and `streams` test helpers talk to it unchanged. No options.
 */
import type { DependencyKind, KindContext } from './types.ts';

function assertNoOptions(ctx: KindContext): void {
  const unknown = Object.keys(ctx.options);
  if (unknown.length > 0) throw new Error(`${ctx.name}: valkey takes no options (got ${unknown.join(', ')})`);
}

export const valkey: DependencyKind = {
  kind: 'valkey',
  defaultImage: 'valkey/valkey:9.0.6-alpine',
  ports: { main: 6379 },
  // Cap memory at 128 MB and disable RDB/AOF snapshots (background fork can double RSS): a 7 GB CI runner runs several
  // dependencies side by side and a sealed environment needs no disk persistence.
  command: (ctx) => {
    assertNoOptions(ctx);
    return ['valkey-server', '--save', '', '--appendonly', 'no', '--maxmemory', '128mb'];
  },
  health: { exec: ['valkey-cli', 'ping'] },
  healthTimeout: 30,
  exports: (endpoint, ctx) => {
    assertNoOptions(ctx);
    return {
      url: `redis://${endpoint.host}:${endpoint.ports.main}`,
      host: endpoint.host,
      port: String(endpoint.ports.main),
    };
  },
};
