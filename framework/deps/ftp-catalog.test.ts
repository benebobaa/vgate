import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { describe, it } from 'node:test';
import { catalogKinds, kindOf } from '../env/catalog/index.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { parseEnvironment } from '../env/declare.ts';
import { plan } from '../env/generate.ts';

const context = (options: Record<string, unknown> = {}, envDir = '/tmp/run-1/env'): KindContext => ({
  name: 'legacy',
  options,
  internal: { host: 'legacy', ports: { ...kindOf('ftp')!.ports } },
  external: {
    host: '127.0.0.1',
    ports: Object.fromEntries(Object.entries(kindOf('ftp')!.ports).map(([name, port]) => [name, port + 50000])),
  },
  envDir,
});
const kind = kindOf('ftp')!;

describe('the ftp catalog kind', () => {
  it('is registered with a pinned image, the control port first and ten passive ports, and an exec health check', () => {
    assert.ok(catalogKinds().includes('ftp'));
    assert.equal(kind.defaultImage, 'fclairamb/ftpserver:0.16.8-alpine');
    assert.deepEqual(Object.keys(kind.ports), ['main', ...Array.from({ length: 10 }, (_, i) => `pasv${i}`)]);
    assert.equal(kind.ports.main, 2121);
    assert.deepEqual(
      Object.values(kind.ports).slice(1),
      Array.from({ length: 10 }, (_, i) => 2122 + i),
    );
    assert.equal(
      kind.published,
      undefined,
      'every port is published: the passive ones are how a data connection gets out',
    );
    // Not `tcp`: the host port is the edge proxy's in a sealed environment, which accepts before the server is up.
    assert.ok('exec' in kind.health, 'health runs inside the container');
    const [shell, flag, script] = kind.health.exec;
    assert.deepEqual([shell, flag], ['sh', '-c']);
    assert.match(script, /nc -w 3 127\.0\.0\.1 2121/);
    assert.match(script, /grep -q '\^220'/, "it waits for the server's own greeting");
    assert.deepEqual(kind.command!(context()), ['-conf', '/app/ftpserver.json']);
  });

  it('configures one password user, the vgate user by default, serving the folders under the server root', () => {
    const config = JSON.parse(kind.files!(context())['ftpserver.json']) as Record<string, unknown>;
    assert.deepEqual(config, {
      version: 1,
      listen_address: '0.0.0.0:2121',
      passive_transfer_port_range: { start: 2122, end: 2131 },
      accesses: [{ user: 'vgate', pass: 'vgate-dev-password', fs: 'os', params: { basePath: '/tmp' } }],
    });
    const custom = JSON.parse(
      kind.files!(context({ user: 'remit', password: 'p@ss:w/rd "q" $x' }))['ftpserver.json'],
    ) as { accesses: Array<{ user: string; pass: string }> };
    assert.deepEqual([custom.accesses[0].user, custom.accesses[0].pass], ['remit', 'p@ss:w/rd "q" $x']);
    assert.deepEqual(Object.keys(kind.files!(context())), ['ftpserver.json'], 'no certificate without tls');
    for (const bad of ['root', 'Remit', 'a b', 'a/b'])
      assert.throws(() => kind.files!(context({ user: bad })), /user/, bad);
    assert.throws(() => kind.files!(context({ password: '' })), /password must be a non-empty string/);
    assert.throws(() => kind.files!(context({ password: 'a\nb' })), /control characters/);
  });

  it('mounts what it wrote, read-only, from the environment directory', () => {
    assert.deepEqual(kind.mounts!(context()), { '/tmp/run-1/env/legacy/ftpserver.json': '/app/ftpserver.json' });
    assert.deepEqual(kind.mounts!(context({ tls: true })), {
      '/tmp/run-1/env/legacy/ftpserver.json': '/app/ftpserver.json',
      '/tmp/run-1/env/legacy/server.crt': '/app/tls/server.crt',
      '/tmp/run-1/env/legacy/server.key': '/app/tls/server.key',
    });
    assert.throws(() => kind.mounts!({ ...context(), envDir: undefined }), /environment directory/);
  });

  it('refuses an unknown option or a tls that is not a boolean, so a typo cannot leave a server unencrypted', () => {
    assert.throws(() => kind.files!(context({ tsl: true })), /unknown option "tsl"/);
    assert.throws(() => kind.exports(context().external, context({ tsl: true })), /unknown option "tsl"/);
    for (const bad of ['true', 1, null, 'yes'])
      assert.throws(() => kind.files!(context({ tls: bad })), /tls must be true or false/, String(bad));
    assert.deepEqual(Object.keys(kind.files!(context({ tls: false }))), ['ftpserver.json']);
  });

  it('tls: explicit FTPS is required, with a certificate that is the one it exports', () => {
    const ctx = context({ tls: true });
    const files = kind.files!(ctx);
    const config = JSON.parse(files['ftpserver.json']) as Record<string, unknown>;
    assert.deepEqual(config.tls, { server_cert: { cert: '/app/tls/server.crt', key: '/app/tls/server.key' } });
    assert.equal(config.tls_required, 'MandatoryEncryption', 'a plain connection is refused, not downgraded to');
    const exported = kind.exports(ctx.external, ctx);
    const inside = kind.exports(ctx.internal, ctx);
    assert.equal(exported.certificate, files['server.crt'], 'the pin is the certificate the server presents');
    assert.equal(inside.certificate, exported.certificate, 'the app and the tests pin the same certificate');
    assert.match(files['server.key'], /^-----BEGIN PRIVATE KEY-----/);
    const cert = new X509Certificate(files['server.crt']);
    assert.equal(cert.ca, false);
    assert.equal(cert.checkHost('legacy'), 'legacy');
    assert.equal(cert.checkHost('localhost'), 'localhost');
    assert.equal(cert.checkIP('127.0.0.1'), '127.0.0.1');
    assert.equal(cert.checkHost('other.example'), undefined);
    assert.ok(cert.verify(cert.publicKey), 'self-signed: signed by its own key');
    assert.ok(new Date(cert.validTo).getTime() - Date.now() < 32 * 24 * 3600 * 1000);
    // Another run, another certificate.
    assert.notEqual(kind.files!(context({ tls: true }, '/tmp/run-2/env'))['server.crt'], files['server.crt']);
  });

  it('the certificate belongs to the context: one per plan, the same for files and exports, never shared by chance', () => {
    const one = context({ tls: true });
    const two = context({ tls: true }); // same environment directory and name, another plan
    assert.equal(kind.files!(one)['server.crt'], kind.files!(one)['server.crt']);
    assert.equal(kind.exports(one.external, one).certificate, kind.files!(one)['server.crt']);
    assert.equal(kind.exports(one.internal, one).certificate, kind.files!(one)['server.crt']);
    assert.notEqual(kind.files!(two)['server.crt'], kind.files!(one)['server.crt']);
  });

  it('refuses faults: the edge proxies the control port only, so an app behind it could not open a data connection', () => {
    const behindEdge: KindContext = {
      ...context(),
      internal: { host: 'edge', ports: { ...kind.ports, main: 30000 } },
    };
    for (const call of [
      () => kind.files!(behindEdge),
      () => kind.exports(behindEdge.internal, behindEdge),
      () => kind.setup!(behindEdge),
    ])
      assert.throws(
        call,
        /faults on FTP would cut the data connections.*FTP faults are not supported: remove faults: true/,
      );
    const decl = parseEnvironment(
      {
        app: { image: 'app:1', port: 8080, health: '/health', env: { FTP_URL: '{legacy.url}' } },
        dependencies: { legacy: { kind: 'ftp', faults: true } },
      },
      { service: '/repo/regression/remit', project: '/repo' },
    )!;
    assert.throws(
      () =>
        plan({
          service: 'remit',
          runId: 'r1',
          decl,
          hostPort: () => 42000,
          subnet: '10.77.3.0/24',
          envDir: '/tmp/env-faults',
        }),
      /legacy: faults on FTP would cut the data connections/,
    );
  });

  it('exports the url with the credentials URL-encoded, the passive map, from both sides', () => {
    const ctx = context({ user: 'remit', password: 'p@ss:w/rd' });
    const outside = kind.exports(ctx.external, ctx);
    assert.equal(outside.url, 'ftp://remit:p%40ss%3Aw%2Frd@127.0.0.1:52121');
    assert.deepEqual(
      [outside.host, outside.port, outside.user, outside.password],
      ['127.0.0.1', '52121', 'remit', 'p@ss:w/rd'],
    );
    assert.equal(new URL(outside.url).password, 'p%40ss%3Aw%2Frd');
    assert.equal(
      outside.passivePorts,
      '2122=52122,2123=52123,2124=52124,2125=52125,2126=52126,2127=52127,2128=52128,2129=52129,2130=52130,2131=52131',
    );
    assert.equal(outside.certificate, undefined);
    const inside = kind.exports(ctx.internal, ctx);
    assert.equal(inside.url, 'ftp://remit:p%40ss%3Aw%2Frd@legacy:2121');
    assert.equal(
      inside.passivePorts.split(',')[0],
      '2122=2122',
      'inside the environment the announced port is the port',
    );
    assert.equal(kind.exports(context({ tls: true }).external, context({ tls: true })).url.slice(0, 7), 'ftps://');
  });

  it('creates the folders with one idempotent setup command, as the image user', () => {
    assert.deepEqual(kind.setup!(context()), []);
    const [command] = kind.setup!(context({ folders: ['outbound', 'inbound', 'out/daily'] }));
    assert.deepEqual(command.slice(0, 2), ['sh', '-c']);
    assert.deepEqual(command.slice(3), ['sh', 'outbound', 'inbound', 'out/daily']);
    assert.match(command[2], /mkdir -p "\/tmp\/\$d"/);
    assert.doesNotMatch(command[2], /chown/, 'the image user already owns its root');
    for (const bad of ['../x', '/abs', '.hidden', 'a/../b', 'a//b', 'a b', 'x/', '', 'a/.b'])
      assert.throws(
        () => kind.setup!(context({ folders: [bad] })),
        /folder .* must be a relative path of plain names/,
        bad,
      );
    assert.throws(() => kind.setup!(context({ folders: ['a', 'a'] })), /lists a folder twice/);
    assert.throws(() => kind.setup!(context({ tls: 'yes' })), /tls must be true or false/);
  });
});

