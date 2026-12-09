/**
 * The SIM agent's core (docs/otp.md, "The SIM agent"): reads the SMS that arrive on the SIMs of USB modems that
 * ModemManager manages, keeps them in memory for a short while, and leases a SIM to one test at a time.
 *
 * What it keeps and for how long: messages live in memory only, at most one hour and at most 1000 per SIM; nothing is
 * written to disk. A message is deleted from the modem once it is stored (SIM storage is small). Messages of a SIM are
 * dropped when its lease ends. Its log (the `log` callback) never carries a message text, a sender or a token; numbers
 * and serials are masked (mask.ts).
 *
 * A lease is exclusive. It ends when the test returns it or when its time is up (`ttlSeconds`, 30 to 3600); a SIM whose
 * lease expired is free again. A message belongs to a lease only if it was first seen by the agent after the lease
 * began, and the agent reads the modem once, synchronously, when it grants a lease, so a message that arrived before is
 * not taken for the test's.
 */
import { createHash, randomBytes } from 'node:crypto';
import { isE164 } from '../e164.ts';
import { maskNumber, serialHash } from '../mask.ts';
import { modemIndex, type Mmcli, type ModemInfo, type RawSms } from './mmcli.ts';

export const MAX_MESSAGE_AGE_MS = 60 * 60 * 1000;
export const MAX_MESSAGES_PER_SIM = 1000;
export const MIN_TTL_SECONDS = 30;
export const MAX_TTL_SECONDS = 3600;

/** A SIM, as `sims.yaml` names it: the modem it sits in (an index or an equipment identifier) and its own number. */
export interface SimConfig {
  modem: { index: number } | { equipmentId: string };
  number: string;
}

export interface StoredMessage {
  id: string;
  /** Increases by one per message the agent stores, over all SIMs, and never resets. */
  seq: number;
  to: string;
  from: string | null;
  text: string;
  /** When the agent first saw it. */
  receivedAt: string;
}

export interface SimStatus {
  number: string;
  leased: boolean;
  /** The modem was found and is registered on its network, so a message can arrive. */
  ready: boolean;
}

export interface LeaseGrant {
  id: string;
  number: string;
  expiresAt: string;
}

/** A request the agent refuses, with the HTTP status it is answered by. */
export class AgentError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: AgentError['status'], message: string) {
    super(message);
    this.name = 'AgentError';
    this.status = status;
  }
}

export interface AgentOptions {
  sims: SimConfig[];
  mmcli: Mmcli;
  /** The log line sink. Lines never carry a message text, a sender or the token. */
  log?: (line: string) => void;
  /** Milliseconds since the epoch; replaced by the tests. */
  now?: () => number;
  pollMs?: number;
}

interface Lease {
  id: string;
  startedAt: number;
  expiresAt: number;
}

interface SimState {
  config: SimConfig;
  ready: boolean;
  /** The modem as of the last poll, undefined when it was not found. */
  modem: ModemInfo | undefined;
  /** The last problem, as a line without any message content; undefined when the last poll was clean. */
  problem: string | undefined;
  messages: StoredMessage[];
  /** Messages stored but not yet deleted from the modem: path -> fingerprint of what was stored. */
  pendingDelete: Map<string, string>;
  lease: Lease | undefined;
  /** A lease was granted and its first read is running: nobody else may lease this SIM meanwhile. */
  reserved: boolean;
}

const fingerprint = (sms: RawSms): string =>
  createHash('sha256')
    .update([sms.path, sms.number ?? '', sms.text ?? '', sms.timestamp ?? ''].join('\u0000'))
    .digest('hex');

const REGISTERED = new Set(['registered', 'connected']);

export class SimAgent {
  private readonly sims: SimState[];
  private readonly mmcli: Mmcli;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly pollMs: number;
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private polling: Promise<void> | undefined;
  private running = false;

  constructor(options: AgentOptions) {
    this.mmcli = options.mmcli;
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.pollMs = options.pollMs ?? 1000;
    const numbers = new Set<string>();
    for (const config of options.sims) {
      if (numbers.has(config.number)) throw new Error(`SIM number ${maskNumber(config.number)} is listed twice`);
      numbers.add(config.number);
    }
    this.sims = options.sims.map((config) => ({
      config,
      ready: false,
      modem: undefined,
      problem: undefined,
      messages: [],
      pendingDelete: new Map(),
      lease: undefined,
      reserved: false,
    }));
  }

