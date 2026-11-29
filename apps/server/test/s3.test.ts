/**
 * S3 storage, end to end through Bun's S3 client (Bun.S3Client), against a minimal in-process S3 (path-style; PUT, GET with Range,
 * HEAD, DELETE, HEAD bucket). It checks how the server uses the protocol, not any one vendor's store.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { collectGarbage } from '../src/bundles.ts';
import {
  artifact,
  assertStatus,
  Client,
  enrollRunner,
  manifest,
  PNG,
  push,
  sha256,
  signManifest,
  world,
  type World,
} from './helpers.ts';

class FakeS3 {
  server!: Server;
  url = '';
  readonly objects = new Map<string, Buffer>();
  readonly requests: string[] = [];

  async start(bucket: string): Promise<void> {
    this.server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://s3.local');
      const [, b, ...rest] = url.pathname.split('/');
      const key = decodeURIComponent(rest.join('/'));
      this.requests.push(`${req.method} ${url.pathname}`);
      if (!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256')) return res.writeHead(403).end();
      if (b !== bucket) return res.writeHead(404).end();
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (!key && req.method === 'HEAD') return res.writeHead(200).end();
        if (!key && req.method === 'GET')
          return res
            .writeHead(200, { 'content-type': 'application/xml' })
            .end(
              `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><KeyCount>0</KeyCount><MaxKeys>1</MaxKeys><IsTruncated>false</IsTruncated></ListBucketResult>`,
            );
        const stored = this.objects.get(key);
        switch (req.method) {
          case 'PUT':
            this.objects.set(key, Buffer.concat(chunks));
            return res.writeHead(200, { etag: '"x"' }).end();
          case 'HEAD':
            return stored ? res.writeHead(200, { 'content-length': stored.length }).end() : res.writeHead(404).end();
          case 'DELETE':
            this.objects.delete(key);
            return res.writeHead(204).end();
          case 'GET': {
            if (!stored)
              return res
                .writeHead(404, { 'content-type': 'application/xml' })
                .end('<Error><Code>NoSuchKey</Code></Error>');
            const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
            if (range) {
              const [s, e] = [Number(range[1]), Number(range[2])];
              return res
                .writeHead(206, { 'content-range': `bytes ${s}-${e}/${stored.length}`, 'content-length': e - s + 1 })
                .end(stored.subarray(s, e + 1));
            }
            return res.writeHead(200, { 'content-length': stored.length }).end(stored);
          }
          default:
            return res.writeHead(405).end();
        }
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
}

describe('S3 storage', () => {
  const s3 = new FakeS3();
  let w: World;
  before(async () => {
    await s3.start('evidence');
    w = await world({
      VGATE_STORAGE: 's3',
      VGATE_S3_ENDPOINT: s3.url,
      VGATE_S3_BUCKET: 'evidence',
      VGATE_S3_REGION: 'us-east-1',
      VGATE_S3_ACCESS_KEY: 'test-access-key',
      VGATE_S3_SECRET_KEY: 'test-secret-key',
      VGATE_S3_FORCE_PATH_STYLE: '1',
    });
  });
  after(async () => {
    s3.server.close();
    await w.server.stop();
  });

  test('readiness checks the bucket', async () => {
    const ready = await fetch(`${w.server.url}/api/v1/readyz`);
    assert.equal(ready.status, 200);
    assert.ok(
      s3.requests.some((r) => /^GET \/evidence\/?$/.test(r)),
      s3.requests.join(', '),
    );
  });

  test('blobs go to content-addressed keys and come back whole and by range', async () => {
    const runner = await enrollRunner(w);
    const video = Buffer.from(Array.from({ length: 500 }, (_, i) => i % 256));
    const { runId } = await push(w, runner, [
      artifact('ui/home.png', PNG, 'image/png'),
      artifact('v.mp4', video, 'video/mp4', 'video'),
    ]);
    const key = `blobs/${sha256(video).slice(0, 2)}/${sha256(video).slice(2, 4)}/${sha256(video)}`;
    assert.deepEqual(s3.objects.get(key), video);
    const whole = await w.admin.get(`/runs/${runId}/files/${sha256(PNG)}`);
    assertStatus(whole, 200);
    const part = await fetch(`${w.server.url}/api/v1/runs/${runId}/files/${sha256(video)}`, {
      headers: { cookie: w.admin.cookie, range: 'bytes=10-19' },
    });
    assert.equal(part.status, 206);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), video.subarray(10, 20));
  });

  test('a hash mismatch never reaches the bucket; garbage collection deletes from it', async () => {
    const runner = await enrollRunner(w, 'shop', 'gc-runner');
    const bytes = Buffer.from('to be collected');
    const m = manifest('shop', [artifact('c.txt', bytes, 'text/plain', 'log')]);
    const anon = new Client(w.server.url);
    assertStatus(await anon.pushBundle(signManifest(m, runner), runner), 201);
    const before = s3.objects.size;
    assertStatus(
      await anon.request('PUT', `/bundles/${m.id}/blobs/${sha256(bytes)}`, { body: Buffer.from('TO BE COLLECTED') }),
      400,
    );
    assert.equal(s3.objects.size, before);
    assertStatus(await anon.request('PUT', `/bundles/${m.id}/blobs/${sha256(bytes)}`, { body: bytes }), 204);
    assert.equal(s3.objects.size, before + 1);
    await w.server.sql.query(`UPDATE bundles SET created_at = now() - interval '2 days' WHERE id = $1`, [m.id]);
    const result = await collectGarbage(w.server.deps.storage, w.server.dbUrl);
    assert.equal(result.blobs, 1);
    assert.equal(s3.objects.size, before);
  });
});
