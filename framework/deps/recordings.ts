/**
 * Recorded provider exchanges (`vgate.recording/1`): redaction, secret scanning, and replay loading.
 *
 * Recordings are example data captured from a provider sandbox by `vgate record` and replayed by
 * `stub({ ..., recording: '<name>' })` on HTTP, SOAP and ISO 8583 stubs. A recording is never a contract:
 * - Before writing, auth/sandbox headers are dropped, ISO 8583 `sensitive` fields are masked, `redact:` paths/fields
 *   are replaced, the redacted recording is re-validated against the contract, and a secret scan refuses any leaked
 *   sandbox secret or credential shape.
 * - On replay, the loaded answer goes through the exact same contract validation as a hand-written stub, so a stale
 *   recording fails the test that uses it instead of lying.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { formatDecimal } from '../batch/decimal.ts';
import { byteLength, decode, encode } from '../batch/encoding.ts';
import { FileRefused, parseFile, renderFile, type Format } from '../batch/file.ts';
import {
  FIELD_KEY_PATTERN,
  type FieldFormat,
  type FieldSpec,
  type Iso8583Message,
  type Iso8583Spec,
} from '../iso8583/spec.ts';
import { parseLocalPath, parseXml, selectLocal, serializeXml } from '../xml/xml.ts';

export const RECORDING_SCHEMA = 'vgate.recording/1' as const;
export const RECORDING_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const REDACTED = '<redacted>';

export type RecordingKind = 'http-stub' | 'soap-stub' | 'iso8583-stub' | 'sftp';

export interface RecordingBase {
  schema: typeof RECORDING_SCHEMA;
  dependency: string;
  kind: RecordingKind;
  name: string;
  recordedAt: string;
  /** Project-relative POSIX path of the provider contract file. */
  contract: string;
}

export interface HttpRecording extends RecordingBase {
  kind: 'http-stub';
  request: {
    operation: string;
    path: string;
    query?: Record<string, string>;
    body?: unknown;
  };
  answer: {
    status: number;
    headers: Record<string, string>;
    body?: unknown;
  };
}

export interface SoapRecording extends RecordingBase {
  kind: 'soap-stub';
  request: {
    operation: string;
    body: string;
    headers?: string[];
  };
  answer: {
    kind: 'response' | 'fault';
    name?: string;
    code?: string;
    reason?: string;
    headers?: string[];
    body: string;
  };
}

export interface Iso8583Recording extends RecordingBase {
  kind: 'iso8583-stub';
  request: {
    mti: string;
    fields: Record<string, string>;
  };
  answer: {
    mti: string;
    fields: Record<string, string>;
  };
}

export interface SftpRecording extends RecordingBase {
  kind: 'sftp';
  request: {
    folder: string;
    file: string;
  };
  answer: {
    encoding: 'ascii' | 'utf-8' | 'latin1';
    content?: string;
    base64?: string;
  };
}

export type Recording = HttpRecording | SoapRecording | Iso8583Recording | SftpRecording;

export type RecordingOf<K extends RecordingKind> = Extract<Recording, { kind: K }>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const ALWAYS_DROPPED_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'proxy-authorization']);

/**
 * Drops Authorization, Cookie, Set-Cookie, Proxy-Authorization and any header named in `sandboxHeaders`
 * (case-insensitive).
 */
export function dropSensitiveHeaders(
  headers: Readonly<Record<string, string>>,
  sandboxHeaders: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const drop = new Set(ALWAYS_DROPPED_HEADERS);
  for (const name of Object.keys(sandboxHeaders)) drop.add(name.toLowerCase());
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!drop.has(key.toLowerCase())) out[key] = value;
  }
  return out;
}

/** Keeps only `content-type` (lowercased) after dropping sensitive and sandbox headers. */
export function recordingHttpHeaders(
  headers: Readonly<Record<string, string>>,
  sandboxHeaders: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const filtered = dropSensitiveHeaders(headers, sandboxHeaders);
  for (const [key, value] of Object.entries(filtered)) {
    if (key.toLowerCase() === 'content-type' && value !== '') return { 'content-type': value };
  }
  return {};
}

