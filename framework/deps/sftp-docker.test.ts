/**
 * The sftp kind and SftpFiles against the real linuxserver/openssh-server image. Skipped unless VGATE_DOCKER_TESTS=1;
 * the container (m6fi-sftp) is removed in `finally`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { FILES } from '../batch/testkit.ts';
import { sftp } from '../env/catalog/sftp.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { SftpFiles, filesCoverage } from './sftp.ts';
import { Client } from './sftp-ssh2.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const CONTAINER = 'm6fi-sftp';

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

async function until(what: string, seconds: number, probe: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** The kind's own health check, run the way the environment runs it: inside the container. */
const healthy = (container: string): boolean => {
  const { exec } = sftp.health as { exec: string[] };
  return docker('exec', container, ...exec).status === 0;
};

const RECORDS = [
  { type: 'header', fileDate: '20261207' },
  { type: 'detail', transferId: 'TR-0001', amount: '125000.50', currency: 'IDR', memo: 'rent' },
  { type: 'trailer', count: '1', total: '125000.50' },
];

describe('sftp on the real image', { skip: !RUN_DOCKER }, () => {
  it('creates the folders owned by the user, and drop, list, expectFile, read and remove work through real sshd', async () => {
    const ctx: KindContext = {
      name: CONTAINER,
      options: { user: 'remit', password: 'p@ss:w/rd 1', folders: ['outbound', 'inbound', 'out/daily'] },
      internal: { host: CONTAINER, ports: { main: 2222 } },
      external: { host: '127.0.0.1', ports: { main: 0 } },
    };
    docker('rm', '-f', CONTAINER);
    let files: SftpFiles | undefined;
    try {
      const env = Object.entries(sftp.environment!(ctx)).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
      const run = docker('run', '-d', '--name', CONTAINER, '-p', '127.0.0.1:0:2222', ...env, sftp.defaultImage);
      assert.equal(run.status, 0, run.stderr);
      const mapped = docker('port', CONTAINER, '2222/tcp').stdout.trim().split('\n')[0];
      const port = Number(mapped.split(':').pop());
      assert.ok(port > 0, `no mapped port in ${JSON.stringify(mapped)}`);
      await until('sshd (the kind health check)', 90, () => Promise.resolve(healthy(CONTAINER)));
      for (const command of sftp.setup!(ctx))
        await until(`setup ${command[0]}`, 30, () =>
          Promise.resolve(docker('exec', CONTAINER, ...command).status === 0),
        );
      ctx.external.ports.main = port;
      const { url } = sftp.exports(ctx.external, ctx);
      const dependency = {
        kind: 'sftp' as const,
        url,
        folders: {
          outbound: { format: `${FILES}/settlement.format.yaml` },
          inbound: { format: `${FILES}/recon.format.yaml` },
          'out/daily': { format: `${FILES}/settlement.format.yaml` },
          ghost: { format: `${FILES}/settlement.format.yaml` },
        },
      };
      const seen: { operation: string; status: string | number }[] = [];
      files = await SftpFiles.connect(
        'drop',
        dependency,
        () => undefined,
        (r) => seen.push(r),
      );

      // The folders exist and belong to the user (uid 1000), as the image's home is /config.
      const client = new Client();
      await new Promise<void>((resolve, reject) => {
        client.on('ready', resolve).on('error', reject);
        client.connect({ host: '127.0.0.1', port, username: 'remit', password: 'p@ss:w/rd 1' });
      });
      const owner = await new Promise<number[]>((resolve, reject) =>
        client.sftp((error, sftpSession) => {
          if (error) return reject(error);
          const ids: number[] = [];
          const stat = (path: string) =>
            new Promise<void>((done, fail) =>
              sftpSession.stat(path, (e, stats) => (e ? fail(e) : (ids.push(stats.uid), done()))),
            );
          void Promise.all(['outbound', 'inbound', 'out/daily', 'out'].map(stat)).then(() => resolve(ids), reject);
        }),
      );
      client.end();
      assert.deepEqual(owner, [1000, 1000, 1000, 1000]);

      const dropped = await files.drop('outbound', 'settlement-1.txt', RECORDS);
      assert.equal(dropped.records.length, 3);
      await files.drop('out/daily', 'settlement-2.txt', RECORDS);
      assert.deepEqual(await files.list('outbound'), ['settlement-1.txt'], 'the temporary name is gone');
      const waited = await files.expectFile('outbound', 'settlement-*.txt', { timeoutMs: 15_000 });
      assert.deepEqual(waited.bytes, dropped.bytes);
      assert.equal((await files.read('outbound', 'settlement-1.txt')).records[2].fields.total, '125000.50');
      // A real sshd refuses to rename onto an existing name: drop never overwrites there either.
      await assert.rejects(
        files.drop('outbound', 'settlement-1.txt', RECORDS),
        /already exists; drop never overwrites/,
      );
      assert.deepEqual(await files.list('outbound'), ['settlement-1.txt']);
      // A folder the dependency lists but the server lacks fails, rather than creating it.
      await assert.rejects(files.drop('ghost', 'a.txt', RECORDS), /No such file/i);
      assert.equal(await files.remove('outbound', 'settlement-1.txt'), true);
      assert.equal(await files.remove('outbound', 'settlement-1.txt'), false);
      // Leftovers are removed at close.
      await files.drop('outbound', 'left-behind.txt', RECORDS);
      await files.close();
      files = await SftpFiles.connect(
        'drop',
        dependency,
        () => undefined,
        () => undefined,
      );
      assert.deepEqual(await files.list('outbound'), []);
      assert.deepEqual(await files.list('out/daily'), [], 'out/daily is cleaned too');

      const rows = filesCoverage(
        'drop',
        dependency,
        seen.map((r) => ({ dependency: 'drop', ...r })),
      );
      assert.equal(rows.filter((r) => r.operation === 'outbound' && r.stubbed).length, 3);
    } finally {
      await files?.close();
      docker('rm', '-f', CONTAINER);
    }
  });

  it('the health check is not satisfied by a container that is not running sshd, nor by a port that is merely open', async () => {
    const containers = ['m6fi-idle', 'm6fi-fake'];
    for (const name of containers) docker('rm', '-f', name);
    try {
      // sshd never started: nothing listens.
      assert.equal(
        docker('run', '-d', '--name', 'm6fi-idle', '--entrypoint', 'sleep', sftp.defaultImage, '120').status,
        0,
      );
      // Something listens on 2222 and answers, but is not SSH.
      const fake = docker(
        'run',
        '-d',
        '--name',
        'm6fi-fake',
        '--entrypoint',
        'sh',
        sftp.defaultImage,
        '-c',
        'while true; do echo HELLO | nc -l 127.0.0.1 2222; done',
      );
      assert.equal(fake.status, 0, fake.stderr);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      assert.equal(healthy('m6fi-idle'), false);
      assert.equal(docker('exec', 'm6fi-fake', 'sh', '-c', 'nc -z 127.0.0.1 2222').status, 0, 'the fake port is open');
      assert.equal(healthy('m6fi-fake'), false);
    } finally {
      for (const name of containers) docker('rm', '-f', name);
    }
  });
});
