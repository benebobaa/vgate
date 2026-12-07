/**
 * Schema loading, validation, message matching and `ibm-mq-usr` property header encoding/decoding for IBM MQ queues
 * (docs/legacy.md, "IBM MQ"). Pure helpers, separate from HTTP transport so every edge case is unit-tested directly.
 */
import { readFileSync } from 'node:fs';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsImport from 'ajv-formats';
import { bodyMatches, jsonPathValue } from './stubs.ts';
import { loadSchemaSet, parseLocalPath, parseXml, validateXsd, xmlMatches, type SchemaSet } from '../xml/xml.ts';

const addFormats = ((addFormatsImport as unknown as { default?: unknown }).default ?? addFormatsImport) as (
  ajv: Ajv2020,
) => Ajv2020;

export type MqMatch = Record<string, string | number | boolean>;
export type MqPropertyValue = string | number | boolean;

export type QueueSchema =
  | { kind: 'xml'; schemaPath: string; schemaSet: SchemaSet }
  | { kind: 'json'; schemaPath: string; validate: ValidateFunction };

type JsonObj = Record<string, unknown>;

const isObj = (value: unknown): value is JsonObj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions']);
const SAME_LOCATION = new Set(['allOf', 'then', 'else']);
const CONDITIONS = new Set(['if', 'not']);
const DEF_KEYS = ['$defs', 'definitions'] as const;
const OPEN_PREFIX = '__vgate_open_';

/** Strips `$anchor` and `$id` from open definition copies so Ajv never sees duplicate anchors/ids. */
function stripResourceIdentifiers(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(stripResourceIdentifiers);
    return;
  }
  if (!isObj(node)) return;
  delete node.$anchor;
  delete node.$id;
  Object.values(node).forEach(stripResourceIdentifiers);
}

/**
 * Closes object schemas that declare `properties`, `patternProperties`, `dependentSchemas` or an `allOf` that
 * declares properties without setting `additionalProperties` or `unevaluatedProperties`, so undocumented fields never
 * pass silently. Handles both `$defs` and `definitions` in the same document, mirroring `objectCloser` in
 * framework/http/openapi.ts.
 */
export function closeJsonSchema(raw: JsonObj): JsonObj {
  const root = structuredClone(raw);
  const pristineByKey = new Map<(typeof DEF_KEYS)[number], JsonObj>();
  const defsByKey = new Map<(typeof DEF_KEYS)[number], JsonObj>();
  for (const key of DEF_KEYS) {
    if (isObj(root[key])) {
      defsByKey.set(key, root[key]);
      pristineByKey.set(key, structuredClone(root[key]));
    }
  }

  const refTarget = (ref: unknown): unknown => {
    if (typeof ref !== 'string') return undefined;
    for (const [key, pristine] of pristineByKey) {
      const prefix = `#/${key}/`;
      if (ref.startsWith(prefix)) return pristine[ref.slice(prefix.length)];
    }
    return undefined;
  };

  const declares = (node: unknown, seen: Set<unknown>): boolean => {
    if (!isObj(node) || seen.has(node)) return false;
    seen.add(node);
    if (isObj(node.properties) || isObj(node.patternProperties)) return true;
    if (isObj(node.dependentSchemas) && Object.values(node.dependentSchemas).some((sub) => declares(sub, seen))) {
      return true;
    }
    if (declares(refTarget(node.$ref), seen)) return true;
    return Array.isArray(node.allOf) && node.allOf.some((member) => declares(member, seen));
  };

  const toOpenRef = (ref: string): string => {
    for (const [key, pristine] of pristineByKey) {
      const prefix = `#/${key}/`;
      if (!ref.startsWith(prefix)) continue;
      const name = ref.slice(prefix.length);
      if (name.startsWith(OPEN_PREFIX) || !(name in pristine)) return ref;
      return `${prefix}${OPEN_PREFIX}${name}`;
    }
    return ref;
  };

  const asWritten = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(asWritten);
    if (!isObj(node)) return;
    if (typeof node.$ref === 'string') node.$ref = toOpenRef(node.$ref);
    Object.values(node).forEach(asWritten);
  };

  const walk = (node: unknown, open: boolean): void => {
    if (Array.isArray(node)) return node.forEach((item) => walk(item, false));
    if (!isObj(node)) return;
    const allOf = Array.isArray(node.allOf) ? node.allOf : [];
    const hasOwnProps = isObj(node.properties) || isObj(node.patternProperties);
    const hasDependentProps =
      isObj(node.dependentSchemas) && Object.values(node.dependentSchemas).some((sub) => declares(sub, new Set()));
    const shared = allOf.length > 0 || hasOwnProps || hasDependentProps;
    if (
      !open &&
      (hasOwnProps || hasDependentProps || (allOf.length > 0 && declares(node, new Set()))) &&
      node.additionalProperties === undefined &&
      node.unevaluatedProperties === undefined
    ) {
      node.unevaluatedProperties = false;
    }
    if ((open || shared) && typeof node.$ref === 'string') {
      node.$ref = toOpenRef(node.$ref);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'allOf' && Array.isArray(value)) value.forEach((member) => walk(member, true));
      else if (SAME_LOCATION.has(key)) walk(value, true);
      else if (CONDITIONS.has(key)) asWritten(value);
      else if (key === 'dependentSchemas' && isObj(value)) Object.values(value).forEach((schema) => walk(schema, true));
      else if (SCHEMA_MAPS.has(key) && isObj(value)) Object.values(value).forEach((schema) => walk(schema, false));
      else walk(value, false);
    }
  };

  for (const [key, defs] of defsByKey) {
    const pristine = pristineByKey.get(key)!;
    const openCopies: Record<string, unknown> = {};
    for (const [name, schema] of Object.entries(pristine)) {
      const copy = structuredClone(schema);
      stripResourceIdentifiers(copy);
      walk(copy, true);
      openCopies[`${OPEN_PREFIX}${name}`] = copy;
    }
    for (const [name, schema] of Object.entries(defs)) {
      walk(schema, false);
      defs[name] = schema;
    }
    Object.assign(defs, openCopies);
  }
  // Walk the root schema itself without re-walking $defs/definitions (already closed/opened above).
  const rootWithoutDefs = { ...root };
  for (const key of defsByKey.keys()) delete rootWithoutDefs[key];
  walk(rootWithoutDefs, false);
  for (const [key, defs] of defsByKey) rootWithoutDefs[key] = defs;
  return rootWithoutDefs;
}

