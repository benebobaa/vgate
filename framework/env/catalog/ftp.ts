/**
 * An FTP server (docs/legacy.md, "SFTP, FTP and batch files"): fclairamb/ftpserver, a small Go server, configured by a
 * file vgate writes into the run's environment directory. One user logs in with a password and the folders a service
 * drops files in and picks them up from are directories under the server's root.
 *
 * Options: `user` (default `vgate`), `password` (default `vgate-dev-password`: a fixed value that is only ever
 * reachable inside a disposable environment), `folders` (a list of folders relative to the root, created before the
 * dependency counts as started; nested paths such as `out/daily` are fine) and `tls` (default false). With `tls: true`
 * the server takes explicit FTPS (`AUTH TLS`) and REFUSES a connection that does not use it, with a self-signed
 * certificate generated for the run (framework/env/catalog/ftp-cert.ts). An option that is not listed is an error,
 * so a mistyped `tsl: true` cannot leave a server unencrypted.
 * Exports: `url` (`ftp://user:password@host:port`, `ftps://` with `tls`, credentials URL-encoded), `host`, `port`,
 * `user`, `password`, `passivePorts` and, with `tls`, `certificate` (PEM: the certificate to pin).
 *
 * Passive mode through the edge. A data connection goes to a port the server announces. The server announces its own
 * (a fixed range of ten, 2122-2131, all published), but the edge publishes each of them on the host on a port chosen
 * for the run, so the number the server announces is not the one that reaches it from the host. `passivePorts` is the
 * map, `announced=reachable,...`: the `ftp` test helper reads it (`passivePorts: '{name.passivePorts}'`); inside the
 * environment it is the identity, and the app connects to the announced ports directly. Any other client on the host
 * must apply the same map. The server announces no address in EPSV (the client uses the control connection's), and the
 * helper takes only the port from PASV.
 *
 * Healthy when the server itself greets with its `220` banner on 127.0.0.1 inside the container (not a `tcp` check:
 * in a sealed environment the host port is the edge proxy's, which accepts before the server is up).
 */
import type { DependencyKind, Endpoint, KindContext } from './types.ts';
import { selfSignedCertificate } from './ftp-cert.ts';
import { sftpCredentials, sftpFolders } from './sftp.ts';

const CONTROL = 2121;
/** The passive range: published one by one, so it is the same in every run and small enough to publish. */
const PASSIVE_FIRST = 2122;
const PASSIVE_COUNT = 10;
const PASSIVE_PORTS = Array.from({ length: PASSIVE_COUNT }, (_, i) => PASSIVE_FIRST + i);
const ROOT = '/tmp';
const OPTIONS = new Set(['user', 'password', 'folders', 'tls']);

function tlsOption(ctx: KindContext): boolean {
  for (const key of Object.keys(ctx.options))
    if (!OPTIONS.has(key))
      throw new Error(`${ctx.name}: unknown option ${JSON.stringify(key)} (options: ${[...OPTIONS].join(', ')})`);
  const value = ctx.options.tls;
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new Error(`${ctx.name}: tls must be true or false (or left out for false)`);
  return value;
}

/**
 * The run's certificate, made once per KindContext: generate.ts (and kind-container.ts) hand the same context object to
 * `files`, `mounts` and both `exports`, so the certificate the server presents and the one the tests pin are one. A
 * different context (another run, another plan) gets a certificate of its own, and nothing outlives the context.
 */
const certificates = new WeakMap<KindContext, ReturnType<typeof selfSignedCertificate>>();
function certificateOf(ctx: KindContext) {
  let found = certificates.get(ctx);
  if (!found) {
    const names = [...new Set([ctx.name, 'localhost', ctx.internal.host, ctx.external.host])];
    found = selfSignedCertificate(`vgate ftp ${ctx.name}`, names);
    certificates.set(ctx, found);
  }
  return found;
}

