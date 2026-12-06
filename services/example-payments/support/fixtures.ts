import type { Db } from '@vgate/framework/db/postgres.ts';
import { createDepsTest, expect } from '@vgate/framework/deps/fixtures.ts';
import type { HttpStub, StubHandle } from '@vgate/framework/deps/stubs.ts';
import type { components, paths } from '../generated/openapi.ts';

export type Charge = components['schemas']['Charge'];
export type ChargeRequest = components['schemas']['ChargeRequest'];

export const test = createDepsTest<paths>();

/** The event described by deps/events/payments.captured.schema.json. */
export interface PaymentCaptured {
  chargeId: string;
  reference: string;
  customerId: string;
  amount: number;
  currency: 'IDR' | 'USD';
  acquirerRef: string;
  capturedAt: string;
}

export function newCharge(unique: (prefix: string) => string, amount = 125_000): ChargeRequest {
  return {
    amount,
    currency: 'IDR',
    customer: unique('cus'),
    reference: unique('ref'),
  };
}

export function acquirerCaptures(acquirer: HttpStub, input: ChargeRequest, acquirerRef: string): Promise<StubHandle> {
  return acquirer.stub({
    operation: 'POST /acquirer/captures',
    match: { '$.customer': input.customer },
    status: 201,
    body: { id: acquirerRef, status: 'captured', amount: input.amount, currency: input.currency },
  });
}

export function storedPayments(db: Db, customerId: string): Promise<number> {
  return db.count('SELECT count(*) FROM payments WHERE customer_id = $1', [customerId]);
}

export { expect };
