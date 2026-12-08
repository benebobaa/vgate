/**
 * The gRPC stub's core: a real HTTP/2 gRPC server (`@grpc/grpc-js`, h2c) that holds every incoming request and every
 * registered expectation to a vendored `.proto` contract (docs/grpc.md). It runs inside the `grpc-sim` container
 * (sim/admin.ts puts the admin API in front of it) and in-process in unit tests: one implementation.
 *
 * Guarantees:
 * - Every expectation's method, request matcher, metadata matcher, and reply message (or gRPC error status) are
 *   validated strictly against the `.proto` contract BEFORE registration; anything undocumented is refused.
 * - Every incoming request is checked at the protobuf wire level against the method's input type BEFORE decoding:
 *   unknown field numbers, invalid wire types, unknown enum numbers, invalid UTF-8, missing proto2 required fields,
 *   undeclared methods, and unmatched requests are never silently answered: they return an error status and are
 *   journaled as violations.
 * - Sensitive metadata (`authorization`, `x-api-key`, `cookie`, tokens, secrets, credential shapes) is masked HERE,
 *   before anything is stored: no journal entry and no message holds a credential value.
 * - Deadlines (`grpc-timeout`) are honoured during delayed and streaming replies.
 * - Expectations carry an `owner` (one per test session); a call is attributed to the owner of the expectation that
 *   answered it, so parallel workers sharing one simulator stay apart. A violation is never attributed to a session
 *   by guessing (a request that broke the contract may belong to anyone): it fails every session that was open.
 * - Request bodies are masked before they are journaled (fields named like secrets, credential shapes).
 * - A handler that throws never takes the simulator down: it is journaled as a `handler-error` and answered INTERNAL.
 *
 * Erasable TypeScript with node: builtins, @grpc/grpc-js and protobufjs only: esbuild bundles it into the simulator.
 */
import * as grpc from '@grpc/grpc-js';
import { validateAndCompileExpectation, type CompiledReply, type GrpcExpectationSpec } from './expectation.ts';
import { matcherSpecificity, messageMatches, metadataMatches, type MetadataMatcher } from './matching.ts';
import { decodeAndValidateWireMessage, normalizeMethodName, type ProtoContract, type ProtoMethod } from './proto.ts';
import { maskExpectedMetadata, maskGrpcMetadata, maskRequestBody, maskSecretText } from './redact.ts';
import type { GrpcStatusName } from './status.ts';
import { toWireJson } from './wire-json.ts';

/** One valid incoming RPC call answered by an expectation (with all sensitive metadata masked). */
export interface RecordedGrpcCall {
  /** Position in the simulator's journal (one counter for calls and violations). */
  seq: number;
  id: string;
  expectationId: string;
  /** The session that registered the expectation which answered this call. */
  owner: string;
  method: string;
  /** The decoded request with secret-looking fields and credential shapes masked (`maskRequestBody`). */
  request: Record<string, unknown>;
  /** Masked incoming metadata (sensitive headers and credential shapes replaced with `<redacted>`). */
  metadata: Record<string, string[]>;
  outcome: GrpcStatusName;
  receivedAt: string;
}

export type GrpcViolationKind =
  'undeclared-method' | 'request-violation' | 'unmatched-request' | 'unsupported-streaming' | 'handler-error';

/** One contract or matching violation; it fails the test of the session it belongs to. */
export interface RecordedGrpcViolation {
  seq: number;
  id: string;
  kind: GrpcViolationKind;
  method: string;
  reason: string;
  /** Masked incoming metadata, when available. */
  metadata?: Record<string, string[]>;
  /**
   * Always undefined today: a violation is never attributed to one session, so it fails every session that was open
   * when it happened (a request that broke the contract may belong to any test; guessing would hide it from the right one).
   */
  owner?: string;
  receivedAt: string;
}

/** An expectation as the simulator receives it (after JSON revival): the spec plus the session that owns it. */
export interface GrpcExpectationInput extends GrpcExpectationSpec {
  owner: string;
  method: string;
}

interface RegisteredExpectation {
  id: string;
  owner: string;
  method: ProtoMethod;
  requestNormalized?: Record<string, unknown>;
  metadata?: MetadataMatcher;
  specificity: number;
  reply: CompiledReply;
  responseMetadata?: Record<string, string | Uint8Array>;
  trailingMetadata?: Record<string, string | Uint8Array>;
  delayMs: number;
  streamIntervalMs: number;
  coverageStatus: GrpcStatusName;
}

