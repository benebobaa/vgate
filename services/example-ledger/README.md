# example-ledger: the fictional shop's double-entry ledger

A ledger service (`app/server.ts`) that consumes `orders.created` and `payments.captured` from Kafka, books balanced
double-entry rows in its own PostgreSQL database, and exposes `GET /entries?order=<id>`.

```bash
pnpm vgate up --service example-ledger
pnpm vgate gate --service example-ledger
pnpm vgate down --service example-ledger
```

## Rules

1. Every call except `GET /health` requires `X-Api-Key`. Missing or unknown keys return `401 unauthorized` with
   `WWW-Authenticate: ApiKey`.
2. Double-entry booking happens **only** when a `payments.captured` event is received for an order known from
   `orders.created` (regardless of which event arrived first). Each booked payment writes exactly two rows:
   - `debit` on `customer_receivable`
   - `credit` on `revenue`
     both carrying the amount in the currency's minor unit, `chargeId`, `acquirerRef`, and `capturedAt`.
3. Booking is idempotent per `chargeId`: redelivered events never create duplicate rows.
4. `GET /entries?order=<uuid>` returns `{ orderId, entries }` (200), or `400 bad_request` when `order` is missing or
   not a UUID.
5. Every response carries a UUID `X-Request-Id`, `Content-Type: application/json` when it has a body, and UTC (`Z`)
   datetimes.

## Data invariants

`invariants.yaml` holds four rules over the ledger's own tables (debits equal credits for every charge, exactly one
debit and one credit per charge, every entry belongs to a known order, every entry carries the captured payment's amount
and currency). `vgate gate` checks them after the tests, as `[INV] <ID> ...` test cases
([docs/invariants.md](../../docs/invariants.md)).

`bugs/1-float-credit.patch` seeds a bug no API test sees: the credit side is recomputed through floating point and is one
short for some amounts. `./services/example-ledger/prove-bugs.sh` runs the clean gate, then the gate with the patch
applied, and requires that the only failing tests are invariants.

## Known limits (an example, not a ledger reference)

- The Kafka consumer commits automatically and only logs a failed message, so a database error drops that booking. A
  real service would commit after a successful booking, or retry first.
- A captured payment is checked against its order's currency, not its amount.
