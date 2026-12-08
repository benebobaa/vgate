import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import protobuf from 'protobufjs';
import {
  decodeAndValidateWireMessage,
  encodeMessage,
  inspectWireMessage,
  isWellKnownProto,
  ProtoContract,
  validateMessage,
} from './proto.ts';
import { maskSecretText, REDACTED } from './redact.ts';

const TESTDATA_DEPS = resolve(import.meta.dirname, 'testdata/deps');
const LEDGER_PROTO = resolve(TESTDATA_DEPS, 'ledger/ledger.proto');
const LEGACY_PROTO = resolve(TESTDATA_DEPS, 'legacy/proto2_req.proto');

const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function makeTempDeps(): { base: string; deps: string } {
  const base = mkdtempSync(join(tmpdir(), 'vgate-grpc-proto-'));
  temps.push(base);
  const deps = join(base, 'deps');
  mkdirSync(deps, { recursive: true });
  return { base, deps };
}

describe('ProtoContract.load and import sandboxing', () => {
  it('loads a proto with local deps imports and built-in google/protobuf well-known types', () => {
    const contract = ProtoContract.load(LEDGER_PROTO, { rootDir: TESTDATA_DEPS });
    assert.equal(contract.services.size, 1);
    assert.ok(contract.services.has('acme.ledger.v1.Ledger'));
    assert.equal(contract.methods.get('acme.ledger.v1.Ledger/Debit')?.streamingKind, 'unary');
    assert.equal(contract.methods.get('acme.ledger.v1.Ledger/StreamEntries')?.streamingKind, 'server-streaming');
    assert.equal(contract.methods.get('acme.ledger.v1.Ledger/BatchDebit')?.streamingKind, 'client-streaming');
    assert.equal(contract.methods.get('acme.ledger.v1.Ledger/SyncEntries')?.streamingKind, 'bidi-streaming');
    assert.equal(contract.loadedFiles.length, 2);
    assert.equal(isWellKnownProto('google/protobuf/timestamp.proto'), true);
    assert.equal(isWellKnownProto('google/protobuf/empty.proto'), true);
    assert.equal(isWellKnownProto('google/protobuf/not_a_real_wkt.proto'), false);
  });

  it('refuses URL imports', () => {
    const { deps } = makeTempDeps();
    const proto = join(deps, 'svc.proto');
    writeFileSync(
      proto,
      `syntax = "proto3";\nimport "https://evil.example/types.proto";\nmessage R {}\nservice S { rpc Call(R) returns (R); }\n`,
    );
    assert.throws(() => ProtoContract.load(proto, { rootDir: deps }), /is a URL/);
  });

  it('refuses absolute path imports', () => {
    const { deps } = makeTempDeps();
    const proto = join(deps, 'svc.proto');
    writeFileSync(
      proto,
      `syntax = "proto3";\nimport "/etc/passwd";\nmessage R {}\nservice S { rpc Call(R) returns (R); }\n`,
    );
    assert.throws(() => ProtoContract.load(proto, { rootDir: deps }), /relative path/);
  });

  it('refuses .. imports escaping the deps directory', () => {
    const { base, deps } = makeTempDeps();
    writeFileSync(join(base, 'outside.proto'), `syntax = "proto3";\nmessage Outside { string s = 1; }\n`);
    mkdirSync(join(deps, 'a'), { recursive: true });
    const proto = join(deps, 'a/svc.proto');
    writeFileSync(
      proto,
      `syntax = "proto3";\nimport "../../outside.proto";\nmessage R {}\nservice S { rpc Call(R) returns (R); }\n`,
    );
    assert.throws(() => ProtoContract.load(proto, { rootDir: deps }), /escapes allowed directory/);
  });

  it('refuses symlink imports pointing outside the deps directory', () => {
    const { base, deps } = makeTempDeps();
    const outside = join(base, 'secret.proto');
    writeFileSync(outside, `syntax = "proto3";\nmessage Secret { string s = 1; }\n`);
    symlinkSync(outside, join(deps, 'linked.proto'));
    const proto = join(deps, 'svc.proto');
    writeFileSync(
      proto,
      `syntax = "proto3";\nimport "linked.proto";\nmessage R {}\nservice S { rpc Call(R) returns (R); }\n`,
    );
    assert.throws(() => ProtoContract.load(proto, { rootDir: deps }), /symlink outside allowed directory/);
  });

  it('refuses missing imported proto files and protos with no services', () => {
    const { deps } = makeTempDeps();
    const missing = join(deps, 'missing.proto');
    writeFileSync(
      missing,
      `syntax = "proto3";\nimport "nope.proto";\nmessage R {}\nservice S { rpc Call(R) returns (R); }\n`,
    );
    assert.throws(() => ProtoContract.load(missing, { rootDir: deps }), /was not found/);

    const noSvc = join(deps, 'nosvc.proto');
    writeFileSync(noSvc, `syntax = "proto3";\nmessage R { string a = 1; }\n`);
    assert.throws(() => ProtoContract.load(noSvc, { rootDir: deps }), /declares no gRPC service/);
  });
});

