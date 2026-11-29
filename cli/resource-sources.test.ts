import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isServiceAppPath, resourceSources } from './resource-sources.ts';

const project = { servicesDirName: 'regression' };
const of = (files: string[], paths?: string[], prefix = '') =>
  resourceSources(project, { prefix, files }, { name: 'orders', paths });

describe('resourceSources', () => {
  it('counts what reaches the running app, mutable or not', () => {
    const files = [
      'src/orders/handler.go',
      'go.sum',
      'requirements.txt',
      'CMakeLists.txt',
      'Dockerfile',
      'db/migrations/0003_drop_index.sql',
      'config/app.yaml',
      'src/ab-test.ts',
      'src/pool-spec.ts',
      'src/fixtures/defaults.ts',
      'app/docs/schema.json',
      'docs/docs.go',
      'docs/diagram.png',
      'app/ab_test.py',
      'src/main/java/LoadTest.java',
      'api/openapi.spec.yaml',
    ];
    assert.deepEqual(of(files), files);
  });

  it('never counts prose, unambiguous test code, other services or the service own verification files', () => {
    assert.deepEqual(
      of([
        'README.md',
        'docs/arch.md',
        'src/orders/handler_test.go',
        'src/orders/handler.test.ts',
        'src/__tests__/a.ts',
        'regression/payments/app/main.ts',
        'regression/payments/Dockerfile',
        'regression/orders/tests/orders.spec.ts',
        'regression/orders/service.yaml',
        'regression/orders/openapi.yaml',
        'regression/orders/inventory.yaml',
        'regression/orders/seed.sql',
        'regression/orders/support/seed.ts',
      ]),
      [],
    );
  });

  it("counts the app kept in the service's directory, top-level files included", () => {
    const files = [
      'regression/orders/app/server.ts',
      'regression/orders/Dockerfile',
      'regression/orders/package.json',
      'regression/orders/go.mod',
      'regression/orders/main.go',
      'regression/orders/stack.sh',
    ];
    assert.deepEqual(of(files), files);
  });

  it('with paths, counts what they name plus the app files of its own directory', () => {
    assert.deepEqual(
      of(
        ['services/orders/main.go', 'services/billing/main.go', 'go.sum', 'regression/orders/Dockerfile'],
        ['services/orders/**', 'go.sum'],
      ),
      ['services/orders/main.go', 'go.sum', 'regression/orders/Dockerfile'],
    );
  });

  it('honours the project prefix inside a monorepo', () => {
    assert.deepEqual(
      of(['api/regression/orders/tests/a.spec.ts', 'api/docs/x.md', 'api/src/main.ts'], undefined, 'api/'),
      ['api/src/main.ts'],
    );
  });
});

describe('isServiceAppPath', () => {
  it('splits a service directory into the app and its verification', () => {
    for (const app of ['Dockerfile', 'package.json', 'main.go', 'stack.sh', 'app/server.ts', 'src/a.ts'])
      assert.equal(isServiceAppPath(app), true, app);
    for (const verification of [
      'service.yaml',
      'openapi.yaml',
      'inventory.yaml',
      'known-failures.yaml',
      'seed.sql',
      'README.md',
      'tsconfig.json',
      'tests/a.spec.ts',
      'support/fixtures.ts',
      'generated/openapi.ts',
      'deps/payments.openapi.yaml',
    ])
      assert.equal(isServiceAppPath(verification), false, verification);
  });
});
