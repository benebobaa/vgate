import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { inspect } from 'node:util';
import { parseEnvironment } from '../env/declare.ts';
import { plan, writeKindFiles } from '../env/generate.ts';
import { SMS_SINK_SOURCE_FILES, smsSink } from '../env/catalog/sms-sink.ts';
import { kindOf } from '../env/catalog/index.ts';
import { parseCatalogDependency } from '../deps/catalog-config.ts';
import { parseDependencies } from '../deps/config.ts';
import { E164_RULE, isE164 } from './e164.ts';
import { parseSms } from './config.ts';
import { clip, maskDigits, maskedText, maskNumber, serialHash } from './mask.ts';
import { ReceivedSms, Sms } from './sms.ts';
import { SinkSource } from './sink-source.ts';
import { SmsSourceError } from './source.ts';
import { startSmsSink, type RunningSink } from './sink-server.ts';

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

const NUMBER = '+6281234567890';
const OTHER = '+6281234500000';

async function withSink<T>(
  fn: (sink: RunningSink) => Promise<T>,
  options: Parameters<typeof startSmsSink>[0] = {},
): Promise<T> {
  const sink = await startSmsSink(options);
  try {
    return await fn(sink);
  } finally {
    await sink.close();
  }
}

const sendJson = (sink: RunningSink, body: unknown) =>
  fetch(`${sink.url}/sms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
const sendForm = (
  sink: RunningSink,
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
) =>
  fetch(`${sink.url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString(),
  });
const messagesOf = async (sink: RunningSink, query = '') =>
  (await (await fetch(`${sink.adminUrl}/__admin/messages${query}`)).json()) as {
    messages: Array<{
      id: string;
      seq: number;
      to: string;
      from: string | null;
      text: string;
      receivedAt: string;
      api: string;
    }>;
    lastSeq: number;
    dropped: number;
  };
const violationsOf = async (sink: RunningSink) =>
  (
    (await (await fetch(`${sink.adminUrl}/__admin/violations`)).json()) as {
      violations: Array<{ kind: string; api: string; reasons: string[]; path: string }>;
    }
  ).violations;

describe('masking', () => {
  it('replaces every run of four or more digits and leaves shorter runs', () => {
    assert.equal(maskDigits('kode 123456, tunggu 30 detik, ref 1234'), 'kode ******, tunggu 30 detik, ref ****');
    assert.equal(maskDigits('123 4567'), '123 ****');
  });

  it('masks a number to its first three and last three characters, a serial to a short hash', () => {
    assert.equal(maskNumber(NUMBER), '+62********890');
    assert.equal(maskNumber('+1234'), '*****');
    assert.match(serialHash('860000000000001'), /^[0-9a-f]{8}$/);
    assert.notEqual(serialHash('860000000000001'), serialHash('860000000000002'));
    assert.ok(!serialHash('860000000000001').includes('8600000'));
    assert.equal(maskedText('  kode   123456\nuntuk Anda '), 'kode ****** untuk Anda');
    assert.equal(clip('x'.repeat(100), 10), `${'x'.repeat(10)}...`);
  });

  it('checks E.164 numbers: a plus and 8 to 15 digits', () => {
    for (const ok of ['+62812345', '+6281234567890', '+123456789012345']) assert.ok(isE164(ok), ok);
    for (const bad of [
      '6281234567890',
      '+6281234',
      '+1234567890123456',
      '+62 812 3456',
      '+62abc12345',
      '',
      undefined,
      6281234567890,
    ])
      assert.ok(!isE164(bad), String(bad));
    assert.match(E164_RULE, /8 to 15/);
  });
});

