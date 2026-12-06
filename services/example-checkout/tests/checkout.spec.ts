import { expect } from '@vgate/framework/fixtures.ts';
import { createJourneyTest } from '@vgate/framework/journey.ts';
import type { Db } from '@vgate/framework/db/postgres.ts';
import type { paths as LedgerPaths } from '../../example-ledger/generated/openapi.ts';
import type { paths as OrdersPaths } from '../../example-orders/generated/openapi.ts';
import type { paths as PaymentsPaths } from '../../example-payments/generated/openapi.ts';

// Serial: [CHK-RETRY] injects a latency fault on the shared `orders-payments` edge proxy, so tests run one at a time.
const test = createJourneyTest<{
  orders: OrdersPaths;
  payments: PaymentsPaths;
  ledger: LedgerPaths;
}>();

test.describe.configure({ mode: 'serial' });

interface OrderCreatedEvent {
  orderId: string;
  customerId: string;
  amount: number;
  currency: 'IDR' | 'USD';
  chargeId: string;
  createdAt: string;
}

interface PaymentCapturedEvent {
  chargeId: string;
  reference: string;
  customerId: string;
  amount: number;
  currency: 'IDR' | 'USD';
  acquirerRef: string;
  capturedAt: string;
}

function rowCount(db: Db, sql: string, params: unknown[]): Promise<number> {
  return db.count(sql, params);
}

