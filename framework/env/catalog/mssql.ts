/**
 * Microsoft SQL Server (Developer Edition). Starts only with Microsoft's licence accepted (`acceptLicense: true`);
 * vgate never accepts a licence for anyone. Published for amd64 only, so it runs under emulation on arm64 hosts.
 *
 * Options: `acceptLicense: true` (required), `database` (default `app`, created once healthy), `user` (default `app`;
 * `sa` is refused as the application user), `password` (default `VgateApp#2026!`, must meet SQL Server's complexity
 * rule), `saPassword` (default `VgateSa#2026!`, same complexity rule), `init: file.sql` (run once healthy with
 * `sqlcmd -C -b -x`, so a SQL error fails setup and a `$(name)` in the script is not taken for a variable).
 *
 * Memory is capped at 2048 MB (`MSSQL_MEMORY_LIMIT_MB=2048`), the lowest SQL Server allows on Linux, so it fits on a
 * 7 GB CI runner alongside other dependencies.
 */
import { basename } from 'node:path';
import type { DependencyKind, KindContext } from './types.ts';

/** Microsoft SQL Server license terms (Developer / Express / Evaluation). */
export const MSSQL_LICENSE_URL = 'https://aka.ms/useterms';

export const MSSQL_DEFAULT_DATABASE = 'app';
export const MSSQL_DEFAULT_USER = 'app';
export const MSSQL_DEFAULT_PASSWORD = 'VgateApp#2026!';
export const MSSQL_DEFAULT_SA_PASSWORD = 'VgateSa#2026!';

const ALLOWED_OPTIONS = new Set(['acceptLicense', 'database', 'user', 'password', 'saPassword', 'init', 'migrate']);
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SQLCMD = '/opt/mssql-tools18/bin/sqlcmd';

export interface MsSqlKindOptions {
  database: string;
  user: string;
  password: string;
  saPassword: string;
  init?: string;
}

function rejectUnknownOptions(ctx: KindContext): void {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) throw new Error(`${ctx.name}: unknown option(s) ${unknown.join(', ')}`);
}

/** SQL Server requires >= 8 characters containing at least 3 of: upper, lower, digit, symbol. */
export function isComplexSqlServerPassword(password: string): boolean {
  if (password.length < 8 || /[\r\n\0]/.test(password)) return false;
  const classes = [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  return classes >= 3;
}

function readIdentifier(ctx: KindContext, key: 'database' | 'user', fallback: string): string {
  const raw = ctx.options[key];
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !IDENTIFIER.test(raw))
    throw new Error(`${ctx.name}.${key} must be a SQL Server identifier (letters, digits, _; starting with letter/_)`);
  return raw;
}

function readPassword(ctx: KindContext, key: 'password' | 'saPassword', fallback: string): string {
  const raw = ctx.options[key];
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !isComplexSqlServerPassword(raw))
    throw new Error(
      `${ctx.name}.${key} must meet SQL Server password complexity (>= 8 characters with 3 of upper, lower, digit, symbol; no control characters)`,
    );
  return raw;
}

/** Validates the SQL Server options (including explicit licence acceptance) and returns the resolved values. */
export function mssqlOptions(ctx: KindContext): MsSqlKindOptions {
  rejectUnknownOptions(ctx);
  if (ctx.options.acceptLicense !== true) {
    throw new Error(
      `Microsoft SQL Server starts only with Microsoft's licence accepted; read ${MSSQL_LICENSE_URL} and set acceptLicense: true on ${ctx.name}`,
    );
  }
  const database = readIdentifier(ctx, 'database', MSSQL_DEFAULT_DATABASE);
  const user = readIdentifier(ctx, 'user', MSSQL_DEFAULT_USER);
  if (user.toLowerCase() === 'sa')
    throw new Error(`${ctx.name}: user sa is the administrator; name an application user`);
  if (['master', 'tempdb', 'model', 'msdb'].includes(database.toLowerCase()))
    throw new Error(`${ctx.name}: database ${database} is a system database; name an application database`);
  const password = readPassword(ctx, 'password', MSSQL_DEFAULT_PASSWORD);
  const saPassword = readPassword(ctx, 'saPassword', MSSQL_DEFAULT_SA_PASSWORD);
  const rawInit = ctx.options.init;
  if (rawInit !== undefined && (typeof rawInit !== 'string' || rawInit === ''))
    throw new Error(`${ctx.name}: init must be a non-empty file path`);
  return { database, user, password, saPassword, init: rawInit };
}

