import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { iso8583Sim, SIMULATOR_SOURCE_FILES } from '../env/catalog/iso8583-sim.ts';
import { parseEnvironment } from '../env/declare.ts';
import { plan, writeKindFiles } from '../env/generate.ts';
import { Iso8583Client } from '../iso8583/client.ts';
import { decode, encode, frameBody } from '../iso8583/codec.ts';
import { parseSpec, type Iso8583Message } from '../iso8583/spec.ts';
import { iso8583Coverage, Iso8583Stub, StubViolation } from '../iso8583/stub.ts';
import { startIso8583Simulator, type JournalEntry } from './server.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const temps: string[] = [];
after(() => temps.forEach((d) => rmSync(d, { recursive: true, force: true })));

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Fictional core banking host specification used across simulator, client, stub, and Docker tests. */
function corebankSpecRaw(): Record<string, unknown> {
  return {
    iso8583: 1987,
    frame: { prefix: 2, encoding: 'binary' },
    mti: { encoding: 'ascii' },
    bitmap: { encoding: 'binary' },
    fields: {
      2: { name: 'pan', type: 'n', length: 19, variable: 'LL', sensitive: 'pan' },
      3: { name: 'processingCode', type: 'n', length: 6 },
      4: { name: 'amount', type: 'n', length: 12 },
      7: { name: 'transmissionDateTime', type: 'n', length: 10, format: 'MMDDhhmmss' },
      11: { name: 'stan', type: 'n', length: 6 },
      37: { name: 'rrn', type: 'an', length: 12 },
      39: { name: 'responseCode', type: 'an', length: 2 },
      41: { name: 'terminalId', type: 'ans', length: 8 },
      52: { name: 'pinBlock', type: 'b', length: 8, sensitive: 'secret' },
      70: { name: 'networkInfoCode', type: 'n', length: 3 },
    },
    messages: {
      '0200': { name: 'Financial request', required: [2, 3, 4, 7, 11, 37, 41], optional: [52], answer: '0210' },
      '0210': {
        name: 'Financial response',
        required: [3, 4, 7, 11, 37, 39, 41],
        responseCodes: ['00', '05', '51', '91', '96'],
      },
      '0420': { name: 'Reversal advice', required: [2, 3, 4, 7, 11, 37, 41], answer: '0430' },
      '0430': { name: 'Reversal response', required: [11, 37, 39, 41], responseCodes: ['00'] },
      '0800': { name: 'Network management', required: [7, 11, 70], answer: '0810' },
      '0810': { name: 'Network management response', required: [7, 11, 39, 70], responseCodes: ['00'] },
    },
    echo: [11, 37, 41],
  };
}

function writeSpecYaml(dir: string, raw: Record<string, unknown> = corebankSpecRaw()): string {
  const path = join(dir, 'corebank.iso8583.yaml');
  writeFileSync(path, stringify(raw));
  return path;
}

function financialRequest(stan: string, overrides: Partial<Record<number, string>> = {}): Iso8583Message {
  return {
    mti: '0200',
    fields: {
      2: '4000001234560002',
      3: '000000',
      4: '000000050000',
      7: '1207183000',
      11: stan,
      37: `RRN000${stan}`,
      41: 'TERM0001',
      ...overrides,
    },
  };
}

function financialAnswerFields(code: string): Record<number, string> {
  return { 3: '000000', 4: '000000050000', 7: '1207183000', 39: code };
}

/** Sends raw bytes to a TCP port and waits for the peer to process EOF and close the connection. */
async function sendRawTcp(host: string, port: number, payload: Buffer): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const sock = createConnection({ host, port }, () => {
      sock.end(payload);
    });
    sock.resume();
    sock.once('error', reject);
    sock.once('close', () => resolvePromise());
  });
}

