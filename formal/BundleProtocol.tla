--------------------------- MODULE BundleProtocol ---------------------------
(***************************************************************************)
(* The evidence upload protocol of apps/server as the code runs it         *)
(* (apps/server/src/bundles.ts, routes/bundles.ts, storage.ts and the      *)
(* tables of migrations/0001_init.sql):                                    *)
(*                                                                         *)
(*   createBundle    a pending bundle and the hashes its manifest lists    *)
(*                   (bundle_blobs);                                       *)
(*   receiveBlob     the bytes are streamed and hashed (proof of           *)
(*                   possession); transaction 1 under the blob lock        *)
(*                   (receipts land only on a bundle row of the project    *)
(*                   the request started for)                              *)
(*                   (withBlobLock): a stored blob is only receipted, a    *)
(*                   new one is pinned and its tombstone dropped; then     *)
(*                   storage.putFile outside any transaction; then         *)
(*                   transaction 2 under the blob lock: the object must    *)
(*                   still exist, then the blobs row, unpin, receipt;      *)
(*   completeBundle  one transaction holding the bundle row (FOR UPDATE)   *)
(*                   checks PROVEN and inserts the run (run_files has a    *)
(*                   foreign key to blobs); a re-sent bundle or a          *)
(*                   completion first clears receipts whose blobs row is   *)
(*                   gone (dropStaleReceipts);                             *)
(*   collectGarbage  one transaction (READ COMMITTED) expires old pending  *)
(*                   bundles and moves unreferenced blobs rows to          *)
(*                   blob_tombstones, and commits; then, per tombstone,    *)
(*                   under that blob's lock, the object is deleted unless  *)
(*                   the blob is live again (a blobs row or an unexpired   *)
(*                   pin), and the tombstone goes;                         *)
(*   a crash         at any point: in-flight work is lost, open            *)
(*                   transactions roll back, committed rows and stored     *)
(*                   objects stay.                                         *)
(*                                                                         *)
(* Time is abstracted: a pending bundle and a pin may expire at any        *)
(* moment, so nothing here leans on "an upload finishes within the hour".  *)
(* What else is abstracted away is listed in docs/formal.md.               *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS P1, P2, B1, B2, B3, X, Y, None

Projects == {P1, P2}
Blobs == {X, Y}
Bundles == {B1, B2, B3}
\* B1 and B2 are ids P1 uses (so a hash can be proven by an earlier run of the same project). B3 is an id either
\* project may create, and once it expires, the other one may create it again. A bundle id is its manifest's id:
\* re-pushing it with another manifest is a 409, so each id lists one fixed set of hashes.
Creators == (B1 :> {P1}) @@ (B2 :> {P1}) @@ (B3 :> {P1, P2})
\* The CI model: every bundle lists the one shared hash X, the hash every race here is about.
Manifest == (B1 :> {X}) @@ (B2 :> {X}) @@ (B3 :> {X})
\* The deeper model (BundleProtocolDeep.cfg substitutes it for Manifest): B1 also lists Y, a hash only P1 uses, so a
\* bundle completes only with all of its hashes and the collector sweeps two tombstones. About 20 times the states.
ManifestTwoHashes == (B1 :> {X, Y}) @@ (B2 :> {X}) @@ (B3 :> {X})

VARIABLES
  \* --- committed rows and stored objects: they survive a crash ---
  bundle,    \* bundles.state per id: "none" (no row), "pending" or "complete"
  owner,     \* bundles.project_id per id (None without a row)
  received,  \* bundle_blobs.received_at IS NOT NULL
  blobRows,  \* blobs
  pins,      \* blob_pins whose pinned_until is still in the future
  tombs,     \* blob_tombstones
  objects,   \* objects in storage (filesystem or S3)
  \* --- in-flight work: lost on a crash ---
  up,        \* receiveBlob per (bundle, hash): "idle", "pinned" (after transaction 1), "put" (object written)
  upFor,     \* the project of the bundle row that upload request started with (None when idle)
  gc,        \* collectGarbage: "idle", "marking" (transaction open), "listing", "sweep", "drop"
  gcExpire,  \* the pending bundles the open collector transaction deletes
  gcVictims, \* the blobs rows the open collector transaction tombstones (read from its snapshot)
  gcList,    \* the tombstones the collector read and has still to sweep
  gcAt,      \* the hash whose blob lock the collector holds, or None
  \* --- ghost ---
  possessed  \* per project: the hashes whose bytes someone of that project streamed and hashed

vars == <<bundle, owner, received, blobRows, pins, tombs, objects, up, upFor, gc, gcExpire, gcVictims, gcList, gcAt,
          possessed>>

-----------------------------------------------------------------------------
\* bundle_blobs: a bundle row lists its manifest's hashes (ON DELETE CASCADE with the bundle).
Listed(b) == IF bundle[b] = "none" THEN {} ELSE Manifest[b]

\* The hashes the completed runs of project p hold (run_files). Runs are never deleted.
RunFiles(p) == UNION {Manifest[b] : b \in {c \in Bundles : bundle[c] = "complete" /\ owner[c] = p}}
AllRunFiles == RunFiles(P1) \cup RunFiles(P2)

\* A receipt counts only while the blobs row is still there: the collector's snapshot can predate the bundle.
Received(b, x) == x \in received[b] /\ x \in blobRows

\* PROVEN (bundles.ts): received for this bundle, or held by a completed run of the same project.
Proven(b, x) == Received(b, x) \/ x \in RunFiles(owner[b])

\* The collector's live check under the blob lock: a blobs row, or an unexpired pin.
Live(x) == x \in blobRows \/ x \in pins

\* UPDATE bundle_blobs ... WHERE bundle_id = b AND sha256 = x AND the bundle's project_id = p: a no-op once the row is
\* gone, and on a row another project created with the same id since.
Receipt(b, x, p) == IF x \in Listed(b) /\ owner[b] = p THEN [received EXCEPT ![b] = @ \cup {x}] ELSE received

\* Upload transactions take the blob lock (pg_try_advisory_xact_lock, retried): not while the collector holds it.
Unlocked(x) == gcAt # x

-----------------------------------------------------------------------------
Init ==
  /\ bundle = [b \in Bundles |-> "none"]
  /\ owner = [b \in Bundles |-> None]
  /\ received = [b \in Bundles |-> {}]
  /\ blobRows = {}
  /\ pins = {}
  /\ tombs = {}
  /\ objects = {}
  /\ up = [b \in Bundles |-> [x \in Blobs |-> "idle"]]
  /\ upFor = [b \in Bundles |-> [x \in Blobs |-> None]]
  /\ gc = "idle"
  /\ gcExpire = {}
  /\ gcVictims = {}
  /\ gcList = {}
  /\ gcAt = None
  /\ possessed = [p \in Projects |-> {}]

\* createBundle (quota and pending-bundle limits abstracted).
CreateBundle(b, p) ==
  /\ bundle[b] = "none"
  /\ bundle' = [bundle EXCEPT ![b] = "pending"]
  /\ owner' = [owner EXCEPT ![b] = p]
  /\ received' = [received EXCEPT ![b] = {}]
  /\ UNCHANGED <<blobRows, pins, tombs, objects, up, upFor, gc, gcExpire, gcVictims, gcList, gcAt, possessed>>

\* dropStaleReceipts, when the bundle is re-sent (createBundle on an existing id) or before a completion: receipts
\* whose blobs row is gone are cleared, so the missing list names those hashes again.
DropStaleReceipts(b) ==
  /\ bundle[b] = "pending"
  /\ received[b] \ blobRows # {}
  /\ received' = [received EXCEPT ![b] = @ \cap blobRows]
  /\ UNCHANGED <<bundle, owner, blobRows, pins, tombs, objects, up, upFor, gc, gcExpire, gcVictims, gcList, gcAt,
                 possessed>>

\* PUT /bundles/:id/blobs/:sha (routes/bundles.ts) on a pending bundle that lists the hash and has not proven it
\* (blobProven answers 204 otherwise). receiveBlob streams and hashes the bytes, so possession is proven for the
\* bundle's project whether or not storage already holds them; then transaction 1 under the blob lock: a stored
\* blob is only receipted ("already stored, by any project"), a new one is pinned and its tombstone dropped.
UpReceive(b, x) ==
  /\ bundle[b] = "pending"
  /\ x \in Listed(b)
  /\ ~Proven(b, x)
  /\ up[b][x] = "idle"
  /\ Unlocked(x)
  /\ possessed' = [possessed EXCEPT ![owner[b]] = @ \cup {x}]
  /\ IF x \in blobRows
       THEN /\ received' = Receipt(b, x, owner[b])
            /\ UNCHANGED <<pins, tombs, up, upFor>>
       ELSE /\ pins' = pins \cup {x}
            /\ tombs' = tombs \ {x}
            /\ up' = [up EXCEPT ![b][x] = "pinned"]
            /\ upFor' = [upFor EXCEPT ![b][x] = owner[b]]
            /\ UNCHANGED received
  /\ UNCHANGED <<bundle, owner, blobRows, objects, gc, gcExpire, gcVictims, gcList, gcAt>>

\* storage.putFile: outside any transaction, without the lock.
UpPut(b, x) ==
  /\ up[b][x] = "pinned"
  /\ objects' = objects \cup {x}
  /\ up' = [up EXCEPT ![b][x] = "put"]
  /\ UNCHANGED <<bundle, owner, received, blobRows, pins, tombs, upFor, gc, gcExpire, gcVictims, gcList, gcAt,
                 possessed>>

\* receiveBlob, transaction 2 under the blob lock: storage.exists first, because the pin is one row per hash (another
\* upload's transaction 2, or its hour running out, ends it) and the collector may have deleted the object since
\* UpPut; a missing object is a 503 and a rollback. Then the blobs row (ON CONFLICT DO NOTHING), unpin, receipt.
UpTx2(b, x) ==
  /\ up[b][x] = "put"
  /\ Unlocked(x)
  /\ IF x \in objects \* storage.exists under the lock
       THEN /\ blobRows' = blobRows \cup {x}
            /\ pins' = pins \ {x}
            /\ received' = Receipt(b, x, upFor[b][x])
       ELSE UNCHANGED <<blobRows, pins, received>>
  /\ up' = [up EXCEPT ![b][x] = "idle"]
  /\ upFor' = [upFor EXCEPT ![b][x] = None]
  /\ UNCHANGED <<bundle, owner, tombs, objects, gc, gcExpire, gcVictims, gcList, gcAt, possessed>>

\* completeBundle's transaction (its checks before the lock only refuse early: everything is checked again here).
\* SELECT ... FOR UPDATE waits while the collector's open transaction deletes this bundle, and the run_files insert
\* waits while it deletes a blobs row the foreign key needs. Then PROVEN for every listed hash, and the run with its
\* files: the foreign key refuses a hash without a blobs row. Any failure ends the attempt without a change.
Complete(b) ==
  /\ bundle[b] = "pending"
  /\ ~(gc = "marking" /\ (b \in gcExpire \/ Manifest[b] \cap gcVictims # {}))
  /\ \A x \in Manifest[b] : Proven(b, x)
  /\ Manifest[b] \subseteq blobRows
  /\ bundle' = [bundle EXCEPT ![b] = "complete"]
  /\ UNCHANGED <<owner, received, blobRows, pins, tombs, objects, up, upFor, gc, gcExpire, gcVictims, gcList, gcAt,
                 possessed>>

\* collectGarbage's marking transaction (under LOCKS.blobGc): some old pending bundles go, and every blobs row that
\* no run file, no remaining bundle and no pin references becomes a tombstone. At READ COMMITTED the references are
\* read from the statement's snapshot; the rows go at the commit.
GcMarkBegin ==
  /\ gc = "idle"
  /\ \E old \in SUBSET {b \in Bundles : bundle[b] = "pending"} :
       LET refs == AllRunFiles \cup pins \cup UNION {Listed(b) : b \in Bundles \ old}
           victims == blobRows \ refs
       IN /\ gcExpire' = old
          /\ gcVictims' = victims
          /\ objects' = objects \* no object is touched before this transaction commits
  /\ gc' = "marking"
  /\ UNCHANGED <<bundle, owner, received, blobRows, pins, tombs, up, upFor, gcList, gcAt, possessed>>

\* The commit. A run file inserted since the snapshot makes the foreign key refuse the delete: the transaction fails
\* and nothing changes (the next pass tries again).
GcMarkCommit ==
  /\ gc = "marking"
  /\ IF gcVictims \cap AllRunFiles # {}
       THEN /\ gc' = "idle"
            /\ UNCHANGED <<bundle, owner, received, blobRows, tombs>>
       ELSE /\ bundle' = [b \in Bundles |-> IF b \in gcExpire THEN "none" ELSE bundle[b]]
            /\ owner' = [b \in Bundles |-> IF b \in gcExpire THEN None ELSE owner[b]]
            /\ received' = [b \in Bundles |-> IF b \in gcExpire THEN {} ELSE received[b]]
            /\ blobRows' = blobRows \ gcVictims
            /\ tombs' = tombs \cup gcVictims
            /\ gc' = "listing"
  /\ gcExpire' = {}
  /\ gcVictims' = {}
  /\ UNCHANGED <<pins, objects, up, upFor, gcList, gcAt, possessed>>

\* SELECT sha256, storage_key FROM blob_tombstones, after the commit.
GcList ==
  /\ gc = "listing"
  /\ gcList' = tombs
  /\ gc' = IF tombs = {} THEN "idle" ELSE "sweep"
  /\ UNCHANGED <<bundle, owner, received, blobRows, pins, tombs, objects, up, upFor, gcExpire, gcVictims, gcAt,
                 possessed>>

\* pg_advisory_lock on the blob (session level, on the collector's own connection), then the live check: the object
\* is deleted unless an upload re-stored or re-pinned the blob meanwhile. When storage.delete fails the tombstone
\* stays for the next pass and the lock is released at once.
GcSweep(x) ==
  /\ gc = "sweep"
  /\ x \in gcList
  /\ \/ /\ objects' = IF Live(x) THEN objects ELSE objects \ {x}
        /\ gcAt' = x
        /\ gc' = "drop"
        /\ UNCHANGED gcList
     \/ /\ ~Live(x)
        /\ gcList' = gcList \ {x}
        /\ gc' = IF gcList' = {} THEN "idle" ELSE "sweep"
        /\ UNCHANGED <<objects, gcAt>>
  /\ UNCHANGED <<bundle, owner, received, blobRows, pins, tombs, up, upFor, gcExpire, gcVictims, possessed>>

\* DELETE FROM blob_tombstones, then pg_advisory_unlock.
GcDrop ==
  /\ gc = "drop"
  /\ tombs' = tombs \ {gcAt}
  /\ gcList' = gcList \ {gcAt}
  /\ gcAt' = None
  /\ gc' = IF gcList' = {} THEN "idle" ELSE "sweep"
  /\ UNCHANGED <<bundle, owner, received, blobRows, pins, objects, up, upFor, gcExpire, gcVictims, possessed>>

\* A pin's hour runs out (the collector deletes it; its live check already ignores it).
PinExpires(x) ==
  /\ x \in pins
  /\ pins' = pins \ {x}
  /\ UNCHANGED <<bundle, owner, received, blobRows, tombs, objects, up, upFor, gc, gcExpire, gcVictims, gcList, gcAt,
                 possessed>>

\* The server or the collector's connection dies: in-flight work is lost, the open transaction rolls back, the
\* session lock is released. Committed rows, pins and stored objects stay.
Crash ==
  /\ gc # "idle" \/ \E b \in Bundles, x \in Blobs : up[b][x] # "idle"
  /\ up' = [b \in Bundles |-> [x \in Blobs |-> "idle"]]
  /\ upFor' = [b \in Bundles |-> [x \in Blobs |-> None]]
  /\ gc' = "idle"
  /\ gcExpire' = {}
  /\ gcVictims' = {}
  /\ gcList' = {}
  /\ gcAt' = None
  /\ UNCHANGED <<bundle, owner, received, blobRows, pins, tombs, objects, possessed>>

Next ==
  \/ \E b \in Bundles, p \in Projects : p \in Creators[b] /\ CreateBundle(b, p)
  \/ \E b \in Bundles : DropStaleReceipts(b) \/ Complete(b)
  \/ \E b \in Bundles, x \in Blobs : UpReceive(b, x) \/ UpPut(b, x) \/ UpTx2(b, x)
  \/ GcMarkBegin \/ GcMarkCommit \/ GcList \/ GcDrop
  \/ \E x \in Blobs : GcSweep(x) \/ PinExpires(x)
  \/ Crash

Spec == Init /\ [][Next]_vars

\* State constraint (BundleProtocolDeep.cfg): at most two uploads in flight at once. Every race found here is between two
\* requests; a third concurrent upload multiplies the states without adding an interleaving of a new kind.
InFlight == {<<b, x>> \in Bundles \X Blobs : up[b][x] # "idle"}
AtMostTwoUploads == Cardinality(InFlight) <= 2

-----------------------------------------------------------------------------
TypeOK ==
  /\ bundle \in [Bundles -> {"none", "pending", "complete"}]
  /\ owner \in [Bundles -> Projects \cup {None}]
  /\ \A b \in Bundles : (owner[b] = None) <=> (bundle[b] = "none")
  /\ received \in [Bundles -> SUBSET Blobs]
  /\ \A b \in Bundles : received[b] \subseteq Listed(b)
  /\ blobRows \subseteq Blobs /\ pins \subseteq Blobs /\ tombs \subseteq Blobs /\ objects \subseteq Blobs
  /\ up \in [Bundles -> [Blobs -> {"idle", "pinned", "put"}]]
  /\ upFor \in [Bundles -> [Blobs -> Projects \cup {None}]]
  /\ gc \in {"idle", "marking", "listing", "sweep", "drop"}
  /\ gcAt \in Blobs \cup {None}
  /\ possessed \in [Projects -> SUBSET Blobs]

\* Evidence is never lost: every hash a completed run references has its object in storage.
RunsResolvable == AllRunFiles \subseteq objects

\* Content-addressed dedup never crosses projects: a run of project p references only hashes whose bytes someone of
\* p uploaded. Presence in storage, put there by another project, is never proof.
NoCrossProjectProof == \A p \in Projects : RunFiles(p) \subseteq possessed[p]

\* What blob_tombstones promises: never a blobs row without its object (a crash leaves only orphan objects).
NoRowWithoutObject == blobRows \subseteq objects

\* A pending bundle is never stuck: whatever counts as present for it is stored, so the missing list names every
\* hash completion still needs (completion requires a blobs row for each), and the client can upload it.
NoStuckReceipt == \A b \in Bundles : bundle[b] = "pending" => \A x \in Listed(b) : Proven(b, x) => x \in blobRows
=============================================================================