export class ExpectationRefused extends Error {
  readonly violations: string[];
  constructor(message: string, violations: string[]) {
    super(message);
    this.name = 'ExpectationRefused';
    this.violations = violations;
  }
}

function toGrpcMetadata(entries?: Record<string, string | Uint8Array>, detailsBin?: Buffer): grpc.Metadata {
  const md = new grpc.Metadata();
  if (entries) {
    for (const [k, v] of Object.entries(entries)) {
      md.set(k.toLowerCase(), v instanceof Uint8Array ? Buffer.from(v) : v);
    }
  }
  if (detailsBin) {
    md.set('grpc-status-details-bin', detailsBin);
  }
  return md;
}

function deadlineToEpochMs(deadline: grpc.Deadline): number {
  if (deadline instanceof Date) return deadline.getTime();
  return deadline;
}

interface CancellableCall {
  cancelled: boolean;
  getDeadline(): grpc.Deadline;
  once(event: 'cancelled', listener: () => void): unknown;
  removeListener(event: 'cancelled', listener: () => void): unknown;
}

function waitRespectingDeadline(delayMs: number, call: CancellableCall): Promise<'ok' | 'deadline-exceeded'> {
  const deadlineMs = deadlineToEpochMs(call.getDeadline());
  const now = Date.now();
  if (call.cancelled || (Number.isFinite(deadlineMs) && deadlineMs <= now)) {
    return Promise.resolve('deadline-exceeded');
  }
  if (delayMs <= 0) {
    return Promise.resolve('ok');
  }
  const remainingMs = Number.isFinite(deadlineMs) ? deadlineMs - now : Infinity;
  const waitMs = Math.min(delayMs, remainingMs);
  const expiresFirst = remainingMs < delayMs;

  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (outcome: 'ok' | 'deadline-exceeded') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      call.removeListener('cancelled', onCancel);
      resolvePromise(outcome);
    };
    const onCancel = () => finish('deadline-exceeded');
    call.once('cancelled', onCancel);
    const timer = setTimeout(
      () => {
        const stillPast = Number.isFinite(deadlineMs) && Date.now() >= deadlineMs;
        finish(expiresFirst || stillPast || call.cancelled ? 'deadline-exceeded' : 'ok');
      },
      Math.max(0, waitMs),
    );
    timer.unref?.();
  });
}

function formatMaskedRequest(type: ProtoMethod['requestType'], request: Record<string, unknown>): string {
  return maskSecretText(toWireJson(maskRequestBody(type, request)));
}

function formatExpectationSummary(exp: RegisteredExpectation): string {
  const parts: string[] = [];
  if (exp.requestNormalized)
    parts.push(`request=${formatMaskedRequest(exp.method.requestType, exp.requestNormalized)}`);
  if (exp.metadata) parts.push(`metadata=${JSON.stringify(maskExpectedMetadata(exp.metadata))}`);
  return parts.length > 0 ? parts.join(', ') : '<any>';
}

/**
 * A real HTTP/2 gRPC server (`@grpc/grpc-js`) bound to `host:port`, holding every incoming request and every
 * registered expectation to a vendored `.proto` contract.
 */
export class GrpcStubServer {
  readonly contract: ProtoContract;
  readonly host: string;
  readonly port: number;

  private readonly server: grpc.Server;
  private readonly expectations: RegisteredExpectation[] = [];
  private readonly callJournal: RecordedGrpcCall[] = [];
  private readonly violationJournal: RecordedGrpcViolation[] = [];
  private seqCounter = 0;
  private expectationCounter = 0;
  private closed = false;

  private constructor(contract: ProtoContract, server: grpc.Server, host: string, port: number) {
    this.contract = contract;
    this.server = server;
    this.host = host;
    this.port = port;
  }

