/**
 * Azure Service Bus emulator (Microsoft's official `azure-messaging/servicebus-emulator` image, multi-arch: amd64 and
 * arm64). Starts only with Microsoft's emulator licence accepted (`acceptLicense: true`); vgate never accepts a licence
 * for anyone.
 *
 * The emulator keeps its messages in SQL Server, which it reaches by name. The catalog starts one container per kind,
 * so the SQL Server is a second dependency the service declares itself (an `mssql` kind) and this kind names:
 *
 *   dependencies:
 *     bus-sql: { kind: mssql, acceptLicense: true }
 *     bus:     { kind: servicebus, acceptLicense: true, sqlServer: bus-sql, queues: [orders], topics: [...] }
 *
 * Options:
 * - `acceptLicense: true` (required).
 * - `sqlServer` (required): the name of the `mssql` dependency that stores the messages. It must exist, be an `mssql`
 *   dependency, and be named by no other servicebus dependency (two emulators in one SQL Server would share their
 *   database); the emulator's `sa` password is that dependency's own `saPassword`, read from it, so there is nothing to
 *   keep in step.
 * - `queues`: names, or `{ name, maxDeliveryCount?, lockDuration?, timeToLive? }` (durations are ISO 8601, `PT1M`).
 * - `topics`: names, or `{ name, timeToLive?, subscriptions: [...] }`; a subscription is a name or
 *   `{ name, maxDeliveryCount?, lockDuration?, timeToLive?, rules?: [{ name, sql } | { name, correlation }] }`.
 *   `sql` is a SQL filter expression; `correlation` holds `messageId`, `correlationId`, `subject`, `to`, `replyTo`,
 *   `contentType`, `sessionId`, `replyToSessionId` and `properties` (string values only, a limit of the emulator).
 *
 * The emulator has no management API: queues, topics, subscriptions and rules exist only because they are written into
 * its Config.json, which vgate generates from these options (`files`) and mounts read-only. For the tests to observe a
 * topic without taking anything from the service, every topic gets one extra subscription, `vgate-spy`, that only the
 * tests read (framework/deps/servicebus.ts peeks it; nothing is ever received from it). Do not declare that name.
 *
 * The image has no shell and no client tool, so the health check is HTTP: the emulator's own `/health` on its HTTP
 * port, asked through the edge (a request the emulator itself answers, not a bare connection).
 *
 * Exports: `connectionString` (the documented `UseDevelopmentEmulator=true` form), `url` (`amqp://host:port`, no
 * credentials: the emulator's AMQP port is plain), `host`, `port`, `httpUrl`.
 */
import type { DependencyKind, KindContext, SiblingDependency } from './types.ts';
import { MSSQL_DEFAULT_SA_PASSWORD, isComplexSqlServerPassword } from './mssql.ts';

/** The emulator's licence terms (the same text ships as /ServiceBus_Emulator/LICENSE.txt in the image). */
export const SERVICEBUS_LICENSE_URL =
  'https://github.com/Azure/azure-service-bus-emulator-installer/blob/main/EMULATOR_EULA.txt';

export const SERVICEBUS_NAMESPACE = 'sbemulatorns';
/** The emulator's fixed development credentials: a published constant, not a secret of the user's. */
export const SERVICEBUS_SAS_KEY_NAME = 'RootManageSharedAccessKey';
export const SERVICEBUS_SAS_KEY = 'SAS_KEY_VALUE';
/** The subscription the kind adds to every topic for the tests to peek (see the header). */
export const SERVICEBUS_SPY_SUBSCRIPTION = 'vgate-spy';
/** The longest `DefaultMessageTimeToLive` the emulator accepts (it refuses a Config.json with more at startup, measured). */
export const SERVICEBUS_MAX_TTL = 'PT1H';
export const SERVICEBUS_CONFIG_PATH = '/ServiceBus_Emulator/ConfigFiles/Config.json';

const AMQP_PORT = 5672;
const HTTP_PORT = 5300;

