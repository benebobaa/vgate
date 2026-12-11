/**
 * The trace id the HTTP client sends (docs/logs.md): a W3C `traceparent` on every call, the test's own when it set one.
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { request } from '@playwright/test';
import { Auth } from '../auth/auth.ts';
import type { EnvironmentConfig, ServiceConfig } from '../config.ts';
import { newTraceId } from '../logs/lines.ts';
import { ApiClient, CallRecorder } from './client.ts';
import { OpenApiContract } from './openapi.ts';

const spec = {
  openapi: '3.1.0',
  paths: {
    '/ping': { get: { responses: { '200': { description: 'OK' } } } },
    '/echo': { post: { responses: { '200': { description: 'OK' } } } },
  },
};

const seen: Array<IncomingMessage['headers']> = [];
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  seen.push(req.headers);
  req.resume();
  res.writeHead(200).end();
});

let svc: ServiceConfig;
const contract = new OpenApiContract(structuredClone(spec), {});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const env: EnvironmentConfig = {
    name: 'selftest',
    baseUrl: `http://127.0.0.1:${port}`,
    users: {},
    disposable: true,
  };
  svc = { name: 'selftest', dir: '.', specPath: '', rules: {}, coverage: { exclude: [] }, schemathesis: {}, env };
});
after(() => server.close());

async function client(traceId?: string) {
  const ctx = await request.newContext();
  return {
    ctx,
    api: new ApiClient(ctx, svc, contract, new Auth(svc.env), new CallRecorder(undefined, 'selftest'), traceId),
  };
}

describe('the trace the client sends', () => {
  it("puts the test's trace id in a W3C traceparent on every call, with a span of its own each time", async () => {
    const id = newTraceId();
    const { ctx, api } = await client(id);
    try {
      seen.length = 0;
      await api.anonymous().send('GET', '/ping', {});
      await api.anonymous().send('POST', '/echo', { body: { a: 1 } });
      assert.equal(seen.length, 2);
      const [first, second] = seen.map((h) => String(h.traceparent));
      assert.match(first, new RegExp(`^00-${id}-[0-9a-f]{16}-01$`));
      assert.match(second, new RegExp(`^00-${id}-[0-9a-f]{16}-01$`));
      assert.notEqual(first, second);
    } finally {
      await ctx.dispose();
    }
  });

  it('never overwrites a traceparent the test set, in any case', async () => {
    const own = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const { ctx, api } = await client(newTraceId());
    try {
      seen.length = 0;
      await api.anonymous().send('GET', '/ping', { headers: { Traceparent: own } });
      await api.anonymous().send('GET', '/ping', { headers: { traceparent: own } });
      assert.deepEqual(
        seen.map((h) => h.traceparent),
        [own, own],
      );
    } finally {
      await ctx.dispose();
    }
  });

  it('sends none when no trace id was given (a client made outside a test)', async () => {
    const { ctx, api } = await client();
    try {
      seen.length = 0;
      await api.anonymous().send('GET', '/ping', {});
      assert.equal(seen[0].traceparent, undefined);
    } finally {
      await ctx.dispose();
    }
  });
});
