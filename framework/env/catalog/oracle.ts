/**
 * Oracle Database Free (gvenzl/oracle-free slim-faststart, native arm64 and amd64).
 *
 * Options: `user` (default `app`; `sys` and `system` are refused), `password` (default `vgate_app_2026`), `init:
 * file.sql` (run once healthy through `sqlplus`). The init fails the setup on a SQL error (`WHENEVER SQLERROR EXIT
 * FAILURE ROLLBACK`: `SQL.SQLCODE` would be taken modulo 256 by the shell and can read as success), on PL/SQL that
 * compiled with errors (`USER_ERRORS` is checked after the file), and when its last line is not a `;` or `/`
 * terminator (sqlplus silently drops an unterminated last statement). The PDB service is `FREEPDB1`.
 *
 * The first setup command is always a readiness query (a real login and `SELECT 1 FROM DUAL`), so with `migrate:` the
 * migrations run only once the database answers; the init, when there is one, is the second command.
 *
 * Oracle Database Free enforces its own 2 GB RAM ceiling (SGA+PGA <= 2 GB) and 2 CPU thread limit, so it fits on a
 * 7 GB CI runner without extra memory flags. `ORACLE_RANDOM_PASSWORD=true` randomises SYS/SYSTEM so no static admin
 * password is needed while `APP_USER` owns the application schema.
 */
import { basename } from 'node:path';
import { shQuote } from './shell.ts';
import type { DependencyKind, KindContext } from './types.ts';

export const ORACLE_DEFAULT_USER = 'app';
export const ORACLE_DEFAULT_PASSWORD = 'vgate_app_2026';
export const ORACLE_DEFAULT_SERVICE = 'FREEPDB1';

const ALLOWED_OPTIONS = new Set(['user', 'password', 'init', 'migrate']);
const ORACLE_USER = /^[A-Za-z][A-Za-z0-9_]{0,29}$/;
const RESERVED_USERS = new Set(['sys', 'system', 'sysdba', 'sysoper', 'sysbackup', 'sysdg', 'syskm', 'pdbadmin']);

const CONNECT = `"$APP_USER/$APP_USER_PASSWORD@//127.0.0.1:1521/${ORACLE_DEFAULT_SERVICE}"`;

/** A real login as the application user and a query: the database is up and the user exists. */
const LOGIN_CHECK = `printf "WHENEVER SQLERROR EXIT FAILURE\\nSELECT 1 FROM DUAL;\\nEXIT\\n" | sqlplus -S -L ${CONNECT} >/dev/null`;

/**
 * sqlplus runs a script's last statement only when a `;` or `/` ends it; without one the statement is dropped and the
 * script still "succeeds". The last line that is neither blank nor a `--` comment must therefore end with `;` or be a
 * lone `/`.
 */
export function terminatorCheck(file: string): string {
  const quoted = shQuote(file);
  return (
    `last=$(grep -v -e '^[[:space:]]*$' -e '^[[:space:]]*--' ${quoted} | tail -n 1 | tr -d '\\r' | sed 's/[[:space:]]*$//'); ` +
    `case "$last" in *\\;|/) ;; *) echo "init file must end with ; or / (sqlplus drops an unterminated last statement)" >&2; exit 1;; esac`
  );
}

/** Fails when any object the init created compiled with errors (sqlplus only prints a warning for those). */
const USER_ERRORS_CHECK =
  "DECLARE n NUMBER; BEGIN SELECT COUNT(*) INTO n FROM user_errors; IF n > 0 THEN RAISE_APPLICATION_ERROR(-20999, 'init left ' || n || ' compilation error(s) in USER_ERRORS'); END IF; END;";

/** The sh -c command that runs the init: terminator check, then sqlplus with the failure rules above. */
export function initCommand(file: string): string {
  const lines = [
    'WHENEVER SQLERROR EXIT FAILURE ROLLBACK',
    'WHENEVER OSERROR EXIT FAILURE ROLLBACK',
    `@${file}`,
    USER_ERRORS_CHECK,
    '/',
    'EXIT',
  ];
  // One printf argument per line: nothing in the file name is read as a printf format.
  return `${terminatorCheck(file)}; printf '%s\\n' ${lines.map(shQuote).join(' ')} | sqlplus -S -L ${CONNECT}`;
}