const ALLOWED_OPTIONS = new Set(['acceptLicense', 'sqlServer', 'queues', 'topics']);
const ENTITY_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,258}[A-Za-z0-9])?$/;
const SUBSCRIPTION_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,48}[A-Za-z0-9])?$/;
const RULE_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,48}[A-Za-z0-9])?$/;
const DEPENDENCY_NAME = /^[a-z][a-z0-9-]{0,30}$/;
/** ISO 8601 duration, days to seconds (`PT1M`, `P1D`, `PT0.5S`); the emulator reads it as a .NET TimeSpan. */
const DURATION = /^P(?!$)(?:\d+D)?(?:T(?!$)(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d+)?S)?)?$/;

export interface ServiceBusQueueSpec {
  name: string;
  maxDeliveryCount?: number;
  lockDuration?: string;
  timeToLive?: string;
}

export type ServiceBusRuleSpec =
  { name: string; sql: string } | { name: string; correlation: Record<string, string | Record<string, string>> };

export interface ServiceBusSubscriptionSpec {
  name: string;
  maxDeliveryCount?: number;
  lockDuration?: string;
  timeToLive?: string;
  rules: ServiceBusRuleSpec[];
}

export interface ServiceBusTopicSpec {
  name: string;
  timeToLive?: string;
  subscriptions: ServiceBusSubscriptionSpec[];
}

export interface ServiceBusOptions {
  sqlServer: string;
  /** The `sa` password of the `sqlServer` dependency (its `saPassword`, or the mssql kind's default). */
  sqlSaPassword: string;
  queues: ServiceBusQueueSpec[];
  topics: ServiceBusTopicSpec[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function unknownKeys(raw: Record<string, unknown>, allowed: string[], at: string): void {
  const extra = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new Error(`${at}: unknown key(s) ${extra.join(', ')} (allowed: ${allowed.join(', ')})`);
}

function readDuration(raw: Record<string, unknown>, key: string, at: string): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !DURATION.test(value))
    throw new Error(`${at}.${key} must be an ISO 8601 duration such as PT1M or P1D`);
  return value;
}

function readCount(raw: Record<string, unknown>, key: string, at: string): number | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2_147_483_647)
    throw new Error(`${at}.${key} must be a positive integer`);
  return value;
}

function entityName(value: unknown, at: string, pattern = ENTITY_NAME): string {
  if (typeof value !== 'string' || !pattern.test(value))
    throw new Error(
      `${at} must be a Service Bus name (letters, digits, "." "_" "-"; starting and ending with a letter or digit)`,
    );
  return value;
}

function readQueue(item: unknown, at: string): ServiceBusQueueSpec {
  if (typeof item === 'string') return { name: entityName(item, at) };
  if (!isRecord(item))
    throw new Error(`${at} must be a queue name or { name, maxDeliveryCount?, lockDuration?, timeToLive? }`);
  unknownKeys(item, ['name', 'maxDeliveryCount', 'lockDuration', 'timeToLive'], at);
  return {
    name: entityName(item.name, `${at}.name`),
    maxDeliveryCount: readCount(item, 'maxDeliveryCount', at),
    lockDuration: readDuration(item, 'lockDuration', at),
    timeToLive: readDuration(item, 'timeToLive', at),
  };
}

const CORRELATION_FIELDS = [
  'messageId',
  'correlationId',
  'subject',
  'to',
  'replyTo',
  'contentType',
  'sessionId',
  'replyToSessionId',
] as const;

function readRule(item: unknown, at: string): ServiceBusRuleSpec {
  if (!isRecord(item)) throw new Error(`${at} must be { name, sql } or { name, correlation }`);
  unknownKeys(item, ['name', 'sql', 'correlation'], at);
  const name = entityName(item.name, `${at}.name`, RULE_NAME);
  if ((item.sql === undefined) === (item.correlation === undefined))
    throw new Error(`${at} needs exactly one of sql and correlation`);
  if (item.sql !== undefined) {
    if (typeof item.sql !== 'string' || item.sql.trim() === '' || /[\0]/.test(item.sql))
      throw new Error(`${at}.sql must be a non-empty SQL filter expression`);
    return { name, sql: item.sql };
  }
  const raw = item.correlation;
  if (!isRecord(raw) || Object.keys(raw).length === 0)
    throw new Error(`${at}.correlation must name at least one of ${[...CORRELATION_FIELDS, 'properties'].join(', ')}`);
  unknownKeys(raw, [...CORRELATION_FIELDS, 'properties'], `${at}.correlation`);
  const out: Record<string, string | Record<string, string>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'properties') {
      if (
        !isRecord(value) ||
        Object.keys(value).length === 0 ||
        !Object.values(value).every((v) => typeof v === 'string')
      )
        throw new Error(
          `${at}.correlation.properties must map names to string values (the emulator takes strings only)`,
        );
      out[key] = value as Record<string, string>;
    } else {
      if (typeof value !== 'string' || value === '')
        throw new Error(`${at}.correlation.${key} must be a non-empty string`);
      out[key] = value;
    }
  }
  return { name, correlation: out };
}

