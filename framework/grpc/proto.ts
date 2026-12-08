/**
 * Protobuf contract loader, strict import sandbox, wire-level unknown-field validator, and strict reply validator
 * for `grpc-stub`.
 *
 * Guarantees (docs/legacy.md, docs/grpc.md):
 * - Imports are resolved ONLY inside the service's `deps/` directory (never from the network, never absolute paths,
 *   never `..` or symlink escapes); built-in `google/protobuf/*.proto` well-known types are loaded from `protobufjs`.
 * - Every outgoing reply message is strictly validated against the method's output type BEFORE registration (unknown
 *   fields refused, wrong types refused, enum values must exist, proto2 required & proto3 optional semantics respected,
 *   non-synthetic oneof exclusivity enforced).
 * - Every incoming request wire buffer is inspected recursively against the method's input type BEFORE decoding
 *   (unknown field numbers, invalid wire types, unknown enum values, invalid UTF-8, truncated bytes, and missing
 *   proto2 required fields are refused). 32-bit varints are range-checked, not truncated (int32 inside its range,
 *   uint32 and sint32 below 2^32), and a bool is 0 or 1.
 * - Limits: proto2 groups (DELIMITED message encoding, wire types 3 and 4) are not supported; a field sent that way is
 *   refused as a wrong wire type.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import protobuf from 'protobufjs';

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const UINT32_MAX = 4294967295;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const UINT64_MAX = (1n << 64n) - 1n;
const FLOAT32_MAX = 3.4028234663852886e38;

/** Built-in Google well-known `.proto` paths bundled as pure JS inside `protobufjs.common` (no filesystem lookup). */
export const WELL_KNOWN_PROTOS: ReadonlySet<string> = new Set(
  Object.keys(protobuf.common).filter((k) => k.endsWith('.proto')),
);

/** True when `importPath` names a bundled `google/protobuf/*.proto` well-known type. */
export function isWellKnownProto(importPath: string): boolean {
  return WELL_KNOWN_PROTOS.has(importPath);
}

/** Pure parse of a `.proto` file's imports (respecting comments and strings via `protobufjs.parse`). */
export function parseProtoSource(source: string): {
  packageName: string | undefined;
  imports: string[];
  weakImports: string[];
} {
  const parsed = protobuf.parse(source, new protobuf.Root(), { keepCase: true, alternateCommentMode: true });
  return {
    packageName: parsed.package,
    imports: parsed.imports ?? [],
    weakImports: parsed.weakImports ?? [],
  };
}

export type GrpcStreamingKind = 'unary' | 'server-streaming' | 'client-streaming' | 'bidi-streaming';

export interface ProtoMethod {
  /** Canonical method name without leading slash, e.g. `acme.ledger.v1.Ledger/Debit`. */
  fullName: string;
  /** Wire HTTP/2 `:path`, e.g. `/acme.ledger.v1.Ledger/Debit`. */
  grpcPath: string;
  /** Fully-qualified service name without leading dot, e.g. `acme.ledger.v1.Ledger`. */
  serviceName: string;
  /** RPC method name, e.g. `Debit`. */
  methodName: string;
  requestStream: boolean;
  responseStream: boolean;
  streamingKind: GrpcStreamingKind;
  requestType: protobuf.Type;
  responseType: protobuf.Type;
}