  /** Starts a real HTTP/2 gRPC server for `contract` on `host:port` (port 0 picks a free one). */
  static async start(contract: ProtoContract, options: { host?: string; port?: number } = {}): Promise<GrpcStubServer> {
    const host = options.host ?? '127.0.0.1';
    const server = new grpc.Server();
    // Handlers close over `holder.instance`, set once the port is bound.
    const holder: { instance?: GrpcStubServer } = {};

    const serialize = (buf: Buffer) => buf;
    const deserialize = (buf: Buffer) => buf;

    for (const method of contract.methods.values()) {
      if (method.streamingKind === 'unary') {
        const handler: grpc.handleUnaryCall<Buffer, Buffer> = (call, callback) => {
          holder
            .instance!.handleUnary(method, call, callback)
            .catch((error: unknown) =>
              holder.instance!.failHandler(method, error, (reason) =>
                callback({ code: grpc.status.INTERNAL, details: reason }, null),
              ),
            );
        };
        server.register(method.grpcPath, handler, serialize, deserialize, 'unary');
      } else if (method.streamingKind === 'server-streaming') {
        const handler: grpc.handleServerStreamingCall<Buffer, Buffer> = (call) => {
          holder
            .instance!.handleServerStreaming(method, call)
            .catch((error: unknown) =>
              holder.instance!.failHandler(method, error, (reason) =>
                call.emit('error', { code: grpc.status.INTERNAL, details: reason }),
              ),
            );
        };
        server.register(method.grpcPath, handler, serialize, deserialize, 'serverStream');
      } else if (method.streamingKind === 'client-streaming') {
        const handler: grpc.handleClientStreamingCall<Buffer, Buffer> = (call, callback) => {
          const reason = `Client-streaming RPC ${method.fullName} is not supported by grpc-stub (supported: unary, server-streaming)`;
          holder.instance!.recordViolation({
            kind: 'unsupported-streaming',
            method: method.fullName,
            reason,
            metadata: maskGrpcMetadata(call.metadata),
          });
          callback({ code: grpc.status.UNIMPLEMENTED, details: reason }, null);
        };
        server.register(method.grpcPath, handler, serialize, deserialize, 'clientStream');
      } else {
        const handler: grpc.handleBidiStreamingCall<Buffer, Buffer> = (call) => {
          const reason = `Bidirectional-streaming RPC ${method.fullName} is not supported by grpc-stub (supported: unary, server-streaming)`;
          holder.instance!.recordViolation({
            kind: 'unsupported-streaming',
            method: method.fullName,
            reason,
            metadata: maskGrpcMetadata(call.metadata),
          });
          call.emit('error', { code: grpc.status.UNIMPLEMENTED, details: reason });
        };
        server.register(method.grpcPath, handler, serialize, deserialize, 'bidi');
      }
    }

    // Intercept undeclared method lookups so calls to methods outside the `.proto` are recorded as violations
    // before grpc-js returns UNIMPLEMENTED.
    const internalServer = server as unknown as {
      _retrieveHandler: (path: string) => unknown;
    };
    const originalRetrieve = internalServer._retrieveHandler.bind(server);
    internalServer._retrieveHandler = (path: string) => {
      const found = originalRetrieve(path);
      if (!found && holder.instance) {
        const methodName = normalizeMethodName(path);
        const documented = [...contract.methods.keys()].join(', ');
        holder.instance.recordViolation({
          kind: 'undeclared-method',
          method: methodName,
          reason: `Method "${methodName}" is not declared in ${contract.filePath} (documented: ${documented})`,
        });
      }
      return found;
    };

    const bind = `${host}:${options.port ?? 0}`;
    const boundPort = await new Promise<number>((resolvePort, rejectPort) => {
      server.bindAsync(bind, grpc.ServerCredentials.createInsecure(), (err, port) => {
        if (err) rejectPort(err);
        else resolvePort(port);
      });
    });

    const instance = new GrpcStubServer(contract, server, host, boundPort);
    holder.instance = instance;
    return instance;
  }

  /** Shuts down the HTTP/2 server cleanly, falling back to `forceShutdown` if a client keeps its channel open. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await new Promise<void>((resolveClose) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveClose();
      };
      const timer = setTimeout(() => {
        this.server.forceShutdown();
        finish();
      }, 100);
      timer.unref?.();
      this.server.tryShutdown(() => finish());
    });
  }

  /** The journal's current position: entries with a higher `seq` happen after this point. */
  get seq(): number {
    return this.seqCounter;
  }

