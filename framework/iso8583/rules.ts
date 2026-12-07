/**
 * Pure ISO 8583 message rules, stub validation, and sensitive-field masking (docs/legacy.md, "ISO 8583").
 * Erasable TypeScript with node: builtins only so both vgate's test-side helpers and the bare Node 24 simulator
 * enforce the exact same contract rules.
 */
import { Buffer } from 'node:buffer';
import {
  FIELD_KEY_PATTERN,
  validateFieldValue,
  type FieldFormat,
  type FieldSpec,
  type Iso8583Message,
  type Iso8583Spec,
} from './spec.ts';

export interface Iso8583StubRequest {
  mti: string;
  match: Record<number, string>;
  answer?: { fields: Record<number, string> };
  delayMs?: number;
  noAnswer?: boolean;
}

export const MAX_DELAY_MS = 60_000;

const STUB_KEYS = new Set(['mti', 'match', 'answer', 'delayMs', 'noAnswer']);
const ANSWER_KEYS = new Set(['fields']);

const SAMPLE_BY_FORMAT: Record<FieldFormat, string> = {
  MMDDhhmmss: '0101000000',
  YYMMDDhhmmss: '260101000000',
  YYMMDD: '260101',
  YYMM: '2601',
  MMDD: '0101',
  hhmmss: '000000',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Whether `mti` is referenced as another message's `answer` and has no `answer` of its own. */
function isAnswerOnlyMti(spec: Iso8583Spec, mti: string): boolean {
  const def = spec.messages[mti];
  if (!def || def.answer !== undefined) return false;
  return Object.values(spec.messages).some((m) => m.answer === mti);
}

/** Allowed field numbers (required + optional) for a documented MTI. */
export function allowedFieldsFor(spec: Iso8583Spec, mti: string): Set<number> {
  const def = spec.messages[mti];
  if (!def) return new Set();
  return new Set([...def.required, ...(def.optional ?? [])]);
}

/**
 * Left-pads shorter fixed-length `n` field values with leading zeros (same rule as `encode(..., { pad: true })`).
 * Never truncates, never pads non-`n` or variable-length fields, and leaves non-digit or empty values untouched so
 * validation refuses them.
 */
export function padFixedNumericFields(spec: Iso8583Spec, fields: Record<number, string>): Record<number, string> {
  const out: Record<number, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!FIELD_KEY_PATTERN.test(key)) {
      (out as Record<string, unknown>)[key] = value;
      continue;
    }
    const num = Number(key);
    const def = spec.fields[num];
    if (
      def &&
      def.variable === undefined &&
      def.type === 'n' &&
      typeof value === 'string' &&
      value.length > 0 &&
      /^[0-9]+$/.test(value) &&
      value.length < def.length
    ) {
      out[num] = value.padStart(def.length, '0');
    } else {
      out[num] = value;
    }
  }
  return out;
}

/** Masks a single field value according to its sensitivity rule. */
export function maskFieldValue(field: FieldSpec | undefined, value: string): string {
  if (!field?.sensitive) return value;
  if (field.sensitive === 'pan') {
    if (value.length <= 10) return '*'.repeat(value.length);
    return `${value.slice(0, 6)}${'*'.repeat(value.length - 10)}${value.slice(-4)}`;
  }
  const byteLen = field.type === 'b' ? Math.floor(value.length / 2) : Buffer.byteLength(value, 'utf8');
  return `<${byteLen} bytes>`;
}

/**
 * Returns a copy of `message` with sensitive fields masked for reports and error output:
 * `sensitive: pan` keeps first 6 + last 4 digits (or all `*` when <= 10 chars);
 * `sensitive: secret` becomes `<N bytes>`.
 */
export function mask(spec: Iso8583Spec, message: Iso8583Message): Iso8583Message {
  const masked: Record<number, string> = {};
  for (const [key, value] of Object.entries(message.fields)) {
    const fieldNum = Number(key);
    masked[fieldNum] = maskFieldValue(spec.fields[fieldNum], value);
  }
  return { mti: message.mti, fields: masked };
}

