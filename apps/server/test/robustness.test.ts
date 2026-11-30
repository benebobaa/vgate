/** The security review's round 3: slow senders, the database pool, garbage collection, races and limits. */
import assert from 'node:assert/strict';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { SQL } from 'bun';
import { collectGarbage, receiveBlob } from '../src/bundles.ts';
import { loadConfig } from '../src/config.ts';
import { hashPassword, needsRehash, PASSWORD_SLOTS } from '../src/crypto.ts';
import { AsyncSemaphore } from '../src/limits.ts';
import { smtpUrlWithTimeouts } from '../src/notify.ts';
import { startServer } from '../src/server.ts';
import { blobKey } from '../src/storage.ts';
import {
  artifact,
  assertStatus,
  Client,
  enrollRunner,
  keyPair,
  manifest,
  PASSWORD,
  PNG,
  push,
  sha256,
  signManifest,
  startTestServer,
  world,
  type Runner,
  type World,
} from './helpers.ts';

/** Opens a raw connection and sends a request whose body never finishes. */
async function slowBody(
  port: number,
  path: string,
  forwardedFor: string,
): Promise<{ socket: Socket; reply: Promise<string> }> {
  const socket = connect(port, '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));
  let data = '';
  const reply = new Promise<string>((resolve) => {
    socket.on('data', (chunk) => {
      data += chunk.toString();
      // A complete response (headers and its JSON body) is enough: keep-alive may leave the socket open.
      if (/^HTTP\/1\.1 \d{3}[\s\S]*\r\n\r\n[\s\S]*\}$/.test(data)) resolve(data);
    });
    socket.on('close', () => resolve(data));
    socket.on('error', () => resolve(data));
    // Never hang the suite: whatever arrived by then is the answer (and an empty one fails the assertions).
    setTimeout(() => resolve(data), 15_000);
  });
  socket.write(
    `POST ${path} HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${forwardedFor}\r\nContent-Type: application/json\r\n` +
      'Content-Length: 100\r\n\r\n{',
  );
  return { socket, reply };
}

describe('1: slow request bodies', () => {
  let w: World;
  before(async () => {
    w = await world({ VGATE_TRUST_PROXY: '1', VGATE_BODY_TIMEOUT_MS: '1000' });
  });
  after(() => w.server.stop());

  test('64 trickling bodies from one address neither starve others nor outlive the deadline', async () => {
    const person = await w.person(null);
    await w.server.sql.query('DELETE FROM rate_counters');
    const slow = await Promise.all(
      Array.from({ length: 64 }, () => slowBody(w.server.port, '/api/v1/auth/login', '203.0.113.9')),
    );
    await Bun.sleep(200);
    const legit = new Client(w.server.url);
    const request = legit.request.bind(legit);
    legit.request = (method, path, options = {}) =>
      request(method, path, { ...options, headers: { ...(options.headers ?? {}), 'x-forwarded-for': '198.51.100.1' } });
    assertStatus(await legit.login(person.email), 200);
    // A signed-in user behind the very same address (one proxy for everyone) still gets their writes read.
    const signedIn = new Client(w.server.url);
    const signedRequest = signedIn.request.bind(signedIn);
    signedIn.request = (method, path, options = {}) =>
      signedRequest(method, path, {
        ...options,
        headers: { ...(options.headers ?? {}), 'x-forwarded-for': '203.0.113.9' },
      });
    signedIn.cookie = w.admin.cookie;
    signedIn.csrf = w.admin.csrf;
    assertStatus(await signedIn.patch('/auth/profile', { locale: 'id' }), 200);
    const replies = await Promise.all(slow.map((s) => s.reply));
    for (const s of slow) s.socket.destroy();
    const statuses = replies.map((r) => /^HTTP\/1\.1 (\d{3})/.exec(r)?.[1]);
    // Past the per-address cap the extra ones were refused at once; the rest timed out at the deadline.
    assert.ok(
      statuses.every((s) => s === '408' || s === '429'),
      statuses.join(','),
    );
    assert.ok(statuses.filter((s) => s === '408').length >= 1);
    assert.ok(statuses.filter((s) => s === '429').length >= 1);
    assert.ok(replies.some((r) => r.includes('request_timeout')));
    // It waits out the body deadline on purpose: its own timeout, so a bare `bun test` (5 s default) runs it too.
  }, 60_000);

  test('a body abandoned midway is a 400, never an unhandled error', async () => {
    const lines: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const { socket } = await slowBody(w.server.port, '/api/v1/auth/login', '198.51.100.2');
      await Bun.sleep(100);
      socket.destroy();
      await Bun.sleep(300);
    } finally {
      process.stderr.write = write;
    }
    assert.ok(!lines.some((l) => l.includes('unhandled error')), lines.join(''));
  });

  test('anonymous bodies are small', async () => {
    const big = await new Client(w.server.url).post('/auth/login', {
      email: 'a@example.test',
      password: 'x'.repeat(70_000),
    });
    assertStatus(big, 413);
  });
});

