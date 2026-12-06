/**
 * example-ledger (openapi.yaml): the fictional shop's double-entry ledger service. Consumes `orders.created` and
 * `payments.captured` from Kafka, books balanced debit/credit rows in PostgreSQL only when a payment is captured for
 * a known order (never booked twice for one payment), and serves `GET /entries?order=<id>`.
 *
 * Runs as a container in its sealed environment (service.yaml `environment:`, app/Dockerfile).
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Consumer, stringDeserializers, type Message } from '@platformatic/kafka';
import pg from 'pg';

const env = (name: string, fallback: string) => process.env[name] ?? fallback;
const port = Number(env('LEDGER_PORT', '8093'));
const apiKey = env('LEDGER_API_KEY', 'ledger-key');
const TOPICS = ['orders.created', 'payments.captured'] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const db = new pg.Pool({
  connectionString: env('LEDGER_DB_URL', 'postgres://ledger:ledger@localhost:55434/ledger'),
  max: 8,
});

const consumer = new Consumer({
  groupId: 'example-ledger',
  clientId: 'example-ledger',
  bootstrapBrokers: env('LEDGER_KAFKA_BROKERS', 'localhost:59092').split(','),
  deserializers: stringDeserializers,
  autocommit: true,
  maxWaitTime: 200,
});

type Currency = 'IDR' | 'USD';

interface LedgerEntryRow {
  id: string;
  order_id: string;
  charge_id: string;
  acquirer_ref: string;
  account: 'customer_receivable' | 'revenue';
  side: 'debit' | 'credit';
  amount: string;
  currency: Currency;
  captured_at: Date;
  booked_at: Date;
}

interface OrderCreatedEvent {
  orderId: string;
  customerId: string;
  amount: number;
  currency: Currency;
  chargeId: string;
  createdAt: string;
}

interface PaymentCapturedEvent {
  chargeId: string;
  reference: string;
  customerId: string;
  amount: number;
  currency: Currency;
  acquirerRef: string;
  capturedAt: string;
}

class Reject extends Error {
  constructor(
    readonly status: number,
    readonly kind: string,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  res.setHeader('X-Request-Id', randomUUID());
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

function isCurrency(value: unknown): value is Currency {
  return value === 'IDR' || value === 'USD';
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function parseOrderCreated(raw: unknown): OrderCreatedEvent | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  if (
    typeof e.orderId !== 'string' ||
    !UUID_RE.test(e.orderId) ||
    typeof e.customerId !== 'string' ||
    e.customerId === '' ||
    !isPositiveInt(e.amount) ||
    !isCurrency(e.currency) ||
    typeof e.chargeId !== 'string' ||
    e.chargeId === '' ||
    typeof e.createdAt !== 'string' ||
    Number.isNaN(Date.parse(e.createdAt))
  )
    return null;
  return {
    orderId: e.orderId.toLowerCase(),
    customerId: e.customerId,
    amount: e.amount,
    currency: e.currency,
    chargeId: e.chargeId,
    createdAt: e.createdAt,
  };
}

function parsePaymentCaptured(raw: unknown): PaymentCapturedEvent | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  if (
    typeof e.chargeId !== 'string' ||
    e.chargeId === '' ||
    typeof e.reference !== 'string' ||
    e.reference === '' ||
    typeof e.customerId !== 'string' ||
    e.customerId === '' ||
    !isPositiveInt(e.amount) ||
    !isCurrency(e.currency) ||
    typeof e.acquirerRef !== 'string' ||
    e.acquirerRef === '' ||
    typeof e.capturedAt !== 'string' ||
    Number.isNaN(Date.parse(e.capturedAt))
  )
    return null;
  return {
    chargeId: e.chargeId,
    reference: e.reference,
    customerId: e.customerId,
    amount: e.amount,
    currency: e.currency,
    acquirerRef: e.acquirerRef,
    capturedAt: e.capturedAt,
  };
}

/**
 * Books a balanced double-entry pair (debit customer_receivable, credit revenue) only when both the order and the
 * captured payment exist for `chargeId`. Unique (charge_id, side) and an advisory lock guarantee at-most-once booking.
 */
