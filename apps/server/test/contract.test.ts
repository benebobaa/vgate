/** Every operation in openapi.yaml is routed, and routed responses use only the statuses the contract lists. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { createApp } from '../src/app.ts';
import { Client, world, type World } from './helpers.ts';

const spec = Bun.YAML.parse(readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8')) as {
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
};
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

describe('contract', () => {
  let w: World;
  before(async () => {
    w = await world();
  });
  after(() => w.server.stop());

  const fill = (path: string) =>
    path
      .replace('{slug}', 'shop')
      .replace('{sha256}', 'a'.repeat(64))
      .replace(/\{[a-zA-Z]+Id\}/g, () => randomUUID());

  test('every routed operation is documented, and every documented one is routed', () => {
    const toSpec = (path: string) => path.replace(/^\/api\/v1/, '').replace(/:([A-Za-z0-9]+)/g, '{$1}');
    const routed = new Set(
      createApp(w.server.deps)
        .routes.filter((r) => r.path.startsWith('/api/v1/') && r.method !== 'ALL' && !r.path.includes('*'))
        .map((r) => `${r.method} ${toSpec(r.path)}`),
    );
    const documented = new Set(
      Object.entries(spec.paths).flatMap(([path, item]) =>
        METHODS.filter((m) => m in item).map((m) => `${m.toUpperCase()} ${path}`),
      ),
    );
    assert.ok(routed.size >= 40, `only ${routed.size} routes found`);
    assert.deepEqual([...routed].filter((op) => !documented.has(op)).sort(), [], 'routed but not in openapi.yaml');
    assert.deepEqual([...documented].filter((op) => !routed.has(op)).sort(), [], 'in openapi.yaml but not routed');
  });

  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of METHODS.filter((m) => m in item)) {
      test(`${method.toUpperCase()} ${path} is implemented`, async () => {
        const listed = Object.keys(item[method].responses);
        for (const client of [w.admin, new Client(w.server.url)]) {
          const reply = await client.request(method.toUpperCase(), fill(path), {
            json: ['post', 'put', 'patch'].includes(method) ? {} : undefined,
          });
          assert.notEqual(reply.body?.message, 'No such endpoint.', `${method} ${path} is not routed`);
          const status = String(reply.status);
          // 401 (no session) and 403 (CSRF) apply to every session operation, per the contract's description.
          const general = ['401', '403'].includes(status) && !(item[method] as { security?: unknown[] }).security;
          assert.ok(
            listed.includes(status) || general,
            `${method.toUpperCase()} ${path} answered ${status}, which the contract does not list (${listed.join(', ')}): ${reply.text.slice(0, 200)}`,
          );
        }
      });
    }
  }
});
