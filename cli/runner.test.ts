import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startFakeServer, type FakeServer } from './fake-vgate-server.ts';
import { EXIT, UsageError } from './output.ts';
import {
  credentialsFile,
  decodePrivateKey,
  defaultRunnerName,
  enroll,
  errorText,
  loadCredentials,
  normalizeServer,
  printable,
  runnerStatus,
  signedRequestHeaders,
  withRetry,
  NetworkError,
  type HttpResponse,
} from './runner.ts';

const FAST = { attempts: 3, baseMs: 1, maxMs: 5 };
const dirs: string[] = [];
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

let server: FakeServer;
before(async () => {
  server = await startFakeServer();
});
after(() => server.close());

/** A one-time token for project `example-shop`. */
function token(project = 'example-shop'): string {
  const value = `tok-${Math.random().toString(36).slice(2)}`;
  server.tokens.set(value, project);
  return value;
}

describe('runner enroll', () => {
  it('stores the key in a 0600 file in a 0700 directory, and prints no key', async () => {
    const configDir = join(tmp('vgate-runner-'), 'vgate', 'runners');
    const result = await enroll({
      server: `${server.url}/`,
      token: token(),
      name: 'ci-box',
      printEnv: false,
      configDir,
      env: {},
      retry: FAST,
    });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    const file = credentialsFile(server.url, configDir);
    assert.equal(file, join(configDir, `${new URL(server.url).host}.json`));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(configDir).mode & 0o777, 0o700);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    assert.equal(stored.server, server.url);
    assert.equal(stored.project, 'example-shop');
    assert.match(stored.privateKeyPem, /BEGIN PRIVATE KEY/);
    const runner = server.runners.get(stored.keyId);
    assert.equal(runner?.name, 'ci-box');
    assert.equal(stored.runnerId, runner?.id);
    // The key travels nowhere but the file.
    const shown = JSON.stringify(result);
    assert.doesNotMatch(shown, /PRIVATE KEY/);
    assert.ok(!shown.includes(stored.privateKeyPem.split('\n')[1]));
    // And the stored key is the one the server knows: a signed status call succeeds.
    const status = await runnerStatus({ server: server.url, configDir, env: {}, retry: FAST });
    assert.equal(status.exitCode, EXIT.ok, status.summary);
  });

  it('refuses to replace an enrolled runner without --force, before spending the token', async () => {
    const configDir = tmp('vgate-runner-');
    assert.equal(
      (await enroll({ server: server.url, token: token(), printEnv: false, configDir, env: {}, retry: FAST })).exitCode,
      0,
    );
    const second = token();
    await assert.rejects(
      enroll({ server: server.url, token: second, printEnv: false, configDir, env: {}, retry: FAST }),
      (error: unknown) => error instanceof UsageError && /--force/.test(error.message),
    );
    assert.ok(server.tokens.has(second), 'the token is still unused');
    const forced = await enroll({
      server: server.url,
      token: second,
      printEnv: false,
      force: true,
      configDir,
      env: {},
      retry: FAST,
    });
    assert.equal(forced.exitCode, EXIT.ok);
  });

  it('--print-env stores nothing and prints the CI secrets, whose key works from the environment', async () => {
    const configDir = join(tmp('vgate-runner-'), 'runners');
    const result = await enroll({
      server: server.url,
      printEnv: true,
      configDir,
      env: { VGATE_ENROLL_TOKEN: token() },
      retry: FAST,
    });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    assert.equal(existsSync(configDir), false, 'nothing written');
    const lines = result.text ?? [];
    assert.deepEqual(
      lines.map((l) => l.split('=')[0]),
      ['VGATE_SERVER', 'VGATE_PROJECT_SLUG', 'VGATE_RUNNER_KEY_ID', 'VGATE_RUNNER_KEY'],
    );
    assert.match(result.summary, /secret/);
    const env = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    assert.match(Buffer.from(env.VGATE_RUNNER_KEY, 'base64').toString('utf8'), /BEGIN PRIVATE KEY/);
    const status = await runnerStatus({ configDir, env, retry: FAST });
    assert.equal(status.exitCode, EXIT.ok, status.summary);
    assert.match(status.summary, /example-shop/);
  });

  it('says why the server refused (exit 1), and that it is unreachable (exit 3)', async () => {
    const configDir = tmp('vgate-runner-');
    const refused = await enroll({
      server: server.url,
      token: 'nope',
      printEnv: false,
      configDir,
      env: {},
      retry: FAST,
    });
    assert.equal(refused.exitCode, EXIT.failed);
    assert.match(refused.summary, /\(HTTP 401\): the enrolment token is unknown, used or expired \(unauthorized\)/);
    assert.equal(existsSync(credentialsFile(server.url, configDir)), false);
    const down = await enroll({
      server: 'http://127.0.0.1:1',
      token: 'x',
      printEnv: false,
      configDir,
      env: {},
      retry: FAST,
    });
    assert.equal(down.exitCode, EXIT.notReady);
    assert.match(down.summary, /cannot be reached/);
  });

  it('needs --server and --token, and an http(s) server URL', async () => {
    await assert.rejects(enroll({ server: undefined, token: 't', printEnv: false, env: {} }), UsageError);
    await assert.rejects(
      enroll({ server: server.url, printEnv: false, env: {}, configDir: tmp('vgate-runner-') }),
      /VGATE_ENROLL_TOKEN/,
    );
    assert.throws(() => normalizeServer('ftp://x'), UsageError);
    assert.throws(() => normalizeServer('https://u:p@x'), UsageError);
    assert.equal(normalizeServer('https://vgate.example.com/base/?q=1#f'), 'https://vgate.example.com/base');
  });

  it('names the runner after the CI repository, else the host', () => {
    assert.equal(defaultRunnerName({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'o/r' }), 'github:o/r');
    assert.equal(defaultRunnerName({ GITLAB_CI: 'true', CI_PROJECT_PATH: 'g/p' }), 'gitlab:g/p');
    assert.ok(defaultRunnerName({}).length > 0);
  });
});

