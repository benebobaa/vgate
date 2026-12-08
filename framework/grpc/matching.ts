/**
 * Request message matching and gRPC metadata matching for `grpc-stub` expectations.
 *
 * - Message matching is schema-aware and follows field presence (`Field.hasPresence`): a field with implicit presence
 *   (proto3 scalars and enums) that is absent from the wire reads as its zero value, so `{ limit: 0 }` matches it. A field
 *   WITH presence (proto2 `optional` and `required`, proto3 `optional`, oneof members, messages) that is absent matches
 *   nothing, not even its own default (`[default = 7]`): only a call that set it can match a matcher that names it.
 * - Object matchers perform recursive partial (subset) matching on declared fields, so a test can match on its
 *   unique correlation field (`{ account_id: id }`) while the entire incoming message is still held to the `.proto`.
 * - Metadata matching checks every expected header key (lowercased) against incoming `@grpc/grpc-js` `Metadata`.
 */
import type { Metadata } from '@grpc/grpc-js';
import protobuf from 'protobufjs';

export type RequestMatcher = Record<string, unknown>;
export type MetadataMatcher = Record<string, string | RegExp | Uint8Array>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** The value of an absent field with implicit presence: the zero value of its type. */
function defaultValueForImplicitScalar(field: protobuf.Field): unknown {
  if (field.resolvedType instanceof protobuf.Enum) {
    return field.resolvedType.valuesById[0] ?? 0;
  }
  switch (field.type) {
    case 'string':
      return '';
    case 'bool':
      return false;
    case 'bytes':
      return Buffer.alloc(0);
    case 'int64':
    case 'uint64':
    case 'sint64':
    case 'fixed64':
    case 'sfixed64':
      return '0';
    default:
      return 0;
  }
}

function singleValueMatches(field: protobuf.Field, actual: unknown, expected: unknown): boolean {
  if (field.resolvedType instanceof protobuf.Enum) {
    const enumType = field.resolvedType;
    const actualNum = typeof actual === 'string' ? enumType.values[actual] : actual;
    const expectedNum = typeof expected === 'string' ? enumType.values[expected] : expected;
    return actualNum === expectedNum;
  }
  if (field.resolvedType instanceof protobuf.Type) {
    if (!isRecord(actual) || !isRecord(expected)) return false;
    return messageMatches(field.resolvedType, actual, expected);
  }
  if (field.type === 'bytes') {
    if (!(actual instanceof Uint8Array) || !(expected instanceof Uint8Array)) return false;
    return Buffer.compare(Buffer.from(actual), Buffer.from(expected)) === 0;
  }
  if (
    field.type === 'int64' ||
    field.type === 'uint64' ||
    field.type === 'sint64' ||
    field.type === 'fixed64' ||
    field.type === 'sfixed64'
  ) {
    return String(actual) === String(expected);
  }
  return actual === expected;
}

/**
 * Checks whether a decoded protobuf request message satisfies a validated normalized partial matcher object.
 */
export function messageMatches(
  type: protobuf.Type,
  actual: Record<string, unknown>,
  expectedNormalized: Record<string, unknown>,
): boolean {
  for (const [fieldName, expectedVal] of Object.entries(expectedNormalized)) {
    const field = type.fields[fieldName];
    if (!field) return false;

    const present = Object.prototype.hasOwnProperty.call(actual, fieldName) && actual[fieldName] !== undefined;

    if (field.repeated) {
      const actualArr = present && Array.isArray(actual[fieldName]) ? (actual[fieldName] as unknown[]) : [];
      if (!Array.isArray(expectedVal) || actualArr.length !== expectedVal.length) return false;
      for (let i = 0; i < expectedVal.length; i += 1) {
        if (!singleValueMatches(field, actualArr[i], expectedVal[i])) return false;
      }
      continue;
    }

    if (field.map && field instanceof protobuf.MapField) {
      const actualMap = present && isRecord(actual[fieldName]) ? actual[fieldName] : {};
      if (!isRecord(expectedVal)) return false;
      for (const [mk, mv] of Object.entries(expectedVal)) {
        if (!Object.prototype.hasOwnProperty.call(actualMap, mk)) return false;
        if (!singleValueMatches(field, actualMap[mk], mv)) return false;
      }
      continue;
    }

    if (!present) {
      // Presence: an absent field matches nothing. Implicit presence (proto3 scalar/enum): absent reads as the zero
      // value, which no .proto can change (custom defaults exist only for fields that track presence).
      if (field.hasPresence) return false;
      if (!singleValueMatches(field, defaultValueForImplicitScalar(field), expectedVal)) return false;
      continue;
    }

    if (!singleValueMatches(field, actual[fieldName], expectedVal)) return false;
  }
  return true;
}

