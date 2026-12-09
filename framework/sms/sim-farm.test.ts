import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { afterEach, describe, it } from 'node:test';
import { inspect } from 'node:util';
import type { SmsConfig } from './config.ts';
import { SimAgent } from './agent/agent.ts';
import { FakeMmcli } from './agent/fake-mmcli.ts';
import { Mmcli } from './agent/mmcli.ts';
import { startAgentServer, type RunningAgentServer } from './agent/server.ts';
import { Sms } from './sms.ts';
import { NoSimAvailableError, SmsSourceError } from './source.ts';
import { WriteRefused } from '../http/write-guard.ts';

const A = '+6281200000001';
const B = '+6281200000002';
const SENDER = '+6281199998888';
const TOKEN = 'a-very-long-token-for-the-sim-agent-0123456789';
const ENV_VAR = 'M8_TEST_SIM_TOKEN';

interface Farm {
  fake: FakeMmcli;
  agent: SimAgent;
  server: RunningAgentServer;
  clock: { now: number };
  /** The sms: block of a stage environment that points at this agent. */
  sms: (overrides?: Partial<SmsConfig['simFarm']>) => SmsConfig;
  env: NodeJS.ProcessEnv;
}

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function farm(numbers: string[] = [A]): Promise<Farm> {
  const fake = new FakeMmcli();
  numbers.forEach((_, i) => fake.addModem(i));
  const clock = { now: Date.parse('2026-12-09T10:00:00Z') };
  const agent = new SimAgent({
    sims: numbers.map((number, i) => ({ modem: { index: i }, number })),
    mmcli: new Mmcli(fake.exec),
    now: () => clock.now,
    pollMs: 15,
  });
  agent.start();
  const server = await startAgentServer({ agent, token: TOKEN, port: 0 });
  open.push(async () => {
    await agent.stop();
    await server.close();
  });
  return {
    fake,
    agent,
    server,
    clock,
    env: { [ENV_VAR]: TOKEN },
    sms: (overrides = {}) => ({
      simFarm: { url: server.url, tokenEnv: ENV_VAR, leaseSeconds: 60, leaseWaitSeconds: 0, ...overrides },
    }),
  };
}

const stage = (sms: SmsConfig, extra: object = {}) => ({
  name: 'stage',
  disposable: false,
  allowWrites: ['sms:lease'],
  dependencies: {},
  sms,
  ...extra,
});

const later = (ms: number, fn: () => void) => setTimeout(fn, ms).unref();

