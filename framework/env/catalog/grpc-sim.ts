/**
 * vgate's gRPC simulator (docs/grpc.md): a real gRPC server (HTTP/2, plain text) held to the provider's `.proto`, with
 * a JSON admin API the tests drive (framework/grpc/sim). It runs one JavaScript file vgate bundles at the moment the
 * environment is written (esbuild, from the runtime's node_modules) in a pinned Node image, so the app on the sealed
 * network reaches it by name and no vgate image is published.
 *
 * Options: `contract` (the service's root `.proto`, under `<service>/deps/`; the same file the test side names; it and
 * every file it imports are copied into the environment directory, imports never resolved from anywhere else) and
 * `service` (one proto service of the file, when it declares several). `serviceDir` is filled in by vgate
 * (framework/env/declare.ts) with the service's own directory, so the sandbox is `<service>/deps` exactly as on the test
 * side (framework/deps/legacy-config.ts) and in the guard (cli/provider-contracts.ts), however `deps/` directories nest.
 *
 * Exports: `host`, `port` (gRPC, h2c), `url` (`host:port`, what a gRPC client dials), `adminUrl`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { ProtoContract } from '../../grpc/proto.ts';
import { findRuntimeRoot } from './runtime-root.ts';
import type { DependencyKind, KindContext } from './types.ts';

const CONTAINER_DIR = '/opt/grpc-sim';
const ALLOWED_OPTIONS = new Set(['contract', 'service', 'serviceDir']);

/** Output of the simulator bundle for this process: it depends on source files only, so it is built once. */
let bundled: string | undefined;

/**
 * The simulator (framework/grpc/sim/main.ts and everything it imports, `@grpc/grpc-js` and `protobufjs` included) as one
 * ES module for Node 24. Deterministic: same sources and same dependency versions give the same bytes. Nothing of the
 * host is in it: module comments are paths relative to the runtime root with pnpm's store directories removed, and there
 * is no source map.
 *
 * Only what the simulator runs is bundled: `@grpc/proto-loader` (which grpc-js loads lazily for channelz and ORCA, and
 * which would bring a second protobufjs) is replaced by a stub. esbuild drops the licence text of packages that carry it
 * in a LICENSE file only, so the bundle starts with one notice block: name, version, SPDX licence and the full licence
 * text of every package in it, read from the runtime's node_modules.
 *
 * esbuild is a direct dependency of the runtime (package.json). It is loaded here, when a gRPC simulator is declared,
 * and not at import time: the catalog is imported by every command, and only a project with a `grpc-sim` needs it.
 */
export function buildGrpcSimulatorBundle(): string {
  const runtimeRoot = findGrpcRuntimeRoot();
  const { buildSync } = loadEsbuild(runtimeRoot);
  const result = buildSync({
    absWorkingDir: runtimeRoot,
    entryPoints: [SIMULATOR_ENTRY],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    write: false,
    sourcemap: false,
    legalComments: 'none',
    metafile: true,
    logLevel: 'silent',
    alias: { '@grpc/proto-loader': `./${PROTO_LOADER_STUB}` },
    // The bundled CommonJS packages call require() for node: builtins.
    banner: {
      js: "import { createRequire as __vgateRequire } from 'node:module';\nconst require = __vgateRequire(import.meta.url);",
    },
  });
  if (result.outputFiles.length !== 1) throw new Error('grpc-sim: the simulator bundle must be exactly one file');
  const code = result.outputFiles[0].text.replace(PNPM_STORE_PATH, 'node_modules/');
  return `${licenseNotices(runtimeRoot, Object.keys(result.metafile.inputs))}${code}`;
}

