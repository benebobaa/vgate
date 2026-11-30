/**
 * A declared environment is built from the pull request's own text, so nothing in it may reach the judge's secrets:
 * compose must not interpolate `${VGATE_SIGNING_KEY}` from vgate's environment into a container, and a host app must
 * not inherit it.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { parseEnvironment } from './declare.ts';
import { composeLiteral, plan } from './generate.ts';
import { hostAppEnv } from './lifecycle.ts';

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const hostile = {
  STOLEN: '${VGATE_SIGNING_KEY}',
  BARE: '$VGATE_RUNNER_KEY',
  DEFAULTED: '${VGATE_SIGNING_PRIVATE_KEY:-none}',
  ALREADY: '$$literal',
  PLAIN: 'no dollar',
};

function planned() {
  const decl = parseEnvironment(
    {
      app: {
        image: 'example/app:${VGATE_SIGNING_KEY}',
        port: 8080,
        health: '/health',
        env: hostile,
      },
      dependencies: { db: { kind: 'postgres' } },
    },
    { service: '/repo/regression/orders', project: '/repo' },
  )!;
  const ports = new Map([
    ['edge.api', 41001],
    ['app', 41002],
    ['db.main', 41003],
  ]);
  return plan({
    service: 'orders',
    runId: 'r1',
    decl,
    hostPort: (key) => ports.get(key) ?? 0,
    subnet: '10.77.3.0/24',
    envDir: '/tmp/env-$HOME',
    labels: { 'vgate.run': '${VGATE_RUNNER_KEY_ID}' },
  });
}

describe('composeLiteral', () => {
  it('doubles every $ in every string, at any depth, and leaves keys and other values alone', () => {
    assert.deepEqual(composeLiteral({ a: '${X}', b: ['$Y', { c: 'p$$q' }], n: 1, t: true, z: null, $key: 'v' }), {
      a: '$${X}',
      b: ['$$Y', { c: 'p$$$$q' }],
      n: 1,
      t: true,
      z: null,
      $key: 'v',
    });
  });
});

describe('a declared environment never hands the judge its own secrets', () => {
  it('every string in the generated compose file is literal: env values, image, labels, mounts', () => {
    const p = planned();
    const services = p.compose.services as Record<string, Record<string, unknown>>;
    const env = services.app.environment as Record<string, string>;
    assert.equal(env.STOLEN, '$${VGATE_SIGNING_KEY}');
    assert.equal(env.BARE, '$$VGATE_RUNNER_KEY');
    assert.equal(env.DEFAULTED, '$${VGATE_SIGNING_PRIVATE_KEY:-none}');
    assert.equal(env.ALREADY, '$$$$literal');
    assert.equal(env.PLAIN, 'no dollar');
    assert.equal(services.app.image, 'example/app:$${VGATE_SIGNING_KEY}');
    assert.deepEqual(services.app.labels, { 'vgate.run': '$${VGATE_RUNNER_KEY_ID}' });
    assert.deepEqual(services.dns.volumes, ['/tmp/env-$$HOME/Corefile:/etc/coredns/Corefile:ro']);
    // No unescaped `$` anywhere in the file.
    const text = stringify(p.compose);
    assert.equal(/(?<!\$)\$(?!\$)/.test(text.replace(/\$\$/g, '')), false);
    // The plan's own copy of the app's environment (for a host app) is not escaped: it never passes through compose.
    assert.equal(p.appEnv.STOLEN, '${VGATE_SIGNING_KEY}');
  });

  it('docker compose config, run with the secrets in its environment, prints none of them', (t) => {
    const probe = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    if (probe.status !== 0) {
      t.skip('docker compose is not installed');
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'vgate-compose-literal-'));
    dirs.push(dir);
    const file = join(dir, 'compose.yaml');
    writeFileSync(file, stringify(planned().compose));
    const shown = spawnSync('docker', ['compose', '-f', file, 'config'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        VGATE_SIGNING_KEY: 's3cret-signing',
        VGATE_RUNNER_KEY: 's3cret-runner',
        VGATE_SIGNING_PRIVATE_KEY: 's3cret-private',
        VGATE_RUNNER_KEY_ID: 's3cret-id',
      },
    });
    assert.equal(shown.status, 0, shown.stderr);
    assert.doesNotMatch(shown.stdout, /s3cret/);
    assert.match(shown.stdout, /STOLEN: \$\$\{VGATE_SIGNING_KEY\}|STOLEN: \$\{VGATE_SIGNING_KEY\}/);
  });

  it("a host app's environment has no judge secret, keeps the rest, and takes the declaration's values", () => {
    const env = hostAppEnv(
      { STOLEN: '${VGATE_SIGNING_KEY}', DB: 'postgres://x' },
      {
        PATH: '/usr/bin',
        VGATE_SIGNING_KEY: 's',
        VGATE_SIGNING_PRIVATE_KEY: 's',
        VGATE_RUNNER_KEY: 'r',
        VGATE_RUNNER_KEY_ID: 'i',
        VGATE_ENROLL_TOKEN: 't',
        VGATE_FACTORY_TOKEN: 'f',
        VGATE_ALLOW_AUTONOMY: '1',
        VGATE_PROJECT: '/repo',
      },
    );
    assert.deepEqual(env, {
      PATH: '/usr/bin',
      VGATE_PROJECT: '/repo',
      STOLEN: '${VGATE_SIGNING_KEY}',
      DB: 'postgres://x',
    });
  });
});