describe('2, 6: the database pool and long handlers', () => {
  let w: World;
  let runner: Runner;
  before(async () => {
    w = await world({ VGATE_IDLE_TIMEOUT_S: '1' });
    runner = await enrollRunner(w);
  });
  after(() => w.server.stop());

  test('uploads waiting on a locked blob hold no pooled connection; the rest of the server answers', async () => {
    const files = Array.from({ length: 25 }, (_, i) =>
      artifact(`shot-${i}.png`, `bytes-${i}-${Math.random()}`, 'image/png'),
    );
    const m = manifest('shop', files);
    const anon = new Client(w.server.url);
    assertStatus(await anon.pushBundle(signManifest(m, runner), runner), 201);
    // Stand-in for the collector deleting these objects: every blob's lock held elsewhere.
    const other = new SQL({ url: w.server.dbUrl, max: 1 });
    const conn = await other.reserve();
    for (const f of files) await conn.unsafe('SELECT pg_advisory_lock(hashtext($1))', [`blob:${sha256(f.bytes)}`]);
    const puts = files.map((f) =>
      fetch(`${w.server.url}/api/v1/bundles/${m.id}/blobs/${sha256(f.bytes)}`, {
        method: 'PUT',
        body: f.bytes as unknown as BodyInit,
      }).then((r) => r.status),
    );
    await Bun.sleep(1500);
    const started = performance.now();
    assertStatus(await w.admin.get('/auth/me'), 200);
    assert.ok(performance.now() - started < 1000, 'the pool is not exhausted');
    assert.equal((await fetch(`${w.server.url}/readyz`)).status, 200);
    for (const f of files) await conn.unsafe('SELECT pg_advisory_unlock(hashtext($1))', [`blob:${sha256(f.bytes)}`]);
    conn.release();
    await other.close();
    const statuses = await Promise.all(puts);
    // At most eight uploads run at once (four per address): the rest were told to retry at once.
    assert.ok(statuses.filter((s) => s === 204).length <= 8, statuses.join(','));
    assert.ok(statuses.filter((s) => s === 204).length >= 1);
    assert.ok(
      statuses.every((s) => s === 204 || s === 429),
      statuses.join(','),
    );
    // An upload that waited longer than Bun's idle timeout (1 s here) still got its answer.
  });
});