function formatAjvError(error: ErrorObject): string {
  const where = error.instancePath || '/';
  const extra =
    'unevaluatedProperty' in error.params
      ? ` "${String(error.params.unevaluatedProperty)}"`
      : 'additionalProperty' in error.params
        ? ` "${String(error.params.additionalProperty)}"`
        : 'allowedValues' in error.params
          ? ` ${JSON.stringify(error.params.allowedValues)}`
          : '';
  return `${where} ${error.message ?? 'is invalid'}${extra}`;
}

/** Loads and compiles a queue's schema (.xsd or .json). Fails eagerly on missing, invalid or unsupported schemas. */
export function loadQueueSchema(queue: string, schemaPath: string): QueueSchema {
  if (/\.xsd$/i.test(schemaPath)) {
    return { kind: 'xml', schemaPath, schemaSet: loadSchemaSet(schemaPath) };
  }
  if (/\.json$/i.test(schemaPath)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(schemaPath, 'utf8')) as unknown;
    } catch (error) {
      throw new Error(`Queue ${queue}: could not read JSON Schema ${schemaPath}: ${(error as Error).message}`, {
        cause: error,
      });
    }
    if (!isObj(raw)) {
      throw new Error(`Queue ${queue}: JSON Schema ${schemaPath} must be a JSON object`);
    }
    const closed = closeJsonSchema(raw);
    const ajv = new Ajv2020({ strict: true, strictSchema: true, strictTypes: 'log', allErrors: true });
    addFormats(ajv);
    // Allow OpenAPI's singular `example` alongside draft 2020-12's built-in annotations (`examples`, `description`,
    // `title`, `$comment`, `deprecated`, `readOnly`, `writeOnly`, `default`), while rejecting misspelt keywords.
    ajv.addVocabulary(['example']);
    let validate: ValidateFunction;
    try {
      validate = ajv.compile(closed);
    } catch (error) {
      throw new Error(`Queue ${queue}: invalid JSON Schema ${schemaPath}: ${(error as Error).message}`, {
        cause: error,
      });
    }
    return { kind: 'json', schemaPath, validate };
  }
  throw new Error(`Queue ${queue}: schema "${schemaPath}" must be an .xsd (XML) or .json (JSON Schema) file`);
}

/**
 * Eagerly compiles an XSD schema via libxml2 (called during `IbmMq.connect()`) so a broken or non-schema `.xsd` fails
 * connection instead of passing silently on queues that only run `expectNone`.
 */
export async function verifyQueueSchemaCompiles(queue: string, schema: QueueSchema): Promise<void> {
  if (schema.kind !== 'xml') return;
  let probeErrors: string[];
  try {
    probeErrors = await validateXsd('<_vgate_schema_probe/>', schema.schemaSet);
  } catch (error) {
    throw new Error(`Queue ${queue}: XSD schema ${schema.schemaPath} failed to compile: ${(error as Error).message}`, {
      cause: error,
    });
  }
  const compileErrors = probeErrors.filter((line) => /failed to compile|Schemas parser error/i.test(line));
  if (compileErrors.length > 0) {
    throw new Error(
      `Queue ${queue}: XSD schema ${schema.schemaPath} failed to compile:\n  ${compileErrors.join('\n  ')}`,
    );
  }
}