  /**
   * Registers an expectation for `input.owner`, validated against the contract again here (the test side validated
   * it before sending). Throws `ExpectationRefused` naming every reason when the contract does not allow it.
   */
  addExpectation(input: GrpcExpectationInput): { id: string; method: string; status: GrpcStatusName } {
    const { owner, method: methodInput, ...spec } = input;
    if (typeof owner !== 'string' || owner === '') {
      throw new ExpectationRefused('an expectation needs a non-empty "owner"', ['owner is required']);
    }
    const compiled = validateAndCompileExpectation(this.contract, methodInput, spec);
    if (compiled.violations.length > 0) {
      throw new ExpectationRefused(
        `${normalizeMethodName(String(methodInput))} refused: the provider's contract (${this.contract.filePath}) ` +
          `does not allow it:\n  ${compiled.violations.join('\n  ')}`,
        compiled.violations,
      );
    }

    this.expectationCounter += 1;
    const id = `grpc-exp-${this.expectationCounter}`;
    this.expectations.push({
      id,
      owner,
      method: compiled.method!,
      requestNormalized: compiled.requestNormalized,
      metadata: spec.metadata,
      specificity: matcherSpecificity(compiled.requestNormalized, spec.metadata),
      reply: compiled.reply!,
      responseMetadata: spec.responseMetadata,
      trailingMetadata: spec.trailingMetadata,
      delayMs: spec.delayMs ?? 0,
      streamIntervalMs: spec.streamIntervalMs ?? 0,
      coverageStatus: compiled.coverageStatus!,
    });
    return { id, method: compiled.method!.fullName, status: compiled.coverageStatus! };
  }

  /** Removes one expectation; when `owner` is given it must be the one that registered it. */
  removeExpectation(id: string, owner?: string): boolean {
    const idx = this.expectations.findIndex((e) => e.id === id && (owner === undefined || e.owner === owner));
    if (idx === -1) return false;
    this.expectations.splice(idx, 1);
    return true;
  }

  /** Removes every expectation `owner` registered; returns how many. */
  removeOwnerExpectations(owner: string): number {
    let removed = 0;
    for (let i = this.expectations.length - 1; i >= 0; i -= 1) {
      if (this.expectations[i].owner === owner) {
        this.expectations.splice(i, 1);
        removed += 1;
      }
    }
    return removed;
  }

  /** Everything journaled so far, oldest first. */
  journal(): { seq: number; calls: RecordedGrpcCall[]; violations: RecordedGrpcViolation[] } {
    return { seq: this.seqCounter, calls: [...this.callJournal], violations: [...this.violationJournal] };
  }

  private recordViolation(entry: Omit<RecordedGrpcViolation, 'id' | 'seq' | 'receivedAt'>): RecordedGrpcViolation {
    this.seqCounter += 1;
    const violation: RecordedGrpcViolation = {
      seq: this.seqCounter,
      id: `grpc-vio-${this.seqCounter}`,
      receivedAt: new Date().toISOString(),
      ...entry,
      reason: maskSecretText(entry.reason),
    };
    this.violationJournal.push(violation);
    return violation;
  }

  /**
   * A handler threw: the shared simulator stays up. The failure is journaled (it fails the sessions that were open, like
   * any violation) and the call is answered INTERNAL, unless it was already answered.
   */
  private failHandler(method: ProtoMethod, error: unknown, answer: (reason: string) => void): void {
    const detail = error instanceof Error ? error.message : String(error);
    const violation = this.recordViolation({
      kind: 'handler-error',
      method: method.fullName,
      reason: `The gRPC simulator failed while answering ${method.fullName}: ${detail}`,
    });
    try {
      answer(violation.reason);
    } catch {
      // Already answered or the call is gone: the journal holds the reason.
    }
  }

  private findMatchingExpectation(
    method: ProtoMethod,
    message: Record<string, unknown>,
    metadata: grpc.Metadata,
  ): RegisteredExpectation | undefined {
    const candidates = this.expectations.filter((exp) => {
      if (exp.method.fullName !== method.fullName) return false;
      if (exp.metadata && !metadataMatches(metadata, exp.metadata)) return false;
      if (exp.requestNormalized && !messageMatches(method.requestType, message, exp.requestNormalized)) return false;
      return true;
    });
    if (candidates.length === 0) return undefined;
    // Most specific first; between equals the newest registration wins (expectation ids increase).
    candidates.sort(
      (a, b) =>
        b.specificity - a.specificity ||
        Number(b.id.slice('grpc-exp-'.length)) - Number(a.id.slice('grpc-exp-'.length)),
    );
    return candidates[0];
  }