describe('runner status', () => {
  it('signs GET /api/v1/runners/self with the runner key; the server verifies it', async () => {
    const configDir = tmp('vgate-runner-');
    await enroll({
      server: server.url,
      token: token(),
      name: 'signer',
      printEnv: false,
      configDir,
      env: {},
      retry: FAST,
    });
    const result = await runnerStatus({ server: server.url, configDir, env: {}, retry: FAST });
    assert.equal(result.exitCode, EXIT.ok, result.summary);
    assert.match(result.summary, /Runner "signer" of project example-shop is active/);
    const last = server.log.at(-1)!;
    assert.deepEqual([last.method, last.path, last.status], ['GET', '/api/v1/runners/self', 200]);
  });

  it('the headers name the key, the date and a signature over "GET <path> <date>" (a forged one is refused)', async () => {
    const configDir = tmp('vgate-runner-');
    await enroll({ server: server.url, token: token(), printEnv: false, configDir, env: {}, retry: FAST });
    const { credentials } = loadCredentials({ server: server.url, configDir, env: {} })!;
    const headers = signedRequestHeaders('GET', '/api/v1/runners/self', credentials, new Date('2026-11-29T10:00:00Z'));
    assert.equal(headers['x-vgate-runner'], credentials.keyId);
    assert.equal(headers['x-vgate-date'], '2026-11-29T10:00:00.000Z');
    assert.match(headers['x-vgate-runner-signature'], /^[A-Za-z0-9+/]+=*$/);
    // Another key under this runner's id: the server refuses it.
    const other = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const forged = await runnerStatus({
      configDir,
      env: { VGATE_SERVER: server.url, VGATE_RUNNER_KEY_ID: credentials.keyId, VGATE_RUNNER_KEY: other },
      retry: FAST,
    });
    assert.equal(forged.exitCode, EXIT.failed);
    assert.match(forged.summary, /\(HTTP 401\): the request signature does not verify/);
  });

  it('a revoked runner is exit 1', async () => {
    const configDir = tmp('vgate-runner-');
    await enroll({ server: server.url, token: token(), printEnv: false, configDir, env: {}, retry: FAST });
    const { credentials } = loadCredentials({ server: server.url, configDir, env: {} })!;
    server.runners.get(credentials.keyId)!.revoked = true;
    const result = await runnerStatus({ server: server.url, configDir, env: {}, retry: FAST });
    assert.equal(result.exitCode, EXIT.failed);
    assert.match(result.summary, /REVOKED/);
  });

  it('no credentials, or no server, is exit 3', async () => {
    const none = await runnerStatus({ configDir: tmp('vgate-runner-'), env: {}, retry: FAST });
    assert.equal(none.exitCode, EXIT.notReady);
    assert.match(none.summary, /No runner credentials/);
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const down = await runnerStatus({
      env: { VGATE_SERVER: 'http://127.0.0.1:1', VGATE_RUNNER_KEY_ID: 'k', VGATE_RUNNER_KEY: key },
      configDir: tmp('vgate-runner-'),
      retry: FAST,
    });
    assert.equal(down.exitCode, EXIT.notReady);
    assert.match(down.summary, /cannot be reached/);
  });
});

