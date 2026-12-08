/**
 * The three readers of a gRPC contract resolve the same sandbox: the test side (`grpc-stub`, framework/deps/legacy-config.ts),
 * the simulator's files (`grpc-sim`, framework/env/catalog/grpc-sim.ts) and the guard (cli/provider-contracts.ts). With a
 * `deps/` directory nested inside `<service>/deps`, the simulator used to take the NEAREST one and load another
 * contract than the tests did.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { after, describe, it } from 'node:test';
import { parseLegacyDependency } from '../framework/deps/legacy-config.ts';
import { grpcSim } from '../framework/env/catalog/grpc-sim.ts';
import { parseEnvironment } from '../framework/env/declare.ts';
import { ProtoContract } from '../framework/grpc/proto.ts';
import { collectProviderContracts } from './provider-contracts.ts';

const tmp = mkdtempSync(join(tmpdir(), 'vgate-grpc-deps-dir-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function write(rel: string, text: string): void {
  const file = join(tmp, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

// Two foo.proto: <service>/deps/foo.proto (what x.proto imports, from the root of deps/) and one under a nested deps/.
write(
  'svc/deps/foo.proto',
  'syntax = "proto3"; package foo; message Req { string a = 1; } message Res { string r = 1; }',
);
write(
  'svc/deps/vendor/deps/foo.proto',
  'syntax = "proto3"; package foo; message Req { string a = 1; string card_number = 2; } message Res { string r = 1; string extra = 2; }',
);
write(
  'svc/deps/vendor/deps/sub/x.proto',
  'syntax = "proto3"; package x; import "foo.proto"; service X { rpc Do (foo.Req) returns (foo.Res); }',
);
write('other/x.proto', 'syntax = "proto3"; package x; message E {} service X { rpc Do (E) returns (E); }');

const serviceDir = join(tmp, 'svc');

function yaml(contract: string): string {
  return [
    'name: svc',
    'environment:',
    '  app: { image: "app:1", port: 80 }',
    '  dependencies:',
    `    x: { kind: grpc-sim, contract: ${contract} }`,
    'environments:',
    '  local:',
    '    disposable: true',
    '    dependencies:',
    `      x: { kind: grpc-stub, adminUrl: "http://x:8080", contract: ${contract} }`,
  ].join('\n');
}

/** What each of the three loads for `contract` (a path relative to the service directory), relative to <service>/deps. */
function loaded(contract: string): { tests: string[]; sim: string[]; guard: string[] } {
  const rel = (file: string) => relative(join(serviceDir, 'deps'), file).split('\\').join('/');

  const testSide = parseLegacyDependency(
    'grpc-stub',
    { kind: 'grpc-stub', adminUrl: 'http://x:8080', contract },
    'dep',
    serviceDir,
  );
  assert.ok(testSide && testSide.kind === 'grpc-stub');
  const tests = ProtoContract.load(testSide.contract, { rootDir: testSide.depsDir }).loadedFiles.map(rel);

  // The options the simulator gets come out of service.yaml's parser, which fills in serviceDir.
  const decl = parseEnvironment(
    { app: { image: 'app:1', port: 80 }, dependencies: { x: { kind: 'grpc-sim', contract } } },
    { service: serviceDir, project: tmp },
  )!;
  const files = grpcSim.files!({
    name: 'x',
    options: decl.dependencies.x.options,
    envDir: join(tmp, 'env'),
    internal: { host: 'x', ports: {} },
    external: { host: '127.0.0.1', ports: {} },
  });
  const sim = Object.keys(files)
    .filter((key) => key.startsWith('proto/'))
    .map((key) => key.slice('proto/'.length));

  const guard = [
    ...collectProviderContracts(yaml(contract), 'svc', (path) => {
      try {
        return readFileSync(join(tmp, path), 'utf8');
      } catch {
        return undefined;
      }
    }).files.keys(),
  ].map((path) => path.replace(/^svc\/deps\//, ''));
  return { tests: tests.sort(), sim: sim.sort(), guard: guard.sort() };
}

describe('the test side, the simulator and the guard read the same contract files', () => {
  it('on a tree with a nested deps/ directory, all three load <service>/deps/foo.proto, not the nested copy', () => {
    const expected = ['foo.proto', 'vendor/deps/sub/x.proto'];
    const { tests, sim, guard } = loaded('deps/vendor/deps/sub/x.proto');
    assert.deepEqual(tests, expected);
    assert.deepEqual(sim, expected, 'the simulator took the nearest deps/ and loaded vendor/deps/foo.proto');
    assert.deepEqual(guard, expected);
  });

  it('all three refuse a contract outside <service>/deps', () => {
    assert.throws(
      () =>
        parseLegacyDependency(
          'grpc-stub',
          { kind: 'grpc-stub', adminUrl: 'http://x:8080', contract: '../other/x.proto' },
          'dep',
          serviceDir,
        ),
      /must be a \.proto file inside deps\//,
    );
    const decl = parseEnvironment(
      { app: { image: 'app:1', port: 80 }, dependencies: { x: { kind: 'grpc-sim', contract: '../other/x.proto' } } },
      { service: serviceDir, project: tmp },
    )!;
    assert.throws(
      () =>
        grpcSim.files!({
          name: 'x',
          options: decl.dependencies.x.options,
          internal: { host: 'x', ports: {} },
          external: { host: '127.0.0.1', ports: {} },
        }),
      /must be a \.proto file inside/,
    );
    const findings = collectProviderContracts(yaml('../other/x.proto'), 'svc', () => undefined).errors;
    assert.ok(
      findings.some((e) => /must be a \.proto file inside svc\/deps\//.test(e.detail)),
      JSON.stringify(findings),
    );
  });

  it('refuses service.yaml writing the option that vgate sets itself', () => {
    assert.throws(
      () =>
        parseEnvironment(
          {
            app: { image: 'app:1', port: 80 },
            dependencies: { x: { kind: 'grpc-sim', contract: 'deps/vendor/deps/sub/x.proto', serviceDir: '/' } },
          },
          { service: serviceDir, project: tmp },
        ),
      /serviceDir is set by vgate/,
    );
  });
});
