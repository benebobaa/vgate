# example-remit: an invented domestic transfer service

A remittance service (`app/server.ts`) for the fictional `example-remit` business: it moves rupiah (`IDR`, minor unit
sen, two decimals) between two 16-digit accounts. It is vgate's reference for **legacy systems and third parties**
(M6, `docs/legacy.md`): every provider it talks to speaks a protocol the usual HTTP stubs cannot, and every one of them
is held to a contract in `deps/`. Everything in it is invented: the business, the screening service, the core banking
host, the clearing house and the customers. Nothing is taken from a real bank, scheme or file layout.

```bash
pnpm vgate doctor --service example-remit --fix
pnpm vgate up --service example-remit
pnpm vgate gate --service example-remit
bash services/example-remit/prove-bugs.sh
pnpm vgate down --service example-remit
```

## Providers and their contracts

| Dependency | Kind (service)                         | Protocol                              | Contract (`deps/`)                                                   | Test-side kind (`environments.local`) |
| ---------- | -------------------------------------- | ------------------------------------- | -------------------------------------------------------------------- | ------------------------------------- |
| `kyc`      | `wiremock`                             | SOAP 1.1, WSDL 1.1 document/literal   | `kyc/kyc.wsdl`, `kyc/kyc-types.xsd`                                  | `soap-stub`                           |
| `corebank` | `iso8583-sim`                          | ISO 8583 over TCP, 2-byte length      | `corebank.iso8583.yaml`                                              | `iso8583-stub`                        |
| `clearing` | `ibmmq` (queues `CLEARING.OUT`, `.IN`) | IBM MQ, messaging REST API            | `clearing/pacs008.xsd` (out), `clearing/pacs002.xsd` (in)            | `ibmmq`                               |
| `drop`     | `sftp` (folders `outbound`, `inbound`) | SFTP, fixed-width and CSV batch files | `files/settlement.format.yaml` (out), `files/recon.format.yaml` (in) | `sftp`                                |

The `pacs.008` and `pacs.002` schemas are small and **shaped like** the ISO 20022 messages of those names; their
namespaces are `urn:example:remit:clearing:...`, never ISO's.

## What the service does

- `POST /transfers` screens the sender through `kyc` (`CLEAR` continues; `REVIEW` and `BLOCKED` return `422`; the
  `UnknownCustomer` fault returns `422`; the `ServiceUnavailable` fault, a timeout or any transport error returns
  `503`; nothing is debited in any of those cases). It then debits the sender at `corebank` with a `0200` (field 4 is
  the amount in sen, zero-padded to 12 digits): `00` puts a `pacs.008` on `CLEARING.OUT`, stores the transfer as
  `SENT` and returns `201`; `51` returns `402`; `05` returns `403`; `91` and `96` return `503`. When the host does not
  answer within `COREBANK_TIMEOUT_MS`, the debit may or may not have happened: the service sends a `0420` reversal
  (same fields 2, 3, 4, 11, 37 and 41), answers `504 host_timeout`, and stores `REVERSED` (or `REVERSAL_PENDING` when
  the `0430` does not come).
- A consumer reads `CLEARING.IN` with destructive gets. A `pacs.002` with `ACSC` moves a `SENT` transfer to
  `SETTLED`; `RJCT` moves it to `REJECTED` with the reason code. A report for an unknown transfer, for a transfer that
  is no longer `SENT`, or a message that is not a status report at all is logged and dropped; the consumer never
  stops.
- `POST /jobs/settlement { valueDate }` writes `SETTLE_<YYYYMMDD>.txt` to `outbound`: a header, one detail line per
  `SETTLED` transfer of that value date and a trailer with their count and total. The file is written under a hidden
  name and renamed in one step, so a reader never sees half a file (no test can tell: the `files` fixture hides
  dot-files). It answers `{ file, count, total }`.
- `POST /jobs/reconcile { file }` reads that CSV from `inbound` (`transfer_id,value_date,amount,fee,status`) and
  compares every row with the stored transfer (amount and status; the fee is read and checked, not compared). A row
  the service cannot accept (an amount of nothing, a fee that is not an amount) refuses the whole file with `422`. It
  answers `{ matched, mismatches: [{ transferId, reason }] }`.
- Amounts and totals are BigInt minor units (sen) everywhere in the service: no amount or sum goes through a float.
- `GET /transfers/{transferId}`, `GET /health`, an API key (`X-Api-Key`), `X-Request-Id` on every answer: as in
  `example-payments`.

## How the suite works

- Tests share one sealed environment and run in parallel, so every test uses values that belong to it alone: its own
  `fromAccount` and `customerId` (the SOAP stub matches on `customerId`, the ISO 8583 stub on field 2), the transfer id
  from the response for MQ, a value date of its own for settlement files and its own transfer ids in dropped CSV
  files. A settlement test's value date is unique to the **run** as well as to the test (2030 to 2099: the run id
  plus the test's fixed slot), so `vgate up`, then the gate twice on that environment, passes twice.
