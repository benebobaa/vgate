/**
 * MariaDB 11.8 LTS. Options: database, user, password (default `app` each; `root` is refused as the application user),
 * rootPassword (default `root`), `init: file.sql` (run by the image on first start, before it accepts TCP).
 *
 * The InnoDB buffer pool is capped at 64 MB so several dependencies fit comfortably on a 6-7 GB CI runner.
 */
import { basename } from 'node:path';
import type { DependencyKind, KindContext } from './types.ts';

const ALLOWED_OPTIONS = new Set(['database', 'user', 'password', 'rootPassword', 'init', 'migrate']);

function rejectUnknownOptions(ctx: KindContext): void {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) throw new Error(`${ctx.name}: unknown option(s) ${unknown.join(', ')}`);
}

function text(ctx: KindContext, key: string, fallback: string): string {
  const value = ctx.options[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value === '')
    throw new Error(`${ctx.name}: ${key} must be a non-empty string (or left out for the default)`);
  if (/[\r\n\0]/.test(value)) throw new Error(`${ctx.name}: ${key} may not contain control characters`);
  return value;
}

export function mariadbCredentials(ctx: KindContext) {
  rejectUnknownOptions(ctx);
  const database = text(ctx, 'database', 'app');
  const user = text(ctx, 'user', 'app');
  const password = text(ctx, 'password', 'app');
  const rootPassword = text(ctx, 'rootPassword', 'root');
  if (user === 'root') throw new Error(`${ctx.name}: user root is the administrator; name an application user`);
  return { database, user, password, rootPassword };
}

function initPath(ctx: KindContext): string | undefined {
  const value = ctx.options.init;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value === '') throw new Error(`${ctx.name}: init must be a non-empty file path`);
  return value;
}

export const mariadb: DependencyKind = {
  kind: 'mariadb',
  defaultImage: 'mariadb:11.8.9',
  ports: { main: 3306 },
  pathOptions: ['init'],
  // Cap InnoDB buffer pool at 64 MB (default is 128 MB) so several dependencies fit on a 7 GB CI runner.
  command: () => ['mariadbd', '--innodb-buffer-pool-size=64M'],
  environment: (ctx) => {
    const c = mariadbCredentials(ctx);
    return {
      MARIADB_DATABASE: c.database,
      MARIADB_USER: c.user,
      MARIADB_PASSWORD: c.password,
      MARIADB_ROOT_PASSWORD: c.rootPassword,
    };
  },
  mounts: (ctx) => {
    rejectUnknownOptions(ctx);
    const seed = initPath(ctx);
    // The image runs *.sql in this directory against MARIADB_DATABASE on its first start.
    return seed ? { [seed]: `/docker-entrypoint-initdb.d/${basename(seed)}` } : {};
  },
  // Over TCP on purpose: while the init scripts run, the image's temporary server listens on the socket only, so a
  // TCP answer means the database, its user and its seed are ready.
  health: {
    exec: ['sh', '-c', 'mariadb-admin ping -h 127.0.0.1 --protocol=TCP -uroot -p"$MARIADB_ROOT_PASSWORD" --silent'],
  },
  healthTimeout: 120,
  exports: (endpoint, ctx) => {
    const c = mariadbCredentials(ctx);
    const port = String(endpoint.ports.main);
    return {
      url: `mysql://${encodeURIComponent(c.user)}:${encodeURIComponent(c.password)}@${endpoint.host}:${port}/${encodeURIComponent(c.database)}`,
      host: endpoint.host,
      port,
      user: c.user,
      password: c.password,
      database: c.database,
    };
  },
};
