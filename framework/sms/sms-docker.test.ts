/**
 * The `sms-sink` catalog kind in its real container (the pinned Node image), started the way the environment starts it:
 * the kind's own files, mounts and command, and its HTTP health check. Skipped unless VGATE_DOCKER_TESTS=1.
 * Containers are named m8otp-* and removed in `finally`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { writeKindFiles } from '../env/generate.ts';
import { smsSink } from '../env/catalog/sms-sink.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { Sms } from './sms.ts';
import { SinkSource } from './sink-source.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const NUMBER = '+6281234567890';
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

interface Started {
  url: string;
  adminUrl: string;
  name: string;
}

async function startSink(name: string, options: Record<string, unknown>): Promise<Started> {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-sms-docker-'));
  temps.push(dir);
  const envDir = join(dir, 'env');
  mkdirSync(envDir, { recursive: true });
  const ctx: KindContext = {
    name: 'sms',
    options,
    external: { host: '127.0.0.1', ports: { main: 0, admin: 0 } },
    internal: { host: 'sms', ports: { main: 8080, admin: 8081 } },
    envDir,
  };
  const prefixed: Record<string, string> = {};
  for (const [rel, contents] of Object.entries(smsSink.files!(ctx))) prefixed[`sms/${rel}`] = contents;
  writeKindFiles(envDir, prefixed);
  const volumes = Object.entries(smsSink.mounts!(ctx)).flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]);
  spawnSync('docker', ['rm', '-f', name], { encoding: 'utf8' });
  const run = spawnSync(
    'docker',
    [
      'run',
      '-d',
      '--name',
      name,
      '-p',
      '127.0.0.1:0:8080',
      '-p',
      '127.0.0.1:0:8081',
      ...volumes,
      smsSink.defaultImage,
      ...smsSink.command!(ctx),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(run.status, 0, `docker run failed: ${run.stderr}`);
  const portOf = (containerPort: string): number => {
    const out = spawnSync('docker', ['port', name, containerPort], { encoding: 'utf8' });
    assert.equal(out.status, 0, `docker port ${containerPort} failed: ${out.stderr}`);
    const match = /:(\d+)\s*$/.exec(out.stdout.trim().split('\n')[0]);
    assert.ok(match, `unexpected docker port output: ${out.stdout}`);
    return Number(match[1]);
  };
  const url = `http://127.0.0.1:${portOf('8080/tcp')}`;
  const adminUrl = `http://127.0.0.1:${portOf('8081/tcp')}`;
  // The kind's health check: HTTP GET /__admin/health on the admin port, healthy on 2xx.
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`${adminUrl}${(smsSink.health as { http: { path: string } }).http.path}`)).ok) break;
    } catch {
      // still starting
    }
    if (Date.now() > deadline) {
      const logs = spawnSync('docker', ['logs', name], { encoding: 'utf8' });
      assert.fail(`${name} never became healthy; logs:\n${logs.stdout}\n${logs.stderr}`);
    }
    await sleep(200);
  }
  return { url, adminUrl, name };
}

const remove = (name: string) => spawnSync('docker', ['rm', '-f', name], { encoding: 'utf8' });

describe('sms-sink in the real node:24.23.0-alpine3.24 container (Docker integration)', { skip: !RUN_DOCKER }, () => {
  it('answers both provider routes, the 400 path and the admin API, and the helper reads a code from it', async () => {
    const name = 'm8otp-sms-sink';
    try {
      const sink = await startSink(name, {});
      const helper = await Sms.start(new SinkSource(sink.adminUrl), { pollMs: 50 });

      const generic = await fetch(`${sink.url}/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: NUMBER, from: 'ACME', text: 'Kode verifikasi Anda 482913' }),
      });
      assert.equal(generic.status, 202);
      const otp = await helper.expect({ to: NUMBER, match: /Kode verifikasi Anda (\d{6})/, timeoutMs: 10_000 });
      assert.equal(otp.code, '482913');

      const twilio = await fetch(`${sink.url}/2010-04-01/Accounts/ACabcdefabcdefabcdefabcdefabcdefab/Messages.json`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from('a:b').toString('base64')}`,
        },
        body: new URLSearchParams({ To: NUMBER, From: '+15005550006', Body: 'Code 135790' }).toString(),
      });
      assert.equal(twilio.status, 201);
      const created = (await twilio.json()) as { sid: string; status: string; to: string; from: string; body: string };
      assert.match(created.sid, /^SM[0-9a-f]{32}$/);
      assert.deepEqual(
        [created.status, created.to, created.from, created.body],
        ['queued', NUMBER, '+15005550006', 'Code 135790'],
      );
      assert.equal((await helper.expect({ to: NUMBER, match: /Code (\d+)/, timeoutMs: 10_000 })).code, '135790');

      // A `to` that is not E.164 is refused, journaled, and the helper says so when a test waits for it.
      const refused = await fetch(`${sink.url}/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '081234567890', text: 'Kode 111111' }),
      });
      assert.equal(refused.status, 400);
      const error = await helper.expect({ to: '+6281234500000', timeoutMs: 100 }).then(
        () => assert.fail('x'),
        (e: Error) => e,
      );
      assert.match(error.message, /the sink refused 1 request\(s\)/);
      assert.ok(!error.message.includes('111111'));

      await helper.expectNone({ to: '+6281234500000', waitMs: 100 });
      assert.equal((await fetch(`${sink.adminUrl}/__admin/messages`, { method: 'DELETE' })).status, 200);
      assert.equal(
        (await fetch(`${sink.url}/__admin/messages`)).status,
        404,
        'the admin API is not on the provider port',
      );
    } finally {
      remove(name);
    }
  });

  it('twilio: false in the container: the Twilio route is a 404', async () => {
    const name = 'm8otp-sms-sink-notwilio';
    try {
      const sink = await startSink(name, { twilio: false });
      const res = await fetch(`${sink.url}/2010-04-01/Accounts/AC1/Messages.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: NUMBER, From: '+1500', Body: 'x' }).toString(),
      });
      assert.equal(res.status, 404);
      const journal = (await (await fetch(`${sink.adminUrl}/__admin/violations`)).json()) as {
        violations: Array<{ kind: string }>;
      };
      assert.equal(journal.violations[0].kind, 'refused');
    } finally {
      remove(name);
    }
  });
});