describe('sms-sink: the provider routes', () => {
  it('POST /sms takes JSON and answers 202 with an id; the message is stored', async () => {
    await withSink(async (sink) => {
      const res = await sendJson(sink, { to: NUMBER, from: 'ACME', text: 'Kode Anda 123456' });
      assert.equal(res.status, 202);
      const { id } = (await res.json()) as { id: string };
      assert.ok(id.length > 8);
      const { messages } = await messagesOf(sink);
      assert.equal(messages.length, 1);
      assert.deepEqual(
        { ...messages[0], receivedAt: 'x', id: 'x', seq: 0 },
        { id: 'x', seq: 0, to: NUMBER, from: 'ACME', text: 'Kode Anda 123456', receivedAt: 'x', api: 'generic' },
      );
      assert.equal(messages[0].id, id);
      assert.ok(!Number.isNaN(Date.parse(messages[0].receivedAt)));
    });
  });

  it('POST /sms takes form fields as well, and from is optional', async () => {
    await withSink(async (sink) => {
      const res = await sendForm(sink, '/sms', { to: NUMBER, text: 'hai' });
      assert.equal(res.status, 202);
      const { messages } = await messagesOf(sink);
      assert.equal(messages[0].from, null);
      assert.equal(messages[0].text, 'hai');
    });
  });

  it('refuses a `to` that is not E.164 with 400 and a reason, journals a request-violation, stores nothing', async () => {
    await withSink(async (sink) => {
      for (const to of ['081234567890', '+62 8123', '+6281', 'nomor']) {
        const res = await sendJson(sink, { to, text: 'Kode 111111' });
        assert.equal(res.status, 400, to);
        const body = (await res.json()) as { error: string };
        assert.match(body.error, /to must be an E\.164 number/);
        assert.ok(!body.error.includes(to), 'the reason does not echo the value');
      }
      assert.equal((await messagesOf(sink)).messages.length, 0);
      const journal = await violationsOf(sink);
      assert.equal(journal.length, 4);
      assert.ok(journal.every((entry) => entry.kind === 'request-violation' && entry.api === 'generic'));
      assert.ok(!JSON.stringify(journal).includes('111111'), 'the journal never holds a text');
    });
  });

  it('refuses a missing to or text, bad JSON, a non-object, a wrong type and an unknown content type', async () => {
    await withSink(async (sink) => {
      assert.equal((await sendJson(sink, { text: 'x' })).status, 400);
      assert.equal((await sendJson(sink, { to: NUMBER })).status, 400);
      assert.equal((await sendJson(sink, { to: NUMBER, text: '' })).status, 400);
      assert.equal((await sendJson(sink, { to: 628123456789, text: 'x' })).status, 400);
      assert.equal((await sendJson(sink, [1])).status, 400);
      const bad = await fetch(`${sink.url}/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not json',
      });
      assert.equal(bad.status, 400);
      const plain = await fetch(`${sink.url}/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'to=+6281234567890',
      });
      assert.equal(plain.status, 400);
      assert.equal((await messagesOf(sink)).messages.length, 0);
      assert.equal((await violationsOf(sink)).length, 7);
    });
  });

  it('refuses a body over 64 KiB', async () => {
    await withSink(async (sink) => {
      const res = await sendJson(sink, { to: NUMBER, text: 'x'.repeat(70_000) });
      assert.equal(res.status, 400);
      assert.equal((await messagesOf(sink)).messages.length, 0);
    });
  });

  it('the Twilio-shaped route answers 201 with the documented fields and accepts any credentials', async () => {
    await withSink(async (sink) => {
      const path = '/2010-04-01/Accounts/ACabcdefabcdefabcdefabcdefabcdefab/Messages.json';
      const basic = `Basic ${Buffer.from('anything:at-all').toString('base64')}`;
      const res = await sendForm(
        sink,
        path,
        { To: NUMBER, From: '+15005550006', Body: 'Kode Anda 654321' },
        { Authorization: basic },
      );
      assert.equal(res.status, 201);
      const body = (await res.json()) as Record<string, unknown>;
      assert.match(body.sid as string, /^SM[0-9a-f]{32}$/);
      assert.equal(body.account_sid, 'ACabcdefabcdefabcdefabcdefabcdefab');
      assert.equal(body.api_version, '2010-04-01');
      assert.equal(body.to, NUMBER);
      assert.equal(body.from, '+15005550006');
      assert.equal(body.body, 'Kode Anda 654321');
      assert.equal(body.status, 'queued');
      assert.equal(body.direction, 'outbound-api');
      assert.equal(
        body.uri,
        `/2010-04-01/Accounts/ACabcdefabcdefabcdefabcdefabcdefab/Messages/${body.sid as string}.json`,
      );
      // No credentials at all is accepted as well.
      assert.equal((await sendForm(sink, path, { To: OTHER, MessagingServiceSid: 'MG123', Body: 'hi' })).status, 201);
      const { messages } = await messagesOf(sink);
      assert.deepEqual(
        messages.map((m) => [m.api, m.to, m.from]),
        [
          ['twilio', NUMBER, '+15005550006'],
          ['twilio', OTHER, null],
        ],
      );
      assert.equal(messages[0].id, body.sid);
    });
  });

  it('the Twilio route answers its own error shape for a bad To, a missing Body and a missing From, and stores nothing', async () => {
    await withSink(async (sink) => {
      const path = '/2010-04-01/Accounts/AC1/Messages.json';
      const cases: Array<[Record<string, string>, number]> = [
        [{ To: '0812345', From: '+1500', Body: 'x' }, 21211],
        [{ From: '+15005550006', Body: 'x' }, 21201],
        [{ To: NUMBER, From: '+15005550006' }, 21602],
        [{ To: NUMBER, Body: 'x' }, 21603],
      ];
      for (const [fields, code] of cases) {
        const res = await sendForm(sink, path, fields);
        assert.equal(res.status, 400);
        const body = (await res.json()) as { code: number; message: string; more_info: string; status: number };
        assert.equal(body.code, code);
        assert.equal(body.status, 400);
        assert.match(body.more_info, /twilio\.com\/docs\/errors/);
      }
      // Twilio takes forms only.
      const json = await fetch(`${sink.url}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ To: NUMBER, From: '+1', Body: 'x' }),
      });
      assert.equal(json.status, 400);
      assert.equal((await messagesOf(sink)).messages.length, 0);
      const journal = await violationsOf(sink);
      assert.equal(journal.length, 5);
      assert.ok(journal.every((entry) => entry.api === 'twilio'));
    });
  });

  it('twilio: false turns the Twilio route off: 404, journaled as refused, nothing stored', async () => {
    await withSink(
      async (sink) => {
        const res = await sendForm(sink, '/2010-04-01/Accounts/AC1/Messages.json', {
          To: NUMBER,
          From: '+1500',
          Body: 'x',
        });
        assert.equal(res.status, 404);
        assert.equal((await messagesOf(sink)).messages.length, 0);
        const [entry] = await violationsOf(sink);
        assert.equal(entry.kind, 'refused');
        assert.equal(entry.api, 'twilio');
        assert.match(entry.reasons.join(), /switched off/);
        // The generic route still works.
        assert.equal((await sendJson(sink, { to: NUMBER, text: 'x' })).status, 202);
      },
      { twilio: false },
    );
  });

  it('an unknown route is a 404 that is journaled; a wrong method on /sms too', async () => {
    await withSink(async (sink) => {
      assert.equal((await fetch(`${sink.url}/nope`)).status, 404);
      assert.equal((await fetch(`${sink.url}/sms`)).status, 404);
      const journal = await violationsOf(sink);
      assert.deepEqual(
        journal.map((entry) => entry.kind),
        ['refused', 'refused'],
      );
    });
  });
});

describe('sms-sink: the admin API', () => {
  it('lists oldest first and filters by to, since, afterSeq and limit', async () => {
    await withSink(async (sink) => {
      await sendJson(sink, { to: NUMBER, text: 'a' });
      await sendJson(sink, { to: OTHER, text: 'b' });
      await sleep(15);
      const cut = new Date().toISOString();
      await sleep(15);
      await sendJson(sink, { to: NUMBER, text: 'c' });
      const all = await messagesOf(sink);
      assert.deepEqual(
        all.messages.map((m) => m.text),
        ['a', 'b', 'c'],
      );
      assert.deepEqual(
        all.messages.map((m) => m.seq),
        [1, 2, 3],
      );
      assert.equal(all.lastSeq, 3);
      assert.deepEqual(
        (await messagesOf(sink, `?to=${encodeURIComponent(NUMBER)}`)).messages.map((m) => m.text),
        ['a', 'c'],
      );
      // `+` typed by hand is a space in a query string, and still means the number.
      assert.deepEqual(
        (await messagesOf(sink, `?to=${NUMBER}`)).messages.map((m) => m.text),
        ['a', 'c'],
      );
      assert.deepEqual(
        (await messagesOf(sink, `?since=${encodeURIComponent(cut)}`)).messages.map((m) => m.text),
        ['c'],
      );
      assert.deepEqual(
        (await messagesOf(sink, '?afterSeq=1')).messages.map((m) => m.text),
        ['b', 'c'],
      );
      assert.deepEqual(
        (await messagesOf(sink, '?limit=1')).messages.map((m) => m.text),
        ['a'],
      );
      const none = await messagesOf(sink, '?limit=0');
      assert.deepEqual([none.messages.length, none.lastSeq], [0, 3]);
    });
  });

  it('refuses a bad since, afterSeq or limit with 400', async () => {
    await withSink(async (sink) => {
      for (const query of ['?since=yesterday', '?afterSeq=-1', '?afterSeq=x', '?limit=1.5']) {
        const res = await fetch(`${sink.adminUrl}/__admin/messages${query}`);
        assert.equal(res.status, 400, query);
      }
    });
  });

  it('DELETE clears the messages but the sequence goes on; health answers; the admin API is not on the provider port', async () => {
    await withSink(async (sink) => {
      assert.equal((await fetch(`${sink.adminUrl}/__admin/health`)).status, 200);
      await sendJson(sink, { to: NUMBER, text: 'a' });
      assert.equal((await fetch(`${sink.adminUrl}/__admin/messages`, { method: 'DELETE' })).status, 200);
      assert.equal((await messagesOf(sink)).messages.length, 0);
      await sendJson(sink, { to: NUMBER, text: 'b' });
      const after = await messagesOf(sink);
      assert.equal(after.messages[0].seq, 2);
      assert.equal((await fetch(`${sink.url}/__admin/messages`)).status, 404);
      await sendJson(sink, { to: 'bad', text: 'x' });
      assert.equal((await violationsOf(sink)).length, 2); // the 404 above and the bad number
      await fetch(`${sink.adminUrl}/__admin/violations`, { method: 'DELETE' });
      assert.equal((await violationsOf(sink)).length, 0);
    });
  });

  it('keeps the newest messages up to its cap and says how many it dropped', async () => {
    await withSink(
      async (sink) => {
        for (const text of ['1', '2', '3', '4']) await sendJson(sink, { to: NUMBER, text });
        const found = await messagesOf(sink);
        assert.deepEqual(
          found.messages.map((m) => m.text),
          ['3', '4'],
        );
        assert.equal(found.dropped, 2);
      },
      { maxMessages: 2 },
    );
  });
});

describe('the sink container files', () => {
  it('import only node: builtins and each other, so the pinned Node image runs them as they are', () => {
    const root = join(import.meta.dirname, '..');
    for (const rel of SMS_SINK_SOURCE_FILES) {
      const source = readFileSync(join(root, rel), 'utf8');
      for (const match of source.matchAll(/^import[^;]*?from\s+'([^']+)'/gms)) {
        const spec = match[1];
        if (spec.startsWith('node:')) continue;
        assert.ok(spec.startsWith('./'), `${rel} imports ${spec}`);
        assert.ok(
          SMS_SINK_SOURCE_FILES.includes(`sms/${spec.slice(2)}`),
          `${rel} imports ${spec}, which the container does not get`,
        );
      }
    }
  });

  it('start under plain node (no tsx, no node_modules) from a copy of the files, and answer', async () => {
    const dir = tempDir('vgate-sms-sink-');
    const out = smsSink.files!({
      name: 'sms',
      options: {},
      internal: { host: 'sms', ports: {} },
      external: { host: '127.0.0.1', ports: {} },
    });
    writeKindFiles(dir, out);
    const child = spawn(
      process.execPath,
      [join(dir, 'sms/sink-main.ts'), '--host', '127.0.0.1', '--port', '0', '--admin-port', '0'],
      {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    try {
      const line = await new Promise<string>((resolve, reject) => {
        let buffer = '';
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
        child.stdout.on('data', (chunk: Buffer) => {
          buffer += chunk.toString();
          if (buffer.includes('\n')) resolve(buffer.split('\n')[0]);
        });
        child.on('exit', (code) => reject(new Error(`sink exited ${code}: ${stderr}`)));
        setTimeout(() => reject(new Error(`no ready line: ${stderr}`)), 15_000).unref();
      });
      const ready = JSON.parse(line) as { ready: boolean; port: number; adminPort: number };
      assert.equal(ready.ready, true);
      const res = await fetch(`http://127.0.0.1:${ready.port}/sms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: NUMBER, text: 'dari node' }),
      });
      assert.equal(res.status, 202);
      const listing = (await (await fetch(`http://127.0.0.1:${ready.adminPort}/__admin/messages`)).json()) as {
        messages: Array<{ text: string }>;
      };
      assert.equal(listing.messages[0].text, 'dari node');
    } finally {
      child.removeAllListeners('exit');
      child.kill('SIGTERM');
    }
  });
});