describe('3: garbage collection never leaves a row without its object', () => {
  let w: World;
  let runner: Runner;
  before(async () => {
    w = await world();
    runner = await enrollRunner(w);
  });
  after(() => w.server.stop());

  test('rows go first; a failed object delete is retried from its tombstone', async () => {
    const bytes = Buffer.from(`orphan ${Math.random()}`);
    const m = manifest('shop', [artifact('o.txt', bytes, 'text/plain', 'log')]);
    const anon = new Client(w.server.url);
    assertStatus(await anon.pushBundle(signManifest(m, runner), runner), 201);
    assertStatus(await anon.request('PUT', `/bundles/${m.id}/blobs/${sha256(bytes)}`, { body: bytes }), 204);
    await w.server.sql.query(`UPDATE bundles SET created_at = now() - interval '2 days' WHERE id = $1`, [m.id]);
    const storage = w.server.deps.storage;
    const realDelete = storage.delete.bind(storage);
    storage.delete = async () => {
      throw new Error('storage is down');
    };
    try {
      const first = await collectGarbage(storage, w.server.dbUrl);
      assert.equal(first.blobs, 0);
    } finally {
      storage.delete = realDelete;
    }
    // The row is gone (committed), the object is still there, and a tombstone remembers it.
    assert.equal((await w.server.sql.query('SELECT 1 FROM blobs WHERE sha256 = $1', [sha256(bytes)])).rows.length, 0);
    assert.equal(await storage.exists(blobKey(sha256(bytes))), true);
    assert.equal(
      (await w.server.sql.query('SELECT 1 FROM blob_tombstones WHERE sha256 = $1', [sha256(bytes)])).rows.length,
      1,
    );
    const second = await collectGarbage(storage, w.server.dbUrl);
    assert.equal(second.blobs, 1);
    assert.equal(await storage.exists(blobKey(sha256(bytes))), false);
    assert.equal((await w.server.sql.query('SELECT count(*)::int AS n FROM blob_tombstones')).rows[0].n, 0);
  });

  test('an upload of a tombstoned blob wins: the object is stored again and never deleted', async () => {
    const bytes = Buffer.from(`comeback ${Math.random()}`);
    const sha = sha256(bytes);
    // A previous life: stored, then collected up to the tombstone (object still there, as if the pass crashed).
    await w.server.deps.storage.putFile(blobKey(sha), await tempFile(bytes), bytes.length);
    await w.server.sql.query('INSERT INTO blob_tombstones (sha256, storage_key) VALUES ($1, $2)', [sha, blobKey(sha)]);
    const m = manifest('shop', [artifact('c.txt', bytes, 'text/plain', 'log')]);
    const anon = new Client(w.server.url);
    assertStatus(await anon.pushBundle(signManifest(m, runner), runner), 201);
    assertStatus(await anon.request('PUT', `/bundles/${m.id}/blobs/${sha}`, { body: bytes }), 204);
    assert.equal((await w.server.sql.query('SELECT 1 FROM blob_tombstones WHERE sha256 = $1', [sha])).rows.length, 0);
    await collectGarbage(w.server.deps.storage, w.server.dbUrl);
    assert.equal(await w.server.deps.storage.exists(blobKey(sha)), true);
    assertStatus(await anon.post(`/bundles/${m.id}/complete`), 200);
  });

  test('a receipt whose blob the collector removed counts as missing: re-sent, uploaded again, completed', async () => {
    // formal/BundleProtocol.tla, NoStuckReceipt: the collector's marking snapshot can predate a bundle, so an upload
    // receipts a blob whose row the collector then deletes. Before, that bundle was stuck (422) until it expired.
    const bytes = Buffer.from(`stale receipt ${Math.random()}`);
    const sha = sha256(bytes);
    const m = manifest('shop', [artifact('s.txt', bytes, 'text/plain', 'log')]);
    const anon = new Client(w.server.url);
    const envelope = signManifest(m, runner);
    assertStatus(await anon.pushBundle(envelope, runner), 201);
    assertStatus(await anon.request('PUT', `/bundles/${m.id}/blobs/${sha}`, { body: bytes }), 204);
    // What the collector's pass did after the receipt: row and object gone.
    await w.server.sql.query('DELETE FROM blobs WHERE sha256 = $1', [sha]);
    await w.server.deps.storage.delete(blobKey(sha));
    assertStatus(await anon.post(`/bundles/${m.id}/complete`), 409);
    const resent = await anon.pushBundle(envelope, runner);
    assertStatus(resent, 200);
    assert.deepEqual(resent.body.missing, [sha]);
    const receipt = await w.server.sql.query('SELECT received_at FROM bundle_blobs WHERE bundle_id = $1', [m.id]);
    assert.equal(receipt.rows[0].received_at, null);
    assertStatus(await anon.request('PUT', `/bundles/${m.id}/blobs/${sha}`, { body: bytes }), 204);
    assertStatus(await anon.post(`/bundles/${m.id}/complete`), 200);
  });

  test('a receipt lands only on a bundle of the project the upload started for', async () => {
    // A bundle expires while an upload to it is in flight, and another project creates a bundle with the same id:
    // the finishing upload must not prove the hash for that project.
    const bytes = Buffer.from(`reused id ${Math.random()}`);
    const sha = sha256(bytes);
    const files = [artifact('r.txt', bytes, 'text/plain', 'log')];
    const m = manifest('shop', files);
    const anon = new Client(w.server.url);
    assertStatus(await anon.pushBundle(signManifest(m, runner), runner), 201);
    const shop = (await w.server.sql.query(`SELECT id FROM projects WHERE slug = 'shop'`)).rows[0].id as string;
    await w.server.sql.query('DELETE FROM bundles WHERE id = $1', [m.id]); // expired by the collector
    assertStatus(await w.admin.post('/projects', { slug: 'reuse', name: 'Reuse' }), 201);
    const other = await enrollRunner(w, 'reuse', 'other-runner');
    const theirs = manifest('reuse', files, { id: m.id });
    assertStatus(await anon.pushBundle(signManifest(theirs, other), other), 201);
    // The shop upload that started before the expiry finishes now.
    await receiveBlob(w.server.deps.db, w.server.deps.storage, m.id, shop, sha, bytes.length, new Response(bytes).body);
    const receipt = await w.server.sql.query('SELECT received_at FROM bundle_blobs WHERE bundle_id = $1', [m.id]);
    assert.equal(receipt.rows[0].received_at, null);
    const complete = await anon.post(`/bundles/${m.id}/complete`);
    assertStatus(complete, 409);
  });

  test('an object gone by the time its row is written is never recorded: 503, then a retry stores it', async () => {
    // formal/BundleProtocol.tla: the pin is one row per hash, so another upload's second transaction can end it and the
    // collector can delete the object between putFile and the row. Simulated: the object vanishes right after putFile.
    const bytes = Buffer.from(`vanishing ${Math.random()}`);
    const sha = sha256(bytes);
    const m = manifest('shop', [artifact('v.txt', bytes, 'text/plain', 'log')]);
    const anon = new Client(w.server.url);
    assertStatus(await anon.pushBundle(signManifest(m, runner), runner), 201);
    const storage = w.server.deps.storage;
    const realPut = storage.putFile.bind(storage);
    storage.putFile = async (key, temp, size) => {
      await realPut(key, temp, size);
      await storage.delete(key);
    };
    try {
      assertStatus(await anon.request('PUT', `/bundles/${m.id}/blobs/${sha}`, { body: bytes }), 503);
    } finally {
      storage.putFile = realPut;
    }
    assert.equal((await w.server.sql.query('SELECT 1 FROM blobs WHERE sha256 = $1', [sha])).rows.length, 0);
    assertStatus(await anon.request('PUT', `/bundles/${m.id}/blobs/${sha}`, { body: bytes }), 204);
    assert.equal(await storage.exists(blobKey(sha)), true);
    assertStatus(await anon.post(`/bundles/${m.id}/complete`), 200);
  });

  test('a pinned (in-flight) blob is skipped by the object phase', async () => {
    const bytes = Buffer.from(`pinned ${Math.random()}`);
    const sha = sha256(bytes);
    await w.server.deps.storage.putFile(blobKey(sha), await tempFile(bytes), bytes.length);
    await w.server.sql.query('INSERT INTO blob_tombstones (sha256, storage_key) VALUES ($1, $2)', [sha, blobKey(sha)]);
    await w.server.sql.query(`INSERT INTO blob_pins (sha256, pinned_until) VALUES ($1, now() + interval '1 hour')`, [
      sha,
    ]);
    await collectGarbage(w.server.deps.storage, w.server.dbUrl);
    assert.equal(await w.server.deps.storage.exists(blobKey(sha)), true);
    await w.server.sql.query('DELETE FROM blob_pins WHERE sha256 = $1', [sha]);
  });

  test('a missing object is a clean 404, decided before any header is sent', async () => {
    const { runId } = await push(w, runner, [artifact('gone.png', PNG, 'image/png')]);
    await w.server.deps.storage.delete(blobKey(sha256(PNG)));
    const reply = await w.admin.get(`/runs/${runId}/files/${sha256(PNG)}`);
    assertStatus(reply, 404);
    assert.equal(reply.body.error, 'not_found');
  });

  test('close() waits for a collection pass in flight', async () => {
    const t = await startTestServer();
    const config = loadConfig({
      VGATE_DATABASE_URL: t.dbUrl,
      PORT: '0',
      VGATE_STORAGE: 'fs',
      VGATE_STORAGE_DIR: t.storageDir,
      VGATE_GC_INTERVAL_MS: '20',
    });
    const bytes = Buffer.from(`slow delete ${Math.random()}`);
    await t.deps.storage.putFile(blobKey(sha256(bytes)), await tempFile(bytes), bytes.length);
    await t.sql.query('INSERT INTO blob_tombstones (sha256, storage_key) VALUES ($1, $2)', [
      sha256(bytes),
      blobKey(sha256(bytes)),
    ]);
    const second = await startServer(config, { hostname: '127.0.0.1' });
    const realDelete = second.deps.storage.delete.bind(second.deps.storage);
    let finished = false;
    second.deps.storage.delete = async (key) => {
      await Bun.sleep(400);
      await realDelete(key);
      finished = true;
    };
    await Bun.sleep(100); // the first pass has started and is deleting
    await second.close();
    assert.equal(finished, true, 'close() returned only after the pass finished');
    assert.equal((await t.sql.query('SELECT count(*)::int AS n FROM blob_tombstones')).rows[0].n, 0);
    await t.stop();
  });
});