/**
 * FTP cannot sit behind a fault proxy. `faults: true` (or a journey wiring) gives the app the edge as the dependency's
 * host, with a proxy on the control port only: a client's data connection goes to that host on the announced passive
 * port (EPSV always, PASV in clients that reuse the control host), where nothing listens. Refused at plan time, rather
 * than leaving an app whose listings and transfers hang.
 */
function refuseEdge(ctx: KindContext): void {
  if (ctx.internal.host === 'edge')
    throw new Error(
      `${ctx.name}: faults on FTP would cut the data connections (the edge proxies only the control port, so the app's data connections to the edge's passive ports would reach nothing); FTP faults are not supported: remove faults: true`,
    );
}

function directory(ctx: KindContext): string {
  if (!ctx.envDir) throw new Error(`${ctx.name}: the ftp kind writes its configuration into the environment directory`);
  return `${ctx.envDir}/${ctx.name}`;
}

export const ftp: DependencyKind = {
  kind: 'ftp',
  defaultImage: 'fclairamb/ftpserver:0.16.8-alpine',
  // `main` first: it is the port a fault proxy stands in front of.
  ports: { main: CONTROL, ...Object.fromEntries(PASSIVE_PORTS.map((port, i) => [`pasv${i}`, port])) },
  command: () => ['-conf', '/app/ftpserver.json'],
  files: (ctx) => {
    refuseEdge(ctx);
    const { user, password } = sftpCredentials(ctx);
    const secure = tlsOption(ctx);
    const config = {
      version: 1,
      listen_address: `0.0.0.0:${CONTROL}`,
      passive_transfer_port_range: { start: PASSIVE_FIRST, end: PASSIVE_FIRST + PASSIVE_COUNT - 1 },
      accesses: [{ user, pass: password, fs: 'os', params: { basePath: ROOT } }],
      ...(secure
        ? {
            tls: { server_cert: { cert: '/app/tls/server.crt', key: '/app/tls/server.key' } },
            tls_required: 'MandatoryEncryption',
          }
        : {}),
    };
    return {
      'ftpserver.json': `${JSON.stringify(config, null, 2)}\n`,
      ...(secure ? { 'server.crt': certificateOf(ctx).certificate, 'server.key': certificateOf(ctx).privateKey } : {}),
    };
  },
  mounts: (ctx) => {
    const dir = directory(ctx);
    return {
      [`${dir}/ftpserver.json`]: '/app/ftpserver.json',
      ...(tlsOption(ctx)
        ? { [`${dir}/server.crt`]: '/app/tls/server.crt', [`${dir}/server.key`]: '/app/tls/server.key' }
        : {}),
    };
  },
  health: {
    exec: ['sh', '-c', `echo QUIT | nc -w 3 127.0.0.1 ${CONTROL} | head -c 3 | grep -q '^220'`],
  },
  healthTimeout: 60,
  setup: (ctx) => {
    refuseEdge(ctx);
    sftpCredentials(ctx);
    tlsOption(ctx);
    const folders = sftpFolders(ctx);
    if (folders.length === 0) return [];
    // Idempotent, as every setup command must be: it is retried until it succeeds. Runs as the image's own user, which
    // owns the server's root.
    return [['sh', '-c', `for d in "$@"; do mkdir -p "${ROOT}/$d" || exit 1; done`, 'sh', ...folders]];
  },
  exports: (endpoint: Endpoint, ctx: KindContext) => {
    refuseEdge(ctx);
    const { user, password } = sftpCredentials(ctx);
    const secure = tlsOption(ctx);
    const port = String(endpoint.ports.main);
    return {
      url: `${secure ? 'ftps' : 'ftp'}://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${endpoint.host}:${port}`,
      host: endpoint.host,
      port,
      user,
      password,
      passivePorts: PASSIVE_PORTS.map((announced, i) => `${announced}=${endpoint.ports[`pasv${i}`]}`).join(','),
      ...(secure ? { certificate: certificateOf(ctx).certificate } : {}),
    };
  },
};
