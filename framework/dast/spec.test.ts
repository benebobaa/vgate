import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { externalRefs, rewriteServers, SpecRefused } from './spec.ts';

describe('the contract ZAP scans', () => {
  const ADDRESS = 'http://10.64.1.3:8092';
  interface Rewritten {
    servers?: Array<{ url: string }>;
    host?: string;
    schemes?: string[];
    basePath?: string;
    paths: Record<string, { servers?: unknown; get?: { servers?: unknown } }>;
  }
  const rewritten = (yaml: string) => JSON.parse(rewriteServers(yaml, ADDRESS)) as Rewritten;

  it('points an OpenAPI 3 contract at the sealed address and keeps the base path', () => {
    const doc = rewritten(`
openapi: 3.1.0
servers:
  - url: https://api.shop.example.test/v2
  - url: https://eu.shop.example.test
paths:
  /charges:
    servers: [{ url: https://elsewhere.example.test }]
    get:
      servers: [{ url: https://elsewhere.example.test }]
      responses: { '200': { description: ok } }
`);
    assert.deepEqual(doc.servers, [{ url: 'http://10.64.1.3:8092/v2' }]);
    assert.equal(doc.paths['/charges']?.servers, undefined);
    assert.equal(doc.paths['/charges']?.get?.servers, undefined);
    assert.deepEqual(Object.keys(doc.paths), ['/charges']);
  });

  it('a contract with no servers gets exactly one, the sealed address', () => {
    assert.deepEqual(rewritten('openapi: 3.0.3\npaths: {}\n').servers, [{ url: ADDRESS }]);
    assert.deepEqual(rewritten('openapi: 3.0.3\nservers: [{ url: /api }]\npaths: {}\n').servers, [
      { url: `${ADDRESS}/api` },
    ]);
  });

  it('Swagger 2 gets host and schemes', () => {
    const doc = rewritten('swagger: "2.0"\nhost: shop.example.test\nschemes: [https]\nbasePath: /v1\npaths: {}\n');
    assert.equal(doc.host, '10.64.1.3:8092');
    assert.deepEqual(doc.schemes, ['http']);
    assert.equal(doc.basePath, '/v1');
  });

  it('refuses what ZAP cannot read as one file', () => {
    assert.throws(() => rewriteServers('foo: bar', ADDRESS), SpecRefused);
    assert.throws(() => rewriteServers('{ not yaml', ADDRESS), SpecRefused);
    assert.throws(
      () =>
        rewriteServers(
          'openapi: 3.1.0\npaths:\n  /a:\n    get:\n      parameters: [{ $ref: ./common.yaml#/p }]\n',
          ADDRESS,
        ),
      /outside its own file/,
    );
    assert.deepEqual(externalRefs({ a: [{ $ref: '#/x' }, { $ref: 'https://x.test/y.json' }] }), [
      'https://x.test/y.json',
    ]);
  });

  it('fills server variables from their defaults and resolves relative server URLs', () => {
    const path = (url: string, variables?: Record<string, unknown>) =>
      rewritten(
        `openapi: 3.1.0\nservers:\n  - ${JSON.stringify({ url, ...(variables ? { variables } : {}) })}\npaths: {}\n`,
      ).servers?.[0]?.url;
    assert.equal(path('https://{host}/v2', { host: { default: 'api.shop.example.test' } }), `${ADDRESS}/v2`);
    assert.equal(path('https://{host}/v2'), `${ADDRESS}/v2`);
    assert.equal(path('/api/{v}', { v: { default: 'v3' } }), `${ADDRESS}/api/v3`);
    assert.equal(path('https://api.test/{base}/x', { base: { default: 'eu' } }), `${ADDRESS}/eu/x`);
    assert.equal(path('api/v2'), `${ADDRESS}/api/v2`);
    assert.equal(path('./v2/'), `${ADDRESS}/v2`);
    assert.equal(path('/'), ADDRESS);
    assert.equal(path('https://api.test:8443'), ADDRESS);
    // A variable in the path with no default would send ZAP to a path nobody chose: refused.
    assert.throws(() => path('/api/{v}'), /{v}.*no default/);
  });
});
