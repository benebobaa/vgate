/**
 * example-payments (openapi.yaml): the fictional shop's payment service. Charges a card through a third-party card
 * acquirer, honours idempotency by `reference` in PostgreSQL, and publishes `payments.captured` to Kafka.
 *
 * Runs as a container in its sealed environment (service.yaml `environment:`, app/Dockerfile).
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Producer, stringSerializers } from '@platformatic/kafka';
import pg from 'pg';

const env = (name: string, fallback: string) => process.env[name] ?? fallback;
const port = Number(env('PAYMENTS_PORT', '8092'));
const apiKey = env('PAYMENTS_API_KEY', 'payments-key');
const acquirerUrl = env('PAYMENTS_ACQUIRER_URL', 'http://localhost:58082');
const acquirerTimeoutMs = Number(env('PAYMENTS_ACQUIRER_TIMEOUT_MS', '1200'));
const TOPIC = 'payments.captured';

const db = new pg.Pool({
  connectionString: env('PAYMENTS_DB_URL', 'postgres://payments:payments@localhost:55433/payments'),
  max: 8,
});
const producer = new Producer({
  clientId: 'example-payments',
  bootstrapBrokers: env('PAYMENTS_KAFKA_BROKERS', 'localhost:59092').split(','),
  serializers: stringSerializers,
});

type Currency = 'IDR' | 'USD';
type DeclineCode = 'card_declined' | 'insufficient_funds' | 'expired_card';

interface ChargeInput {
  amount: number;
  currency: Currency;
  customer: string;
  reference: string;
}

interface PaymentRow {
  id: string;
  reference: string;
  customer_id: string;
  amount: string;
  currency: Currency;
  status: 'succeeded';
  acquirer_ref: string;
  captured_at: Date;
}

interface Charge {
  id: string;
  status: 'succeeded';
  amount: number;
  currency: Currency;
}

interface ChargeDetail extends Charge {
  customer: string;
  reference: string;
  acquirerRef: string;
  capturedAt: string;
}

class Reject extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Browser-facing hardening a JSON API still sends: nothing it answers is a page, a frame or cacheable. */
const HARDENING: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  res.setHeader('X-Request-Id', randomUUID());
  for (const [name, value] of Object.entries(HARDENING)) res.setHeader(name, value);
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? ''))
    throw new Reject(400, 'invalid_request', 'the body must be application/json');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new Reject(400, 'invalid_request', 'the body is not valid JSON');
  }
}

function chargeInput(raw: unknown): ChargeInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Reject(400, 'invalid_request', 'the body must be an object');
  const input = raw as Record<string, unknown>;
  const unknown = Object.keys(input).filter((key) => !['amount', 'currency', 'customer', 'reference'].includes(key));
  if (unknown.length > 0) throw new Reject(400, 'invalid_request', `unknown field ${unknown[0]}`);
  const { amount, currency, customer, reference } = input;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1)
    throw new Reject(400, 'invalid_request', 'amount must be an integer >= 1');
  if (currency !== 'IDR' && currency !== 'USD') throw new Reject(400, 'invalid_request', 'currency must be IDR or USD');
  if (typeof customer !== 'string' || customer.length < 1)
    throw new Reject(400, 'invalid_request', 'customer must be a non-empty string');
  if (typeof reference !== 'string' || reference.length < 1)
    throw new Reject(400, 'invalid_request', 'reference must be a non-empty string');
  return { amount, currency, customer, reference };
}

const toCharge = (row: PaymentRow): Charge => ({
  id: row.id,
  status: 'succeeded',
  amount: Number(row.amount),
  currency: row.currency,
});

const toDetail = (row: PaymentRow): ChargeDetail => ({
  ...toCharge(row),
  customer: row.customer_id,
  reference: row.reference,
  acquirerRef: row.acquirer_ref,
  capturedAt: row.captured_at.toISOString(),
});

function matchesInput(row: PaymentRow, input: ChargeInput): boolean {
  return Number(row.amount) === input.amount && row.currency === input.currency && row.customer_id === input.customer;
}

async function captureAtAcquirer(input: ChargeInput): Promise<{ acquirerRef: string }> {
  let response: Response;
  try {
    response = await fetch(`${acquirerUrl}/acquirer/captures`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: input.amount,
        currency: input.currency,
        customer: input.customer,
        reference: input.reference,
      }),
      signal: AbortSignal.timeout(acquirerTimeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError')
      throw new Reject(503, 'unavailable', `the card acquirer did not answer within ${acquirerTimeoutMs}ms`);
    throw new Reject(503, 'unavailable', 'the card acquirer cannot be reached');
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError')
      throw new Reject(503, 'unavailable', `the card acquirer did not answer within ${acquirerTimeoutMs}ms`);
  }
  if (response.status === 201 && typeof body.id === 'string') return { acquirerRef: body.id };
  if (response.status === 402) {
    const valid: readonly DeclineCode[] = ['card_declined', 'insufficient_funds', 'expired_card'];
    const code = valid.includes(body.code as DeclineCode) ? (body.code as DeclineCode) : 'card_declined';
    const message = typeof body.message === 'string' && body.message !== '' ? body.message : 'the card was declined';
    throw new Reject(402, code, message);
  }
  if (response.status === 500) throw new Reject(500, 'internal_error', 'the card acquirer failed internally');
  throw new Reject(503, 'unavailable', `the card acquirer answered ${response.status}`);
}

