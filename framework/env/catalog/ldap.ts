/**
 * OpenLDAP directory server (`osixia/openldap:2.6.15`, the osixia project's own multi-arch amd64/arm64 image of
 * OpenLDAP 2.6.15, MIT, about 17 MB, runs as the unprivileged `ldap` user and listens on 3890).
 *
 * Options: `baseDn` (default `dc=example,dc=test`), `adminPassword` (default `vgate-dev-admin`: a fixed non-secret
 * sealed-environment default), `ldif` (optional seed file). The image bootstraps its directory on first start: the
 * base entry (`dc=...` with `o=<domain>`) already exists, and the seed is one more LDIF it loads at that bootstrap,
 * after the base entry and before slapd accepts connections, so a service finds its users and groups at its first
 * connection. The seed must therefore not repeat the base entry. A seed the server refuses stops the bootstrap and the
 * container never becomes healthy (its log names the entry).
 * Exports: `url` (`ldap://host:port`), `host`, `port`, `baseDn`, `bindDn`, `bindPassword`.
 */
import { createHash } from 'node:crypto';
import { hasControl } from '../../batch/values.ts';
import type { DependencyKind, KindContext } from './types.ts';

const ALLOWED_OPTIONS = new Set(['baseDn', 'adminPassword', 'ldif']);
export const LDAP_DEFAULT_BASE_DN = 'dc=example,dc=test';
export const LDAP_DEFAULT_ADMIN_PASSWORD = 'vgate-dev-admin';

const DC_COMPONENT = /^dc=([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)$/i;

export interface LdapOptions {
  baseDn: string;
  domain: string;
  bindDn: string;
  adminPassword: string;
  ldif?: string;
}

/** Validates options and derives the DNS domain and admin bind DN from `baseDn`. */
export function ldapOptions(ctx: KindContext): LdapOptions {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) throw new Error(`${ctx.name}: unknown ldap option(s): ${unknown.join(', ')}`);

  const rawBase = ctx.options.baseDn;
  const baseDn = rawBase === undefined ? LDAP_DEFAULT_BASE_DN : rawBase;
  if (typeof baseDn !== 'string' || baseDn === '' || hasControl(baseDn))
    throw new Error(`${ctx.name}.baseDn must be a non-empty DN such as dc=shop,dc=test`);
  const parts = baseDn.split(',').map((part) => part.trim());
  const labels: string[] = [];
  for (const part of parts) {
    const match = DC_COMPONENT.exec(part);
    if (!match)
      throw new Error(
        `${ctx.name}.baseDn must be comma-separated dc=<label> components (got ${JSON.stringify(baseDn)})`,
      );
    labels.push(match[1].toLowerCase());
  }
  const canonicalBaseDn = labels.map((label) => `dc=${label}`).join(',');

  const rawPassword = ctx.options.adminPassword;
  const adminPassword = rawPassword === undefined ? LDAP_DEFAULT_ADMIN_PASSWORD : rawPassword;
  if (typeof adminPassword !== 'string' || adminPassword === '' || hasControl(adminPassword))
    throw new Error(`${ctx.name}.adminPassword must be a non-empty single-line string without control characters`);

  const rawLdif = ctx.options.ldif;
  if (rawLdif !== undefined && (typeof rawLdif !== 'string' || rawLdif === ''))
    throw new Error(`${ctx.name}.ldif must be a non-empty file path`);

  return {
    baseDn: canonicalBaseDn,
    domain: labels.join('.'),
    bindDn: `cn=admin,${canonicalBaseDn}`,
    adminPassword,
    ldif: rawLdif,
  };
}

/** `{SSHA}` (salted SHA-1, built into OpenLDAP) of `password`; the salt is derived from it so the same options give the same file. */
export function ssha(password: string): string {
  const salt = createHash('sha256').update(`vgate-ldap:${password}`).digest().subarray(0, 8);
  const digest = createHash('sha1').update(password, 'utf8').update(salt).digest();
  return `{SSHA}${Buffer.concat([digest, salt]).toString('base64')}`;
}

/** Where the image reads extra LDIF files of its first-start bootstrap (plain `.ldif`, loaded in file-name order). */
const SEED_PATH = '/container/services/openldap-bootstrap/assets/ldif/data/custom/95-vgate-seed.ldif';

export const ldap: DependencyKind = {
  kind: 'ldap',
  defaultImage: 'osixia/openldap:2.6.15',
  ports: { main: 3890 },
  pathOptions: ['ldif'],
  environment: (ctx) => {
    const opts = ldapOptions(ctx);
    const hashed = ssha(opts.adminPassword);
    return {
      OPENLDAP_BOOTSTRAP_SUFFIX: opts.baseDn,
      OPENLDAP_BOOTSTRAP_ORGANIZATION: opts.domain,
      // The image takes only hashed passwords; left empty it would generate one and print it in its log.
      OPENLDAP_BOOTSTRAP_DATA_ROOT_PASSWORD_HASHED: hashed,
      OPENLDAP_BOOTSTRAP_CONFIG_ROOT_PASSWORD_HASHED: hashed,
      // The mdb map is address space, not memory, but a 256 MB map instead of the default 10 GB keeps a CI runner's
      // virtual memory and the file it maps small; a test directory is a few entries.
      OPENLDAP_BOOTSTRAP_DATA_DATABASE_MAX_SIZE: '268435456',
      // Only the health check reads these (the image itself does not use them).
      VGATE_LDAP_BIND_DN: opts.bindDn,
      VGATE_LDAP_BIND_PASSWORD: opts.adminPassword,
    };
  },
  mounts: (ctx) => {
    const opts = ldapOptions(ctx);
    return opts.ldif ? { [opts.ldif]: SEED_PATH } : {};
  },
  // Bind as the admin DN and read the base entry itself: proves slapd is serving the configured suffix, the bootstrap
  // (and with it the seed) finished, and the credentials work.
  health: {
    exec: [
      'sh',
      '-c',
      'ldapsearch -x -H ldap://127.0.0.1:3890 -D "$VGATE_LDAP_BIND_DN" -w "$VGATE_LDAP_BIND_PASSWORD" -b "$OPENLDAP_BOOTSTRAP_SUFFIX" -s base "(objectClass=*)" dn >/dev/null',
    ],
  },
  healthTimeout: 60,
  exports: (endpoint, ctx) => {
    const opts = ldapOptions(ctx);
    const port = String(endpoint.ports.main);
    return {
      url: `ldap://${endpoint.host}:${port}`,
      host: endpoint.host,
      port,
      baseDn: opts.baseDn,
      bindDn: opts.bindDn,
      bindPassword: opts.adminPassword,
    };
  },
};