/** Sends raw bytes and waits up to `waitMs` for any reply bytes (returning null when host stays silent). */
async function sendRawExpectSilenceOrData(
  host: string,
  port: number,
  payload: Buffer,
  waitMs = 120,
): Promise<Buffer | null> {
  return new Promise<Buffer | null>((resolvePromise, reject) => {
    const sock = createConnection({ host, port }, () => {
      sock.write(payload);
    });
    let done = false;
    const finish = (value: Buffer | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolvePromise(value);
    };
    const timer = setTimeout(() => finish(null), waitMs);
    sock.once('data', (chunk: Buffer) => finish(chunk));
    sock.once('error', (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

async function fetchJournal(adminUrl: string): Promise<JournalEntry[]> {
  const res = (await (await fetch(`${adminUrl}/__admin/requests`)).json()) as { requests: JournalEntry[] };
  return res.requests;
}

describe('simulator import graph & native Node execution (no tsx, no node_modules)', () => {
  it('import graph equals SIMULATOR_SOURCE_FILES in both directions and uses only node: / relative .ts imports', () => {
    const frameworkDir = resolve(import.meta.dirname, '..');
    const entry = resolve(import.meta.dirname, 'main.ts');
    const visited = new Set<string>();
    const queue: string[] = [entry];
    const importRe = /\b(?:import|export)\b[^'"]*?\bfrom\s+['"]([^'"]+)['"]/g;

    while (queue.length > 0) {
      const file = queue.shift()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const src = readFileSync(file, 'utf8');

      assert.doesNotMatch(src, /\b(?:enum|namespace)\s+\w+/, `${file} must use erasable TypeScript only`);

      for (const match of src.matchAll(importRe)) {
        const spec = match[1];
        if (spec.startsWith('node:')) continue;
        assert.ok(
          spec.startsWith('./') || spec.startsWith('../'),
          `${file} imports non-builtin/non-relative specifier "${spec}"`,
        );
        assert.ok(spec.endsWith('.ts'), `${file} relative import "${spec}" must include .ts extension`);
        queue.push(resolve(dirname(file), spec));
      }
    }

    // Item 7: bidirectional equality between the actual import graph and SIMULATOR_SOURCE_FILES.
    const visitedRelative = [...visited].map((abs) => relative(frameworkDir, abs).replaceAll('\\', '/')).sort();
    const expectedRelative = [...SIMULATOR_SOURCE_FILES].sort();
    assert.deepEqual(visitedRelative, expectedRelative);
  });

  it('reads the simulator sources from VGATE_RUNTIME, the runtime vgate extracted (not from next to its own code)', () => {
    // In the standalone binary this module's directory holds no sources; `vgate up` sets VGATE_RUNTIME in its process.
    const runtime = makeTempDir('vgate-iso-runtime-');
    for (const rel of SIMULATOR_SOURCE_FILES) {
      const target = join(runtime, 'framework', rel);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(resolve(import.meta.dirname, '..', rel), target);
      writeFileSync(target, `${readFileSync(target, 'utf8')}\n// from-runtime-copy\n`);
    }
    const specPath = writeSpecYaml(makeTempDir('vgate-iso-spec-'));
    const ctx = {
      name: 'corebank',
      options: { spec: specPath },
      external: { host: '127.0.0.1', ports: { main: 0, admin: 0 } },
      internal: { host: 'corebank', ports: { main: 8583, admin: 8080 } },
      envDir: makeTempDir('vgate-iso-env-'),
    };
    const before = process.env.VGATE_RUNTIME;
    try {
      process.env.VGATE_RUNTIME = runtime;
      assert.match(iso8583Sim.files!(ctx)['iso8583/rules.ts'], /from-runtime-copy/);
      process.env.VGATE_RUNTIME = makeTempDir('vgate-iso-empty-'); // unusable: ignored
      assert.doesNotMatch(iso8583Sim.files!(ctx)['iso8583/rules.ts'], /from-runtime-copy/);
    } finally {
      if (before === undefined) delete process.env.VGATE_RUNTIME;
      else process.env.VGATE_RUNTIME = before;
    }
  });

  it('spawns node on iso8583Sim.files(ctx) written to an isolated temp dir outside the repo (no node_modules)', async () => {
    const dir = makeTempDir('vgate-iso-isolated-');
    const specPath = writeSpecYaml(dir);
    const stageRoot = join(dir, 'stage');
    mkdirSync(stageRoot, { recursive: true });

    const files = iso8583Sim.files!({
      name: 'corebank',
      options: { spec: specPath },
      external: { host: '127.0.0.1', ports: { main: 0, admin: 0 } },
      internal: { host: 'corebank', ports: { main: 8583, admin: 8080 } },
      envDir: stageRoot,
    });
    const prefixed: Record<string, string> = {};
    for (const [rel, contents] of Object.entries(files)) prefixed[`corebank/${rel}`] = contents;
    writeKindFiles(stageRoot, prefixed);

    const stagedDir = join(stageRoot, 'corebank');
    const mainTs = join(stagedDir, 'sim/main.ts');
    const specJsonPath = join(stagedDir, 'spec.json');
    const spec = parseSpec(corebankSpecRaw());

    const [major, minor] = process.versions.node.split('.').map(Number);
    const nodeArgs = major < 22 || (major === 22 && minor < 18) ? ['--experimental-strip-types'] : [];
    const child = spawn(
      process.execPath,
      [...nodeArgs, mainTs, specJsonPath, '--tcp-port', '0', '--admin-port', '0', '--host', '127.0.0.1'],
      { cwd: stagedDir, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const client = { ref: null as Iso8583Client | null };
    try {
      const ready = await new Promise<{ tcpPort: number; adminPort: number }>((resolveReady, rejectReady) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => rejectReady(new Error(`child sim did not start; stderr=${stderr}`)), 10_000);
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          const nl = stdout.indexOf('\n');
          if (nl !== -1) {
            clearTimeout(timer);
            resolveReady(JSON.parse(stdout.slice(0, nl)) as { tcpPort: number; adminPort: number });
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`child sim exited early (${String(code)}): ${stderr}`));
        });
      });

      const health = await fetch(`http://127.0.0.1:${ready.adminPort}/__admin/health`);
      assert.equal(health.status, 200);

      const post = await fetch(`http://127.0.0.1:${ready.adminPort}/__admin/stubs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mti: '0200',
          match: { 11: '100001' },
          answer: { fields: financialAnswerFields('00') },
        }),
      });
      assert.equal(post.status, 201);

      client.ref = new Iso8583Client('127.0.0.1', ready.tcpPort, spec);
      const answer = await client.ref.send(financialRequest('100001'));
      assert.equal(answer.mti, '0210');
      assert.equal(answer.fields[39], '00');
      assert.equal(answer.fields[11], '100001');
      assert.equal(answer.fields[37], 'RRN000100001');
      assert.equal(answer.fields[41], 'TERM0001');
    } finally {
      await client.ref?.close();
      child.kill('SIGTERM');
      await new Promise<void>((done) => {
        if (child.exitCode !== null) done();
        else child.once('exit', () => done());
      });
    }
  });
});

describe('in-process simulator + Iso8583Client', () => {
  it('refuses to answer requests that break requestViolations and journals masked request-violation (Item 1 / probe1 A)', async () => {
    const spec = parseSpec(corebankSpecRaw());
    const sim = await startIso8583Simulator({ spec, host: '127.0.0.1', tcpPort: 0, adminPort: 0 });
    try {
      const post = await fetch(`${sim.adminUrl}/__admin/stubs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mti: '0200',
          match: { 11: '111111' },
          answer: { fields: financialAnswerFields('00') },
        }),
      });
      assert.equal(post.status, 201);

      // Undocumented field 70 on 0200 (with sensitive PAN & PIN present)
      const wireUndoc = encode(spec, financialRequest('111111', { 70: '301', 52: 'DEADBEEFCAFEBABE' }));
      const reply1 = await sendRawExpectSilenceOrData(sim.host, sim.tcpPort, wireUndoc);
      assert.equal(reply1, null, 'simulator must NEVER answer a request carrying an undocumented field');

      // Missing required fields 2 and 4 on 0200
      const missingReq = financialRequest('111111');
      delete missingReq.fields[2];
      delete missingReq.fields[4];
      const reply2 = await sendRawExpectSilenceOrData(sim.host, sim.tcpPort, encode(spec, missingReq));
      assert.equal(reply2, null, 'simulator must NEVER answer a request missing required fields');

      const journal = await fetchJournal(sim.adminUrl);
      assert.equal(journal.length, 2);
      assert.ok(journal[0].connection.length > 0);
      assert.equal(journal[0].stubId, null);
      assert.equal(journal[0].answer, null);
      assert.equal(journal[0].error?.kind, 'request-violation');
      assert.ok(
        journal[0].error?.kind === 'request-violation' &&
          journal[0].error.reasons.some((r) => /field 70.*not documented/.test(r)),
      );
      // Sensitive fields are masked in the journaled message!
      assert.equal(journal[0].message?.fields[2], '400000******0002');
      assert.equal(journal[0].message?.fields[52], '<8 bytes>');
      assert.equal(journal[1].error?.kind, 'request-violation');
      assert.ok(
        journal[1].error?.kind === 'request-violation' &&
          journal[1].error.reasons.some((r) => /missing required field 4/.test(r)),
      );
    } finally {
      await sim.close();
    }
  });

  it('journals answer only after socket.write succeeds and records answer-not-sent when client disconnects before delayed write (Item 2)', async () => {
    const spec = parseSpec(corebankSpecRaw());
    const sim = await startIso8583Simulator({ spec, host: '127.0.0.1', tcpPort: 0, adminPort: 0 });
    try {
      const post = await fetch(`${sim.adminUrl}/__admin/stubs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mti: '0200',
          match: { 11: '150001' },
          answer: { fields: financialAnswerFields('00') },
          delayMs: 80,
        }),
      });
      assert.equal(post.status, 201);

      // Client sends request and immediately closes socket before the 80ms delay expires
      await sendRawTcp(sim.host, sim.tcpPort, encode(spec, financialRequest('150001')));
      // Before delay elapses, answer is still null (not prematurely journalled!)
      const mid = await fetchJournal(sim.adminUrl);
      assert.equal(mid.length, 1);
      assert.equal(mid[0].answer, null);

      await sleep(130);
      const afterDelay = await fetchJournal(sim.adminUrl);
      assert.equal(afterDelay[0].answer, null);
      assert.equal(afterDelay[0].error?.kind, 'answer-not-sent');
    } finally {
      await sim.close();
    }
  });

  it('supports stub matching, latest-stub-wins, out-of-order delayed answers on one connection, noAnswer, decode errors, and admin refusals', async () => {
    const spec = parseSpec(corebankSpecRaw());
    const sim = await startIso8583Simulator({ spec, host: '127.0.0.1', tcpPort: 0, adminPort: 0 });
    const client = new Iso8583Client(sim.host, sim.tcpPort, spec);

    try {
      const healthRes = await fetch(`${sim.adminUrl}/__admin/health`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { ok: true });

      // Admin refusals: empty match, undocumented response code, echo mismatch, missing required, delayMs > 60000 / float
      for (const badBody of [
        { mti: '0200', match: {}, answer: { fields: financialAnswerFields('00') } },
        { mti: '0200', match: { 11: '000001' }, answer: { fields: financialAnswerFields('99') } },
        { mti: '0200', match: { 11: '000001' }, answer: { fields: { ...financialAnswerFields('00'), 11: '999999' } } },
        { mti: '0200', match: { 11: '000001' }, answer: { fields: { 39: '00' } } },
        { mti: '0200', match: { 11: '000001' }, noAnswer: true, delayMs: 60001 },
        { mti: '0200', match: { 11: '000001' }, noAnswer: true, delayMs: 12.5 },
      ]) {
        const res = await fetch(`${sim.adminUrl}/__admin/stubs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(badBody),
        });
        assert.equal(res.status, 422);
      }

      const badJsonRes = await fetch(`${sim.adminUrl}/__admin/stubs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{broken',
      });
      assert.equal(badJsonRes.status, 400);

      const missingDel = await fetch(`${sim.adminUrl}/__admin/stubs/does-not-exist`, { method: 'DELETE' });
      assert.equal(missingDel.status, 404);

      const addStub = async (body: unknown): Promise<string> => {
        const r = await fetch(`${sim.adminUrl}/__admin/stubs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(r.status, 201);
        return ((await r.json()) as { id: string }).id;
      };

      await addStub({ mti: '0200', match: { 11: '200001' }, answer: { fields: financialAnswerFields('00') } });
      const secondId = await addStub({
        mti: '0200',
        match: { 11: '200001' },
        answer: { fields: financialAnswerFields('51') },
      });

      const ans1 = await client.send(financialRequest('200001'));
      assert.equal(ans1.fields[39], '51');

      const delRes = await fetch(`${sim.adminUrl}/__admin/stubs/${secondId}`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      const ans2 = await client.send(financialRequest('200001'));
      assert.equal(ans2.fields[39], '00');

      // Out-of-order delayed answers on ONE TCP connection
      await addStub({
        mti: '0200',
        match: { 11: '300001' },
        answer: { fields: financialAnswerFields('05') },
        delayMs: 120,
      });
      await addStub({
        mti: '0200',
        match: { 11: '300002' },
        answer: { fields: financialAnswerFields('00') },
        delayMs: 5,
      });

      const order: string[] = [];
      const [slowAns, fastAns] = await Promise.all([
        client.send(financialRequest('300001')).then((a) => {
          order.push(a.fields[11]);
          return a;
        }),
        client.send(financialRequest('300002')).then((a) => {
          order.push(a.fields[11]);
          return a;
        }),
      ]);
      assert.equal(slowAns.fields[11], '300001');
      assert.equal(slowAns.fields[39], '05');
      assert.equal(fastAns.fields[11], '300002');
      assert.equal(fastAns.fields[39], '00');
      assert.deepEqual(order, ['300002', '300001']);

      await addStub({ mti: '0200', match: { 11: '400001' }, noAnswer: true });
      await assert.rejects(() => client.send(financialRequest('400001'), { timeoutMs: 80 }), /timed out/);
      await assert.rejects(() => client.send(financialRequest('499999'), { timeoutMs: 80 }), /timed out/);
      await assert.rejects(() => client.send({ mti: '0200', fields: { 11: '500001' } }), /refused before sending/);

      // Decode error journalled with kind: 'decode' without breaking subsequent valid traffic
      await sendRawTcp(sim.host, sim.tcpPort, frameBody(spec, Buffer.from('BAD!', 'ascii')));
      const afterBad = await client.send(financialRequest('200001'));
      assert.equal(afterBad.fields[39], '00');

      const journal = await fetchJournal(sim.adminUrl);
      assert.ok(journal.some((e) => e.message?.fields[11] === '400001' && e.stubId !== null && e.answer === null));
      assert.ok(journal.some((e) => e.message?.fields[11] === '499999' && e.stubId === null && e.answer === null));
      assert.ok(!journal.some((e) => e.message?.fields[11] === '500001'));
      assert.ok(
        journal.some((e) => e.message === null && e.error?.kind === 'decode' && /invalid MTI/.test(e.error.reason)),
      );

      const clearRes = await fetch(`${sim.adminUrl}/__admin/requests`, { method: 'DELETE' });
      assert.equal(clearRes.status, 200);
      assert.equal((await fetchJournal(sim.adminUrl)).length, 0);
    } finally {
      await client.close();
      await sim.close();
    }
  });

  it('refuses concurrent same-STAN sends synchronously before connect (Item 3 / probe1 C)', async () => {
    const spec = parseSpec(corebankSpecRaw());
    const sim = await startIso8583Simulator({ spec, host: '127.0.0.1', tcpPort: 0, adminPort: 0 });
    const client = new Iso8583Client(sim.host, sim.tcpPort, spec);
    try {
      await fetch(`${sim.adminUrl}/__admin/stubs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mti: '0200',
          match: { 11: '333333', 4: '000000050000' },
          answer: { fields: financialAnswerFields('00') },
          delayMs: 50,
        }),
      });
      const [first, second] = await Promise.allSettled([
        client.send(financialRequest('333333'), { timeoutMs: 1000 }),
        client.send(financialRequest('333333', { 4: '000000099999' }), { timeoutMs: 1000 }),
      ]);
      assert.equal(first.status, 'fulfilled');
      assert.equal(first.value.fields[39], '00');
      assert.equal(second.status, 'rejected');
      assert.match((second.reason as Error).message, /already has an in-flight request with STAN 333333/);
    } finally {
      await client.close();
      await sim.close();
    }
  });

  it('prevents a late no-STAN answer after timeout from leaking to the next no-STAN request, and rejects concurrent no-STAN sends (Item 3)', async () => {
    const noStanSpec = parseSpec({
      iso8583: 1987,
      frame: { prefix: 2, encoding: 'binary' },
      mti: { encoding: 'ascii' },
      bitmap: { encoding: 'binary' },
      fields: {
        37: { name: 'rrn', type: 'an', length: 12 },
        39: { name: 'rc', type: 'an', length: 2 },
      },
      messages: {
        '0800': { name: 'Ping', required: [37], answer: '0810' },
        '0810': { name: 'Pong', required: [37, 39], responseCodes: ['00', '05'] },
      },
      echo: [37],
    });

    // Server answers connection 1 after 120ms (with RRN of req 1), and connection 2 immediately (with RRN of req 2).
    let connCount = 0;
    const srv = createNetServer((sock) => {
      const idx = ++connCount;
      sock.on('data', (chunk: Buffer) => {
        const req = decode(noStanSpec, chunk);
        const reply = encode(noStanSpec, {
          mti: '0810',
          fields: { 37: req.fields[37], 39: idx === 1 ? '05' : '00' },
        });
        setTimeout(
          () => {
            if (!sock.destroyed && sock.writable) sock.write(reply);
          },
          idx === 1 ? 120 : 5,
        );
      });
    });
    const port = await new Promise<number>((res) =>
      srv.listen(0, '127.0.0.1', () => res((srv.address() as { port: number }).port)),
    );
    const client = new Iso8583Client('127.0.0.1', port, noStanSpec);
    try {
      // Concurrent no-STAN sends refused immediately
      const p1 = client.send({ mti: '0800', fields: { 37: 'REQ000000001' } }, { timeoutMs: 40 });
      await assert.rejects(
        () => client.send({ mti: '0800', fields: { 37: 'REQ000000002' } }, { timeoutMs: 500 }),
        /already has an in-flight request without STAN/,
      );
      await assert.rejects(() => p1, /timed out/);

      // Because client dropped & reconnected after no-STAN timeout, req 2 gets its own answer cleanly!
      const ans2 = await client.send({ mti: '0800', fields: { 37: 'REQ000000002' } }, { timeoutMs: 500 });
      assert.equal(ans2.fields[37], 'REQ000000002');
      assert.equal(ans2.fields[39], '00');
      assert.equal(connCount, 2);
    } finally {
      await client.close();
      await new Promise<void>((res) => srv.close(() => res()));
    }
  });

  it('fails a sole in-flight request on unknown/missing STAN immediately, and reports unmatched answers on close() when multiple are in flight (Item 3 / nit 10)', async () => {
    const spec = parseSpec(corebankSpecRaw());

    // Case 1: rogue host replies with unknown STAN while 1 request is in flight -> immediate failure (not timeout!)
    const rogueUnknownStan = createNetServer((sock) => {
      sock.once('data', () => {
        sock.write(
          encode(spec, {
            mti: '0210',
            fields: {
              3: '000000',
              4: '000000050000',
              7: '1207183000',
              11: '999999', // unknown STAN!
              37: 'RRN000600001',
              39: '00',
              41: 'TERM0001',
            },
          }),
        );
      });
    });
    const port1 = await new Promise<number>((res) =>
      rogueUnknownStan.listen(0, '127.0.0.1', () => res((rogueUnknownStan.address() as { port: number }).port)),
    );
    const client1 = new Iso8583Client('127.0.0.1', port1, spec);
    try {
      await assert.rejects(
        () => client1.send(financialRequest('600001'), { timeoutMs: 5000 }),
        /unknown STAN "999999"/,
      );
    } finally {
      await client1.close();
      await new Promise<void>((res) => rogueUnknownStan.close(() => res()));
    }

    // Case 1b: rogue host replies WITHOUT STAN (field 11 missing) while 1 request is in flight -> immediate failure
    const rogueMissingStan = createNetServer((sock) => {
      sock.once('data', () => {
        sock.write(
          encode(spec, {
            mti: '0210',
            fields: {
              3: '000000',
              4: '000000050000',
              7: '1207183000',
              37: 'RRN000600002',
              39: '00',
              41: 'TERM0001',
            },
          }),
        );
      });
    });
    const port1b = await new Promise<number>((res) =>
      rogueMissingStan.listen(0, '127.0.0.1', () => res((rogueMissingStan.address() as { port: number }).port)),
    );
    const client1b = new Iso8583Client('127.0.0.1', port1b, spec);
    try {
      await assert.rejects(
        () => client1b.send(financialRequest('600002'), { timeoutMs: 5000 }),
        /without STAN \(field 11\)/,
      );
    } finally {
      await client1b.close();
      await new Promise<void>((res) => rogueMissingStan.close(() => res()));
    }

    // Case 2: 2 requests in flight, rogue host replies with unknown STAN -> reported on close()
    const rogueMulti = createNetServer((sock) => {
      let sent = false;
      sock.on('data', () => {
        if (sent) return;
        sent = true;
        setTimeout(() => {
          if (!sock.destroyed && sock.writable) {
            sock.write(
              encode(spec, {
                mti: '0210',
                fields: {
                  3: '000000',
                  4: '000000050000',
                  7: '1207183000',
                  11: '888888',
                  37: 'RRN000600001',
                  39: '00',
                  41: 'TERM0001',
                },
              }),
            );
          }
        }, 20);
      });
    });
    const port2 = await new Promise<number>((res) =>
      rogueMulti.listen(0, '127.0.0.1', () => res((rogueMulti.address() as { port: number }).port)),
    );
    const client2 = new Iso8583Client('127.0.0.1', port2, spec);
    try {
      const results = await Promise.allSettled([
        client2.send(financialRequest('600011'), { timeoutMs: 100 }),
        client2.send(financialRequest('600012'), { timeoutMs: 100 }),
      ]);
      assert.equal(results[0].status, 'rejected');
      assert.equal(results[1].status, 'rejected');
      await assert.rejects(() => client2.close(), /unknown STAN "888888"/);
    } finally {
      await new Promise<void>((res) => rogueMulti.close(() => res()));
    }

    // Case 3: rogue host replies with undocumented response code -> rejected by answerViolations
    const rogueBadCode = createNetServer((sock) => {
      sock.once('data', () => {
        sock.write(
          encode(spec, {
            mti: '0210',
            fields: {
              3: '000000',
              4: '000000050000',
              7: '1207183000',
              11: '600021',
              37: 'RRN000600021',
              39: '88',
              41: 'TERM0001',
            },
          }),
        );
      });
    });
    const port3 = await new Promise<number>((res) =>
      rogueBadCode.listen(0, '127.0.0.1', () => res((rogueBadCode.address() as { port: number }).port)),
    );
    const client3 = new Iso8583Client('127.0.0.1', port3, spec);
    try {
      await assert.rejects(() => client3.send(financialRequest('600021')), /response code "88" is not documented/);
    } finally {
      await client3.close();
      await new Promise<void>((res) => rogueBadCode.close(() => res()));
    }
  });
});

describe('Iso8583Stub & iso8583Coverage against in-process simulator', () => {
  it('left-pads fixed n answer fields in stub() before validation/POST while refusing unpadded match/non-n/service requests (Item 13)', async () => {
    const dir = makeTempDir('vgate-iso-pad-');
    const specPath = writeSpecYaml(dir);
    const spec = parseSpec(corebankSpecRaw());
    const sim = await startIso8583Simulator({ spec, host: '127.0.0.1', tcpPort: 0, adminPort: 0 });
    const client = new Iso8583Client(sim.host, sim.tcpPort, spec);
    try {
      const dep = { kind: 'iso8583-stub' as const, adminUrl: sim.adminUrl, spec: specPath };
      const stub = Iso8583Stub.forDependency('corebank', dep);

      // Fixed n field 4 ('50000') and field 3 ('0') are left-padded before validation & POST
      await stub.stub({
        mti: '0200',
        match: { 11: '710001' },
        answer: { fields: { 3: '0', 4: '50000', 7: '1207183000', 39: '00' } },
      });
      const ans = await client.send(financialRequest('710001'));
      assert.equal(ans.fields[3], '000000');
      assert.equal(ans.fields[4], '000000050000');

      // Match is NEVER padded, too-long fixed n is NEVER truncated, non-n fixed fields are NEVER padded
      await assert.rejects(
        () =>
          stub.stub({
            mti: '0200',
            match: { 11: '42' },
            answer: { fields: financialAnswerFields('00') },
          }),
        StubViolation,
      );
      await assert.rejects(
        () =>
          stub.stub({
            mti: '0200',
            match: { 11: '710002' },
            answer: { fields: { 3: '000000', 4: '1234567890123', 7: '1207183000', 39: '00' } },
          }),
        StubViolation,
      );
      await assert.rejects(
        () =>
          stub.stub({
            mti: '0200',
            match: { 11: '710002' },
            answer: { fields: { 3: '000000', 4: '50000', 7: '1207183000', 39: '0' } },
          }),
        StubViolation,
      );

      await stub.cleanup();
    } finally {
      await client.close();
      await sim.close();
    }
  });

  it('scopes calls() errors per test, surfaces unreported lifetime errors in cleanup(), and isolates parallel/sequential workers (Item 4)', async () => {
    const dir = makeTempDir('vgate-iso-scope-');
    const specPath = writeSpecYaml(dir);
    const spec = parseSpec(corebankSpecRaw());
    const sim = await startIso8583Simulator({ spec, host: '127.0.0.1', tcpPort: 0, adminPort: 0 });
    const client = new Iso8583Client(sim.host, sim.tcpPort, spec);
    try {
      const dep = { kind: 'iso8583-stub' as const, adminUrl: sim.adminUrl, spec: specPath };

      // 1) Concurrent tests: workerA gets a request-violation on STAN 720001; workerB has a clean 0200 on STAN 720002.
      //    workerB.calls() MUST succeed (not poisoned by workerA's spec-breaking request)!
      const workerA = Iso8583Stub.forDependency('corebank', dep);
      const workerB = Iso8583Stub.forDependency('corebank', dep);

      await workerA.stub({ mti: '0200', match: { 11: '720001' }, answer: { fields: financialAnswerFields('00') } });
      await workerB.stub({ mti: '0200', match: { 11: '720002' }, answer: { fields: financialAnswerFields('51') } });

      // workerA's service sends a request missing required field 4 (with sensitive PAN & PIN)
      const badReqA = encode(spec, {
        mti: '0200',
        fields: {
          2: '4000009999990002',
          3: '000000',
          7: '1207183000',
          11: '720001',
          37: 'RRN000720001',
          41: 'TERM0001',
          52: 'DEADBEEFCAFEBABE',
        },
      });
      await sendRawTcp(sim.host, sim.tcpPort, badReqA);

      // workerB's service sends a clean request
      const bAns = await client.send(financialRequest('720002'));
      assert.equal(bAns.fields[39], '51');

      // workerB.calls() for 720002 succeeds cleanly!
      const bCalls = await workerB.calls({ mti: '0200', match: { 11: '720002' } });
      assert.equal(bCalls.length, 1);
      assert.equal(bCalls[0].fields[11], '720002');

      // workerA.calls() for 720001 throws StubViolation with request-violation and masked secrets!
      await assert.rejects(
        () => workerA.calls({ mti: '0200', match: { 11: '720001' } }),
        (err: unknown) => {
          assert.ok(err instanceof StubViolation);
          assert.match(err.message, /request-violation/);
          assert.match(err.message, /missing required field 4/);
          assert.match(err.message, /400000\*\*\*\*\*\*0002/);
          assert.match(err.message, /<8 bytes>/);
          assert.ok(!err.message.includes('4000009999990002'));
          assert.ok(!err.message.includes('DEADBEEFCAFEBABE'));
          return true;
        },
      );
      // Since workerA.calls() already reported the error, workerA.cleanup() removes stubs without double-throwing.
      await workerA.cleanup();
      // workerB's stub is still active after workerA.cleanup()!
      const bAnsAgain = await client.send(financialRequest('720002'));
      assert.equal(bAnsAgain.fields[39], '51');
      // Remove workerB's stub (note: workerB saw the earlier concurrent error during its lifetime and never reported it)
      await assert.rejects(() => workerB.cleanup(), /unreported error/);

      // 2) Sequential test after a bad decode frame: workerC gets a bad frame, never calls calls() ->
      //    workerC.cleanup() removes its stub AND throws StubViolation.
      await sleep(5);
      const workerC = Iso8583Stub.forDependency('corebank', dep);
      await workerC.stub({ mti: '0200', match: { 11: '720003' }, answer: { fields: financialAnswerFields('00') } });
      await sendRawTcp(sim.host, sim.tcpPort, frameBody(spec, Buffer.from('XXXX', 'ascii')));
      await assert.rejects(() => workerC.cleanup(), /unreported error[\s\S]*decode error/);
      // Stub was removed BEFORE cleanup() threw!
      await assert.rejects(() => client.send(financialRequest('720003'), { timeoutMs: 80 }), /timed out/);

      // 3) Next test (workerD) starts AFTER workerC's bad decode frame -> NOT poisoned!
      await sleep(5);
      const workerD = Iso8583Stub.forDependency('corebank', dep);
      const handleD = await workerD.stub({
        mti: '0200',
        match: { 11: '720004' },
        answer: { fields: financialAnswerFields('00') },
      });
      const dAns = await client.send(financialRequest('720004'));
      assert.equal(dAns.fields[39], '00');
      const dCalls = await handleD.calls();
      assert.equal(dCalls.length, 1);
      await workerD.cleanup();

      // 4) Label answer-not-built and answer-not-sent accurately (never mislabeled as decode error).
      const { createServer: createHttp } = await import('node:http');
      const nowIso = new Date().toISOString();
      const mockAdmin = createHttp((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            requests: [
              {
                id: 'err-build',
                connection: 'conn-1',
                receivedAt: new Date(Date.now() + 1000).toISOString(),
                message: financialRequest('720099'),
                stubId: 's1',
                answer: null,
                error: { kind: 'answer-not-built', reasons: ['missing required field 3'] },
              },
              {
                id: 'err-sent',
                connection: 'conn-2',
                receivedAt: new Date(Date.now() + 1000).toISOString(),
                message: financialRequest('720098'),
                stubId: 's2',
                answer: null,
                error: { kind: 'answer-not-sent', reason: 'client socket closed before answer could be written' },
              },
              {
                id: 'old-ignore',
                connection: 'conn-0',
                receivedAt: nowIso,
                message: null,
                stubId: null,
                answer: null,
                error: { kind: 'decode', reason: 'stale error from before stub creation' },
              },
            ],
          }),
        );
      });
      const mockPort = await new Promise<number>((res) =>
        mockAdmin.listen(0, '127.0.0.1', () => res((mockAdmin.address() as { port: number }).port)),
      );
      try {
        await sleep(5);
        const stubLabeled = Iso8583Stub.forDependency('corebank', {
          kind: 'iso8583-stub',
          adminUrl: `http://127.0.0.1:${mockPort}`,
          spec: specPath,
        });
        await assert.rejects(
          () => stubLabeled.calls({ mti: '0200', match: { 11: '720099' } }),
          (err: unknown) =>
            err instanceof StubViolation && /answer-not-built/.test(err.message) && !/decode error/.test(err.message),
        );
        await assert.rejects(
          () => stubLabeled.calls({ mti: '0200', match: { 11: '720098' } }),
          (err: unknown) =>
            err instanceof StubViolation && /answer-not-sent/.test(err.message) && !/decode error/.test(err.message),
        );
      } finally {
        mockAdmin.closeAllConnections();
        await new Promise<void>((res) => mockAdmin.close(() => res()));
      }
    } finally {
      await client.close();
      await sim.close();
    }
  });

  it('computes iso8583Coverage for both field-39 answers and field-39-less answers ("answered" + "no-answer") (Item 12)', async () => {
    const dir = makeTempDir('vgate-iso-cov-');
    const raw = {
      ...corebankSpecRaw(),
      messages: {
        ...(corebankSpecRaw().messages as Record<string, unknown>),
        '0800': { name: 'Heartbeat', required: [7, 11, 70], answer: '0810' },
        '0810': { name: 'Heartbeat response', required: [7, 11, 70] }, // NO field 39 / NO responseCodes!
      },
    };
    const specPath = writeSpecYaml(dir, raw);
    const spec = parseSpec(raw);
    const sim = await startIso8583Simulator({ spec, host: '127.0.0.1', tcpPort: 0, adminPort: 0 });
    try {
      const recorded: Array<{ dependency: string; operation: string; status: string | number }> = [];
      const dep = { kind: 'iso8583-stub' as const, adminUrl: sim.adminUrl, spec: specPath };
      const stub = Iso8583Stub.forDependency('corebank', dep, (r) => recorded.push(r));

      await stub.stub({ mti: '0200', match: { 11: '730001' }, answer: { fields: financialAnswerFields('00') } });
      await stub.stub({ mti: '0200', match: { 11: '730002' }, noAnswer: true });
      await stub.stub({
        mti: '0800',
        match: { 11: '730003' },
        answer: { fields: { 7: '1207183000', 70: '301' } },
      });

      assert.deepEqual(recorded, [
        { dependency: 'corebank', operation: '0200', status: '00' },
        { dependency: 'corebank', operation: '0200', status: 'no-answer' },
        { dependency: 'corebank', operation: '0800', status: 'answered' },
      ]);

      // 0200: 5 codes + no-answer = 6; 0420: 1 code + no-answer = 2; 0800 (no field 39): answered + no-answer = 2 => 10 rows
      const rows = iso8583Coverage('corebank', dep, recorded);
      assert.equal(rows.length, 10);
      assert.equal(rows.find((r) => r.operation === '0200' && r.status === '00')?.stubbed, true);
      assert.equal(rows.find((r) => r.operation === '0200' && r.status === 'no-answer')?.stubbed, true);
      assert.equal(rows.find((r) => r.operation === '0200' && r.status === '96')?.stubbed, false);
      assert.equal(rows.find((r) => r.operation === '0800' && r.status === 'answered')?.stubbed, true);
      assert.equal(rows.find((r) => r.operation === '0800' && r.status === 'no-answer')?.stubbed, false);

      await stub.cleanup();
    } finally {
      await sim.close();
    }
  });
});

