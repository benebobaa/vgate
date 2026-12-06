# example-checkout: cross-service reference journey

A cross-service journey (`journey.yaml`, `docs/journeys.md`) through the fictional shop's three microservices:

- **`orders`** (`services/example-orders`): creates paid orders (`POST /orders`), publishes `orders.created`, sends
  confirmation mails to Mailpit.
- **`payments`** (`services/example-payments`): charges cards through a stubbed third-party card acquirer (`acquirer`),
  honours idempotency by `reference`, stores captured payments in PostgreSQL, and publishes `payments.captured`.
- **`ledger`** (`services/example-ledger`): consumes `orders.created` and `payments.captured` from the shared Kafka
  broker, books balanced double-entry rows (`debit customer_receivable` / `credit revenue`) only when a payment is
  captured for a known order, and serves `GET /entries?order=<id>`.

In the sealed journey environment, `orders.payments` is wired to the real `payments` service through the Toxiproxy edge
proxy `orders-payments`, and `orders.events`, `payments.events`, and `ledger.events` share one Kafka broker. Only the
external card acquirer (`payments.acquirer`) remains a contract-checked WireMock stub.

## What the journey proves

| Test             | Criterion      | What it verifies                                                                                              |
| ---------------- | -------------- | ------------------------------------------------------------------------------------------------------------- |
| `[CHK-HEALTH]`   | —              | Every member (`orders`, `payments`, `ledger`) answers `UP` (runs on both `local` and `sit`)                   |
| `[CHK-PAID]`     | `CHECKOUT-AC1` | Paid checkout end to end: order -> acquirer capture -> `payments.captured` -> ledger pair -> mail (`@sealed`) |
| `[CHK-DECLINED]` | `CHECKOUT-AC2` | Declined card: 402 from `orders`, no captured payment, no events, no ledger entries, no mail (`@sealed`)      |
| `[CHK-RETRY]`    | `CHECKOUT-AC3` | Retry after a slow `orders-payments` edge returns the original charge and never double-charges (`@sealed`)    |
| `[CHK-TIMEOUT]`  | `CHECKOUT-AC4` | Slow card acquirer ends in a consistent state with no orphan payment (`@sealed`)                              |

## Running the journey

```bash
pnpm vgate up --journey example-checkout
pnpm vgate gate --journey example-checkout
pnpm vgate down --journey example-checkout
```

## Five seeded cross-service bugs

Each patch under `bugs/` changes **one** member (and its own vendored files/tests where needed) so that **every
member's own service gate stays green**, while `vgate gate --journey example-checkout` turns **red**:

1. `bugs/1-contract-drift-amount-units.patch` (`example-payments`): changes `POST /charges` from `amount` (rupiah) to
   `amountCents` (cents). Caught by the journey's `wiring` contract check (and runtime `400 -> 503`).
2. `bugs/2-event-field-renamed.patch` (`example-payments`): renames `chargeId` to `paymentId` on `payments.captured`.
   Caught by the journey's shared-topic schema check (and runtime ledger failing to book).
3. `bugs/3-lost-idempotency-key.patch` (`example-orders`): stops forwarding `Idempotency-Key` as `reference` when
   retrying a timed-out charge. Caught by `[CHK-RETRY]` (two acquirer captures instead of one).
4. `bugs/4-ledger-wrong-trigger.patch` (`example-ledger`): books ledger rows on `orders.created` instead of waiting for
   `payments.captured`. Caught by `[CHK-PAID]` (entry `acquirerRef` and `capturedAt` do not match the captured payment).
5. `bugs/5-timeout-mismatch-orphan-payment.patch` (`example-payments`): raises `payments`'s acquirer timeout to 3.5 s
   while `orders` still gives up at 2 s. Caught by `[CHK-TIMEOUT]` (`orders` returns 504 with no order while `payments`
   still captures an orphan payment).

Run all five proofs in sequence. The script first requires the clean journey to exit 0; for each patch it requires exit
code 1 (never 3 "not ready"), a `fail` verdict in `reports/verdict.json`, and that patch's expected signal in it (a
breaking wiring edge or topic, or the named journey test failing). Any other failure reason is reported as
`NOT PROVEN`. Each patch is reverted and the environment removed on every path.

```bash
./services/example-checkout/prove-bugs.sh
```
