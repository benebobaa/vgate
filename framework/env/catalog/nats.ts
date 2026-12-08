/**
 * NATS server with JetStream (`-js`) and HTTP monitoring (`-m 8222`). Option: `streams` (`[{ name, subjects }]`).
 * `nats:2.12.7-alpine` ships only `nats-server` (no `nats` CLI), so `streams` are validated here and created
 * idempotently by `Nats.connect()` on the test side. Exports: `url` (`nats://host:port`), `monitoringUrl`, `host`,
 * `port`, `monitoringPort`.
 */
import { hasControl } from '../../batch/values.ts';
import type { DependencyKind, KindContext } from './types.ts';

const ALLOWED_OPTIONS = new Set(['streams']);
const ALLOWED_STREAM_FIELDS = new Set(['name', 'subjects']);
const STREAM_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const WHITESPACE = /\s/;

export interface NatsStreamSpec {
  name: string;
  subjects: string[];
}

export function validateNatsStreams(raw: unknown, where: string): NatsStreamSpec[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${where} must be a list of { name, subjects }`);
  const out: NatsStreamSpec[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const item: unknown = raw[i];
    const at = `${where}[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`${at} must be { name, subjects }`);
    const record = item as Record<string, unknown>;
    const extra = Object.keys(record).filter((key) => !ALLOWED_STREAM_FIELDS.has(key));
    if (extra.length > 0) throw new Error(`${at} has unknown field(s): ${extra.join(', ')}`);
    const name = record.name;
    if (typeof name !== 'string' || !STREAM_NAME.test(name))
      throw new Error(`${at}.name must match ${STREAM_NAME} (got ${JSON.stringify(name)})`);
    if (seen.has(name)) throw new Error(`${where}: duplicate stream name ${JSON.stringify(name)}`);
    seen.add(name);
    const subjects = record.subjects;
    if (
      !Array.isArray(subjects) ||
      subjects.length === 0 ||
      !subjects.every((s) => typeof s === 'string' && s !== '' && !WHITESPACE.test(s) && !hasControl(s))
    )
      throw new Error(`${at}.subjects must be a non-empty list of NATS subjects without whitespace`);
    out.push({ name, subjects: [...(subjects as string[])] });
  }
  return out;
}

export function natsOptions(ctx: KindContext): { streams: NatsStreamSpec[] } {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) throw new Error(`${ctx.name}: unknown nats option(s): ${unknown.join(', ')}`);
  return { streams: validateNatsStreams(ctx.options.streams, `${ctx.name}.streams`) };
}

export const nats: DependencyKind = {
  kind: 'nats',
  defaultImage: 'nats:2.12.7-alpine',
  ports: { main: 4222, monitoring: 8222 },
  // JetStream with a container-local store dir (a sealed environment needs no persistence). The server itself is small
  // (about 10 MB resident idle), so no memory flag is needed; JetStream's own limits only cap, they do not reserve.
  command: (ctx) => {
    natsOptions(ctx);
    return ['nats-server', '-js', '-sd', '/tmp/nats-js', '-m', '8222'];
  },
  // Monitoring /healthz with js-enabled-only=true returns 200 only once both NATS and JetStream are ready.
  health: {
    exec: ['wget', '-qO-', 'http://127.0.0.1:8222/healthz?js-enabled-only=true'],
  },
  healthTimeout: 60,
  // The image has no `nats` CLI, so each declared stream is created by speaking the NATS protocol with the image's own
  // `nc`: a JetStream API request ($JS.API.STREAM.CREATE.<name>) and its reply checked. The service therefore finds its
  // streams at start, before any test connects. Idempotent (a create with the same configuration succeeds again), as
  // every setup command must be: it is retried until it succeeds. The request travels as an argument, never in the
  // script text, so a subject cannot alter the command. The request's input stays open for 2 s after it is written:
  // busybox nc ends the connection when its input ends, and the server then drops the reply it had not sent yet (seen
  // on Linux amd64, where the reply came after the input had ended).
  setup: (ctx) =>
    natsOptions(ctx).streams.map((stream) => [
      'sh',
      '-c',
      'name="$1"; body="$2"; len=$(printf %s "$body" | wc -c | tr -d " "); ' +
        'reply=$({ printf \'CONNECT {"verbose":false,"pedantic":false,"headers":false}\\r\\nSUB _vgate.reply 1\\r\\n' +
        'PUB $JS.API.STREAM.CREATE.%s _vgate.reply %s\\r\\n%s\\r\\n\' "$name" "$len" "$body"; sleep 2; } | nc -w 2 127.0.0.1 4222); ' +
        'case "$reply" in *\'"error"\'*) printf "%s\\n" "$reply" >&2; exit 1;; *\'"config"\'*) exit 0;; *) exit 1;; esac',
      'sh',
      stream.name,
      JSON.stringify({ name: stream.name, subjects: stream.subjects }),
    ]),
  exports: (endpoint, ctx) => {
    natsOptions(ctx);
    const port = String(endpoint.ports.main);
    const monitoringPort = String(endpoint.ports.monitoring);
    return {
      url: `nats://${endpoint.host}:${port}`,
      monitoringUrl: `http://${endpoint.host}:${monitoringPort}`,
      host: endpoint.host,
      port,
      monitoringPort,
    };
  },
};
