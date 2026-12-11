/**
 * PostgreSQL. Options: database, user, password (default `app` each); `seed: file.sql` runs once it is healthy.
 *
 * In a `vgate resources` run only (`ctx.measure`) the server preloads `pg_stat_statements` and tracks every statement,
 * nested ones included, so the run can count the statements a workload made (docs/resources.md). That costs a little
 * shared memory and a little CPU per statement in the database container, the same on both sides of the comparison;
 * no other run is changed. The image must ship the contrib modules (the official ones do).
 */
import { basename } from 'node:path';
import { option } from './options.ts';
import type { DependencyKind, KindContext } from './types.ts';

const credentials = (ctx: KindContext) => ({
  database: option(ctx, 'database', 'app'),
  user: option(ctx, 'user', 'app'),
  password: option(ctx, 'password', 'app'),
});

const seedPath = (ctx: KindContext) => (typeof ctx.options.seed === 'string' ? ctx.options.seed : undefined);

export const postgres: DependencyKind = {
  kind: 'postgres',
  defaultImage: 'postgres:17.6-alpine',
  ports: { main: 5432 },
  pathOptions: ['seed'],
  environment: (ctx) => {
    const c = credentials(ctx);
    return { POSTGRES_DB: c.database, POSTGRES_USER: c.user, POSTGRES_PASSWORD: c.password };
  },
  mounts: (ctx) => {
    const seed = seedPath(ctx);
    return seed ? { [seed]: `/vgate/seed/${basename(seed)}` } : {};
  },
  // Over TCP: during its init scripts the server only listens on the socket, so a TCP answer means init is done.
  health: { exec: ['pg_isready', '-h', '127.0.0.1'] },
  command: (ctx) =>
    ctx.measure
      ? [
          'postgres',
          '-c',
          'shared_preload_libraries=pg_stat_statements',
          '-c',
          'pg_stat_statements.track=all',
          '-c',
          'pg_stat_statements.max=10000',
        ]
      : [],
  setup: (ctx) => {
    const c = credentials(ctx);
    const seed = seedPath(ctx);
    // pg_isready answers before the init scripts finish; a real query proves the database is usable.
    const ready = ['psql', '-U', c.user, '-d', c.database, '-v', 'ON_ERROR_STOP=1', '-qc', 'SELECT 1'];
    // Right after readiness (and its migrations): the counter the run reads, before the seed fills the tables.
    const statistics = [
      'psql',
      '-U',
      c.user,
      '-d',
      c.database,
      '-v',
      'ON_ERROR_STOP=1',
      '-qc',
      'CREATE EXTENSION IF NOT EXISTS pg_stat_statements',
    ];
    return [
      ready,
      ...(ctx.measure ? [statistics] : []),
      ...(seed
        ? [['psql', '-U', c.user, '-d', c.database, '-v', 'ON_ERROR_STOP=1', '-qf', `/vgate/seed/${basename(seed)}`]]
        : []),
    ];
  },
  exports: (endpoint, ctx) => {
    const c = credentials(ctx);
    const port = String(endpoint.ports.main);
    return {
      url: `postgres://${c.user}:${c.password}@${endpoint.host}:${port}/${c.database}`,
      host: endpoint.host,
      port,
      user: c.user,
      password: c.password,
      database: c.database,
    };
  },
};
