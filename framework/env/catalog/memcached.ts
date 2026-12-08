/**
 * Memcached. Option: `memoryMb` (integer 1..512, default `64`, passed as `-m`). Exports: `url`
 * (`memcached://host:port`), `address` (`host:port`), `host`, `port`.
 */
import type { DependencyKind, KindContext } from './types.ts';

const ALLOWED_OPTIONS = new Set(['memoryMb']);
const DEFAULT_MEMORY_MB = 64;

export function memcachedMemoryMb(ctx: KindContext): number {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) throw new Error(`${ctx.name}: unknown memcached option(s): ${unknown.join(', ')}`);
  const raw = ctx.options.memoryMb;
  if (raw === undefined) return DEFAULT_MEMORY_MB;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 512)
    throw new Error(`${ctx.name}.memoryMb must be an integer between 1 and 512 (got ${JSON.stringify(raw)})`);
  return raw;
}

export const memcached: DependencyKind = {
  kind: 'memcached',
  defaultImage: 'memcached:1.6.44-alpine',
  ports: { main: 11211 },
  // `-m 64` caps item memory at 64 MB (default) so a 7 GB CI runner can run several dependencies side by side.
  command: (ctx) => ['memcached', '-m', String(memcachedMemoryMb(ctx))],
  // Send `version` and `quit` over the text protocol inside the container: proves memcached itself answers (not just
  // an open TCP port) and closes cleanly without waiting on an idle timeout.
  health: {
    exec: ['sh', '-c', "printf 'version\\r\\nquit\\r\\n' | nc 127.0.0.1 11211 | grep -q '^VERSION '"],
  },
  healthTimeout: 30,
  exports: (endpoint, ctx) => {
    memcachedMemoryMb(ctx);
    const port = String(endpoint.ports.main);
    return {
      url: `memcached://${endpoint.host}:${port}`,
      address: `${endpoint.host}:${port}`,
      host: endpoint.host,
      port,
    };
  },
};
