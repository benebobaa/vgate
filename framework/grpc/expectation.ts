/**
 * An expectation for the gRPC simulator, checked against the provider's `.proto` contract (docs/grpc.md). The test
 * side validates before it registers, and the simulator validates again from the JSON it receives (defence in depth):
 * both run this code. Pure: no server, no filesystem beyond the already loaded contract.
 */
import { hasConstrainingValue, validateMetadataMatcher, type MetadataMatcher } from './matching.ts';
import { validateOutgoingMetadata } from './metadata.ts';
import {
  buildFieldLookup,
  encodeMessage,
  normalizeMethodName,
  validateMessage,
  validatePartialMessage,
  type ProtoContract,
  type ProtoMethod,
} from './proto.ts';
import { validateStatusReply, type GrpcErrorStatusName, type GrpcStatusName, type GrpcStatusReply } from './status.ts';

/** The longest `delayMs` / `streamIntervalMs` (Node timers fire after 1 ms above 2^31-1 ms, so a limit is needed anyway). */
export const MAX_DELAY_MS = 60_000;

/**
 * Expectation passed to `grpc.<name>.on('pkg.Service/Method', spec)`; sent to the simulator as tagged JSON. Exactly one
 * of `reply` and `error` answers the call.
 */
export interface GrpcExpectationSpec {
  /**
   * Partial request message (validated against the input type) with at least one field: a stub must match on a value
   * this test made unique, or it answers other tests too. Predicate functions are not supported.
   */
  request?: Record<string, unknown>;
  /**
   * Incoming metadata matcher (lowercased header keys -> exact string, RegExp without the g and y flags, or Buffer for
   * `-bin`). A method whose input message has no fields (`google.protobuf.Empty`) is matched on metadata only, and the
   * matcher must then name at least one key.
   */
  metadata?: MetadataMatcher;
  /**
   * The answer message of the RPC, always read as a message of the output type:
   * - Unary methods: one output message object.
   * - Server-streaming methods: an array of output message objects.
   */
  reply?: Record<string, unknown> | Array<Record<string, unknown>>;
  /** A gRPC error status to answer with instead of `reply`: `{ status: 'NOT_FOUND', message?, details?, metadata? }`. */
  error?: GrpcStatusReply;
  /** Optional trailing error status sent AFTER all server-streaming messages have been written. */
  trailingStatus?: GrpcStatusReply;
  /** Optional response initial metadata headers (no grpc-* or other reserved key). */
  responseMetadata?: Record<string, string | Uint8Array>;
  /** Optional response trailing metadata (no grpc-* or other reserved key). */
  trailingMetadata?: Record<string, string | Uint8Array>;
  /** Optional delay in milliseconds before answering, at most 60000 (honours client deadlines). */
  delayMs?: number;
  /** Optional delay in milliseconds between streamed messages, at most 60000 (honours client deadlines). */
  streamIntervalMs?: number;
}

export interface CompiledStatusReply {
  kind: 'status';
  code: number;
  name: GrpcErrorStatusName;
  message: string;
  detailsBin?: Buffer;
  metadata?: Record<string, string | Uint8Array>;
}

export interface CompiledUnaryMessageReply {
  kind: 'unary-message';
  encoded: Buffer;
}

export interface CompiledStreamMessagesReply {
  kind: 'stream-messages';
  encoded: Buffer[];
  trailingStatus?: CompiledStatusReply;
}

