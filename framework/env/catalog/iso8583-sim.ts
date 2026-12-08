/**
 * vgate's ISO 8583 simulator (docs/legacy.md, "ISO 8583"): a framed TCP listener and a WireMock-shaped admin API,
 * running vgate's own simulator files (written into the environment directory by `files`) in a pinned Node image.
 * OWNED BY THE ISO 8583 BUILDER: keeps the kind's name, image, ports and export name.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadSpec } from '../../iso8583/spec-yaml.ts';
import { findRuntimeRoot } from './runtime-root.ts';
import type { DependencyKind, KindContext } from './types.ts';

const CONTAINER_DIR = '/opt/iso8583-sim';

/** Source files copied into `<envDir>/<name>/` keeping their relative import layout (`sim/*` -> `../iso8583/*`). */
export const SIMULATOR_SOURCE_FILES: readonly string[] = [
  'sim/main.ts',
  'sim/server.ts',
  'iso8583/spec.ts',
  'iso8583/codec.ts',
  'iso8583/rules.ts',
];

function requireSpecPath(ctx: KindContext): string {
  const specPath = ctx.options.spec;
  if (typeof specPath !== 'string' || specPath === '') {
    throw new Error(`iso8583-sim ${ctx.name}: option "spec" is required`);
  }
  return specPath;
}

export const iso8583Sim: DependencyKind = {
  kind: 'iso8583-sim',
  defaultImage: 'node:24.23.0-alpine3.24',
  ports: { main: 8583, admin: 8080 },
  pathOptions: ['spec'],
  files: (ctx) => {
    const spec = loadSpec(requireSpecPath(ctx));
    // The runtime's sources (VGATE_RUNTIME, or this checkout): in the standalone binary this file's directory holds none.
    const frameworkDir = join(
      findRuntimeRoot(
        'iso8583-sim',
        SIMULATOR_SOURCE_FILES.map((rel) => `framework/${rel}`),
      ),
      'framework',
    );
    const out: Record<string, string> = {
      'package.json': '{"type":"module"}\n',
      'spec.json': `${JSON.stringify(spec, null, 2)}\n`,
    };
    for (const rel of SIMULATOR_SOURCE_FILES) {
      out[rel] = readFileSync(join(frameworkDir, rel), 'utf8');
    }
    return out;
  },
  mounts: (ctx) => {
    if (!ctx.envDir) {
      throw new Error(`iso8583-sim ${ctx.name}: envDir is required to mount simulator files`);
    }
    return { [join(ctx.envDir, ctx.name)]: CONTAINER_DIR };
  },
  command: () => [
    'node',
    `${CONTAINER_DIR}/sim/main.ts`,
    `${CONTAINER_DIR}/spec.json`,
    '--tcp-port',
    '8583',
    '--admin-port',
    '8080',
    '--host',
    '0.0.0.0',
  ],
  health: { http: { port: 'admin', path: '/__admin/health' } },
  exports: (endpoint) => ({
    host: endpoint.host,
    port: String(endpoint.ports.main),
    url: `tcp://${endpoint.host}:${endpoint.ports.main}`,
    adminUrl: `http://${endpoint.host}:${endpoint.ports.admin}`,
  }),
};