export interface LoadProtoOptions {
  /** Allowed root directory for the entry `.proto` and every local `import`. Defaults to `dirname(filePath)`. */
  rootDir?: string;
  /** Optional proto service name (e.g. `acme.ledger.v1.Ledger`) to restrict which service is exposed. */
  service?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function isInsideDir(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function isSameOrInsideDir(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Proto3 standard lowerCamelCase JSON name derived from a proto field name (e.g. `customer_id` -> `customerId`). */
export function protoJsonCamelCase(name: string): string {
  return name.replace(/_([a-z0-9])/gi, (_, ch: string) => ch.toUpperCase());
}

/** Proto snake_case derived from camelCase (e.g. `nullValue` -> `null_value`), for bundled well-known types. */
function protoSnakeCase(name: string): string {
  return name.replace(/([A-Z])/g, '_$1').toLowerCase();
}

/** Every accepted JS key name for a protobuf field (exact proto name + proto3 JSON camelCase / snake_case alias). */
export function fieldAliases(field: protobuf.Field): string[] {
  const aliases = new Set<string>([field.name]);
  const camel = protoJsonCamelCase(field.name);
  if (camel !== field.name) aliases.add(camel);
  const protoName = (field as unknown as { protoName?: string }).protoName;
  if (typeof protoName === 'string' && protoName !== '') aliases.add(protoName);
  const snake = protoSnakeCase(field.name);
  if (snake !== field.name) aliases.add(snake);
  return [...aliases];
}

/**
 * Builds a lookup map of every accepted key -> `protobuf.Field` on `type`. A field's exact name always wins over another
 * field's alias: with `foo_bar = 1` and `fooBar = 2`, the key `fooBar` is field 2, not the camelCase alias of field 1.
 */
export function buildFieldLookup(type: protobuf.Type): Map<string, protobuf.Field> {
  const map = new Map<string, protobuf.Field>();
  for (const field of type.fieldsArray) map.set(field.name, field);
  for (const field of type.fieldsArray) {
    for (const alias of fieldAliases(field)) {
      if (!map.has(alias)) map.set(alias, field);
    }
  }
  return map;
}

/** True when `field` is declared with proto3 explicit `optional` (represented as a synthetic oneof in protobufjs). */
export function isProto3Optional(field: protobuf.Field): boolean {
  return field.options?.proto3_optional === true;
}

/** True when a protobufjs `OneOf` is a synthetic oneof generated for a proto3 `optional` field. */
export function isSyntheticOneOf(type: protobuf.Type, oneof: protobuf.OneOf): boolean {
  return oneof.oneof.length === 1 && isProto3Optional(type.fields[oneof.oneof[0]]);
}

/** Canonicalizes a method reference (`'/pkg.Svc/Method'` or `'pkg.Svc/Method'`) to `'pkg.Svc/Method'`. */
export function normalizeMethodName(method: string): string {
  return method.trim().replace(/^\/+/, '');
}

function collectServices(ns: protobuf.NamespaceBase, out: Map<string, protobuf.Service>): void {
  for (const nested of ns.nestedArray) {
    if (nested instanceof protobuf.Service) {
      out.set(nested.fullName.replace(/^\./, ''), nested);
    } else if (nested instanceof protobuf.Namespace) {
      collectServices(nested, out);
    }
  }
}

/** A loaded `.proto` provider contract with sandboxed imports and resolved services/methods. */
export class ProtoContract {
  readonly filePath: string;
  readonly rootDir: string;
  readonly loadedFiles: readonly string[];
  readonly root: protobuf.Root;
  readonly services: ReadonlyMap<string, protobuf.Service>;
  readonly methods: ReadonlyMap<string, ProtoMethod>;

  private constructor(
    filePath: string,
    rootDir: string,
    loadedFiles: string[],
    root: protobuf.Root,
    services: Map<string, protobuf.Service>,
    methods: Map<string, ProtoMethod>,
  ) {
    this.filePath = filePath;
    this.rootDir = rootDir;
    this.loadedFiles = loadedFiles;
    this.root = root;
    this.services = services;
    this.methods = methods;
  }

  /**
   * Loads a `.proto` file and every local file it imports, refusing URLs, absolute paths, missing files, and any
   * path or symlink escaping `rootDir` (defaults to `dirname(filePath)`). Bundled `google/protobuf/*.proto`
   * well-known types are loaded from `protobufjs.common` without touching the network or outside directories.
   */
  static load(filePath: string, options: LoadProtoOptions = {}): ProtoContract {
    const absFile = resolve(filePath);
    const absRoot = resolve(options.rootDir ?? dirname(absFile));

    if (!existsSync(absRoot)) {
      throw new Error(`Proto deps directory does not exist: ${absRoot}`);
    }
    if (!existsSync(absFile)) {
      throw new Error(`Proto contract file does not exist: ${absFile}`);
    }
    const realRoot = realpathSync(absRoot);
    const realEntry = realpathSync(absFile);
    if (!isInsideDir(absRoot, absFile) || !isSameOrInsideDir(realRoot, realEntry)) {
      throw new Error(`Proto contract ${absFile} escapes allowed directory ${absRoot}`);
    }

    const root = new protobuf.Root();
    const visitedLocal = new Set<string>();
    const loadedWellKnown = new Set<string>();
    const loadedFiles: string[] = [];

    const loadFile = (currentFile: string): void => {
      const realCurrent = realpathSync(currentFile);
      if (!isSameOrInsideDir(realRoot, realCurrent)) {
        throw new Error(`Proto file ${currentFile} resolves via symlink outside allowed directory ${absRoot}`);
      }
      if (visitedLocal.has(realCurrent)) return;
      visitedLocal.add(realCurrent);
      loadedFiles.push(currentFile);

      const source = readFileSync(currentFile, 'utf8');
      let parsed: protobuf.IParserResult;
      try {
        parsed = protobuf.parse(source, root, { keepCase: true, alternateCommentMode: true });
      } catch (error) {
        throw new Error(`Failed to parse proto ${currentFile}: ${(error as Error).message}`, { cause: error });
      }

      const allImports = [...(parsed.imports ?? []), ...(parsed.weakImports ?? [])];
      for (const rawImport of allImports) {
        const target = rawImport.trim();
        if (target === '') {
          throw new Error(`Empty import path in proto ${currentFile}`);
        }
        if (URL_SCHEME.test(target)) {
          throw new Error(`Proto import "${target}" in ${currentFile} is a URL; vendor the .proto locally`);
        }
        if (isAbsolute(target) || target.startsWith('/') || target.startsWith('\\')) {
          throw new Error(`Proto import "${target}" in ${currentFile} must be a relative path inside ${absRoot}`);
        }

        // Check if a vendored local copy exists first; otherwise allow built-in google/protobuf/*.proto well-knowns.
        const relCurrent = resolve(dirname(currentFile), target);
        const relRoot = resolve(absRoot, target);
        const currentInBounds = isInsideDir(absRoot, relCurrent);
        const rootInBounds = isInsideDir(absRoot, relRoot);

        if (isWellKnownProto(target)) {
          const localCopy =
            currentInBounds && existsSync(relCurrent)
              ? relCurrent
              : rootInBounds && existsSync(relRoot)
                ? relRoot
                : undefined;
          if (localCopy) {
            loadFile(localCopy);
            continue;
          }
          if (!loadedWellKnown.has(target)) {
            loadedWellKnown.add(target);
            const commonDef = protobuf.common.get(target);
            if (commonDef?.nested) root.addJSON(commonDef.nested);
          }
          continue;
        }

        if (!currentInBounds && !rootInBounds) {
          throw new Error(`Proto import "${target}" in ${currentFile} escapes allowed directory ${absRoot}`);
        }

        const chosen =
          currentInBounds && existsSync(relCurrent)
            ? relCurrent
            : rootInBounds && existsSync(relRoot)
              ? relRoot
              : undefined;

        if (!chosen) {
          // If the relative path from the importing file escaped rootDir, report the escape rather than "not found".
          if (!currentInBounds) {
            throw new Error(`Proto import "${target}" in ${currentFile} escapes allowed directory ${absRoot}`);
          }
          throw new Error(`Proto import "${target}" in ${currentFile} was not found inside ${absRoot}`);
        }

        loadFile(chosen);
      }
    };

    loadFile(absFile);

    try {
      root.resolveAll();
    } catch (error) {
      throw new Error(`Failed to resolve protobuf types in ${absFile}: ${(error as Error).message}`, { cause: error });
    }

    const allServices = new Map<string, protobuf.Service>();
    collectServices(root, allServices);

    if (allServices.size === 0) {
      throw new Error(`Proto contract ${absFile} declares no gRPC service`);
    }

    const services = new Map<string, protobuf.Service>();
    if (options.service !== undefined) {
      const normalized = options.service.replace(/^\./, '');
      const found = allServices.get(normalized);
      if (!found) {
        throw new Error(
          `Service "${options.service}" not found in ${absFile} (declared: ${[...allServices.keys()].join(', ')})`,
        );
      }
      services.set(normalized, found);
    } else {
      for (const [k, v] of allServices) services.set(k, v);
    }

    const methods = new Map<string, ProtoMethod>();
    for (const [serviceName, svc] of services) {
      for (const method of svc.methodsArray) {
        method.resolve();
        const requestStream = Boolean(method.requestStream);
        const responseStream = Boolean(method.responseStream);
        const streamingKind: GrpcStreamingKind = requestStream
          ? responseStream
            ? 'bidi-streaming'
            : 'client-streaming'
          : responseStream
            ? 'server-streaming'
            : 'unary';
        const fullName = `${serviceName}/${method.name}`;
        methods.set(fullName, {
          fullName,
          grpcPath: `/${fullName}`,
          serviceName,
          methodName: method.name,
          requestStream,
          responseStream,
          streamingKind,
          requestType: method.resolvedRequestType!,
          responseType: method.resolvedResponseType!,
        });
      }
    }

    if (methods.size === 0) {
      throw new Error(`Proto contract ${absFile} declares no RPC methods`);
    }

    return new ProtoContract(absFile, absRoot, loadedFiles, root, services, methods);
  }

  /** Looks up a method by `'pkg.Service/Method'` or `'/pkg.Service/Method'`. */
  method(name: string): ProtoMethod | undefined {
    return this.methods.get(normalizeMethodName(name));
  }
}

function parseInt64Value(value: unknown, signed: boolean): { ok: true; normalized: string } | { ok: false } {
  const min = signed ? INT64_MIN : 0n;
  const max = signed ? INT64_MAX : UINT64_MAX;
  if (typeof value === 'bigint') {
    if (value < min || value > max) return { ok: false };
    return { ok: true, normalized: value.toString() };
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || !Number.isSafeInteger(value)) return { ok: false };
    const big = BigInt(value);
    if (big < min || big > max) return { ok: false };
    return { ok: true, normalized: big.toString() };
  }
  if (typeof value === 'string') {
    const pattern = signed ? /^-?\d+$/ : /^\d+$/;
    if (!pattern.test(value)) return { ok: false };
    const big = BigInt(value);
    if (big < min || big > max) return { ok: false };
    return { ok: true, normalized: big.toString() };
  }
  return { ok: false };
}

function validateEnumValue(
  enumType: protobuf.Enum,
  value: unknown,
  path: string,
): { violations: string[]; normalized?: number } {
  const enumName = enumType.fullName.replace(/^\./, '');
  const allowed = Object.keys(enumType.values).join(', ');
  if (typeof value === 'string') {
    if (Object.prototype.hasOwnProperty.call(enumType.values, value)) {
      return { violations: [], normalized: enumType.values[value] };
    }
    return {
      violations: [`${path}: unknown enum value ${JSON.stringify(value)} for ${enumName} (allowed: ${allowed})`],
    };
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value) && Object.prototype.hasOwnProperty.call(enumType.valuesById, value)) {
      return { violations: [], normalized: value };
    }
    return {
      violations: [`${path}: unknown enum number ${String(value)} for ${enumName} (allowed: ${allowed})`],
    };
  }
  return {
    violations: [`${path}: expected enum ${enumName} (string name or valid integer), got ${typeof value}`],
  };
}

