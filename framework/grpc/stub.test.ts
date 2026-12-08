import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import * as grpc from '@grpc/grpc-js';
import protobuf from 'protobufjs';
import { parseDependencies } from '../deps/config.ts';
import { proxyOf } from '../deps/toxiproxy.ts';
import { legacyCoverage } from '../deps/coverage.ts';
import type { GrpcStubDependency } from '../deps/legacy-config.ts';
import type { StubRecord } from '../deps/stubs.ts';
import { grpcStubViolations } from './expectation.ts';
import { encodeMessage, ProtoContract } from './proto.ts';
import { REDACTED } from './redact.ts';
import { startGrpcSimulator, type RunningGrpcSimulator } from './sim/admin.ts';
import { grpcCoverage, GrpcStub, StubViolation } from './stub.ts';

const TESTDATA_DEPS = resolve(import.meta.dirname, 'testdata/deps');
const LEDGER_PROTO = resolve(TESTDATA_DEPS, 'ledger/ledger.proto');
const LEGACY_PROTO = resolve(TESTDATA_DEPS, 'legacy/proto2_req.proto');

/** Helper to invoke a unary RPC using a real `@grpc/grpc-js` Client with raw protobuf buffers. */
function callUnary(
  client: grpc.Client,
  path: string,
  reqBuf: Buffer,
  metadata?: grpc.Metadata,
  options?: grpc.CallOptions,
): Promise<{ ok: true; body: Buffer } | { ok: false; err: grpc.ServiceError }> {
  return new Promise((resolvePromise) => {
    client.makeUnaryRequest(
      path,
      (v: Buffer) => v,
      (v: Buffer) => v,
      reqBuf,
      metadata ?? new grpc.Metadata(),
      options ?? {},
      (err, response) => {
        if (err) resolvePromise({ ok: false, err });
        else resolvePromise({ ok: true, body: response ?? Buffer.alloc(0) });
      },
    );
  });
}

/** A `google.rpc.Status` (grpc-status-details-bin) read by hand, so the test does not trust the encoder it checks. */
function readGoogleRpcStatus(bytes: Buffer): {
  code: number;
  message: string;
  details: Array<{ typeUrl: string; value: Buffer }>;
} {
  const out = { code: 0, message: '', details: [] as Array<{ typeUrl: string; value: Buffer }> };
  const reader = protobuf.Reader.create(bytes);
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag === ((1 << 3) | 0)) out.code = reader.int32();
    else if (tag === ((2 << 3) | 2)) out.message = reader.string();
    else if (tag === ((3 << 3) | 2)) {
      const any = protobuf.Reader.create(reader.bytes());
      const detail = { typeUrl: '', value: Buffer.alloc(0) };
      while (any.pos < any.len) {
        const anyTag = any.uint32();
        if (anyTag === ((1 << 3) | 2)) detail.typeUrl = any.string();
        else if (anyTag === ((2 << 3) | 2)) detail.value = Buffer.from(any.bytes());
        else any.skipType(anyTag & 7);
      }
      out.details.push(detail);
    } else reader.skipType(tag & 7);
  }
  return out;
}

/** Helper to invoke a server-streaming RPC using a real `@grpc/grpc-js` Client with raw protobuf buffers. */
function callServerStream(
  client: grpc.Client,
  path: string,
  reqBuf: Buffer,
  metadata?: grpc.Metadata,
  options?: grpc.CallOptions,
): Promise<{ items: Buffer[]; err?: grpc.ServiceError }> {
  return new Promise((resolvePromise) => {
    const items: Buffer[] = [];
    const stream = client.makeServerStreamRequest(
      path,
      (v: Buffer) => v,
      (v: Buffer) => v,
      reqBuf,
      metadata ?? new grpc.Metadata(),
      options ?? {},
    );
    stream.on('data', (chunk: Buffer) => items.push(chunk));
    stream.on('error', (err: grpc.ServiceError) => resolvePromise({ items, err }));
    stream.on('end', () => resolvePromise({ items }));
  });
}