describe('credentials', () => {
  const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  it('the environment wins over a stored file; the key may be PEM or base64 of the PEM', async () => {
    const configDir = tmp('vgate-runner-');
    await enroll({ server: server.url, token: token(), printEnv: false, configDir, env: {}, retry: FAST });
    for (const key of [pem, Buffer.from(pem).toString('base64')]) {
      const loaded = loadCredentials({
        configDir,
        env: {
          VGATE_SERVER: server.url,
          VGATE_RUNNER_KEY_ID: 'from-env',
          VGATE_RUNNER_KEY: key,
          VGATE_PROJECT_SLUG: 'p',
        },
      })!;
      assert.equal(loaded.credentials.keyId, 'from-env');
      assert.equal(loaded.credentials.project, 'p');
      assert.equal(loaded.credentials.privateKeyPem.trim(), pem.trim());
      assert.match(loaded.source, /environment/);
    }
    // Without the environment: the file of --server, else the only one there is.
    assert.notEqual(loadCredentials({ configDir, env: {} })!.credentials.keyId, 'from-env');
    assert.equal(loadCredentials({ server: 'https://elsewhere.example', configDir, env: {} }), undefined);
  });

  it('refuses a key that is not Ed25519, or a key without its id or server, without echoing it', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    assert.throws(() => decodePrivateKey(rsa), /rsa key; a runner key is Ed25519/);
    assert.throws(
      () => decodePrivateKey('c2VjcmV0'),
      (error: Error) => /not a PEM private key/.test(error.message) && !error.message.includes('c2VjcmV0'),
    );
    assert.throws(
      () => loadCredentials({ env: { VGATE_RUNNER_KEY: pem, VGATE_SERVER: server.url } }),
      /VGATE_RUNNER_KEY_ID/,
    );
    assert.throws(() => loadCredentials({ env: { VGATE_RUNNER_KEY: pem, VGATE_RUNNER_KEY_ID: 'k' } }), /VGATE_SERVER/);
  });
});

describe('retries', () => {
  const answer = (status: number, body = ''): HttpResponse => ({ status, headers: {}, body });

  it('retries network errors, 5xx and 429, never a 4xx', async () => {
    const replies: Array<HttpResponse | Error> = [new NetworkError('reset'), answer(503), answer(429), answer(200)];
    let calls = 0;
    const call = () => {
      const next = replies[calls++];
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    };
    assert.equal((await withRetry(call, { attempts: 5, baseMs: 1, maxMs: 2 })).status, 200);
    assert.equal(calls, 4);
    calls = 0;
    const four = await withRetry(() => (calls++, Promise.resolve(answer(409))), { attempts: 5, baseMs: 1, maxMs: 2 });
    assert.equal(four.status, 409);
    assert.equal(calls, 1);
  });

  it('gives up after the attempts: the last 5xx, or the network error', async () => {
    let calls = 0;
    assert.equal((await withRetry(() => (calls++, Promise.resolve(answer(502))), FAST)).status, 502);
    assert.equal(calls, 3);
    await assert.rejects(
      withRetry(() => Promise.reject(new NetworkError('refused')), FAST),
      NetworkError,
    );
  });

  it("puts the server's Error body in one sentence", () => {
    assert.equal(
      errorText(answer(422, JSON.stringify({ error: 'unprocessable', message: 'bad manifest', details: ['a', 'b'] }))),
      'bad manifest (unprocessable): a; b',
    );
    assert.equal(errorText(answer(502, '<html> bad gateway </html>')), '<html> bad gateway </html>');
    assert.equal(errorText(answer(500, '')), 'HTTP 500');
  });
});

