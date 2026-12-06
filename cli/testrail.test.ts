import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { UsageError } from './output.ts';
import { fetchTestRailCases, mapTestRailPriority, TestRailNotReadyError, validateTestRailUrl } from './testrail.ts';

describe('TestRail API v2 client', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];
  after(async () => {
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  async function startFakeServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  it('requires https unless loopback and refuses embedded credentials', () => {
    assert.doesNotThrow(() => validateTestRailUrl('https://team.testrail.example'));
    assert.doesNotThrow(() => validateTestRailUrl('http://127.0.0.1:8080'));
    assert.doesNotThrow(() => validateTestRailUrl('http://localhost:8080'));
    assert.throws(() => validateTestRailUrl('http://team.testrail.example'), UsageError);
    assert.throws(() => validateTestRailUrl('https://alice:secret@team.testrail.example'), UsageError);
    assert.throws(() => validateTestRailUrl('ftp://team.testrail.example'), UsageError);
  });

  it('maps priority_id 1..4 to low/medium/high/high', () => {
    assert.equal(mapTestRailPriority(1), 'low');
    assert.equal(mapTestRailPriority(2), 'medium');
    assert.equal(mapTestRailPriority(3), 'high');
    assert.equal(mapTestRailPriority(4), 'high');
    assert.equal(mapTestRailPriority(99), null);
    assert.equal(mapTestRailPriority(null), null);
  });

  it('fetches 2 pages of cases + sections, verifies Basic auth, maps steps_separated and refs', async () => {
    const user = 'qa-bot@shop.example';
    const apiKey = 'tr-secret-key-987654321';
    const expectedAuth = `Basic ${Buffer.from(`${user}:${apiKey}`).toString('base64')}`;
    const seenUrls: string[] = [];
    const seenAuths: Array<string | undefined> = [];

    const baseUrl = await startFakeServer((req, res) => {
      const url = req.url ?? '';
      seenUrls.push(url);
      seenAuths.push(req.headers.authorization);
      res.setHeader('content-type', 'application/json');

      if (url.includes('/api/v2/get_sections/7')) {
        res.end(
          JSON.stringify({
            offset: 0,
            limit: 250,
            size: 2,
            _links: { next: null, prev: null },
            sections: [
              { id: 10, name: 'Checkout' },
              { id: 20, name: 'Refunds' },
            ],
          }),
        );
        return;
      }

      if (url.includes('/api/v2/get_cases/7') && !url.includes('offset=1')) {
        res.end(
          JSON.stringify({
            offset: 0,
            limit: 1,
            size: 1,
            _links: { next: '/api/v2/get_cases/7&suite_id=3&limit=1&offset=1', prev: null },
            cases: [
              {
                id: 1041,
                title: 'Pay with saved card',
                section_id: 10,
                priority_id: 4,
                refs: 'SHOP-412',
                custom_preconds: 'customer has 2 items in cart',
                custom_steps_separated: [
                  { content: 'open checkout', expected: 'checkout page loads' },
                  { content: 'click pay', expected: 'order status is paid' },
                ],
              },
            ],
          }),
        );
        return;
      }

      if (url.includes('/api/v2/get_cases/7') && url.includes('offset=1')) {
        res.end(
          JSON.stringify({
            offset: 1,
            limit: 1,
            size: 1,
            _links: { next: null, prev: '/api/v2/get_cases/7&suite_id=3&limit=1&offset=0' },
            cases: [
              {
                id: 1042,
                title: 'Full refund',
                section_id: 20,
                priority_id: 1,
                refs: 'SHOP-500',
                custom_preconds: 'a paid order',
                custom_steps: 'request full refund',
                custom_expected: 'order is refunded',
              },
            ],
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });

    const rows = await fetchTestRailCases({
      url: baseUrl,
      project: '7',
      suite: '3',
      env: { TESTRAIL_USER: user, TESTRAIL_API_KEY: apiKey },
    });

    assert.equal(seenUrls.length, 3);
    assert.ok(seenAuths.every((a) => a === expectedAuth));
    assert.equal(rows.length, 2);

    assert.deepEqual(rows[0], {
      ref: 'C1041',
      story: 'Checkout',
      title: 'Pay with saved card',
      given: 'customer has 2 items in cart',
      when: 'open checkout\nclick pay',
      then: 'checkout page loads\norder status is paid',
      ticket: 'SHOP-412',
      priority: 'high',
      locator: 'C1041',
    });
    assert.deepEqual(rows[1], {
      ref: 'C1042',
      story: 'Refunds',
      title: 'Full refund',
      given: 'a paid order',
      when: 'request full refund',
      then: 'order is refunded',
      ticket: 'SHOP-500',
      priority: 'low',
      locator: 'C1042',
    });

    const serialized = JSON.stringify(rows);
    assert.ok(!serialized.includes(user));
    assert.ok(!serialized.includes(apiKey));
  });

  it('masks credentials in error messages and refuses missing credentials or cross-origin links', async () => {
    const user = 'qa-secret-user@shop.example';
    const apiKey = 'tr-super-secret-api-key';

    const errServer = await startFakeServer((_req, res) => {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      // Deliberately echo credentials back in body to prove redaction scrubs them.
      res.end(JSON.stringify({ error: `Auth failed for ${user} with key ${apiKey}` }));
    });

    await assert.rejects(
      () =>
        fetchTestRailCases({
          url: errServer,
          project: '1',
          env: { TESTRAIL_USER: user, TESTRAIL_API_KEY: apiKey },
        }),
      (err: unknown) => {
        assert.ok(err instanceof TestRailNotReadyError);
        assert.ok(!err.message.includes(user), 'user leaked in error');
        assert.ok(!err.message.includes(apiKey), 'api key leaked in error');
        assert.match(err.message, /\*\*\*/);
        return true;
      },
    );

    await assert.rejects(
      () => fetchTestRailCases({ url: errServer, project: '1', env: {} }),
      (err: unknown) => err instanceof TestRailNotReadyError && /TESTRAIL_USER/.test(err.message),
    );

    const crossOriginServer = await startFakeServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if ((req.url ?? '').includes('get_sections')) {
        res.end(JSON.stringify({ sections: [], _links: { next: 'https://evil.example/steal-basic-auth' } }));
        return;
      }
      res.end('[]');
    });

    await assert.rejects(
      () =>
        fetchTestRailCases({
          url: crossOriginServer,
          project: '1',
          env: { TESTRAIL_USER: user, TESTRAIL_API_KEY: apiKey },
        }),
      (err: unknown) => err instanceof TestRailNotReadyError && /different origin/i.test(err.message),
    );
  });
});
