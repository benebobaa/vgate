/**
 * Round-2 hardening of the gRPC stub (docs/grpc.md): each test names the way the stub was wrong before.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import * as grpc from '@grpc/grpc-js';
import protobuf from 'protobufjs';
import type { GrpcStubDependency } from '../deps/legacy-config.ts';
import { grpcStubViolations, MAX_DELAY_MS } from './expectation.ts';
import { messageMatches } from './matching.ts';
import {
  buildFieldLookup,
  decodeAndValidateWireMessage,
  encodeMessage,
  inspectWireMessage,
  ProtoContract,
  validateMessage,
} from './proto.ts';
import { REDACTED } from './redact.ts';
import { startGrpcSimulator, type RunningGrpcSimulator } from './sim/admin.ts';
import { GrpcStub, StubViolation, withGrpcStubs } from './stub.ts';
import { fromWireJson, roundTrip, toWireJson } from './wire-json.ts';

const TESTDATA_DEPS = resolve(import.meta.dirname, 'testdata/deps');
const LEDGER_PROTO = resolve(TESTDATA_DEPS, 'ledger/ledger.proto');
const DEBIT = 'acme.ledger.v1.Ledger/Debit';
const HEALTH = 'acme.ledger.v1.Ledger/Health';

const contract = ProtoContract.load(LEDGER_PROTO, { rootDir: TESTDATA_DEPS });
const debit = contract.method(DEBIT)!;

const tmp = mkdtempSync(join(tmpdir(), 'vgate-grpc-hardening-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
let counter = 0;
/** A temp proto file (and its directory as the deps sandbox). */
function protoFile(source: string): { file: string; dir: string } {
  counter += 1;
  const dir = join(tmp, `p${counter}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'x.proto');
  writeFileSync(file, source);
  return { file, dir };
}

function unary(address: string, path: string, body: Buffer, metadata = new grpc.Metadata()) {
  const client = new grpc.Client(address, grpc.credentials.createInsecure());
  return new Promise<{ ok: true; body: Buffer } | { ok: false; err: grpc.ServiceError }>((done) => {
    client.makeUnaryRequest(
      path,
      (v: Buffer) => v,
      (v: Buffer) => v,
      body,
      metadata,
      {},
      (err, response) => {
        client.close();
        done(err ? { ok: false, err } : { ok: true, body: response ?? Buffer.alloc(0) });
      },
    );
  });
}

async function withSim<T>(
  fn: (ctx: {
    sim: RunningGrpcSimulator;
    dep: GrpcStubDependency;
    address: string;
    open: () => Promise<GrpcStub>;
  }) => Promise<T>,
  proto = LEDGER_PROTO,
  root = TESTDATA_DEPS,
): Promise<T> {
  const sim = await startGrpcSimulator({ contract: proto, rootDir: root });
  const dep: GrpcStubDependency = { kind: 'grpc-stub', adminUrl: sim.adminUrl, contract: proto, depsDir: root };
  try {
    return await fn({ sim, dep, address: `${sim.host}:${sim.grpcPort}`, open: () => GrpcStub.open('ledger', dep) });
  } finally {
    await sim.close();
  }
}

describe('reserved metadata keys (a user key must not overwrite grpc-status and friends)', () => {
  const REQ = { account_id: 'a' };
  it('refuses grpc-*, content-type, te, user-agent, host and hop-by-hop keys in every outgoing metadata, on the test side', () => {
    const reserved = [
      'grpc-status',
      'grpc-message',
      'grpc-status-details-bin',
      'grpc-encoding',
      'GRPC-Status',
      'content-type',
      'te',
      'user-agent',
      'host',
      'connection',
      'transfer-encoding',
    ];
    for (const key of reserved) {
      const value = key.endsWith('-bin') ? Buffer.from('x') : '99';
      for (const where of ['responseMetadata', 'trailingMetadata'] as const) {
        const out = grpcStubViolations(contract, DEBIT, {
          request: REQ,
          reply: { entry_id: 'e' },
          [where]: { [key]: value },
        });
        assert.match(out.join('\n'), new RegExp(`${where} key "${key}" is reserved`), `${where} ${key}`);
      }
      const err = grpcStubViolations(contract, DEBIT, {
        request: REQ,
        error: { status: 'NOT_FOUND', metadata: { [key]: value } },
      });
      assert.match(err.join('\n'), new RegExp(`error\\.metadata key "${key}" is reserved`), `error ${key}`);
    }
    const trailing = grpcStubViolations(contract, 'acme.ledger.v1.Ledger/StreamEntries', {
      request: REQ,
      reply: [],
      trailingStatus: { status: 'ABORTED', metadata: { 'grpc-status': '0' } },
    });
    assert.match(trailing.join('\n'), /trailingStatus\.metadata key "grpc-status" is reserved/);
    assert.deepEqual(
      grpcStubViolations(contract, DEBIT, {
        request: REQ,
        error: { status: 'NOT_FOUND', metadata: { 'x-error-domain': 'ledger', 'x-trace-bin': Buffer.from('t') } },
      }),
      [],
    );
  });

  it('refuses them in the simulator too, whatever the sender checked, so the client sees the real status', async () => {
    await withSim(async ({ sim }) => {
      const post = async (body: unknown) =>
        fetch(`${sim.adminUrl}/__admin/expectations`, { method: 'POST', body: JSON.stringify(body) });
      const refused = await post({
        owner: 'o',
        method: DEBIT,
        request: { account_id: 'p1' },
        error: { status: 'NOT_FOUND', message: 'no account', metadata: { 'grpc-status': '99' } },
      });
      assert.equal(refused.status, 422);
      assert.match(await refused.text(), /is reserved/);
      const flipped = await post({
        owner: 'o',
        method: DEBIT,
        request: { account_id: 'p1b' },
        error: { status: 'UNAVAILABLE' },
        trailingMetadata: { 'grpc-status': '0' },
      });
      assert.equal(flipped.status, 422);
      const encoding = await post({
        owner: 'o',
        method: DEBIT,
        request: { account_id: 'p1c' },
        reply: { entry_id: 'e' },
        responseMetadata: { 'content-type': 'application/json', 'grpc-encoding': 'gzip' },
      });
      assert.equal(encoding.status, 422);
    });
  });
});

describe("an expectation with no request matcher would answer other tests' calls", () => {
  it('refuses an empty request, an omitted one and one holding nothing, with the ISO wording, on both sides', async () => {
    for (const request of [undefined, {}, { amount: {} }, { tags: [] }, { labels: {} }]) {
      const out = grpcStubViolations(contract, DEBIT, { request, reply: { entry_id: 'e' } });
      assert.match(
        out.join('\n'),
        /request is empty: a stub must match on a value this test made unique, or it answers other tests too/,
      );
    }
    assert.deepEqual(
      grpcStubViolations(contract, DEBIT, { request: { amount: { units: 1 } }, reply: { entry_id: 'e' } }),
      [],
    );
    await withSim(async ({ sim }) => {
      const res = await fetch(`${sim.adminUrl}/__admin/expectations`, {
        method: 'POST',
        body: JSON.stringify({ owner: 'o', method: DEBIT, reply: { entry_id: 'catch-all' } }),
      });
      assert.equal(res.status, 422);
      assert.match(await res.text(), /answers other tests too/);
    });
  });

  it('asks a method whose input has no fields (google.protobuf.Empty) for a non-empty metadata matcher instead', () => {
    const out = grpcStubViolations(contract, HEALTH, { reply: { status: 'SERVING' } });
    assert.match(out.join('\n'), /has no fields to match on, so metadata is empty/);
    assert.match(
      grpcStubViolations(contract, HEALTH, { metadata: {}, reply: { status: 'SERVING' } }).join('\n'),
      /metadata is empty/,
    );
    assert.deepEqual(
      grpcStubViolations(contract, HEALTH, { metadata: { 'x-test-id': 't1' }, reply: { status: 'SERVING' } }),
      [],
    );
  });

  it("so B's catch-all can no longer answer A's buggy call: A fails", async () => {
    await withSim(async ({ address, open }) => {
      const a = await open();
      const b = await open();
      await a.on(DEBIT, {
        request: { account_id: 'acct-A', amount: { units: 100 } },
        error: { status: 'UNAVAILABLE' },
      });
      await assert.rejects(
        () => b.on(DEBIT, { request: {}, reply: { entry_id: 'from-B' } }),
        /answers other tests too/,
      );
      const wrong = await unary(
        address,
        debit.grpcPath,
        encodeMessage(debit.requestType, { account_id: 'acct-A', amount: { units: 999 } }),
      );
      assert.equal(wrong.ok, false, 'nothing answered the call');
      await assert.rejects(() => a.cleanup(), /unmatched-request/);
    });
  });
});

describe('a violation is never filed under a guessed session', () => {
  it('an unknown-field request fails every open session, not only the one whose matcher decodes best', async () => {
    await withSim(async ({ address, open }) => {
      const a = await open();
      const b = await open();
      await a.on(DEBIT, { request: { account_id: 'acct-A' }, reply: { entry_id: 'a' } });
      await b.on(DEBIT, { request: { account_id: 'acct-B' }, reply: { entry_id: 'b' } });
      // A's call: a known field plus an unknown one (number 99).
      const writer = new protobuf.Writer();
      writer.uint32((99 << 3) | 2).string('x');
      const body = Buffer.concat([
        encodeMessage(debit.requestType, { account_id: 'acct-A' }),
        Buffer.from(writer.finish()),
      ]);
      const res = await unary(address, debit.grpcPath, body);
      assert.equal(res.ok, false);
      await assert.rejects(
        () => a.cleanup(),
        (e: unknown) => e instanceof StubViolation && /unknown protobuf field number 99/.test(e.message),
      );
      await assert.rejects(
        () => b.cleanup(),
        (e: unknown) => e instanceof StubViolation && /unknown protobuf field number 99/.test(e.message),
      );
    });
  });
});

describe('field presence and defaults in request matching', () => {
  const { file, dir } = protoFile(`syntax = "proto2";
package p2;
message Req { required string id = 1; optional int32 code = 2 [default = 7]; optional string note = 3; }
message Res { optional string ok = 1; }
service S { rpc Do (Req) returns (Res); }
`);
  const p2 = ProtoContract.load(file, { rootDir: dir });
  const type = p2.method('p2.S/Do')!.requestType;

  it('an absent proto2 field with presence matches nothing, not its type zero and not its own default', () => {
    assert.equal(
      messageMatches(type, { id: 'x' }, { code: 0 }),
      false,
      '{code: 0} matched an absent field whose default is 7',
    );
    assert.equal(
      messageMatches(type, { id: 'x' }, { code: 7 }),
      false,
      'presence: absent is absent, even at the default',
    );
    assert.equal(messageMatches(type, { id: 'x' }, { note: '' }), false);
    assert.equal(messageMatches(type, { id: 'x', code: 0 }, { code: 0 }), true, 'an explicit 0 is present and matches');
    assert.equal(messageMatches(type, { id: 'x', code: 7 }, { code: 7 }), true);
  });

  it('a proto3 field with implicit presence still reads as its zero value when absent', () => {
    const list = contract.method('acme.ledger.v1.Ledger/StreamEntries')!.requestType;
    assert.equal(messageMatches(list, { account_id: 'a' }, { limit: 0 }), true);
    assert.equal(messageMatches(list, { account_id: 'a' }, { limit: 5 }), false);
    const debitType = debit.requestType;
    assert.equal(
      messageMatches(debitType, { account_id: 'a' }, { reference: '' }),
      false,
      'proto3 optional has presence',
    );
  });

  it('end to end through the simulator: {code: 0} does not answer a call that omitted code', async () => {
    await withSim(
      async ({ address, open }) => {
        const stub = await open();
        await stub.on('p2.S/Do', { request: { id: 'x', code: 0 }, reply: { ok: 'matched-code-0' } });
        const res = await unary(address, '/p2.S/Do', encodeMessage(type, { id: 'x' }));
        assert.equal(res.ok, false);
        await assert.rejects(() => stub.cleanup(), /unmatched-request/);
      },
      file,
      dir,
    );
  });
});

describe('one expectation cannot crash the shared simulator', () => {
  it('refuses a metadata value with a newline or a character outside printable ASCII at registration', () => {
    const req = { account_id: 'a' };
    for (const bad of ['line\nbreak', 'tab\there', 'café', 'nul\u0000']) {
      const out = grpcStubViolations(contract, DEBIT, {
        request: req,
        reply: { entry_id: 'e' },
        responseMetadata: { 'x-a': bad },
      });
      assert.match(out.join('\n'), /characters outside printable ASCII/, JSON.stringify(bad));
    }
    assert.deepEqual(
      grpcStubViolations(contract, DEBIT, {
        request: req,
        reply: { entry_id: 'e' },
        responseMetadata: { 'x-a': 'plain ~ ok' },
      }),
      [],
    );
  });

  it('survives a handler that throws: INTERNAL for that call, a handler-error in the journal, the next call served', async () => {
    await withSim(async ({ sim, address, open }) => {
      const stub = await open();
      await stub.on(DEBIT, {
        request: { account_id: 'boom' },
        responseMetadata: { 'x-a': '1' },
        reply: { entry_id: 'e1' },
      });
      await stub.on(DEBIT, { request: { account_id: 'fine' }, reply: { entry_id: 'e2' } });
      // What an old validation let through: a value Metadata.set throws on when the call arrives.
      (
        sim.server as unknown as { expectations: Array<{ responseMetadata?: Record<string, string> }> }
      ).expectations[0].responseMetadata = {
        'x-a': 'line\nbreak',
      };
      const boom = await unary(address, debit.grpcPath, encodeMessage(debit.requestType, { account_id: 'boom' }));
      assert.equal(boom.ok, false);
      if (!boom.ok) assert.equal(boom.err.code, grpc.status.INTERNAL);
      const fine = await unary(address, debit.grpcPath, encodeMessage(debit.requestType, { account_id: 'fine' }));
      assert.equal(fine.ok, true, 'the simulator is still up and answering');
      await assert.rejects(() => stub.cleanup(), /handler-error/);
    });
  });
});

describe('tagged JSON reads application data as data', () => {
  it("does not read an application's {$bytes}, {$bigint} or {$regex} shapes as tags", () => {
    for (const value of [
      { labels: { $bytes: 'aGk=' } },
      { labels: { $bigint: '5' } },
      { labels: { $regex: 'a', $flags: '' } },
      { labels: { $number: 'NaN' } },
      { labels: { $$bytes: 'x', $: 'y' } },
    ]) {
      assert.deepEqual(roundTrip(value), value, toWireJson(value));
    }
    // Real tags next to the application's lookalikes.
    const back = roundTrip({ real: Buffer.from('hi'), labels: { $bytes: 'aGk=' } });
    assert.ok(Buffer.isBuffer(back.real));
    assert.deepEqual(back.labels, { $bytes: 'aGk=' });
    assert.equal(toWireJson({ labels: { $bytes: 'aGk=' } }), '{"labels":{"$$bytes":"aGk="}}');
    assert.deepEqual(fromWireJson('{"$__proto__":1}'), { $__proto__: 1 });
  });

  it('keeps such a map intact through the simulator journal and a calls() request filter', async () => {
    await withSim(async ({ address, open }) => {
      const stub = await open();
      await stub.on(DEBIT, { request: { account_id: 'p6' }, reply: { entry_id: 'e' } });
      await unary(
        address,
        debit.grpcPath,
        encodeMessage(debit.requestType, { account_id: 'p6', labels: { $bytes: 'aGk=' } }),
      );
      const calls = await stub.calls();
      assert.deepEqual(calls[0].request.labels, { $bytes: 'aGk=' });
      assert.equal((await stub.calls({ method: DEBIT, request: { labels: { $bytes: 'aGk=' } } })).length, 1);
      await stub.cleanup();
    });
  });
});

describe('error replies are explicit', () => {
  it("answers `reply: { status: 'NOT_FOUND' }` on Health as the message it is, not as an error", async () => {
    await withSim(async ({ address, open }) => {
      const stub = await open();
      await stub.on(HEALTH, { metadata: { 'x-test-id': 'h1' }, reply: { status: 'NOT_FOUND', version: '1' } });
      const md = new grpc.Metadata();
      md.set('x-test-id', 'h1');
      const res = await unary(address, '/acme.ledger.v1.Ledger/Health', Buffer.alloc(0), md);
      assert.equal(res.ok, true, 'a reply is always a message');
      if (res.ok) {
        const decoded = contract
          .method(HEALTH)!
          .responseType.toObject(contract.method(HEALTH)!.responseType.decode(res.body));
        assert.equal(decoded.status, 'NOT_FOUND');
      }
      await stub.cleanup();
    });
  });

  it('refuses both reply and error, neither, and points a status written in reply at `error`', () => {
    const req = { account_id: 'a' };
    assert.match(
      grpcStubViolations(contract, DEBIT, { request: req, reply: {}, error: { status: 'NOT_FOUND' } }).join(),
      /either reply .* or error/,
    );
    assert.match(grpcStubViolations(contract, DEBIT, { request: req }).join(), /needs reply .* or error/);
    assert.match(
      grpcStubViolations(contract, DEBIT, { request: req, reply: { status: 'NOT_FOUND' } }).join('\n'),
      /has no field "status"; a reply is always a message\. To answer with a gRPC error write `error/,
    );
  });
});

