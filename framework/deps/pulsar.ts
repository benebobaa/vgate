/**
 * Apache Pulsar helper over the broker's WebSocket API (Node's global `WebSocket`, no package) and admin REST API.
 *
 * Observing without stealing: `spy(topic)` opens a Pulsar **reader** starting at `messageId=latest` BEFORE the test
 * acts. A reader holds no subscription cursor on the broker, so the service's own subscriptions receive every message
 * untouched, and no broker subscription is created or mutated (read-only).
 *
 * A spy that stops hearing (its WebSocket closed or failed after it opened) records when and why; `expect` / `expectNone`
 * then throw "closed at ..." instead of reading silence as absence. A spy keeps at most 10,000 messages: beyond that it
 * throws "buffer full" rather than drop one silently. A token is sent as an `Authorization` header, never in a URL.
 *
 * Sending messages (`send`) and creating topics (`createTopic`) go through `guardDependency`.
 */
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { parsePulsarTopic, type ParsedPulsarTopic } from '../env/catalog/pulsar.ts';
import { asFramework, frameworkFetch, type DependencyGuard } from '../http/write-guard.ts';

export interface PulsarConfig {
  /** Pulsar admin HTTP API base URL, e.g. `http://127.0.0.1:58080`. */
  httpUrl: string;
  /** Optional WebSocket base URL; derived from `httpUrl` (`http`->`ws`, `https`->`wss`) when omitted. */
  wsUrl?: string;
  /** Optional bearer token for a shared Pulsar cluster. Never echoed in errors or logs. */
  token?: string;
}

/** Messages a spy keeps; beyond that it refuses `expect` / `expectNone` ("buffer full") instead of dropping silently. */
export const SPY_BUFFER_LIMIT = 10_000;

export interface PulsarMessage {
  messageId: string;
  /** Decoded UTF-8 payload (from Pulsar WebSocket's base64 `payload`). */
  body: string;
  /** Parsed JSON when `body` is valid JSON, otherwise the raw `body` string. */
  value: unknown;
  properties: Record<string, string>;
  publishTime: string | undefined;
  key: string | undefined;
}

interface RawReaderFrame {
  messageId?: string;
  payload?: string;
  properties?: Record<string, string>;
  publishTime?: string;
  key?: string;
}

interface RawProducerAck {
  result?: string;
  messageId?: string;
  errorCode?: number;
  errorMsg?: string;
  context?: string;
}

function deriveWsUrl(httpUrl: string): string {
  const parsed = new URL(httpUrl);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return parsed.toString().replace(/\/$/, '');
}

function decodePayload(base64: string): { body: string; value: unknown } {
  const body = Buffer.from(base64, 'base64').toString('utf8');
  let value: unknown = body;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    // not JSON
  }
  return { body, value };
}

/** Non-destructive Pulsar reader attached at `messageId=latest` before the test acts. */
export class PulsarSpy {
  readonly #received: PulsarMessage[] = [];
  readonly #waiters = new Set<() => void>();
  readonly #socket: WebSocket;
  readonly #onStop: () => void;
  readonly #bufferLimit: number;
  #stopped = false;
  #closed: { at: string; reason: string } | undefined;
  #overflowed = false;

  constructor(
    readonly topic: string,
    socket: WebSocket,
    onStop: () => void,
    bufferLimit = SPY_BUFFER_LIMIT,
  ) {
    this.#socket = socket;
    this.#onStop = onStop;
    this.#bufferLimit = bufferLimit;
  }

