/**
 * Apache ActiveMQ Artemis (AMQP 1.0, Core, OpenWire, STOMP, MQTT).
 *
 * Image note: Apache Artemis graduated to a top-level Apache project after `apache/activemq-artemis:2.44.0-alpine` and
 * publishes 2.50+ under `apache/artemis` with the same `/docker-run.sh`, `/var/lib/artemis-instance` layout, and env
 * variables. Multi-arch (amd64 + arm64), Apache-2.0.
 *
 * Options:
 * - `user` (default `app`), `password` (default `vgate-dev-artemis`): broker and console credentials.
 * - `addresses`: list of multicast (default) or anycast addresses created at instance creation (`name` or
 *   `{ name, routing: 'multicast' | 'anycast' }`).
 * - `queues`: list of anycast (default) or multicast queues created at instance creation (`name` or
 *   `{ name, routing: 'anycast' | 'multicast' }`).
 * - `heap` (default `512M`): JVM maximum heap passed to `artemis create --java-memory`. Artemis's generated
 *   `artemis.profile` sets `-Xms512M`, so 512M is the smallest heap that starts cleanly (~240 MiB RSS, well inside a
 *   7 GB CI runner).
 */
import type { DependencyKind, KindContext } from './types.ts';

export const ARTEMIS_DEFAULT_USER = 'app';
export const ARTEMIS_DEFAULT_PASSWORD = 'vgate-dev-artemis';
export const ARTEMIS_DEFAULT_HEAP = '512M';

const ALLOWED_OPTIONS = new Set(['user', 'password', 'addresses', 'queues', 'heap']);
const DESTINATION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// `/docker-run.sh` passes `${ARTEMIS_USER}` and `${ARTEMIS_PASSWORD}` unquoted to `artemis create`: refuse whitespace,
// control characters and shell metacharacters so credentials are never split or interpreted.
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const UNSAFE_CREDENTIAL = /[\s\0-\x1f\x7f"'\\$`|;&<>()?*[\]{}~!#]/;
const HEAP_SPEC = /^([1-9]\d*)([mMgG])$/;

export type ArtemisRouting = 'anycast' | 'multicast';

export interface ArtemisDestination {
  name: string;
  routing: ArtemisRouting;
}

export interface ArtemisOptions {
  user: string;
  password: string;
  addresses: ArtemisDestination[];
  queues: ArtemisDestination[];
  heap: string;
}

function assertKnownOptions(ctx: KindContext): void {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `${ctx.name}: unknown activemq-artemis option(s): ${unknown.join(', ')} (allowed: ${[...ALLOWED_OPTIONS].join(', ')})`,
    );
  }
}

function readCredential(ctx: KindContext, key: 'user' | 'password', fallback: string): string {
  const raw = ctx.options[key];
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || raw === '') {
    throw new Error(`${ctx.name}: ${key} must be a non-empty string (or left out for the default)`);
  }
  if (UNSAFE_CREDENTIAL.test(raw)) {
    throw new Error(`${ctx.name}: ${key} must not contain whitespace, control characters or shell metacharacters`);
  }
  return raw;
}

function readHeap(ctx: KindContext): string {
  const raw = ctx.options.heap;
  if (raw === undefined) return ARTEMIS_DEFAULT_HEAP;
  if (typeof raw !== 'string') throw new Error(`${ctx.name}: heap must be a JVM size string such as "512M" or "1G"`);
  const match = HEAP_SPEC.exec(raw);
  if (!match) throw new Error(`${ctx.name}: heap ${JSON.stringify(raw)} must be a JVM size such as "512M" or "1G"`);
  const amount = Number(match[1]);
  const mib = match[2].toLowerCase() === 'g' ? amount * 1024 : amount;
  if (mib < 512) {
    throw new Error(
      `${ctx.name}: heap ${JSON.stringify(raw)} is smaller than 512M (Artemis sets -Xms512M in artemis.profile)`,
    );
  }
  return raw;
}

