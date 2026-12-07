import {
  acquirerCaptures,
  expect,
  newCharge,
  storedPayments,
  test,
  type PaymentCaptured,
} from '../../support/fixtures.ts';

// Network faults between example-payments and the card acquirer (toxiproxy). Serial `faults` project only.
const TOPIC = 'payments.captured';

test.describe('POST /charges while the acquirer misbehaves', () => {
  test('[CHG-503-TIMEOUT] an acquirer slower than 1.2s returns 503 unavailable and keeps nothing', async ({
    api,
    stubs,
    faults,
    events,
    db,
    unique,
  }) => {
    const input = newCharge(unique);
    await acquirerCaptures(stubs.acquirer, input, `acq_${unique('a')}`);
    await faults.latency('acquirer', 2_000);

    const started = Date.now();
    const res = await api.as('orders').post('/charges', { body: input });
    expect(res.expectError(503)).toMatchObject({ code: 'unavailable' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await storedPayments(db, input.customer)).toBe(0);
    await events.expectNone(TOPIC, (e: PaymentCaptured) => e.customerId === input.customer);
  });

  test('[CHG-503-DOWN] an unreachable acquirer returns 503 unavailable and keeps nothing', async ({
    api,
    stubs,
    faults,
    events,
    db,
    unique,
  }) => {
    const input = newCharge(unique);
    const capture = await acquirerCaptures(stubs.acquirer, input, `acq_${unique('a')}`);
    await faults.down('acquirer');

    const res = await api.as('orders').post('/charges', { body: input });
    expect(res.expectError(503)).toMatchObject({ code: 'unavailable' });
    expect(await capture.calls()).toHaveLength(0);
    expect(await storedPayments(db, input.customer)).toBe(0);
    await events.expectNone(TOPIC, (e: PaymentCaptured) => e.customerId === input.customer);
  });
});