describe('grpcStubViolations: registration-time contract enforcement', () => {
  const contract = ProtoContract.load(LEDGER_PROTO, { rootDir: TESTDATA_DEPS });
  const legacyContract = ProtoContract.load(LEGACY_PROTO, { rootDir: TESTDATA_DEPS });

  it('accepts valid unary replies, server-streaming reply lists, and canonical gRPC error statuses', () => {
    assert.deepEqual(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'acc-1' },
        reply: {
          entry_id: 'ent-1',
          entry_status: 'POSTED',
          new_balance: { currency: 'USD', units: '500', nanos: 0 },
        },
      }),
      [],
    );
    assert.deepEqual(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'acc-1' },
        error: { status: 'NOT_FOUND', message: 'account not found' },
      }),
      [],
    );
    assert.deepEqual(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/StreamEntries', {
        request: { account_id: 'acc-1' },
        reply: [
          { entry_id: 'e1', amount: { currency: 'EUR', units: 10 }, entry_status: 'POSTED' },
          { entry_id: 'e2', amount: { currency: 'EUR', units: 20 }, entry_status: 'REJECTED' },
        ],
      }),
      [],
    );
    // HealthResponse has its own `status` string field: normal OK replies still work cleanly.
    assert.deepEqual(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Health', {
        metadata: { 'x-test-id': 't-1' },
        reply: { status: 'SERVING', version: '1.0' },
      }),
      [],
    );
    // A gRPC error status is `error`, never a `reply` that happens to carry a status: Health's own `status` string
    // field is a message field, whatever the string says.
    assert.deepEqual(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Health', {
        metadata: { 'x-test-id': 't-1' },
        reply: { status: 'NOT_FOUND' },
      }),
      [],
    );
    assert.deepEqual(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Health', {
        metadata: { 'x-test-id': 't-1' },
        error: { status: 'UNAVAILABLE', message: 'draining' },
      }),
      [],
    );
  });

  it('refuses unknown fields, wrong types, non-existent enums, missing proto2 required fields, and invalid statuses', () => {
    assert.match(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'a' },
        reply: { entry_id: 'e1', rogue_field: 'nope' },
      })[0],
      /unknown field "rogue_field"/,
    );
    assert.match(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'a' },
        reply: { entry_id: 42 },
      })[0],
      /expected string, got number/,
    );
    assert.match(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'a' },
        reply: { entry_status: 'BOGUS_ENUM' },
      })[0],
      /unknown enum value "BOGUS_ENUM"/,
    );
    assert.match(
      grpcStubViolations(legacyContract, 'acme.legacy.v1.LegacyHost/Post', {
        request: { account_id: 'a' },
        reply: { code: 1 },
      })[0],
      /required field "confirmation_id" is missing/,
    );
    assert.match(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'a' },
        error: { status: 'NOT_A_REAL_CODE' as never },
      })[0],
      /invalid gRPC status code/,
    );
    assert.match(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'a' },
        error: { status: 'OK' as never },
      })[0],
      /must not be "OK"/,
    );
    assert.match(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Debit', {
        request: { nonexistent_req_field: 'x' },
        reply: { entry_id: 'e1' },
      })[0],
      /unknown field "nonexistent_req_field"/,
    );
  });

  it('refuses unknown methods, array replies on unary, object replies on server-streaming, and client/bidi streaming', () => {
    assert.match(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Unknown', { request: { account_id: 'a' }, reply: {} })[0],
      /not a declared gRPC method/,
    );
    assert.match(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'a' },
        reply: [{ entry_id: 'e1' }],
      })[0],
      /not an array/,
    );
    assert.match(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/StreamEntries', {
        request: { account_id: 'a' },
        reply: { entry_id: 'e1' },
      })[0],
      /requires reply to be an array/,
    );
    assert.match(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/BatchDebit', { reply: { entry_id: 'e1' } })[0],
      /client-streaming RPC, which grpc-stub does not support/,
    );
    assert.match(
      grpcStubViolations(contract, 'acme.ledger.v1.Ledger/SyncEntries', { reply: [{ entry_id: 'e1' }] })[0],
      /bidi-streaming RPC, which grpc-stub does not support/,
    );
  });
});

