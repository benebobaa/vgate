/**
 * The gRPC simulator: its tagged JSON, its admin API, and the `grpc-sim` container kind that ships it (files, command,
 * health, the bundle). The bundle is also run as a real `node` process here, so what the container runs is proven
 * without Docker; the Docker-gated test (sim-docker.test.ts) proves it on the pinned image.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import * as grpc from '@grpc/grpc-js';
import { buildGrpcSimulatorBundle, grpcSim, grpcSimDepsDir } from '../env/catalog/grpc-sim.ts';
import { kindOf } from '../env/catalog/index.ts';
import type { KindContext } from '../env/catalog/types.ts';
import type { GrpcStubDependency } from '../deps/legacy-config.ts';
import { encodeMessage, ProtoContract } from './proto.ts';
import { REDACTED } from './redact.ts';
import { startGrpcSimulator } from './sim/admin.ts';
import { GrpcStub, StubViolation } from './stub.ts';
import { fromWireJson, roundTrip, toWireJson } from './wire-json.ts';

const TESTDATA_SERVICE = resolve(import.meta.dirname, 'testdata');
const TESTDATA_DEPS = resolve(TESTDATA_SERVICE, 'deps');
const LEDGER_PROTO = resolve(TESTDATA_DEPS, 'ledger/ledger.proto');
const DEBIT = 'acme.ledger.v1.Ledger/Debit';

const contract = ProtoContract.load(LEDGER_PROTO, { rootDir: TESTDATA_DEPS });
const debit = contract.method(DEBIT)!;

function unary(
  address: string,
  path: string,
  body: Buffer,
  metadata = new grpc.Metadata(),
): Promise<{ ok: true; body: Buffer } | { ok: false; err: grpc.ServiceError }> {
  const client = new grpc.Client(address, grpc.credentials.createInsecure());
  return new Promise((done) => {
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

async function admin(
  adminUrl: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; text: string }> {
  const response = await fetch(`${adminUrl}/__admin${path}`, init);
  return { status: response.status, text: await response.text() };
}

describe('wire-json: values plain JSON cannot carry', () => {
  it('round-trips bytes, 64-bit integers, NaN/Infinity/-0 and regular expressions', () => {
    const value = {
      bytes: Buffer.from([0, 1, 254, 255]),
      big: 9007199254740993n,
      nan: Number.NaN,
      inf: Infinity,
      ninf: -Infinity,
      zero: -0,
      one: 1,
      re: /^tenant-\d+$/i,
      nested: { list: [Buffer.from('x'), 'plain', null, true] },
    };
    const back = roundTrip(value);
    assert.ok(Buffer.isBuffer(back.bytes));
    assert.deepEqual([...back.bytes], [0, 1, 254, 255]);
    assert.equal(back.big, 9007199254740993n);
    assert.ok(Number.isNaN(back.nan));
    assert.equal(back.inf, Infinity);
    assert.equal(back.ninf, -Infinity);
    assert.ok(Object.is(back.zero, -0));
    assert.equal(back.one, 1);
    assert.equal(back.re.source, '^tenant-\\d+$');
    assert.equal(back.re.flags, 'i');
    assert.deepEqual(back.nested.list.slice(1), ['plain', null, true]);
  });

  it('reads an ordinary object that only looks like a tag as an ordinary object', () => {
    assert.deepEqual(fromWireJson('{"$bytes":5}'), { $bytes: 5 });
    assert.deepEqual(fromWireJson('{"$bigint":"12x"}'), { $bigint: '12x' });
    assert.deepEqual(fromWireJson('{"$number":"7"}'), { $number: '7' });
    assert.equal(toWireJson(undefined), undefined);
  });
});

describe('admin API of the simulator', () => {
  it('answers health, lists the methods, and refuses what it does not know', async () => {
    const sim = await startGrpcSimulator({ contract: LEDGER_PROTO, rootDir: TESTDATA_DEPS });
    try {
      assert.deepEqual(JSON.parse((await admin(sim.adminUrl, '/health')).text), { ok: true });
      const info = JSON.parse((await admin(sim.adminUrl, '/info')).text) as {
        methods: Array<{ name: string; streaming: string }>;
      };
      assert.ok(info.methods.some((m) => m.name === DEBIT && m.streaming === 'unary'));
      assert.equal((await admin(sim.adminUrl, '/nope')).status, 404);
      assert.equal((await admin(sim.adminUrl, '/expectations', { method: 'POST', body: '{nope' })).status, 400);
      assert.equal((await admin(sim.adminUrl, '/expectations', { method: 'POST', body: '' })).status, 400);
      assert.equal((await admin(sim.adminUrl, '/expectations', { method: 'POST', body: '[]' })).status, 422);
      assert.equal((await admin(sim.adminUrl, '/expectations', { method: 'DELETE' })).status, 400);
    } finally {
      await sim.close();
    }
  });

  it('validates a registered expectation again, whatever the sender checked', async () => {
    const sim = await startGrpcSimulator({ contract: LEDGER_PROTO, rootDir: TESTDATA_DEPS });
    try {
      const post = (body: unknown) =>
        admin(sim.adminUrl, '/expectations', { method: 'POST', body: JSON.stringify(body) });
      const REQ = { account_id: 'a' };

      const unknownField = await post({ owner: 'o', method: DEBIT, request: REQ, reply: { entry_id: 'e', rogue: 1 } });
      assert.equal(unknownField.status, 422);
      assert.match(unknownField.text, /unknown field \\"rogue\\"/);

      const wrongType = await post({ owner: 'o', method: DEBIT, request: REQ, reply: { entry_id: 42 } });
      assert.equal(wrongType.status, 422);
      assert.match(wrongType.text, /expected string, got number/);

      const undeclared = await post({ owner: 'o', method: 'acme.ledger.v1.Ledger/Nope', request: REQ, reply: {} });
      assert.equal(undeclared.status, 422);
      assert.match(undeclared.text, /not a declared gRPC method/);

      const streaming = await post({ owner: 'o', method: 'acme.ledger.v1.Ledger/BatchDebit', request: REQ, reply: {} });
      assert.equal(streaming.status, 422);
      assert.match(streaming.text, /client-streaming/);

      assert.match((await post({ method: DEBIT, request: REQ, reply: {} })).text, /owner/);
      assert.match(
        (await post({ owner: 'o', method: DEBIT, request: REQ, reply: {}, extra: 1 })).text,
        /unknown field\(s\) extra/,
      );
      assert.match(
        (await post({ owner: 'o', method: DEBIT, request: REQ, error: { status: 'MADE_UP' } })).text,
        /invalid gRPC status code/,
      );
      // A method that is not a string answers 422, not a 500.
      assert.equal((await post({ owner: 'o', method: 7, request: REQ, reply: {} })).status, 422);
      assert.equal((await post({ owner: 'o', method: { a: 1 }, request: REQ, reply: {} })).status, 422);

      // Nothing was registered by the refusals: a call is unmatched.
      const call = await unary(
        `${sim.host}:${sim.grpcPort}`,
        debit.grpcPath,
        encodeMessage(debit.requestType, { account_id: 'a' }),
      );
      assert.equal(call.ok, false);
      if (!call.ok) assert.equal(call.err.code, grpc.status.FAILED_PRECONDITION);
    } finally {
      await sim.close();
    }
  });

  it('refuses a request predicate: the stub takes JSON only', async () => {
    const sim = await startGrpcSimulator({ contract: LEDGER_PROTO, rootDir: TESTDATA_DEPS });
    const dep: GrpcStubDependency = {
      kind: 'grpc-stub',
      adminUrl: sim.adminUrl,
      contract: LEDGER_PROTO,
      depsDir: TESTDATA_DEPS,
    };
    try {
      const stub = await GrpcStub.open('ledger', dep);
      await assert.rejects(
        () => stub.on(DEBIT, { request: (() => true) as never, reply: { entry_id: 'e' } }),
        (error: unknown) =>
          error instanceof StubViolation && /predicates \(functions\) are not supported/.test(error.message),
      );
    } finally {
      await sim.close();
    }
  });

  it('matches on bytes, 64-bit integers, regular-expression metadata and enums sent over the admin API', async () => {
    const sim = await startGrpcSimulator({ contract: LEDGER_PROTO, rootDir: TESTDATA_DEPS });
    const dep: GrpcStubDependency = {
      kind: 'grpc-stub',
      adminUrl: sim.adminUrl,
      contract: LEDGER_PROTO,
      depsDir: TESTDATA_DEPS,
    };
    try {
      const stub = await GrpcStub.open('ledger', dep);
      const handle = await stub.on(DEBIT, {
        request: {
          idempotency_key: Buffer.from([0, 255, 7]),
          amount: { currency: 'EUR', units: 9007199254740993n },
        },
        metadata: { 'x-tenant-id': /^tenant-\d+$/ },
        reply: { entry_id: 'ent-wire', entry_status: 'POSTED', new_balance: { currency: 'EUR', units: '5' } },
      });
      const request = encodeMessage(debit.requestType, {
        account_id: 'a',
        idempotency_key: Buffer.from([0, 255, 7]),
        amount: { currency: 2, units: '9007199254740993' },
      });
      const md = new grpc.Metadata();
      md.set('x-tenant-id', 'tenant-42');
      const ok = await unary(`${sim.host}:${sim.grpcPort}`, debit.grpcPath, request, md);
      assert.equal(ok.ok, true);
      const calls = await handle.calls();
      assert.equal(calls.length, 1);
      assert.ok(Buffer.isBuffer(calls[0].request.idempotency_key));
      assert.equal((calls[0].request.amount as { units: string }).units, '9007199254740993');

      const wrongTenant = new grpc.Metadata();
      wrongTenant.set('x-tenant-id', 'tenant-x');
      const refused = await unary(`${sim.host}:${sim.grpcPort}`, debit.grpcPath, request, wrongTenant);
      assert.equal(refused.ok, false);
      await assert.rejects(() => stub.cleanup(), /unmatched-request/);
    } finally {
      await sim.close();
    }
  });

  it('masks credentials in the simulator before it stores anything', async () => {
    const sim = await startGrpcSimulator({ contract: LEDGER_PROTO, rootDir: TESTDATA_DEPS });
    const dep: GrpcStubDependency = {
      kind: 'grpc-stub',
      adminUrl: sim.adminUrl,
      contract: LEDGER_PROTO,
      depsDir: TESTDATA_DEPS,
    };
    const token = 'Bearer top-secret-token-987654';
    const apiKey = 'sk_live_secret_key_value_12345';
    try {
      const stub = await GrpcStub.open('ledger', dep);
      await stub.on(DEBIT, { request: { account_id: 'ok' }, reply: { entry_id: 'e' } });
      const md = new grpc.Metadata();
      md.set('authorization', token);
      md.set('x-api-key', apiKey);
      md.set('x-note', `contains ${token} inline`);
      await unary(
        `${sim.host}:${sim.grpcPort}`,
        debit.grpcPath,
        encodeMessage(debit.requestType, { account_id: 'ok' }),
        md,
      );
      await unary(
        `${sim.host}:${sim.grpcPort}`,
        debit.grpcPath,
        encodeMessage(debit.requestType, { account_id: 'x' }),
        md,
      );

      const raw = (await admin(sim.adminUrl, '/journal')).text;
      for (const secret of [token, apiKey, 'top-secret-token']) {
        assert.ok(!raw.includes(secret), `the journal as the admin API serves it holds no ${secret}`);
      }
      assert.ok(raw.includes(REDACTED));
      await assert.rejects(
        () => stub.cleanup(),
        (error: unknown) => error instanceof StubViolation && !error.message.includes('top-secret-token'),
      );
    } finally {
      await sim.close();
    }
  });

  it('removes one expectation, or every one of an owner, and only for that owner', async () => {
    const sim = await startGrpcSimulator({ contract: LEDGER_PROTO, rootDir: TESTDATA_DEPS });
    const dep: GrpcStubDependency = {
      kind: 'grpc-stub',
      adminUrl: sim.adminUrl,
      contract: LEDGER_PROTO,
      depsDir: TESTDATA_DEPS,
    };
    try {
      const a = await GrpcStub.open('ledger', dep);
      const b = await GrpcStub.open('ledger', dep);
      const ha = await a.on(DEBIT, { request: { account_id: 'a' }, reply: { entry_id: 'ea' } });
      await b.on(DEBIT, { request: { account_id: 'b' }, reply: { entry_id: 'eb' } });

      assert.equal(
        (await admin(sim.adminUrl, `/expectations/${ha.id}?owner=${b.owner}`, { method: 'DELETE' })).status,
        404,
      );
      await assert.rejects(() => b.remove(ha.id), /was not created by this test/);
      await ha.remove();
      const gone = await unary(
        `${sim.host}:${sim.grpcPort}`,
        debit.grpcPath,
        encodeMessage(debit.requestType, { account_id: 'a' }),
      );
      assert.equal(gone.ok, false);
      const still = await unary(
        `${sim.host}:${sim.grpcPort}`,
        debit.grpcPath,
        encodeMessage(debit.requestType, { account_id: 'b' }),
      );
      assert.equal(still.ok, true);
      await assert.rejects(() => a.cleanup(), /unmatched-request/);
      await b.cleanup().then(
        () => assert.fail('the unmatched call of a, made while b was open, fails b too (fail-closed)'),
        (error: unknown) => assert.ok(error instanceof StubViolation),
      );
    } finally {
      await sim.close();
    }
  });
});

function context(options: Record<string, unknown>, envDir?: string): KindContext {
  return {
    name: 'ledger',
    options: { serviceDir: TESTDATA_SERVICE, ...options },
    internal: { host: 'ledger', ports: { main: 50051, admin: 8080 } },
    external: { host: '127.0.0.1', ports: { main: 55051, admin: 58080 } },
    envDir,
  };
}

describe('the grpc-sim kind', () => {
  const tmp: string[] = [];
  after(() => {
    for (const dir of tmp) rmSync(dir, { recursive: true, force: true });
  });
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'vgate-grpc-sim-test-'));
    tmp.push(dir);
    return dir;
  };

  it('is registered with the pinned Node image, a path option, an exec health check and no tcp check', () => {
    assert.equal(kindOf('grpc-sim'), grpcSim);
    assert.equal(grpcSim.defaultImage, 'node:24.23.0-alpine3.24');
    assert.deepEqual(grpcSim.ports, { main: 50051, admin: 8080 });
    assert.deepEqual(grpcSim.pathOptions, ['contract']);
    assert.ok('exec' in grpcSim.health, 'a sealed environment is checked from inside: never tcp');
    assert.deepEqual(grpcSim.health, { exec: ['wget', '-q', '-O-', 'http://127.0.0.1:8080/__admin/health'] });
  });

  it('exports the gRPC address and the admin URL for both sides', () => {
    const ctx = context({ contract: LEDGER_PROTO });
    assert.deepEqual(grpcSim.exports(ctx.internal, ctx), {
      host: 'ledger',
      port: '50051',
      url: 'ledger:50051',
      adminUrl: 'http://ledger:8080',
    });
    assert.deepEqual(grpcSim.exports(ctx.external, ctx), {
      host: '127.0.0.1',
      port: '55051',
      url: '127.0.0.1:55051',
      adminUrl: 'http://127.0.0.1:58080',
    });
  });

  it('writes the root .proto, every import it needs and ONE bundle; mounts them read-only at /opt/grpc-sim', () => {
    const envDir = tempDir();
    const ctx = context({ contract: LEDGER_PROTO }, envDir);
    const files = grpcSim.files!(ctx);
    assert.deepEqual(Object.keys(files).sort(), ['proto/common/money.proto', 'proto/ledger/ledger.proto', 'sim.mjs']);
    assert.equal(files['proto/ledger/ledger.proto'], readFileSync(LEDGER_PROTO, 'utf8'));
    assert.deepEqual(grpcSim.mounts!(ctx), { [join(envDir, 'ledger')]: '/opt/grpc-sim' });
    assert.deepEqual(grpcSim.command!(ctx), [
      'node',
      '/opt/grpc-sim/sim.mjs',
      '/opt/grpc-sim/proto/ledger/ledger.proto',
      '--root',
      '/opt/grpc-sim/proto',
      '--grpc-port',
      '50051',
      '--admin-port',
      '8080',
      '--host',
      '0.0.0.0',
    ]);
    assert.deepEqual(
      grpcSim.command!(context({ contract: LEDGER_PROTO, service: 'acme.ledger.v1.Ledger' })).slice(5, 7),
      ['--service', 'acme.ledger.v1.Ledger'],
    );
  });

  it('refuses a missing contract, an unknown option, a contract outside <service>/deps and an import leaving it', () => {
    assert.throws(() => grpcSim.files!(context({})), /option "contract" is required/);
    assert.throws(() => grpcSim.files!(context({ contract: LEDGER_PROTO, mystery: 1 })), /unknown option\(s\) mystery/);
    assert.throws(
      () => grpcSim.files!(context({ contract: LEDGER_PROTO, service: 'nope.Service' })),
      /Service "nope.Service" not found/,
    );
    assert.throws(
      () => grpcSim.files!({ ...context({ contract: LEDGER_PROTO }), options: { contract: LEDGER_PROTO } }),
      /serviceDir is missing/,
    );

    const dir = tempDir();
    writeFileSync(
      join(dir, 'loose.proto'),
      'syntax = "proto3"; package p; service S { rpc M (E) returns (E); } message E {}',
    );
    assert.throws(
      () => grpcSim.files!(context({ contract: join(dir, 'loose.proto'), serviceDir: dir })),
      /must be a \.proto file inside .*deps/,
    );

    mkdirSync(join(dir, 'svc/deps/x'), { recursive: true });
    writeFileSync(join(dir, 'outside.proto'), 'syntax = "proto3"; message O {}');
    writeFileSync(
      join(dir, 'svc/deps/x/root.proto'),
      'syntax = "proto3"; package p; import "../../../outside.proto"; service S { rpc M (O) returns (O); }',
    );
    assert.throws(
      () => grpcSim.files!(context({ contract: join(dir, 'svc/deps/x/root.proto'), serviceDir: join(dir, 'svc') })),
      /escapes allowed directory/,
    );

    writeFileSync(
      join(dir, 'svc/deps/x/net.proto'),
      'syntax = "proto3"; package p; import "https://example.com/a.proto"; service S { rpc M (E) returns (E); } message E {}',
    );
    assert.throws(
      () => grpcSim.files!(context({ contract: join(dir, 'svc/deps/x/net.proto'), serviceDir: join(dir, 'svc') })),
      /is a URL/,
    );
  });

  it('takes the sandbox from the service directory, never from the nearest deps/ above the contract', () => {
    assert.equal(grpcSimDepsDir(context({ serviceDir: '/a/svc' })), '/a/svc/deps');
    assert.throws(() => grpcSimDepsDir({ ...context({}), options: {} }), /serviceDir is missing/);
  });

  it('bundles deterministically: two separate processes build the same bytes as this one', () => {
    const here = createHash('sha256').update(buildGrpcSimulatorBundle()).digest('hex');
    const script =
      "import { createHash } from 'node:crypto';" +
      `import { buildGrpcSimulatorBundle } from ${JSON.stringify(resolve(import.meta.dirname, '../env/catalog/grpc-sim.ts'))};` +
      "process.stdout.write(createHash('sha256').update(buildGrpcSimulatorBundle()).digest('hex'));";
    for (let run = 0; run < 2; run++) {
      const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        encoding: 'utf8',
        cwd: resolve(import.meta.dirname, '../..'),
      });
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout, here, `process ${run + 1} built other bytes`);
    }
  });

  it('has nothing of this machine in it, no store paths, one protobufjs and no proto-loader', () => {
    const bundle = buildGrpcSimulatorBundle();
    const repoRoot = resolve(import.meta.dirname, '../..');
    for (const forbidden of [repoRoot, homedir(), tmpdir(), '/Users/', '/home/', 'file://', 'node_modules/.pnpm']) {
      assert.ok(!bundle.includes(forbidden), `the bundle does not contain ${forbidden}`);
    }
    assert.ok(!/sourceMappingURL/.test(bundle), 'no source map');
    assert.match(
      bundle,
      /\n\/\/ node_modules\/@grpc\/grpc-js\/build\/src\/server\.js\n/,
      'module comments name the package, not the store',
    );
    assert.match(bundle, /^\/\*! Third-party notices/, 'the notices come first');
    assert.match(bundle, /\nimport \{ createRequire as __vgateRequire \} from 'node:module';/);
    const modules = [...bundle.matchAll(/^\/\/ node_modules\/((?:@[^/]+\/)?[^/]+)\//gm)].map((m) => m[1]);
    assert.ok(!modules.includes('@grpc/proto-loader'), 'proto-loader is stubbed out');
    assert.ok(!modules.includes('lodash.camelcase'));
    assert.equal(
      new Set(bundle.match(/"node_modules\/protobufjs\/src\/[a-z_/]+\.js"/g)).size > 0,
      true,
      'protobufjs is in the bundle',
    );
    assert.equal(bundle.match(/protobufjs@\d/g)?.length ?? 0, 1, 'a single protobufjs (the notice names it once)');
  });

  it('carries the licence text of every package it bundles', () => {
    const bundle = buildGrpcSimulatorBundle();
    const notices = bundle.slice(0, bundle.indexOf('*/'));
    for (const name of ['@grpc/grpc-js', 'protobufjs', 'long', '@js-sdsl/ordered-map']) {
      assert.match(
        notices,
        new RegExp(`\\n${name.replace('/', '\\/')}@\\d+\\.\\d+\\.\\d+ \\([A-Za-z0-9.-]+\\)\\n`),
        name,
      );
    }
    // protobufjs' BSD text sits in a LICENSE file only: esbuild alone drops it.
    assert.match(notices, /Copyright \(c\) 2016, Daniel Wirtz/);
    assert.match(notices, /Redistribution and use in source and binary forms/);
    assert.match(notices, /Apache License\s+Version 2\.0/);
    assert.match(notices, /MIT License|Permission is hereby granted/);
    // Every package that has a module in the bundle has its notice.
    const bundled = new Set([...bundle.matchAll(/^\/\/ node_modules\/((?:@[^/]+\/)?[^/]+)\//gm)].map((m) => m[1]));
    for (const name of bundled) assert.ok(notices.includes(`\n${name}@`), `a notice for ${name}`);
  });

  it('takes the runtime from VGATE_RUNTIME: two different runtimes give two different bundles, neither is this checkout', () => {
    const checkout = resolve(import.meta.dirname, '../..');
    const runtimeCopy = (marker: string): string => {
      const root = tempDir();
      for (const dir of ['framework/grpc']) {
        cpSync(join(checkout, dir), join(root, dir), {
          recursive: true,
          filter: (source) => !source.endsWith('.test.ts') && !source.includes('testdata'),
        });
      }
      symlinkSync(join(checkout, 'node_modules'), join(root, 'node_modules'));
      writeFileSync(join(root, 'package.json'), '{}');
      const main = join(root, 'framework/grpc/sim/main.ts');
      writeFileSync(main, `${readFileSync(main, 'utf8')}\nprocess.env.RUNTIME_MARKER = '${marker}';\n`);
      return root;
    };
    const a = runtimeCopy('runtime-a');
    const b = runtimeCopy('runtime-b');
    const before = process.env.VGATE_RUNTIME;
    try {
      process.env.VGATE_RUNTIME = a;
      const fromA = buildGrpcSimulatorBundle();
      process.env.VGATE_RUNTIME = b;
      const fromB = buildGrpcSimulatorBundle();
      process.env.VGATE_RUNTIME = tempDir(); // unusable: ignored, this checkout is used
      const fallback = buildGrpcSimulatorBundle();
      delete process.env.VGATE_RUNTIME;
      const plain = buildGrpcSimulatorBundle();
      assert.ok(fromA.includes('runtime-a') && !fromA.includes('runtime-b'));
      assert.ok(fromB.includes('runtime-b') && !fromB.includes('runtime-a'));
      assert.ok(!fallback.includes('RUNTIME_MARKER') && fallback === plain);
    } finally {
      if (before === undefined) delete process.env.VGATE_RUNTIME;
      else process.env.VGATE_RUNTIME = before;
    }
  });

  it('the bundle, run as a real node process on the files the kind writes, serves a real gRPC call', async () => {
    const envDir = tempDir();
    const ctx = context({ contract: LEDGER_PROTO }, envDir);
    for (const [path, contents] of Object.entries(grpcSim.files!(ctx))) {
      const file = join(envDir, 'ledger', path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    }
    const root = join(envDir, 'ledger');
    // The container's command, with the paths of this directory and loopback ports.
    const command = grpcSim.command!(ctx).map((part) => part.replace('/opt/grpc-sim', root));
    const portsAt = command.length - 6;
    command.splice(portsAt, 6, '--grpc-port', '0', '--admin-port', '0', '--host', '127.0.0.1');
    const child: ChildProcess = spawn(process.execPath, command.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      const ready = await new Promise<{ grpcPort: number; adminPort: number }>((done, fail) => {
        let out = '';
        let err = '';
        child.stderr!.on('data', (chunk: Buffer) => (err += chunk.toString()));
        child.stdout!.on('data', (chunk: Buffer) => {
          out += chunk.toString();
          const line = out.split('\n')[0];
          if (out.includes('\n')) done(JSON.parse(line) as { grpcPort: number; adminPort: number });
        });
        child.once('exit', (code) => fail(new Error(`simulator exited ${code}: ${err}`)));
        setTimeout(() => fail(new Error(`simulator did not start: ${err}`)), 20_000).unref();
      });
      const adminUrl = `http://127.0.0.1:${ready.adminPort}`;
      assert.equal((await admin(adminUrl, '/health')).status, 200);

      const dep: GrpcStubDependency = { kind: 'grpc-stub', adminUrl, contract: LEDGER_PROTO, depsDir: TESTDATA_DEPS };
      const stub = await GrpcStub.open('ledger', dep);
      const handle = await stub.on(DEBIT, {
        request: { account_id: 'acc-proc' },
        reply: { entry_id: 'ent-proc', entry_status: 'POSTED' },
      });
      const res = await unary(
        `127.0.0.1:${ready.grpcPort}`,
        debit.grpcPath,
        encodeMessage(debit.requestType, { account_id: 'acc-proc' }),
      );
      assert.equal(res.ok, true);
      assert.equal((await handle.calls()).length, 1);

      // A field no contract file declares: refused by the process, journaled, and it fails the test.
      const rogue = Buffer.concat([
        encodeMessage(debit.requestType, { account_id: 'acc-proc' }),
        Buffer.from([0xba, 0x05, 0x01, 0x78]),
      ]);
      const refused = await unary(`127.0.0.1:${ready.grpcPort}`, debit.grpcPath, rogue);
      assert.equal(refused.ok, false);
      await assert.rejects(() => stub.cleanup(), /unknown protobuf field number 87/);
    } finally {
      child.kill('SIGTERM');
    }
  });
});
