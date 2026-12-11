/**
 * A reader for Java Flight Recorder files (`.jfr`), for the two event types the profile uses:
 *
 *   jdk.ExecutionSample         where a running Java thread was: its stack (CPU)
 *   jdk.ObjectAllocationSample  where an allocation was sampled: its stack and `weight`, the bytes it stands for
 *
 * It is written here, rather than run through `jfr print --json` in the app's image, because the app's image is the
 * team's: a JRE or a distroless image has no `jfr` tool, and vgate adds nothing to it. The JFR file format is not a
 * public specification; this follows the JDK's own reader:
 *   - jdk.jfr.internal.consumer.ChunkHeader   the 68-byte chunk header (magic "FLR\0", version, sizes, offsets, start
 *     time and tick rate, feature flags) and the `compressed ints` feature
 *   - jdk.jfr.internal.consumer.ChunkParser    walking checkpoint events (type 1) from the header's offset along their
 *     delta until it is 0; reading events by their type id until the chunk's size
 *   - jdk.jfr.internal.MetadataReader / MetadataDescriptor   the metadata event (type 0): a string table and a tree of
 *     `class` elements with `field` children (`constantPool`, `dimension`)
 *   - jdk.jfr.internal.consumer.RecordingInput   integers as LEB128 varints (the 9th byte carries 8 bits), strings
 *     as an encoding byte (0 null, 1 empty, 2 constant pool, 3 UTF-8, 4 char array, 5 Latin-1)
 * (https://github.com/openjdk/jdk/tree/master/src/jdk.jfr/share/classes/jdk/jfr/internal/consumer, and the
 * `jdk.jfr` module documentation https://docs.oracle.com/en/java/javase/21/docs/api/jdk.jfr/jdk/jfr/package-summary.html).
 *
 * What it keeps: the frames of each sample (class, method, line) and the allocation weight. It reads thread, class
 * loader and every other event field generically (it has to, to find where the next field starts), and builds nothing
 * from them: a thread name is never copied into the profile.
 *
 * Only the compressed-integer encoding (every JDK 11+ recording) is read. Frames' file names are not in a recording:
 * the file is derived from the outermost class (`shop.OrderMapper` -> `OrderMapper.java`, a `...Kt` class -> `.kt`).
 */
import type { Frame, Profile, Sample } from './model.ts';
import { mergeProfiles } from './model.ts';

export interface JfrOptions {
  /** Only events whose time lies in [fromMs, toMs] (epoch ms). Without it every event counts. */
  window?: { fromMs: number; toMs: number };
  /** At most this many bytes are read (a recording is untrusted input). Default 256 MiB. */
  maxBytes?: number;
}

export interface JfrProfiles {
  cpu: Profile;
  alloc: Profile;
  /** Events seen (inside the window) per kind, and how many the window left out. */
  counts: { cpu: number; alloc: number; outsideWindow: number };
  /** Stacks cut at the recorder's stack depth (a note: the root of those stacks is missing). */
  truncated: number;
}

interface FieldSpec {
  name: string;
  /** The class id the metadata names, and its class name once every class is known. */
  typeId: number;
  type: string;
  constantPool: boolean;
  dimension: number;
}
interface ClassSpec {
  id: number;
  name: string;
  superType?: string;
  fields: FieldSpec[];
}
type Value = number | boolean | string | null | Value[] | { [field: string]: Value };
type Struct = { [field: string]: Value };

const PRIMITIVES = new Set(['boolean', 'byte', 'char', 'short', 'int', 'long', 'float', 'double']);
const STRING = 'java.lang.String';
const MAX_ELEMENTS = 1_000_000;

class Reader {
  pos = 0;
  constructor(readonly buf: Buffer) {}

  u8(): number {
    if (this.pos >= this.buf.length) throw new Error('the recording ends in the middle of a value');
    return this.buf[this.pos++];
  }