describe('the sms helper on a leased SIM', () => {
  it('leases a SIM for the test, reads the code that reaches it, and gives the SIM back', async () => {
    const f = await farm();
    const sms = await Sms.forEnvironment(stage(f.sms()), { env: f.env, pollMs: 10 });
    try {
      assert.equal(sms.number, A);
      assert.deepEqual(f.agent.status(), [{ number: A, leased: true, ready: true }]);
      later(60, () => f.fake.receive(0, SENDER, 'Kode OTP Anda 482913, berlaku 5 menit'));
      const otp = await sms.expect({ match: /Kode OTP Anda (\d{6})/, timeoutMs: 3_000 });
      assert.equal(otp.code, '482913');
      assert.equal(otp.to, A);
      assert.equal(otp.from, SENDER);
      // `to` may name the leased number, never another one.
      await assert.rejects(sms.expect({ to: B, timeoutMs: 50 }), /leased \+62\*+001: only that SIM can be read/);
    } finally {
      await sms.close();
    }
    assert.deepEqual(f.agent.status(), [{ number: A, leased: false, ready: true }]);
    assert.equal(f.fake.modems.get(0)!.sms.length, 0, 'what was read was deleted from the modem');
  });

  it('only looks at what arrives after the lease began, and after mark()', async () => {
    const f = await farm();
    f.fake.receive(0, SENDER, 'kode lama 111111');
    const sms = await Sms.forEnvironment(stage(f.sms()), { env: f.env, pollMs: 10 });
    try {
      await assert.rejects(sms.expect({ match: /kode/, timeoutMs: 200 }), /No SMS to \+62\*+001/);
      f.fake.receive(0, SENDER, 'kode 222222');
      await sms.mark();
      await assert.rejects(sms.expect({ match: /kode/, timeoutMs: 200 }), /No SMS/);
      f.fake.receive(0, SENDER, 'kode 333333');
      assert.equal((await sms.expect({ match: /kode (\d+)/, timeoutMs: 3_000 })).code, '333333');
    } finally {
      await sms.close();
    }
  });

  it('expectNone passes only when it read the lease, and a message to the SIM makes it throw', async () => {
    const f = await farm();
    const sms = await Sms.forEnvironment(stage(f.sms()), { env: f.env, pollMs: 10 });
    try {
      await sms.expectNone({ match: /kode/, waitMs: 100 });
      later(40, () => f.fake.receive(0, SENDER, 'kode 444444'));
      await assert.rejects(sms.expectNone({ match: /kode/, waitMs: 3_000 }), /one arrived: "kode \*{6}"/);
    } finally {
      await sms.close();
    }
  });

  it('a lease that expired mid-test is an error, never "nothing arrived"', async () => {
    const f = await farm();
    const sms = await Sms.forEnvironment(stage(f.sms({ leaseSeconds: 30 })), { env: f.env, pollMs: 10 });
    f.clock.now += 31_000;
    await assert.rejects(sms.expectNone({ match: /kode/, waitMs: 50 }), /the SIM lease is gone/);
    await assert.rejects(sms.expect({ timeoutMs: 50 }), /the SIM lease is gone/);
    await sms.close(); // giving back a lease that is already gone is fine
  });

  it('with every SIM taken it fails with "no SIM available", and waits when it is told to wait', async () => {
    const f = await farm();
    const first = await Sms.forEnvironment(stage(f.sms()), { env: f.env, pollMs: 10 });
    const error = await Sms.forEnvironment(stage(f.sms({ number: A })), { env: f.env }).then(
      () => assert.fail('leased a SIM that is taken'),
      (e: Error) => e,
    );
    assert.ok(error instanceof NoSimAvailableError);
    assert.match(error.message, /no SIM available: .*\(wanted \+62\*+001\); waited 0 s/);
    // Told to wait, it takes the SIM once the first test gives it back.
    later(100, () => void first.close());
    const second = await Sms.forEnvironment(stage(f.sms({ leaseWaitSeconds: 5 })), {
      env: f.env,
      retryMs: 20,
      pollMs: 10,
    });
    assert.equal(second.number, A);
    await second.close();
  });

  it('a SIM that is not registered is "no SIM available"', async () => {
    const f = await farm();
    f.fake.modems.get(0)!.state = 'searching';
    await assert.rejects(Sms.forEnvironment(stage(f.sms()), { env: f.env }), NoSimAvailableError);
  });

  it('a number the agent does not have is said so, with the number masked', async () => {
    const f = await farm();
    await assert.rejects(
      Sms.forEnvironment(stage(f.sms({ number: B })), { env: f.env }),
      /the SIM agent has no SIM numbered \+62\*+002/,
    );
  });

  it('is refused on a shared environment unless allowWrites lists sms:lease; nothing is leased when refused', async () => {
    const f = await farm();
    await assert.rejects(
      Sms.forEnvironment(stage(f.sms(), { allowWrites: [] }), { env: f.env }),
      (e: Error) => e instanceof WriteRefused && /sms:lease/.test(e.message),
    );
    assert.deepEqual(f.agent.status(), [{ number: A, leased: false, ready: true }]);
    // A disposable environment needs no entry.
    const sms = await Sms.forEnvironment(stage(f.sms(), { disposable: true, allowWrites: [] }), { env: f.env });
    await sms.close();
  });

  it('hands the SIM back when starting the helper fails after the lease was granted', async () => {
    const f = await farm();
    // A proxy in front of the agent that cannot read a lease's messages.
    const proxy: Server = createServer((req, res) => {
      if (req.url?.includes('/messages')) {
        res.writeHead(500).end();
        return;
      }
      const up = httpRequest(`${f.server.url}${req.url}`, { method: req.method, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      });
      req.pipe(up);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    open.push(() => new Promise<void>((resolve) => (proxy.closeAllConnections(), proxy.close(() => resolve()))));
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    await assert.rejects(
      Sms.forEnvironment(stage(f.sms({ url })), { env: f.env }),
      (e: Error) => e instanceof SmsSourceError && /answered 500/.test(e.message),
    );
    assert.deepEqual(f.agent.status(), [{ number: A, leased: false, ready: true }], 'the SIM went back');
  });

  it('a test that fails still returns its lease (the fixture closes in `finally`)', async () => {
    const f = await farm();
    await assert.rejects(async () => {
      const sms = await Sms.forEnvironment(stage(f.sms()), { env: f.env, pollMs: 10 });
      try {
        await sms.expect({ timeoutMs: 30 });
      } finally {
        await sms.close();
      }
    }, /No SMS/);
    assert.deepEqual(f.agent.status(), [{ number: A, leased: false, ready: true }]);
  });

  it('reports the agent being down, a wrong token and a missing token without ever printing the token', async () => {
    const f = await farm();
    const messages: string[] = [];
    const capture = async (promise: Promise<unknown>) => {
      await promise.then(
        () => assert.fail('should fail'),
        (e: Error) => messages.push(e.message),
      );
    };
    await capture(Sms.forEnvironment(stage(f.sms()), { env: { [ENV_VAR]: `${TOKEN}-wrong` } }));
    await capture(Sms.forEnvironment(stage(f.sms()), { env: {} }));
    const down = f.sms({ url: 'http://127.0.0.1:1' });
    await capture(Sms.forEnvironment(stage(down), { env: f.env }));
    assert.match(messages[0], /refused the token in M8_TEST_SIM_TOKEN/);
    assert.match(messages[1], /token is not set: export M8_TEST_SIM_TOKEN/);
    assert.match(messages[2], /could not reach the SIM agent/);
    for (const message of messages) assert.ok(!message.includes(TOKEN), message);
    // Nor does the helper show it when it is printed.
    const sms = await Sms.forEnvironment(stage(f.sms()), { env: f.env });
    assert.ok(!inspect(sms).includes(TOKEN) && !JSON.stringify(sms).includes(TOKEN));
    assert.ok(!JSON.stringify(sms).includes(A), 'the number is masked too');
    await sms.close();
  });
});