const SIMULATOR_ENTRY = 'framework/grpc/sim/main.ts';
const PROTO_LOADER_STUB = 'framework/grpc/sim/no-proto-loader.ts';
/** `node_modules/.pnpm/<name>@<version>/node_modules/` in a module path: the store directory says nothing a reader needs. */
const PNPM_STORE_PATH = /node_modules\/\.pnpm\/[^/\s"']+\/node_modules\//g;

/** The package directories (relative to the runtime root) that the bundle's inputs come from. */
function bundledPackages(inputs: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const input of inputs) {
    const match = /^(node_modules\/\.pnpm\/[^/]+\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (match) dirs.add(match[1]);
  }
  return [...dirs].sort();
}

/** One comment block with the licence of every bundled package: name@version, SPDX id, then the LICENSE file's text. */
function licenseNotices(runtimeRoot: string, inputs: readonly string[]): string {
  const notices = bundledPackages(inputs).map((dir) => {
    const absolute = join(runtimeRoot, dir);
    const pkg = JSON.parse(readFileSync(join(absolute, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      license?: string;
    };
    const file = readdirSync(absolute).find((name) => /^licen[cs]e(\.(md|txt))?$/i.test(name));
    const text = file ? readFileSync(join(absolute, file), 'utf8').trim() : '(no licence file in the package)';
    return `${pkg.name}@${pkg.version} (${pkg.license ?? 'no licence field'})\n\n${text}`;
  });
  const body = notices.join('\n\n----------------------------------------\n\n');
  return `/*! Third-party notices of the vgate gRPC simulator bundle\n\n${body.replace(/\*\//g, '*\\/')}\n*/\n`;
}

/**
 * esbuild from the runtime's node_modules, by the path of its main file: a bare `require('esbuild')` is not resolved
 * from inside a Bun-compiled binary, a file path is (checked with `bun build --compile`).
 */
function loadEsbuild(runtimeRoot: string): typeof import('esbuild') {
  const dir = join(runtimeRoot, 'node_modules', 'esbuild');
  const { main } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { main?: string };
  return createRequire(join(runtimeRoot, 'package.json'))(join(dir, main ?? 'lib/main.js')) as typeof import('esbuild');
}

/** The runtime with the simulator's sources and esbuild (`VGATE_RUNTIME`, or this checkout): see runtime-root.ts. */
function findGrpcRuntimeRoot(): string {
  return findRuntimeRoot('grpc-sim', [SIMULATOR_ENTRY, PROTO_LOADER_STUB, 'node_modules/esbuild/package.json']);
}

/** `buildGrpcSimulatorBundle()`, built once per process. */
export function bundleGrpcSimulator(): string {
  bundled ??= buildGrpcSimulatorBundle();
  return bundled;
}

function checkOptions(ctx: KindContext): void {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `grpc-sim ${ctx.name}: unknown option(s) ${unknown.join(', ')} (allowed: ${[...ALLOWED_OPTIONS].join(', ')})`,
    );
  }
}

function requireContract(ctx: KindContext): string {
  checkOptions(ctx);
  const contract = ctx.options.contract;
  if (typeof contract !== 'string' || contract === '') {
    throw new Error(`grpc-sim ${ctx.name}: option "contract" is required (the service's root .proto under deps/)`);
  }
  return contract;
}

function optionalService(ctx: KindContext): string | undefined {
  const service = ctx.options.service;
  if (service === undefined) return undefined;
  if (typeof service !== 'string' || service === '')
    throw new Error(`grpc-sim ${ctx.name}: option "service" must be a non-empty string`);
  return service;
}

/**
 * The sandbox of the contract and everything it imports: `<service>/deps`, the same directory the test side
 * (framework/deps/legacy-config.ts) and the guard (cli/provider-contracts.ts) use. `serviceDir` is the service's own
 * directory, filled in by vgate when it reads service.yaml; it is never guessed from where the contract sits.
 */
export function grpcSimDepsDir(ctx: KindContext): string {
  const serviceDir = ctx.options.serviceDir;
  if (typeof serviceDir !== 'string' || serviceDir === '') {
    throw new Error(`grpc-sim ${ctx.name}: serviceDir is missing (vgate sets it from service.yaml; do not write it)`);
  }
  return resolve(serviceDir, 'deps');
}

/** Where the root `.proto` sits inside the container's `proto/` directory, as a POSIX path. */
function containerContract(ctx: KindContext): { depsDir: string; relative: string } {
  const contract = requireContract(ctx);
  const depsDir = grpcSimDepsDir(ctx);
  const inside = relative(depsDir, resolve(contract));
  if (!/\.proto$/i.test(contract) || inside === '' || inside.startsWith('..') || isAbsolute(inside)) {
    throw new Error(`grpc-sim ${ctx.name}: the contract ${contract} must be a .proto file inside ${depsDir}`);
  }
  return { depsDir, relative: inside.split(sep).join(posix.sep) };
}

export const grpcSim: DependencyKind = {
  kind: 'grpc-sim',
  defaultImage: 'node:24.23.0-alpine3.24',
  ports: { main: 50051, admin: 8080 },
  pathOptions: ['contract'],
  serviceDirOption: 'serviceDir',
  files: (ctx) => {
    const { depsDir } = containerContract(ctx);
    // Loading it here refuses what the simulator would refuse (imports leaving deps/, URLs, no service), before any
    // container starts, and names exactly the files the simulator may read.
    const contract = ProtoContract.load(requireContract(ctx), { rootDir: depsDir, service: optionalService(ctx) });
    const out: Record<string, string> = { 'sim.mjs': bundleGrpcSimulator() };
    for (const file of contract.loadedFiles) {
      out[posix.join('proto', relative(depsDir, file).split(sep).join(posix.sep))] = readFileSync(file, 'utf8');
    }
    return out;
  },
  mounts: (ctx) => {
    if (!ctx.envDir) throw new Error(`grpc-sim ${ctx.name}: envDir is required to mount simulator files`);
    return { [join(ctx.envDir, ctx.name)]: CONTAINER_DIR };
  },
  command: (ctx) => {
    const service = optionalService(ctx);
    return [
      'node',
      `${CONTAINER_DIR}/sim.mjs`,
      `${CONTAINER_DIR}/proto/${containerContract(ctx).relative}`,
      '--root',
      `${CONTAINER_DIR}/proto`,
      ...(service ? ['--service', service] : []),
      '--grpc-port',
      '50051',
      '--admin-port',
      '8080',
      '--host',
      '0.0.0.0',
    ];
  },
  // The admin API answers only after the contract loaded and the gRPC port listens (framework/grpc/sim/admin.ts).
  health: { exec: ['wget', '-q', '-O-', 'http://127.0.0.1:8080/__admin/health'] },
  exports: (endpoint) => ({
    host: endpoint.host,
    port: String(endpoint.ports.main),
    url: `${endpoint.host}:${endpoint.ports.main}`,
    adminUrl: `http://${endpoint.host}:${endpoint.ports.admin}`,
  }),
};
