/** The API's one error shape (`Error` in openapi.yaml) and the status each stable code maps to. */

export type ErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'unprocessable'
  | 'too_large'
  | 'rate_limited'
  | 'unavailable'
  | 'internal'
  | 'range_not_satisfiable'
  | 'request_timeout';

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  unprocessable: 422,
  too_large: 413,
  rate_limited: 429,
  unavailable: 503,
  internal: 500,
  range_not_satisfiable: 416,
  request_timeout: 408,
};

export class HttpError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: string[],
  ) {
    super(message);
    this.status = STATUS[code];
  }
  body(): { error: ErrorCode; message: string; details?: string[] } {
    return { error: this.code, message: this.message, ...(this.details?.length ? { details: this.details } : {}) };
  }
}

export const badRequest = (message: string, details?: string[]) => new HttpError('bad_request', message, details);
export const unauthorized = (message = 'Sign in first.') => new HttpError('unauthorized', message);
export const forbidden = (message = 'You do not have permission to do that.') => new HttpError('forbidden', message);
export const notFound = (message = 'Not found.') => new HttpError('not_found', message);
export const conflict = (message: string, details?: string[]) => new HttpError('conflict', message, details);
export const unprocessable = (message: string, details?: string[]) => new HttpError('unprocessable', message, details);
export const tooLarge = (message: string) => new HttpError('too_large', message);
