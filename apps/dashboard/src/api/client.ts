/**
 * The one place the dashboard talks to the server: same-origin `/api/v1`, cookies (`credentials: 'same-origin'`),
 * JSON, the session's CSRF token on every state-changing request, and typed errors from the contract's `Error`.
 */
import type { ApiErrorBody } from './types.ts';

export const API_BASE = '/api/v1';

/** A failed request: the HTTP status plus the server's stable error code and sentence. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: string[];
  /** Why a promotion was refused (409 `PromotionRefusal`): one sentence per unmet condition. */
  readonly reasons: string[];
  /** From a Retry-After header, when the server sent one. */
  retryAfterMs?: number;
  constructor(status: number, body: (Partial<ApiErrorBody> & { reasons?: string[] }) | null) {
    super(body?.message ?? `The server answered ${status}.`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.error ?? (status === 0 ? 'network' : 'unknown');
    this.details = body?.details ?? [];
    this.reasons = Array.isArray(body?.reasons) ? body.reasons.filter((r) => typeof r === 'string') : [];
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

let csrfToken: string | null = null;

/** Set from `GET /auth/me` (and the login/setup answers, which return the same `Me`). */
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

type Query = Record<string, string | number | boolean | undefined | null>;

export function withQuery(path: string, query?: Query): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `${path}?${text}` : path;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: Query;
  json?: unknown;
  body?: BodyInit;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** One API call. Resolves to the parsed JSON body (undefined for 204), rejects with an ApiError. */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { Accept: 'application/json', ...options.headers };
  let body = options.body;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.json);
  }
  if (method !== 'GET' && csrfToken) headers['X-Vgate-CSRF'] = csrfToken;
  let response: Response;
  try {
    response = await fetch(withQuery(API_BASE + path, options.query), {
      method,
      headers,
      body,
      credentials: 'same-origin',
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, { error: 'network', message: 'The server could not be reached.' });
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // not JSON (a proxy's error page): the status alone describes the failure
    }
  }
  if (!response.ok)
    throw new ApiError(response.status, parsed as (Partial<ApiErrorBody> & { reasons?: string[] }) | null);
  return parsed as T;
}

/** A file of a run, as the `<img>`/`<video>`/download URL the server serves it at. */
export function fileUrl(runId: string, sha256: string, download = false): string {
  return `${API_BASE}/runs/${encodeURIComponent(runId)}/files/${sha256}${download ? '?download=true' : ''}`;
}

/**
 * Uploads one blob of a pending bundle with progress (fetch has no upload progress, so this one uses XHR). The same
 * CSRF rule applies: a manual bundle's blobs are authorised by the uploader's session.
 */
export function putBlob(
  bundleId: string,
  sha256: string,
  data: Blob,
  onProgress: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${API_BASE}/bundles/${encodeURIComponent(bundleId)}/blobs/${sha256}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (csrfToken) xhr.setRequestHeader('X-Vgate-CSRF', csrfToken);
    xhr.upload.onprogress = (event) => onProgress(event.loaded, event.lengthComputable ? event.total : data.size);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(data.size, data.size);
        resolve();
        return;
      }
      let parsed: Partial<ApiErrorBody> | null = null;
      try {
        parsed = JSON.parse(xhr.responseText) as Partial<ApiErrorBody>;
      } catch {
        // not JSON: the status alone describes the failure
      }
      const error = new ApiError(xhr.status, parsed);
      error.retryAfterMs = retryAfter(xhr.getResponseHeader('Retry-After'));
      reject(error);
    };
    xhr.onerror = () => reject(new ApiError(0, { error: 'network', message: 'The upload was interrupted.' }));
    xhr.onabort = () => reject(new DOMException('aborted', 'AbortError'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(data);
  });
}

/** Retry-After as milliseconds: seconds or an HTTP date; undefined when absent or unreadable. */
export function retryAfter(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Answers worth trying again, as the CLI does: a timeout, rate limiting, a busy server, or no answer at all. */
export function isRetryable(error: unknown): boolean {
  return error instanceof ApiError && [0, 408, 429, 503].includes(error.status);
}

/** Back-off before attempt `n` (1-based retry): 1 s, 2 s, 4 s, 8 s, capped at 15 s, or the server's Retry-After. */
export function backoffMs(attempt: number, error?: unknown): number {
  const hinted = error instanceof ApiError ? error.retryAfterMs : undefined;
  if (hinted !== undefined) return Math.min(hinted, 60_000);
  return Math.min(1000 * 2 ** (attempt - 1), 15_000);
}

export const BLOB_ATTEMPTS = 5;

/**
 * putBlob, tried again on 408/429/503 and network failures with back-off (BLOB_ATTEMPTS in all). `onRetry` hears
 * each wait. Any other answer, or the last failure, is thrown as it came.
 */
export async function putBlobWithRetry(
  bundleId: string,
  sha256: string,
  data: Blob,
  onProgress: (loaded: number, total: number) => void,
  onRetry: (attempt: number, waitMs: number, error: ApiError) => void,
  options: { attempts?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const attempts = options.attempts ?? BLOB_ATTEMPTS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      await putBlob(bundleId, sha256, data, onProgress);
      return;
    } catch (error) {
      if (!isRetryable(error) || attempt >= attempts) throw error;
      const wait = backoffMs(attempt, error);
      onProgress(0, data.size);
      onRetry(attempt, wait, error as ApiError);
      await sleep(wait);
    }
  }
}
