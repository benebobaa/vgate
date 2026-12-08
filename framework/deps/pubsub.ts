/**
 * Google Cloud Pub/Sub helper over the emulator / Pub/Sub REST API (`frameworkFetch`, no package).
 *
 * Observing without stealing: `spy(topic)` creates a dedicated vgate-owned subscription on `topic` BEFORE the test
 * acts. In Pub/Sub every subscription receives its own independent copy of every message published to the topic, so
 * the service's own subscriptions are untouched. `expect()` pulls and acknowledges ONLY from that vgate subscription,
 * and `stop()` (plus `close()`) deletes it.
 *
 * All mutating operations (`spy`, `publish`, `createTopic`, `createSubscription`) go through `guardDependency`.
 */
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { frameworkFetch, type DependencyGuard } from '../http/write-guard.ts';

export interface PubSubConfig {
  /** Base URL (`http://127.0.0.1:58085`) or `PUBSUB_EMULATOR_HOST` (`127.0.0.1:58085`). */
  endpoint: string;
  /** GCP project id, e.g. `vgate-test`. */
  project: string;
  /** Optional OAuth2 bearer token for a shared GCP Pub/Sub project. Never echoed in errors or logs. */
  token?: string;
}

export interface PubSubMessage {
  messageId: string;
  /** Decoded UTF-8 text from base64 `message.data`. */
  body: string;
  /** Parsed JSON when `body` is valid JSON, otherwise the raw `body` string. */
  value: unknown;
  attributes: Record<string, string>;
  orderingKey: string | undefined;
  publishTime: string | undefined;
}

interface PullResponse {
  receivedMessages?: Array<{
    ackId?: string;
    message?: {
      messageId?: string;
      data?: string;
      attributes?: Record<string, string>;
      orderingKey?: string;
      publishTime?: string;
    };
  }>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Messages a spy keeps; beyond that it refuses `expect` / `expectNone` ("buffer full") instead of dropping silently. */
export const SPY_BUFFER_LIMIT = 10_000;

/** A pull waits this long for a message (a short long-poll, see `PubSub.spy`). */
const PULL_WAIT_MS = 2_000;
/** A spy subscription of a crashed run expires on its own after the shortest ttl Pub/Sub allows (one day). */
const SPY_SUBSCRIPTION_TTL = '86400s';

function normalizeEndpoint(raw: string): string {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)?.[1];
  if (scheme !== undefined && !/^https?$/i.test(scheme))
    throw new Error(`Pub/Sub endpoint must be http or https (got ${scheme}:)`);
  const withScheme = scheme !== undefined ? raw : `http://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('Pub/Sub endpoint is not a valid URL or host:port');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Pub/Sub endpoint must be http or https (got ${parsed.protocol})`);
  }
  return withScheme.replace(/\/$/, '');
}

function decodeData(base64: string | undefined): { body: string; value: unknown } {
  const body = base64 ? Buffer.from(base64, 'base64').toString('utf8') : '';
  let value: unknown = body;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    // plain text
  }
  return { body, value };
}

/** vgate-owned Pub/Sub subscription created before the test acts; receives copies without touching service subscriptions. */
export class PubSubSpy {
  readonly #received: PubSubMessage[] = [];
  readonly #pull: (waitMs: number) => Promise<PubSubMessage[]>;
  readonly #deleteSub: () => Promise<void>;
  readonly #bufferLimit: number;
  #stopped = false;

  constructor(
    readonly topic: string,
    readonly subscription: string,
    pull: (maxMessages: number, waitMs: number) => Promise<PubSubMessage[]>,
    deleteSub: () => Promise<void>,
    bufferLimit = SPY_BUFFER_LIMIT,
  ) {
    this.#pull = (waitMs) => pull(Math.min(50, Math.max(1, this.#bufferLimit - this.#received.length)), waitMs);
    this.#deleteSub = deleteSub;
    this.#bufferLimit = bufferLimit;
  }

  /** Pulls (waiting up to `waitMs` for a message) unless the buffer is full: a message acknowledged then dropped is lost. */
  async #drainIntoBuffer(waitMs: number): Promise<void> {
    if (this.#full) return;
    const batch = await this.#pull(waitMs);
    for (const msg of batch) this.#received.push(msg);
  }

