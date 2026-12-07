import { Producer, stringSerializers } from '@platformatic/kafka';
import type { Db } from '@vgate/framework/db/postgres.ts';
import { ofKind } from '@vgate/framework/deps/config.ts';
import { createDepsTest, expect } from '@vgate/framework/deps/fixtures.ts';
import type { paths } from '../generated/openapi.ts';

export function storedEntriesForOrder(db: Db, orderId: string): Promise<number> {
  return db.count('SELECT count(*) FROM ledger_entries WHERE order_id = $1', [orderId]);
}

export function storedEntriesForCharge(db: Db, chargeId: string): Promise<number> {
  return db.count('SELECT count(*) FROM ledger_entries WHERE charge_id = $1', [chargeId]);
}

export function storedKnownOrders(db: Db, orderId: string): Promise<number> {
  return db.count('SELECT count(*) FROM known_orders WHERE order_id = $1', [orderId]);
}

export function storedCapturedPayments(db: Db, chargeId: string): Promise<number> {
  return db.count('SELECT count(*) FROM captured_payments WHERE charge_id = $1', [chargeId]);
}

export interface OrderCreatedPayload {
  orderId: string;
  customerId: string;
  amount: number;
  currency: 'IDR' | 'USD';
  chargeId: string;
  createdAt: string;
}

export interface PaymentCapturedPayload {
  chargeId: string;
  reference: string;
  customerId: string;
  amount: number;
  currency: 'IDR' | 'USD';
  acquirerRef: string;
  capturedAt: string;
}

export interface EventPublisher {
  orderCreated(payload: OrderCreatedPayload): Promise<void>;
  paymentCaptured(payload: PaymentCapturedPayload): Promise<void>;
}

/** Polls `fn` until it succeeds or `timeoutMs` elapses. */
export async function eventually<T>(fn: () => Promise<T>, { timeoutMs = 10_000, intervalMs = 150 } = {}): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (Date.now() > deadline) throw lastError;
      await new Promise((done) => setTimeout(done, intervalMs));
    }
  }
}

export const test = createDepsTest<paths>().extend<object, { publisher: EventPublisher }>({
  publisher: [
    async ({ svc }, use, workerInfo) => {
      const deps = Object.values(ofKind(svc.env.dependencies ?? {}, 'kafka'));
      if (deps.length !== 1) throw new Error(`Expected one kafka dependency in ${svc.env.name}`);
      const producer = new Producer({
        clientId: `vgate-ledger-test-w${workerInfo.workerIndex}`,
        bootstrapBrokers: deps[0].brokers,
        serializers: stringSerializers,
      });
      await use({
        async orderCreated(payload) {
          await producer.send({
            messages: [{ topic: 'orders.created', key: payload.orderId, value: JSON.stringify(payload) }],
          });
        },
        async paymentCaptured(payload) {
          await producer.send({
            messages: [{ topic: 'payments.captured', key: payload.chargeId, value: JSON.stringify(payload) }],
          });
        },
      });
      await producer.close();
    },
    { scope: 'worker' },
  ],
});

export { expect };