function validateScalarValue(
  typeName: string,
  value: unknown,
  path: string,
): { violations: string[]; normalized?: unknown } {
  switch (typeName) {
    case 'string':
      if (typeof value !== 'string') return { violations: [`${path}: expected string, got ${typeof value}`] };
      return { violations: [], normalized: value };
    case 'bool':
      if (typeof value !== 'boolean') return { violations: [`${path}: expected bool, got ${typeof value}`] };
      return { violations: [], normalized: value };
    case 'bytes':
      if (!(value instanceof Uint8Array)) {
        return { violations: [`${path}: expected Buffer or Uint8Array for bytes, got ${typeof value}`] };
      }
      return { violations: [], normalized: Buffer.from(value) };
    case 'int32':
    case 'sint32':
    case 'sfixed32':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < INT32_MIN || value > INT32_MAX) {
        return {
          violations: [`${path}: expected ${typeName} (${INT32_MIN}..${INT32_MAX}), got ${JSON.stringify(value)}`],
        };
      }
      return { violations: [], normalized: value };
    case 'uint32':
    case 'fixed32':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
        return { violations: [`${path}: expected ${typeName} (0..${UINT32_MAX}), got ${JSON.stringify(value)}`] };
      }
      return { violations: [], normalized: value };
    case 'int64':
    case 'sint64':
    case 'sfixed64': {
      const parsed = parseInt64Value(value, true);
      if (!parsed.ok) {
        return {
          violations: [`${path}: expected ${typeName} (safe integer, bigint, or decimal string), got ${String(value)}`],
        };
      }
      return { violations: [], normalized: parsed.normalized };
    }
    case 'uint64':
    case 'fixed64': {
      const parsed = parseInt64Value(value, false);
      if (!parsed.ok) {
        return {
          violations: [
            `${path}: expected ${typeName} (non-negative safe integer, bigint, or decimal string), got ${String(value)}`,
          ],
        };
      }
      return { violations: [], normalized: parsed.normalized };
    }
    case 'float':
      if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > FLOAT32_MAX) {
        return { violations: [`${path}: expected finite float, got ${String(value)}`] };
      }
      return { violations: [], normalized: value };
    case 'double':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { violations: [`${path}: expected finite double, got ${String(value)}`] };
      }
      return { violations: [], normalized: value };
    default:
      return { violations: [`${path}: unsupported protobuf scalar type "${typeName}"`] };
  }
}