const REDACT_JSON_PATH = /^\$(?:\.[A-Za-z_][A-Za-z0-9_-]*|\[\d+\]|\[\*\])+$/;

type JsonStep = { kind: 'prop'; name: string } | { kind: 'index'; index: number } | { kind: 'wildcard' };

function parseRedactJsonPath(expression: string): JsonStep[] {
  if (!REDACT_JSON_PATH.test(expression)) {
    throw new Error(`Invalid redact JSONPath "${expression}": use simple paths like $.token or $.items[*].secret`);
  }
  const steps: JsonStep[] = [];
  for (const [, field, idx, star] of expression.slice(1).matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)|\[(\d+)\]|\[(\*)\]/g)) {
    if (field !== undefined) steps.push({ kind: 'prop', name: field });
    else if (idx !== undefined) steps.push({ kind: 'index', index: Number(idx) });
    else if (star !== undefined) steps.push({ kind: 'wildcard' });
  }
  return steps;
}

function applyJsonSteps(node: unknown, steps: readonly JsonStep[], offset: number): void {
  if (offset >= steps.length || node === null || typeof node !== 'object') return;
  const step = steps[offset];
  const isLeaf = offset === steps.length - 1;
  if (step.kind === 'prop') {
    if (!isRecord(node) || !(step.name in node)) return;
    if (isLeaf) node[step.name] = REDACTED;
    else applyJsonSteps(node[step.name], steps, offset + 1);
    return;
  }
  if (!Array.isArray(node)) return;
  if (step.kind === 'index') {
    if (step.index < 0 || step.index >= node.length) return;
    if (isLeaf) node[step.index] = REDACTED;
    else applyJsonSteps(node[step.index], steps, offset + 1);
    return;
  }
  for (let i = 0; i < node.length; i++) {
    if (isLeaf) node[i] = REDACTED;
    else applyJsonSteps(node[i], steps, offset + 1);
  }
}

/** Returns a deep copy of `value` with every value selected by `paths` replaced by `"<redacted>"`. */
export function redactJson(value: unknown, paths: readonly string[]): unknown {
  const parsed = paths.map(parseRedactJsonPath);
  if (parsed.length === 0 || value === null || typeof value !== 'object') return value;
  const clone = structuredClone(value);
  for (const steps of parsed) applyJsonSteps(clone, steps, 0);
  return clone;
}

/** Replaces the text of every element selected by local-name `paths` with `"<redacted>"`. */
export function redactXml(xml: string, paths: readonly string[], preserveDeclaration = false): string {
  for (const path of paths) parseLocalPath(path);
  if (paths.length === 0) return xml;
  const decl = preserveDeclaration ? (/^<\?xml\s[^?]*\?>\s*/.exec(xml)?.[0] ?? '') : '';
  const doc = parseXml(xml, 'XML recording');
  for (const path of paths) {
    for (const element of selectLocal(doc, path)) {
      element.textContent = REDACTED;
    }
  }
  return `${decl}${serializeXml(doc.documentElement!)}`;
}

const REDACTED_FORMAT_VALUE: Record<FieldFormat, string> = {
  MMDDhhmmss: '0101000000',
  YYMMDDhhmmss: '260101000000',
  YYMMDD: '260101',
  YYMM: '2601',
  MMDD: '0101',
  hhmmss: '000000',
};

/**
 * Replaces an ISO 8583 `sensitive: pan` value with a format-valid, Luhn-invalid value keeping the first 6 and last 4
 * digits with zeros between (flipping the last zero before the final 4 to `1` if the all-zero middle happens to be
 * Luhn-valid). Short values (<= 10 chars) become all zeros.
 */
