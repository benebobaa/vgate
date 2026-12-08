/**
 * The `servicebus` catalog kind and its test-side configuration: licence gating, option validation, the Config.json it
 * generates, the connection strings it exports and the SQL Server it names. No network and no Docker: the real image
 * is in servicebus-docker.test.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { catalogKinds, kindOf } from '../env/catalog/index.ts';
import { parseEnvironment } from '../env/declare.ts';
import { plan } from '../env/generate.ts';
import { MSSQL_DEFAULT_SA_PASSWORD } from '../env/catalog/mssql.ts';
import {
  SERVICEBUS_LICENSE_URL,
  SERVICEBUS_MAX_TTL,
  SERVICEBUS_SPY_SUBSCRIPTION,
  serviceBusConfigJson,
  serviceBusConnectionString,
  serviceBusOptions,
  servicebus,
} from '../env/catalog/servicebus.ts';
import type { Endpoint, KindContext } from '../env/catalog/types.ts';
import { parseCatalogDependency, soleOf } from './catalog-config.ts';

const internal: Endpoint = { host: 'bus', ports: { main: 5672, http: 5300 } };
const external: Endpoint = { host: '127.0.0.1', ports: { main: 45672, http: 45300 } };

function ctx(options: Record<string, unknown> = {}, envDir: string | undefined = '/env'): KindContext {
  return {
    name: 'bus',
    options: { acceptLicense: true, sqlServer: 'bus-sql', ...options },
    internal,
    external,
    envDir,
  };
}

type Json = {
  UserConfig: {
    Namespaces: Array<{
      Name: string;
      Queues: Array<{ Name: string; Properties: Record<string, unknown> }>;
      Topics: Array<{
        Name: string;
        Properties: Record<string, unknown>;
        Subscriptions: Array<{ Name: string; Properties: Record<string, unknown>; Rules?: unknown[] }>;
      }>;
    }>;
    Logging: { Type: string };
  };
};
const config = (options: Record<string, unknown>) =>
  JSON.parse(serviceBusConfigJson(serviceBusOptions(ctx(options)))) as Json;

describe('servicebus kind: registration and image', () => {
  it('is in the catalog with an image pinned by tag and digest, multi-arch, and an HTTP health check', () => {
    assert.ok(catalogKinds().includes('servicebus'));
    assert.equal(kindOf('servicebus'), servicebus);
    assert.match(
      servicebus.defaultImage,
      /^mcr\.microsoft\.com\/azure-messaging\/servicebus-emulator:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/,
    );
    assert.equal(servicebus.platform, undefined, 'the image is published for arm64 and amd64: no emulation');
    // The image has no shell and no client tool, so it cannot be asked from inside; its own /health is asked through the edge.
    assert.deepEqual(servicebus.health, { http: { port: 'http', path: '/health' } });
    assert.ok((servicebus.healthTimeout ?? 60) >= 120);
    assert.deepEqual(servicebus.ports, { main: 5672, http: 5300 });
  });
});

describe('servicebus kind: licence gating', () => {
  it('refuses to start without acceptLicense strictly true, naming the licence and the dependency', () => {
    for (const bad of [
      {},
      { acceptLicense: false },
      { acceptLicense: 'true' },
      { acceptLicense: 'Y' },
      { acceptLicense: 1 },
    ]) {
      const context: KindContext = { ...ctx(), options: { sqlServer: 'bus-sql', ...bad } };
      assert.throws(
        () => servicebus.environment!(context),
        (error: Error) => {
          assert.ok(error.message.includes(SERVICEBUS_LICENSE_URL), error.message);
          assert.ok(error.message.includes('set acceptLicense: true on bus'), error.message);
          return true;
        },
        JSON.stringify(bad),
      );
      assert.throws(() => servicebus.files!(context), /licence/);
      assert.throws(() => servicebus.exports(internal, context), /licence/);
    }
  });

  it('passes the EULA to the emulator only when the user accepted it', () => {
    assert.equal(servicebus.environment!(ctx()).ACCEPT_EULA, 'Y');
  });
});

describe('servicebus kind: SQL Server', () => {
  const sql = (options: Record<string, unknown> = {}) => ({
    kind: 'mssql',
    options: { acceptLicense: true, ...options },
  });
  const bus = (options: Record<string, unknown> = {}) => ({
    kind: 'servicebus',
    options: { acceptLicense: true, sqlServer: 'bus-sql', ...options },
  });
  const withDeps = (dependencies: KindContext['dependencies'], options: Record<string, unknown> = {}): KindContext => ({
    ...ctx(options),
    dependencies,
  });

  it('names the mssql dependency the emulator stores its messages in, and takes its sa password from it', () => {
    const env = servicebus.environment!(ctx());
    assert.equal(env.SQL_SERVER, 'bus-sql');
    assert.equal(env.MSSQL_SA_PASSWORD, MSSQL_DEFAULT_SA_PASSWORD, 'a hook called on its own: the mssql default');
    const fromDeclared = servicebus.environment!(withDeps({ 'bus-sql': sql(), bus: bus() }));
    assert.equal(fromDeclared.MSSQL_SA_PASSWORD, MSSQL_DEFAULT_SA_PASSWORD);
    const changed = servicebus.environment!(withDeps({ 'bus-sql': sql({ saPassword: 'Another#Pass1' }), bus: bus() }));
    assert.equal(changed.MSSQL_SA_PASSWORD, 'Another#Pass1', "the emulator uses the SQL Server's own password");
    // and the option that used to keep the two in step is gone
    assert.throws(
      () => servicebus.environment!(ctx({ sqlSaPassword: 'Another#Pass1' })),
      /unknown servicebus option.*sqlSaPassword/,
    );
  });

  it('refuses a sqlServer that is not declared, is not mssql, or is shared by two emulators', () => {
    assert.throws(
      () => servicebus.validate!({ ...ctx(), dependencies: { bus: bus() } }),
      /bus\.sqlServer: there is no dependency named bus-sql/,
    );
    assert.throws(
      () =>
        servicebus.validate!({ ...ctx(), dependencies: { 'bus-sql': { kind: 'postgres', options: {} }, bus: bus() } }),
      /bus-sql is a postgres dependency; the emulator needs an mssql one/,
    );
    assert.throws(
      () =>
        servicebus.validate!({
          ...ctx(),
          dependencies: { 'bus-sql': sql(), bus: bus(), other: { ...bus(), options: { ...bus().options } } },
        }),
      /other already stores its messages in bus-sql/,
    );
    servicebus.validate!({ ...ctx(), dependencies: { 'bus-sql': sql(), bus: bus() } });
    servicebus.validate!({
      ...ctx(),
      dependencies: {
        'bus-sql': sql(),
        'other-sql': sql(),
        bus: bus(),
        other: { ...bus(), options: { ...bus().options, sqlServer: 'other-sql' } },
      },
    });
    // the same refusal when the environment is planned
    assert.throws(() => servicebus.environment!(withDeps({ bus: bus() })), /no dependency named bus-sql/);
  });

  it('is refused when the environment block is parsed, before anything is planned or started', () => {
    const dirs = { service: '/repo/regression/orders', project: '/repo' };
    const decl = (dependencies: Record<string, unknown>) =>
      parseEnvironment({ app: { image: 'example/app:1', port: 8080 }, dependencies }, dirs);
    assert.throws(
      () => decl({ bus: { kind: 'servicebus', acceptLicense: true, sqlServer: 'db' } }),
      /environment\.dependencies\.bus: bus\.sqlServer: there is no dependency named db/,
    );
    assert.throws(
      () =>
        decl({
          db: { kind: 'postgres' },
          bus: { kind: 'servicebus', acceptLicense: true, sqlServer: 'db' },
        }),
      /db is a postgres dependency/,
    );
    assert.throws(
      () =>
        decl({
          sql: { kind: 'mssql', acceptLicense: true },
          one: { kind: 'servicebus', acceptLicense: true, sqlServer: 'sql' },
          two: { kind: 'servicebus', acceptLicense: true, sqlServer: 'sql' },
        }),
      /already stores its messages in sql/,
    );
    const ok = decl({
      sql: { kind: 'mssql', acceptLicense: true, saPassword: 'Another#Pass1' },
      bus: { kind: 'servicebus', acceptLicense: true, sqlServer: 'sql' },
    })!;
    assert.deepEqual(Object.keys(ok.dependencies), ['sql', 'bus']);
  });

  it('carries the SQL Server password into the planned container, so there is nothing to keep in step', () => {
    const dirs = { service: '/repo/regression/orders', project: '/repo' };
    const decl = parseEnvironment(
      {
        app: { image: 'example/app:1', port: 8080 },
        dependencies: {
          sql: { kind: 'mssql', acceptLicense: true, saPassword: 'Another#Pass1' },
          bus: { kind: 'servicebus', acceptLicense: true, sqlServer: 'sql' },
        },
      },
      dirs,
    )!;
    const planned = plan({
      service: 'orders',
      runId: 'r1',
      decl,
      hostPort: () => 41010,
      subnet: '10.77.3.0/24',
      envDir: '/tmp/env',
    });
    const services = (planned.compose as { services: Record<string, { environment?: Record<string, string> }> })
      .services;
    assert.equal(services.bus.environment?.SQL_SERVER, 'sql');
    assert.equal(services.bus.environment?.MSSQL_SA_PASSWORD, 'Another#Pass1');
    assert.equal(services.sql.environment?.MSSQL_SA_PASSWORD, 'Another#Pass1');
  });

  it('requires sqlServer, as a dependency name other than itself', () => {
    for (const bad of [undefined, '', 'Bus_SQL', 'bus sql', 7, 'bus']) {
      assert.throws(
        () => serviceBusOptions({ ...ctx(), options: { acceptLicense: true, sqlServer: bad } }),
        /sqlServer/,
        String(bad),
      );
    }
  });

  it('refuses a SQL Server whose own saPassword is not one SQL Server accepts, rather than starting the emulator on it', () => {
    for (const bad of ['short', 12345678]) {
      assert.throws(
        () => serviceBusOptions(withDeps({ 'bus-sql': sql({ saPassword: bad }), bus: bus() })),
        /bus-sql has no valid saPassword/,
        String(bad),
      );
    }
  });
});

describe('servicebus kind: options', () => {
  it('refuses an unknown option instead of ignoring it', () => {
    assert.throws(() => servicebus.environment!(ctx({ colour: 'blue' })), /unknown servicebus option.*colour/);
  });

  it('validates queue, topic, subscription and rule names and shapes', () => {
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ queues: 'orders' }, /queues must be a list/],
      [{ queues: ['bad name'] }, /Service Bus name/],
      [{ queues: ['-orders'] }, /Service Bus name/],
      [{ queues: ['orders/in'] }, /Service Bus name/],
      [{ queues: [''] }, /Service Bus name/],
      [{ queues: [7] }, /queue name or/],
      [{ queues: ['a', 'a'] }, /declared twice/],
      [{ queues: ['a'], topics: ['a'] }, /declared twice/],
      [{ queues: ['Orders', 'orders'] }, /declared twice.*ignore case/],
      [{ queues: ['Events'], topics: ['events'] }, /declared twice.*ignore case/],
      [{ topics: [{ name: 't', subscriptions: [SERVICEBUS_SPY_SUBSCRIPTION.toUpperCase()] }] }, /in any case/],
      [{ topics: [{ name: 't', subscriptions: ['Billing', 'billing'] }] }, /declared twice/],
      [{ queues: [{ name: 'a', colour: 1 }] }, /unknown key.*colour/],
      [{ queues: [{ name: 'a', maxDeliveryCount: 0 }] }, /maxDeliveryCount/],
      [{ queues: [{ name: 'a', maxDeliveryCount: 1.5 }] }, /maxDeliveryCount/],
      [{ queues: [{ name: 'a', lockDuration: '1 minute' }] }, /ISO 8601/],
      [{ queues: [{ name: 'a', timeToLive: 'PT' }] }, /ISO 8601/],
      [{ topics: [{ name: 't', subscriptions: 'x' }] }, /subscriptions must be a list/],
      [{ topics: [{ name: 't', subscriptions: ['s', 's'] }] }, /declared twice/],
      [{ topics: [{ name: 't', subscriptions: [SERVICEBUS_SPY_SUBSCRIPTION] }] }, /vgate adds for the tests/],
      [{ topics: [{ name: 't', subscriptions: ['x'.repeat(60)] }] }, /Service Bus name/],
      [
        { topics: [{ name: 't', subscriptions: [{ name: 's', rules: [{ name: 'r' }] }] }] },
        /exactly one of sql and correlation/,
      ],
      [
        {
          topics: [
            {
              name: 't',
              subscriptions: [{ name: 's', rules: [{ name: 'r', sql: 'a=1', correlation: { subject: 'x' } }] }],
            },
          ],
        },
        /exactly one/,
      ],
      [{ topics: [{ name: 't', subscriptions: [{ name: 's', rules: [{ name: 'r', sql: ' ' }] }] }] }, /sql must be/],
      [
        { topics: [{ name: 't', subscriptions: [{ name: 's', rules: [{ name: 'r', correlation: {} }] }] }] },
        /correlation must name/,
      ],
      [
        {
          topics: [{ name: 't', subscriptions: [{ name: 's', rules: [{ name: 'r', correlation: { colour: 'x' } }] }] }],
        },
        /unknown key.*colour/,
      ],
      [
        {
          topics: [
            {
              name: 't',
              subscriptions: [{ name: 's', rules: [{ name: 'r', correlation: { properties: { n: 2024 } } }] }],
            },
          ],
        },
        /string values/,
      ],
      [
        {
          topics: [
            {
              name: 't',
              subscriptions: [
                {
                  name: 's',
                  rules: [
                    { name: 'r', sql: '1=1' },
                    { name: 'r', sql: '1=1' },
                  ],
                },
              ],
            },
          ],
        },
        /rule r is declared twice/,
      ],
      [
        {
          topics: [
            {
              name: 't',
              subscriptions: [
                {
                  name: 's',
                  rules: [
                    { name: 'R', sql: '1=1' },
                    { name: 'r', sql: '1=1' },
                  ],
                },
              ],
            },
          ],
        },
        /rule r is declared twice/,
      ],
    ];
    for (const [options, message] of bad)
      assert.throws(() => serviceBusOptions(ctx(options)), message, JSON.stringify(options));
  });

  it('accepts names with dots, dashes and underscores, as the other tools write them', () => {
    const opts = serviceBusOptions(ctx({ queues: ['orders.in', 'dead_letters-1'], topics: ['events.v1'] }));
    assert.deepEqual(
      opts.queues.map((q) => q.name),
      ['orders.in', 'dead_letters-1'],
    );
  });
});

describe('servicebus kind: Config.json', () => {
  it('writes one namespace holding every declared queue, and the logging the emulator needs', () => {
    const json = config({
      queues: ['orders', { name: 'slow', maxDeliveryCount: 3, lockDuration: 'PT5S', timeToLive: 'PT10M' }],
    });
    assert.equal(json.UserConfig.Namespaces.length, 1);
    assert.equal(json.UserConfig.Namespaces[0].Name, 'sbemulatorns');
    assert.deepEqual(json.UserConfig.Logging, { Type: 'File' });
    const [orders, slow] = json.UserConfig.Namespaces[0].Queues;
    assert.equal(orders.Name, 'orders');
    assert.equal(orders.Properties.MaxDeliveryCount, 10);
    assert.equal(orders.Properties.RequiresSession, false);
    assert.equal(orders.Properties.ForwardTo, '');
    assert.equal(slow.Properties.MaxDeliveryCount, 3);
    assert.equal(slow.Properties.LockDuration, 'PT5S');
    assert.equal(slow.Properties.DefaultMessageTimeToLive, 'PT10M');
  });

  it("adds the tests' own vgate-spy subscription to every topic, after the declared ones", () => {
    const json = config({
      topics: ['plain', { name: 'events', subscriptions: ['billing', { name: 'audit', maxDeliveryCount: 2 }] }],
    });
    const [plain, events] = json.UserConfig.Namespaces[0].Topics;
    assert.deepEqual(
      plain.Subscriptions.map((s) => s.Name),
      ['vgate-spy'],
    );
    assert.deepEqual(
      events.Subscriptions.map((s) => s.Name),
      ['billing', 'audit', 'vgate-spy'],
    );
    assert.equal(events.Subscriptions[1].Properties.MaxDeliveryCount, 2);
    assert.equal(
      events.Subscriptions.at(-1)!.Rules,
      undefined,
      "no rule: the emulator's default delivers every message",
    );
  });

  it('declares vgate-spy with dead-lettering on expiry and the longest time to live the emulator accepts, and no other entity with it', () => {
    const json = config({
      queues: ['orders'],
      topics: [{ name: 'events', timeToLive: 'PT10M', subscriptions: ['billing'] }],
    });
    const [events] = json.UserConfig.Namespaces[0].Topics;
    const spy = events.Subscriptions.at(-1)!;
    assert.equal(spy.Name, 'vgate-spy');
    assert.equal(spy.Properties.DeadLetteringOnMessageExpiration, true);
    assert.equal(spy.Properties.DefaultMessageTimeToLive, SERVICEBUS_MAX_TTL);
    assert.equal(
      SERVICEBUS_MAX_TTL,
      'PT1H',
      'measured: the emulator refuses a longer DefaultMessageTimeToLive at startup',
    );
    assert.equal(
      events.Subscriptions[0].Properties.DeadLetteringOnMessageExpiration,
      false,
      "the service's own stay as declared",
    );
    assert.equal(json.UserConfig.Namespaces[0].Queues[0].Properties.DeadLetteringOnMessageExpiration, false);
  });

  it('writes sql and correlation rules the way the emulator reads them', () => {
    const json = config({
      topics: [
        {
          name: 'events',
          subscriptions: [
            {
              name: 'big',
              rules: [
                { name: 'amount', sql: "amount > 100 AND region = 'eu'" },
                {
                  name: 'tagged',
                  correlation: {
                    subject: 'paid',
                    correlationId: 'c-1',
                    contentType: 'application/json',
                    properties: { tenant: 'shop' },
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    assert.deepEqual(json.UserConfig.Namespaces[0].Topics[0].Subscriptions[0].Rules, [
      {
        Name: 'amount',
        Properties: { FilterType: 'Sql', SqlFilter: { SqlExpression: "amount > 100 AND region = 'eu'" } },
      },
      {
        Name: 'tagged',
        Properties: {
          FilterType: 'Correlation',
          CorrelationFilter: {
            Label: 'paid',
            CorrelationId: 'c-1',
            ContentType: 'application/json',
            Properties: { tenant: 'shop' },
          },
        },
      },
    ]);
  });

  it('is plain JSON, and is a file of the kind mounted read-only where the emulator reads it', () => {
    const context = ctx({ queues: ['a-b'], topics: ['t.1'] });
    assert.deepEqual(Object.keys(servicebus.files!(context)), ['Config.json']);
    JSON.parse(servicebus.files!(context)['Config.json']);
    assert.deepEqual(servicebus.mounts!(context), {
      '/env/bus/Config.json': '/ServiceBus_Emulator/ConfigFiles/Config.json',
    });
    assert.throws(() => servicebus.mounts!({ ...ctx(), envDir: undefined }), /envDir/);
  });

  it('writes an empty namespace when nothing is declared, rather than refusing', () => {
    const json = config({});
    assert.deepEqual(json.UserConfig.Namespaces[0].Queues, []);
    assert.deepEqual(json.UserConfig.Namespaces[0].Topics, []);
  });
});

describe('servicebus kind: exports', () => {
  it('exports the documented UseDevelopmentEmulator connection string, an amqp url and the ports, from each side', () => {
    const inside = servicebus.exports(internal, ctx());
    assert.equal(
      inside.connectionString,
      'Endpoint=sb://bus:5672;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;',
    );
    assert.equal(inside.url, 'amqp://bus:5672');
    assert.deepEqual([inside.host, inside.port, inside.httpUrl], ['bus', '5672', 'http://bus:5300']);
    const outside = servicebus.exports(external, ctx());
    assert.equal(outside.connectionString, serviceBusConnectionString('127.0.0.1', 45672));
    assert.equal(outside.url, 'amqp://127.0.0.1:45672');
    assert.equal(outside.httpUrl, 'http://127.0.0.1:45300');
  });

  it('exports no SQL Server password', () => {
    const exported = JSON.stringify(
      servicebus.exports(internal, {
        ...ctx(),
        dependencies: {
          'bus-sql': { kind: 'mssql', options: { saPassword: 'Another#Pass1' } },
          bus: ctx().options as never,
        },
      }),
    );
    assert.ok(!exported.includes('Another#Pass1'));
  });
});

describe('servicebus: test-side configuration', () => {
  const at = 'environments.local.dependencies.bus';
  const literal = serviceBusConnectionString('127.0.0.1', 45672);

  it('takes the connection string as written or as the placeholder the run fills in', () => {
    assert.deepEqual(parseCatalogDependency('servicebus', { connectionString: '{bus.connectionString}' }, at), {
      kind: 'servicebus',
      connectionString: '{bus.connectionString}',
      spySubscription: undefined,
    });
    const parsed = parseCatalogDependency('servicebus', { connectionString: literal, spySubscription: 'spy' }, at);
    assert.deepEqual(parsed, { kind: 'servicebus', connectionString: literal, spySubscription: 'spy' });
    assert.equal(soleOf({ bus: parsed }, ['servicebus'], 'servicebus', 'local').kind, 'servicebus');
  });

  it('refuses a missing or unusable connection string without quoting it (it holds the key)', () => {
    assert.throws(() => parseCatalogDependency('servicebus', {}, at), /connectionString is required/);
    for (const bad of [
      'Endpoint=sb://x.servicebus.windows.net/;SharedAccessKeyName=n;SharedAccessKey=SECRETKEY123;',
      'Endpoint=sb://h;SharedAccessKeyName=n;UseDevelopmentEmulator=true;',
      'SECRETKEY123 not pairs',
    ]) {
      assert.throws(
        () => parseCatalogDependency('servicebus', { connectionString: bad }, at),
        (error: Error) => {
          assert.match(error.message, /connectionString/);
          assert.ok(!error.message.includes('SECRETKEY123'), error.message);
          return true;
        },
        bad,
      );
    }
    assert.throws(
      () => parseCatalogDependency('servicebus', { connectionString: literal, extra: 1 }, at),
      /unknown field/,
    );
  });
});