export type CompiledReply = CompiledStatusReply | CompiledUnaryMessageReply | CompiledStreamMessagesReply;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** The checked and compiled form of an expectation (reply bytes ready to send), or the reasons it is refused. */
export function validateAndCompileExpectation(
  contract: ProtoContract,
  methodInput: string,
  spec: GrpcExpectationSpec,
): {
  violations: string[];
  method?: ProtoMethod;
  requestNormalized?: Record<string, unknown>;
  reply?: CompiledReply;
  coverageStatus?: GrpcStatusName;
} {
  if (typeof methodInput !== 'string' || methodInput === '') {
    return { violations: [`method must be a non-empty string like "pkg.Service/Method" (got ${typeof methodInput})`] };
  }
  const methodName = normalizeMethodName(methodInput);
  const method = contract.method(methodName);
  if (!method) {
    const documented = [...contract.methods.keys()].join(', ');
    return {
      violations: [`"${methodName}" is not a declared gRPC method of ${contract.filePath} (documented: ${documented})`],
    };
  }

  if (method.streamingKind === 'client-streaming' || method.streamingKind === 'bidi-streaming') {
    return {
      violations: [
        `${method.fullName} is a ${method.streamingKind} RPC, which grpc-stub does not support (supported: unary, server-streaming)`,
      ],
    };
  }

  const violations: string[] = [];

  for (const key of ['delayMs', 'streamIntervalMs'] as const) {
    const value = spec[key];
    if (
      value !== undefined &&
      (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_DELAY_MS)
    ) {
      violations.push(`${key} must be a number from 0 to ${MAX_DELAY_MS} milliseconds (got ${String(value)})`);
    }
  }

  let requestNormalized: Record<string, unknown> | undefined;
  let requestInvalid = false;
  if (spec.request !== undefined) {
    if (typeof spec.request === 'function') {
      requestInvalid = true;
      violations.push(
        'request predicates (functions) are not supported: the stub runs in its own container and takes JSON ' +
          'only; match with a partial request message instead',
      );
    } else {
      const reqRes = validatePartialMessage(method.requestType, spec.request, 'request');
      violations.push(...reqRes.violations);
      requestNormalized = reqRes.normalized;
      requestInvalid = reqRes.violations.length > 0;
    }
  }

  let metadataInvalid = false;
  if (spec.metadata !== undefined) {
    const metadataViolations = validateMetadataMatcher(spec.metadata);
    violations.push(...metadataViolations);
    metadataInvalid = metadataViolations.length > 0;
  }

  // An expectation that matches every call answers other tests' calls too (the simulator is shared): it must match on
  // something a test made unique. A method with no input fields has nothing to match in the request, so its header does.
  if (method.requestType.fieldsArray.length > 0) {
    if (!requestInvalid && !hasConstrainingValue(requestNormalized)) {
      violations.push(
        'request is empty: a stub must match on a value this test made unique, or it answers other tests too ' +
          `(name at least one field of ${method.requestType.fullName.replace(/^\./, '')})`,
      );
    }
  } else if (!metadataInvalid && (!isRecord(spec.metadata) || Object.keys(spec.metadata).length === 0)) {
    violations.push(
      `${method.requestType.fullName.replace(/^\./, '')} has no fields to match on, so metadata is empty: a stub must ` +
        'match on a header this test made unique (a test id, a tenant), or it answers other tests too',
    );
  }

  violations.push(...validateOutgoingMetadata(spec.responseMetadata, 'responseMetadata'));
  violations.push(...validateOutgoingMetadata(spec.trailingMetadata, 'trailingMetadata'));

  let compiledReply: CompiledReply | undefined;
  let coverageStatus: GrpcStatusName = 'OK';

  const hasReply = spec.reply !== undefined && spec.reply !== null;
  const hasError = spec.error !== undefined && spec.error !== null;
  if (hasReply && hasError) {
    violations.push('give either reply (a message) or error (a gRPC status), not both');
  } else if (!hasReply && !hasError) {
    violations.push(`${method.fullName} needs reply (a message of the output type) or error (a gRPC status)`);
  } else if (hasError) {
    if (spec.trailingStatus !== undefined) {
      violations.push('cannot specify trailingStatus together with error');
    }
    const statusRes = validateStatusReply(spec.error!, contract, 'error');
    violations.push(...statusRes.violations);
    if (statusRes.violations.length === 0) {
      compiledReply = {
        kind: 'status',
        code: statusRes.code!,
        name: statusRes.name!,
        message: statusRes.message ?? '',
        detailsBin: statusRes.detailsBin,
        metadata: spec.error!.metadata,
      };
      coverageStatus = statusRes.name!;
    }
  } else if (method.streamingKind === 'server-streaming') {
    if (!Array.isArray(spec.reply)) {
      violations.push(
        `server-streaming method ${method.fullName} requires reply to be an array of ${method.responseType.fullName.replace(/^\./, '')} messages (or give error)`,
      );
    } else {
      const encoded: Buffer[] = [];
      for (let i = 0; i < spec.reply.length; i += 1) {
        const res = validateMessage(method.responseType, spec.reply[i], `reply[${i}]`);
        violations.push(...res.violations);
        if (res.violations.length === 0 && res.normalized) {
          encoded.push(encodeMessage(method.responseType, res.normalized));
        }
      }
      let trailingStatus: CompiledStatusReply | undefined;
      if (spec.trailingStatus !== undefined) {
        const statusRes = validateStatusReply(spec.trailingStatus, contract, 'trailingStatus');
        violations.push(...statusRes.violations);
        if (statusRes.violations.length === 0) {
          trailingStatus = {
            kind: 'status',
            code: statusRes.code!,
            name: statusRes.name!,
            message: statusRes.message ?? '',
            detailsBin: statusRes.detailsBin,
            metadata: spec.trailingStatus.metadata,
          };
          coverageStatus = statusRes.name!;
        }
      }
      if (violations.length === 0) {
        compiledReply = { kind: 'stream-messages', encoded, trailingStatus };
      }
    }
  } else {
    // Unary method expecting a single message object.
    if (spec.trailingStatus !== undefined) {
      violations.push(`trailingStatus is only supported on server-streaming methods, not unary ${method.fullName}`);
    }
    if (Array.isArray(spec.reply)) {
      violations.push(
        `unary method ${method.fullName} requires reply to be a single ${method.responseType.fullName.replace(/^\./, '')} message object, not an array`,
      );
    } else {
      const res = validateMessage(method.responseType, spec.reply, 'reply');
      violations.push(...res.violations);
      if (isRecord(spec.reply) && 'status' in spec.reply && !buildFieldLookup(method.responseType).has('status')) {
        violations.push(
          `reply.status: ${method.responseType.fullName.replace(/^\./, '')} has no field "status"; a reply is always a ` +
            "message. To answer with a gRPC error write `error: { status: 'NOT_FOUND', message }`",
        );
      }
      if (res.violations.length === 0 && res.normalized) {
        compiledReply = {
          kind: 'unary-message',
          encoded: encodeMessage(method.responseType, res.normalized),
        };
      }
    }
  }

  return {
    violations,
    method,
    requestNormalized,
    reply: compiledReply,
    coverageStatus,
  };
}

/**
 * Pure validation of a gRPC stub expectation against a `ProtoContract`. Returns `[]` when allowed, or a non-empty
 * list of reasons why the expectation must be refused.
 */
export function grpcStubViolations(contract: ProtoContract, method: string, spec: GrpcExpectationSpec): string[] {
  return validateAndCompileExpectation(contract, method, spec).violations;
}