/** Validates a `metadata` matcher object before registering an expectation. */
export function validateMetadataMatcher(matcher: unknown): string[] {
  if (!isRecord(matcher)) return ['metadata matcher must be an object of key -> string | RegExp | Uint8Array'];
  const violations: string[] = [];
  for (const [key, value] of Object.entries(matcher)) {
    const lower = key.toLowerCase();
    if (lower === '' || !/^[a-z0-9._-]+$/.test(lower)) {
      violations.push(`metadata matcher key "${key}" is not a valid gRPC metadata key`);
      continue;
    }
    if (lower.endsWith('-bin')) {
      if (!(value instanceof Uint8Array)) {
        violations.push(`binary metadata matcher key "${key}" must be a Buffer or Uint8Array`);
      }
    } else if (typeof value !== 'string' && !(value instanceof RegExp)) {
      violations.push(`metadata matcher key "${key}" must be a string or RegExp`);
    } else if (value instanceof RegExp && /[gy]/.test(value.flags)) {
      // A global or sticky RegExp keeps `lastIndex` between calls, so identical calls would alternate match / no match.
      violations.push(
        `metadata matcher key "${key}" has a RegExp with the ${value.flags.includes('g') ? 'g' : 'y'} flag: it keeps state ` +
          'between calls and would match every other call only; remove the flag',
      );
    }
  }
  return violations;
}

/** Checks whether incoming `@grpc/grpc-js` `Metadata` satisfies every entry in `expected`. */
export function metadataMatches(actual: Metadata, expected: MetadataMatcher): boolean {
  for (const [rawKey, want] of Object.entries(expected)) {
    const key = rawKey.toLowerCase();
    const values = actual.get(key);
    if (values.length === 0) return false;
    const hit = values.some((v) => {
      if (want instanceof Uint8Array) {
        return v instanceof Uint8Array && Buffer.compare(Buffer.from(v), Buffer.from(want)) === 0;
      }
      if (want instanceof RegExp) {
        return typeof v === 'string' && want.test(v);
      }
      return typeof v === 'string' && v === want;
    });
    if (!hit) return false;
  }
  return true;
}

/**
 * True when a normalized request matcher names at least one value to compare: an empty object, an empty map and a
 * nested message with nothing in it constrain nothing (they match every call that has the field).
 */
export function hasConstrainingValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (value instanceof Uint8Array) return true;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.values(value).some(hasConstrainingValue);
  return true;
}

/** Counts constraints on an expectation so more-specific matchers take precedence over broader ones. */
export function matcherSpecificity(
  requestNormalized: Record<string, unknown> | undefined,
  metadata: MetadataMatcher | undefined,
): number {
  let score = 0;
  if (requestNormalized) score += countLeafFields(requestNormalized);
  if (metadata) score += Object.keys(metadata).length;
  return score;
}

function countLeafFields(obj: Record<string, unknown>): number {
  let count = 0;
  for (const value of Object.values(obj)) {
    if (isRecord(value)) {
      count += Math.max(1, countLeafFields(value));
    } else {
      count += 1;
    }
  }
  return count;
}
