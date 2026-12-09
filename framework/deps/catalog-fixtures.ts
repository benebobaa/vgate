/**
 * Playwright fixtures for the catalog's dependencies, on top of createDepsTest (stubs, events, cache, faults). A
 * service whose environment has a mail server, an object store, AWS, MySQL, MongoDB or RabbitMQ builds its `test`
 * from `createCatalogTest<paths>()`:
 *
 *   inbox     the mailpit dependency's messages              (framework/deps/email.ts)
 *   objects   the s3 (or aws) dependency's buckets          (framework/deps/s3.ts)
 *   queues    the aws dependency's SQS queues               (framework/deps/sqs.ts)
 *   mysql     the mysql dependency                          (framework/deps/mysql.ts)
 *   mongo     the mongodb dependency                        (framework/deps/mongo.ts)
 *   broker    the rabbitmq dependency                       (framework/deps/amqp.ts)
 *   amqp10    the activemq-artemis or activemq-classic one  (framework/deps/amqp10.ts)
 *   pulsar    the pulsar dependency                         (framework/deps/pulsar.ts)
 *   pubsub    the pubsub dependency                         (framework/deps/pubsub.ts)
 *   servicebus the servicebus dependency                    (framework/deps/servicebus.ts)
 *   search    the elasticsearch or opensearch dependency    (framework/deps/search.ts)
 *   streams   the redis or valkey dependency's streams      (framework/deps/streams.ts)
 *   memcached the memcached dependency                      (framework/deps/memcached.ts)
 *   nats      the nats dependency (core NATS & JetStream)   (framework/deps/nats.ts)
 *   directory the ldap dependency                           (framework/deps/ldap.ts)
 *   secrets   the vault or openbao dependency (KV v2)       (framework/deps/vault.ts)
 *
 * `cache` is createDepsTest's fixture, overridden here so that it also accepts a `valkey` dependency: it connects to the
 * sole `redis` OR `valkey` dependency (a service whose cache is Valkey builds its `test` from createCatalogTest, not
 * createDepsTest, which only knows `redis`). `streams` accepts the same two kinds.
 *   mariadb   the mariadb dependency                        (framework/deps/mysql.ts)
 *   mssql     the mssql dependency                          (framework/deps/mssql.ts)
 *   oracle    the oracle dependency                         (framework/deps/oracle.ts)
 *   clickhouse the clickhouse dependency                    (framework/deps/clickhouse.ts)
 *   cassandra the cassandra (or scylladb) dependency        (framework/deps/cassandra.ts)
 *   sms       the sms-sink dependency, or a leased SIM      (framework/sms/sms.ts, docs/otp.md; test-scoped)
 *
 * Each is created on first use, once per worker, and fails with what the environment lacks when it has no such
 * dependency (or several). Spies (`streams.spy`, `nats.spy`) live until `spy.stop()` or until the worker ends, when
 * the fixture closes the client and with it every spy: call `stop()` on one a long test no longer needs. In a non-disposable environment every operation that changes a dependency is refused
 * unless `allowWrites` lists `<dependency>:<operation>`, and a MySQL session is read-only (docs/after-deploy.md).
 */
import { AmqpBroker } from './amqp.ts';
import { Amqp10Broker } from './amqp10.ts';
import { soleEntryOf, type CatalogDependency } from './catalog-config.ts';
import { guardDependency, isAllowedDependencyWrite } from '../http/write-guard.ts';
import { Inbox } from './email.ts';
import { createDepsTest } from './fixtures.ts';
import { MongoDocs } from './mongo.ts';
import { MySqlDb } from './mysql.ts';
import { PubSub } from './pubsub.ts';
import { PulsarTopics } from './pulsar.ts';
import { ServiceBus } from './servicebus.ts';
import { S3Store } from './s3.ts';
import { SearchIndex } from './search.ts';
import { SqsQueues } from './sqs.ts';
import type { DataPath } from '../http/client.ts';
// M7 catalog breadth: key-value, streams, NATS, directory, secrets.
import { Directory } from './ldap.ts';
import { Memcached } from './memcached.ts';
import { Nats } from './nats.ts';
import { RedisCache } from './redis.ts';
import { RedisStreams } from './streams.ts';
import { Secrets } from './vault.ts';
// M7 catalog breadth (databases).
import { CassandraDb } from './cassandra.ts';
import { ClickHouseDb } from './clickhouse.ts';
import { MsSqlDb } from './mssql.ts';
import { OracleDb } from './oracle.ts';
// M8 physical world (docs/otp.md).
import { Sms } from '../sms/sms.ts';

