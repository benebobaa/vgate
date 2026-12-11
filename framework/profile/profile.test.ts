/**
 * The profile model, its format readers (recorded real-format fixtures), the pprof codec, the diff, the flame graph and
 * the report (docs/resources.md, "Profiles"). Fixtures in ./fixtures, made from tiny invented programs:
 *
 *   shop.jfr                       JDK 21 (Corretto 21.0.7), `java -XX:StartFlightRecording=settings=<two events>` on a program
 *                                  (shop.Main, shop.OrderMapper) whose worker thread is named `worker-shop-notreal-secret-0042`;
 *                                  1.5 s; expected numbers cross-checked against `jfr print --json`. The thread name was
 *                                  recorded with a value shaped like a Stripe key and patched in the bytes to this same-length
 *                                  value (4 occurrences, in the string constant pool, each prefixed by its unchanged length), so
 *                                  that secret scanners do not flag a fixture; the parser test passes unchanged.
 *
 * The binary fixtures (the .jfr and .pb.gz files) are stored as `<name>.b64` (fixtures/load.ts): the release binary carries
 * the runtime's files as UTF-8 text.
 *   shop-go-cpu.pb.gz,
 *   shop-go-allocs.pb.gz           Go 1.27 `runtime/pprof` (StartCPUProfile, Lookup("allocs")) of a program with `mapOrders` and
 *                                  `checksum`, built with -trimpath; the binary's path in the mapping was rewritten to a
 *                                  same-length fake one; cross-checked against `go tool pprof -top`
 *   orders.cpuprofile,
 *   orders.heapprofile             Node 22.22 `--cpu-prof` and `--heap-prof` of orders.cjs (toDto, checksum); paths rewritten
 *   serve-hook.cpuprofile,
 *   serve-hook.heapprofile         Node 22.22 with NODE_OPTIONS=--cpu-prof --require=<vgate's hook> (framework/profile/capture.ts
 *                                  NODE_HOOK) on a server loop (serve.cjs), stopped with SIGTERM; paths rewritten, and the
 *                                  heap profile's per-sample `samples` array dropped to keep it small (the tree is kept)
 *   shop-pyspy.speedscope.json,
 *   shop-pyspy.raw.txt             NOT recorded: py-spy was not available on this machine. Written by hand from py-spy's
 *                                  documented speedscope and raw (collapsed stacks) output, with a thread name and a command
 *                                  line that carry a made-up secret, to prove they are dropped
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { fixture } from './fixtures/load.ts';
import type { ResourceFinding } from '../resources/types.ts';
import {
  byIncrease,
  describeEntry,
  diffProfiles,
  displayName,
  explanation,
  topDecreases,
  topIncreases,
  topTotals,
} from './diff.ts';
import { flameGraph } from './flame.ts';
import { parseJfr } from './jfr.ts';
import {
  mergeProfiles,
  scrubName,
  scrubProfile,
  subtractProfiles,
  totalOf,
  type Frame,
  type Profile,
} from './model.ts';
import { decodePprof, encodePprof } from './pprof.ts';
import { parseRaw, parseSpeedscope } from './pyspy.ts';
import { buildProfileReport, explainFindings } from './report.ts';
import { parseCpuProfile, parseHeapProfile } from './v8.ts';

const SECRET = 'shop-notreal-secret-0042';

const selfOf = (profile: Profile): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const s of profile.samples) out[s.stack[0].fn] = (out[s.stack[0].fn] ?? 0) + s.value;
  return out;
};

const cpu = (...stacks: Array<[number, ...string[]]>): Profile => ({
  kind: 'cpu',
  unit: 'samples',
  samples: stacks.map(([value, ...fns]) => ({
    value,
    stack: fns.map((fn): Frame => ({ fn, file: `${fn}.js`, line: 1 })),
  })),
});

describe('pprof', () => {
  it('round-trips a profile through the encoder and the decoder', () => {
    const profile = cpu([5, 'leaf', 'mid', 'root'], [2, 'other', 'root']);
    profile.samples[0].stack[0].line = 41;
    const decoded = decodePprof(encodePprof(profile), 'cpu');
    assert.deepEqual(decoded.sampleTypes, ['samples/count']);
    assert.deepEqual(decoded.profile.samples, profile.samples);
    const alloc = decodePprof(
      encodePprof({ kind: 'alloc', unit: 'bytes', samples: [{ stack: [{ fn: 'a' }], value: 4096 }] }),
      'alloc',
    );
    assert.deepEqual(alloc.sampleTypes, ['alloc_space/bytes']);
    assert.equal(totalOf(alloc.profile), 4096);
  });

  it('reads a real Go CPU profile (samples/count, cpu/nanoseconds)', () => {
    const go = decodePprof(fixture('shop-go-cpu.pb.gz'), 'cpu');
    assert.deepEqual(go.sampleTypes, ['samples/count', 'cpu/nanoseconds']);
    assert.equal(go.chosen, 0);
    // `go tool pprof -sample_index=samples -top`: 43 samples, main.checksum flat 13
    assert.equal(totalOf(go.profile), 43);
    assert.equal(selfOf(go.profile)['main.checksum'], 13);
    assert.ok(go.profile.samples.some((s) => s.stack.some((f) => f.fn === 'main.main' && f.file?.endsWith('main.go'))));
  });

  it('reads a real Go allocs profile by alloc_space, and its mapping path never gets in', () => {
    const go = decodePprof(fixture('shop-go-allocs.pb.gz'), 'alloc');
    assert.equal(go.sampleTypes[go.chosen], 'alloc_space/bytes');
    const self = selfOf(go.profile);
    const total = totalOf(go.profile);
    // `go tool pprof -sample_index=alloc_space -top`: main.mapOrders flat 24.75MB of 76.60MB
    assert.ok(Math.abs(self['main.mapOrders'] / total - 0.3231) < 0.001);
    assert.ok(Math.abs(total / 1e6 - 80.3) < 0.2);
    assert.doesNotMatch(JSON.stringify(go.profile), /\/opt\/|shop-bin/);
  });

  it('refuses what is not a pprof profile with a sentence', () => {
    assert.throws(
      () => decodePprof(Buffer.from('definitely not a profile'), 'cpu'),
      /not a pprof profile|declares no sample type/,
    );
    assert.throws(() => decodePprof(Buffer.from([0x1f, 0x8b, 1, 2, 3]), 'cpu'), /not valid gzip/);
    assert.throws(() => decodePprof(gzipSync(Buffer.alloc(0)), 'cpu'), /declares no sample type/);
  });
});

describe('JFR', () => {
  const jfr = parseJfr(fixture('shop.jfr'));

  it('reads the execution and allocation samples of a real recording, exactly as `jfr print` does', () => {
    assert.deepEqual(jfr.counts, { cpu: 108, alloc: 240, outsideWindow: 0 });
    assert.equal(totalOf(jfr.cpu), 108);
    assert.deepEqual(selfOf(jfr.cpu), {
      'java.lang.Integer.toUnsignedString0': 21,
      'shop.Main.checksum': 78,
      'java.lang.Integer.formatUnsignedInt': 2,
      'java.lang.AbstractStringBuilder.ensureCapacityInternal': 7,
    });
    assert.equal(totalOf(jfr.alloc), 1539158328);
    assert.equal(selfOf(jfr.alloc)['shop.OrderMapper.toDto'], 8371784);
    assert.equal(selfOf(jfr.alloc)['java.lang.Integer.toUnsignedString0'], 737424512);
  });

  it('names frames as package.Class.method with the file derived from the class and the line', () => {
    const frames = jfr.cpu.samples.find((s) => s.stack.some((f) => f.fn === 'shop.OrderMapper.toDto'))!.stack;
    assert.deepEqual(
      frames.find((f) => f.fn === 'shop.OrderMapper.toDto'),
      {
        fn: 'shop.OrderMapper.toDto',
        file: 'OrderMapper.java',
        line: 15,
      },
    );
    // a hidden lambda class carries an address and a serial that differ per run: dropped, so sides match
    assert.ok(frames.some((f) => f.fn === 'shop.Main$$Lambda.run' && f.file === 'Main.java'));
    assert.ok(!JSON.stringify(jfr).includes('0x0000'));
  });

  it('keeps only events inside the time window (epoch ms), and counts the rest', () => {
    const none = parseJfr(fixture('shop.jfr'), { window: { fromMs: 0, toMs: 1000 } });
    assert.deepEqual(none.counts, { cpu: 0, alloc: 0, outsideWindow: 348 });
    const all = parseJfr(fixture('shop.jfr'), { window: { fromMs: 1_796_926_000_000, toMs: 1_796_926_999_999 } });
    assert.equal(all.counts.cpu, 108);
    // the first half of the second the recording started in holds fewer events than the whole
    const half = parseJfr(fixture('shop.jfr'), { window: { fromMs: 1_796_926_383_474, toMs: 1_796_926_384_100 } });
    assert.ok(half.counts.cpu > 0 && half.counts.cpu < 108, String(half.counts.cpu));
  });

  it('never copies a thread name: the recording holds one with a secret, the output does not', () => {
    assert.ok(fixture('shop.jfr').includes(SECRET), 'the fixture really holds the thread name');
    const out =
      JSON.stringify(jfr) + encodePprof(jfr.cpu).toString('latin1') + encodePprof(jfr.alloc).toString('latin1');
    assert.ok(!out.includes(SECRET) && !out.includes('worker-'));
    const report = buildProfileReport({
      settings: { runtime: 'jvm', cpu: true, alloc: true },
      base: { cpu: jfr.cpu, alloc: jfr.alloc, calls: 10 },
      head: { cpu: jfr.cpu, alloc: jfr.alloc, calls: 10 },
      notes: [],
      secrets: [],
    });
    for (const f of report.files) assert.ok(!Buffer.from(f.content).toString('latin1').includes(SECRET), f.path);
  });

  it('refuses a file that is not a usable recording, with a sentence', () => {
    assert.throws(() => parseJfr(Buffer.from('nope')), /chunk header/);
    assert.throws(() => parseJfr(Buffer.alloc(100)), /not a Flight Recorder recording/);
    const real = fixture('shop.jfr');
    assert.throws(() => parseJfr(real.subarray(0, 5000)), /cut off/);
    const uncompressed = Buffer.from(real);
    uncompressed.writeInt32BE(0, 64);
    assert.throws(() => parseJfr(uncompressed), /compressed integers/);
    assert.throws(() => parseJfr(real, { maxBytes: 1000 }), /more than the 1000 read/);
    const damaged = Buffer.from(real);
    damaged.fill(0xff, 70, 400);
    assert.throws(() => parseJfr(damaged));
  });
});

describe('V8 profiles', () => {
  it('reads a real .cpuprofile: self time by function, (idle) dropped, lines 1-based', () => {
    const p = parseCpuProfile(fixture('orders.cpuprofile').toString('utf8'));
    const self = selfOf(p);
    assert.ok(self.checksum > self.toDto && self.toDto > 30, JSON.stringify(self));
    const frame = p.samples.flatMap((s) => s.stack).find((f) => f.fn === 'toDto')!;
    assert.deepEqual(frame, { fn: 'toDto', file: '/app/orders.cjs', line: 2 });
    assert.ok(!('(idle)' in self) && !('(root)' in self));
  });

  it('reads the allocation profile the hook captured: the churn --heap-prof alone misses', () => {
    const hook = selfOf(parseHeapProfile(fixture('serve-hook.heapprofile').toString('utf8')));
    const native = selfOf(parseHeapProfile(fixture('orders.heapprofile').toString('utf8')));
    const top = (m: Record<string, number>) => Object.entries(m).sort((a, b) => b[1] - a[1])[0][0];
    assert.equal(top(hook), 'toDto');
    assert.ok(hook.toDto > 10_000_000);
    // --heap-prof reports only objects still alive at exit: toDto's garbage is gone from it
    assert.notEqual(top(native), 'toDto');
    const cpuHook = selfOf(parseCpuProfile(fixture('serve-hook.cpuprofile').toString('utf8')));
    assert.ok(cpuHook.toDto > cpuHook.checksum, JSON.stringify(cpuHook));
  });

  it('refuses what is not a profile', () => {
    assert.throws(() => parseCpuProfile('nope'), /not JSON/);
    assert.throws(() => parseCpuProfile('{"x":1}'), /no `nodes`/);
    assert.throws(() => parseHeapProfile('{"x":1}'), /no `head`/);
    assert.deepEqual(parseCpuProfile('{"nodes":[],"samples":[]}').samples, []);
  });
});

describe('py-spy output', () => {
  it('reads speedscope: frames root to leaf, one sample per weight, the thread name dropped', () => {
    const p = parseSpeedscope(fixture('shop-pyspy.speedscope.json').toString('utf8'));
    assert.equal(totalOf(p), 5);
    assert.deepEqual(selfOf(p), { to_dto: 3, checksum: 1, handle_order: 1 });
    assert.deepEqual(p.samples[0].stack[0], { fn: 'to_dto', file: 'app/mapper.py', line: 41 });
    assert.ok(!JSON.stringify(p).includes(SECRET));
  });

  it('reads raw stacks and drops the process (command line) and thread pseudo frames', () => {
    const text = fixture('shop-pyspy.raw.txt').toString('utf8');
    assert.ok(text.includes(SECRET));
    const p = parseRaw(text);
    assert.deepEqual(selfOf(p), { to_dto: 3, checksum: 1, handle_order: 1 });
    assert.ok(!JSON.stringify(p).includes(SECRET) && !JSON.stringify(p).includes('gunicorn'));
  });

  it('refuses an evented profile and a file that is not speedscope', () => {
    assert.throws(() => parseSpeedscope('{"shared":{"frames":[]},"profiles":[{"type":"evented"}]}'), /evented/);
    assert.throws(() => parseSpeedscope('[]'), /not a speedscope/);
    assert.throws(() => parseSpeedscope('x'), /not JSON/);
  });
});

describe('the model', () => {
  it('merges, subtracts and scrubs', () => {
    const a = cpu([2, 'f', 'r'], [1, 'g', 'r']);
    const b = cpu([3, 'f', 'r']);
    assert.deepEqual(
      mergeProfiles('cpu', [a, b]).samples.map((s) => s.value),
      [5, 1],
    );
    assert.deepEqual(
      subtractProfiles(mergeProfiles('cpu', [a, b]), a).samples.map((s) => s.value),
      [3],
    );
    assert.equal(subtractProfiles(a, mergeProfiles('cpu', [a, b])).samples.length, 0);
    // pprof keeps one sample per allocation size for the same stack: both sides are summed per stack first
    const twoSizes = cpu([4, 'f', 'r'], [6, 'f', 'r']);
    assert.equal(subtractProfiles(twoSizes, twoSizes).samples.length, 0);
    assert.deepEqual(
      subtractProfiles(cpu([10, 'f', 'r']), cpu([4, 'f', 'r'])).samples.map((x) => x.value),
      [6],
    );
    assert.equal(scrubName(`handler_${SECRET}\u0000x`, [SECRET]), 'handler_*** x');
    assert.equal(scrubName('x'.repeat(400)).length, 303);
    const scrubbed = scrubProfile(cpu([1, `f_${SECRET}`, 'r']), [SECRET]);
    assert.equal(scrubbed.samples[0].stack[0].fn, 'f_***');
    assert.equal(scrubbed.samples[0].stack[0].file, 'f_***.js');
    const many = scrubProfile(cpu(...Array.from({ length: 50 }, (_, i): [number, string] => [i + 1, `f${i}`])), [], 10);
    assert.equal(many.samples.length, 11);
    assert.equal(many.samples.at(-1)!.stack[0].fn, '(other)');
    assert.equal(
      totalOf(many),
      totalOf(cpu(...Array.from({ length: 50 }, (_, i): [number, string] => [i + 1, `f${i}`]))),
    );
  });
});

describe('the diff', () => {
  const base = cpu([60, 'checksum', 'handle'], [40, 'format', 'handle']);
  const head = cpu([60, 'checksum', 'handle'], [40, 'format', 'handle'], [50, 'toDto', 'handle']);

  it('names the function that got more expensive first, per call and as a share of the base call', () => {
    const diff = diffProfiles(base, head, { base: 10, head: 10 });
    assert.equal(diff.normalised, true);
    assert.deepEqual(diff.perCall, { base: 10, head: 15 });
    const [first] = diff.entries;
    assert.equal(first.fn, 'toDto');
    assert.equal(first.new, true);
    assert.equal(first.self.base, 0);
    assert.equal(first.self.head, 5);
    assert.equal(first.self.sharePct, 50);
    assert.equal(first.total.change, 5);
    assert.equal(first.significant, true);
    // handle's own cost is unchanged but its total grew by what toDto added
    const handle = diff.entries.find((e) => e.fn === 'handle')!;
    assert.equal(handle.self.change, 0);
    assert.equal(handle.total.change, 5);
    assert.deepEqual(
      topTotals(diff).map((e) => e.fn),
      ['toDto', 'handle'],
    );
    assert.deepEqual(
      topIncreases(diff).map((e) => e.fn),
      ['toDto'],
    );
  });

  it('is per call: a side that ran twice the calls is not punished, and a few more calls change nothing', () => {
    const twice = cpu([120, 'checksum', 'handle'], [80, 'format', 'handle']);
    assert.deepEqual(diffProfiles(base, twice, { base: 10, head: 20 }).entries, []);
    const slightly = diffProfiles(base, cpu([66, 'checksum', 'handle'], [44, 'format', 'handle']), {
      base: 10,
      head: 11,
    });
    assert.deepEqual(slightly.entries, []);
    const raw = diffProfiles(base, twice, { base: 0, head: 20 });
    assert.equal(raw.normalised, false);
    assert.equal(raw.entries[0].self.change, 60);
  });

  it('orders by self increase, then total, then name; decreases are listed apart', () => {
    const b = cpu([10, 'a', 'r'], [10, 'b', 'r'], [10, 'c', 'r'], [30, 'd', 'r']);
    const h = cpu([20, 'a', 'r'], [20, 'b', 'r'], [20, 'c', 'r'], [10, 'd', 'r']);
    const diff = diffProfiles(b, h, { base: 1, head: 1 });
    // ties on self increase (a, b, c: +10 each) fall back to name; the decrease (d) comes last
    assert.deepEqual(
      diff.entries.map((e) => e.fn).filter((f) => f !== 'r'),
      ['a', 'b', 'c', 'd'],
    );
    assert.deepEqual(
      topIncreases(diff).map((e) => e.fn),
      ['a', 'b', 'c'],
    );
    assert.deepEqual(
      topDecreases(diff).map((e) => e.fn),
      ['d'],
    );
    const sorted = [...diff.entries].sort(byIncrease);
    assert.deepEqual(sorted, diff.entries);
  });

  it('does not call noise an explanation: a small share or a handful of samples is not significant', () => {
    const b = cpu([1000, 'work', 'r']);
    const h = cpu([1000, 'work', 'r'], [5, 'tiny', 'r'], [2, 'few', 'r']);
    const diff = diffProfiles(b, h, { base: 1, head: 1 });
    assert.equal(diff.entries.find((e) => e.fn === 'tiny')!.significant, false);
    assert.equal(diff.entries.find((e) => e.fn === 'few')!.significant, false);
    assert.deepEqual(explanation(diff, 'node'), []);
    const big = diffProfiles(b, cpu([1000, 'work', 'r'], [200, 'new', 'r']), { base: 1, head: 1 });
    assert.equal(big.entries[0].significant, true);
    // allocation has no sample-count floor, only the share
    const al = (v: number): Profile => ({
      kind: 'alloc',
      unit: 'bytes',
      samples: [{ stack: [{ fn: 'x' }, { fn: 'r' }], value: v }],
    });
    assert.equal(diffProfiles(al(1000), al(1100), { base: 1, head: 1 }).entries[0].significant, true);
  });

  it('describes an entry the way a reviewer reads it', () => {
    const jvm: Profile = {
      kind: 'cpu',
      unit: 'samples',
      samples: [
        {
          value: 28,
          stack: [
            { fn: 'shop.OrderMapper.toDto', file: 'OrderMapper.java', line: 41 },
            { fn: 'shop.Api.get', file: 'Api.java', line: 3 },
          ],
        },
      ],
    };
    const b: Profile = {
      ...jvm,
      samples: [{ value: 100, stack: [{ fn: 'shop.Api.get', file: 'Api.java', line: 3 }] }],
    };
    const diff = diffProfiles(b, jvm, { base: 1, head: 1 });
    assert.equal(
      describeEntry(diff.entries[0], 'cpu', 'jvm'),
      '+28% CPU share: OrderMapper.toDto (OrderMapper.java:41) (new)',
    );
    assert.equal(
      describeEntry(diff.entries[0], 'alloc', 'node'),
      '+28% allocation share: shop.OrderMapper.toDto (OrderMapper.java:41) (new)',
    );
    assert.equal(displayName('java.util.Arrays.copyOf', 'jvm'), 'Arrays.copyOf');
    assert.equal(displayName('main.mapOrders', 'go'), 'main.mapOrders');
    assert.equal(displayName('toDto', 'jvm'), 'toDto');
  });
});

describe('the flame graph', () => {
  it('is one self-contained file: no script, no external resource, names escaped', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const html = flameGraph({
      kind: 'cpu',
      title: 'CPU <b>',
      base: cpu([10, 'a', 'root']),
      head: {
        ...cpu([30, evil, 'root']),
        samples: [{ value: 30, stack: [{ fn: evil, file: 'x"y.js' }, { fn: 'root' }] }],
      },
      calls: { base: 1, head: 1 },
    });
    assert.match(html, /^<!doctype html>/);
    assert.ok(
      !/<script|<link|<iframe|<img|<a |https?:\/\/(?!www\.w3\.org\/2000\/svg)/i.test(html),
      'nothing external or executable',
    );
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(html.includes('rgb(235,'), 'red where the head spends more');
    assert.ok(html.includes('<svg'));
  });

  it('shades red for more and blue for less', () => {
    const html = flameGraph({
      kind: 'alloc',
      title: 't',
      base: {
        kind: 'alloc',
        unit: 'bytes',
        samples: [
          { value: 100, stack: [{ fn: 'down' }, { fn: 'root' }] },
          { value: 10, stack: [{ fn: 'up' }, { fn: 'root' }] },
        ],
      },
      head: {
        kind: 'alloc',
        unit: 'bytes',
        samples: [
          { value: 40, stack: [{ fn: 'down' }, { fn: 'root' }] },
          { value: 100, stack: [{ fn: 'up' }, { fn: 'root' }] },
        ],
      },
      calls: { base: 0, head: 0 },
    });
    assert.match(html, /<title>down: [^<]*\(-/);
    assert.match(html, /fill="rgb\(\d+,\d+,235\)"/);
    assert.match(html, /fill="rgb\(235,\d+,\d+\)"/);
  });
});

describe('the report', () => {
  const settings = { runtime: 'jvm', cpu: true, alloc: true } as const;
  const side = (toDto: number, calls: number) => ({
    cpu: cpu([60, 'checksum', 'handle'], [toDto, 'toDto', 'handle']),
    alloc: {
      kind: 'alloc',
      unit: 'bytes',
      samples: [{ value: toDto * 1000, stack: [{ fn: 'toDto' }, { fn: 'handle' }] }],
    } as Profile,
    calls,
  });

  it('writes the diff, a flame graph and a pprof per side and kind, and lists them', () => {
    const out = buildProfileReport({ settings, base: side(10, 10), head: side(50, 10), notes: [], secrets: [] });
    assert.equal(out.facts.status, 'compared');
    assert.deepEqual(out.facts.calls, { base: 10, head: 10 });
    assert.equal(out.facts.cpu?.top[0].fn, 'toDto');
    assert.equal(out.facts.alloc?.top[0].fn, 'toDto');
    assert.deepEqual(out.files.map((f) => f.path).sort(), [
      'resources/flame-alloc.html',
      'resources/flame-cpu.html',
      'resources/profile-base-alloc.pb.gz',
      'resources/profile-base-cpu.pb.gz',
      'resources/profile-diff.json',
      'resources/profile-head-alloc.pb.gz',
      'resources/profile-head-cpu.pb.gz',
    ]);
    assert.deepEqual([...out.facts.files].sort(), out.files.map((f) => f.path).sort());
    const diff = JSON.parse(out.files.find((f) => f.path.endsWith('profile-diff.json'))!.content as string) as {
      schema: string;
      cpu: { topIncreases: Array<{ fn: string }>; entries: unknown[] };
    };
    assert.equal(diff.schema, 'vgate.profile-diff/1');
    assert.equal(diff.cpu.topIncreases[0].fn, 'toDto');
    // the pprof of a side decodes back to its profile
    const pb = out.files.find((f) => f.path === 'resources/profile-head-cpu.pb.gz')!;
    assert.equal(totalOf(decodePprof(pb.content as Buffer, 'cpu').profile), 110);
    assert.ok(
      out.facts.notes.some((n) => /sample/.test(n)),
      'the limits are in the facts',
    );
  });

  it('keeps at most 20 entries per kind in the facts, and the whole diff in the file', () => {
    const many = (n: number): Profile =>
      cpu(...Array.from({ length: 60 }, (_, i): [number, string, string] => [n + i, `f${i}`, 'root']));
    const out = buildProfileReport({
      settings: { runtime: 'node', cpu: true, alloc: false },
      base: { cpu: many(100), calls: 1 },
      head: { cpu: many(200), calls: 1 },
      notes: [],
      secrets: [],
    });
    assert.equal(out.facts.cpu?.top.length, 20);
    const file = JSON.parse(out.files.find((f) => f.path.endsWith('.json'))!.content as string) as {
      cpu: { entries: unknown[] };
    };
    assert.ok(file.cpu.entries.length >= 60);
  });

  it('masks secrets in every name of every file', () => {
    const leaky = cpu([30, `fn_${SECRET}`, 'handle']);
    const out = buildProfileReport({
      settings: { runtime: 'node', cpu: true, alloc: false },
      base: { cpu: cpu([10, 'x', 'handle']), calls: 1 },
      head: { cpu: leaky, calls: 1 },
      notes: [],
      secrets: [SECRET],
    });
    for (const f of out.files) {
      const text = f.path.endsWith('.gz')
        ? Buffer.from(JSON.stringify(decodePprof(f.content as Buffer, 'cpu').profile))
        : Buffer.from(f.content);
      assert.ok(!text.toString('latin1').includes(SECRET), f.path);
    }
  });

  it('a capture that failed is a note: one side missing, or nothing captured, never an error', () => {
    const one = buildProfileReport({
      settings,
      base: side(10, 10),
      head: { calls: 10 },
      notes: ['head: boom'],
      secrets: [],
    });
    assert.equal(one.facts.status, 'not-captured');
    assert.deepEqual(one.files, []);
    assert.ok(one.facts.notes.includes('head: boom'));
    assert.ok(one.facts.notes.some((n) => /no CPU profile of the change/.test(n)));
    const half = buildProfileReport({
      settings,
      base: side(10, 10),
      head: { cpu: side(50, 10).cpu, calls: 10 },
      notes: [],
      secrets: [],
    });
    assert.equal(half.facts.status, 'partial');
    assert.ok(half.facts.cpu && !half.facts.alloc);
    const nothing = buildProfileReport({ settings, notes: ['the app did not start'], secrets: [] });
    assert.equal(nothing.facts.status, 'not-captured');
    const noCalls = buildProfileReport({ settings, base: side(10, 0), head: side(50, 0), notes: [], secrets: [] });
    assert.ok(noCalls.facts.notes.some((n) => /not per call/.test(n)));
    assert.equal(noCalls.facts.cpu?.normalised, false);
  });
});

describe('explainFindings', () => {
  const diffs = buildProfileReport({
    settings: { runtime: 'jvm', cpu: true, alloc: true },
    base: {
      cpu: cpu([60, 'checksum', 'handle']),
      alloc: { kind: 'alloc', unit: 'bytes', samples: [{ value: 1000, stack: [{ fn: 'm' }, { fn: 'handle' }] }] },
      calls: 10,
    },
    head: {
      cpu: cpu([60, 'checksum', 'handle'], [30, 'shop.OrderMapper.toDto', 'handle']),
      alloc: {
        kind: 'alloc',
        unit: 'bytes',
        samples: [
          { value: 1000, stack: [{ fn: 'm' }, { fn: 'handle' }] },
          { value: 9000, stack: [{ fn: 'shop.OrderMapper.toDto' }, { fn: 'handle' }] },
        ],
      },
      calls: 10,
    },
    notes: [],
    secrets: [],
  }).diffs;
  const f = (
    signal: ResourceFinding['signal'],
    kind: ResourceFinding['kind'],
    severity: ResourceFinding['severity'] = 'approve',
  ): ResourceFinding => ({
    signal,
    kind,
    severity,
    detail: `${signal} ${kind}`,
  });

  it('adds explainedBy to latency, CPU and memory regressions and ceilings, and nothing else', () => {
    const findings = [
      f('latency', 'regression'),
      f('latency', 'ceiling', 'block'),
      f('cpu', 'regression'),
      f('memory', 'regression'),
      f('memory', 'ceiling', 'block'),
      f('memory', 'leak', 'block'),
      f('fds', 'leak', 'block'),
      f('queries', 'regression', 'block'),
      f('latency', 'improvement', 'note'),
    ];
    const out = explainFindings(findings, diffs, 'jvm');
    assert.deepEqual(
      out.map((x) => x.explainedBy !== undefined),
      [true, true, true, true, true, false, false, false, false],
    );
    assert.deepEqual(out[0].explainedBy, [
      '+50% CPU share: OrderMapper.toDto (OrderMapper.java:1) (new)'.replace(
        'OrderMapper.java:1',
        'shop.OrderMapper.toDto.js:1',
      ),
    ]);
    assert.match(out[3].explainedBy![0], /^\+900% allocation share: OrderMapper\.toDto/);
    // verdict-bearing fields are untouched
    for (let i = 0; i < findings.length; i++)
      assert.deepEqual({ ...out[i], explainedBy: undefined }, { ...findings[i], explainedBy: undefined });
    assert.equal(findings[0].explainedBy, undefined, 'the input is not modified');
  });

  it('leaves a finding alone when its kind of profile was not captured or says nothing', () => {
    assert.deepEqual(explainFindings([f('cpu', 'regression')], {}, 'jvm'), [f('cpu', 'regression')]);
    assert.deepEqual(explainFindings([f('memory', 'regression')], { cpu: diffs.cpu }, 'jvm'), [
      f('memory', 'regression'),
    ]);
  });
});
