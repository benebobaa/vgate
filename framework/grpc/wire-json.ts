/**
 * The JSON form of values that travel between the tests and the gRPC simulator's admin API (docs/grpc.md).
 *
 * Plain JSON cannot carry what a protobuf message, a status or a metadata matcher holds: bytes, 64-bit integers,
 * `NaN`/`Infinity`/`-0` and regular expressions. Each is written as a one-key tagged object, and read back to the
 * original value, so the simulator validates exactly what the test side validated:
 *
 *   Uint8Array -> { "$bytes": "<base64>" }      bigint -> { "$bigint": "<decimal>" }
 *   NaN, Infinity, -Infinity, -0 -> { "$number": "NaN" | "Infinity" | "-Infinity" | "-0" }
 *   RegExp -> { "$regex": "<source>", "$flags": "<flags>" }
 *
 * Data of the application can look like a tag: a `map<string, string>` the app sent with the key `$bytes` comes back in
 * the journal. So an object key that starts with `$` is written with one more `$` (`$bytes` -> `$$bytes`) and read back
 * without it, in both directions; only the writer's own tags have a single `$`. An object an old or foreign sender wrote
 * with a single-`$` key that is not a tag is read as an ordinary object.
 */

const NUMBER_TAGS = new Set(['NaN', 'Infinity', '-Infinity', '-0']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object') return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** `JSON.stringify` with the tagged forms above. */
export function toWireJson(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key: string, jsonValue: unknown) {
    // `this[key]` is the value before `toJSON` ran (a Buffer would already be `{ type: 'Buffer', data }`).
    const raw = this[key];
    if (raw instanceof Uint8Array) return { $bytes: Buffer.from(raw).toString('base64') };
    if (typeof raw === 'bigint') return { $bigint: raw.toString() };
    if (typeof raw === 'number') {
      if (Number.isNaN(raw)) return { $number: 'NaN' };
      if (raw === Infinity) return { $number: 'Infinity' };
      if (raw === -Infinity) return { $number: '-Infinity' };
      if (Object.is(raw, -0)) return { $number: '-0' };
    }
    if (raw instanceof RegExp) return { $regex: raw.source, $flags: raw.flags };
    if (isPlainObject(raw) && Object.keys(raw).some((k) => k.startsWith('$'))) {
      // Escape the application's own `$` keys so they can never be read as a tag.
      const escaped: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        Object.defineProperty(escaped, k.startsWith('$') ? `$${k}` : k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return escaped;
    }
    return jsonValue;
  });
}

/** Parses `toWireJson` output back to the original values; throws on malformed JSON or a malformed tag. */
export function fromWireJson(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) => {
    if (!isRecord(value)) return value;
    const keys = Object.keys(value);
    if (keys.some((k) => k.startsWith('$$'))) {
      // The writer escaped the application's `$` keys: undo it. (Built with defineProperty: a key can be __proto__.)
      const plain: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        Object.defineProperty(plain, k.startsWith('$$') ? k.slice(1) : k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return plain;
    }
    if (keys.length === 1) {
      const [tag] = keys;
      const payload = value[tag];
      if (tag === '$bytes' && typeof payload === 'string') return Buffer.from(payload, 'base64');
      if (tag === '$bigint' && typeof payload === 'string' && /^-?\d+$/.test(payload)) return BigInt(payload);
      if (tag === '$number' && typeof payload === 'string' && NUMBER_TAGS.has(payload)) {
        return payload === '-0' ? -0 : Number(payload);
      }
    }
    if (keys.length === 2 && typeof value.$regex === 'string' && typeof value.$flags === 'string') {
      return new RegExp(value.$regex, value.$flags);
    }
    return value;
  });
}

/** What the simulator will see for `value`: the round trip through the admin API's JSON. */
export function roundTrip<T>(value: T): T {
  return fromWireJson(toWireJson(value)) as T;
}
