import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseLegacyDependency } from './legacy-config.ts';

const KEY = 'SHA256:' + 'A'.repeat(43);
const raw = (extra: Record<string, unknown> = {}) => ({
  kind: 'sftp',
  url: 'sftp://u:p@127.0.0.1:2222',
  folders: { out: { format: 'deps/out.format.yaml' } },
  ...extra,
});
const parse = (extra?: Record<string, unknown>) =>
  parseLegacyDependency('sftp', raw(extra), 'environments.local.dependencies.drop', '/svc');

describe('the sftp test-side config', () => {
  it('takes an optional hostKey in the form OpenSSH prints', () => {
    assert.equal((parse() as { hostKey?: string }).hostKey, undefined);
    assert.equal((parse({ hostKey: KEY }) as { hostKey?: string }).hostKey, KEY);
    assert.equal(
      (parse({ hostKey: 'SHA256:' + 'aZ09+/'.repeat(7) + 'a' }) as { hostKey?: string }).hostKey?.length,
      50,
    );
  });

  it('refuses anything else as a host key', () => {
    for (const bad of [
      'MD5:aa:bb:cc',
      'SHA256:short',
      KEY + '=',
      'SHA256:' + 'A'.repeat(44),
      'sha256:' + 'A'.repeat(43),
      'A'.repeat(43),
      'SHA256:' + 'A'.repeat(42) + '-',
      ` ${KEY}`,
      '',
      5,
    ])
      assert.throws(() => parse({ hostKey: bad }), /hostKey/, String(bad));
  });
});
