/**
 * Everything that runs a service's tests by Playwright project (mutation, resources, migrations, the runner's agent-test
 * verification) takes the project names from the service (framework/ui/projects.ts) and fails closed when nothing ran:
 * a UI service has no `api` project, and a run of zero tests must never read as a pass.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { readProject } from '../framework/project.ts';
import { mainProjectArgs } from '../framework/ui/projects.ts';
import { currentRuntime } from './runtime.ts';
import { runTests } from './scratch.ts';

const runtime = currentRuntime();
const dirs: string[] = [];
// The framework's global setup wants the app reachable before any test runs.
const app = createServer((_req, res) => res.end('up'));
let port = 0;
before(
  () =>
    new Promise<void>((done) =>
      app.listen(0, '127.0.0.1', () => ((port = (app.address() as AddressInfo).port), done())),
    ),
);
after(() => {
  app.close();
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

/** A throwaway project with one service: `ui` is its `ui:` line, `spec` the text of its one spec (none: no spec). */
function project(ui: string | undefined, spec?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'vgate-scratch-projects-'));
  dirs.push(dir);
  const svc = join(dir, 'services', 'web');
  mkdirSync(join(svc, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'vgate.yaml'), 'version: 0.0.0\nservicesDir: services\n');
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
  writeFileSync(
    join(svc, 'service.yaml'),
    [
      'name: web',
      ...(ui ? [ui] : []),
      'environments:',
      '  local:',
      '    disposable: true',
      `    baseUrl: http://127.0.0.1:${port}`,
      '    healthPath: /',
      '',
    ].join('\n'),
  );
  if (spec) writeFileSync(join(svc, 'tests', 'a.spec.ts'), spec);
  return { dir, svc };
}

describe('the projects a service runs under', () => {
  it('names api for an API service, and one project per declared browser for a UI service', () => {
    assert.deepEqual(mainProjectArgs(project(undefined).svc), ['--project', 'api']);
    assert.deepEqual(mainProjectArgs(project('ui: {}').svc), ['--project', 'chromium']);
    assert.deepEqual(mainProjectArgs(project('ui: { browsers: [webkit, firefox] }').svc), [
      '--project',
      'webkit',
      '--project',
      'firefox',
    ]);
  });

  it('refuses to guess when the service cannot be read', () => {
    assert.throws(() => mainProjectArgs(join(tmpdir(), 'vgate-no-such-service')), /does not exist/);
    assert.throws(() => mainProjectArgs(project('ui: { browsers: [] }').svc), /is empty/);
  });
});

describe('runTests fails closed', () => {
  const run = (dir: string) => runTests(readProject(dir), runtime, 'web', 'local', { stopAtFirstFailure: false });

  it('runs a UI service under its own browser project, not under api (which it does not have)', async () => {
    const { dir } = project(
      'ui: { browsers: [chromium] }',
      `import pw from ${JSON.stringify(join(runtime.root, 'node_modules', '@playwright', 'test', 'index.js'))};\nconst { test } = pw;\ntest('[X-1] runs', async () => {});\n`,
    );
    const ran = await run(dir);
    assert.equal(ran.error, undefined, ran.out);
    assert.equal(ran.cases.length, 1);
    assert.match(ran.cases[0].title, /^\[chromium\] \[X-1\] runs$/);
  });

  it('is an error when no test ran: an empty run proves nothing', async () => {
    const ran = await run(project('ui: { browsers: [chromium] }').dir);
    assert.ok(ran.error, 'no spec, no test, an error rather than a pass');
    assert.deepEqual(ran.cases, []);
  });

  it('is an error when the service cannot say which projects to run', async () => {
    const { dir, svc } = project('ui: { browsers: [chromium] }');
    rmSync(join(svc, 'service.yaml'));
    const ran = await run(dir);
    assert.match(ran.error ?? '', /test projects cannot be determined/);
    assert.equal(ran.summary, undefined);
  });
});
