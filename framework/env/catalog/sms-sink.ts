/**
 * vgate's SMS sink (docs/otp.md, docs/catalog.md): the stand-in for the SMS provider a service sends one-time codes
 * through. vgate's own HTTP server (framework/sms), run as TypeScript by the pinned Node image from files written into
 * the environment directory and mounted read-only (as the ISO 8583 simulator is): no vgate image is published.
 *
 * Options: `twilio: false` switches the Twilio-shaped route off (the request gets 404 and is journaled). Nothing else.
 * Exports: `url` (what the service's SMS provider base URL is set to), `adminUrl` (the tests' API), `host`, `port`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findRuntimeRoot } from './runtime-root.ts';
import type { DependencyKind, KindContext } from './types.ts';

const CONTAINER_DIR = '/opt/sms-sink';
const ALLOWED_OPTIONS = new Set(['twilio']);

/** Source files copied into `<envDir>/<name>/` keeping their relative layout (`sms/*` next to each other). */
export const SMS_SINK_SOURCE_FILES: readonly string[] = ['sms/sink-main.ts', 'sms/sink-server.ts', 'sms/e164.ts'];

/** `twilio` (default true), and no other option: a typo would be silently ignored. */
function twilioOn(ctx: Pick<KindContext, 'name' | 'options'>): boolean {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0)
    throw new Error(
      `${ctx.name}: unknown sms-sink option(s): ${unknown.join(', ')} (allowed: ${[...ALLOWED_OPTIONS].join(', ')})`,
    );
  const twilio = ctx.options.twilio;
  if (twilio !== undefined && typeof twilio !== 'boolean')
    throw new Error(`${ctx.name}: sms-sink option twilio must be true or false (got ${JSON.stringify(twilio)})`);
  return twilio !== false;
}

export const smsSink: DependencyKind = {
  kind: 'sms-sink',
  defaultImage: 'node:24.23.0-alpine3.24',
  ports: { main: 8080, admin: 8081 },
  validate: (ctx) => void twilioOn(ctx),
  files: (ctx) => {
    twilioOn(ctx);
    // The runtime's sources (VGATE_RUNTIME, or this checkout): in the standalone binary this file's directory holds none.
    const frameworkDir = join(
      findRuntimeRoot(
        'sms-sink',
        SMS_SINK_SOURCE_FILES.map((rel) => `framework/${rel}`),
      ),
      'framework',
    );
    const out: Record<string, string> = { 'package.json': '{"type":"module"}\n' };
    for (const rel of SMS_SINK_SOURCE_FILES) out[rel] = readFileSync(join(frameworkDir, rel), 'utf8');
    return out;
  },
  mounts: (ctx) => {
    if (!ctx.envDir) throw new Error(`sms-sink ${ctx.name}: envDir is required to mount sink files`);
    return { [join(ctx.envDir, ctx.name)]: CONTAINER_DIR };
  },
  command: (ctx) => [
    'node',
    `${CONTAINER_DIR}/sms/sink-main.ts`,
    '--host',
    '0.0.0.0',
    '--port',
    '8080',
    '--admin-port',
    '8081',
    ...(twilioOn(ctx) ? [] : ['--no-twilio']),
  ],
  health: { http: { port: 'admin', path: '/__admin/health' } },
  exports: (endpoint) => ({
    host: endpoint.host,
    port: String(endpoint.ports.main),
    url: `http://${endpoint.host}:${endpoint.ports.main}`,
    adminUrl: `http://${endpoint.host}:${endpoint.ports.admin}`,
  }),
};
