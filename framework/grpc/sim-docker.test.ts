/**
 * The grpc-sim kind on the real pinned image, started the way an environment starts it (framework/deps/kind-container.ts).
 * Skipped unless VGATE_DOCKER_TESTS=1. Containers and the network it creates are named m7gr-*, and removed in `after`.
 *
 * Proves, on the image: the exec health check, the published gRPC and admin ports, an expectation registered through
 * the test-side fixture code and answered to a real grpc-js call, the journal, a violation for an unknown field, and
 * the reason the kind exists: a SIBLING container on an internal (sealed) network reaches the simulator by name.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { resolve } from 'node:path';
import * as grpc from '@grpc/grpc-js';
import { grpcSim } from '../env/catalog/grpc-sim.ts';
import type { GrpcStubDependency } from '../deps/legacy-config.ts';
import { docker, RUN_DOCKER, startKind, type RunningKind } from '../deps/kind-container.ts';
import { encodeMessage, ProtoContract } from './proto.ts';
import { GrpcStub, StubViolation } from './stub.ts';

const TESTDATA_SERVICE = resolve(import.meta.dirname, 'testdata');
const TESTDATA_DEPS = resolve(TESTDATA_SERVICE, 'deps');
const LEDGER_PROTO = resolve(TESTDATA_DEPS, 'ledger/ledger.proto');
const DEBIT = 'acme.ledger.v1.Ledger/Debit';
const CONTAINER = 'm7gr-sim';
const NETWORK = 'm7gr-net';
const CLIENT = 'm7gr-client';

const contract = ProtoContract.load(LEDGER_PROTO, { rootDir: TESTDATA_DEPS });
const debit = contract.method(DEBIT)!;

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

/** A gRPC unary call made with nothing but node:http2, run inside a container (no packages there). */
const HTTP2_CLIENT = `
const http2 = require('node:http2');
const [authority, path, hex] = process.argv.slice(1);
const body = Buffer.from(hex, 'hex');
const head = Buffer.alloc(5);
head.writeUInt32BE(body.length, 1);
const session = http2.connect('http://' + authority);
const req = session.request({ ':method': 'POST', ':path': path, 'content-type': 'application/grpc', te: 'trailers' });
let headers = {}, trailers = {}; const chunks = [];
req.on('response', (h) => { headers = h; });
req.on('trailers', (t) => { trailers = t; });
req.on('data', (c) => chunks.push(c));
req.on('error', (e) => { console.error(e.message); process.exit(1); });
req.on('end', () => {
  console.log(JSON.stringify({ status: trailers['grpc-status'] ?? headers['grpc-status'] ?? null, hex: Buffer.concat(chunks).toString('hex') }));
  session.close();
});
req.end(Buffer.concat([head, body]));
`;

describe('grpc-sim on the real image', { skip: !RUN_DOCKER }, () => {
  let run: RunningKind;
  let dep: GrpcStubDependency;

  before(async () => {
    docker('rm', '-f', CONTAINER, CLIENT);
    docker('network', 'rm', NETWORK);
    run = await startKind(grpcSim, CONTAINER, { contract: LEDGER_PROTO, serviceDir: TESTDATA_SERVICE });
    dep = { kind: 'grpc-stub', adminUrl: run.exports.adminUrl, contract: LEDGER_PROTO, depsDir: TESTDATA_DEPS };
  });

  after(() => {
    docker('rm', '-f', CLIENT);
    run?.stop(); // first: the simulator is still connected to the network
    docker('network', 'rm', NETWORK);
  });

  it('is healthy by its exec check, and the check answers from inside the container', () => {
    const check = run.exec(...(grpcSim.health as { exec: string[] }).exec);
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout), { ok: true });
  });

  it('answers a real grpc-js call to the published gRPC port from an expectation registered through the fixture code', async () => {
    const stub = await GrpcStub.open('ledger', dep);
    const handle = await stub.on(DEBIT, {
      request: { account_id: 'acc-docker' },
      reply: { entry_id: 'ent-docker', entry_status: 'POSTED' },
    });
    const res = await unary(
      `127.0.0.1:${run.external.ports.main}`,
      debit.grpcPath,
      encodeMessage(debit.requestType, { account_id: 'acc-docker' }),
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      const decoded = debit.responseType.toObject(debit.responseType.decode(res.body), { enums: String }) as Record<
        string,
        unknown
      >;
      assert.equal(decoded.entry_id, 'ent-docker');
      assert.equal(decoded.entry_status, 'POSTED');
    }
    const calls = await handle.calls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].request.account_id, 'acc-docker');
    assert.equal(calls[0].outcome, 'OK');
    await stub.cleanup();

    const journal = await fetch(`${dep.adminUrl}/__admin/journal`).then(
      (r) => r.json() as Promise<{ calls: unknown[] }>,
    );
    assert.ok(journal.calls.length >= 1);
  });

  it('refuses an unknown field and an undeclared method, and fails the test that was running', async () => {
    const stub = await GrpcStub.open('ledger', dep);
    await stub.on(DEBIT, { request: { account_id: 'acc-rogue' }, reply: { entry_id: 'e' } });
    const rogue = Buffer.concat([
      encodeMessage(debit.requestType, { account_id: 'acc-rogue' }),
      Buffer.from([0xba, 0x05, 0x01, 0x78]),
    ]);
    const refused = await unary(`127.0.0.1:${run.external.ports.main}`, debit.grpcPath, rogue);
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.err.code, grpc.status.INVALID_ARGUMENT);
    const missing = await unary(
      `127.0.0.1:${run.external.ports.main}`,
      '/acme.ledger.v1.Ledger/DeleteAll',
      Buffer.alloc(0),
    );
    assert.equal(missing.ok, false);
    await assert.rejects(
      () => stub.cleanup(),
      (error: unknown) =>
        error instanceof StubViolation &&
        /unknown protobuf field number 87/.test(error.message) &&
        /undeclared-method/.test(error.message),
    );
  });

  it('is reached by name from a sibling container on an internal network (what the sealed environment needs)', async () => {
    assert.equal(docker('network', 'create', '--internal', NETWORK).status, 0);
    assert.equal(docker('network', 'connect', '--alias', 'ledger', NETWORK, CONTAINER).status, 0);

    const stub = await GrpcStub.open('ledger', dep);
    await stub.on(DEBIT, {
      request: { account_id: 'acc-sealed' },
      reply: { entry_id: 'ent-sealed', entry_status: 'POSTED' },
    });
    const body = encodeMessage(debit.requestType, { account_id: 'acc-sealed' }).toString('hex');
    const result = docker(
      'run',
      '--rm',
      '--name',
      CLIENT,
      '--network',
      NETWORK,
      grpcSim.defaultImage,
      'node',
      '-e',
      HTTP2_CLIENT,
      'ledger:50051',
      debit.grpcPath,
      body,
    );
    assert.equal(result.status, 0, `${result.stderr}${result.stdout}`);
    const answer = JSON.parse(result.stdout.trim().split('\n').at(-1)!) as { status: string | null; hex: string };
    assert.equal(answer.status, '0');
    const message = Buffer.from(answer.hex, 'hex').subarray(5);
    const decoded = debit.responseType.toObject(debit.responseType.decode(message), { enums: String }) as Record<
      string,
      unknown
    >;
    assert.equal(decoded.entry_id, 'ent-sealed');
    assert.equal((await stub.calls({ method: DEBIT })).length, 1);
    await stub.cleanup();
  });
});