function redactIsoPanForRecording(value: string): string {
  if (value.length <= 10) return '0'.repeat(value.length);
  const first6 = value.slice(0, 6);
  const last4 = value.slice(-4);
  const midLen = value.length - 10;
  const candidate = `${first6}${'0'.repeat(midLen)}${last4}`;
  if (!isLuhnValid(candidate)) return candidate;
  // Flip the last zero before the final 4 digits (`0` -> `1`), guaranteed to shift Luhn sum by +1 or +2 mod 10.
  return `${first6}${'0'.repeat(midLen - 1)}1${last4}`;
}

function redactIsoFieldByType(def: FieldSpec, current: string): string {
  if (def.format !== undefined) return REDACTED_FORMAT_VALUE[def.format];
  if (def.type === 'n' || def.type === 'b' || def.type === 'z') return '0'.repeat(current.length);
  return 'X'.repeat(current.length);
}

/**
 * Redacts ISO 8583 `sensitive` fields and any fields in `redactFields` into format-valid values so the recording
 * still validates against the specification and passes the secret scan:
 * - `sensitive: pan`: keeps first 6 and last 4 digits with zeros between (adjusted to be Luhn-invalid).
 * - `sensitive: secret` (and any other sensitive kind) or `redactFields`: same-length value of its field type
 *   (`0` for `n`/`b`/`z`, `X` for `an`/`ans`, or a valid date/time sentinel for formatted `n` fields).
 */
