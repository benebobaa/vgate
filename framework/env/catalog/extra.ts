/**
 * More dependency kinds: one file per kind next to this one, each exporting a `DependencyKind`, listed here. index.ts
 * registers them after the core kinds. docs/catalog.md describes each: options, exports, the test helper.
 */
import { activemqArtemis } from './activemq-artemis.ts';
import { activemqClassic } from './activemq-classic.ts';
import { elasticsearch } from './elasticsearch.ts';
import { grpcSim } from './grpc-sim.ts';
import { ftp } from './ftp.ts';
import { ibmmq } from './ibmmq.ts';
import { iso8583Sim } from './iso8583-sim.ts';
import { keycloak } from './keycloak.ts';
import { localstack } from './localstack.ts';
import { mailpit } from './mailpit.ts';
import { mongodb } from './mongodb.ts';
import { mysql } from './mysql.ts';
import { opensearch } from './opensearch.ts';
import { pubsub } from './pubsub.ts';
import { pulsar } from './pulsar.ts';
import { rabbitmq } from './rabbitmq.ts';
import { s3 } from './s3.ts';
import { sftp } from './sftp.ts';
import type { DependencyKind } from './types.ts';
// M7 catalog breadth (docs/catalog.md).
import { ldap } from './ldap.ts';
import { memcached } from './memcached.ts';
import { nats } from './nats.ts';
import { openbao } from './openbao.ts';
import { valkey } from './valkey.ts';
import { vault } from './vault.ts';
import { cassandra } from './cassandra.ts';
import { clickhouse } from './clickhouse.ts';
import { mariadb } from './mariadb.ts';
import { mssql } from './mssql.ts';
import { oracle } from './oracle.ts';
import { scylladb } from './scylladb.ts';
import { servicebus } from './servicebus.ts';
// M8 physical world (docs/otp.md).
import { smsSink } from './sms-sink.ts';

export const CATALOG_EXTRA: DependencyKind[] = [
  mysql,
  mongodb,
  rabbitmq,
  s3,
  mailpit,
  localstack,
  keycloak,
  // Legacy systems and third parties (docs/legacy.md).
  iso8583Sim,
  grpcSim,
  ibmmq,
  sftp,
  // M7 catalog breadth (docs/catalog.md).
  activemqArtemis,
  activemqClassic,
  pulsar,
  pubsub,
  servicebus,
  elasticsearch,
  opensearch,
  valkey,
  memcached,
  nats,
  ldap,
  vault,
  openbao,
  mariadb,
  mssql,
  oracle,
  clickhouse,
  cassandra,
  scylladb,
  ftp,
  // M8 physical world (docs/otp.md).
  smsSink,
];
