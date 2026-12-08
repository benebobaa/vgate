/**
 * The ldap kind and the Directory helper on the real OpenLDAP image. Skipped unless VGATE_DOCKER_TESTS=1; the
 * containers (m7kv-ldap, m7kv-idle) are removed in `finally`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Client } from 'ldapts';
import { ldap } from '../env/catalog/ldap.ts';
import { guardDependency, WriteRefused } from '../http/write-guard.ts';
import { and, Directory, eq, not, or, present, startsWith } from './ldap.ts';
import { docker, healthRefusesIdleContainer, RUN_DOCKER, startKind, type StartedKind } from './kv-docker-support.ts';

const BASE = 'dc=shop,dc=test';
const PASSWORD = 'adm1n/p@ss:word';

/** A fictional shop's staff directory: the seed the kind loads once, before the service starts. */
const SEED = `dn: ou=people,${BASE}
objectClass: organizationalUnit
ou: people

dn: uid=ada,ou=people,${BASE}
objectClass: inetOrgPerson
uid: ada
cn: Ada Seed
sn: Seed
mail: ada@shop.test

dn: uid=starred,ou=people,${BASE}
objectClass: inetOrgPerson
uid: starred
cn: Pat (admin) *
sn: Star
`;

describe('ldap on the real image', { skip: !RUN_DOCKER }, () => {
  it('starts with its own definition, loads the seed, and the helper asserts users and logins without trusting filters', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'm7kv-ldif-'));
    const seed = join(dir, 'seed.ldif');
    writeFileSync(seed, SEED);
    let started: StartedKind | undefined;
    let directory: Directory | undefined;
    let service: Client | undefined;
    try {
      started = await startKind(ldap, 'm7kv-ldap', { baseDn: BASE, adminPassword: PASSWORD, ldif: seed });
      const exported = ldap.exports(started.external, started.ctx);
      console.log(`ldap: ${ldap.defaultImage} healthy after ${started.healthyAfterMs} ms, memory ${started.memory}`);
      assert.equal(exported.baseDn, BASE);
      assert.match(exported.bindDn, /^cn=admin,dc=shop,dc=test$/);
      assert.equal(exported.bindPassword, PASSWORD);

      directory = await Directory.connect({
        url: exported.url,
        baseDn: exported.baseDn,
        bindDn: exported.bindDn,
        bindPassword: exported.bindPassword,
      });

      // The seed was loaded: the entries are there before any test acted.
      const ada = await directory.expectEntry({ uid: 'ada' }, { attributes: ['uid', 'cn', 'mail'] });
      assert.equal(ada.dn, `uid=ada,ou=people,${BASE}`);
      assert.equal(ada.attributes.mail, 'ada@shop.test');
      assert.equal((await directory.expectEntry(`uid=ada,ou=people,${BASE}`)).dn, ada.dn);

      // Nothing for a user the service has not provisioned; expectEntry names what it waited for.
      await directory.expectNone({ uid: 'grace' }, { waitMs: 300 });
      await directory.expectNone(`uid=grace,ou=people,${BASE}`, { waitMs: 300 });
      await assert.rejects(
        directory.expectEntry({ uid: 'grace' }, { timeoutMs: 400 }),
        /No LDAP entry matching \(uid=grace\) under dc=shop,dc=test appeared within 400 ms/,
      );
      assert.equal(await directory.canBind(`uid=grace,ou=people,${BASE}`, 'whatever'), false);

      // The service provisions a user after the helper started waiting, over its own connection.
      service = new Client({ url: exported.url });
      await service.bind(exported.bindDn, PASSWORD);
      const waiting = directory.expectEntry(
        { uid: 'grace' },
        { timeoutMs: 5_000, attributes: ['uid', 'sn', 'memberOf'] },
      );
      await service.add(`uid=grace,ou=people,${BASE}`, {
        objectClass: ['inetOrgPerson'],
        uid: 'grace',
        cn: 'Grace Hopper',
        sn: 'Hopper',
        userPassword: 's3cret-pass',
      });
      assert.equal((await waiting).attributes.sn, 'Hopper');
      await assert.rejects(
        directory.expectNone({ uid: 'grace' }, { waitMs: 200 }),
        /Expected no LDAP entry matching \(uid=grace\)/,
      );

      // "The service provisioned a user who can log in": right password yes, wrong no, empty never (no anonymous bind).
      assert.equal(await directory.canBind(`uid=grace,ou=people,${BASE}`, 's3cret-pass'), true);
      assert.equal(await directory.canBind(`uid=grace,ou=people,${BASE}`, 'wrong'), false);
      assert.equal(await directory.canBind(`uid=grace,ou=people,${BASE}`, ''), false);
      assert.equal(await directory.canBind(`uid=nobody,ou=people,${BASE}`, 's3cret-pass'), false);

      // Filters are values, never syntax: `*`, parentheses and a classic injection match nothing they should not.
      await directory.expectNone({ uid: '*' }, { waitMs: 100 });
      await directory.expectNone({ uid: 'g*' }, { waitMs: 100 });
      await directory.expectNone({ uid: 'x)(uid=ada' }, { waitMs: 100 });
      await directory.expectNone({ uid: 'grace)(|(uid=*' }, { waitMs: 100 });
      const literal = await directory.expectEntry({ cn: 'Pat (admin) *' });
      assert.equal(literal.dn, `uid=starred,ou=people,${BASE}`, 'special characters are matched literally');
      const everyone = await directory.search(BASE, present('uid'), ['uid']);
      assert.deepEqual(everyone.map((e) => e.dn).sort(), [
        `uid=ada,ou=people,${BASE}`,
        `uid=grace,ou=people,${BASE}`,
        `uid=starred,ou=people,${BASE}`,
      ]);
      const notAda = await directory.search(BASE, and(present('uid'), or(eq('uid', 'grace'), not(present('mail')))), [
        'uid',
      ]);
      assert.deepEqual(notAda.map((e) => e.dn).sort(), [
        `uid=grace,ou=people,${BASE}`,
        `uid=starred,ou=people,${BASE}`,
      ]);
      assert.equal((await directory.search(BASE, startsWith('uid', 'gr'), ['uid'])).length, 1);
      assert.deepEqual(await directory.search(BASE, { uid: 'ghost' }), []);
      await assert.rejects(directory.search(BASE, '(uid=*)' as never), /structured filter/);
      await assert.rejects(directory.search(BASE, {}), /matches everything/);

      // add, modify and delete through the helper reach the server.
      await directory.add(`uid=linus,ou=people,${BASE}`, {
        objectClass: ['inetOrgPerson'],
        uid: 'linus',
        cn: 'Linus Torvalds',
        sn: 'Torvalds',
        userPassword: 'penguin-pass',
      });
      assert.equal(await directory.canBind(`uid=linus,ou=people,${BASE}`, 'penguin-pass'), true);
      await directory.modify(`uid=linus,ou=people,${BASE}`, [
        { operation: 'replace', attribute: 'userPassword', values: 'new-penguin-pass' },
        { operation: 'add', attribute: 'mail', values: ['linus@shop.test'] },
      ]);
      assert.equal(await directory.canBind(`uid=linus,ou=people,${BASE}`, 'penguin-pass'), false);
      assert.equal(await directory.canBind(`uid=linus,ou=people,${BASE}`, 'new-penguin-pass'), true);
      assert.equal((await directory.expectEntry({ mail: 'linus@shop.test' })).attributes.uid, 'linus');
      await directory.delete(`uid=linus,ou=people,${BASE}`);
      await directory.expectNone({ uid: 'linus' }, { waitMs: 200 });

      // A guarded environment reads and checks logins, and refuses every write unless allowWrites lists it.
      const guarded = await Directory.connect(
        { url: exported.url, baseDn: BASE, bindDn: exported.bindDn, bindPassword: PASSWORD },
        guardDependency({ name: 'staging', disposable: false, allowWrites: ['staff:delete', 'staff:bind'] }, 'staff'),
      );
      try {
        assert.equal((await guarded.expectEntry({ uid: 'ada' })).dn, ada.dn);
        assert.equal(await guarded.canBind(`uid=grace,ou=people,${BASE}`, 's3cret-pass'), true);
        await assert.rejects(
          guarded.add(`uid=x,ou=people,${BASE}`, { objectClass: ['inetOrgPerson'], uid: 'x', cn: 'X', sn: 'X' }),
          WriteRefused,
        );
        await assert.rejects(
          guarded.modify(ada.dn, [{ operation: 'replace', attribute: 'mail', values: 'x@y.z' }]),
          WriteRefused,
        );
        await directory.expectNone({ uid: 'x' }, { waitMs: 100 });
        // A bind counts against a password policy: refused unless allowWrites lists `staff:bind` (listed here).
        const noBind = await Directory.connect(
          { url: exported.url, baseDn: BASE, bindDn: exported.bindDn, bindPassword: PASSWORD },
          guardDependency({ name: 'staging', disposable: false, allowWrites: [] }, 'staff'),
        );
        try {
          await assert.rejects(noBind.canBind(`uid=grace,ou=people,${BASE}`, 's3cret-pass'), WriteRefused);
        } finally {
          await noBind.close();
        }
        // A mistyped base or DN is an error, never "nothing there".
        const typo = await Directory.connect({
          url: exported.url,
          baseDn: 'dc=shopp,dc=test',
          bindDn: exported.bindDn,
          bindPassword: PASSWORD,
        });
        try {
          await assert.rejects(
            typo.expectNone({ uid: 'grace' }, { waitMs: 100 }),
            /LDAP search .* under dc=shopp,dc=test failed/,
          );
          await assert.rejects(
            typo.expectNone(`uid=nobody,ou=people,${BASE}`, { waitMs: 100 }),
            /is not under the base "dc=shopp,dc=test"/,
          );
        } finally {
          await typo.close();
        }
        await assert.rejects(
          directory.expectNone(`uid=grace,ou=people,dc=shopp,dc=test`, { waitMs: 100 }),
          /is not under the base/,
        );
        await directory.expectNone(`uid=nobody,ou=people,${BASE}`, { waitMs: 100 });
        assert.equal(
          (await directory.expectEntry({ uid: 'ada' })).attributes.mail,
          'ada@shop.test',
          'the refused modify did not happen',
        );
      } finally {
        await guarded.close();
      }

      // No password in an error: a wrong admin password fails with a message that does not echo it.
      const bad = 'not-the-admin-password-9';
      await assert.rejects(
        Directory.connect({ url: exported.url, baseDn: BASE, bindDn: exported.bindDn, bindPassword: bad }),
        (error: Error) => !error.message.includes(bad) && /bind failed/.test(error.message),
      );
      assert.ok(!JSON.stringify(directory).includes(PASSWORD));
      assert.equal(docker('exec', 'm7kv-ldap', 'sh', '-c', 'echo up').stdout.trim(), 'up');
    } finally {
      await directory?.close();
      await service?.unbind().catch(() => undefined);
      started?.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the health check is not satisfied by a container that is not running the directory', () => {
    assert.equal(healthRefusesIdleContainer(ldap, 'm7kv-idle'), true);
  });
});
