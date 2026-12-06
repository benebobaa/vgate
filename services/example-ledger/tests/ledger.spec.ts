import { randomUUID } from 'node:crypto';
import {
  eventually,
  expect,
  storedCapturedPayments,
  storedEntriesForCharge,
  storedEntriesForOrder,
  storedKnownOrders,
  test,
} from '../support/fixtures.ts';

test.describe.configure({ mode: 'parallel' });

const MISSING = '00000000-0000-4000-8000-000000000000';

test.describe('GET /health', () => {
  test('[HLT-200] answers UP without a key', async ({ api }) => {
    expect((await api.anonymous().get('/health')).expectSuccess()).toEqual({ status: 'UP' });
  });
});

test.describe('GET /entries', () => {
  test('[LED-200-BOOKED] books a balanced double-entry pair when payments.captured arrives for a known order', async ({
    api,
    db,
    publisher,
    unique,
  }) => {
    const orderId = randomUUID();
    const chargeId = `ch_${unique('c')}`;
    const acquirerRef = `acq_${unique('a')}`;
    const customerId = unique('cus');
    const capturedAt = '2026-12-07T01:00:00.000Z';
    const createdAt = '2026-12-07T01:00:01.000Z';

    await publisher.orderCreated({
      orderId,
      customerId,
      amount: 125_000,
      currency: 'IDR',
      chargeId,
      createdAt,
    });
    await publisher.paymentCaptured({
      chargeId,
      reference: unique('ref'),
      customerId,
      amount: 125_000,
      currency: 'IDR',
      acquirerRef,
      capturedAt,
    });

    const result = await eventually(async () => {
      const body = (await api.as('auditor').get('/entries', { query: { order: orderId } })).expectSuccess();
      expect(body.entries).toHaveLength(2);
      return body;
    });

    expect(result.orderId).toBe(orderId);
    expect(result.entries[0]).toMatchObject({
      orderId,
      chargeId,
      acquirerRef,
      account: 'customer_receivable',
      side: 'debit',
      amount: 125_000,
      currency: 'IDR',
      capturedAt,
    });
    expect(result.entries[1]).toMatchObject({
      orderId,
      chargeId,
      acquirerRef,
      account: 'revenue',
      side: 'credit',
      amount: 125_000,
      currency: 'IDR',
      capturedAt,
    });
    expect(await storedEntriesForOrder(db, orderId)).toBe(2);
  });

  test('[LED-200-OUT-OF-ORDER] books a balanced double-entry pair when payments.captured arrives before orders.created', async ({
    api,
    publisher,
    unique,
  }) => {
    const orderId = randomUUID();
    const chargeId = `ch_${unique('c')}`;
    const acquirerRef = `acq_${unique('a')}`;
    const customerId = unique('cus');
    const capturedAt = '2026-12-07T02:00:00.000Z';

    await publisher.paymentCaptured({
      chargeId,
      reference: unique('ref'),
      customerId,
      amount: 50_000,
      currency: 'USD',
      acquirerRef,
      capturedAt,
    });
    await publisher.orderCreated({
      orderId,
      customerId,
      amount: 50_000,
      currency: 'USD',
      chargeId,
      createdAt: '2026-12-07T02:00:01.000Z',
    });

    const result = await eventually(async () => {
      const body = (await api.as('auditor').get('/entries', { query: { order: orderId } })).expectSuccess();
      expect(body.entries).toHaveLength(2);
      return body;
    });
    expect(result.entries.map((e) => [e.account, e.side, e.amount, e.currency])).toEqual([
      ['customer_receivable', 'debit', 50_000, 'USD'],
      ['revenue', 'credit', 50_000, 'USD'],
    ]);
  });

  test('[LED-200-NO-CAPTURE] does not book anything on orders.created alone without payments.captured', async ({
    api,
    db,
    publisher,
    unique,
  }) => {
    const orderId = randomUUID();
    await publisher.orderCreated({
      orderId,
      customerId: unique('cus'),
      amount: 75_000,
      currency: 'IDR',
      chargeId: `ch_${unique('c')}`,
      createdAt: '2026-12-07T03:00:00.000Z',
    });

    await eventually(async () => {
      expect(await storedKnownOrders(db, orderId)).toBe(1);
    });
    await new Promise((done) => setTimeout(done, 1_500));
    const body = (await api.as('auditor').get('/entries', { query: { order: orderId } })).expectSuccess();
    expect(body).toEqual({ orderId, entries: [] });
    expect(await storedEntriesForOrder(db, orderId)).toBe(0);
  });

  test('[LED-200-UNKNOWN-ORDER] does not book anything on payments.captured alone without a known order', async ({
    db,
    publisher,
    unique,
  }) => {
    const chargeId = `ch_${unique('c')}`;
    await publisher.paymentCaptured({
      chargeId,
      reference: unique('ref'),
      customerId: unique('cus'),
      amount: 42_000,
      currency: 'IDR',
      acquirerRef: `acq_${unique('a')}`,
      capturedAt: '2026-12-07T04:00:00.000Z',
    });

    await eventually(async () => {
      expect(await storedCapturedPayments(db, chargeId)).toBe(1);
    });
    await new Promise((done) => setTimeout(done, 1_500));
    expect(await storedEntriesForCharge(db, chargeId)).toBe(0);
  });

  test('[LED-200-IDEMPOTENT] duplicate payments.captured or orders.created events never book twice', async ({
    api,
    db,
    publisher,
    unique,
  }) => {
    const orderId = randomUUID();
    const chargeId = `ch_${unique('c')}`;
    const customerId = unique('cus');
    const orderEvent = {
      orderId,
      customerId,
      amount: 99_000,
      currency: 'IDR' as const,
      chargeId,
      createdAt: '2026-12-07T05:00:00.000Z',
    };
    const paymentEvent = {
      chargeId,
      reference: unique('ref'),
      customerId,
      amount: 99_000,
      currency: 'IDR' as const,
      acquirerRef: `acq_${unique('a')}`,
      capturedAt: '2026-12-07T05:00:00.000Z',
    };

    await publisher.orderCreated(orderEvent);
    await publisher.paymentCaptured(paymentEvent);
    await publisher.paymentCaptured(paymentEvent);
    await publisher.orderCreated(orderEvent);

    await eventually(async () => {
      const body = (await api.as('auditor').get('/entries', { query: { order: orderId } })).expectSuccess();
      expect(body.entries).toHaveLength(2);
    });
    await new Promise((done) => setTimeout(done, 1_500));
    expect(await storedEntriesForCharge(db, chargeId)).toBe(2);
  });

  test('[LED-200-EMPTY] returns an empty list for an unknown order UUID', async ({ api }) => {
    const body = (await api.as('auditor').get('/entries', { query: { order: MISSING } })).expectSuccess();
    expect(body).toEqual({ orderId: MISSING, entries: [] });
  });

  test('[LED-400] returns 400 when the order query parameter is missing or not a UUID', async ({ api }) => {
    const missing = await api.as('auditor').get('/entries', { query: {} as { order: string } });
    expect(missing.expectError(400)).toMatchObject({ error: 'bad_request' });

    const bad = await api.as('auditor').get('/entries', { query: { order: 'not-a-uuid' } });
    expect(bad.expectError(400)).toMatchObject({ error: 'bad_request' });
  });

  test('[LED-401] refuses a call without an X-Api-Key or with an unknown key', async ({ api }) => {
    for (const caller of [api.anonymous(), api.asToken('wrong-key')]) {
      const res = await caller.get('/entries', { query: { order: MISSING } });
      expect(res.expectError(401)).toMatchObject({ error: 'unauthorized' });
    }
  });
});
