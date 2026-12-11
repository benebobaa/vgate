/**
 * pprof (`profile.proto`, gzipped): the format the profiles are written to the evidence in, and the format Go's
 * `net/http/pprof` serves. Format specification: https://github.com/google/pprof/blob/main/proto/profile.proto (field
 * numbers below are that file's; proto3 packs repeated scalars, and both directions here do).
 *
 *   message Profile   { repeated ValueType sample_type = 1; repeated Sample sample = 2; repeated Mapping mapping = 3;
 *                       repeated Location location = 4; repeated Function function = 5; repeated string string_table = 6;
 *                       int64 time_nanos = 9; int64 duration_nanos = 10; ValueType period_type = 11; int64 period = 12; }
 *   message ValueType { int64 type = 1; int64 unit = 2; }                      (indexes into string_table)
 *   message Sample    { repeated uint64 location_id = 1; repeated int64 value = 2; repeated Label label = 3; }
 *   message Location  { uint64 id = 1; uint64 mapping_id = 2; uint64 address = 3; repeated Line line = 4; }
 *   message Line      { uint64 function_id = 1; int64 line = 2; }
 *   message Function  { uint64 id = 1; int64 name = 2; int64 system_name = 3; int64 filename = 4; int64 start_line = 5; }
 *
 * A Location with several Lines is an inlined call chain: the first line is the innermost function, the last the
 * caller it was inlined into. `sample.location_id[0]` is the leaf.
 *
 * Reading keeps function names, files and lines and ignores everything else (mappings, labels, comments, build ids).
 * Writing never emits anything but those and the sample types.
 */
import { gunzipSync, gzipSync } from 'node:zlib';
import { unitOf, type Frame, type Profile, type ProfileKind } from './model.ts';

// ---------------------------------------------------------------------------------------------------------------
// Protobuf wire format: varints and length-delimited fields.
// ---------------------------------------------------------------------------------------------------------------

class Writer {
  private chunks: number[] = [];

  varint(value: number): this {
    let v = Math.floor(value);
    if (v < 0) throw new Error('pprof: a negative number cannot be written as a varint here');
    while (v >= 128) {
      this.chunks.push((v % 128) | 128);
      v = Math.floor(v / 128);
    }
    this.chunks.push(v);
    return this;
  }

  tag(field: number, wire: 0 | 2): this {
    return this.varint(field * 8 + wire);
  }

  int(field: number, value: number): this {
    return value === 0 ? this : this.tag(field, 0).varint(value);
  }

  bytes(field: number, data: Uint8Array): this {
    this.tag(field, 2).varint(data.length);
    for (const b of data) this.chunks.push(b);
    return this;
  }

  string(field: number, text: string): this {
    return this.bytes(field, Buffer.from(text, 'utf8'));
  }

  packed(field: number, values: number[]): this {
    if (values.length === 0) return this;
    const inner = new Writer();
    for (const v of values) inner.varint(v);
    return this.bytes(field, inner.done());
  }

  done(): Uint8Array {
    return Uint8Array.from(this.chunks);
  }
}

interface Field {
  field: number;
  wire: number;
  /** A varint's value, or a length-delimited field's bytes. */
  num: number;
  data?: Buffer;
}

function fields(buf: Buffer): Field[] {
  const out: Field[] = [];
  let pos = 0;
  const varint = (): number => {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (pos >= buf.length) throw new Error('pprof: truncated varint');
      const b = buf[pos++];
      result += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) return result;
      scale *= 128;
    }
    throw new Error('pprof: varint too long');
  };
  while (pos < buf.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) out.push({ field, wire, num: varint() });
    else if (wire === 2) {
      const length = varint();
      if (pos + length > buf.length) throw new Error('pprof: a field is longer than the profile');
      out.push({ field, wire, num: length, data: buf.subarray(pos, pos + length) });
      pos += length;
    } else if (wire === 1) {
      pos += 8;
      out.push({ field, wire, num: 0 });
    } else if (wire === 5) {
      pos += 4;
      out.push({ field, wire, num: 0 });
    } else throw new Error(`pprof: unsupported wire type ${wire}`);
  }
  return out;
}

/** The numbers of a repeated scalar field: packed (one length-delimited field) or not (one varint field each). */
function numbers(of: Field[], field: number): number[] {
  const out: number[] = [];
  for (const f of of) {
    if (f.field !== field) continue;
    if (f.wire === 0) out.push(f.num);
    else if (f.wire === 2 && f.data) {
      let pos = 0;
      const data = f.data;
      while (pos < data.length) {
        let result = 0;
        let scale = 1;
        for (let i = 0; i < 10; i++) {
          if (pos >= data.length) throw new Error('pprof: truncated packed varint');
          const b = data[pos++];
          result += (b & 0x7f) * scale;
          if ((b & 0x80) === 0) break;
          scale *= 128;
        }
        out.push(result);
      }
    }
  }
  return out;
}

const first = (of: Field[], field: number): number => of.find((f) => f.field === field && f.wire === 0)?.num ?? 0;

// ---------------------------------------------------------------------------------------------------------------
// Encoding.
// ---------------------------------------------------------------------------------------------------------------