describe('sms-sink catalog kind', () => {
  it('is registered with the pinned Node image, ports and an HTTP health check (never tcp)', () => {
    const kind = kindOf('sms-sink');
    assert.ok(kind);
    assert.equal(kind.defaultImage, 'node:24.23.0-alpine3.24');
    assert.deepEqual(kind.ports, { main: 8080, admin: 8081 });
    assert.deepEqual(kind.health, { http: { port: 'admin', path: '/__admin/health' } });
  });

  it('plans files, mounts, command and exports; twilio: false adds --no-twilio; options are checked', () => {
    const dir = tempDir('vgate-sms-plan-');
    const envDir = join(dir, 'env');
    mkdirSync(envDir, { recursive: true });
    const decl = parseEnvironment(
      {
        app: { image: 'example-auth:dev', port: 8080, env: { SMS_BASE_URL: '{sms.url}' } },
        dependencies: { sms: { kind: 'sms-sink' } },
      },
      { service: dir, project: dir },
    )!;
    const ports = new Map<string, number>([
      ['edge.api', 42001],
      ['app', 42002],
      ['sms.main', 42003],
      ['sms.admin', 42004],
    ]);
    const p = plan({
      service: 'auth',
      runId: 'r1',
      decl,
      hostPort: (k) => ports.get(k) ?? 0,
      subnet: '10.88.1.0/24',
      envDir,
    });
    for (const rel of ['package.json', ...SMS_SINK_SOURCE_FILES])
      assert.ok(p.files[`sms/${rel}`], `planned sms/${rel}`);
    const service = (p.compose as { services: { sms: { image: string; volumes: string[]; command: string[] } } })
      .services.sms;
    assert.equal(service.image, 'node:24.23.0-alpine3.24');
    assert.deepEqual(service.volumes, [`${join(envDir, 'sms')}:/opt/sms-sink:ro`]);
    assert.deepEqual(service.command, [
      'node',
      '/opt/sms-sink/sms/sink-main.ts',
      '--host',
      '0.0.0.0',
      '--port',
      '8080',
      '--admin-port',
      '8081',
    ]);
    assert.equal(p.appEnv.SMS_BASE_URL, 'http://sms:8080');
    assert.equal(p.external.sms.adminUrl, 'http://127.0.0.1:42004');
    assert.equal(p.external.sms.url, 'http://127.0.0.1:42003');

    const ctx = {
      name: 'sms',
      options: { twilio: false },
      internal: { host: 'sms', ports: { main: 8080, admin: 8081 } },
      external: { host: '127.0.0.1', ports: { main: 1, admin: 2 } },
    };
    assert.ok(smsSink.command!(ctx).includes('--no-twilio'));
    assert.throws(
      () => smsSink.validate!({ name: 'sms', options: { twilio: 'no' }, dependencies: {} }),
      /twilio must be true or false/,
    );
    assert.throws(
      () => smsSink.validate!({ name: 'sms', options: { port: 1 }, dependencies: {} }),
      /unknown sms-sink option\(s\): port/,
    );
    assert.throws(() => smsSink.mounts!(ctx), /envDir is required/);
    assert.deepEqual(smsSink.mounts!({ ...ctx, envDir: '/e' }), { '/e/sms': '/opt/sms-sink' });
  });
});