/**
 * Idempotent T-SQL setup script: creates the application database, server login, database user, and grants `db_owner`
 * on that database. Passwords are read from container env vars inside `sh -c` so they never appear in setup argv/logs.
 */
const SETUP_SHELL = [
  'set -e',
  `PASS_ESC=$(printf '%s' "$VGATE_APP_PASSWORD" | sed "s/'/''/g")`,
  `${SQLCMD} -S 127.0.0.1 -U sa -P "$MSSQL_SA_PASSWORD" -C -b -x -Q "IF DB_ID(N'$VGATE_DB') IS NULL CREATE DATABASE [$VGATE_DB]; IF SUSER_ID(N'$VGATE_APP_USER') IS NULL CREATE LOGIN [$VGATE_APP_USER] WITH PASSWORD = N'$PASS_ESC', CHECK_POLICY = OFF;"`,
  `${SQLCMD} -S 127.0.0.1 -U sa -P "$MSSQL_SA_PASSWORD" -d "$VGATE_DB" -C -b -x -Q "IF USER_ID(N'$VGATE_APP_USER') IS NULL CREATE USER [$VGATE_APP_USER] FOR LOGIN [$VGATE_APP_USER]; ALTER ROLE [db_owner] ADD MEMBER [$VGATE_APP_USER];"`,
].join('; ');

export const mssql: DependencyKind = {
  kind: 'mssql',
  defaultImage: 'mcr.microsoft.com/mssql/server:2022-CU26-ubuntu-22.04',
  platform: 'linux/amd64',
  ports: { main: 1433 },
  pathOptions: ['init'],
  environment: (ctx) => {
    const opts = mssqlOptions(ctx);
    return {
      ACCEPT_EULA: 'Y',
      MSSQL_PID: 'Developer',
      MSSQL_SA_PASSWORD: opts.saPassword,
      // 2048 MB is the minimum SQL Server accepts on Linux; keeps memory bounded on a 7 GB CI runner.
      MSSQL_MEMORY_LIMIT_MB: '2048',
      VGATE_DB: opts.database,
      VGATE_APP_USER: opts.user,
      VGATE_APP_PASSWORD: opts.password,
      ...(opts.init ? { VGATE_INIT: `/vgate/init/${basename(opts.init)}` } : {}),
    };
  },
  mounts: (ctx) => {
    const opts = mssqlOptions(ctx);
    return opts.init ? { [opts.init]: `/vgate/init/${basename(opts.init)}` } : {};
  },
  // ODBC 18 encrypts by default against SQL Server's self-signed certificate; `-C` trusts it on loopback, `-b` fails
  // on any SQL error, `-x` turns off `$(variable)` substitution.
  health: {
    exec: ['sh', '-c', `${SQLCMD} -S 127.0.0.1 -U sa -P "$MSSQL_SA_PASSWORD" -C -b -x -Q "SELECT 1" >/dev/null`],
  },
  healthTimeout: 300,
  setup: (ctx) => {
    const opts = mssqlOptions(ctx);
    const commands: string[][] = [['sh', '-c', SETUP_SHELL]];
    if (opts.init) {
      // Run init as the application user (who is db_owner of the database) with `-b` so any SQL error fails setup.
      commands.push([
        'sh',
        '-c',
        `${SQLCMD} -S 127.0.0.1 -U "$VGATE_APP_USER" -P "$VGATE_APP_PASSWORD" -d "$VGATE_DB" -C -b -x -i "$VGATE_INIT"`,
      ]);
    }
    return commands;
  },
  exports: (endpoint, ctx) => {
    const opts = mssqlOptions(ctx);
    const port = String(endpoint.ports.main);
    return {
      url: `mssql://${encodeURIComponent(opts.user)}:${encodeURIComponent(opts.password)}@${endpoint.host}:${port}/${encodeURIComponent(opts.database)}`,
      host: endpoint.host,
      port,
      user: opts.user,
      password: opts.password,
      database: opts.database,
    };
  },
};
