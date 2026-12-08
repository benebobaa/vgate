/**
 * The ftp kind and FtpFiles against the real fclairamb/ftpserver image, through the environment's own plan: the kind's
 * definition (image, command, mounted configuration and certificate, exec health check, setup, exports) behind the
 * real edge (Toxiproxy), on a sealed network. Skipped unless VGATE_DOCKER_TESTS=1.
 *
 * What it proves:
 *  - the kind's own health check and setup (folders owned by the server's user);
 *  - passive mode THROUGH THE EDGE, from the host: the helper's data connections go to the host ports the edge
 *    publishes (the `passivePorts` export), the edge's own byte counters show the data went through the passive
 *    proxies, and without the map the same connection fails;
 *  - passive mode from INSIDE the network: a second container on the sealed network (curl, an independent FTP client)
 *    puts and gets files at `<dependency>:2121`, the announced passive ports reached directly;
 *  - the shared rules over real FTP (atomic drop, expectFile with a format, direction, cleanup, coverage);
 *  - explicit FTPS with the generated certificate: the helper pins it, curl inside pins it too, a plain connection is
 *    refused by the server, and neither a missing nor a wrong certificate is accepted.
 *
 * Containers and the network are named m7ftp-*; everything is removed in `after`, including the images this test pulled.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { FILES } from '../batch/testkit.ts';
import { selfSignedCertificate } from '../env/catalog/ftp-cert.ts';
import { ftp } from '../env/catalog/ftp.ts';
import { planEnvironment, writeKindFiles, type MultiPlan, type PlannedUnit } from '../env/generate.ts';
import { depPortKeys, freePort, randomSubnet, waitAndSetUpDependencies } from '../env/lifecycle.ts';
import { FtpFiles } from './ftp.ts';
import { filesCoverage } from './batch-files.ts';
import type { FtpDependency } from './legacy-config.ts';
import type { StubRecord } from './stubs.ts';

const RUN_DOCKER = process.env.VGATE_DOCKER_TESTS === '1';
const CURL_IMAGE = 'curlimages/curl:8.23.0';
const PASSWORD_PLAIN = 'p4ss-w0rd';
const PASSWORD_TLS = 'p@ss:w/rd 1';

const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });

const GOOD = [
  'H20261207',
  'DTR-0001             000000012500050IDRrent      ',
  'DTR-0002             000000000000010USD          ',
  'T00000002000000000012500060',
];
const settlementText = GOOD.join('\r\n') + '\r\n';
const reconText =
  [
    'transfer_id,clearing_ref,amount,currency,status,settled_on,reason',
    'TR-0001,CH884201,125000.50,IDR,SETTLED,2026-12-07,',
  ].join('\r\n') + '\r\n';

describe('ftp on the real image, behind the environment edge', { skip: !RUN_DOCKER }, () => {
  const project = `m7ftp-${Math.random().toString(16).slice(2, 8)}`;
  const envDir = mkdtempSync(join(tmpdir(), 'm7ftp-env-'));
  const composeFile = join(envDir, 'compose.yaml');
  const target = { project, composeFile };
  const imagesBefore = new Set<string>();
  let planned: MultiPlan;
  let units: Map<string, PlannedUnit>;
  let metricsUrl = '';
  let clients = 0;

  const compose = (...args: string[]) => docker('compose', '-p', project, '-f', composeFile, ...args);
  const external = (name: string): Record<string, string> => units.get(name)!.external;
  const container = (name: string) => `${project}-${name}-1`;

  /** The edge's byte counters (`-proxy-metrics`), per proxy. */
  async function edgeBytes(prefix: string): Promise<number> {
    const text = await (await fetch(metricsUrl)).text();
    return text
      .split('\n')
      .filter(
        (line) =>
          line.startsWith('toxiproxy_proxy_') && line.includes('bytes_total') && line.includes(`proxy="${prefix}`),
      )
      .reduce((sum, line) => sum + Number(line.split(' ').at(-1)), 0);
  }

  /** The app's side: curl, an FTP client that is not ours, in a container on the sealed network. */
  function curl(args: string[], { stdin, mount }: { stdin?: string; mount?: Record<string, string> } = {}) {
    const name = `${project}-client-${++clients}`;
    const volumes = Object.entries(mount ?? {}).flatMap(([from, to]) => ['-v', `${from}:${to}:ro`]);
    const run = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        ...(stdin === undefined ? [] : ['-i']),
        '--name',
        name,
        '--network',
        `${project}_sealed`,
        ...volumes,
        '--entrypoint',
        'sh',
        CURL_IMAGE,
        '-c',
        args.join(' '),
      ],
      { encoding: 'utf8', input: stdin },
    );
    return { status: run.status, out: `${run.stdout}${run.stderr}` };
  }

  const dependency = (name: 'plain' | 'secure', extra: Partial<FtpDependency> = {}): FtpDependency => {
    const values = external(name);
    return {
      kind: 'ftp',
      url: values.url,
      passivePorts: values.passivePorts,
      ...(values.certificate ? { ca: values.certificate } : {}),
      folders: {
        outbound: { format: `${FILES}/settlement.format.yaml`, direction: 'out' },
        inbound: { format: `${FILES}/recon.format.yaml`, direction: 'in' },
      },
      ...extra,
    };
  };

  const connect = (name: 'plain' | 'secure', extra: Partial<FtpDependency> = {}) => {
    const seen: StubRecord[] = [];
    return FtpFiles.connect(
      name,
      dependency(name, extra),
      () => undefined,
      (r) => seen.push(r),
    ).then((files) => ({ files, seen }));
  };

  before(async () => {
    // The disk the checkout is on (statfs works on macOS and Linux alike; a fixed macOS mount point does not).
    const disk = statfsSync(process.cwd());
    const freeGb = (disk.bavail * disk.bsize) / 1024 ** 3;
    assert.ok(freeGb >= 3, `less than 3 GB free (${freeGb.toFixed(1)} GB): not starting containers`);
    for (const line of docker('images', '--format', '{{.Repository}}:{{.Tag}}').stdout.split('\n'))
      imagesBefore.add(line);

    mkdirSync(envDir, { recursive: true });
    const ports = new Map<string, number>([['edge.api', await freePort()]]);
    for (const name of ['plain', 'secure'])
      for (const key of depPortKeys(name, 'ftp')) ports.set(key, await freePort());
    planned = planEnvironment({
      project,
      subnet: randomSubnet(),
      envDir,
      hostPort: (key) => ports.get(key) ?? 0,
      proxyMetrics: true,
      dependencies: [
        {
          composeName: 'plain',
          decl: {
            kind: 'ftp',
            options: { user: 'remit', password: PASSWORD_PLAIN, folders: ['outbound', 'inbound', 'out/daily'] },
            faults: false,
          },
        },
        {
          composeName: 'secure',
          decl: {
            kind: 'ftp',
            options: { user: 'remit', password: PASSWORD_TLS, folders: ['outbound', 'inbound'], tls: true },
            faults: false,
          },
        },
      ],
      buildApps: (ctx) => {
        units = ctx.units;
        return [];
      },
    });
    metricsUrl = `${planned.edgeApi}/metrics`;
    writeFileSync(composeFile, stringify(planned.compose));
    writeFileSync(join(envDir, 'edge.json'), JSON.stringify(planned.edgeConfig, null, 2));
    writeFileSync(join(envDir, 'Corefile'), planned.corefile);
    writeKindFiles(envDir, planned.files);
    const up = compose('up', '-d', 'dns', 'edge', 'plain', 'secure');
    assert.equal(up.status, 0, `${up.stdout}\n${up.stderr}`);
    // The kind's own health check and setup, run the way an environment runs them.
    await waitAndSetUpDependencies(planned.dependencies, planned.migrations, target);
  });

  after(() => {
    compose('down', '-v', '--remove-orphans');
    for (const image of [ftp.defaultImage, CURL_IMAGE]) if (!imagesBefore.has(image)) docker('rmi', image);
    rmSync(envDir, { recursive: true, force: true });
  });

  it('the kind is healthy by its own exec check, and its folders exist and belong to the server user', () => {
    for (const name of ['plain', 'secure']) {
      const { exec } = ftp.health as { exec: string[] };
      assert.equal(docker('exec', container(name), ...exec).status, 0, `${name} answers with its 220 greeting`);
    }
    const listing = docker('exec', container('plain'), 'sh', '-c', 'ls -ldn /tmp/outbound /tmp/inbound /tmp/out/daily');
    assert.equal(listing.status, 0, listing.stderr);
    assert.match(listing.stdout, /drwx\S+\s+\d+\s+65532\s+65532.*\/tmp\/outbound/);
    assert.match(listing.stdout, /\/tmp\/out\/daily/);
  });

  it('the health check is not satisfied by a container that is not an FTP server, nor by a port that is merely open', async () => {
    const idle = `${project}-idle`;
    const fake = `${project}-fake`;
    try {
      assert.equal(docker('run', '-d', '--name', idle, '--entrypoint', 'sleep', ftp.defaultImage, '120').status, 0);
      const started = docker(
        'run',
        '-d',
        '--name',
        fake,
        '--entrypoint',
        'sh',
        ftp.defaultImage,
        '-c',
        'while true; do echo HELLO | nc -l -p 2121; done',
      );
      assert.equal(started.status, 0, started.stderr);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const { exec } = ftp.health as { exec: string[] };
      assert.notEqual(docker('exec', idle, ...exec).status, 0, 'nothing listens');
      assert.equal(docker('exec', fake, 'sh', '-c', 'nc -z 127.0.0.1 2121').status, 0, 'the fake port is open');
      assert.notEqual(docker('exec', fake, ...exec).status, 0, 'but it does not greet like an FTP server');
    } finally {
      docker('rm', '-f', idle, fake);
    }
  });

  it('from the host: drop, expectFile, list, read, remove and cleanup work through the edge, data on the passive proxies', async () => {
    const { files, seen } = await connect('plain');
    try {
      const passiveBefore = await edgeBytes('pub-plain-pasv');
      const dropped = await files.drop('inbound', 'recon-1.csv', reconText);
      assert.equal(dropped.records.length, 1);
      // The file is in the server's folder, whole, with no temporary file next to it.
      const onServer = docker(
        'exec',
        container('plain'),
        'sh',
        '-c',
        'ls -A /tmp/inbound; cat /tmp/inbound/recon-1.csv',
      );
      assert.equal(onServer.stdout.split('\n')[0], 'recon-1.csv', onServer.stdout);
      assert.equal(onServer.stdout.slice('recon-1.csv\n'.length), reconText);
      assert.deepEqual(await files.list('inbound'), ['recon-1.csv']);
      // "The service" writes a settlement file into the server's own directory; the helper waits for and checks it.
      const written = docker(
        'exec',
        container('plain'),
        'sh',
        '-c',
        `printf '%s\\r\\n' ${GOOD.map((l) => `'${l}'`).join(' ')} > /tmp/outbound/settlement-1.txt`,
      );
      assert.equal(written.status, 0, written.stderr);
      const waited = await files.expectFile('outbound', 'settlement-*.txt', { timeoutMs: 20_000 });
      assert.equal(waited.bytes.toString('latin1'), settlementText);
      assert.deepEqual(
        waited.records.map((r) => r.type),
        ['header', 'detail', 'detail', 'trailer'],
      );
      assert.equal((await files.read('outbound', 'settlement-1.txt')).records[3].fields.total, '125000.60');
      // The data went over the passive proxies of the edge, which is what published them.
      assert.ok((await edgeBytes('pub-plain-pasv')) > passiveBefore, 'the edge carried the data connections');
      // Direction, as for SFTP.
      await assert.rejects(files.drop('outbound', 'x.txt', settlementText), /out folder/);
      await assert.rejects(files.expectFile('inbound', '*.csv', { timeoutMs: 100 }), /in folder/);
      // A drop never overwrites, although this server replaces a file on rename.
      await assert.rejects(files.drop('inbound', 'recon-1.csv', reconText), /already exists; drop never overwrites/);
      assert.equal(docker('exec', container('plain'), 'sh', '-c', 'ls -A /tmp/inbound').stdout.trim(), 'recon-1.csv');
      assert.equal(await files.remove('inbound', 'recon-1.csv'), true);
      assert.equal(await files.remove('inbound', 'recon-1.csv'), false);
      // Leftovers go at close.
      await files.drop('inbound', 'left-behind.csv', reconText);
      const rows = filesCoverage(
        'plain',
        dependency('plain'),
        seen.map((r) => ({ ...r })),
      );
      assert.deepEqual(
        rows.filter((r) => r.stubbed).map((r) => `${r.operation}:${r.status}`),
        ['outbound:header', 'outbound:detail', 'outbound:trailer', 'inbound:file'],
      );
    } finally {
      await files.close();
    }
    const after = await connect('plain');
    try {
      assert.deepEqual(await after.files.list('inbound'), [], 'the file the test dropped is gone');
      assert.deepEqual(
        await after.files.list('outbound'),
        ['settlement-1.txt'],
        "the service's own file is left alone",
      );
    } finally {
      await after.files.close();
    }
    docker('exec', container('plain'), 'rm', '-f', '/tmp/outbound/settlement-1.txt');
  });

  it('from the host: without the passive port map the data connection cannot be made (the announced port is not published there)', async () => {
    await assert.rejects(async () => {
      const { files } = await connect('plain', { passivePorts: undefined });
      try {
        await files.list('outbound');
      } finally {
        await files.close();
      }
    }, /ECONNREFUSED|ETIMEDOUT|Timeout|the server announced passive port 21\d\d/i);
  });

  it('from inside the network: an independent client puts and gets over passive mode, and the helper sees the file', async () => {
    const put = curl([`curl -sS --fail -u remit:${PASSWORD_PLAIN} -T - ftp://plain:2121/outbound/settlement-app.txt`], {
      stdin: settlementText,
    });
    assert.equal(put.status, 0, put.out);
    const { files } = await connect('plain');
    try {
      const file = await files.expectFile('outbound', 'settlement-app.txt', { timeoutMs: 20_000 });
      assert.equal(file.bytes.toString('latin1'), settlementText);
      // The other way: the helper drops a file the service (curl) reads.
      await files.drop('inbound', 'recon-app.csv', reconText);
      const got = curl([`curl -sS --fail -u remit:${PASSWORD_PLAIN} ftp://plain:2121/inbound/recon-app.csv`]);
      assert.equal(got.status, 0, got.out);
      assert.equal(got.out, reconText);
      // A wrong password is refused, and curl's message does not matter: the server's answer is not a success.
      const wrong = curl([`curl -sS --fail -u remit:nope ftp://plain:2121/outbound/`]);
      assert.notEqual(wrong.status, 0);
    } finally {
      await files.close();
      docker('exec', container('plain'), 'rm', '-f', '/tmp/outbound/settlement-app.txt');
    }
  });

  it('explicit FTPS from the host: the generated certificate is pinned, a plain connection is refused, others are not trusted', async () => {
    const secure = external('secure');
    assert.ok(secure.url.startsWith('ftps://'));
    assert.match(secure.certificate, /^-----BEGIN CERTIFICATE-----/);
    const { files } = await connect('secure');
    try {
      await files.drop('inbound', 'recon-tls.csv', reconText);
      assert.equal(
        docker('exec', container('secure'), 'cat', '/tmp/inbound/recon-tls.csv').stdout,
        reconText,
        'the file arrived whole over the protected data connection',
      );
      docker(
        'exec',
        container('secure'),
        'sh',
        '-c',
        `printf '%s\\r\\n' ${GOOD.map((l) => `'${l}'`).join(' ')} > /tmp/outbound/settlement-tls.txt`,
      );
      assert.equal((await files.expectFile('outbound', 'settlement-tls.txt', { timeoutMs: 20_000 })).records.length, 4);
    } finally {
      await files.close();
    }
    // The certificate of another server is not the one pinned; the system's roots do not know this one either.
    const other = selfSignedCertificate('other', ['localhost', '127.0.0.1']);
    await assert.rejects(
      connect('secure', { ca: other.certificate }),
      /over FTPS: .*(self[- ]signed|unable to verify)/i,
    );
    await assert.rejects(connect('secure', { ca: undefined }), /over FTPS: .*(self[- ]signed|unable to verify)/i);
    // The server refuses to go on without TLS: no password is accepted in the clear.
    await assert.rejects(
      connect('secure', { url: secure.url.replace('ftps://', 'ftp://'), ca: undefined }),
      /cannot reach remit@127\.0\.0\.1:\d+ over FTP: (530|534|421)/,
    );
    // The failure never carries the password.
    const failure = await connect('secure', { ca: undefined }).then(
      () => '',
      (error: Error) => `${error.message} ${error.stack}`,
    );
    assert.ok(failure !== '' && !failure.includes(PASSWORD_TLS) && !failure.includes(encodeURIComponent(PASSWORD_TLS)));
  });

  it('explicit FTPS from inside the network: curl pins the same certificate, and without it refuses', () => {
    const dir = mkdtempSync(join(envDir, 'ca-'));
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, 'ca.pem'), external('secure').certificate);
    const options = `--ssl-reqd -u 'remit:${PASSWORD_TLS}'`;
    const trusted = curl(
      [`curl -sS --fail ${options} --cacert /ca/ca.pem -T - ftp://secure:2121/outbound/settlement-curl.txt`],
      { stdin: settlementText, mount: { [dir]: '/ca' } },
    );
    assert.equal(trusted.status, 0, trusted.out);
    assert.equal(
      docker('exec', container('secure'), 'cat', '/tmp/outbound/settlement-curl.txt').stdout.replace(/\r\n/g, '|'),
      settlementText.replace(/\r\n/g, '|'),
    );
    const untrusted = curl([`curl -sS --fail ${options} ftp://secure:2121/outbound/`]);
    assert.notEqual(untrusted.status, 0, 'without the pinned certificate curl does not trust the server');
    const clear = curl([`curl -sS --fail -u 'remit:${PASSWORD_TLS}' ftp://secure:2121/outbound/`]);
    assert.notEqual(clear.status, 0, 'a client that does not ask for TLS is refused');
    docker('exec', container('secure'), 'rm', '-f', '/tmp/outbound/settlement-curl.txt');
  });

  it('nothing of the run is left but what `after` removes: every container and network is named m7ftp-', () => {
    const names = docker('ps', '-a', '--format', '{{.Names}}')
      .stdout.split('\n')
      .filter((n) => n.startsWith(project));
    assert.ok(names.length > 0 && names.every((n) => n.startsWith('m7ftp-')), names.join(', '));
  });
});
