/**
 * SearchIndex (Elasticsearch / OpenSearch) against a fake cluster on 127.0.0.1: the near-real-time search a real one has
 * (a document becomes searchable only after a refresh the cluster does by itself), so the polling is what is under test.
 * The real images are in elasticsearch-docker.test.ts and opensearch-docker.test.ts.
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { WriteRefused } from '../http/write-guard.ts';
import { SearchIndex } from './search.ts';

interface Doc {
  source: Record<string, unknown>;
  searchable: boolean;
}

const requests: Array<{ method: string; path: string; auth?: string }> = [];
const indices = new Map<string, Map<string, Doc>>();
/** The cluster's own refresh: documents become searchable this long after they were indexed. */
let refreshDelayMs = 0;
/** What the cluster reports as `index.refresh_interval` (its own, or the default when none was set). */
let refreshInterval = '100ms';
let server: Server;
let url = '';

const readBody = async (req: IncomingMessage): Promise<string> => {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  return text;
};

before(async () => {
  server = createServer((req, res) => {
    void (async () => {
      const target = new URL(req.url ?? '/', 'http://x');
      const method = req.method ?? 'GET';
      const raw = await readBody(req);
      requests.push({ method, path: target.pathname + target.search, auth: req.headers.authorization });
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const [, indexName, kind, id] = target.pathname.split('/').map(decodeURIComponent);
      const notFound = () =>
        reply(404, {
          error: { type: 'index_not_found_exception', reason: `no such index [${indexName}]` },
          status: 404,
        });
      const index = indices.get(indexName);
      if (kind === '_settings' && method === 'GET') {
        if (!index) return notFound();
        return reply(200, { [indexName]: { defaults: { 'index.refresh_interval': refreshInterval } } });
      }
      if (kind === '_doc' && method === 'PUT') {
        const docs = indices.get(indexName) ?? new Map<string, Doc>();
        indices.set(indexName, docs);
        // No refresh delay means searchable at once: a 0 ms timer can lose the race with the next request.
        const doc: Doc = { source: JSON.parse(raw) as Record<string, unknown>, searchable: refreshDelayMs === 0 };
        docs.set(id, doc);
        if (refreshDelayMs > 0) setTimeout(() => (doc.searchable = true), refreshDelayMs);
        return reply(201, { _id: id, result: 'created' });
      }
      if (!index) return notFound();
      if (kind === '_doc' && method === 'GET') {
        const doc = index.get(id);
        return doc
          ? reply(200, { _index: indexName, _id: id, _version: 1, found: true, _source: doc.source })
          : reply(404, { _index: indexName, _id: id, found: false });
      }
      if (kind === '_doc' && method === 'DELETE')
        return index.delete(id) ? reply(200, { result: 'deleted' }) : reply(404, {});
      if (kind === '_search' || kind === '_count') {
        // Query DSL subset: { term: { field: value } }; a missing `query` or match_all matches everything.
        const query = raw ? (JSON.parse(raw) as { query?: Record<string, unknown> }).query : undefined;
        const hits = [...index.entries()].filter(([, doc]) => {
          if (!doc.searchable) return false;
          const bool = query?.bool as { filter?: Array<{ term?: Record<string, unknown> }> } | undefined;
          const term = (query?.term ?? bool?.filter?.[0]?.term ?? undefined) as Record<string, unknown> | undefined;
          if (!term) return true;
          const [field, value] = Object.entries(term)[0];
          return doc.source[field] === value;
        });
        return kind === '_count'
          ? reply(200, { count: hits.length })
          : reply(200, {
              hits: {
                hits: hits.map(([hitId, doc]) => ({ _id: hitId, _index: indexName, _score: 1, _source: doc.source })),
              },
            });
      }
      return reply(400, { error: 'unsupported' });
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());
beforeEach(() => {
  requests.length = 0;
  indices.clear();
  refreshDelayMs = 0;
  refreshInterval = '100ms';
});

const refuseAll = (operation: string): never => {
  throw new WriteRefused('staging', `search:${operation}`);
};

describe('SearchIndex reads', () => {
  it('expectDocument polls until the cluster has refreshed by itself, and never forces a refresh', async () => {
    const search = new SearchIndex({ url });
    refreshDelayMs = 3000; // wide enough that a loaded machine still counts before the refresh
    await search.index('orders', 'o-1', { orderId: 'o-1', status: 'PAID' });
    assert.equal((await search.get('orders', 'o-1'))?.source.status, 'PAID', 'get by id is real time');
    assert.equal(await search.count('orders'), 0, 'a count is not: it sees only what the cluster has refreshed');
    const doc = await search.expectDocument('orders', { term: { orderId: 'o-1' } });
    assert.equal(doc.id, 'o-1');
    assert.equal(doc.source.status, 'PAID');
    assert.ok(requests.filter((r) => r.path.includes('_search')).length > 1, 'it looked more than once');
    assert.equal(
      requests.some((r) => /refresh/i.test(r.path)),
      false,
      'no _refresh call and no ?refresh parameter',
    );
  });

  it('expectDocument by id, and a timeout that names the query', async () => {
    const search = new SearchIndex({ url });
    await search.index('orders', 'o-2', { orderId: 'o-2' });
    assert.equal((await search.expectDocument('orders', 'o-2')).id, 'o-2');
    await assert.rejects(
      search.expectDocument('orders', { term: { orderId: 'nope' } }, { timeoutMs: 400, pollMs: 50 }),
      /No document in search index "orders" matching \{"term":\{"orderId":"nope"\}\} after 400 ms$/,
    );
    await assert.rejects(
      search.expectDocument('later', 'x', { timeoutMs: 300, pollMs: 50 }),
      /after 300 ms \(the index does not exist\)/,
    );
  });

  it('expectDocument waits for an index the service creates after the call', async () => {
    const search = new SearchIndex({ url });
    setTimeout(() => void new SearchIndex({ url }).index('lazy', 'a', { k: 1 }), 300);
    assert.equal((await search.expectDocument('lazy', { term: { k: 1 } }, { timeoutMs: 3000, pollMs: 50 })).id, 'a');
  });

  it('expectNone holds while nothing matches, and fails when a match becomes searchable within the wait', async () => {
    const search = new SearchIndex({ url });
    await search.index('orders', 'o-1', { orderId: 'o-1' });
    await search.expectNone('orders', { term: { orderId: 'o-9' } }, { waitMs: 300, pollMs: 50 });
    refreshDelayMs = 200;
    await search.index('orders', 'o-9', { orderId: 'o-9' });
    await assert.rejects(
      search.expectNone('orders', { term: { orderId: 'o-9' } }, { waitMs: 1500, pollMs: 50 }),
      /Expected no document in search index "orders" matching \{"term":\{"orderId":"o-9"\}\}, found id "o-9"/,
    );
    await assert.rejects(search.expectNone('orders', 'o-9', { waitMs: 100 }), /matching id "o-9", found id "o-9"/);
  });

  it('expectNone on an index that does not exist fails unless told it may be missing: a misspelt name must not pass', async () => {
    const search = new SearchIndex({ url });
    await assert.rejects(
      search.expectNone('ordres', { term: { orderId: 'x' } }, { waitMs: 100 }),
      /index "ordres" does not exist, so "no document" proves nothing/,
    );
    await assert.rejects(search.expectNone('ordres', 'x', { waitMs: 100 }), /does not exist/);
    await search.expectNone('ordres', { term: { orderId: 'x' } }, { waitMs: 100, indexMayBeMissing: true });
  });

  it('refuses a filter that matches every document, in every spelling it knows', async () => {
    const search = new SearchIndex({ url });
    await search.index('orders', 'o-1', { orderId: 'o-1' });
    const everything: Array<Record<string, unknown>> = [
      {},
      { match_all: {} },
      { bool: {} },
      { bool: { must: [], filter: [] } },
      { query_string: { query: '*' } },
    ];
    for (const query of everything) {
      await assert.rejects(search.expectDocument('orders', query), /matches every document/, JSON.stringify(query));
      await assert.rejects(search.expectNone('orders', query), /matches every document/, JSON.stringify(query));
    }
    await assert.rejects(search.expectDocument('orders', ''), /non-empty/);
    // A bool with a clause is specific: it is let through (the fake ignores `bool` and answers with the one document).
    assert.equal(
      (await search.expectDocument('orders', { bool: { filter: [{ term: { orderId: 'o-1' } }] } })).id,
      'o-1',
    );
  });

  it('refuses match-all however it is wrapped: bool must/filter/should, constant_score, dis_max, *:*, exists _id', async () => {
    const search = new SearchIndex({ url });
    await search.index('orders', 'o-1', { orderId: 'o-1' });
    const all = { match_all: {} };
    const everything: Array<Record<string, unknown>> = [
      { bool: { must: [all] } },
      { bool: { must: all } },
      { bool: { filter: { match_all: {} } } },
      { bool: { should: [all] } },
      { bool: { must: [{ bool: { filter: [all] } }] } },
      { bool: { must_not: [{ term: { orderId: 'nothing' } }] } },
      { constant_score: { filter: all } },
      { dis_max: { queries: [{ term: { orderId: 'x' } }, all] } },
      { function_score: { query: all } },
      { function_score: {} },
      { boosting: { positive: all, negative: { term: { orderId: 'x' } } } },
      { query_string: { query: '*:*' } },
      { query_string: { query: ' * ' } },
      { simple_query_string: { query: '*' } },
      { exists: { field: '_id' } },
      { match_all: {}, boost: 1.2 },
    ];
    for (const query of everything) {
      await assert.rejects(search.expectDocument('orders', query), /matches every document/, JSON.stringify(query));
      await assert.rejects(search.expectNone('orders', query), /matches every document/, JSON.stringify(query));
    }
    const specific: Array<Record<string, unknown>> = [
      { term: { orderId: 'o-1' } },
      { bool: { must: [all], filter: [{ term: { orderId: 'o-1' } }] } },
      { bool: { should: [all, { term: { orderId: 'o-1' } }], filter: [{ term: { orderId: 'o-1' } }] } },
      { constant_score: { filter: { term: { orderId: 'o-1' } } } },
      { dis_max: { queries: [{ term: { orderId: 'o-1' } }] } },
      { query_string: { query: 'orderId:o-1' } },
      { exists: { field: 'orderId' } },
    ];
    for (const query of specific) {
      assert.equal((await search.expectDocument('orders', query)).id, 'o-1', JSON.stringify(query));
    }
  });

  it('backstop: a query the helper cannot read but that selects every document is refused by a read-only _count', async () => {
    const search = new SearchIndex({ url });
    indices.set(
      'orders',
      new Map(['a', 'b', 'c'].map((id) => [id, { source: { orderId: id }, searchable: true }] as const)),
    );
    // The fake answers an unknown query kind (here a regexp) with every document, as a real cluster would for `.*`.
    const sneaky = { regexp: { orderId: '.*' } };
    await assert.rejects(
      search.expectDocument('orders', sneaky),
      /the query matches every document in "orders" \(3 of 3\)/,
    );
    await assert.rejects(
      search.expectNone('orders', sneaky),
      /the query matches every document in "orders" \(3 of 3\)/,
    );
    assert.equal(
      (await search.expectDocument('orders', { term: { orderId: 'b' } })).id,
      'b',
      'a selective query passes',
    );
    requests.length = 0;
    await assert.rejects(search.expectDocument('orders', sneaky), /matches every document/);
    for (const request of requests)
      assert.ok(
        request.method === 'GET' || /\/(_count|_search)$/.test(request.path),
        `${request.method} ${request.path}`,
      );
    // One document in the index: a query matching it is not "every document" the test could confuse.
    indices.set('solo', new Map([['a', { source: { orderId: 'a' }, searchable: true }]]));
    assert.equal((await search.expectDocument('solo', sneaky)).id, 'a');
  });

  it('expectNone with a query reads the refresh interval and refuses when it is longer than waitMs or off (-1)', async () => {
    const search = new SearchIndex({ url });
    await search.index('orders', 'o-1', { orderId: 'o-1' });
    refreshInterval = '5s';
    await assert.rejects(
      search.expectNone('orders', { term: { orderId: 'x' } }, { waitMs: 1000, pollMs: 50 }),
      /refreshes every 5000 ms, which is longer than waitMs \(1000 ms\).*waitMs of at least 5500/,
    );
    refreshInterval = '-1';
    await assert.rejects(
      search.expectNone('orders', { term: { orderId: 'x' } }, { waitMs: 100_000 }),
      /refreshes never \(refresh_interval -1\)/,
    );
    refreshInterval = 'whenever';
    await assert.rejects(search.expectNone('orders', { term: { orderId: 'x' } }), /cannot read the refresh interval/);
    refreshInterval = '300ms';
    await search.expectNone('orders', { term: { orderId: 'x' } }, { waitMs: 400, pollMs: 50 });
    // A lookup by id is real time: no interval is read, and so none can refuse it.
    refreshInterval = '-1';
    requests.length = 0;
    await search.expectNone('orders', 'nope', { waitMs: 100 });
    assert.equal(
      requests.some((r) => r.path.includes('_settings')),
      false,
    );
  });

  it('refuses an index name that addresses several indices (*, a comma list, _all), before any request', async () => {
    const search = new SearchIndex({ url });
    indices.set('orders', new Map([['a', { source: { orderId: 'a' }, searchable: true }]]));
    for (const name of ['orders*', '*', 'orders,payments', 'orders%2Cpayments', '_all', '']) {
      const bad = name === 'orders%2Cpayments' ? 'orders,payments' : name;
      const calls: Array<() => Promise<unknown>> = [
        () => search.search(bad, { term: { a: 1 } }),
        () => search.count(bad),
        () => search.get(bad, 'a'),
        () => search.expectDocument(bad, 'a'),
        () => search.expectNone(bad, 'a'),
        () => search.index(bad, 'a', {}),
        () => search.delete(bad, 'a'),
        () => search.createIndex(bad),
      ];
      for (const call of calls) await assert.rejects(call(), /index name/, bad);
    }
    assert.deepEqual(requests, [], 'nothing was sent');
  });

  it('search returns plain hits and count takes a query; a failed call names the HTTP status, not the credentials', async () => {
    const search = new SearchIndex({ url: url.replace('http://', 'http://app:s3cr3t@') });
    await search.index('orders', 'a', { orderId: 'a' });
    await search.index('orders', 'b', { orderId: 'b' });
    const hits = await search.search('orders', { term: { orderId: 'b' } });
    assert.deepEqual(hits, [{ id: 'b', index: 'orders', score: 1, source: { orderId: 'b' } }]);
    assert.equal(await search.count('orders', { term: { orderId: 'a' } }), 1);
    await assert.rejects(search.search('missing', { term: { a: 1 } }), (error: Error) => {
      assert.match(error.message, /Search missing\/_search: HTTP 404/);
      assert.doesNotMatch(error.message, /s3cr3t/);
      return true;
    });
    assert.equal(
      requests[0].auth,
      `Basic ${Buffer.from('app:s3cr3t').toString('base64')}`,
      'credentials from the URL are sent as a header, not left in the request URL',
    );
    assert.doesNotMatch(requests[0].path, /s3cr3t/);
  });

  it('every read is a GET or a POST to _search or _count, so a shared cluster is only read from', async () => {
    const search = new SearchIndex({ url }, refuseAll);
    indices.set('orders', new Map([['a', { source: { orderId: 'a' }, searchable: true }]]));
    await search.get('orders', 'a');
    await search.count('orders');
    await search.count('orders', { term: { orderId: 'a' } });
    await search.search('orders', { term: { orderId: 'a' } });
    await search.expectDocument('orders', 'a');
    await search.expectDocument('orders', { term: { orderId: 'a' } });
    await search.expectNone('orders', { term: { orderId: 'z' } }, { waitMs: 100 });
    for (const request of requests) {
      const ok = request.method === 'GET' || (request.method === 'POST' && /\/(_search|_count)$/.test(request.path));
      assert.ok(ok, `${request.method} ${request.path} is not a read`);
    }
  });
});

describe('SearchIndex writes', () => {
  it('index, delete and createIndex are refused by the write guard as <dependency>:<operation>, before any request', async () => {
    const search = new SearchIndex({ url }, refuseAll);
    await assert.rejects(search.index('orders', 'a', { x: 1 }), /search:index/);
    await assert.rejects(search.delete('orders', 'a'), /search:delete/);
    await assert.rejects(search.createIndex('orders'), /search:create-index/);
    assert.deepEqual(requests, []);
  });

  it('delete says whether the document existed', async () => {
    const search = new SearchIndex({ url });
    await search.index('orders', 'a', { x: 1 });
    assert.equal(await search.delete('orders', 'a'), true);
    assert.equal(await search.delete('orders', 'a'), false);
  });

  it('ids and index names are encoded into the path', async () => {
    const search = new SearchIndex({ url });
    await search.index('orders', 'a/b c', { x: 1 });
    assert.equal(requests[0].path, '/orders/_doc/a%2Fb%20c');
  });

  it('refuses a URL that is not http(s)', () => {
    assert.throws(() => new SearchIndex({ url: 'ftp://x' }), /must be http or https/);
    assert.throws(() => new SearchIndex({ url: 'nonsense' }), /not a valid URL/);
  });
});
