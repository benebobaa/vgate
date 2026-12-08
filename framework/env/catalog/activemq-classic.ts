/**
 * Apache ActiveMQ Classic 6.x (AMQP 1.0, OpenWire, STOMP, MQTT, WebSocket).
 *
 * The default `activemq.xml` in `apache/activemq-classic:6.2.0` enables all five connectors out of the box (AMQP 1.0 on
 * 5672, OpenWire on 61616, STOMP on 61613, MQTT on 1883, WS on 61614) plus the web console / Jolokia API on 8161.
 *
 * Options:
 * - `user` (default `app`), `password` (default `vgate-dev-activemq`): broker connection credentials
 *   (`simpleAuthenticationPlugin` enabled by `ACTIVEMQ_CONNECTION_USER`).
 * - `queues`: list of queue names created eagerly via Jolokia in `setup`.
 * - `topics`: list of topic names created eagerly via Jolokia in `setup`.
 * - `heap` (default `-Xms128m -Xmx384m`): JVM memory options. Both `ACTIVEMQ_OPTS_MEMORY` and `ACTIVEMQ_OPTS` are set
 *   because the image's default `ACTIVEMQ_OPTS` hardcodes `-Xmx1G`, which crowds a 7 GB CI runner (~255 MiB RSS at 384m).
 */
import type { DependencyKind, KindContext } from './types.ts';

export const ACTIVEMQ_CLASSIC_DEFAULT_USER = 'app';
export const ACTIVEMQ_CLASSIC_DEFAULT_PASSWORD = 'vgate-dev-activemq';
export const ACTIVEMQ_CLASSIC_DEFAULT_HEAP = '-Xms128m -Xmx384m';

const ALLOWED_OPTIONS = new Set(['user', 'password', 'queues', 'topics', 'heap']);
const DESTINATION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// The image's entrypoint substitutes credentials with `sed -i "s/.../${VAR}/"`: refuse `/`, `&`, `\`, whitespace and
// control characters so sed replacement is always literal.
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const UNSAFE_CREDENTIAL = /[\s\0-\x1f\x7f/\\&"'$`|;<>()?*[\]{}~!#=]/;
const HEAP_FLAG = /^-Xm[sx][1-9]\d*[mMgG]$/;

export interface ActiveMqClassicOptions {
  user: string;
  password: string;
  queues: string[];
  topics: string[];
  heap: string;
}

function assertKnownOptions(ctx: KindContext): void {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `${ctx.name}: unknown activemq-classic option(s): ${unknown.join(', ')} (allowed: ${[...ALLOWED_OPTIONS].join(', ')})`,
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
    throw new Error(
      `${ctx.name}: ${key} must not contain whitespace, control characters, "/", "&", "=" or shell metacharacters`,
    );
  }
  return raw;
}

function readHeap(ctx: KindContext): string {
  const raw = ctx.options.heap;
  if (raw === undefined) return ACTIVEMQ_CLASSIC_DEFAULT_HEAP;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`${ctx.name}: heap must be JVM memory flags such as "-Xms128m -Xmx384m"`);
  }
  const parts = raw.trim().split(/\s+/);
  if (!parts.every((part) => HEAP_FLAG.test(part))) {
    throw new Error(
      `${ctx.name}: heap ${JSON.stringify(raw)} may contain only -Xms/-Xmx flags (e.g. "-Xms128m -Xmx384m")`,
    );
  }
  return parts.join(' ');
}

function readNames(ctx: KindContext, key: 'queues' | 'topics'): string[] {
  const raw = ctx.options[key];
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((name) => typeof name === 'string' && DESTINATION_NAME.test(name))) {
    throw new Error(
      `${ctx.name}.${key} must be a list of valid destination names (1-128 of A-Z a-z 0-9 . _ - starting with alphanumeric)`,
    );
  }
  const list = raw as string[];
  if (new Set(list).size !== list.length) {
    throw new Error(`${ctx.name}.${key} lists a destination twice`);
  }
  return list;
}

/** Validates and resolves `activemq-classic` options. */
export function activeMqClassicOptions(ctx: KindContext): ActiveMqClassicOptions {
  assertKnownOptions(ctx);
  return {
    user: readCredential(ctx, 'user', ACTIVEMQ_CLASSIC_DEFAULT_USER),
    password: readCredential(ctx, 'password', ACTIVEMQ_CLASSIC_DEFAULT_PASSWORD),
    queues: readNames(ctx, 'queues'),
    topics: readNames(ctx, 'topics'),
    heap: readHeap(ctx),
  };
}