export interface OracleKindOptions {
  user: string;
  password: string;
  service: string;
  init?: string;
}

function rejectUnknownOptions(ctx: KindContext): void {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) throw new Error(`${ctx.name}: unknown option(s) ${unknown.join(', ')}`);
}

export function oracleOptions(ctx: KindContext): OracleKindOptions {
  rejectUnknownOptions(ctx);
  const rawUser = ctx.options.user;
  const user = rawUser === undefined ? ORACLE_DEFAULT_USER : rawUser;
  if (typeof user !== 'string' || !ORACLE_USER.test(user))
    throw new Error(`${ctx.name}.user must be an Oracle identifier (1-30 of A-Z a-z 0-9 _, starting with a letter)`);
  if (RESERVED_USERS.has(user.toLowerCase()))
    throw new Error(`${ctx.name}: user ${user} is an Oracle administrative account; name an application user`);

  const rawPassword = ctx.options.password;
  const password = rawPassword === undefined ? ORACLE_DEFAULT_PASSWORD : rawPassword;
  // Disallow characters that break sqlplus's user/password@connectString syntax (`@`, `/`, `"`, control chars).
  if (typeof password !== 'string' || password === '' || /[\r\n\0@/"']/.test(password))
    throw new Error(`${ctx.name}.password must be a non-empty string without @, /, quotes or control characters`);

  const rawInit = ctx.options.init;
  if (rawInit !== undefined && (typeof rawInit !== 'string' || rawInit === ''))
    throw new Error(`${ctx.name}: init must be a non-empty file path`);
  // The name is written after `@` in a sqlplus script, where a space, a quote or `&` would change what is run.
  if (rawInit !== undefined && /[\s"'&]/.test(basename(rawInit)))
    throw new Error(`${ctx.name}: init file name may not contain spaces, quotes or & (sqlplus reads them as syntax)`);

  return { user, password, service: ORACLE_DEFAULT_SERVICE, init: rawInit };
}

export const oracle: DependencyKind = {
  kind: 'oracle',
  defaultImage: 'gvenzl/oracle-free:23.26.3-slim-faststart',
  ports: { main: 1521 },
  pathOptions: ['init'],
  environment: (ctx) => {
    const opts = oracleOptions(ctx);
    return {
      ORACLE_RANDOM_PASSWORD: 'true',
      APP_USER: opts.user,
      APP_USER_PASSWORD: opts.password,
      ...(opts.init ? { VGATE_INIT: `/vgate/init/${basename(opts.init)}` } : {}),
    };
  },
  mounts: (ctx) => {
    const opts = oracleOptions(ctx);
    return opts.init ? { [opts.init]: `/vgate/init/${basename(opts.init)}` } : {};
  },
  // Confirm both the image's healthcheck AND a real TCP login as APP_USER into FREEPDB1 (so tests never race user
  // creation after the PDB opens).
  health: {
    exec: ['sh', '-c', `/opt/oracle/healthcheck.sh >/dev/null && ${LOGIN_CHECK}`],
  },
  healthTimeout: 180,
  setup: (ctx) => {
    const opts = oracleOptions(ctx);
    // The first command is a readiness query: with `migrate:` the migrations run right after it, before the init.
    const commands: string[][] = [['sh', '-c', LOGIN_CHECK]];
    // Password stays in the container env, never in argv.
    if (opts.init) commands.push(['sh', '-c', initCommand(`/vgate/init/${basename(opts.init)}`)]);
    return commands;
  },
  exports: (endpoint, ctx) => {
    const opts = oracleOptions(ctx);
    const port = String(endpoint.ports.main);
    const connectString = `${endpoint.host}:${port}/${opts.service}`;
    return {
      url: `oracle://${encodeURIComponent(opts.user)}:${encodeURIComponent(opts.password)}@${connectString}`,
      connectString,
      host: endpoint.host,
      port,
      user: opts.user,
      password: opts.password,
      service: opts.service,
    };
  },
};
