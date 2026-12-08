/**
 * Secret and credential masking for gRPC metadata, recorded calls, and error messages.
 *
 * Metadata keys that look like credentials (`authorization`, `x-api-key`, `cookie`, tokens, secrets, passwords) and
 * values matching known credential shapes (Bearer/Basic, JWT, AWS, GitHub, Slack, PEM private keys) are always
 * replaced with `<redacted>` before reaching any error message or recorded call. Request bodies are masked the same way
 * before the simulator journals them: a field named like a secret (password, token, secret, pan, card number, cvv...)
 * is replaced whole, and credential shapes inside any string value are masked.
 */
import type { Metadata } from '@grpc/grpc-js';
import protobuf from 'protobufjs';

export const REDACTED = '<redacted>';

const SENSITIVE_KEY_EXACT = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'apikey',
  'x-auth-token',
  'x-access-token',
  'x-secret',
  'x-client-secret',
  'x-csrf-token',
  'x-xsrf-token',
]);

const SENSITIVE_KEY_PATTERN =
  /(^|[-_.])(auth|authorization|token|secret|password|passwd|api[-_]?key|cookie|credential|private[-_]?key)($|[-_.])/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
];

/** True when a gRPC metadata key name looks like it carries credentials or secrets. */
export function isSensitiveMetadataKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_KEY_EXACT.has(lower)) return true;
  // Strip `-bin` suffix before checking token boundaries.
  const base = lower.endsWith('-bin') ? lower.slice(0, -4) : lower;
  return SENSITIVE_KEY_PATTERN.test(base);
}

/** Masks known credential shapes inside an arbitrary text value or error message. */
export function maskSecretText(text: string): string {
  let out = text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

/** Masks a single metadata value according to its key name and credential shape rules. */
export function maskMetadataValue(key: string, value: string | Uint8Array | RegExp): string {
  if (isSensitiveMetadataKey(key)) return REDACTED;
  if (value instanceof RegExp) {
    const masked = maskSecretText(value.source);
    return masked === value.source ? value.toString() : REDACTED;
  }
  if (value instanceof Uint8Array) {
    return `<binary ${value.byteLength} bytes>`;
  }
  return maskSecretText(value);
}

/** Converts a `@grpc/grpc-js` `Metadata` instance into a safe, masked key -> values map (skipping HTTP/2 internals). */
export function maskGrpcMetadata(metadata: Metadata): Record<string, string[]> {
  const map = metadata.getMap();
  const out: Record<string, string[]> = {};
  for (const key of Object.keys(map).sort()) {
    const lower = key.toLowerCase();
    // Skip internal HTTP/2 / gRPC transport headers from user-visible metadata recordings.
    if (lower.startsWith(':') || lower === 'user-agent' || lower === 'content-type' || lower === 'te') continue;
    const values = metadata.get(lower);
    out[lower] = values.map((v) => maskMetadataValue(lower, v));
  }
  return out;
}

/** Masks an expectation metadata matcher object for safe inclusion in error messages. */
export function maskExpectedMetadata(
  expected: Readonly<Record<string, string | RegExp | Uint8Array>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(expected).sort()) {
    const lower = key.toLowerCase();
    out[lower] = maskMetadataValue(lower, expected[key]);
  }
  return out;
}

/** Field names (snake_case words) that carry a secret: a value under one of them is never journaled. */
const SENSITIVE_FIELD_WORDS = new Set([
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'token',
  'secret',
  'credential',
  'credentials',
  'cvv',
  'cvv2',
  'cvc',
  'cvc2',
  'pan',
  'pin',
  'otp',
  'apikey',
  'authorization',
]);
const SENSITIVE_FIELD_PAIRS =
  /(^|_)(api_key|private_key|access_key|secret_key|card_number|cardnumber|security_code)(_|$)/;

/** True when a protobuf field name (or a map key) looks like it holds a secret: `password`, `cardNumber`, `access_token`... */
export function isSensitiveFieldName(name: string): boolean {
  const snake = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toLowerCase();
  if (SENSITIVE_FIELD_PAIRS.test(snake)) return true;
  return snake.split('_').some((word) => SENSITIVE_FIELD_WORDS.has(word));
}

function maskFieldValue(field: protobuf.Field, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (field.repeated && Array.isArray(value)) return value.map((item) => maskScalarOrMessage(field, item));
  if (field.map && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveFieldName(key) ? REDACTED : maskScalarOrMessage(field, item);
    }
    return out;
  }
  return maskScalarOrMessage(field, value);
}

function maskScalarOrMessage(field: protobuf.Field, value: unknown): unknown {
  if (field.resolvedType instanceof protobuf.Type && value && typeof value === 'object') {
    return maskRequestBody(field.resolvedType, value as Record<string, unknown>);
  }
  return typeof value === 'string' ? maskSecretText(value) : value;
}

/**
 * A copy of a decoded request (or a request matcher) that is safe to journal and to print: every value of a field named
 * like a secret is `<redacted>`, and credential shapes inside the other strings are masked. Keys keep their names, so a
 * test can still see that the field was sent.
 */
export function maskRequestBody(type: protobuf.Type, message: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(message)) {
    const field = type.fields[key];
    if (!field) {
      out[key] = value;
    } else if (isSensitiveFieldName(field.name)) {
      out[key] = REDACTED;
    } else {
      out[key] = maskFieldValue(field, value);
    }
  }
  return out;
}