describe('every session is open in every test (the grpc fixture is automatic)', () => {
  it('fails a test that never used grpc when the app made a call that broke the contract', async () => {
    await withSim(async ({ dep, address }) => {
      await assert.rejects(
        () =>
          withGrpcStubs(
            { ledger: dep },
            () => {},
            async () => {
              // The test names no stub; its app calls a method the contract does not declare.
              await unary(address, '/acme.ledger.v1.Ledger/DeleteAll', Buffer.alloc(0));
            },
          ),
        (e: unknown) => e instanceof StubViolation && /undeclared-method/.test(e.message),
      );
      // And a test whose calls are all fine passes, whatever happened between the two.
      await withGrpcStubs(
        { ledger: dep },
        () => {},
        async () => {},
      );
    });
  });
});

describe('limits and nits', () => {
  it('caps delayMs and streamIntervalMs, which Node would fire after 1 ms above 2^31-1', () => {
    const req = { account_id: 'a' };
    for (const key of ['delayMs', 'streamIntervalMs'] as const) {
      assert.match(
        grpcStubViolations(contract, DEBIT, { request: req, reply: { entry_id: 'e' }, [key]: 3_000_000_000 }).join(),
        new RegExp(`${key} must be a number from 0 to ${MAX_DELAY_MS}`),
      );
      assert.deepEqual(
        grpcStubViolations(contract, DEBIT, { request: req, reply: { entry_id: 'e' }, [key]: MAX_DELAY_MS }),
        [],
      );
    }
  });

  it('refuses the g and y flags of a metadata RegExp: they keep lastIndex and match every other call only', async () => {
    const req = { account_id: 'a' };
    for (const re of [/tenant/g, /tenant/y, /tenant/gi]) {
      assert.match(
        grpcStubViolations(contract, DEBIT, {
          request: req,
          reply: { entry_id: 'e' },
          metadata: { 'x-tenant-id': re },
        }).join(),
        /RegExp with the [gy] flag/,
      );
    }
    assert.deepEqual(
      grpcStubViolations(contract, DEBIT, {
        request: req,
        reply: { entry_id: 'e' },
        metadata: { 'x-tenant-id': /tenant/i },
      }),
      [],
    );
    await withSim(async ({ sim }) => {
      const res = await fetch(`${sim.adminUrl}/__admin/expectations`, {
        method: 'POST',
        body: toWireJson({
          owner: 'o',
          method: DEBIT,
          request: req,
          reply: { entry_id: 'e' },
          metadata: { 'x-t': /t/g },
        }),
      });
      assert.equal(res.status, 422);
    });
  });

  it('needs the owner to remove one expectation, like removing all of them', async () => {
    await withSim(async ({ sim, open }) => {
      const stub = await open();
      const handle = await stub.on(DEBIT, { request: { account_id: 'p9' }, reply: { entry_id: 'e' } });
      const noOwner = await fetch(`${sim.adminUrl}/__admin/expectations/${handle.id}`, { method: 'DELETE' });
      assert.equal(noOwner.status, 400);
      const still = await fetch(`${sim.adminUrl}/__admin/journal`);
      assert.equal(still.status, 200);
      await handle.remove();
      await stub.cleanup();
    });
  });

  it('range-checks 32-bit varints and bools on the wire instead of truncating them', () => {
    const { file, dir } = protoFile(`syntax = "proto3";
package nums;
enum E { E0 = 0; E1 = 1; }
message M { int32 i = 1; uint32 u = 2; sint32 s = 3; bool b = 4; int64 l = 5; E e = 6; repeated uint32 packed = 7; }
service S { rpc Do (M) returns (M); }
`);
    const type = ProtoContract.load(file, { rootDir: dir }).method('nums.S/Do')!.requestType;
    const varint = (field: number, value: bigint): Buffer => {
      const bytes: number[] = [(field << 3) | 0];
      let v = BigInt.asUintN(64, value);
      do {
        const byte = Number(v & 0x7fn);
        v >>= 7n;
        bytes.push(v > 0n ? byte | 0x80 : byte);
      } while (v > 0n);
      return Buffer.from(bytes);
    };
    const bad = (field: number, value: bigint) => inspectWireMessage(type, varint(field, value)).join('; ');
    assert.match(bad(1, 1n << 32n), /int32 value .* is outside/);
    assert.match(bad(1, -(1n << 31n) - 1n), /int32 value .* is outside/);
    assert.match(bad(2, 1n << 32n), /uint32 value .* does not fit 32 bits/);
    assert.match(bad(3, 1n << 33n), /sint32 value .* does not fit 32 bits/);
    assert.match(bad(4, 2n), /bool must be 0 or 1/);
    assert.match(bad(6, 1n << 32n), /enum value .* is outside/);
    assert.match(
      inspectWireMessage(
        type,
        Buffer.concat([Buffer.from([(7 << 3) | 2, 5]), Buffer.from([0x80, 0x80, 0x80, 0x80, 0x10])]),
      ).join(),
      /uint32 value .* does not fit 32 bits/,
    );
    for (const [field, value] of [
      [1, -1n],
      [1, (1n << 31n) - 1n],
      [1, -(1n << 31n)],
      [2, (1n << 32n) - 1n],
      [3, (1n << 32n) - 1n],
      [4, 1n],
      [5, (1n << 64n) - 1n],
    ] as Array<[number, bigint]>) {
      assert.equal(bad(field, value), '', `${field}=${value} is valid`);
    }
    assert.ok(decodeAndValidateWireMessage(type, varint(1, -5n)).message);
    assert.match(
      inspectWireMessage(type, Buffer.from([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f])).join(),
      /does not fit 64 bits/,
    );
  });

  it("lets a field's exact name win over another field's alias", () => {
    const { file, dir } = protoFile(`syntax = "proto3";
package names;
message M { string foo_bar = 1; string fooBar = 2; }
service S { rpc Do (M) returns (M); }
`);
    const type = ProtoContract.load(file, { rootDir: dir }).method('names.S/Do')!.requestType;
    assert.equal(buildFieldLookup(type).get('fooBar')!.id, 2);
    assert.equal(buildFieldLookup(type).get('foo_bar')!.id, 1);
    assert.deepEqual(validateMessage(type, { fooBar: 'two' }).normalized, { fooBar: 'two' });
  });

  it('masks request bodies in the journal and in reasons: secret-named fields and credential shapes', async () => {
    const { file, dir } = protoFile(`syntax = "proto3";
package pay;
message Charge { string id = 1; string card_number = 2; string cvv = 3; string password = 4; string note = 5; map<string, string> attrs = 6; }
message Ok { string id = 1; }
service S { rpc Do (Charge) returns (Ok); }
`);
    const pay = ProtoContract.load(file, { rootDir: dir }).method('pay.S/Do')!;
    await withSim(
      async ({ sim, address, open }) => {
        const stub = await open();
        await stub.on('pay.S/Do', { request: { id: 'c1' }, reply: { id: 'ok' } });
        const body = encodeMessage(pay.requestType, {
          id: 'c1',
          card_number: '4111111111111111',
          cvv: '123',
          password: 'hunter2-hunter2',
          note: 'paid with Bearer abcdefghijkl',
          attrs: { api_key: 'sk-live-9999', color: 'blue' },
        });
        assert.equal((await unary(address, pay.grpcPath, body)).ok, true);
        const raw = await (await fetch(`${sim.adminUrl}/__admin/journal`)).text();
        for (const secret of ['4111111111111111', '123"', 'hunter2', 'abcdefghijkl', 'sk-live-9999']) {
          assert.ok(!raw.includes(secret), `the journal holds no ${secret}`);
        }
        const calls = await stub.calls();
        assert.equal(calls[0].request.id, 'c1');
        assert.equal(calls[0].request.card_number, REDACTED);
        assert.equal(calls[0].request.cvv, REDACTED);
        assert.deepEqual(calls[0].request.attrs, { api_key: REDACTED, color: 'blue' });
        // An unmatched call prints its request in the reason: masked there too.
        await unary(
          address,
          pay.grpcPath,
          encodeMessage(pay.requestType, { id: 'other', card_number: '5500005555555559' }),
        );
        await assert.rejects(
          () => stub.cleanup(),
          (e: unknown) =>
            e instanceof StubViolation && !e.message.includes('5500005555555559') && e.message.includes(REDACTED),
        );
      },
      file,
      dir,
    );
  });
});
