import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { FakeMmcli } from '../framework/sms/agent/fake-mmcli.ts';
import { parseListen, simAgentCheck, simAgentServe, TOKEN_ENV } from './sim-agent.ts';
import { EXIT, UsageError } from './output.ts';

const dirs: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-sim-agent-'));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const A = '+6281200000001';
const B = '+6281200000002';
const IMEI = '860000000000042';
const TOKEN = 'a-very-long-token-for-the-sim-agent-0123456789';
const REPO_ROOT = join(import.meta.dirname, '..');

function sims(text = `sims:\n  - modem: 0\n    number: '${A}'\n`): string {
  const file = join(temp(), 'sims.yaml');
  writeFileSync(file, text);
  return file;
}

describe('vgate sim-agent check', () => {
  it('is ready when mmcli answers, the modem is registered and the token is set', async () => {
    const fake = new FakeMmcli();
    fake.addModem(0);
    const result = await simAgentCheck({ config: sims(), env: { [TOKEN_ENV]: TOKEN }, exec: fake.exec });
    assert.equal(result.exitCode, EXIT.ok);
    assert.equal(result.ok, true);
    assert.match(result.summary, /^Ready: 5 checks passed/);
    const checks = (result.data as { checks: Array<{ id: string; status: string; detail: string }> }).checks;
    assert.deepEqual(
      checks.map((c) => [c.id, c.status]),
      [
        ['token', 'ok'],
        ['config', 'ok'],
        ['mmcli', 'ok'],
        ['modems', 'ok'],
        ['sim +62********001', 'ok'],
      ],
    );
    assert.match(checks[2].detail, /^mmcli 1\.22/);
    assert.ok(result.next[0].startsWith('vgate sim-agent serve --config'));
  });

  it('is not ready (exit 3), naming each failed check and its fix', async () => {
    const fake = new FakeMmcli();
    fake.missing = true;
    const missing = await simAgentCheck({ config: sims(), env: {}, exec: fake.exec });
    assert.equal(missing.exitCode, EXIT.notReady);
    assert.match(missing.summary, /Not ready: 2 of 3 checks failed \(token, mmcli\)/);
    assert.ok(missing.next.some((fix) => /apt-get install modemmanager/.test(fix)));
    assert.ok(missing.next.some((fix) => /openssl rand/.test(fix)));

    fake.missing = false;
    const noModems = await simAgentCheck({ config: sims(), env: { [TOKEN_ENV]: TOKEN }, exec: fake.exec });
    assert.equal(noModems.exitCode, EXIT.notReady);
    assert.match(noModems.summary, /\(modems, sim \+62\*+001\)/);

    fake.failList = true;
    const down = await simAgentCheck({ config: sims(), env: { [TOKEN_ENV]: TOKEN }, exec: fake.exec });
    assert.equal(down.exitCode, EXIT.notReady);
    assert.match(down.text!.join('\n'), /couldn't connect to ModemManager/);
  });

  it('checks every configured SIM: a modem that is not there, not registered or locked fails, each with a fix', async () => {
    const fake = new FakeMmcli();
    fake.addModem(0, { state: 'searching', registration: 'searching' });
    fake.addModem(1, { equipmentId: IMEI, unlockRequired: 'sim-pin' });
    const file = sims(
      `sims:\n  - modem: 0\n    number: '${A}'\n  - modem: '${IMEI}'\n    number: '${B}'\n  - modem: 7\n    number: '+6281200000003'\n`,
    );
    const result = await simAgentCheck({ config: file, env: { [TOKEN_ENV]: TOKEN }, exec: fake.exec });
    assert.equal(result.exitCode, EXIT.notReady);
    const text = result.text!.join('\n');
    assert.match(text, /modem 0 is searching \(registration: searching\), not registered on a network/);
    assert.match(text, /the SIM is locked \(sim-pin\)/);
    assert.match(text, /modem 7 is not there/);
    assert.match(result.summary, /3 of 7 checks failed/);
  });

  it('never prints a number in clear, an equipment identifier or the token, in text or JSON', async () => {
    const fake = new FakeMmcli();
    fake.addModem(0, { equipmentId: IMEI });
    const file = sims(`sims:\n  - modem: '${IMEI}'\n    number: '${A}'\n`);
    const result = await simAgentCheck({ config: file, env: { [TOKEN_ENV]: TOKEN }, exec: fake.exec });
    const everything = JSON.stringify(result) + (result.text ?? []).join('\n');
    for (const secret of [A, A.slice(1), IMEI, TOKEN]) assert.ok(!everything.includes(secret), secret);
    assert.match(everything, /modem [0-9a-f]{8} is registered/);
  });

  it('a token that is too short or missing fails the check without printing it', async () => {
    const fake = new FakeMmcli();
    fake.addModem(0);
    const short = await simAgentCheck({ config: sims(), env: { [TOKEN_ENV]: 'short-token' }, exec: fake.exec });
    assert.match(short.text!.join('\n'), /VGATE_SIM_AGENT_TOKEN is 11 characters; it must be at least 32/);
    assert.ok(!JSON.stringify(short).includes('short-token'));
  });

  it('is a usage error without --config, with an unreadable file or a bad one', async () => {
    const env = { [TOKEN_ENV]: TOKEN };
    await assert.rejects(simAgentCheck({ config: undefined, env }), UsageError);
    await assert.rejects(simAgentCheck({ config: '/nonexistent/sims.yaml', env }), /cannot read --config .*ENOENT/);
    await assert.rejects(simAgentCheck({ config: sims('sims: []'), env }), /non-empty list/);
  });
});

describe('vgate sim-agent serve', () => {
  async function started(fake: FakeMmcli, env: NodeJS.ProcessEnv, options: { listen?: string; pollMs?: string } = {}) {
    const stop = new AbortController();
    let onUrl!: (url: string) => void;
    const listening = new Promise<string>((resolve) => (onUrl = resolve));
    const logs: string[] = [];
    const warnings: string[] = [];
    const done = simAgentServe({
      config: sims(),
      env,
      exec: fake.exec,
      listen: options.listen ?? '127.0.0.1:0',
      pollMs: options.pollMs ?? '100',
      signal: stop.signal,
      log: (line) => logs.push(line),
      warn: (line) => warnings.push(line),
      onListening: onUrl,
    });
    const settled = await Promise.race([listening, done]);
    return {
      stop,
      done,
      logs,
      warnings,
      url: typeof settled === 'string' ? settled : undefined,
      early: typeof settled === 'string' ? undefined : settled,
    };
  }

  it('serves leases to a caller with the token until it is stopped, and then answers ok', async () => {
    const fake = new FakeMmcli();
    fake.addModem(0);
    const { stop, done, url, logs } = await started(fake, { [TOKEN_ENV]: TOKEN });
    assert.ok(url);
    const headers = { Authorization: `Bearer ${TOKEN}` };
    assert.equal((await fetch(`${url}/health`)).status, 401);
    const sims = (await (await fetch(`${url}/sims`, { headers })).json()) as { sims: unknown[] };
    assert.equal(sims.sims.length, 1);
    const lease = await fetch(`${url}/leases`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttlSeconds: 60 }),
    });
    assert.equal(lease.status, 201);
    fake.receive(0, '+6281199998888', 'Kode RAHASIA 482913');
    const { id } = (await lease.json()) as { id: string };
    let found: { messages: Array<{ text: string }> } = { messages: [] };
    for (let i = 0; i < 40 && found.messages.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      found = (await (await fetch(`${url}/leases/${id}/messages`, { headers })).json()) as typeof found;
    }
    assert.equal(found.messages[0]?.text, 'Kode RAHASIA 482913');
    stop.abort();
    const result = await done;
    assert.equal(result.exitCode, EXIT.ok);
    assert.equal(result.summary, 'sim-agent stopped');
    const log = logs.join('\n');
    assert.match(log, /1 SIM, listening on http:\/\/127\.0\.0\.1:\d+/);
    for (const secret of ['RAHASIA', '482913', TOKEN, A, '81199998888']) assert.ok(!log.includes(secret), secret);
  });

  it('is not ready without a token, with a short one, without mmcli, or when it cannot listen', async () => {
    const fake = new FakeMmcli();
    fake.addModem(0);
    const stop = new AbortController();
    const base = { config: sims(), exec: fake.exec, listen: '127.0.0.1:0', signal: stop.signal };
    const noToken = await simAgentServe({ ...base, env: {} });
    assert.equal(noToken.exitCode, EXIT.notReady);
    assert.match(noToken.summary, /VGATE_SIM_AGENT_TOKEN is not set/);
    const short = await simAgentServe({ ...base, env: { [TOKEN_ENV]: 'x'.repeat(31) } });
    assert.match(short.summary, /is 31 characters; it must be at least 32/);
    assert.ok(!JSON.stringify(short).includes('x'.repeat(31)));
    fake.missing = true;
    const noMmcli = await simAgentServe({ ...base, env: { [TOKEN_ENV]: TOKEN } });
    assert.equal(noMmcli.exitCode, EXIT.notReady);
    assert.match(noMmcli.summary, /mmcli is not installed/);
    fake.missing = false;
    // A port that is taken.
    const first = await started(fake, { [TOKEN_ENV]: TOKEN });
    const port = new URL(first.url!).port;
    const taken = await simAgentServe({ ...base, env: { [TOKEN_ENV]: TOKEN }, listen: `127.0.0.1:${port}` });
    assert.equal(taken.exitCode, EXIT.notReady);
    assert.match(taken.summary, /cannot listen on 127\.0\.0\.1:\d+: EADDRINUSE/);
    first.stop.abort();
    await first.done;
  });

  it('warns when it listens beyond this machine', async () => {
    const fake = new FakeMmcli();
    fake.addModem(0);
    const { stop, done, warnings } = await started(fake, { [TOKEN_ENV]: TOKEN }, { listen: '0.0.0.0:0' });
    assert.match(warnings.join('\n'), /plain HTTP.*TLS proxy/);
    stop.abort();
    await done;
    const local = await started(fake, { [TOKEN_ENV]: TOKEN });
    assert.deepEqual(local.warnings, []);
    local.stop.abort();
    await local.done;
  });

  it('checks its flags: --listen as host:port, --poll-ms from 100 to 60000', async () => {
    assert.deepEqual(parseListen('127.0.0.1:8737'), { host: '127.0.0.1', port: 8737 });
    assert.deepEqual(parseListen('[::1]:9000'), { host: '::1', port: 9000 });
    for (const bad of ['8737', 'host', 'host:port', 'host:70000', ':80'])
      assert.throws(() => parseListen(bad), /--listen must be host:port/, bad);
    const stop = new AbortController();
    const base = { config: sims(), env: { [TOKEN_ENV]: TOKEN }, signal: stop.signal };
    await assert.rejects(simAgentServe({ ...base, pollMs: '50' }), /--poll-ms must be a whole number/);
    await assert.rejects(simAgentServe({ ...base, pollMs: '1s' }), /--poll-ms/);
    await assert.rejects(simAgentServe({ ...base, listen: 'nope' }), UsageError);
    await assert.rejects(simAgentServe({ ...base, config: undefined }), /--config <sims\.yaml> is required/);
  });
});