  private buildUnmatchedReason(
    method: ProtoMethod,
    decoded: Record<string, unknown>,
    maskedMetadata: Record<string, string[]>,
  ): string {
    const registered = this.expectations.filter((e) => e.method.fullName === method.fullName);
    const mdText = Object.keys(maskedMetadata).length > 0 ? `, metadata=${toWireJson(maskedMetadata)}` : '';
    const detail =
      registered.length === 0
        ? `no expectation was registered for ${method.fullName}`
        : `none of the ${registered.length} registered expectation(s) matched (${registered.map(formatExpectationSummary).join(' | ')})`;
    return `No gRPC stub expectation matched ${method.fullName}: ${detail} (received request=${formatMaskedRequest(method.requestType, decoded)}${mdText})`;
  }

  private newCallEntry(
    method: ProtoMethod,
    expectation: RegisteredExpectation,
    message: Record<string, unknown>,
    maskedMetadata: Record<string, string[]>,
    outcome: GrpcStatusName,
  ): RecordedGrpcCall {
    this.seqCounter += 1;
    const entry: RecordedGrpcCall = {
      seq: this.seqCounter,
      id: `grpc-call-${this.seqCounter}`,
      expectationId: expectation.id,
      owner: expectation.owner,
      method: method.fullName,
      request: maskRequestBody(method.requestType, message),
      metadata: maskedMetadata,
      outcome,
      receivedAt: new Date().toISOString(),
    };
    this.callJournal.push(entry);
    return entry;
  }

  private async handleUnary(
    method: ProtoMethod,
    call: grpc.ServerUnaryCall<Buffer, Buffer>,
    callback: grpc.sendUnaryData<Buffer>,
  ): Promise<void> {
    const maskedMetadata = maskGrpcMetadata(call.metadata);
    const rawBytes = call.request ?? Buffer.alloc(0);

    const decoded = decodeAndValidateWireMessage(method.requestType, rawBytes);
    if (decoded.violations.length > 0) {
      const reason = maskSecretText(`Invalid request for ${method.fullName}: ${decoded.violations.join('; ')}`);
      this.recordViolation({
        kind: 'request-violation',
        method: method.fullName,
        reason,
        metadata: maskedMetadata,
      });
      callback({ code: grpc.status.INVALID_ARGUMENT, details: reason }, null);
      return;
    }

    const message = decoded.message!;
    const expectation = this.findMatchingExpectation(method, message, call.metadata);
    if (!expectation) {
      const reason = this.buildUnmatchedReason(method, message, maskedMetadata);
      this.recordViolation({
        kind: 'unmatched-request',
        method: method.fullName,
        reason,
        metadata: maskedMetadata,
      });
      callback({ code: grpc.status.FAILED_PRECONDITION, details: reason }, null);
      return;
    }

    const deadlineMs = deadlineToEpochMs(call.getDeadline());
    const recordedCall = this.newCallEntry(
      method,
      expectation,
      message,
      maskedMetadata,
      Number.isFinite(deadlineMs) && Date.now() + expectation.delayMs > deadlineMs
        ? 'DEADLINE_EXCEEDED'
        : expectation.coverageStatus,
    );

    const waitOutcome = await waitRespectingDeadline(expectation.delayMs, call);
    if (waitOutcome === 'deadline-exceeded') {
      recordedCall.outcome = 'DEADLINE_EXCEEDED';
      if (!call.cancelled) {
        callback({ code: grpc.status.DEADLINE_EXCEEDED, details: `Deadline exceeded for ${method.fullName}` }, null);
      }
      return;
    }
    recordedCall.outcome = expectation.coverageStatus;

    if (expectation.responseMetadata) {
      call.sendMetadata(toGrpcMetadata(expectation.responseMetadata));
    }

    if (expectation.reply.kind === 'status') {
      const trailing = toGrpcMetadata(
        { ...expectation.trailingMetadata, ...expectation.reply.metadata },
        expectation.reply.detailsBin,
      );
      callback(
        {
          code: expectation.reply.code,
          details: expectation.reply.message,
          metadata: trailing,
        },
        null,
      );
      return;
    }

    if (expectation.reply.kind === 'unary-message') {
      const trailing = expectation.trailingMetadata ? toGrpcMetadata(expectation.trailingMetadata) : undefined;
      callback(null, expectation.reply.encoded, trailing);
    }
  }