export type ValidationResult = { ok: true; parsed: unknown } | { ok: false; violations: string[] };

/** Validates `body` against `schema` and returns the parsed payload (DOM Document for XML, JSON value for JSON). */
export async function validateQueueMessage(schema: QueueSchema, body: string): Promise<ValidationResult> {
  if (schema.kind === 'xml') {
    const violations = await validateXsd(body, schema.schemaSet);
    if (violations.length > 0) return { ok: false, violations };
    return { ok: true, parsed: parseXml(body) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch (error) {
    return { ok: false, violations: [`message is not valid JSON: ${(error as Error).message}`] };
  }
  if (schema.validate(parsed)) return { ok: true, parsed };
  const violations = (schema.validate.errors ?? []).map(formatAjvError);
  return { ok: false, violations: violations.length > 0 ? violations : ['invalid against the schema'] };
}

/** Validates that `match` is non-empty and uses paths supported by `schema`'s format before any queue polling starts. */
export function assertValidMatch(schema: QueueSchema, match: MqMatch): void {
  const keys = Object.keys(match);
  if (keys.length === 0) {
    throw new Error(
      'match is empty: specify a unique field value so parallel tests never consume each other’s messages',
    );
  }
  if (schema.kind === 'xml') {
    for (const path of keys) parseLocalPath(path);
  } else {
    for (const path of keys) jsonPathValue({}, path);
  }
}

/** True when `body` parses as `schema`'s format and satisfies every entry of `match`. Unparseable bodies never match. */
export function tryMatchMessage(schema: QueueSchema, body: string, match: MqMatch): boolean {
  if (schema.kind === 'xml') {
    try {
      return xmlMatches(parseXml(body), match);
    } catch {
      return false;
    }
  }
  try {
    return bodyMatches(JSON.parse(body) as unknown, match);
  } catch {
    return false;
  }
}

const PROP_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;

/**
 * Encodes user properties into IBM MQ REST API v3's `ibm-mq-usr` header format:
 * comma-separated `name;value;type` triples with string values double-quoted.
 * Refuses characters IBM MQ's header parser rejects or mangles (`,`, `;`, `"`, CR/LF).
 */
export function encodeMqProperties(properties?: Record<string, MqPropertyValue>): string | undefined {
  if (!properties) return undefined;
  const entries = Object.entries(properties);
  if (entries.length === 0) return undefined;
  const parts: string[] = [];
  for (const [name, value] of entries) {
    if (!PROP_NAME.test(name)) {
      throw new Error(
        `Invalid MQ property name "${name}": use letters, digits, "_", "." or "-" starting with a letter or "_"`,
      );
    }
    if (typeof value === 'string') {
      if (/[,;"\r\n\0]/.test(value)) {
        throw new Error(
          `Invalid MQ string property "${name}": value cannot contain ",", ";", '"', or control newlines`,
        );
      }
      parts.push(`${name};"${value}";string`);
    } else if (typeof value === 'boolean') {
      parts.push(`${name};${value ? 'true' : 'false'};boolean`);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error(`Invalid MQ numeric property "${name}": must be finite`);
      if (Number.isInteger(value)) {
        const type = value >= INT32_MIN && value <= INT32_MAX ? 'integer' : 'long';
        parts.push(`${name};${value};${type}`);
      } else {
        parts.push(`${name};${value};double`);
      }
    } else {
      throw new Error(`Invalid MQ property "${name}": expected string, number or boolean`);
    }
  }
  return parts.join(',');
}

const NUMERIC_TYPES = new Set(['byte', 'short', 'integer', 'long', 'float', 'double']);

/** Splits `text` on unquoted occurrences of `sep`, honouring double-quoted strings and `\"` escapes. */
function splitUnquoted(text: string, sep: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes && ch === '\\' && i + 1 < text.length) {
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === sep) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** Decodes IBM MQ REST API v3's `ibm-mq-usr` response header into a typed record, honouring quoted values. */
export function decodeMqProperties(header: string | null): Record<string, MqPropertyValue> {
  if (!header || header.trim() === '') return {};
  const out: Record<string, MqPropertyValue> = {};
  for (const rawEntry of splitUnquoted(header, ',')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const fields = splitUnquoted(entry, ';');
    if (fields.length < 3) continue;
    const name = fields[0].trim();
    if (!name) continue;
    const type = fields[fields.length - 1].trim().toLowerCase();
    const rawValue = fields.slice(1, -1).join(';');
    if (type === 'string') {
      const trimmed = rawValue.trim();
      out[name] =
        trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
          ? trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1')
          : rawValue;
    } else if (type === 'boolean') {
      out[name] = rawValue.trim().toLowerCase() === 'true';
    } else if (NUMERIC_TYPES.has(type)) {
      const parsed = Number(rawValue.trim());
      out[name] = Number.isNaN(parsed) ? rawValue : parsed;
    } else {
      out[name] = rawValue;
    }
  }
  return out;
}