/**
 * Why a request violates the specification, or `[]` when valid.
 * Checks: MTI documented (and not an answer-only MTI), required fields present, nothing outside required+optional,
 * and every field value valid for its type, length, and format (strict; never pads).
 */
export function requestViolations(spec: Iso8583Spec, message: Iso8583Message): string[] {
  const violations: string[] = [];
  const def = spec.messages[message.mti];
  if (!def) {
    return [`request MTI "${message.mti}" is not documented in the specification`];
  }
  if (isAnswerOnlyMti(spec, message.mti)) {
    return [`MTI "${message.mti}" is a response MTI, not a request MTI`];
  }

  const allowed = allowedFieldsFor(spec, message.mti);
  const present = new Set<number>();

  for (const [key, value] of Object.entries(message.fields)) {
    if (!FIELD_KEY_PATTERN.test(key)) {
      violations.push(`invalid field number "${key}"`);
      continue;
    }
    const num = Number(key);
    present.add(num);
    const field = spec.fields[num];
    if (!field) {
      violations.push(`field ${num} is not defined in the specification`);
      continue;
    }
    if (!allowed.has(num)) {
      violations.push(`field ${num} (${field.name}) is not documented for MTI ${message.mti}`);
      continue;
    }
    const err = validateFieldValue(num, field, value, { pad: false });
    if (err) violations.push(err);
  }

  for (const req of def.required) {
    if (!present.has(req)) {
      const field = spec.fields[req];
      violations.push(`missing required field ${req}${field ? ` (${field.name})` : ''} for MTI ${message.mti}`);
    }
  }

  return violations;
}

/**
 * Why an answer violates the specification for a given request, or `[]` when valid.
 * Checks: answer MTI equals request's documented `answer`, required fields present, only documented fields,
 * valid field types/lengths/formats, field 39 in `responseCodes`, and echo fields equal to the request's values
 * (and absent from the answer when absent from the request).
 */
export function answerViolations(spec: Iso8583Spec, request: Iso8583Message, answer: Iso8583Message): string[] {
  const reqDef = spec.messages[request.mti];
  if (!reqDef) {
    return [`request MTI "${request.mti}" is not documented in the specification`];
  }
  if (!reqDef.answer) {
    return [`request MTI "${request.mti}" does not document an answer MTI`];
  }
  const expectedMti = reqDef.answer;
  if (answer.mti !== expectedMti) {
    return [
      `answer MTI "${answer.mti}" does not match expected answer MTI "${expectedMti}" for request ${request.mti}`,
    ];
  }
  const ansDef = spec.messages[expectedMti];
  if (!ansDef) {
    return [`answer MTI "${expectedMti}" is not defined in the specification`];
  }

  const violations: string[] = [];
  const allowed = allowedFieldsFor(spec, expectedMti);
  const present = new Set<number>();

  for (const [key, value] of Object.entries(answer.fields)) {
    if (!FIELD_KEY_PATTERN.test(key)) {
      violations.push(`invalid field number "${key}"`);
      continue;
    }
    const num = Number(key);
    present.add(num);
    const field = spec.fields[num];
    if (!field) {
      violations.push(`field ${num} is not defined in the specification`);
      continue;
    }
    if (!allowed.has(num)) {
      violations.push(`field ${num} (${field.name}) is not documented for answer MTI ${expectedMti}`);
      continue;
    }
    const err = validateFieldValue(num, field, value, { pad: false });
    if (err) violations.push(err);
  }

  for (const req of ansDef.required) {
    if (!present.has(req)) {
      const field = spec.fields[req];
      violations.push(`missing required field ${req}${field ? ` (${field.name})` : ''} for answer MTI ${expectedMti}`);
    }
  }

  // Response code check (field 39)
  const code = answer.fields[39];
  if (code !== undefined) {
    const documented = ansDef.responseCodes ?? [];
    if (!documented.includes(code)) {
      violations.push(
        `response code "${code}" is not documented for ${expectedMti} (documented: ${documented.join(', ') || 'none'})`,
      );
    }
  }

  // Echo check: every echo field allowed by the answer must match the request (and must be absent if absent from request).
  for (const fieldNum of spec.echo) {
    if (!allowed.has(fieldNum)) continue;
    const reqValue = request.fields[fieldNum];
    const ansValue = answer.fields[fieldNum];
    const field = spec.fields[fieldNum];
    if (reqValue === undefined) {
      if (ansValue !== undefined) {
        violations.push(
          `echo field ${fieldNum}${field ? ` (${field.name})` : ''} is absent from request and must not be invented in answer`,
        );
      }
      continue;
    }
    if (ansValue !== reqValue) {
      const shownReq = maskFieldValue(field, reqValue);
      const shownAns = ansValue === undefined ? 'missing' : `"${maskFieldValue(field, ansValue)}"`;
      violations.push(
        `echo field ${fieldNum}${field ? ` (${field.name})` : ''} must equal request value "${shownReq}", got ${shownAns}`,
      );
    }
  }

  return violations;
}

