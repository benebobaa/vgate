# Formal models of the platform server

Races in the server's upload protocol and sign-in limit are found by a model checker before review, not by a reviewer
reading interleavings. Two TLA+ models in `formal/` describe what the code in `apps/server` does (each action names
the function it models). `vgate formal --verify-mutation` checks them with TLC in CI (the `formal` job). It is
configured under `formal:` in `vgate.yaml`.

## What each model proves

**`BundleProtocol.tla`** covers `createBundle` (with `dropStaleReceipts` on a re-sent bundle), `receiveBlob` and its
two transactions around `storage.putFile`, `completeBundle`, and `collectGarbage`: a READ COMMITTED marking
transaction, then object deletes under each blob's lock. Pending bundles and pins can expire at any moment, and a
crash can happen at any point. The CI configuration (`BundleProtocol.cfg`) has two projects and three bundle ids. P1
uses B1 and B2. B3 can be created by either project, and by the other one again after it expires. Every bundle lists
the one shared hash X. TLC finds about 146,000 distinct states in a few seconds.

| Invariant             | Meaning                                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------------------------- |
| `RunsResolvable`      | Every hash a completed run references has its object in storage: evidence is never lost.                   |
| `NoCrossProjectProof` | A run of project p references only hashes whose bytes someone of p uploaded. Dedup never leaks.            |
| `NoRowWithoutObject`  | Never a `blobs` row without its object. A crash leaves only orphan objects, which the collector sweeps.    |
| `NoStuckReceipt`      | A pending bundle never counts a hash as present that is not stored, so its missing list is always correct. |

**`LoginRateLimit.tla`** covers `reserve` (one atomic `INSERT … ON CONFLICT … RETURNING n` before any password work),
the hard cap, the password check, `refund` of a successful sign-in, and window boundaries at any moment. It uses four
concurrent attempts on one key (550 distinct states). Its invariant, `FailedChecksBounded`, says that at most `LIMIT`
wrong passwords are checked per key per window.

Each `vgate.yaml` entry also has a **scratch mutation**: a one-line edit that puts a bug back into the model. TLC
must fail with it in place, which proves the check is not vacuous. Entries that check the same model with the same
options share one TLC run. Only the mutation runs are separate.

| Entry                            | The bug the mutation puts back                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `bundle-proof-per-project`       | Dedup counts global presence in storage as proof of possession (cross-project blob access).                         |
| `bundle-receipt-per-project`     | A receipt lands on whatever bundle row has the id now, even one another project created after the original expired. |
| `bundle-gc-commit-order`         | The collector deletes objects before its row deletion commits (evidence loss on rollback or crash).                 |
| `bundle-upload-object-recheck`   | `receiveBlob`'s second transaction trusts the pin instead of checking that the object is still stored.              |
| `bundle-stale-receipt`           | A receipt still counts after the collector removed its blob, so the bundle is stuck until it expires.               |
| `login-rate-limit-atomic`        | Check-then-act: an attempt is judged by a count read before parallel attempts incremented it.                       |
| `login-rate-limit-refund-window` | A refund goes to the window current when the sign-in ends, not the one it was counted in.                           |

### The deeper configuration

`BundleProtocolDeep.cfg` adds a second hash: B1 also lists Y, a hash only P1 uses. A bundle then completes only with
all of its hashes, and the collector sweeps two tombstones in one pass. It limits the model to two uploads in flight
at once (`AtMostTwoUploads`): every race found so far is between two requests. It finds 1,687,693 distinct states
(15.8 million generated, depth 40) in two to four minutes on 8 cores, so CI does not run it. Run it after changing the
model or the protocol:

```bash
java -cp "$TLA2TOOLS_JAR" tlc2.TLC -workers auto -metadir reports/tlc/deep \
  -config formal/BundleProtocolDeep.cfg formal/BundleProtocol.tla
```

TLC keeps its state queue on disk under `-metadir` while it runs, so leave a few gigabytes free. It removes the queue
when it finishes; delete `reports/tlc/` afterwards.

## Bugs the models found

Each was fixed in the code the model describes. A server test in `apps/server/test` replays the trace.

- **Shared pins.** A pin is one row per hash. When two uploads of the same hash overlap, the first upload's second
  transaction deletes the pin the other one still relies on. A pin's hour can also run out during a slow upload.
  After either, and after both bundles expire, the collector could delete the second upload's object just before
  that upload wrote its row. A later bundle then completed against the missing object. `receiveBlob` now checks
  `storage.exists` under the blob lock before writing the row, and answers 503 when the object is gone. With that
  check the pin only saves a retry. It no longer carries safety, which is why no mutation targets it. Test: "an
  object gone by the time its row is written is never recorded".
- **Refund window.** `refund` used to give the attempt back to the window current at refund time. A sign-in that
  straddled a window boundary handed one slot to whoever was guessing in the next window. `reserve` now returns the
  window, and `refund` uses it. Test: the `formal/LoginRateLimit.tla` case in `auth.test.ts`.
- **Receipt on another project's bundle.** The receipt `UPDATE` matched only the bundle id and the hash. Suppose an
  upload is in flight while its bundle expires, and another project creates a bundle with the same id. The upload's
  receipt then landed on the new project's row, and that project could complete a run with bytes it never uploaded.
  `receiveBlob` now takes the project of the bundle row the request started with, and the receipt matches it too.
  Test: "a receipt lands only on a bundle of the project the upload started for".
