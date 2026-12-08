/**
 * More dependency kinds: one file per kind next to this one, each exporting a `DependencyKind`, listed here. index.ts
 * registers them after the core kinds. docs/catalog.md describes each: options, exports, the test helper.
 */
import { ibmmq } from './ibmmq.ts';
import { iso8583Sim } from './iso8583-sim.ts';
import { keycloak } from './keycloak.ts';
import { localstack } from './localstack.ts';
import { mailpit } from './mailpit.ts';
import { mongodb } from './mongodb.ts';
import { mysql } from './mysql.ts';
import { rabbitmq } from './rabbitmq.ts';
import { s3 } from './s3.ts';
import { sftp } from './sftp.ts';
import type { DependencyKind } from './types.ts';
// M7 catalog breadth (docs/catalog.md).
import { cassandra } from './cassandra.ts';
import { clickhouse } from './clickhouse.ts';
import { mariadb } from './mariadb.ts';
import { mssql } from './mssql.ts';
import { oracle } from './oracle.ts';
import { scylladb } from './scylladb.ts';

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
  ibmmq,
  sftp,
  // M7 catalog breadth (docs/catalog.md).
  mariadb,
  mssql,
  oracle,
  clickhouse,
  cassandra,
  scylladb,
];