function validateMapKey(keyType: string, key: string, path: string): string | undefined {
  switch (keyType) {
    case 'string':
      return undefined;
    case 'bool':
      return key === 'true' || key === 'false' ? undefined : `${path}: map key "${key}" must be "true" or "false"`;
    case 'int32':
    case 'sint32':
    case 'sfixed32': {
      if (!/^-?\d+$/.test(key)) return `${path}: map key "${key}" must be a ${keyType}`;
      const n = Number(key);
      return Number.isInteger(n) && n >= INT32_MIN && n <= INT32_MAX
        ? undefined
        : `${path}: map key "${key}" out of ${keyType} range`;
    }
    case 'uint32':
    case 'fixed32': {
      if (!/^\d+$/.test(key)) return `${path}: map key "${key}" must be a ${keyType}`;
      const n = Number(key);
      return Number.isInteger(n) && n >= 0 && n <= UINT32_MAX
        ? undefined
        : `${path}: map key "${key}" out of ${keyType} range`;
    }
    case 'int64':
    case 'sint64':
    case 'sfixed64':
      return parseInt64Value(key, true).ok ? undefined : `${path}: map key "${key}" out of ${keyType} range`;
    case 'uint64':
    case 'fixed64':
      return parseInt64Value(key, false).ok ? undefined : `${path}: map key "${key}" out of ${keyType} range`;
    default:
      return `${path}: unsupported map key type "${keyType}"`;
  }
}

