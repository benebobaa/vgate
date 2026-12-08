/**
 * ScyllaDB against the real scylladb/scylla:2026.3.6 image (native arm64/amd64). Skipped unless VGATE_DOCKER_TESTS=1;
 * container `m7db-scylladb` is removed in `finally`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import cassandraDriver from 'cassandra-driver';
import { scylladb } from '../env/catalog/scylladb.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { WriteRefused, guardDependency } from '../http/write-guard.ts';
import { CassandraDb } from './cassandra.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const CONTAINER = 'm7db-scylladb';

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

async function until(what: string, seconds: number, probe: () => boolean): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

describe('scylladb on the real image', { skip: !RUN_DOCKER }, () => {
  it('boots via the kind definition, creates keyspace + runs init.cql, preserves CQL types and enforces read-only', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'vgate-m7db-scylladb-'));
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
      );`,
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
      const mounts = Object.entries(scylladb.mounts!(ctx)).flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]);
      const cmd = scylladb.command!(ctx);
      const startedAt = Date.now();
      const run = docker(
        'run',
        '-d',
        '--name',
        CONTAINER,
        '-p',
        '127.0.0.1:0:9042',
        ...mounts,
        scylladb.defaultImage,
        ...cmd,
      );
      assert.equal(run.status, 0, run.stderr);
      const port = Number(docker('port', CONTAINER, '9042/tcp').stdout.trim().split('\n')[0].split(':').pop());
      assert.ok(port > 0);

      const { exec } = scylladb.health as { exec: string[] };
      await until(
        'scylladb health check',
        scylladb.healthTimeout ?? 180,
        () => docker('exec', CONTAINER, ...exec).status === 0,
      );
      console.log(`[m7db-scylladb] healthy in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

      for (const setupCmd of scylladb.setup!(ctx)) {
        const res = docker('exec', CONTAINER, ...setupCmd);
        assert.equal(res.status, 0, `setup failed: ${res.stdout}\n${res.stderr}`);
      }

      // A broken init file must fail the setup (cqlsh -f exits non-zero), never half-build a schema silently.
      docker(
        'exec',
        '-u',
        'root',
        CONTAINER,
        'sh',
        '-c',
        "mkdir -p /vgate/init && printf 'CREATE TABLE broken (' > /vgate/init/bad.cql",
      );
      const badSetup = scylladb.setup!({ ...ctx, options: { ...ctx.options, init: join(tmp, 'bad.cql') } });
      assert.notEqual(docker('exec', CONTAINER, ...badSetup[1]).status, 0, 'a CQL error in init fails setup');

      ctx.external.ports.main = port;
      const exported = scylladb.exports(ctx.external, ctx);

      // Write as an app would through a second plain cassandra-driver Client.
      const eventId = '550e8400-e29b-41d4-a716-446655440001';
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
            'fictional-buyer-grace',
          ],
          { prepare: true },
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
      assert.equal(row.seq, '9007199254740993');
      assert.equal(row.big_counter, '123456789012345678901234567890');
      assert.equal(row.amount, '125000.50');
      assert.equal(row.occurred_at, '2026-12-31T23:59:59.999Z');
      assert.equal(row.customer, 'fictional-buyer-grace');
      assert.equal(await db.count('SELECT event_id FROM shop_events WHERE event_id = ?', [eventId]), 1);

      const expected = await db.expect('SELECT event_id FROM shop_events WHERE event_id = ?', [eventId], {
        timeoutMs: 5_000,
      });
      assert.equal(expected.length, 1);

      // Shared-environment read-only refusal.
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
      } finally {
        await roNoGuard.close();
      }
      assert.equal(
        (await roDb.one('SELECT event_id FROM shop_events WHERE event_id = ?', [eventId])).event_id,
        eventId,
      );
      if (process.env.VGATE_BUN_PROBE) {
        // The standalone binary (bun build --compile) must carry the helper: run a compiled probe against this container.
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
