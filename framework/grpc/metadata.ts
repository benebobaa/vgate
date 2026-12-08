/**
 * What an expectation may put into the metadata (headers and trailers) of its answer (docs/grpc.md). `@grpc/grpc-js`
 * copies user metadata over its own headers and trailers, so a user key named like one of gRPC's own would change what
 * the client sees (`grpc-status: 0` on an error), or break the framing (`content-type`). Those names are refused, and
 * so is any value `Metadata.set` would throw on when a call arrives: the simulator is shared by every test.
 */

/** Keys that HTTP/2 or gRPC own, besides everything that starts with `grpc-`. */
const RESERVED_KEYS: ReadonlySet<string> = new Set([
  'content-type',
  'content-length',
  'content-encoding',
  'accept-encoding',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'connection',
  'keep-alive',
  'proxy-connection',
  'host',
  'user-agent',
]);

/** A key grpc-js accepts: lower-case letters, digits, `_`, `.` and `-`. */
const LEGAL_KEY = /^[0-9a-z_.-]+$/;
/** A value of a non-binary key grpc-js accepts: printable ASCII only (no newline, no non-ASCII). */
const LEGAL_VALUE = /^[\x20-\x7e]*$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** True when `key` (any case) belongs to gRPC or HTTP/2 and so may not be set by an expectation. */
export function isReservedMetadataKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.startsWith('grpc-') || RESERVED_KEYS.has(lower);
}

/**
 * The reasons `raw` cannot be sent as response headers or trailers (empty when it can): key and value shapes as grpc-js
 * checks them, no reserved key, no two keys that differ only in case.
 */
export function validateOutgoingMetadata(raw: unknown, label: string): string[] {
  if (raw === undefined) return [];
  if (!isRecord(raw)) return [`${label} must be an object of key -> string | Uint8Array`];
  const violations: string[] = [];
  const seen = new Map<string, string>();
  for (const [key, value] of Object.entries(raw)) {
    const lower = key.toLowerCase();
    if (!LEGAL_KEY.test(lower)) {
      violations.push(`${label} key "${key}" is not a valid gRPC metadata key (lower-case letters, digits, _ . -)`);
      continue;
    }
    if (isReservedMetadataKey(lower)) {
      violations.push(
        `${label} key "${key}" is reserved: gRPC and HTTP/2 own grpc-* keys, content-type and the hop-by-hop headers ` +
          '(an error status, its message and its details are set with `error`, never with metadata)',
      );
      continue;
    }
    const earlier = seen.get(lower);
    if (earlier !== undefined) {
      violations.push(`${label} keys "${earlier}" and "${key}" are the same key`);
      continue;
    }
    seen.set(lower, key);
    if (lower.endsWith('-bin')) {
      if (!(value instanceof Uint8Array))
        violations.push(`${label} binary key "${key}" must have a Buffer/Uint8Array value`);
    } else if (typeof value !== 'string') {
      violations.push(`${label} key "${key}" must have a string value`);
    } else if (!LEGAL_VALUE.test(value)) {
      violations.push(
        `${label} key "${key}" has a value with characters outside printable ASCII (space to ~): ` +
          'use a -bin key for bytes',
      );
    }
  }
  return violations;
}