function validateSingleFieldValue(
  field: protobuf.Field,
  value: unknown,
  path: string,
  partial: boolean,
): { violations: string[]; normalized?: unknown } {
  if (field.resolvedType instanceof protobuf.Enum) {
    return validateEnumValue(field.resolvedType, value, path);
  }
  if (field.resolvedType instanceof protobuf.Type) {
    return validateMessageInternal(field.resolvedType, value, path, partial);
  }
  return validateScalarValue(field.type, value, path);
}

function validateMessageInternal(
  type: protobuf.Type,
  value: unknown,
  path: string,
  partial: boolean,
): { violations: string[]; normalized?: Record<string, unknown> } {
  const typeName = type.fullName.replace(/^\./, '');
  if (!isRecord(value)) {
    return {
      violations: [
        `${path || typeName}: expected object for message ${typeName}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`,
      ],
    };
  }

  const violations: string[] = [];
  const normalized: Record<string, unknown> = {};
  const lookup = buildFieldLookup(type);
  const seenFields = new Map<string, string>();

  for (const [key, rawVal] of Object.entries(value)) {
    const field = lookup.get(key);
    const fieldPath = path ? `${path}.${key}` : key;
    if (!field) {
      const allowed = type.fieldsArray.map((f) => f.name).join(', ') || 'none';
      violations.push(`${fieldPath}: unknown field "${key}" on message ${typeName} (declared: ${allowed})`);
      continue;
    }

    const prevKey = seenFields.get(field.name);
    if (prevKey !== undefined) {
      violations.push(`${fieldPath}: duplicate field "${field.name}" (already set via "${prevKey}")`);
      continue;
    }
    seenFields.set(field.name, key);

    if (rawVal === undefined) {
      continue;
    }
    if (rawVal === null) {
      violations.push(
        `${fieldPath}: null is not valid for field "${field.name}" (${field.type}); omit the field instead`,
      );
      continue;
    }

    if (field.map && field instanceof protobuf.MapField) {
      if (!isRecord(rawVal)) {
        violations.push(`${fieldPath}: expected object for map<${field.keyType}, ${field.type}>, got ${typeof rawVal}`);
        continue;
      }
      const normMap: Record<string, unknown> = {};
      for (const [mk, mv] of Object.entries(rawVal)) {
        const keyErr = validateMapKey(field.keyType, mk, `${fieldPath}[${JSON.stringify(mk)}]`);
        if (keyErr) {
          violations.push(keyErr);
          continue;
        }
        const valRes = validateSingleFieldValue(field, mv, `${fieldPath}[${JSON.stringify(mk)}]`, partial);
        violations.push(...valRes.violations);
        if (valRes.violations.length === 0) normMap[mk] = valRes.normalized;
      }
      normalized[field.name] = normMap;
      continue;
    }

    if (field.repeated) {
      if (!Array.isArray(rawVal)) {
        violations.push(`${fieldPath}: expected array for repeated field "${field.name}", got ${typeof rawVal}`);
        continue;
      }
      const normArr: unknown[] = [];
      for (let i = 0; i < rawVal.length; i += 1) {
        const elRes = validateSingleFieldValue(field, rawVal[i], `${fieldPath}[${i}]`, partial);
        violations.push(...elRes.violations);
        if (elRes.violations.length === 0) normArr.push(elRes.normalized);
      }
      normalized[field.name] = normArr;
      continue;
    }

    const res = validateSingleFieldValue(field, rawVal, fieldPath, partial);
    violations.push(...res.violations);
    if (res.violations.length === 0) normalized[field.name] = res.normalized;
  }

  // Enforce proto2 required fields on full messages (not partial request matchers).
  if (!partial) {
    for (const field of type.fieldsArray) {
      if (field.required && !(field.name in normalized)) {
        const fieldPath = path ? `${path}.${field.name}` : field.name;
        violations.push(`${fieldPath}: required field "${field.name}" is missing on message ${typeName}`);
      }
    }
  }

  // Enforce non-synthetic oneof exclusivity.
  for (const oneof of type.oneofsArray) {
    if (isSyntheticOneOf(type, oneof)) continue;
    const setMembers = oneof.oneof.filter((name) => name in normalized);
    if (setMembers.length > 1) {
      const prefix = path ? `${path}: ` : '';
      violations.push(
        `${prefix}oneof "${oneof.name}" on ${typeName} cannot set multiple fields simultaneously (${setMembers.join(', ')})`,
      );
    }
  }

  return violations.length === 0 ? { violations: [], normalized } : { violations };
}