  get #full(): boolean {
    return this.#received.length >= this.#bufferLimit;
  }

  #bufferFull(): Error {
    return new Error(
      `Pub/Sub spy on topic "${this.topic}" holds ${this.#bufferLimit} messages and stops pulling (buffer full): ` +
        `it cannot tell whether a later message matches. Narrow the test, or open a spy later`,
    );
  }

  /** First message (since the spy subscription was created) satisfying `match`, within `timeoutMs`. */
  async expect(
    match: (message: PubSubMessage) => boolean,
    { timeoutMs = 10_000, pollMs = 100 } = {},
  ): Promise<PubSubMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await this.#drainIntoBuffer(Math.min(PULL_WAIT_MS, Math.max(100, deadline - Date.now())));
      const hit = this.#received.find(match);
      if (hit) return hit;
      if (this.#full) throw this.#bufferFull();
      if (Date.now() >= deadline) {
        const preview =
          this.#received
            .slice(0, 3)
            .map((m) => m.body.slice(0, 80))
            .join(' | ') || 'none';
        throw new Error(
          `No matching Pub/Sub message on topic "${this.topic}" (subscription "${this.subscription}") after ${timeoutMs} ms ` +
            `(${this.#received.length} other(s): ${preview})`,
        );
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /** Proves no message matching `match` arrives on this spy subscription within `waitMs`. */
  async expectNone(
    match: (message: PubSubMessage) => boolean = () => true,
    { waitMs = 1_500, pollMs = 100 } = {},
  ): Promise<void> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      await this.#drainIntoBuffer(Math.min(PULL_WAIT_MS, Math.max(100, deadline - Date.now())));
      const hit = this.#received.find(match);
      if (hit) {
        throw new Error(
          `Expected no Pub/Sub message on topic "${this.topic}" (subscription "${this.subscription}"), got ${hit.body.slice(0, 120)}`,
        );
      }
      if (this.#full) throw this.#bufferFull();
      if (Date.now() >= deadline) return;
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  get messages(): readonly PubSubMessage[] {
    return this.#received;
  }

  /** Deletes the vgate-owned spy subscription. A failed delete can be retried: the spy counts as stopped only after it. */
  async stop(): Promise<void> {
    if (this.#stopped) return;
    await this.#deleteSub();
    this.#stopped = true;
  }
}

export class PubSub {
  readonly #baseUrl: string;
  readonly #project: string;
  readonly #token: string | undefined;
  readonly #guard: DependencyGuard;
  readonly #spies = new Set<PubSubSpy>();

  constructor(config: PubSubConfig, guard: DependencyGuard = () => undefined) {
    if (!config.project) throw new Error('Pub/Sub project is required');
    this.#baseUrl = normalizeEndpoint(config.endpoint);
    this.#project = config.project;
    this.#token = config.token;
    this.#guard = guard;
  }

  [inspect.custom](): string {
    return `PubSub { endpoint: ${JSON.stringify(this.#baseUrl)}, project: ${JSON.stringify(this.#project)} }`;
  }

  get project(): string {
    return this.#project;
  }

  #mask(text: string): string {
    if (!this.#token) return text;
    return text.replaceAll(this.#token, '[REDACTED]');
  }

  #topicPath(topic: string): string {
    return `projects/${encodeURIComponent(this.#project)}/topics/${encodeURIComponent(topic)}`;
  }

  #subPath(subscription: string): string {
    return `projects/${encodeURIComponent(this.#project)}/subscriptions/${encodeURIComponent(subscription)}`;
  }

  async #request(
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    timeoutMs = 15_000,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...(this.#token ? { Authorization: `Bearer ${this.#token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };
    return await frameworkFetch(`${this.#baseUrl}/v1/${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  /**
   * Creates a vgate-owned subscription on `topic` BEFORE the test acts. Every subscription gets its own copy, so the
   * service's subscriptions are untouched. The subscription expires by itself after a day (`expirationPolicy`), should a
   * run die before `stop()`. Guarded (`<dependency>:spy`).
   */
  async spy(topic: string, { bufferLimit = SPY_BUFFER_LIMIT }: { bufferLimit?: number } = {}): Promise<PubSubSpy> {
    this.#guard('spy');
    const subName = `vgate-spy-${randomUUID()}`;
    const res = await this.#request('PUT', this.#subPath(subName), {
      topic: `projects/${this.#project}/topics/${topic}`,
      expirationPolicy: { ttl: SPY_SUBSCRIPTION_TTL },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        this.#mask(`Pub/Sub spy create subscription on "${topic}": HTTP ${res.status} ${text.slice(0, 300)}`),
      );
    }

    // No `returnImmediately`: real Pub/Sub may answer an immediate pull empty although messages are waiting (it is
    // deprecated for that reason). A pull instead waits for a message for a short while and comes back empty; the loop
    // in expect / expectNone pulls again until its own deadline.
    const pull = async (maxMessages: number, waitMs: number): Promise<PubSubMessage[]> => {
      let pullRes: Response;
      try {
        pullRes = await this.#request('POST', `${this.#subPath(subName)}:pull`, { maxMessages }, waitMs + 1_000);
      } catch (error) {
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return [];
        throw error;
      }
      const pullText = await pullRes.text();
      if (!pullRes.ok) {
        throw new Error(this.#mask(`Pub/Sub pull "${subName}": HTTP ${pullRes.status} ${pullText.slice(0, 300)}`));
      }
      const payload = (pullText ? JSON.parse(pullText) : {}) as PullResponse;
      const entries = payload.receivedMessages ?? [];
      if (entries.length === 0) return [];
      const ackIds: string[] = [];
      const out: PubSubMessage[] = [];
      for (const entry of entries) {
        if (entry.ackId) ackIds.push(entry.ackId);
        const rawMsg = entry.message ?? {};
        const { body, value } = decodeData(rawMsg.data);
        out.push({
          messageId: rawMsg.messageId ?? '',
          body,
          value,
          attributes: rawMsg.attributes ?? {},
          orderingKey: rawMsg.orderingKey,
          publishTime: rawMsg.publishTime,
        });
      }
      if (ackIds.length > 0) {
        const ackRes = await this.#request('POST', `${this.#subPath(subName)}:acknowledge`, { ackIds });
        if (!ackRes.ok) {
          const ackText = await ackRes.text();
          throw new Error(
            this.#mask(`Pub/Sub acknowledge "${subName}": HTTP ${ackRes.status} ${ackText.slice(0, 300)}`),
          );
        }
      }
      return out;
    };

    // The spy leaves `#spies` only once the subscription is gone (or was already), so `close()` retries a failed delete.
    const deleteSub = async (): Promise<void> => {
      const delRes = await this.#request('DELETE', this.#subPath(subName));
      if (!delRes.ok && delRes.status !== 404) {
        const delText = await delRes.text();
        throw new Error(
          this.#mask(`Pub/Sub delete spy subscription "${subName}": HTTP ${delRes.status} ${delText.slice(0, 300)}`),
        );
      }
      this.#spies.delete(spy);
    };

    const spy = new PubSubSpy(topic, subName, pull, deleteSub, bufferLimit);
    this.#spies.add(spy);
    return spy;
  }

  /** Publishes a message (base64 data + optional attributes) to `topic`. Guarded (`<dependency>:publish`). */
  async publish(
    topic: string,
    data: string | object,
    attributes: Record<string, string> = {},
  ): Promise<{ messageId: string }> {
    this.#guard('publish');
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    const res = await this.#request('POST', `${this.#topicPath(topic)}:publish`, {
      messages: [
        {
          data: Buffer.from(text, 'utf8').toString('base64'),
          ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
        },
      ],
    });
    const body = await res.text();
    if (!res.ok) {
      throw new Error(this.#mask(`Pub/Sub publish to "${topic}": HTTP ${res.status} ${body.slice(0, 300)}`));
    }
    const parsed = JSON.parse(body) as { messageIds?: string[] };
    return { messageId: parsed.messageIds?.[0] ?? '' };
  }

  /** Creates `topic` (409 already exists is ignored). Guarded (`<dependency>:create-topic`). */
  async createTopic(topic: string): Promise<void> {
    this.#guard('create-topic');
    const res = await this.#request('PUT', this.#topicPath(topic), {});
    if (!res.ok && res.status !== 409) {
      const body = await res.text();
      throw new Error(this.#mask(`Pub/Sub createTopic "${topic}": HTTP ${res.status} ${body.slice(0, 300)}`));
    }
  }

  /** Creates a subscription on `topic` (409 already exists is ignored). Guarded (`<dependency>:create-subscription`). */
  async createSubscription(name: string, topic: string): Promise<void> {
    this.#guard('create-subscription');
    const res = await this.#request('PUT', this.#subPath(name), {
      topic: `projects/${this.#project}/topics/${topic}`,
    });
    if (!res.ok && res.status !== 409) {
      const body = await res.text();
      throw new Error(this.#mask(`Pub/Sub createSubscription "${name}": HTTP ${res.status} ${body.slice(0, 300)}`));
    }
  }

  /** Lists topics in the project. Read-only. */
  async listTopics(): Promise<string[]> {
    const res = await this.#request('GET', `projects/${encodeURIComponent(this.#project)}/topics`);
    const body = await res.text();
    if (!res.ok) throw new Error(this.#mask(`Pub/Sub listTopics: HTTP ${res.status} ${body.slice(0, 300)}`));
    const parsed = (body ? JSON.parse(body) : {}) as { topics?: Array<{ name: string }> };
    return (parsed.topics ?? []).map((t) => t.name);
  }

  /** Lists subscriptions in the project. Read-only. */
  async listSubscriptions(): Promise<string[]> {
    const res = await this.#request('GET', `projects/${encodeURIComponent(this.#project)}/subscriptions`);
    const body = await res.text();
    if (!res.ok) throw new Error(this.#mask(`Pub/Sub listSubscriptions: HTTP ${res.status} ${body.slice(0, 300)}`));
    const parsed = (body ? JSON.parse(body) : {}) as { subscriptions?: Array<{ name: string }> };
    return (parsed.subscriptions ?? []).map((s) => s.name);
  }

  /**
   * Deletes any vgate-owned spy subscriptions not yet stopped by tests. A delete that fails is reported (the spy stays
   * registered, so a second `close()` retries it) after every other spy was tried.
   */
  async close(): Promise<void> {
    const failures: string[] = [];
    for (const spy of [...this.#spies]) {
      await spy.stop().catch((error: unknown) => failures.push(error instanceof Error ? error.message : String(error)));
    }
    if (failures.length > 0)
      throw new Error(`Pub/Sub close left ${failures.length} spy subscription(s) behind: ${failures.join('; ')}`);
  }
}
