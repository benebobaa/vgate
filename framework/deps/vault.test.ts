import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';
import { kindOf } from '../env/catalog/index.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { parseCatalogDependency } from './catalog-config.ts';
import { jsonNumber, Secrets } from './vault.ts';

function ctxFor(name: string, options: Record<string, unknown> = {}): KindContext {
  return {
    name,
    options,
    internal: { host: name, ports: { main: 8200 } },
    external: { host: '127.0.0.1', ports: { main: 58200 } },
  };
}

/** Minimal fake Vault / OpenBao KV v2 HTTP server on 127.0.0.1:0. */
async function startFakeVault(expectedToken: string) {
  const store = new Map<string, { data: Record<string, unknown>; deleted?: boolean; rawData?: string }>();
  /** Mounts the fake knows: the KV v2 `secret/` of a dev server, and whatever a test adds. */
  const mounts = new Map<string, { type: string; version: string }>([['secret', { type: 'kv', version: '2' }]]);
  /** Raw answers for a data path, to play what a wrong mount or an odd server sends. */
  const rawAnswers = new Map<string, { status: number; body: string }>();
  let forceErrorBody: string | undefined;

  const server = createServer((req, res) => {
    const token = req.headers['x-vault-token'];
    if (forceErrorBody !== undefined) {
      const body = forceErrorBody;
      forceErrorBody = undefined;
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(body);
      return;
    }
    if (token !== expectedToken) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ errors: ['permission denied'] }));
      return;
    }
    const url = req.url ?? '';
    const mountInfo = /^\/v1\/sys\/internal\/ui\/mounts\/([^/]+)$/.exec(url);
    if (mountInfo) {
      const mount = mounts.get(decodeURIComponent(mountInfo[1]));
      if (!mount) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ errors: [] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ data: { type: mount.type, options: { version: mount.version }, path: `${mountInfo[1]}/` } }),
      );
      return;
    }
    const answer = rawAnswers.get(url);
    if (answer) {
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(answer.body);
      return;
    }
    const match = /^\/v1\/([^/]+)\/data\/(.+)$/.exec(url);
    if (!match) {
      res.writeHead(404);
      res.end();
      return;
    }
    const key = `${decodeURIComponent(match[1])}/${match[2].split('/').map(decodeURIComponent).join('/')}`;
    if (req.method === 'GET') {
      const item = store.get(key);
      if (!item) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ errors: [] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        `{"data":{"data":${item.deleted ? 'null' : (item.rawData ?? JSON.stringify(item.data))},"metadata":${JSON.stringify(
          {
            deletion_time: item.deleted ? '2026-12-08T00:00:00Z' : '',
            destroyed: false,
          },
        )}}}`,
      );
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { data: Record<string, unknown> };
        store.set(key, { data: parsed.data });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { version: 1 } }));
      });
      return;
    }
    if (req.method === 'DELETE') {
      const item = store.get(key);
      if (item) item.deleted = true;
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    store,
    mounts,
    rawAnswers,
    failNextWith: (body: string) => {
      forceErrorBody = body;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('vault and openbao catalog kinds & config', () => {
  it('vault uses VAULT_* env vars, vault status health, and setup without token in argv', () => {
    const kind = kindOf('vault');
    assert.ok(kind);
    assert.match(kind.defaultImage, /^hashicorp\/vault:1\.\d+\.\d+$/);
    assert.ok('exec' in kind.health);
    assert.ok(kind.health.exec.join(' ').includes('vault status'));

    const ctx = ctxFor('vault', { token: 'root-tok-1', secrets: { 'shop/db': { password: 'p=1' } } });
    const env = kind.environment!(ctx);
    assert.equal(env.VAULT_DEV_ROOT_TOKEN_ID, 'root-tok-1');
    assert.equal(env.VAULT_DEV_LISTEN_ADDRESS, '0.0.0.0:8200');
    assert.equal(env.GOMEMLIMIT, '256MiB');
    const setup = kind.setup!(ctx);
    assert.equal(setup.length, 1);
    assert.ok(!setup[0].join(' ').includes('root-tok-1'), 'token must never appear in setup argv');
    assert.ok(
      !setup[0].join(' ').includes('p=1'),
      'seed values must never appear in setup argv (error messages print it)',
    );
    assert.deepEqual(setup[0].slice(3), ['sh', 'shop/db', '0']);
    assert.ok(setup[0][2].includes('@/vgate-seed/'));
    assert.deepEqual(kind.files!(ctx), { 'seed-0.json': '{"password":"p=1"}' });
    assert.deepEqual(kind.mounts!({ ...ctx, envDir: '/env' }), { '/env/vault/seed-0.json': '/vgate-seed/0.json' });
    assert.throws(() => kind.mounts!(ctx), /envDir is required/);
    assert.deepEqual(kind.mounts!(ctxFor('vault')), {});
    assert.ok(
      kind.health.exec.join(' ').includes('sys/internal/ui/mounts/secret'),
      'health proves secret/ is mounted, not only unsealed',
    );
    assert.ok(kind.health.exec.join(' ').includes('"version": *"2"'));
    assert.deepEqual(kind.exports(ctx.external, ctx), {
      url: 'http://127.0.0.1:58200',
      host: '127.0.0.1',
      port: '58200',
      token: 'root-tok-1',
    });
  });

  it('openbao uses BAO_* env vars, bao status health, and same options/exports', () => {
    const kind = kindOf('openbao');
    assert.ok(kind);
    assert.match(kind.defaultImage, /^openbao\/openbao:2\.\d+\.\d+$/);
    assert.ok('exec' in kind.health);
    assert.ok(kind.health.exec.join(' ').includes('bao status'));

    const ctx = ctxFor('openbao', { secrets: { 'bank/api': { key: 'k-1' } } });
    const env = kind.environment!(ctx);
    assert.equal(env.BAO_DEV_ROOT_TOKEN_ID, 'vgate-dev-root-token');
    assert.equal(env.BAO_DEV_LISTEN_ADDRESS, '0.0.0.0:8200');
    assert.equal(env.BAO_ADDR, 'http://127.0.0.1:8200');
    assert.equal(kind.setup!(ctx).length, 1);
    assert.ok(kind.setup!(ctx)[0].join(' ').includes('bao kv put'));
    assert.ok(!kind.setup!(ctx)[0].join(' ').includes('k-1'), 'seed values stay out of the command line');
    assert.deepEqual(kind.files!(ctx), { 'seed-0.json': '{"key":"k-1"}' });
    assert.ok(kind.health.exec.join(' ').includes('bao read -format=json sys/internal/ui/mounts/secret'));
  });

  it('refuses unknown options, bad secret paths, empty secret maps, and bad test config', () => {
    const kind = kindOf('vault')!;
    assert.throws(() => kind.environment!(ctxFor('vault', { bogus: 1 })), /unknown option/);
    assert.throws(() => kind.setup!(ctxFor('vault', { secrets: { '../escape': { a: '1' } } })), /invalid segment/);
    assert.throws(() => kind.setup!(ctxFor('vault', { secrets: { 'shop/empty': {} } })), /at least one key/);
    assert.throws(
      () => kind.setup!(ctxFor('vault', { secrets: { 'shop/bad': { nested: { a: 1 } } } })),
      /string, number, or boolean/,
    );

    assert.deepEqual(parseCatalogDependency('vault', { url: 'http://127.0.0.1:8200/', token: 'tok' }, 'v'), {
      kind: 'vault',
      url: 'http://127.0.0.1:8200',
      token: 'tok',
    });
    assert.deepEqual(
      parseCatalogDependency('openbao', { url: 'http://127.0.0.1:8200', token: 'tok', mount: 'kv' }, 'b'),
      { kind: 'openbao', url: 'http://127.0.0.1:8200', token: 'tok', mount: 'kv' },
    );
    assert.throws(() => parseCatalogDependency('vault', { url: 'ftp://x', token: 'tok' }, 'v'), /http or https URL/);
    assert.throws(
      () => parseCatalogDependency('openbao', { url: 'http://127.0.0.1:8200', token: 'tok', extra: 1 }, 'b'),
      /unknown field/,
    );
  });
});

describe('Secrets helper against fake KV v2 HTTP server', () => {
  it('reads, expects, writes, soft-deletes, guards writes, and never leaks the token', async () => {
    const token = 'hvs.top-secret/token+42';
    const fake = await startFakeVault(token);
    const secrets = new Secrets({ url: fake.url, token });
    try {
      // inspect and toJSON never contain the token
      assert.ok(!inspect(secrets).includes(token));
      assert.ok(!JSON.stringify(secrets).includes(token));

      assert.equal(await secrets.read('shop/missing'), undefined);

      await secrets.write('shop/payments', { apiKey: 'pk_test_1', retries: 3 });
      assert.deepEqual(await secrets.read('shop/payments'), { apiKey: 'pk_test_1', retries: 3 });

      // Async write observed by expectSecret
      setTimeout(() => fake.store.set('secret/shop/rotated', { data: { version: 'v2' } }), 40);
      const rotated = await secrets.expectSecret('shop/rotated', { version: 'v2' }, { timeoutMs: 500, pollMs: 10 });
      assert.equal(rotated.version, 'v2');

      // expectNone passes when absent and fails when present
      await secrets.expectNone('shop/never', { waitMs: 60, pollMs: 10 });
      await assert.rejects(secrets.expectNone('shop/payments', { waitMs: 60, pollMs: 10 }), /Expected no secret/);

      // Soft-deleted secret reads as undefined
      await secrets.delete('shop/payments');
      assert.equal(await secrets.read('shop/payments'), undefined);

      // Anti-false-pass checks
      await assert.rejects(secrets.expectSecret('shop/rotated', {}), /empty match/);
      await assert.rejects(
        secrets.expectSecret('shop/rotated', { version: { nested: 1 } }),
        /must be a string, number, boolean, jsonNumber\(\.\.\.\) or null/,
      );
      await assert.rejects(secrets.read('../sys/raw'), /invalid segment/);
      await assert.rejects(secrets.write('shop/empty', {}), /non-empty object/);

      // Token is scrubbed even if the server echoes raw or URI-encoded token in an error body
      fake.failNextWith(`boom token=${token} encoded=${encodeURIComponent(token)}`);
      await assert.rejects(
        secrets.read('shop/payments'),
        (err: Error) =>
          !err.message.includes(token) &&
          !err.message.includes(encodeURIComponent(token)) &&
          err.message.includes('[REDACTED]'),
      );

      // Write guard in non-disposable environment
      const guarded = new Secrets(
        { url: fake.url, token },
        guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'secrets'),
      );
      assert.deepEqual(await guarded.read('shop/rotated'), { version: 'v2' });
      await assert.rejects(guarded.write('shop/new', { a: '1' }), WriteRefused);
      await assert.rejects(guarded.delete('shop/rotated'), WriteRefused);
    } finally {
      await fake.close();
    }
  });
});

describe('Secrets helper refuses to call a wrong mount "absent"', () => {
  it('fails expectNone and expectSecret on a mount that does not exist (the typo case)', async () => {
    const fake = await startFakeVault('tok-vgate-1');
    try {
      const typo = new Secrets({ url: fake.url, token: 'tok-vgate-1', mount: 'secrets' });
      await assert.rejects(typo.expectNone('shop/x', { waitMs: 50 }), /mount "secrets" could not be checked.*HTTP 404/);
      await assert.rejects(typo.expectSecret('shop/x', undefined, { timeoutMs: 50 }), /mount "secrets"/);
      await assert.rejects(typo.read('shop/x'), /mount "secrets"/);
      await assert.rejects(typo.write('shop/x', { a: '1' }), /mount "secrets"/);
    } finally {
      await fake.close();
    }
  });

  it('refuses a KV v1 mount, where GET /v1/<mount>/data/x is the v1 key "data/x" and answers {"errors":[]}', async () => {
    const fake = await startFakeVault('tok-vgate-1');
    try {
      fake.mounts.set('kv1', { type: 'kv', version: '1' });
      fake.mounts.set('cubby', { type: 'cubbyhole', version: '' });
      const v1 = new Secrets({ url: fake.url, token: 'tok-vgate-1', mount: 'kv1' });
      await assert.rejects(v1.expectNone('shop/x', { waitMs: 50 }), /must be a KV version 2 mount.*version "1"/);
      const other = new Secrets({ url: fake.url, token: 'tok-vgate-1', mount: 'cubby' });
      await assert.rejects(other.read('shop/x'), /must be a KV version 2 mount.*type "cubbyhole"/);
    } finally {
      await fake.close();
    }
  });

  it('checks the mount again after a failed check, and once after a good one', async () => {
    const fake = await startFakeVault('tok-vgate-1');
    try {
      const late = new Secrets({ url: fake.url, token: 'tok-vgate-1', mount: 'late' });
      await assert.rejects(late.read('shop/x'), /mount "late"/);
      fake.mounts.set('late', { type: 'kv', version: '2' });
      fake.store.set('late/shop/x', { data: { a: '1' } });
      assert.deepEqual(await late.read('shop/x'), { a: '1' });
    } finally {
      await fake.close();
    }
  });

  it('treats a 404 as absent only when its errors list is empty; any other 404 or a 200 without data.data throws', async () => {
    const fake = await startFakeVault('tok-vgate-1');
    try {
      const secrets = new Secrets({ url: fake.url, token: 'tok-vgate-1' });
      fake.rawAnswers.set('/v1/secret/data/shop/route', {
        status: 404,
        body: JSON.stringify({ errors: ['no handler for route "secret/data/shop/route". route entry not found.'] }),
      });
      await assert.rejects(secrets.read('shop/route'), /404 that is not a missing KV v2 secret/);
      await assert.rejects(secrets.expectNone('shop/route', { waitMs: 50 }), /404 that is not a missing KV v2 secret/);
      fake.rawAnswers.set('/v1/secret/data/shop/empty404', { status: 404, body: '' });
      await assert.rejects(secrets.read('shop/empty404'), /invalid JSON/);
      fake.rawAnswers.set('/v1/secret/data/shop/nodata', { status: 200, body: JSON.stringify({ data: {} }) });
      await assert.rejects(secrets.read('shop/nodata'), /no data\.data object/);
      fake.rawAnswers.set('/v1/secret/data/shop/v1shape', { status: 200, body: JSON.stringify({ amount: 1 }) });
      await assert.rejects(secrets.expectNone('shop/v1shape', { waitMs: 50 }), /no data\.data object/);
      // A soft-deleted latest version is a 404 that carries its metadata: absent.
      fake.rawAnswers.set('/v1/secret/data/shop/gone', {
        status: 404,
        body: JSON.stringify({ data: { data: null, metadata: { deletion_time: '2026-12-08T00:00:00Z' } } }),
      });
      assert.equal(await secrets.read('shop/gone'), undefined);
      assert.equal(await secrets.read('shop/missing'), undefined);
    } finally {
      await fake.close();
    }
  });
});

describe('Secrets match keeps the number type', () => {
  it('matches a decimal by its written text, so expectNone sees a secret that holds 10.5', async () => {
    const fake = await startFakeVault('tok-vgate-1');
    try {
      fake.store.set('secret/shop/price', {
        data: {},
        rawData: '{"amount":10.5,"id":12345678901234567890,"code":"12345678901234567890","n":7}',
      });
      const secrets = new Secrets({ url: fake.url, token: 'tok-vgate-1' });
      assert.deepEqual(await secrets.expectSecret('shop/price', { amount: jsonNumber('10.5') }, { timeoutMs: 200 }), {
        amount: jsonNumber('10.5'),
        id: jsonNumber('12345678901234567890'),
        code: '12345678901234567890',
        n: 7,
      });
      await assert.rejects(
        secrets.expectNone('shop/price', { amount: jsonNumber('10.5') }, { waitMs: 50 }),
        /Expected no secret at shop\/price matching keys \[amount\]/,
      );
      // 10.50 is not the text 10.5, and a string "10.5" is not a number
      await secrets.expectNone('shop/price', { amount: jsonNumber('10.50') }, { waitMs: 50 });
      await secrets.expectNone('shop/price', { amount: '10.5' }, { waitMs: 50 });
      // the type of a big integer survives: the string and the number are different values
      await secrets.expectNone('shop/price', { id: '12345678901234567890' }, { waitMs: 50 });
      await secrets.expectNone('shop/price', { code: jsonNumber('12345678901234567890') }, { waitMs: 50 });
      await secrets.expectSecret('shop/price', { id: jsonNumber('12345678901234567890') }, { timeoutMs: 200 });
      await secrets.expectSecret('shop/price', { code: '12345678901234567890' }, { timeoutMs: 200 });
      // a safe integer is a plain number; jsonNumber('7') also matches it
      await secrets.expectSecret('shop/price', { n: 7 }, { timeoutMs: 200 });
      await secrets.expectSecret('shop/price', { n: jsonNumber('7') }, { timeoutMs: 200 });
    } finally {
      await fake.close();
    }
  });

  it('refuses a JS number that is not a safe integer, naming the helper to use', async () => {
    const secrets = new Secrets({ url: 'http://127.0.0.1:1', token: 'tok-vgate-1' });
    await assert.rejects(
      secrets.expectNone('shop/price', { amount: 10.5 }),
      /match\.amount is the number 10\.5.*jsonNumber\("10\.5"\)/,
    );
    await assert.rejects(
      secrets.expectSecret('shop/price', { id: Number('12345678901234567890') }),
      /not a safe integer/,
    );
    await assert.rejects(secrets.expectSecret('shop/price', { id: Number.NaN }), /not a safe integer/);
    assert.throws(() => jsonNumber('ten'), /needs a JSON number/);
    assert.throws(() => jsonNumber('01.5'), /needs a JSON number/);
  });
});
