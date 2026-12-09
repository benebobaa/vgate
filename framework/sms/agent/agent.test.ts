import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AgentError, MAX_MESSAGES_PER_SIM, MAX_MESSAGE_AGE_MS, SimAgent, type SimConfig } from './agent.ts';
import { parseSims } from './config.ts';
import { FakeMmcli } from './fake-mmcli.ts';
import { Mmcli, MmcliError } from './mmcli.ts';
import { MIN_TOKEN_LENGTH, startAgentServer, tokenMatches, type RunningAgentServer } from './server.ts';

const A = '+6281200000001';
const B = '+6281200000002';
const SENDER = '+6281199998888';
const TOKEN = 'a-very-long-token-for-the-sim-agent-0123456789';

interface World {
  fake: FakeMmcli;
  agent: SimAgent;
  logs: string[];
  clock: { now: number };
}

function world(sims: SimConfig[] = [{ modem: { index: 0 }, number: A }], modems = 1): World {
  const fake = new FakeMmcli();
  for (let i = 0; i < modems; i++) fake.addModem(i);
  const logs: string[] = [];
  const clock = { now: Date.parse('2026-12-09T10:00:00Z') };
  const agent = new SimAgent({
    sims,
    mmcli: new Mmcli(fake.exec),
    log: (line) => logs.push(line),
    now: () => clock.now,
  });
  return { fake, agent, logs, clock };
}

const texts = (found: { messages: Array<{ text: string }> }) => found.messages.map((m) => m.text);

describe('mmcli parsing (ModemManager JSON)', () => {
  it('reads the modem list, a modem, the SMS list and one SMS from the documented shapes', async () => {
    const fake = new FakeMmcli();
    fake.addModem(3, { equipmentId: '860000000000042', state: 'registered', registration: 'home' });
    const sms = fake.receive(3, SENDER, 'Kode 482913');
    const mmcli = new Mmcli(fake.exec);
    assert.deepEqual(await mmcli.listModems(), ['/org/freedesktop/ModemManager1/Modem/3']);
    assert.deepEqual(await mmcli.modem(3), {
      index: 3,
      path: '/org/freedesktop/ModemManager1/Modem/3',
      equipmentId: '860000000000042',
      state: 'registered',
      registration: 'home',
      unlockRequired: undefined,
    });
    assert.deepEqual(await mmcli.listSms(3), [sms.path]);
    const read = await mmcli.readSms(sms.path);
    assert.deepEqual(read, {
      path: sms.path,
      number: SENDER,
      text: 'Kode 482913',
      hasData: false,
      state: 'received',
      pduType: 'deliver',
      storage: 'sim',
      timestamp: '2026-12-09T12:00:00+07:00',
    });
    assert.deepEqual(fake.calls, [
      'mmcli -L -J',
      'mmcli -m 3 -J',
      'mmcli -m 3 --messaging-list-sms -J',
      `mmcli -s ${sms.path} -J`,
    ]);
  });

  it('reads the nested form of the SMS list, an empty list and "--" values', async () => {
    const executor = (stdout: string) => ({
      run: () => Promise.resolve({ code: 0, stdout, stderr: '', missing: false, timedOut: false }),
      start: () => ({}),
    });
    const nested = new Mmcli(executor('{"modem":{"messaging":{"sms":["/org/freedesktop/ModemManager1/SMS/7"]}}}'));
    assert.deepEqual(await nested.listSms(0), ['/org/freedesktop/ModemManager1/SMS/7']);
    assert.deepEqual(await new Mmcli(executor('{}')).listSms(0), []);
    const dashes = new Mmcli(
      executor('{"modem":{"generic":{"state":"enabled","equipment-identifier":"--","unlock-required":"sim-pin"}}}'),
    );
    const info = await dashes.modem(1);
    assert.equal(info.equipmentId, undefined);
    assert.equal(info.unlockRequired, 'sim-pin');
    assert.equal(info.registration, undefined);
  });

  it('a missing binary, an mmcli error, a timeout and bad JSON are MmcliErrors that never hold a message', async () => {
    const fake = new FakeMmcli();
    fake.addModem(0);
    const sms = fake.receive(0, SENDER, 'RAHASIA 482913');
    const mmcli = new Mmcli(fake.exec);
    fake.malformedRead.add(sms.path);
    const malformed = await mmcli.readSms(sms.path).then(
      () => assert.fail('x'),
      (e: MmcliError) => e,
    );
    assert.equal(malformed.kind, 'malformed');
    assert.ok(!malformed.message.includes('RAHASIA') && !malformed.message.includes('482913'));
    fake.malformedRead.clear();
    fake.failRead.add(sms.path);
    await assert.rejects(
      mmcli.readSms(sms.path),
      (e: MmcliError) => e.kind === 'failed' && /couldn't find SMS/.test(e.message),
    );
    fake.missing = true;
    await assert.rejects(mmcli.listModems(), (e: MmcliError) => e.kind === 'missing');
    const slow = new Mmcli({
      run: () => Promise.resolve({ code: null, stdout: '', stderr: '', missing: false, timedOut: true }),
      start: () => ({}),
    });
    await assert.rejects(slow.listModems(), (e: MmcliError) => e.kind === 'timeout');
    await assert.rejects(mmcli.readSms('/etc/passwd'), /not an SMS path/);
  });

  it('keeps the agent token out of what mmcli is run with', async () => {
    const seen: Array<NodeJS.ProcessEnv | undefined> = [];
    const mmcli = new Mmcli({
      run: (_c, _a, options) => {
        seen.push(options?.env);
        return Promise.resolve({ code: 0, stdout: '{"modem-list":[]}', stderr: '', missing: false, timedOut: false });
      },
      start: () => ({}),
    });
    await mmcli.listModems();
    assert.ok(seen[0] && 'VGATE_SIM_AGENT_TOKEN' in seen[0] && seen[0].VGATE_SIM_AGENT_TOKEN === undefined);
  });
});