  /** LEB128, little-endian groups of 7 bits, and a 9th byte that carries all 8 (compressed ints/longs/chars/shorts). */
  varlong(): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.u8();
      value += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) return value;
      scale *= 128;
    }
    return value + this.u8() * scale;
  }

  /** The same encoding read exactly, as a signed 64-bit number (a checkpoint's negative delta needs all 64 bits). */
  signedLong(): number {
    let value = 0n;
    for (let i = 0; i < 8; i++) {
      const b = this.u8();
      value += BigInt(b & 0x7f) << BigInt(7 * i);
      if ((b & 0x80) === 0) return Number(BigInt.asIntN(64, value));
    }
    value += BigInt(this.u8()) << 56n;
    return Number(BigInt.asIntN(64, value));
  }

  count(): number {
    const n = this.varlong();
    if (n > MAX_ELEMENTS) throw new Error(`a recording array of ${n} elements is not believable`);
    return n;
  }

  skip(n: number): void {
    if (this.pos + n > this.buf.length) throw new Error('the recording ends in the middle of a value');
    this.pos += n;
  }

  float(): number {
    const v = this.buf.readFloatBE(this.pos);
    this.skip(4);
    return v;
  }

  double(): number {
    const v = this.buf.readDoubleBE(this.pos);
    this.skip(8);
    return v;
  }

  /** A JFR string: encoding byte, then its content (cpKey resolves the constant-pool encoding). */
  string(cpString: (key: number) => string | undefined): string | null {
    const encoding = this.u8();
    switch (encoding) {
      case 0:
        return null;
      case 1:
        return '';
      case 2:
        return cpString(this.varlong()) ?? '';
      case 3: {
        const length = this.count();
        const at = this.pos;
        this.skip(length);
        return this.buf.toString('utf8', at, at + length);
      }
      case 4: {
        const length = this.count();
        let out = '';
        for (let i = 0; i < length; i++) out += String.fromCharCode(this.varlong());
        return out;
      }
      case 5: {
        const length = this.count();
        const at = this.pos;
        this.skip(length);
        return this.buf.toString('latin1', at, at + length);
      }
      default:
        throw new Error(`unknown string encoding ${encoding} in the recording`);
    }
  }
}

interface Element {
  name: string;
  attributes: Map<string, string>;
  children: Element[];
}

function readElement(r: Reader, strings: string[], depth = 0): Element {
  if (depth > 32) throw new Error('the recording metadata is nested too deeply');
  const str = (): string => strings[r.count()] ?? '';
  const name = str();
  const attributes = new Map<string, string>();
  const attributeCount = r.count();
  for (let i = 0; i < attributeCount; i++) attributes.set(str(), str());
  const children: Element[] = [];
  const childCount = r.count();
  for (let i = 0; i < childCount; i++) children.push(readElement(r, strings, depth + 1));
  return { name, attributes, children };
}

class Chunk {
  classes = new Map<number, ClassSpec>();
  byName = new Map<string, ClassSpec>();
  /** type id -> key -> value of the constant pools */
  pools = new Map<number, Map<number, Value>>();

  constructor(
    readonly r: Reader,
    readonly start: number,
    readonly size: number,
    readonly startNanos: number,
    readonly startTicks: number,
    readonly ticksPerSecond: number,
    readonly cpOffset: number,
    readonly metaOffset: number,
  ) {}

  private cpString = (key: number): string | undefined => {
    const id = this.byName.get(STRING)?.id;
    const v = id === undefined ? undefined : this.pools.get(id)?.get(key);
    return typeof v === 'string' ? v : undefined;
  };

  readMetadata(): void {
    const r = this.r;
    r.pos = this.start + this.metaOffset;
    r.varlong(); // size
    const type = r.varlong();
    if (type !== 0) throw new Error('the recording has no metadata event where its header says');
    r.varlong(); // start time
    r.varlong(); // duration
    r.varlong(); // metadata id
    const n = r.count();
    const strings: string[] = [];
    for (let i = 0; i < n; i++) strings.push(r.string(() => undefined) ?? '');
    const root = readElement(r, strings);
    const meta = root.children.find((c) => c.name === 'metadata');
    for (const c of meta?.children ?? []) {
      if (c.name !== 'class') continue;
      const id = Number(c.attributes.get('id'));
      const name = c.attributes.get('name');
      if (!Number.isFinite(id) || name === undefined) continue;
      const spec: ClassSpec = {
        id,
        name,
        superType: c.attributes.get('superType'),
        fields: c.children
          .filter((f) => f.name === 'field')
          .map((f) => ({
            name: f.attributes.get('name') ?? '',
            typeId: Number(f.attributes.get('class')),
            type: '',
            constantPool: f.attributes.get('constantPool') === 'true',
            dimension: Number(f.attributes.get('dimension') ?? 0) || 0,
          })),
      };
      this.classes.set(id, spec);
      this.byName.set(name, spec);
    }
    for (const spec of this.classes.values())
      for (const f of spec.fields) f.type = this.classes.get(f.typeId)?.name ?? '';
  }

