/**
 * The test side of the catalog's kinds: how the tests reach a mail server, an object store, AWS (LocalStack), MySQL,
 * MongoDB or RabbitMQ, as written under environments.<env>.dependencies in service.yaml. In a sealed environment the
 * values are placeholders the run fills in (`{mail.apiUrl}`); against a shared environment they are real URLs.
 *
 *   mail:   { kind: mailpit, apiUrl: '{mail.apiUrl}' }
 *   files:  { kind: s3, endpoint: '{files.url}', region: us-east-1 }
 *   aws:    { kind: aws, endpoint: '{aws.url}', region: eu-west-1 }      # LocalStack: S3 and SQS
 *   orders: { kind: mysql, url: '{orders.url}' }
 *   docs:   { kind: mongodb, url: '{docs.url}' }
 *   broker: { kind: rabbitmq, url: '{broker.url}' }
 *
 * M7 catalog breadth (docs/catalog.md):
 *   jms:    { kind: activemq-artemis, url: '{jms.url}', managementUrl: '{jms.managementUrl}' }  # or activemq-classic
 *   events: { kind: pulsar, httpUrl: '{events.httpUrl}', wsUrl: '{events.wsUrl}' }
 *   gcp:    { kind: pubsub, endpoint: '{gcp.url}', project: '{gcp.project}' }
 *   azure:  { kind: servicebus, connectionString: '{azure.connectionString}' }
 *   search: { kind: elasticsearch, url: '{search.url}' }               # or opensearch
 *
 * M8 physical world (docs/otp.md):
 *   sms:    { kind: sms-sink, adminUrl: '{sms.adminUrl}' }
 */

import { validateNatsStreams, type NatsStreamSpec } from '../env/catalog/nats.ts';
import { parseServiceBusConnectionString } from './servicebus.ts';

export type CatalogDependency =
  | { kind: 'mailpit'; apiUrl: string }
  | { kind: 's3'; endpoint: string; region: string; accessKey?: string; secretKey?: string }
  | { kind: 'aws'; endpoint: string; region: string; accessKey?: string; secretKey?: string }
  | { kind: 'mysql'; url: string }
  | { kind: 'mongodb'; url: string }
  | { kind: 'rabbitmq'; url: string }
  // M7 catalog breadth (docs/catalog.md).
  | { kind: 'activemq-artemis' | 'activemq-classic'; url: string; managementUrl?: string }
  | { kind: 'pulsar'; httpUrl: string; wsUrl?: string; token?: string }
  | { kind: 'pubsub'; endpoint: string; project: string; token?: string }
  | { kind: 'servicebus'; connectionString: string; spySubscription?: string }
  | { kind: 'elasticsearch' | 'opensearch'; url: string; user?: string; password?: string; apiKey?: string }
  // M7 catalog breadth: key-value, streams, NATS, directory, secrets.
  | { kind: 'valkey'; url: string }
  | { kind: 'memcached'; url: string }
  | { kind: 'nats'; url: string; streams?: NatsStreamSpec[] }
  | { kind: 'ldap'; url: string; baseDn: string; bindDn: string; bindPassword: string }
  | { kind: 'vault'; url: string; token: string; mount?: string }
  | { kind: 'openbao'; url: string; token: string; mount?: string }
  // M7 catalog breadth (databases).
  | { kind: 'mariadb'; url: string }
  | { kind: 'mssql'; url: string }
  | { kind: 'oracle'; url: string }
  | { kind: 'clickhouse'; url: string }
  | { kind: 'cassandra'; url: string; localDataCenter?: string }
  | { kind: 'scylladb'; url: string; localDataCenter?: string }
  // M8 physical world (docs/otp.md).
  | { kind: 'sms-sink'; adminUrl: string };

export const CATALOG_DEPENDENCY_KINDS = [
  'mailpit',
  's3',
  'aws',
  'mysql',
  'mongodb',
  'rabbitmq',
  // M7 catalog breadth (docs/catalog.md).
  'activemq-artemis',
  'activemq-classic',
  'pulsar',
  'pubsub',
  'servicebus',
  'elasticsearch',
  'opensearch',
  // M7 catalog breadth: key-value, streams, NATS, directory, secrets.
  'valkey',
  'memcached',
  'nats',
  'ldap',
  'vault',
  'openbao',
  // M7 catalog breadth (databases).
  'mariadb',
  'mssql',
  'oracle',
  'clickhouse',
  'cassandra',
  'scylladb',
  // M8 physical world (docs/otp.md).
  'sms-sink',
] as const;