describe('sims.yaml', () => {
  it('parses an index and a quoted equipment identifier', () => {
    assert.deepEqual(
      parseSims(`sims:\n  - modem: 0\n    number: '${A}'\n  - modem: '860000000000001'\n    number: '${B}'\n`),
      [
        { modem: { index: 0 }, number: A },
        { modem: { equipmentId: '860000000000001' }, number: B },
      ],
    );
    assert.deepEqual(parseSims(`sims: [{ modem: '2', number: '${A}' }]`), [{ modem: { index: 2 }, number: A }]);
  });

  it('refuses every mistake with the entry and the rule', () => {
    const bad = (text: string, message: RegExp) => assert.throws(() => parseSims(text, 'sims.yaml'), message);
    bad('sims: [', /not valid YAML/);
    bad('- 1', /must be a map/);
    bad('sims: []', /non-empty list/);
    bad(`sims: [{ modem: 0, number: '${A}' }]\nextra: 1`, /unknown key\(s\) extra/);
    bad(`sims: [{ modem: 0, number: '${A}', pin: 1 }]`, /sims\[0\]: unknown key\(s\) pin/);
    bad('sims: [{ modem: 0, number: "0812"}]', /sims\[0\]\.number must be an E\.164/);
    bad(`sims: [{ modem: 0, number: ${A.slice(1)} }]`, /number must be an E\.164/);
    bad(`sims: [{ modem: 860000000000001, number: '${A}' }]`, /quote an equipment identifier/);
    bad(`sims: [{ modem: -1, number: '${A}' }]`, /modem index/);
    bad(`sims: [{ modem: 'a b', number: '${A}' }]`, /index \(0\) or a quoted equipment identifier/);
    bad(`sims: [{ modem: 0, number: '${A}' }, { modem: 1, number: '${A}' }]`, /listed twice/);
    bad(`sims: [{ modem: 0, number: '${A}' }, { modem: 0, number: '${B}' }]`, /already used by another SIM/);
  });
});

