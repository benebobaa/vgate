/**
 * The `simFarm` source (docs/otp.md): a SIM that a `vgate sim-agent` watches, leased for the length of one test. The
 * lease is exclusive on the agent's side; this client asks for one, reads the messages of that lease and gives it back.
 *
 * Leasing takes a SIM that other runs may want, on a shared environment: it goes through the write guard as
 * `sms:lease` (a non-disposable environment lists it in `allowWrites`, docs/after-deploy.md). Reading is never guarded.
 * The token is read from the environment variable `tokenEnv` names, at the moment of the lease, and goes nowhere but
 * the Authorization header: no error, log or attachment of this file carries it.
 */
import { frameworkFetch, type DependencyGuard } from '../http/write-guard.ts';
import type { SimFarmConfig } from './config.ts';
import { maskNumber } from './mask.ts';
import {
  failureOf,
  NoSimAvailableError,
  SmsSourceError,
  toListing,
  type SmsListing,
  type SmsQuery,
  type SmsSource,
} from './source.ts';

const REQUEST_TIMEOUT_MS = 10_000;
/** How long between two attempts to lease when every SIM is taken. */
const RETRY_MS = 1_000;

export interface SimFarmOptions {
  env?: NodeJS.ProcessEnv;
  guard?: DependencyGuard;
  /** Replaced by the tests: the wait between two lease attempts. */
  retryMs?: number;
}

interface Lease {
  id: string;
  number: string;
  expiresAt: string;
}

export class SimFarmSource implements SmsSource {
  readonly kind = 'sim farm';

  private constructor(
    private readonly config: SimFarmConfig,
    private readonly token: string,
    private readonly lease: Lease,
  ) {}

  get number(): string {
    return this.lease.number;
  }

  /** Leases a SIM. Throws NoSimAvailableError when none is free within `leaseWaitSeconds`. */
  static async lease(config: SimFarmConfig, options: SimFarmOptions = {}): Promise<SimFarmSource> {
    const token = (options.env ?? process.env)[config.tokenEnv];
    if (token === undefined || token === '')
      throw new SmsSourceError(`the SIM agent's token is not set: export ${config.tokenEnv}`);
    options.guard?.('lease');
    const deadline = Date.now() + config.leaseWaitSeconds * 1000;
    for (;;) {
      const outcome = await requestLease(config, token);
      if (outcome.kind === 'leased') return new SimFarmSource(config, token, outcome.lease);
      if (Date.now() + (options.retryMs ?? RETRY_MS) > deadline)
        throw new NoSimAvailableError(
          `no SIM available: ${outcome.reason}` +
            (config.number === undefined ? '' : ` (wanted ${maskNumber(config.number)})`) +
            `; waited ${config.leaseWaitSeconds} s for the SIM agent to free one`,
        );
      await new Promise((done) => setTimeout(done, options.retryMs ?? RETRY_MS));
    }
  }

  async list(query: SmsQuery): Promise<SmsListing> {
    const params = new URLSearchParams();
    if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq));
    if (query.fresh === true) params.set('sync', '1');
    // The lease is one number: `to` and `limit` are answered by the helper, which holds only this SIM's messages.
    const res = await call(this.config, this.token, 'GET', `/leases/${this.lease.id}/messages?${params.toString()}`);
    if (res.status === 404)
      throw new SmsSourceError(
        `the SIM lease is gone (it expired at ${this.lease.expiresAt}, or the agent restarted): ` +
          'raise sms.simFarm.leaseSeconds for a long test',
      );
    if (!res.ok) throw new SmsSourceError(`the SIM agent answered ${res.status} to reading the lease's messages`);
    const listing = toListing(await json(res), 'the SIM agent');
    return {
      ...listing,
      messages: listing.messages.filter((m) => query.to === undefined || m.to === query.to),
    };
  }

  diagnostics(): Promise<string[]> {
    return Promise.resolve([]);
  }

  /** Returns the lease so the next test can have the SIM. A lease that is already gone is returned as far as it matters. */
  async close(): Promise<void> {
    const res = await call(this.config, this.token, 'DELETE', `/leases/${this.lease.id}`);
    if (res.ok || res.status === 404) return;
    throw new SmsSourceError(
      `could not return the SIM lease (agent answered ${res.status}); it frees itself at ${this.lease.expiresAt}`,
    );
  }
}

async function call(
  config: SimFarmConfig,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  try {
    return await frameworkFetch(`${config.url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new SmsSourceError(`could not reach the SIM agent: ${failureOf(error)}`, { cause: error });
  }
}

async function json(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw new SmsSourceError('the SIM agent answered something that is not JSON');
  }
}

async function requestLease(
  config: SimFarmConfig,
  token: string,
): Promise<{ kind: 'leased'; lease: Lease } | { kind: 'busy'; reason: string }> {
  const res = await call(config, token, 'POST', '/leases', {
    ...(config.number === undefined ? {} : { number: config.number }),
    ttlSeconds: config.leaseSeconds,
  });
  if (res.status === 401) throw new SmsSourceError(`the SIM agent refused the token in ${config.tokenEnv}`);
  if (res.status === 409) return { kind: 'busy', reason: 'every SIM is leased or not registered on its network' };
  if (res.status === 404 && config.number !== undefined)
    throw new SmsSourceError(`the SIM agent has no SIM numbered ${maskNumber(config.number)}`);
  if (res.status !== 201) throw new SmsSourceError(`the SIM agent answered ${res.status} to a lease request`);
  const body = (await json(res)) as Partial<Lease> | null;
  if (!body || typeof body.id !== 'string' || typeof body.number !== 'string' || typeof body.expiresAt !== 'string')
    throw new SmsSourceError('the SIM agent answered something that is not a lease');
  return { kind: 'leased', lease: { id: body.id, number: body.number, expiresAt: body.expiresAt } };
}
