/**
 * The M7 brokers and search kinds (activemq-artemis, activemq-classic, pulsar, pubsub, elasticsearch, opensearch):
 * their options, refusals, exports and setup, and the test-side config. No network and no Docker: the real images are
 * exercised by the *-docker.test.ts files.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { catalogKinds, kindOf } from '../env/catalog/index.ts';
import { parsePulsarTopic } from '../env/catalog/pulsar.ts';
import type { DependencyKind, Endpoint, KindContext } from '../env/catalog/types.ts';
import { parseCatalogDependency, soleOf } from './catalog-config.ts';
import { parseDependencies } from './config.ts';

const KINDS = ['activemq-artemis', 'activemq-classic', 'pulsar', 'pubsub', 'elasticsearch', 'opensearch'] as const;

function kind(name: (typeof KINDS)[number]): DependencyKind {
  const found = kindOf(name);
  assert.ok(found, `${name} is registered (have ${catalogKinds().join(', ')})`);
  return found;
}

function context(name: (typeof KINDS)[number], options: Record<string, unknown> = {}): KindContext {
  const ports = kind(name).ports;
  const internal: Endpoint = { host: 'dep', ports };
  const external: Endpoint = {
    host: '127.0.0.1',
    ports: Object.fromEntries(Object.entries(ports).map(([key, port]) => [key, port + 50000])),
  };
  return { name: 'dep', options, internal, external };
}

describe('M7 messaging and search kinds: registration', () => {
  it('registers each kind with an image pinned to a version, an exec health check and a start timeout', () => {
    for (const name of KINDS) {
      const k = kind(name);
      assert.match(k.defaultImage, /:[^:/]+$/, `${name} pins a tag`);
      assert.doesNotMatch(k.defaultImage, /:latest$/, `${name} is not latest`);
      assert.ok('exec' in k.health, `${name} checks health inside the container, not over tcp`);
      assert.ok((k.healthTimeout ?? 60) >= 90, `${name} allows for a cold runner`);
    }
  });

  it('every option a kind takes is checked: an unknown one is refused, not ignored', () => {
    for (const name of KINDS) {
      const ctx = context(name, { colour: 'blue' });
      const k = kind(name);
      assert.throws(() => k.environment?.(ctx) ?? k.exports(ctx.internal, ctx), /unknown .*option.*colour/i, name);
    }
  });
});

describe('activemq-artemis', () => {
  const artemis = kind('activemq-artemis');

  it('creates the broker with the app user, small heap and the declared addresses and queues', () => {
    const ctx = context('activemq-artemis', {
      addresses: ['audit', { name: 'prices', routing: 'multicast' }, { name: 'jobs', routing: 'anycast' }],
      queues: ['orders.in', { name: 'fanout', routing: 'multicast' }],
    });
    const env = artemis.environment!(ctx);
    assert.equal(env.ARTEMIS_USER, 'app');
    assert.equal(env.ANONYMOUS_LOGIN, 'false');
    assert.match(env.EXTRA_ARGS, /--java-memory 512M/);
    assert.match(env.EXTRA_ARGS, /--addresses audit:multicast,prices:multicast,jobs:anycast/);
    assert.match(env.EXTRA_ARGS, /--queues orders\.in:anycast,fanout:multicast/);
  });

  it('refuses a heap below what the broker starts with, shell metacharacters in credentials, and bad names', () => {
    assert.throws(() => artemis.environment!(context('activemq-artemis', { heap: '256M' })), /smaller than 512M/);
    assert.throws(() => artemis.environment!(context('activemq-artemis', { heap: 'lots' })), /JVM size/);
    assert.throws(() => artemis.environment!(context('activemq-artemis', { password: 'a b' })), /password must not/);
    assert.throws(() => artemis.environment!(context('activemq-artemis', { password: 'a;rm' })), /password must not/);
    assert.throws(() => artemis.environment!(context('activemq-artemis', { user: '' })), /non-empty/);
    assert.throws(() => artemis.environment!(context('activemq-artemis', { queues: ['bad name'] })), /invalid name/);
    assert.throws(() => artemis.environment!(context('activemq-artemis', { queues: ['a', 'a'] })), /duplicate/);
    assert.throws(
      () => artemis.environment!(context('activemq-artemis', { queues: [{ name: 'a', routing: 'both' }] })),
      /routing must be/,
    );
    assert.throws(
      () => artemis.environment!(context('activemq-artemis', { queues: [{ name: 'a', ttl: 1 }] })),
      /unknown field/,
    );
  });

  it('exports one URL per protocol, credentials encoded, from either side', () => {
    const ctx = context('activemq-artemis', { password: 'p@ss:w/rd' });
    const inside = artemis.exports(ctx.internal, ctx);
    assert.equal(inside.url, 'amqp://app:p%40ss%3Aw%2Frd@dep:5672');
    assert.equal(inside.amqpUrl, inside.url);
    assert.equal(inside.coreUrl, 'tcp://dep:61616');
    assert.equal(inside.stompUrl, 'stomp://dep:61613');
    assert.equal(inside.password, 'p@ss:w/rd', 'the raw value is exported for clients that take it separately');
    const outside = artemis.exports(ctx.external, ctx);
    assert.equal(outside.url, 'amqp://app:p%40ss%3Aw%2Frd@127.0.0.1:55672');
    assert.equal(outside.port, '55672');
    assert.equal(outside.consoleUrl, 'http://127.0.0.1:58161');
    assert.equal(
      outside.managementUrl,
      'http://app:p%40ss%3Aw%2Frd@127.0.0.1:58161',
      'the console URL with the broker credentials: the test helper asks Jolokia whether a queue exists',
    );
  });
});

describe('activemq-classic', () => {
  const classic = kind('activemq-classic');

  it('sets the credentials and caps the heap in both variables the image reads', () => {
    const env = classic.environment!(context('activemq-classic', { heap: '-Xms64m -Xmx256m' }));
    assert.equal(env.ACTIVEMQ_CONNECTION_USER, 'app');
    assert.equal(env.ACTIVEMQ_OPTS_MEMORY, '-Xms64m -Xmx256m');
    assert.match(env.ACTIVEMQ_OPTS, /^-Xms64m -Xmx256m /, 'the image default of -Xmx1G is replaced');
    assert.equal(env.ACTIVEMQ_WEB_USER, 'admin');
  });

  it('refuses what the image would mangle or ignore', () => {
    assert.throws(() => classic.environment!(context('activemq-classic', { password: 'a/b' })), /password must not/);
    assert.throws(() => classic.environment!(context('activemq-classic', { password: 'a&b' })), /password must not/);
    assert.throws(() => classic.environment!(context('activemq-classic', { heap: '-Xmx1g -Dx=1' })), /only -Xms/);
    assert.throws(() => classic.environment!(context('activemq-classic', { queues: ['a b'] })), /destination names/);
    assert.throws(() => classic.environment!(context('activemq-classic', { topics: ['t', 't'] })), /twice/);
  });

  it('creates each queue and topic through the broker bean once healthy, and checks the broker bean for health', () => {
    const setup = classic.setup!(context('activemq-classic', { queues: ['orders.in'], topics: ['audit'] }));
    assert.equal(setup.length, 2);
    assert.match(setup[0][2], /addQueue\/orders\.in/);
    assert.match(setup[1][2], /addTopic\/audit/);
    assert.match((classic.health as { exec: string[] }).exec[2], /BrokerVersion/);
  });

  it('exports each protocol, AMQP 1.0 first', () => {
    const ctx = context('activemq-classic');
    const out = classic.exports(ctx.internal, ctx);
    assert.equal(out.url, 'amqp://app:vgate-dev-activemq@dep:5672');
    assert.equal(out.openwireUrl, 'tcp://dep:61616');
    assert.equal(out.stompUrl, 'stomp://dep:61613');
    assert.equal(out.managementUrl, 'http://admin:vgate-dev-activemq@dep:8161', 'the console is the web user admin');
  });
});

describe('pulsar', () => {
  const pulsar = kind('pulsar');

  it('names a topic by its short name or its full URI, and refuses anything else', () => {
    assert.equal(parsePulsarTopic('orders.events').full, 'persistent://public/default/orders.events');
    assert.deepEqual(parsePulsarTopic('non-persistent://shop/retail/ticks'), {
      domain: 'non-persistent',
      tenant: 'shop',
      namespace: 'retail',
      name: 'ticks',
      full: 'non-persistent://shop/retail/ticks',
    });
    for (const bad of ['', 'a b', 'persistent://shop/audit', 'persistent://shop/a/b/c', '../x', 'http://a/b/c'])
      assert.throws(() => parsePulsarTopic(bad), /invalid Pulsar topic/, bad);
  });

  it('creates the tenant, then the namespace, then each topic, and only what is not the default', () => {
    const setup = pulsar.setup!(
      context('pulsar', { topics: ['orders.events', 'persistent://shop/retail/audit', 'persistent://shop/retail/x'] }),
    );
    const urls = setup.map((command) => command[4]);
    assert.deepEqual(urls, [
      'http://127.0.0.1:8080/admin/v2/tenants/shop',
      'http://127.0.0.1:8080/admin/v2/namespaces/shop/retail',
      'http://127.0.0.1:8080/admin/v2/persistent/public/default/orders.events',
      'http://127.0.0.1:8080/admin/v2/persistent/shop/retail/audit',
      'http://127.0.0.1:8080/admin/v2/persistent/shop/retail/x',
    ]);
    assert.match(setup[0][5], /"allowedClusters":\["standalone"\]/);
    assert.deepEqual(pulsar.setup!(context('pulsar')), []);
  });

  it('is healthy only once the admin API answers ok AND the default namespace exists', () => {
    const exec = (pulsar.health as { exec: string[] }).exec;
    assert.deepEqual(exec.slice(0, 2), ['sh', '-c']);
    assert.match(
      exec[2],
      /admin\/v2\/brokers\/health \| grep -qx ok && curl -sf -o \/dev\/null .*\/admin\/v2\/namespaces\/public\/default$/,
    );
  });

  it('refuses a duplicate topic and JVM flags other than memory', () => {
    assert.throws(
      () => pulsar.setup!(context('pulsar', { topics: ['a', 'persistent://public/default/a'] })),
      /duplicate topic/,
    );
    assert.throws(() => pulsar.environment!(context('pulsar', { mem: '-Xmx1g -javaagent:x.jar' })), /may contain only/);
    assert.deepEqual(Object.keys(pulsar.environment!(context('pulsar'))), ['PULSAR_MEM']);
    assert.deepEqual(pulsar.command!(context('pulsar')), [
      'bin/pulsar',
      'standalone',
      '--no-functions-worker',
      '--no-stream-storage',
    ]);
  });

  it('exports the service URL for the app and the admin and WebSocket URLs for the tests', () => {
    const ctx = context('pulsar');
    const outside = pulsar.exports(ctx.external, ctx);
    assert.equal(outside.url, 'pulsar://127.0.0.1:56650');
    assert.equal(outside.httpUrl, 'http://127.0.0.1:58080');
    assert.equal(outside.wsUrl, 'ws://127.0.0.1:58080');
    assert.equal(pulsar.exports(ctx.internal, ctx).serviceUrl, 'pulsar://dep:6650');
  });
});

describe('pubsub', () => {
  const pubsub = kind('pubsub');

  it('starts the emulator for the project and exports what PUBSUB_EMULATOR_HOST takes', () => {
    const ctx = context('pubsub', { project: 'shop-test' });
    assert.deepEqual(pubsub.command!(ctx).slice(-2), ['--host-port=0.0.0.0:8085', '--project=shop-test']);
    assert.equal(pubsub.exports(ctx.internal, ctx).emulatorHost, 'dep:8085');
    const outside = pubsub.exports(ctx.external, ctx);
    assert.equal(outside.emulatorHost, '127.0.0.1:58085');
    assert.equal(outside.url, 'http://127.0.0.1:58085');
    assert.equal(outside.project, 'shop-test');
    assert.equal(pubsub.exports(ctx.internal, context('pubsub')).project, 'vgate-test');
  });

  it('creates the topics, and the topic of every subscription, before the subscriptions', () => {
    const setup = pubsub.setup!(
      context('pubsub', {
        topics: ['orders'],
        subscriptions: [
          { name: 'billing', topic: 'orders' },
          { name: 'mailer', topic: 'customers' },
        ],
      }),
    );
    assert.deepEqual(
      setup.map((command) => command[4]),
      [
        'http://127.0.0.1:8085/v1/projects/vgate-test/topics/orders',
        'http://127.0.0.1:8085/v1/projects/vgate-test/topics/customers',
        'http://127.0.0.1:8085/v1/projects/vgate-test/subscriptions/billing',
        'http://127.0.0.1:8085/v1/projects/vgate-test/subscriptions/mailer',
      ],
    );
    assert.deepEqual(JSON.parse(setup[2][5]), { topic: 'projects/vgate-test/topics/orders' });
  });

  it('refuses a bad project id, a duplicate, an unknown subscription field and a heap with other flags', () => {
    assert.throws(() => pubsub.command!(context('pubsub', { project: 'Shop' })), /valid project id/);
    assert.throws(() => pubsub.setup!(context('pubsub', { topics: ['a', 'a'] })), /twice/);
    assert.throws(
      () => pubsub.setup!(context('pubsub', { subscriptions: [{ name: 's', topic: 't', ackDeadline: 10 }] })),
      /unknown field/,
    );
    assert.throws(() => pubsub.setup!(context('pubsub', { subscriptions: [{ name: 's' }] })), /invalid topic name/);
    assert.throws(() => pubsub.environment!(context('pubsub', { heap: '-Xmx1g -verbose' })), /may contain only/);
  });
});

describe('elasticsearch and opensearch', () => {
  for (const name of ['elasticsearch', 'opensearch'] as const) {
    const search = kind(name);

    it(`${name}: single node, security off, small heap`, () => {
      const env = search.environment!(context(name));
      assert.equal(env['discovery.type'], 'single-node');
      assert.match(env.ES_JAVA_OPTS ?? env.OPENSEARCH_JAVA_OPTS, /-Xms256m -Xmx512m/);
      assert.equal(
        name === 'elasticsearch' ? env['xpack.security.enabled'] : env.DISABLE_SECURITY_PLUGIN,
        name === 'elasticsearch' ? 'false' : 'true',
      );
    });

    it(`${name}: a nearly full CI disk does not make the indices read-only (the disk watermarks are off)`, () => {
      assert.equal(search.environment!(context(name))['cluster.routing.allocation.disk.threshold_enabled'], 'false');
    });

    it(`${name}: each index is created with its mappings once healthy, and one that exists is not an error`, () => {
      const setup = search.setup!(
        context(name, {
          indices: ['orders', { name: 'products', mappings: { properties: { sku: { type: 'keyword' } } } }],
        }),
      );
      assert.equal(setup.length, 2);
      assert.equal(setup[0][4], 'http://127.0.0.1:9200/orders');
      assert.deepEqual(JSON.parse(setup[1][5]), { mappings: { properties: { sku: { type: 'keyword' } } } });
      assert.match(setup[0][2], /resource_already_exists_exception/);
      assert.deepEqual(search.setup!(context(name)), []);
    });

    it(`${name}: refuses a bad index name, a duplicate, an unknown field and a heap with other flags`, () => {
      const refuse = (options: Record<string, unknown>, message: RegExp) =>
        assert.throws(() => search.setup!(context(name, options)), message);
      refuse({ indices: ['Orders'] }, /invalid index name/);
      refuse({ indices: ['_all'] }, /invalid index name/);
      refuse({ indices: ['a', 'a'] }, /duplicate index/);
      refuse({ indices: [{ name: 'a', alias: 'b' }] }, /unknown field/);
      refuse({ indices: [{ name: 'a', mappings: 'x' }] }, /mappings must be an object/);
      refuse({ indices: 'orders' }, /must be a list/);
      assert.throws(() => search.environment!(context(name, { heap: '-Xmx1g -XX:+Foo' })), /may contain only/);
    });

    it(`${name}: exports the URL from either side`, () => {
      const ctx = context(name);
      assert.equal(search.exports(ctx.internal, ctx).url, 'http://dep:9200');
      assert.equal(search.exports(ctx.external, ctx).url, 'http://127.0.0.1:59200');
    });
  }

  it('names the licences in the right places: nothing to accept, so no acceptLicense option exists', () => {
    for (const name of ['elasticsearch', 'opensearch'] as const) {
      const ctx = context(name, { acceptLicense: true });
      assert.throws(() => kind(name).environment!(ctx), /unknown .*option.*acceptLicense/i);
    }
  });
});

describe('test-side config of the M7 kinds', () => {
  it('parses each kind and checks the URL schemes', () => {
    assert.deepEqual(parseCatalogDependency('activemq-artemis', { url: 'amqp://u:p@127.0.0.1:5672/' }, 'j'), {
      kind: 'activemq-artemis',
      url: 'amqp://u:p@127.0.0.1:5672',
    });
    assert.equal(parseCatalogDependency('activemq-classic', { url: 'amqps://b:5671' }, 'j')?.kind, 'activemq-classic');
    assert.deepEqual(
      parseCatalogDependency('activemq-classic', { url: 'amqp://b:5672', managementUrl: 'http://a:p@b:8161' }, 'j'),
      { kind: 'activemq-classic', url: 'amqp://b:5672', managementUrl: 'http://a:p@b:8161' },
    );
    assert.throws(
      () => parseCatalogDependency('activemq-artemis', { url: 'amqp://b', managementUrl: 'amqp://b' }, 'j'),
      /http or https URL/,
    );
    assert.throws(() => parseCatalogDependency('activemq-classic', { url: 'http://b' }, 'j'), /amqp or amqps URL/);
    assert.deepEqual(parseCatalogDependency('pulsar', { httpUrl: 'http://x:8080', wsUrl: 'ws://x:8080' }, 'p'), {
      kind: 'pulsar',
      httpUrl: 'http://x:8080',
      wsUrl: 'ws://x:8080',
      token: undefined,
    });
    assert.throws(() => parseCatalogDependency('pulsar', { httpUrl: 'pulsar://x:6650' }, 'p'), /http or https URL/);
    assert.throws(() => parseCatalogDependency('pulsar', { httpUrl: 'http://x', wsUrl: 'http://x' }, 'p'), /ws or wss/);
    assert.deepEqual(parseCatalogDependency('pubsub', { endpoint: 'http://x:8085', project: 'shop-test' }, 'g'), {
      kind: 'pubsub',
      endpoint: 'http://x:8085',
      project: 'shop-test',
      token: undefined,
    });
    assert.throws(() => parseCatalogDependency('pubsub', { endpoint: 'http://x' }, 'g'), /g\.project is required/);
    const es = parseCatalogDependency('elasticsearch', { url: 'http://x:9200', user: 'u', password: 'p' }, 's');
    assert.deepEqual(es, {
      kind: 'elasticsearch',
      url: 'http://x:9200',
      user: 'u',
      password: 'p',
      apiKey: undefined,
    });
    assert.equal(parseCatalogDependency('opensearch', { url: 'https://x' }, 's')?.kind, 'opensearch');
  });

  it('refuses a field nothing reads, rather than ignoring it', () => {
    assert.throws(() => parseCatalogDependency('pulsar', { httpUrl: 'http://x', port: 1 }, 'p'), /unknown field.*port/);
    assert.throws(() => parseCatalogDependency('pubsub', { endpoint: 'http://x', project: 'p', url: 'u' }, 'g'), /url/);
    assert.throws(() => parseCatalogDependency('elasticsearch', { url: 'http://x', pass: 'p' }, 's'), /pass/);
    assert.throws(() => parseCatalogDependency('activemq-artemis', { url: 'amqp://x', queue: 'q' }, 'j'), /queue/);
  });

  it('keeps a placeholder as written until the run fills it in, and goes through parseDependencies', () => {
    const parsed = parseDependencies(
      {
        jms: { kind: 'activemq-artemis', url: '{jms.url}' },
        events: { kind: 'pulsar', httpUrl: '{events.httpUrl}', wsUrl: '{events.wsUrl}' },
        gcp: { kind: 'pubsub', endpoint: '{gcp.url}', project: '{gcp.project}' },
        search: { kind: 'opensearch', url: '{search.url}' },
      },
      '/svc',
      true,
    );
    assert.equal((parsed.jms as { url: string }).url, '{jms.url}');
    assert.equal((parsed.events as { wsUrl: string }).wsUrl, '{events.wsUrl}');
    assert.equal(parsed.search.kind, 'opensearch');
  });

  it('a fixture names a missing or ambiguous dependency of either kind', () => {
    const deps = {
      a: { kind: 'elasticsearch', url: 'http://x' },
      b: { kind: 'opensearch', url: 'http://y' },
    };
    assert.throws(
      () => soleOf(deps, ['elasticsearch', 'opensearch'], 'search', 'local'),
      /exactly one elasticsearch or opensearch .*found 2: a, b/,
    );
    assert.equal(soleOf({ a: deps.a }, ['elasticsearch', 'opensearch'], 'search', 'local').url, 'http://x');
  });
});