describe('iso8583-sim catalog kind', () => {
  it('plans files, mounts, command, and exports cleanly (including with faults: true)', () => {
    const dir = makeTempDir('vgate-iso-cat-');
    const specPath = writeSpecYaml(dir);
    const envDir = join(dir, 'env');
    mkdirSync(envDir, { recursive: true });

    const decl = parseEnvironment(
      {
        app: {
          image: 'example-remit:dev',
          port: 8080,
          env: {
            COREBANK_HOST: '{corebank.host}',
            COREBANK_PORT: '{corebank.port}',
            COREBANK_URL: '{corebank.url}',
          },
        },
        dependencies: {
          corebank: { kind: 'iso8583-sim', spec: 'corebank.iso8583.yaml', faults: true },
        },
      },
      { service: dir, project: dir },
    )!;

    assert.equal(decl.dependencies.corebank.options.spec, specPath);

    const ports = new Map<string, number>([
      ['edge.api', 42001],
      ['app', 42002],
      ['corebank.main', 42003],
      ['corebank.admin', 42004],
    ]);

    const p = plan({
      service: 'remit',
      runId: 'r1',
      decl,
      hostPort: (k) => ports.get(k) ?? 0,
      subnet: '10.88.1.0/24',
      envDir,
    });

    assert.ok(p.files['corebank/package.json']);
    assert.ok(p.files['corebank/spec.json']);
    for (const rel of SIMULATOR_SOURCE_FILES) {
      assert.ok(p.files[`corebank/${rel}`], `missing planned file corebank/${rel}`);
    }
    const parsedJson = parseSpec(JSON.parse(p.files['corebank/spec.json']) as unknown);
    assert.equal(parsedJson.iso8583, 1987);

    const compose = p.compose as { services: { corebank: { image: string; volumes: string[]; command: string[] } } };
    assert.equal(compose.services.corebank.image, 'node:24.23.0-alpine3.24');
    assert.deepEqual(compose.services.corebank.volumes, [`${join(envDir, 'corebank')}:/opt/iso8583-sim:ro`]);
    assert.deepEqual(compose.services.corebank.command, [
      'node',
      '/opt/iso8583-sim/sim/main.ts',
      '/opt/iso8583-sim/spec.json',
      '--tcp-port',
      '8583',
      '--admin-port',
      '8080',
      '--host',
      '0.0.0.0',
    ]);

    assert.equal(p.appEnv.COREBANK_HOST, 'edge');
    assert.equal(p.appEnv.COREBANK_PORT, '30000');
    assert.equal(p.appEnv.COREBANK_URL, 'tcp://edge:30000');
    assert.equal(p.external.corebank.adminUrl, 'http://127.0.0.1:42004');
    assert.equal(p.external.corebank.port, '42003');
    assert.equal(p.external.corebank.proxy, 'corebank');

    assert.throws(
      () =>
        iso8583Sim.files!({
          name: 'corebank',
          options: {},
          external: { host: '127.0.0.1', ports: { main: 8583, admin: 8080 } },
          internal: { host: 'corebank', ports: { main: 8583, admin: 8080 } },
          envDir,
        }),
      /option "spec" is required/,
    );
    assert.throws(
      () =>
        iso8583Sim.mounts!({
          name: 'corebank',
          options: { spec: specPath },
          external: { host: '127.0.0.1', ports: { main: 8583, admin: 8080 } },
          internal: { host: 'corebank', ports: { main: 8583, admin: 8080 } },
        }),
      /envDir is required/,
    );
  });
});

