/**
 * An invented ATM switch, the reference host for the terminal tests (docs/terminals.md, "Reference"): an in-process
 * TCP server on the M6 codec with a tiny ledger, so a test can prove that a terminal catches the bugs real switches
 * ship. It can be built with two seeded bugs:
 *
 *   noReversal          answers a reversal (0420/0421) "00" without giving the money back: a dispense fault leaves the
 *                       customer's account debited for cash that never came out.
 *   duplicateDebits     debits again for a request it has already seen (the same STAN and terminal, or a 0201 repeat)
 *                       instead of answering with the first result: a retransmission takes the money twice.
 *
 * It is a test double with no persistence: an account's balance is in minor units, held in memory.
 */
import { createServer, type Server, type Socket } from 'node:net';
import { decode, encode, readFrames } from '../iso8583/codec.ts';
import type { Iso8583Message, Iso8583Spec } from '../iso8583/spec.ts';
import { answerFor } from './fake-host.ts';
import { decryptPinBlock0, type PinKey } from './pin-block.ts';

export interface SwitchBugs {
  noReversal?: boolean;
  duplicateDebits?: boolean;
}

export interface SwitchAccount {
  pin: string;
  /** Minor units. */
  balance: number;
}

interface Posted {
  pan: string;
  /** What was debited (minor units). */
  debited: number;
  /** What has been given back so far. */
  credited: number;
  answer: Iso8583Message;
}

const BALANCE_FIELD = (balance: number): string => `00` + `01` + `360` + `C` + String(balance).padStart(12, '0');

export class ReferenceSwitch {
  readonly accounts = new Map<string, SwitchAccount>();
  readonly requests: Iso8583Message[] = [];
  readonly #posted = new Map<string, Posted>();
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  #port = 0;

  private constructor(
    readonly spec: Iso8583Spec,
    readonly pinKey: PinKey,
    readonly bugs: SwitchBugs,
  ) {
    this.#server = createServer((socket) => void this.#serve(socket));
  }

  static async start(spec: Iso8583Spec, pinKey: PinKey, bugs: SwitchBugs = {}): Promise<ReferenceSwitch> {
    const sw = new ReferenceSwitch(spec, pinKey, bugs);
    await new Promise<void>((resolve) => sw.#server.listen(0, '127.0.0.1', resolve));
    const address = sw.#server.address();
    sw.#port = typeof address === 'object' && address ? address.port : 0;
    return sw;
  }

  get target(): string {
    return `127.0.0.1:${this.#port}`;
  }

  open(pan: string, account: SwitchAccount): void {
    this.accounts.set(pan, { ...account });
  }

  balanceOf(pan: string): number {
    const account = this.accounts.get(pan);
    if (!account) throw new Error('no such account');
    return account.balance;
  }

  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  async #serve(socket: Socket): Promise<void> {
    this.#sockets.add(socket);
    socket.on('error', () => undefined);
    try {
      for await (const frame of readFrames(this.spec, socket)) {
        const request = decode(this.spec, frame);
        this.requests.push(request);
        socket.write(encode(this.spec, this.#handle(request)));
      }
    } catch {
      socket.destroy();
    } finally {
      this.#sockets.delete(socket);
    }
  }

  #answer(request: Iso8583Message, code: string, extra: Record<number, string> = {}): Iso8583Message {
    return answerFor(this.spec, request, code, extra);
  }

  #handle(request: Iso8583Message): Iso8583Message {
    switch (request.mti) {
      case '0800':
        return this.#answer(request, '00');
      case '0200':
      case '0201':
        return this.#financial(request);
      case '0420':
      case '0421':
        return this.#reversal(request);
      default:
        return this.#answer(request, '96');
    }
  }

  #key(request: Iso8583Message): string {
    return `${request.fields[41]}:${request.fields[11]}`;
  }

  #financial(request: Iso8583Message): Iso8583Message {
    const pan = request.fields[2];
    const account = pan === undefined ? undefined : this.accounts.get(pan);
    if (!account || pan === undefined) return this.#answer(request, '05');
    const key = this.#key(request);
    const seen = this.#posted.get(key);
    if (seen && !this.bugs.duplicateDebits) return seen.answer; // idempotent: the first result again, no second debit
    const pinBlock = request.fields[52];
    if (pinBlock !== undefined) {
      let pin: string | undefined;
      try {
        pin = decryptPinBlock0(pinBlock, pan, this.pinKey);
      } catch {
        pin = undefined;
      }
      if (pin !== account.pin) return this.#answer(request, '55');
    }
    const kind = request.fields[3]?.slice(0, 2);
    const amount = Number(request.fields[4]);
    if (kind === '31') return this.#answer(request, '00', { 54: BALANCE_FIELD(account.balance) });
    if (kind !== '00' && kind !== '01') return this.#answer(request, '05');
    if (amount > account.balance) return this.#answer(request, '51');
    account.balance -= amount;
    const answer = this.#answer(request, '00');
    this.#posted.set(key, { pan, debited: amount, credited: 0, answer });
    return answer;
  }

  #reversal(request: Iso8583Message): Iso8583Message {
    // The original is named by field 90 (MTI, STAN, ...) when the terminal sends it, else it is the same STAN.
    const original = request.fields[90];
    const stan = original !== undefined ? original.slice(4, 10) : request.fields[11];
    const posted = this.#posted.get(`${request.fields[41]}:${stan}`);
    if (!posted) return this.#answer(request, '25');
    if (this.bugs.noReversal) return this.#answer(request, '00'); // the seeded bug: it says yes and does nothing
    const replacement = request.fields[95] !== undefined ? Number(request.fields[95].slice(0, 12)) : 0;
    const owed = posted.debited - replacement - posted.credited; // a partial reversal gives back what did not come out
    if (owed > 0) {
      const account = this.accounts.get(posted.pan);
      if (account) account.balance += owed;
      posted.credited += owed;
    }
    return this.#answer(request, '00');
  }
}
