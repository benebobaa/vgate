/**
 * What the vault and openbao Docker-gated tests both check, since OpenBao keeps Vault's HTTP API: the kind starts in dev
 * mode with the token and seed secrets from its options, and the Secrets helper asserts what a service wrote.
 * Not imported by any code that ships: only by `vault-docker.test.ts` and `openbao-docker.test.ts`.
 */
import assert from 'node:assert/strict';
import type { DependencyKind } from '../env/catalog/types.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { docker, startKind } from './kv-docker-support.ts';
import { jsonNumber, Secrets } from './vault.ts';

const TOKEN = 'dev-root/tok+en 42';

export async function exerciseSecrets(
  kind: DependencyKind,
  container: string,
  versionCommand: string[],
): Promise<void> {
  const started = await startKind(kind, container, {
    token: TOKEN,
    secrets: { 'shop/payments': { apiKey: 'pk_test_abc', retries: 3 }, 'shop/flags': { beta: true } },
  });
  try {
    const exported = kind.exports(started.external, started.ctx);
    const version = docker('exec', container, ...versionCommand).stdout.trim();
    console.log(`${kind.kind}: ${version} healthy after ${started.healthyAfterMs} ms, memory ${started.memory}`);
    assert.equal(exported.token, TOKEN);
    const secrets = new Secrets({ url: exported.url, token: TOKEN });

    // The service's own HTTP client: a plain fetch with the token, writing and deleting as the service would.
    const api = (method: string, path: string, body?: string, token = TOKEN) =>
      fetch(`${exported.url}/v1/secret/${path}`, { method, headers: { 'X-Vault-Token': token }, body });

    // The seed was written once healthy, as KV v2 at secret/.
    assert.deepEqual(await secrets.read('shop/payments'), { apiKey: 'pk_test_abc', retries: 3 });
    assert.deepEqual(await secrets.read('shop/flags'), { beta: true });
    assert.equal(await secrets.read('shop/absent'), undefined);

    // Nothing yet at the path the service will write; expectSecret names what it waited for and prints no values.
    await secrets.expectNone('shop/rotated', { waitMs: 300 });
    await assert.rejects(
      secrets.expectSecret('shop/rotated', { version: 'v2' }, { timeoutMs: 300 }),
      /no secret at shop\/rotated matching keys \[version\]/,
    );
    await assert.rejects(
      secrets.expectSecret('shop/payments', { apiKey: 'wrong' }, { timeoutMs: 300 }),
      (error: Error) => {
        return /did not match keys \[apiKey\]/.test(error.message) && !error.message.includes('pk_test_abc');
      },
    );

    // The service writes after the helper started waiting; strings stay exact and a small integer stays a number (the server itself turns a big JSON number into a float, so such values belong in strings).
    const waiting = secrets.expectSecret('shop/rotated', { version: 'v2' }, { timeoutMs: 5_000 });
    const written = await api(
      'POST',
      'data/shop/rotated',
      '{"data":{"version":"v2","id":"12345678901234567890","fee":"125000.50","n":7}}',
    );
    assert.equal(written.status, 200);
    assert.deepEqual(await waiting, { version: 'v2', id: '12345678901234567890', fee: '125000.50', n: 7 });
    await assert.rejects(secrets.expectNone('shop/rotated', { waitMs: 200 }), /Expected no secret at shop\/rotated/);
    await secrets.expectNone('shop/rotated', { version: 'v3' }, { waitMs: 200 });
    await assert.rejects(secrets.expectSecret('shop/rotated', {}), /empty match/);
    await assert.rejects(secrets.read('../sys/seal-status'), /invalid segment/);

    // A deleted secret is gone for the helper (real KV v2 answers 404 with metadata for a soft-deleted latest version).
    assert.equal((await api('DELETE', 'data/shop/rotated')).status, 204);
    assert.equal(await secrets.read('shop/rotated'), undefined);
    await secrets.expectNone('shop/rotated', { waitMs: 200 });

    // The helper writes and deletes too; the service's client sees it.
    await secrets.write('shop/webhook', { signingKey: 'whsec_1' });
    const viaService = (await (await api('GET', 'data/shop/webhook')).json()) as { data: { data: object } };
    assert.deepEqual(viaService.data.data, { signingKey: 'whsec_1' });
    await secrets.delete('shop/webhook');
    assert.equal(await secrets.read('shop/webhook'), undefined);

    // A guarded environment reads and refuses writes unless allowWrites lists them.
    const guarded = new Secrets(
      { url: exported.url, token: TOKEN },
      guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'vault'),
    );
    assert.deepEqual(await guarded.read('shop/flags'), { beta: true });
    await assert.rejects(guarded.write('shop/new', { a: 'b' }), WriteRefused);
    await assert.rejects(guarded.delete('shop/flags'), WriteRefused);
    assert.deepEqual(await secrets.read('shop/flags'), { beta: true }, 'the refused delete did not happen');

    // Where the product can enforce it, the server does: a read-only policy token reads, and a write comes back 403,
    // with neither token in the error.
    const policy = await fetch(`${exported.url}/v1/sys/policies/acl/readonly`, {
      method: 'PUT',
      headers: { 'X-Vault-Token': TOKEN },
      body: JSON.stringify({ policy: 'path "secret/data/*" { capabilities = ["read"] }' }),
    });
    assert.equal(policy.status, 204);
    const created = await fetch(`${exported.url}/v1/auth/token/create`, {
      method: 'POST',
      headers: { 'X-Vault-Token': TOKEN },
      body: JSON.stringify({ policies: ['readonly'], no_default_policy: true }),
    });
    const readOnlyToken = ((await created.json()) as { auth: { client_token: string } }).auth.client_token;
    const reader = new Secrets({ url: exported.url, token: readOnlyToken });
    assert.deepEqual(await reader.read('shop/flags'), { beta: true });
    await assert.rejects(reader.write('shop/new', { a: 'b' }), (error: Error) => {
      return /HTTP 403/.test(error.message) && !error.message.includes(readOnlyToken) && !error.message.includes(TOKEN);
    });
    assert.equal(await secrets.read('shop/new'), undefined);

    // A wrong token fails without echoing it.
    const wrong = new Secrets({ url: exported.url, token: 'not-the-token-777' });
    await assert.rejects(
      wrong.read('shop/flags'),
      (error: Error) => /HTTP 403/.test(error.message) && !error.message.includes('not-the-token-777'),
    );

    // A mount that is not there, or is KV v1, is an error: a 404 from it must never read as "no such secret".
    const typo = new Secrets({ url: exported.url, token: TOKEN, mount: 'secrets' });
    await assert.rejects(
      typo.expectNone('shop/payments', { waitMs: 200 }),
      /mount "secrets" could not be checked: HTTP (403|404)/,
    );
    const enabled = await fetch(`${exported.url}/v1/sys/mounts/kv1`, {
      method: 'POST',
      headers: { 'X-Vault-Token': TOKEN },
      body: JSON.stringify({ type: 'kv', options: { version: '1' } }),
    });
    assert.equal(enabled.status, 204);
    const v1 = new Secrets({ url: exported.url, token: TOKEN, mount: 'kv1' });
    await assert.rejects(v1.expectNone('shop/payments', { waitMs: 200 }), /must be a KV version 2 mount.*version "1"/);
    // The real server answers a missing KV v2 secret with an empty errors list, and the helper takes only that as absent.
    const missing = await fetch(`${exported.url}/v1/secret/data/shop/absent`, { headers: { 'X-Vault-Token': TOKEN } });
    assert.equal(missing.status, 404);
    assert.deepEqual(((await missing.json()) as { errors: unknown[] }).errors, []);
    // Numbers keep their type: this server stores a decimal as written text only when it is a string, a JSON number
    // comes back as a number (small) or a JsonNumber (decimal), and the two never match each other.
    assert.equal((await api('POST', 'data/shop/price', '{"data":{"amount":10.5,"code":"10.5"}}')).status, 200);
    await secrets.expectSecret('shop/price', { amount: jsonNumber('10.5'), code: '10.5' });
    await secrets.expectNone('shop/price', { amount: '10.5' }, { waitMs: 200 });
    await secrets.expectNone('shop/price', { code: jsonNumber('10.5') }, { waitMs: 200 });
  } finally {
    started.stop();
  }
}
