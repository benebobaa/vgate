/**
 * An SFTP server (docs/legacy.md, "SFTP and batch files"): linuxserver/openssh-server with one user who logs in with a
 * password, and the folders a service drops files in and picks them up from.
 *
 * Options: `user` (default `vgate`), `password` (default `vgate-dev-password`: a fixed value that is only ever
 * reachable inside a disposable environment), `folders` (a list of folders relative to the user's home, created
 * and owned by the user before the dependency counts as started; nested paths such as `out/daily` are fine).
 * Exports: `url` (`sftp://user:password@host:port`, credentials URL-encoded), `host`, `port`, `user`, `password`.
 *
 * The image's home for the user is /config, where an SFTP session starts. Folders are made by setup commands, which
 * run as root once sshd answers, not by an init script in /custom-cont-init.d: the image runs those only when the
 * file is executable and silently skips it otherwise, and vgate writes files without the executable bit.
 */
import { hasControl } from '../../batch/values.ts';
import type { DependencyKind, KindContext } from './types.ts';

/** The user's id and group in the container (the image's PUID and PGID), the owner of the folders. */
const OWNER = '1000:1000';
const HOME = '/config';
const USER = /^[a-z_][a-z0-9_-]{0,31}$/;

/** An option that is either left out (the default) or a non-empty string: never silently replaced by the default. */
function text(ctx: KindContext, key: string, fallback: string): string {
  const value = ctx.options[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value === '')
    throw new Error(`${ctx.name}: ${key} must be a non-empty string (or left out for the default)`);
  return value;
}

export function sftpCredentials(ctx: KindContext): { user: string; password: string } {
  const user = text(ctx, 'user', 'vgate');
  const password = text(ctx, 'password', 'vgate-dev-password');
  if (!USER.test(user))
    throw new Error(
      `${ctx.name}: user ${JSON.stringify(user)} must be a lower-case Unix user name (letters, digits, _ and -)`,
    );
  if (user === 'root') throw new Error(`${ctx.name}: user root is the administrator; name an application user`);
  if (hasControl(password)) throw new Error(`${ctx.name}: the password may not contain control characters`);
  return { user, password };
}

/** The folders option: relative paths of plain names, each once. */
export function sftpFolders(ctx: KindContext): string[] {
  const value = ctx.options.folders;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((folder) => typeof folder !== 'string'))
    throw new Error(`${ctx.name}: folders must be a list of folder names`);
  const folders = value as string[];
  for (const folder of folders) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(folder) || folder.split('/').includes('..'))
      throw new Error(
        `${ctx.name}: folder ${JSON.stringify(folder)} must be a relative path of plain names (letters, digits, . _ -; no leading dot, no ..)`,
      );
  }
  if (new Set(folders).size !== folders.length) throw new Error(`${ctx.name}: folders lists a folder twice`);
  return folders;
}

export const sftp: DependencyKind = {
  kind: 'sftp',
  defaultImage: 'linuxserver/openssh-server:10.3_p1-r2-ls245',
  ports: { main: 2222 },
  environment: (ctx) => {
    const { user, password } = sftpCredentials(ctx);
    return {
      PUID: OWNER.split(':')[0],
      PGID: OWNER.split(':')[1],
      USER_NAME: user,
      USER_PASSWORD: password,
      PASSWORD_ACCESS: 'true',
    };
  },
  // Inside the container, not `tcp` from the host: in a sealed environment the host port is the edge proxy's, which
  // accepts before sshd is up. Only sshd itself answers with its `SSH-` banner on 127.0.0.1:2222 (bash, timeout and
  // grep are in the pinned image; busybox's ash has no /dev/tcp, so bash).
  health: {
    exec: ['bash', '-c', "timeout 3 bash -c 'head -c 4 < /dev/tcp/127.0.0.1/2222' | grep -q '^SSH-'"],
  },
  healthTimeout: 90,
  setup: (ctx) => {
    const folders = sftpFolders(ctx);
    if (folders.length === 0) return [];
    // Idempotent, as every setup command must be: it is retried until it succeeds. The first path component is chowned
    // recursively so nested folders belong to the user too.
    return [
      [
        'sh',
        '-c',
        `for d in "$@"; do mkdir -p "${HOME}/$d" && chown -R ${OWNER} "${HOME}/\${d%%/*}" || exit 1; done`,
        'sh',
        ...folders,
      ],
    ];
  },
  exports: (endpoint, ctx) => {
    const { user, password } = sftpCredentials(ctx);
    const port = String(endpoint.ports.main);
    return {
      url: `sftp://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${endpoint.host}:${port}`,
      host: endpoint.host,
      port,
      user,
      password,
    };
  },
};