function readDestinations(
  ctx: KindContext,
  key: 'addresses' | 'queues',
  defaultRouting: ArtemisRouting,
): ArtemisDestination[] {
  const raw = ctx.options[key];
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${ctx.name}: ${key} must be a list of names or { name, routing } entries`);
  const seen = new Set<string>();
  const out: ArtemisDestination[] = [];
  for (const item of raw) {
    let name: string;
    let routing: ArtemisRouting = defaultRouting;
    if (typeof item === 'string') {
      name = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const badKeys = Object.keys(obj).filter((k) => k !== 'name' && k !== 'routing');
      if (badKeys.length > 0) {
        throw new Error(`${ctx.name}.${key}: unknown field(s) ${badKeys.join(', ')} (allowed: name, routing)`);
      }
      if (typeof obj.name !== 'string') throw new Error(`${ctx.name}.${key}: each entry needs a string name`);
      name = obj.name;
      if (obj.routing !== undefined) {
        if (obj.routing !== 'anycast' && obj.routing !== 'multicast') {
          throw new Error(`${ctx.name}.${key} (${name}): routing must be "anycast" or "multicast"`);
        }
        routing = obj.routing;
      }
    } else {
      throw new Error(`${ctx.name}: ${key} entries must be strings or { name, routing } objects`);
    }
    if (!DESTINATION_NAME.test(name)) {
      throw new Error(
        `${ctx.name}.${key}: invalid name ${JSON.stringify(name)} (use 1-128 of A-Z a-z 0-9 . _ - starting with alphanumeric)`,
      );
    }
    if (seen.has(name)) throw new Error(`${ctx.name}.${key}: duplicate destination ${JSON.stringify(name)}`);
    seen.add(name);
    out.push({ name, routing });
  }
  return out;
}

/** Validates and resolves `activemq-artemis` options. */
export function artemisOptions(ctx: KindContext): ArtemisOptions {
  assertKnownOptions(ctx);
  return {
    user: readCredential(ctx, 'user', ARTEMIS_DEFAULT_USER),
    password: readCredential(ctx, 'password', ARTEMIS_DEFAULT_PASSWORD),
    addresses: readDestinations(ctx, 'addresses', 'multicast'),
    queues: readDestinations(ctx, 'queues', 'anycast'),
    heap: readHeap(ctx),
  };
}

export const activemqArtemis: DependencyKind = {
  kind: 'activemq-artemis',
  defaultImage: 'apache/artemis:2.50.0-alpine',
  ports: { main: 5672, core: 61616, stomp: 61613, mqtt: 1883, console: 8161 },
  environment: (ctx) => {
    const opts = artemisOptions(ctx);
    const extra = [
      '--http-host 0.0.0.0',
      '--relax-jolokia',
      // Small CI/Docker footprint: skip slow journal autotuning and fsync; keep JVM heap bounded.
      '--no-autotune',
      '--no-fsync',
      `--java-memory ${opts.heap}`,
    ];
    if (opts.addresses.length > 0) {
      extra.push(`--addresses ${opts.addresses.map((d) => `${d.name}:${d.routing}`).join(',')}`);
    }
    if (opts.queues.length > 0) {
      extra.push(`--queues ${opts.queues.map((d) => `${d.name}:${d.routing}`).join(',')}`);
    }
    return {
      ARTEMIS_USER: opts.user,
      ARTEMIS_PASSWORD: opts.password,
      ANONYMOUS_LOGIN: 'false',
      EXTRA_ARGS: extra.join(' '),
    };
  },
  // Proves both that the AMQP 1.0 acceptor on 5672 is listening and that Artemis's broker MBean reports Started=true.
  // Credentials come from the container's own environment and go in a Basic header (so special chars never break URL parsing).
  health: {
    exec: [
      'sh',
      '-c',
      'nc -z 127.0.0.1 5672 && AUTH=$(printf "%s:%s" "$ARTEMIS_USER" "$ARTEMIS_PASSWORD" | base64 | tr -d "\\n") && wget -qO- --header="Origin: http://localhost" --header="Authorization: Basic $AUTH" "http://127.0.0.1:8161/console/jolokia/read/org.apache.activemq.artemis:broker=%220.0.0.0%22/Started" | grep -q \'"value":true\'',
    ],
  },
  healthTimeout: 120,
  exports: (endpoint, ctx) => {
    const opts = artemisOptions(ctx);
    const auth = `${encodeURIComponent(opts.user)}:${encodeURIComponent(opts.password)}`;
    const amqpUrl = `amqp://${auth}@${endpoint.host}:${endpoint.ports.main}`;
    return {
      url: amqpUrl,
      amqpUrl,
      coreUrl: `tcp://${endpoint.host}:${endpoint.ports.core}`,
      openwireUrl: `tcp://${endpoint.host}:${endpoint.ports.core}`,
      stompUrl: `stomp://${endpoint.host}:${endpoint.ports.stomp}`,
      mqttUrl: `mqtt://${endpoint.host}:${endpoint.ports.mqtt}`,
      consoleUrl: `http://${endpoint.host}:${endpoint.ports.console}`,
      // The console's Jolokia API with the broker's credentials: the test helper checks a queue exists before attaching.
      managementUrl: `http://${auth}@${endpoint.host}:${endpoint.ports.console}`,
      host: endpoint.host,
      port: String(endpoint.ports.main),
      corePort: String(endpoint.ports.core),
      stompPort: String(endpoint.ports.stomp),
      mqttPort: String(endpoint.ports.mqtt),
      consolePort: String(endpoint.ports.console),
      user: opts.user,
      password: opts.password,
    };
  },
};