export function redactIso8583(
  spec: Iso8583Spec,
  message: Iso8583Message,
  redactFields: readonly (number | string)[],
): Iso8583Message {
  const redactSet = new Set<number>();
  for (const raw of redactFields) {
    const key = String(raw);
    if (!FIELD_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid ISO 8583 redact field "${key}": must be a field number from 2 to 128`);
    }
    const num = Number(key);
    if (!spec.fields[num]) {
      throw new Error(`ISO 8583 redact field ${num} is not defined in the specification`);
    }
    redactSet.add(num);
  }

  const fields: Record<number, string> = {};
  for (const [key, value] of Object.entries(message.fields)) {
    const num = Number(key);
    const def = spec.fields[num];
    if (def?.sensitive === 'pan') {
      fields[num] = redactIsoPanForRecording(value);
    } else if (def?.sensitive !== undefined) {
      fields[num] = redactIsoFieldByType(def, value);
    } else if (def && redactSet.has(num)) {
      fields[num] = redactIsoFieldByType(def, value);
    } else {
      fields[num] = value;
    }
  }
  return { mti: message.mti, fields };
}

/**
 * Redacts named columns (CSV), field names (fixed-width: `<field>` or `<record>.<field>`), or local-name paths (XML)
 * in a batch file and re-renders it in the format's encoding. Throws with the field name if redaction breaks the
 * format.
 */
export async function redactBatchFile(
  format: Format,
  bytes: Buffer,
  redactTargets: readonly string[],
): Promise<{ bytes: Buffer; content: string }> {
  if (redactTargets.length === 0) {
    const decoded = decode(bytes, format.encoding);
    if ('error' in decoded) throw new Error(`File cannot be decoded as ${format.encoding}: ${decoded.error}`);
    return { bytes, content: decoded.text };
  }

  if (format.format === 'xml') {
    const decoded = decode(bytes, format.encoding);
    if ('error' in decoded) throw new Error(`XML file cannot be decoded as ${format.encoding}: ${decoded.error}`);
    const redacted = redactXml(decoded.text, redactTargets, true);
    const encoded = encode(redacted, format.encoding);
    if ('error' in encoded)
      throw new Error(`Redacted XML file cannot be encoded as ${format.encoding}: ${encoded.error}`);
    return { bytes: encoded.bytes, content: redacted };
  }

  const parsed = await parseFile(format, bytes);
  if (parsed.errors.length > 0) {
    throw new Error(`Cannot redact a file that already breaks its format: ${parsed.errors[0].reason}`);
  }

  if (format.format === 'csv') {
    const colByName = new Map(format.columns.map((c) => [c.name, c]));
    for (const target of redactTargets) {
      if (!colByName.has(target)) {
        throw new Error(
          `CSV redact column "${target}" is not declared in the format (columns: ${[...colByName.keys()].join(', ')})`,
        );
      }
    }
    const targetSet = new Set(redactTargets);
    const updated = parsed.records.map((rec) => {
      const fields: Record<string, string> = { ...rec.fields };
      for (const colName of targetSet) {
        const col = colByName.get(colName)!;
        if (fields[colName] === '' && !col.required) continue;
        fields[colName] = col.type === 'number' ? formatDecimal(0n, col.scale) : REDACTED;
      }
      return { fields };
    });
    let rendered: Buffer;
    try {
      rendered = renderFile(format, updated);
    } catch (error) {
      if (error instanceof FileRefused) {
        throw new Error(
          `Redaction broke CSV format (columns: ${redactTargets.join(', ')}): ${error.errors.map((e) => e.reason).join('; ')}`,
          { cause: error },
        );
      }
      throw error;
    }
    const decoded = decode(rendered, format.encoding);
    if ('error' in decoded) throw new Error(decoded.error);
    return { bytes: rendered, content: decoded.text };
  }

  // Fixed-width
  const recordByType = new Map(format.records.map((r) => [r.type, r]));
  const allKnownTargets = new Set<string>();
  for (const rec of format.records) {
    for (const field of rec.fields) {
      allKnownTargets.add(field.name);
      allKnownTargets.add(`${rec.type}.${field.name}`);
    }
  }
  for (const target of redactTargets) {
    if (!allKnownTargets.has(target)) {
      throw new Error(`Fixed-width redact field "${target}" is not declared in the format`);
    }
  }
  const targetSet = new Set(redactTargets);
  const updated = parsed.records.map((rec) => {
    const spec = recordByType.get(rec.type)!;
    const fields: Record<string, string> = { ...rec.fields };
    for (const field of spec.fields) {
      if (!targetSet.has(field.name) && !targetSet.has(`${rec.type}.${field.name}`)) continue;
      const current = fields[field.name] ?? '';
      if (current === '' && !field.required && field.value === undefined) continue;
      if (field.type === 'number') {
        fields[field.name] = formatDecimal(0n, field.scale);
      } else if (field.type === 'date') {
        fields[field.name] = REDACTED;
      } else {
        const canUseTag =
          byteLength(REDACTED, format.encoding) <= field.length &&
          !(
            field.pad !== ' ' &&
            (field.align === 'right' ? REDACTED.startsWith(field.pad) : REDACTED.endsWith(field.pad))
          );
        if (canUseTag) {
          fields[field.name] = REDACTED;
        } else {
          const fillChar = field.pad === 'X' ? 'A' : 'X';
          const len = Math.min(Math.max(current.length, 1), field.length);
          fields[field.name] = fillChar.repeat(len);
        }
      }
    }
    return { type: rec.type, fields };
  });

  let rendered: Buffer;
  try {
    rendered = renderFile(format, updated);
  } catch (error) {
    if (error instanceof FileRefused) {
      throw new Error(
        `Redaction broke fixed-width format (fields: ${redactTargets.join(', ')}): ${error.errors.map((e) => e.reason).join('; ')}`,
        { cause: error },
      );
    }
    throw error;
  }
  const decoded = decode(rendered, format.encoding);
  if ('error' in decoded) throw new Error(decoded.error);
  return { bytes: rendered, content: decoded.text };
}

/** True when `digits` is a 13–19 digit non-zero string satisfying the Luhn checksum. */
export function isLuhnValid(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits) || /^0+$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

const CREDENTIAL_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp; maskPattern: RegExp }> = [
  {
    label: 'an AWS access key',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    maskPattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    label: 'a GitHub personal access token',
    pattern: /\b(?:ghp_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/,
    maskPattern: /\b(?:ghp_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  },
  {
    label: 'a Slack token',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
    maskPattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    label: 'a PEM private key block',
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
    maskPattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
  },
  {
    label: 'a JWT',
    pattern: /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?\b/,
    maskPattern: /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?\b/g,
  },
];

/**
 * Candidate 13-19 digit PAN runs: contiguous digits, or space/hyphen-grouped card formats (4-4-4-4, 4-6-5, 4-6-4,
 * 4-4-4-4-3, 6-10, etc.) with a consistent separator and not adjacent to `*` (already masked).
 */
const PAN_CANDIDATE_PATTERNS: readonly RegExp[] = [
  /(?<![0-9*])\d{13,19}(?![0-9*])/g,
  /(?<![0-9*])\d{4,6}(?: \d{4,6}){1,3} \d{1,6}(?![0-9*])/g,
  /(?<![0-9*])\d{4,6}(?:-\d{4,6}){1,3}-\d{1,6}(?![0-9*])/g,
  /(?<![0-9*])\d{6}[ -]\d{7,13}(?![0-9*])/g,
];

function maskPanDigits(digits: string): string {
  return `${digits.slice(0, 6)}${'*'.repeat(digits.length - 10)}${digits.slice(-4)}`;
}

/**
 * Masks every credential shape (`<redacted>`) and every unmasked 13-19 digit Luhn-valid PAN (contiguous, spaced, or
 * hyphenated -> `first6 + *** + last4`) in arbitrary output text (stdout, drift.json, record reports).
 */
export function maskSensitiveText(text: string): string {
  let out = text;
  for (const { maskPattern } of CREDENTIAL_PATTERNS) {
    out = out.replace(maskPattern, REDACTED);
  }
  for (const pattern of PAN_CANDIDATE_PATTERNS) {
    out = out.replace(pattern, (match) => {
      const digits = match.replace(/[ -]/g, '');
      return isLuhnValid(digits) ? maskPanDigits(digits) : match;
    });
  }
  return out;
}

const XML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Decodes XML named entities (&amp; &lt; &gt; &quot; &apos;) and decimal/hex numeric character references. */
function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-fA-F]+));/g, (full, named, dec, hex) => {
    if (named) return XML_NAMED_ENTITIES[named as string] ?? full;
    const code = dec ? Number.parseInt(dec as string, 10) : Number.parseInt(hex as string, 16);
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return full;
    try {
      return String.fromCodePoint(code);
    } catch {
      return full;
    }
  });
}

function escapeXmlAll(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeXmlTextOnly(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Every encoded/escaped representation a sandbox secret may take inside JSON, XML, URLs, or base64 blobs. */
function secretRepresentations(secret: string): string[] {
  const forms = new Set<string>([secret]);
  const jsonEscaped = JSON.stringify(secret).slice(1, -1);
  if (jsonEscaped) forms.add(jsonEscaped);
  forms.add(escapeXmlTextOnly(secret));
  forms.add(escapeXmlAll(secret));
  forms.add(JSON.stringify(escapeXmlTextOnly(secret)).slice(1, -1));
  forms.add(JSON.stringify(escapeXmlAll(secret)).slice(1, -1));
  const pct = encodeURIComponent(secret);
  if (pct) forms.add(pct);
  if (secret.length >= 4) {
    const b64 = Buffer.from(secret, 'utf8').toString('base64');
    forms.add(b64);
    const unpadded = b64.replace(/=+$/, '');
    if (unpadded.length >= 4) forms.add(unpadded);
  }
  return [...forms];
}

function safeDecodeUri(text: string): string {
  if (!text.includes('%')) return text;
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(/%[0-9a-fA-F]{2}/g, (m) => {
      try {
        return decodeURIComponent(m);
      } catch {
        return m;
      }
    });
  }
}

function hasLuhnPan(text: string): boolean {
  for (const pattern of PAN_CANDIDATE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const digits = match[0].replace(/[ -]/g, '');
      if (isLuhnValid(digits)) return true;
    }
  }
  return false;
}

function scanStringForSecrets(
  text: string,
  secretForms: readonly string[],
  rawSecrets: readonly string[],
  hits: Set<string>,
): void {
  const xmlDecoded = text.includes('&') ? decodeXmlEntities(text) : text;
  const uriDecoded = text.includes('%') ? safeDecodeUri(text) : text;
  const variants = [text, ...(xmlDecoded !== text ? [xmlDecoded] : []), ...(uriDecoded !== text ? [uriDecoded] : [])];

  for (const variant of variants) {
    for (const form of secretForms) {
      if (form !== '' && variant.includes(form)) {
        hits.add('contains a sandbox secret value (${VAR})');
        break;
      }
    }
    if (!hits.has('contains a sandbox secret value (${VAR})')) {
      for (const secret of rawSecrets) {
        if (secret !== '' && variant.includes(secret)) {
          hits.add('contains a sandbox secret value (${VAR})');
          break;
        }
      }
    }
    for (const { label, pattern } of CREDENTIAL_PATTERNS) {
      if (pattern.test(variant)) hits.add(`matches ${label}`);
    }
    if (!hits.has('contains an unmasked 13-19 digit Luhn-valid PAN') && hasLuhnPan(variant)) {
      hits.add('contains an unmasked 13-19 digit Luhn-valid PAN');
    }
  }
}

/**
 * Scans a serialized recording string for leaked sandbox secrets (raw, JSON-escaped, XML-escaped including numeric
 * character references, percent-encoded, and base64) or known credential shapes (AWS, GitHub, Slack, PEM private
 * keys, JWTs, unmasked 13–19 digit Luhn-valid PANs). Returns reasons to refuse writing, never echoing secret values.
 */
export function scanRecordingSecrets(serialized: string, sandboxSecrets: readonly string[] = []): string[] {
  const hits = new Set<string>();
  const rawSecrets = sandboxSecrets.filter((s) => s !== '');
  const secretForms = rawSecrets.flatMap(secretRepresentations);
  scanStringForSecrets(serialized, secretForms, rawSecrets, hits);
  return [...hits];
}

/**
 * Scans every string value in a recording object BEFORE serialization (including XML bodies and file contents) AND
 * the serialized JSON string itself, catching raw, JSON-escaped, XML-escaped, percent-encoded and base64 secrets plus
 * all credential shapes and unmasked Luhn-valid PANs.
 */
export function scanRecordingObject(
  recording: unknown,
  serialized: string,
  sandboxSecrets: readonly string[] = [],
): string[] {
  const hits = new Set<string>();
  const rawSecrets = sandboxSecrets.filter((s) => s !== '');
  const secretForms = rawSecrets.flatMap(secretRepresentations);

  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      scanStringForSecrets(node, secretForms, rawSecrets, hits);
    } else if (Array.isArray(node)) {
      for (const item of node) walk(item);
    } else if (isRecord(node)) {
      for (const value of Object.values(node)) walk(value);
    }
  };
  walk(recording);
  scanStringForSecrets(serialized, secretForms, rawSecrets, hits);
  return [...hits];
}

/** Absolute path of recording `name` inside `recordingsDir`. Refuses invalid names (including path traversal). */
export function recordingPath(recordingsDir: string, name: string): string {
  if (!RECORDING_NAME.test(name)) {
    throw new Error(
      `Invalid recording name "${name}": must match ${RECORDING_NAME.source} (lowercase letters, digits, hyphens)`,
    );
  }
  return resolve(recordingsDir, `${name}.json`);
}

function validateStringRecord(value: unknown, where: string): Record<string, string> {
  if (!isRecord(value)) throw new Error(`${where} must be an object of string values`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') throw new Error(`${where}.${k} must be a string`);
    out[k] = v;
  }
  return out;
}

/**
 * Loads and validates a recorded exchange from `<recordingsDir>/<name>.json`. Refuses missing files (naming the
 * expected path), malformed JSON, wrong schema, mismatched dependency/kind/name, or malformed answer structure.
 */
export function loadRecording<K extends RecordingKind>(
  recordingsDir: string | undefined,
  expectedDependency: string,
  expectedKind: K,
  name: string,
): RecordingOf<K> {
  if (!recordingsDir) {
    throw new Error(
      `Cannot load recording "${name}" for ${expectedDependency}: dependency has no recordings directory configured`,
    );
  }
  const file = recordingPath(recordingsDir, name);
  if (!existsSync(file)) {
    throw new Error(
      `Recording "${name}" for ${expectedDependency} not found at ${file}; capture it with \`vgate record\``,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(`Recording ${file} is not valid JSON: ${(error as Error).message}`, { cause: error });
  }
  if (!isRecord(raw)) throw new Error(`Recording ${file} must be a JSON object`);
  if (raw.schema !== RECORDING_SCHEMA) {
    throw new Error(
      `Recording ${file} has unsupported schema ${JSON.stringify(raw.schema)} (expected ${RECORDING_SCHEMA})`,
    );
  }
  if (raw.dependency !== expectedDependency) {
    throw new Error(`Recording ${file} is for dependency "${String(raw.dependency)}", not "${expectedDependency}"`);
  }
  if (raw.kind !== expectedKind) {
    throw new Error(`Recording ${file} is of kind "${String(raw.kind)}", not "${expectedKind}"`);
  }
  if (raw.name !== name) {
    throw new Error(`Recording ${file} has name "${String(raw.name)}", expected "${name}"`);
  }
  if (!isRecord(raw.request) || !isRecord(raw.answer)) {
    throw new Error(`Recording ${file} must contain request and answer objects`);
  }

  switch (expectedKind) {
    case 'http-stub': {
      if (typeof raw.request.operation !== 'string' || typeof raw.request.path !== 'string') {
        throw new Error(`Recording ${file}: http-stub request must have operation and path strings`);
      }
      const status = raw.answer.status;
      if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
        throw new Error(`Recording ${file}: http-stub answer.status must be an HTTP status integer`);
      }
      if (raw.answer.headers !== undefined) {
        validateStringRecord(raw.answer.headers, `Recording ${file}: answer.headers`);
      }
      break;
    }
    case 'soap-stub': {
      if (typeof raw.request.operation !== 'string' || typeof raw.request.body !== 'string') {
        throw new Error(`Recording ${file}: soap-stub request must have operation and body strings`);
      }
      if (raw.answer.kind !== 'response' && raw.answer.kind !== 'fault') {
        throw new Error(`Recording ${file}: soap-stub answer.kind must be "response" or "fault"`);
      }
      if (typeof raw.answer.body !== 'string' || raw.answer.body.trim() === '') {
        throw new Error(`Recording ${file}: soap-stub answer.body must be a non-empty XML string`);
      }
      if (raw.answer.kind === 'fault' && (typeof raw.answer.name !== 'string' || raw.answer.name.trim() === '')) {
        throw new Error(`Recording ${file}: soap-stub fault answer must have a non-empty name`);
      }
      if (raw.answer.headers !== undefined) {
        if (!Array.isArray(raw.answer.headers) || !raw.answer.headers.every((h) => typeof h === 'string')) {
          throw new Error(`Recording ${file}: soap-stub answer.headers must be an array of XML strings`);
        }
      }
      break;
    }
    case 'iso8583-stub': {
      if (typeof raw.request.mti !== 'string' || typeof raw.answer.mti !== 'string') {
        throw new Error(`Recording ${file}: iso8583-stub request and answer must have mti strings`);
      }
      validateStringRecord(raw.request.fields, `Recording ${file}: request.fields`);
      validateStringRecord(raw.answer.fields, `Recording ${file}: answer.fields`);
      break;
    }
    case 'sftp': {
      if (typeof raw.request.folder !== 'string' || typeof raw.request.file !== 'string') {
        throw new Error(`Recording ${file}: sftp request must have folder and file strings`);
      }
      if (raw.answer.content === undefined && raw.answer.base64 === undefined) {
        throw new Error(`Recording ${file}: sftp answer must have content or base64`);
      }
      break;
    }
  }

  return raw as unknown as RecordingOf<K>;
}