async function tempFile(bytes: Buffer): Promise<string> {
  const path = `${tmpdir()}/vgate-test-${Math.random().toString(16).slice(2)}`;
  await Bun.write(path, bytes);
  return path;
}

describe('4: temporary passwords and single sign-on; admin reset', () => {
  let w: World;
  before(async () => {
    w = await world();
  });
  after(() => w.server.stop());

  test('an instance admin resets a password: temporary, sessions ended, audited; never their own here', async () => {
    const p = await w.person('engineer');
    const reset = await w.admin.post(`/users/${p.id}/password`, { password: 'a fresh temporary one' });
    assertStatus(reset, 200);
    assert.equal(reset.body.mustChangePassword, true);
    assertStatus(await p.client.get('/auth/me'), 401);
    const again = new Client(w.server.url);
    assertStatus(await again.login(p.email, 'a fresh temporary one'), 200);
    assertStatus(await again.get('/projects'), 403);
    assertStatus(
      await again.post('/auth/password', { currentPassword: 'a fresh temporary one', newPassword: PASSWORD }),
      204,
    );
    assertStatus(await again.get('/projects'), 200);
    assertStatus(await w.admin.post(`/users/${w.adminId}/password`, { password: 'whatever it may be' }), 400);
    assertStatus(await again.post(`/users/${w.adminId}/password`, { password: 'whatever it may be' }), 403);
    const { rows } = await w.server.sql.query(
      `SELECT details FROM audit_log WHERE action = 'user.updated' AND target = $1 AND details->>'password' = 'reset'`,
      [`user:${p.id}`],
    );
    assert.equal(rows.length, 1);
  });
});

