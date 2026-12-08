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
 *   search    the elasticsearch or opensearch dependency    (framework/deps/search.ts)
 *
 * Each is created on first use, once per worker, and fails with what the environment lacks when it has no such
 * dependency (or several). In a non-disposable environment every operation that changes a dependency is refused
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
import { S3Store } from './s3.ts';
import { SearchIndex } from './search.ts';
import { SqsQueues } from './sqs.ts';
import type { DataPath } from '../http/client.ts';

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
  search: SearchIndex;
}

// The environment's dependencies, with the catalog's kinds among them (parsed by deps/config.ts).
type Deps = Record<string, { kind: string } | CatalogDependency>;

/** `D` is createTest's: where the envelope's success data sits, for the type of `expectSuccess`. */
export function createCatalogTest<P, D extends DataPath = undefined>() {
  return createDepsTest<P, D>().extend<object, CatalogWorkerFixtures>({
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
  });
}