/**
 * Validates a full protobuf message object (e.g. a stub reply) strictly against `type`.
 * Returns `violations: []` and a `normalized` object (keyed by proto field names) when valid.
 */
export function validateMessage(
  type: protobuf.Type,
  value: unknown,
  path = '',
): { violations: string[]; normalized?: Record<string, unknown> } {
  return validateMessageInternal(type, value, path, false);
}

/**
 * Validates a partial request matcher object against `type` (unknown fields, wrong types, unknown enums, and
 * simultaneous oneof members are refused; omitted proto2 required fields are allowed in partial matchers).
 */
export function validatePartialMessage(
  type: protobuf.Type,
  value: unknown,
  path = '',
): { violations: string[]; normalized?: Record<string, unknown> } {
  return validateMessageInternal(type, value, path, true);
}

/** Encodes an already-validated normalized message object to protobuf wire bytes, preserving proto3 optional fields. */
export function encodeMessage(type: protobuf.Type, normalized: Record<string, unknown>): Buffer {
  const instance = type.fromObject(normalized);
  return Buffer.from(type.encode(instance).finish());
}

/** Expected wire type for a non-packed protobuf field type. */
function expectedWireType(fieldType: string, resolvedType: protobuf.ReflectionObject | null): number {
  if (resolvedType instanceof protobuf.Enum) return 0;
  if (resolvedType instanceof protobuf.Type) return 2;
  switch (fieldType) {
    case 'int32':
    case 'int64':
    case 'uint32':
    case 'uint64':
    case 'sint32':
    case 'sint64':
    case 'bool':
    case 'enum':
      return 0;
    case 'fixed64':
    case 'sfixed64':
    case 'double':
      return 1;
    case 'string':
    case 'bytes':
      return 2;
    case 'fixed32':
    case 'sfixed32':
    case 'float':
      return 5;
    default:
      return -1;
  }
}

function isPackableScalar(fieldType: string, resolvedType: protobuf.ReflectionObject | null): boolean {
  if (resolvedType instanceof protobuf.Enum) return true;
  if (resolvedType instanceof protobuf.Type) return false;
  return fieldType !== 'string' && fieldType !== 'bytes';
}

/** The scalar types whose wire form is a varint. */
const VARINT_TYPES = new Set(['int32', 'uint32', 'sint32', 'int64', 'uint64', 'sint64', 'bool']);

/**
 * Reads one varint (at most 10 bytes, a 64-bit value) and returns it as an unsigned 64-bit bigint; throws on a
 * truncated or over-long varint, or one that does not fit 64 bits.
 */
function readVarint(reader: protobuf.Reader): bigint {
  let value = 0n;
  for (let i = 0; i < 10; i += 1) {
    if (reader.pos >= reader.len) throw new Error('truncated varint');
    const byte = reader.buf[reader.pos++];
    if (i === 9 && byte > 1) throw new Error('varint does not fit 64 bits');
    value |= BigInt(byte & 0x7f) << BigInt(7 * i);
    if ((byte & 0x80) === 0) return value;
  }
  throw new Error('varint longer than 10 bytes');
}