  /** @internal */
  push(message: PulsarMessage): void {
    if (this.#received.length >= this.#bufferLimit) this.#overflowed = true;
    else this.#received.push(message);
    this.#wakeAll();
  }

  /** @internal The reader's WebSocket closed or failed after it opened (not through `stop()`). */
  markClosed(reason: string): void {
    if (this.#stopped || this.#closed) return;
    this.#closed = { at: new Date().toISOString(), reason };
    this.#wakeAll();
  }

  #wakeAll(): void {
    for (const wake of [...this.#waiters]) wake();
  }

  /** The error that says why this spy can no longer tell absence from deafness; undefined while it can. */
  #cannotObserve(): Error | undefined {
    if (this.#closed)
      return new Error(
        `Pulsar spy on "${this.topic}" closed at ${this.#closed.at} (${this.#closed.reason}): what the topic carried ` +
          `since then was not seen, so it proves nothing. Open a new spy before the test acts`,
      );
    if (this.#overflowed)
      return new Error(
        `Pulsar spy on "${this.topic}" is full (buffer full: ${this.#bufferLimit} messages) and dropped what came ` +
          `after, so it cannot tell whether a later message matches. Narrow the test, or open the spy later`,
      );
    return undefined;
  }

  /** First message (since the reader opened) satisfying `match`, within `timeoutMs`. */
  async expect(match: (message: PulsarMessage) => boolean, { timeoutMs = 10_000 } = {}): Promise<PulsarMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.#received.find(match);
      if (hit) return hit;
      const deaf = this.#cannotObserve();
      if (deaf) throw deaf;
      const left = deadline - Date.now();
      if (left <= 0) {
        const preview =
          this.#received
            .slice(0, 3)
            .map((m) => m.body.slice(0, 80))
            .join(' | ') || 'none';
        throw new Error(
          `No matching Pulsar message on "${this.topic}" after ${timeoutMs} ms (${this.#received.length} other(s): ${preview})`,
        );
      }
      await new Promise<void>((done) => {
        const wake = () => {
          this.#waiters.delete(wake);
          clearTimeout(timer);
          done();
        };
        const timer = setTimeout(wake, left);
        this.#waiters.add(wake);
      });
    }
  }

  /** Proves no message matching `match` arrives within `waitMs`. */
  async expectNone(match: (message: PulsarMessage) => boolean = () => true, { waitMs = 1_500 } = {}): Promise<void> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const hit = this.#received.find(match);
      if (hit) {
        throw new Error(`Expected no Pulsar message on "${this.topic}", got ${hit.body.slice(0, 120)}`);
      }
      const deaf = this.#cannotObserve();
      if (deaf) throw deaf;
      const left = deadline - Date.now();
      if (left <= 0) return;
      await new Promise<void>((done) => {
        const wake = () => {
          this.#waiters.delete(wake);
          clearTimeout(timer);
          done();
        };
        const timer = setTimeout(wake, left);
        this.#waiters.add(wake);
      });
    }
  }

  get messages(): readonly PulsarMessage[] {
    return this.#received;
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#onStop();
    await new Promise<void>((resolve) => {
      if (this.#socket.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 1_000);
      this.#socket.addEventListener(
        'close',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      this.#socket.close();
    });
  }
}

export class PulsarTopics {
  readonly #httpUrl: string;
  readonly #wsUrl: string;
  readonly #token: string | undefined;
  readonly #guard: DependencyGuard;
  readonly #spies = new Set<PulsarSpy>();