- **Stuck receipt.** The collector's READ COMMITTED snapshot can predate a bundle. An upload to that bundle could then
  receipt a blob whose row the collector was about to delete. The bundle counted the hash as present, so the client
  never uploaded it again, but completion needs the row. The bundle was stuck (422) until it expired. Now `PROVEN`
  counts a receipt only while its blob row exists. `dropStaleReceipts` also clears such receipts when the bundle is
  re-sent and before a completion, so the missing list names the hash again. Test: "a receipt whose blob the
  collector removed counts as missing".

## What the models abstract away

- **Atomic transactions.** Each transaction is one atomic step. The exception is the collector's marking
  transaction, which reads at READ COMMITTED from a snapshot and commits later. Row locks are modelled only where the
  code relies on them: `FOR UPDATE` on the bundle, and the `run_files` foreign key against a `blobs` row being
  deleted. `receiveBlob`'s start, its streaming and its first transaction are also one step. The code keys the
  receipt to the project the request started with, which is never looser than the model's step.
- **Time.** A pending bundle and a pin may expire at any moment, and a rate-limit window may end at any moment. So
  nothing in the models relies on a deadline being met. The sign-in delay is timing only and is left out.
- **Sizes and limits.** One size per hash. Quotas, pending-bundle limits, the semaphores, deadlines and document
  parsing are left out.
- **Fixed manifests.** A bundle id lists one fixed set of hashes: re-sending an id with another manifest is a 409.
  B1 and B2 belong to P1 only. B3 can belong to either project, one at a time.
- **Small scopes.** The CI model has one hash. The deep model has two hashes and at most two uploads in flight.
  A bug that needs three concurrent requests, or three hashes, is outside both.
- **One collector.** The model runs one collector process; several replicas share the same per-blob lock. Storage
  operations (put, delete, exists) are atomic. Runs are never deleted, as in the server.
- **One rate-limit key.** The rate-limit model checks one key (the account and address pair). The address and
  account keys follow the same code.
- **Everything else in the server.** Authentication, run documents, changes, incidents and notifications are not
  part of either model. Migrations are covered files only because a new table could join the protocol.

## When a covered file changes

Each entry lists `coveredFiles`, the server files its model describes, and a `syncHash`. The hash is SHA-256 over the
path and contents of every covered file in the working tree: every file git tracks or would add (untracked and not
ignored) that matches a `coveredFiles` pattern, in sorted order. It is bound to contents, not to a commit, so a squash
merge or a rebase keeps it valid, and an uncommitted edit makes the entry stale at once.

`vgate formal` fails an entry as **stale** when the hash differs, when a pattern matches no file, or when a covered
file cannot be read. The detail names the hash the files have now.

`vgate formal --resync` does not check that the model still matches the code. Only a person can do that. What it
records is that a person re-read the model against these exact file contents. It runs every entry with its scratch
mutation, and refuses unless every check passes and every entry has a mutation that makes TLC fail. On refusal,
`vgate.yaml` is unchanged and the exit code is 1. On success it writes each entry's new `syncHash` and changes nothing
else in `vgate.yaml`. Comments, anchors and formatting stay byte for byte.

To re-sync:

1. Read the change and update the model if the behaviour changed. That covers a new transaction, a lock taken or
   dropped, an order changed, or a new table the protocol reads.
2. Run the checks locally. Java 17 or later and the jar are needed:

   ```bash
   curl -fsSLo /tmp/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
   TLA2TOOLS_JAR=/tmp/tla2tools.jar pnpm vgate formal --verify-mutation
   ```

3. Run `TLA2TOOLS_JAR=/tmp/tla2tools.jar pnpm vgate formal --resync` and commit `vgate.yaml` together with the change.

`vgate guard` reads a re-sync as information, not as weakening. `vgate.yaml` is judge machinery, so a person still
reviews it. Removing an entry, a covered file, an invariant or a scratch mutation is reported as `formal-weakened`,
and so is changing an invariant or a mutation. An edit to a model file is reported as `machinery-changed`. Model files
are each entry's `specFile`, its `configFile`, and the file its mutation edits.

If a mutation's `find` line no longer exists in the model, that entry fails too. Keep the mutation pointing at the
line that carries the property.

An entry with `syncCommit` and no `syncHash` still works the old way. It is stale when a covered file changed since
that commit or has uncommitted changes.

## Reading a counterexample

When an invariant fails, TLC prints `Error: Invariant <Name> is violated.` and then the behaviour: `State 1` is
`Init`, and each next state names the action that produced it (`<UpTx2 line …>`) and lists every variable.
`reports/formal.json` holds the output. To read a trace:

1. Start from the last state and see which variable breaks the invariant, for example a hash in `blobRows` but not
   in `objects`.
2. Walk back to the action that put it there, then to the actions that made that action possible. A trace is usually
   two processes interleaving: the actions named for the same `b` or `x` belong to one request.
3. Map each action to its function through the comment above it in the `.tla` file, and replay the trace as a test
   against the real server. The tests in `apps/server/test/robustness.test.ts` and `auth.test.ts` that mention
   `formal/` were written this way.

To run one model directly:

```bash
java -cp "$TLA2TOOLS_JAR" tlc2.TLC -workers auto -metadir reports/tlc/BundleProtocol \
  -config formal/BundleProtocol.cfg formal/BundleProtocol.tla
```