function readSubscription(item: unknown, at: string, seen: Set<string>): ServiceBusSubscriptionSpec {
  const record = typeof item === 'string' ? { name: item } : item;
  if (!isRecord(record))
    throw new Error(
      `${at} must be a subscription name or { name, maxDeliveryCount?, lockDuration?, timeToLive?, rules? }`,
    );
  unknownKeys(record, ['name', 'maxDeliveryCount', 'lockDuration', 'timeToLive', 'rules'], at);
  const name = entityName(record.name, `${at}.name`, SUBSCRIPTION_NAME);
  // Service Bus ignores case in names: `VGATE-SPY` is the same subscription as `vgate-spy`.
  const folded = name.toLowerCase();
  if (folded === SERVICEBUS_SPY_SUBSCRIPTION)
    throw new Error(
      `${at}.name: ${SERVICEBUS_SPY_SUBSCRIPTION} is the subscription vgate adds for the tests (in any case); name another`,
    );
  if (seen.has(folded)) throw new Error(`${at}.name: subscription ${name} is declared twice on this topic`);
  seen.add(folded);
  const rawRules = record.rules ?? [];
  if (!Array.isArray(rawRules)) throw new Error(`${at}.rules must be a list`);
  const ruleNames = new Set<string>();
  const rules = rawRules.map((rule, index) => {
    const parsed = readRule(rule, `${at}.rules[${index}]`);
    if (ruleNames.has(parsed.name.toLowerCase())) throw new Error(`${at}.rules: rule ${parsed.name} is declared twice`);
    ruleNames.add(parsed.name.toLowerCase());
    return parsed;
  });
  return {
    name,
    maxDeliveryCount: readCount(record, 'maxDeliveryCount', at),
    lockDuration: readDuration(record, 'lockDuration', at),
    timeToLive: readDuration(record, 'timeToLive', at),
    rules,
  };
}

function readTopic(item: unknown, at: string): ServiceBusTopicSpec {
  if (typeof item === 'string') return { name: entityName(item, at), subscriptions: [] };
  if (!isRecord(item)) throw new Error(`${at} must be a topic name or { name, timeToLive?, subscriptions? }`);
  unknownKeys(item, ['name', 'timeToLive', 'subscriptions'], at);
  const rawSubs = item.subscriptions ?? [];
  if (!Array.isArray(rawSubs)) throw new Error(`${at}.subscriptions must be a list`);
  const seen = new Set<string>();
  return {
    name: entityName(item.name, `${at}.name`),
    timeToLive: readDuration(item, 'timeToLive', at),
    subscriptions: rawSubs.map((sub, index) => readSubscription(sub, `${at}.subscriptions[${index}]`, seen)),
  };
}

/**
 * Checks `sqlServer` against the environment's other dependencies and returns the `sa` password of the one it names:
 * it must exist, be `mssql`, and be named by no other servicebus dependency.
 */
function sqlServerOf(
  name: string,
  sqlServer: string,
  dependencies: Record<string, SiblingDependency> | undefined,
): string {
  if (dependencies === undefined) return MSSQL_DEFAULT_SA_PASSWORD; // a hook called on its own: nothing to read it from
  const sql = dependencies[sqlServer];
  if (!sql)
    throw new Error(
      `${name}.sqlServer: there is no dependency named ${sqlServer}; declare it as an mssql dependency ` +
        `(${sqlServer}: { kind: mssql, acceptLicense: true })`,
    );
  if (sql.kind !== 'mssql')
    throw new Error(`${name}.sqlServer: ${sqlServer} is a ${sql.kind} dependency; the emulator needs an mssql one`);
  for (const [other, dep] of Object.entries(dependencies)) {
    if (other !== name && dep.kind === 'servicebus' && dep.options.sqlServer === sqlServer)
      throw new Error(
        `${name}.sqlServer: ${other} already stores its messages in ${sqlServer}; two emulators cannot share one SQL ` +
          `Server (they would share a database). Declare another mssql dependency for ${name}`,
      );
  }
  const password = sql.options.saPassword;
  if (password === undefined) return MSSQL_DEFAULT_SA_PASSWORD;
  if (typeof password !== 'string' || !isComplexSqlServerPassword(password))
    throw new Error(`${name}.sqlServer: ${sqlServer} has no valid saPassword (see its own error)`);
  return password;
}

