/**
 * Apache Cassandra 5.0 against the real cassandra:5.0.8 image (native arm64/amd64). Skipped unless
 * VGATE_DOCKER_TESTS=1; container `m7db-cassandra` is removed in `finally`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import cassandraDriver from 'cassandra-driver';
import { cassandra } from '../env/catalog/cassandra.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { WriteRefused, guardDependency } from '../http/write-guard.ts';
import { CassandraDb } from './cassandra.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const CONTAINER = 'm7db-cassandra';

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

async function until(what: string, seconds: number, probe: () => boolean): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

describe('cassandra on the real image', { skip: !RUN_DOCKER }, () => {
  it('boots via the kind definition, creates keyspace + runs init.cql, preserves CQL types and enforces read-only', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'vgate-m7db-cassandra-'));
    const initFile = join(tmp, 'init.cql');
    writeFileSync(
      initFile,
      `CREATE TABLE IF NOT EXISTS shop_events (
        event_id uuid PRIMARY KEY,
        seq bigint,
        big_counter varint,
        amount decimal,
        occurred_at timestamp,
        customer text
      );
      CREATE TABLE IF NOT EXISTS shop_paged (id int PRIMARY KEY);`,
    );
    const ctx: KindContext = {
      name: CONTAINER,
      options: { keyspace: 'shop_events', init: initFile },
      internal: { host: CONTAINER, ports: { main: 9042 } },
      external: { host: '127.0.0.1', ports: { main: 0 } },
    };
    docker('rm', '-f', CONTAINER);
    let db: CassandraDb | undefined;
    let roDb: CassandraDb | undefined;
    try {
      const env = Object.entries(cassandra.environment!(ctx)).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      const mounts = Object.entries(cassandra.mounts!(ctx)).flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]);
      const startedAt = Date.now();
      const run = docker(
        'run',
        '-d',
        '--name',
        CONTAINER,
        '-p',
        '127.0.0.1:0:9042',
        ...env,
        ...mounts,
        cassandra.defaultImage,
      );
      assert.equal(run.status, 0, run.stderr);
      const port = Number(docker('port', CONTAINER, '9042/tcp').stdout.trim().split('\n')[0].split(':').pop());
      assert.ok(port > 0);

      const { exec } = cassandra.health as { exec: string[] };
      await until(
        'cassandra health check',
        cassandra.healthTimeout ?? 180,
        () => docker('exec', CONTAINER, ...exec).status === 0,
      );
      console.log(`[m7db-cassandra] healthy in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

      for (const cmd of cassandra.setup!(ctx)) {
        const res = docker('exec', CONTAINER, ...cmd);
        assert.equal(res.status, 0, `setup failed: ${res.stdout}\n${res.stderr}`);
      }

      // A broken init file must fail the setup (cqlsh -f exits non-zero), never half-build a schema silently.
      docker('exec', '-u', 'root', CONTAINER, 'sh', '-c', "printf 'CREATE TABLE broken (' > /vgate/init/bad.cql");
      const badSetup = cassandra.setup!({ ...ctx, options: { ...ctx.options, init: join(tmp, 'bad.cql') } });
      assert.notEqual(docker('exec', CONTAINER, ...badSetup[1]).status, 0, 'a CQL error in init fails setup');

      ctx.external.ports.main = port;
      const exported = cassandra.exports(ctx.external, ctx);

      // Write as an app would through a second plain cassandra-driver Client.
      const eventId = '550e8400-e29b-41d4-a716-446655440000';
      const appClient = new cassandraDriver.Client({
        contactPoints: [exported.contactPoints],
        localDataCenter: exported.datacenter,
        keyspace: exported.keyspace,
      });
      await appClient.connect();
      try {
        await appClient.execute(
          'INSERT INTO shop_events (event_id, seq, big_counter, amount, occurred_at, customer) VALUES (?, ?, ?, ?, ?, ?)',
          [
            cassandraDriver.types.Uuid.fromString(eventId),
            cassandraDriver.types.Long.fromString('9007199254740993'),
            cassandraDriver.types.Integer.fromString('123456789012345678901234567890'),
            cassandraDriver.types.BigDecimal.fromString('125000.50'),
            new Date('2026-12-31T23:59:59.999Z'),
            'fictional-buyer-ada',
          ],
          { prepare: true },
        );
        // More rows than one page (the driver's fetchSize is 5000): count() and rows() must read them all.
        await cassandraDriver.concurrent.executeConcurrent(
          appClient,
          Array.from({ length: 5100 }, (_, id) => ({ query: 'INSERT INTO shop_paged (id) VALUES (?)', params: [id] })),
        );
      } finally {
        await appClient.shutdown();
      }

      // Read back through CassandraDb.
      db = CassandraDb.connect(exported.url, { localDataCenter: exported.datacenter });
      const row = await db.one(
        'SELECT event_id, seq, big_counter, amount, occurred_at, customer FROM shop_events WHERE event_id = ?',
        [eventId],
      );
      assert.equal(row.event_id, eventId);
      assert.equal(typeof row.event_id, 'string');
      assert.equal(row.seq, '9007199254740993');
      assert.equal(typeof row.seq, 'string');
      assert.equal(row.big_counter, '123456789012345678901234567890');
      assert.equal(row.amount, '125000.50');
      assert.equal(typeof row.amount, 'string');
      assert.equal(row.occurred_at, '2026-12-31T23:59:59.999Z');
      assert.equal(row.customer, 'fictional-buyer-ada');
      assert.equal(await db.count('SELECT event_id FROM shop_events WHERE event_id = ?', [eventId]), 1);
      // Every page is read: 5100 rows is more than the first page of 5000.
      assert.equal(await db.count('SELECT id FROM shop_paged'), 5100);
      assert.equal((await db.rows('SELECT id FROM shop_paged')).length, 5100);

      const expected = await db.expect('SELECT event_id FROM shop_events WHERE event_id = ?', [eventId], {
        timeoutMs: 5_000,
      });
      assert.equal(expected.length, 1);
      await db.expectNone(
        'SELECT event_id FROM shop_events WHERE event_id = ?',
        ['550e8400-e29b-41d4-a716-446655440999'],
        { withinMs: 300 },
      );

      // Shared-environment read-only refusal (CQL has no read-only session; client refuses anything but SELECT).
      roDb = CassandraDb.connect(exported.url, {
        readOnly: true,
        guard: guardDependency({ name: 'staging', disposable: false }, 'events'),
        localDataCenter: exported.datacenter,
      });
      await assert.rejects(roDb.rows('DELETE FROM shop_events WHERE event_id = ?', [eventId]), WriteRefused);
      // Without a guard the helper still refuses everything but one SELECT.
      const roNoGuard = CassandraDb.connect(exported.url, { readOnly: true, localDataCenter: exported.datacenter });
      try {
        await assert.rejects(roNoGuard.rows('TRUNCATE shop_events'), /non-SELECT CQL refused/);
        await assert.rejects(roNoGuard.rows('DROP TABLE shop_events'), /non-SELECT CQL refused/);
        await assert.rejects(
          roNoGuard.rows('INSERT INTO shop_events (event_id, customer) VALUES (?, ?)', [eventId, 'x']),
          /non-SELECT CQL refused/,
        );
      } finally {
        await roNoGuard.close();
      }
      assert.equal(
        (await roDb.one('SELECT event_id FROM shop_events WHERE event_id = ?', [eventId])).event_id,
        eventId,
      );
      if (process.env.VGATE_BUN_PROBE) {
        const probe = spawnSync(
          process.env.VGATE_BUN_PROBE,
          ['cassandra', exported.url, 'SELECT event_id, seq, amount FROM shop_events'],
          { encoding: 'utf8' },
        );
        assert.equal(probe.status, 0, probe.stderr);
        console.log(`[bun-probe cassandra] ${probe.stdout.trim()}`);
      }
    } finally {
      await roDb?.close();
      await db?.close();
      docker('rm', '-f', CONTAINER);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