describe('the agent reads and keeps messages', () => {
  it('stores what it reads for a lease, and deletes it from the modem once stored', async () => {
    const { fake, agent, clock } = world();
    const lease = await agent.lease({ ttlSeconds: 60 });
    assert.equal(lease.number, A);
    clock.now += 1000;
    fake.receive(0, SENDER, 'Kode Anda 482913');
    await agent.pollOnce();
    const found = agent.messages(lease.id);
    assert.deepEqual(texts(found), ['Kode Anda 482913']);
    assert.equal(found.messages[0].to, A);
    assert.equal(found.messages[0].from, SENDER);
    assert.equal(found.lastSeq, 1);
    assert.equal(fake.modems.get(0)!.sms.length, 0, 'deleted from the modem');
    assert.deepEqual(fake.called('mmcli -m 0 --messaging-delete-sms='), [
      'mmcli -m 0 --messaging-delete-sms=/org/freedesktop/ModemManager1/SMS/0',
    ]);
    // Reading again finds nothing new and does not duplicate.
    await agent.pollOnce();
    assert.equal(agent.messages(lease.id).messages.length, 1);
  });

  it("a message that arrived before the lease began is read at the lease and is not the lease's", async () => {
    const { fake, agent, clock } = world();
    fake.receive(0, SENDER, 'kode lama 111111');
    clock.now += 5000;
    const lease = await agent.lease({ ttlSeconds: 60 });
    assert.deepEqual(texts(agent.messages(lease.id)), [], 'drained at the lease, before it began');
    assert.equal(fake.modems.get(0)!.sms.length, 0);
    clock.now += 1000;
    fake.receive(0, SENDER, 'kode baru 222222');
    await agent.pollOnce();
    assert.deepEqual(texts(agent.messages(lease.id)), ['kode baru 222222']);
  });

  it('a round already running when a lease is asked for does not let an older message into it', async () => {
    const fake = new FakeMmcli();
    fake.addModem(0);
    // The first round lists the modem's messages, then stalls before it reads them; a message lands meanwhile.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let stalled = false;
    const clock = { now: Date.parse('2026-12-09T10:00:00Z') };
    const exec = {
      run: async (command: string, args: string[], options?: Parameters<typeof fake.exec.run>[2]) => {
        const result = await fake.exec.run(command, args, options);
        if (args.includes('--messaging-list-sms') && !stalled) {
          stalled = true;
          await gate;
        }
        return result;
      },
      start: (...args: Parameters<typeof fake.exec.start>) => fake.exec.start(...args),
    };
    const agent = new SimAgent({
      sims: [{ modem: { index: 0 }, number: A }],
      mmcli: new Mmcli(exec),
      now: () => clock.now,
    });
    const slowRound = agent.pollOnce();
    await new Promise((done) => setTimeout(done, 20));
    fake.receive(0, SENDER, 'sebelum lease 333333'); // listed by nobody yet: the round's list was taken before it arrived
    const leasing = agent.lease({ ttlSeconds: 60 });
    clock.now += 50;
    release();
    const lease = await leasing;
    await slowRound;
    assert.deepEqual(texts(agent.messages(lease.id)), [], "read by the lease's own round, so before the lease began");
  });

  it('keeps a message it could not delete until the delete works, and never stores it twice', async () => {
    const { fake, agent, logs } = world();
    const lease = await agent.lease({ ttlSeconds: 60 });
    const sms = fake.receive(0, SENDER, 'kode 482913');
    fake.failDelete.add(sms.path);
    await agent.pollOnce();
    await agent.pollOnce();
    assert.equal(agent.messages(lease.id).messages.length, 1, 'stored once');
    assert.equal(fake.modems.get(0)!.sms.length, 1, 'still on the modem');
    assert.ok(logs.some((line) => /Device is busy/.test(line)));
    fake.failDelete.clear();
    await agent.pollOnce();
    assert.equal(agent.messages(lease.id).messages.length, 1);
    assert.equal(fake.modems.get(0)!.sms.length, 0);
  });

  it('leaves alone what is not a received text: a message still arriving, a draft, a status report, a binary message', async () => {
    const { fake, agent } = world();
    const lease = await agent.lease({ ttlSeconds: 60 });
    fake.receive(0, SENDER, 'bagian 1', { state: 'receiving' });
    fake.receive(0, SENDER, 'draf', { state: 'stored', pduType: 'submit' });
    fake.receive(0, SENDER, 'laporan', { pduType: 'status-report' });
    fake.receive(0, SENDER, undefined as unknown as string, { text: undefined, data: 'deadbeef' });
    await agent.pollOnce();
    assert.deepEqual(texts(agent.messages(lease.id)), []);
    assert.equal(fake.modems.get(0)!.sms.length, 4, 'none was deleted');
    // The multipart message completes: now it is the agent's.
    fake.modems.get(0)!.sms[0].state = 'received';
    await agent.pollOnce();
    assert.deepEqual(texts(agent.messages(lease.id)), ['bagian 1']);
  });

  it('a message that does not parse stays on the modem and nothing of it reaches the log', async () => {
    const { fake, agent, logs } = world();
    await agent.lease({ ttlSeconds: 60 });
    const sms = fake.receive(0, SENDER, 'RAHASIA 482913');
    fake.malformedRead.add(sms.path);
    await agent.pollOnce();
    assert.equal(fake.modems.get(0)!.sms.length, 1);
    assert.ok(logs.some((line) => /did not parse|does not parse/.test(line)));
    assert.ok(!logs.join('\n').includes('RAHASIA') && !logs.join('\n').includes('482913'));
  });

  it('a modem that is gone, unregistered, locked or unreadable makes its SIM not ready, with the reason', async () => {
    const { fake, agent, logs } = world();
    await agent.pollOnce();
    assert.deepEqual(agent.status(), [{ number: A, leased: false, ready: true }]);
    fake.modems.get(0)!.state = 'searching';
    fake.modems.get(0)!.registration = 'searching';
    await agent.pollOnce();
    assert.equal(agent.status()[0].ready, false);
    assert.ok(logs.some((line) => /modem is searching, not registered/.test(line)));
    fake.modems.get(0)!.state = 'registered';
    await agent.pollOnce();
    assert.equal(agent.status()[0].ready, true);
    assert.ok(logs.some((line) => /recovered/.test(line)));
    fake.modems.get(0)!.unlockRequired = 'sim-pin';
    await agent.pollOnce();
    assert.equal(agent.status()[0].ready, false);
    assert.ok(logs.some((line) => /locked \(sim-pin\)/.test(line)));
    fake.modems.get(0)!.unlockRequired = undefined;
    fake.modems.delete(0);
    await agent.pollOnce();
    assert.equal(agent.status()[0].ready, false);
    assert.ok(logs.some((line) => /modem 0 is not there/.test(line)));
    fake.addModem(0);
    fake.failList = true;
    await agent.pollOnce();
    assert.equal(agent.status()[0].ready, false);
    assert.ok(logs.some((line) => /could not list the modems/.test(line)));
    fake.failList = false;
    fake.malformedModem = true;
    await agent.pollOnce();
    assert.equal(agent.status()[0].ready, false);
    fake.malformedModem = false;
    fake.failListSms.add(0);
    await agent.pollOnce();
    assert.equal(agent.status()[0].ready, false);
    fake.failListSms.clear();
    await agent.pollOnce();
    assert.equal(agent.status()[0].ready, true);
  });

  it('finds a modem by equipment identifier, whichever index it has; logs only a hash of the identifier', async () => {
    const fake = new FakeMmcli();
    fake.addModem(0, { equipmentId: '860000000000001' });
    fake.addModem(5, { equipmentId: '860000000000002' });
    const logs: string[] = [];
    const agent = new SimAgent({
      sims: [{ modem: { equipmentId: '860000000000002' }, number: B }],
      mmcli: new Mmcli(fake.exec),
      log: (line) => logs.push(line),
    });
    const lease = await agent.lease({ ttlSeconds: 60 });
    fake.receive(5, SENDER, 'kode 1');
    fake.receive(0, SENDER, 'bukan untuk saya');
    await agent.pollOnce();
    assert.deepEqual(texts(agent.messages(lease.id)), ['kode 1']);
    assert.equal(fake.modems.get(0)!.sms.length, 1, 'the other modem was not touched');
    fake.modems.get(5)!.equipmentId = '860000000000009';
    await agent.pollOnce();
    assert.equal(agent.status()[0].ready, false);
    assert.ok(logs.some((line) => /no modem with equipment identifier [0-9a-f]{8}/.test(line)));
    assert.ok(!logs.join('\n').includes('8600000'));
  });
});

