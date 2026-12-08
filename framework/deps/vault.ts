/**
 * Vault / OpenBao KV v2 helper over plain HTTP (`frameworkFetch`, no npm package).
 *
 * The token lives strictly in a JS `#private` field, is omitted from `inspect()` / `toJSON()`, and is scrubbed from
 * every thrown error message (raw and percent-encoded). Reads (`read`, `expectSecret`, `expectNone`) are unguarded;
 * writes (`write`, `delete`) go through `guardDependency`.
 */
import { inspect } from 'node:util';
import { validateSecretPath } from '../env/catalog/vault.ts';
import { frameworkFetch, type DependencyGuard } from '../http/write-guard.ts';
import { assertMatchValue, matchValueEquals, parseExactJson } from './exact-json.ts';

export { jsonNumber, JsonNumber } from './exact-json.ts';

export interface SecretsConfig {
  url: string;
  token: string;
  /** KV v2 mount name. Default `'secret'`. */
  mount?: string;
}

/**
 * Exact key-value assertions (must have at least one key) or a predicate over the KV v2 data object. A number that is
 * not a safe integer (a decimal, a big integer) is written `jsonNumber('10.5')` and compared by type and written text.
 */
export type SecretMatch = Record<string, unknown> | ((data: Record<string, unknown>) => boolean);

export interface SecretExpectOptions {
  timeoutMs?: number;
  pollMs?: number;
}

export interface SecretExpectNoneOptions {
  waitMs?: number;
  pollMs?: number;
}

const MOUNT = /^[A-Za-z0-9._-]+$/;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function compileMatch(match: SecretMatch): { predicate: (data: Record<string, unknown>) => boolean; label: string } {
  if (typeof match === 'function') return { predicate: match, label: match.name || 'predicate' };
  const entries = Object.entries(match);
  if (entries.length === 0) {
    throw new Error('secrets match object must specify at least one key: an empty match {} matches any secret');
  }
  for (const [key, expected] of entries) assertMatchValue('secrets', key, expected);
  return {
    predicate: (data) => entries.every(([key, expected]) => matchValueEquals(data[key], expected)),
    label: `keys [${entries.map(([k]) => k).join(', ')}]`,
  };
}

interface Kv2ReadEnvelope {
  errors?: unknown;
  data?: {
    data?: Record<string, unknown> | null;
    metadata?: { deletion_time?: string; destroyed?: boolean };
  };
}

export class Secrets {
  readonly #baseUrl: string;
  readonly #token: string;
  readonly #mount: string;
  readonly #guard: DependencyGuard;