describe('5: unique-constraint races are conflicts, not errors', () => {
  test('the same key enrolled twice in parallel: one 201, one 409, never a 500', async () => {
    const w = await world();
    try {
      const tally: Record<number, number> = {};
      for (let round = 0; round < 6; round++) {
        const tokens = await Promise.all([0, 1].map(() => w.admin.post('/projects/shop/enrollment-tokens', {})));
        const key = keyPair();
        const replies = await Promise.all(
          tokens.map((t, i) =>
            new Client(w.server.url).post('/runners/enroll', {
              token: t.body.token,
              name: `r${i}`,
              publicKey: key.publicKey,
            }),
          ),
        );
        for (const r of replies) tally[r.status] = (tally[r.status] ?? 0) + 1;
      }
      assert.deepEqual(tally, { 201: 6, 409: 6 });
    } finally {
      await w.server.stop();
    }
  });
});

describe('7, 8: password hashing, SMTP deadlines', () => {
  test('password hashes queue: at most four at once', async () => {
    const probe = new AsyncSemaphore(4);
    let now = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 12 }, () =>
        probe.run(async () => {
          peak = Math.max(peak, ++now);
          await Bun.sleep(10);
          now--;
        }),
      ),
    );
    assert.equal(peak, 4);
    assert.equal(PASSWORD_SLOTS.max, 4);
  });

  test('a hash with older parameters is upgraded at the next good sign-in', async () => {
    const w = await world();
    try {
      const p = await w.person(null);
      const old = await Bun.password.hash(PASSWORD, { algorithm: 'argon2id', memoryCost: 65536, timeCost: 3 });
      assert.equal(needsRehash(old), true);
      assert.equal(needsRehash(await hashPassword('x')), false);
      await w.server.sql.query('UPDATE users SET password_hash = $2 WHERE id = $1', [p.id, old]);
      assertStatus(await new Client(w.server.url).login(p.email), 200);
      const { rows } = await w.server.sql.query('SELECT password_hash FROM users WHERE id = $1', [p.id]);
      assert.match(rows[0].password_hash, /m=19456,t=2,p=1/);
    } finally {
      await w.server.stop();
    }
  });

  test('SMTP connections have deadlines', () => {
    const url = new URL(smtpUrlWithTimeouts('smtps://user:pass@smtp.example.test:465'));
    assert.equal(url.searchParams.get('connectionTimeout'), '10000');
    assert.equal(url.searchParams.get('greetingTimeout'), '10000');
    assert.equal(url.searchParams.get('socketTimeout'), '30000');
    assert.equal(
      new URL(smtpUrlWithTimeouts('smtp://h:25?socketTimeout=5000')).searchParams.get('socketTimeout'),
      '5000',
    );
  });

  test('bundle.created is written with the bundle, or not at all', async () => {
    const w = await world({ VGATE_MAX_PENDING_BUNDLES: '1' });
    try {
      const runner = await enrollRunner(w);
      const anon = new Client(w.server.url);
      const first = manifest('shop', []);
      assertStatus(await anon.pushBundle(signManifest(first, runner), runner), 201);
      const refused = manifest('shop', []);
      assertStatus(await anon.pushBundle(signManifest(refused, runner), runner), 429);
      const { rows } = await w.server.sql.query(`SELECT target FROM audit_log WHERE action = 'bundle.created'`);
      assert.deepEqual(
        rows.map((r) => r.target),
        [`bundle:${first.id}`],
      );
    } finally {
      await w.server.stop();
    }
  });
});

describe('shutdown', () => {
  test('closes within the grace period even with an idle keep-alive connection and a request nobody finishes', async () => {
    const server = await startTestServer();
    const { connect } = await import('node:net');
    const open = (request: string) =>
      new Promise<import('node:net').Socket>((done) => {
        const socket = connect(server.port, '127.0.0.1', () => {
          socket.write(request);
          done(socket);
        });
        socket.on('error', () => undefined);
      });
    // A finished request whose connection stays open, and a request whose body never arrives.
    const idle = await open('GET /api/v1/healthz HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n');
    const stuck = await open(
      'POST /api/v1/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{',
    );
    await Bun.sleep(200);
    const started = Date.now();
    await server.stop();
    // Shutdown waits at most its grace period (10 s) for in-flight work, then closes what is left.
    assert.ok(Date.now() - started < 15_000, `shutdown took ${Date.now() - started} ms`);
    idle.destroy();
    stuck.destroy();
  }, 30_000);
});
