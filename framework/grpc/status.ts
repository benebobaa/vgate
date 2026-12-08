/**
 * Canonical gRPC status codes and rich error details (`google.rpc.Status` binary trailer encoding) for `grpc-stub`.
 */
import protobuf from 'protobufjs';
import { validateOutgoingMetadata } from './metadata.ts';
import { encodeMessage, validateMessage, type ProtoContract } from './proto.ts';

export const GRPC_STATUS_BY_CODE = {
  0: 'OK',
  1: 'CANCELLED',
  2: 'UNKNOWN',
  3: 'INVALID_ARGUMENT',
  4: 'DEADLINE_EXCEEDED',
  5: 'NOT_FOUND',
  6: 'ALREADY_EXISTS',
  7: 'PERMISSION_DENIED',
  8: 'RESOURCE_EXHAUSTED',
  9: 'FAILED_PRECONDITION',
  10: 'ABORTED',
  11: 'OUT_OF_RANGE',
  12: 'UNIMPLEMENTED',
  13: 'INTERNAL',
  14: 'UNAVAILABLE',
  15: 'DATA_LOSS',
  16: 'UNAUTHENTICATED',
} as const;

export type GrpcStatusCode = keyof typeof GRPC_STATUS_BY_CODE;
export type GrpcStatusName = (typeof GRPC_STATUS_BY_CODE)[GrpcStatusCode];
export type GrpcErrorStatusName = Exclude<GrpcStatusName, 'OK'>;

export const GRPC_STATUS_BY_NAME: Readonly<Record<GrpcStatusName, GrpcStatusCode>> = {
  OK: 0,
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16,
};

export const GRPC_ERROR_STATUS_NAMES: readonly GrpcErrorStatusName[] = (
  Object.keys(GRPC_STATUS_BY_NAME) as GrpcStatusName[]
).filter((name): name is GrpcErrorStatusName => name !== 'OK');

/** One `google.protobuf.Any` entry inside `google.rpc.Status.details` (`grpc-status-details-bin`), already encoded. */
export interface GrpcErrorDetail {
  typeUrl: string;
  value: Uint8Array;
}

/**
 * One error detail as a test writes it: a message type that the loaded contract declares (vendor
 * `google/rpc/error_details.proto` under `deps/` to use `google.rpc.ErrorInfo` and friends) and its fields as JSON.
 * vgate validates the fields like any reply message and encodes the `google.protobuf.Any` itself.
 */
export interface GrpcStatusDetail {
  /** Full name of a message type in the contract (`google.rpc.ErrorInfo`), or `type.googleapis.com/<name>`. */
  type: string;
  value: Record<string, unknown>;
}

/** A gRPC error status an expectation answers with (`error`) or ends a stream with (`trailingStatus`). */
export interface GrpcStatusReply {
  /** Canonical gRPC error status name (e.g. `'NOT_FOUND'`) or numeric code `1..16`. */
  status: GrpcErrorStatusName | number;
  /** Optional `grpc-message` text sent to the client (`err.details` in `@grpc/grpc-js`). */
  message?: string;
  /**
   * Optional typed error details. vgate encodes them into the `google.rpc.Status` of `grpc-status-details-bin` with the
   * same code and message as `grpc-status` and `grpc-message`, so the two cannot disagree. Raw bytes are refused.
   */
  details?: GrpcStatusDetail[];
  /** Optional trailing metadata sent alongside the error status (never a reserved key: grpc-*, content-type...). */
  metadata?: Record<string, string | Uint8Array>;
}

const VALID_STATUS_REPLY_KEYS = new Set(['status', 'message', 'details', 'metadata']);
const TYPE_URL_PREFIX = 'type.googleapis.com/';

/** Maps a numeric gRPC status code to its canonical uppercase name, or undefined if out of range. */
export function statusNameOf(code: number): GrpcStatusName | undefined {
  if (!Number.isInteger(code) || code < 0 || code > 16) return undefined;
  return GRPC_STATUS_BY_CODE[code as GrpcStatusCode];
}

/** Returns whether `value` is a valid canonical non-OK gRPC error status name or numeric code `1..16`. */
export function isGrpcErrorStatusCode(value: unknown): boolean {
  if (typeof value === 'string') {
    return Object.prototype.hasOwnProperty.call(GRPC_STATUS_BY_NAME, value) && value !== 'OK';
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= 16;
  }
  return false;
}

/** Resolves a gRPC error status name or code (`1..16`) or returns a validation error. */
export function resolveGrpcErrorStatus(
  status: unknown,
): { code: Exclude<GrpcStatusCode, 0>; name: GrpcErrorStatusName } | { error: string } {
  if (typeof status === 'string') {
    if (status === 'OK') {
      return {
        error: 'an error status must not be "OK"; answer OK with `reply`',
      };
    }
    if (Object.prototype.hasOwnProperty.call(GRPC_STATUS_BY_NAME, status)) {
      const name = status as GrpcErrorStatusName;
      return { code: GRPC_STATUS_BY_NAME[name] as Exclude<GrpcStatusCode, 0>, name };
    }
    return {
      error: `invalid gRPC status code ${JSON.stringify(status)} (expected one of: ${GRPC_ERROR_STATUS_NAMES.join(', ')})`,
    };
  }
  if (typeof status === 'number') {
    if (status === 0) {
      return {
        error: 'an error status must not be 0 (OK); answer OK with `reply`',
      };
    }
    if (Number.isInteger(status) && status >= 1 && status <= 16) {
      const code = status as Exclude<GrpcStatusCode, 0>;
      return { code, name: GRPC_STATUS_BY_CODE[code] };
    }
    return {
      error: `invalid gRPC status code ${String(status)} (expected an integer 1..16 or canonical status name)`,
    };
  }
  return {
    error: `invalid gRPC status code ${JSON.stringify(status)} (expected a canonical status name or integer 1..16)`,
  };
}