type Raw = Record<string, unknown>;

function text(raw: Raw, field: string, at: string): string {
  const value = raw[field];
  if (typeof value !== 'string' || value === '') throw new Error(`${at}.${field} is required`);
  return value;
}

function optional(raw: Raw, field: string, at: string): string | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value === '') throw new Error(`${at}.${field} must be a non-empty string`);
  return value;
}

/** A field no hook reads would be silently ignored: refuse it (M7 kinds). */
function noUnknown(raw: Raw, allowed: string[], at: string): void {
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknown.length > 0)
    throw new Error(`${at}: unknown field(s) ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
}

function url(raw: Raw, field: string, at: string, schemes: string[]): string {
  const value = text(raw, field, at);
  // `{name.export}` is filled in once this run's environment is up; until then it stays as written (config.ts).
  if (/\{[a-z][\w-]*\.[\w-]+\}/i.test(value)) return value;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${at}.${field} must be a URL (got ${JSON.stringify(value)})`);
  }
  if (!schemes.includes(parsed.protocol.replace(/:$/, '')))
    throw new Error(`${at}.${field} must be a ${schemes.join(' or ')} URL (got ${parsed.protocol})`);
  return value.replace(/\/$/, '');
}

/** The parsed dependency when `kind` is one of the catalog's test-side kinds; undefined for any other kind. */
export function parseCatalogDependency(kind: unknown, raw: Raw, at: string): CatalogDependency | undefined {
  switch (kind) {
    case 'mailpit':
      return { kind, apiUrl: url(raw, 'apiUrl', at, ['http', 'https']) };
    case 's3':
    case 'aws':
      return {
        kind,
        endpoint: url(raw, 'endpoint', at, ['http', 'https']),
        region: optional(raw, 'region', at) ?? 'us-east-1',
        accessKey: optional(raw, 'accessKey', at),
        secretKey: optional(raw, 'secretKey', at),
      };
    case 'mysql':
      return { kind, url: url(raw, 'url', at, ['mysql']) };
    case 'mongodb':
      return { kind, url: url(raw, 'url', at, ['mongodb', 'mongodb+srv']) };
    case 'rabbitmq':
      return { kind, url: url(raw, 'url', at, ['amqp', 'amqps']) };
    // M7 catalog breadth (docs/catalog.md).
    case 'activemq-artemis':
    case 'activemq-classic':
      noUnknown(raw, ['kind', 'url', 'managementUrl'], at);
      return {
        kind,
        url: url(raw, 'url', at, ['amqp', 'amqps']),
        // The console's Jolokia API: the test helper asks it whether a queue exists before attaching (docs/catalog.md).
        ...(raw.managementUrl === undefined ? {} : { managementUrl: url(raw, 'managementUrl', at, ['http', 'https']) }),
      };
    case 'pulsar':
      noUnknown(raw, ['kind', 'httpUrl', 'wsUrl', 'token'], at);
      return {
        kind,
        httpUrl: url(raw, 'httpUrl', at, ['http', 'https']),
        wsUrl: raw.wsUrl === undefined ? undefined : url(raw, 'wsUrl', at, ['ws', 'wss']),
        token: optional(raw, 'token', at),
      };
    case 'pubsub':
      noUnknown(raw, ['kind', 'endpoint', 'project', 'token'], at);
      return {
        kind,
        endpoint: url(raw, 'endpoint', at, ['http', 'https']),
        project: text(raw, 'project', at),
        token: optional(raw, 'token', at),
      };
    case 'servicebus': {
      noUnknown(raw, ['kind', 'connectionString', 'spySubscription'], at);
      const connectionString = text(raw, 'connectionString', at);
      // `{name.export}` is filled in once the run's environment is up; a literal one is checked now, without quoting it
      // (it holds the key).
      if (!/\{[a-z][\w-]*\.[\w-]+\}/i.test(connectionString)) {
        try {
          parseServiceBusConnectionString(connectionString);
        } catch (error) {
          throw new Error(`${at}.connectionString: ${(error as Error).message}`, { cause: error });
        }
      }
      return { kind, connectionString, spySubscription: optional(raw, 'spySubscription', at) };
    }
    case 'elasticsearch':
    case 'opensearch':
      noUnknown(raw, ['kind', 'url', 'user', 'password', 'apiKey'], at);
      return {
        kind,
        url: url(raw, 'url', at, ['http', 'https']),
        user: optional(raw, 'user', at),
        password: optional(raw, 'password', at),
        apiKey: optional(raw, 'apiKey', at),
      };
    // M7 catalog breadth: key-value, streams, NATS, directory, secrets.
    case 'valkey': {
      noUnknownFields(raw, ['kind', 'url'], at);
      return { kind, url: url(raw, 'url', at, ['redis', 'rediss', 'valkey', 'valkeys']) };
    }
    case 'memcached': {
      noUnknownFields(raw, ['kind', 'url'], at);
      return { kind, url: url(raw, 'url', at, ['memcached']) };
    }
    case 'nats': {
      noUnknownFields(raw, ['kind', 'url', 'streams'], at);
      const streams = raw.streams === undefined ? undefined : validateNatsStreams(raw.streams, `${at}.streams`);
      return {
        kind,
        url: url(raw, 'url', at, ['nats', 'tls']),
        ...(streams !== undefined ? { streams } : {}),
      };
    }
    case 'ldap': {
      noUnknownFields(raw, ['kind', 'url', 'baseDn', 'bindDn', 'bindPassword'], at);
      return {
        kind,
        url: url(raw, 'url', at, ['ldap', 'ldaps']),
        baseDn: text(raw, 'baseDn', at),
        bindDn: text(raw, 'bindDn', at),
        bindPassword: text(raw, 'bindPassword', at),
      };
    }
    case 'vault':
    case 'openbao': {
      noUnknownFields(raw, ['kind', 'url', 'token', 'mount'], at);
      const mount = optional(raw, 'mount', at);
      return {
        kind,
        url: url(raw, 'url', at, ['http', 'https']),
        token: text(raw, 'token', at),
        ...(mount !== undefined ? { mount } : {}),
      };
    }
    // M7 catalog breadth (databases).
    case 'mariadb':
      onlyFields(raw, ['kind', 'url'], at);
      return { kind, url: url(raw, 'url', at, ['mysql', 'mariadb']) };
    case 'mssql':
      onlyFields(raw, ['kind', 'url'], at);
      return { kind, url: url(raw, 'url', at, ['mssql', 'sqlserver']) };
    case 'oracle':
      onlyFields(raw, ['kind', 'url'], at);
      return { kind, url: url(raw, 'url', at, ['oracle']) };
    case 'clickhouse':
      onlyFields(raw, ['kind', 'url'], at);
      return { kind, url: url(raw, 'url', at, ['http', 'https']) };
    case 'cassandra':
    case 'scylladb':
      onlyFields(raw, ['kind', 'url', 'localDataCenter'], at);
      return {
        kind,
        url: url(raw, 'url', at, ['cassandra', 'scylla', 'scylladb']),
        localDataCenter: optional(raw, 'localDataCenter', at),
      };
    // M8 physical world (docs/otp.md).
    case 'sms-sink':
      onlyFields(raw, ['kind', 'adminUrl'], at);
      return { kind, adminUrl: url(raw, 'adminUrl', at, ['http', 'https']) };
    default:
      return undefined;
  }
}