export const activemqClassic: DependencyKind = {
  kind: 'activemq-classic',
  defaultImage: 'apache/activemq-classic:6.2.0',
  ports: { main: 5672, openwire: 61616, stomp: 61613, mqtt: 1883, ws: 61614, console: 8161 },
  environment: (ctx) => {
    const opts = activeMqClassicOptions(ctx);
    return {
      ACTIVEMQ_CONNECTION_USER: opts.user,
      ACTIVEMQ_CONNECTION_PASSWORD: opts.password,
      // Keep ACTIVEMQ_WEB_USER as `admin`: entrypoint.sh renames users.properties without updating groups.properties
      // (`admins=admin`), so changing the web username breaks Jetty's `admins` role with HTTP 403.
      ACTIVEMQ_WEB_USER: 'admin',
      ACTIVEMQ_WEB_PASSWORD: opts.password,
      // Cap JVM heap in BOTH ACTIVEMQ_OPTS_MEMORY and ACTIVEMQ_OPTS: the image's default ACTIVEMQ_OPTS hardcodes -Xmx1G.
      ACTIVEMQ_OPTS_MEMORY: opts.heap,
      ACTIVEMQ_OPTS: `${opts.heap} -Djava.util.logging.config.file=logging.properties -Djava.security.auth.login.config=/opt/apache-activemq/conf/login.config -Djetty.host=0.0.0.0`,
    };
  },
  // The AMQP 1.0 connector accepts connections, and the broker has registered its management bean (which it does only
  // once started: the connectors listen a moment earlier). Classic's broker bean has no `Started` attribute, so the
  // check reads `BrokerVersion` through Jolokia.
  health: {
    exec: [
      'bash',
      '-c',
      'exec 3<>/dev/tcp/127.0.0.1/5672 && exec 3>&- && curl -sf -u "admin:${ACTIVEMQ_WEB_PASSWORD:-admin}" -H "Origin: http://localhost" "http://127.0.0.1:8161/api/jolokia/read/org.apache.activemq:type=Broker,brokerName=localhost/BrokerVersion" | grep -q \'"status":200\'',
    ],
  },
  healthTimeout: 120,
  setup: (ctx) => {
    const opts = activeMqClassicOptions(ctx);
    const call = (op: 'addQueue' | 'addTopic', name: string): string[] => [
      'bash',
      '-c',
      `curl -sf -u "admin:\${ACTIVEMQ_WEB_PASSWORD:-admin}" -H "Origin: http://localhost" "http://127.0.0.1:8161/api/jolokia/exec/org.apache.activemq:type=Broker,brokerName=localhost/${op}/${encodeURIComponent(name)}" | grep -q '"status":200'`,
    ];
    return [...opts.queues.map((q) => call('addQueue', q)), ...opts.topics.map((t) => call('addTopic', t))];
  },
  exports: (endpoint, ctx) => {
    const opts = activeMqClassicOptions(ctx);
    const auth = `${encodeURIComponent(opts.user)}:${encodeURIComponent(opts.password)}`;
    const amqpUrl = `amqp://${auth}@${endpoint.host}:${endpoint.ports.main}`;
    return {
      url: amqpUrl,
      amqpUrl,
      openwireUrl: `tcp://${endpoint.host}:${endpoint.ports.openwire}`,
      stompUrl: `stomp://${endpoint.host}:${endpoint.ports.stomp}`,
      mqttUrl: `mqtt://${endpoint.host}:${endpoint.ports.mqtt}`,
      wsUrl: `ws://${endpoint.host}:${endpoint.ports.ws}`,
      consoleUrl: `http://${endpoint.host}:${endpoint.ports.console}`,
      // The console's Jolokia API as its web user (`admin`, same password): the test helper checks a queue exists first.
      managementUrl: `http://admin:${encodeURIComponent(opts.password)}@${endpoint.host}:${endpoint.ports.console}`,
      host: endpoint.host,
      port: String(endpoint.ports.main),
      openwirePort: String(endpoint.ports.openwire),
      stompPort: String(endpoint.ports.stomp),
      mqttPort: String(endpoint.ports.mqtt),
      wsPort: String(endpoint.ports.ws),
      consolePort: String(endpoint.ports.console),
      user: opts.user,
      password: opts.password,
    };
  },
};
