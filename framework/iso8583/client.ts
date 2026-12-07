/**
 * ISO 8583 TCP client (docs/legacy.md, "ISO 8583"): encodes a specification-compliant message, sends it to a host,
 * correlates answers by STAN (field 11) when present, and validates both the outgoing request and the incoming answer
 * against the specification.
 */
import { createConnection, type Socket } from 'node:net';
import { decode, encode, readFrames } from './codec.ts';
import { answerViolations, mask, padFixedNumericFields, requestViolations } from './rules.ts';
import type { Iso8583Message, Iso8583Spec } from './spec.ts';

export interface SendOptions {
  /** Milliseconds to wait for an answer before rejecting. Default: 10000. */
  timeoutMs?: number;
  /** Left-pad shorter fixed-length `n` fields with leading zeros before validating and sending. Default: false. */
  pad?: boolean;
}

interface PendingRequest {
  request: Iso8583Message;
  stan: string | undefined;
  socket: Socket | null;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (answer: Iso8583Message) => void;
  reject: (error: Error) => void;
}

export class Iso8583Client {
  readonly host: string;
  readonly port: number;
  readonly spec: Iso8583Spec;

  private socket: Socket | null = null;
  private connectPromise: Promise<Socket> | null = null;
  private readonly pendingByStan = new Map<string, PendingRequest>();
  private pendingNoStan: PendingRequest | null = null;
  private readonly unmatchedAnswers: string[] = [];
  private closed = false;

  constructor(host: string, port: number, spec: Iso8583Spec) {
    this.host = host;
    this.port = port;
    this.spec = spec;
  }

  private settleReject(pending: PendingRequest, error: Error): void {
    if (pending.settled) return;
    pending.settled = true;
    clearTimeout(pending.timer);
    if (pending.stan !== undefined) {
      if (this.pendingByStan.get(pending.stan) === pending) {
        this.pendingByStan.delete(pending.stan);
      }
    } else if (this.pendingNoStan === pending) {
      this.pendingNoStan = null;
    }
    pending.reject(error);
  }

  private settleResolve(pending: PendingRequest, answer: Iso8583Message): void {
    if (pending.settled) return;
    pending.settled = true;
    clearTimeout(pending.timer);
    if (pending.stan !== undefined) {
      if (this.pendingByStan.get(pending.stan) === pending) {
        this.pendingByStan.delete(pending.stan);
      }
    } else if (this.pendingNoStan === pending) {
      this.pendingNoStan = null;
    }
    pending.resolve(answer);
  }

  private rejectAllPending(error: Error, onlyForSocket?: Socket): void {
    const targets: PendingRequest[] = [...this.pendingByStan.values()];
    if (this.pendingNoStan !== null) targets.push(this.pendingNoStan);
    for (const pending of targets) {
      if (onlyForSocket !== undefined && pending.socket !== onlyForSocket) continue;
      this.settleReject(pending, error);
    }
  }

  private popSolePending(): PendingRequest | undefined {
    const total = this.pendingByStan.size + (this.pendingNoStan !== null ? 1 : 0);
    if (total !== 1) return undefined;
    if (this.pendingNoStan !== null) {
      const p = this.pendingNoStan;
      this.pendingNoStan = null;
      return p;
    }
    const first = this.pendingByStan.entries().next().value;
    if (!first) return undefined;
    this.pendingByStan.delete(first[0]);
    return first[1];
  }