/** Synthesizes a valid value for `field` so stub-time answer validation can model request-provided echo fields. */
function sampleFieldValue(field: FieldSpec): string {
  if (field.format !== undefined) return SAMPLE_BY_FORMAT[field.format];
  const len = field.variable !== undefined ? 1 : field.length;
  if (field.type === 'b') return '00'.repeat(len);
  return '0'.repeat(len);
}

/**
 * Validates a stub definition before registering it (used both client-side in Iso8583Stub and server-side in
 * POST /__admin/stubs). Pure and fail-closed.
 */
export function iso8583StubViolations(spec: Iso8583Spec, rawStub: unknown): string[] {
  if (!isRecord(rawStub)) return ['stub must be an object'];

  const violations: string[] = [];
  for (const key of Object.keys(rawStub)) {
    if (!STUB_KEYS.has(key)) violations.push(`unknown stub property "${key}"`);
  }

  if (typeof rawStub.mti !== 'string') {
    return [...violations, 'stub.mti must be a string'];
  }
  const reqDef = spec.messages[rawStub.mti];
  if (!reqDef) {
    return [...violations, `MTI "${rawStub.mti}" is not documented in the specification`];
  }
  if (!reqDef.answer) {
    return [...violations, `MTI "${rawStub.mti}" does not document an answer MTI and cannot be stubbed`];
  }
  const answerMti = reqDef.answer;
  const reqAllowed = allowedFieldsFor(spec, rawStub.mti);
  const ansAllowed = allowedFieldsFor(spec, answerMti);

  // match
  const matchFields: Record<number, string> = {};
  if (!isRecord(rawStub.match) || Object.keys(rawStub.match).length === 0) {
    violations.push(
      'match is empty: a stub must match on a value this test made unique, or it answers other tests too',
    );
  } else {
    for (const [key, value] of Object.entries(rawStub.match)) {
      if (!FIELD_KEY_PATTERN.test(key)) {
        violations.push(`match: invalid field number "${key}"`);
        continue;
      }
      const num = Number(key);
      const field = spec.fields[num];
      if (!field) {
        violations.push(`match: field ${num} is not defined in the specification`);
        continue;
      }
      if (!reqAllowed.has(num)) {
        violations.push(`match: field ${num} (${field.name}) is not documented for request MTI ${rawStub.mti}`);
        continue;
      }
      const err = validateFieldValue(num, field, value, { pad: false });
      if (err) {
        violations.push(`match: ${err}`);
      } else {
        matchFields[num] = value as string;
      }
    }
  }

  // delayMs
  if (rawStub.delayMs !== undefined) {
    if (
      typeof rawStub.delayMs !== 'number' ||
      !Number.isInteger(rawStub.delayMs) ||
      rawStub.delayMs < 0 ||
      rawStub.delayMs > MAX_DELAY_MS
    ) {
      violations.push(`delayMs must be an integer between 0 and ${MAX_DELAY_MS}`);
    }
  }

  // noAnswer
  if (rawStub.noAnswer !== undefined && typeof rawStub.noAnswer !== 'boolean') {
    violations.push('noAnswer must be a boolean');
  }

  const noAnswer = rawStub.noAnswer === true;
  if (noAnswer) {
    if (rawStub.answer !== undefined) {
      violations.push('answer must not be set when noAnswer is true');
    }
    return violations;
  }

  // answer
  if (!isRecord(rawStub.answer)) {
    violations.push('answer is required when noAnswer is not true');
    return violations;
  }
  for (const key of Object.keys(rawStub.answer)) {
    if (!ANSWER_KEYS.has(key)) violations.push(`answer: unknown property "${key}"`);
  }
  if (!isRecord(rawStub.answer.fields)) {
    violations.push('answer.fields must be an object');
    return violations;
  }

  const answerFields: Record<number, string> = {};
  const echoSet = new Set(spec.echo);
  for (const [key, value] of Object.entries(rawStub.answer.fields)) {
    if (!FIELD_KEY_PATTERN.test(key)) {
      violations.push(`answer.fields: invalid field number "${key}"`);
      continue;
    }
    const num = Number(key);
    if (typeof value !== 'string') {
      const field = spec.fields[num];
      violations.push(`answer.fields: field ${num}${field ? ` (${field.name})` : ''} must be a string`);
      continue;
    }
    // Echo fields are copied from the request by the sim and must not be given differently.
    if (echoSet.has(num) && ansAllowed.has(num)) {
      const matched = matchFields[num];
      if (matched === undefined) {
        const field = spec.fields[num];
        violations.push(
          `field ${num}${field ? ` (${field.name})` : ''} is an echo field copied from the request; omit it from answer.fields or match the same value in match`,
        );
      } else if (matched !== value) {
        const field = spec.fields[num];
        violations.push(
          `echo field ${num}${field ? ` (${field.name})` : ''} in answer.fields ("${maskFieldValue(field, value)}") differs from match ("${maskFieldValue(field, matched)}")`,
        );
      }
    }
    answerFields[num] = value;
  }

  // Build a decoded request shape (match + guaranteed request-required echo fields) and verify with answerViolations.
  const syntheticReqFields: Record<number, string> = { ...matchFields };
  const reqRequiredSet = new Set(reqDef.required);
  for (const echoField of spec.echo) {
    if (syntheticReqFields[echoField] === undefined && reqRequiredSet.has(echoField)) {
      const field = spec.fields[echoField];
      if (field) syntheticReqFields[echoField] = sampleFieldValue(field);
    }
  }

  const resolvedAnswerFields: Record<number, string> = { ...answerFields };
  for (const echoField of spec.echo) {
    if (
      resolvedAnswerFields[echoField] === undefined &&
      syntheticReqFields[echoField] !== undefined &&
      ansAllowed.has(echoField)
    ) {
      resolvedAnswerFields[echoField] = syntheticReqFields[echoField];
    }
  }

  const ansErrors = answerViolations(
    spec,
    { mti: rawStub.mti, fields: syntheticReqFields },
    { mti: answerMti, fields: resolvedAnswerFields },
  );
  violations.push(...ansErrors);

  return violations;
}

/**
 * Builds the concrete answer message for a matched stub and decoded incoming request, copying echo fields from the
 * request. Returns `{ answer, violations }` so callers refuse to send anything invalid.
 */
export function buildStubAnswer(
  spec: Iso8583Spec,
  request: Iso8583Message,
  stubAnswerFields: Record<number, string>,
): { answer: Iso8583Message | null; violations: string[] } {
  const reqDef = spec.messages[request.mti];
  if (!reqDef?.answer) {
    return { answer: null, violations: [`request MTI "${request.mti}" does not document an answer MTI`] };
  }
  const answerMti = reqDef.answer;
  const ansAllowed = allowedFieldsFor(spec, answerMti);
  const fields: Record<number, string> = { ...stubAnswerFields };
  for (const echoField of spec.echo) {
    if (request.fields[echoField] !== undefined && ansAllowed.has(echoField)) {
      fields[echoField] = request.fields[echoField];
    }
  }
  const answer: Iso8583Message = { mti: answerMti, fields };
  const violations = answerViolations(spec, request, answer);
  return { answer: violations.length === 0 ? answer : null, violations };
}