  /** One value of `typeName` (a primitive, a string, a constant-pool key or an inlined struct). */
  private value(typeName: string, constantPool: boolean, depth: number): Value {
    const r = this.r;
    if (constantPool) return r.varlong();
    if (typeName === STRING) return r.string(this.cpString);
    if (PRIMITIVES.has(typeName)) {
      switch (typeName) {
        case 'boolean':
          return r.u8() !== 0;
        case 'byte':
          return r.u8();
        case 'float':
          return r.float();
        case 'double':
          return r.double();
        case 'int': {
          // Compressed ints are written as unsigned 32-bit numbers: -1 (an unknown line) is 4294967295.
          const v = r.varlong();
          return v >= 2 ** 31 && v < 2 ** 32 ? v - 2 ** 32 : v;
        }
        default:
          return r.varlong();
      }
    }
    return this.struct(typeName, depth + 1);
  }

  private field(f: FieldSpec, depth: number): Value {
    if (f.dimension > 0) {
      const n = this.r.count();
      const out: Value[] = [];
      for (let i = 0; i < n; i++) out.push(this.value(f.type, f.constantPool, depth));
      return out;
    }
    return this.value(f.type, f.constantPool, depth);
  }

  struct(typeName: string, depth = 0): Struct {
    if (depth > 16) throw new Error('a recording value is nested too deeply');
    const spec = this.byName.get(typeName);
    if (!spec) throw new Error(`the recording uses the type ${typeName || '(unnamed)'} without describing it`);
    const out: Struct = {};
    for (const f of spec.fields) out[f.name] = this.field(f, depth);
    return out;
  }

  readConstantPools(): void {
    const r = this.r;
    let at = this.start + this.cpOffset;
    for (let hops = 0; hops < 100_000; hops++) {
      r.pos = at;
      r.varlong(); // size
      const type = r.varlong();
      if (type !== 1) throw new Error('the recording has no checkpoint event where its header says');
      r.varlong(); // start time
      r.varlong(); // duration
      const delta = r.signedLong(); // to the next checkpoint (negative: they are chained backwards)
      r.u8(); // checkpoint type / flush flag
      const pools = r.count();
      for (let p = 0; p < pools; p++) {
        const typeId = r.varlong();
        const spec = this.classes.get(typeId);
        const entries = r.count();
        let pool = this.pools.get(typeId);
        if (!pool) this.pools.set(typeId, (pool = new Map<number, Value>()));
        for (let e = 0; e < entries; e++) {
          const key = r.varlong();
          if (!spec) throw new Error(`a checkpoint holds type ${typeId}, which the metadata does not describe`);
          pool.set(key, spec.name === STRING ? r.string(this.cpString) : this.struct(spec.name));
        }
      }
      if (delta === 0) return;
      at += delta;
    }
    throw new Error('the recording has too many checkpoints');
  }

  lookup(typeName: string, key: unknown): Struct | undefined {
    const id = this.byName.get(typeName)?.id;
    if (id === undefined || typeof key !== 'number') return undefined;
    const v = this.pools.get(id)?.get(key);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
  }

  symbol(key: unknown): string {
    const v = this.lookup('jdk.types.Symbol', key);
    return typeof v?.string === 'string' ? v.string : '';
  }

  ms(ticks: number): number {
    return (this.startNanos + ((ticks - this.startTicks) * 1e9) / this.ticksPerSecond) / 1e6;
  }

