import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { checkTool } from './doctor.ts';
import { capture } from './project.ts';
import {
  currentRuntime,
  exposeRuntime,
  PACKAGE_MANAGER_ENV,
  prepare,
  stepEnv,
  toolEnv,
  withoutJudgeSecrets,
  type Runtime,
} from './runtime.ts';

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe('package-manager neutrality', () => {
  it('gives every step the switches that stop corepack and pnpm refusing to run in a bun or yarn project', () => {
    const env = stepEnv(
      {
        root: '/p',
        servicesDir: '/p/regression',
        reportsDir: '/p/reports',
        servicesDirName: 'regression',
        declared: true,
        policy: { autoMerge: 'none' },
      },
      { root: '/r' } as Runtime,
    );
    for (const [name, value] of Object.entries(PACKAGE_MANAGER_ENV)) assert.equal(env[name], value, name);
  });

  // The first external project declared `"packageManager": "bun@..."`, and vgate's pnpm calls failed there: pnpm
  // refuses a project configured for another manager, and corepack refuses even to start pnpm inside it. vgate
  // therefore never runs pnpm with a project as its working directory: doctor asks from a neutral directory, the
  // runtime installs inside the runtime. Runs where pnpm is installed (CI and every machine that passed doctor).
  const pnpm = capture('pnpm', ['--version'], tmpdir(), 15_000);
  it('finds pnpm while the caller stands in a project that declares bun', { skip: pnpm.missing }, () => {
    const project = mkdtempSync(join(tmpdir(), 'vgate-bun-project-'));
    dirs.push(project);
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app', packageManager: 'bun@1.4.4' }));
    const here = process.cwd();
    process.chdir(project);
    try {
      const check = checkTool({ id: 'pnpm', command: 'pnpm', args: ['--version'], fix: 'corepack enable pnpm' });
      assert.equal(check.status, 'ok', check.detail);
      assert.match(check.detail, /\d+\.\d+/);
    } finally {
      process.chdir(here);
    }
  });
});

describe('the judge secrets', () => {
  it('never reach a program vgate starts', () => {
    const env = {
      PATH: '/bin',
      VGATE_SIGNING_KEY: 'k',
      VGATE_SIGNING_PRIVATE_KEY: 'k',
      VGATE_RUNNER_KEY: 'k',
      VGATE_RUNNER_KEY_ID: 'id',
      VGATE_OIDC_TOKEN: 't',
      VGATE_FACTORY_TOKEN: 't',
      VGATE_WEBHOOK_SECRET: 's',
      VGATE_ALLOW_AUTONOMY: '1',
      VGATE_SERVER: 'https://vgate.example',
    };
    for (const out of [withoutJudgeSecrets(env), toolEnv(env)])
      assert.deepEqual(
        Object.keys(out).filter((k) => k.startsWith('VGATE_')),
        ['VGATE_SERVER'],
      );
  });
});

describe('the runtime for code that runs in the CLI process itself', () => {
  // `vgate up` writes a declared environment in the CLI process, not in a step: stepEnv's VGATE_RUNTIME never reaches it,
  // and in the standalone binary the sources the grpc-sim and iso8583-sim kinds copy are not next to their own code.
  it('exposeRuntime sets VGATE_RUNTIME for this process and never overrides a value that is already set', () => {
    const env: NodeJS.ProcessEnv = {};
    exposeRuntime({ root: '/runtime/a' } as Runtime, env);
    assert.equal(env.VGATE_RUNTIME, '/runtime/a');
    exposeRuntime({ root: '/runtime/b' } as Runtime, env);
    assert.equal(env.VGATE_RUNTIME, '/runtime/a');
  });

  it('prepare, which every command that starts an environment calls, exposes the runtime it prepared', () => {
    const runtime = currentRuntime();
    const before = process.env.VGATE_RUNTIME;
    delete process.env.VGATE_RUNTIME;
    try {
      // The project is the runtime itself: nothing is linked, nothing is written.
      const ready = prepare(
        {
          root: runtime.root,
          servicesDir: join(runtime.root, 'regression'),
          reportsDir: join(runtime.root, 'reports'),
          servicesDirName: 'regression',
          declared: true,
          policy: { autoMerge: 'none' },
        },
        runtime,
        false,
      );
      assert.equal(ready.ok, true, ready.error ?? '');
      assert.equal(process.env.VGATE_RUNTIME, runtime.root);
    } finally {
      if (before === undefined) delete process.env.VGATE_RUNTIME;
      else process.env.VGATE_RUNTIME = before;
    }
  });
});