async function tryBook(chargeId: string): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [chargeId]);

    const orderRes = await client.query<{ order_id: string; amount: string; currency: Currency }>(
      'SELECT order_id, amount, currency FROM known_orders WHERE charge_id = $1',
      [chargeId],
    );
    const payRes = await client.query<{
      charge_id: string;
      acquirer_ref: string;
      amount: string;
      currency: Currency;
      captured_at: Date;
    }>('SELECT charge_id, acquirer_ref, amount, currency, captured_at FROM captured_payments WHERE charge_id = $1', [
      chargeId,
    ]);

    if (orderRes.rows.length === 1 && payRes.rows.length === 1) {
      const order = orderRes.rows[0];
      const payment = payRes.rows[0];
      if (order.currency !== payment.currency) {
        process.stderr.write(
          `ledger currency mismatch for ${chargeId}: order ${order.currency} vs payment ${payment.currency}\n`,
        );
      } else {
        await client.query(
          `INSERT INTO ledger_entries (id, order_id, charge_id, acquirer_ref, account, side, amount, currency, captured_at)
           VALUES ($1, $2, $3, $4, 'customer_receivable', 'debit', $5, $6, $7),
                  ($8, $2, $3, $4, 'revenue', 'credit', $5, $6, $7)
           ON CONFLICT (charge_id, side) DO NOTHING`,
          [
            randomUUID(),
            order.order_id,
            payment.charge_id,
            payment.acquirer_ref,
            payment.amount,
            payment.currency,
            payment.captured_at,
            randomUUID(),
          ],
        );
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function handleMessage(message: Message<string, string, string, string>): Promise<void> {
  let payload: unknown;
  try {
    payload = JSON.parse(message.value) as unknown;
  } catch {
    process.stderr.write(`ledger ignored non-JSON message on ${message.topic}\n`);
    return;
  }

  if (message.topic === 'orders.created') {
    const event = parseOrderCreated(payload);
    if (!event) {
      process.stderr.write(`ledger ignored malformed orders.created message\n`);
      return;
    }
    await db.query(
      `INSERT INTO known_orders (order_id, charge_id, customer_id, amount, currency, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (order_id) DO NOTHING`,
      [event.orderId, event.chargeId, event.customerId, event.amount, event.currency, event.createdAt],
    );
    await tryBook(event.chargeId);
    return;
  }

  if (message.topic === 'payments.captured') {
    const event = parsePaymentCaptured(payload);
    if (!event) {
      process.stderr.write(`ledger ignored malformed payments.captured message\n`);
      return;
    }
    await db.query(
      `INSERT INTO captured_payments (charge_id, reference, customer_id, amount, currency, acquirer_ref, captured_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (charge_id) DO NOTHING`,
      [
        event.chargeId,
        event.reference,
        event.customerId,
        event.amount,
        event.currency,
        event.acquirerRef,
        event.capturedAt,
      ],
    );
    await tryBook(event.chargeId);
  }
}

const fromRow = (row: LedgerEntryRow) => ({
  id: row.id,
  orderId: row.order_id,
  chargeId: row.charge_id,
  acquirerRef: row.acquirer_ref,
  account: row.account,
  side: row.side,
  amount: Number(row.amount),
  currency: row.currency,
  capturedAt: row.captured_at.toISOString(),
  bookedAt: row.booked_at.toISOString(),
});

async function listEntries(url: URL) {
  const order = url.searchParams.get('order');
  if (!order || !UUID_RE.test(order)) throw new Reject(400, 'bad_request', 'order query parameter must be a UUID');
  const orderId = order.toLowerCase();
  const { rows } = await db.query<LedgerEntryRow>(
    'SELECT * FROM ledger_entries WHERE order_id = $1 ORDER BY booked_at ASC, side DESC',
    [orderId],
  );
  return { orderId, entries: rows.map(fromRow) };
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const method = req.method ?? 'GET';
  if (url.pathname === '/health') {
    if (method !== 'GET') return send(res, 405, undefined, { Allow: 'GET' });
    await db.query('SELECT 1');
    return send(res, 200, { status: 'UP' });
  }
  if (url.pathname !== '/entries') throw new Reject(404, 'not_found', `no resource ${url.pathname}`);
  if (method !== 'GET') return send(res, 405, undefined, { Allow: 'GET' });

  if (req.headers['x-api-key'] !== apiKey) throw new Reject(401, 'unauthorized', 'a valid X-Api-Key is required');

  return send(res, 200, await listEntries(url));
}

async function main(): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS known_orders (
    order_id uuid PRIMARY KEY,
    charge_id text UNIQUE NOT NULL,
    customer_id text NOT NULL,
    amount bigint NOT NULL,
    currency text NOT NULL,
    created_at timestamptz NOT NULL
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS captured_payments (
    charge_id text PRIMARY KEY,
    reference text NOT NULL,
    customer_id text NOT NULL,
    amount bigint NOT NULL,
    currency text NOT NULL,
    acquirer_ref text NOT NULL,
    captured_at timestamptz NOT NULL
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS ledger_entries (
    id uuid PRIMARY KEY,
    order_id uuid NOT NULL,
    charge_id text NOT NULL,
    acquirer_ref text NOT NULL,
    account text NOT NULL CHECK (account IN ('customer_receivable', 'revenue')),
    side text NOT NULL CHECK (side IN ('debit', 'credit')),
    amount bigint NOT NULL,
    currency text NOT NULL,
    captured_at timestamptz NOT NULL,
    booked_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (charge_id, side)
  )`);

  const stream = await consumer.consume({
    topics: [...TOPICS],
    mode: 'earliest',
    autocommit: true,
    maxWaitTime: 200,
  });
  let queue: Promise<void> = Promise.resolve();
  stream.on('data', (message: Message<string, string, string, string>) => {
    queue = queue
      .then(() => handleMessage(message))
      .catch((error: unknown) => {
        process.stderr.write(`ledger event error: ${error instanceof Error ? error.message : String(error)}\n`);
      });
  });
  stream.on('error', (error: Error) => {
    process.stderr.write(`ledger consumer error: ${error.message}\n`);
  });

  createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof Reject) {
        const headers: Record<string, string> = error.status === 401 ? { 'WWW-Authenticate': 'ApiKey' } : {};
        send(res, error.status, { error: error.kind, message: error.message }, headers);
      } else {
        process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
        send(res, 500, { error: 'internal', message: String(error) });
      }
    });
  }).listen(port, () => process.stdout.write(`example-ledger listening on :${port}\n`));
}

main().catch((error: unknown) => {
  process.stderr.write(`example-ledger failed to start: ${String(error)}\n`);
  process.exit(1);
});