describe('vgate sim-agent on the command line', () => {
  const run = (...args: string[]) =>
    // tsx's own entry under node, not the node_modules/.bin shell shim (which needs sed and dirname on PATH).
    spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs'), join(REPO_ROOT, 'cli/main.ts'), ...args],
      {
        cwd: temp(),
        encoding: 'utf8',
        // Only node's own directory: a runner with ModemManager installed (GitHub's Ubuntu image has /usr/bin/mmcli)
        // would otherwise answer the "no mmcli" test with a modem check instead.
        env: { ...process.env, PATH: dirname(process.execPath), [TOKEN_ENV]: TOKEN },
      },
    );

  it('is listed in help, works outside a project, and answers a wrong call with exit 2', () => {
    const help = run('help', '--json');
    assert.ok(
      (JSON.parse(help.stdout) as { data: { commands: Array<{ name: string }> } }).data.commands.some(
        (c) => c.name === 'sim-agent',
      ),
    );
    for (const args of [
      ['sim-agent'],
      ['sim-agent', 'bogus'],
      ['sim-agent', 'check'],
      ['sim-agent', 'serve', '--listen'],
    ]) {
      const result = run(...args);
      assert.equal(result.status, EXIT.usage, args.join(' '));
    }
  });

  it('check without mmcli on PATH exits 3 and says what to install; with --json it is the envelope', () => {
    const file = sims();
    const result = run('sim-agent', 'check', '--config', file, '--json');
    assert.equal(result.status, EXIT.notReady);
    const envelope = JSON.parse(result.stdout) as { command: string; ok: boolean; exitCode: number; next: string[] };
    assert.equal(envelope.command, 'sim-agent check');
    assert.equal(envelope.ok, false);
    assert.ok(envelope.next.some((fix) => /install ModemManager/.test(fix)));
  });
});