describe('iso8583-sim in real node:24.23.0-alpine3.24 container (Docker integration)', { skip: !RUN_DOCKER }, () => {
  it('starts m6is-sim from catalog files/mounts/command and answers a stubbed 0200', async () => {
    const dir = makeTempDir('vgate-iso-docker-');
    const specPath = writeSpecYaml(dir);
    const envDir = join(dir, 'env');
    mkdirSync(envDir, { recursive: true });

    const containerName = 'm6is-sim';
    const ctx = {
      name: 'corebank',
      options: { spec: specPath },
      external: { host: '127.0.0.1', ports: { main: 0, admin: 0 } },
      internal: { host: 'corebank', ports: { main: 8583, admin: 8080 } },
      envDir,
    };

    const rawFiles = iso8583Sim.files!(ctx);
    const prefixed: Record<string, string> = {};
    for (const [rel, contents] of Object.entries(rawFiles)) prefixed[`corebank/${rel}`] = contents;
    writeKindFiles(envDir, prefixed);

    const mounts = iso8583Sim.mounts!(ctx);
    const cmd = iso8583Sim.command!(ctx);
    const volumeArgs = Object.entries(mounts).flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]);

    spawnSync('docker', ['rm', '-f', containerName], { encoding: 'utf8' });

    const client = { ref: null as Iso8583Client | null };
    try {
      const run = spawnSync(
        'docker',
        [
          'run',
          '-d',
          '--name',
          containerName,
          '-p',
          '127.0.0.1:0:8583',
          '-p',
          '127.0.0.1:0:8080',
          ...volumeArgs,
          iso8583Sim.defaultImage,
          ...cmd,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(run.status, 0, `docker run failed: ${run.stderr}`);

      const portOf = (containerPort: string): number => {
        const out = spawnSync('docker', ['port', containerName, containerPort], { encoding: 'utf8' });
        assert.equal(out.status, 0, `docker port ${containerPort} failed: ${out.stderr}`);
        const match = /:(\d+)\s*$/.exec(out.stdout.trim().split('\n')[0]);
        assert.ok(match, `unexpected docker port output: ${out.stdout}`);
        return Number(match[1]);
      };

      const tcpPort = portOf('8583/tcp');
      const adminPort = portOf('8080/tcp');
      const adminUrl = `http://127.0.0.1:${adminPort}`;

      const deadline = Date.now() + 20_000;
      let healthy = false;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${adminUrl}/__admin/health`);
          if (res.ok) {
            healthy = true;
            break;
          }
        } catch {
          // container still booting
        }
        await sleep(200);
      }
      if (!healthy) {
        const logs = spawnSync('docker', ['logs', containerName], { encoding: 'utf8' });
        assert.fail(`m6is-sim never became healthy; logs:\n${logs.stdout}\n${logs.stderr}`);
      }

      const stub = Iso8583Stub.forDependency('corebank', { kind: 'iso8583-stub', adminUrl, spec: specPath });
      const handle = await stub.stub({
        mti: '0200',
        match: { 11: '900001' },
        answer: { fields: financialAnswerFields('00') },
      });

      const spec = parseSpec(corebankSpecRaw());
      client.ref = new Iso8583Client('127.0.0.1', tcpPort, spec);
      const answer = await client.ref.send(financialRequest('900001'));
      assert.equal(answer.mti, '0210');
      assert.equal(answer.fields[39], '00');
      assert.equal(answer.fields[11], '900001');
      assert.equal(answer.fields[37], 'RRN000900001');
      assert.equal(answer.fields[41], 'TERM0001');

      const recordedCalls = await handle.calls();
      assert.equal(recordedCalls.length, 1);
      assert.equal(recordedCalls[0].mti, '0200');
      await stub.cleanup();
    } finally {
      await client.ref?.close();
      spawnSync('docker', ['rm', '-f', containerName], { encoding: 'utf8' });
    }
  });
});