/**
 * Encodes a standard `google.rpc.Status` protobuf payload for the `grpc-status-details-bin` trailer:
 *   int32 code = 1;
 *   string message = 2;
 *   repeated google.protobuf.Any details = 3; // { string type_url = 1; bytes value = 2; }
 */
export function encodeGoogleRpcStatus(code: number, message: string, details: readonly GrpcErrorDetail[]): Buffer {
  const writer = protobuf.Writer.create();
  if (code !== 0) writer.uint32((1 << 3) | 0).int32(code);
  if (message !== '') writer.uint32((2 << 3) | 2).string(message);
  for (const detail of details) {
    const anyWriter = protobuf.Writer.create();
    if (detail.typeUrl !== '') anyWriter.uint32((1 << 3) | 2).string(detail.typeUrl);
    if (detail.value.byteLength > 0) anyWriter.uint32((2 << 3) | 2).bytes(detail.value);
    writer.uint32((3 << 3) | 2).bytes(anyWriter.finish());
  }
  return Buffer.from(writer.finish());
}

/**
 * Validates an error status (`error` or `trailingStatus` of an expectation) before registration: the status, the
 * message, typed details that `contract` declares (encoded here, with the status's own code) and the trailing metadata.
 * `label` names the key in the reasons.
 */
export function validateStatusReply(
  reply: GrpcStatusReply,
  contract: ProtoContract,
  label = 'error',
): {
  violations: string[];
  code?: Exclude<GrpcStatusCode, 0>;
  name?: GrpcErrorStatusName;
  message?: string;
  detailsBin?: Buffer;
} {
  const violations: string[] = [];
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
    return { violations: [`${label} must be an object { status, message?, details?, metadata? }`] };
  }
  for (const key of Object.keys(reply)) {
    if (!VALID_STATUS_REPLY_KEYS.has(key)) {
      violations.push(`${label} has unknown field "${key}" (allowed: status, message, details, metadata)`);
    }
  }

  const resolved = resolveGrpcErrorStatus(reply.status);
  if ('error' in resolved) {
    violations.push(`${label}.status: ${resolved.error}`);
    return { violations };
  }

  let message = '';
  if (reply.message !== undefined) {
    if (typeof reply.message !== 'string') {
      violations.push(`${label}.message must be a string (got ${typeof reply.message})`);
    } else {
      message = reply.message;
    }
  }

  let detailsBin: Buffer | undefined;
  if (reply.details !== undefined) {
    if (!Array.isArray(reply.details)) {
      violations.push(
        `${label}.details must be an array of { type, value } (a message type of the contract and its fields as JSON); ` +
          'raw bytes and strings are refused',
      );
    } else {
      const entries: GrpcErrorDetail[] = [];
      const before = violations.length;
      for (let i = 0; i < reply.details.length; i += 1) {
        const at = `${label}.details[${i}]`;
        const item: unknown = reply.details[i];
        if (!item || typeof item !== 'object' || Array.isArray(item) || item instanceof Uint8Array) {
          violations.push(`${at} must be { type: <message type of the contract>, value: { ...fields } }`);
          continue;
        }
        const detail = item as Record<string, unknown>;
        const extra = Object.keys(detail).filter((key) => key !== 'type' && key !== 'value');
        if (extra.length > 0) violations.push(`${at} has unknown field(s) ${extra.join(', ')} (allowed: type, value)`);
        if (typeof detail.type !== 'string' || detail.type.trim() === '') {
          violations.push(`${at}.type must be the full name of a message type declared in the contract`);
          continue;
        }
        const name = (detail.type.startsWith(TYPE_URL_PREFIX) ? detail.type.slice(TYPE_URL_PREFIX.length) : detail.type)
          .replace(/^\./, '')
          .trim();
        const found = name.includes('/') ? null : contract.root.lookup(name);
        if (!(found instanceof protobuf.Type)) {
          violations.push(
            `${at}.type "${detail.type}" is not a message type of the contract ${contract.filePath} ` +
              '(vendor the .proto that declares it under deps/ and import it, e.g. google/rpc/error_details.proto)',
          );
          continue;
        }
        const checked = validateMessage(found, detail.value, `${at}.value`);
        if (checked.violations.length > 0 || !checked.normalized) {
          violations.push(...checked.violations);
          continue;
        }
        entries.push({ typeUrl: `${TYPE_URL_PREFIX}${name}`, value: encodeMessage(found, checked.normalized) });
      }
      if (violations.length === before) {
        detailsBin = encodeGoogleRpcStatus(resolved.code, message, entries);
      }
    }
  }

  violations.push(...validateOutgoingMetadata(reply.metadata, `${label}.metadata`));

  return {
    violations,
    code: resolved.code,
    name: resolved.name,
    message,
    detailsBin,
  };
}