  /** Starts polling every `pollMs`; a poll that is still running is waited for, never overlapped. */
  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = () => {
      if (!this.running) return;
      void this.pollOnce().finally(() => {
        if (this.running) this.timer = setTimeout(tick, this.pollMs);
      });
    };
    tick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await this.polling?.catch(() => undefined);
    for (const sim of this.sims) {
      sim.messages = [];
      sim.lease = undefined;
    }
  }

  /** One round over every SIM. Never rejects: a problem is recorded on its SIM. */
  pollOnce(): Promise<void> {
    // Two callers (the timer and a lease) share one round rather than reading the same SMS twice.
    this.polling ??= this.round().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  private async round(): Promise<void> {
    let paths: string[] | undefined;
    let listError: string | undefined;
    try {
      paths = await this.mmcli.listModems();
    } catch (error) {
      listError = error instanceof Error ? error.message : String(error);
    }
    const infos = new Map<number, ModemInfo | string>();
    const info = async (index: number): Promise<ModemInfo | string> => {
      const known = infos.get(index);
      if (known !== undefined) return known;
      let found: ModemInfo | string;
      try {
        found = await this.mmcli.modem(index);
      } catch (error) {
        found = error instanceof Error ? error.message : String(error);
      }
      infos.set(index, found);
      return found;
    };
    for (const sim of this.sims) {
      this.expireLease(sim);
      this.prune(sim);
      if (paths === undefined) {
        this.setProblem(sim, undefined, `mmcli could not list the modems: ${listError}`);
        continue;
      }
      const modem = await this.find(sim, paths, info);
      if (typeof modem === 'string') {
        this.setProblem(sim, undefined, modem);
        continue;
      }
      await this.readSim(sim, modem);
    }
  }

  /** The modem a SIM sits in, or a line saying why it was not found. */
  private async find(
    sim: SimState,
    paths: string[],
    info: (index: number) => Promise<ModemInfo | string>,
  ): Promise<ModemInfo | string> {
    const indexes = paths.map(modemIndex).filter((index): index is number => index !== undefined);
    const wanted = sim.config.modem;
    if ('index' in wanted) {
      if (!indexes.includes(wanted.index)) return `modem ${wanted.index} is not there`;
      return info(wanted.index);
    }
    let unreadable = 0;
    for (const index of indexes) {
      const found = await info(index);
      if (typeof found === 'string') unreadable += 1;
      else if (found.equipmentId === wanted.equipmentId) return found;
    }
    return unreadable > 0
      ? `no modem with this equipment identifier (${serialHash(wanted.equipmentId)}), and ${unreadable} modem(s) could not be read`
      : `no modem with equipment identifier ${serialHash(wanted.equipmentId)}`;
  }

  /** Records what a poll found about a SIM's modem; logs only when the state changed. */
  private setProblem(sim: SimState, modem: ModemInfo | undefined, problem: string | undefined): void {
    const was = sim.problem;
    sim.modem = modem;
    sim.problem = problem;
    if (problem !== undefined) sim.ready = false;
    if (problem !== was && problem !== undefined) this.log(`sim ${maskNumber(sim.config.number)}: ${problem}`);
    if (problem === undefined && was !== undefined) this.log(`sim ${maskNumber(sim.config.number)}: recovered`);
  }

  private async readSim(sim: SimState, modem: ModemInfo): Promise<void> {
    const wasReady = sim.ready;
    sim.modem = modem;
    sim.ready = REGISTERED.has(modem.state) && modem.unlockRequired === undefined;
    let problem: string | undefined;
    if (modem.unlockRequired !== undefined) problem = `the SIM is locked (${modem.unlockRequired})`;
    else if (!sim.ready) problem = `the modem is ${modem.state}, not registered on a network`;
    let paths: string[] = [];
    try {
      paths = await this.mmcli.listSms(modem.index);
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
      sim.ready = false;
    }
    // A message that is no longer in the modem's list needs no delete.
    for (const path of [...sim.pendingDelete.keys()]) if (!paths.includes(path)) sim.pendingDelete.delete(path);
    for (const path of paths) {
      try {
        await this.take(sim, modem, path);
      } catch (error) {
        // The message stays in the modem and is tried again; what is logged is the failure, never the message.
        problem = error instanceof Error ? error.message : String(error);
      }
    }
    this.setProblem(sim, modem, problem);
    if (wasReady !== sim.ready && problem === undefined) this.log(`sim ${maskNumber(sim.config.number)}: ready`);
  }

  /** Reads one message of the modem, stores it, deletes it from the modem. */
  private async take(sim: SimState, modem: ModemInfo, path: string): Promise<void> {
    const sms = await this.mmcli.readSms(path);
    const print = fingerprint(sms);
    const stored = sim.pendingDelete.get(path);
    if (stored === print) {
      // Stored on an earlier round, the delete failed: only the delete is tried again.
      await this.mmcli.deleteSms(modem.index, path);
      sim.pendingDelete.delete(path);
      return;
    }
    // Only a message that was received, as text, is the agent's to take. A message still arriving (parts missing), one
    // the modem keeps as a draft or one it sent, a status report or a binary message stays where it is.
    const incoming = sms.pduType === 'deliver' || sms.pduType === 'cdma-deliver';
    if (!incoming || sms.state !== 'received' || sms.hasData || sms.text === undefined) return;
    const message: StoredMessage = {
      id: randomBytes(12).toString('hex'),
      seq: ++this.seq,
      to: sim.config.number,
      from: sms.number ?? null,
      text: sms.text,
      receivedAt: new Date(this.now()).toISOString(),
    };
    sim.messages.push(message);
    this.prune(sim);
    sim.pendingDelete.set(path, print);
    this.log(`sim ${maskNumber(sim.config.number)}: message received`);
    await this.mmcli.deleteSms(modem.index, path);
    sim.pendingDelete.delete(path);
  }

  /** Messages older than an hour and the oldest beyond 1000 go. */
  private prune(sim: SimState): void {
    const oldest = this.now() - MAX_MESSAGE_AGE_MS;
    sim.messages = sim.messages.filter((message) => Date.parse(message.receivedAt) > oldest);
    if (sim.messages.length > MAX_MESSAGES_PER_SIM) sim.messages = sim.messages.slice(-MAX_MESSAGES_PER_SIM);
  }

  private expireLease(sim: SimState): void {
    if (sim.lease && this.now() >= sim.lease.expiresAt) {
      this.log(`sim ${maskNumber(sim.config.number)}: lease expired`);
      this.endLease(sim);
    }
  }

  private endLease(sim: SimState): void {
    sim.lease = undefined;
    // What was read for the test goes with it: nothing keeps a code longer than its test.
    sim.messages = [];
  }

  /** The SIMs, whether each is leased and ready. No message content. */
  status(): SimStatus[] {
    return this.sims.map((sim) => {
      this.expireLease(sim);
      return { number: sim.config.number, leased: sim.lease !== undefined || sim.reserved, ready: sim.ready };
    });
  }

  /** Counts for the health endpoint. No message content, no numbers. */
  health(): { sims: number; ready: number; leased: number; messages: number } {
    const status = this.status();
    return {
      messages: this.sims.reduce((total, sim) => total + sim.messages.length, 0),
      sims: status.length,
      ready: status.filter((s) => s.ready).length,
      leased: status.filter((s) => s.leased).length,
    };
  }

  /** Leases a SIM exclusively. 404: no such number; 409: it (or every SIM) is leased or not registered. */
  async lease(request: { number?: string; ttlSeconds: number }): Promise<LeaseGrant> {
    if (
      !Number.isInteger(request.ttlSeconds) ||
      request.ttlSeconds < MIN_TTL_SECONDS ||
      request.ttlSeconds > MAX_TTL_SECONDS
    )
      throw new AgentError(400, `ttlSeconds must be a whole number from ${MIN_TTL_SECONDS} to ${MAX_TTL_SECONDS}`);
    if (request.number !== undefined && !isE164(request.number))
      throw new AgentError(400, 'number must be an E.164 number: a "+" and 8 to 15 digits');
    for (const sim of this.sims) this.expireLease(sim);
    let sim = this.pick(request.number);
    if (sim === 'unready') {
      // What the agent knows may be stale (it has just started, or a modem has just registered): read before refusing.
      await this.freshRound();
      sim = this.pick(request.number);
    }
    if (sim === 'unready') {
      throw new AgentError(
        409,
        request.number === undefined ? 'no SIM is free' : 'that SIM is not registered on its network',
      );
    }
    // Reserved before anything is awaited, so two requests can never be granted the same SIM.
    sim.reserved = true;
    try {
      // Everything that arrived before this moment is read now, and so is not taken for the lease's.
      await this.freshRound();
      // A poll that found the modem gone or unregistered takes the SIM back: a lease must not hand out a dead SIM.
      if (!sim.ready) throw new AgentError(409, 'that SIM is not registered on its network');
      const startedAt = this.now();
      sim.lease = { id: randomBytes(16).toString('hex'), startedAt, expiresAt: startedAt + request.ttlSeconds * 1000 };
      sim.messages = [];
      this.log(`sim ${maskNumber(sim.config.number)}: leased for ${request.ttlSeconds} s`);
      return { id: sim.lease.id, number: sim.config.number, expiresAt: new Date(sim.lease.expiresAt).toISOString() };
    } finally {
      sim.reserved = false;
    }
  }

  /**
   * A SIM that can be leased now, 'unready' when a free one exists that is not known to be registered, and an
   * AgentError (404 no such number, 409 leased or none free) otherwise.
   */
  private pick(number: string | undefined): SimState | 'unready' {
    if (number !== undefined) {
      const sim = this.sims.find((s) => s.config.number === number);
      if (!sim) throw new AgentError(404, 'no SIM has that number');
      if (sim.lease || sim.reserved) throw new AgentError(409, 'that SIM is leased');
      return sim.ready ? sim : 'unready';
    }
    const free = this.sims.filter((s) => !s.lease && !s.reserved);
    const ready = free.find((s) => s.ready);
    if (ready) return ready;
    if (free.length === 0) throw new AgentError(409, 'no SIM is free');
    return 'unready';
  }

  /**
   * A round that began after this call. A round already running may have listed a modem before a message that arrived
   * just ahead of the call: wait it out, then read in a new one.
   */
  private async freshRound(): Promise<void> {
    await this.polling?.catch(() => undefined);
    await this.pollOnce();
  }

  private leased(id: string): SimState {
    for (const sim of this.sims) this.expireLease(sim);
    const sim = this.sims.find((s) => s.lease?.id === id);
    if (!sim) throw new AgentError(404, 'no such lease (it may have expired)');
    return sim;
  }

  /**
   * The messages of a lease, oldest first: those first seen after the lease began. `since` (a time) and `afterSeq` narrow
   * them; `lastSeq` is the highest sequence number the agent has handed out, for a client that marks "up to here".
   */
  messages(
    id: string,
    query: { since?: string; afterSeq?: number } = {},
  ): { messages: StoredMessage[]; lastSeq: number } {
    const sim = this.leased(id);
    const lease = sim.lease as Lease;
    const since = query.since === undefined ? undefined : Date.parse(query.since);
    if (since !== undefined && Number.isNaN(since)) throw new AgentError(400, 'since must be an ISO 8601 time');
    const found = sim.messages.filter(
      (m) =>
        Date.parse(m.receivedAt) >= lease.startedAt &&
        (since === undefined || Date.parse(m.receivedAt) > since) &&
        (query.afterSeq === undefined || m.seq > query.afterSeq),
    );
    return { messages: found, lastSeq: this.seq };
  }

  /** `messages`, after the modem was read once more: a client that marks "up to here" must not miss what is still in the modem. */
  async messagesNow(
    id: string,
    query: { since?: string; afterSeq?: number } = {},
  ): Promise<{ messages: StoredMessage[]; lastSeq: number }> {
    this.leased(id); // a lease that is gone is 404 before any reading
    await this.freshRound();
    return this.messages(id, query);
  }

  /** Ends a lease; its messages go with it. */
  release(id: string): void {
    this.endLease(this.leased(id));
  }
}
