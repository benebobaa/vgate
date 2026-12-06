# Cross-service journeys (M5)

A journey is one business flow through several services: a customer checks out, the payment service charges the
card, the ledger books it, the customer gets a mail. Each service already has a gate of its own, and that gate tests
the service alone, with every sibling replaced by a stub that answers what the consumer's copy of the sibling's
contract documents. A journey tests what those gates cannot: that the real services, wired together, agree with each
other.

A journey has one verdict, judged by the CLI like a service's gate. It runs in two places:

- **Sealed, per pull request.** `vgate gate --journey <name>` starts every member service in one sealed environment
  (docs/environments.md), built from the code under test, wires them to each other instead of to stubs, and runs the
  journey's tests. Nothing leaves the environment.
- **At a stage gate, against the real shared environment.** `vgate gate --journey <name> --env sit` runs the same
  tests against the services deployed at that stage. The verdict names each member's build digest. A stage that sets
  `requireJourneys` lets a release leave it only when each named journey passed there on the release's digests.

Everything here is built and verified against invented reference systems (the fictional shop of `services/example-*`),
never against or with material from a real company.

## What a journey catches that a service gate cannot

A consumer's stub is only as good as the consumer's copy of the provider's contract, and nothing checks that copy
against the provider. These are the failures a journey exists for, and each one is a seeded bug the reference journey
must turn red on while every member's own gate stays green:

1. **Contract drift.** The consumer's vendored copy says `amount` is in rupiah; the provider now takes cents.
2. **Event drift.** The producer renamed a field of an event; the consumer's schema copy still has the old name.
3. **Lost idempotency.** The consumer retries a timed-out charge without forwarding its idempotency key: two charges.
4. **Wrong trigger.** The ledger books when an order is created instead of when its payment is captured.
5. **Timeout mismatch.** The consumer gives up after 2 s while the provider still captures the payment: the order says
   failed, the money is gone (an orphan payment).

## Files

A journey is a directory in `<servicesDir>`, next to the services, with a `journey.yaml` instead of a `service.yaml`.
Its name shares the services' grammar (`[a-z0-9][a-z0-9-]{0,62}`) and namespace: a directory holds one or the other.
Typecheck and lint already cover it, because they cover `<servicesDir>`.

```
regression/
  orders/ payments/ ledger/       services (service.yaml)
  checkout/                       a journey
    journey.yaml
    tests/checkout.spec.ts
    criteria/CHECKOUT.yaml        optional: acceptance criteria the journey proves (docs/criteria.md)
    support/                      optional helpers
```

### `journey.yaml`

```yaml
name: checkout
title: A customer pays for a cart; the ledger books it; the customer gets a mail

members:
  orders: { service: orders } # a service of this project: built from the code under test
  payments: { service: payments }
  ledger: { service: ledger }
  fraud: # a service outside this project: pinned by digest, its environment declared here
    image: registry.example/fraud@sha256:4f0c…
    spec: contracts/fraud.openapi.yaml # optional: its contract, for the wiring check
    port: 8080
    health: /health
    env: { FRAUD_DB_URL: '{db.url}' }
    dependencies: { db: { kind: postgres } }

# A member's dependency replaced by another member's app. Only an HTTP stub kind (wiremock) can be wired.
wiring:
  orders.payments: payments # orders' `payments` stub becomes the payments service
  payments.fraud: fraud

# Dependencies several members share: one container serves them all (same kind; topics are merged; conflicting
# options are refused). Typical: one Kafka that the producer and its consumers both use.
shared:
  - [orders.events, payments.events, ledger.events]

environments:
  local: {} # sealed: every placeholder resolves per run
  sit: # a shared environment: no stubs, no faults, no database writes from the tests; write-guarded (`disposable: false`)
    members:
      orders:
        baseUrl: https://orders.sit.example.test
        users: { clerk: { token: '${SIT_ORDERS_KEY}' } }
        allowWrites: ['POST /orders'] # only these non-read-only operations may run against SIT
      payments: { baseUrl: https://payments.sit.example.test, versionPath: /version }
      ledger: { baseUrl: https://ledger.sit.example.test }
```

Rules:

