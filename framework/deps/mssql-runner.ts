/**
 * The tedious side of the SQL Server helper: one connection, one query at a time, and (for a read-only session) an
 * explicit transaction around every query that is always rolled back. Internal: tests and the Docker test import it
 * from here, mssql.ts does not re-export it, so the unguarded runner is not part of the helper's public surface.
 */
import { Connection, Request, TYPES, type ConnectionConfiguration } from 'tedious';
import { asText, normalizeMsSqlValue, parseMsSqlUrl, type MsSqlRunner, type Row } from './mssql-values.ts';

function addParameter(request: Request, name: string, value: unknown): void {
  if (value === null || value === undefined) {
    request.addParameter(name, TYPES.NVarChar, null);
  } else if (typeof value === 'boolean') {
    request.addParameter(name, TYPES.Bit, value);
  } else if (typeof value === 'bigint') {
    request.addParameter(name, TYPES.BigInt, value.toString());
  } else if (typeof value === 'number') {
    const isInt32 = Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
    request.addParameter(name, isInt32 ? TYPES.Int : TYPES.Float, value);
  } else if (value instanceof Date) {
    request.addParameter(name, TYPES.DateTimeOffset, value);
  } else if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    request.addParameter(name, TYPES.VarBinary, Buffer.from(value));
  } else {
    request.addParameter(name, TYPES.NVarChar, asText(value));
  }
}

interface TediousColumn {
  value: unknown;
  metadata: { colName: string; type: { name: string }; scale?: number; dataLength?: number };
}

/** The part of a tedious Connection the transaction handling uses (a fake with these stands in for a server in tests). */
export type TransactionConnection = Pick<Connection, 'beginTransaction' | 'rollbackTransaction' | 'close'>;

export class TediousRunner implements MsSqlRunner {
  protected conn: Connection | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly config: ConnectionConfiguration) {}

  protected async open(): Promise<TransactionConnection> {
    if (this.closed) throw new Error('mssql: connection is closed');
    if (this.conn) return this.conn;
    const conn = await new Promise<Connection>((resolve, reject) => {
      const c = new Connection(this.config);
      c.once('connect', (err: Error | undefined) => {
        if (err) reject(new Error(`mssql connect failed: ${err.message}`));
        else resolve(c);
      });
      c.on('error', () => {
        if (this.conn === c) this.conn = undefined;
      });
      c.on('end', () => {
        if (this.conn === c) this.conn = undefined;
      });
      c.connect();
    });
    this.conn = conn;
    return conn;
  }

  protected execOne(conn: TransactionConnection, sql: string, named: Record<string, unknown>): Promise<Row[]> {
    return new Promise<Row[]>((resolve, reject) => {
      const rows: Row[] = [];
      const request = new Request(sql, (err) => {
        if (err) reject(err);
        else resolve(rows);
      });
      for (const [key, value] of Object.entries(named)) {
        addParameter(request, key.replace(/^@/, ''), value);
      }
      request.on('row', (columns: unknown) => {
        const row: Row = {};
        (columns as TediousColumn[]).forEach((col, i) => {
          const name = col.metadata.colName || `col_${i}`;
          row[name] = normalizeMsSqlValue(
            col.value,
            col.metadata.type.name,
            col.metadata.scale,
            name,
            col.metadata.dataLength,
          );
        });
        rows.push(row);
      });
      (conn as Connection).execSql(request);
    });
  }

  private beginTx(conn: TransactionConnection): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      conn.beginTransaction((err) => (err ? reject(err) : resolve()));
    });
  }

  private rollbackTx(conn: TransactionConnection): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      conn.rollbackTransaction((err) => (err ? reject(err) : resolve()));
    });
  }

  /**
   * Runs one query; with `rollback`, inside a transaction that is rolled back whatever the query did. A ROLLBACK that
   * fails is an error: the transaction may still be open (or committed), so the connection is dropped and the caller
   * hears about it, even when the query itself succeeded.
   */
  execute(sql: string, named: Record<string, unknown>, rollback: boolean): Promise<Row[]> {
    const run = async (): Promise<Row[]> => {
      const conn = await this.open();
      if (!rollback) return await this.execOne(conn, sql, named);
      await this.beginTx(conn);
      let rows: Row[] | undefined;
      let queryError: unknown;
      try {
        rows = await this.execOne(conn, sql, named);
      } catch (err) {
        queryError = err;
      }
      try {
        await this.rollbackTx(conn);
      } catch (err) {
        conn.close();
        if (this.conn === (conn as Connection)) this.conn = undefined;
        const reason = err instanceof Error ? err.message : 'unknown error';
        const queryNote = queryError instanceof Error ? `; the query itself had failed: ${queryError.message}` : '';
        throw new Error(
          `mssql: ROLLBACK of the read-only transaction failed (${reason}); the connection was dropped${queryNote}`,
          { cause: err },
        );
      }
      if (queryError) throw queryError instanceof Error ? queryError : new Error('mssql: query failed');
      return rows ?? [];
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue.catch(() => undefined);
    const conn = this.conn;
    this.conn = undefined;
    if (!conn) return;
    await new Promise<void>((resolve) => {
      conn.once('end', () => resolve());
      conn.close();
    });
  }
}

/**
 * The tedious runner for a URL, without the client-side checks: `execute(sql, named, true)` runs inside a transaction
 * that is always rolled back. The Docker test imports it to prove that rollback on its own.
 */
export function mssqlRunner(url: string): MsSqlRunner {
  const cfg = parseMsSqlUrl(url);
  const config: ConnectionConfiguration = {
    server: cfg.server,
    authentication: {
      type: 'default',
      options: { userName: cfg.userName, password: cfg.password },
    },
    options: {
      port: cfg.port,
      database: cfg.database,
      encrypt: cfg.encrypt,
      // Only the sealed environment's own loopback server is trusted without checking; see parseMsSqlUrl.
      trustServerCertificate: cfg.trustServerCertificate,
      useUTC: true,
      rowCollectionOnRequestCompletion: false,
      connectTimeout: 15_000,
      requestTimeout: 30_000,
    },
  };
  return new TediousRunner(config);
}