describe('test-side configuration', () => {
  it('parses an sms-sink dependency and refuses unknown fields', () => {
    assert.deepEqual(
      parseCatalogDependency('sms-sink', { kind: 'sms-sink', adminUrl: 'http://127.0.0.1:8081/' }, 'sms'),
      {
        kind: 'sms-sink',
        adminUrl: 'http://127.0.0.1:8081',
      },
    );
    assert.deepEqual(parseDependencies({ sms: { kind: 'sms-sink', adminUrl: '{sms.adminUrl}' } }, '/x', true).sms, {
      kind: 'sms-sink',
      adminUrl: '{sms.adminUrl}',
    });
    assert.throws(() => parseCatalogDependency('sms-sink', { kind: 'sms-sink' }, 'sms'), /sms\.adminUrl is required/);
    assert.throws(
      () => parseCatalogDependency('sms-sink', { kind: 'sms-sink', adminUrl: 'http://x', port: 1 }, 'sms'),
      /unknown field\(s\) port/,
    );
  });

  it('parses environments.<env>.sms.simFarm with defaults and checks every field', () => {
    const at = 'shop environments.stage.sms';
    assert.equal(parseSms(undefined, at), undefined);
    assert.deepEqual(parseSms({ simFarm: { url: 'https://sims.lab.example/', tokenEnv: 'SIM_AGENT_TOKEN' } }, at), {
      simFarm: {
        url: 'https://sims.lab.example',
        tokenEnv: 'SIM_AGENT_TOKEN',
        leaseSeconds: 600,
        leaseWaitSeconds: 30,
      },
    });
    assert.deepEqual(
      parseSms(
        {
          simFarm: {
            url: 'http://127.0.0.1:8737',
            tokenEnv: 'T',
            number: NUMBER,
            leaseSeconds: 120,
            leaseWaitSeconds: 0,
          },
        },
        at,
      )!.simFarm,
      { url: 'http://127.0.0.1:8737', tokenEnv: 'T', number: NUMBER, leaseSeconds: 120, leaseWaitSeconds: 0 },
    );
    const bad = (value: unknown, message: RegExp) => assert.throws(() => parseSms(value, at), message);
    bad('x', /must be a map/);
    bad({}, /simFarm is required/);
    bad({ simFarm: { url: 'https://a.example', tokenEnv: 'T' }, extra: 1 }, /unknown field\(s\) extra/);
    bad({ simFarm: { tokenEnv: 'T' } }, /url is required/);
    bad({ simFarm: { url: 'not a url', tokenEnv: 'T' } }, /must be a URL/);
    bad({ simFarm: { url: 'ftp://a.example', tokenEnv: 'T' } }, /http or https/);
    bad({ simFarm: { url: 'https://u:p@a.example', tokenEnv: 'T' } }, /must not carry credentials/);
    bad({ simFarm: { url: 'http://sims.lab.example', tokenEnv: 'T' } }, /plain http to sims\.lab\.example/);
    assert.ok(parseSms({ simFarm: { url: 'http://sims.lab.example', tokenEnv: 'T', allowInsecureHttp: true } }, at));
    bad(
      { simFarm: { url: 'https://a.example', tokenEnv: 'T', allowInsecureHttp: 'yes' } },
      /allowInsecureHttp must be true or false/,
    );
    bad({ simFarm: { url: 'https://a.example' } }, /tokenEnv must be the name/);
    bad({ simFarm: { url: 'https://a.example', tokenEnv: 'a-b' } }, /tokenEnv must be the name/);
    bad({ simFarm: { url: 'https://a.example', tokenEnv: 'T', number: '0812' } }, /number must be an E\.164/);
    bad({ simFarm: { url: 'https://a.example', tokenEnv: 'T', number: 6281234567890 } }, /number must be an E\.164/);
    bad(
      { simFarm: { url: 'https://a.example', tokenEnv: 'T', leaseSeconds: 5 } },
      /leaseSeconds must be a whole number from 30 to 3600/,
    );
    bad({ simFarm: { url: 'https://a.example', tokenEnv: 'T', leaseWaitSeconds: -1 } }, /leaseWaitSeconds/);
  });
});