async function createCharge(req: IncomingMessage): Promise<Charge> {
  const input = chargeInput(await readJson(req));

  // Idempotency by reference: an identical repeat returns the stored charge without calling the acquirer again.
  const existing = await db.query<PaymentRow>('SELECT * FROM payments WHERE reference = $1', [input.reference]);
  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    if (!matchesInput(row, input))
      throw new Reject(400, 'invalid_request', 'reference was already used for a different charge');
    return toCharge(row);
  }

  const { acquirerRef } = await captureAtAcquirer(input);
  const chargeId = `ch_${randomUUID().replace(/-/g, '')}`;

  let row: PaymentRow;
  try {
    const inserted = await db.query<PaymentRow>(
      `INSERT INTO payments (id, reference, customer_id, amount, currency, status, acquirer_ref)
       VALUES ($1, $2, $3, $4, $5, 'succeeded', $6) RETURNING *`,
      [chargeId, input.reference, input.customer, input.amount, input.currency, acquirerRef],
    );
    row = inserted.rows[0];
  } catch (error) {
    const pgError = error as { code?: string };
    if (pgError.code === '23505') {
      const raced = await db.query<PaymentRow>('SELECT * FROM payments WHERE reference = $1', [input.reference]);
      if (raced.rows.length > 0) {
        if (!matchesInput(raced.rows[0], input))
          throw new Reject(400, 'invalid_request', 'reference was already used for a different charge');
        return toCharge(raced.rows[0]);
      }
    }
    throw error;
  }

  await producer.send({
    messages: [
      {
        topic: TOPIC,
        key: row.id,
        value: JSON.stringify({
          chargeId: row.id,
          reference: row.reference,
          customerId: row.customer_id,
          amount: Number(row.amount),
          currency: row.currency,
          acquirerRef: row.acquirer_ref,
          capturedAt: row.captured_at.toISOString(),
        }),
      },
    ],
  });

  return toCharge(row);
}

async function getCharge(id: string): Promise<ChargeDetail> {
  if (!/^ch_[A-Za-z0-9._-]{1,128}$/.test(id)) throw new Reject(404, 'not_found', 'no charge with that id');
  const { rows } = await db.query<PaymentRow>('SELECT * FROM payments WHERE id = $1', [id]);
  if (rows.length === 0) throw new Reject(404, 'not_found', `no charge ${id}`);
  return toDetail(rows[0]);
}

const QUERY_FILTER = /^[A-Za-z0-9._-]{1,128}$/;

async function listCharges(url: URL): Promise<{ charges: ChargeDetail[] }> {
  const reference = url.searchParams.get('reference');
  const customer = url.searchParams.get('customer');
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (reference !== null) {
    if (!QUERY_FILTER.test(reference))
      throw new Reject(400, 'invalid_request', 'reference must match ^[A-Za-z0-9._-]{1,128}$');
    params.push(reference);
    clauses.push(`reference = $${params.length}`);
  }
  if (customer !== null) {
    if (!QUERY_FILTER.test(customer))
      throw new Reject(400, 'invalid_request', 'customer must match ^[A-Za-z0-9._-]{1,128}$');
    params.push(customer);
    clauses.push(`customer_id = $${params.length}`);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const { rows } = await db.query<PaymentRow>(
    `SELECT * FROM payments ${where} ORDER BY captured_at ASC LIMIT 100`,
    params,
  );
  return { charges: rows.map(toDetail) };
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const method = req.method ?? 'GET';
  if (url.pathname === '/health') {
    if (method !== 'GET') return send(res, 405, undefined, { Allow: 'GET' });
    await db.query('SELECT 1');
    return send(res, 200, { status: 'UP' });
  }
  const item = /^\/charges\/([^/]+)$/.exec(url.pathname);
  const allowed = url.pathname === '/charges' ? ['POST', 'GET'] : item ? ['GET'] : undefined;
  if (!allowed) throw new Reject(404, 'not_found', `no resource ${url.pathname}`);
  if (!allowed.includes(method)) return send(res, 405, undefined, { Allow: allowed.join(', ') });

  if (req.headers['x-api-key'] !== apiKey) throw new Reject(401, 'unauthorized', 'a valid X-Api-Key is required');

  if (url.pathname === '/charges' && method === 'POST') return send(res, 201, await createCharge(req));
  if (url.pathname === '/charges' && method === 'GET') return send(res, 200, await listCharges(url));
  let id: string;
  try {
    id = decodeURIComponent(item![1]);
  } catch {
    throw new Reject(404, 'not_found', 'no charge with that id');
  }
  return send(res, 200, await getCharge(id));
}

async function main(): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS payments (
    id text PRIMARY KEY,
    reference text UNIQUE NOT NULL,
    customer_id text NOT NULL,
    amount bigint NOT NULL,
    currency text NOT NULL,
    status text NOT NULL,
    acquirer_ref text NOT NULL,
    captured_at timestamptz NOT NULL DEFAULT now()
  )`);
  createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof Reject) {
        const headers: Record<string, string> = error.status === 401 ? { 'WWW-Authenticate': 'ApiKey' } : {};
        send(res, error.status, { code: error.code, message: error.message }, headers);
      } else {
        process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
        send(res, 500, { code: 'internal_error', message: String(error) });
      }
    });
  }).listen(port, () => process.stdout.write(`example-payments listening on :${port}\n`));
}

main().catch((error: unknown) => {
  process.stderr.write(`example-payments failed to start: ${String(error)}\n`);
  process.exit(1);
});
