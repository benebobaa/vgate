import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';
import { catalogKinds, kindOf } from '../env/catalog/index.ts';
import type { KindContext } from '../env/catalog/types.ts';

const context = (options: Record<string, unknown> = {}): KindContext => ({
  name: 'drop',
  options,
  internal: { host: 'drop', ports: { main: 2222 } },
  external: { host: '127.0.0.1', ports: { main: 52222 } },
});
const kind = kindOf('sftp')!;

describe('the sftp catalog kind', () => {
  it('is registered with a pinned image and the sshd port', () => {
    assert.ok(catalogKinds().includes('sftp'));
    assert.equal(kind.defaultImage, 'linuxserver/openssh-server:10.3_p1-r2-ls245');
    assert.deepEqual(kind.ports, { main: 2222 });
    // Not `tcp`: the host port is the edge proxy's in a sealed environment, which accepts before sshd is up.
    assert.ok('exec' in kind.health, 'health runs inside the container');
    const [shell, flag, script] = kind.health.exec;
    assert.deepEqual([shell, flag], ['bash', '-c']);
    assert.match(script, /\/dev\/tcp\/127\.0\.0\.1\/2222/);
    assert.match(script, /grep -q '\^SSH-'/, "it waits for sshd's own banner");
  });

  it('configures one password user, the vgate user by default', () => {
    assert.deepEqual(kind.environment!(context()), {
      PUID: '1000',
      PGID: '1000',
      USER_NAME: 'vgate',
      USER_PASSWORD: 'vgate-dev-password',
      PASSWORD_ACCESS: 'true',
    });
    assert.equal(kind.environment!(context({ user: 'remit', password: 'p@ss:w/rd' })).USER_NAME, 'remit');
    assert.equal(kind.environment!(context({ user: 'remit', password: 'p@ss:w/rd' })).USER_PASSWORD, 'p@ss:w/rd');
    for (const bad of ['root', 'Remit', 'a b', '1abc', 'x'.repeat(40), 'a/b'])
      assert.throws(() => kind.environment!(context({ user: bad })), /user/, bad);
    assert.throws(() => kind.environment!(context({ password: 'a\nb' })), /control characters/);
  });

  it('refuses an empty or non-string user or password instead of falling back to the default', () => {
    for (const bad of ['', false, 0, 12345, null, [], {}]) {
      assert.throws(
        () => kind.environment!(context({ user: bad })),
        /user must be a non-empty string/,
        `user ${inspect(bad)}`,
      );
      assert.throws(
        () => kind.environment!(context({ password: bad })),
        /password must be a non-empty string/,
        `password ${inspect(bad)}`,
      );
      assert.throws(() => kind.exports(context().external, context({ user: bad })), /user must be/);
    }
    // Left out is the only way to get the default.
    assert.equal(kind.environment!(context({ user: undefined })).USER_NAME, 'vgate');
  });

  it('exports the url with the credentials URL-encoded, from both sides', () => {
    const options = { user: 'remit', password: 'p@ss:w/rd' };
    assert.equal(kind.exports(context().internal, context()).url, 'sftp://vgate:vgate-dev-password@drop:2222');
    const ctx = context(options);
    assert.deepEqual(kind.exports(ctx.external, ctx), {
      url: 'sftp://remit:p%40ss%3Aw%2Frd@127.0.0.1:52222',
      host: '127.0.0.1',
      port: '52222',
      user: 'remit',
      password: 'p@ss:w/rd',
    });
    assert.equal(new URL(kind.exports(ctx.external, ctx).url).password, 'p%40ss%3Aw%2Frd');
  });

  it('creates the folders with one idempotent setup command, owned by the user', () => {
    assert.deepEqual(kind.setup!(context()), []);
    const [command] = kind.setup!(context({ folders: ['outbound', 'inbound', 'out/daily'] }));
    assert.deepEqual(command.slice(0, 2), ['sh', '-c']);
    assert.deepEqual(command.slice(3), ['sh', 'outbound', 'inbound', 'out/daily']);
    assert.match(command[2], /mkdir -p "\/config\/\$d"/);
    assert.match(command[2], /chown -R 1000:1000 "\/config\/\$\{d%%\/\*\}"/);
    assert.equal(kind.setup!(context({ folders: ['a'] })).length, 1);
  });

  it('refuses folder options that could escape the home or hide a folder', () => {
    for (const bad of ['../x', '/abs', '.hidden', 'a/../b', 'a//b', 'a b', 'x/', '', 'a/.b'])
      assert.throws(
        () => kind.setup!(context({ folders: [bad] })),
        /folder .* must be a relative path of plain names/,
        bad,
      );
    assert.throws(() => kind.setup!(context({ folders: ['a', 'a'] })), /lists a folder twice/);
    assert.throws(() => kind.setup!(context({ folders: 'a' })), /must be a list/);
    assert.throws(() => kind.setup!(context({ folders: [1] })), /must be a list/);
  });
});