  /** A stack trace (constant-pool key) as frames, leaf first; undefined when the key resolves to nothing. */
  stack(key: unknown): { frames: Frame[]; truncated: boolean } | undefined {
    const trace = this.lookup('jdk.types.StackTrace', key);
    if (!trace || !Array.isArray(trace.frames)) return undefined;
    const frames: Frame[] = [];
    for (const f of trace.frames) {
      if (f === null || typeof f !== 'object' || Array.isArray(f)) continue;
      const method = this.lookup('jdk.types.Method', f.method);
      if (!method) continue;
      const cls = this.lookup('java.lang.Class', method.type);
      // A hidden class (a lambda) carries its address and a serial: `Main$$Lambda+0x0000000501006a00.1506809545`. They
      // differ in every run, so the same function would never match itself across the two sides.
      const className = this.symbol(cls?.name)
        .replaceAll('/', '.')
        .replace(/\+0x[0-9a-f]+(\.\d+)?/g, '');
      const methodName = this.symbol(method.name);
      const line = f.lineNumber;
      const outer = className.split('$')[0].split('.').pop() ?? '';
      frames.push({
        fn: className === '' ? methodName : `${className}.${methodName}`,
        ...(outer !== '' ? { file: `${outer}${outer.endsWith('Kt') ? '.kt' : '.java'}` } : {}),
        ...(typeof line === 'number' && line > 0 ? { line } : {}),
      });
    }
    return frames.length === 0 ? undefined : { frames, truncated: trace.truncated === true };
  }
}

/**
 * The CPU and allocation profiles of a recording (every chunk). Throws a sentence when the bytes are not a recording
 * this reader understands (not JFR, compressed ints off, a damaged or cut-off file).
 */
export function parseJfr(data: Buffer, options: JfrOptions = {}): JfrProfiles {
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
  if (data.length > maxBytes) throw new Error(`the recording is ${data.length} bytes: more than the ${maxBytes} read`);
  const r = new Reader(data);
  const cpu: Sample[] = [];
  const alloc: Sample[] = [];
  const counts = { cpu: 0, alloc: 0, outsideWindow: 0 };
  let truncated = 0;
  let offset = 0;
  let chunks = 0;
  while (offset < data.length) {
    if (data.length - offset < 68) throw new Error('the recording ends inside a chunk header');
    if (data.toString('latin1', offset, offset + 3) !== 'FLR' || data[offset + 3] !== 0)
      throw new Error(chunks === 0 ? 'the file is not a Flight Recorder recording (no FLR magic)' : 'bad chunk magic');
    const big = (at: number) => Number(data.readBigInt64BE(offset + at));
    const size = big(8);
    const features = data.readInt32BE(offset + 64);
    if ((features & 1) === 0) throw new Error('only recordings with compressed integers (JDK 11 and later) are read');
    if (size < 68 || offset + size > data.length) throw new Error('the recording is cut off inside a chunk');
    const chunk = new Chunk(r, offset, size, big(32), big(48), big(56), big(16), big(24));
    chunk.readMetadata();
    chunk.readConstantPools();
    const idOf = (name: string) => chunk.byName.get(name)?.id;
    const cpuId = idOf('jdk.ExecutionSample');
    const allocId = idOf('jdk.ObjectAllocationSample');
    r.pos = offset + 68;
    const end = offset + size;
    while (r.pos < end) {
      const at = r.pos;
      const eventSize = r.varlong();
      if (eventSize <= 0) throw new Error('an event of size 0 in the recording');
      const type = r.varlong();
      const next = at + eventSize;
      if (type === cpuId || type === allocId) {
        const spec = chunk.classes.get(type)!;
        const event = chunk.struct(spec.name);
        const ticks = event.startTime;
        const inWindow =
          !options.window ||
          (typeof ticks === 'number' &&
            chunk.ms(ticks) >= options.window.fromMs &&
            chunk.ms(ticks) <= options.window.toMs);
        if (!inWindow) counts.outsideWindow++;
        else {
          const stack = chunk.stack(event.stackTrace);
          if (stack) {
            if (stack.truncated) truncated++;
            if (type === cpuId) {
              counts.cpu++;
              cpu.push({ stack: stack.frames, value: 1 });
            } else {
              const weight = event.weight;
              counts.alloc++;
              if (typeof weight === 'number' && weight > 0) alloc.push({ stack: stack.frames, value: weight });
            }
          }
        }
      }
      r.pos = next;
    }
    offset += size;
    chunks++;
  }
  if (chunks === 0) throw new Error('the recording is empty');
  return {
    cpu: mergeProfiles('cpu', [{ kind: 'cpu', unit: 'samples', samples: cpu }]),
    alloc: mergeProfiles('alloc', [{ kind: 'alloc', unit: 'bytes', samples: alloc }]),
    counts,
    truncated,
  };
}