describe('validateMessage and wire inspection', () => {
  const ledger = ProtoContract.load(LEDGER_PROTO, { rootDir: TESTDATA_DEPS });
  const legacy = ProtoContract.load(LEGACY_PROTO, { rootDir: TESTDATA_DEPS });
  const debitReq = ledger.method('acme.ledger.v1.Ledger/Debit')!.requestType;
  const debitRes = ledger.method('acme.ledger.v1.Ledger/Debit')!.responseType;
  const legacyReq = legacy.method('acme.legacy.v1.LegacyHost/Post')!.requestType;
  const legacyRes = legacy.method('acme.legacy.v1.LegacyHost/Post')!.responseType;

  it('accepts valid messages with snake_case or lowerCamelCase aliases and preserves proto3 optional presence', () => {
    const res = validateMessage(debitRes, {
      entryId: 'ent-1',
      entry_status: 'POSTED',
      new_balance: { currency: 'USD', units: '1500', nanos: 0 },
      memo: '',
      posted_at: { seconds: '1700000000', nanos: 123 },
    });
    assert.deepEqual(res.violations, []);
    const encoded = encodeMessage(debitRes, res.normalized!);
    const decoded = decodeAndValidateWireMessage(debitRes, encoded);
    assert.deepEqual(decoded.violations, []);
    assert.equal(decoded.message?.entry_id, 'ent-1');
    assert.equal(decoded.message?.entry_status, 'POSTED');
    assert.equal(decoded.message?.memo, '');
    assert.equal((decoded.message?.new_balance as Record<string, unknown>).units, '1500');

    // When proto3 optional `memo` is omitted, it is absent from decoded output.
    const withoutMemo = validateMessage(debitRes, { entry_id: 'ent-2', entry_status: 'POSTED' });
    assert.deepEqual(withoutMemo.violations, []);
    const decNoMemo = decodeAndValidateWireMessage(debitRes, encodeMessage(debitRes, withoutMemo.normalized!));
    assert.equal('memo' in decNoMemo.message!, false);
  });

  it('refuses unknown fields, duplicate aliases, wrong types, bad enum values, and simultaneous oneof fields', () => {
    assert.match(validateMessage(debitRes, { unknown_field: 'x' }).violations[0], /unknown field "unknown_field"/);
    assert.match(
      validateMessage(debitRes, { entry_id: 'a', entryId: 'b' }).violations[0],
      /duplicate field "entry_id"/,
    );
    assert.match(validateMessage(debitRes, { entry_id: 123 }).violations[0], /expected string, got number/);
    assert.match(
      validateMessage(debitRes, { entry_status: 'NOT_A_STATUS' }).violations[0],
      /unknown enum value "NOT_A_STATUS"/,
    );
    assert.match(validateMessage(debitRes, { entry_status: 99 }).violations[0], /unknown enum number 99/);
    assert.match(
      validateMessage(debitReq, { idempotency_key: 'not-bytes' }).violations[0],
      /expected Buffer or Uint8Array/,
    );
    assert.match(
      validateMessage(debitReq, { user_id: 'u1', service_name: 'svc' }).violations[0],
      /oneof "actor" .* cannot set multiple fields/,
    );
  });

  it('enforces proto2 required fields on validation and wire decode', () => {
    const missing = validateMessage(legacyRes, { code: 200 });
    assert.match(missing.violations[0], /required field "confirmation_id" is missing/);

    const ok = validateMessage(legacyRes, { confirmation_id: 'conf-1' });
    assert.deepEqual(ok.violations, []);

    // Empty wire bytes violate proto2 required field `account_id`.
    const wireViolations = inspectWireMessage(legacyReq, Buffer.alloc(0));
    assert.match(wireViolations[0], /required field "account_id"/);
  });

  it('detects unknown top-level and nested protobuf field numbers and unknown wire enums', () => {
    // Craft wire bytes with valid field 1 (`account_id`) plus unknown field 99 (string "rogue").
    const w = protobuf.Writer.create();
    w.uint32((1 << 3) | 2).string('acc-1');
    w.uint32((99 << 3) | 2).string('rogue');
    const badTop = decodeAndValidateWireMessage(debitReq, w.finish());
    assert.match(badTop.violations[0], /unknown protobuf field number 99/);

    // Craft nested `Money` (field 2) containing unknown field 42 (varint 7).
    const nested = protobuf.Writer.create();
    nested.uint32((1 << 3) | 0).int32(1); // USD
    nested.uint32((42 << 3) | 0).int32(7);
    const outer = protobuf.Writer.create();
    outer.uint32((1 << 3) | 2).string('acc-1');
    outer.uint32((2 << 3) | 2).bytes(nested.finish());
    const badNested = decodeAndValidateWireMessage(debitReq, outer.finish());
    assert.match(badNested.violations[0], /amount: unknown protobuf field number 42/);

    // Craft nested `Money` with unknown enum number 77.
    const badEnumInner = protobuf.Writer.create();
    badEnumInner.uint32((1 << 3) | 0).int32(77);
    const badEnumOuter = protobuf.Writer.create();
    badEnumOuter.uint32((2 << 3) | 2).bytes(badEnumInner.finish());
    const badEnum = decodeAndValidateWireMessage(debitReq, badEnumOuter.finish());
    assert.match(badEnum.violations[0], /unknown enum number 77/);
  });

  it('masks credential shapes in free text', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456';
    const masked = maskSecretText(`hdr=Bearer supersecret12345 jwt=${jwt} aws=AKIAIOSFODNN7EXAMPLE`);
    assert.ok(!masked.includes('supersecret12345'));
    assert.ok(!masked.includes(jwt));
    assert.ok(!masked.includes('AKIAIOSFODNN7EXAMPLE'));
    assert.ok(masked.includes(REDACTED));
  });
});