  private handleIncomingFrame(frame: Buffer, sock: Socket): void {
    let answer: Iso8583Message;
    try {
      answer = decode(this.spec, frame);
    } catch (error) {
      const err = new Error(
        `ISO 8583 host (${this.host}:${this.port}) sent an undecodable answer: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.rejectAllPending(err, sock);
      return;
    }

    const answerStan = answer.fields[11];
    let pending: PendingRequest | undefined;
    if (answerStan !== undefined && this.pendingByStan.has(answerStan)) {
      pending = this.pendingByStan.get(answerStan);
      this.pendingByStan.delete(answerStan);
    } else if (answerStan === undefined && this.pendingNoStan !== null) {
      pending = this.pendingNoStan;
      this.pendingNoStan = null;
    } else {
      const reason =
        answerStan === undefined
          ? `ISO 8583 host (${this.host}:${this.port}) sent answer ${answer.mti} without STAN (field 11)`
          : `ISO 8583 host (${this.host}:${this.port}) sent answer ${answer.mti} with unknown STAN "${answerStan}"`;
      const sole = this.popSolePending();
      if (sole) {
        this.settleReject(sole, new Error(reason));
      } else {
        this.unmatchedAnswers.push(reason);
      }
      return;
    }

    if (!pending) return;

    const violations = answerViolations(this.spec, pending.request, answer);
    if (violations.length > 0) {
      this.settleReject(
        pending,
        new Error(
          `ISO 8583 host (${this.host}:${this.port}) answer violated the specification:\n  ${violations.join('\n  ')}\n  answer: ${JSON.stringify(mask(this.spec, answer))}`,
        ),
      );
      return;
    }
    this.settleResolve(pending, answer);
  }

  private ensureConnected(): Promise<Socket> {
    if (this.closed) {
      return Promise.reject(new Error('Iso8583Client is closed'));
    }
    if (this.socket && !this.socket.destroyed) {
      return Promise.resolve(this.socket);
    }
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = new Promise<Socket>((resolve, reject) => {
      const sock = createConnection({ host: this.host, port: this.port });
      let connected = false;

      const onConnect = () => {
        connected = true;
        this.socket = sock;
        this.connectPromise = null;

        void (async () => {
          try {
            for await (const frame of readFrames(this.spec, sock)) {
              if (this.socket !== sock) break;
              this.handleIncomingFrame(frame, sock);
            }
          } catch (error) {
            this.rejectAllPending(
              new Error(
                `ISO 8583 connection (${this.host}:${this.port}) framing error: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              ),
              sock,
            );
            sock.destroy();
          } finally {
            if (this.socket === sock) this.socket = null;
            this.rejectAllPending(new Error(`ISO 8583 connection (${this.host}:${this.port}) closed`), sock);
          }
        })();

        resolve(sock);
      };

      const onError = (err: Error) => {
        if (!connected) {
          this.connectPromise = null;
          reject(err);
        } else {
          this.rejectAllPending(
            new Error(`ISO 8583 connection (${this.host}:${this.port}) error: ${err.message}`),
            sock,
          );
        }
      };

      sock.once('connect', onConnect);
      sock.on('error', onError);
    });

    return this.connectPromise;
  }

  /** Validates and sends `message`, returning the validated answer. Correlates answers by field 11 (STAN) when present. */
  send(message: Iso8583Message, options: SendOptions = {}): Promise<Iso8583Message> {
    if (this.closed) {
      return Promise.reject(new Error('Iso8583Client is closed'));
    }

    const normalized: Iso8583Message =
      options.pad === true ? { mti: message.mti, fields: padFixedNumericFields(this.spec, message.fields) } : message;

    const violations = requestViolations(this.spec, normalized);
    if (violations.length > 0) {
      return Promise.reject(
        new Error(
          `ISO 8583 request ${normalized.mti} refused before sending:\n  ${violations.join('\n  ')}\n  message: ${JSON.stringify(mask(this.spec, normalized))}`,
        ),
      );
    }

    const wire = encode(this.spec, normalized);
    const timeoutMs = options.timeoutMs ?? 10_000;
    const stan = normalized.fields[11];

    // Register pending entry synchronously BEFORE any await so concurrent same-STAN or concurrent no-STAN calls are refused immediately.
    if (stan !== undefined && this.pendingByStan.has(stan)) {
      return Promise.reject(new Error(`ISO 8583 client already has an in-flight request with STAN ${stan}`));
    }
    if (stan === undefined && this.pendingNoStan !== null) {
      return Promise.reject(new Error('ISO 8583 client already has an in-flight request without STAN (field 11)'));
    }

    return new Promise<Iso8583Message>((resolve, reject) => {
      const pending: PendingRequest = {
        request: normalized,
        stan,
        socket: null,
        settled: false,
        timer: setTimeout(() => {
          const timedOutSock = pending.socket ?? this.socket;
          this.settleReject(pending, new Error(`ISO 8583 request ${normalized.mti} timed out after ${timeoutMs}ms`));
          // For a no-STAN request, close and reconnect so a late answer can never be handed to the next no-STAN request.
          if (stan === undefined && timedOutSock && this.socket === timedOutSock) {
            this.socket = null;
            this.rejectAllPending(
              new Error(`ISO 8583 connection (${this.host}:${this.port}) reset after no-STAN timeout`),
              timedOutSock,
            );
            timedOutSock.destroy();
          }
        }, timeoutMs),
        resolve,
        reject,
      };

      if (stan !== undefined) {
        this.pendingByStan.set(stan, pending);
      } else {
        this.pendingNoStan = pending;
      }

      this.ensureConnected().then(
        (sock) => {
          if (pending.settled) return;
          pending.socket = sock;
          sock.write(wire, (err) => {
            if (err) this.settleReject(pending, err);
          });
        },
        (err: unknown) => {
          this.settleReject(pending, err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }

  /** Closes the underlying TCP socket, rejects any in-flight requests, and reports any unexpected unmatched answers. */
  async close(): Promise<void> {
    this.closed = true;
    this.rejectAllPending(new Error('Iso8583Client closed'));
    const sock = this.socket;
    this.socket = null;
    this.connectPromise = null;
    if (sock && !sock.destroyed) {
      await new Promise<void>((resolve) => {
        sock.once('close', () => resolve());
        sock.destroy();
      });
    }
    const unmatched = this.unmatchedAnswers.splice(0);
    if (unmatched.length > 0) {
      throw new Error(`ISO 8583 client received unexpected unmatched answer(s):\n  ${unmatched.join('\n  ')}`);
    }
  }
}
