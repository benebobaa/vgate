import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';
import { BerReader, BerWriter } from 'ldapts';
import { kindOf } from '../env/catalog/index.ts';
import { ssha } from '../env/catalog/ldap.ts';
import type { KindContext } from '../env/catalog/types.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { parseCatalogDependency } from './catalog-config.ts';
import {
  and,
  buildLdapFilter,
  contains,
  Directory,
  endsWith,
  eq,
  escapeFilterValue,
  formatLdapFilter,
  not,
  or,
  present,
  startsWith,
} from './ldap.ts';

function ldapCtx(options: Record<string, unknown> = {}): KindContext {
  return {
    name: 'dir',
    options,
    internal: { host: 'dir', ports: { main: 3890 } },
    external: { host: '127.0.0.1', ports: { main: 53890 } },
  };
}

/** An LDAPResult for a BindResponse (0x61): the one operation the fake below answers. */
function bindResponse(messageId: number, resultCode: number, diagnostic = ''): Buffer {
  const writer = new BerWriter();
  writer.startSequence();
  writer.writeInt(messageId);
  writer.startSequence(0x61);
  writer.writeEnumeration(resultCode);
  writer.writeString('');
  writer.writeString(diagnostic);
  writer.endSequence();
  writer.endSequence();
  return writer.buffer;
}

/** A SearchResultDone (0x65): the end of a search that returned no entries. */
function searchDone(messageId: number, resultCode: number): Buffer {
  const writer = new BerWriter();
  writer.startSequence();
  writer.writeInt(messageId);
  writer.startSequence(0x65);
  writer.writeEnumeration(resultCode);
  writer.writeString('');
  writer.writeString('');
  writer.endSequence();
  writer.endSequence();
  return writer.buffer;
}

/**
 * A fake LDAP v3 server on 127.0.0.1:0 that answers Bind, and a Search with no entries (success when its base is one
 * of `existing`, noSuchObject otherwise): success for the admin DN and password, invalid
 * credentials otherwise, or a diagnostic that echoes a secret (as a careless server might). Search, add, modify and
 * delete against a real directory are proved by ldap-docker.test.ts.
 */