/** The gzipped pprof of a profile: one sample type (`samples/count` for cpu, `alloc_space/bytes` for alloc). */
export function encodePprof(profile: Profile): Buffer {
  const strings: string[] = [''];
  const stringIndex = new Map<string, number>([['', 0]]);
  const str = (text: string): number => {
    let index = stringIndex.get(text);
    if (index === undefined) {
      index = strings.length;
      strings.push(text);
      stringIndex.set(text, index);
    }
    return index;
  };
  const functionIds = new Map<string, number>();
  const functions: Uint8Array[] = [];
  const locationIds = new Map<string, number>();
  const locations: Uint8Array[] = [];
  const functionOf = (frame: Frame): number => {
    const key = `${frame.fn}\u0000${frame.file ?? ''}`;
    let id = functionIds.get(key);
    if (id === undefined) {
      id = functionIds.size + 1;
      functionIds.set(key, id);
      const name = str(frame.fn);
      functions.push(
        new Writer()
          .int(1, id)
          .int(2, name)
          .int(3, name)
          .int(4, frame.file ? str(frame.file) : 0)
          .done(),
      );
    }
    return id;
  };
  const locationOf = (frame: Frame): number => {
    const fn = functionOf(frame);
    const line = frame.line !== undefined && frame.line > 0 ? frame.line : 0;
    const key = `${fn}:${line}`;
    let id = locationIds.get(key);
    if (id === undefined) {
      id = locationIds.size + 1;
      locationIds.set(key, id);
      locations.push(new Writer().int(1, id).bytes(4, new Writer().int(1, fn).int(2, line).done()).done());
    }
    return id;
  };

  const type = profile.kind === 'cpu' ? 'samples' : 'alloc_space';
  const unit = profile.kind === 'cpu' ? 'count' : 'bytes';
  const sampleType = new Writer().int(1, str(type)).int(2, str(unit)).done();
  const samples = profile.samples.map((s) =>
    new Writer()
      .packed(1, s.stack.map(locationOf))
      .packed(2, [Math.round(s.value)])
      .done(),
  );
  const out = new Writer();
  out.bytes(1, sampleType);
  for (const s of samples) out.bytes(2, s);
  for (const l of locations) out.bytes(4, l);
  for (const f of functions) out.bytes(5, f);
  for (const s of strings) out.string(6, s);
  return gzipSync(Buffer.from(out.done()), { level: 9 });
}

// ---------------------------------------------------------------------------------------------------------------
// Decoding.
// ---------------------------------------------------------------------------------------------------------------

/** What a pprof file holds: its sample types (`name/unit`) and the profile of the one chosen. */
export interface DecodedPprof {
  sampleTypes: string[];
  /** Index into `sampleTypes` that was read. */
  chosen: number;
  profile: Profile;
}

/** The sample type to read for a kind: cpu prefers `samples`, then `cpu`; alloc prefers `alloc_space`. */
export function chooseSampleType(kind: ProfileKind, types: Array<{ type: string; unit: string }>): number {
  const find = (...names: string[]) => {
    for (const name of names) {
      const at = types.findIndex((t) => t.type === name);
      if (at >= 0) return at;
    }
    return -1;
  };
  const at = kind === 'cpu' ? find('samples', 'cpu') : find('alloc_space', 'space');
  return at >= 0 ? at : 0;
}

/**
 * A pprof file (gzipped or not) as a Profile of `kind`. Throws a sentence when the bytes are not a pprof profile or
 * hold no sample type to read.
 */
export function decodePprof(data: Buffer, kind: ProfileKind): DecodedPprof {
  let raw = data;
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) {
    try {
      raw = gunzipSync(data, { maxOutputLength: 256 * 1024 * 1024 });
    } catch (error) {
      throw new Error(`the pprof file is not valid gzip: ${(error as Error).message}`, { cause: error });
    }
  }
  let top: Field[];
  try {
    top = fields(raw);
  } catch (error) {
    throw new Error(`the bytes are not a pprof profile: ${(error as Error).message}`, { cause: error });
  }
  const table = top.filter((f) => f.field === 6 && f.data).map((f) => f.data!.toString('utf8'));
  const text = (index: number): string => table[index] ?? '';
  const types = top
    .filter((f) => f.field === 1 && f.data)
    .map((f) => {
      const inner = fields(f.data!);
      return { type: text(first(inner, 1)), unit: text(first(inner, 2)) };
    });
  if (types.length === 0) throw new Error('the pprof profile declares no sample type');
  const chosen = chooseSampleType(kind, types);

  const functions = new Map<number, { name: string; file: string }>();
  for (const f of top.filter((x) => x.field === 5 && x.data)) {
    const inner = fields(f.data!);
    functions.set(first(inner, 1), { name: text(first(inner, 2)), file: text(first(inner, 4)) });
  }
  const locations = new Map<number, Frame[]>();
  for (const l of top.filter((x) => x.field === 4 && x.data)) {
    const inner = fields(l.data!);
    const frames = inner
      .filter((x) => x.field === 4 && x.data)
      .map((line) => {
        const parts = fields(line.data!);
        const fn = functions.get(first(parts, 1));
        const number = first(parts, 2);
        return {
          fn: fn?.name || '(unknown)',
          ...(fn?.file ? { file: fn.file } : {}),
          ...(number > 0 ? { line: number } : {}),
        };
      });
    // A location with no line (no symbols) is named by its address: unknown code, never dropped silently.
    locations.set(first(inner, 1), frames.length > 0 ? frames : [{ fn: '(unknown)' }]);
  }
  const samples = top
    .filter((x) => x.field === 2 && x.data)
    .flatMap((s) => {
      const inner = fields(s.data!);
      const value = numbers(inner, 2)[chosen] ?? 0;
      if (value <= 0) return [];
      const stack = numbers(inner, 1).flatMap((id) => locations.get(id) ?? [{ fn: '(unknown)' }]);
      return stack.length === 0 ? [] : [{ stack, value }];
    });
  return {
    sampleTypes: types.map((t) => `${t.type}/${t.unit}`),
    chosen,
    profile: { kind, unit: unitOf(kind), samples },
  };
}