test.describe('example-checkout cross-service journey', () => {
  test('[CHK-HEALTH] every member answers UP', async ({ members }) => {
    expect((await members.orders.api.anonymous().get('/health')).expectSuccess()).toEqual({ status: 'UP' });
    expect((await members.payments.api.anonymous().get('/health')).expectSuccess()).toEqual({ status: 'UP' });
    expect((await members.ledger.api.anonymous().get('/health')).expectSuccess()).toEqual({ status: 'UP' });
  });

  test('[CHK-PAID] paid checkout captures payment, books ledger pair and sends confirmation mail @sealed [CHECKOUT-AC1]', async ({
    members,
    stubs,
    events,
    mail,
    eventually,
    unique,
  }) => {
    const customerId = unique('cus');
    const key = unique('idem');
    const acquirerRef = `acq_${unique('a')}`;
    const input = { customerId, amount: 125_000, currency: 'IDR' as const };

    const capture = await stubs.payments.acquirer.stub({
      operation: 'POST /acquirer/captures',
      match: { '$.customer': customerId },
      status: 201,
      body: { id: acquirerRef, status: 'captured', amount: input.amount, currency: input.currency },
    });

    const order = (
      await members.orders.api.as('clerk').post('/orders', { body: input, headers: { 'Idempotency-Key': key } })
    ).expectSuccess(201);
    expect(order).toMatchObject({ ...input, status: 'paid' });

    // Acquirer charged once with exact amount, currency, customer and idempotency reference.
    const acquirerCalls = await capture.calls();
    expect(acquirerCalls).toHaveLength(1);
    expect(acquirerCalls[0].body).toEqual({
      amount: input.amount,
      currency: input.currency,
      customer: customerId,
      reference: key,
    });

    // Payment captured and stored in payments.
    const payment = (
      await members.payments.api.as('orders').get('/charges/{chargeId}', { params: { chargeId: order.chargeId } })
    ).expectSuccess();
    expect(payment).toMatchObject({
      id: order.chargeId,
      status: 'succeeded',
      amount: input.amount,
      currency: input.currency,
      customer: customerId,
      reference: key,
      acquirerRef,
    });

    // Both events conform to their schemas on the shared broker.
    const orderEvent = await events.expect<OrderCreatedEvent>('orders.created', (e) => e.orderId === order.id);
    expect(orderEvent.value).toMatchObject({
      orderId: order.id,
      customerId,
      amount: input.amount,
      currency: input.currency,
      chargeId: order.chargeId,
    });
    const paymentEvent = await events.expect<PaymentCapturedEvent>(
      'payments.captured',
      (e) => e.chargeId === order.chargeId,
    );
    expect(paymentEvent.value).toMatchObject({
      chargeId: order.chargeId,
      reference: key,
      customerId,
      amount: input.amount,
      currency: input.currency,
      acquirerRef,
    });
    // Exactly once: a duplicate payments.captured would book the order twice downstream.
    expect(
      await events.published<PaymentCapturedEvent>('payments.captured', (e) => e.chargeId === order.chargeId),
    ).toHaveLength(1);

    // Ledger books exactly one balanced double-entry pair triggered by payments.captured (carrying acquirerRef + capturedAt).
    const booked = await eventually(async () => {
      const res = (
        await members.ledger.api.as('auditor').get('/entries', { query: { order: order.id } })
      ).expectSuccess();
      expect(res.entries).toHaveLength(2);
      return res;
    });
    expect(booked.entries[0]).toMatchObject({
      orderId: order.id,
      chargeId: order.chargeId,
      acquirerRef,
      account: 'customer_receivable',
      side: 'debit',
      amount: input.amount,
      currency: input.currency,
      capturedAt: paymentEvent.value.capturedAt,
    });
    expect(booked.entries[1]).toMatchObject({
      orderId: order.id,
      chargeId: order.chargeId,
      acquirerRef,
      account: 'revenue',
      side: 'credit',
      amount: input.amount,
      currency: input.currency,
      capturedAt: paymentEvent.value.capturedAt,
    });
    expect(
      await rowCount(members.ledger.db, 'SELECT count(*) FROM ledger_entries WHERE order_id = $1', [order.id]),
    ).toBe(2);

    // Confirmation mail delivered to customer.
    const confirmation = await mail.expectMessage({
      to: `${customerId}@customers.example`,
      subject: `Order ${order.id} confirmed`,
    });
    expect(confirmation.from).toBe('orders@shop.example');
    expect(confirmation.text).toContain(order.chargeId);
    const toCustomer = (await mail.messages()).filter((m) =>
      m.to.some((address) => address.toLowerCase() === `${customerId}@customers.example`),
    );
    expect(toCustomer).toHaveLength(1);
  });

  test('[CHK-DECLINED] declined card creates no order, captures no payment, books no ledger entry and sends no mail @sealed [CHECKOUT-AC2]', async ({
    members,
    stubs,
    events,
    mail,
    unique,
  }) => {
    const customerId = unique('cus');
    const key = unique('idem');
    const input = { customerId, amount: 80_000, currency: 'IDR' as const };

    await stubs.payments.acquirer.stub({
      operation: 'POST /acquirer/captures',
      match: { '$.customer': customerId },
      status: 402,
      body: { code: 'insufficient_funds', message: 'not enough funds' },
    });

    const res = await members.orders.api
      .as('clerk')
      .post('/orders', { body: input, headers: { 'Idempotency-Key': key } });
    expect(res.expectError(402)).toMatchObject({ error: 'payment_declined', reason: 'insufficient_funds' });

    expect(await rowCount(members.orders.db, 'SELECT count(*) FROM orders WHERE customer_id = $1', [customerId])).toBe(
      0,
    );
    expect(
      await rowCount(members.payments.db, 'SELECT count(*) FROM payments WHERE customer_id = $1', [customerId]),
    ).toBe(0);
    await events.expectNone<OrderCreatedEvent>('orders.created', (e) => e.customerId === customerId);
    await events.expectNone<PaymentCapturedEvent>('payments.captured', (e) => e.customerId === customerId);
    expect(
      await rowCount(members.ledger.db, 'SELECT count(*) FROM known_orders WHERE customer_id = $1', [customerId]),
    ).toBe(0);
    // Ledger books nothing: no capture reached it, and no entry carries a charge of this customer.
    expect(
      await rowCount(members.ledger.db, 'SELECT count(*) FROM captured_payments WHERE customer_id = $1', [customerId]),
    ).toBe(0);
    expect(
      await rowCount(
        members.ledger.db,
        'SELECT count(*) FROM ledger_entries e JOIN known_orders o ON o.order_id = e.order_id WHERE o.customer_id = $1',
        [customerId],
      ),
    ).toBe(0);
    await mail.expectNone({ to: `${customerId}@customers.example` });
  });

  test('[CHK-RETRY] retry after a slow orders-payments edge never double-charges @sealed [CHECKOUT-AC3]', async ({
    members,
    stubs,
    events,
    faults,
    eventually,
    unique,
  }) => {
    const customerId = unique('cus');
    const key = unique('idem');
    const acquirerRef = `acq_${unique('a')}`;
    const input = { customerId, amount: 95_000, currency: 'IDR' as const };

    const capture = await stubs.payments.acquirer.stub({
      operation: 'POST /acquirer/captures',
      match: { '$.customer': customerId },
      status: 201,
      body: { id: acquirerRef, status: 'captured', amount: input.amount, currency: input.currency },
    });

    // Downstream latency on orders-payments: payments captures immediately, orders times out waiting for the answer.
    await faults.latency('orders-payments', 3_000);
    const first = await members.orders.api
      .as('clerk')
      .post('/orders', { body: input, headers: { 'Idempotency-Key': key } });
    expect(first.expectError(504)).toMatchObject({ error: 'payment_timeout' });

    // Confirm payments already captured the first attempt.
    const captured = await events.expect<PaymentCapturedEvent>('payments.captured', (e) => e.customerId === customerId);
    expect(captured.value.acquirerRef).toBe(acquirerRef);

    // Network recovers; caller retries with the same Idempotency-Key and body.
    await faults.restore();
    const order = (
      await members.orders.api.as('clerk').post('/orders', { body: input, headers: { 'Idempotency-Key': key } })
    ).expectSuccess(201);
    expect(order.chargeId).toBe(captured.value.chargeId);

    // Exactly one acquirer capture, one payment row, and one ledger entry pair.
    expect(await capture.calls()).toHaveLength(1);
    expect(
      await rowCount(members.payments.db, 'SELECT count(*) FROM payments WHERE customer_id = $1', [customerId]),
    ).toBe(1);
    const booked = await eventually(async () => {
      const res = (
        await members.ledger.api.as('auditor').get('/entries', { query: { order: order.id } })
      ).expectSuccess();
      expect(res.entries).toHaveLength(2);
      return res;
    });
    expect(booked.entries.map((e) => e.side)).toEqual(['debit', 'credit']);
    expect(
      await rowCount(members.ledger.db, 'SELECT count(*) FROM ledger_entries WHERE order_id = $1', [order.id]),
    ).toBe(2);
  });

  test('[CHK-TIMEOUT] slow acquirer never leaves an orphan payment @sealed [CHECKOUT-AC4]', async ({
    members,
    stubs,
    events,
    unique,
  }) => {
    const customerId = unique('cus');
    const key = unique('idem');
    const acquirerRef = `acq_${unique('a')}`;
    const input = { customerId, amount: 110_000, currency: 'IDR' as const };

    // Acquirer takes 2.5s: slower than orders' 2s timeout and payments' healthy 1.2s timeout, so payments must abort
    // before orders gives up; if payments waits longer than 2s it captures an orphan payment after orders returns 504.
    await stubs.payments.acquirer.stub({
      operation: 'POST /acquirer/captures',
      match: { '$.customer': customerId },
      status: 201,
      body: { id: acquirerRef, status: 'captured', amount: input.amount, currency: input.currency },
      delayMs: 2_500,
    });

    const res = await members.orders.api
      .as('clerk')
      .post('/orders', { body: input, headers: { 'Idempotency-Key': key } });
    expect([503, 504]).toContain(res.status);

    // Wait past the acquirer's 2.5s delay to prove no late capture lands after orders failed.
    await new Promise((done) => setTimeout(done, 2_000));
    expect(await rowCount(members.orders.db, 'SELECT count(*) FROM orders WHERE customer_id = $1', [customerId])).toBe(
      0,
    );
    expect(
      await rowCount(members.payments.db, 'SELECT count(*) FROM payments WHERE customer_id = $1', [customerId]),
    ).toBe(0);
    await events.expectNone<OrderCreatedEvent>('orders.created', (e) => e.customerId === customerId);
    await events.expectNone<PaymentCapturedEvent>('payments.captured', (e) => e.customerId === customerId);
  });
});