async function startFakeLdap(adminDn: string, adminPassword: string, existing: string[] = []) {
  const sockets = new Set<Socket>();
  const searches: string[] = [];
  let echo: string | undefined;
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      const reader = new BerReader(chunk);
      reader.readSequence();
      const messageId = reader.readInt() ?? 0;
      if (reader.peek() === 0x63) {
        reader.readSequence(0x63);
        const base = reader.readString() ?? '';
        searches.push(base);
        socket.write(searchDone(messageId, existing.includes(base) ? 0 : 32));
        return;
      }
      if (reader.peek() !== 0x60) {
        socket.end(); // an Unbind or anything else: the connection is done
        return;
      }
      reader.readSequence(0x60);
      reader.readInt(); // version
      const dn = reader.readString() ?? '';
      const password = reader.readString(0x80) ?? '';
      if (echo !== undefined) {
        const secret = echo;
        echo = undefined;
        socket.write(bindResponse(messageId, 80, `server echoed ${secret}`));
        return;
      }
      const ok = dn === adminDn && password === adminPassword;
      socket.write(bindResponse(messageId, ok ? 0 : 49, ok ? '' : 'Invalid credentials'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ldap://127.0.0.1:${port}`,
    searches,
    echoOnNextBind: (secret: string) => {
      echo = secret;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('ldap catalog kind & config', () => {
  it('configures OpenLDAP with baseDn, adminPassword, LDIF seed mount+setup, and refuses unknown options', () => {
    const kind = kindOf('ldap');
    assert.ok(kind);
    assert.equal(kind.defaultImage, 'osixia/openldap:2.6.15');
    assert.ok('exec' in kind.health);
    assert.deepEqual(kind.pathOptions, ['ldif']);

    const ctx = ldapCtx({ baseDn: 'dc=shop,dc=test', adminPassword: 'pw-1', ldif: '/abs/seed.ldif' });
    const env = kind.environment!(ctx);
    assert.equal(env.OPENLDAP_BOOTSTRAP_SUFFIX, 'dc=shop,dc=test');
    assert.equal(env.OPENLDAP_BOOTSTRAP_ORGANIZATION, 'shop.test');
    assert.equal(env.VGATE_LDAP_BIND_DN, 'cn=admin,dc=shop,dc=test');
    // The image gets a salted SHA-1 hash it can verify, never the plain password.
    const hashed = env.OPENLDAP_BOOTSTRAP_DATA_ROOT_PASSWORD_HASHED;
    assert.match(hashed, /^\{SSHA\}[A-Za-z0-9+/]+=*$/);
    assert.ok(!hashed.includes('pw-1'));
    const raw = Buffer.from(hashed.slice('{SSHA}'.length), 'base64');
    const salt = raw.subarray(20);
    assert.ok(raw.subarray(0, 20).equals(createHash('sha1').update('pw-1').update(salt).digest()));
    assert.equal(env.OPENLDAP_BOOTSTRAP_CONFIG_ROOT_PASSWORD_HASHED, hashed);
    assert.equal(ssha('pw-1'), hashed, 'the same options give the same environment');
    assert.notEqual(ssha('pw-2'), hashed);
    assert.deepEqual(kind.mounts!(ctx), {
      '/abs/seed.ldif': '/container/services/openldap-bootstrap/assets/ldif/data/custom/95-vgate-seed.ldif',
    });
    assert.deepEqual(kind.mounts!(ldapCtx()), {});
    assert.equal(
      Object.hasOwn(kind, 'setup'),
      false,
      'the seed is loaded by the image at bootstrap, not by a setup command',
    );

    assert.deepEqual(kind.exports(ctx.external, ctx), {
      url: 'ldap://127.0.0.1:53890',
      host: '127.0.0.1',
      port: '53890',
      baseDn: 'dc=shop,dc=test',
      bindDn: 'cn=admin,dc=shop,dc=test',
      bindPassword: 'pw-1',
    });

    assert.throws(() => kind.environment!(ldapCtx({ baseDn: 'cn=bad' })), /dc=<label>/);
    assert.throws(() => kind.environment!(ldapCtx({ adminPassword: 'bad\npass' })), /control/);
    assert.throws(() => kind.environment!(ldapCtx({ extra: true })), /unknown ldap option/);
  });

  it('parses ldap test config and refuses missing fields, wrong scheme, or unknown fields', () => {
    const valid = {
      url: 'ldap://127.0.0.1:389',
      baseDn: 'dc=shop,dc=test',
      bindDn: 'cn=admin,dc=shop,dc=test',
      bindPassword: 'pw',
    };
    assert.deepEqual(parseCatalogDependency('ldap', valid, 'dir'), { kind: 'ldap', ...valid });
    assert.throws(() => parseCatalogDependency('ldap', { ...valid, url: 'http://x:389' }, 'dir'), /ldap or ldaps URL/);
    assert.throws(() => parseCatalogDependency('ldap', { ...valid, extra: 1 }, 'dir'), /unknown field/);
  });
});

describe('RFC 4515 filter building & escaping', () => {
  it('escapes all RFC 4515 special characters and blocks filter injection', () => {
    assert.equal(escapeFilterValue('a\\b*c(d)e\0f'), 'a\\5cb\\2ac\\28d\\29e\\00f');
    const injected = { uid: 'ada)(|(uid=*))' };
    assert.equal(formatLdapFilter(injected), '(uid=ada\\29\\28|\\28uid=\\2a\\29\\29)');
    assert.equal(
      formatLdapFilter(
        and(eq('objectClass', 'inetOrgPerson'), or(startsWith('cn', 'Ada*'), endsWith('mail', '(test)'))),
      ),
      '(&(objectClass=inetOrgPerson)(|(cn=Ada\\2a*)(mail=*\\28test\\29)))',
    );
    assert.equal(formatLdapFilter(not(contains('cn', 'x\\y'))), '(!(cn=*x\\5cy*))');
    assert.equal(formatLdapFilter(present('mail')), '(mail=*)');
    assert.ok(buildLdapFilter(injected));
  });

  it('refuses empty filters, raw filter strings, and invalid attribute names', () => {
    assert.throws(() => buildLdapFilter({}), /empty filter/);
    assert.throws(() => buildLdapFilter('(uid=ada)' as unknown as Record<string, string>), /never a raw filter string/);
    assert.throws(() => eq('uid=*', 'ada'), /Invalid LDAP attribute/);
    assert.throws(() => and(), /at least one filter/);
    assert.throws(() => or(), /at least one filter/);
  });

  it('refuses empty or missing values and empty substring nodes, however the node was made', () => {
    assert.throws(() => eq('uid', ''), /eq\(uid\): the value must be a non-empty string \(got an empty string\)/);
    assert.throws(
      () => eq('uid', undefined as never),
      /eq\(uid\): the value must be a non-empty string \(got undefined\)/,
    );
    assert.throws(() => buildLdapFilter({ uid: '' }), /filter\(uid\): the value must be a non-empty string/);
    assert.throws(() => buildLdapFilter({ uid: undefined as never }), /got undefined/);
    assert.throws(() => formatLdapFilter(eq('uid', undefined as never)), /non-empty string/);
    // node literals are checked too, including nested ones and the substring node without a part
    assert.throws(() => buildLdapFilter({ kind: 'substring', attribute: 'cn' }), /needs at least one of initial/);
    assert.throws(() => buildLdapFilter({ kind: 'eq', attribute: 'uid', value: '' }), /non-empty string/);
    assert.throws(
      () => buildLdapFilter({ kind: 'and', filters: [{ kind: 'eq', attribute: 'uid', value: 7 }] } as never),
      /non-empty string \(got number\)/,
    );
    assert.throws(
      () => buildLdapFilter({ kind: 'not', filter: { kind: 'substring', attribute: 'cn' } } as never),
      /at least one/,
    );
    assert.throws(
      () => buildLdapFilter({ kind: 'substring', attribute: 'cn', any: [''] } as never),
      /non-empty string/,
    );
    assert.throws(() => buildLdapFilter({ kind: 'and', filters: [] } as never), /at least one filter/);
    assert.ok(buildLdapFilter({ kind: 'substring', attribute: 'cn', initial: 'Ad' }));
  });
});

describe('Directory helper against a fake LDAP server that answers Bind', () => {
  const adminDn = 'cn=admin,dc=shop,dc=test';
  const adminPassword = 'super-secret-admin-pw';
  const config = (url: string) => ({
    url,
    baseDn: 'dc=shop,dc=test',
    bindDn: adminDn,
    bindPassword: adminPassword,
  });

  it('binds, never shows the password, refuses raw filter strings, and refuses empty-password logins', async () => {
    const fake = await startFakeLdap(adminDn, adminPassword);
    const dir = await Directory.connect(config(fake.url));
    try {
      assert.ok(!inspect(dir).includes(adminPassword));
      assert.ok(!JSON.stringify(dir).includes(adminPassword));
      await assert.rejects(dir.expectEntry('(uid=ada)'), /expected a DN, not a raw LDAP filter/);
      await assert.rejects(dir.expectNone('(uid=ada)'), /expected a DN, not a raw LDAP filter/);
      assert.equal(await dir.canBind(adminDn, adminPassword), true);
      assert.equal(await dir.canBind(adminDn, 'wrong-pw'), false);
      assert.equal(await dir.canBind(adminDn, ''), false, 'an empty password must never count as a login');
    } finally {
      await dir.close();
      await fake.close();
    }
  });

  it('masks the password in a bind failure and in a canBind transport failure', async () => {
    const fake = await startFakeLdap(adminDn, adminPassword);
    const dir = await Directory.connect(config(fake.url));
    try {
      fake.echoOnNextBind('user-pw-echo-99');
      await assert.rejects(
        dir.canBind(adminDn, 'user-pw-echo-99'),
        (error: Error) => !error.message.includes('user-pw-echo-99') && error.message.includes('[REDACTED]'),
      );
      fake.echoOnNextBind(adminPassword);
      await assert.rejects(
        Directory.connect(config(fake.url)),
        (error: Error) => !error.message.includes(adminPassword) && /bind failed/.test(error.message),
      );
      // The server goes away: canBind's own connection fails, and the message still carries no password.
      await fake.close();
      await assert.rejects(
        dir.canBind(adminDn, 'another-pw-77'),
        (error: Error) => !error.message.includes('another-pw-77') && /canBind probe failed/.test(error.message),
      );
    } finally {
      await dir.close();
    }
  });

  it('refuses add, modify and delete in a non-disposable environment before anything reaches the server', async () => {
    const fake = await startFakeLdap(adminDn, adminPassword);
    const guard = guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'dir');
    const ro = await Directory.connect(config(fake.url), guard);
    try {
      await assert.rejects(ro.add('uid=bob,dc=shop,dc=test', { uid: 'bob' }), WriteRefused);
      await assert.rejects(
        ro.modify('uid=bob,dc=shop,dc=test', [{ operation: 'replace', attribute: 'cn', values: 'Bob' }]),
        WriteRefused,
      );
      await assert.rejects(ro.delete('uid=bob,dc=shop,dc=test'), WriteRefused);
    } finally {
      await ro.close();
      await fake.close();
    }
  });
});

describe('Directory refuses to call a mistyped base or DN "absent"', () => {
  const adminDn = 'cn=admin,dc=shop,dc=test';
  const adminPassword = 'super-secret-admin-pw';
  const config = (url: string, baseDn = 'dc=shop,dc=test') => ({
    url,
    baseDn,
    bindDn: adminDn,
    bindPassword: adminPassword,
  });

  it('a filter search under a base that does not exist throws instead of finding "no entries"', async () => {
    const fake = await startFakeLdap(adminDn, adminPassword, ['dc=shop,dc=test']);
    const dir = await Directory.connect(config(fake.url, 'dc=shopp,dc=test'));
    try {
      await assert.rejects(
        dir.expectNone({ uid: 'ada' }, { waitMs: 50 }),
        /LDAP search \(uid=ada\) under dc=shopp,dc=test failed/,
      );
      await assert.rejects(dir.expectEntry({ uid: 'ada' }, { timeoutMs: 50 }), /LDAP search .*failed/);
      await assert.rejects(dir.search('dc=shopp,dc=test', { uid: 'ada' }), /failed/);
      // the same filter under the right base finds nothing and passes
      await dir.expectNone({ uid: 'ada' }, { base: 'dc=shop,dc=test', waitMs: 30 });
    } finally {
      await dir.close();
      await fake.close();
    }
  });

  it('a DN outside the base, or under a base that is missing, throws; a DN that could exist is absent', async () => {
    const fake = await startFakeLdap(adminDn, adminPassword, ['dc=shop,dc=test']);
    const dir = await Directory.connect(config(fake.url));
    try {
      await dir.expectNone('uid=ada,ou=people,dc=shop,dc=test', { waitMs: 30 });
      await dir.expectNone('UID=ada, OU=people, DC=shop, DC=test', { waitMs: 30 });
      await assert.rejects(
        dir.expectNone('uid=ada,ou=people,dc=shopp,dc=test', { waitMs: 30 }),
        /is not under the base "dc=shop,dc=test"/,
      );
      await assert.rejects(dir.expectEntry('uid=ada,dc=other,dc=test', { timeoutMs: 30 }), /is not under the base/);
      // a custom base anchors a DN elsewhere in the tree, but that base must exist
      await assert.rejects(
        dir.expectNone('cn=x,cn=config', { base: 'cn=config', waitMs: 30 }),
        /LDAP base cn=config could not be read, so cn=x,cn=config cannot be called absent/,
      );
    } finally {
      await dir.close();
      await fake.close();
    }
  });

  it('canBind is a guarded write: refused in a non-disposable environment, allowed when listed, free in a disposable one', async () => {
    const fake = await startFakeLdap(adminDn, adminPassword);
    const refused = await Directory.connect(
      config(fake.url),
      guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'dir'),
    );
    const allowed = await Directory.connect(
      config(fake.url),
      guardDependency({ name: 'staging', disposable: false, allowWrites: ['dir:bind'] }, 'dir'),
    );
    const disposable = await Directory.connect(
      config(fake.url),
      guardDependency({ name: 'ci', disposable: true, allowWrites: [] }, 'dir'),
    );
    try {
      await assert.rejects(refused.canBind(adminDn, adminPassword), WriteRefused);
      await assert.rejects(refused.canBind(adminDn, 'wrong'), WriteRefused);
      assert.equal(await allowed.canBind(adminDn, adminPassword), true);
      assert.equal(await disposable.canBind(adminDn, 'wrong'), false);
    } finally {
      await refused.close();
      await allowed.close();
      await disposable.close();
      await fake.close();
    }
  });
});
