# Dependency catalog

The kinds a sealed environment can start besides the core ones (`postgres`, `redis`, `kafka`, `wiremock`,
`toxiproxy`), each with a pinned image, a health check, the values it exports and a helper for the tests. A
dependency is declared under `environment.dependencies` in service.yaml; its exports fill placeholders such as
`{mail.apiUrl}`, in the app's `env` (the address inside the environment) and in the `environments` block the tests
read (the address on the host).

| Kind          | Image                                         | For                                  | Test helper                    |
| ------------- | --------------------------------------------- | ------------------------------------ | ------------------------------ |
| `mysql`       | `mysql:8.4.13`                                | a MySQL database                     | `mysql` (framework/deps/mysql) |
| `mongodb`     | `mongo:8.0.38`                                | a MongoDB database                   | `mongo` (framework/deps/mongo) |
| `rabbitmq`    | `rabbitmq:4.4.1-management-alpine`            | a message broker (AMQP 0-9-1)        | `broker` (framework/deps/amqp) |
| `s3`          | `chrislusf/seaweedfs:4.54`                    | an S3-compatible object store        | `objects` (framework/deps/s3)  |
| `mailpit`     | `axllent/mailpit:v1.34.0`                     | an SMTP server that keeps every mail | `inbox` (framework/deps/email) |
| `localstack`  | `localstack/localstack:2026.10.8`             | AWS APIs: S3, SQS, SNS               | `objects`, `queues` (deps/sqs) |
| `keycloak`    | `quay.io/keycloak/keycloak:26.4.7`            | an OpenID Connect identity provider  | the `password` auth kind       |
| `iso8583-sim` | `node:24.23.0-alpine3.24`                     | an ISO 8583 host (vgate's simulator) | `iso8583.<name>` (docs/legacy) |
| `ibmmq`       | `icr.io/ibm-messaging/mq:9.4.5.1-r1`          | IBM MQ (developer edition)           | `mq` (docs/legacy)             |
| `sftp`        | `linuxserver/openssh-server:10.3_p1-r2-ls245` | SFTP drop folders                    | `files` (docs/legacy)          |
| `servicebus`  | `azure-messaging/servicebus-emulator:2.0.1`   | Azure Service Bus (the emulator)     | `servicebus` (deps/servicebus) |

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

| Need              | Library              | Why                                                                                     |
| ----------------- | -------------------- | --------------------------------------------------------------------------------------- |
| MySQL             | `mysql2`             | The maintained MySQL client for Node, pure JavaScript, promise API                      |
| MongoDB           | `mongodb`            | The official driver; no native build step                                               |
| RabbitMQ          | `amqplib`            | The standard AMQP 0-9-1 client, pure JavaScript, no dependencies, ships its types       |
| S3, SQS           | none (`aws-sign.ts`) | Signature V4 in node:crypto instead of the AWS SDK's tens of megabytes in every project |
| Mailpit, Keycloak | none                 | Plain HTTP APIs through `fetch`                                                         |
| Azure Service Bus | `rhea`               | AMQP 1.0 (already the Artemis/Classic helper's client); the Azure SDK is not needed     |

The SigV4 signer is held to AWS's own published example signature in the framework's self-tests.
