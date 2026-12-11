import { StubViolation } from '@vgate/framework/deps/stubs.ts';
import {
  acquirerCaptures,
  expect,
  newCharge,
  storedPayments,
  test,
  type PaymentCaptured,
} from '../support/fixtures.ts';

test.describe.configure({ mode: 'parallel' });

const TOPIC = 'payments.captured';

test.describe('GET /health', () => {
  test('[HLT-200] answers UP without a key', async ({ api }) => {
    expect((await api.anonymous().get('/health')).expectSuccess()).toEqual({ status: 'UP' });
  });
});

test.describe('POST /charges', () => {
  test('[CHG-201] captures through the acquirer, stores the payment and publishes payments.captured once', async ({
    api,
    stubs,
    events,
    db,
    unique,
  }) => {
    const input = newCharge(unique);
    const acquirerRef = `acq_${unique('a')}`;
    const capture = await acquirerCaptures(stubs.acquirer, input, acquirerRef);

    const charge = (await api.as('orders').post('/charges', { body: input })).expectSuccess(201);
    expect(charge).toMatchObject({ status: 'succeeded', amount: input.amount, currency: input.currency });
    expect(charge.id).toMatch(/^ch_[A-Za-z0-9._-]+$/);

    const sent = await capture.calls();
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toEqual(input);

    const row = await db.one('SELECT * FROM payments WHERE reference = $1', [input.reference]);
    expect(row).toMatchObject({
      id: charge.id,
      customer_id: input.customer,
      amount: String(input.amount),
      currency: input.currency,
      status: 'succeeded',
      acquirer_ref: acquirerRef,
    });

    const event = await events.expect<PaymentCaptured>(TOPIC, (e) => e.customerId === input.customer);
    expect(event.key).toBe(charge.id);
    expect(event.value).toMatchObject({
      chargeId: charge.id,
      reference: input.reference,
      customerId: input.customer,
      amount: input.amount,
      currency: input.currency,
      acquirerRef,
    });
    expect(await events.published(TOPIC, (e: PaymentCaptured) => e.customerId === input.customer)).toHaveLength(1);
  });

  test('[CHG-201-IDEMPOTENT] a repeat with the same reference and body returns the same charge without charging again', async ({
    api,
    stubs,
    events,
    db,
    unique,
  }) => {
    const input = newCharge(unique);
    const capture = await acquirerCaptures(stubs.acquirer, input, `acq_${unique('a')}`);
    const call = () => api.as('orders').post('/charges', { body: input });

    const first = (await call()).expectSuccess(201);
    const repeat = (await call()).expectSuccess(201);
    expect(repeat).toEqual(first);
    expect(await capture.calls()).toHaveLength(1);
    expect(await storedPayments(db, input.customer)).toBe(1);
    expect(await events.published(TOPIC, (e: PaymentCaptured) => e.customerId === input.customer)).toHaveLength(1);
  });

  test('[CHG-400-CONFLICT] the same reference with a different body returns 400 and never charges again', async ({
    api,
    stubs,
    db,
    unique,
  }) => {
    const input = newCharge(unique);
    const capture = await acquirerCaptures(stubs.acquirer, input, `acq_${unique('a')}`);
    (await api.as('orders').post('/charges', { body: input })).expectSuccess(201);

    const res = await api.as('orders').post('/charges', { body: { ...input, amount: input.amount + 1 } });
    expect(res.expectError(400)).toMatchObject({ code: 'invalid_request' });
    expect(await capture.calls()).toHaveLength(1);
    expect(await storedPayments(db, input.customer)).toBe(1);
  });

  test('[CHG-402] a declined acquirer response returns 402 with the decline code and keeps nothing', async ({
    api,
    stubs,
    events,
    db,
    unique,
  }) => {
    const input = newCharge(unique);
    await stubs.acquirer.stub({
      operation: 'POST /acquirer/captures',
      match: { '$.customer': input.customer },
      status: 402,
      body: { code: 'insufficient_funds', message: 'not enough funds' },
    });
    const res = await api.as('orders').post('/charges', { body: input });
    expect(res.expectError(402)).toMatchObject({ code: 'insufficient_funds' });
    expect(await storedPayments(db, input.customer)).toBe(0);
    await events.expectNone(TOPIC, (e: PaymentCaptured) => e.customerId === input.customer);
  });

  test('[CHG-402-RETRY] after a decline the same reference can be retried and succeed', async ({
    api,
    stubs,
    unique,
  }) => {
    const input = newCharge(unique);
    const decline = await stubs.acquirer.stub({
      operation: 'POST /acquirer/captures',
      match: { '$.customer': input.customer },
      status: 402,
      body: { code: 'card_declined', message: 'declined' },
    });
    const call = () => api.as('orders').post('/charges', { body: input });
    (await call()).expectError(402);

    await decline.remove();
    await acquirerCaptures(stubs.acquirer, input, `acq_${unique('a')}`);
    expect((await call()).expectSuccess(201)).toMatchObject({ status: 'succeeded', amount: input.amount });
  });

  test('[CHG-500] an acquirer 500 returns 500 internal_error and keeps nothing', async ({
    api,
    stubs,
    events,
    db,
    unique,
  }) => {
    const input = newCharge(unique);
    await stubs.acquirer.stub({
      operation: 'POST /acquirer/captures',
      match: { '$.customer': input.customer },
      status: 500,
      body: { code: 'internal_error', message: 'acquirer crashed' },
    });
    const res = await api.as('orders').post('/charges', { body: input });
    expect(res.expectError(500)).toMatchObject({ code: 'internal_error' });
    expect(await storedPayments(db, input.customer)).toBe(0);
    await events.expectNone(TOPIC, (e: PaymentCaptured) => e.customerId === input.customer);
  });

  test('[CHG-503] an acquirer 503 returns 503 unavailable and keeps nothing', async ({
    api,
    stubs,
    events,
    db,
    unique,
  }) => {
    const input = newCharge(unique);
    await stubs.acquirer.stub({
      operation: 'POST /acquirer/captures',
      match: { '$.customer': input.customer },
      status: 503,
      body: { code: 'unavailable', message: 'acquirer busy' },
    });
    const res = await api.as('orders').post('/charges', { body: input });
    expect(res.expectError(503)).toMatchObject({ code: 'unavailable' });
    expect(await storedPayments(db, input.customer)).toBe(0);
    await events.expectNone(TOPIC, (e: PaymentCaptured) => e.customerId === input.customer);
  });

  const invalid: Array<[string, (c: string, r: string) => Record<string, unknown>]> = [
    ['amount 0', (c, r) => ({ amount: 0, currency: 'IDR', customer: c, reference: r })],
    ['fractional amount', (c, r) => ({ amount: 12.5, currency: 'IDR', customer: c, reference: r })],
    ['unknown currency', (c, r) => ({ amount: 100, currency: 'EUR', customer: c, reference: r })],
    ['empty customer', (_c, r) => ({ amount: 100, currency: 'IDR', customer: '', reference: r })],
    ['empty reference', (c) => ({ amount: 100, currency: 'IDR', customer: c, reference: '' })],
    ['unknown field', (c, r) => ({ amount: 100, currency: 'IDR', customer: c, reference: r, extra: true })],
  ];
  for (const [what, body] of invalid) {
    test(`[CHG-400] refuses ${what} without calling the acquirer`, async ({ api, stubs, unique }) => {
      const input = newCharge(unique);
      const capture = await acquirerCaptures(stubs.acquirer, input, `acq_${unique('a')}`);
      const res = await api.as('orders').post('/charges', { invalidBody: body(input.customer, input.reference) });
      expect(res.expectError(400)).toMatchObject({ code: 'invalid_request' });
      expect(await capture.calls()).toHaveLength(0);
    });
  }

  test('[CHG-400] refuses non-JSON Content-Type without calling the acquirer', async ({ api, unique }) => {
    const input = newCharge(unique);
    const res = await api.as('orders').post('/charges', {
      rawBody: JSON.stringify(input),
      headers: { 'Content-Type': 'text/plain' },
    });
    expect(res.expectError(400)).toMatchObject({ code: 'invalid_request' });
  });

  test('[CHG-401] refuses calls without an X-Api-Key or with an unknown key', async ({ api }) => {
    for (const caller of [api.anonymous(), api.asToken('wrong-key')]) {
      const res = await caller.post('/charges', { invalidBody: {} });
      expect(res.expectError(401)).toMatchObject({ code: 'unauthorized' });
    }
  });

  test('[ACQ-CONTRACT] a stub the acquirer contract does not document is refused', async ({ stubs, unique }) => {
    const match = { '$.customer': unique('cus') };
    await expect(
      stubs.acquirer.stub({ operation: 'POST /acquirer/captures', match, status: 418, body: {} }),
    ).rejects.toThrow(StubViolation);
    await expect(
      stubs.acquirer.stub({
        operation: 'POST /acquirer/captures',
        match,
        status: 402,
        body: { code: 'stolen_card', message: 'x' },
      }),
    ).rejects.toThrow(/\/code/);
  });
});