  private async handleServerStreaming(
    method: ProtoMethod,
    call: grpc.ServerWritableStream<Buffer, Buffer>,
  ): Promise<void> {
    const maskedMetadata = maskGrpcMetadata(call.metadata);
    const rawBytes = call.request ?? Buffer.alloc(0);

    const decoded = decodeAndValidateWireMessage(method.requestType, rawBytes);
    if (decoded.violations.length > 0) {
      const reason = maskSecretText(`Invalid request for ${method.fullName}: ${decoded.violations.join('; ')}`);
      this.recordViolation({
        kind: 'request-violation',
        method: method.fullName,
        reason,
        metadata: maskedMetadata,
      });
      call.emit('error', { code: grpc.status.INVALID_ARGUMENT, details: reason });
      return;
    }

    const message = decoded.message!;
    const expectation = this.findMatchingExpectation(method, message, call.metadata);
    if (!expectation) {
      const reason = this.buildUnmatchedReason(method, message, maskedMetadata);
      this.recordViolation({
        kind: 'unmatched-request',
        method: method.fullName,
        reason,
        metadata: maskedMetadata,
      });
      call.emit('error', { code: grpc.status.FAILED_PRECONDITION, details: reason });
      return;
    }

    const deadlineMs = deadlineToEpochMs(call.getDeadline());
    const estimatedTotalDelay =
      expectation.delayMs +
      (expectation.reply.kind === 'stream-messages' && expectation.reply.encoded.length > 1
        ? expectation.streamIntervalMs * (expectation.reply.encoded.length - 1)
        : 0);
    const recordedCall = this.newCallEntry(
      method,
      expectation,
      message,
      maskedMetadata,
      Number.isFinite(deadlineMs) && Date.now() + estimatedTotalDelay > deadlineMs
        ? 'DEADLINE_EXCEEDED'
        : expectation.coverageStatus,
    );

    const waitOutcome = await waitRespectingDeadline(expectation.delayMs, call);
    if (waitOutcome === 'deadline-exceeded') {
      recordedCall.outcome = 'DEADLINE_EXCEEDED';
      if (!call.cancelled) {
        call.emit('error', {
          code: grpc.status.DEADLINE_EXCEEDED,
          details: `Deadline exceeded for ${method.fullName}`,
        });
      }
      return;
    }

    if (expectation.responseMetadata) {
      call.sendMetadata(toGrpcMetadata(expectation.responseMetadata));
    }

    if (expectation.reply.kind === 'status') {
      const trailing = toGrpcMetadata(
        { ...expectation.trailingMetadata, ...expectation.reply.metadata },
        expectation.reply.detailsBin,
      );
      call.emit('error', {
        code: expectation.reply.code,
        details: expectation.reply.message,
        metadata: trailing,
      });
      return;
    }

    if (expectation.reply.kind === 'stream-messages') {
      const items = expectation.reply.encoded;
      for (let i = 0; i < items.length; i += 1) {
        if (i > 0 && expectation.streamIntervalMs > 0) {
          const itemWait = await waitRespectingDeadline(expectation.streamIntervalMs, call);
          if (itemWait === 'deadline-exceeded') {
            recordedCall.outcome = 'DEADLINE_EXCEEDED';
            if (!call.cancelled) {
              call.emit('error', {
                code: grpc.status.DEADLINE_EXCEEDED,
                details: `Deadline exceeded while streaming ${method.fullName}`,
              });
            }
            return;
          }
        } else {
          const deadlineMs = deadlineToEpochMs(call.getDeadline());
          if (call.cancelled || (Number.isFinite(deadlineMs) && deadlineMs <= Date.now())) {
            recordedCall.outcome = 'DEADLINE_EXCEEDED';
            if (!call.cancelled) {
              call.emit('error', {
                code: grpc.status.DEADLINE_EXCEEDED,
                details: `Deadline exceeded while streaming ${method.fullName}`,
              });
            }
            return;
          }
        }
        call.write(items[i]);
      }

      if (expectation.reply.trailingStatus) {
        const ts = expectation.reply.trailingStatus;
        recordedCall.outcome = ts.name;
        const trailing = toGrpcMetadata({ ...expectation.trailingMetadata, ...ts.metadata }, ts.detailsBin);
        call.emit('error', { code: ts.code, details: ts.message, metadata: trailing });
        return;
      }

      recordedCall.outcome = expectation.coverageStatus;
      if (expectation.trailingMetadata) {
        call.end(toGrpcMetadata(expectation.trailingMetadata));
      } else {
        call.end();
      }
    }
  }
}