function noUnknownFields(raw: Raw, allowed: readonly string[], at: string): void {
  const extra = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new Error(`${at} has unknown field(s): ${extra.join(', ')}`);
}

function onlyFields(raw: Raw, allowed: readonly string[], at: string): void {
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new Error(`${at}: unknown field(s) ${unknown.join(', ')}`);
}

/** The one dependency of `kinds` in an environment; a fixture names what is missing or ambiguous. */
export function soleOf<K extends CatalogDependency['kind']>(
  deps: Record<string, { kind: string }>,
  kinds: readonly K[],
  fixture: string,
  environment: string,
): Extract<CatalogDependency, { kind: K }> {
  return soleEntryOf(deps, kinds, fixture, environment)[1];
}

/** soleOf with the dependency's name (what `allowWrites` entries name: `<name>:<operation>`). */
export function soleEntryOf<K extends CatalogDependency['kind']>(
  deps: Record<string, { kind: string }>,
  kinds: readonly K[],
  fixture: string,
  environment: string,
): [string, Extract<CatalogDependency, { kind: K }>] {
  const found = Object.entries(deps).filter(([, dep]) => (kinds as readonly string[]).includes(dep.kind));
  if (found.length !== 1)
    throw new Error(
      `The ${fixture} fixture needs exactly one ${kinds.join(' or ')} dependency in environment ${environment} ` +
        `(found ${found.length}${found.length ? `: ${found.map(([name]) => name).join(', ')}` : ''})`,
    );
  return [found[0][0], found[0][1] as Extract<CatalogDependency, { kind: K }>];
}