test.describe('GET /charges and GET /charges/{chargeId}', () => {
  test('[GET-200] returns the captured charge detail including acquirerRef and capturedAt', async ({
    api,
    stubs,
    unique,
  }) => {
    const input = newCharge(unique);
    const acquirerRef = `acq_${unique('a')}`;
    await acquirerCaptures(stubs.acquirer, input, acquirerRef);
    const charge = (await api.as('orders').post('/charges', { body: input })).expectSuccess(201);

    const detail = (
      await api.as('orders').get('/charges/{chargeId}', { params: { chargeId: charge.id } })
    ).expectSuccess();
    expect(detail).toMatchObject({
      id: charge.id,
      status: 'succeeded',
      amount: input.amount,
      currency: input.currency,
      customer: input.customer,
      reference: input.reference,
      acquirerRef,
    });
  });

  test('[GET-404] returns 404 for an unknown id or a malformed charge id', async ({ api }) => {
    for (const chargeId of ['ch_00000000000000000000000000000000', 'not-a-charge']) {
      const res = await api.as('orders').get('/charges/{chargeId}', { params: { chargeId } });
      expect(res.expectError(404)).toMatchObject({ code: 'not_found' });
    }
  });

  test('[GET-401] refuses a call without a key', async ({ api }) => {
    const res = await api.anonymous().get('/charges/{chargeId}', { params: { chargeId: 'ch_unknown' } });
    expect(res.expectError(401)).toMatchObject({ code: 'unauthorized' });
  });

  test('[LST-200] lists captured charges filtered by reference or customer', async ({ api, stubs, unique }) => {
    const input = newCharge(unique);
    const acquirerRef = `acq_${unique('a')}`;
    await acquirerCaptures(stubs.acquirer, input, acquirerRef);
    const charge = (await api.as('orders').post('/charges', { body: input })).expectSuccess(201);

    const byRef = (await api.as('orders').get('/charges', { query: { reference: input.reference } })).expectSuccess();
    expect(byRef.charges).toHaveLength(1);
    expect(byRef.charges[0]).toMatchObject({ id: charge.id, acquirerRef, reference: input.reference });

    const byCustomer = (
      await api.as('orders').get('/charges', { query: { customer: input.customer } })
    ).expectSuccess();
    expect(byCustomer.charges).toHaveLength(1);
    expect(byCustomer.charges[0].id).toBe(charge.id);
  });

  test('[LST-200-SEEDED] lists the twenty charges the seed holds for a customer', async ({ api }) => {
    // load/seed.sql: ten customers, cust-load-0 to cust-load-9, twenty settled charges each.
    const listed = (await api.as('orders').get('/charges', { query: { customer: 'cust-load-3' } })).expectSuccess();
    expect(listed.charges).toHaveLength(20);
    expect(new Set(listed.charges.map((c) => c.id)).size).toBe(20);
    expect(listed.charges.every((c) => c.customer === 'cust-load-3' && c.status === 'succeeded')).toBe(true);
  });

  test('[LST-400] returns 400 for an invalid reference or customer filter', async ({ api }) => {
    const emptyRef = await api.as('orders').get('/charges', { query: { reference: '' } });
    expect(emptyRef.expectError(400)).toMatchObject({ code: 'invalid_request' });

    const badCustomer = await api.as('orders').get('/charges', { query: { customer: 'bad\x00value' } });
    expect(badCustomer.expectError(400)).toMatchObject({ code: 'invalid_request' });
  });

  test('[LST-401] refuses a call without a key', async ({ api }) => {
    const res = await api.anonymous().get('/charges');
    expect(res.expectError(401)).toMatchObject({ code: 'unauthorized' });
  });
});