- The queues and folders say which way they flow (`direction` in `service.yaml`): `CLEARING.OUT` and `outbound` are
  the service's (a test only checks what the service wrote, and may not put or drop there); `CLEARING.IN` and
  `inbound` are the clearing house's (a test only feeds the service, and may not take a message or expect a file).
- The suite covers every documented answer of every provider: every SOAP response and fault, every `0210` response
  code, the `0420`/`0430` path, `CLEARING.OUT` and `CLEARING.IN` with both statuses, both file formats. It checks what
  the service **sends**: the `0200`'s field 4, the `0420` after a timeout, the `pacs.008` against its XSD and its
  values, the settlement file against its format and its totals, the reconcile answer.
- `tests/faults/` runs after the parallel project, one test at a time, because it pauses containers (the app, the
  clearing queue manager, the drop folder): a status report sent while the service is down is still applied when it
  is back; a debit made while the clearing queue manager does not answer is reversed (`503` with the transfer id, one
  `0420` with the `0200`'s data, `REVERSED`); and the jobs answer `503` while the drop folder does not answer. The
  queue manager's REST traffic does not go through a toxiproxy proxy here, so these faults are compose pauses.
- `vgate gate` reports the **provider coverage**: one row per documented provider answer the direction of its queue
  or folder allows (SOAP response and faults; each `0210` code and "no answer"; `0420` answered or not;
  `CLEARING.OUT` `received` and `CLEARING.IN` `put`; the `outbound` header, detail and trailer and the `inbound` file).
  There are 17, and the `coverage` step fails the gate when one is not covered.

## Seeded bugs

`bugs/<n>-<name>.patch` are six realistic small changes to `app/server.ts`; `prove-bugs.sh` proves that the gate
catches each one for the expected reason: the clean service passes first; each patch then fails the `test` step and no
other (bugs 4 and 6 may also fail `coverage`, a response no test sees any more), nothing leaves the sealed environment from the app, at least one JUnit failure
backs the failed test step, no test outside the patch's allowed set fails, the failure of the deciding test carries
the reason the assertion names (`test:<ID>~<text>`), the patch is reverted and the environment removed on every path,
and the service directory is byte-identical afterwards. The comments of `prove-bugs.sh` say why each allowed test fails.

| Patch                         | The change                                                       | Signal                                                                       |
| ----------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `1-amount-in-rupiah`          | field 4 of the `0200` carries rupiah, not sen                    | `TRF-ISO-AMOUNT` or `TRF-201`: "field 4 of the 0200"                         |
| `2-no-reversal`               | a debit that timed out is never reversed                         | `TRF-504-REVERSAL`: "the 0420 reversal"                                      |
| `3-fault-read-as-pass`        | the `UnknownCustomer` fault lets the transfer continue           | `TRF-422-FAULT`: "must stop the transfer with a 422"                         |
| `4-pacs008-missing-creditor`  | the `pacs.008` has no `<Cdtr>`                                   | `TRF-201`: "breaks its schema" (the queue's XSD)                             |
| `5-trailer-total-all-amounts` | the trailer total sums every transfer, not only the settled ones | `JOB-SETTLE-200`: "but the sum of detail.amount" (the file format's control) |
| `6-recon-wrong-column`        | the reconcile job takes the amount from the fee column beside it | `JOB-RECON-200`: "amount_mismatch"                                           |

## IBM MQ: licence and architecture

- `clearing` runs IBM's MQ Advanced for Developers image. It starts only with IBM's developer licence accepted
  (<https://www.ibm.com/support/customer/csol/terms/?id=L-HYGL-6STWD6>). vgate never accepts it for anyone:
  `acceptLicense: true` in this `service.yaml` is **vgate's own decision for its reference service and CI**. A
  service of your own must accept the licence itself, in its own `service.yaml`.
- IBM publishes the image for amd64 (and s390x, ppc64le) only. On an arm64 machine (Apple silicon) it runs under
  emulation: it takes about a minute to start and the first answers are slow, but they are the same answers. With 8 GB
  of RAM, run one environment at a time.

## Known limits (an example, not a remittance reference)

- The debit is made at the host before the transfer is stored and the `pacs.008` put. When the put fails the service
  reverses the debit (`TRF-503-PUT-FAILS`); a put that timed out but still reached the queue would leave a message for
  a transfer that was reversed. A real service would use an outbox and a saga.
- `REVERSAL_PENDING` has no retry job: it is the state a person or a batch must pick up. The `0420` is sent once, and
  a host that answers `0430` with a code other than `00` leaves `REVERSAL_PENDING` too.
- A transfer the clearing house rejects (`RJCT`) leaves the sender debited: there is no credit-back.
- A `pacs.002` is applied only to a transfer that is `SENT`; a late report never changes a settled, rejected or
  reversed transfer.
- What the consumer does with a malformed message on `CLEARING.IN` (logs and drops it) is not tested: the `mq`
  fixture refuses to put a message the queue's schema rejects, and the schema is the contract.
- The settlement job writes the file for one value date and replaces an earlier file of the same name. It does not
  pick up transfers that settle after it ran.
- The SFTP host key is trusted on first use (the sealed environment makes that safe; a real service pins it).