export interface CatalogWorkerFixtures {
  inbox: Inbox;
  objects: S3Store;
  queues: SqsQueues;
  mysql: MySqlDb;
  mongo: MongoDocs;
  broker: AmqpBroker;
  // M7 catalog breadth (docs/catalog.md).
  amqp10: Amqp10Broker;
  pulsar: PulsarTopics;
  pubsub: PubSub;
  servicebus: ServiceBus;
  search: SearchIndex;
  // M7 catalog breadth: key-value, streams, NATS, directory, secrets.
  streams: RedisStreams;
  memcached: Memcached;
  nats: Nats;
  directory: Directory;
  secrets: Secrets;
  // M7 catalog breadth (databases).
  mariadb: MySqlDb;
  mssql: MsSqlDb;
  oracle: OracleDb;
  clickhouse: ClickHouseDb;
  cassandra: CassandraDb;
}

export interface CatalogTestFixtures {
  /**
   * The one-time codes the service sent by SMS: the sealed environment's `sms-sink`, or at a stage gate a SIM leased
   * for this test (`sms.simFarm`). Test-scoped, because "after the test started" and "the SIM is this test's" are
   * per-test facts; the lease goes back when the test ends, passed or failed.
   */
  sms: Sms;
}

// The environment's dependencies, with the catalog's kinds among them (parsed by deps/config.ts).
type Deps = Record<string, { kind: string } | CatalogDependency>;