- An in-project member must declare an `environment` in its `service.yaml`. A service started only by its `stack.sh`
  cannot join: it is refused, with that reason.
- A member's dependencies keep their names, prefixed by the member inside the journey's environment
  (`orders-postgres`). Placeholders in a member's `app.env` resolve as they do for the service alone; a wired
  dependency's placeholders (`{payments.url}`) resolve to the target member's app.
- Every wiring edge goes through the edge (Toxiproxy), on a proxy named `<consumer>-<dependency>`
  (`orders-payments`), so a test can slow or cut one service's calls to another, and coverage can see that the edge
  carried traffic.
- An HTTP stub that is not wired stays a stub: a real third party (the card acquirer) is still simulated, and still
  held to its contract.
- The guard treats `journey.yaml` like `service.yaml`. Any change to `members`, `wiring` or `shared` changes what
  the journey proves, so it needs a human (`journey-changed`); so does an edit to an external member's `spec:` file,
  a shared environment added, or a member's `baseUrl` or `versionPath` changed in one (where the tests run and where
  the release digest is read). The journey's tests fall under the existing test-weakening rules.

## Tests

Journey tests are Playwright tests in `<journey>/tests/`, built from `createJourneyTest()`
(`@vgate/framework/journey.ts`):

| Fixture                | Where      | What it does                                                                           |
| ---------------------- | ---------- | -------------------------------------------------------------------------------------- |
| `members.<name>.api`   | everywhere | an HTTP client for that member, checked against that member's contract, with its users |
| `members.<name>.db`    | sealed     | the member's database                                                                  |
| `events`               | sealed     | the shared broker: `expect(topic, predicate)`, schema-checked like `createDepsTest`    |
| `mail`                 | sealed     | the member's Mailpit, when it has one                                                  |
| `stubs.<member>.<dep>` | sealed     | the third-party stubs that stay stubs                                                  |
| `faults`               | sealed     | `latency('orders-payments', ms)`, `down('orders-payments')`, undone after each test    |
| `eventually(fn, opts)` | everywhere | polls an asynchronous outcome (the ledger books after the event) with a deadline       |

A test that needs a sealed-only fixture carries the tag `@sealed`. On a shared environment those tests are not run,
and the verdict lists them as not run, never as passed. A sealed-only fixture asked for on a shared environment
throws. Shared environments are non-disposable (`disposable: false`), so the write guard (docs/after-deploy.md)
refuses every non-read-only request before it leaves the machine unless `environments.<env>.members.<name>.allowWrites`
lists the operation (`METHOD /path/template` or `/path/template`); writes to other hosts are always refused. Test data
on a shared environment is made run-unique (`unique()`) and created only through those allowed API operations.

## The journey gate

```
vgate up   --journey checkout            # the sealed environment of every member, wired
vgate gate --journey checkout [--env local|<stage env>] [--member-digest <member>=<digest>]...
vgate down --journey checkout
```

Steps:

1. **typecheck**, **lint**: as for a service (they cover `<servicesDir>`).
2. **wiring**: every wiring edge's contract compatibility, before anything starts. The consumer's vendored copy of the
   provider's contract (the stub's `contract:` in the consumer's `service.yaml`) is compared with the provider
   member's own `spec` using the guard's contract rules (`cli/guard.ts` `contractRule`), with the consumer's copy as
   the base. An operation, a documented response or a response property the consumer's copy expects but the provider
   no longer serves, or a request field the provider newly requires, fails the step and names the edge. Every
   topic a shared broker carries is compared across all the members that declare a schema for it (their
   `topics.<topic>.schema` in `service.yaml`): a property that any copy requires must be required, with the same
   type, in every other copy (a copy that lets it go missing lets its producer drop it), or the step fails and names
   the topic and the members. An external member without a contract (`spec:` on its entry in `journey.yaml`, a file
   inside the journey directory) makes its edges `unknown`, which fails strict, and so does a consumer copy that does
   not load.
3. **test**: the journey's tests (local: every test; a shared environment: every test not tagged `@sealed`). A test
   step that leaves no JUnit report of this run, or skips every test, fails. On a shared environment a skipped test
   (other than the `@sealed` ones, listed as not run) makes the verdict partial: it is evidence not gathered.
