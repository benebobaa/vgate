/**
 * An in-process fake ISO 8583 host for the terminal's tests (and for a test of a test): a TCP server speaking a
 * specification, built on the M6 codec. It approves, declines, stays silent, answers late, breaks the specification
 * and verifies PIN blocks, as its handler says. It is a test double, not a simulator vgate ships.
 */
import { createServer, type Server, type Socket } from 'node:net';
import { decode, encode, readFrames } from '../iso8583/codec.ts';
import type { Iso8583Message, Iso8583Spec } from '../iso8583/spec.ts';
import { decryptPinBlock0, type PinKey } from './pin-block.ts';

/** What the host does with one request. */
export type HostAction =
  /** An answer with this response code; `fields` add to or replace the ones built from the request. */
  | { answer: string; fields?: Record<number, string>; delayMs?: number; mti?: string }
  /** No answer at all. */
  | { silent: true }
  /** Garbage bytes in place of an answer (a length prefix and a body no specification parses). */
  | { garbage: true };

export type HostHandler = (request: Iso8583Message, index: number) => HostAction;

/** The answer a host builds for `request`: the documented answer MTI, the echoed fields and every other required field copied over. */
export function answerFor(
  spec: Iso8583Spec,
  request: Iso8583Message,
  code: string,
  extra: Record<number, string> = {},
  mti?: string,
): Iso8583Message {
  const answerMti = mti ?? spec.messages[request.mti]?.answer;
  if (!answerMti) throw new Error(`fake host: ${request.mti} has no documented answer`);
  const def = spec.messages[answerMti];
  const fields: Record<number, string> = {};
  for (const num of [...def.required, ...(def.optional ?? [])]) {
    const copy = request.fields[num];
    if (copy !== undefined && (def.required.includes(num) || spec.echo.includes(num))) fields[num] = copy;
  }
  if (def.required.includes(39) || def.optional?.includes(39)) fields[39] = code;
  return { mti: answerMti, fields: { ...fields, ...extra } };
}

export class FakeHost {
  readonly spec: Iso8583Spec;
  readonly requests: Iso8583Message[] = [];
  readonly sockets = new Set<Socket>();
  handler: HostHandler;
  readonly #server: Server;
  #port = 0;

  private constructor(spec: Iso8583Spec, handler: HostHandler) {
    this.spec = spec;
    this.handler = handler;
    this.#server = createServer((socket) => void this.#serve(socket));
  }

  static async start(spec: Iso8583Spec, handler: HostHandler = () => ({ answer: '00' })): Promise<FakeHost> {
    const host = new FakeHost(spec, handler);
    await new Promise<void>((resolve) => host.#server.listen(0, '127.0.0.1', resolve));
    const address = host.#server.address();
    host.#port = typeof address === 'object' && address ? address.port : 0;
    return host;
  }

  get port(): number {
    return this.#port;
  }

  /** `host:port`, the terminal's `target`. */
  get target(): string {
    return `127.0.0.1:${this.#port}`;
  }

  async #serve(socket: Socket): Promise<void> {
    this.sockets.add(socket);
    socket.on('error', () => undefined);
    try {
      for await (const frame of readFrames(this.spec, socket)) {
        const request = decode(this.spec, frame);
        const index = this.requests.push(request) - 1;
        const action = this.handler(request, index);
        if ('silent' in action) continue;
        if ('garbage' in action) {
          socket.write(Buffer.from('0005xxxxx', 'latin1'));
          continue;
        }
        const answer = answerFor(this.spec, request, action.answer, action.fields, action.mti);
        const send = () => {
          if (!socket.destroyed) socket.write(encode(this.spec, answer));
        };
        if (action.delayMs) setTimeout(send, action.delayMs).unref();
        else send();
      }
    } catch {
      socket.destroy();
    } finally {
      this.sockets.delete(socket);
    }
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}

/** The PIN in a request's field 52 under `key`, or undefined when the request carries none. For a host that checks it. */
export function pinOf(request: Iso8583Message, key: PinKey): string | undefined {
  const block = request.fields[52];
  const pan = request.fields[2];
  if (block === undefined || pan === undefined) return undefined;
  return decryptPinBlock0(block, pan, key);
}