/** `D` is createTest's: where the envelope's success data sits, for the type of `expectSuccess`. */
export function createCatalogTest<P, D extends DataPath = undefined>() {
  return createDepsTest<P, D>().extend<CatalogTestFixtures, CatalogWorkerFixtures>({
    sms: async ({ svc }, use) => {
      const sms = await Sms.forEnvironment(svc.env);
      try {
        await use(sms);
      } finally {
        await sms.close();
      }
    },
    inbox: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['mailpit'], 'inbox', svc.env.name);
        await use(new Inbox(dep.apiUrl, guardDependency(svc.env, name)));
      },
      { scope: 'worker' },
    ],
    objects: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['s3', 'aws'], 'objects', svc.env.name);
        await use(new S3Store(dep, guardDependency(svc.env, name)));
      },
      { scope: 'worker' },
    ],
    queues: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['aws'], 'queues', svc.env.name);
        await use(new SqsQueues(dep, guardDependency(svc.env, name)));
      },
      { scope: 'worker' },
    ],
    mysql: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['mysql'], 'mysql', svc.env.name);
        const db = MySqlDb.connect(dep.url, {
          readOnly: !svc.env.disposable && !isAllowedDependencyWrite(name, 'write', svc.env.allowWrites),
          guard: guardDependency(svc.env, name),
        });
        await use(db);
        await db.close();
      },
      { scope: 'worker' },
    ],
    mongo: [
      async ({ svc }, use) => {
        // MongoDocs only reads (find, count): nothing to guard.
        const [, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['mongodb'], 'mongo', svc.env.name);
        const docs = await MongoDocs.connect(dep.url);
        await use(docs);
        await docs.close();
      },
      { scope: 'worker' },
    ],
    broker: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['rabbitmq'], 'broker', svc.env.name);
        const broker = await AmqpBroker.connect(dep.url, guardDependency(svc.env, name));
        await use(broker);
        await broker.close();
      },
      { scope: 'worker' },
    ],
    // M7 catalog breadth (docs/catalog.md): each spy a test opens is closed with its helper, at the end of the worker.
    amqp10: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf(
          (svc.env.dependencies ?? {}) as Deps,
          ['activemq-artemis', 'activemq-classic'],
          'amqp10',
          svc.env.name,
        );
        const broker = await Amqp10Broker.connect(dep.url, guardDependency(svc.env, name), {
          // Whether a queue exists is asked of the console's Jolokia API, before any link is attached (attaching creates).
          management: {
            flavor: dep.kind === 'activemq-artemis' ? 'artemis' : 'classic',
            ...(dep.managementUrl === undefined ? {} : { url: dep.managementUrl }),
          },
        });
        await use(broker);
        await broker.close();
      },
      { scope: 'worker' },
    ],
    pulsar: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['pulsar'], 'pulsar', svc.env.name);
        const topics = new PulsarTopics(dep, guardDependency(svc.env, name));
        await use(topics);
        await topics.close();
      },
      { scope: 'worker' },
    ],
    pubsub: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['pubsub'], 'pubsub', svc.env.name);
        const pubsub = new PubSub(dep, guardDependency(svc.env, name));
        await use(pubsub);
        await pubsub.close();
      },
      { scope: 'worker' },
    ],
    servicebus: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf(
          (svc.env.dependencies ?? {}) as Deps,
          ['servicebus'],
          'servicebus',
          svc.env.name,
        );
        const bus = await ServiceBus.connect(dep, guardDependency(svc.env, name));
        await use(bus);
        await bus.close();
      },
      { scope: 'worker' },
    ],
    search: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf(
          (svc.env.dependencies ?? {}) as Deps,
          ['elasticsearch', 'opensearch'],
          'search',
          svc.env.name,
        );
        await use(new SearchIndex(dep, guardDependency(svc.env, name)));
      },
      { scope: 'worker' },
    ],
    // M7 catalog breadth: key-value, streams, NATS, directory, secrets.
    cache: [
      async ({ svc }, use) => {
        const [, dep] = soleRedisLike(svc.env.dependencies ?? {}, 'cache', svc.env.name);
        const cache = await RedisCache.connect(dep.url);
        await use(cache);
        await cache.close();
      },
      { scope: 'worker' },
    ],
    streams: [
      async ({ svc }, use) => {
        const [name, dep] = soleRedisLike(svc.env.dependencies ?? {}, 'streams', svc.env.name);
        const streams = await RedisStreams.connect(dep.url, guardDependency(svc.env, name));
        await use(streams);
        await streams.close();
      },
      { scope: 'worker' },
    ],
    memcached: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['memcached'], 'memcached', svc.env.name);
        const client = await Memcached.connect(dep.url, guardDependency(svc.env, name));
        await use(client);
        await client.close();
      },
      { scope: 'worker' },
    ],
    nats: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['nats'], 'nats', svc.env.name);
        const client = await Nats.connect(dep.url, {
          streams: dep.streams,
          guard: guardDependency(svc.env, name),
        });
        await use(client);
        await client.close();
      },
      { scope: 'worker' },
    ],
    directory: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['ldap'], 'directory', svc.env.name);
        const dir = await Directory.connect(dep, guardDependency(svc.env, name));
        await use(dir);
        await dir.close();
      },
      { scope: 'worker' },
    ],
    secrets: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf(
          (svc.env.dependencies ?? {}) as Deps,
          ['vault', 'openbao'],
          'secrets',
          svc.env.name,
        );
        await use(new Secrets(dep, guardDependency(svc.env, name)));
      },
      { scope: 'worker' },
    ],
    // M7 catalog breadth (databases).
    mariadb: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['mariadb'], 'mariadb', svc.env.name);
        const db = MySqlDb.connect(dep.url, {
          readOnly: !svc.env.disposable && !isAllowedDependencyWrite(name, 'write', svc.env.allowWrites),
          guard: guardDependency(svc.env, name),
          exactNumbers: true,
        });
        await use(db);
        await db.close();
      },
      { scope: 'worker' },
    ],
    mssql: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['mssql'], 'mssql', svc.env.name);
        const db = MsSqlDb.connect(dep.url, {
          readOnly: !svc.env.disposable && !isAllowedDependencyWrite(name, 'write', svc.env.allowWrites),
          guard: guardDependency(svc.env, name),
        });
        await use(db);
        await db.close();
      },
      { scope: 'worker' },
    ],
    oracle: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf((svc.env.dependencies ?? {}) as Deps, ['oracle'], 'oracle', svc.env.name);
        const db = OracleDb.connect(dep.url, {
          readOnly: !svc.env.disposable && !isAllowedDependencyWrite(name, 'write', svc.env.allowWrites),
          guard: guardDependency(svc.env, name),
        });
        await use(db);
        await db.close();
      },
      { scope: 'worker' },
    ],
    clickhouse: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf(
          (svc.env.dependencies ?? {}) as Deps,
          ['clickhouse'],
          'clickhouse',
          svc.env.name,
        );
        const db = ClickHouseDb.connect(dep.url, {
          readOnly: !svc.env.disposable && !isAllowedDependencyWrite(name, 'write', svc.env.allowWrites),
          guard: guardDependency(svc.env, name),
        });
        await use(db);
        await db.close();
      },
      { scope: 'worker' },
    ],
    cassandra: [
      async ({ svc }, use) => {
        const [name, dep] = soleEntryOf(
          (svc.env.dependencies ?? {}) as Deps,
          ['cassandra', 'scylladb'],
          'cassandra',
          svc.env.name,
        );
        const db = CassandraDb.connect(dep.url, {
          readOnly: !svc.env.disposable && !isAllowedDependencyWrite(name, 'write', svc.env.allowWrites),
          guard: guardDependency(svc.env, name),
          localDataCenter: dep.localDataCenter,
        });
        await use(db);
        await db.close();
      },
      { scope: 'worker' },
    ],
  });
}

function soleRedisLike(deps: Deps, fixture: string, environment: string): [string, { kind: string; url: string }] {
  const found = Object.entries(deps).filter(([, dep]) => dep.kind === 'redis' || dep.kind === 'valkey');
  if (found.length !== 1)
    throw new Error(
      `The ${fixture} fixture needs exactly one redis or valkey dependency in environment ${environment} ` +
        `(found ${found.length}${found.length ? `: ${found.map(([name]) => name).join(', ')}` : ''})`,
    );
  return [found[0][0], found[0][1] as { kind: string; url: string }];
}