/** An in-process simulator on 127.0.0.1 (ephemeral ports) and the test-side dependency that points at it. */
async function startSim(): Promise<{
  sim: RunningGrpcSimulator;
  dep: GrpcStubDependency;
  address: string;
  open(records?: StubRecord[]): Promise<GrpcStub>;
}> {
  const sim = await startGrpcSimulator({ contract: LEDGER_PROTO, rootDir: TESTDATA_DEPS });
  const dep: GrpcStubDependency = {
    kind: 'grpc-stub',
    adminUrl: sim.adminUrl,
    contract: LEDGER_PROTO,
    depsDir: TESTDATA_DEPS,
  };
  return {
    sim,
    dep,
    address: `${sim.host}:${sim.grpcPort}`,
    open: (records) => GrpcStub.open('ledger', dep, records ? (r) => records.push(r) : undefined),
  };
}

describe('gRPC simulator (admin API) + GrpcStub + real @grpc/grpc-js client on 127.0.0.1', () => {
  const contract = ProtoContract.load(LEDGER_PROTO, { rootDir: TESTDATA_DEPS });
  const debitMethod = contract.method('acme.ledger.v1.Ledger/Debit')!;
  const streamMethod = contract.method('acme.ledger.v1.Ledger/StreamEntries')!;

  it('handles a valid unary call, records calls, and refuses invalid replies at registration', async () => {
    const server = await startSim();
    const client = new grpc.Client(server.address, grpc.credentials.createInsecure());
    const stub = await server.open();
    try {
      await assert.rejects(
        () =>
          stub.on('acme.ledger.v1.Ledger/Debit', {
            reply: { entry_id: 'e1', unknown_extra: true },
          }),
        StubViolation,
      );

      const handle = await stub.on('acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'acc-100', amount: { currency: 'USD' } },
        reply: {
          entry_id: 'ent-100',
          entry_status: 'POSTED',
          new_balance: { currency: 'USD', units: '900', nanos: 0 },
          memo: '',
        },
      });

      const reqBuf = encodeMessage(debitMethod.requestType, {
        account_id: 'acc-100',
        amount: { currency: 1, units: '100', nanos: 0 },
        reference: 'inv-1',
        user_id: 'user-7',
      });
      const res = await callUnary(client, debitMethod.grpcPath, reqBuf);
      assert.equal(res.ok, true);
      if (res.ok) {
        const decoded = debitMethod.responseType.toObject(debitMethod.responseType.decode(res.body), {
          enums: String,
          longs: String,
          defaults: false,
        }) as Record<string, unknown>;
        assert.equal(decoded.entry_id, 'ent-100');
        assert.equal(decoded.entry_status, 'POSTED');
        assert.equal(decoded.memo, '');
      }

      const calls = await handle.calls();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'acme.ledger.v1.Ledger/Debit');
      assert.equal(calls[0].request.account_id, 'acc-100');
      assert.equal(calls[0].outcome, 'OK');
      await stub.cleanup();
    } finally {
      client.close();
      await server.sim.close();
    }
  });

  it('refuses a request carrying unknown protobuf field numbers and fails cleanup()', async () => {
    const server = await startSim();
    const client = new grpc.Client(server.address, grpc.credentials.createInsecure());
    const stub = await server.open();
    try {
      await stub.on('acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'acc-bad' },
        reply: { entry_id: 'ent-bad', entry_status: 'POSTED' },
      });

      const writer = protobuf.Writer.create();
      writer.uint32((1 << 3) | 2).string('acc-bad');
      writer.uint32((77 << 3) | 2).string('undocumented-secret-field');
      const res = await callUnary(client, debitMethod.grpcPath, Buffer.from(writer.finish()));

      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.err.code, grpc.status.INVALID_ARGUMENT);
        assert.match(res.err.details, /unknown protobuf field number 77/);
      }

      await assert.rejects(
        () => stub.cleanup(),
        (err: unknown) => {
          assert.ok(err instanceof StubViolation);
          assert.match(err.message, /request-violation/);
          assert.match(err.message, /acme\.ledger\.v1\.Ledger\/Debit/);
          assert.match(err.message, /unknown protobuf field number 77/);
          return true;
        },
      );
    } finally {
      client.close();
      await server.sim.close();
    }
  });

  it('refuses calls to an undeclared method and fails cleanup()', async () => {
    const server = await startSim();
    const client = new grpc.Client(server.address, grpc.credentials.createInsecure());
    const stub = await server.open();
    try {
      const res = await callUnary(client, '/acme.ledger.v1.Ledger/DeleteAllAccounts', Buffer.alloc(0));
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.err.code, grpc.status.UNIMPLEMENTED);
      }

      await assert.rejects(
        () => stub.cleanup(),
        (err: unknown) => {
          assert.ok(err instanceof StubViolation);
          assert.match(err.message, /undeclared-method/);
          assert.match(err.message, /acme\.ledger\.v1\.Ledger\/DeleteAllAccounts/);
          return true;
        },
      );
    } finally {
      client.close();
      await server.sim.close();
    }
  });

  it('refuses unmatched requests (never returns a silent default) and fails cleanup()', async () => {
    const server = await startSim();
    const client = new grpc.Client(server.address, grpc.credentials.createInsecure());
    const stub = await server.open();
    try {
      await stub.on('acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'acc-expected' },
        reply: { entry_id: 'e1', entry_status: 'POSTED' },
      });

      const reqBuf = encodeMessage(debitMethod.requestType, { account_id: 'acc-other' });
      const res = await callUnary(client, debitMethod.grpcPath, reqBuf);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.err.code, grpc.status.FAILED_PRECONDITION);
        assert.match(res.err.details, /No gRPC stub expectation matched acme\.ledger\.v1\.Ledger\/Debit/);
      }

      await assert.rejects(
        () => stub.cleanup(),
        (err: unknown) => {
          assert.ok(err instanceof StubViolation);
          assert.match(err.message, /unmatched-request/);
          assert.match(err.message, /acme\.ledger\.v1\.Ledger\/Debit/);
          return true;
        },
      );
    } finally {
      client.close();
      await server.sim.close();
    }
  });

  it('returns gRPC error statuses with message, typed details whose Status code agrees with grpc-status, and trailing metadata', async () => {
    const server = await startSim();
    const client = new grpc.Client(server.address, grpc.credentials.createInsecure());
    const stub = await server.open();
    try {
      await stub.on('acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'acc-missing' },
        error: {
          status: 'NOT_FOUND',
          message: 'account acc-missing does not exist',
          details: [{ type: 'acme.ledger.v1.AccountProblem', value: { account_id: 'acc-missing', reason: 'closed' } }],
          metadata: { 'x-error-domain': 'ledger' },
        },
      });

      const reqBuf = encodeMessage(debitMethod.requestType, { account_id: 'acc-missing' });
      const res = await callUnary(client, debitMethod.grpcPath, reqBuf);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.err.code, grpc.status.NOT_FOUND);
        assert.equal(res.err.details, 'account acc-missing does not exist');
        assert.deepEqual(res.err.metadata.get('x-error-domain'), ['ledger']);
        const detailsBin = res.err.metadata.get('grpc-status-details-bin');
        assert.equal(detailsBin.length, 1);
        assert.ok(Buffer.isBuffer(detailsBin[0]));
        // google.rpc.Status { int32 code = 1; string message = 2; repeated Any details = 3 }, decoded by hand.
        const status = readGoogleRpcStatus(detailsBin[0]);
        assert.equal(status.code, grpc.status.NOT_FOUND, 'the Status code is the one of grpc-status');
        assert.equal(status.message, res.err.details);
        assert.equal(status.details.length, 1);
        assert.equal(status.details[0].typeUrl, 'type.googleapis.com/acme.ledger.v1.AccountProblem');
        const problem = contract.root.lookupType('acme.ledger.v1.AccountProblem');
        assert.deepEqual(problem.toObject(problem.decode(status.details[0].value)), {
          account_id: 'acc-missing',
          reason: 'closed',
        });
      }

      const calls = await stub.calls({ method: 'acme.ledger.v1.Ledger/Debit' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].outcome, 'NOT_FOUND');
      await stub.cleanup();
    } finally {
      client.close();
      await server.sim.close();
    }
  });

  it('refuses error details that are raw bytes, strings, a type the contract does not declare, or a message the type refuses', async () => {
    const server = await startSim();
    const stub = await server.open();
    try {
      const on = (details: unknown) =>
        stub.on('acme.ledger.v1.Ledger/Debit', {
          request: { account_id: 'acc-details' },
          error: { status: 'NOT_FOUND', details: details as never },
        });
      await assert.rejects(
        () => on(Buffer.from([0xff, 0xfe, 0x00])),
        /error\.details must be an array of \{ type, value \}/,
      );
      await assert.rejects(() => on('free text'), /raw bytes and strings are refused/);
      await assert.rejects(
        () => on([{ typeUrl: 'type.googleapis.com/google.rpc.ResourceInfo', value: Buffer.from('x') }]),
        /details\[0\]\.type must be the full name/,
      );
      await assert.rejects(
        () => on([{ type: 'google.rpc.ErrorInfo', value: { reason: 'x' } }]),
        /is not a message type of the contract/,
      );
      await assert.rejects(
        () => on([{ type: 'acme.ledger.v1.AccountProblem', value: { account_id: 7 } }]),
        /details\[0\]\.value\.account_id: expected string, got number/,
      );
    } finally {
      await server.sim.close();
    }
  });

  it('streams a list of validated messages on server-streaming RPCs (and supports status errors)', async () => {
    const server = await startSim();
    const client = new grpc.Client(server.address, grpc.credentials.createInsecure());
    const stub = await server.open();
    try {
      await stub.on('acme.ledger.v1.Ledger/StreamEntries', {
        request: { account_id: 'acc-stream' },
        reply: [
          { entry_id: 'e-1', amount: { currency: 'SGD', units: '10' }, entry_status: 'POSTED' },
          { entry_id: 'e-2', amount: { currency: 'SGD', units: '25' }, entry_status: 'POSTED' },
        ],
      });
      await stub.on('acme.ledger.v1.Ledger/StreamEntries', {
        request: { account_id: 'acc-denied' },
        error: { status: 'PERMISSION_DENIED', message: 'forbidden account' },
      });

      const okRes = await callServerStream(
        client,
        streamMethod.grpcPath,
        encodeMessage(streamMethod.requestType, { account_id: 'acc-stream', limit: 10 }),
      );
      assert.equal(okRes.err, undefined);
      assert.equal(okRes.items.length, 2);
      const decodedIds = okRes.items.map(
        (buf) =>
          (
            streamMethod.responseType.toObject(streamMethod.responseType.decode(buf), { enums: String }) as {
              entry_id: string;
            }
          ).entry_id,
      );
      assert.deepEqual(decodedIds, ['e-1', 'e-2']);

      const errRes = await callServerStream(
        client,
        streamMethod.grpcPath,
        encodeMessage(streamMethod.requestType, { account_id: 'acc-denied', limit: 10 }),
      );
      assert.equal(errRes.items.length, 0);
      assert.equal(errRes.err?.code, grpc.status.PERMISSION_DENIED);
      assert.equal(errRes.err?.details, 'forbidden account');

      await stub.cleanup();
    } finally {
      client.close();
      await server.sim.close();
    }
  });

  it('matches incoming metadata and masks secrets in recorded calls and error messages', async () => {
    const server = await startSim();
    const client = new grpc.Client(server.address, grpc.credentials.createInsecure());
    const stub = await server.open();
    const secretToken = 'Bearer top-secret-token-987654';
    const apiKey = 'sk_live_secret_key_value_12345';
    const cookieVal = 'session=super-secret-cookie';
    try {
      await stub.on('acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'acc-md' },
        metadata: {
          'x-tenant-id': 'tenant-sg',
          authorization: secretToken,
        },
        reply: { entry_id: 'ent-md', entry_status: 'POSTED' },
      });

      const mdOk = new grpc.Metadata();
      mdOk.set('x-tenant-id', 'tenant-sg');
      mdOk.set('authorization', secretToken);
      mdOk.set('x-api-key', apiKey);
      mdOk.set('cookie', cookieVal);

      const okRes = await callUnary(
        client,
        debitMethod.grpcPath,
        encodeMessage(debitMethod.requestType, { account_id: 'acc-md' }),
        mdOk,
      );
      assert.equal(okRes.ok, true);

      // Verify recorded metadata has all credential headers masked.
      const calls = await stub.calls();
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].metadata['x-tenant-id'], ['tenant-sg']);
      assert.deepEqual(calls[0].metadata.authorization, [REDACTED]);
      assert.deepEqual(calls[0].metadata['x-api-key'], [REDACTED]);
      assert.deepEqual(calls[0].metadata.cookie, [REDACTED]);

      // Send a call with wrong tenant + secret credentials: unmatched error must NEVER leak secrets.
      const mdBad = new grpc.Metadata();
      mdBad.set('x-tenant-id', 'tenant-other');
      mdBad.set('authorization', secretToken);
      mdBad.set('x-api-key', apiKey);
      mdBad.set('cookie', cookieVal);

      const badRes = await callUnary(
        client,
        debitMethod.grpcPath,
        encodeMessage(debitMethod.requestType, { account_id: 'acc-md' }),
        mdBad,
      );
      assert.equal(badRes.ok, false);
      if (!badRes.ok) {
        assert.equal(badRes.err.code, grpc.status.FAILED_PRECONDITION);
        assert.ok(!badRes.err.details.includes(secretToken));
        assert.ok(!badRes.err.details.includes(apiKey));
        assert.ok(!badRes.err.details.includes(cookieVal));
        assert.ok(badRes.err.details.includes(REDACTED));
      }

      await assert.rejects(
        () => stub.cleanup(),
        (err: unknown) => {
          assert.ok(err instanceof StubViolation);
          assert.ok(!err.message.includes(secretToken));
          assert.ok(!err.message.includes(apiKey));
          assert.ok(!err.message.includes(cookieVal));
          assert.ok(err.message.includes(REDACTED));
          return true;
        },
      );
    } finally {
      client.close();
      await server.sim.close();
    }
  });

  it('honours client deadlines on delayed unary and streaming RPCs', async () => {
    const server = await startSim();
    const client = new grpc.Client(server.address, grpc.credentials.createInsecure());
    const stub = await server.open();
    try {
      await stub.on('acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'acc-slow' },
        reply: { entry_id: 'ent-slow', entry_status: 'POSTED' },
        delayMs: 500,
      });

      const reqBuf = encodeMessage(debitMethod.requestType, { account_id: 'acc-slow' });
      const res = await callUnary(client, debitMethod.grpcPath, reqBuf, undefined, {
        deadline: Date.now() + 50,
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.err.code, grpc.status.DEADLINE_EXCEEDED);
      }

      // A deadline-exceeded call on a matched expectation is recorded with outcome DEADLINE_EXCEEDED, not a violation.
      const calls = await stub.calls({ method: 'acme.ledger.v1.Ledger/Debit' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].outcome, 'DEADLINE_EXCEEDED');

      // Also verify server-streaming deadlines stop mid-stream with DEADLINE_EXCEEDED.
      await stub.on('acme.ledger.v1.Ledger/StreamEntries', {
        request: { account_id: 'acc-slow-stream' },
        reply: [
          { entry_id: 'e-1', entry_status: 'POSTED' },
          { entry_id: 'e-2', entry_status: 'POSTED' },
          { entry_id: 'e-3', entry_status: 'POSTED' },
        ],
        streamIntervalMs: 120,
      });
      const streamRes = await callServerStream(
        client,
        streamMethod.grpcPath,
        encodeMessage(streamMethod.requestType, { account_id: 'acc-slow-stream' }),
        undefined,
        { deadline: Date.now() + 70 },
      );
      assert.equal(streamRes.err?.code, grpc.status.DEADLINE_EXCEEDED);
      assert.ok(streamRes.items.length < 3);

      await stub.cleanup();
    } finally {
      client.close();
      await server.sim.close();
    }
  });

  it('isolates parallel workers/sessions both on a shared server and on separate servers', async () => {
    // Two concurrent sessions (two workers) sharing one simulator.
    const shared = await startSim();
    const clientA = new grpc.Client(shared.address, grpc.credentials.createInsecure());
    const clientB = new grpc.Client(shared.address, grpc.credentials.createInsecure());
    const sessionA = await shared.open();
    const sessionB = await shared.open();
    try {
      await sessionA.on('acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'worker-a-acc' },
        reply: { entry_id: 'ent-from-a', entry_status: 'POSTED' },
        delayMs: 25,
      });
      await sessionB.on('acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'worker-b-acc' },
        reply: { entry_id: 'ent-from-b', entry_status: 'REJECTED' },
      });

      const [resA, resB] = await Promise.all([
        callUnary(
          clientA,
          debitMethod.grpcPath,
          encodeMessage(debitMethod.requestType, { account_id: 'worker-a-acc' }),
        ),
        callUnary(
          clientB,
          debitMethod.grpcPath,
          encodeMessage(debitMethod.requestType, { account_id: 'worker-b-acc' }),
        ),
      ]);

      assert.equal(resA.ok, true);
      assert.equal(resB.ok, true);
      if (resA.ok && resB.ok) {
        const a = debitMethod.responseType.toObject(debitMethod.responseType.decode(resA.body), { enums: String }) as {
          entry_id: string;
        };
        const b = debitMethod.responseType.toObject(debitMethod.responseType.decode(resB.body), { enums: String }) as {
          entry_id: string;
        };
        assert.equal(a.entry_id, 'ent-from-a');
        assert.equal(b.entry_id, 'ent-from-b');
      }

      // Each session sees only the calls its own expectations answered, even with no filter at all.
      assert.deepEqual(
        (await sessionA.calls()).map((c) => c.request.account_id),
        ['worker-a-acc'],
      );
      assert.deepEqual(
        (await sessionB.calls()).map((c) => c.request.account_id),
        ['worker-b-acc'],
      );

      // Cleaning up sessionA removes only sessionA's expectations; sessionB keeps answering.
      await sessionA.cleanup();
      const resB2 = await callUnary(
        clientB,
        debitMethod.grpcPath,
        encodeMessage(debitMethod.requestType, { account_id: 'worker-b-acc' }),
      );
      assert.equal(resB2.ok, true);
      const resA2 = await callUnary(
        clientA,
        debitMethod.grpcPath,
        encodeMessage(debitMethod.requestType, { account_id: 'worker-a-acc' }),
      );
      assert.equal(resA2.ok, false, 'sessionA no longer has an expectation: its call is refused');
      await sessionB.cleanup().then(
        () => assert.fail('the refused call of worker A (nobody matched it) fails every session open at that time'),
        (error: unknown) => assert.ok(error instanceof StubViolation),
      );
    } finally {
      clientA.close();
      clientB.close();
      await shared.sim.close();
    }
  });

  it('attributes a violation to the session whose expectation matched; a session opened afterwards never sees it', async () => {
    const shared = await startSim();
    const client = new grpc.Client(shared.address, grpc.credentials.createInsecure());
    try {
      const early = await shared.open();
      await early.on('acme.ledger.v1.Ledger/Debit', {
        request: { account_id: 'acc-early' },
        reply: { entry_id: 'e1', entry_status: 'POSTED' },
      });
      const writer = protobuf.Writer.create();
      writer.uint32((1 << 3) | 2).string('acc-early');
      writer.uint32((77 << 3) | 2).string('rogue');
      const bad = await callUnary(client, debitMethod.grpcPath, Buffer.from(writer.finish()));
      assert.equal(bad.ok, false);

      const late = await shared.open();
      await late.cleanup(); // opened after the violation: nothing to report
      await assert.rejects(() => early.cleanup(), /unknown protobuf field number 77/);
      // Reported once: a second cleanup of the same session is clean.
      await early.cleanup();
    } finally {
      client.close();
      await shared.sim.close();
    }
  });

  it('two independent simulators start in parallel on ephemeral loopback ports', async () => {
    const [s1, s2] = await Promise.all([startSim(), startSim()]);
    assert.notEqual(s1.sim.grpcPort, s2.sim.grpcPort);
    assert.notEqual(s1.sim.adminPort, s2.sim.adminPort);
    await Promise.all([s1.sim.close(), s2.sim.close()]);
  });
});