4. **coverage**: every wiring edge carried traffic during the run (the edge's per-proxy byte counters; an edge that
   carried nothing is `UNEXERCISED` and fails), every member was called (its front proxy `<member>-app` or a wiring
   edge into it carried traffic; else `UNCALLED`), the journey's criteria are judged like a
   service's (`criteria.json`), and a test that carries an unknown criterion id fails.

The outbound watch applies to every member: an attempt by any member's app to reach outside the environment fails the
verdict, and so does a watch that could not be read (never "no attempt").

### Evidence

`reports/verdict.json` (`vgate.verdict/1`) of a journey run has `service` set to the journey's name, so every
consumer that reads a verdict keeps working, and a `journey` block:

```json
"journey": {
  "name": "checkout",
  "env": "local",
  "sealed": true,
  "members": [
    { "name": "orders", "service": "orders", "image": "vgate/orders-app:3f9a1c", "digest": null },
    { "name": "fraud", "service": null, "image": "registry.example/fraud@sha256:4f0c…", "digest": "sha256:4f0c…" }
  ],
  "edges": [{ "from": "orders", "dependency": "payments", "to": "payments", "contract": "compatible", "bytes": 18234 }],
  "notRun": ["refund after a cut connection @sealed"]
}
```

- **Sealed:** an in-project member's digest is null (a local build, not a registry image); its image name carries the
  hash of its build context. An external member's digest is the one it is pinned to.
- **Shared environment:** every member needs a digest. It comes from `--member-digest`, or, where the member declares
  a `versionPath`, from the deployed service itself. When both are given they must agree, or the run is refused before
  any test runs. A member without a digest makes the verdict `partial`, which never counts for a release.

`vgate push` sends a journey run as a bundle of kind `journey`. Its manifest carries
`journey: { name, env, members: [{ name, service, digest }] }`, and the server checks that it matches the signed
verdict.

## Server

- Bundle kind `journey`. The manifest's `journey` block is required for that kind and refused on any other (422).
- `run_journey_members (run_id, name, service, digest)`: one row per member (migration `0008_journeys.sql`).
- `GET /projects/{slug}/journeys?branch=`: each journey's newest completed run on a branch, with its members, edges and
  verdict.
- `GET /projects/{slug}/releases/{version}/journeys?stage=`: for each journey a stage requires (or every journey that
  ran), the newest completed journey run at that stage that counts for the release, and whether the stage's rule is
  met.
- **Stage policy `requireJourneys: [<journey>, …]`** (default `[]`): a release may leave the stage only when, for each
  named journey, the newest completed journey run at that stage of the release commit passed, is not partial, and names
  for every member that is a service of the release exactly the release's digest for that service. A member outside
  the release must carry a digest. Missing evidence keeps the next stage waiting (`checkout has no journey run of the
release commit at sit`); a failed journey blocks it. The names are explicit, so what a stage requires is auditable.

## Dashboard

- **Journeys** page: each journey with its newest verdict per branch; the members and wiring as a small graph (edges
  colored by contract state and traffic); the tests, with `@sealed` tests shown as not run on a shared environment.
- **Release › Journeys** tab per stage, with the same print view and CSV as the criteria tab.
- **Settings › Stages**: `requireJourneys` as a list of journey names.

## Reference

`services/example-orders` (exists), `services/example-payments` (new: charges a card through a stubbed acquirer, its
own Postgres, publishes `payments.captured`), `services/example-ledger` (new: consumes `orders.created` and
`payments.captured`, books double-entry rows, `GET /entries`), and the journey `services/example-checkout`. Each new
service has its own passing gate. The journey's suite passes, and a script applies each of the five seeded bugs above
in turn and shows the journey red while every member's own gate stays green (`services/example-checkout/README.md`).
CI runs the journey as a gate job.

## Not in M5

- A pull request in another repository running the journey with its candidate image (`--member-image`): the flags and
  evidence allow it, but no CI template for it yet.
- Generating sibling stubs from a provider's contract (docs/dependencies.md, "Not done yet").
- Journeys on mobile or web front ends as members (an API journey first).