  constructor(config: SecretsConfig, guard: DependencyGuard = () => undefined) {
    let parsed: URL;
    try {
      parsed = new URL(config.url);
    } catch {
      throw new Error('Secrets url must be a valid http or https URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      throw new Error(`Secrets url must be an http or https URL (got ${parsed.protocol})`);
    if (typeof config.token !== 'string' || config.token === '')
      throw new Error('Secrets token must be a non-empty string');
    const mount = config.mount ?? 'secret';
    if (!MOUNT.test(mount)) throw new Error(`Secrets mount ${JSON.stringify(mount)} must match ${MOUNT}`);
    this.#baseUrl = config.url.replace(/\/$/, '');
    this.#token = config.token;
    this.#mount = mount;
    this.#guard = guard;
  }

  [inspect.custom](): string {
    return `Secrets { url: ${JSON.stringify(this.#baseUrl)}, mount: ${JSON.stringify(this.#mount)} }`;
  }

  toJSON(): { url: string; mount: string } {
    return { url: this.#baseUrl, mount: this.#mount };
  }

  #mask(text: string): string {
    let out = text.replaceAll(this.#token, '[REDACTED]');
    const encoded = encodeURIComponent(this.#token);
    if (encoded !== this.#token) out = out.replaceAll(encoded, '[REDACTED]');
    return out;
  }

  #mountUrl(): string {
    return `${this.#baseUrl}/v1/${encodeURIComponent(this.#mount)}`;
  }

  #dataUrl(path: string): string {
    const clean = validateSecretPath(path.replace(/^\/+/, ''), 'secrets');
    const encoded = clean.split('/').map(encodeURIComponent).join('/');
    return `${this.#mountUrl()}/data/${encoded}`;
  }

  async #send(method: 'GET' | 'POST' | 'DELETE', url: string, what: string, body?: unknown): Promise<Response> {
    try {
      return await frameworkFetch(url, {
        method,
        headers: {
          'X-Vault-Token': this.#token,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // No `cause`: it could carry what the masked message hides.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(this.#mask(`Secrets ${method} ${what} failed: ${reason}`));
    }
  }

  #request(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<Response> {
    return this.#send(method, this.#dataUrl(path), path, body);
  }

  /**
   * Proves once, before the first read, that the mount exists and is KV v2. Vault answers 404 for a mistyped mount, an
   * unknown route and a KV v1 mount alike, so without this an `expectNone` would pass for ever on a wrong mount.
   */
  #mountChecked?: Promise<void>;

  #checkMount(): Promise<void> {
    this.#mountChecked ??= this.#probeMount().catch((error: unknown) => {
      this.#mountChecked = undefined;
      throw error;
    });
    return this.#mountChecked;
  }

  async #probeMount(): Promise<void> {
    const res = await this.#send(
      'GET',
      `${this.#baseUrl}/v1/sys/internal/ui/mounts/${encodeURIComponent(this.#mount)}`,
      `mount ${this.#mount}`,
    );
    const text = await res.text();
    if (!res.ok)
      throw new Error(
        this.#mask(
          `Secrets mount ${JSON.stringify(this.#mount)} could not be checked: HTTP ${res.status} ${text.slice(0, 300)}` +
            (res.status === 404 || res.status === 403
              ? ' (no such mount, or no access to it: is the mount name right?)'
              : ''),
        ),
      );
    let info: { data?: { type?: unknown; options?: { version?: unknown } | null } };
    try {
      info = JSON.parse(text) as typeof info;
    } catch {
      throw new Error(`Secrets mount ${JSON.stringify(this.#mount)}: the mount check did not answer with JSON`);
    }
    const type = info.data?.type;
    const version = info.data?.options?.version;
    if (type !== 'kv' || String(version) !== '2')
      throw new Error(
        `Secrets mount ${JSON.stringify(this.#mount)} must be a KV version 2 mount ` +
          `(found type ${JSON.stringify(type)}, version ${JSON.stringify(version ?? null)})`,
      );
  }

  /** Reads KV v2 data at `path`, returning `undefined` when absent or soft-deleted. Throws on anything unexpected. */
  async read(path: string): Promise<Record<string, unknown> | undefined> {
    this.#dataUrl(path);
    await this.#checkMount();
    const res = await this.#request('GET', path);
    const text = await res.text();
    if (!res.ok && res.status !== 404)
      throw new Error(this.#mask(`Secrets GET ${path}: HTTP ${res.status} ${text.slice(0, 300)}`));
    let envelope: Kv2ReadEnvelope;
    try {
      envelope = parseExactJson(text) as Kv2ReadEnvelope;
    } catch (error) {
      // eslint-disable-next-line preserve-caught-error -- see #send: no cause
      throw new Error(this.#mask(`Secrets GET ${path}: HTTP ${res.status}, invalid JSON: ${(error as Error).message}`));
    }
    const meta = envelope.data?.metadata;
    const deleted = Boolean(meta?.destroyed) || (meta?.deletion_time !== undefined && meta.deletion_time !== '');
    if (res.status === 404) {
      // KV v2 answers a missing secret with {"errors":[]} and a soft-deleted or destroyed version with its metadata.
      // Any other 404 (unknown route, KV v1) is not "absent".
      if ((Array.isArray(envelope.errors) && envelope.errors.length === 0) || deleted) return undefined;
      throw new Error(
        this.#mask(`Secrets GET ${path}: HTTP 404 that is not a missing KV v2 secret: ${text.slice(0, 300)}`),
      );
    }
    if (deleted) return undefined;
    const data = envelope.data?.data;
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new Error(
        `Secrets GET ${path}: the answer has no data.data object (is mount ${JSON.stringify(this.#mount)} KV v2?)`,
      );
    return { ...data };
  }

  /** Waits for a secret at `path` (optionally satisfying `match`) to appear within `timeoutMs`. */
  async expectSecret(
    path: string,
    match?: SecretMatch,
    { timeoutMs = 10_000, pollMs = 100 }: SecretExpectOptions = {},
  ): Promise<Record<string, unknown>> {
    const compiled = match === undefined ? undefined : compileMatch(match);
    validateSecretPath(path.replace(/^\/+/, ''), 'secrets');
    const deadline = Date.now() + timeoutMs;
    let sawEntry = false;
    for (;;) {
      const data = await this.read(path);
      if (data) {
        sawEntry = true;
        if (!compiled || compiled.predicate(data)) return data;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const reason = compiled
          ? sawEntry
            ? `secret at ${path} did not match ${compiled.label}`
            : `no secret at ${path} matching ${compiled.label}`
          : `no secret at ${path}`;
        throw new Error(`Secrets timeout after ${timeoutMs} ms: ${reason}`);
      }
      await sleep(Math.min(pollMs, remaining));
    }
  }

  /** Asserts that no secret exists at `path` (or none matches `match`) for `waitMs`. */
  async expectNone(
    path: string,
    matchOrOptions?: SecretMatch | SecretExpectNoneOptions,
    maybeOptions?: SecretExpectNoneOptions,
  ): Promise<void> {
    validateSecretPath(path.replace(/^\/+/, ''), 'secrets');
    let match: SecretMatch | undefined;
    let options: SecretExpectNoneOptions;
    if (
      matchOrOptions !== undefined &&
      typeof matchOrOptions === 'object' &&
      !Array.isArray(matchOrOptions) &&
      maybeOptions === undefined &&
      Object.keys(matchOrOptions).every((k) => k === 'waitMs' || k === 'pollMs')
    ) {
      options = matchOrOptions;
    } else {
      match = matchOrOptions as SecretMatch | undefined;
      options = maybeOptions ?? {};
    }
    const compiled = match === undefined ? undefined : compileMatch(match);
    const waitMs = options.waitMs ?? 1_500;
    const pollMs = options.pollMs ?? 100;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const data = await this.read(path);
      if (data && (!compiled || compiled.predicate(data))) {
        const what = compiled ? ` matching ${compiled.label}` : '';
        throw new Error(
          `Expected no secret at ${path}${what}, but keys [${Object.keys(data).join(', ')}] were present`,
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await sleep(Math.min(pollMs, remaining));
    }
  }

  /** Writes KV v2 data at `path` (guarded write: `<dependency>:write`). */
  async write(path: string, data: Record<string, unknown>): Promise<void> {
    validateSecretPath(path.replace(/^\/+/, ''), 'secrets');
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0)
      throw new Error(`Secrets write ${path}: data must be a non-empty object`);
    this.#guard('write');
    await this.#checkMount();
    const res = await this.#request('POST', path, { data });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(this.#mask(`Secrets POST ${path}: HTTP ${res.status} ${text.slice(0, 300)}`));
    }
    await res.body?.cancel();
  }

  /** Soft-deletes the latest KV v2 version at `path` (guarded write: `<dependency>:delete`). */
  async delete(path: string): Promise<void> {
    validateSecretPath(path.replace(/^\/+/, ''), 'secrets');
    this.#guard('delete');
    await this.#checkMount();
    const res = await this.#request('DELETE', path);
    if (!res.ok && res.status !== 404) {
      const text = await res.text();
      throw new Error(this.#mask(`Secrets DELETE ${path}: HTTP ${res.status} ${text.slice(0, 300)}`));
    }
    await res.body?.cancel();
  }
}