  constructor(config: PulsarConfig, guard: DependencyGuard = () => undefined) {
    let parsed: URL;
    try {
      parsed = new URL(config.httpUrl);
    } catch {
      throw new Error('Pulsar httpUrl is not a valid URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Pulsar httpUrl must be http or https (got ${parsed.protocol})`);
    }
    this.#httpUrl = config.httpUrl.replace(/\/$/, '');
    if (config.wsUrl !== undefined) {
      let parsedWs: URL;
      try {
        parsedWs = new URL(config.wsUrl);
      } catch {
        throw new Error('Pulsar wsUrl is not a valid URL');
      }
      if (parsedWs.protocol !== 'ws:' && parsedWs.protocol !== 'wss:') {
        throw new Error(`Pulsar wsUrl must be ws or wss (got ${parsedWs.protocol})`);
      }
      this.#wsUrl = config.wsUrl.replace(/\/$/, '');
    } else {
      this.#wsUrl = deriveWsUrl(this.#httpUrl);
    }
    this.#token = config.token;
    this.#guard = guard;
  }

  [inspect.custom](): string {
    return `PulsarTopics { httpUrl: ${JSON.stringify(this.#httpUrl)}, wsUrl: ${JSON.stringify(this.#wsUrl)} }`;
  }

  #mask(text: string): string {
    if (!this.#token) return text;
    const encoded = encodeURIComponent(this.#token);
    return text.replaceAll(this.#token, '[REDACTED]').replaceAll(encoded, '[REDACTED]');
  }

  #authHeaders(): Record<string, string> {
    return this.#token ? { Authorization: `Bearer ${this.#token}` } : {};
  }

  /** A WebSocket URL: never carries the token (URLs end up in logs and proxies); see `#openSocket`. */
  #wsEndpoint(path: string, query: Record<string, string> = {}): string {
    const params = new URLSearchParams(query);
    const suffix = params.size > 0 ? `?${params.toString()}` : '';
    return `${this.#wsUrl}${path}${suffix}`;
  }

  /** Opens a WebSocket, sending the token (if any) as an `Authorization` header. */
  #openSocket(url: string): WebSocket {
    return asFramework(() => new WebSocket(url, this.#token ? { headers: this.#authHeaders() } : undefined));
  }

  /**
   * Opens a non-destructive reader at the latest message BEFORE the test acts. Holds no subscription cursor, so the
   * service's subscriptions are untouched. Read-only.
   */
  async spy(topic: string, { bufferLimit = SPY_BUFFER_LIMIT }: { bufferLimit?: number } = {}): Promise<PulsarSpy> {
    const parsed = parsePulsarTopic(topic, 'pulsar.spy');
    // Pulsar creates a topic on first use, so a reader on a misspelt name would be happy and see nothing, and
    // `expectNone` would pass for ever: the topic must exist (declare it under topics:, or createTopic it).
    if (!(await this.#topicExists(parsed)))
      throw new Error(
        `Pulsar topic "${parsed.full}" does not exist, so a spy on it would pass expectNone for ever if the name is ` +
          `wrong. Declare it under topics: in service.yaml, or createTopic() it first when the service creates it`,
      );
    const url = this.#wsEndpoint(`/ws/v2/reader/${parsed.domain}/${parsed.tenant}/${parsed.namespace}/${parsed.name}`, {
      messageId: 'latest',
    });

    const socket = this.#openSocket(url);
    const pending: PulsarMessage[] = [];
    // eslint-disable-next-line prefer-const -- read by the message handler before the spy exists
    let spy: PulsarSpy | undefined;

    socket.addEventListener('message', (event) => {
      const rawText = typeof event.data === 'string' ? event.data : String(event.data);
      let frame: RawReaderFrame;
      try {
        frame = JSON.parse(rawText) as RawReaderFrame;
      } catch {
        return;
      }
      if (!frame.messageId) return;
      // Advance this reader's own receive queue (holds no broker subscription cursor).
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ messageId: frame.messageId }));
      }
      const { body, value } = decodePayload(frame.payload ?? '');
      const message: PulsarMessage = {
        messageId: frame.messageId,
        body,
        value,
        properties: frame.properties ?? {},
        publishTime: frame.publishTime,
        key: frame.key,
      };
      if (spy) spy.push(message);
      else pending.push(message);
    });

    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
        socket.removeEventListener('close', onClose);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error(this.#mask(`Pulsar reader WebSocket failed to open for "${parsed.full}"`)));
      };
      const onClose = (ev: CloseEvent) => {
        cleanup();
        reject(
          new Error(
            this.#mask(
              `Pulsar reader WebSocket closed before opening for "${parsed.full}" (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`,
            ),
          ),
        );
      };
      const timer = setTimeout(() => {
        cleanup();
        socket.close();
        reject(new Error(`Pulsar reader WebSocket timed out opening for "${parsed.full}"`));
      }, 10_000);
      socket.addEventListener('open', onOpen, { once: true });
      socket.addEventListener('error', onError, { once: true });
      socket.addEventListener('close', onClose, { once: true });
    });

    spy = new PulsarSpy(parsed.full, socket, () => this.#spies.delete(spy!), bufferLimit);
    const deaf = spy;
    socket.addEventListener('close', (ev) =>
      deaf.markClosed(this.#mask(`code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''}`)),
    );
    socket.addEventListener('error', () => deaf.markClosed('WebSocket error'));
    for (const msg of pending) spy.push(msg);
    this.#spies.add(spy);
    return spy;
  }

  async #topicExists(parsed: ParsedPulsarTopic): Promise<boolean> {
    const base = `${this.#httpUrl}/admin/v2/${parsed.domain}/${encodeURIComponent(parsed.tenant)}/${encodeURIComponent(parsed.namespace)}`;
    for (const path of [base, `${base}/partitioned`]) {
      const res = await frameworkFetch(path, { headers: this.#authHeaders(), signal: AbortSignal.timeout(10_000) });
      const text = await res.text();
      if (!res.ok)
        throw new Error(
          this.#mask(
            `Pulsar list topics ${parsed.tenant}/${parsed.namespace}: HTTP ${res.status} ${text.slice(0, 200)}`,
          ),
        );
      if (
        (JSON.parse(text) as string[]).some(
          (name) => name === parsed.full || name.startsWith(`${parsed.full}-partition-`),
        )
      )
        return true;
    }
    return false;
  }

  /** Publishes a message to `topic` over the WebSocket producer API. Guarded (`<dependency>:send`). */
  async send(
    topic: string,
    payload: string | object,
    properties: Record<string, string> = {},
  ): Promise<{ messageId: string }> {
    this.#guard('send');
    const parsed = parsePulsarTopic(topic, 'pulsar.send');
    const url = this.#wsEndpoint(
      `/ws/v2/producer/${parsed.domain}/${parsed.tenant}/${parsed.namespace}/${parsed.name}`,
    );
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const context = randomUUID();

    const socket = this.#openSocket(url);
    try {
      const ack = await new Promise<RawProducerAck>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          socket.removeEventListener('open', onOpen);
          socket.removeEventListener('message', onMessage);
          socket.removeEventListener('error', onError);
          socket.removeEventListener('close', onClose);
        };
        const onOpen = () => {
          socket.send(
            JSON.stringify({
              payload: Buffer.from(text, 'utf8').toString('base64'),
              properties,
              context,
            }),
          );
        };
        const onMessage = (event: MessageEvent) => {
          let frame: RawProducerAck;
          try {
            frame = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)) as RawProducerAck;
          } catch {
            return;
          }
          if (frame.context !== undefined && frame.context !== context) return;
          cleanup();
          resolve(frame);
        };
        const onError = () => {
          cleanup();
          reject(new Error(this.#mask(`Pulsar producer WebSocket failed for "${parsed.full}"`)));
        };
        const onClose = (ev: CloseEvent) => {
          cleanup();
          reject(
            new Error(
              this.#mask(
                `Pulsar producer WebSocket closed before ack for "${parsed.full}" (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`,
              ),
            ),
          );
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Pulsar send to "${parsed.full}" timed out`));
        }, 10_000);
        socket.addEventListener('open', onOpen, { once: true });
        socket.addEventListener('message', onMessage);
        socket.addEventListener('error', onError, { once: true });
        socket.addEventListener('close', onClose, { once: true });
      });

      if (ack.result !== 'ok' || !ack.messageId) {
        throw new Error(
          this.#mask(`Pulsar send to "${parsed.full}" rejected: ${ack.errorMsg ?? ack.result ?? 'unknown error'}`),
        );
      }
      return { messageId: ack.messageId };
    } finally {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close();
      }
    }
  }

  /** Creates a non-partitioned topic via the admin REST API (409 already exists is ignored). Guarded. */
  async createTopic(topic: string): Promise<void> {
    this.#guard('create-topic');
    const parsed = parsePulsarTopic(topic, 'pulsar.createTopic');
    const res = await frameworkFetch(
      `${this.#httpUrl}/admin/v2/${parsed.domain}/${parsed.tenant}/${parsed.namespace}/${parsed.name}`,
      { method: 'PUT', headers: this.#authHeaders(), signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok && res.status !== 409) {
      const body = await res.text();
      throw new Error(this.#mask(`Pulsar createTopic "${parsed.full}": HTTP ${res.status} ${body.slice(0, 200)}`));
    }
  }

  /** Lists persistent topics in `tenant/namespace` via the admin REST API. Read-only. */
  async listTopics(tenant = 'public', namespace = 'default'): Promise<string[]> {
    const res = await frameworkFetch(
      `${this.#httpUrl}/admin/v2/persistent/${encodeURIComponent(tenant)}/${encodeURIComponent(namespace)}`,
      { method: 'GET', headers: this.#authHeaders(), signal: AbortSignal.timeout(10_000) },
    );
    const body = await res.text();
    if (!res.ok) {
      throw new Error(this.#mask(`Pulsar listTopics ${tenant}/${namespace}: HTTP ${res.status} ${body.slice(0, 200)}`));
    }
    return JSON.parse(body) as string[];
  }

  async close(): Promise<void> {
    for (const spy of [...this.#spies]) {
      await spy.stop().catch(() => undefined);
    }
  }
}