/** Validates the Service Bus options (including explicit licence acceptance) and returns the resolved values. */
export function serviceBusOptions(ctx: KindContext): ServiceBusOptions {
  const unknown = Object.keys(ctx.options).filter((key) => !ALLOWED_OPTIONS.has(key));
  if (unknown.length > 0)
    throw new Error(
      `${ctx.name}: unknown servicebus option(s): ${unknown.join(', ')} (allowed: ${[...ALLOWED_OPTIONS].join(', ')})`,
    );
  if (ctx.options.acceptLicense !== true) {
    throw new Error(
      `The Azure Service Bus emulator starts only with Microsoft's licence accepted; read ${SERVICEBUS_LICENSE_URL} and set acceptLicense: true on ${ctx.name}`,
    );
  }
  const sqlServer = ctx.options.sqlServer;
  if (typeof sqlServer !== 'string' || !DEPENDENCY_NAME.test(sqlServer))
    throw new Error(
      `${ctx.name}.sqlServer must name the mssql dependency that stores the emulator's messages (a dependency name such as bus-sql)`,
    );
  if (sqlServer === ctx.name) throw new Error(`${ctx.name}.sqlServer must name another dependency, an mssql one`);
  const sqlSaPassword = sqlServerOf(ctx.name, sqlServer, ctx.dependencies);

  const rawQueues = ctx.options.queues ?? [];
  if (!Array.isArray(rawQueues)) throw new Error(`${ctx.name}.queues must be a list of queue names or objects`);
  const queues = rawQueues.map((item, index) => readQueue(item, `${ctx.name}.queues[${index}]`));
  const rawTopics = ctx.options.topics ?? [];
  if (!Array.isArray(rawTopics)) throw new Error(`${ctx.name}.topics must be a list of topic names or objects`);
  const topics = rawTopics.map((item, index) => readTopic(item, `${ctx.name}.topics[${index}]`));

  // A queue and a topic share one namespace of names, and Service Bus compares names without regard to case.
  const seen = new Set<string>();
  for (const name of [...queues.map((q) => q.name), ...topics.map((t) => t.name)]) {
    const folded = name.toLowerCase();
    if (seen.has(folded))
      throw new Error(
        `${ctx.name}: ${name} is declared twice (queues and topics share their names, and names ignore case)`,
      );
    seen.add(folded);
  }
  return { sqlServer, sqlSaPassword, queues, topics };
}

function entityProperties(
  spec: { maxDeliveryCount?: number; lockDuration?: string; timeToLive?: string },
  kind: 'queue' | 'subscription',
  deadLetterOnExpiry = false,
): Record<string, unknown> {
  return {
    DeadLetteringOnMessageExpiration: deadLetterOnExpiry,
    DefaultMessageTimeToLive: spec.timeToLive ?? 'PT1H',
    LockDuration: spec.lockDuration ?? 'PT1M',
    MaxDeliveryCount: spec.maxDeliveryCount ?? 10,
    ForwardDeadLetteredMessagesTo: '',
    ForwardTo: '',
    RequiresSession: false,
    ...(kind === 'queue' ? { DuplicateDetectionHistoryTimeWindow: 'PT20S', RequiresDuplicateDetection: false } : {}),
  };
}

function ruleJson(rule: ServiceBusRuleSpec): Record<string, unknown> {
  if ('sql' in rule)
    return { Name: rule.name, Properties: { FilterType: 'Sql', SqlFilter: { SqlExpression: rule.sql } } };
  const { properties, ...fields } = rule.correlation;
  const pascal = (key: string) => key.charAt(0).toUpperCase() + key.slice(1);
  const filter: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    // The emulator names the AMQP subject `Label`, as the portal and the older SDKs do.
    filter[key === 'subject' ? 'Label' : pascal(key)] = value;
  }
  if (properties !== undefined) filter.Properties = properties;
  return { Name: rule.name, Properties: { FilterType: 'Correlation', CorrelationFilter: filter } };
}