/** The reason a varint is out of range for `fieldType`, or undefined. 32-bit types are NOT silently truncated. */
function varintRangeViolation(fieldType: string, raw: bigint): string | undefined {
  switch (fieldType) {
    case 'bool':
      return raw === 0n || raw === 1n ? undefined : `bool must be 0 or 1 on the wire (got ${raw})`;
    case 'uint32':
    case 'sint32':
      return raw <= BigInt(UINT32_MAX)
        ? undefined
        : `${fieldType} value ${raw} does not fit 32 bits (0..${UINT32_MAX})`;
    case 'int32': {
      const signed = BigInt.asIntN(64, raw);
      return signed >= BigInt(INT32_MIN) && signed <= BigInt(INT32_MAX)
        ? undefined
        : `int32 value ${signed} is outside ${INT32_MIN}..${INT32_MAX}`;
    }
    default:
      return undefined;
  }
}

function readAndCheckValue(
  reader: protobuf.Reader,
  wireType: number,
  fieldType: string,
  resolvedType: protobuf.ReflectionObject | null,
  fieldPath: string,
  violations: string[],
): void {
  if (resolvedType instanceof protobuf.Type) {
    const subBytes = reader.bytes();
    violations.push(...inspectWireMessage(resolvedType, subBytes, fieldPath));
    return;
  }
  if (resolvedType instanceof protobuf.Enum) {
    const raw = readVarint(reader);
    const signed = BigInt.asIntN(64, raw);
    if (signed < BigInt(INT32_MIN) || signed > BigInt(INT32_MAX)) {
      violations.push(`${fieldPath}: enum value ${signed} is outside ${INT32_MIN}..${INT32_MAX}`);
      return;
    }
    const num = Number(signed);
    if (!Object.prototype.hasOwnProperty.call(resolvedType.valuesById, num)) {
      const enumName = resolvedType.fullName.replace(/^\./, '');
      violations.push(
        `${fieldPath}: unknown enum number ${num} for ${enumName} (allowed: ${Object.keys(resolvedType.values).join(', ')})`,
      );
    }
    return;
  }
  if (fieldType === 'string') {
    const raw = reader.bytes();
    try {
      UTF8_DECODER.decode(raw);
    } catch {
      violations.push(`${fieldPath}: string field contains invalid UTF-8 bytes`);
    }
    return;
  }
  if (wireType === 0 && VARINT_TYPES.has(fieldType)) {
    const problem = varintRangeViolation(fieldType, readVarint(reader));
    if (problem) violations.push(`${fieldPath}: ${problem}`);
    return;
  }
  reader.skipType(wireType);
}

function inspectPackedRepeated(
  field: protobuf.Field,
  subBytes: Uint8Array,
  fieldPath: string,
  violations: string[],
): void {
  const sub = protobuf.Reader.create(subBytes);
  const elemWire = expectedWireType(field.type, field.resolvedType);
  let idx = 0;
  while (sub.pos < sub.len) {
    try {
      readAndCheckValue(sub, elemWire, field.type, field.resolvedType, `${fieldPath}[${idx}]`, violations);
    } catch (error) {
      violations.push(`${fieldPath}[${idx}]: malformed packed element (${(error as Error).message})`);
      return;
    }
    idx += 1;
  }
}

function inspectMapEntry(
  field: protobuf.MapField,
  entryBytes: Uint8Array,
  fieldPath: string,
  violations: string[],
): void {
  const sub = protobuf.Reader.create(entryBytes);
  const keyWire = expectedWireType(field.keyType, null);
  const valWire = expectedWireType(field.type, field.resolvedType);
  while (sub.pos < sub.len) {
    let tag: number;
    try {
      tag = sub.uint32();
    } catch (error) {
      violations.push(`${fieldPath}: malformed map entry tag (${(error as Error).message})`);
      return;
    }
    const num = tag >>> 3;
    const wt = tag & 7;
    if (num === 1) {
      if (wt !== keyWire) {
        violations.push(
          `${fieldPath}.key: wrong wire type ${wt} for map key type ${field.keyType} (expected ${keyWire})`,
        );
        try {
          sub.skipType(wt);
        } catch {
          return;
        }
      } else {
        try {
          readAndCheckValue(sub, wt, field.keyType, null, `${fieldPath}.key`, violations);
        } catch (error) {
          violations.push(`${fieldPath}.key: malformed map key (${(error as Error).message})`);
          return;
        }
      }
    } else if (num === 2) {
      if (wt !== valWire) {
        violations.push(
          `${fieldPath}.value: wrong wire type ${wt} for map value type ${field.type} (expected ${valWire})`,
        );
        try {
          sub.skipType(wt);
        } catch {
          return;
        }
      } else {
        try {
          readAndCheckValue(sub, wt, field.type, field.resolvedType, `${fieldPath}.value`, violations);
        } catch (error) {
          violations.push(`${fieldPath}.value: malformed map value (${(error as Error).message})`);
          return;
        }
      }
    } else {
      violations.push(`${fieldPath}: unknown field number ${num} inside map entry (expected 1 or 2)`);
      try {
        sub.skipType(wt);
      } catch {
        return;
      }
    }
  }
}