describe('leases', () => {
  it('are exclusive: a SIM goes to one test; a second gets the other SIM, then 409', async () => {
    const { agent } = world(
      [
        { modem: { index: 0 }, number: A },
        { modem: { index: 1 }, number: B },
      ],
      2,
    );
    const first = await agent.lease({ ttlSeconds: 60 });
    const second = await agent.lease({ ttlSeconds: 60 });
    assert.deepEqual([first.number, second.number], [A, B]);
    await assert.rejects(
      agent.lease({ ttlSeconds: 60 }),
      (e: AgentError) => e.status === 409 && /no SIM is free/.test(e.message),
    );
    await assert.rejects(
      agent.lease({ number: A, ttlSeconds: 60 }),
      (e: AgentError) => e.status === 409 && /is leased/.test(e.message),
    );
    assert.deepEqual(agent.status(), [
      { number: A, leased: true, ready: true },
      { number: B, leased: true, ready: true },
    ]);
    agent.release(first.id);
    assert.equal((await agent.lease({ number: A, ttlSeconds: 60 })).number, A);
  });

  it('two requests at the same moment never get the same SIM', async () => {
    const { agent } = world();
    const results = await Promise.allSettled([agent.lease({ ttlSeconds: 60 }), agent.lease({ ttlSeconds: 60 })]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  });

  it('a number the agent does not have is 404; bad requests are 400', async () => {
    const { agent } = world();
    await assert.rejects(agent.lease({ number: B, ttlSeconds: 60 }), (e: AgentError) => e.status === 404);
    await assert.rejects(agent.lease({ number: '0812', ttlSeconds: 60 }), (e: AgentError) => e.status === 400);
    for (const ttlSeconds of [29, 3601, 60.5, Number.NaN])
      await assert.rejects(
        agent.lease({ ttlSeconds }),
        (e: AgentError) => e.status === 400 && /30 to 3600/.test(e.message),
        String(ttlSeconds),
      );
    await agent.lease({ ttlSeconds: 30 });
  });

  it('a SIM that is not registered is not leased', async () => {
    const { fake, agent } = world();
    fake.modems.get(0)!.state = 'searching';
    await assert.rejects(agent.lease({ ttlSeconds: 60 }), (e: AgentError) => e.status === 409);
    await assert.rejects(
      agent.lease({ number: A, ttlSeconds: 60 }),
      (e: AgentError) => e.status === 409 && /not registered/.test(e.message),
    );
    assert.deepEqual(agent.status(), [{ number: A, leased: false, ready: false }]);
  });

  it('expire: the SIM is free again and the old lease is gone, with its messages', async () => {
    const { fake, agent, clock } = world();
    const lease = await agent.lease({ ttlSeconds: 30 });
    fake.receive(0, SENDER, 'kode 1');
    await agent.pollOnce();
    assert.equal(agent.messages(lease.id).messages.length, 1);
    clock.now += 30_000;
    assert.deepEqual(agent.status(), [{ number: A, leased: false, ready: true }]);
    assert.throws(
      () => agent.messages(lease.id),
      (e: AgentError) => e.status === 404,
    );
    const next = await agent.lease({ ttlSeconds: 30 });
    assert.notEqual(next.id, lease.id);
    assert.deepEqual(texts(agent.messages(next.id)), [], "the next lease does not see the last one's messages");
  });

  it('release ends the lease at once and drops what was read for it; an unknown or released lease is 404', async () => {
    const { fake, agent } = world();
    const lease = await agent.lease({ ttlSeconds: 60 });
    fake.receive(0, SENDER, 'kode 1');
    await agent.pollOnce();
    agent.release(lease.id);
    assert.throws(
      () => agent.messages(lease.id),
      (e: AgentError) => e.status === 404,
    );
    assert.throws(
      () => agent.release(lease.id),
      (e: AgentError) => e.status === 404,
    );
    assert.throws(
      () => agent.release('f'.repeat(32)),
      (e: AgentError) => e.status === 404,
    );
  });

  it('messagesNow reads the modem once more before it answers, so a mark is never behind the modem', async () => {
    const { fake, agent } = world();
    const lease = await agent.lease({ ttlSeconds: 60 });
    fake.receive(0, SENDER, 'masih di modem');
    assert.equal(agent.messages(lease.id).lastSeq, 0, 'not read yet');
    const now = await agent.messagesNow(lease.id, { afterSeq: Number.MAX_SAFE_INTEGER });
    assert.deepEqual(now, { messages: [], lastSeq: 1 });
    await assert.rejects(agent.messagesNow('f'.repeat(32)), (e: AgentError) => e.status === 404);
  });

  it('serve `since` and `afterSeq`, and reject a bad `since`', async () => {
    const { fake, agent, clock } = world();
    const lease = await agent.lease({ ttlSeconds: 60 });
    clock.now += 1000;
    fake.receive(0, SENDER, 'satu');
    await agent.pollOnce();
    const cut = new Date(clock.now).toISOString();
    clock.now += 1000;
    fake.receive(0, SENDER, 'dua');
    await agent.pollOnce();
    assert.deepEqual(texts(agent.messages(lease.id)), ['satu', 'dua']);
    assert.deepEqual(texts(agent.messages(lease.id, { since: cut })), ['dua']);
    assert.deepEqual(texts(agent.messages(lease.id, { afterSeq: 1 })), ['dua']);
    assert.deepEqual(agent.messages(lease.id, { afterSeq: Number.MAX_SAFE_INTEGER }), { messages: [], lastSeq: 2 });
    assert.throws(
      () => agent.messages(lease.id, { since: 'yesterday' }),
      (e: AgentError) => e.status === 400,
    );
  });
});

describe('what the agent keeps', () => {
  it('at most 1000 messages per SIM: the newest', async () => {
    const { fake, agent } = world();
    const lease = await agent.lease({ ttlSeconds: 3600 });
    for (let i = 0; i < MAX_MESSAGES_PER_SIM + 5; i++) fake.receive(0, SENDER, `pesan ${i}`);
    await agent.pollOnce();
    const found = agent.messages(lease.id);
    assert.equal(found.messages.length, MAX_MESSAGES_PER_SIM);
    assert.equal(found.messages[0].text, 'pesan 5');
    assert.equal(found.messages.at(-1)!.text, `pesan ${MAX_MESSAGES_PER_SIM + 4}`);
  });

  it('at most one hour: older messages go, whether or not anyone leased the SIM', async () => {
    const { fake, agent, clock } = world();
    fake.receive(0, SENDER, 'lama');
    await agent.pollOnce();
    assert.equal(agent.health().messages, 1);
    clock.now += MAX_MESSAGE_AGE_MS - 1000;
    fake.receive(0, SENDER, 'baru');
    await agent.pollOnce();
    assert.equal(agent.health().messages, 2, 'both are under an hour old');
    clock.now += 2000; // 'lama' is now over an hour old
    await agent.pollOnce();
    assert.equal(agent.health().messages, 1);
    clock.now += MAX_MESSAGE_AGE_MS;
    await agent.pollOnce();
    assert.equal(agent.health().messages, 0);
  });

  it('nothing is written to disk: the agent, its server and mmcli import no file-system module', () => {
    for (const file of ['agent.ts', 'server.ts', 'mmcli.ts']) {
      const source = readFileSync(join(import.meta.dirname, file), 'utf8');
      assert.ok(!/from 'node:(fs|fs\/promises)'/.test(source), `${file} imports the file system`);
      assert.ok(!/writeFile|appendFile|createWriteStream/.test(source), `${file} writes files`);
    }
  });

  it('its log never carries a message, a sender or a number in clear, over a whole session', async () => {
    const { fake, agent, logs } = world();
    const lease = await agent.lease({ ttlSeconds: 60 });
    const sms = fake.receive(0, SENDER, 'Kode RAHASIA 482913');
    fake.failDelete.add(sms.path);
    await agent.pollOnce();
    fake.failDelete.clear();
    fake.modems.get(0)!.state = 'searching';
    await agent.pollOnce();
    fake.modems.get(0)!.state = 'registered';
    await agent.pollOnce();
    agent.release(lease.id);
    const log = logs.join('\n');
    assert.ok(logs.length > 3, log);
    for (const secret of ['RAHASIA', '482913', '81199998888', '6281200000001', TOKEN])
      assert.ok(!log.includes(secret), secret);
    assert.match(log, /\+62\*+001/);
  });
});

describe('the HTTP API', () => {
  let server: RunningAgentServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  async function serve(w: World = world()): Promise<{
    w: World;
    call: (method: string, path: string, body?: unknown, token?: string | null) => Promise<Response>;
  }> {
    server = await startAgentServer({ agent: w.agent, token: TOKEN, port: 0 });
    const url = server.url;
    return {
      w,
      call: (method, path, body, token = TOKEN) =>
        fetch(`${url}${path}`, {
          method,
          headers: {
            ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
    };
  }

  it('refuses a missing, a wrong or a malformed token with the same 401, on every path', async () => {
    const { call } = await serve();
    const answers = new Set<string>();
    for (const [method, path] of [
      ['GET', '/health'],
      ['GET', '/sims'],
      ['POST', '/leases'],
      ['GET', `/leases/${'a'.repeat(32)}/messages`],
      ['DELETE', `/leases/${'a'.repeat(32)}`],
      ['GET', '/anything/else'],
    ] as const) {
      for (const token of [null, 'wrong-token', TOKEN.slice(0, -1), `${TOKEN}x`, '']) {
        const res = await call(method, path, undefined, token);
        assert.equal(res.status, 401, `${method} ${path} with ${String(token)}`);
        answers.add(await res.text());
      }
    }
    assert.equal(answers.size, 1, 'one answer, whatever the reason');
    const malformed = await fetch(`${server!.url}/health`, { headers: { Authorization: TOKEN } });
    assert.equal(malformed.status, 401);
    const basic = await fetch(`${server!.url}/health`, { headers: { Authorization: `Basic ${TOKEN}` } });
    assert.equal(basic.status, 401);
    assert.ok(![...answers][0].includes('token'), 'it does not say why');
  });

  it('answers the right token, compares in constant time, and refuses a short token at start', async () => {
    const { call } = await serve();
    const res = await call('GET', '/health');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, sims: 1, ready: 0, leased: 0, messages: 0 });
    assert.equal((await call('GET', '/nope')).status, 404);
    assert.ok(tokenMatches(TOKEN, TOKEN));
    assert.ok(!tokenMatches(undefined, TOKEN));
    assert.ok(!tokenMatches('', TOKEN));
    assert.ok(!tokenMatches(`${TOKEN}0`, TOKEN));
    assert.ok(!tokenMatches(TOKEN.slice(1), TOKEN));
    const source = readFileSync(join(import.meta.dirname, 'server.ts'), 'utf8');
    assert.match(source, /timingSafeEqual/);
    assert.ok(
      !/(presented|header)\s*===?\s*token|token\s*===?/.test(source),
      'no plain string comparison of the token',
    );
    await assert.rejects(
      startAgentServer({ agent: world().agent, token: 'x'.repeat(MIN_TOKEN_LENGTH - 1), port: 0 }),
      /at least 32 characters/,
    );
  });

  it('GET /sims lists numbers, whether each is leased and ready, and no message content', async () => {
    const w = world([{ modem: { index: 0 }, number: A }]);
    const { call } = await serve(w);
    w.fake.receive(0, SENDER, 'RAHASIA 482913');
    await w.agent.pollOnce();
    const lease = (await (await call('POST', '/leases', { ttlSeconds: 60 })).json()) as { id: string };
    const body = await (await call('GET', '/sims')).text();
    assert.deepEqual(JSON.parse(body), { sims: [{ number: A, leased: true, ready: true }] });
    assert.ok(!body.includes('RAHASIA') && !body.includes(SENDER));
    assert.ok(lease.id);
  });

  it('leases, reads and returns a SIM over HTTP', async () => {
    const w = world();
    const { call } = await serve(w);
    await w.agent.pollOnce();
    const created = await call('POST', '/leases', { ttlSeconds: 60 });
    assert.equal(created.status, 201);
    const lease = (await created.json()) as { id: string; number: string; expiresAt: string };
    assert.equal(lease.number, A);
    assert.match(lease.id, /^[0-9a-f]{32}$/);
    assert.equal(Date.parse(lease.expiresAt), w.clock.now + 60_000);
    assert.equal((await call('POST', '/leases', { ttlSeconds: 60 })).status, 409);
    w.fake.receive(0, SENDER, 'kode 482913');
    await w.agent.pollOnce();
    const read = await call('GET', `/leases/${lease.id}/messages`);
    assert.equal(read.status, 200);
    const body = (await read.json()) as {
      messages: Array<{ text: string; to: string; from: string; seq: number }>;
      lastSeq: number;
    };
    assert.deepEqual(
      body.messages.map((m) => [m.text, m.to, m.from]),
      [['kode 482913', A, SENDER]],
    );
    const later = (await (await call('GET', `/leases/${lease.id}/messages?afterSeq=${body.lastSeq}`)).json()) as {
      messages: unknown[];
    };
    assert.equal(later.messages.length, 0);
    assert.equal((await call('GET', `/leases/${lease.id}/messages?afterSeq=x`)).status, 400);
    assert.equal((await call('GET', `/leases/${lease.id}/messages?since=yesterday`)).status, 400);
    assert.equal((await call('GET', `/leases/${lease.id}/messages?sync=2`)).status, 400);
    w.fake.receive(0, SENDER, 'kode 135790');
    const synced = (await (
      await call('GET', `/leases/${lease.id}/messages?sync=1&afterSeq=${body.lastSeq}`)
    ).json()) as {
      messages: Array<{ text: string }>;
    };
    assert.deepEqual(
      synced.messages.map((m) => m.text),
      ['kode 135790'],
    );
    assert.equal((await call('DELETE', `/leases/${lease.id}`)).status, 204);
    assert.equal((await call('DELETE', `/leases/${lease.id}`)).status, 404);
    assert.equal((await call('GET', `/leases/${lease.id}/messages`)).status, 404);
    assert.equal((await call('POST', '/leases', { ttlSeconds: 60 })).status, 201, 'the SIM is free again');
  });

  it('validates a lease request: ttlSeconds required and 30 to 3600, a number, no unknown fields, JSON only', async () => {
    const { call } = await serve();
    for (const [body, message] of [
      [{}, /ttlSeconds is required/],
      [{ ttlSeconds: '60' }, /must be a number/],
      [{ ttlSeconds: 10 }, /30 to 3600/],
      [{ ttlSeconds: 4000 }, /30 to 3600/],
      [{ ttlSeconds: 60, number: 5 }, /number must be a string/],
      [{ ttlSeconds: 60, number: '081' }, /E\.164/],
      [{ ttlSeconds: 60, extra: 1 }, /unknown field\(s\): extra/],
    ] as const) {
      const res = await call('POST', '/leases', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(((await res.json()) as { error: string }).error, message);
    }
    const notJson = await fetch(`${server!.url}/leases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: '{oops',
    });
    assert.equal(notJson.status, 400);
    assert.equal((await call('POST', '/leases', { ttlSeconds: 60, number: B })).status, 404);
  });
});
