/** Helpers for the `sh -c` commands of the database kinds (health checks and setup run inside the container). */

/** `value` as one single-quoted shell word, whatever it contains. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Sets `$H` to the container's own (first) address. `hostname -i` can list several (IPv4 and IPv6, several networks);
 * the first is enough. A server that listens on that address, not only on 127.0.0.1, is the real one: during an
 * image's own init phase a temporary server listens on 127.0.0.1 alone.
 */
export const CONTAINER_ADDRESS = 'H=$(hostname -i); H=${H%% *};';
