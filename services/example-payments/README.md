# example-payments: the fictional shop's payment service

A payment service (`app/server.ts`) that implements the `POST /charges` contract `example-orders` calls
(`services/example-orders/deps/payments.openapi.yaml`), backed by its own PostgreSQL database, a third-party card
acquirer (`acquirer`, stubbed via WireMock and held to `deps/acquirer.openapi.yaml`), and Kafka (`payments.captured`).

```bash
pnpm vgate up --service example-payments
pnpm vgate gate --service example-payments
pnpm vgate down --service example-payments
```

## Rules

1. Every call except `GET /health` requires `X-Api-Key`. Missing or unknown keys return `401 unauthorized` with
   `WWW-Authenticate: ApiKey`.
2. `POST /charges` validates `amount` (integer >= 1, currency minor unit), `currency` (`IDR` or `USD`), `customer`
   (non-empty string), and `reference` (caller's idempotency key, non-empty string).
3. Idempotency by `reference`: repeating `POST /charges` with the same `reference` and identical fields returns `201`
   with the original charge without calling the acquirer or publishing `payments.captured` a second time. Reusing a
   `reference` with different fields returns `400 invalid_request`.
4. The card acquirer (`POST /acquirer/captures`) is called with a 1.2 s timeout (`PAYMENTS_ACQUIRER_TIMEOUT_MS`). A
   `201` stores the payment and publishes `payments.captured` (keyed by `chargeId`). A `402` returns `402` with the
   decline code; a `500` returns `500 internal_error`; a `503`, timeout, or unreachable acquirer returns
   `503 unavailable`. Nothing is stored or published on any non-201 answer.
5. `GET /charges/{chargeId}` and `GET /charges` return stored payment details including `acquirerRef` and `capturedAt`.
6. Every response carries a UUID `X-Request-Id`, `Content-Type: application/json` when it has a body, and UTC (`Z`)
   datetimes.

## Known limits (an example, not a payments reference)

- `payments.captured` is sent after the row is stored, outside a transaction: if the send fails, a retry with the same
  `reference` returns the stored charge and the event is never published. A real service would use an outbox.
- Two concurrent requests with the same `reference` both reach the acquirer before one wins the insert. A real service
  would reserve the reference first (a pending row or an advisory lock).
- After a capture times out, nothing voids the charge at the acquirer (see `example-checkout`'s README).
