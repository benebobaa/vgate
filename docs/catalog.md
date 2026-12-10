# Dependency catalog

The kinds a sealed environment can start besides the core ones (`postgres`, `redis`, `kafka`, `wiremock`,
`toxiproxy`), each with a pinned image, a health check, the values it exports and a helper for the tests. A
dependency is declared under `environment.dependencies` in service.yaml; its exports fill placeholders such as
`{mail.apiUrl}`, in the app's `env` (the address inside the environment) and in the `environments` block the tests
read (the address on the host).

| Kind               | Image                                                               | For                                                             | Test helper                                   |
| ------------------ | ------------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------- |
| `mysql`            | `mysql:8.4.13`                                                      | a MySQL database                                                | `mysql` (framework/deps/mysql)                |
| `mongodb`          | `mongo:8.0.38`                                                      | a MongoDB database                                              | `mongo` (framework/deps/mongo)                |
| `rabbitmq`         | `rabbitmq:4.4.1-management-alpine`                                  | a message broker (AMQP 0-9-1)                                   | `broker` (framework/deps/amqp)                |
| `s3`               | `chrislusf/seaweedfs:4.54`                                          | an S3-compatible object store                                   | `objects` (framework/deps/s3)                 |
| `mailpit`          | `axllent/mailpit:v1.34.0`                                           | an SMTP server that keeps every mail                            | `inbox` (framework/deps/email)                |
| `localstack`       | `localstack/localstack:2026.10.8`                                   | AWS APIs: S3, SQS, SNS                                          | `objects`, `queues` (deps/sqs)                |
| `keycloak`         | `quay.io/keycloak/keycloak:26.4.7`                                  | an OpenID Connect identity provider                             | the `password` auth kind                      |
| `iso8583-sim`      | `node:24.23.0-alpine3.24`                                           | an ISO 8583 host (vgate's simulator)                            | `iso8583.<name>` (docs/legacy)                |
| `grpc-sim`         | `node:24.23.0-alpine3.24`                                           | a gRPC provider (vgate's simulator)                             | `grpc.<name>` (docs/grpc)                     |
| `ibmmq`            | `icr.io/ibm-messaging/mq:9.4.5.1-r1`                                | IBM MQ (developer edition)                                      | `mq` (docs/legacy)                            |
| `sftp`             | `linuxserver/openssh-server:10.3_p1-r2-ls245`                       | SFTP drop folders                                               | `files` (docs/legacy)                         |
| `ftp`              | `fclairamb/ftpserver:0.16.8-alpine`                                 | FTP / explicit FTPS drop folders                                | `files` (docs/legacy)                         |
| `activemq-artemis` | `apache/artemis:2.50.0-alpine`                                      | ActiveMQ Artemis (AMQP 1.0, Core, OpenWire, STOMP, MQTT)        | `amqp10` (framework/deps/amqp10)              |
| `activemq-classic` | `apache/activemq-classic:6.2.0`                                     | ActiveMQ Classic 6 (AMQP 1.0, OpenWire, STOMP, MQTT, WebSocket) | `amqp10` (framework/deps/amqp10)              |
| `pulsar`           | `apachepulsar/pulsar:4.2.5`                                         | Apache Pulsar, standalone                                       | `pulsar` (framework/deps/pulsar)              |
| `pubsub`           | `gcr.io/google.com/cloudsdktool/google-cloud-cli:594.0.0-emulators` | the Google Cloud Pub/Sub emulator                               | `pubsub` (framework/deps/pubsub)              |
| `elasticsearch`    | `docker.elastic.co/elasticsearch/elasticsearch:9.2.6`               | an Elasticsearch 9 node                                         | `search` (framework/deps/search)              |
| `opensearch`       | `public.ecr.aws/opensearchproject/opensearch:3.5.0`                 | an OpenSearch 3 node                                            | `search` (framework/deps/search)              |
| `valkey`           | `valkey/valkey:9.0.6-alpine`                                        | a Valkey (Redis-compatible) cache                               | `cache`, `streams` (deps/redis, deps/streams) |
| `memcached`        | `memcached:1.6.44-alpine`                                           | a Memcached cache                                               | `memcached` (framework/deps/memcached)        |
| `nats`             | `nats:2.12.7-alpine`                                                | NATS with JetStream                                             | `nats` (framework/deps/nats)                  |
| `ldap`             | `osixia/openldap:2.6.15`                                            | an OpenLDAP directory                                           | `directory` (framework/deps/ldap)             |
| `vault`            | `hashicorp/vault:1.21.4`                                            | HashiCorp Vault in dev mode (KV v2)                             | `secrets` (framework/deps/vault)              |
| `openbao`          | `openbao/openbao:2.6.6`                                             | OpenBao in dev mode (KV v2)                                     | `secrets` (framework/deps/vault)              |
| `mariadb`          | `mariadb:11.8.9`                                                    | a MariaDB database                                              | `mariadb` (framework/deps/mysql)              |
| `mssql`            | `mcr.microsoft.com/mssql/server:2022-CU26-ubuntu-22.04`             | Microsoft SQL Server (Developer)                                | `mssql` (framework/deps/mssql)                |
| `oracle`           | `gvenzl/oracle-free:23.26.3-slim-faststart`                         | Oracle Database Free                                            | `oracle` (framework/deps/oracle)              |
| `clickhouse`       | `clickhouse/clickhouse-server:25.8.24.21-alpine`                    | a ClickHouse database                                           | `clickhouse` (framework/deps/clickhouse)      |
| `cassandra`        | `cassandra:5.0.8`                                                   | an Apache Cassandra 5 node                                      | `cassandra` (framework/deps/cassandra)        |
| `scylladb`         | `scylladb/scylla:2026.3.6`                                          | a ScyllaDB node (CQL)                                           | `cassandra` (framework/deps/cassandra)        |
| `servicebus`       | `mcr.microsoft.com/azure-messaging/servicebus-emulator:2.0.1`       | Azure Service Bus (the emulator)                                | `servicebus` (framework/deps/servicebus)      |
| `sms-sink`         | `node:24.23.0-alpine3.24`                                           | the SMS provider a service sends one-time codes through         | `sms` (docs/otp)                              |

`image:` on a dependency replaces the default (for example with a mirror); the kind's options and exports stay the
same.

## Wiring a service

```yaml
# service.yaml
environment:
  app:
    build: { context: services/shop }
    port: 8080
    env:
      SMTP_URL: '{mail.smtpUrl}'
      DB_URL: '{orders.url}'
      S3_ENDPOINT: '{files.url}'
      AMQP_URL: '{broker.url}'
  dependencies:
    mail: { kind: mailpit }
    orders: { kind: mysql, database: shop, init: seed/orders.sql }
    files: { kind: s3, buckets: [invoices] }
    broker: { kind: rabbitmq }

environments:
  local:
    disposable: true
    dependencies: # how the tests reach them, from the same exports
      mail: { kind: mailpit, apiUrl: '{mail.apiUrl}' }
      orders: { kind: mysql, url: '{orders.url}' }
      files: { kind: s3, endpoint: '{files.url}' }
      broker: { kind: rabbitmq, url: '{broker.url}' }
```

Tests take the helpers from `createCatalogTest`:

```ts
import { createCatalogTest } from '@vgate/framework/deps/catalog-fixtures.ts';
export const test = createCatalogTest<paths>();

test('[REG-201] registering sends the verification mail', async ({ api, inbox }) => {
  await api.as('anonymous').post('/users', { body: { email: 'ada@shop.test' } });
  const mail = await inbox.expectMessage({ to: 'ada@shop.test', subject: 'Verify' });
  expect(mail.links[0]).toContain('/verify?token=');
});
```

## Kinds

In a non-disposable environment, a helper operation that changes a dependency is refused unless the environment's
`allowWrites` lists `<dependency>:<operation>` (docs/after-deploy.md); the operations are named per helper below.
A `spy` is created before the test acts and closed at the end of the worker, or earlier by `spy.stop()`.
The database kinds below also accept `migrate:` (docs/environments.md).

### mysql

Options: `database`, `user`, `password` (default `app` each; `root` is refused as the application user),
`rootPassword` (default `root`), `init: file.sql` (run by the image on first start, before it accepts TCP, so a
healthy server already holds the seed). Exports: `url` (`mysql://user:password@host:port/database`, credentials
URL-encoded), `host`, `port`, `user`, `password`, `database`. Helper `MySqlDb`: `rows(sql, params)`, `one(...)` (throws
unless exactly one row), `count(...)`; parameterised queries only; dates come back as the stored text.

### mongodb

Options: `database` (default `app`), `user`, `password` (default `app`; the server's root user), `init: file.js` (a
mongosh script, run on first start). Exports: `url` (`mongodb://user:password@host:port/database?authSource=admin`),
`host`, `port`, `user`, `password`, `database`. Helper `MongoDocs`: `find`, `findOne`, `count`,
`expectDocument(collection, filter, { timeoutMs })` for writes made after the answer.

### rabbitmq

Options: `user`, `password` (default `app`), `vhost` (default `/`). Exports: `url` (`amqp://...`), `managementUrl`,
`host`, `port`, `user`, `password`, `vhost`. Helper `AmqpBroker`:

- `spy(exchange, routingKey)` binds a private queue to the exchange **before** the test acts, so the service's own
  consumers still receive every message and the test sees a copy; then `spy.expect(match)` and `spy.expectNone()`.
- `publish(exchange, routingKey, body)` feeds the service.
- `take(queue)` reads a queue directly and consumes the message: only for a queue nothing else drains.

The health check runs only once the broker has written its Erlang cookie: run earlier, the CLI would create the cookie
as root and the broker could never start.

### s3

An S3-compatible store: SeaweedFS's S3 gateway (Apache-2.0). MinIO no longer publishes container images, and a catalog
kind must pin an image that exists; any S3-compatible image can replace it through `image:` if it takes the same
command line. Options: `buckets: [name...]` (created once healthy), `region` (default `us-east-1`). Exports: `url` and
`endpoint`, `host`, `port`, `region`, `accessKey`, `secretKey` (the gateway runs without an identity file and accepts
any signed request, so the app signs exactly as against AWS). Helper `S3Store` (path-style): `createBucket`, `put`,
`get`, `exists`, `list(bucket, prefix)`, `expectObject(bucket, key, { timeoutMs })`.

### mailpit

No options. Exports: `smtpUrl`, `smtpHost`, `smtpPort` (for the app), `apiUrl` and `url` (for the tests), `host`. It
accepts any SMTP login, so an app configured with credentials works unchanged, and it delivers nothing anywhere.
Helper `Inbox`: `expectMessage({ to, subject }, { timeoutMs })` returns the message with its `text`, `html` and
`links`; `expectNone(...)` for "a rejected request sends nothing"; `messages()`, `read(id)`, `clear()`.

### localstack

Options: `services` (default `s3,sqs,sns`), `region` (default `us-east-1`), `buckets`, `queues`, `topics` (created once
healthy), `authToken` (written as `${VAR}`, for LocalStack images that require one). Exports: `url` and `endpoint`,
`host`, `port`, `region`, `accessKey`/`secretKey` (`test`). Usage reporting and update downloads are switched off, so
it stays inside the environment. Helpers: `S3Store` for its S3, `SqsQueues` for SQS: `send`, `receive`,
`expectMessage(queue, match, { timeoutMs })` (it consumes what it reads: use a queue only the test reads). Queue URLs
the server returns are moved onto the endpoint the tests reach, because servers write their own idea of their address
into them.

### keycloak

Development mode. Options: `adminUser`, `adminPassword` (default `admin`), `realmFile: realm.json` (a realm export with
its clients and users, imported on start), `realm` (its name). Exports: `url`, `host`, `port`, `realm`, `tokenUrl`,
`issuer`, `adminUser`, `adminPassword`. The issuer is fixed to the address the app uses inside the environment, so a
token the tests fetch from the host carries the `iss` the app expects. Tests log in through the existing `password`
users of the environment (docs/auth.md) with `keycloak.url: '{idp.url}'`.

### iso8583-sim

vgate's own ISO 8583 simulator (framework/sim), run as TypeScript by the pinned Node image from files vgate writes
into the environment directory: no vgate image is published. Option: `spec` (the service's `*.iso8583.yaml`, the
same file the test side names). Exports: `host`, `port`, `url` (`tcp://host:port`), `adminUrl`. Healthy when its
admin API answers. A request that breaks the specification, or that no stub matches, gets no answer and is
journaled. Test side `iso8583-stub`, helper `Iso8583Stub`: docs/legacy.md.

### grpc-sim

vgate's own gRPC simulator (framework/grpc/sim), run by the pinned Node image from files vgate writes into the
environment directory: no vgate image is published. Options: `contract` (the service's root `.proto` under
`<service>/deps/`, the same file the test side names; it and every file it imports are copied in, imports are never resolved
from anywhere else) and `service` (one proto service when the file declares several). Exports: `host`, `port` (gRPC,
plain-text HTTP/2), `url` (`host:port`, what a gRPC client dials), `adminUrl`. The simulator is bundled from vgate's
source with esbuild when the environment is written (deterministic; no host paths in it; one protobufjs; the licence
texts of what it bundles come first). vgate fills in the `serviceDir` option itself. Healthy (an `exec` check)
once the `.proto` loaded and the gRPC port listens. A request that breaks the contract, an undeclared method and a call
no expectation matched get an error status, never a default reply, and are journaled. Test side `grpc-stub`, fixture
`grpc.<name>`: docs/grpc.md.

### ibmmq

IBM MQ Advanced for Developers. Options: `acceptLicense: true` (required: vgate never accepts IBM's licence for
anyone), `queueManager` (default `QM1`), `queues` (local queues created on start), `appPassword` and `adminPassword`
(defaults `vgate-dev-app`, `vgate-dev-admin`; passed as secret files, never as environment variables). Exports: `host`,
`port` (listener), `channel` (`DEV.APP.SVRCONN`), `queueManager`, `appUser` (`app`), `appPassword`, `restUrl` (the
messaging REST API over plain HTTP inside the environment). The image is amd64 only (also s390x, ppc64le): on arm64 it
runs emulated, `platform: linux/amd64`, and takes about a minute to start. Healthy when the queue manager runs and the
REST API browses a queue. Test side `ibmmq`, helper `IbmMq`: docs/legacy.md.

### sftp

An OpenSSH server for drop folders. Options: `user` (default `vgate`; a lower-case Unix name, never `root`), `password`
(default `vgate-dev-password`), `folders` (relative paths created in the user's home on start). Exports: `url`
(`sftp://user:password@host:port`), `host`, `port`, `user`, `password`. Healthy when sshd itself answers with its
`SSH-` banner inside the container (not a `tcp` check: the edge accepts connections before sshd is up). Test side
`sftp` (`hostKey: SHA256:…` required for any host that is not loopback), helper `SftpFiles`: docs/legacy.md.

### activemq-artemis

Apache Artemis (the `apache/artemis` image; multi-arch, Apache-2.0). Options: `user` (default `app`), `password`
(default `vgate-dev-artemis`; both refuse whitespace, control characters and shell metacharacters, because the image
passes them unquoted to `artemis create`), `addresses` (multicast by default) and `queues` (anycast by default), each a
list of names or `{ name, routing: anycast | multicast }` (1-128 of `A-Z a-z 0-9 . _ -`, starting alphanumeric, no
duplicates), created when the instance is created, `heap` (default `512M`; `<n>M` or `<n>G`, below `512M` refused,
because Artemis sets `-Xms512M`). Anonymous login is off; journal autotuning and fsync are off. Exports: `url` and
`amqpUrl` (`amqp://user:password@host:port`, credentials URL-encoded), `coreUrl` and `openwireUrl` (both
`tcp://host:61616`), `stompUrl`, `mqttUrl`, `consoleUrl`, `managementUrl` (the console's Jolokia API with the
credentials), `host`, `port`, `corePort`, `stompPort`, `mqttPort`, `consolePort`, `user`, `password`. Healthy when the
AMQP acceptor listens and the broker's MBean reports `Started`. Test side:
`{ kind: activemq-artemis, url: '{jms.url}', managementUrl: '{jms.managementUrl}' }`; without `managementUrl` the helper
asks the AMQP host on port 8161 with the AMQP credentials. Helper `Amqp10Broker` (fixture `amqp10`, `rhea`):

- `spy(address)` on a multicast address or topic attaches a private subscription **before** the test acts, so the
  service's own subscribers still receive every message and the test sees a copy; then
  `spy.expect(match, { timeoutMs })` and `spy.expectNone(match, { waitMs })`. A spy keeps at most 10,000 messages and
  throws "buffer full" beyond that. A spy whose link or connection closed makes `expect` and `expectNone` throw "closed
  at ..." instead of passing.
- `expect(queue, match, { timeoutMs, by })` on an anycast queue the service writes and nothing in the environment reads:
  browses (`copy`, the broker keeps every message), then removes exactly the matched message with a second receiver
  selecting its message id, and returns it. Other messages, including other workers', stay. It refuses, consuming
  nothing, when the broker does not confirm `copy`, ignores the selector, delivers another message, or the message has
  no id and no `by` property names it.
- `browse(queue, { maxMessages })` reads without consuming (`messages`, `truncated`, `complete`);
  `expectNone(queue, match, { waitMs })` throws when the browse did not complete or the queue holds more than 500
  messages ("cannot prove absence").
- `send(destination, body, { routing, properties, messageId, correlationId, subject })` feeds the service; an object
  body is sent as JSON.
- `browse`, `expectNone` and `spy` ask the broker's management API whether the queue or topic exists **before**
  attaching and refuse otherwise (both brokers create a destination when a client attaches, so a misspelt name would be
  empty for ever); `expect` waits for a missing queue and names it in the timeout error. Without a management endpoint
  they refuse.
- Guarded in a non-disposable environment (`allowWrites`): `spy`, `send`, `remove` (the removal in `expect`). The
  password is masked from errors.

### activemq-classic

Apache ActiveMQ Classic 6. Options: `user` (default `app`), `password` (default `vgate-dev-activemq`; also the password
of the console user `admin`; `/`, `&`, `=`, whitespace, control characters and shell metacharacters refused, because the
image substitutes it with `sed`), `queues` and `topics` (lists of names, created through Jolokia once healthy), `heap`
(default `-Xms128m -Xmx384m`; only `-Xms` and `-Xmx` flags). Exports: `url` and `amqpUrl`, `openwireUrl`, `stompUrl`,
`mqttUrl`, `wsUrl`, `consoleUrl`, `managementUrl` (as `admin`), `host`, `port`, `openwirePort`, `stompPort`, `mqttPort`,
`wsPort`, `consolePort`, `user`, `password`. Healthy when the AMQP connector accepts and the broker's management bean
answers. Test side as for Artemis (`kind: activemq-classic`); same `Amqp10Broker` helper, which reads the queue and
topic prefixes the broker advertises.

### pulsar

Apache Pulsar standalone, with the function worker and stream storage off. Options: `topics` (short names such as
`orders.events` mean `persistent://public/default/<name>`; full `persistent://` and `non-persistent://tenant/ns/topic`
names are accepted; tenants and namespaces other than `public/default` are created first; no duplicates), `mem` (default
`-Xms256m -Xmx512m -XX:MaxDirectMemorySize=256m`; only those three flags). Exports: `url` and `serviceUrl`
(`pulsar://host:port`), `httpUrl` (admin API), `wsUrl` (WebSocket API, what the helper uses), `host`, `port`,
`httpPort`. Healthy when the admin API answers `ok` and `public/default` exists. Test side:
`{ kind: pulsar, httpUrl, wsUrl?, token? }` (`wsUrl` is derived from `httpUrl`; the token travels as an `Authorization`
header, never in a URL, and is masked from errors). Helper `PulsarTopics` (fixture `pulsar`, Node's `WebSocket`):

- `spy(topic)` opens a **reader** at `messageId=latest` before the test acts. A reader holds no subscription cursor, so
  the service's subscriptions are untouched and nothing is created on the broker; `spy.expect(match, { timeoutMs })`,
  `spy.expectNone(match, { waitMs })`, `spy.stop()`. It refuses a topic that does not exist (Pulsar creates a topic on
  first use, so a misspelt name would be empty for ever): declare it under `topics`, or `createTopic` it.
- A spy whose WebSocket closed throws "closed at ..." instead of passing; at most 10,000 messages are kept ("buffer
  full" beyond that).
- `send(topic, payload, properties)` and `createTopic(topic)` are guarded (`send`, `create-topic`);
  `listTopics(tenant, namespace)` reads.

### pubsub

The Google Cloud Pub/Sub emulator (about 980 MB unpacked, multi-arch). Options: `project` (default `vgate-test`; 6-30
lowercase letters, digits or hyphens, starting with a letter), `topics`, `subscriptions` (`{ name, topic }`; a topic not
listed under `topics` is created first), `heap` (default `-Xms64m -Xmx256m`; only `-Xms` and `-Xmx` flags). Exports:
`emulatorHost` (`host:port`, what `PUBSUB_EMULATOR_HOST` takes), `url`, `host`, `port`, `project`. Test side:
`{ kind: pubsub, endpoint, project, token? }` (`endpoint` is a URL or `host:port`; `token` is an OAuth2 bearer token for
a shared project, masked from errors). Helper `PubSub` (fixture `pubsub`, plain `fetch`):

- `spy(topic)` creates a vgate-owned subscription `vgate-spy-<uuid>` **before** the test acts. Every subscription gets
  its own copy, so the service's subscriptions are untouched; `spy.expect(match, { timeoutMs })` and
  `spy.expectNone(match, { waitMs })` pull and acknowledge only from that subscription. `spy.stop()` (and `close()`)
  deletes it; one left behind by a crashed run expires after a day. At most 10,000 messages are kept ("buffer full"
  beyond that).
- `publish(topic, data, attributes)`, `createTopic(topic)`, `createSubscription(name, topic)` and `spy` are guarded
  (`publish`, `create-topic`, `create-subscription`, `spy`); `listTopics()` and `listSubscriptions()` read.

### elasticsearch

A single Elasticsearch 9 node. Security is off inside the sealed environment (`xpack.security.enabled=false`); a shared
environment gives the helper its own URL and credentials. Geoip downloads are off, and the disk watermark is off so a
nearly full CI disk does not make indices read-only. The default distribution is licensed Elastic License 2.0 / SSPL /
AGPL-3.0; the container needs no acceptance flag. Options: `indices` (names, or `{ name, mappings?, settings? }`,
created once healthy; lower-case letters, digits, `. _ -`; no duplicates), `heap` (default `-Xms256m -Xmx512m`; only
`-Xms` and `-Xmx` flags). Exports: `url`, `host`, `port`. Healthy when the cluster is at least yellow. Test side:
`{ kind: elasticsearch, url, user?, password?, apiKey? }`. Helper `SearchIndex` (fixture `search`, plain `fetch`; the
same for OpenSearch):

- `search(index, query, { size, from, sort })`, `count(index, query?)`, `get(index, id)` read and never force a refresh.
- `expectDocument(index, queryOrId, { timeoutMs, pollMs })` polls until the near-real-time refresh shows the document.
- `expectNone(index, queryOrId, { waitMs, pollMs, indexMayBeMissing })` (default 2 s) reads the index's
  `refresh_interval` and refuses when it is longer than `waitMs` or `-1`; it refuses an index that does not exist unless
  `indexMayBeMissing` says the service creates it lazily.
- Both expect helpers refuse a query that matches every document. An index name that addresses several indices (`*`,
  `,`, `_all`) is refused everywhere.
- `index(index, id, document)`, `delete(index, id)` and `createIndex(index, { mappings, settings })` are guarded
  (`index`, `delete`, `create-index`). The password and API key are masked from errors.

### opensearch

A single OpenSearch 3 node (Apache-2.0), pulled from AWS ECR Public to avoid Docker Hub's anonymous pull limit. The
security plugin is off inside the sealed environment. Options, exports, health check, test side and helper are those of
`elasticsearch`, except the heap variable is `OPENSEARCH_JAVA_OPTS`.

### valkey

Valkey (BSD-3-Clause), wire-compatible with Redis. No options. Exports: `url` (`redis://host:port`), `host`, `port`, as
for `redis`. Memory is capped at 128 MB and RDB/AOF snapshots are off. The `cache` and `streams` fixtures
(`createCatalogTest`) connect to the one `redis` **or** `valkey` dependency of the environment; `cache` is the `get`,
`exists`, `ttl`, `keys` helper of docs/dependencies.md. Test side: `{ kind: valkey, url }` with a `redis`, `rediss`,
`valkey` or `valkeys` URL. Helper `RedisStreams` (fixture `streams`, `redis`; it works against `redis` too):

- `spy(stream)` records the stream's last ID before the test acts and reads from it with a plain `XREAD BLOCK` on a
  connection of its own, plus `XRANGE` to catch up: never `XREADGROUP`, `XACK` or `XDEL`, so the service's consumer
  groups still receive every entry, and an entry the service acks and deletes is still seen.
- `spy.expect(match, { timeoutMs, pollMs })` and `spy.expectNone(match?, { waitMs, pollMs })`; `match` is a map of exact
  string field values (at least one key: an empty map is refused) or a predicate over `{ id, fields }`; `spy.entries()`
  lists what it has seen. A spy whose read failed makes both throw instead of passing.
- A spy holds a connection until `spy.stop()` or the end of the worker. Workers sharing a stream must match on a value
  of their own (a run-unique id).
- `add(stream, fields)` (`XADD`, string fields) is guarded (`add`).

### memcached

Options: `memoryMb` (integer 1 to 512, default `64`). Exports: `url` (`memcached://host:port`), `address` (`host:port`),
`host`, `port`. Healthy when `version` answers over the text protocol. Test side: `{ kind: memcached, url }`
(`memcached://host:port`). Helper `Memcached` (fixture `memcached`, the text protocol over `node:net`, no package;
commands are serialised on one connection):

- `get(key)` returns `{ key, buffer, text, value, flags }` or `undefined`. `value` is the parsed JSON, or the text; a
  number that is not a safe integer (a decimal, a big integer) comes back as a `JsonNumber` holding the text as written,
  so match it with `jsonNumber('10.5')`. Values are binary-safe.
- `expectKey(key, { timeoutMs, pollMs })` waits for a write made after the answer; `expectNone(key, { waitMs, pollMs })`
  fails if the key exists at any look in the window.
- `set(key, value, { ttlSeconds, flags })` and `delete(key)` are guarded (`set`, `delete`). A key is 1 to 250 printable
  ASCII bytes without whitespace; a `ttlSeconds` above 30 days is refused, because memcached would read it as an
  absolute time and expire the item at once.

### nats

NATS with JetStream and the monitoring port. Option: `streams` (`[{ name, subjects }]`; names 1-64 of `A-Za-z0-9_-`,
subjects a non-empty list without whitespace, no duplicate names). The image has no `nats` CLI: each stream is created
when the container is set up, by a JetStream API request, so the service finds it at start. Exports: `url`
(`nats://host:port`), `monitoringUrl`, `host`, `port`, `monitoringPort`. Healthy when `/healthz?js-enabled-only=true`
answers. Test side: `{ kind: nats, url, streams? }`; `Nats.connect` also creates a listed stream that is missing, and
refuses one that exists with other subjects. Helper `Nats` (fixture `nats`, `@nats-io/transport-node` and
`@nats-io/jetstream`):

- `spy(subject)` (core NATS, `*` and `>` allowed) subscribes without a queue group and flushes the subscription before
  it returns, so the service's subscribers still receive every message. `spy.expect(match, { timeoutMs })`,
  `spy.expectNone(match?, { waitMs })`, `spy.stop()`.
- `stream(name, { filterSubject })` records the stream's `last_seq` before the test acts and reads from `last_seq + 1`
  by sequence: no consumer is created, so nothing is acked, and a WorkQueue or Interest stream is read without taking a
  consumer slot. `expectNone` has looked at every stored message up to `last_seq` when it passes. A message the service
  consumed and the server removed before the test looked cannot be seen: add a core `spy(subject)` for such streams.
- A core spy whose connection dropped, that fell behind (the client dropped messages) or whose subscription was refused
  makes `expect` and `expectNone` throw instead of passing.
- `match` is a map of exact JSON field values (at least one key; `jsonNumber('10.5')` for a non-safe number) or a
  predicate over `{ subject, data, text, value, headers, seq }`.
- `publish(subject, payload, { headers })` and `publishJetStream(...)` (returns `{ stream, seq }`) are guarded
  (`publish`); stream creation is guarded as `create-stream`. A subject to publish to may not contain a wildcard.

### ldap

OpenLDAP (`osixia/openldap`, MIT, multi-arch, unprivileged, port 3890). Options: `baseDn` (default `dc=example,dc=test`;
only comma-separated `dc=<label>` components), `adminPassword` (default `vgate-dev-admin`), `ldif` (a seed file, loaded
during the image's first-start bootstrap before slapd accepts connections; it must not repeat the base entry, and a seed
the server refuses stops the bootstrap, so the container never becomes healthy and its log names the entry). Exports:
`url` (`ldap://host:port`), `host`, `port`, `baseDn`, `bindDn` (`cn=admin,<baseDn>`), `bindPassword`. Healthy when the
admin bind reads the base entry. Test side: `{ kind: ldap, url, baseDn, bindDn, bindPassword }`, all required. Helper
`Directory` (fixture `directory`, `ldapts`):

- Filters are structured only: an equality map `{ uid: 'ada' }` (at least one key) or `eq`, `present`, `startsWith`,
  `endsWith`, `contains`, `and`, `or`, `not`, with RFC 4515 escaping. A raw filter string is refused.
- `search(base, filter, attributes?)`, `expectEntry(dnOrFilter, { base, attributes, timeoutMs, pollMs })`,
  `expectNone(dnOrFilter, { base, waitMs, pollMs })`. When a DN is not found, both refuse a DN outside the base and a
  base that cannot be read, so a typo is not read as absent; a search under a missing base is an error, never "no
  entries".
- `canBind(dn, password)` binds on a separate connection and returns `false` for an empty password (never an
  unauthenticated bind) or rejected credentials. It is a guarded write (`bind`): a failed bind counts against a password
  policy and a good one can update `authTimestamp`.
- `add(dn, entry)`, `modify(dn, changes)`, `delete(dn)` are guarded (`add`, `modify`, `delete`). The bind password is
  masked from every error.

### vault

HashiCorp Vault in dev mode: in-memory storage, KV v2 at `secret/`. Licence BUSL-1.1, no container acceptance step.
Options: `token` (default `vgate-dev-root-token`), `secrets` (`{ path: { key: value } }`, values string, number or
boolean, written under `secret/` once healthy; path segments `A-Za-z0-9._-`, each secret at least one key). The seed
goes in as files read by the CLI, so no value is on a command line. Exports: `url`, `host`, `port`, `token`. Healthy
when the server is unsealed and `secret/` is a KV v2 mount. Test side: `{ kind: vault, url, token, mount? }` (`mount`
default `secret`). Helper `Secrets` (fixture `secrets`, plain `fetch`):

- `read(path)` returns the data, or `undefined` for a missing, soft-deleted or destroyed secret; any other 404 throws.
  Before its first read the helper proves the mount exists and is KV v2 (a mistyped mount answers 404 like a missing
  secret, so `expectNone` would pass for ever).
- `expectSecret(path, match?, { timeoutMs, pollMs })` and `expectNone(path, match?, { waitMs, pollMs })`; `match` is a
  map of exact values (at least one key; `jsonNumber('10.5')` for a non-safe number) or a predicate over the data.
- `write(path, data)` and `delete(path)` (a soft delete of the latest version) are guarded (`write`, `delete`).
- The token is a `#private` field, absent from `inspect()` and `toJSON()`, and scrubbed from errors, raw and
  percent-encoded.

### openbao

OpenBao (MPL-2.0 fork of Vault) in dev mode, KV v2 at `secret/`. Same options, exports, test side and `Secrets` helper
as `vault`; the container uses the `bao` CLI and `BAO_*` variables.

### mariadb

Options as for `mysql`: `database`, `user`, `password` (default `app` each; `root` refused as the application user),
`rootPassword` (default `root`), `init: file.sql` (run by the image on first start, before it accepts TCP). Exports as
for `mysql`. The InnoDB buffer pool is capped at 64 MB. Test side: `{ kind: mariadb, url }` with a `mysql` or `mariadb`
URL. Helper `MySqlDb` as for `mysql` (fixture `mariadb`), with one difference: BIGINT and DECIMAL always come back as
exact text, never as numbers that lose digits above 2^53 (the `mysql` fixture still returns BIGINT as numbers). In a
non-disposable environment the session is `READ ONLY` unless `allowWrites` lists `<name>:write`.

### mssql

Microsoft SQL Server 2022, Developer edition. It starts only with Microsoft's licence accepted: set
`acceptLicense: true` after reading https://aka.ms/useterms. vgate never accepts it for anyone. The image is amd64 only,
so on arm64 it runs emulated (`platform: linux/amd64`) and starts slowly (health timeout 300 s). Options:
`acceptLicense` (required), `database` (default `app`, created once healthy; a system database is refused), `user`
(default `app`; `sa` refused), `password` (default `VgateApp#2026!`) and `saPassword` (default `VgateSa#2026!`), both
held to SQL Server's complexity rule (at least 8 characters, 3 of upper, lower, digit, symbol), `init: file.sql` (run
once healthy as the application user with `sqlcmd -C -b -x`, so a SQL error fails the setup and `$(name)` is not read as
a variable). Memory is capped at 2048 MB, the lowest SQL Server allows on Linux. Exports: `url`
(`mssql://user:password@host:port/database`), `host`, `port`, `user`, `password`, `database`. Test side:
`{ kind: mssql, url }` with an `mssql` or `sqlserver` URL. Helper `MsSqlDb` (fixture `mssql`, `tedious`):
`rows(sql, params)` (named `@name` as a map, or positional `?` as a list, rewritten to `@p1, @p2, ...`), `one(...)`,
`count(...)`; parameterised queries only.

- BIGINT, DECIMAL/NUMERIC, MONEY, DATE, TIME and every DATETIME type come back as strings (UTC wall-clock fields, never
  shifted into the runner's time zone). `tedious` decodes DECIMAL and MONEY through float64: a value with more than 15
  significant digits, or of 1e21 or more, throws naming the column instead of rounding: `CAST` it to `VARCHAR(40)` in
  the SQL.
- SQL Server has no read-only session. In a non-disposable environment (unless `allowWrites` lists `<name>:write`)
  anything but a single `SELECT` is refused client-side, and every query runs in a transaction that is always rolled
  back. A function with a side effect outside the transaction is not caught; connect with a user that is read-only by
  permission where that matters.
- The certificate of a server on loopback is trusted without a check; any other host's is validated unless the URL has
  `?trustServerCertificate=true`. A JS `Date` parameter is sent as DATETIMEOFFSET at its UTC instant, and DATETIMEOFFSET
  columns come back at that instant in UTC (the stored offset is dropped).

### oracle

Oracle Database Free (`gvenzl/oracle-free` slim-faststart; native arm64 and amd64). Options: `user` (default `app`;
`sys`, `system` and the other administrative accounts refused), `password` (default `vgate_app_2026`; no `@`, `/`,
quotes or control characters), `init: file.sql` (run once healthy through `sqlplus`; the setup fails on a SQL error, on
PL/SQL that compiled with errors, and when the file's last line is not a `;` or `/` terminator, which `sqlplus` would
drop silently; the file name may not contain spaces, quotes or `&`). SYS and SYSTEM get a random password
(`ORACLE_RANDOM_PASSWORD`); the application user owns the schema. The service is `FREEPDB1`. Oracle Database Free caps
itself at 2 GB RAM and 2 CPU threads. Exports: `url` (`oracle://user:password@host:port/FREEPDB1`), `connectString`
(`host:port/FREEPDB1`), `host`, `port`, `user`, `password`, `service`. Healthy when the image's check passes and the
application user can log in over TCP. Test side: `{ kind: oracle, url }`. Helper `OracleDb` (fixture `oracle`,
`oracledb` in pure-JavaScript thin mode: no Instant Client): `rows(sql, binds)` (named map or list), `one(...)`,
`count(...)`.

- NUMBER comes back as its exact text (`0.5`, not `.5`). DATE and TIMESTAMP columns come back as text the database
  formats (`YYYY-MM-DD HH24:MI:SS`, with the column's fraction digits for TIMESTAMP, ` TZH:TZM` for a time zone, and
  TIMESTAMP WITH LOCAL TIME ZONE in UTC as ` +00:00`), never through a JS `Date`. A result with two columns of one name
  that includes a date column throws: alias them. Column names come back upper-case.
- In a non-disposable environment (unless `allowWrites` lists `<name>:write`) every query runs after
  `SET TRANSACTION READ ONLY`, and anything but a single `SELECT` is refused client-side, because Oracle commits before
  DDL. A function that commits in an autonomous transaction is not caught. A read that meets ORA-01466 (a table
  created or altered in the last few seconds is newer than the read-only snapshot) runs again in a new read-only
  transaction, up to ten times 500 ms apart.
- A JS `Date` bind goes through the driver's local-time conversion: bind a string and `TO_DATE` or `TO_TIMESTAMP` it.

### clickhouse

ClickHouse 25.8 LTS (Alpine, native arm64 and amd64). Options: `database`, `user`, `password` (default `app` each;
database and user are identifiers), `init: file.sql` (run once healthy inside `database` with
`clickhouse-client --multiquery`, so an error fails the setup; the image's own init directory would use `default`).
Server memory is capped by a generated config snippet (512 MB, 64 MB mark cache). Exports: `url` and `httpUrl`
(`http://user:password@host:8123/database`), `host`, `port` and `httpPort` (HTTP), `nativePort`, `user`, `password`,
`database`. Test side: `{ kind: clickhouse, url }` with an `http` or `https` URL. Helper `ClickHouseDb` (fixture
`clickhouse`, over HTTP with `fetch`, no package): `rows(sql, params)` with ClickHouse's server-side parameters
(`{name:Type}` in the SQL, `{ name: value }` here), `one(...)`, `count(...)`.

- `expect(sql, params, { timeoutMs, intervalMs })` polls until the query returns a row (asynchronous inserts,
  materialised views); `expectNone(sql, params, { withinMs, intervalMs })` fails if it returns one at any look.
- 64-bit integers, decimals (trailing zeros kept) and dates come back as exact strings; NaN and Inf as `"nan"` and
  `"inf"`. The server buffers each answer, so an error half way through is an error, not a cut-short 200.
- In a non-disposable environment (unless `allowWrites` lists `<name>:write`) every request carries `readonly=1`, and
  the server refuses DDL, DML and setting changes itself. That is a session setting, not a read-only profile: connect
  with a user whose profile is `readonly` where that matters. A JS `Date` parameter is sent as its UTC wall clock.

### cassandra

Apache Cassandra 5.0 (native arm64 and amd64). Options: `keyspace` (default `app`; a lower-case CQL identifier, `system`
and `system_*` refused; created once healthy with `SimpleStrategy` and replication factor 1), `datacenter` (default
`datacenter1`), `init: file.cql` (run once healthy with `cqlsh -k <keyspace> -f`, so any CQL error fails the setup). The
JVM heap is 512 MB, the smallest Cassandra 5.0 boots with (health timeout 420 s). Exports: `url`
(`cassandra://host:port/keyspace`, with `?localDataCenter=<name>` when the datacenter is not the default),
`contactPoints`, `host`, `port`, `keyspace`, `datacenter`. Test side: `{ kind: cassandra, url, localDataCenter? }` with
a `cassandra`, `scylla` or `scylladb` URL. Helper `CassandraDb` (fixture `cassandra`, `cassandra-driver`, prepared
statements only): `rows(cql, params)` (list or named map), `one(...)`, `count(...)`.

- `expect(cql, params, { timeoutMs, intervalMs })` polls until a row appears;
  `expectNone(cql, params, { withinMs, intervalMs })` fails if one does. Reads run at `LOCAL_QUORUM`, not `ALL`, and
  `rows()` reads every page; a result of more than 100,000 rows throws instead of being cut short.
- bigint, varint, decimal, uuid, timestamp (a UTC ISO-8601 string), date, time, inet and duration come back as exact
  strings, recursively inside lists, sets and maps.
- CQL has no read-only session. In a non-disposable environment (unless `allowWrites` lists `<name>:write`) anything but
  a single `SELECT` is refused client-side. A JS `Date` parameter is sent as a timestamp at its UTC instant.

### scylladb

ScyllaDB (CQL-compatible, native arm64 and amd64). Options as for `cassandra`, with two differences: the keyspace is
created with `NetworkTopologyStrategy` and replication factor 1 (Scylla's tablet keyspaces refuse `SimpleStrategy`), and
`datacenter` may only be `datacenter1`, the name developer mode gives; another name is refused. It runs with
`--smp 1 --memory 512M --overprovisioned 1 --developer-mode 1`. Exports as for `cassandra`; `url` carries no
`localDataCenter`. Test side and helper as for `cassandra` (fixture `cassandra`).

### sms-sink

vgate's own SMS provider stand-in (framework/sms), run as TypeScript by the pinned Node image from files vgate writes
into the environment directory: no vgate image is published. The service's SMS provider base URL points at its `url`.
Option: `twilio: false` switches the Twilio-shaped route off (the request gets `404` and is journaled); no other option
is accepted. Exports: `url` (the provider API: `POST /sms`, and `POST /2010-04-01/Accounts/{AccountSid}/Messages.json`
in Twilio's shape), `adminUrl` (the tests' API, on its own port), `host`, `port`. Healthy when its admin API answers
(`GET /__admin/health`). A request that breaks the rules (a `to` that is not an E.164 number, a missing text) gets
`400`, is never stored and is journaled as a `request-violation`. Test side `sms-sink` (`adminUrl: '{sms.adminUrl}'`),
fixture `sms` (test-scoped: `expect`, `expectNone`, `mark`, `number`): docs/otp.md, which also covers the SIM agent that
serves the same fixture at a stage gate.

### ftp

An FTP server for drop folders. Options: `user` (default `vgate`), `password` (default `vgate-dev-password`), `folders`
(relative paths created under the server's root on start), `tls` (explicit FTPS, required of every client, with a
certificate generated for the run); any other option is an error. Exports: `url` (`ftp://user:password@host:port`,
`ftps://` with `tls`), `host`, `port`, `user`, `password`, `passivePorts` (`announced=reachable,...`: the ten passive
data ports, which the edge publishes on other host ports) and, with `tls`, `certificate` (PEM, to pin). Healthy when the
server itself greets with `220` inside the container (not a `tcp` check). `faults: true` is refused (the edge would
proxy the control port only, and the data connections would reach nothing). Test side `ftp`, helper `FtpFiles` (shared with
`sftp`'s `files` fixture): docs/legacy.md.

### servicebus

Microsoft's Azure Service Bus emulator (`mcr.microsoft.com/azure-messaging/servicebus-emulator:2.0.1`, pinned by digest;
published for amd64 and arm64, so it runs natively on both). It keeps its messages in SQL Server, and a kind is one
container, so the SQL Server is a second dependency you declare and the emulator names:

```yaml
dependencies:
  bus-sql: { kind: mssql, acceptLicense: true }
  bus:
    kind: servicebus
    acceptLicense: true
    sqlServer: bus-sql # the mssql dependency above
    queues: [orders, { name: audit, maxDeliveryCount: 3, lockDuration: PT30S }]
    topics:
      - name: events
        subscriptions:
          - billing
          - { name: big, rules: [{ name: amount, sql: 'amount > 100' }] }
```

**Two licences.** Microsoft's emulator licence ([text](https://github.com/Azure/azure-service-bus-emulator-installer/blob/main/EMULATOR_EULA.txt))
and SQL Server's (`aka.ms/useterms`) are each accepted by writing `acceptLicense: true` on the dependency they cover.
vgate never accepts either for you: without it the kind refuses to plan, naming the licence.

**The SQL Server is checked when the environment is read.** `sqlServer` must name a dependency of the same
environment, that dependency must be `kind: mssql`, and no other servicebus dependency may name it (two emulators in
one SQL Server would share a database). The emulator's `sa` password is that dependency's own `saPassword` (or the
mssql default), read from it: there is no second option to keep in step. In a journey the kind's private dependencies
are renamed `<member>-<name>`, which `sqlServer` cannot follow yet, so a journey's servicebus dependency is refused
with a "no dependency named" error rather than started against the wrong host.

Options: `queues` (names, or `{ name, maxDeliveryCount?, lockDuration?, timeToLive? }`, durations ISO 8601 such as
`PT1M`), `topics` (names, or `{ name, timeToLive?, subscriptions }`; a subscription is a name or
`{ name, maxDeliveryCount?, lockDuration?, timeToLive?, rules? }`; a rule is `{ name, sql }` or
`{ name, correlation: { messageId, correlationId, subject, to, replyTo, contentType, sessionId, replyToSessionId,
properties } }`, property values strings only, a limit of the emulator). Names are compared without regard to case, as
Service Bus does (`Orders` and `orders` are one name). The emulator has no management API in this setup: vgate writes
these into its `Config.json` (a file of the kind, mounted read-only), so nothing can be created at run time. Every topic
also gets a subscription `vgate-spy` (in any case: do not declare it), which only the tests read. Sessions, forwarding and
duplicate detection are not offered.

Exports: `connectionString` (the documented `Endpoint=sb://host:port;SharedAccessKeyName=RootManageSharedAccessKey;
SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;` form: the key is the emulator's fixed development key, not
a secret), `url` (`amqp://host:port`, plain AMQP), `host`, `port`, `httpUrl`. Healthy when the emulator's own
`/health` answers on its HTTP port: the image has no shell and no client tool, so there is nothing to run inside it, and
the check is a request the emulator itself answers through the edge, never a bare connection.

Resource cost, measured on an arm64 Mac (Docker Desktop, 5.85 GiB VM) after the Docker test: the emulator about
170-190 MiB and SQL Server about 910-935 MiB resident (SQL Server is capped at 2 GB, its minimum on Linux), so about
1.1 GB together; the images are 220 MB and 1.7 GB on disk. SQL Server (amd64, emulated on arm64) and the emulator are
started in the same `docker compose up`, as an environment starts every dependency, and both were healthy 35-48 s later
(measured through the environment's own health checks: SQL Server's exec check and the emulator's `/health` through the
edge). The emulator logs that it waits 20 s before it looks at SQL Server; in every run SQL Server had answered by then,
so the order did not matter, but a slower machine may need longer than that and the emulator's own retry behaviour was not
exercised. Mind a 7 GB CI runner and use one Service Bus per environment.

Know about the emulator:

- It accepts any SAS key (it checks nothing of the token), so a wrong key is not an error here.
- Its own startup log prints the SQL Server connection string with the `sa` password (`Password=...`; measured). A failed
  start shows the containers' log tail in vgate's error, so vgate replaces, in every environment and every kind, each value
  of a dependency's environment variable whose name contains PASSWORD, SECRET, TOKEN or KEY (values of 4 characters or more)
  with `***` before the tail goes into an error.
- Its quotas (Microsoft's documented figures): 10 concurrent connections to the namespace (Playwright workers each hold
  one, so more than about nine workers on one emulator will be refused or throttled), 50 entities, 50 subscriptions per
  topic, 256 KB per message, and 100 MB per queue or topic; the longest time to live it accepts is one hour (it refuses
  a longer `DefaultMessageTimeToLive` at startup; measured). A `vgate-spy` that is never drained holds every message of
  its topic for one hour, then keeps it in its dead-letter queue; whether that counts against the 100 MB of the topic is
  not documented, so a test that publishes many large messages to one topic in one environment should check it.
- It throttles a client that reads a few hundred messages within a couple of seconds (503, "Please wait 10 seconds").
  The helper waits as long as the emulator asks, once, and then reads; a second refusal is an error. Spies and queue looks
  read only what is new after their first look, so polling does not add to it.
- Sequence numbers (measured): a topic numbers its messages from 1 with one counter, the same number in every
  subscription, without gaps; a queue numbers its own from 1. A scheduled message gets its number when it becomes due.
  An expired message leaves its subscription about once a minute (until then it is still there to be peeked), and goes
  to the subscription's dead-letter queue with the number it had if the subscription is declared with dead-lettering on
  expiry, and is gone otherwise.

Test side `servicebus`, helper `ServiceBus`:

```yaml
environments:
  local:
    dependencies:
      bus: { kind: servicebus, connectionString: '{bus.connectionString}' }
```

```ts
test('[REG-310] paying an order publishes OrderPaid', async ({ api, servicebus }) => {
  const spy = await servicebus.spy('events'); // before acting
  await api.as('customer').post('/orders/o-1/pay');
  const event = await spy.expect((m) => (m.value as { orderId?: string })?.orderId === 'o-1'); // this test's own order
  await spy.expectNone((m) => m.correlationId === 'o-1' && m.subject === 'OrderCancelled');
  await servicebus.expect('audit', (m) => m.properties.tenant === 'shop'); // a queue nothing consumes
  await servicebus.send('orders', { orderId: 'o-2' }); // feed the service (guarded: `<dependency>:send`)
});
```

Everything the tests do to observe is a **peek** (the `$management` link's `com.microsoft:peek-message`): it reads
what an entity holds and never receives, locks, completes or removes a message, so nothing is taken from the service.
The emulator cannot receive one message by name, so removing a matched message is not offered.

- Topic: `spy(topic)` notes where the topic's `vgate-spy` subscription ends and sees exactly what arrives after; the
  service's own subscriptions are untouched. A topic without that subscription (an environment not made by the kind) is
  refused. `vgate-spy` is declared with dead-lettering on expiry and the longest time to live the emulator accepts, and
  the spy reads the subscription and its `$DeadLetterQueue` (a message found there has `deadLettered: true`). Because
  numbers are contiguous, a number that is in neither means a message left `vgate-spy` unseen (another reader received
  it): the spy then throws that it cannot prove absence, and `expectNone` never passes. What remains: a spy that opens
  on an empty subscription and empty dead-letter queue expects its first message to be number 1, and a message that left
  `vgate-spy` before the spy's first look and left no trace is not seen. The spy buffers at most 10,000 messages and
  throws beyond that; a spy opened later starts its scan where the last one ended, so a `vgate-spy` holding more than
  10,000 messages is fine.
- Queue: `expect(queue, match)` and `expectNone(queue, match)` look at the messages the queue holds now (the whole queue,
  past one 100-message page; more than 10,000 messages throws from `expect` as well as `expectNone`). A queue the service
  consumes is seen only while a message is still on it, so `expectNone` there proves that none was waiting, not that
  none ever passed: observe such a flow through a topic and its `vgate-spy`. A **topic** given to the queue API is
  refused ("is a topic, use spy()"): the emulator answers a peek on a topic with "no content", which would pass for ever.
  A topic that has no `vgate-spy` (not made by the kind) cannot be told from a queue this way.
- Nothing passes by default: a queue or topic that does not exist, a refused peek, a page that holds no message past the
  one asked for, a closed link or connection, or more than 10,000 messages in one look makes `expect`, `expectNone` and
  spies throw.
- All Playwright workers share one `vgate-spy` per topic (and one queue), so a match must belong to the test: use a
  correlation or order id the test created, not "any message of this kind".
- Application properties come back as the AMQP library decodes them, as in the Azure JS SDK: strings, booleans,
  doubles and integers as numbers; a positive integer you send goes out as an AMQP uint, a negative one as an int, a
  fraction as a double; a decimal, a uuid and a long too large for a 32-bit number come back as a `Buffer`.
- No SAS key, token or connection string appears in an error. Only the emulator (`UseDevelopmentEmulator=true`) is
  spoken to, and a real namespace is refused by its host too (`*.servicebus.windows.net` and the other clouds'
  `*.servicebus.*`) even when the string says `UseDevelopmentEmulator=true`; the emulator is reached as localhost, an
  address, or a single-label container name.

## Client libraries

| Need                                  | Library                                         | Why                                                                                       |
| ------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| MySQL                                 | `mysql2`                                        | The maintained MySQL client for Node, pure JavaScript, promise API                        |
| MongoDB                               | `mongodb`                                       | The official driver; no native build step                                                 |
| RabbitMQ                              | `amqplib`                                       | The standard AMQP 0-9-1 client, pure JavaScript, no dependencies, ships its types         |
| S3, SQS                               | none (`aws-sign.ts`)                            | Signature V4 in node:crypto instead of the AWS SDK's tens of megabytes in every project   |
| Mailpit, Keycloak                     | none                                            | Plain HTTP APIs through `fetch`                                                           |
| ActiveMQ Artemis, Classic             | `rhea`                                          | A reactive AMQP 1.0 client (Apache-2.0), pure JavaScript                                  |
| Pulsar                                | none                                            | The broker's WebSocket and admin REST APIs, through Node's global `WebSocket` and `fetch` |
| Pub/Sub, Vault, OpenBao               | none                                            | Plain HTTP APIs through `fetch`                                                           |
| Elasticsearch, OpenSearch, ClickHouse | none                                            | Plain HTTP APIs through `fetch`                                                           |
| Valkey (cache and streams)            | `redis`                                         | The same client as for Redis; `valkey://` URLs are read as `redis://`                     |
| Memcached                             | none                                            | The text protocol over `node:net`, binary-safe framing                                    |
| NATS                                  | `@nats-io/transport-node`, `@nats-io/jetstream` | The NATS and JetStream clients (Apache-2.0), pure JavaScript                              |
| LDAP                                  | `ldapts`                                        | A pure-JavaScript LDAP client (MIT) that takes filters as objects, so values are escaped  |
| MariaDB                               | `mysql2`                                        | The MySQL client also speaks to MariaDB                                                   |
| SQL Server                            | `tedious`                                       | A TDS driver in JavaScript (MIT), no native build step                                    |
| Oracle                                | `oracledb`                                      | Used in thin mode only (no Instant Client), so no native binary                           |
| Cassandra, ScyllaDB                   | `cassandra-driver`                              | The Apache driver (Apache-2.0); ScyllaDB speaks CQL                                       |
| FTP, FTPS                             | `basic-ftp`                                     | The maintained FTP client for Node (MIT, pure JavaScript, no dependencies, ships types)   |
| Azure Service Bus                     | `rhea`                                          | AMQP 1.0 (already the Artemis/Classic helper's client); the Azure SDK is not needed       |
| SMS sink, SIM agent                   | none                                            | Plain HTTP through `fetch`; the agent runs `mmcli` through the same executor as `adb`     |

The SigV4 signer is held to AWS's own published example signature in the framework's self-tests.