describe('grpcCoverage and parseDependencies integration', () => {
  it('emits OK rows per declared method plus every exercised non-OK gRPC status', () => {
    const dep: GrpcStubDependency = {
      kind: 'grpc-stub',
      adminUrl: 'http://127.0.0.1:1',
      contract: LEDGER_PROTO,
      depsDir: TESTDATA_DEPS,
    };
    const records: StubRecord[] = [
      { dependency: 'ledger', operation: 'acme.ledger.v1.Ledger/Debit', status: 'OK' },
      { dependency: 'ledger', operation: 'acme.ledger.v1.Ledger/Debit', status: 'NOT_FOUND' },
      { dependency: 'ledger', operation: 'acme.ledger.v1.Ledger/Debit', status: 'UNAVAILABLE' },
      { dependency: 'ledger', operation: 'acme.ledger.v1.Ledger/Debit', status: 'NOT_FOUND' },
      { dependency: 'ledger', operation: 'acme.ledger.v1.Ledger/StreamEntries', status: 'PERMISSION_DENIED' },
    ];
    const rows = grpcCoverage('ledger', dep, records);
    const byKey = new Map(rows.map((r) => [`${r.operation} ${r.status}`, r.stubbed]));
    assert.equal(byKey.get('acme.ledger.v1.Ledger/Debit OK'), true);
    assert.equal(byKey.get('acme.ledger.v1.Ledger/Debit NOT_FOUND'), true);
    assert.equal(byKey.get('acme.ledger.v1.Ledger/Debit UNAVAILABLE'), true);
    assert.equal(byKey.get('acme.ledger.v1.Ledger/StreamEntries OK'), false);
    assert.equal(byKey.get('acme.ledger.v1.Ledger/StreamEntries PERMISSION_DENIED'), true);
    assert.equal(byKey.get('acme.ledger.v1.Ledger/Health OK'), false);

    // Wired into legacyCoverage as well.
    const viaLegacy = legacyCoverage({ ledger: dep }, records);
    assert.deepEqual(viaLegacy, rows);
  });

  it('parses grpc-stub in parseDependencies and enforces disposable, deps/ path, and proxy rules', () => {
    const svcDir = resolve(import.meta.dirname, 'testdata');
    const deps = parseDependencies(
      {
        ledger: {
          kind: 'grpc-stub',
          adminUrl: '{ledger.adminUrl}',
          contract: 'deps/ledger/ledger.proto',
          service: 'acme.ledger.v1.Ledger',
          proxy: 'ledger',
        },
        tp: { kind: 'toxiproxy', url: 'http://127.0.0.1:8474' },
      },
      svcDir,
      true,
    );
    assert.deepEqual(deps.ledger, {
      kind: 'grpc-stub',
      adminUrl: '{ledger.adminUrl}',
      contract: LEDGER_PROTO,
      depsDir: TESTDATA_DEPS,
      service: 'acme.ledger.v1.Ledger',
      proxy: 'ledger',
    });
    assert.equal(proxyOf(deps, 'ledger'), 'ledger');

    const ok = { kind: 'grpc-stub', adminUrl: 'http://127.0.0.1:8080', contract: 'deps/ledger/ledger.proto' };
    assert.throws(() => parseDependencies({ ledger: ok }, svcDir, false), /disposable/);
    assert.throws(
      () => parseDependencies({ ledger: { ...ok, contract: '../outside.proto' } }, svcDir, true),
      /inside deps\//,
    );
    assert.throws(
      () => parseDependencies({ ledger: { ...ok, contract: 'deps/ledger/ledger.yaml' } }, svcDir, true),
      /\.proto file inside deps\//,
    );
    assert.throws(
      () => parseDependencies({ ledger: { ...ok, proxy: 'ledger' } }, svcDir, true),
      /exactly one toxiproxy/,
    );
    assert.throws(
      () => parseDependencies({ ledger: { ...ok, bind: '127.0.0.1:0' } }, svcDir, true),
      /unknown field\(s\) bind/,
    );
    assert.throws(
      () => parseDependencies({ ledger: { ...ok, adminUrl: undefined } }, svcDir, true),
      /adminUrl is required/,
    );
  });
});
