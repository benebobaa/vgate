/**
 * The Docker-gated cases both search kinds (elasticsearch, opensearch) must pass with SearchIndex, so the two
 * *-docker.test.ts files are one line each. A plain fetch client acts as the service that indexes documents.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { DependencyKind } from '../env/catalog/types.ts';
import { WriteRefused } from '../http/write-guard.ts';
import { RUN_DOCKER, startKind, type RunningKind } from './kind-container.ts';
import { SearchIndex } from './search.ts';

export function searchDockerCases(kind: DependencyKind, container: string): void {
  describe(`${kind.kind} on the real image`, { skip: !RUN_DOCKER }, () => {
    let run: RunningKind;
    let url = '';

    before(async () => {
      run = await startKind(kind, container, {
        indices: ['orders', { name: 'products', mappings: { properties: { sku: { type: 'keyword' } } } }],
      });
      url = run.exports.url;
      console.log(
        `${kind.kind}: healthy in ${run.healthySeconds.toFixed(1)} s, setup ${run.setupSeconds.toFixed(1)} s`,
      );
    });
    after(() => run?.stop());

    /** The service's side: plain HTTP, no helper. */
    const service = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${url}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const refuse = (operation: string): never => {
      throw new WriteRefused('staging', `search:${operation}`);
    };

    it('creates the declared indices with their mappings', async () => {
      const mapping = await service('GET', '/products/_mapping');
      assert.deepEqual(
        (mapping.body.products as { mappings: { properties: { sku: unknown } } }).mappings.properties.sku,
        { type: 'keyword' },
      );
      assert.equal((await service('GET', '/orders')).status, 200);
      assert.equal(run.exports.url, `http://127.0.0.1:${run.external.ports.main}`);
    });

    it('expectDocument finds what the service indexed, expectNone holds, and nothing is refreshed on its behalf', async () => {
      const search = new SearchIndex({ url });
      // Scheduled refreshes off, so only an explicit refresh could make a document searchable: a helper that forced
      // one would pass the "not found" step below.
      assert.equal((await service('PUT', '/orders/_settings', { index: { refresh_interval: '-1' } })).status, 200);
      assert.equal((await service('PUT', '/orders/_doc/o-1', { orderId: 'o-1', status: 'PAID' })).status, 201);
      assert.equal((await search.get('orders', 'o-1'))?.source.status, 'PAID', 'get by id is real time');
      await assert.rejects(
        search.expectDocument('orders', { term: { 'orderId.keyword': 'o-1' } }, { timeoutMs: 1500 }),
        /No document in search index "orders" matching .* after 1500 ms/,
      );
      // With refreshing off a query can never see a new document, so "no document" would prove nothing: refused.
      await assert.rejects(
        search.expectNone('orders', { term: { 'orderId.keyword': 'o-1' } }, { waitMs: 500 }),
        /refreshes never \(refresh_interval -1\)/,
      );
      // Refresh as the cluster would on its own; the polling helper then sees it.
      assert.equal((await service('POST', '/orders/_refresh')).status, 200);
      const found = await search.expectDocument('orders', { term: { 'orderId.keyword': 'o-1' } }, { timeoutMs: 5000 });
      assert.deepEqual(found.source, { orderId: 'o-1', status: 'PAID' });
      assert.equal(await search.count('orders'), 1);
      // The default: the cluster refreshes by itself every second, and a document indexed later is polled for.
      assert.equal((await service('PUT', '/orders/_settings', { index: { refresh_interval: '1s' } })).status, 200);
      await assert.rejects(
        search.expectNone('orders', { term: { 'orderId.keyword': 'o-1' } }, { waitMs: 1500 }),
        /Expected no document in search index "orders".*found id "o-1"/,
      );
      // An interval longer than the wait is refused, not waited out.
      assert.equal((await service('PUT', '/orders/_settings', { index: { refresh_interval: '30s' } })).status, 200);
      await assert.rejects(
        search.expectNone('orders', { term: { 'orderId.keyword': 'o-9' } }, { waitMs: 1500 }),
        /refreshes every 30000 ms, which is longer than waitMs \(1500 ms\)/,
      );
      assert.equal((await service('PUT', '/orders/_settings', { index: { refresh_interval: '1s' } })).status, 200);
      setTimeout(() => void service('PUT', '/orders/_doc/o-2', { orderId: 'o-2', status: 'NEW' }), 300);
      assert.equal((await search.expectDocument('orders', { term: { 'orderId.keyword': 'o-2' } })).id, 'o-2');
      assert.equal((await search.search('orders', { term: { 'orderId.keyword': 'o-2' } })).length, 1);
    });

    it('a keyword mapping is matched exactly, and a filter that matches everything or an index that does not exist is refused', async () => {
      const search = new SearchIndex({ url });
      await service('PUT', '/products/_doc/p-1', { sku: 'SKU-001', name: 'Tea' });
      await service('PUT', '/products/_doc/p-2', { sku: 'SKU-002', name: 'Coffee' });
      assert.equal((await search.expectDocument('products', { term: { sku: 'SKU-002' } })).id, 'p-2');
      await search.expectNone('products', { term: { sku: 'sku-002' } }, { waitMs: 1200 });
      await assert.rejects(search.expectDocument('products', { match_all: {} }), /matches every document/);
      await assert.rejects(search.expectNone('products', { bool: {} }), /matches every document/);
      // Not readable as match-all, but the read-only _count backstop sees every product match.
      await assert.rejects(
        search.expectDocument('products', { regexp: { sku: '.*' } }),
        /the query matches every document in "products" \(2 of 2\)/,
      );
      await assert.rejects(search.expectDocument('product*', 'p-1'), /would address more than one index/);
      await assert.rejects(
        search.expectNone('prodcts', { term: { sku: 'SKU-001' } }, { waitMs: 300 }),
        /index "prodcts" does not exist/,
      );
      await search.expectNone('prodcts', { term: { sku: 'SKU-001' } }, { waitMs: 300, indexMayBeMissing: true });
    });

    it('reads need no write permission, and index, delete and createIndex are refused by the guard before anything is written', async () => {
      const readOnly = new SearchIndex({ url }, refuse);
      assert.equal((await readOnly.get('products', 'p-1'))?.source.name, 'Tea');
      assert.equal((await readOnly.search('products', { term: { sku: 'SKU-001' } })).length, 1);
      assert.equal(await readOnly.count('products'), 2);
      await readOnly.expectDocument('products', 'p-1');
      await assert.rejects(readOnly.index('products', 'p-9', { sku: 'SKU-009' }), /search:index/);
      await assert.rejects(readOnly.delete('products', 'p-1'), /search:delete/);
      await assert.rejects(readOnly.createIndex('invoices'), /search:create-index/);
      assert.equal((await service('GET', '/products/_doc/p-9')).status, 404);
      assert.equal((await service('GET', '/products/_doc/p-1')).status, 200);
      assert.equal((await service('GET', '/invoices')).status, 404);
    });

    it('index, delete and createIndex work when permitted', async () => {
      const search = new SearchIndex({ url });
      await search.createIndex('invoices', { mappings: { properties: { number: { type: 'keyword' } } } });
      await search.createIndex('invoices');
      assert.deepEqual(await search.index('invoices', 'i-1', { number: 'INV-1' }), { id: 'i-1', result: 'created' });
      assert.equal((await search.index('invoices', 'i-1', { number: 'INV-1b' })).result, 'updated');
      assert.equal(await search.delete('invoices', 'i-1'), true);
      assert.equal(await search.delete('invoices', 'i-1'), false);
      await search.expectNone('invoices', 'i-1', { waitMs: 300 });
    });
  });
}