/**
 * Recursively inspects raw protobuf wire bytes against `type`, detecting unknown field numbers, invalid wire types,
 * unknown enum values, invalid UTF-8 strings, malformed/truncated payloads, and missing proto2 required fields.
 */
export function inspectWireMessage(type: protobuf.Type, bytes: Uint8Array, path = ''): string[] {
  const violations: string[] = [];
  const typeName = type.fullName.replace(/^\./, '');
  const reader = protobuf.Reader.create(bytes);
  const seenFields = new Set<number>();

  while (reader.pos < reader.len) {
    let tag: number;
    try {
      tag = reader.uint32();
    } catch (error) {
      violations.push(`${path || typeName}: malformed protobuf wire tag (${(error as Error).message})`);
      return violations;
    }

    const fieldNumber = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNumber === 0) {
      violations.push(`${path || typeName}: invalid protobuf field number 0`);
      return violations;
    }

    const field = type.fieldsById[fieldNumber];
    if (!field) {
      violations.push(
        `${path ? `${path}: ` : ''}unknown protobuf field number ${fieldNumber} (wire type ${wireType}) on message ${typeName}`,
      );
      try {
        reader.skipType(wireType);
      } catch (error) {
        violations.push(
          `${path || typeName}: malformed payload for unknown field ${fieldNumber} (${(error as Error).message})`,
        );
        return violations;
      }
      continue;
    }

    seenFields.add(fieldNumber);
    const fieldPath = path ? `${path}.${field.name}` : field.name;

    if (field.map && field instanceof protobuf.MapField) {
      if (wireType !== 2) {
        violations.push(`${fieldPath}: wrong wire type ${wireType} for map field (expected 2)`);
        try {
          reader.skipType(wireType);
        } catch {
          return violations;
        }
        continue;
      }
      let entryBytes: Uint8Array;
      try {
        entryBytes = reader.bytes();
      } catch (error) {
        violations.push(`${fieldPath}: truncated map entry (${(error as Error).message})`);
        return violations;
      }
      inspectMapEntry(field, entryBytes, fieldPath, violations);
      continue;
    }

    const expected = expectedWireType(field.type, field.resolvedType);
    if (field.repeated && wireType === 2 && isPackableScalar(field.type, field.resolvedType)) {
      let packedBytes: Uint8Array;
      try {
        packedBytes = reader.bytes();
      } catch (error) {
        violations.push(`${fieldPath}: truncated packed repeated field (${(error as Error).message})`);
        return violations;
      }
      inspectPackedRepeated(field, packedBytes, fieldPath, violations);
      continue;
    }

    if (wireType !== expected) {
      violations.push(`${fieldPath}: wrong wire type ${wireType} for ${field.type} (expected ${expected})`);
      try {
        reader.skipType(wireType);
      } catch {
        return violations;
      }
      continue;
    }

    try {
      readAndCheckValue(reader, wireType, field.type, field.resolvedType, fieldPath, violations);
    } catch (error) {
      violations.push(`${fieldPath}: malformed field payload (${(error as Error).message})`);
      return violations;
    }
  }

  for (const field of type.fieldsArray) {
    if (field.required && !seenFields.has(field.id)) {
      const fieldPath = path ? `${path}.${field.name}` : field.name;
      violations.push(`${fieldPath}: required field "${field.name}" (tag ${field.id}) is missing on ${typeName}`);
    }
  }

  return violations;
}

/**
 * Validates raw protobuf wire bytes against `type` (failing on unknown fields, bad wire types, bad enums, bad UTF-8,
 * missing proto2 required fields) and decodes to a plain object with proto field names when valid.
 */
export function decodeAndValidateWireMessage(
  type: protobuf.Type,
  bytes: Uint8Array,
): { violations: string[]; message?: Record<string, unknown> } {
  const violations = inspectWireMessage(type, bytes);
  if (violations.length > 0) return { violations };
  try {
    const decoded = type.decode(bytes);
    const message = type.toObject(decoded, {
      enums: String,
      longs: String,
      bytes: Buffer,
      defaults: false,
      arrays: false,
      objects: false,
      oneofs: false,
    }) as Record<string, unknown>;
    return { violations: [], message };
  } catch (error) {
    return { violations: [`failed to decode ${type.fullName.replace(/^\./, '')}: ${(error as Error).message}`] };
  }
}