/** The emulator's Config.json for these options: every declared entity, and the tests' `vgate-spy` on every topic. */
export function serviceBusConfigJson(opts: ServiceBusOptions): string {
  const config = {
    UserConfig: {
      Namespaces: [
        {
          Name: SERVICEBUS_NAMESPACE,
          Queues: opts.queues.map((queue) => ({ Name: queue.name, Properties: entityProperties(queue, 'queue') })),
          Topics: opts.topics.map((topic) => ({
            Name: topic.name,
            Properties: {
              DefaultMessageTimeToLive: topic.timeToLive ?? 'PT1H',
              DuplicateDetectionHistoryTimeWindow: 'PT20S',
              RequiresDuplicateDetection: false,
            },
            Subscriptions: [
              ...topic.subscriptions.map((sub) => ({
                Name: sub.name,
                Properties: entityProperties(sub, 'subscription'),
                ...(sub.rules.length > 0 ? { Rules: sub.rules.map(ruleJson) } : {}),
              })),
              {
                Name: SERVICEBUS_SPY_SUBSCRIPTION,
                // A message that expires on it lands in its dead-letter queue, which the spy reads; with the emulator's
                // longest time to live (PT1H, the most it accepts), so the subscription itself drops nothing early.
                Properties: entityProperties({ timeToLive: SERVICEBUS_MAX_TTL }, 'subscription', true),
              },
            ],
          })),
        },
      ],
      Logging: { Type: 'File' },
    },
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** The connection string an application gives the Azure SDK (the emulator's documented development form). */
export function serviceBusConnectionString(host: string, port: number): string {
  return (
    `Endpoint=sb://${host}:${port};SharedAccessKeyName=${SERVICEBUS_SAS_KEY_NAME};` +
    `SharedAccessKey=${SERVICEBUS_SAS_KEY};UseDevelopmentEmulator=true;`
  );
}

export const servicebus: DependencyKind = {
  kind: 'servicebus',
  defaultImage:
    'mcr.microsoft.com/azure-messaging/servicebus-emulator:2.0.1@sha256:5a96d893b245031740f7d46e0fe5ff282d24b78c4b7d761dd57590f3f010a9b3',
  ports: { main: AMQP_PORT, http: HTTP_PORT },
  validate: (ctx) => {
    // The licence and every other option are checked when the environment is planned; what only the whole block can
    // tell is checked here, as soon as it is read.
    const sqlServer = ctx.options.sqlServer;
    if (typeof sqlServer === 'string' && DEPENDENCY_NAME.test(sqlServer) && sqlServer !== ctx.name)
      sqlServerOf(ctx.name, sqlServer, ctx.dependencies);
  },
  environment: (ctx) => {
    const opts = serviceBusOptions(ctx);
    return {
      ACCEPT_EULA: 'Y',
      SQL_SERVER: opts.sqlServer,
      MSSQL_SA_PASSWORD: opts.sqlSaPassword,
      EMULATOR_HTTP_PORT: String(HTTP_PORT),
    };
  },
  files: (ctx) => ({ 'Config.json': serviceBusConfigJson(serviceBusOptions(ctx)) }),
  mounts: (ctx) => {
    serviceBusOptions(ctx);
    if (!ctx.envDir) throw new Error(`servicebus ${ctx.name}: envDir is required to mount Config.json`);
    return { [`${ctx.envDir}/${ctx.name}/Config.json`]: SERVICEBUS_CONFIG_PATH };
  },
  health: { http: { port: 'http', path: '/health' } },
  healthTimeout: 300,
  exports: (endpoint, ctx) => {
    serviceBusOptions(ctx);
    const port = endpoint.ports.main;
    return {
      connectionString: serviceBusConnectionString(endpoint.host, port),
      url: `amqp://${endpoint.host}:${port}`,
      host: endpoint.host,
      port: String(port),
      httpUrl: `http://${endpoint.host}:${endpoint.ports.http}`,
    };
  },
};