describe('the sms helper on a sink', () => {
  const start = (sink: RunningSink) => Sms.start(new SinkSource(sink.adminUrl), { pollMs: 10 });

  it('returns the first matching message to the number: code from the first group, the whole match without one', async () => {
    await withSink(async (sink) => {
      const sms = await start(sink);
      await sendJson(sink, { to: NUMBER, text: 'Selamat datang' });
      await sendJson(sink, { to: NUMBER, text: 'Kode verifikasi Anda 482913. Jangan bagikan.' });
      const otp = await sms.expect({ to: NUMBER, match: /kode verifikasi anda (\d{6})/i, timeoutMs: 2_000 });
      assert.equal(otp.code, '482913');
      assert.equal(otp.text, 'Kode verifikasi Anda 482913. Jangan bagikan.');
      assert.equal(otp.to, NUMBER);
      await sendJson(sink, { to: NUMBER, text: 'PIN 7788' });
      const pin = await sms.expect({ to: NUMBER, match: /PIN \d{4}/, timeoutMs: 2_000 });
      assert.equal(pin.code, 'PIN 7788');
      await sendJson(sink, { to: NUMBER, text: 'ref ABC-1' });
      assert.equal((await sms.expect({ to: NUMBER, match: 'ABC', timeoutMs: 2_000 })).code, 'ABC');
      await sms.mark();
      await sendJson(sink, { to: NUMBER, text: 'tanpa pola' });
      assert.equal((await sms.expect({ to: NUMBER, timeoutMs: 2_000 })).code, 'tanpa pola');
      assert.equal(sms.number, undefined, 'a sink has no number of its own');
    });
  });

  it('waits for a message that arrives later', async () => {
    await withSink(async (sink) => {
      const sms = await start(sink);
      setTimeout(() => void sendJson(sink, { to: NUMBER, text: 'kode 246810' }), 120);
      const otp = await sms.expect({ to: NUMBER, match: /kode (\d+)/, timeoutMs: 3_000 });
      assert.equal(otp.code, '246810');
    });
  });

  it('only looks at messages received after it started, and after mark()', async () => {
    await withSink(async (sink) => {
      await sendJson(sink, { to: NUMBER, text: 'kode 111111' });
      const sms = await start(sink);
      await assert.rejects(
        sms.expect({ to: NUMBER, match: /kode (\d+)/, timeoutMs: 150 }),
        /No SMS to \+62\*+890 matching/,
      );
      await sendJson(sink, { to: NUMBER, text: 'kode 222222' });
      await sendJson(sink, { to: NUMBER, text: 'kode 333333' });
      await sms.mark();
      await assert.rejects(sms.expect({ to: NUMBER, match: /kode (\d+)/, timeoutMs: 150 }), /No SMS/);
      await sendJson(sink, { to: NUMBER, text: 'kode 444444' });
      assert.equal((await sms.expect({ to: NUMBER, match: /kode (\d+)/, timeoutMs: 2_000 })).code, '444444');
    });
  });

  it('only returns a message to the right number, and a message once', async () => {
    await withSink(async (sink) => {
      const sms = await start(sink);
      await sendJson(sink, { to: OTHER, text: 'kode 555555' });
      await assert.rejects(sms.expect({ to: NUMBER, match: /kode/, timeoutMs: 150 }), /No SMS/);
      await sendJson(sink, { to: NUMBER, text: 'kode 666666' });
      assert.equal((await sms.expect({ to: NUMBER, match: /kode (\d+)/, timeoutMs: 2_000 })).code, '666666');
      // The same code is not handed out twice: the test asking for a resend must get the resend.
      await assert.rejects(sms.expect({ to: NUMBER, match: /kode (\d+)/, timeoutMs: 150 }), /No SMS/);
      await sendJson(sink, { to: NUMBER, text: 'kode 777777' });
      assert.equal((await sms.expect({ to: NUMBER, match: /kode (\d+)/, timeoutMs: 2_000 })).code, '777777');
      assert.equal((await sms.expect({ to: OTHER, match: /kode (\d+)/, timeoutMs: 2_000 })).code, '555555');
    });
  });

  it('a timeout lists how many other messages arrived, their texts masked, and what the sink refused', async () => {
    await withSink(async (sink) => {
      const sms = await start(sink);
      await sendJson(sink, { to: NUMBER, text: 'Selamat 20261209 datang, kode 987654' });
      await sendJson(sink, { to: OTHER, text: 'kode 135791' });
      await sendJson(sink, { to: '0812', text: 'kode 112233' });
      const error = await sms.expect({ to: NUMBER, match: /otp (\d{6})/, timeoutMs: 100 }).then(
        () => assert.fail('should time out'),
        (e: Error) => e,
      );
      assert.match(error.message, /No SMS to \+62\*+890 matching \/otp \(\\d\{6\}\)\/ within 100 ms/);
      assert.match(error.message, /2 other message\(s\) arrived, 1 to this number: "Selamat \*{8} datang, kode \*{6}"/);
      assert.match(error.message, /the sink refused 1 request\(s\)/);
      for (const secret of ['987654', '135791', '112233', '20261209', '6281234567890'])
        assert.ok(!error.message.includes(secret), secret);
    });
  });

  it('expectNone passes only after reading, and throws when a matching message arrives', async () => {
    await withSink(async (sink) => {
      const sms = await start(sink);
      await sms.expectNone({ to: NUMBER, match: /kode/i, waitMs: 80 });
      await sendJson(sink, { to: NUMBER, text: 'tentang hal lain' });
      await sms.expectNone({ to: NUMBER, match: /kode/i, waitMs: 50 });
      await sendJson(sink, { to: OTHER, text: 'kode 123456' });
      await sms.expectNone({ to: NUMBER, match: /kode/i, waitMs: 50 });
      setTimeout(() => void sendJson(sink, { to: NUMBER, text: 'Kode 123456' }), 60);
      const error = await sms.expectNone({ to: NUMBER, match: /kode/i, waitMs: 1_500 }).then(
        () => assert.fail('a message arrived'),
        (e: Error) => e,
      );
      assert.match(error.message, /Expected no SMS to \+62\*+890 matching \/kode\/i, but one arrived: "Kode \*{6}"/);
      assert.ok(!error.message.includes('123456'));
    });
  });

  it('expectNone also counts a matching message that is already there and was not read', async () => {
    await withSink(async (sink) => {
      const sms = await start(sink);
      await sendJson(sink, { to: NUMBER, text: 'kode 111111' });
      await assert.rejects(sms.expectNone({ to: NUMBER, match: /kode/, waitMs: 0 }), /one arrived/);
      await sms.expect({ to: NUMBER, match: /kode/, timeoutMs: 1_000 });
      await sms.expectNone({ to: NUMBER, match: /kode/, waitMs: 0 });
    });
  });

  it('expectNone never passes when it could not read the source (down, or not a sink)', async () => {
    const sink = await startSmsSink();
    const sms = await start(sink);
    await sink.close();
    const error = await sms.expectNone({ to: NUMBER, match: /kode/, waitMs: 50 }).then(
      () => assert.fail('passed without reading'),
      (e: Error) => e,
    );
    assert.ok(error instanceof SmsSourceError);
    assert.match(error.message, /could not read the SMS sink/);
    await assert.rejects(sms.expect({ to: NUMBER, timeoutMs: 100 }), SmsSourceError);
    // An address that answers, but is not a sink.
    const other = await startSmsSink();
    const notSink = new SinkSource(other.url); // the provider port: no /__admin there
    const lost = await Sms.start({
      ...notSink,
      kind: 'sink',
      number: undefined,
      list: () => notSink.list({}),
      diagnostics: () => Promise.resolve([]),
      close: () => Promise.resolve(),
    }).then(
      () => 'started',
      (e: Error) => e.message,
    );
    assert.match(lost, /answered 404/);
    await other.close();
  });

  it('a read that fails halfway through expectNone is not forgiven by a later good one', async () => {
    const sink = await startSmsSink();
    const real = new SinkSource(sink.adminUrl);
    let reads = 0;
    const flaky = {
      kind: 'sink',
      number: undefined,
      list: (query: Parameters<SinkSource['list']>[0]) => {
        reads += 1;
        if (reads === 3) return Promise.reject(new SmsSourceError('could not read the SMS sink: ECONNRESET'));
        return real.list(query);
      },
      diagnostics: () => Promise.resolve([]),
      close: () => Promise.resolve(),
    };
    try {
      const sms = await Sms.start(flaky, { pollMs: 10 });
      await assert.rejects(sms.expectNone({ to: NUMBER, waitMs: 300 }), /ECONNRESET/);
    } finally {
      await sink.close();
    }
  });

  it('checks its options: unknown keys, a bad number, bad durations, an empty or wrong match', async () => {
    await withSink(async (sink) => {
      const sms = await start(sink);
      const expectBad = (options: object, message: RegExp) => assert.rejects(sms.expect(options), message);
      await expectBad({ to: NUMBER, timeout: 5 }, /unknown option\(s\) timeout/);
      await expectBad({ timeoutMs: 5 }, /to is required/);
      await expectBad({ to: '0812' }, /E\.164/);
      await expectBad({ to: NUMBER, timeoutMs: 0 }, /timeoutMs must be a whole number/);
      await expectBad({ to: NUMBER, timeoutMs: 1.5 }, /timeoutMs/);
      await expectBad({ to: NUMBER, match: '' }, /must not be empty/);
      await expectBad({ to: NUMBER, match: 5 }, /RegExp or a string/);
      await assert.rejects(sms.expectNone({ to: NUMBER, waitMs: -1 }), /waitMs/);
      await assert.rejects(sms.expectNone({ to: NUMBER, wait: 1 } as never), /unknown option\(s\) wait/);
    });
  });

  it('is not fooled by a /g pattern: the same pattern matches twice', async () => {
    await withSink(async (sink) => {
      const sms = await start(sink);
      const pattern = /kode (\d+)/g;
      await sendJson(sink, { to: NUMBER, text: 'kode 1' });
      assert.equal((await sms.expect({ to: NUMBER, match: pattern, timeoutMs: 1_000 })).code, '1');
      await sendJson(sink, { to: NUMBER, text: 'kode 2' });
      assert.equal((await sms.expect({ to: NUMBER, match: pattern, timeoutMs: 1_000 })).code, '2');
    });
  });

  it("masks everything it prints or serializes: JSON, inspect and the helper itself; the code and text stay the test's", async () => {
    await withSink(async (sink) => {
      const sms = await start(sink);
      await sendJson(sink, { to: NUMBER, from: '+6281100002222', text: 'Kode 482913 untuk 6281234567890' });
      const otp = await sms.expect({ to: NUMBER, match: /Kode (\d+)/, timeoutMs: 1_000 });
      assert.ok(otp instanceof ReceivedSms);
      assert.equal(otp.code, '482913');
      assert.equal(otp.text, 'Kode 482913 untuk 6281234567890');
      // The id (a UUID) and the time are not secrets; the number, sender, code and text are.
      const { id: _id, receivedAt: _at, ...secrets } = otp.toJSON();
      assert.ok(!/\d{4,}/.test(JSON.stringify(secrets)), JSON.stringify(secrets));
      assert.ok(
        !/\d{4,}/.test(inspect(otp).replace(/"id":"[^"]*"|receivedAt: '[^']*'|id: '[^']*'/g, '')),
        inspect(otp),
      );
      assert.ok(!/\d{4,}/.test(`${JSON.stringify(sms)}${inspect(sms)}`));
      assert.match(JSON.stringify(otp), /Kode \*{6} untuk \*{13}/);
      assert.equal((JSON.parse(JSON.stringify(sms)) as { source: string }).source, 'sink');
    });
  });

  it('masks the pattern in an error too, and a message that the source answers badly', async () => {
    await withSink(async (sink) => {
      const sms = await start(sink);
      const error = await sms.expect({ to: NUMBER, match: /kode 123456/, timeoutMs: 50 }).then(
        () => assert.fail('x'),
        (e: Error) => e,
      );
      assert.ok(!error.message.includes('123456'));
      assert.match(error.message, /kode \*{6}/);
    });
  });

  it('close() is idempotent and a closed helper does not read', async () => {
    await withSink(async (sink) => {
      const sms = await start(sink);
      await sms.close();
      await sms.close();
      await assert.rejects(sms.expect({ to: NUMBER, timeoutMs: 10 }), /already closed/);
    });
  });
});

describe('the sms fixture: choosing the source', () => {
  const sinkEnv = (sink: RunningSink) => ({
    name: 'local',
    disposable: true,
    dependencies: { sms: { kind: 'sms-sink' as const, adminUrl: sink.adminUrl } },
  });

  it("reads the environment's one sms-sink", async () => {
    await withSink(async (sink) => {
      const sms = await Sms.forEnvironment(sinkEnv(sink), { pollMs: 10 });
      await sendJson(sink, { to: NUMBER, text: 'kode 909090' });
      assert.equal((await sms.expect({ to: NUMBER, match: /(\d{6})/, timeoutMs: 1_000 })).code, '909090');
      await sms.close();
    });
  });

  it('names what the environment has when it has no sink, two sinks, or a sink and a SIM farm', async () => {
    await assert.rejects(
      Sms.forEnvironment({ name: 'local', disposable: true, dependencies: {} }),
      /exactly one sms-sink dependency in environment local \(found 0\)/,
    );
    const two = {
      name: 'local',
      disposable: true,
      dependencies: {
        a: { kind: 'sms-sink' as const, adminUrl: 'http://127.0.0.1:1' },
        b: { kind: 'sms-sink' as const, adminUrl: 'http://127.0.0.1:2' },
      },
    };
    await assert.rejects(Sms.forEnvironment(two), /found 2: a, b/);
    await assert.rejects(
      Sms.forEnvironment({
        ...two,
        dependencies: { a: two.dependencies.a },
        sms: { simFarm: { url: 'https://x.example', tokenEnv: 'T', leaseSeconds: 60, leaseWaitSeconds: 0 } },
      }),
      /both sms\.simFarm and an sms-sink dependency \(a\)/,
    );
  });

  it('a start that cannot read the sink fails, rather than starting a helper that would see nothing', async () => {
    const sink = await startSmsSink();
    const env = sinkEnv(sink);
    await sink.close();
    await assert.rejects(Sms.forEnvironment(env), SmsSourceError);
  });
});