describe('the ftp kind in a planned environment (the edge publishes the passive range)', () => {
  const dirs = { service: '/repo/regression/remit', project: '/repo' };
  const decl = parseEnvironment(
    {
      app: {
        image: 'app:1',
        port: 8080,
        health: '/health',
        env: { FTP_URL: '{legacy.url}', FTP_PASSIVE: '{legacy.passivePorts}', FTP_CA: '{legacy.certificate}' },
      },
      dependencies: { legacy: { kind: 'ftp', options: { folders: ['outbound'], tls: true } } },
    },
    dirs,
  )!;
  const host = new Map<string, number>([
    ['edge.api', 41000],
    ['app', 41001],
    ['legacy.main', 41100],
    ...Array.from({ length: 10 }, (_, i): [string, number] => [`legacy.pasv${i}`, 41200 + i * 3]),
  ]);
  const planned = plan({
    service: 'remit',
    runId: 'r1',
    decl,
    hostPort: (key) => host.get(key) ?? 0,
    subnet: '10.77.3.0/24',
    envDir: '/tmp/env-plan',
  });

  it('publishes the control port and every passive port, each on its own host port through the edge', () => {
    const published = planned.published.filter((p) => p.key.startsWith('legacy.'));
    assert.deepEqual(
      published.map((p) => [p.key, p.hostPort, p.upstream]),
      [
        ['legacy.main', 41100, 'legacy:2121'],
        ...Array.from({ length: 10 }, (_, i): [string, number, string] => [
          `legacy.pasv${i}`,
          41200 + i * 3,
          `legacy:${2122 + i}`,
        ]),
      ],
    );
    const proxies = planned.edgeConfig.filter((proxy) => proxy.upstream.startsWith('legacy:'));
    assert.equal(proxies.length, 11);
    assert.ok(proxies.every((proxy) => proxy.enabled));
  });

  it('gives the tests the map from the announced ports to the published ones, and the app the identity', () => {
    const legacy = planned.external.legacy;
    assert.equal(legacy.url, 'ftps://vgate:vgate-dev-password@127.0.0.1:41100');
    assert.equal(legacy.passivePorts, Array.from({ length: 10 }, (_, i) => `${2122 + i}=${41200 + i * 3}`).join(','));
    assert.equal(planned.appEnv.FTP_URL, 'ftps://vgate:vgate-dev-password@legacy:2121');
    assert.equal(planned.appEnv.FTP_PASSIVE, Array.from({ length: 10 }, (_, i) => `${2122 + i}=${2122 + i}`).join(','));
    assert.equal(planned.appEnv.FTP_CA, legacy.certificate);
    assert.match(planned.appEnv.FTP_CA, /^-----BEGIN CERTIFICATE-----/);
  });

  it('writes the server configuration and certificate for the run, mounted read-only into the container', () => {
    assert.deepEqual(Object.keys(planned.files).sort(), [
      'legacy/ftpserver.json',
      'legacy/server.crt',
      'legacy/server.key',
    ]);
    assert.equal(planned.files['legacy/server.crt'], planned.external.legacy.certificate);
    const service = (planned.compose.services as Record<string, Record<string, unknown>>).legacy;
    assert.equal(service.image, 'fclairamb/ftpserver:0.16.8-alpine');
    assert.deepEqual(service.command, ['-conf', '/app/ftpserver.json']);
    assert.deepEqual(service.volumes, [
      '/tmp/env-plan/legacy/ftpserver.json:/app/ftpserver.json:ro',
      '/tmp/env-plan/legacy/server.crt:/app/tls/server.crt:ro',
      '/tmp/env-plan/legacy/server.key:/app/tls/server.key:ro',
    ]);
    assert.deepEqual(service.networks, ['sealed'], 'the server itself is only on the sealed network');
  });
});