describe('runner: hardening', () => {
  it('the token comes from VGATE_ENROLL_TOKEN or --token-stdin without a warning; --token works but warns', async () => {
    const viaEnv = await enroll({
      server: server.url,
      printEnv: false,
      configDir: tmp('vgate-runner-'),
      env: { VGATE_ENROLL_TOKEN: token() },
      retry: FAST,
    });
    assert.equal(viaEnv.exitCode, EXIT.ok, viaEnv.summary);
    assert.deepEqual((viaEnv.data as { warnings: string[] }).warnings, []);
    const stdinToken = token();
    const viaStdin = await enroll({
      server: server.url,
      tokenStdin: true,
      readStdin: () => Promise.resolve(`${stdinToken}\n`),
      printEnv: false,
      configDir: tmp('vgate-runner-'),
      env: {},
      retry: FAST,
    });
    assert.equal(viaStdin.exitCode, EXIT.ok, viaStdin.summary);
    const viaFlag = await enroll({
      server: server.url,
      token: token(),
      printEnv: false,
      configDir: tmp('vgate-runner-'),
      env: {},
      retry: FAST,
    });
    assert.equal(viaFlag.exitCode, EXIT.ok);
    assert.match((viaFlag.text ?? []).join('\n'), /warning: --token is visible .* \(ps\) and in your shell history/);
    await assert.rejects(
      enroll({ server: server.url, token: 'a', tokenStdin: true, printEnv: false, env: {}, configDir: tmp('r-') }),
      /not both/,
    );
  });

  it('does not retry an enrolment whose request was sent; points at the dashboard instead', async () => {
    server.faults.push({ method: 'POST', path: '/runners/enroll', drop: true, times: 5 });
    const before = server.log.length;
    const result = await enroll({
      server: server.url,
      printEnv: false,
      configDir: tmp('vgate-runner-'),
      env: { VGATE_ENROLL_TOKEN: token() },
      retry: FAST,
      name: 'lost-answer',
    });
    server.faults.length = 0;
    assert.equal(result.exitCode, EXIT.notReady);
    assert.match(result.summary, /reached .* but no answer came back/);
    assert.match(result.next[0], /dashboard for "lost-answer"/);
    assert.equal(server.log.slice(before).filter((r) => r.path === '/api/v1/runners/enroll').length, 1);
  });

  it('plain http only to this machine, unless --allow-insecure-http', async () => {
    assert.equal(normalizeServer('http://localhost:8080'), 'http://localhost:8080');
    assert.equal(normalizeServer('http://127.0.0.1:9'), 'http://127.0.0.1:9');
    assert.equal(normalizeServer('http://[::1]:9'), 'http://[::1]:9');
    assert.throws(() => normalizeServer('http://vgate.internal'), /plain http.*--allow-insecure-http/);
    assert.throws(() => normalizeServer('http://127.0.0.1.example.com'), UsageError);
    assert.equal(normalizeServer('http://vgate.internal', true), 'http://vgate.internal');
    await assert.rejects(
      enroll({ server: 'http://vgate.internal', printEnv: false, env: { VGATE_ENROLL_TOKEN: 't' } }),
      /plain http/,
    );
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    assert.throws(
      () =>
        loadCredentials({
          env: { VGATE_SERVER: 'http://vgate.internal', VGATE_RUNNER_KEY_ID: 'k', VGATE_RUNNER_KEY: key },
        }),
      /plain http/,
    );
  });

  it('several enrolled servers and none named is a usage error that lists them', async () => {
    const configDir = tmp('vgate-runner-');
    const other = server.url.replace('127.0.0.1', 'localhost');
    for (const url of [server.url, other])
      await enroll({ server: url, printEnv: false, configDir, env: { VGATE_ENROLL_TOKEN: token() }, retry: FAST });
    assert.throws(
      () => loadCredentials({ configDir, env: {} }),
      (error: unknown) =>
        error instanceof UsageError && /2 servers/.test(error.message) && /localhost/.test(error.message),
    );
    await assert.rejects(runnerStatus({ configDir, env: {}, retry: FAST }), UsageError);
    assert.equal(loadCredentials({ configDir, env: {}, server: server.url })?.credentials.server, server.url);
  });

  it('prints untrusted text with control and bidi characters escaped', () => {
    assert.equal(printable('ok.png'), 'ok.png');
    assert.equal(printable('a\nFAKE: line\u001b[2Jb'), 'a\\u000aFAKE: line\\u001b[2Jb');
    assert.equal(printable('shot\u202egnp.exe'), 'shot\\u202egnp.exe');
    assert.equal(
      errorText({ status: 400, headers: {}, body: JSON.stringify({ error: 'bad_request', message: 'no\nway' }) }),
      'no\\u000away (bad_request)',
    );
  });
});
